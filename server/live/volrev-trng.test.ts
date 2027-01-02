import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../../scripts/sqlite.mjs";
import {
  DEFAULT_LIVE_CONFIG,
  LIVE_ENGINE_VERSION,
  defaultLadderState,
  describeConfigChanges,
  normalizeLiveConfig,
  validatePriceBands,
  type EngineSnapshot,
  type RiskSummary,
} from "../../shared/live-v3";
import type { Bar } from "../../shared/pulse";
import {
  VOLREV_PRESETS,
  computeVolRevFeatures,
  evaluateVolRevTrng,
  isAskInBand,
} from "../../shared/volrev-trng";
import { BookCache } from "./book-cache";
import { createLiveEngineController } from "./controller";
import { ExecutionEngine } from "./execution-engine";
import { AdvancePredictor } from "./predictor";
import { SlotPrewarmer, type PrewarmedSlotMeta } from "./prewarmer";
import { SignalHub } from "./signal-hub";
import { LiveStore } from "./store";
import { TrngEntropyPrewarmer } from "./trng-prewarmer";

const CLEAN_RISK: RiskSummary = {
  dailySpentUsd: 0,
  dailyRealizedPnlUsd: 0,
  openExposureUsd: 0,
  consecutiveLosses: 0,
  execPriorTier: 0,
  lastMissDir: 0,
  dailyLossTripped: false,
  streakBrakeTripped: false,
  killSwitched: false,
  killSwitchReason: null,
};

function makeMeta(slotT: number): PrewarmedSlotMeta {
  return {
    slotT,
    slotEndT: slotT + 300,
    conditionId: `0x${slotT.toString(16).padStart(64, "a")}`,
    upTokenId: `${slotT}111`,
    downTokenId: `${slotT}222`,
    version: "v2",
    tickSize: 0.01,
    minOrderSize: 5,
    negRisk: false,
    fee: { rate: 0.05, exponent: 1, makerRebate: 0.2 },
  };
}

/**
 * Construct synthetic contiguous 1m bars for 14 prior 5m slots ending at `slotT - 60`
 * (70 1m bars total), with explicit 5m bp moves for the final 3 slots and explicit
 * last-minute head-vs-TWAP exhaustion for the final 1m bar `[slotT - 60 .. slotT - 1]`.
 */
function buildVolRevScenario(args: {
  slotT: number;
  basePrice?: number;
  baselineStepBp?: number;
  /** Last 3 five-minute bars returns in bp: [bar i-3, bar i-2, bar i-1] */
  last3Bp: [number, number, number];
  /** Signed head in bp for last 1m bar: (spotNow - twapLast1) / twapLast1 * 10000 */
  last1HeadBp: number;
}): {
  closedPriorBars: Bar[];
  lastMinute1s: Array<{ sec: number; price: number }>;
  all70Bars: Bar[];
} {
  const {
    slotT,
    basePrice = 70000,
    baselineStepBp = 5.0,
    last3Bp,
    last1HeadBp,
  } = args;

  // Build 14 five-minute bars: indices 0..10 are baseline (11 bars, +bar11 = 12 baseline before bar13),
  //Wait: 13 bars total => indices 0..11 are the 12 baseline 5m bars, index 12 is bar i-1!
  // Let's build 15 five-minute bars (75 1m bars):
  //   indices 0..11 = 12 baseline 5m bars (alternating +/- baselineStepBp so sig12Bp ≈ baselineStepBp)
  //   indices 12, 13, 14 = bar i-3, bar i-2, bar i-1?
  // Note: bars5m[1..12] are the 12 baseline bars immediately before bar i-1, so bars i-3 and i-2 ARE part of baseline.
  const bar5MovesBp: number[] = [];
  for (let i = 0; i < 12; i++) {
    bar5MovesBp.push(i % 2 === 0 ? baselineStepBp : -baselineStepBp);
  }
  bar5MovesBp.push(last3Bp[0], last3Bp[1], last3Bp[2]); // 15 five-minute bars total (indices 0..14)

  const allBars: Bar[] = [];
  let price = basePrice;
  const first5mStart = slotT - bar5MovesBp.length * 300;

  for (let b = 0; b < bar5MovesBp.length; b++) {
    const startT = first5mStart + b * 300;
    const o5 = price;
    const targetC5 = o5 * (1 + bar5MovesBp[b] / 10000);
    const isFinal5m = b === bar5MovesBp.length - 1;

    for (let m = 0; m < 5; m++) {
      const mt = startT + m * 60;
      const frac0 = m / 5;
      const frac1 = (m + 1) / 5;
      if (!isFinal5m || m < 4) {
        const o = o5 + (targetC5 - o5) * frac0;
        const c = o5 + (targetC5 - o5) * frac1;
        allBars.push({
          t: mt,
          o,
          h: Math.max(o, c) + 2,
          l: Math.min(o, c) - 2,
          c,
          v: 1,
        });
      } else {
        // Final 1m bar [slotT - 60 .. slotT - 1]: craft so final spotNow == targetC5
        // and mean(twapLast1) satisfies (spotNow - twapLast1)/twapLast1 * 10000 == last1HeadBp.
        const twapTarget = targetC5 / (1 + last1HeadBp / 10000);
        const o = twapTarget;
        const c = targetC5;
        // Pick h and l symmetrically around twapTarget so 0.25*(o+h+l+c) == twapTarget:
        // o + h + l + c = 4 * twapTarget => h + l = 3*twapTarget - c
        const midHl = (3 * twapTarget - c) / 2;
        const spread = Math.max(Math.abs(c - twapTarget) + 5, 10);
        const h = Math.max(o, c, midHl + spread);
        const l = Math.min(o, c, 3 * twapTarget - c - h);
        allBars.push({ t: mt, o, h, l, c, v: 1 });
      }
    }
    price = targetC5;
  }

  // Generate 58 causal 1-second ticks for [slotT - 60 .. slotT - 3] (simulating t = -2s)
  // whose OHLC4 mean equals twapTarget and whose final tick equals targetC5!
  const finalBar = allBars[allBars.length - 1];
  const targetC5 = finalBar.c;
  const twapTarget = targetC5 / (1 + last1HeadBp / 10000);
  // 57 early seconds at pEarly + 1 final second at targetC5 => (57*pEarly + targetC5)/58 = twapTarget
  const pEarly = (58 * twapTarget - targetC5) / 57;
  const lastMinute1s: Array<{ sec: number; price: number }> = [];
  for (let i = 0; i < 57; i++) {
    lastMinute1s.push({ sec: slotT - 60 + i, price: pEarly });
  }
  lastMinute1s.push({ sec: slotT - 3, price: targetC5 });

  return {
    closedPriorBars: allBars.slice(0, allBars.length - 1),
    lastMinute1s,
    all70Bars: allBars,
  };
}

describe("Pulse5 v3.5.0 VolRev-TRNG & TianjinTRNG Balanced Band", () => {
  it("matches research parity vectors (up to 1,497 real 2026 OOS checks) bit-for-bit and validates price bands", () => {
    expect(LIVE_ENGINE_VERSION).toBe("3.7.1");
    expect(DEFAULT_LIVE_CONFIG.signalEngine).toBe("v24");
    expect(DEFAULT_LIVE_CONFIG.volRevPreset).toBe("volrev-pro");
    expect(DEFAULT_LIVE_CONFIG.volRevMinBuyPrice).toBe(0.45);
    expect(DEFAULT_LIVE_CONFIG.volRevMaxBuyPrice).toBe(0.7);
    expect(DEFAULT_LIVE_CONFIG.trngMinBuyPrice).toBe(0.45);
    expect(DEFAULT_LIVE_CONFIG.trngMaxBuyPrice).toBe(0.55);

    // Price band validator & anti-adverse-selection helper
    expect(isAskInBand(0.49, [0.45, 0.55])).toBe(true);
    expect(isAskInBand(0.38, [0.45, 0.55])).toBe(false);
    expect(isAskInBand(0.62, [0.45, 0.7])).toBe(true);
    expect(isAskInBand(0.75, [0.45, 0.7])).toBe(false);

    expect(
      validatePriceBands({
        trngMinBuyPrice: 0.45,
        trngMaxBuyPrice: 0.55,
        volRevMinBuyPrice: 0.45,
        volRevMaxBuyPrice: 0.7,
      }),
    ).toBe("");
    expect(
      validatePriceBands({
        trngMinBuyPrice: 0.6,
        trngMaxBuyPrice: 0.55,
        volRevMinBuyPrice: 0.45,
        volRevMaxBuyPrice: 0.7,
      }),
    ).toContain("严格低于");
    expect(
      validatePriceBands({
        trngMinBuyPrice: 0.45,
        trngMaxBuyPrice: 0.55,
        volRevMinBuyPrice: 0.72,
        volRevMaxBuyPrice: 0.7,
      }),
    ).toContain("VolRev");

    // Seamless upgrade from v3.4.1 config missing v3.5.0 fields
    const upgraded = normalizeLiveConfig({
      signalEngine: "tianjin-trng",
      trngMaxBuyPrice: 0.55,
    });
    expect(upgraded.trngMinBuyPrice).toBe(0.45);
    expect(upgraded.volRevPreset).toBe("volrev-pro");
    expect(upgraded.volRevMinBuyPrice).toBe(0.45);
    expect(upgraded.volRevMaxBuyPrice).toBe(0.7);

    // Bit-exact verification against the 499 real 2026 OOS vectors when available locally
    const vecPath = path.resolve(
      "/Users/mutsuki/.codync/bots/f966ac9c-22ab-4808-be64-b712ab47e582/workspace/pulse5-signals-research/v4-vol-reversal-trng/data/parity_500_vectors.json",
    );
    if (fs.existsSync(vecPath)) {
      const vectors = JSON.parse(fs.readFileSync(vecPath, "utf8")) as Array<{
        t: number;
        bars1m: Array<[number, number, number, number, number]>;
        py: {
          sig12_bp: number;
          prev_d_bp: number;
          prev_z: number;
          net3_bp: number;
          prev_head_twap_bp: number;
          "volrev-pro": { regime: number; rev_side: number };
          "volrev-pure": { regime: number; rev_side: number };
          "volrev-allweather": { regime: number; rev_side: number };
        };
      }>;
      const presets = ["volrev-pro", "volrev-pure", "volrev-allweather"] as const;
      let checked = 0;
      let mismatches = 0;
      let maxErr = 0;
      for (const v of vectors) {
        const bars1m = v.bars1m.map(([t, o, h, l, c]) => ({ t, o, h, l, c }));
        const feat = computeVolRevFeatures(v.t, bars1m);
        expect(feat).not.toBeNull();
        maxErr = Math.max(
          maxErr,
          Math.abs(feat!.sig12Bp - v.py.sig12_bp),
          Math.abs(feat!.prevDBp - v.py.prev_d_bp),
          Math.abs(feat!.prevZ - v.py.prev_z),
          Math.abs(feat!.net3Bp - v.py.net3_bp),
          Math.abs(feat!.prevHeadTwapBp - v.py.prev_head_twap_bp),
        );
        for (const pid of presets) {
          checked += 1;
          const dec = evaluateVolRevTrng(feat, pid, () => ({
            version: "1.0.0",
            algorithm: "Pulse5-TianjinTRNG",
            mode: "slot-locked",
            fromSlotLock: true,
            side: 1,
            label: "UP",
            uniform: 0.7,
            bjtMinute: "2026-12-01 12:00",
            slotStartUtc: v.t,
            slotEndUtc: v.t + 300,
            tianjinForecastMaxTempC: 5,
            activeSourceCount: 7,
            activeSources: [],
            factors: {} as never,
            entropy: { csprngBits: 256, csprngHex: "0".repeat(64), hrtimeNs: "1" },
            audit: { kdf: "HKDF-SHA512", contextSha256Hex: "", digestHex: "" },
          }));
          const jsRevSide = dec.regimeCode === 1 ? dec.side : 0;
          if (
            dec.regimeCode !== v.py[pid].regime ||
            jsRevSide !== v.py[pid].rev_side
          ) {
            mismatches += 1;
          }
        }
      }
      expect(checked).toBe(vectors.length * 3);
      expect(mismatches).toBe(0);
      expect(maxErr).toBeLessThan(1e-9);
    }
  });

  it("enforces all 3 VolRev-TRNG presets cleanly (sprint skip, single/cum3 exhaustion reversal, small-vol TRNG lock) with 0 hot-path REST", async () => {
    const slotT = 1800012000;
    const now = (slotT - 2) * 1000;
    const db = openDatabase(":memory:");
    const store = new LiveStore(db);
    await store.init();

    const makeStack = (
      scenario: ReturnType<typeof buildVolRevScenario>,
      askUp: number,
      askDown: number,
    ) => {
      let clockMs = (slotT - 60) * 1000;
      const hub = new SignalHub({ nowMs: () => clockMs, enableBitstamp: false });
      hub.seedContextBars(scenario.closedPriorBars, "coinbase");
      for (const tk of scenario.lastMinute1s) {
        clockMs = tk.sec * 1000 + 100;
        hub.ingestTick("coinbase", tk.price, clockMs);
        hub.ingestTick("binance_1s", tk.price + 2, clockMs);
      }
      clockMs = now;
      const cache = new BookCache({ nowMs: () => clockMs });
      const prewarmer = new SlotPrewarmer(cache, { nowMs: () => clockMs });
      const meta = makeMeta(slotT);
      prewarmer.seedSlotContext({
        meta,
        slug: `btc-updown-5m-${slotT}`,
        acceptingOrders: true,
        warmedAtMs: now - 30_000,
        warmedInMs: 42,
      });
      prewarmer.seedWarmHealth({
        clock: { synced: true, driftMs: 3, rttMs: 12, checkedAtMs: now, source: "binance" },
        keepAliveWarm: true,
      });
      cache.seedBookSnapshot(slotT, meta.upTokenId, [{ price: askUp - 0.02, size: 100 }], [{ price: askUp, size: 300 }]);
      cache.seedBookSnapshot(slotT, meta.downTokenId, [{ price: askDown - 0.02, size: 100 }], [{ price: askDown, size: 300 }]);

      const trng = new TrngEntropyPrewarmer({
        nowMs: () => clockMs,
        randomBytesFn: () => Buffer.alloc(32, 0x3b),
        hrtimeFn: () => 123456789n,
        onSlotLocked: (t, rec) => {
          void store.saveLockedTrngSlot(t, rec, clockMs);
        },
      });
      trng.seedWarmFactors({
        weather: { ok: true, source: "open-meteo", tempMaxC: 2.5, forecastDateBjt: "2027-01-02" },
        drand: { ok: true, source: "drand-quicknet", round: 35340000, randomness: "a".repeat(64) },
        btcTip: { ok: true, source: "mempool.space", height: 982700, hash: "b".repeat(64) },
      });

      const predictor = new AdvancePredictor(hub, trng);
      const engine = new ExecutionEngine(store, hub, cache, prewarmer, predictor, {}, { nowMs: () => clockMs });
      return { hub, cache, prewarmer, trng, predictor, engine };
    };

    // Case 1: Big surge (+22bp) still sprinting (head = +4.0bp > -1.5bp)
    //   - volrev-pro -> sprint_gray_skip (MUST NOT catch knife!)
    //   - volrev-allweather -> falls back to TianjinTRNG
    const sprintScenario = buildVolRevScenario({
      slotT,
      last3Bp: [2, 3, 22],
      last1HeadBp: 4.0,
    });
    const s1 = makeStack(sprintScenario, 0.51, 0.51);
    const proCfg = normalizeLiveConfig({
      executionMode: "paper",
      signalEngine: "volrev-trng",
      volRevPreset: "volrev-pro",
    });
    const evalSprintPro = s1.predictor.evaluateNextSlot(
      now,
      proCfg,
      { prior: 0, lastMissDir: 0, lastMissAt: null },
      s1.cache.getMarketSnapshot(slotT, now)!.market,
      true,
      10,
    );
    expect(evalSprintPro.volRevDecision?.regime).toBe("skip");
    expect(evalSprintPro.volRevDecision?.triggerKind).toBe("sprint_gray_skip");
    expect(evalSprintPro.prediction.readyToFire).toBe(false);

    const allWeatherCfg = normalizeLiveConfig({
      executionMode: "paper",
      signalEngine: "volrev-trng",
      volRevPreset: "volrev-allweather",
    });
    const evalSprintAw = s1.predictor.evaluateNextSlot(
      now,
      allWeatherCfg,
      { prior: 0, lastMissDir: 0, lastMissAt: null },
      s1.cache.getMarketSnapshot(slotT, now)!.market,
      true,
      10,
    );
    expect(evalSprintAw.volRevDecision?.regime).toBe("trng");
    expect(evalSprintAw.prediction.readyToFire).toBe(true);

    // Case 2: 15m cumulative surge (+10, +11, +10 => cum3 ≈ +31bp) + last-1m exhaustion (head = -2.2bp)
    //   -> triggers DOWN (-1) exhaustion reversal in BOTH volrev-pro & volrev-pure!
    const cumExhaustScenario = buildVolRevScenario({
      slotT,
      last3Bp: [10, 11, 10],
      last1HeadBp: -2.2,
    });
    const s2 = makeStack(cumExhaustScenario, 0.42, 0.58);
    const pureCfg = normalizeLiveConfig({
      executionMode: "paper",
      signalEngine: "volrev-trng",
      volRevPreset: "volrev-pure",
    });
    const revRec = await s2.engine.tryExecutePreOpen({
      owner: "paper-volrev",
      paused: false,
      config: pureCfg,
      ladder: defaultLadderState(pureCfg),
      risk: CLEAN_RISK,
      streakMeta: { prior: 0, lastMissDir: 0, lastMissAt: null },
      clob: null,
    });
    expect(revRec).not.toBeNull();
    expect(revRec!.signalEngine).toBe("volrev-trng");
    expect(revRec!.side).toBe(-1); // Reversal DOWN after 15m surge + exhaustion!
    expect(revRec!.status).toBe("filled");
    expect(revRec!.decisionReason).toContain("反转");
    expect(revRec!.latency.hotPathRestCalls).toBe(0);
    expect(revRec!.latency.localTotalMs).toBeLessThan(15);

    // Verify reversal price band guard rejects toxic <45c ask
    const s2Toxic = makeStack(cumExhaustScenario, 0.62, 0.36);
    const evalToxicRev = s2Toxic.predictor.evaluateNextSlot(
      now,
      pureCfg,
      { prior: 0, lastMissDir: 0, lastMissAt: null },
      s2Toxic.cache.getMarketSnapshot(slotT, now)!.market,
      true,
      10,
    );
    expect(evalToxicRev.volRevDecision?.regime).toBe("reversal");
    expect(evalToxicRev.volRevRoute?.route).toBe("skip");
    expect(evalToxicRev.volRevRoute?.reason).toContain("volrev_rev_ask_below_min");

    // Case 3: Small volatility (+2, -1, +3 bp)
    //   - volrev-pure -> skip (TRNG disabled)
    //   - volrev-pro -> falls back to slot-locked TianjinTRNG & persists lock
    const smallVolScenario = buildVolRevScenario({
      slotT: slotT + 300,
      last3Bp: [2, -1, 3],
      last1HeadBp: 0.2,
    });
    const nowSmall = (slotT + 300 - 2) * 1000;
    let clockSmallMs = (slotT + 300 - 60) * 1000;
    const hub3 = new SignalHub({ nowMs: () => clockSmallMs, enableBitstamp: false });
    hub3.seedContextBars(smallVolScenario.closedPriorBars, "coinbase");
    for (const tk of smallVolScenario.lastMinute1s) {
      clockSmallMs = tk.sec * 1000 + 100;
      hub3.ingestTick("coinbase", tk.price, clockSmallMs);
      hub3.ingestTick("binance_1s", tk.price + 2, clockSmallMs);
    }
    clockSmallMs = nowSmall;
    const cache3 = new BookCache({ nowMs: () => clockSmallMs });
    const prewarmer3 = new SlotPrewarmer(cache3, { nowMs: () => clockSmallMs });
    const meta3 = makeMeta(slotT + 300);
    prewarmer3.seedSlotContext({
      meta: meta3,
      slug: `btc-updown-5m-${slotT + 300}`,
      acceptingOrders: true,
      warmedAtMs: nowSmall - 30_000,
      warmedInMs: 40,
    });
    prewarmer3.seedWarmHealth({
      clock: { synced: true, driftMs: 2, rttMs: 11, checkedAtMs: nowSmall, source: "binance" },
      keepAliveWarm: true,
    });
    cache3.seedBookSnapshot(slotT + 300, meta3.upTokenId, [{ price: 0.49, size: 100 }], [{ price: 0.51, size: 300 }]);
    cache3.seedBookSnapshot(slotT + 300, meta3.downTokenId, [{ price: 0.49, size: 100 }], [{ price: 0.51, size: 300 }]);
    const trng3 = new TrngEntropyPrewarmer({
      nowMs: () => clockSmallMs,
      randomBytesFn: () => Buffer.alloc(32, 0x7a),
      hrtimeFn: () => 987654321n,
      onSlotLocked: (t, rec) => {
        void store.saveLockedTrngSlot(t, rec, clockSmallMs);
      },
    });
    trng3.seedWarmFactors({
      weather: { ok: true, source: "open-meteo", tempMaxC: 3.0, forecastDateBjt: "2027-01-02" },
    });
    const pred3 = new AdvancePredictor(hub3, trng3);
    const eng3 = new ExecutionEngine(store, hub3, cache3, prewarmer3, pred3, {}, { nowMs: () => clockSmallMs });

    const evalSmallPure = pred3.evaluateNextSlot(
      nowSmall,
      pureCfg,
      { prior: 0, lastMissDir: 0, lastMissAt: null },
      cache3.getMarketSnapshot(slotT + 300, nowSmall)!.market,
      true,
      10,
    );
    expect(evalSmallPure.volRevDecision?.regime).toBe("skip");
    expect(evalSmallPure.prediction.readyToFire).toBe(false);

    const smallRec = await eng3.tryExecutePreOpen({
      owner: "paper-volrev",
      paused: false,
      config: proCfg,
      ladder: defaultLadderState(proCfg),
      risk: CLEAN_RISK,
      streakMeta: { prior: 0, lastMissDir: 0, lastMissAt: null },
      clob: null,
    });
    expect(smallRec).not.toBeNull();
    expect(smallRec!.signalEngine).toBe("volrev-trng");
    expect(smallRec!.decisionReason).toContain("天津天气");
    expect(smallRec!.status).toBe("filled");
    expect(smallRec!.latency.hotPathRestCalls).toBe(0);

    // Reload orders from SQLite and verify signalEngine="volrev-trng" round-trips cleanly!
    const storedOrders = await store.listOrders("paper", 10);
    expect(storedOrders.some((o) => o.signalEngine === "volrev-trng" && o.slotT === slotT)).toBe(true);
    expect(storedOrders.some((o) => o.signalEngine === "volrev-trng" && o.slotT === slotT + 300)).toBe(true);

    // Verify TRNG slot lock persisted in SQLite
    const lockedRows = await store.listLockedTrngSlots(5);
    expect(lockedRows.some((r) => r.slotStartUtc === slotT + 300 && r.side === smallRec!.side)).toBe(true);

    db.close();
  });

  it("enforces TianjinTRNG 45c-55c anti-adverse-selection balanced band (rejects <45c toxic ask and >55c ask)", async () => {
    const slotT = 1800018000;
    const now = (slotT - 2) * 1000;
    const hub = new SignalHub({ nowMs: () => now, enableBitstamp: false });
    const cache = new BookCache({ nowMs: () => now });
    const prewarmer = new SlotPrewarmer(cache, { nowMs: () => now });
    const meta = makeMeta(slotT);
    prewarmer.seedSlotContext({
      meta,
      slug: `btc-updown-5m-${slotT}`,
      acceptingOrders: true,
      warmedAtMs: now - 30_000,
      warmedInMs: 35,
    });
    prewarmer.seedWarmHealth({
      clock: { synced: true, driftMs: 3, rttMs: 12, checkedAtMs: now, source: "binance" },
      keepAliveWarm: true,
    });
    const trng = new TrngEntropyPrewarmer({
      nowMs: () => now,
      randomBytesFn: () => Buffer.alloc(32, 0x55),
      hrtimeFn: () => 55555n,
    });
    const locked = trng.getOrLockSlotSignal(slotT, now, null);
    const predictor = new AdvancePredictor(hub, trng);

    const cfg = normalizeLiveConfig({
      executionMode: "paper",
      signalEngine: "tianjin-trng",
      trngBoostMode: "classic",
      trngMinBuyPrice: 0.45,
      trngMaxBuyPrice: 0.55,
    });

    // 1) Toxic cheap counter-trend ask (38c < 45c) -> MUST skip!
    cache.seedBookSnapshot(slotT, meta.upTokenId, [{ price: 0.36, size: 100 }], [{ price: 0.38, size: 200 }]);
    cache.seedBookSnapshot(slotT, meta.downTokenId, [{ price: 0.36, size: 100 }], [{ price: 0.38, size: 200 }]);
    const evLow = predictor.evaluateNextSlot(
      now,
      cfg,
      { prior: 0, lastMissDir: 0, lastMissAt: null },
      cache.getMarketSnapshot(slotT, now)!.market,
      true,
      10,
    );
    expect(evLow.trngRoute?.route).toBe("skip");
    expect(evLow.trngRoute?.reason).toContain("trng_ask_below_min");
    expect(evLow.prediction.readyToFire).toBe(false);

    // 2) Expensive ask (58c > 55c) -> MUST skip!
    cache.seedBookSnapshot(slotT, meta.upTokenId, [{ price: 0.56, size: 100 }], [{ price: 0.58, size: 200 }]);
    cache.seedBookSnapshot(slotT, meta.downTokenId, [{ price: 0.56, size: 100 }], [{ price: 0.58, size: 200 }]);
    const evHigh = predictor.evaluateNextSlot(
      now,
      cfg,
      { prior: 0, lastMissDir: 0, lastMissAt: null },
      cache.getMarketSnapshot(slotT, now)!.market,
      true,
      10,
    );
    expect(evHigh.trngRoute?.route).toBe("skip");
    expect(evHigh.trngRoute?.reason).toContain("trng_ask_above_cap");

    // 3) Balanced ask (50c in [45c, 55c]) -> READY to fire!
    cache.seedBookSnapshot(slotT, meta.upTokenId, [{ price: 0.48, size: 100 }], [{ price: 0.5, size: 200 }]);
    cache.seedBookSnapshot(slotT, meta.downTokenId, [{ price: 0.48, size: 100 }], [{ price: 0.5, size: 200 }]);
    const evOk = predictor.evaluateNextSlot(
      now,
      cfg,
      { prior: 0, lastMissDir: 0, lastMissAt: null },
      cache.getMarketSnapshot(slotT, now)!.market,
      true,
      10,
    );
    expect(evOk.trngRoute?.route).toBe("fok");
    expect(evOk.prediction.side).toBe(locked.side);
    expect(evOk.prediction.readyToFire).toBe(true);
  });

  it("hardens TrngEntropyPrewarmer with cold-start failure retry and Beijing-midnight weather rollover refresh", async () => {
    // 2027-01-02 23:59:30 BJT = 2027-01-02T15:59:30Z
    let fakeNowMs = Date.UTC(2027, 0, 2, 15, 59, 30);
    let weatherCalls = 0;

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("open-meteo.com")) {
        weatherCalls += 1;
        // Fail on very first cold-start attempt to verify short-interval retry!
        if (weatherCalls === 1) {
          return new Response("upstream down", { status: 503 });
        }
        const day =
          fakeNowMs >= Date.UTC(2027, 0, 2, 16, 0, 0)
            ? "2027-01-03"
            : "2027-01-02";
        const maxTemp = day === "2027-01-03" ? 4.2 : 1.1;
        return new Response(
          JSON.stringify({
            daily: {
              time: [day],
              temperature_2m_max: [maxTemp],
              temperature_2m_min: [-4.0],
              sunrise: [`${day}T07:32`],
              sunset: [`${day}T16:58`],
            },
            current: { temperature_2m: 0.0, relative_humidity_2m: 40 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("wttr.in")) {
        return new Response("wttr fail", { status: 503 });
      }
      if (url.includes("drand.sh")) {
        return new Response(
          JSON.stringify({ round: 35340001, randomness: "c".repeat(64) }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("mempool.space/api/blocks/tip/hash")) {
        return new Response("d".repeat(64), { status: 200 });
      }
      if (url.includes("mempool.space/api/blocks/tip/height")) {
        return new Response("982701", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const pre = new TrngEntropyPrewarmer({
      nowMs: () => fakeNowMs,
      fetchImpl: mockFetch,
      coldRetryDelayMs: 30,
    });
    pre.start();

    // Wait for cold-start retry (~30ms) to recover weather automatically
    await new Promise((r) => setTimeout(r, 120));
    const snapBeforeMidnight = pre.snapshot(true);
    expect(snapBeforeMidnight.tianjinForecastMaxTempC).toBe(1.1);
    expect(snapBeforeMidnight.weatherForecastDateBjt).toBe("2027-01-02");
    expect(weatherCalls).toBe(2);

    // Advance clock past Beijing midnight (2027-01-03 00:00:10 BJT = 2027-01-02T16:00:10Z)
    fakeNowMs = Date.UTC(2027, 0, 2, 16, 0, 10);
    const triggered = pre.maybeRefreshWeatherOnBjtDayChange(fakeNowMs);
    expect(triggered).toBe(true);
    await new Promise((r) => setTimeout(r, 40));

    const snapAfterMidnight = pre.snapshot(true);
    expect(snapAfterMidnight.weatherForecastDateBjt).toBe("2027-01-03");
    expect(snapAfterMidnight.tianjinForecastMaxTempC).toBe(4.2);
    expect(weatherCalls).toBe(3);

    // Same-day check does NOT re-trigger
    expect(pre.maybeRefreshWeatherOnBjtDayChange(fakeNowMs + 5000)).toBe(false);

    pre.stop();
  });

  it("supports atomic Pause & Adjust hot-switching across all 4 engines and rejects inverted price bands", async () => {
    const db = openDatabase(":memory:");
    const ctrl = createLiveEngineController(db, {
      autoStartFeeds: false,
      nowMs: () => 1800024000000,
    });
    await ctrl.store.init();

    // Start in paper v24
    const startRes = await ctrl.handle({
      op: "start",
      executionMode: "paper",
      config: { signalEngine: "v24" },
      confirmed: true,
    });
    expect(startRes.status).toBe(200);

    // Pause for adjust
    const pauseRes = await ctrl.handle({ op: "pause" });
    expect(pauseRes.status).toBe(200);

    // Reject inverted price band atomically (stays paused with v24 untouched!)
    const badBand = await ctrl.handle({
      op: "apply_and_resume",
      config: {
        signalEngine: "volrev-trng",
        volRevMinBuyPrice: 0.72,
        volRevMaxBuyPrice: 0.68,
      },
      confirmed: true,
    });
    expect(badBand.status).toBe(400);
    let snap = (await ctrl.getSnapshot()) as EngineSnapshot;
    expect(snap.phase).toBe("paused");
    expect(snap.config.signalEngine).toBe("v24");

    // Valid switch to volrev-trng with custom bands + Step 2
    const okSwitch = await ctrl.handle({
      op: "apply_and_resume",
      config: {
        signalEngine: "volrev-trng",
        volRevPreset: "volrev-pure",
        volRevMinBuyPrice: 0.46,
        volRevMaxBuyPrice: 0.68,
        trngMinBuyPrice: 0.44,
        trngMaxBuyPrice: 0.56,
      },
      targetLadderStep: 2,
      confirmed: true,
    });
    expect(okSwitch.status).toBe(200);
    snap = (await okSwitch.json()) as EngineSnapshot;
    expect(snap.phase).toBe("running");
    expect(snap.config.signalEngine).toBe("volrev-trng");
    expect(snap.config.volRevPreset).toBe("volrev-pure");
    expect(snap.config.volRevMinBuyPrice).toBe(0.46);
    expect(snap.config.volRevMaxBuyPrice).toBe(0.68);
    expect(snap.config.trngMinBuyPrice).toBe(0.44);
    expect(snap.config.trngMaxBuyPrice).toBe(0.56);
    expect(snap.ladder.currentStep).toBe(2);

    // Verify sanitized diff summary covers volrev-trng & trng bands
    const diffSummary = describeConfigChanges(
      normalizeLiveConfig({ signalEngine: "volrev-trng", volRevPreset: "volrev-pro" }),
      snap.config,
      1,
      2,
    );
    expect(diffSummary.some((s) => s.includes("VolRev 参数"))).toBe(true);
    expect(diffSummary.some((s) => s.includes("第1档→第2档"))).toBe(true);

    ctrl.shutdown();
    db.close();
  });
});

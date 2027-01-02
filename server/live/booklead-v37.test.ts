import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { privateKey } from "@polymarket/client/viem";
import { openDatabase } from "../../scripts/sqlite.mjs";
import {
  BOOKLEAD_PRESETS,
  BookLeadSlotTracker,
  bookLeadRequiresSpot,
  evaluateBookLeadSlot,
  resolveBookLeadRule,
  type BookLeadFrameInput,
  type BookLeadPreset,
} from "../../shared/booklead-20s";
import { depositCandidates } from "../../shared/deposit";
import {
  DEFAULT_LIVE_CONFIG,
  LIVE_ENGINE_VERSION,
  defaultLadderState,
  describeConfigChanges,
  effectivePreOpenLeadSec,
  engineUsesShield60,
  normalizeLiveConfig,
  validatePriceBands,
  type EngineSnapshot,
  type RiskSummary,
} from "../../shared/live-v3";
import type { Bar, Direction, SecBar } from "../../shared/pulse";
import {
  evaluateTrngCoincideGate,
  type TrngBoostMode,
} from "../../shared/tianjin-trng";
import { BookCache, type SlotTokenMeta } from "./book-cache";
import { LiveFastClob } from "./clob-fast";
import { createLiveEngineController } from "./controller";
import { ExecutionEngine } from "./execution-engine";
import { AdvancePredictor } from "./predictor";
import { SlotPrewarmer } from "./prewarmer";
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

function makePrior60(slotT: number): Bar[] {
  const bars: Bar[] = [];
  let px = 70_000;
  for (let i = 0; i < 60; i++) {
    const t = slotT - (61 - i) * 60;
    const o = px;
    const wave = Math.sin(i / 4) * 14 + 2;
    const c = o + wave;
    bars.push({ t, o, h: Math.max(o, c) + 4, l: Math.min(o, c) - 4, c, v: 20 });
    px = c;
  }
  return bars;
}

function makeBullishSecBars(
  targetT: number,
  count: number,
  startPx = 70_000,
  step = 1.6,
): SecBar[] {
  const bars: SecBar[] = [];
  for (let i = 0; i < count; i++) {
    const t = targetT - 60 + i;
    const o = startPx + i * step;
    const c = o + step;
    bars.push({ t, o, h: c + 0.05, l: o - 0.05, c, v: 2 });
  }
  return bars;
}

function makeSlotMeta(slotT: number): SlotTokenMeta {
  return {
    slotT,
    conditionId: `0x${slotT.toString(16).padStart(64, "d")}`,
    upTokenId: `${slotT}901`,
    downTokenId: `${slotT}902`,
    version: "v2",
    tickSize: 0.01,
    minOrderSize: 5,
    negRisk: false,
    fee: { rate: 0.05, exponent: 1, takerOnly: true },
  };
}

function seedSlotAndBook(
  prewarmer: SlotPrewarmer,
  bookCache: BookCache,
  meta: SlotTokenMeta,
  nowMs: number,
  upAsk: number,
  downAsk: number,
  size = 500,
): void {
  prewarmer.seedSlotContext({
    meta,
    slug: `btc-updown-5m-${meta.slotT}`,
    acceptingOrders: true,
    warmedAtMs: nowMs - 30_000,
    warmedInMs: 30,
  });
  prewarmer.seedWarmHealth({
    clock: {
      synced: true,
      driftMs: 2,
      rttMs: 10,
      checkedAtMs: nowMs,
      source: "binance",
    },
    keepAliveWarm: true,
  });
  bookCache.seedBookSnapshot(
    meta.slotT,
    meta.upTokenId,
    [{ price: Math.max(0.01, Number((upAsk - 0.01).toFixed(2))), size }],
    [{ price: upAsk, size }],
  );
  bookCache.seedBookSnapshot(
    meta.slotT,
    meta.downTokenId,
    [{ price: Math.max(0.01, Number((downAsk - 0.01).toFixed(2))), size }],
    [{ price: downAsk, size }],
  );
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeFixedByteStream(firstByte: number): (n: number) => Buffer {
  return (n: number) => {
    const b = Buffer.alloc(n, 0x11);
    b[0] = firstByte & 0xff;
    return b;
  };
}

/** Finds a deterministic csprng first-byte producing `uniform` in the requested range (and locks slotT). */
function buildTrngWithUniform(
  slotT: number,
  nowMs: number,
  predicate: (u: number) => boolean,
): TrngEntropyPrewarmer {
  for (let b = 0; b < 256; b++) {
    const trng = new TrngEntropyPrewarmer({
      nowMs: () => nowMs,
      randomBytesFn: makeFixedByteStream(b),
      hrtimeFn: () => 123456789n,
    });
    trng.seedWarmFactors({
      weather: {
        ok: true,
        source: "open-meteo",
        tempMaxC: 2.0,
        forecastDateBjt: "2027-01-02",
      },
    });
    const rec = trng.getOrLockSlotSignal(slotT, nowMs, null);
    if (predicate(rec.uniform)) {
      return trng;
    }
  }
  throw new Error("Unable to find matching deterministic uniform seed");
}

describe("Pulse5 v3.7.0 BookLead20s Engine & TianjinTRNG Fusion Suite (0 REST, 0 Maker)", () => {
  it("preserves v3.7.0 defaults, validates new BookLead/Coincide bands, and migrates v3.6.0 configs seamlessly", () => {
    expect(LIVE_ENGINE_VERSION).toBe("3.7.1");
    expect(DEFAULT_LIVE_CONFIG.executionMode).toBe("paper");
    expect(DEFAULT_LIVE_CONFIG.signalEngine).toBe("v24");
    expect(DEFAULT_LIVE_CONFIG.stakesUsd).toEqual([10, 10, 10, 10, 10, 10, 10, 10]);
    expect(DEFAULT_LIVE_CONFIG.cycleAfterEight).toBe(false);
    expect(DEFAULT_LIVE_CONFIG.provisionalSettlementMode).toBe("local_guarded");
    expect(DEFAULT_LIVE_CONFIG.bookLeadPreset).toBe("booklead-balanced");
    expect(DEFAULT_LIVE_CONFIG.bookLeadMinDiff).toBe(0.16);
    expect(DEFAULT_LIVE_CONFIG.bookLeadMinBuyPrice).toBe(0.58);
    expect(DEFAULT_LIVE_CONFIG.bookLeadMaxBuyPrice).toBe(0.68);
    expect(DEFAULT_LIVE_CONFIG.bookLeadMaxOverround).toBe(1.03);
    expect(DEFAULT_LIVE_CONFIG.trngCoincideTilt).toBe(0.75);

    // Seamless migration of v3.6.0 config (no bookLead* or trngCoincideTilt fields)
    const migrated = normalizeLiveConfig({
      signalEngine: "tianjin-trng",
      trngBoostMode: "balanced-boost",
    });
    expect(migrated.bookLeadPreset).toBe("booklead-balanced");
    expect(migrated.bookLeadMinDiff).toBe(0.16);
    expect(migrated.bookLeadMinBuyPrice).toBe(0.58);
    expect(migrated.bookLeadMaxBuyPrice).toBe(0.68);
    expect(migrated.bookLeadMaxOverround).toBe(1.03);
    expect(migrated.trngCoincideTilt).toBe(0.75);

    // Effective lead windows & +60s shield enablement
    expect(
      effectivePreOpenLeadSec(
        normalizeLiveConfig({
          signalEngine: "booklead-20s",
          bookLeadPreset: "booklead-balanced",
        }),
      ),
    ).toBe(10);
    expect(
      effectivePreOpenLeadSec(
        normalizeLiveConfig({
          signalEngine: "booklead-20s",
          bookLeadPreset: "booklead-pure",
        }),
      ),
    ).toBe(15);
    expect(
      effectivePreOpenLeadSec(
        normalizeLiveConfig({
          signalEngine: "booklead-20s",
          bookLeadPreset: "booklead-pure-20s",
        }),
      ),
    ).toBe(20);
    expect(bookLeadRequiresSpot("booklead-balanced")).toBe(true);
    expect(bookLeadRequiresSpot("booklead-pure")).toBe(false);
    expect(bookLeadRequiresSpot("booklead-pure-20s")).toBe(false);

    const k1Cfg = normalizeLiveConfig({
      signalEngine: "tianjin-trng",
      trngBoostMode: "booklead-k1",
    });
    expect(effectivePreOpenLeadSec(k1Cfg, 0)).toBe(45);
    expect(effectivePreOpenLeadSec(k1Cfg, 1)).toBe(10);
    expect(effectivePreOpenLeadSec(k1Cfg, 5)).toBe(10);
    expect(engineUsesShield60(k1Cfg)).toBe(false);

    const tier3Cfg = normalizeLiveConfig({
      signalEngine: "tianjin-trng",
      trngBoostMode: "booklead-3tier",
    });
    expect(effectivePreOpenLeadSec(tier3Cfg, 0)).toBe(45);
    expect(effectivePreOpenLeadSec(tier3Cfg, 1)).toBe(10);
    expect(effectivePreOpenLeadSec(tier3Cfg, 3)).toBe(10);
    expect(effectivePreOpenLeadSec(tier3Cfg, 4)).toBe(0);
    expect(engineUsesShield60(tier3Cfg)).toBe(true);
    expect(engineUsesShield60(tier3Cfg, 3)).toBe(false);
    expect(engineUsesShield60(tier3Cfg, 4)).toBe(true);

    const coinCfg = normalizeLiveConfig({
      signalEngine: "tianjin-trng",
      trngBoostMode: "booklead-coincide",
    });
    expect(effectivePreOpenLeadSec(coinCfg, 0)).toBe(10);
    expect(engineUsesShield60(coinCfg)).toBe(false);

    // Band validation rejects invalid/inverted BookLead & Coincide ranges
    expect(
      validatePriceBands({
        ...DEFAULT_LIVE_CONFIG,
        bookLeadMinBuyPrice: 0.7,
        bookLeadMaxBuyPrice: 0.68,
      }),
    ).toContain("严格低于");
    expect(
      validatePriceBands({
        ...DEFAULT_LIVE_CONFIG,
        bookLeadMinDiff: 0.01,
      }),
    ).toContain("最小卖价差");
    expect(
      validatePriceBands({
        ...DEFAULT_LIVE_CONFIG,
        bookLeadMaxOverround: 1.2,
      }),
    ).toContain("过充上限");
    expect(
      validatePriceBands({
        ...DEFAULT_LIVE_CONFIG,
        trngCoincideTilt: 0.4,
      }),
    ).toContain("同向共振");
    expect(validatePriceBands(DEFAULT_LIVE_CONFIG)).toBe("");
  });

  it("matches Pulse5-BookLead20s research prototype bit-for-bit across 1,800 synthetic slots & BookLeadSlotTracker parity", async () => {
    const rng = mulberry32(20270102);
    const presets: BookLeadPreset[] = [
      "booklead-balanced",
      "booklead-pure",
      "booklead-pure-20s",
    ];

    const protoPath = resolve(
      process.cwd(),
      "../../pulse5-signals-research/v7-preopen-book-lead/Pulse5-BookLead20s/booklead20s.mjs",
    );
    const protoMod = existsSync(protoPath)
      ? ((await import(pathToFileURL(protoPath).href)) as {
          evaluateBookLeadSlot: (
            frames: BookLeadFrameInput[],
            presetOrRule: string | Record<string, unknown>,
          ) => { action: string; side: number; dt?: number; limitPrice?: number };
        })
      : null;

    let checked = 0;
    let fires = 0;
    for (let s = 0; s < 600; s++) {
      const slotT = 1_800_000_000 + s * 300;
      const frames: BookLeadFrameInput[] = [];
      let mid = 0.5 + (rng() - 0.5) * 0.28;
      let spotGap = (rng() - 0.5) * 14;
      for (let dt = -20; dt <= -1; dt++) {
        mid = Math.min(0.8, Math.max(0.2, mid + (rng() - 0.5) * 0.06));
        spotGap += (rng() - 0.5) * 3;
        const spread = rng() < 0.12 ? 0.045 : 0.01;
        const upAsk =
          Math.round(Math.min(0.95, Math.max(0.05, mid + spread / 2)) * 100) /
          100;
        const downAsk =
          Math.round(
            Math.min(0.95, Math.max(0.05, 1 - mid + spread / 2)) * 100,
          ) / 100;
        const twap = 70_000;
        const spotNow = twap * (1 + spotGap / 10_000);
        frames.push({ dt, upAsk, downAsk, spotNow, twapKnown: twap });
      }

      for (const preset of presets) {
        const rule = resolveBookLeadRule(preset);
        const batchRes = evaluateBookLeadSlot(frames, rule);

        // Verify BookLeadSlotTracker streaming (with 3x sub-second calls) matches batch bit-for-bit!
        const tracker = new BookLeadSlotTracker();
        let streamFire: ReturnType<BookLeadSlotTracker["evaluate"]> | null =
          null;
        for (const frame of frames) {
          tracker.evaluate(slotT, frame, rule);
          tracker.evaluate(slotT, frame, rule);
          const r = tracker.evaluate(slotT, frame, rule);
          if (r.action === "fire") {
            streamFire = r;
            break;
          }
        }

        if (batchRes.action === "fire") {
          fires += 1;
          expect(streamFire).not.toBeNull();
          expect(streamFire!.side).toBe(batchRes.side);
          expect(streamFire!.dt).toBe(batchRes.dt);
          expect(streamFire!.limitPrice).toBe(batchRes.limitPrice);
        } else {
          expect(streamFire).toBeNull();
        }

        if (protoMod) {
          const protoRule =
            preset === "booklead-pure-20s"
              ? {
                  ...BOOKLEAD_PRESETS["booklead-pure-20s"],
                  directionMode: "favorite",
                }
              : preset;
          const pRes = protoMod.evaluateBookLeadSlot(frames, protoRule);
          expect(batchRes.action === "fire").toBe(pRes.action === "fire");
          if (pRes.action === "fire") {
            expect(batchRes.side).toBe(pRes.side);
            expect(batchRes.dt).toBe(pRes.dt);
            expect(batchRes.limitPrice).toBe(pRes.limitPrice);
          }
        }
        checked += 1;
      }
    }
    expect(checked).toBe(1800);
    expect(fires).toBeGreaterThan(200);
  });

  it("strictly deduplicates sub-second evaluations and resets debounce on gap, side flip, or overround breach", () => {
    const tracker = new BookLeadSlotTracker();
    const slotT = 1_800_000_300;
    const balRule = resolveBookLeadRule("booklead-balanced");
    const pureRule = resolveBookLeadRule("booklead-pure");

    // 1. Calling 10 times inside the SAME integer second (dt=-10) MUST stay at sustainSec=1!
    for (let i = 0; i < 10; i++) {
      const r = tracker.evaluate(
        slotT,
        {
          dt: -10,
          upAsk: 0.61,
          downAsk: 0.4,
          spotNow: 70_040,
          twapKnown: 70_000,
        },
        balRule,
      );
      expect(r.action).toBe("hold_debounce");
      expect(r.sustainSec).toBe(1);
      expect(r.side).toBe(0);
    }

    // 2. Advancing to next contiguous integer second (dt=-9) fires!
    const r2 = tracker.evaluate(
      slotT,
      {
        dt: -9,
        upAsk: 0.62,
        downAsk: 0.39,
        spotNow: 70_045,
        twapKnown: 70_000,
      },
      balRule,
    );
    expect(r2.action).toBe("fire");
    expect(r2.side).toBe(1);
    expect(r2.sustainSec).toBe(2);
    expect(r2.limitPrice).toBe(0.64);

    // 3. Gap second (dt=-15 ok, missing -14, dt=-13 ok) resets to sustainSec=1!
    const slotGap = slotT + 300;
    expect(
      tracker.evaluate(
        slotGap,
        { dt: -15, upAsk: 0.6, downAsk: 0.41 },
        pureRule,
      ).sustainSec,
    ).toBe(1);
    const afterGap = tracker.evaluate(
      slotGap,
      { dt: -13, upAsk: 0.6, downAsk: 0.41 },
      pureRule,
    );
    expect(afterGap.action).toBe("hold_debounce");
    expect(afterGap.sustainSec).toBe(1);

    // 4. Side flip resets streak to 1
    const flipped = tracker.evaluate(
      slotGap,
      { dt: -12, upAsk: 0.4, downAsk: 0.61 },
      pureRule,
    );
    expect(flipped.action).toBe("hold_debounce");
    expect(flipped.sustainSec).toBe(1);
    expect(flipped.favSide).toBe(-1);

    // 5. Overround > 1.03 resets to 0 & skips
    const wide = tracker.evaluate(
      slotGap,
      { dt: -11, upAsk: 0.43, downAsk: 0.62 },
      pureRule,
    );
    expect(wide.action).toBe("skip");
    expect(wide.reason).toBe("overround_too_wide");
    expect(wide.sustainSec).toBe(0);

    // 6. Three consecutive valid seconds (-10, -9, -8) trigger booklead-pure!
    expect(
      tracker.evaluate(
        slotGap,
        { dt: -10, upAsk: 0.4, downAsk: 0.61 },
        pureRule,
      ).sustainSec,
    ).toBe(1);
    expect(
      tracker.evaluate(
        slotGap,
        { dt: -9, upAsk: 0.4, downAsk: 0.61 },
        pureRule,
      ).sustainSec,
    ).toBe(2);
    const fired3 = tracker.evaluate(
      slotGap,
      { dt: -8, upAsk: 0.4, downAsk: 0.61 },
      pureRule,
    );
    expect(fired3.action).toBe("fire");
    expect(fired3.side).toBe(-1);
    expect(fired3.sustainSec).toBe(3);
  });

  it("executes standalone booklead-20s (pure fail-soft offline spot vs balanced spot-confirmed) with 0 REST and 0 Maker", async () => {
    const db = openDatabase(":memory:");
    const store = new LiveStore(db);
    await store.init();

    const slotT = 1_800_000_300;
    let nowMs = (slotT - 15) * 1000;
    const hub = new SignalHub({ nowMs: () => nowMs, enableBitstamp: false });
    expect(hub.snapshot().usable).toBe(false);

    const bookCache = new BookCache({
      nowMs: () => nowMs,
      webSocketCtor: undefined,
    });
    const prewarmer = new SlotPrewarmer(bookCache, { nowMs: () => nowMs });
    const meta = makeSlotMeta(slotT);
    seedSlotAndBook(prewarmer, bookCache, meta, nowMs, 0.6, 0.41);

    const predictor = new AdvancePredictor(hub);
    const exec = new ExecutionEngine(
      store,
      hub,
      bookCache,
      prewarmer,
      predictor,
      {},
      { nowMs: () => nowMs },
    );

    // 1) booklead-pure: 3s sustain (-15, -14, -13), works even with spot hub OFFLINE!
    const pureCfg = normalizeLiveConfig({
      executionMode: "paper",
      signalEngine: "booklead-20s",
      bookLeadPreset: "booklead-pure",
    });
    const pureLadder = defaultLadderState(pureCfg);
    const zeroStreak = { prior: 0, lastMissDir: 0 as const, lastMissAt: null };

    // t=-15s (1/3) -> hold_debounce
    expect(
      await exec.tryExecutePreOpen({
        owner: "paper-bl",
        paused: false,
        config: pureCfg,
        ladder: pureLadder,
        risk: CLEAN_RISK,
        streakMeta: zeroStreak,
        clob: null,
      }),
    ).toBeNull();
    // t=-14s (2/3) -> hold_debounce
    nowMs = (slotT - 14) * 1000;
    seedSlotAndBook(prewarmer, bookCache, meta, nowMs, 0.6, 0.41);
    expect(
      await exec.tryExecutePreOpen({
        owner: "paper-bl",
        paused: false,
        config: pureCfg,
        ladder: pureLadder,
        risk: CLEAN_RISK,
        streakMeta: zeroStreak,
        clob: null,
      }),
    ).toBeNull();
    // t=-13s (3/3) -> FIRES with 0 REST, postOnly=false!
    nowMs = (slotT - 13) * 1000;
    seedSlotAndBook(prewarmer, bookCache, meta, nowMs, 0.6, 0.41);
    const pureRec = await exec.tryExecutePreOpen({
      owner: "paper-bl",
      paused: false,
      config: pureCfg,
      ladder: pureLadder,
      risk: CLEAN_RISK,
      streakMeta: zeroStreak,
      clob: null,
    });
    expect(pureRec).not.toBeNull();
    expect(pureRec!.signalEngine).toBe("booklead-20s");
    expect(pureRec!.side).toBe(1);
    expect(pureRec!.status).toBe("filled");
    expect(pureRec!.postOnly).toBe(false);
    expect(pureRec!.latency.hotPathRestCalls).toBe(0);
    expect(pureRec!.latency.localTotalMs).toBeLessThan(15);

    // SQLite round-trip preserves signalEngine === "booklead-20s"
    const stored = await store.listOrders("paper", 10);
    expect(
      stored.some(
        (o) => o.id === pureRec!.id && o.signalEngine === "booklead-20s",
      ),
    ).toBe(true);

    // 2) booklead-balanced on next slot: skips when spot hub OFFLINE, fires once spot >= 3bp confirms!
    const slot2 = slotT + 300;
    const meta2 = makeSlotMeta(slot2);
    const balCfg = normalizeLiveConfig({
      executionMode: "paper",
      signalEngine: "booklead-20s",
      bookLeadPreset: "booklead-balanced",
    });

    for (const secOffset of [10, 9]) {
      nowMs = (slot2 - secOffset) * 1000;
      seedSlotAndBook(prewarmer, bookCache, meta2, nowMs, 0.61, 0.4);
      expect(
        await exec.tryExecutePreOpen({
          owner: "paper-bl",
          paused: false,
          config: balCfg,
          ladder: pureLadder,
          risk: CLEAN_RISK,
          streakMeta: zeroStreak,
          clob: null,
        }),
      ).toBeNull();
    }

    // Stream bullish spot ticks (>= 3bp above running 60s-TWAP) up to dt=-8s, then -7s
    const p60 = makePrior60(slot2);
    hub.seedContextBars(p60, "test");
    for (const b of makeBullishSecBars(slot2, 52, p60[59].c, 1.8)) {
      nowMs = b.t * 1000 + 100;
      hub.ingestTick("coinbase", b.c, nowMs, {
        o: b.o,
        h: b.h,
        l: b.l,
        v: b.v,
      });
    }
    nowMs = (slot2 - 8) * 1000 + 200;
    expect(hub.snapshot().usable).toBe(true);
    seedSlotAndBook(prewarmer, bookCache, meta2, nowMs, 0.61, 0.4);
    expect(
      await exec.tryExecutePreOpen({
        owner: "paper-bl",
        paused: false,
        config: balCfg,
        ladder: pureLadder,
        risk: CLEAN_RISK,
        streakMeta: zeroStreak,
        clob: null,
      }),
    ).toBeNull(); // 1/2s debounce

    const lastB = makeBullishSecBars(slot2, 53, p60[59].c, 1.8)[52];
    nowMs = (slot2 - 7) * 1000 + 200;
    hub.ingestTick("coinbase", lastB.c, nowMs, {
      o: lastB.o,
      h: lastB.h,
      l: lastB.l,
      v: lastB.v,
    });
    seedSlotAndBook(prewarmer, bookCache, meta2, nowMs, 0.61, 0.4);
    const balRec = await exec.tryExecutePreOpen({
      owner: "paper-bl",
      paused: false,
      config: balCfg,
      ladder: pureLadder,
      risk: CLEAN_RISK,
      streakMeta: zeroStreak,
      clob: null,
    });
    expect(balRec).not.toBeNull();
    expect(balRec!.signalEngine).toBe("booklead-20s");
    expect(balRec!.side).toBe(1);
    expect(balRec!.postOnly).toBe(false);
    expect(balRec!.latency.hotPathRestCalls).toBe(0);
    expect(balRec!.decisionReason).toContain("booklead-balanced");

    // 3) booklead-pure-20s fires at t=-19s (after dt=-20s, -19s) with 2s sustain!
    const slot3 = slotT + 600;
    const meta3 = makeSlotMeta(slot3);
    const p20Cfg = normalizeLiveConfig({
      executionMode: "paper",
      signalEngine: "booklead-20s",
      bookLeadPreset: "booklead-pure-20s",
    });
    nowMs = (slot3 - 20) * 1000;
    seedSlotAndBook(prewarmer, bookCache, meta3, nowMs, 0.4, 0.62);
    expect(
      await exec.tryExecutePreOpen({
        owner: "paper-bl",
        paused: false,
        config: p20Cfg,
        ladder: pureLadder,
        risk: CLEAN_RISK,
        streakMeta: zeroStreak,
        clob: null,
      }),
    ).toBeNull();
    nowMs = (slot3 - 19) * 1000;
    seedSlotAndBook(prewarmer, bookCache, meta3, nowMs, 0.4, 0.62);
    const p20Rec = await exec.tryExecutePreOpen({
      owner: "paper-bl",
      paused: false,
      config: p20Cfg,
      ladder: pureLadder,
      risk: CLEAN_RISK,
      streakMeta: zeroStreak,
      clob: null,
    });
    expect(p20Rec).not.toBeNull();
    expect(p20Rec!.side).toBe(-1);
    expect(p20Rec!.postOnly).toBe(false);
    expect(p20Rec!.latency.hotPathRestCalls).toBe(0);
    db.close();
  });

  it("verifies TianjinTRNG fusion modes: booklead-k1, booklead-3tier (+60s shield at prior>=4), and booklead-coincide (exact theta parity & no toxic underdog)", async () => {
    // 1. Exact Coincide Gate MSB parity at theta=0.50 (2,000 samples) & exact statistical frequency at theta=0.75 (20,000 samples)
    const rng = mulberry32(370001);
    for (let i = 0; i < 2000; i++) {
      const u = rng();
      const rawSide: Direction = u >= 0.5 ? 1 : -1;
      for (const favSide of [1, -1] as Direction[]) {
        const g = evaluateTrngCoincideGate(u, favSide, 0.5);
        expect(g.ok).toBe(rawSide === favSide);
      }
    }
    let upPass = 0;
    let dnPass = 0;
    const N = 20_000;
    for (let i = 0; i < N; i++) {
      const u = rng();
      if (evaluateTrngCoincideGate(u, 1, 0.75).ok) upPass += 1;
      if (evaluateTrngCoincideGate(u, -1, 0.75).ok) dnPass += 1;
    }
    expect(Math.abs(upPass / N - 0.75)).toBeLessThan(0.012);
    expect(Math.abs(dnPass / N - 0.75)).toBeLessThan(0.012);

    // 2. End-to-end execution across booklead-k1, booklead-3tier, and booklead-coincide
    const db = openDatabase(":memory:");
    const store = new LiveStore(db);
    await store.init();

    const slot1 = 1_800_000_300;
    let nowMs = (slot1 - 45) * 1000;
    const hub = new SignalHub({ nowMs: () => nowMs, enableBitstamp: false });
    const bookCache = new BookCache({
      nowMs: () => nowMs,
      webSocketCtor: undefined,
    });
    const prewarmer = new SlotPrewarmer(bookCache, { nowMs: () => nowMs });
    const trngPrewarmer = buildTrngWithUniform(slot1, nowMs, (u) => u >= 0.6);

    const predictor = new AdvancePredictor(hub, trngPrewarmer);
    const exec = new ExecutionEngine(
      store,
      hub,
      bookCache,
      prewarmer,
      predictor,
      {},
      { nowMs: () => nowMs },
    );

    // (a) booklead-k1 at prior=0: executes at t=-45s equilibrium band (45-55c), even with hub OFFLINE!
    const meta1 = makeSlotMeta(slot1);
    seedSlotAndBook(prewarmer, bookCache, meta1, nowMs, 0.51, 0.5);

    const k1Cfg = normalizeLiveConfig({
      executionMode: "paper",
      signalEngine: "tianjin-trng",
      trngBoostMode: "booklead-k1",
    });
    const recK1Step1 = await exec.tryExecutePreOpen({
      owner: "paper-fus",
      paused: false,
      config: k1Cfg,
      ladder: defaultLadderState(k1Cfg),
      risk: CLEAN_RISK,
      streakMeta: { prior: 0, lastMissDir: 0, lastMissAt: null },
      clob: null,
    });
    expect(recK1Step1).not.toBeNull();
    expect(recK1Step1!.signalEngine).toBe("tianjin-trng");
    expect(recK1Step1!.side).toBe(1);
    expect(recK1Step1!.postOnly).toBe(false);
    expect(recK1Step1!.latency.hotPathRestCalls).toBe(0);
    expect(recK1Step1!.decisionReason).toContain("booklead-k1");

    // (b) booklead-k1 at prior=1: skips at t=-45s, fires at t=-9s after 2s BookLead sustain + spot>=3bp!
    const slot2 = slot1 + 300;
    const meta2 = makeSlotMeta(slot2);
    const k1Step2Ladder = {
      ...defaultLadderState(k1Cfg),
      currentStep: 2 as const,
    };
    const streak1 = { prior: 1, lastMissDir: 1 as const, lastMissAt: slot1 };

    nowMs = (slot2 - 45) * 1000;
    seedSlotAndBook(prewarmer, bookCache, meta2, nowMs, 0.51, 0.5);
    expect(
      await exec.tryExecutePreOpen({
        owner: "paper-fus",
        paused: false,
        config: k1Cfg,
        ladder: k1Step2Ladder,
        risk: CLEAN_RISK,
        streakMeta: streak1,
        clob: null,
      }),
    ).toBeNull();

    // Stream bullish spot & BookLead 61c vs 40c at t=-10s, -9s
    const p60_2 = makePrior60(slot2);
    hub.seedContextBars(p60_2, "test");
    for (const b of makeBullishSecBars(slot2, 50, p60_2[59].c, 1.8)) {
      nowMs = b.t * 1000 + 100;
      hub.ingestTick("coinbase", b.c, nowMs, {
        o: b.o,
        h: b.h,
        l: b.l,
        v: b.v,
      });
    }
    nowMs = (slot2 - 10) * 1000 + 200;
    seedSlotAndBook(prewarmer, bookCache, meta2, nowMs, 0.61, 0.4);
    expect(
      await exec.tryExecutePreOpen({
        owner: "paper-fus",
        paused: false,
        config: k1Cfg,
        ladder: k1Step2Ladder,
        risk: CLEAN_RISK,
        streakMeta: streak1,
        clob: null,
      }),
    ).toBeNull(); // 1/2s debounce

    const nextB2 = makeBullishSecBars(slot2, 51, p60_2[59].c, 1.8)[50];
    nowMs = (slot2 - 9) * 1000 + 200;
    hub.ingestTick("coinbase", nextB2.c, nowMs, {
      o: nextB2.o,
      h: nextB2.h,
      l: nextB2.l,
      v: nextB2.v,
    });
    seedSlotAndBook(prewarmer, bookCache, meta2, nowMs, 0.61, 0.4);
    const recK1Recov = await exec.tryExecutePreOpen({
      owner: "paper-fus",
      paused: false,
      config: k1Cfg,
      ladder: k1Step2Ladder,
      risk: CLEAN_RISK,
      streakMeta: streak1,
      clob: null,
    });
    expect(recK1Recov).not.toBeNull();
    expect(recK1Recov!.side).toBe(1);
    expect(recK1Recov!.step).toBe(2);
    expect(recK1Recov!.postOnly).toBe(false);
    expect(recK1Recov!.latency.hotPathRestCalls).toBe(0);
    expect(recK1Recov!.decisionReason).toContain("1错切61¢优势回本");

    // (c) booklead-3tier at prior=4: skips pre-open completely, executes +60s confirmation shield at t+61s!
    const slot3 = slot1 + 600;
    const meta3 = makeSlotMeta(slot3);
    const p60_3 = makePrior60(slot3);
    const bar60_3: Bar = {
      t: slot3 - 60,
      o: p60_3[59].c,
      h: p60_3[59].c + 12,
      l: p60_3[59].c - 2,
      c: p60_3[59].c + 10,
      v: 30,
    };
    hub.seedContextBars([...p60_3, bar60_3], "test");
    const tier3Cfg = normalizeLiveConfig({
      executionMode: "paper",
      signalEngine: "tianjin-trng",
      trngBoostMode: "booklead-3tier",
    });
    const streak4 = { prior: 4, lastMissDir: -1 as const, lastMissAt: slot2 };
    const step5Ladder = {
      ...defaultLadderState(tier3Cfg),
      currentStep: 5 as const,
    };

    nowMs = (slot3 - 2) * 1000;
    seedSlotAndBook(prewarmer, bookCache, meta3, nowMs, 0.61, 0.4);
    const prePred4 = predictor.evaluateNextSlot(
      nowMs,
      tier3Cfg,
      streak4,
      bookCache.getMarketSnapshot(slot3, nowMs)?.market ?? null,
      true,
      10,
    );
    expect(prePred4.prediction.stage).toBe("shield_wait");
    expect(prePred4.prediction.trng?.effectiveLeg).toBe("trng_shield60");
    expect(
      await exec.tryExecutePreOpen({
        owner: "paper-fus",
        paused: false,
        config: tier3Cfg,
        ladder: step5Ladder,
        risk: CLEAN_RISK,
        streakMeta: streak4,
        clob: null,
      }),
    ).toBeNull();

    // Stream 60s strong bullish 1st-minute bar [slot3, slot3 + 60) -> triggers +60s Rev25 shield_fok!
    const start1m = bar60_3.c;
    for (let s = 0; s < 60; s++) {
      const o = start1m + s * 3.0;
      const c = o + 3.0;
      nowMs = (slot3 + s) * 1000 + 200;
      hub.ingestTick("coinbase", c, nowMs, { o, h: c + 0.2, l: o - 0.1, v: 3 });
    }
    nowMs = (slot3 + 61) * 1000;
    seedSlotAndBook(prewarmer, bookCache, meta3, nowMs, 0.85, 0.16);
    const shieldRec = await exec.tryExecuteLowStreakShield({
      owner: "paper-fus",
      paused: false,
      config: tier3Cfg,
      ladder: step5Ladder,
      risk: CLEAN_RISK,
      streakMeta: streak4,
      clob: null,
    });
    expect(shieldRec).not.toBeNull();
    expect(shieldRec!.channel).toBe("shield_fok");
    expect(shieldRec!.side).toBe(1);
    expect(shieldRec!.step).toBe(5);
    expect(shieldRec!.postOnly).toBe(false);
    expect(shieldRec!.latency.hotPathRestCalls).toBe(0);

    // (d) booklead-coincide: rejects (strictly skips, NEVER buys toxic underdog) when TRNG disagrees, fires when aligned!
    const slot4 = slot1 + 900;
    const meta4 = makeSlotMeta(slot4);
    const p60_4 = makePrior60(slot4);
    hub.seedContextBars(p60_4, "test");
    for (const b of makeBullishSecBars(slot4, 51, p60_4[59].c, 1.8)) {
      nowMs = b.t * 1000 + 100;
      hub.ingestTick("coinbase", b.c, nowMs, {
        o: b.o,
        h: b.h,
        l: b.l,
        v: b.v,
      });
    }

    const coinCfg = normalizeLiveConfig({
      executionMode: "paper",
      signalEngine: "tianjin-trng",
      trngBoostMode: "booklead-coincide",
      trngCoincideTilt: 0.75,
    });

    // Lock uniform < 0.20 so UP favSide at theta=0.75 (needs u >= 0.25) MUST be rejected!
    const lowUPrewarmer = buildTrngWithUniform(
      slot4,
      (slot4 - 10) * 1000,
      (u) => u < 0.2,
    );
    const predRej = new AdvancePredictor(hub, lowUPrewarmer);
    const execRej = new ExecutionEngine(
      store,
      hub,
      bookCache,
      prewarmer,
      predRej,
      {},
      { nowMs: () => nowMs },
    );
    nowMs = (slot4 - 10) * 1000 + 200;
    seedSlotAndBook(prewarmer, bookCache, meta4, nowMs, 0.61, 0.4);
    await execRej.tryExecutePreOpen({
      owner: "paper-coin",
      paused: false,
      config: coinCfg,
      ladder: defaultLadderState(coinCfg),
      risk: CLEAN_RISK,
      streakMeta: { prior: 0, lastMissDir: 0, lastMissAt: null },
      clob: null,
    });
    nowMs = (slot4 - 9) * 1000 + 200;
    seedSlotAndBook(prewarmer, bookCache, meta4, nowMs, 0.61, 0.4);
    const rejEval = predRej.evaluateNextSlot(
      nowMs,
      coinCfg,
      { prior: 0, lastMissDir: 0, lastMissAt: null },
      bookCache.getMarketSnapshot(slot4, nowMs)?.market ?? null,
      true,
      10,
    );
    expect(rejEval.prediction.veto).toBe("trng_coincide_rejected");
    expect(rejEval.prediction.route).toBe("skip");
    expect(rejEval.prediction.side).toBe(0);
    expect(
      await execRej.tryExecutePreOpen({
        owner: "paper-coin",
        paused: false,
        config: coinCfg,
        ladder: defaultLadderState(coinCfg),
        risk: CLEAN_RISK,
        streakMeta: { prior: 0, lastMissDir: 0, lastMissAt: null },
        clob: null,
      }),
    ).toBeNull();

    // Now lock uniform >= 0.80 so UP favSide at theta=0.75 PASSES and fires!
    const highUPrewarmer = buildTrngWithUniform(
      slot4,
      (slot4 - 10) * 1000,
      (u) => u >= 0.8,
    );
    const predPass = new AdvancePredictor(hub, highUPrewarmer);
    const execPass = new ExecutionEngine(
      store,
      hub,
      bookCache,
      prewarmer,
      predPass,
      {},
      { nowMs: () => nowMs },
    );
    nowMs = (slot4 - 10) * 1000 + 200;
    seedSlotAndBook(prewarmer, bookCache, meta4, nowMs, 0.61, 0.4);
    await execPass.tryExecutePreOpen({
      owner: "paper-coin",
      paused: false,
      config: coinCfg,
      ladder: defaultLadderState(coinCfg),
      risk: CLEAN_RISK,
      streakMeta: { prior: 0, lastMissDir: 0, lastMissAt: null },
      clob: null,
    });
    nowMs = (slot4 - 9) * 1000 + 200;
    seedSlotAndBook(prewarmer, bookCache, meta4, nowMs, 0.61, 0.4);
    const coinRec = await execPass.tryExecutePreOpen({
      owner: "paper-coin",
      paused: false,
      config: coinCfg,
      ladder: defaultLadderState(coinCfg),
      risk: CLEAN_RISK,
      streakMeta: { prior: 0, lastMissDir: 0, lastMissAt: null },
      clob: null,
    });
    expect(coinRec).not.toBeNull();
    expect(coinRec!.side).toBe(1);
    expect(coinRec!.postOnly).toBe(false);
    expect(coinRec!.latency.hotPathRestCalls).toBe(0);
    expect(coinRec!.decisionReason).toContain("优势×天气共振");
    db.close();
  });

  it("supports Pause & Adjust atomic switching across 5 engines & TRNG fusion modes, plus real EIP-712 0-REST dispatch", async () => {
    const db = openDatabase(":memory:");
    let nowMs = 1_800_000_290_000;
    const ctrl = createLiveEngineController(db, {
      autoStartFeeds: false,
      nowMs: () => nowMs,
    });
    await ctrl.store.init();

    const startRes = await ctrl.handle({
      op: "start",
      executionMode: "paper",
      config: { signalEngine: "v24" },
      confirmed: true,
    });
    expect(startRes.status).toBe(200);
    expect((await ctrl.handle({ op: "pause" })).status).toBe(200);

    // Reject inverted BookLead band atomically while remaining safely paused
    const badRes = await ctrl.handle({
      op: "apply_and_resume",
      config: {
        signalEngine: "booklead-20s",
        bookLeadMinBuyPrice: 0.72,
        bookLeadMaxBuyPrice: 0.68,
      },
      confirmed: true,
    });
    expect(badRes.status).toBe(400);
    let snap = (await ctrl.getSnapshot()) as EngineSnapshot;
    expect(snap.phase).toBe("paused");
    expect(snap.config.signalEngine).toBe("v24");

    // Atomic hot-switch to booklead-20s
    const okBookLead = await ctrl.handle({
      op: "apply_and_resume",
      config: {
        signalEngine: "booklead-20s",
        bookLeadPreset: "booklead-pure",
        bookLeadMinDiff: 0.16,
        bookLeadMinBuyPrice: 0.58,
        bookLeadMaxBuyPrice: 0.68,
      },
      confirmed: true,
    });
    expect(okBookLead.status).toBe(200);
    snap = (await okBookLead.json()) as EngineSnapshot;
    expect(snap.phase).toBe("running");
    expect(snap.config.signalEngine).toBe("booklead-20s");
    expect(snap.config.bookLeadPreset).toBe("booklead-pure");

    // Atomic hot-switch across all 3 new TRNG fusion modes
    for (const mode of [
      "booklead-k1",
      "booklead-3tier",
      "booklead-coincide",
    ] as TrngBoostMode[]) {
      expect((await ctrl.handle({ op: "pause" })).status).toBe(200);
      const sw = await ctrl.handle({
        op: "apply_and_resume",
        config: {
          signalEngine: "tianjin-trng",
          trngBoostMode: mode,
          trngCoincideTilt: mode === "booklead-coincide" ? 0.5 : 0.75,
        },
        confirmed: true,
      });
      expect(sw.status).toBe(200);
      snap = (await sw.json()) as EngineSnapshot;
      expect(snap.phase).toBe("running");
      expect(snap.config.signalEngine).toBe("tianjin-trng");
      expect(snap.config.trngBoostMode).toBe(mode);
    }

    const diffs = describeConfigChanges(
      normalizeLiveConfig({
        signalEngine: "booklead-20s",
        bookLeadPreset: "booklead-balanced",
      }),
      normalizeLiveConfig({
        signalEngine: "booklead-20s",
        bookLeadPreset: "booklead-pure",
        bookLeadMaxBuyPrice: 0.7,
      }),
    );
    expect(diffs.join(" ")).toContain("BookLead20s(booklead-pure");

    // Real EIP-712 signing hot-path check (ZERO hidden REST calls, single POST /order on wire!)
    const ownerAccount = privateKeyToAccount(generatePrivateKey());
    const wallet = depositCandidates(ownerAccount.address)[0];
    const sessionKey = generatePrivateKey();
    const sessionAccount = privateKeyToAccount(sessionKey);
    const slotT = 1_800_000_300;
    const meta = makeSlotMeta(slotT);
    const wireCalls: Array<{ method: string; path: string; postOnly: unknown }> = [];
    let hotPhase = false;
    const clob = await LiveFastClob.connect({
      owner: ownerAccount.address,
      wallet,
      signer: privateKey(sessionKey),
      sessionAddress: sessionAccount.address,
      validUntil: slotT + 86400 * 30,
      fetchImpl: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const u = new URL(req.url);
        if (u.pathname.includes("/deployed")) {
          return Response.json({ deployed: true });
        }
        if (u.pathname.includes("/auth/derive-api-key") || u.pathname.includes("/auth/api-key")) {
          return Response.json({
            apiKey: "k",
            secret: Buffer.from("secret-32-bytes-for-hmac-sha256!").toString("base64"),
            passphrase: "p",
          });
        }
        if (u.pathname === "/order" && req.method === "POST") {
          const body = JSON.parse(await req.text());
          if (hotPhase) {
            wireCalls.push({ method: req.method, path: u.pathname, postOnly: body.postOnly });
          }
          return Response.json({
            success: true,
            errorMsg: "",
            status: "matched",
            orderID: "0x" + "77".repeat(32),
            makingAmount: "10",
            takingAmount: "16.3934",
            tradeIDs: [],
            transactionsHashes: [],
          });
        }
        throw new Error(`UNEXPECTED:${req.method}:${u.pathname}`);
      },
    });
    clob.prewarmSlotMeta(meta);
    hotPhase = true;

    const liveRes = await clob.submitOrderFast({
      slotT,
      meta,
      tokenId: meta.upTokenId,
      orderType: "FOK",
      postOnly: false,
      amountUsd: 10,
      maxSpendUsd: 10.5,
      limitPrice: 0.63,
    });
    expect(liveRes.status).toBe("filled");
    expect(liveRes.hotPathRestCalls).toBe(0);
    expect(wireCalls.length).toBe(1);
    expect(wireCalls[0].method).toBe("POST");
    expect(wireCalls[0].path).toBe("/order");
    expect(wireCalls[0].postOnly).toBeFalsy();

    ctrl.shutdown();
    clob.close();
    db.close();
  });
});

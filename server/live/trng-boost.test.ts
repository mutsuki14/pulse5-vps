import { describe, expect, it } from "vitest";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { privateKey } from "@polymarket/client/viem";
import { openDatabase } from "../../scripts/sqlite.mjs";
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
  TRNG_BOOST_PRESETS,
  computeTiltedUpProb,
  evaluateTrngBoostPreOpen,
  evaluateTrngShield60Gate,
  sampleTiltedDirection,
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
import {
  TrngEntropyPrewarmer,
  verifyTrngSignalDigest,
} from "./trng-prewarmer";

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

function makePrior60(targetT: number): Bar[] {
  const bars: Bar[] = [];
  let px = 65_000;
  for (let i = 0; i < 60; i++) {
    const t = targetT - (61 - i) * 60;
    const o = px;
    const wave = Math.sin(i / 4) * 18 + 3;
    const c = o + wave;
    bars.push({ t, o, h: Math.max(o, c) + 5, l: Math.min(o, c) - 5, c, v: 25 });
    px = c;
  }
  return bars;
}

function makeBullishSecBars(
  targetT: number,
  count: number,
  startPx = 65_000,
  step = 0.75,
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
    conditionId: `0x${slotT.toString(16).padStart(64, "b")}`,
    upTokenId: `${slotT}701`,
    downTokenId: `${slotT}702`,
    version: "v2",
    tickSize: 0.01,
    minOrderSize: 5,
    negRisk: false,
    fee: { rate: 0.05, exponent: 1, takerOnly: true },
  };
}

/** Deterministic PRNG (Mulberry32) for reproducible 20,000-sample statistical tests. */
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

describe("Pulse5 v3.6.0 TianjinTRNG 5-Mode Boost Suite (Zero-REST, Zero-Maker)", () => {
  it("preserves exact MSB parity at theta=0.5, matches sigmoid(gamma*logit(p)) bit-for-bit, and hits exact statistical tilt frequencies", () => {
    expect(LIVE_ENGINE_VERSION).toBe("3.6.0");
    expect(DEFAULT_LIVE_CONFIG.signalEngine).toBe("v24");
    expect(DEFAULT_LIVE_CONFIG.trngBoostMode).toBe("balanced-boost");
    expect(DEFAULT_LIVE_CONFIG.trngBoostMaxBuyPrice).toBe(0.72);
    expect(DEFAULT_LIVE_CONFIG.trngMinBuyPrice).toBe(0.45);
    expect(DEFAULT_LIVE_CONFIG.trngMaxBuyPrice).toBe(0.55);

    // Seamless v3.5.0 config migration -> fills trngBoostMode & trngBoostMaxBuyPrice cleanly.
    const migrated = normalizeLiveConfig({
      signalEngine: "tianjin-trng",
      trngMinBuyPrice: 0.45,
      trngMaxBuyPrice: 0.55,
    });
    expect(migrated.trngBoostMode).toBe("balanced-boost");
    expect(migrated.trngBoostMaxBuyPrice).toBe(0.72);

    // Effective lead window & +60s shield helper checks
    expect(
      effectivePreOpenLeadSec({
        signalEngine: "tianjin-trng",
        trngBoostMode: "early45",
        leadSec: 2,
      }),
    ).toBe(45);
    expect(
      effectivePreOpenLeadSec({
        signalEngine: "tianjin-trng",
        trngBoostMode: "balanced-boost",
        leadSec: 2,
      }),
    ).toBe(2);
    expect(
      engineUsesShield60({
        signalEngine: "tianjin-trng",
        trngBoostMode: "balanced-boost",
      }),
    ).toBe(true);
    expect(
      engineUsesShield60({
        signalEngine: "tianjin-trng",
        trngBoostMode: "pure-shield",
      }),
    ).toBe(true);
    expect(
      engineUsesShield60({
        signalEngine: "tianjin-trng",
        trngBoostMode: "low-bleed",
      }),
    ).toBe(true);
    expect(
      engineUsesShield60({
        signalEngine: "tianjin-trng",
        trngBoostMode: "early45",
      }),
    ).toBe(false);
    expect(
      engineUsesShield60({
        signalEngine: "tianjin-trng",
        trngBoostMode: "classic",
      }),
    ).toBe(false);

    // Validate trngBoostMaxBuyPrice bounds
    expect(
      validatePriceBands({
        trngMinBuyPrice: 0.45,
        trngMaxBuyPrice: 0.55,
        trngBoostMaxBuyPrice: 0.72,
        volRevMinBuyPrice: 0.45,
        volRevMaxBuyPrice: 0.7,
      }),
    ).toBe("");
    expect(
      validatePriceBands({
        trngMinBuyPrice: 0.45,
        trngMaxBuyPrice: 0.55,
        trngBoostMaxBuyPrice: 0.5,
        volRevMinBuyPrice: 0.45,
        volRevMaxBuyPrice: 0.7,
      }),
    ).toContain("增效最高买价");

    // 1. Bit-exact parity between `sampleTiltedDirection(rec.uniform, 0.5)` and cryptographic HKDF-SHA512 MSB across 2,000 live signals
    const prewarmer = new TrngEntropyPrewarmer({ nowMs: () => 1800050000000 });
    for (let i = 0; i < 2000; i++) {
      const rec = prewarmer.getOrLockSlotSignal(
        1800050100 + i * 300,
        1800050000000,
        null,
      );
      expect(verifyTrngSignalDigest(rec)).toBe(true);
      expect(sampleTiltedDirection(rec.uniform, 0.5)).toBe(rec.side);
    }

    // 2. Exact mathematical parity with Python `sigmoid(gamma * logit_arr(p))` across gammas & probabilities
    for (const p of [0.15, 0.35, 0.48, 0.5, 0.57, 0.65, 0.82]) {
      for (const gamma of [0, 1, 2, 3, 4]) {
        const expected =
          gamma === 0
            ? 0.5
            : 1 / (1 + Math.exp(-gamma * Math.log(p / (1 - p))));
        expect(Math.abs(computeTiltedUpProb(p, gamma) - expected)).toBeLessThan(
          1e-14,
        );
      }
    }

    // 3. Statistical tilt verification across 20,000 draws: empirical UP rate == thetaUp
    const rand = mulberry32(20260102);
    for (const theta of [0.25, 0.5, 0.68, 0.85]) {
      let ups = 0;
      const N = 20_000;
      for (let i = 0; i < N; i++) {
        if (sampleTiltedDirection(rand(), theta) === 1) ups++;
      }
      expect(Math.abs(ups / N - theta)).toBeLessThan(0.015);
    }
  });

  it("matches v5-trng-boost-lab Python reference rules across all 5 modes, priors, toxic-flip, and +60s shield gate with 0 mismatches", () => {
    const modes: TrngBoostMode[] = [
      "balanced-boost",
      "pure-shield",
      "low-bleed",
      "early45",
      "classic",
    ];
    const priors = [0, 1, 2, 3];
    const pUps = [0.32, 0.5, 0.66];
    const uniforms = [0.12, 0.38, 0.62, 0.91];
    const books: Array<[number, number]> = [
      [0.39, 0.63],
      [0.5, 0.51],
      [0.64, 0.38],
      [0.75, 0.27],
    ];

    let checked = 0;
    for (const mode of modes) {
      const rule = TRNG_BOOST_PRESETS[mode];
      for (const prior of priors) {
        for (const pUp of pUps) {
          const open25Side: Direction = pUp >= 0.5 ? 1 : -1;
          for (const u of uniforms) {
            const rawSide: Direction = u >= 0.5 ? 1 : -1;
            for (const [askUp, askDown] of books) {
              checked++;
              const dec = evaluateTrngBoostPreOpen({
                mode,
                uniform: u,
                rawSide,
                prior,
                open25ProbUp: pUp,
                open25Side,
                askUp,
                askDown,
                minBuyPrice: 0.45,
                maxBuyPrice: 0.55,
                boostMaxBuyPrice: 0.72,
              });

              // Independent Python-equivalent reference logic (`exp2b_real_pm_oos_mc200.py`)
              if (prior >= rule.shield60Prior) {
                expect(dec.action).toBe("wait_shield60");
                expect(dec.leg).toBe("trng_shield60");
                continue;
              }
              if (prior >= rule.preOpenShieldPrior) {
                expect(dec.action).toBe("order");
                expect(dec.leg).toBe("trng_preopen_shield");
                expect(dec.side).toBe(open25Side);
                expect(dec.maxPrice).toBe(0.72);
                continue;
              }
              const refTh =
                rule.gamma > 0
                  ? 1 / (1 + Math.exp(-rule.gamma * Math.log(pUp / (1 - pUp))))
                  : 0.5;
              let refSide: Direction = u >= 1 - refTh ? 1 : -1;
              let refFlip = false;
              if (rule.toxicFlipAsk > 0) {
                const pickedAsk = refSide === 1 ? askUp : askDown;
                if (pickedAsk < rule.toxicFlipAsk - 1e-9) {
                  refSide = (refSide === 1 ? -1 : 1) as Direction;
                  refFlip = true;
                }
              }
              expect(dec.action).toBe("order");
              expect(dec.side).toBe(refSide);
              expect(dec.flippedFromToxic).toBe(refFlip);
              expect(dec.minPrice).toBe(
                mode === "pure-shield" ? 0.42 : 0.45,
              );
              expect(dec.maxPrice).toBe(
                rule.usesBoostMaxBuyPrice ? 0.72 : 0.55,
              );
            }
          }
        }
      }
    }
    expect(checked).toBe(5 * 4 * 3 * 4 * 4);

    // Shield60 frozen gate checks (p>=0.85, |z|>=1.0, wick<=0.35, flips<=0.78)
    expect(
      evaluateTrngShield60Gate(
        { prob: 0.88, azRev: 1.35, oppWickRatio: 0.2, flips15: 0.5 },
        "balanced-boost",
      ).ok,
    ).toBe(true);
    expect(
      evaluateTrngShield60Gate(
        { prob: 0.84, azRev: 1.35, oppWickRatio: 0.2, flips15: 0.5 },
        "balanced-boost",
      ).ok,
    ).toBe(false);
    expect(
      evaluateTrngShield60Gate(
        { prob: 0.9, azRev: 0.95, oppWickRatio: 0.2, flips15: 0.5 },
        "low-bleed",
      ).ok,
    ).toBe(false);
    expect(
      evaluateTrngShield60Gate(
        { prob: 0.9, azRev: 1.4, oppWickRatio: 0.36, flips15: 0.5 },
        "pure-shield",
      ).ok,
    ).toBe(false);
  });

  it("early45 fires at t=-45s within 45-55c balanced band (strictly FOK/FAK, postOnly=false, 0 REST) even when leadSec=2 and SignalHub is offline", async () => {
    const slotT = 1800060000;
    const now = (slotT - 45) * 1000;
    const db = openDatabase(":memory:");
    const store = new LiveStore(db);
    await store.init();

    const hub = new SignalHub({ nowMs: () => now, enableBitstamp: false });
    const cache = new BookCache({ nowMs: () => now, webSocketCtor: undefined });
    const prewarmer = new SlotPrewarmer(cache, { nowMs: () => now });
    const trng = new TrngEntropyPrewarmer({
      nowMs: () => now,
      randomBytesFn: () => Buffer.alloc(32, 0x99),
      hrtimeFn: () => 45000n,
    });
    trng.seedWarmFactors({
      weather: { ok: true, source: "open-meteo", tempMaxC: 2.0, forecastDateBjt: "2027-01-02" },
    });
    const meta = makeSlotMeta(slotT);
    prewarmer.seedSlotContext({
      meta,
      slug: `btc-updown-5m-${slotT}`,
      acceptingOrders: true,
      warmedAtMs: now - 60_000,
      warmedInMs: 40,
    });
    prewarmer.seedWarmHealth({
      clock: { synced: true, driftMs: 4, rttMs: 12, checkedAtMs: now, source: "binance" },
      keepAliveWarm: true,
    });
    cache.seedBookSnapshot(slotT, meta.upTokenId, [{ price: 0.49, size: 150 }], [{ price: 0.51, size: 300 }]);
    cache.seedBookSnapshot(slotT, meta.downTokenId, [{ price: 0.49, size: 150 }], [{ price: 0.51, size: 300 }]);

    const predictor = new AdvancePredictor(hub, trng);
    const engine = new ExecutionEngine(store, hub, cache, prewarmer, predictor, {}, { nowMs: () => now });

    // Classic mode MUST NOT fire at t=-45s when leadSec=2!
    const classicCfg = normalizeLiveConfig({
      executionMode: "paper",
      signalEngine: "tianjin-trng",
      trngBoostMode: "classic",
      leadSec: 2,
    });
    const classicEarly = await engine.tryExecutePreOpen({
      owner: "paper-early",
      paused: false,
      config: classicCfg,
      ladder: defaultLadderState(classicCfg),
      risk: CLEAN_RISK,
      streakMeta: { prior: 0, lastMissDir: 0, lastMissAt: null },
      clob: null,
    });
    expect(classicEarly).toBeNull();

    // early45 fires immediately at t=-45s as pure FOK (NEVER Maker!), 0 hot-path REST, even with SignalHub offline!
    const earlyCfg = normalizeLiveConfig({
      executionMode: "paper",
      signalEngine: "tianjin-trng",
      trngBoostMode: "early45",
      leadSec: 2,
      enableMaker: true, // Even if global enableMaker=true, TRNG MUST NEVER place Maker!
    });
    const rec = await engine.tryExecutePreOpen({
      owner: "paper-early",
      paused: false,
      config: earlyCfg,
      ladder: defaultLadderState(earlyCfg),
      risk: CLEAN_RISK,
      streakMeta: { prior: 0, lastMissDir: 0, lastMissAt: null },
      clob: null,
    });
    expect(rec).not.toBeNull();
    expect(rec!.signalEngine).toBe("tianjin-trng");
    expect(rec!.orderType).toBe("FOK");
    expect(rec!.postOnly).toBe(false);
    expect(rec!.status).toBe("filled");
    expect(rec!.decisionReason).toContain("early45");
    expect(rec!.decisionReason).toContain("提前45s均衡");
    expect(rec!.latency.hotPathRestCalls).toBe(0);
    expect(rec!.latency.localTotalMs).toBeLessThan(15);

    db.close();
  });

  it("balanced-boost & pure-shield execute toxic-flip (<42c), 2-loss pre-open shield (skips safely if SignalHub offline), and 3-loss/2-loss +60s confirmation shield (0 REST)", async () => {
    const db = openDatabase(":memory:");
    const store = new LiveStore(db);
    await store.init();

    // --- Part A: Toxic-flip (<42c) flips direction to opposite side <= 72c ---
    const slotA = 1800072000;
    let now = (slotA - 2) * 1000;
    const hubA = new SignalHub({ nowMs: () => now, enableBitstamp: false });
    const cacheA = new BookCache({ nowMs: () => now, webSocketCtor: undefined });
    const preA = new SlotPrewarmer(cacheA, { nowMs: () => now });
    const trngA = new TrngEntropyPrewarmer({
      nowMs: () => now,
      randomBytesFn: () => Buffer.alloc(32, 0x22),
      hrtimeFn: () => 22222n,
    });
    trngA.seedWarmFactors({
      weather: { ok: true, source: "open-meteo", tempMaxC: 1.5, forecastDateBjt: "2027-01-02" },
    });
    const rawLocked = trngA.getOrLockSlotSignal(slotA, now, null);
    const metaA = makeSlotMeta(slotA);
    preA.seedSlotContext({
      meta: metaA,
      slug: `btc-updown-5m-${slotA}`,
      acceptingOrders: true,
      warmedAtMs: now - 30_000,
      warmedInMs: 30,
    });
    preA.seedWarmHealth({
      clock: { synced: true, driftMs: 3, rttMs: 11, checkedAtMs: now, source: "binance" },
      keepAliveWarm: true,
    });
    // Make the raw-drawn side toxic (0.37 < 0.42) and opposite side healthy (0.64 <= 0.72)!
    const upAsk = rawLocked.side === 1 ? 0.37 : 0.64;
    const dnAsk = rawLocked.side === -1 ? 0.37 : 0.64;
    cacheA.seedBookSnapshot(slotA, metaA.upTokenId, [{ price: upAsk - 0.02, size: 150 }], [{ price: upAsk, size: 300 }]);
    cacheA.seedBookSnapshot(slotA, metaA.downTokenId, [{ price: dnAsk - 0.02, size: 150 }], [{ price: dnAsk, size: 300 }]);

    const predA = new AdvancePredictor(hubA, trngA);
    const engA = new ExecutionEngine(store, hubA, cacheA, preA, predA, {}, { nowMs: () => now });
    const pureShieldCfg = normalizeLiveConfig({
      executionMode: "paper",
      signalEngine: "tianjin-trng",
      trngBoostMode: "pure-shield",
      trngBoostMaxBuyPrice: 0.72,
    });
    const flipRec = await engA.tryExecutePreOpen({
      owner: "paper-flip",
      paused: false,
      config: pureShieldCfg,
      ladder: defaultLadderState(pureShieldCfg),
      risk: CLEAN_RISK,
      streakMeta: { prior: 0, lastMissDir: 0, lastMissAt: null },
      clob: null,
    });
    expect(flipRec).not.toBeNull();
    expect(flipRec!.side).toBe(rawLocked.side === 1 ? -1 : 1);
    expect(flipRec!.postOnly).toBe(false);
    expect(flipRec!.limitPrice).toBe(0.72);
    expect(flipRec!.decisionReason).toContain("极毒翻转");
    expect(flipRec!.latency.hotPathRestCalls).toBe(0);

    // --- Part B: 2-loss pre-open shield MUST skip cleanly when SignalHub is offline (never blind-fire shield!) ---
    const slotB = 1800072300;
    now = (slotB - 2) * 1000;
    const metaB = makeSlotMeta(slotB);
    preA.seedSlotContext({
      meta: metaB,
      slug: `btc-updown-5m-${slotB}`,
      acceptingOrders: true,
      warmedAtMs: now - 30_000,
      warmedInMs: 30,
    });
    cacheA.seedBookSnapshot(slotB, metaB.upTokenId, [{ price: 0.50, size: 150 }], [{ price: 0.52, size: 300 }]);
    cacheA.seedBookSnapshot(slotB, metaB.downTokenId, [{ price: 0.48, size: 150 }], [{ price: 0.50, size: 300 }]);
    const blindSkip = await engA.tryExecutePreOpen({
      owner: "paper-shield2",
      paused: false,
      config: pureShieldCfg,
      ladder: { ...defaultLadderState(pureShieldCfg), currentStep: 3 },
      risk: { ...CLEAN_RISK, consecutiveLosses: 2, execPriorTier: 2 },
      streakMeta: { prior: 2, lastMissDir: 1, lastMissAt: slotA },
      clob: null,
    });
    expect(blindSkip).toBeNull();

    // Now seed live bullish SignalHub -> 2-loss pre-open shield fires UP immediately with 0 REST!
    const p60B = makePrior60(slotB);
    hubA.seedContextBars(p60B, "test");
    for (const b of makeBullishSecBars(slotB, 58, p60B[59].c, 0.8)) {
      now = b.t * 1000 + 100;
      hubA.ingestTick("coinbase", b.c, now, { o: b.o, h: b.h, l: b.l, v: b.v });
    }
    now = (slotB - 2) * 1000;
    preA.seedWarmHealth({
      clock: { synced: true, driftMs: 3, rttMs: 11, checkedAtMs: now, source: "binance" },
      keepAliveWarm: true,
    });
    cacheA.seedBookSnapshot(slotB, metaB.upTokenId, [{ price: 0.58, size: 150 }], [{ price: 0.60, size: 300 }]);
    cacheA.seedBookSnapshot(slotB, metaB.downTokenId, [{ price: 0.39, size: 150 }], [{ price: 0.41, size: 300 }]);

    const balCfg = normalizeLiveConfig({
      executionMode: "paper",
      signalEngine: "tianjin-trng",
      trngBoostMode: "balanced-boost",
      trngBoostMaxBuyPrice: 0.72,
      shieldMaxBuyPrice: 0.9,
    });
    const shield2Rec = await engA.tryExecutePreOpen({
      owner: "paper-shield2",
      paused: false,
      config: balCfg,
      ladder: { ...defaultLadderState(balCfg), currentStep: 3 },
      risk: { ...CLEAN_RISK, consecutiveLosses: 2, execPriorTier: 2 },
      streakMeta: { prior: 2, lastMissDir: -1, lastMissAt: slotA },
      clob: null,
    });
    expect(shield2Rec).not.toBeNull();
    expect(shield2Rec!.side).toBe(1);
    expect(shield2Rec!.decisionReason).toContain("2错盘前护盾");
    expect(shield2Rec!.latency.hotPathRestCalls).toBe(0);

    // --- Part C: 3-loss balanced-boost (and 2-loss low-bleed) enters shield_wait pre-open & fires +60s Rev25 shield_fok ---
    const slotC = 1800072600;
    const p60C = makePrior60(slotC);
    const bar60C: Bar = {
      t: slotC - 60,
      o: p60C[59].c,
      h: p60C[59].c + 12,
      l: p60C[59].c - 2,
      c: p60C[59].c + 10,
      v: 30,
    };
    hubA.seedContextBars([...p60C, bar60C], "test");
    const metaC = makeSlotMeta(slotC);
    now = (slotC - 2) * 1000;
    preA.seedSlotContext({
      meta: metaC,
      slug: `btc-updown-5m-${slotC}`,
      acceptingOrders: true,
      warmedAtMs: now - 30_000,
      warmedInMs: 30,
    });
    preA.seedWarmHealth({
      clock: { synced: true, driftMs: 3, rttMs: 11, checkedAtMs: now, source: "binance" },
      keepAliveWarm: true,
    });

    // At prior=3, balanced-boost MUST enter `shield_wait` and skip pre-open!
    const waitPred = predA.evaluateNextSlot(
      now,
      balCfg,
      { prior: 3, lastMissDir: 1, lastMissAt: slotB },
      null,
      true,
      10,
    );
    expect(waitPred.prediction.stage).toBe("shield_wait");
    expect(waitPred.prediction.trng?.effectiveLeg).toBe("trng_shield60");
    const skippedPre3 = await engA.tryExecutePreOpen({
      owner: "paper-shield3",
      paused: false,
      config: balCfg,
      ladder: { ...defaultLadderState(balCfg), currentStep: 4 },
      risk: { ...CLEAN_RISK, consecutiveLosses: 3, execPriorTier: 3 },
      streakMeta: { prior: 3, lastMissDir: 1, lastMissAt: slotB },
      clob: null,
    });
    expect(skippedPre3).toBeNull();
    expect(engA.hasFired(slotC)).toBe(false);

    // At prior=2, low-bleed ALSO enters `shield_wait` immediately!
    const lowBleedCfg = normalizeLiveConfig({
      executionMode: "paper",
      signalEngine: "tianjin-trng",
      trngBoostMode: "low-bleed",
      shieldMaxBuyPrice: 0.9,
    });
    const waitLowBleed = predA.evaluateNextSlot(
      now,
      lowBleedCfg,
      { prior: 2, lastMissDir: 1, lastMissAt: slotB },
      null,
      true,
      10,
    );
    expect(waitLowBleed.prediction.stage).toBe("shield_wait");

    // Stream 60s strong bullish 1st-minute bar [slotC, slotC + 60) -> triggers +60s Rev25 shield_fok at t+61s!
    const start1m = bar60C.c;
    for (let s = 0; s < 60; s++) {
      const o = start1m + s * 3.0;
      const c = o + 3.0;
      now = (slotC + s) * 1000 + 200;
      hubA.ingestTick("coinbase", c, now, { o, h: c + 0.2, l: o - 0.1, v: 3 });
    }
    now = (slotC + 61) * 1000;
    cacheA.seedBookSnapshot(slotC, metaC.upTokenId, [{ price: 0.85, size: 300 }], [{ price: 0.86, size: 500 }]);
    cacheA.seedBookSnapshot(slotC, metaC.downTokenId, [{ price: 0.13, size: 300 }], [{ price: 0.15, size: 500 }]);

    const shield60Rec = await engA.tryExecuteLowStreakShield({
      owner: "paper-shield3",
      paused: false,
      config: balCfg,
      ladder: { ...defaultLadderState(balCfg), currentStep: 4 },
      risk: { ...CLEAN_RISK, consecutiveLosses: 3, execPriorTier: 3 },
      streakMeta: { prior: 3, lastMissDir: 1, lastMissAt: slotB },
      clob: null,
    });
    expect(shield60Rec).not.toBeNull();
    expect(shield60Rec!.signalEngine).toBe("tianjin-trng");
    expect(shield60Rec!.channel).toBe("shield_fok");
    expect(shield60Rec!.orderType).toBe("FOK");
    expect(shield60Rec!.postOnly).toBe(false);
    expect(shield60Rec!.side).toBe(1);
    expect(shield60Rec!.limitPrice).toBe(0.9);
    expect(shield60Rec!.decisionReason).toContain("TianjinTRNG(balanced-boost) +60s护盾");
    expect(shield60Rec!.latency.hotPathRestCalls).toBe(0);

    db.close();
  });

  it("supports Pause & Adjust atomic hot-switching across all 5 TianjinTRNG boost modes and dispatches real EIP-712 CLOB orders with 0 hidden REST", async () => {
    const db = openDatabase(":memory:");
    const ctrl = createLiveEngineController(db, {
      autoStartFeeds: false,
      nowMs: () => 1800080000000,
    });
    await ctrl.store.init();

    // Start in tianjin-trng balanced-boost
    const rStart = await ctrl.handle({
      op: "start",
      executionMode: "paper",
      config: { signalEngine: "tianjin-trng", trngBoostMode: "balanced-boost" },
      confirmed: true,
    });
    expect(rStart.status).toBe(200);

    // Pause -> reject inverted boost cap atomically
    expect((await ctrl.handle({ op: "pause" })).status).toBe(200);
    const bad = await ctrl.handle({
      op: "apply_and_resume",
      config: {
        signalEngine: "tianjin-trng",
        trngBoostMode: "low-bleed",
        trngMinBuyPrice: 0.74,
        trngBoostMaxBuyPrice: 0.72,
      },
      confirmed: true,
    });
    expect(bad.status).toBe(400);
    let snap = (await ctrl.getSnapshot()) as EngineSnapshot;
    expect(snap.phase).toBe("paused");
    expect(snap.config.trngBoostMode).toBe("balanced-boost");

    // Hot-switch cleanly across early45 -> pure-shield -> low-bleed -> classic
    for (const nextMode of [
      "early45",
      "pure-shield",
      "low-bleed",
      "classic",
    ] as const) {
      const prevCfg = (await ctrl.getSnapshot()).config;
      const res = await ctrl.handle({
        op: "apply_and_resume",
        config: {
          signalEngine: "tianjin-trng",
          trngBoostMode: nextMode,
          trngBoostMaxBuyPrice: 0.74,
        },
        confirmed: true,
      });
      expect(res.status).toBe(200);
      snap = (await res.json()) as EngineSnapshot;
      expect(snap.phase).toBe("running");
      expect(snap.config.trngBoostMode).toBe(nextMode);
      const diffs = describeConfigChanges(prevCfg, snap.config);
      expect(diffs.some((d) => d.includes("TRNG 模式"))).toBe(true);
      expect((await ctrl.handle({ op: "pause" })).status).toBe(200);
    }

    // Real EIP-712 LiveFastClob zero-REST assertion for both `balanced-boost` & `early45`
    const ownerAcct = privateKeyToAccount(generatePrivateKey());
    const sessionKeyHex = generatePrivateKey();
    const sessionAcct = privateKeyToAccount(sessionKeyHex);
    const depositWallet = depositCandidates(ownerAcct.address)[0];

    const hotWireCalls: Array<{ method: string; path: string; postOnly: unknown }> = [];
    let hotPhase = false;
    const clob = await LiveFastClob.connect({
      owner: ownerAcct.address,
      wallet: depositWallet,
      signer: privateKey(sessionKeyHex),
      sessionAddress: sessionAcct.address,
      validUntil: 1800080000 + 86400 * 30,
      fetchImpl: async (input, init) => {
        const req = new Request(input, init);
        const u = new URL(req.url);
        if (u.pathname.includes("/deployed")) return Response.json({ deployed: true });
        if (u.pathname.includes("/auth/")) {
          return Response.json({
            apiKey: "k",
            secret: Buffer.from("0123456789abcdef0123456789abcdef").toString("base64"),
            passphrase: "p",
          });
        }
        if (u.pathname === "/order" && req.method === "POST") {
          const body = (await req.json()) as Record<string, unknown>;
          if (hotPhase) {
            hotWireCalls.push({
              method: req.method,
              path: u.pathname,
              postOnly: body.postOnly,
            });
          }
          return Response.json({
            success: true,
            errorMsg: "",
            status: "matched",
            orderID: "0x" + "66".repeat(32),
            makingAmount: "10",
            takingAmount: "19",
            tradeIDs: [],
            transactionsHashes: [],
          });
        }
        throw new Error(`UNEXPECTED:${req.method}:${u.pathname}`);
      },
    });

    const store = new LiveStore(db);
    hotPhase = true;
    for (const [idx, mode, secBefore] of [
      [0, "balanced-boost", 2],
      [1, "early45", 45],
    ] as const) {
      const slotT = 1800090000 + idx * 300;
      let now = (slotT - secBefore) * 1000;
      const hub = new SignalHub({ nowMs: () => now, enableBitstamp: false });
      const cache = new BookCache({ nowMs: () => now, webSocketCtor: undefined });
      const pre = new SlotPrewarmer(cache, { nowMs: () => now });
      const trngPre = new TrngEntropyPrewarmer({ nowMs: () => now });
      trngPre.seedWarmFactors({
        weather: { ok: true, source: "open-meteo", tempMaxC: 2.5, forecastDateBjt: "2027-01-02" },
      });
      const meta = makeSlotMeta(slotT);
      clob.prewarmSlotMeta(meta);
      if (mode === "balanced-boost") {
        const p60 = makePrior60(slotT);
        hub.seedContextBars(p60, "test");
        for (const b of makeBullishSecBars(slotT, 58, p60[59].c, 0.7)) {
          now = b.t * 1000 + 100;
          hub.ingestTick("coinbase", b.c, now, { o: b.o, h: b.h, l: b.l, v: b.v });
        }
        now = (slotT - secBefore) * 1000;
      }
      pre.seedSlotContext({
        meta,
        slug: `btc-updown-5m-${slotT}`,
        acceptingOrders: true,
        warmedAtMs: now - 40_000,
        warmedInMs: 45,
      });
      pre.seedWarmHealth({
        account: { checkedAtMs: now - 3000, balanceUsd: 5000, allowanceOk: true, closeOnly: false, validUntil: slotT + 86400 },
        region: { checkedAtMs: now - 3000, country: "NZ", blocked: false, allowed: true, error: null },
        clock: { synced: true, driftMs: 3, rttMs: 14, checkedAtMs: now, source: "binance" },
        keepAliveWarm: true,
      });
      cache.seedBookSnapshot(slotT, meta.upTokenId, [{ price: 0.49, size: 150 }], [{ price: 0.51, size: 300 }]);
      cache.seedBookSnapshot(slotT, meta.downTokenId, [{ price: 0.49, size: 150 }], [{ price: 0.51, size: 300 }]);

      const predictor = new AdvancePredictor(hub, trngPre);
      const exec = new ExecutionEngine(store, hub, cache, pre, predictor, {}, { nowMs: () => now });
      const cfg = normalizeLiveConfig({
        executionMode: "live",
        signalEngine: "tianjin-trng",
        trngBoostMode: mode,
      });
      const rec = await exec.tryExecutePreOpen({
        owner: ownerAcct.address,
        paused: false,
        config: cfg,
        ladder: defaultLadderState(cfg),
        risk: CLEAN_RISK,
        streakMeta: { prior: 0, lastMissDir: 0, lastMissAt: null },
        clob,
      });
      expect(rec).not.toBeNull();
      expect(rec!.status).toBe("filled");
      expect(rec!.postOnly).toBe(false);
      expect(rec!.latency.hotPathRestCalls).toBe(0);
    }

    expect(hotWireCalls.length).toBe(2);
    expect(hotWireCalls.every((c) => c.method === "POST" && c.path === "/order" && !c.postOnly)).toBe(true);

    ctrl.shutdown();
    clob.close();
    db.close();
  });
});

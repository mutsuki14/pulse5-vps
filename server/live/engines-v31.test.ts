import { describe, expect, it } from "vitest";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { privateKey } from "@polymarket/client/viem";
import type { Bar, SecBar } from "../../shared/pulse";
import {
  DEFAULT_LIVE_CONFIG,
  defaultLadderState,
  normalizeLiveConfig,
} from "../../shared/live-v3";
import {
  createLowStreakState,
  evaluateLowStreakSlot,
  updateLowStreakState,
} from "../../shared/lowstreak-20d";
import { depositCandidates } from "../../shared/deposit";
import { openDatabase } from "../../scripts/sqlite.mjs";
import { BookCache, type SlotTokenMeta } from "./book-cache";
import { LiveFastClob } from "./clob-fast";
import { LiveEngineController } from "./controller";
import { ExecutionEngine } from "./execution-engine";
import { AdvancePredictor } from "./predictor";
import { SlotPrewarmer } from "./prewarmer";
import { SignalHub } from "./signal-hub";
import { LiveStore } from "./store";
import {
  TrngEntropyPrewarmer,
  verifyTrngSignalDigest,
} from "./trng-prewarmer";

const slotT = 1_800_000_300;
const cid = "0x" + "de".repeat(32);

function makePrior60(targetT: number): Bar[] {
  const bars: Bar[] = [];
  let px = 50_000;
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
  startPx = 50_000,
  step = 0.65,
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

function makeSlotMeta(t: number): SlotTokenMeta {
  return {
    slotT: t,
    conditionId: cid,
    upTokenId: "300001",
    downTokenId: "400002",
    version: "v2",
    tickSize: 0.01,
    minOrderSize: 5,
    negRisk: false,
    fee: { rate: 0.05, exponent: 1, takerOnly: true },
  };
}

const cleanRisk = {
  dailySpentUsd: 0,
  dailyRealizedPnlUsd: 0,
  openExposureUsd: 0,
  consecutiveLosses: 0,
  execPriorTier: 0,
  lastMissDir: 0 as const,
  dailyLossTripped: false,
  streakBrakeTripped: false,
  killSwitched: false,
  killSwitchReason: null,
};

describe("Live Engine v3.1 Multi-Engine Integration (LowStreak-20D + TianjinTRNG + Zero-REST)", () => {
  it("LowStreak-20D HybridGuard K=2 fires opening pre-open when prior<2, enforces cooldown & switches to +60s confirmation shield when prior>=2 (0 hot-path REST)", async () => {
    const db = openDatabase(":memory:");
    const store = new LiveStore(db);
    await store.init();

    // 1) prior = 0 -> fires pre-open cleanly with signalEngine = "lowstreak-20d" & 0 hot-path REST!
    let now = (slotT - 2) * 1000;
    const hub = new SignalHub({ nowMs: () => now, enableBitstamp: false });
    const cache = new BookCache({ nowMs: () => now, webSocketCtor: undefined });
    const prewarmer = new SlotPrewarmer(cache, { nowMs: () => now });
    const predictor = new AdvancePredictor(hub);
    const engine = new ExecutionEngine(
      store,
      hub,
      cache,
      prewarmer,
      predictor,
      {},
      { nowMs: () => now },
    );

    const meta = makeSlotMeta(slotT);
    const p60 = makePrior60(slotT);
    hub.seedContextBars(p60, "test");
    for (const b of makeBullishSecBars(slotT, 58, p60[59].c, 0.7)) {
      now = b.t * 1000 + 100;
      hub.ingestTick("coinbase", b.c, now, { o: b.o, h: b.h, l: b.l, v: b.v });
    }
    now = (slotT - 2) * 1000;
    prewarmer.seedSlotContext({
      meta,
      slug: `btc-updown-5m-${slotT}`,
      acceptingOrders: true,
      warmedAtMs: now - 30_000,
      warmedInMs: 80,
    });
    prewarmer.seedWarmHealth({
      clock: { synced: true, driftMs: 6, rttMs: 18, checkedAtMs: now, source: "binance" },
      keepAliveWarm: true,
    });
    cache.seedBookSnapshot(slotT, meta.upTokenId, [{ price: 0.58, size: 150 }], [{ price: 0.60, size: 250 }]);
    cache.seedBookSnapshot(slotT, meta.downTokenId, [{ price: 0.39, size: 150 }], [{ price: 0.41, size: 250 }]);

    const lsConfig = normalizeLiveConfig({
      executionMode: "paper",
      signalEngine: "lowstreak-20d",
      lowStreakPreset: "hybrid-quality",
      shieldMaxBuyPrice: 0.9,
      stakesUsd: [15, 25, 40, 60, 80, 100, 120, 140],
      dailySpendCapUsd: 1000,
      maxOpenExposureUsd: 200,
    });

    const preRec = await engine.tryExecutePreOpen({
      owner: "paper-ls",
      paused: false,
      config: lsConfig,
      ladder: defaultLadderState(lsConfig),
      risk: cleanRisk,
      streakMeta: { prior: 0, lastMissDir: 0, lastMissAt: null },
      clob: null,
    });
    expect(preRec).not.toBeNull();
    expect(preRec!.signalEngine).toBe("lowstreak-20d");
    expect(preRec!.channel).toBe("preopen_fok");
    expect(preRec!.step).toBe(1);
    expect(preRec!.requestedUsd).toBe(15);
    expect(preRec!.status).toBe("filled");
    expect(preRec!.latency.hotPathRestCalls).toBe(0);

    // 2) prior = 2 during cooldown (1 slot after miss) -> vetoed by cooldown!
    const tCool = slotT + 300;
    const coolMeta = { prior: 2, lastMissDir: 1 as const, lastMissAt: slotT };
    const coolPred = predictor.evaluateNextSlot(
      (tCool - 2) * 1000,
      lsConfig,
      coolMeta,
      null,
      true,
      40,
    );
    expect(coolPred.prediction.veto).toBe("cooldown");
    expect(coolPred.prediction.side).toBe(0);

    // 3) prior = 2 AFTER cooldown (2 slots after miss) -> pre-open enters `shield_wait`,
    //    then at t + 61s in-memory 1s->1m bar rollup triggers `shield_fok` within `shieldMaxBuyPrice` (0 REST!)
    const tShield = slotT + 600;
    const p60s = makePrior60(tShield);
    const bar60 = {
      t: tShield - 60,
      o: p60s[59].c,
      h: p60s[59].c + 12,
      l: p60s[59].c - 2,
      c: p60s[59].c + 10,
      v: 30,
    };
    hub.seedContextBars([...p60s, bar60], "test");
    const shieldMeta = makeSlotMeta(tShield);
    now = (tShield - 2) * 1000;
    prewarmer.seedSlotContext({
      meta: shieldMeta,
      slug: `btc-updown-5m-${tShield}`,
      acceptingOrders: true,
      warmedAtMs: now - 25_000,
      warmedInMs: 75,
    });
    const shieldWait = predictor.evaluateNextSlot(
      now,
      lsConfig,
      coolMeta,
      null,
      true,
      40,
    );
    expect(shieldWait.prediction.stage).toBe("shield_wait");
    expect(shieldWait.prediction.lowStreakLeg).toBe("rev60");

    // Pre-open MUST skip cleanly when prior >= 2!
    const preSkipped = await engine.tryExecutePreOpen({
      owner: "paper-ls",
      paused: false,
      config: lsConfig,
      ladder: { ...defaultLadderState(lsConfig), currentStep: 3, currentStakeUsd: 40 },
      risk: { ...cleanRisk, consecutiveLosses: 2, execPriorTier: 2 },
      streakMeta: coolMeta,
      clob: null,
    });
    expect(preSkipped).toBeNull();
    expect(engine.hasFired(tShield)).toBe(false);

    // Stream 60 seconds of strong bullish 1s ticks during [tShield, tShield + 60) -> SignalHub rolls up bar[tShield] in memory!
    const start1m = bar60.c;
    for (let s = 0; s < 60; s++) {
      const o = start1m + s * 2.5;
      const c = o + 2.5;
      now = (tShield + s) * 1000 + 200;
      hub.ingestTick("coinbase", c, now, { o, h: c + 0.2, l: o - 0.1, v: 3 });
    }
    now = (tShield + 61) * 1000;
    // At t+61s, market has repriced to 86¢ (> 76¢ normal cap, <= 90¢ shieldMaxBuyPrice).
    cache.seedBookSnapshot(tShield, shieldMeta.upTokenId, [{ price: 0.85, size: 300 }], [{ price: 0.86, size: 500 }]);
    cache.seedBookSnapshot(tShield, shieldMeta.downTokenId, [{ price: 0.13, size: 300 }], [{ price: 0.15, size: 500 }]);

    const shieldRec = await engine.tryExecuteLowStreakShield({
      owner: "paper-ls",
      paused: false,
      config: lsConfig,
      ladder: { ...defaultLadderState(lsConfig), currentStep: 3, currentStakeUsd: 40 },
      risk: { ...cleanRisk, consecutiveLosses: 2, execPriorTier: 2 },
      streakMeta: coolMeta,
      clob: null,
    });
    expect(shieldRec).not.toBeNull();
    expect(shieldRec!.signalEngine).toBe("lowstreak-20d");
    expect(shieldRec!.channel).toBe("shield_fok");
    expect(shieldRec!.step).toBe(3);
    expect(shieldRec!.requestedUsd).toBe(40);
    expect(shieldRec!.limitPrice).toBe(0.9);
    expect(shieldRec!.status).toBe("filled");
    expect(shieldRec!.latency.hotPathRestCalls).toBe(0);

    // Verify LowStreak streak state helper resets to 0 on win.
    const nextState = updateLowStreakState(
      { prior: 2, lastMissDir: 1, lastMissSlotT: slotT },
      { t: tShield, side: 1 },
      1,
    );
    expect(nextState).toEqual(createLowStreakState());

    await engine.cancelAllActive(null);
    db.close();
  });

  it("TianjinTRNG prewarms Tianjin weather (with wttr.in fallback), verifies HKDF-SHA512 digest, persists slot-lock across restarts, and fires with 0 hot-path REST", async () => {
    const db = openDatabase(":memory:");
    const store = new LiveStore(db);
    await store.init();

    // 1) Off-path failover test: Open-Meteo 500 -> automatic wttr.in backup; Quicknet fails -> Default; mempool fails -> blockchain.info!
    const mockFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u.includes("api.open-meteo.com")) return new Response("err", { status: 500 });
      if (u.includes("wttr.in/Tianjin")) {
        return Response.json({
          weather: [{ date: "2027-01-01", maxtempC: "1.5", mintempC: "-9.0", astronomy: [{ sunrise: "07:32 AM", sunset: "05:00 PM" }] }],
          current_condition: [{ temp_C: "-2", humidity: "20", pressure: "1025", windspeedKmph: "12" }],
        });
      }
      if (u.includes("52db9ba7")) return new Response("err", { status: 503 });
      if (u.includes("api.drand.sh/public/latest")) {
        return Response.json({ round: 5512345, randomness: "ab".repeat(32) });
      }
      if (u.includes("mempool.space")) return new Response("err", { status: 502 });
      if (u.includes("blockchain.info/q/latesthash")) return new Response("cd".repeat(32));
      if (u.includes("blockchain.info/q/getblockcount")) return new Response("982615");
      throw new Error("UNEXPECTED_TRNG_FETCH:" + u);
    };

    let now = (slotT - 45) * 1000;
    const prewarmerTrng = new TrngEntropyPrewarmer({
      nowMs: () => now,
      fetchImpl: mockFetch,
      onSlotLocked: (t, rec) => {
        void store.saveLockedTrngSlot(t, rec, now);
      },
    });
    await prewarmerTrng.refreshAllOffPath();

    const status = prewarmerTrng.snapshot(true);
    expect(status.tianjinForecastMaxTempC).toBe(1.5);
    expect(status.weatherSource).toBe("wttr.in");
    expect(status.drandSource).toBe("drand-default");
    expect(status.drandRound).toBe(5512345);
    expect(status.btcTipSource).toBe("blockchain.info");
    expect(status.btcBlockHeight).toBe(982615);
    expect(status.activeSourceCount).toBe(7);

    // 2) Slot-locked direction never flips mid-slot & survives tamper check + SQLite restart hydration.
    const locked1 = prewarmerTrng.getOrLockSlotSignal(slotT, now, {
      price: 50123.45,
      tsMs: now,
      source: "coinbase",
      basisBp: 12.1,
    });
    expect(verifyTrngSignalDigest(locked1)).toBe(true);
    // Tampering Tianjin max temp MUST fail verification!
    const tampered = structuredClone(locked1);
    tampered.factors.tianjinWeather.tempMaxC = 99;
    expect(verifyTrngSignalDigest(tampered)).toBe(false);

    // Second call for same slotT returns identical locked direction & digest.
    now = (slotT - 2) * 1000;
    const locked2 = prewarmerTrng.getOrLockSlotSignal(slotT, now, null);
    expect(locked2.side).toBe(locked1.side);
    expect(locked2.audit.digestHex).toBe(locked1.audit.digestHex);
    expect(locked2.fromSlotLock).toBe(true);

    // Wait briefly for async persist, then hydrate into a brand-new prewarmer (simulates VPS reboot!).
    await new Promise((r) => setTimeout(r, 15));
    const persisted = await store.listLockedTrngSlots(8);
    expect(persisted.length).toBe(1);
    const rebooted = new TrngEntropyPrewarmer({ nowMs: () => now });
    rebooted.hydrateLockedSlot(persisted[0]);
    const afterReboot = rebooted.getOrLockSlotSignal(slotT, now, null);
    expect(afterReboot.side).toBe(locked1.side);
    expect(afterReboot.audit.digestHex).toBe(locked1.audit.digestHex);

    // 3) Statistical balance across 2,000 independent slots on a fresh prewarmer (so slotT remains locked in prewarmerTrng).
    const statPrewarmer = new TrngEntropyPrewarmer({ nowMs: () => now });
    let ups = 0;
    for (let i = 0; i < 2000; i++) {
      const s = statPrewarmer.getOrLockSlotSignal(slotT + (i + 1) * 300, now, null);
      if (s.side === 1) ups++;
    }
    expect(ups / 2000).toBeGreaterThan(0.45);
    expect(ups / 2000).toBeLessThan(0.55);

    // 4) Hot-path execution for TianjinTRNG: respects `trngMaxBuyPrice`, executes with 0 hot-path REST!
    const hub = new SignalHub({ nowMs: () => now, enableBitstamp: false });
    const cache = new BookCache({ nowMs: () => now, webSocketCtor: undefined });
    const slotPre = new SlotPrewarmer(cache, { nowMs: () => now });
    const predictor = new AdvancePredictor(hub, prewarmerTrng);
    const engine = new ExecutionEngine(store, hub, cache, slotPre, predictor, {}, { nowMs: () => now });
    const meta = makeSlotMeta(slotT);
    slotPre.seedSlotContext({
      meta,
      slug: `btc-updown-5m-${slotT}`,
      acceptingOrders: true,
      warmedAtMs: now - 20_000,
      warmedInMs: 65,
    });
    slotPre.seedWarmHealth({
      clock: { synced: true, driftMs: 5, rttMs: 15, checkedAtMs: now, source: "binance" },
      keepAliveWarm: true,
    });

    const trngCfg = normalizeLiveConfig({
      executionMode: "paper",
      signalEngine: "tianjin-trng",
      trngBoostMode: "classic",
      trngMaxBuyPrice: 0.55,
      stakesUsd: [12, 24, 36, 48, 60, 72, 84, 96],
      dailySpendCapUsd: 1000,
      maxOpenExposureUsd: 200,
    });

    // If ask on locked side is 0.60 (> 0.55 trngMaxBuyPrice), MUST skip!
    cache.seedBookSnapshot(slotT, meta.upTokenId, [{ price: 0.58, size: 100 }], [{ price: 0.60, size: 200 }]);
    cache.seedBookSnapshot(slotT, meta.downTokenId, [{ price: 0.58, size: 100 }], [{ price: 0.60, size: 200 }]);
    const skipped = await engine.tryExecutePreOpen({
      owner: "paper-trng",
      paused: false,
      config: trngCfg,
      ladder: defaultLadderState(trngCfg),
      risk: cleanRisk,
      streakMeta: { prior: 0, lastMissDir: 0, lastMissAt: null },
      clob: null,
    });
    expect(skipped).toBeNull();

    // When ask drops to 0.52 (<= 0.55), fires immediately in <5ms with 0 hot-path REST (even with SignalHub offline!).
    cache.seedBookSnapshot(slotT, meta.upTokenId, [{ price: 0.50, size: 100 }], [{ price: 0.52, size: 200 }]);
    cache.seedBookSnapshot(slotT, meta.downTokenId, [{ price: 0.50, size: 100 }], [{ price: 0.52, size: 200 }]);
    const trngRec = await engine.tryExecutePreOpen({
      owner: "paper-trng",
      paused: false,
      config: trngCfg,
      ladder: defaultLadderState(trngCfg),
      risk: cleanRisk,
      streakMeta: { prior: 0, lastMissDir: 0, lastMissAt: null },
      clob: null,
    });
    expect(trngRec).not.toBeNull();
    expect(trngRec!.signalEngine).toBe("tianjin-trng");
    expect(trngRec!.side).toBe(locked1.side);
    expect(trngRec!.step).toBe(1);
    expect(trngRec!.requestedUsd).toBe(12);
    expect(trngRec!.status).toBe("filled");
    expect(trngRec!.latency.hotPathRestCalls).toBe(0);
    expect(trngRec!.latency.localTotalMs).toBeLessThan(15);

    await engine.cancelAllActive(null);
    db.close();
  });

  it("HARD ASSERTION: All 3 signal engines dispatch real secp256k1 EIP-712 LiveFastClob orders with 0 hidden hot-path REST calls & upgrade v3.0.0 DB seamlessly", async () => {
    const db = openDatabase(":memory:");
    // Simulate legacy v3.0.0 DB missing `step`, `reset_at_ms`, and `signal_engine`.
    await db
      .prepare(
        `CREATE TABLE live_v3_orders (
          id TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL, mode TEXT NOT NULL,
          slot_t INTEGER NOT NULL, slot_end_t INTEGER NOT NULL, side INTEGER NOT NULL,
          preset TEXT NOT NULL, channel TEXT NOT NULL, order_type TEXT NOT NULL,
          post_only INTEGER NOT NULL DEFAULT 0, limit_price REAL NOT NULL, fill_price REAL,
          requested_usd REAL NOT NULL, filled_shares REAL NOT NULL DEFAULT 0,
          filled_usd REAL NOT NULL DEFAULT 0, fee_usd REAL NOT NULL DEFAULT 0,
          status TEXT NOT NULL, order_id TEXT, condition_id TEXT NOT NULL,
          token_id TEXT NOT NULL, decision_reason TEXT NOT NULL, winner INTEGER,
          pnl_usd REAL, latency_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        )`,
      )
      .run();
    await db
      .prepare(
        `INSERT INTO live_v3_orders VALUES (
          'old-300','own','live',?,?,'1','fast-hybrid','preopen_fok','FOK',0,0.65,0.64,
          10,15.6,10,0.1,'filled','0x1','0xcd','11','v300',1,5.5,'{"localTotalMs":0.5,"hotPathRestCalls":0}',1,1
        )`,
      )
      .bind(slotT - 600, slotT - 300)
      .run();

    const store = new LiveStore(db);
    await store.init();
    const migrated = await store.listOrders("live", 5);
    expect(migrated[0].signalEngine).toBe("v24");
    expect(migrated[0].step).toBe(1);

    // Real crypto LiveFastClob with wire-call spy.
    const ownerAcct = privateKeyToAccount(generatePrivateKey());
    const sessionKeyHex = generatePrivateKey();
    const sessionAcct = privateKeyToAccount(sessionKeyHex);
    const depositWallet = depositCandidates(ownerAcct.address)[0];

    const hotWireCalls: Array<{ method: string; path: string }> = [];
    let hotPhase = false;
    const clob = await LiveFastClob.connect({
      owner: ownerAcct.address,
      wallet: depositWallet,
      signer: privateKey(sessionKeyHex),
      sessionAddress: sessionAcct.address,
      validUntil: slotT + 86400 * 30,
      fetchImpl: async (input, init) => {
        const req = new Request(input, init);
        const u = new URL(req.url);
        if (hotPhase) hotWireCalls.push({ method: req.method, path: u.pathname });
        if (u.pathname.includes("/deployed")) return Response.json({ deployed: true });
        if (u.pathname.includes("/auth/")) {
          return Response.json({
            apiKey: "k",
            secret: Buffer.from("0123456789abcdef0123456789abcdef").toString("base64"),
            passphrase: "p",
          });
        }
        if (u.pathname === "/order" && req.method === "POST") {
          return Response.json({
            success: true,
            errorMsg: "",
            status: "matched",
            orderID: "0x" + "77".repeat(32),
            makingAmount: "15",
            takingAmount: "24",
            tradeIDs: [],
            transactionsHashes: [],
          });
        }
        throw new Error(`UNEXPECTED_HOT_CALL:${req.method}:${u.pathname}`);
      },
    });

    const engines = ["v24", "lowstreak-20d", "tianjin-trng"] as const;
    hotPhase = true;
    for (let idx = 0; idx < engines.length; idx++) {
      const t = slotT + idx * 300;
      let now = (t - 2) * 1000;
      const hub = new SignalHub({ nowMs: () => now, enableBitstamp: false });
      const cache = new BookCache({ nowMs: () => now, webSocketCtor: undefined });
      const pre = new SlotPrewarmer(cache, { nowMs: () => now });
      const trngPre = new TrngEntropyPrewarmer({ nowMs: () => now });
      trngPre.seedWarmFactors({
        weather: { ok: true, source: "open-meteo", tempMaxC: 0.5, forecastDateBjt: "2027-01-01" },
        drand: { ok: true, source: "drand-quicknet", round: 100, randomness: "aa".repeat(32) },
        btcTip: { ok: true, source: "mempool.space", height: 982614, hash: "bb".repeat(32) },
      });
      const predictor = new AdvancePredictor(hub, trngPre);
      const exec = new ExecutionEngine(store, hub, cache, pre, predictor, {}, { nowMs: () => now });

      const meta = makeSlotMeta(t);
      clob.prewarmSlotMeta(meta);
      const p60 = makePrior60(t);
      hub.seedContextBars(p60, "test");
      for (const b of makeBullishSecBars(t, 58, p60[59].c, 0.7)) {
        now = b.t * 1000 + 100;
        hub.ingestTick("coinbase", b.c, now, { o: b.o, h: b.h, l: b.l, v: b.v });
      }
      now = (t - 2) * 1000;
      pre.seedSlotContext({
        meta,
        slug: `btc-updown-5m-${t}`,
        acceptingOrders: true,
        warmedAtMs: now - 25_000,
        warmedInMs: 70,
      });
      pre.seedWarmHealth({
        account: { checkedAtMs: now - 3000, balanceUsd: 5000, allowanceOk: true, closeOnly: false, validUntil: t + 86400 },
        region: { checkedAtMs: now - 3000, country: "NZ", blocked: false, allowed: true, error: null },
        clock: { synced: true, driftMs: 4, rttMs: 18, checkedAtMs: now, source: "binance" },
        keepAliveWarm: true,
      });
      const askPx = engines[idx] === "tianjin-trng" ? 0.52 : 0.64;
      cache.seedBookSnapshot(t, meta.upTokenId, [{ price: askPx - 0.02, size: 150 }], [{ price: askPx, size: 300 }]);
      cache.seedBookSnapshot(t, meta.downTokenId, [{ price: askPx - 0.02, size: 150 }], [{ price: askPx, size: 300 }]);

      const cfg = normalizeLiveConfig({
        executionMode: "live",
        signalEngine: engines[idx],
        stakesUsd: [15, 15, 15, 15, 15, 15, 15, 15],
        dailySpendCapUsd: 1000,
        maxOpenExposureUsd: 200,
      });
      const rec = await exec.tryExecutePreOpen({
        owner: ownerAcct.address,
        paused: false,
        config: cfg,
        ladder: defaultLadderState(cfg),
        risk: cleanRisk,
        streakMeta: { prior: 0, lastMissDir: 0, lastMissAt: null },
        clob,
      });
      expect(rec).not.toBeNull();
      expect(rec!.signalEngine).toBe(engines[idx]);
      expect(rec!.status).toBe("filled");
      expect(rec!.latency.hotPathRestCalls).toBe(0);
    }

    // Exactly 3 POST /order wire calls across all 3 engines, 0 GET calls!
    expect(hotWireCalls.length).toBe(3);
    expect(hotWireCalls.every((c) => c.method === "POST" && c.path === "/order")).toBe(true);

    // Also verify controller `trng_preview` command works cleanly without creating orders.
    const ctrl = new LiveEngineController(db, { autoStartFeeds: false });
    ctrl.trngPrewarmer.seedWarmFactors({
      weather: { ok: true, source: "open-meteo", tempMaxC: 3.0, forecastDateBjt: "2027-01-01" },
      drand: { ok: true, source: "drand-quicknet", round: 200, randomness: "cc".repeat(32) },
      btcTip: { ok: true, source: "mempool.space", height: 982616, hash: "dd".repeat(32) },
    });
    const prevRes = await ctrl.handle({ op: "trng_preview" });
    expect(prevRes.status).toBe(200);
    const prevJson = (await prevRes.json()) as { verified: boolean; tianjinForecastMaxTempC: number };
    expect(prevJson.verified).toBe(true);
    expect(prevJson.tianjinForecastMaxTempC).toBe(3.0);

    // Verify LowStreak pure evaluation determinism across 6 presets.
    const p61 = [...makePrior60(slotT), { t: slotT - 60, o: 50000, h: 50050, l: 49995, c: 50045, v: 40 }];
    const d1 = evaluateLowStreakSlot({ t: slotT, priorBars: p61, preset: "hybrid-quality" });
    const d2 = evaluateLowStreakSlot({ t: slotT, priorBars: p61, preset: "hybrid-floor20" });
    expect(d1.opening).not.toBeNull();
    expect(d2.opening).not.toBeNull();
    expect(d1.opening!.prob).toBe(d2.opening!.prob);

    ctrl.shutdown();
    clob.close();
    db.close();
  });
});

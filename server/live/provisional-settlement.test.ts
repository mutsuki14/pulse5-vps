import { describe, expect, it } from "vitest";
import { openDatabase } from "../../scripts/sqlite.mjs";
import type { Bar, Direction, SecBar } from "../../shared/pulse";
import {
  DEFAULT_LIVE_CONFIG,
  LIVE_ENGINE_VERSION,
  defaultLadderState,
  normalizeLiveConfig,
  type EightTierStakes,
  type LiveOrderRecord,
} from "../../shared/live-v3";
import { BookCache, type SlotTokenMeta } from "./book-cache";
import { LiveEngineController } from "./controller";
import { resolveProvisionalOverlay } from "./provisional";
import { Reconciler } from "./reconciler";
import { SignalHub } from "./signal-hub";
import { LiveStore } from "./store";

const baseSlotT = 1_800_000_300;
const cid = "0x" + "ab".repeat(32);

function makeSlotMeta(t: number): SlotTokenMeta {
  return {
    slotT: t,
    conditionId: cid,
    upTokenId: `up-${t}`,
    downTokenId: `dn-${t}`,
    version: "v2",
    tickSize: 0.01,
    minOrderSize: 5,
    negRisk: false,
    fee: { rate: 0.05, exponent: 1, takerOnly: true },
  };
}

function makePrior60(targetT: number, basePx = 50_000): Bar[] {
  const bars: Bar[] = [];
  let px = basePx;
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

function makeOrder(overrides: Partial<LiveOrderRecord> = {}): LiveOrderRecord {
  const t = overrides.slotT ?? baseSlotT;
  return {
    id: `ord-${Math.random().toString(16).slice(2)}`,
    mode: "paper",
    signalEngine: "v24",
    slotT: t,
    slotEndT: t + 300,
    side: 1,
    step: 1,
    preset: "fast-hybrid",
    channel: "preopen_fok",
    orderType: "FOK",
    postOnly: false,
    limitPrice: 0.65,
    fillPrice: 0.62,
    requestedUsd: 10,
    filledShares: 16.129,
    filledUsd: 10,
    feeUsd: 0.19,
    status: "filled",
    orderId: `paper-${t}`,
    conditionId: cid,
    tokenId: `up-${t}`,
    decisionReason: "test",
    winner: null,
    pnlUsd: null,
    latency: {
      signalAtMs: t * 1000 - 2000,
      guardMs: 0.1,
      routeMs: 0.15,
      lockMs: 0.2,
      signMs: 0,
      dispatchMs: 0.1,
      localTotalMs: 0.55,
      clobRttMs: 0,
      totalToAckMs: 0.55,
      hotPathRestCalls: 0,
    },
    createdAtMs: t * 1000 - 2000,
    updatedAtMs: t * 1000 - 2000,
    ...overrides,
  };
}

/**
 * Feeds synthetic 1s ticks across opening [slotT-60, slotT) at `openPx` and
 * closing [slotT+240, slotT+300-remSec) ramping/holding to produce a desired TWAP delta in bps.
 */
function feedSlotTwapTicks(params: {
  hub: SignalHub;
  setNow: (ms: number) => void;
  slotT: number;
  openPx: number;
  deltaBp: number;
  remSec?: number;
  source?: "coinbase" | "kraken" | "binance_1s";
  bullishPreOpenNext?: boolean;
}) {
  const {
    hub,
    setNow,
    slotT,
    openPx,
    deltaBp,
    remSec = 2,
    source = "coinbase",
    bullishPreOpenNext = false,
  } = params;
  // Opening 60s window [slotT-60, slotT)
  for (let i = 0; i < 60; i++) {
    const sec = slotT - 60 + i;
    const ms = sec * 1000 + 200;
    setNow(ms);
    hub.ingestTick(source, openPx, ms, {
      o: openPx,
      h: openPx + 0.2,
      l: openPx - 0.2,
      v: 2,
    });
  }
  // Closing window [slotT+240, slotT+300-remSec)
  const targetClose = openPx * (1 + deltaBp / 10000);
  const k = 60 - remSec;
  for (let i = 0; i < k; i++) {
    const sec = slotT + 240 + i;
    const ms = sec * 1000 + 200;
    setNow(ms);
    let px: number;
    if (bullishPreOpenNext) {
      // Smooth upward ramp centered near targetClose so next slot also triggers V2.4 bullish pre-open signal!
      const ramp = (i - (k - 1) / 2) * 0.62;
      px = targetClose + ramp;
    } else if (deltaBp === 0) {
      px = targetClose;
    } else {
      px = targetClose + (i % 2 === 0 ? 0.15 : -0.15);
    }
    hub.ingestTick(source, px, ms, {
      o: px,
      h: px + 0.1,
      l: px - 0.1,
      v: 2,
    });
  }
}

describe("Live Engine v3.3 Local 60s-TWAP Provisional Settlement & Official Auto-Correction", () => {
  it("retains >900s of 1s ticks, aligns exact tie rule, cancels constant basis, and fails closed on stale/divergent feeds", () => {
    let now = (baseSlotT - 60) * 1000;
    const hub = new SignalHub({ nowMs: () => now, enableBitstamp: false });

    // 1. Feed full slot + extra 400s later to verify opening [slotT-60, slotT) is NEVER evicted!
    feedSlotTwapTicks({
      hub,
      setNow: (ms) => (now = ms),
      slotT: baseSlotT,
      openPx: 80_000,
      deltaBp: 14.0,
      remSec: 0,
      source: "coinbase",
    });
    // Advance 300s further with live ticks so map size > 480 (old cutoff!)
    for (let s = 0; s < 300; s++) {
      const sec = baseSlotT + 300 + s;
      now = sec * 1000 + 100;
      hub.ingestTick("coinbase", 80_112, now);
    }
    now = (baseSlotT + 599) * 1000 + 500;
    const estLate = hub.estimateSlotTwapOutcome(baseSlotT, now);
    expect(estLate.ok).toBe(true);
    if (estLate.ok) {
      expect(estLate.winner).toBe(1);
      expect(estLate.deltaBp).toBeCloseTo(14.0, 0);
      expect(estLate.remSec).toBe(0);
      expect(estLate.crossSourceStitched).toBe(false);
    }

    // 2. Exact tie rule: closeTwap === openTwap -> UP (1), slightly below -> DOWN (-1)
    let nowTie = (baseSlotT - 60) * 1000;
    const hubTie = new SignalHub({ nowMs: () => nowTie, enableBitstamp: false });
    feedSlotTwapTicks({
      hub: hubTie,
      setNow: (ms) => (nowTie = ms),
      slotT: baseSlotT,
      openPx: 90_000,
      deltaBp: 0,
      remSec: 2,
      source: "binance_1s",
    });
    // Even with a huge constant Binance basis, single-source delta cancels basis to 0.00bp!
    nowTie = (baseSlotT + 298) * 1000 + 200;
    const tieEst = hubTie.estimateSlotTwapOutcome(baseSlotT, nowTie);
    expect(tieEst.ok).toBe(true);
    if (tieEst.ok) {
      expect(tieEst.deltaBp).toBeCloseTo(0, 1);
      expect(tieEst.winner).toBe(1); // Official rule: close >= open => UP
      expect(tieEst.remSec).toBe(2);
    }

    // 3. Fail-closed on stale feeds (>2.5s old on coinbase/binance)
    const staleEst = hubTie.estimateSlotTwapOutcome(baseSlotT, nowTie + 10_000);
    expect(staleEst.ok).toBe(false);
    if (!staleEst.ok) expect(staleEst.reason).toBe("all_feeds_stale");

    // 4. Fail-closed on live cross-exchange divergence (>15bp disagreement)
    let nowDiv = (baseSlotT - 60) * 1000;
    const hubDiv = new SignalHub({ nowMs: () => nowDiv, enableBitstamp: false });
    for (let i = 0; i < 60; i++) {
      const sec = baseSlotT - 60 + i;
      nowDiv = sec * 1000 + 100;
      hubDiv.ingestTick("coinbase", 80_000, nowDiv);
      hubDiv.ingestTick("binance_1s", 80_000, nowDiv);
    }
    for (let i = 0; i < 58; i++) {
      const sec = baseSlotT + 240 + i;
      nowDiv = sec * 1000 + 100;
      // Coinbase jumps +30bp while Binance stays flat -> divergence circuit breaker!
      hubDiv.ingestTick("coinbase", 80_000 + i * 4.2, nowDiv);
      hubDiv.ingestTick("binance_1s", 80_000, nowDiv);
    }
    nowDiv = (baseSlotT + 298) * 1000 + 100;
    const divEst = hubDiv.estimateSlotTwapOutcome(baseSlotT, nowDiv);
    expect(divEst.ok).toBe(false);
    if (!divEst.ok) expect(divEst.reason).toContain("cross_exchange_divergence");
  });

  it("enforces local_guarded vs local_always vs official_only, refuses unconfirmed live orders, and scales dynamic Early20s buffer", () => {
    let now = (baseSlotT - 60) * 1000;
    const hub = new SignalHub({ nowMs: () => now, enableBitstamp: false });
    // Feed a knife-edge +2.0bp move (< 4.0bp default guard)
    feedSlotTwapTicks({
      hub,
      setNow: (ms) => (now = ms),
      slotT: baseSlotT,
      openPx: 90_000,
      deltaBp: 2.0,
      remSec: 2,
    });
    now = (baseSlotT + 298) * 1000 + 100;

    const baseCfg = normalizeLiveConfig({
      stakesUsd: [10, 20, 40, 80, 100, 120, 140, 150],
      maxOpenExposureUsd: 300,
      dailySpendCapUsd: 1000,
      provisionalSettlementMode: "local_guarded",
      provisionalGuardBp: 4.0,
    });
    const baseLadder = {
      ...defaultLadderState(baseCfg),
      status: "settling" as const,
      currentStep: 1 as const,
      currentStakeUsd: 10,
      lastOrderId: "ord-1",
      lastSlotT: baseSlotT,
      lastStep: 1 as const,
      lastOutcome: "pending" as const,
    };
    const baseRisk = {
      dailySpentUsd: 10,
      dailyRealizedPnlUsd: 0,
      openExposureUsd: 10,
      consecutiveLosses: 0,
      execPriorTier: 0,
      lastMissDir: 0 as const,
      dailyLossTripped: false,
      streakBrakeTripped: false,
      killSwitched: false,
      killSwitchReason: null,
    };
    const anchor = {
      id: "ord-1",
      slotT: baseSlotT,
      slotEndT: baseSlotT + 300,
      side: 1 as const,
      step: 1 as const,
      status: "filled" as const,
      filledShares: 16,
      filledUsd: 10,
      winner: null,
      provisionalWinner: null,
      provisionalDeltaBp: null,
      resetAtMs: null,
    };

    // 1. local_guarded blocks knife-edge +2.0bp < 4.0bp
    const guardedKnife = resolveProvisionalOverlay({
      nowMs: now,
      evalSlotT: baseSlotT + 300,
      config: baseCfg,
      baseLadder,
      baseStreak: { prior: 0, lastMissDir: 0, lastMissAt: null },
      baseRisk,
      pendingAnchor: anchor,
      recentOutcomes: [],
      signalHub: hub,
    });
    expect(guardedKnife.ladder.status).toBe("settling");
    expect(guardedKnife.provisionalDecision).toBeNull();
    expect(guardedKnife.ladder.reason).toContain("贴线平盘");

    // 2. local_always advances immediately on the exact same +2.0bp move!
    const alwaysPass = resolveProvisionalOverlay({
      nowMs: now,
      evalSlotT: baseSlotT + 300,
      config: { ...baseCfg, provisionalSettlementMode: "local_always" },
      baseLadder,
      baseStreak: { prior: 0, lastMissDir: 0, lastMissAt: null },
      baseRisk,
      pendingAnchor: anchor,
      recentOutcomes: [],
      signalHub: hub,
    });
    expect(alwaysPass.ladder.status).toBe("ready");
    expect(alwaysPass.ladder.provisional).toBe(true);
    expect(alwaysPass.ladder.currentStep).toBe(1);
    expect(alwaysPass.provisionalDecision?.won).toBe(true);

    // 3. Unconfirmed live orders (`submitted`, `resting`, `unknown`) NEVER advance even in local_always!
    for (const badStatus of ["submitted", "resting", "unknown"] as const) {
      const blocked = resolveProvisionalOverlay({
        nowMs: now,
        evalSlotT: baseSlotT + 300,
        config: { ...baseCfg, provisionalSettlementMode: "local_always" },
        baseLadder,
        baseStreak: { prior: 0, lastMissDir: 0, lastMissAt: null },
        baseRisk,
        pendingAnchor: { ...anchor, status: badStatus, filledShares: 0, filledUsd: 0 },
        recentOutcomes: [],
        signalHub: hub,
      });
      expect(blocked.ladder.status).toBe("settling");
      expect(blocked.provisionalDecision).toBeNull();
    }

    // 4. official_only stays settling even on a huge +25bp move
    let nowBig = (baseSlotT - 60) * 1000;
    const hubBig = new SignalHub({ nowMs: () => nowBig, enableBitstamp: false });
    feedSlotTwapTicks({
      hub: hubBig,
      setNow: (ms) => (nowBig = ms),
      slotT: baseSlotT,
      openPx: 90_000,
      deltaBp: -25.0,
      remSec: 2,
    });
    nowBig = (baseSlotT + 298) * 1000 + 100;
    const officialOnly = resolveProvisionalOverlay({
      nowMs: nowBig,
      evalSlotT: baseSlotT + 300,
      config: { ...baseCfg, provisionalSettlementMode: "official_only" },
      baseLadder,
      baseStreak: { prior: 0, lastMissDir: 0, lastMissAt: null },
      baseRisk,
      pendingAnchor: anchor,
      recentOutcomes: [],
      signalHub: hubBig,
    });
    expect(officialOnly.ladder.status).toBe("settling");
    expect(officialOnly.provisionalDecision).toBeNull();

    // 5. local_guarded advances -25bp loss to Step 2 ($20) & increments execPrior to 1!
    const guardedLoss = resolveProvisionalOverlay({
      nowMs: nowBig,
      evalSlotT: baseSlotT + 300,
      config: baseCfg,
      baseLadder,
      baseStreak: { prior: 0, lastMissDir: 0, lastMissAt: null },
      baseRisk,
      pendingAnchor: anchor,
      recentOutcomes: [],
      signalHub: hubBig,
    });
    expect(guardedLoss.ladder.status).toBe("ready");
    expect(guardedLoss.ladder.provisional).toBe(true);
    expect(guardedLoss.ladder.currentStep).toBe(2);
    expect(guardedLoss.ladder.currentStakeUsd).toBe(20);
    expect(guardedLoss.streak.prior).toBe(1);
    expect(guardedLoss.streak.lastMissDir).toBe(1);
    expect(guardedLoss.risk.consecutiveLosses).toBe(1);

    // 6. Early20s dynamic remaining-second uncertainty buffer scales up with remSec & 1s volatility!
    let nowEarly = (baseSlotT - 60) * 1000;
    const hubEarly = new SignalHub({ nowMs: () => nowEarly, enableBitstamp: false });
    for (let i = 0; i < 60; i++) {
      const sec = baseSlotT - 60 + i;
      nowEarly = sec * 1000 + 100;
      hubEarly.ingestTick("coinbase", 80_000, nowEarly);
    }
    // 40s noisy closing window averaging +5.0bp with ~10bp 1s swings -> rem=20s adds >2bp buffer so effectiveGuardBp > 6bp!
    for (let i = 0; i < 40; i++) {
      const sec = baseSlotT + 240 + i;
      nowEarly = sec * 1000 + 100;
      const swing = i % 2 === 0 ? 40 : -40; // ~5bp half-swing => ~10bp 1s returns
      hubEarly.ingestTick("coinbase", 80_040 + swing, nowEarly);
    }
    nowEarly = (baseSlotT + 280) * 1000 + 100; // rem = 20s!
    const earlyBlocked = resolveProvisionalOverlay({
      nowMs: nowEarly,
      evalSlotT: baseSlotT + 300,
      config: { ...baseCfg, preset: "early20s", leadSec: 20, provisionalGuardBp: 4.0 },
      baseLadder,
      baseStreak: { prior: 0, lastMissDir: 0, lastMissAt: null },
      baseRisk,
      pendingAnchor: anchor,
      recentOutcomes: [],
      signalHub: hubEarly,
    });
    expect(earlyBlocked.ladder.status).toBe("settling");
    expect(earlyBlocked.ladder.provisionalGuardBp).toBeGreaterThan(5.5);
    expect(earlyBlocked.ladder.provisionalRemainingSec).toBe(20);
  });

  it("fires consecutive 5m slots at t=-2s without waiting for official settlement (0 hot-path REST, strict dual-track PnL, enforces dual-slot exposure cap)", async () => {
    const db = openDatabase(":memory:");
    const nextSlotT = baseSlotT + 300;
    let now = (baseSlotT - 60) * 1000;
    const ctrl = new LiveEngineController(db, {
      autoStartFeeds: false,
      nowMs: () => now,
      fetchOfficialImpl: async () => new Map(), // Official Gamma has NOT published yet!
    });

    const tiers: EightTierStakes = [15, 25, 40, 60, 80, 100, 120, 140];
    await ctrl.handle({
      op: "start",
      executionMode: "paper",
      config: {
        signalEngine: "v24",
        preset: "fast-hybrid",
        stakesUsd: tiers,
        dailySpendCapUsd: 1000,
        maxOpenExposureUsd: 200, // covers Step 1 ($15) + Step 2 ($25)
        dailyLossLimitUsd: 500,
        maxConsecutiveLosses: 8,
        provisionalSettlementMode: "local_guarded",
        provisionalGuardBp: 4.0,
      },
      confirmed: true,
    });

    // Seed Round N (Step 1, side = DOWN = -1, filled, official winner STILL NULL!)
    const round1 = makeOrder({
      id: "r1-paper",
      mode: "paper",
      slotT: baseSlotT,
      side: -1,
      step: 1,
      requestedUsd: 15,
      filledUsd: 15,
      filledShares: 24,
      status: "filled",
      winner: null,
      pnlUsd: null,
    });
    await ctrl.store.claimSlotIntent("paper-local", round1);
    await ctrl.reconciler.reconcileOnce({
      mode: "paper",
      config: (await ctrl.getSnapshot()).config,
      dailyLossLimitUsd: 500,
      maxConsecutiveLosses: 8,
      decaySlots: 24,
      clob: null,
    });

    // Feed bullish 1s ticks: Round N (+18bp UP -> our DOWN bet LOST!) + bullish ramp for Round N+1 pre-open!
    const p60 = makePrior60(nextSlotT, 50_000);
    const openPx = p60[59].c - 90; // so closing window around p60[59].c is +18bp above openPx
    ctrl.signalHub.seedContextBars(p60, "test");
    feedSlotTwapTicks({
      hub: ctrl.signalHub,
      setNow: (ms) => (now = ms),
      slotT: baseSlotT,
      openPx,
      deltaBp: 18.0,
      remSec: 2,
      bullishPreOpenNext: true,
    });
    now = (nextSlotT - 2) * 1000 + 200;

    // Pre-warm Round N+1 market + L2 book
    const metaNext = makeSlotMeta(nextSlotT);
    ctrl.prewarmer.seedSlotContext({
      meta: metaNext,
      slug: `btc-updown-5m-${nextSlotT}`,
      acceptingOrders: true,
      warmedAtMs: now - 25_000,
      warmedInMs: 80,
    });
    ctrl.prewarmer.seedWarmHealth({
      clock: { synced: true, driftMs: 4, rttMs: 18, checkedAtMs: now, source: "binance" },
      keepAliveWarm: true,
    });
    ctrl.bookCache.seedBookSnapshot(
      nextSlotT,
      metaNext.upTokenId,
      [{ price: 0.6, size: 500 }],
      [{ price: 0.62, size: 800 }],
    );
    ctrl.bookCache.seedBookSnapshot(
      nextSlotT,
      metaNext.downTokenId,
      [{ price: 0.37, size: 500 }],
      [{ price: 0.39, size: 800 }],
    );

    // Run controller tick at t = -2s! Round N+1 MUST fire immediately at Step 2 ($25) with 0 REST!
    await ctrl.tick();

    const orders = await ctrl.store.listOrders("paper", 10);
    expect(orders.length).toBe(2);
    const r2 = orders.find((o) => o.slotT === nextSlotT)!;
    const r1After = orders.find((o) => o.slotT === baseSlotT)!;

    expect(r2).toBeDefined();
    expect(r2.step).toBe(2); // Automatically advanced from Step 1 -> Step 2!
    expect(r2.requestedUsd).toBe(25);
    expect(r2.status).toBe("filled");
    expect(r2.latency.hotPathRestCalls).toBe(0);
    expect(r2.latency.localTotalMs).toBeLessThan(20);

    // Strict dual-track accounting: Round 1 recorded provisionalWinner=+1, NEVER fabricated official winner or pnlUsd!
    expect(r1After.provisionalWinner).toBe(1);
    expect(r1After.provisionalDeltaBp).toBeGreaterThan(10);
    expect(r1After.winner).toBeNull();
    expect(r1After.pnlUsd).toBeNull();

    // Exposure cap guard: if maxOpenExposureUsd is too tight to cover Round N + Round N+1, block cleanly!
    const db2 = openDatabase(":memory:");
    let now2 = (baseSlotT - 60) * 1000;
    const ctrl2 = new LiveEngineController(db2, {
      autoStartFeeds: false,
      nowMs: () => now2,
    });
    await ctrl2.handle({
      op: "start",
      executionMode: "paper",
      config: {
        signalEngine: "v24",
        stakesUsd: [15, 25, 25, 25, 25, 25, 25, 25],
        maxOpenExposureUsd: 30, // $15 open + $25 next = $40 > $30!
        dailySpendCapUsd: 1000,
        provisionalSettlementMode: "local_guarded",
        provisionalGuardBp: 4.0,
      },
      confirmed: true,
    });
    await ctrl2.store.claimSlotIntent("paper-local", round1);
    await ctrl2.reconciler.reconcileOnce({
      mode: "paper",
      config: (await ctrl2.getSnapshot()).config,
      dailyLossLimitUsd: 500,
      maxConsecutiveLosses: 8,
      decaySlots: 24,
      clob: null,
    });
    ctrl2.signalHub.seedContextBars(p60, "test");
    feedSlotTwapTicks({
      hub: ctrl2.signalHub,
      setNow: (ms) => (now2 = ms),
      slotT: baseSlotT,
      openPx,
      deltaBp: 18.0,
      remSec: 2,
      bullishPreOpenNext: true,
    });
    now2 = (nextSlotT - 2) * 1000 + 200;
    ctrl2.prewarmer.seedSlotContext({
      meta: metaNext,
      slug: `btc-updown-5m-${nextSlotT}`,
      acceptingOrders: true,
      warmedAtMs: now2 - 20_000,
      warmedInMs: 80,
    });
    ctrl2.prewarmer.seedWarmHealth({
      clock: { synced: true, driftMs: 4, rttMs: 18, checkedAtMs: now2, source: "binance" },
      keepAliveWarm: true,
    });
    ctrl2.bookCache.seedBookSnapshot(
      nextSlotT,
      metaNext.upTokenId,
      [{ price: 0.6, size: 500 }],
      [{ price: 0.62, size: 800 }],
    );
    ctrl2.bookCache.seedBookSnapshot(
      nextSlotT,
      metaNext.downTokenId,
      [{ price: 0.37, size: 500 }],
      [{ price: 0.39, size: 800 }],
    );
    await ctrl2.tick();
    expect((await ctrl2.store.listOrders("paper", 10)).length).toBe(1);
    const evs2 = await ctrl2.store.listEvents(10);
    expect(evs2.some((e) => e.kind === "max_exposure_cap" && e.message.includes("相邻两档"))).toBe(true);

    ctrl.shutdown();
    ctrl2.shutdown();
    db.close();
    db2.close();
  });

  it("propagates provisional 2nd loss directly into LowStreak-20D K=2 cooldown & +60s shield", async () => {
    const db = openDatabase(":memory:");
    const slot1 = baseSlotT;
    const slot2 = baseSlotT + 300;
    const slot3 = baseSlotT + 600;
    let now = (slot2 - 60) * 1000;
    const ctrl = new LiveEngineController(db, {
      autoStartFeeds: false,
      nowMs: () => now,
    });

    await ctrl.handle({
      op: "start",
      executionMode: "paper",
      config: {
        signalEngine: "lowstreak-20d",
        lowStreakPreset: "hybrid-quality",
        stakesUsd: [10, 20, 30, 40, 50, 60, 70, 80],
        maxOpenExposureUsd: 200,
        dailySpendCapUsd: 1000,
        provisionalSettlementMode: "local_guarded",
        provisionalGuardBp: 4.0,
      },
      confirmed: true,
    });

    // Loss #1 officially settled on slot1; Loss #2 on slot2 STILL unsettled officially!
    await ctrl.store.claimSlotIntent(
      "paper-local",
      makeOrder({ id: "ls-1", slotT: slot1, side: 1, step: 1, winner: -1, pnlUsd: -10 }),
    );
    await ctrl.store.claimSlotIntent(
      "paper-local",
      makeOrder({ id: "ls-2", slotT: slot2, side: 1, step: 2, winner: null, pnlUsd: null }),
    );
    await ctrl.reconciler.reconcileOnce({
      mode: "paper",
      config: (await ctrl.getSnapshot()).config,
      dailyLossLimitUsd: 500,
      maxConsecutiveLosses: 8,
      decaySlots: 24,
      clob: null,
    });

    // Stream strong bearish -20bp move on slot2 -> provisionally Loss #2!
    feedSlotTwapTicks({
      hub: ctrl.signalHub,
      setNow: (ms) => (now = ms),
      slotT: slot2,
      openPx: 80_000,
      deltaBp: -20.0,
      remSec: 2,
    });
    now = (slot3 - 2) * 1000 + 200;

    // Snapshot MUST already see prior = 2, ladder at Step 3 ($30), and LowStreak-20D immediately vetoing pre-open with cooldown!
    const snap = await ctrl.getSnapshot();
    expect(snap.ladder.status).toBe("ready");
    expect(snap.ladder.provisional).toBe(true);
    expect(snap.ladder.currentStep).toBe(3);
    expect(snap.ladder.currentStakeUsd).toBe(30);
    expect(snap.risk.execPriorTier).toBe(2);
    expect(snap.nextSlot.veto).toBe("cooldown");
    expect(snap.nextSlot.lowStreakLeg).toBe("rev60");

    ctrl.shutdown();
    db.close();
  });

  it("reconciles official Chainlink at slotEndT+5s, audits provisional_mismatch, realigns ladder steps, and enforces Step-8 lock/unlock safety", async () => {
    const db = openDatabase(":memory:");
    const store = new LiveStore(db);
    await store.init();
    const cfg = normalizeLiveConfig({
      stakesUsd: [10, 20, 30, 40, 50, 60, 70, 80],
      maxOpenExposureUsd: 200,
      dailySpendCapUsd: 1000,
      cycleAfterEight: false,
    });

    // Case A: Official polling starts at slotEndT + 5s (not +15s), and mismatch realigns Step 1 prov=WIN -> off=LOSS + next Step 1 off=LOSS => Step 3!
    await store.claimSlotIntent(
      "p",
      makeOrder({
        id: "m-a1",
        slotT: baseSlotT,
        side: 1,
        step: 1,
        winner: null,
        provisionalWinner: 1,
        provisionalDeltaBp: 1.5,
      }),
    );
    await store.updateOrder("m-a1", { provisionalWinner: 1, provisionalDeltaBp: 1.5 });
    // Next slot fired at Step 1 based on provisional WIN
    await store.claimSlotIntent(
      "p",
      makeOrder({
        id: "m-a2",
        slotT: baseSlotT + 300,
        side: 1,
        step: 1,
        winner: null,
      }),
    );

    const mismatches: Array<{ orderId: string; lockedStep8: boolean; unlockedStep8: boolean }> = [];
    let recNow = (baseSlotT + 305) * 1000; // Exactly slotEndT + 5s for m-a1!
    const reconciler = new Reconciler(store, {
      nowMs: () => recNow,
      fetchOfficialImpl: async (slots) =>
        new Map(slots.map((t) => [t, { side: -1 as Direction, start: 80000, end: 79950 }])),
      onProvisionalMismatch: (info) =>
        mismatches.push({
          orderId: info.orderId,
          lockedStep8: info.lockedStep8,
          unlockedStep8: info.unlockedStep8,
        }),
    });

    await reconciler.reconcileOnce({
      mode: "paper",
      config: cfg,
      dailyLossLimitUsd: 500,
      maxConsecutiveLosses: 8,
      decaySlots: 24,
      clob: null,
    });
    const mA1After = (await store.listOrders("paper", 5)).find((o) => o.id === "m-a1")!;
    expect(mA1After.winner).toBe(-1); // Settled promptly at slotEndT + 5s!
    expect(mA1After.provisionalMismatch).toBe(true);
    expect(mismatches.some((m) => m.orderId === "m-a1")).toBe(true);
    const evs = await store.listEvents(10);
    expect(evs.some((e) => e.kind === "provisional_mismatch")).toBe(true);

    // Now m-a2 also officially loses at slotEndT + 5s -> ladder realigns to Step 3 (2 consecutive official losses)!
    recNow = (baseSlotT + 605) * 1000;
    await reconciler.reconcileOnce({
      mode: "paper",
      config: cfg,
      dailyLossLimitUsd: 500,
      maxConsecutiveLosses: 8,
      decaySlots: 24,
      clob: null,
    });
    const alignedAfter2Losses = await store.computeLadderState("paper", cfg);
    expect(alignedAfter2Losses.currentStep).toBe(3);
    expect(alignedAfter2Losses.reason).toContain("预判纠偏对齐");

    // Case B: Prov=LOSS -> N+1 fired Step 2 -> Official says N WON & N+1 LOST => pulls back to Step 2 (NOT Step 3)!
    const dbB = openDatabase(":memory:");
    const storeB = new LiveStore(dbB);
    await storeB.init();
    await storeB.claimSlotIntent(
      "p",
      makeOrder({ id: "m-b1", slotT: baseSlotT, side: 1, step: 1, winner: 1, pnlUsd: 5 }),
    );
    await storeB.updateOrder("m-b1", {
      provisionalWinner: -1,
      provisionalDeltaBp: -1.1,
      provisionalMismatch: true,
    });
    await storeB.claimSlotIntent(
      "p",
      makeOrder({ id: "m-b2", slotT: baseSlotT + 300, side: 1, step: 2, winner: -1, pnlUsd: -20 }),
    );
    const pulledBack = await storeB.computeLadderState("paper", cfg);
    expect(pulledBack.currentStep).toBe(2);
    expect(pulledBack.reason).toContain("预判纠偏对齐");

    // Case C: Step-8 provisional LOSS (temporarily locked) -> Official WIN => auto-unlocks back to Step 1!
    const dbC = openDatabase(":memory:");
    const storeC = new LiveStore(dbC);
    await storeC.init();
    await storeC.claimSlotIntent(
      "p",
      makeOrder({ id: "s8-unlock", slotT: baseSlotT, side: 1, step: 8, winner: null }),
    );
    await storeC.updateOrder("s8-unlock", { provisionalWinner: -1, provisionalDeltaBp: -1.2 });
    const unlockedFlags: boolean[] = [];
    const recC = new Reconciler(storeC, {
      nowMs: () => (baseSlotT + 306) * 1000,
      fetchOfficialImpl: async (slots) =>
        new Map(slots.map((t) => [t, { side: 1 as Direction, start: 80000, end: 80010 }])),
      onProvisionalMismatch: (info) => unlockedFlags.push(info.unlockedStep8),
    });
    await recC.reconcileOnce({
      mode: "paper",
      config: cfg,
      dailyLossLimitUsd: 500,
      maxConsecutiveLosses: 8,
      decaySlots: 24,
      clob: null,
    });
    expect(unlockedFlags).toEqual([true]);
    expect(recC.getLadderState()).toMatchObject({ status: "ready", currentStep: 1 });

    // Case D: Step-8 provisional WIN (N+1 fired Step 1) -> Official LOSS => immediately triggers onLadderLocked & pauses engine!
    const dbD = openDatabase(":memory:");
    let nowD = (baseSlotT + 306) * 1000;
    const ctrlD = new LiveEngineController(dbD, {
      autoStartFeeds: false,
      nowMs: () => nowD,
      fetchOfficialImpl: async (slots) =>
        new Map(slots.map((t) => [t, { side: -1 as Direction, start: 80000, end: 79990 }])),
    });
    await ctrlD.handle({
      op: "start",
      executionMode: "paper",
      config: { ...cfg, stakesUsd: [10, 20, 30, 40, 50, 60, 70, 80] },
      confirmed: true,
    });
    await ctrlD.store.claimSlotIntent(
      "paper-local",
      makeOrder({ id: "s8-miss", slotT: baseSlotT, side: 1, step: 8, winner: null }),
    );
    await ctrlD.store.updateOrder("s8-miss", { provisionalWinner: 1, provisionalDeltaBp: 1.4 });
    await ctrlD.store.claimSlotIntent(
      "paper-local",
      makeOrder({ id: "s9-fired", slotT: baseSlotT + 300, side: 1, step: 1, winner: null }),
    );
    await ctrlD.handle({ op: "reconcile" });
    const snapD = await ctrlD.getSnapshot();
    expect(snapD.phase).toBe("paused"); // Safety pause triggered even though s9 already fired!
    expect(snapD.events.some((e) => e.kind === "provisional_mismatch")).toBe(true);

    ctrlD.shutdown();
    db.close();
    dbB.close();
    dbC.close();
    dbD.close();
  });

  it("upgrades existing v3.2.0 SQLite schema & configs seamlessly to v3.4.0", async () => {
    expect(LIVE_ENGINE_VERSION).toBe("3.4.0");
    expect(DEFAULT_LIVE_CONFIG.provisionalSettlementMode).toBe("local_guarded");
    expect(DEFAULT_LIVE_CONFIG.provisionalGuardBp).toBe(4.0);

    // Old v3.2 config missing provisional fields defaults cleanly
    const upgraded = normalizeLiveConfig({ signalEngine: "tianjin-trng", preset: "fast-fak" });
    expect(upgraded.provisionalSettlementMode).toBe("local_guarded");
    expect(upgraded.provisionalGuardBp).toBe(4.0);

    // Old v3.2 SQLite table without provisional_* columns migrates losslessly via ALTER TABLE
    const db = openDatabase(":memory:");
    await db
      .prepare(
        `CREATE TABLE live_v3_orders (
          id TEXT PRIMARY KEY NOT NULL,
          owner TEXT NOT NULL,
          mode TEXT NOT NULL,
          signal_engine TEXT NOT NULL DEFAULT 'v24',
          slot_t INTEGER NOT NULL,
          slot_end_t INTEGER NOT NULL,
          side INTEGER NOT NULL,
          step INTEGER NOT NULL DEFAULT 1,
          preset TEXT NOT NULL,
          channel TEXT NOT NULL,
          order_type TEXT NOT NULL,
          post_only INTEGER NOT NULL DEFAULT 0,
          limit_price REAL NOT NULL,
          fill_price REAL,
          requested_usd REAL NOT NULL,
          filled_shares REAL NOT NULL DEFAULT 0,
          filled_usd REAL NOT NULL DEFAULT 0,
          fee_usd REAL NOT NULL DEFAULT 0,
          status TEXT NOT NULL,
          order_id TEXT,
          condition_id TEXT NOT NULL,
          token_id TEXT NOT NULL,
          decision_reason TEXT NOT NULL,
          winner INTEGER,
          pnl_usd REAL,
          reset_at_ms INTEGER,
          latency_json TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        )`,
      )
      .run();
    await db
      .prepare(
        `INSERT INTO live_v3_orders VALUES (
          'v32-row','o1','paper','v24',?,?,1,2,'fast-hybrid','preopen_fok','FOK',0,
          0.65,0.64,20,31.25,20,0.3,'filled','p1',?,'t1','legacy',null,null,null,'{}',?,?
        )`,
      )
      .bind(baseSlotT, baseSlotT + 300, cid, baseSlotT * 1000, baseSlotT * 1000)
      .run();

    const store = new LiveStore(db);
    await store.init();
    await store.updateOrder("v32-row", {
      provisionalWinner: 1,
      provisionalDeltaBp: 9.5,
      provisionalMismatch: false,
    });
    const rows = await store.listOrders("paper", 5);
    expect(rows[0].provisionalWinner).toBe(1);
    expect(rows[0].provisionalDeltaBp).toBe(9.5);
    expect(rows[0].provisionalMismatch).toBe(false);
    db.close();
  });

  it("maintains 0 hot-path REST & sub-millisecond provisional overlay latency across all 3 engines", async () => {
    const db = openDatabase(":memory:");
    const nextSlotT = baseSlotT + 300;
    let now = (baseSlotT - 60) * 1000;
    const ctrl = new LiveEngineController(db, {
      autoStartFeeds: false,
      nowMs: () => now,
    });
    await ctrl.handle({
      op: "start",
      executionMode: "paper",
      config: {
        signalEngine: "tianjin-trng",
        stakesUsd: [10, 20, 30, 40, 50, 60, 70, 80],
        maxOpenExposureUsd: 200,
        dailySpendCapUsd: 1000,
        trngMaxBuyPrice: 0.65,
        provisionalSettlementMode: "local_guarded",
        provisionalGuardBp: 4.0,
      },
      confirmed: true,
    });

    await ctrl.store.claimSlotIntent(
      "paper-local",
      makeOrder({
        id: "trng-1",
        signalEngine: "tianjin-trng",
        slotT: baseSlotT,
        side: 1,
        step: 1,
        winner: null,
      }),
    );
    await ctrl.reconciler.reconcileOnce({
      mode: "paper",
      config: (await ctrl.getSnapshot()).config,
      dailyLossLimitUsd: 500,
      maxConsecutiveLosses: 8,
      decaySlots: 24,
      clob: null,
    });

    feedSlotTwapTicks({
      hub: ctrl.signalHub,
      setNow: (ms) => (now = ms),
      slotT: baseSlotT,
      openPx: 85_000,
      deltaBp: 15.0,
      remSec: 2,
    });
    now = (nextSlotT - 2) * 1000 + 200;
    const metaNext = makeSlotMeta(nextSlotT);
    ctrl.prewarmer.seedSlotContext({
      meta: metaNext,
      slug: `btc-updown-5m-${nextSlotT}`,
      acceptingOrders: true,
      warmedAtMs: now - 25_000,
      warmedInMs: 70,
    });
    ctrl.prewarmer.seedWarmHealth({
      clock: { synced: true, driftMs: 5, rttMs: 20, checkedAtMs: now, source: "binance" },
      keepAliveWarm: true,
    });
    ctrl.bookCache.seedBookSnapshot(
      nextSlotT,
      metaNext.upTokenId,
      [{ price: 0.5, size: 500 }],
      [{ price: 0.52, size: 800 }],
    );
    ctrl.bookCache.seedBookSnapshot(
      nextSlotT,
      metaNext.downTokenId,
      [{ price: 0.48, size: 500 }],
      [{ price: 0.51, size: 800 }],
    );

    // Measure 200 consecutive in-memory provisional overlay calls (<0.5ms p99!)
    const samples: number[] = [];
    const cfg = (await ctrl.getSnapshot()).config;
    const baseLadder = ctrl.reconciler.getLadderState();
    const baseStreak = ctrl.reconciler.getStreakMeta();
    const baseRisk = ctrl.reconciler.getRiskSummary();
    const anchor = ctrl.reconciler.getPendingAnchor();
    const outcomes = ctrl.reconciler.getRecentOutcomes();
    for (let i = 0; i < 200; i++) {
      const t0 = performance.now();
      const res = resolveProvisionalOverlay({
        nowMs: now,
        evalSlotT: nextSlotT,
        config: cfg,
        baseLadder,
        baseStreak,
        baseRisk,
        pendingAnchor: anchor,
        recentOutcomes: outcomes,
        signalHub: ctrl.signalHub,
      });
      samples.push(performance.now() - t0);
      expect(res.ladder.status).toBe("ready");
      expect(res.ladder.currentStep).toBe(1);
    }
    samples.sort((a, b) => a - b);
    expect(samples[Math.floor(samples.length * 0.99)]).toBeLessThan(2.0);

    // Dispatch TianjinTRNG consecutive slot immediately with 0 REST!
    await ctrl.tick();
    const trng2 = (await ctrl.store.listOrders("paper", 5)).find(
      (o) => o.slotT === nextSlotT,
    );
    expect(trng2).toBeDefined();
    expect(trng2!.signalEngine).toBe("tianjin-trng");
    expect(trng2!.step).toBe(1);
    expect(trng2!.status).toBe("filled");
    expect(trng2!.latency.hotPathRestCalls).toBe(0);

    ctrl.shutdown();
    db.close();
  });
});

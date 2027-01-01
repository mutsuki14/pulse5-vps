import { describe, expect, it } from "vitest";
import { openDatabase } from "../../scripts/sqlite.mjs";
import type { Bar, SecBar } from "../../shared/pulse";
import {
  DEFAULT_LIVE_CONFIG,
  defaultLadderState,
  normalizeLiveConfig,
  validateStakesUsd,
  type EightTierStakes,
  type LiveOrderRecord,
} from "../../shared/live-v3";
import { BookCache, type SlotTokenMeta } from "./book-cache";
import { LiveEngineController } from "./controller";
import { ExecutionEngine } from "./execution-engine";
import { AdvancePredictor } from "./predictor";
import { SlotPrewarmer } from "./prewarmer";
import { evaluateHotGuard } from "./risk-guard";
import { Reconciler } from "./reconciler";
import { SignalHub } from "./signal-hub";
import { LiveStore, runStatsV3 } from "./store";

const slotT = 1_800_000_300;
const cid = "0x" + "ef".repeat(32);

function makeOrder(overrides: Partial<LiveOrderRecord> = {}): LiveOrderRecord {
  return {
    id: `ord-${Math.random().toString(16).slice(2)}`,
    mode: "live",
    signalEngine: "v24",
    slotT,
    slotEndT: slotT + 300,
    side: 1,
    step: 1,
    preset: "fast-hybrid",
    channel: "preopen_fok",
    orderType: "FOK",
    postOnly: false,
    limitPrice: 0.65,
    fillPrice: 0.64,
    requestedUsd: 25,
    filledShares: 39.0625,
    filledUsd: 25,
    feeUsd: 0.45,
    status: "filled",
    orderId: "0x" + "7".repeat(64),
    conditionId: cid,
    tokenId: "111",
    decisionReason: "test",
    winner: null,
    pnlUsd: null,
    latency: {
      signalAtMs: slotT * 1000 - 2000,
      guardMs: 0.1,
      routeMs: 0.15,
      lockMs: 0.3,
      signMs: 3.1,
      dispatchMs: 0.1,
      localTotalMs: 3.75,
      clobRttMs: 35,
      totalToAckMs: 38.75,
      hotPathRestCalls: 0,
    },
    createdAtMs: slotT * 1000 - 2000,
    updatedAtMs: slotT * 1000 - 2000,
    ...overrides,
  };
}

describe("RiskGuard, Reconciler, Kill-Switch & v2.4->v3.0 SQLite/Vault Migration", () => {
  it("enforces atomic single-slot idempotency, flat stake (no martingale), daily loss stop & consecutive loss brake", async () => {
    const db = openDatabase(":memory:");
    const store = new LiveStore(db);
    await store.init();

    // Atomic single-slot mutex: duplicate claim in same slot MUST fail.
    const first = makeOrder({ id: "slot-1-a", slotT });
    const dup = makeOrder({ id: "slot-1-b", slotT });
    expect(await store.claimSlotIntent("owner1", first)).toBe(true);
    expect(await store.claimSlotIntent("owner1", dup)).toBe(false);

    // Hot guard checks daily loss limit, consecutive loss brake, pre-open notional cap & kill-switch.
    const baseArgs = {
      nowMs: (slotT + 298) * 1000,
      slotT: slotT + 300,
      isPreOpen: true,
      limitPrice: 0.65,
      paused: false,
      config: { ...DEFAULT_LIVE_CONFIG, executionMode: "paper" as const, stakeUsd: 25, preOpenMaxNotionalUsd: 150, dailyLossLimitUsd: 100, maxConsecutiveLosses: 3 },
      risk: {
        dailySpentUsd: 50,
        dailyRealizedPnlUsd: -20,
        openExposureUsd: 0,
        consecutiveLosses: 1,
        execPriorTier: 1,
        lastMissDir: 1 as const,
        dailyLossTripped: false,
        streakBrakeTripped: false,
        killSwitched: false,
        killSwitchReason: null,
      },
      prewarm: {
        slotT: slotT + 300,
        slotEndT: slotT + 600,
        ready: true,
        conditionId: cid,
        upTokenId: "111",
        downTokenId: "222",
        version: "v2" as const,
        tickSize: 0.01,
        minOrderSize: 5,
        negRisk: false,
        feeRate: 0.05,
        feeExponent: 1,
        acceptingOrders: true,
        bookConnected: true,
        bookReady: true,
        bookAgeMs: 120,
        up: null,
        down: null,
        accountCheckedAgeMs: null,
        balanceUsd: null,
        allowanceOk: false,
        closeOnly: null,
        country: "NZ",
        clockSynced: true,
        clockDriftMs: 9,
        clockRttMs: 25,
        keepAliveWarm: true,
        warmedInMs: 90,
        issues: [],
      },
      signalHub: {
        running: true,
        usable: true,
        activeSource: "coinbase" as const,
        spotUsd: 50000,
        basisBp: 12,
        crossReturnDiffBp: 1,
        contextBarsReady: true,
        contextLastBarT: slotT,
        contextSource: "coinbase",
        healthyUsdCount: 2,
        sources: [],
        reason: "ok",
      },
      firedSlots: new Set<number>(),
      sessionValidUntil: null,
    };

    expect(evaluateHotGuard(baseArgs).ok).toBe(true);
    // Daily loss stop hit
    expect(
      evaluateHotGuard({
        ...baseArgs,
        risk: { ...baseArgs.risk, dailyRealizedPnlUsd: -105 },
      }),
    ).toMatchObject({ ok: false, code: "daily_loss_limit" });
    // Consecutive loss brake hit
    expect(
      evaluateHotGuard({
        ...baseArgs,
        risk: { ...baseArgs.risk, consecutiveLosses: 3 },
      }),
    ).toMatchObject({ ok: false, code: "consecutive_loss_brake" });
    // Pre-open shallow-book notional cap hit on active ladder tier
    expect(
      evaluateHotGuard({
        ...baseArgs,
        config: {
          ...baseArgs.config,
          stakesUsd: [200, 200, 200, 200, 200, 200, 200, 200],
          stakeUsd: 200,
          preOpenMaxNotionalUsd: 150,
          maxOpenExposureUsd: 300,
        },
        ladder: {
          ...defaultLadderState(baseArgs.config),
          currentStep: 2,
          currentStakeUsd: 200,
        },
      }),
    ).toMatchObject({ ok: false, code: "preopen_stake_exceeds_shallow_cap" });
    // Ladder settling gate blocks consecutive slot before official resolution
    expect(
      evaluateHotGuard({
        ...baseArgs,
        ladder: {
          ...defaultLadderState(baseArgs.config),
          status: "settling",
          reason: "pending official settlement",
        },
      }),
    ).toMatchObject({ ok: false, code: "ladder_settling" });
    // Ladder Step-8 lock blocks new entries until manual reset
    expect(
      evaluateHotGuard({
        ...baseArgs,
        ladder: {
          ...defaultLadderState(baseArgs.config),
          status: "locked",
          currentStep: 8,
        },
      }),
    ).toMatchObject({ ok: false, code: "ladder_locked" });
    // Kill-Switch active
    expect(
      evaluateHotGuard({
        ...baseArgs,
        risk: { ...baseArgs.risk, killSwitched: true, killSwitchReason: "manual" },
      }),
    ).toMatchObject({ ok: false, code: "kill_switch_active" });

    db.close();
  });

  it("Cold Path reconciles timeout/unknown orders via query-first and settles strictly from official Chainlink outcome", async () => {
    const db = openDatabase(":memory:");
    const store = new LiveStore(db);
    await store.init();
    const rec = makeOrder({
      id: "timeout-order",
      status: "unknown",
      filledShares: 0,
      filledUsd: 0,
      feeUsd: 0.45,
      winner: null,
      pnlUsd: null,
    });
    await store.claimSlotIntent("owner1", rec);

    let queriedOrderId = "";
    const mockClob = {
      owner: "0x" + "1".repeat(40),
      wallet: "0x" + "2".repeat(40),
      sessionAddress: "0x" + "3".repeat(40),
      validUntil: slotT + 86400,
      prewarmSlotMeta() {},
      async refreshAccountOffPath() {
        return { balanceUsd: 500, allowanceOk: true, closeOnly: false, validUntil: slotT + 86400 };
      },
      async submitOrderFast() {
        throw new Error("must not retry blindly!");
      },
      async cancelOrderFast() {
        return true;
      },
      async cancelAllOpenOrders() {},
      async queryOrderCold(orderId: string) {
        queriedOrderId = orderId;
        return { state: "filled" as const, filledShares: 40, filledUsd: 25, avgPrice: 0.625 };
      },
      close() {},
    };

    const reconciler = new Reconciler(store, {
      nowMs: () => (slotT + 330) * 1000,
      fetchOfficialImpl: async (slots) =>
        new Map(slots.map((t) => [t, { side: 1 as const, start: 50000, end: 50050 }])),
    });

    await reconciler.reconcileOnce({
      mode: "live",
      dailyLossLimitUsd: 150,
      maxConsecutiveLosses: 4,
      decaySlots: 24,
      clob: mockClob,
    });

    expect(queriedOrderId).toBe(rec.orderId);
    const updated = (await store.listOrders("live", 5))[0];
    expect(updated.status).toBe("filled");
    expect(updated.winner).toBe(1);
    // Payout = 40 * $1 - $25 principal - $0.45 fee = +$14.55
    expect(updated.pnlUsd).toBeCloseTo(14.55, 2);
    db.close();
  });

  it("reads legacy v2.4 pulse_live_orders read-only for streak continuity & safely pauses legacy v1 vault on upgrade", async () => {
    const db = openDatabase(":memory:");
    const store = new LiveStore(db);
    await store.init();

    // Seed 2 legacy v2.4 losses into pulse_live_orders.
    for (let i = 0; i < 2; i++) {
      const t = slotT - (2 - i) * 300;
      await db
        .prepare(
          `INSERT INTO pulse_live_orders (id,owner,t,side,price,shares,cost,daily,venue,mode,condition_id,status,claimed,account,step,winner)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .bind(
          `legacy-${i}`,
          "owner1",
          t,
          1,
          0.6,
          10,
          620,
          5000,
          "coinbase",
          "base",
          cid,
          "matched",
          t + 3,
          "a".repeat(64),
          1,
          -1,
        )
        .run();
    }

    const streak = await store.computeExecStreak("live", slotT, 24);
    expect(streak.prior).toBe(2);
    expect(streak.lastMissDir).toBe(1);

    // Verify legacy v1/v2 vault checkpoint safely boots into paused/paper mode (NEVER silently fires live orders).
    let savedVault: unknown = null;
    const ctrl = new LiveEngineController(
      db,
      { autoStartFeeds: false },
      {
        load: () => ({
          version: 1,
          owner: "0x" + "1".repeat(40),
          wallet: "0x" + "2".repeat(40),
          country: "NZ",
        }),
        save: (d) => {
          savedVault = d;
        },
      },
    );
    const snap = await ctrl.getSnapshot();
    expect(snap.phase).toBe("paused");
    expect(snap.executionMode).toBe("paper");

    // Verify Kill-Switch blocks start until explicitly cleared.
    await ctrl.handle({ op: "kill_switch", reason: "emergency" });
    expect((await ctrl.getSnapshot()).phase).toBe("killed");
    const blockedStart = await ctrl.handle({
      op: "start",
      executionMode: "paper",
      confirmed: true,
    });
    expect(blockedStart.status).toBe(409);
    await ctrl.handle({ op: "clear_kill_switch", confirmed: true });
    expect((await ctrl.getSnapshot()).phase).toBe("paused");
    expect(savedVault).not.toBeNull();
    ctrl.shutdown();
    db.close();
  });
});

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

function makeBullishSecBars(targetT: number, count: number, startPx = 50_000): SecBar[] {
  const bars: SecBar[] = [];
  for (let i = 0; i < count; i++) {
    const t = targetT - 60 + i;
    const o = startPx + i * 0.58;
    const c = o + 0.58;
    bars.push({ t, o, h: c + 0.05, l: o - 0.05, c, v: 2 });
  }
  return bars;
}

describe("Eight-Tier Principal Ladder (stakesUsd[1..8]) & Strict Official-Settlement State Machine", () => {
  it("validates 8-tier bounds strictly, expands legacy single stakeUsd, and refuses cap bypass", async () => {
    // Default is flat 8 × $10 (never pre-configured to escalate on loss).
    expect(DEFAULT_LIVE_CONFIG.stakesUsd).toEqual([10, 10, 10, 10, 10, 10, 10, 10]);
    expect(DEFAULT_LIVE_CONFIG.stakeUsd).toBe(10);
    expect(DEFAULT_LIVE_CONFIG.cycleAfterEight).toBe(false);

    // Legacy v3.0.0 single stakeUsd migration expands into 8 equal tiers.
    const migrated = normalizeLiveConfig({ stakeUsd: 25 });
    expect(migrated.stakesUsd).toEqual([25, 25, 25, 25, 25, 25, 25, 25]);
    expect(migrated.stakeUsd).toBe(25);

    // Validation catches wrong length, < $1, > 2 decimals, > dailySpendCapUsd, > maxOpenExposureUsd.
    expect(validateStakesUsd([10, 20], 500, 150)).toContain("八档");
    expect(validateStakesUsd([0.5, 10, 10, 10, 10, 10, 10, 10], 500, 150)).toContain("$1");
    expect(validateStakesUsd([10.123, 10, 10, 10, 10, 10, 10, 10], 500, 150)).toContain("两位小数");
    expect(validateStakesUsd([10, 20, 30, 40, 50, 60, 70, 600], 500, 1000)).toContain("单日支出上限");
    expect(validateStakesUsd([10, 20, 30, 40, 50, 60, 70, 200], 500, 150)).toContain("最大未结算敞口上限");
    expect(validateStakesUsd([10, 20, 30, 40, 50, 60, 70, 150], 500, 150)).toBe("");

    // Controller configure rejects any tier exceeding exposure cap (never silently bumps caps!).
    const db = openDatabase(":memory:");
    const ctrl = new LiveEngineController(db, { autoStartFeeds: false });
    const badRes = await ctrl.handle({
      op: "configure",
      config: {
        stakesUsd: [10, 20, 30, 40, 50, 60, 70, 200],
        maxOpenExposureUsd: 150,
        dailySpendCapUsd: 500,
      },
    });
    expect(badRes.status).toBe(400);
    expect((await ctrl.getSnapshot()).config.maxOpenExposureUsd).toBe(150);
    ctrl.shutdown();
    db.close();
  });

  it("executes full 8-tier progression: win->Step1, loss->+1, Step8 lock vs cycle, zero-fill unchanged, partial-canceled settled, Paper/Live isolated", async () => {
    const db = openDatabase(":memory:");
    const store = new LiveStore(db);
    await store.init();
    const tiers: EightTierStakes = [10, 15, 25, 40, 60, 90, 120, 150];
    const cfg = normalizeLiveConfig({
      stakesUsd: tiers,
      dailySpendCapUsd: 1000,
      maxOpenExposureUsd: 200,
      cycleAfterEight: false,
    });

    // Initial ready at Step 1.
    expect(await store.computeLadderState("paper", cfg)).toMatchObject({
      status: "ready",
      currentStep: 1,
      currentStakeUsd: 10,
    });

    // Step 1 filled but unsettled -> settling!
    await store.claimSlotIntent(
      "owner1",
      makeOrder({ id: "p-1", mode: "paper", slotT, step: 1, side: 1, status: "filled", winner: null }),
    );
    expect(await store.computeLadderState("paper", cfg)).toMatchObject({
      status: "settling",
      currentStep: 1,
    });
    // Paper activity MUST NOT affect Live ladder!
    expect(await store.computeLadderState("live", cfg)).toMatchObject({
      status: "ready",
      currentStep: 1,
      currentStakeUsd: 10,
    });

    // Step 1 official loss -> advances to Step 2 ($15).
    await store.updateOrder("p-1", { winner: -1, pnlUsd: -10 });
    expect(await store.computeLadderState("paper", cfg)).toMatchObject({
      status: "ready",
      currentStep: 2,
      currentStakeUsd: 15,
      lastOutcome: "loss",
    });

    // Step 2 rejected (0 fill) -> stays at Step 2!
    await store.claimSlotIntent(
      "owner1",
      makeOrder({
        id: "p-2-rej",
        mode: "paper",
        slotT: slotT + 300,
        step: 2,
        side: 1,
        status: "rejected",
        filledShares: 0,
        filledUsd: 0,
        winner: null,
      }),
    );
    expect(await store.computeLadderState("paper", cfg)).toMatchObject({
      status: "ready",
      currentStep: 2,
      currentStakeUsd: 15,
    });

    // Step 2 canceled AFTER partial fill -> MUST treat as real trade (settling -> settles via Chainlink -> Step 3).
    await store.claimSlotIntent(
      "owner1",
      makeOrder({
        id: "p-2-part",
        mode: "paper",
        slotT: slotT + 600,
        step: 2,
        side: 1,
        status: "canceled",
        filledShares: 12,
        filledUsd: 7.5,
        feeUsd: 0.1,
        winner: null,
      }),
    );
    expect(await store.computeLadderState("paper", cfg)).toMatchObject({
      status: "settling",
      currentStep: 2,
    });
    const reconciler = new Reconciler(store, {
      nowMs: () => (slotT + 1000) * 1000,
      fetchOfficialImpl: async (slots) =>
        new Map(slots.map((t) => [t, { side: -1 as const, start: 50000, end: 49900 }])),
    });
    await reconciler.reconcileOnce({
      mode: "paper",
      config: cfg,
      dailyLossLimitUsd: 1000,
      maxConsecutiveLosses: 8,
      decaySlots: 24,
      clob: null,
    });
    expect(reconciler.getLadderState()).toMatchObject({
      status: "ready",
      currentStep: 3,
      currentStakeUsd: 25,
    });

    // Step 3 win -> resets immediately back to Step 1 ($10).
    await store.claimSlotIntent(
      "owner1",
      makeOrder({ id: "p-3-win", mode: "paper", slotT: slotT + 900, step: 3, side: 1, status: "filled", winner: 1, pnlUsd: 12 }),
    );
    expect(await store.computeLadderState("paper", cfg)).toMatchObject({
      status: "ready",
      currentStep: 1,
      currentStakeUsd: 10,
      lastOutcome: "win",
    });

    // Step 8 official loss -> LOCKED by default (`cycleAfterEight = false`), cycles to Step 1 when `cycleAfterEight = true`.
    await store.claimSlotIntent(
      "owner1",
      makeOrder({ id: "p-8-loss", mode: "paper", slotT: slotT + 1200, step: 8, side: 1, status: "filled", winner: -1, pnlUsd: -150 }),
    );
    expect(await store.computeLadderState("paper", cfg)).toMatchObject({
      status: "locked",
      currentStep: 8,
      currentStakeUsd: 150,
    });
    expect(
      await store.computeLadderState("paper", { ...cfg, cycleAfterEight: true }),
    ).toMatchObject({
      status: "ready",
      currentStep: 1,
      currentStakeUsd: 10,
    });

    // Manual reset unlocks Step 8 back to Step 1.
    const reset = await store.resetLadder("paper", Date.now());
    expect(reset.ok).toBe(true);
    expect(await store.computeLadderState("paper", cfg)).toMatchObject({
      status: "ready",
      currentStep: 1,
      currentStakeUsd: 10,
    });
    // Live mode remained completely untouched.
    expect(await store.computeLadderState("live", cfg)).toMatchObject({
      status: "ready",
      currentStep: 1,
      lastOrderId: null,
    });
    db.close();
  });

  it("blocks consecutive slot while settling, auto-pauses on Step 8 lock, audits manual reset, and refuses reset while settling/running", async () => {
    const db = openDatabase(":memory:");
    let nowMs = (slotT - 2) * 1000;
    const ctrl = new LiveEngineController(db, {
      autoStartFeeds: false,
      nowMs: () => nowMs,
      fetchOfficialImpl: async (slots) =>
        new Map(slots.map((t) => [t, { side: -1 as const, start: 50000, end: 49900 }])),
    });

    await ctrl.handle({
      op: "start",
      executionMode: "paper",
      config: {
        stakesUsd: [10, 20, 30, 40, 50, 60, 70, 80],
        dailySpendCapUsd: 1000,
        maxOpenExposureUsd: 200,
        dailyLossLimitUsd: 1000,
        maxConsecutiveLosses: 8,
      },
      confirmed: true,
    });

    // Seed an unsettled Step-1 paper order -> ladder becomes settling.
    await ctrl.store.claimSlotIntent(
      "paper-local",
      makeOrder({ id: "unsettled-1", mode: "paper", slotT, step: 1, side: 1, status: "filled", winner: null }),
    );
    await ctrl.reconciler.refreshLadderCache("paper", (await ctrl.getSnapshot()).config);
    expect((await ctrl.getSnapshot()).ladder.status).toBe("settling");

    // Refuses reset while running AND refuses reset while settling even after pause.
    expect((await ctrl.handle({ op: "reset_ladder", confirmed: true })).status).toBe(409);
    await ctrl.handle({ op: "pause" });
    expect((await ctrl.handle({ op: "reset_ladder", confirmed: true })).status).toBe(409);

    // Seed a Step-8 order and let Reconciler settle it as loss while running -> auto-pauses!
    await ctrl.handle({ op: "resume", confirmed: true });
    await ctrl.store.claimSlotIntent(
      "paper-local",
      makeOrder({ id: "step8-live-lock", mode: "paper", slotT: slotT + 300, step: 8, side: 1, status: "filled", winner: null }),
    );
    nowMs = (slotT + 630) * 1000;
    await ctrl.handle({ op: "reconcile" });
    const lockedSnap = await ctrl.getSnapshot();
    expect(lockedSnap.ladder.status).toBe("locked");
    expect(lockedSnap.phase).toBe("paused");
    // Cannot resume while locked!
    expect((await ctrl.handle({ op: "resume", confirmed: true })).status).toBe(409);

    // Manual reset unlocks, writes audit event, and allows resume.
    const afterReset = await ctrl.handle({ op: "reset_ladder", confirmed: true });
    expect(afterReset.status).toBe(200);
    const snapReset = await ctrl.getSnapshot();
    expect(snapReset.ladder.status).toBe("ready");
    expect(snapReset.ladder.currentStep).toBe(1);
    expect(snapReset.events.some((e) => e.kind === "ladder_reset")).toBe(true);
    expect((await ctrl.handle({ op: "resume", confirmed: true })).status).toBe(200);

    ctrl.shutdown();
    db.close();
  });

  it("spills over pre-open when active tier exceeds preOpenMaxNotionalUsd and fills cleanly via post-open T1 FOK with 0 hot-path REST", async () => {
    const db = openDatabase(":memory:");
    const store = new LiveStore(db);
    await store.init();
    const t = slotT + 600;
    let now = (t - 2) * 1000;
    const hub = new SignalHub({ nowMs: () => now, enableBitstamp: false });
    const cache = new BookCache({ nowMs: () => now, webSocketCtor: undefined });
    const prewarmer = new SlotPrewarmer(cache, { nowMs: () => now });
    const predictor = new AdvancePredictor(hub);
    const events: string[] = [];
    const engine = new ExecutionEngine(
      store,
      hub,
      cache,
      prewarmer,
      predictor,
      { onEvent: (_l, kind) => events.push(kind) },
      { nowMs: () => now },
    );

    const meta: SlotTokenMeta = {
      slotT: t,
      conditionId: cid,
      upTokenId: "up-spill",
      downTokenId: "dn-spill",
      version: "v2",
      tickSize: 0.01,
      minOrderSize: 5,
      negRisk: false,
      fee: { rate: 0.05, exponent: 1, takerOnly: true },
    };
    const p60 = makePrior60(t);
    // Also provide the 61st opening bar (t - 60) with a strong bullish move for post-open T1 FOK.
    const lastC = p60[59].c;
    const openBar: Bar = {
      t: t - 60,
      o: lastC,
      h: lastC + 36,
      l: lastC - 1,
      c: lastC + 35,
      v: 40,
    };
    hub.seedContextBars([...p60, openBar], "test");
    for (const b of makeBullishSecBars(t, 58, lastC)) {
      now = b.t * 1000 + 100;
      hub.ingestTick("coinbase", b.c, now, { o: b.o, h: b.h, l: b.l, v: b.v });
    }
    now = (t - 2) * 1000;
    prewarmer.seedSlotContext({
      meta,
      slug: `btc-updown-5m-${t}`,
      acceptingOrders: true,
      warmedAtMs: now - 25_000,
      warmedInMs: 85,
    });
    prewarmer.seedWarmHealth({
      clock: { synced: true, driftMs: 5, rttMs: 20, checkedAtMs: now, source: "binance" },
      keepAliveWarm: true,
    });
    // Deep book ($2,400+) at 61¢ (inside market agreement, maxModelDivergence=0.12 & positive post-fee EV).
    cache.seedBookSnapshot(t, meta.upTokenId, [{ price: 0.60, size: 1000 }], [{ price: 0.61, size: 4000 }]);
    cache.seedBookSnapshot(t, meta.downTokenId, [{ price: 0.38, size: 1000 }], [{ price: 0.40, size: 4000 }]);

    const cfg = normalizeLiveConfig({
      executionMode: "paper",
      preset: "fast-hybrid",
      stakesUsd: [50, 200, 200, 200, 200, 200, 200, 200],
      preOpenMaxNotionalUsd: 150,
      maxOpenExposureUsd: 300,
      dailySpendCapUsd: 1000,
      enablePostOpenFallback: true,
    });
    const ladderStep2 = {
      ...defaultLadderState(cfg),
      currentStep: 2 as const,
      currentStakeUsd: 200,
    };
    const risk = {
      dailySpentUsd: 0,
      dailyRealizedPnlUsd: 0,
      openExposureUsd: 0,
      consecutiveLosses: 1,
      execPriorTier: 1,
      lastMissDir: -1 as const,
      dailyLossTripped: false,
      streakBrakeTripped: false,
      killSwitched: false,
      killSwitchReason: null,
    };

    // 1. Pre-open MUST skip cleanly without muting the slot!
    const preRec = await engine.tryExecutePreOpen({
      owner: "paper-spill",
      paused: false,
      config: cfg,
      ladder: ladderStep2,
      risk,
      streakMeta: { prior: 1, lastMissDir: -1, lastMissAt: t - 300 },
      clob: null,
    });
    expect(preRec).toBeNull();
    expect(events).toContain("preopen_stake_exceeds_shallow_cap");
    expect(engine.hasFired(t)).toBe(false);

    // 2. Post-open (t + 1s) executes Step 2 ($200) cleanly via V2.2-T1 FOK with 0 hot-path REST!
    // Complete final 2 seconds of the 60s window so the 61st 1m bar rolls up cleanly.
    for (let i = 58; i < 60; i++) {
      const secT = t - 60 + i;
      const o = lastC + i * 0.58;
      const c = o + 0.58;
      now = secT * 1000 + 100;
      hub.ingestTick("coinbase", c, now, { o, h: c + 0.05, l: o - 0.05, v: 2 });
    }
    now = (t + 1) * 1000;
    cache.seedBookSnapshot(t, meta.upTokenId, [{ price: 0.60, size: 1000 }], [{ price: 0.61, size: 4000 }]);
    cache.seedBookSnapshot(t, meta.downTokenId, [{ price: 0.38, size: 1000 }], [{ price: 0.40, size: 4000 }]);
    const fbRec = await engine.tryExecutePostOpenFallback({
      owner: "paper-spill",
      paused: false,
      config: cfg,
      ladder: ladderStep2,
      risk,
      streakMeta: { prior: 1, lastMissDir: -1, lastMissAt: t - 300 },
      clob: null,
    });
    expect(fbRec).not.toBeNull();
    expect(fbRec!.channel).toBe("fallback_fok");
    expect(fbRec!.step).toBe(2);
    expect(fbRec!.requestedUsd).toBe(200);
    expect(fbRec!.status).toBe("filled");
    expect(fbRec!.latency.hotPathRestCalls).toBe(0);

    await engine.cancelAllActive(null);
    db.close();
  });

  it("upgrades existing v3.0.0 live_v3_orders table seamlessly (adds step & reset_at_ms) and reports real per-step stats", async () => {
    const db = openDatabase(":memory:");
    // Simulate a pre-existing v3.0.0 schema WITHOUT `step` or `reset_at_ms`.
    await db
      .prepare(
        `CREATE TABLE live_v3_orders (
          id TEXT PRIMARY KEY NOT NULL,
          owner TEXT NOT NULL,
          mode TEXT NOT NULL,
          slot_t INTEGER NOT NULL,
          slot_end_t INTEGER NOT NULL,
          side INTEGER NOT NULL,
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
          latency_json TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        )`,
      )
      .run();
    await db
      .prepare(
        `INSERT INTO live_v3_orders VALUES (
          'v300-row','owner1','live',?,?,1,'fast-hybrid','preopen_fok','FOK',0,
          0.65,0.64,25,39,25,0.4,'filled','0x1',?,'111','legacy',-1,-25.4,'{}',?,?
        )`,
      )
      .bind(slotT, slotT + 300, cid, slotT * 1000, slotT * 1000)
      .run();

    const store = new LiveStore(db);
    await store.init();
    const orders = await store.listOrders("live", 5);
    expect(orders[0].step).toBe(1);

    // Since v3.0.0 row lost at step 1, upgraded ladder smoothly advances to Step 2!
    const ladder = await store.computeLadderState("live", DEFAULT_LIVE_CONFIG);
    expect(ladder.currentStep).toBe(2);

    // Insert a Step 2 win and verify runStatsV3 aggregates real per-step counts!
    await store.claimSlotIntent(
      "owner1",
      makeOrder({ id: "v301-step2", mode: "live", slotT: slotT + 300, step: 2, side: 1, status: "filled", winner: 1, pnlUsd: 10 }),
    );
    const stats = await runStatsV3(db, 1, slotT + 1000);
    expect(stats.steps[0]).toMatchObject({ step: 1, attempts: 1, matched: 1, won: 0, lost: 1 });
    expect(stats.steps[1]).toMatchObject({ step: 2, attempts: 1, matched: 1, won: 1, lost: 0 });
    db.close();
  });
});

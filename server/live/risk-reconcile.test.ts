import { describe, expect, it } from "vitest";
import { openDatabase } from "../../scripts/sqlite.mjs";
import { DEFAULT_LIVE_CONFIG, type LiveOrderRecord } from "../../shared/live-v3";
import { LiveEngineController } from "./controller";
import { evaluateHotGuard } from "./risk-guard";
import { Reconciler } from "./reconciler";
import { LiveStore } from "./store";

const slotT = 1_800_000_300;
const cid = "0x" + "ef".repeat(32);

function makeOrder(overrides: Partial<LiveOrderRecord> = {}): LiveOrderRecord {
  return {
    id: `ord-${Math.random().toString(16).slice(2)}`,
    mode: "live",
    slotT,
    slotEndT: slotT + 300,
    side: 1,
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
    // Pre-open shallow-book notional cap hit
    expect(
      evaluateHotGuard({
        ...baseArgs,
        config: { ...baseArgs.config, stakeUsd: 200, preOpenMaxNotionalUsd: 150 },
      }),
    ).toMatchObject({ ok: false, code: "preopen_notional_cap" });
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

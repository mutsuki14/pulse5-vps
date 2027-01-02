import { describe, expect, it } from "vitest";
import { openDatabase } from "../../scripts/sqlite.mjs";
import { depositCandidates } from "../../shared/deposit";
import type { Bar } from "../../shared/pulse";
import {
  DEFAULT_LIVE_CONFIG,
  LIVE_ENGINE_VERSION,
  describeConfigChanges,
  validateLadderStep,
  type EightTierStakes,
  type EngineSnapshot,
  type LiveOrderRecord,
} from "../../shared/live-v3";
import type { FastClobExecutor } from "./clob-fast";
import { LiveEngineController } from "./controller";

const baseSlotT = 1_800_000_300;
const cid = "0x" + "cd".repeat(32);

function makeOrder(overrides: Partial<LiveOrderRecord> = {}): LiveOrderRecord {
  return {
    id: `ord-${Math.random().toString(16).slice(2)}`,
    mode: "paper",
    signalEngine: "v24",
    slotT: baseSlotT,
    slotEndT: baseSlotT + 300,
    side: 1,
    step: 1,
    preset: "fast-hybrid",
    channel: "preopen_fok",
    orderType: "FOK",
    postOnly: false,
    limitPrice: 0.65,
    fillPrice: 0.64,
    requestedUsd: 10,
    filledShares: 15.625,
    filledUsd: 10,
    feeUsd: 0.18,
    status: "filled",
    orderId: "0x" + "9".repeat(64),
    conditionId: cid,
    tokenId: "111",
    decisionReason: "test",
    winner: null,
    pnlUsd: null,
    latency: {
      signalAtMs: baseSlotT * 1000 - 2000,
      guardMs: 0.1,
      routeMs: 0.15,
      lockMs: 0.25,
      signMs: 0.5,
      dispatchMs: 0.1,
      localTotalMs: 1.1,
      clobRttMs: 22,
      totalToAckMs: 23.1,
      hotPathRestCalls: 0,
    },
    createdAtMs: baseSlotT * 1000 - 2000,
    updatedAtMs: baseSlotT * 1000 - 2000,
    ...overrides,
  };
}

function seedWarmPreOpen(
  ctrl: LiveEngineController,
  slotT: number,
  setNow: (ms: number) => void,
  upAsk = 0.65,
  dnAsk = 0.36,
): void {
  let px = 50000;
  const p60: Bar[] = Array.from({ length: 60 }, (_, i) => {
    const t = slotT - (61 - i) * 60;
    const o = px;
    const c = o + Math.sin(i / 4) * 18 + 3;
    px = c;
    return { t, o, h: Math.max(o, c) + 5, l: Math.min(o, c) - 5, c, v: 25 };
  });
  ctrl.signalHub.seedContextBars(p60, "test");
  for (let i = 0; i < 58; i++) {
    const tSec = slotT - 60 + i;
    const o = p60[59].c + i * 0.58;
    const c = o + 0.58;
    const tickMs = tSec * 1000 + 100;
    setNow(tickMs);
    ctrl.signalHub.ingestTick("coinbase", c, tickMs, {
      o,
      h: c + 0.05,
      l: o - 0.05,
      v: 2,
    });
  }
  const nowMs = (slotT - 2) * 1000;
  setNow(nowMs);
  ctrl.prewarmer.seedSlotContext({
    meta: {
      slotT,
      conditionId: cid,
      upTokenId: `up-${slotT}`,
      downTokenId: `dn-${slotT}`,
      version: "v2",
      tickSize: 0.01,
      minOrderSize: 5,
      negRisk: false,
      fee: { rate: 0.05, exponent: 1, takerOnly: true },
    },
    slug: `btc-updown-5m-${slotT}`,
    acceptingOrders: true,
    warmedAtMs: nowMs - 20_000,
    warmedInMs: 42,
  });
  ctrl.prewarmer.seedWarmHealth({
    clock: {
      synced: true,
      driftMs: 6,
      rttMs: 18,
      checkedAtMs: nowMs,
      source: "binance",
    },
    keepAliveWarm: true,
    region: {
      checkedAtMs: nowMs,
      country: "NZ",
      blocked: false,
      allowed: true,
      error: null,
    },
    account: {
      checkedAtMs: nowMs,
      balanceUsd: 5000,
      allowanceOk: true,
      closeOnly: false,
      validUntil: Math.floor(nowMs / 1000) + 86400,
      error: null,
    },
  });
  ctrl.bookCache.seedBookSnapshot(
    slotT,
    `up-${slotT}`,
    [{ price: Number((upAsk - 0.02).toFixed(2)), size: 200 }],
    [{ price: upAsk, size: 400 }],
  );
  ctrl.bookCache.seedBookSnapshot(
    slotT,
    `dn-${slotT}`,
    [{ price: Number((dnAsk - 0.02).toFixed(2)), size: 200 }],
    [{ price: dnAsk, size: 400 }],
  );
}

describe("Pulse5 v3.6.0 Pause & Adjust (热调算法/预判/档位/全参数不断会话)", () => {
  it("keeps live OKX CLOB session intact during pause, atomically applies algorithm/provisional/tier/risk changes and resumes", async () => {
    expect(LIVE_ENGINE_VERSION).toBe("3.6.0");
    expect(validateLadderStep(1)).toBe("");
    expect(validateLadderStep(8)).toBe("");
    expect(validateLadderStep(0)).not.toBe("");
    expect(validateLadderStep(9)).not.toBe("");
    expect(validateLadderStep(2.5)).not.toBe("");

    const db = openDatabase(":memory:");
    const nowMs = (baseSlotT - 2) * 1000;
    let clobClosed = 0;
    let clobConnectCalls = 0;
    let savedVault: unknown = null;

    const ownerAddr = ("0x" + "12".repeat(20)) as `0x${string}`;
    const walletAddr = depositCandidates(ownerAddr)[0] as `0x${string}`;
    const fakeClob: FastClobExecutor = {
      owner: ownerAddr,
      wallet: walletAddr,
      sessionAddress: "0x" + "3".repeat(40),
      validUntil: baseSlotT + 86400,
      prewarmSlotMeta() {},
      async refreshAccountOffPath() {
        return {
          balanceUsd: 5000,
          allowanceOk: true,
          closeOnly: false,
          validUntil: baseSlotT + 86400,
        };
      },
      async submitOrderFast(req) {
        return {
          ok: true,
          orderId: "0x" + "a".repeat(64),
          status: "filled",
          filledShares: req.shares,
          filledUsd: Number((req.shares * req.price).toFixed(4)),
          avgPrice: req.price,
          signMs: 0.4,
          rttMs: 12,
          hotPathRestCalls: 0,
        };
      },
      async cancelOrderFast() {
        return true;
      },
      async cancelAllOpenOrders() {},
      async queryOrderCold() {
        return {
          state: "filled",
          filledShares: 15,
          filledUsd: 10,
          avgPrice: 0.65,
        };
      },
      close() {
        clobClosed++;
      },
    };

    const ctrl = new LiveEngineController(
      db,
      {
        autoStartFeeds: false,
        nowMs: () => nowMs,
        fetchImpl: async () =>
          Response.json({ country: "NZ", blocked: false }, { status: 200 }),
        connectClob: async () => {
          clobConnectCalls++;
          return fakeClob;
        },
      },
      {
        save: (v) => {
          savedVault = v;
        },
      },
    );

    const prepRes = await ctrl.handle({
      op: "prepare",
      owner: ownerAddr,
      wallet: walletAddr,
    });
    expect(prepRes.status).toBe(200);
    const prep = (await prepRes.json()) as { token: string };

    const startRes = await ctrl.handle({
      op: "start",
      executionMode: "live",
      token: prep.token,
      validUntil: baseSlotT + 86400,
      confirmed: true,
    });
    expect(startRes.status).toBe(200);
    expect(clobConnectCalls).toBe(1);

    // While running, direct configure / set_ladder_step / apply_and_resume MUST be rejected (409).
    expect(
      (await ctrl.handle({ op: "configure", config: { leadSec: 5 } })).status,
    ).toBe(409);
    expect(
      (
        await ctrl.handle({
          op: "set_ladder_step",
          step: 3,
          confirmed: true,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await ctrl.handle({
          op: "apply_and_resume",
          config: { leadSec: 5 },
          confirmed: true,
        })
      ).status,
    ).toBe(409);

    // Pause for adjustment -> live CLOB session stays connected & authorized!
    const pauseRes = await ctrl.handle({ op: "pause" });
    expect(pauseRes.status).toBe(200);
    const pausedSnap = (await pauseRes.json()) as EngineSnapshot;
    expect(pausedSnap.phase).toBe("paused");
    expect(pausedSnap.wallet.authorized).toBe(true);
    expect(clobClosed).toBe(0);

    // Atomically adjust engine, provisional mode, preset, 8-tier stakes, risk limits, clock drift & jump to Step 4!
    const newStakes: EightTierStakes = [15, 25, 45, 80, 120, 160, 200, 250];
    const applyRes = await ctrl.handle({
      op: "apply_and_resume",
      config: {
        executionMode: "live",
        signalEngine: "lowstreak-20d",
        lowStreakPreset: "hybrid-floor20",
        shieldMaxBuyPrice: 0.92,
        provisionalSettlementMode: "local_always",
        preset: "early20s",
        leadSec: 20,
        stakesUsd: newStakes,
        cycleAfterEight: true,
        dailySpendCapUsd: 2000,
        maxOpenExposureUsd: 500,
        dailyLossLimitUsd: 400,
        maxConsecutiveLosses: 6,
        maxClockDriftMs: 150,
      },
      targetLadderStep: 4,
      confirmed: true,
    });
    expect(applyRes.status).toBe(200);
    const liveSnap = (await applyRes.json()) as EngineSnapshot;
    expect(liveSnap.phase).toBe("running");
    expect(liveSnap.paused).toBe(false);
    expect(liveSnap.executionMode).toBe("live");
    expect(liveSnap.wallet.authorized).toBe(true);
    expect(clobClosed).toBe(0);
    expect(clobConnectCalls).toBe(1); // ZERO reconnects or re-signing!
    expect(liveSnap.config.signalEngine).toBe("lowstreak-20d");
    expect(liveSnap.config.lowStreakPreset).toBe("hybrid-floor20");
    expect(liveSnap.config.shieldMaxBuyPrice).toBe(0.92);
    expect(liveSnap.config.provisionalSettlementMode).toBe("local_always");
    expect(liveSnap.config.preset).toBe("early20s");
    expect(liveSnap.config.leadSec).toBe(20);
    expect(liveSnap.config.stakesUsd).toEqual(newStakes);
    expect(liveSnap.config.cycleAfterEight).toBe(true);
    expect(liveSnap.config.maxClockDriftMs).toBe(150);
    expect(liveSnap.ladder.status).toBe("ready");
    expect(liveSnap.ladder.currentStep).toBe(4);
    expect(liveSnap.ladder.currentStakeUsd).toBe(80);
    expect(liveSnap.ladder.manualOverride).toBe(true);
    expect(liveSnap.events.some((e) => e.kind === "pause_adjust_apply")).toBe(
      true,
    );
    expect(liveSnap.events.some((e) => e.kind === "ladder_step_override")).toBe(
      true,
    );
    expect((savedVault as { phase?: string })?.phase).toBe("running");

    // Verify describeConfigChanges produced clean Chinese diff summary
    const diffs = describeConfigChanges(
      DEFAULT_LIVE_CONFIG,
      liveSnap.config,
      1,
      4,
    );
    expect(diffs.some((d) => d.includes("V2.4→LowStreak-20D"))).toBe(true);
    expect(diffs.some((d) => d.includes("第1档→第4档"))).toBe(true);

    ctrl.shutdown();
    db.close();
  });

  it("validates atomically on apply_and_resume: rejects bad stakes, bad step, unauthorized live flip, or locked Step 8 without mutating state", async () => {
    const db = openDatabase(":memory:");
    let nowMs = (baseSlotT + 630) * 1000;
    const ctrl = new LiveEngineController(db, {
      autoStartFeeds: false,
      nowMs: () => nowMs,
      fetchOfficialImpl: async (slots) =>
        new Map(
          slots.map((t) => [t, { side: -1 as const, start: 60000, end: 59800 }]),
        ),
    });

    await ctrl.handle({
      op: "start",
      executionMode: "paper",
      config: {
        stakesUsd: [10, 20, 30, 40, 50, 60, 70, 80],
        dailySpendCapUsd: 500,
        maxOpenExposureUsd: 150,
      },
      confirmed: true,
    });
    await ctrl.handle({ op: "pause" });

    // 1. Invalid stake (> maxOpenExposureUsd) -> 400, remains paused with original config untouched
    const badStake = await ctrl.handle({
      op: "apply_and_resume",
      config: {
        signalEngine: "tianjin-trng",
        stakesUsd: [10, 20, 30, 40, 50, 60, 70, 300],
      },
      targetLadderStep: 3,
      confirmed: true,
    });
    expect(badStake.status).toBe(400);
    let snap = await ctrl.getSnapshot();
    expect(snap.phase).toBe("paused");
    expect(snap.config.signalEngine).toBe("v24");
    expect(snap.ladder.currentStep).toBe(1);

    // 2. Invalid targetLadderStep -> 400, untouched
    const badStep = await ctrl.handle({
      op: "apply_and_resume",
      config: { signalEngine: "tianjin-trng" },
      targetLadderStep: 9 as unknown as 1,
      confirmed: true,
    });
    expect(badStep.status).toBe(400);
    snap = await ctrl.getSnapshot();
    expect(snap.phase).toBe("paused");
    expect(snap.config.signalEngine).toBe("v24");

    // 3. Unauthorized paper -> live escalation during pause-adjust -> 409, untouched
    const badLive = await ctrl.handle({
      op: "apply_and_resume",
      config: { executionMode: "live", signalEngine: "tianjin-trng" },
      confirmed: true,
    });
    expect(badLive.status).toBe(409);
    snap = await ctrl.getSnapshot();
    expect(snap.phase).toBe("paused");
    expect(snap.config.executionMode).toBe("paper");
    expect(snap.config.signalEngine).toBe("v24");

    // 4. Step-8 locked: apply_and_resume WITHOUT targetLadderStep rejects 409 & leaves config untouched;
    //    WITH targetLadderStep=2 atomically unlocks and resumes at Step 2!
    await ctrl.store.claimSlotIntent(
      "paper-local",
      makeOrder({
        id: "step8-lock-ord",
        mode: "paper",
        slotT: baseSlotT,
        step: 8,
        side: 1,
        status: "filled",
        winner: null,
      }),
    );
    await ctrl.handle({ op: "reconcile" });
    snap = await ctrl.getSnapshot();
    expect(snap.ladder.status).toBe("locked");
    expect(snap.phase).toBe("paused");

    const lockedReject = await ctrl.handle({
      op: "apply_and_resume",
      config: { signalEngine: "lowstreak-20d" },
      confirmed: true,
    });
    expect(lockedReject.status).toBe(409);
    expect((await ctrl.getSnapshot()).config.signalEngine).toBe("v24");
    expect((await ctrl.getSnapshot()).phase).toBe("paused");

    nowMs += 1000;
    const unlockApply = await ctrl.handle({
      op: "apply_and_resume",
      config: { signalEngine: "lowstreak-20d" },
      targetLadderStep: 2,
      confirmed: true,
    });
    expect(unlockApply.status).toBe(200);
    const unlockedSnap = (await unlockApply.json()) as EngineSnapshot;
    expect(unlockedSnap.phase).toBe("running");
    expect(unlockedSnap.config.signalEngine).toBe("lowstreak-20d");
    expect(unlockedSnap.ladder.status).toBe("ready");
    expect(unlockedSnap.ladder.currentStep).toBe(2);
    expect(unlockedSnap.ladder.currentStakeUsd).toBe(20);
    expect(unlockedSnap.ladder.manualOverride).toBe(true);

    ctrl.shutdown();
    db.close();
  });

  it("prevents pre-override unsettled order official settlement from clobbering manual tier pin, then resumes normal ladder progression on subsequent orders", async () => {
    const db = openDatabase(":memory:");
    let nowMs = (baseSlotT + 20) * 1000;
    const officialOutcomes = new Map<number, 1 | -1>([
      [baseSlotT, -1], // old order settles LOSS
      [baseSlotT + 300, -1], // new Step-5 order settles LOSS -> advances to Step 6!
      [baseSlotT + 600, 1], // Step-6 order settles WIN -> resets to Step 1!
    ]);

    const ctrl = new LiveEngineController(db, {
      autoStartFeeds: false,
      nowMs: () => nowMs,
      fetchOfficialImpl: async (slots) => {
        const out = new Map<number, { side: 1 | -1; start: number; end: number }>();
        for (const t of slots) {
          const s = officialOutcomes.get(t);
          if (s) out.set(t, { side: s, start: 60000, end: s === 1 ? 60100 : 59900 });
        }
        return out;
      },
    });

    await ctrl.handle({
      op: "start",
      executionMode: "paper",
      config: {
        stakesUsd: [10, 20, 30, 40, 50, 60, 70, 80],
        dailySpendCapUsd: 1000,
        maxOpenExposureUsd: 300,
        dailyLossLimitUsd: 1000,
      },
      confirmed: true,
    });

    // Old Step-1 order is filled but NOT yet officially settled.
    await ctrl.store.claimSlotIntent(
      "paper-local",
      makeOrder({
        id: "pre-override-ord",
        mode: "paper",
        slotT: baseSlotT,
        slotEndT: baseSlotT + 300,
        step: 1,
        side: 1,
        status: "filled",
        winner: null,
        createdAtMs: baseSlotT * 1000 - 2000,
      }),
    );

    // Operator pauses and explicitly pins next order to Step 5 ($50).
    await ctrl.handle({ op: "pause" });
    const pinRes = await ctrl.handle({
      op: "apply_and_resume",
      targetLadderStep: 5,
      confirmed: true,
    });
    expect(pinRes.status).toBe(200);
    let snap = (await pinRes.json()) as EngineSnapshot;
    expect(snap.ladder.status).toBe("ready");
    expect(snap.ladder.currentStep).toBe(5);
    expect(snap.ladder.currentStakeUsd).toBe(50);
    expect(snap.ladder.manualOverride).toBe(true);

    // Later, official Chainlink settlement arrives for the OLD pre-override Step-1 order (LOSS).
    nowMs = (baseSlotT + 310) * 1000;
    await ctrl.handle({ op: "reconcile" });
    snap = await ctrl.getSnapshot();
    const oldRow = snap.orders.find((o) => o.id === "pre-override-ord");
    expect(oldRow?.winner).toBe(-1);
    expect(oldRow?.pnlUsd).not.toBeNull();
    // MUST NOT clobber the user's explicit Step 5 pin!
    expect(snap.ladder.status).toBe("ready");
    expect(snap.ladder.currentStep).toBe(5);
    expect(snap.ladder.currentStakeUsd).toBe(50);
    expect(snap.ladder.manualOverride).toBe(true);

    // Next order fires at Step 5 after override -> loses -> normal progression advances to Step 6 ($60)!
    await ctrl.store.claimSlotIntent(
      "paper-local",
      makeOrder({
        id: "post-override-step5",
        mode: "paper",
        slotT: baseSlotT + 300,
        slotEndT: baseSlotT + 600,
        step: 5,
        side: 1,
        requestedUsd: 50,
        filledUsd: 50,
        status: "filled",
        winner: null,
        createdAtMs: nowMs + 1000,
      }),
    );
    nowMs = (baseSlotT + 610) * 1000;
    await ctrl.handle({ op: "reconcile" });
    snap = await ctrl.getSnapshot();
    expect(snap.ladder.status).toBe("ready");
    expect(snap.ladder.currentStep).toBe(6);
    expect(snap.ladder.currentStakeUsd).toBe(60);
    expect(snap.ladder.manualOverride).toBeUndefined();

    // Next order at Step 6 wins -> resets to Step 1 ($10)!
    await ctrl.store.claimSlotIntent(
      "paper-local",
      makeOrder({
        id: "post-override-step6",
        mode: "paper",
        slotT: baseSlotT + 600,
        slotEndT: baseSlotT + 900,
        step: 6,
        side: 1,
        requestedUsd: 60,
        filledUsd: 60,
        status: "filled",
        winner: null,
        createdAtMs: nowMs + 1000,
      }),
    );
    nowMs = (baseSlotT + 910) * 1000;
    await ctrl.handle({ op: "reconcile" });
    snap = await ctrl.getSnapshot();
    expect(snap.ladder.status).toBe("ready");
    expect(snap.ladder.currentStep).toBe(1);
    expect(snap.ladder.currentStakeUsd).toBe(10);

    ctrl.shutdown();
    db.close();
  });

  it("refreshes risk & streak caches immediately on pause-adjust (0 lag), isolates paper/live overrides, and persists across SQLite restart", async () => {
    const db = openDatabase(":memory:");
    const nowMs = (baseSlotT + 900) * 1000;
    const ctrl = new LiveEngineController(db, {
      autoStartFeeds: false,
      nowMs: () => nowMs,
    });

    // Seed 3 settled losses totaling -$120 -> trips dailyLossLimit ($100) and consecutiveLosses (3)
    for (let i = 0; i < 3; i++) {
      await ctrl.store.claimSlotIntent(
        "paper-local",
        makeOrder({
          id: `loss-${i}`,
          mode: "paper",
          slotT: baseSlotT + i * 300,
          slotEndT: baseSlotT + (i + 1) * 300,
          step: (i + 1) as 1 | 2 | 3,
          side: 1,
          requestedUsd: 40,
          filledUsd: 40,
          feeUsd: 0,
          status: "filled",
          winner: -1,
          pnlUsd: -40,
          createdAtMs: (baseSlotT + i * 300) * 1000,
        }),
      );
    }

    await ctrl.handle({
      op: "start",
      executionMode: "paper",
      config: {
        dailyLossLimitUsd: 100,
        maxConsecutiveLosses: 3,
        dailySpendCapUsd: 1000,
        maxOpenExposureUsd: 300,
      },
      confirmed: true,
    });
    expect(ctrl.reconciler.getRiskSummary().dailyLossTripped).toBe(true);
    expect(ctrl.reconciler.getRiskSummary().streakBrakeTripped).toBe(true);

    // Pause -> raise limits via apply_and_resume -> caches clear IMMEDIATELY without waiting for 5s cold tick!
    await ctrl.handle({ op: "pause" });
    const raised = await ctrl.handle({
      op: "apply_and_resume",
      config: {
        dailyLossLimitUsd: 300,
        maxConsecutiveLosses: 8,
      },
      targetLadderStep: 6,
      confirmed: true,
    });
    expect(raised.status).toBe(200);
    expect(ctrl.reconciler.getRiskSummary().dailyLossTripped).toBe(false);
    expect(ctrl.reconciler.getRiskSummary().streakBrakeTripped).toBe(false);
    expect(ctrl.reconciler.getLadderState().currentStep).toBe(6);

    // Paper & Live manual overrides remain strictly isolated
    await ctrl.store.setManualLadderStep("live", 2, nowMs);
    const paperLadder = await ctrl.store.computeLadderState(
      "paper",
      DEFAULT_LIVE_CONFIG,
    );
    const liveLadder = await ctrl.store.computeLadderState(
      "live",
      DEFAULT_LIVE_CONFIG,
    );
    expect(paperLadder.currentStep).toBe(6);
    expect(liveLadder.currentStep).toBe(2);

    // Restart persistence: a fresh controller against the same SQLite DB retains Step 6 override!
    ctrl.shutdown();
    const ctrl2 = new LiveEngineController(db, {
      autoStartFeeds: false,
      nowMs: () => nowMs + 5000,
    });
    const snap2 = await ctrl2.getSnapshot();
    expect(snap2.ladder.currentStep).toBe(6);
    expect(snap2.ladder.manualOverride).toBe(true);

    // reset_ladder clears the manual override back to Step 1
    const resetRes = await ctrl2.handle({ op: "reset_ladder", confirmed: true });
    expect(resetRes.status).toBe(200);
    const snap3 = (await resetRes.json()) as EngineSnapshot;
    expect(snap3.ladder.currentStep).toBe(1);
    expect(snap3.ladder.manualOverride).toBeUndefined();

    ctrl2.shutdown();
    db.close();
  });

  it("maintains hotPathRestCalls=0 and slot idempotency across mid-session engine & tier switch (v24 -> tianjin-trng Step 3)", async () => {
    const db = openDatabase(":memory:");
    let nowMs = (baseSlotT - 2) * 1000;
    const ctrl = new LiveEngineController(db, {
      autoStartFeeds: false,
      nowMs: () => nowMs,
    });

    const setNow = (ms: number) => {
      nowMs = ms;
    };
    seedWarmPreOpen(ctrl, baseSlotT, setNow, 0.65, 0.36);
    await ctrl.handle({
      op: "start",
      executionMode: "paper",
      config: {
        signalEngine: "v24",
        preset: "fast-hybrid",
        stakesUsd: [10, 20, 35, 50, 60, 70, 80, 90],
        dailySpendCapUsd: 1000,
        maxOpenExposureUsd: 200,
      },
      confirmed: true,
    });

    // Slot 1 fires under v24 at Step 1 ($10) with 0 hot-path REST
    await ctrl.tick();
    let snap = await ctrl.getSnapshot();
    expect(snap.orders.length).toBe(1);
    expect(snap.orders[0].signalEngine).toBe("v24");
    expect(snap.orders[0].step).toBe(1);
    expect(snap.orders[0].requestedUsd).toBe(10);
    expect(snap.orders[0].latency.hotPathRestCalls).toBe(0);

    // Pause -> hot-switch to TianjinTRNG + Step 3 ($35) -> apply_and_resume!
    await ctrl.handle({ op: "pause" });
    ctrl.trngPrewarmer.seedWarmFactors({
      weather: {
        ok: true,
        source: "open-meteo",
        tempMaxC: 3.2,
        forecastDateBjt: "2027-01-01",
      },
      drand: {
        ok: true,
        source: "drand-quicknet",
        round: 35334999,
        randomness: "c".repeat(64),
      },
      btcTip: {
        ok: true,
        source: "mempool.space",
        height: 982900,
        hash: "d".repeat(64),
      },
    });
    const switched = await ctrl.handle({
      op: "apply_and_resume",
      config: {
        signalEngine: "tianjin-trng",
        trngMaxBuyPrice: 0.6,
        preset: "fast-fak",
        leadSec: 3,
      },
      targetLadderStep: 3,
      confirmed: true,
    });
    expect(switched.status).toBe(200);

    // Trying to re-tick Slot 1 MUST NOT duplicate Slot 1!
    await ctrl.tick();
    expect((await ctrl.getSnapshot()).orders.length).toBe(1);

    // Move to Slot 2 pre-open (t = slot2 - 2s) -> fires under TianjinTRNG at Step 3 ($35) with 0 hot-path REST!
    const slot2 = baseSlotT + 300;
    seedWarmPreOpen(ctrl, slot2, setNow, 0.52, 0.5);
    await ctrl.tick();
    snap = await ctrl.getSnapshot();
    expect(snap.orders.length).toBe(2);
    const ord2 = snap.orders.find((o) => o.slotT === slot2);
    expect(ord2).toBeDefined();
    expect(ord2?.signalEngine).toBe("tianjin-trng");
    expect(ord2?.step).toBe(3);
    expect(ord2?.requestedUsd).toBe(35);
    expect(ord2?.status).toBe("filled");
    expect(ord2?.latency.hotPathRestCalls).toBe(0);
    expect(ord2?.latency.localTotalMs).toBeLessThan(20);

    ctrl.shutdown();
    db.close();
  });
});

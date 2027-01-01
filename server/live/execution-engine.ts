import {
  polymarketTakerFee,
  shouldSpotCancel,
} from "../../shared/engine";
import type { Direction, StreakMeta } from "../../shared/pulse";
import {
  defaultLadderState,
  type LadderState,
  type LadderStep,
  type LatencyBreakdownMs,
  type LiveEngineConfig,
  type LiveOrderRecord,
  type OrderChannel,
  type RiskSummary,
  type SignalEngineId,
} from "../../shared/live-v3";
import { estimateSweepFromAsks, type BookCache } from "./book-cache";
import type { FastClobExecutor } from "./clob-fast";
import type { AdvancePredictor } from "./predictor";
import type { SlotPrewarmer } from "./prewarmer";
import { evaluateHotGuard } from "./risk-guard";
import type { SignalHub } from "./signal-hub";
import type { LiveStore } from "./store";

type ActiveMaker = {
  recordId: string;
  orderId: string | null;
  mode: "paper" | "live";
  slotT: number;
  side: Direction;
  limitPrice: number;
  shares: number;
  requestedUsd: number;
  anchorSpot: number;
  spotCancelBp: number;
  cancelAtSec: number;
  stopSpotSub: () => void;
  stopBookSub?: () => void;
  cancelTimer: ReturnType<typeof setTimeout>;
  closed: boolean;
};

export type ExecutionCallbacks = {
  onTrade?: (record: LiveOrderRecord) => void;
  onOrderStateChange?: (slotT: number) => void;
  onEvent?: (
    level: "info" | "warn" | "error" | "trade",
    kind: string,
    message: string,
    slotT: number,
  ) => void;
};

/**
 * Ultra-Fast Hot Path Execution Engine (`ExecutionEngine`):
 * Architectural invariant: ZERO blocking REST calls between Signal Trigger and POST /order.
 * Every guard, sweep VWAP, EV-Gate, and metadata lookup runs strictly in memory (<1ms),
 * followed by local WAL intent lock (<0.5ms), local EIP-712 signing (~3-8ms), and
 * single keep-alive POST /order!
 */
export class ExecutionEngine {
  private readonly firedSlots = new Set<number>();
  private readonly mutedSlots = new Set<number>();
  private readonly skipNotified = new Set<string>();
  private readonly activeMakers = new Map<number, ActiveMaker>();
  private readonly nowMs: () => number;
  private firing = false;

  constructor(
    private readonly store: LiveStore,
    private readonly signalHub: SignalHub,
    private readonly bookCache: BookCache,
    private readonly prewarmer: SlotPrewarmer,
    private readonly predictor: AdvancePredictor,
    private readonly callbacks: ExecutionCallbacks = {},
    options?: { nowMs?: () => number },
  ) {
    this.nowMs = options?.nowMs ?? (() => Date.now());
  }

  hasFired(slotT: number): boolean {
    return this.firedSlots.has(slotT) || this.mutedSlots.has(slotT);
  }

  markSlotFired(slotT: number): void {
    this.firedSlots.add(slotT);
    // Keep memory bounded to last 20 slots.
    if (this.firedSlots.size > 20) {
      const oldest = Math.min(...this.firedSlots);
      this.firedSlots.delete(oldest);
    }
  }

  private emitSkipOnce(
    slotT: number,
    code: string,
    message: string,
  ): void {
    const key = `${slotT}:${code}`;
    if (this.skipNotified.has(key)) return;
    this.skipNotified.add(key);
    if (this.skipNotified.size > 40) {
      const first = this.skipNotified.values().next().value;
      if (first) this.skipNotified.delete(first);
    }
    this.callbacks.onEvent?.("warn", code, message, slotT);
  }

  /**
   * Hot Path #1: Pre-open execution inside `[t_next - leadSec, t_next)`.
   * Returns a LiveOrderRecord if an order was dispatched (paper or live), else null.
   */
  async tryExecutePreOpen(params: {
    owner: string;
    paused: boolean;
    config: LiveEngineConfig;
    ladder?: LadderState;
    risk: RiskSummary;
    streakMeta: StreakMeta;
    clob: FastClobExecutor | null;
  }): Promise<LiveOrderRecord | null> {
    if (this.firing) return null;
    const tSignalPerf = performance.now();
    const signalAtMs = this.nowMs();
    const nowSec = Math.floor(signalAtMs / 1000);
    const nextSlotT = Math.floor(nowSec / 300) * 300 + 300;
    const secToOpen = nextSlotT - nowSec;

    if (secToOpen < 1 || secToOpen > params.config.leadSec) return null;
    if (this.firedSlots.has(nextSlotT) || this.mutedSlots.has(nextSlotT))
      return null;

    const ladder = params.ladder ?? defaultLadderState(params.config);
    const slotCtx = this.prewarmer.getSlotContext(nextSlotT);
    const bookSnap = this.bookCache.getMarketSnapshot(nextSlotT, signalAtMs);
    const prewarmSnap = this.prewarmer.snapshotForSlot(
      nextSlotT,
      params.config.executionMode,
      params.config.maxBookAgeMs,
    );
    const hubSnap = this.signalHub.snapshot();

    // 1. Pure in-memory advance prediction & routing (~0.15ms) using active ladder tier stake.
    const evaluated = this.predictor.evaluateNextSlot(
      signalAtMs,
      params.config,
      params.streakMeta,
      bookSnap?.market ?? null,
      prewarmSnap.ready,
      ladder.currentStakeUsd,
    );
    const tRouteDone = performance.now();
    const routeMs = Number((tRouteDone - tSignalPerf).toFixed(3));

    // === Engine 3: Pulse5-TianjinTRNG pre-open hot path (0 REST, <1ms) ===
    if (params.config.signalEngine === "tianjin-trng") {
      const trngRec = evaluated.trngRecord;
      const trngRd = evaluated.trngRoute;
      if (!trngRec || !trngRd) return null;

      if (ladder.status !== "ready") {
        this.emitSkipOnce(
          nextSlotT,
          ladder.status === "settling" ? "ladder_settling" : "ladder_locked",
          ladder.reason,
        );
        return null;
      }
      if (ladder.currentStakeUsd > params.config.preOpenMaxNotionalUsd) {
        this.emitSkipOnce(
          nextSlotT,
          "preopen_stake_exceeds_shallow_cap",
          `第 ${ladder.currentStep} 档本金 $${ladder.currentStakeUsd} 超出盘前浅深度上限 $${params.config.preOpenMaxNotionalUsd}，跳过盘前腿并交由开盘后深度评估`,
        );
        return null;
      }
      if (trngRd.route === "skip" || !slotCtx || !bookSnap) return null;

      const side = trngRec.side;
      const orderType: "FOK" | "FAK" = trngRd.route === "fak" ? "FAK" : "FOK";
      const channel: OrderChannel =
        orderType === "FAK" ? "preopen_fak" : "preopen_fok";
      const limitPrice = trngRd.limitPrice;

      const tGuardStart = performance.now();
      const guard = evaluateHotGuard({
        nowMs: signalAtMs,
        slotT: nextSlotT,
        isPreOpen: true,
        limitPrice,
        paused: params.paused,
        config: params.config,
        ladder,
        risk: params.risk,
        prewarm: prewarmSnap,
        signalHub: hubSnap,
        firedSlots: this.firedSlots,
        sessionValidUntil: params.clob?.validUntil ?? null,
      });
      const guardMs = Number((performance.now() - tGuardStart).toFixed(3));
      if (!guard.ok) {
        if (
          guard.code === "ladder_settling" ||
          guard.code === "ladder_locked" ||
          guard.code === "preopen_stake_exceeds_shallow_cap" ||
          guard.code === "daily_spend_cap" ||
          guard.code === "max_exposure_cap"
        ) {
          this.emitSkipOnce(nextSlotT, guard.code, guard.reason);
        }
        return null;
      }

      const tokenId =
        side === 1 ? slotCtx.meta.upTokenId : slotCtx.meta.downTokenId;
      const stakeUsd = guard.stakeUsd;
      const shares = Number((stakeUsd / limitPrice).toFixed(4));
      if (shares < slotCtx.meta.minOrderSize) return null;

      return this.dispatchLocked({
        owner: params.owner,
        mode: params.config.executionMode,
        signalEngine: "tianjin-trng",
        slotT: nextSlotT,
        side,
        step: guard.step,
        preset: params.config.preset,
        channel,
        orderType,
        postOnly: false,
        limitPrice,
        stakeUsd,
        maxSpendUsd: guard.estimatedCostUsd,
        shares,
        meta: slotCtx.meta,
        tokenId,
        decisionReason: `第${guard.step}档 $${stakeUsd} · TianjinTRNG (t-${secToOpen}s) ${trngRec.bjtMinute} 天津最高${trngRec.tianjinForecastMaxTempC ?? "—"}°C #${trngRec.audit.digestHex.slice(0, 8)}`,
        anchorSpot: this.signalHub.latestSpot()?.price ?? 0,
        spotCancelBp: params.config.spotCancelBp,
        cancelAtSec: nextSlotT + params.config.makerCancelAfterOpenSec,
        clob: params.clob,
        signalAtMs,
        tSignalPerf,
        guardMs,
        routeMs,
      });
    }

    const sig = evaluated.signal;
    const rd = evaluated.routeDecision;
    if (!sig || sig.pick.side === 0) return null;

    if (ladder.status !== "ready") {
      this.emitSkipOnce(
        nextSlotT,
        ladder.status === "settling" ? "ladder_settling" : "ladder_locked",
        ladder.reason,
      );
      return null;
    }

    // Spillover: if current tier exceeds pre-open shallow-book cap, skip pre-open cleanly
    // (without muting the slot!) so the deeper post-open V2.2-T1 FOK leg can evaluate at open.
    if (ladder.currentStakeUsd > params.config.preOpenMaxNotionalUsd) {
      this.emitSkipOnce(
        nextSlotT,
        "preopen_stake_exceeds_shallow_cap",
        `第 ${ladder.currentStep} 档本金 $${ladder.currentStakeUsd} 超出盘前浅深度上限 $${params.config.preOpenMaxNotionalUsd}，跳过盘前腿并交由开盘后深度评估`,
      );
      return null;
    }

    if (!rd || rd.route === "skip") {
      return null;
    }
    if (!slotCtx || !bookSnap) return null;

    const side = sig.pick.side as Direction;
    const isMaker = rd.route === "gtd";
    const orderType: "FOK" | "FAK" | "GTD" = isMaker
      ? "GTD"
      : params.config.preset === "fast-fak"
        ? "FAK"
        : "FOK";
    const channel: OrderChannel = isMaker
      ? "preopen_maker"
      : orderType === "FAK"
        ? "preopen_fak"
        : "preopen_fok";

    const limitPrice = rd.recommendedLimitPrice ?? params.config.maxBuyPrice;
    if (!(limitPrice > 0 && limitPrice < 1)) return null;

    // 2. Pure in-memory Risk & Health Guard (<0.2ms, ZERO network calls!).
    const tGuardStart = performance.now();
    const guard = evaluateHotGuard({
      nowMs: signalAtMs,
      slotT: nextSlotT,
      isPreOpen: true,
      limitPrice,
      paused: params.paused,
      config: params.config,
      ladder,
      risk: params.risk,
      prewarm: prewarmSnap,
      signalHub: hubSnap,
      firedSlots: this.firedSlots,
      sessionValidUntil: params.clob?.validUntil ?? null,
    });
    const guardMs = Number((performance.now() - tGuardStart).toFixed(3));
    if (!guard.ok) {
      if (
        guard.code === "ladder_settling" ||
        guard.code === "ladder_locked" ||
        guard.code === "preopen_stake_exceeds_shallow_cap" ||
        guard.code === "daily_spend_cap" ||
        guard.code === "max_exposure_cap"
      ) {
        this.emitSkipOnce(nextSlotT, guard.code, guard.reason);
      }
      return null;
    }

    const tokenId =
      side === 1 ? slotCtx.meta.upTokenId : slotCtx.meta.downTokenId;
    const stakeUsd = guard.stakeUsd;
    const shares = isMaker
      ? Math.floor((stakeUsd / limitPrice) * 100) / 100
      : Number((stakeUsd / limitPrice).toFixed(4));
    if (shares < slotCtx.meta.minOrderSize) return null;

    const engineTag =
      params.config.signalEngine === "lowstreak-20d"
        ? `LowStreak(${params.config.lowStreakPreset})`
        : params.config.preset;

    return this.dispatchLocked({
      owner: params.owner,
      mode: params.config.executionMode,
      signalEngine: params.config.signalEngine,
      slotT: nextSlotT,
      side,
      step: guard.step,
      preset: params.config.preset,
      channel,
      orderType,
      postOnly: isMaker,
      limitPrice,
      stakeUsd,
      maxSpendUsd: guard.estimatedCostUsd,
      shares,
      meta: slotCtx.meta,
      tokenId,
      decisionReason: `第${guard.step}档 $${stakeUsd} · 盘前 ${engineTag} (t-${secToOpen}s) z=${sig.zPre.toFixed(2)} p=${(sig.prob * 100).toFixed(1)}% post=${((rd.posteriorProb ?? sig.prob) * 100).toFixed(1)}% ev=${rd.fokNetEdge !== null ? (rd.fokNetEdge * 100).toFixed(2) + "¢" : "maker"}`,
      anchorSpot: sig.spotNow,
      spotCancelBp: params.config.spotCancelBp,
      cancelAtSec: nextSlotT + params.config.makerCancelAfterOpenSec,
      clob: params.clob,
      signalAtMs,
      tSignalPerf,
      guardMs,
      routeMs,
    });
  }

  /**
   * Hot Path #2: High-purity V2.2-T1 FOK-only post-open fallback (runs once at t + 0..6s
   * ONLY if pre-open did not fire/mute, still with ZERO blocking REST calls!).
   */
  async tryExecutePostOpenFallback(params: {
    owner: string;
    paused: boolean;
    config: LiveEngineConfig;
    ladder?: LadderState;
    risk: RiskSummary;
    streakMeta: StreakMeta;
    clob: FastClobExecutor | null;
  }): Promise<LiveOrderRecord | null> {
    if (this.firing || !params.config.enablePostOpenFallback) return null;
    const tSignalPerf = performance.now();
    const signalAtMs = this.nowMs();
    const nowSec = Math.floor(signalAtMs / 1000);
    const curSlotT = Math.floor(nowSec / 300) * 300;
    const elapsed = nowSec - curSlotT;

    // Only check during [t+0s, t+6s] right after open (avoids late chasing).
    if (elapsed < 0 || elapsed > 6) return null;
    if (this.firedSlots.has(curSlotT) || this.mutedSlots.has(curSlotT))
      return null;

    const ladder = params.ladder ?? defaultLadderState(params.config);
    const slotCtx = this.prewarmer.getSlotContext(curSlotT);
    const bookSnap = this.bookCache.getMarketSnapshot(curSlotT, signalAtMs);
    const prewarmSnap = this.prewarmer.snapshotForSlot(
      curSlotT,
      params.config.executionMode,
      params.config.maxBookAgeMs,
    );
    const hubSnap = this.signalHub.snapshot();
    if (!slotCtx || !bookSnap) return null;

    const fb = this.predictor.evaluatePostOpenFallback(
      curSlotT,
      params.config,
      params.streakMeta,
      bookSnap.market,
      ladder.currentStakeUsd,
      signalAtMs,
    );
    const routeMs = Number((performance.now() - tSignalPerf).toFixed(3));

    let side: Direction | null = null;
    let limitPrice = params.config.maxBuyPrice;
    let orderType: "FOK" | "FAK" = "FOK";
    let reasonSuffix = "";

    if (params.config.signalEngine === "tianjin-trng") {
      if (!fb.trngFallback || fb.trngFallback.route.route === "skip") {
        return null;
      }
      side = fb.trngFallback.record.side;
      limitPrice = fb.trngFallback.route.limitPrice;
      orderType = fb.trngFallback.route.route === "fak" ? "FAK" : "FOK";
      reasonSuffix = `TianjinTRNG 开局回落 (+${elapsed}s) 天津最高${fb.trngFallback.record.tianjinForecastMaxTempC ?? "—"}°C #${fb.trngFallback.record.audit.digestHex.slice(0, 8)}`;
    } else if (params.config.signalEngine === "lowstreak-20d") {
      if (!fb.lowStreakFallback) return null;
      side = fb.lowStreakFallback.side;
      limitPrice = fb.lowStreakFallback.limitPrice;
      reasonSuffix = `LowStreak(${params.config.lowStreakPreset}) 开局回落 (+${elapsed}s) p=${((fb.lowStreakFallback.decision.prob ?? 0) * 100).toFixed(1)}% ev=${fb.lowStreakFallback.netEvCents !== null ? fb.lowStreakFallback.netEvCents.toFixed(2) + "¢" : "ok"}`;
    } else {
      if (!fb.opening || !fb.route || fb.route.route !== "fok" || fb.route.side === 0) {
        return null;
      }
      side = fb.route.side as Direction;
      reasonSuffix = `开局 T1 纯 FOK 回落 (+${elapsed}s) post=${((fb.route.posteriorProb ?? 0) * 100).toFixed(1)}% ev=${fb.route.fokEval?.netEdgeTaker != null ? (fb.route.fokEval.netEdgeTaker * 100).toFixed(2) + "¢" : "ok"}`;
    }

    const tGuardStart = performance.now();
    const guard = evaluateHotGuard({
      nowMs: signalAtMs,
      slotT: curSlotT,
      isPreOpen: false,
      limitPrice,
      paused: params.paused,
      config: params.config,
      ladder,
      risk: params.risk,
      prewarm: prewarmSnap,
      signalHub: hubSnap,
      firedSlots: this.firedSlots,
      sessionValidUntil: params.clob?.validUntil ?? null,
    });
    const guardMs = Number((performance.now() - tGuardStart).toFixed(3));
    if (!guard.ok) {
      if (
        guard.code === "ladder_settling" ||
        guard.code === "ladder_locked" ||
        guard.code === "daily_spend_cap" ||
        guard.code === "max_exposure_cap"
      ) {
        this.emitSkipOnce(curSlotT, guard.code, guard.reason);
      }
      return null;
    }

    const tokenId =
      side === 1 ? slotCtx.meta.upTokenId : slotCtx.meta.downTokenId;
    const stakeUsd = guard.stakeUsd;
    const shares = Number((stakeUsd / limitPrice).toFixed(4));
    if (shares < slotCtx.meta.minOrderSize) return null;

    return this.dispatchLocked({
      owner: params.owner,
      mode: params.config.executionMode,
      signalEngine: params.config.signalEngine,
      slotT: curSlotT,
      side,
      step: guard.step,
      preset: params.config.preset,
      channel: "fallback_fok",
      orderType,
      postOnly: false,
      limitPrice,
      stakeUsd,
      maxSpendUsd: guard.estimatedCostUsd,
      shares,
      meta: slotCtx.meta,
      tokenId,
      decisionReason: `第${guard.step}档 $${stakeUsd} · ${reasonSuffix}`,
      anchorSpot: this.signalHub.latestSpot()?.price ?? 0,
      spotCancelBp: params.config.spotCancelBp,
      cancelAtSec: curSlotT + 20,
      clob: params.clob,
      signalAtMs,
      tSignalPerf,
      guardMs,
      routeMs,
    });
  }

  /**
   * Hot Path #3: LowStreak-20D HybridGuard K=2 1-Minute Confirmation Shield (`t + 60..68s`).
   * Runs ONLY when `signalEngine === "lowstreak-20d"` and `prior >= 2`, strictly in memory (0 REST!).
   */
  async tryExecuteLowStreakShield(params: {
    owner: string;
    paused: boolean;
    config: LiveEngineConfig;
    ladder?: LadderState;
    risk: RiskSummary;
    streakMeta: StreakMeta;
    clob: FastClobExecutor | null;
  }): Promise<LiveOrderRecord | null> {
    if (this.firing || params.config.signalEngine !== "lowstreak-20d")
      return null;
    const tSignalPerf = performance.now();
    const signalAtMs = this.nowMs();
    const nowSec = Math.floor(signalAtMs / 1000);
    const curSlotT = Math.floor(nowSec / 300) * 300;
    const elapsed = nowSec - curSlotT;

    if (elapsed < 60 || elapsed > 68) return null;
    if (this.firedSlots.has(curSlotT) || this.mutedSlots.has(curSlotT))
      return null;

    const ladder = params.ladder ?? defaultLadderState(params.config);
    const slotCtx = this.prewarmer.getSlotContext(curSlotT);
    const bookSnap = this.bookCache.getMarketSnapshot(curSlotT, signalAtMs);
    const prewarmSnap = this.prewarmer.snapshotForSlot(
      curSlotT,
      params.config.executionMode,
      params.config.maxBookAgeMs,
    );
    const hubSnap = this.signalHub.snapshot();
    if (!slotCtx || !bookSnap) return null;

    const shield = this.predictor.evaluateLowStreakShield60(
      curSlotT,
      params.config,
      params.streakMeta,
      bookSnap.market,
      ladder.currentStakeUsd,
    );
    const routeMs = Number((performance.now() - tSignalPerf).toFixed(3));
    if (!shield || !shield.fillable || !shield.decision.confirm60) {
      return null;
    }

    const tGuardStart = performance.now();
    const guard = evaluateHotGuard({
      nowMs: signalAtMs,
      slotT: curSlotT,
      isPreOpen: false,
      limitPrice: shield.limitPrice,
      paused: params.paused,
      config: params.config,
      ladder,
      risk: params.risk,
      prewarm: prewarmSnap,
      signalHub: hubSnap,
      firedSlots: this.firedSlots,
      sessionValidUntil: params.clob?.validUntil ?? null,
    });
    const guardMs = Number((performance.now() - tGuardStart).toFixed(3));
    if (!guard.ok) {
      if (
        guard.code === "ladder_settling" ||
        guard.code === "ladder_locked" ||
        guard.code === "daily_spend_cap" ||
        guard.code === "max_exposure_cap"
      ) {
        this.emitSkipOnce(curSlotT, guard.code, guard.reason);
      }
      return null;
    }

    const side = shield.side;
    const tokenId =
      side === 1 ? slotCtx.meta.upTokenId : slotCtx.meta.downTokenId;
    const stakeUsd = guard.stakeUsd;
    const shares = Number((stakeUsd / shield.limitPrice).toFixed(4));
    if (shares < slotCtx.meta.minOrderSize) return null;

    return this.dispatchLocked({
      owner: params.owner,
      mode: params.config.executionMode,
      signalEngine: "lowstreak-20d",
      slotT: curSlotT,
      side,
      step: guard.step,
      preset: params.config.preset,
      channel: "shield_fok",
      orderType: "FOK",
      postOnly: false,
      limitPrice: shield.limitPrice,
      stakeUsd,
      maxSpendUsd: guard.estimatedCostUsd,
      shares,
      meta: slotCtx.meta,
      tokenId,
      decisionReason: `第${guard.step}档 $${stakeUsd} · LowStreak(${params.config.lowStreakPreset}) +60s护盾 (prior=${params.streakMeta.prior}) z=${shield.decision.confirm60.zRev.toFixed(2)} p=${(shield.decision.confirm60.prob * 100).toFixed(1)}% ev=${shield.netEvCents !== null ? shield.netEvCents.toFixed(2) + "¢" : "ok"}`,
      anchorSpot: this.signalHub.latestSpot()?.price ?? 0,
      spotCancelBp: params.config.spotCancelBp,
      cancelAtSec: curSlotT + 80,
      clob: params.clob,
      signalAtMs,
      tSignalPerf,
      guardMs,
      routeMs,
    });
  }

  private async dispatchLocked(args: {
    owner: string;
    mode: "paper" | "live";
    signalEngine: SignalEngineId;
    slotT: number;
    side: Direction;
    step: LadderStep;
    preset: LiveEngineConfig["preset"];
    channel: OrderChannel;
    orderType: "FOK" | "FAK" | "GTD";
    postOnly: boolean;
    limitPrice: number;
    stakeUsd: number;
    maxSpendUsd: number;
    shares: number;
    meta: ReturnType<SlotPrewarmer["getSlotContext"]> extends infer T
      ? T extends { meta: infer M }
        ? M
        : never
      : never;
    tokenId: string;
    decisionReason: string;
    anchorSpot: number;
    spotCancelBp: number;
    cancelAtSec: number;
    clob: FastClobExecutor | null;
    signalAtMs: number;
    tSignalPerf: number;
    guardMs: number;
    routeMs: number;
  }): Promise<LiveOrderRecord | null> {
    this.firing = true;
    this.markSlotFired(args.slotT);
    const id = `${args.mode}-${args.slotT}-${crypto.randomUUID().slice(0, 8)}`;

    try {
      const tLockStart = performance.now();
      const baseLatency: LatencyBreakdownMs = {
        signalAtMs: args.signalAtMs,
        guardMs: args.guardMs,
        routeMs: args.routeMs,
        lockMs: 0,
        signMs: 0,
        dispatchMs: 0,
        localTotalMs: 0,
        clobRttMs: null,
        totalToAckMs: null,
        hotPathRestCalls: 0,
      };
      const record: LiveOrderRecord = {
        id,
        mode: args.mode,
        signalEngine: args.signalEngine,
        slotT: args.slotT,
        slotEndT: args.slotT + 300,
        side: args.side,
        step: args.step,
        preset: args.preset,
        channel: args.channel,
        orderType: args.orderType,
        postOnly: args.postOnly,
        limitPrice: args.limitPrice,
        fillPrice: null,
        requestedUsd: args.stakeUsd,
        filledShares: 0,
        filledUsd: 0,
        feeUsd: 0,
        status: "intent",
        orderId: null,
        conditionId: args.meta.conditionId,
        tokenId: args.tokenId,
        decisionReason: args.decisionReason,
        winner: null,
        pnlUsd: null,
        latency: baseLatency,
        createdAtMs: args.signalAtMs,
        updatedAtMs: args.signalAtMs,
      };

      const claimed = await this.store.claimSlotIntent(args.owner, record);
      const lockMs = Number((performance.now() - tLockStart).toFixed(3));
      if (!claimed) {
        return null;
      }

      if (args.mode === "paper") {
        return await this.executePaper(record, args, lockMs);
      }

      // Live Mode: Zero-REST fast sign + single keep-alive POST /order.
      if (!args.clob) {
        record.status = "aborted";
        record.decisionReason += " · 缺少已授权 CLOB 会话";
        await this.store.updateOrder(record.id, {
          status: "aborted",
          decisionReason: record.decisionReason,
        });
        return record;
      }

      const res = await args.clob.submitOrderFast({
        slotT: args.slotT,
        meta: args.meta,
        tokenId: args.tokenId,
        orderType: args.orderType,
        postOnly: args.postOnly,
        amountUsd: args.stakeUsd,
        maxSpendUsd: args.maxSpendUsd,
        limitPrice: args.limitPrice,
        shares: args.postOnly ? args.shares : undefined,
        expiration: args.postOnly ? args.slotT + 240 : undefined,
      });

      const localTotalMs = Number(
        (args.guardMs + args.routeMs + lockMs + res.signMs + res.dispatchMs).toFixed(2),
      );
      const totalToAckMs = Number((performance.now() - args.tSignalPerf).toFixed(2));
      const feePerShare =
        res.status === "filled" && !args.postOnly && res.filledShares > 0
          ? polymarketTakerFee(
              res.filledUsd / res.filledShares,
              args.meta.fee.rate,
            )
          : 0;

      record.status = res.status;
      record.orderId = res.orderId;
      record.filledShares = res.filledShares;
      record.filledUsd = res.filledUsd;
      record.fillPrice =
        res.filledShares > 0
          ? Number((res.filledUsd / res.filledShares).toFixed(4))
          : null;
      record.feeUsd = Number((res.filledShares * feePerShare).toFixed(4));
      record.latency = {
        signalAtMs: args.signalAtMs,
        guardMs: args.guardMs,
        routeMs: args.routeMs,
        lockMs,
        signMs: res.signMs,
        dispatchMs: res.dispatchMs,
        localTotalMs,
        clobRttMs: res.clobRttMs,
        totalToAckMs,
        hotPathRestCalls: res.hotPathRestCalls,
      };
      record.updatedAtMs = this.nowMs();
      if (res.error) record.decisionReason += ` · ${res.error}`;

      await this.store.updateOrder(record.id, {
        status: record.status,
        orderId: record.orderId,
        fillPrice: record.fillPrice,
        filledShares: record.filledShares,
        filledUsd: record.filledUsd,
        feeUsd: record.feeUsd,
        decisionReason: record.decisionReason,
        latency: record.latency,
        updatedAtMs: record.updatedAtMs,
      });

      if (args.postOnly && record.status === "resting" && record.orderId) {
        this.armActiveMaker({
          recordId: record.id,
          orderId: record.orderId,
          mode: "live",
          slotT: args.slotT,
          side: args.side,
          limitPrice: args.limitPrice,
          shares: args.shares,
          requestedUsd: args.stakeUsd,
          anchorSpot: args.anchorSpot,
          spotCancelBp: args.spotCancelBp,
          cancelAtSec: args.cancelAtSec,
          clob: args.clob,
        });
      }

      this.callbacks.onTrade?.(record);
      this.callbacks.onEvent?.(
        "trade",
        "live_order",
        `[实盘·第${args.step}档] ${args.side === 1 ? "Up" : "Down"} ${args.orderType} $${args.stakeUsd} 限价 ${(args.limitPrice * 100).toFixed(1)}¢ · 本地 ${localTotalMs}ms / RTT ${res.clobRttMs}ms · ${record.status}`,
        args.slotT,
      );
      return record;
    } finally {
      this.firing = false;
    }
  }

  /**
   * Realistic Paper/Shadow execution against live L2 BookCache depth:
   * - FOK/FAK: Sweeps live asks depth (never fakes fills when liquidity < stake),
   *   applies parabolic taker fee.
   * - PostOnly GTD: Rests passively; fills ONLY when live bestAsk strictly crosses
   *   below limitPrice (NEVER treats touch as fill!); cancels on 2bp adverse spot move
   *   or at t + makerCancelAfterOpenSec.
   */
  private async executePaper(
    record: LiveOrderRecord,
    args: {
      slotT: number;
      side: Direction;
      orderType: "FOK" | "FAK" | "GTD";
      postOnly: boolean;
      limitPrice: number;
      stakeUsd: number;
      shares: number;
      meta: { fee: { rate: number } };
      anchorSpot: number;
      spotCancelBp: number;
      cancelAtSec: number;
      signalAtMs: number;
      tSignalPerf: number;
      guardMs: number;
      routeMs: number;
    },
    lockMs: number,
  ): Promise<LiveOrderRecord> {
    const book = this.bookCache.getMarketSnapshot(args.slotT, this.nowMs());
    const asks =
      (args.side === 1 ? book?.market.up.asks : book?.market.down.asks) ?? [];

    const tExecEnd = performance.now();
    const localTotalMs = Number(
      (tExecEnd - args.tSignalPerf).toFixed(2),
    );
    record.latency = {
      signalAtMs: args.signalAtMs,
      guardMs: args.guardMs,
      routeMs: args.routeMs,
      lockMs,
      signMs: 0,
      dispatchMs: Number((localTotalMs - args.guardMs - args.routeMs - lockMs).toFixed(3)),
      localTotalMs,
      clobRttMs: 0,
      totalToAckMs: localTotalMs,
      hotPathRestCalls: 0,
    };

    if (args.postOnly) {
      const bestAsk = asks[0]?.price;
      if (bestAsk !== undefined && bestAsk <= args.limitPrice) {
        record.status = "rejected";
        record.decisionReason += " · 模拟 PostOnly 触及卖一被拒";
      } else {
        record.status = "resting";
        record.orderId = `paper-${record.id}`;
        this.armActiveMaker({
          recordId: record.id,
          orderId: record.orderId,
          mode: "paper",
          slotT: args.slotT,
          side: args.side,
          limitPrice: args.limitPrice,
          shares: args.shares,
          requestedUsd: args.stakeUsd,
          anchorSpot: args.anchorSpot,
          spotCancelBp: args.spotCancelBp,
          cancelAtSec: args.cancelAtSec,
          clob: null,
        });
      }
    } else {
      const sweep = estimateSweepFromAsks(asks, args.stakeUsd, args.limitPrice);
      const canFill =
        args.orderType === "FAK"
          ? sweep.filledShares > 0
          : sweep.fillable && sweep.vwapAsk !== null;
      if (canFill && sweep.vwapAsk !== null) {
        const feePerShare = polymarketTakerFee(sweep.vwapAsk, args.meta.fee.rate);
        record.status = "filled";
        record.orderId = `paper-${record.id}`;
        record.fillPrice = Number(sweep.vwapAsk.toFixed(4));
        record.filledShares = Number(sweep.filledShares.toFixed(4));
        record.filledUsd = Number(sweep.filledUsd.toFixed(4));
        record.feeUsd = Number((sweep.filledShares * feePerShare).toFixed(4));
      } else {
        record.status = "rejected";
        record.decisionReason += ` · 模拟盘口限价内深度不足 ($${sweep.depthUsdWithinCap.toFixed(1)})`;
      }
    }

    record.updatedAtMs = this.nowMs();
    await this.store.updateOrder(record.id, {
      status: record.status,
      orderId: record.orderId,
      fillPrice: record.fillPrice,
      filledShares: record.filledShares,
      filledUsd: record.filledUsd,
      feeUsd: record.feeUsd,
      decisionReason: record.decisionReason,
      latency: record.latency,
      updatedAtMs: record.updatedAtMs,
    });

    this.callbacks.onTrade?.(record);
    this.callbacks.onEvent?.(
      "trade",
      "paper_order",
      `[模拟·第${record.step}档] ${args.side === 1 ? "Up" : "Down"} ${args.orderType} $${args.stakeUsd} 限价 ${(args.limitPrice * 100).toFixed(1)}¢ · 本地 ${localTotalMs}ms · ${record.status}`,
      args.slotT,
    );
    return record;
  }

  private armActiveMaker(params: {
    recordId: string;
    orderId: string | null;
    mode: "paper" | "live";
    slotT: number;
    side: Direction;
    limitPrice: number;
    shares: number;
    requestedUsd: number;
    anchorSpot: number;
    spotCancelBp: number;
    cancelAtSec: number;
    clob: FastClobExecutor | null;
  }): void {
    const existing = this.activeMakers.get(params.slotT);
    if (existing) this.closeActiveMaker(existing);

    const cancelMaker = async (reason: string) => {
      if (maker.closed) return;
      this.closeActiveMaker(maker);
      this.mutedSlots.add(params.slotT);
      if (params.mode === "live" && params.clob && params.orderId) {
        await params.clob.cancelOrderFast(params.orderId);
      } else {
        await this.store.updateOrder(params.recordId, {
          status: "canceled",
          decisionReason: reason,
        });
      }
      this.callbacks.onOrderStateChange?.(params.slotT);
      this.callbacks.onEvent?.(
        "warn",
        "spot_cancel",
        `[${params.mode === "live" ? "实盘" : "模拟"}] 挂单主动撤单（${reason}），本轮静默防重`,
        params.slotT,
      );
    };

    const stopSpotSub = this.signalHub.onSpot((price) => {
      if (maker.closed) return;
      if (
        params.anchorSpot > 0 &&
        shouldSpotCancel(
          params.side,
          params.anchorSpot,
          price,
          params.spotCancelBp,
        )
      ) {
        void cancelMaker(`SpotCancel 反向 ${params.spotCancelBp}bp`);
      }
    });

    // In paper mode, fill ONLY when bestAsk strictly trades THROUGH limitPrice (never on touch!).
    const stopBookSub =
      params.mode === "paper"
        ? this.bookCache.onChange((changedSlotT) => {
            if (maker.closed || changedSlotT !== params.slotT) return;
            const snap = this.bookCache.getMarketSnapshot(
              params.slotT,
              this.nowMs(),
            );
            const asks =
              (params.side === 1
                ? snap?.market.up.asks
                : snap?.market.down.asks) ?? [];
            const bestAsk = asks[0]?.price;
            if (bestAsk !== undefined && bestAsk < params.limitPrice - 1e-6) {
              this.closeActiveMaker(maker);
              const filledUsd = Number(
                (params.shares * params.limitPrice).toFixed(4),
              );
              void this.store
                .updateOrder(params.recordId, {
                  status: "filled",
                  fillPrice: params.limitPrice,
                  filledShares: params.shares,
                  filledUsd,
                  feeUsd: 0,
                })
                .then(() => this.callbacks.onOrderStateChange?.(params.slotT));
              this.callbacks.onEvent?.(
                "trade",
                "paper_maker_fill",
                `[模拟] PostOnly 挂单击穿成交 @ ${(params.limitPrice * 100).toFixed(1)}¢ (0% 费)`,
                params.slotT,
              );
            }
          })
        : undefined;

    const waitMs = Math.max(200, params.cancelAtSec * 1000 - this.nowMs());
    const cancelTimer = setTimeout(() => {
      void cancelMaker("到达盘后撤单时限");
    }, waitMs);
    cancelTimer.unref?.();

    const maker: ActiveMaker = {
      recordId: params.recordId,
      orderId: params.orderId,
      mode: params.mode,
      slotT: params.slotT,
      side: params.side,
      limitPrice: params.limitPrice,
      shares: params.shares,
      requestedUsd: params.requestedUsd,
      anchorSpot: params.anchorSpot,
      spotCancelBp: params.spotCancelBp,
      cancelAtSec: params.cancelAtSec,
      stopSpotSub,
      stopBookSub,
      cancelTimer,
      closed: false,
    };
    this.activeMakers.set(params.slotT, maker);
  }

  private closeActiveMaker(maker: ActiveMaker): void {
    if (maker.closed) return;
    maker.closed = true;
    clearTimeout(maker.cancelTimer);
    maker.stopSpotSub();
    maker.stopBookSub?.();
    if (this.activeMakers.get(maker.slotT) === maker) {
      this.activeMakers.delete(maker.slotT);
    }
  }

  async cancelAllActive(clob: FastClobExecutor | null): Promise<void> {
    const makers = [...this.activeMakers.values()];
    for (const m of makers) {
      this.closeActiveMaker(m);
      this.mutedSlots.add(m.slotT);
      if (m.mode === "paper") {
        await this.store.updateOrder(m.recordId, {
          status: "canceled",
          decisionReason: "停机/Kill-Switch 撤销模拟挂单",
        });
      }
    }
    if (clob) {
      await clob.cancelAllOpenOrders();
    }
  }
}

import { execPriorState } from "../../shared/engine";
import type { Direction, ExecOrderOutcome, StreakMeta } from "../../shared/pulse";
import {
  stakeForStep,
  type FeedSourceId,
  type LadderState,
  type LadderStep,
  type LiveEngineConfig,
  type OrderExecutionStatus,
  type RiskSummary,
} from "../../shared/live-v3";
import type { LocalSlotTwapEstimate, SignalHub } from "./signal-hub";

export type PendingAnchorOrder = {
  id: string;
  slotT: number;
  slotEndT: number;
  side: Direction;
  step: LadderStep;
  status: OrderExecutionStatus;
  filledShares: number;
  filledUsd: number;
  winner: Direction | null;
  provisionalWinner: Direction | null;
  provisionalDeltaBp: number | null;
  resetAtMs: number | null;
};

export type ProvisionalDecision = {
  orderId: string;
  slotT: number;
  side: Direction;
  step: LadderStep;
  winner: Direction;
  won: boolean;
  deltaBp: number;
  effectiveGuardBp: number;
  remSec: number;
  sourceUsed: FeedSourceId;
  crossSourceStitched: boolean;
};

export type EffectiveHotState = {
  ladder: LadderState;
  streak: StreakMeta;
  risk: RiskSummary;
  provisionalDecision: ProvisionalDecision | null;
};

export function hasConfirmedOrderFill(o: {
  status: OrderExecutionStatus;
  filledShares: number;
  filledUsd: number;
}): boolean {
  return (
    o.status === "filled" ||
    o.status === "partial" ||
    (o.status === "canceled" && (o.filledShares > 0 || o.filledUsd > 0))
  );
}

function fmtSignedBp(bp: number): string {
  return `${bp >= 0 ? "+" : ""}${bp.toFixed(1)}bp`;
}

/**
 * Pure in-memory (<0.05ms, ZERO REST, ZERO DB) provisional 60s-TWAP settlement overlay.
 *
 * Strictly enforces dual-track accounting:
 * - Only advances the in-memory ladder & execution streak so consecutive 5m slots do not miss.
 * - NEVER fabricates official `winner` or realized `pnlUsd` (cold Reconciler remains the sole source of truth).
 * - NEVER advances unconfirmed Live orders (`intent`/`submitted`/`resting`/`unknown`).
 * - NEVER weakens `openExposureUsd`, `dailySpentUsd`, or `dailyLossLimitUsd`.
 */
export function resolveProvisionalOverlay(params: {
  nowMs: number;
  evalSlotT: number;
  config: LiveEngineConfig;
  baseLadder: LadderState;
  baseStreak: StreakMeta;
  baseRisk: RiskSummary;
  pendingAnchor: PendingAnchorOrder | null;
  recentOutcomes: readonly ExecOrderOutcome[];
  signalHub: Pick<SignalHub, "estimateSlotTwapOutcome">;
}): EffectiveHotState {
  const {
    nowMs,
    evalSlotT,
    config,
    baseLadder,
    baseStreak,
    baseRisk,
    pendingAnchor,
    recentOutcomes,
    signalHub,
  } = params;

  if (
    config.provisionalSettlementMode === "official_only" ||
    baseLadder.status !== "settling" ||
    !pendingAnchor ||
    pendingAnchor.winner === 1 ||
    pendingAnchor.winner === -1 ||
    pendingAnchor.resetAtMs !== null
  ) {
    return {
      ladder: baseLadder,
      streak: baseStreak,
      risk: baseRisk,
      provisionalDecision: null,
    };
  }

  // Strictly refuse provisional advancement on unconfirmed/resting/unknown live orders.
  if (!hasConfirmedOrderFill(pendingAnchor)) {
    return {
      ladder: {
        ...baseLadder,
        provisional: false,
        reason: `第 ${pendingAnchor.step} 档订单（${pendingAnchor.status}）尚未确认成交回执，暂不启用本地预判`,
      },
      streak: baseStreak,
      risk: baseRisk,
      provisionalDecision: null,
    };
  }

  const nowSec = Math.floor(nowMs / 1000);
  const earliestSec = pendingAnchor.slotEndT - Math.max(config.leadSec, 20);
  if (nowSec < earliestSec) {
    return {
      ladder: baseLadder,
      streak: baseStreak,
      risk: baseRisk,
      provisionalDecision: null,
    };
  }

  const est: LocalSlotTwapEstimate = signalHub.estimateSlotTwapOutcome(
    pendingAnchor.slotT,
    nowMs,
  );
  if (!est.ok) {
    return {
      ladder: {
        ...baseLadder,
        provisional: false,
        reason: `本地 60s-TWAP 暂不可用（${est.reason}），保守等待官方结算`,
      },
      streak: baseStreak,
      risk: baseRisk,
      provisionalDecision: null,
    };
  }

  const stitchCushionBp = est.crossSourceStitched ? 2.0 : 0;
  const effectiveGuardBp = Number(
    (config.provisionalGuardBp + stitchCushionBp + 2.5 * est.remStdBp).toFixed(
      2,
    ),
  );

  if (
    config.provisionalSettlementMode === "local_guarded" &&
    Math.abs(est.deltaBp) < effectiveGuardBp
  ) {
    return {
      ladder: {
        ...baseLadder,
        provisional: false,
        provisionalDeltaBp: est.deltaBp,
        provisionalGuardBp: effectiveGuardBp,
        provisionalRemainingSec: est.remSec,
        reason: `上轮贴线平盘（本地 60s-TWAP ${fmtSignedBp(est.deltaBp)} < ${effectiveGuardBp.toFixed(1)}bp 置信边界），保守等待官方结算`,
      },
      streak: baseStreak,
      risk: baseRisk,
      provisionalDecision: null,
    };
  }

  const won = est.winner === pendingAnchor.side;
  const dirLabel = est.winner === 1 ? "上涨" : "下跌";
  const bpTag = `${dirLabel} ${fmtSignedBp(est.deltaBp)}`;

  let nextLadder: LadderState;
  if (won) {
    nextLadder = {
      status: "ready",
      currentStep: 1,
      currentStakeUsd: stakeForStep(config, 1),
      lastOrderId: pendingAnchor.id,
      lastSlotT: pendingAnchor.slotT,
      lastStep: pendingAnchor.step,
      lastOutcome: "win",
      provisional: true,
      provisionalDeltaBp: est.deltaBp,
      provisionalGuardBp: effectiveGuardBp,
      provisionalRemainingSec: est.remSec,
      reason: `本地 60s-TWAP 预判命中（${bpTag}）· 暂回第 1 档，等待官方核验`,
    };
  } else if (pendingAnchor.step < 8) {
    const nextStep = (pendingAnchor.step + 1) as LadderStep;
    nextLadder = {
      status: "ready",
      currentStep: nextStep,
      currentStakeUsd: stakeForStep(config, nextStep),
      lastOrderId: pendingAnchor.id,
      lastSlotT: pendingAnchor.slotT,
      lastStep: pendingAnchor.step,
      lastOutcome: "loss",
      provisional: true,
      provisionalDeltaBp: est.deltaBp,
      provisionalGuardBp: effectiveGuardBp,
      provisionalRemainingSec: est.remSec,
      reason: `本地 60s-TWAP 预判未命中（${bpTag}）· 暂进第 ${nextStep} 档，等待官方核验`,
    };
  } else if (config.cycleAfterEight) {
    nextLadder = {
      status: "ready",
      currentStep: 1,
      currentStakeUsd: stakeForStep(config, 1),
      lastOrderId: pendingAnchor.id,
      lastSlotT: pendingAnchor.slotT,
      lastStep: 8,
      lastOutcome: "loss",
      provisional: true,
      provisionalDeltaBp: est.deltaBp,
      provisionalGuardBp: effectiveGuardBp,
      provisionalRemainingSec: est.remSec,
      reason: `本地 60s-TWAP 预判第 8 档未命中（${bpTag}）· 按设置暂循环回第 1 档，等待官方核验`,
    };
  } else {
    nextLadder = {
      status: "locked",
      currentStep: 8,
      currentStakeUsd: stakeForStep(config, 8),
      lastOrderId: pendingAnchor.id,
      lastSlotT: pendingAnchor.slotT,
      lastStep: 8,
      lastOutcome: "loss",
      provisional: true,
      provisionalDeltaBp: est.deltaBp,
      provisionalGuardBp: effectiveGuardBp,
      provisionalRemainingSec: est.remSec,
      reason: `本地 60s-TWAP 预判第 8 档未命中（${bpTag}）· 暂锁定拦截新单，等待官方核验（若官方命中将自动解锁）`,
    };
  }

  // Propagate provisional outcome into execution-state anti-streak so V2.4 & LowStreak-20D K=2 switch immediately!
  let foundInOutcomes = false;
  const patchedOutcomes: ExecOrderOutcome[] = recentOutcomes.map((o) => {
    if (o.t === pendingAnchor.slotT && o.winner === null) {
      foundInOutcomes = true;
      return { ...o, status: "matched", winner: est.winner };
    }
    return o;
  });
  if (!foundInOutcomes && pendingAnchor.slotT < evalSlotT) {
    patchedOutcomes.push({
      t: pendingAnchor.slotT,
      side: pendingAnchor.side,
      status: "matched",
      winner: est.winner,
    });
    patchedOutcomes.sort((a, b) => a.t - b.t);
  }
  const streakMaxTier = config.signalEngine === "lowstreak-20d" ? 6 : 4;
  const nextStreak = execPriorState(patchedOutcomes, evalSlotT, {
    decaySlots: config.execStreakDecaySlots,
    maxTier: streakMaxTier,
  });

  const nextConsecutiveLosses = won ? 0 : baseRisk.consecutiveLosses + 1;
  const nextRisk: RiskSummary = {
    ...baseRisk,
    consecutiveLosses: nextConsecutiveLosses,
    execPriorTier: nextStreak.prior,
    lastMissDir: nextStreak.lastMissDir,
    streakBrakeTripped:
      config.maxConsecutiveLosses > 0 &&
      nextConsecutiveLosses >= config.maxConsecutiveLosses,
  };

  return {
    ladder: nextLadder,
    streak: nextStreak,
    risk: nextRisk,
    provisionalDecision: {
      orderId: pendingAnchor.id,
      slotT: pendingAnchor.slotT,
      side: pendingAnchor.side,
      step: pendingAnchor.step,
      winner: est.winner,
      won,
      deltaBp: est.deltaBp,
      effectiveGuardBp,
      remSec: est.remSec,
      sourceUsed: est.sourceUsed,
      crossSourceStitched: est.crossSourceStitched,
    },
  };
}

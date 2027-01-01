import { polymarketTakerFee } from "../../shared/engine";
import type {
  LiveEngineConfig,
  PrewarmSnapshot,
  RiskSummary,
  SignalHubSnapshot,
} from "../../shared/live-v3";

export type HotGuardDecision =
  | { ok: true; estimatedCostUsd: number }
  | { ok: false; code: string; reason: string };

/**
 * Pure In-Memory (<0.2ms) Hot-Path Risk & Health Guard:
 * ZERO network calls, ZERO database scans, ZERO martingale escalation.
 * Every check runs strictly against pre-warmed memory snapshots.
 */
export function evaluateHotGuard(params: {
  nowMs: number;
  slotT: number;
  isPreOpen: boolean;
  limitPrice: number;
  paused: boolean;
  config: LiveEngineConfig;
  risk: RiskSummary;
  prewarm: PrewarmSnapshot;
  signalHub: SignalHubSnapshot;
  firedSlots: ReadonlySet<number>;
  sessionValidUntil: number | null;
}): HotGuardDecision {
  const {
    nowMs,
    slotT,
    isPreOpen,
    limitPrice,
    paused,
    config,
    risk,
    prewarm,
    signalHub,
    firedSlots,
    sessionValidUntil,
  } = params;

  // 1. Engine control & kill-switch checks.
  if (risk.killSwitched) {
    return {
      ok: false,
      code: "kill_switch_active",
      reason: risk.killSwitchReason ?? "紧急停机已触发，禁止新下单",
    };
  }
  if (paused) {
    return { ok: false, code: "paused", reason: "引擎已暂停" };
  }

  // 2. Single-slot cross-round isolation lock.
  if (firedSlots.has(slotT)) {
    return { ok: false, code: "slot_already_fired", reason: "本轮已触发过订单" };
  }

  // 3. Signal Hub health quorum.
  if (!signalHub.usable) {
    return {
      ok: false,
      code: "signal_unhealthy",
      reason: signalHub.reason || "行情源不可用",
    };
  }

  // 4. Pre-warmed slot metadata + L2 Book freshness + NTP clock guard.
  if (prewarm.slotT !== slotT || !prewarm.conditionId || !prewarm.acceptingOrders) {
    return {
      ok: false,
      code: "slot_not_prewarmed",
      reason: "下轮市场元数据尚未预热完成",
    };
  }
  if (!prewarm.bookReady || prewarm.bookAgeMs === null || prewarm.bookAgeMs > config.maxBookAgeMs) {
    return {
      ok: false,
      code: "book_stale",
      reason: `内存 L2 盘口未就绪或已陈旧 (${prewarm.bookAgeMs ?? "—"}ms)`,
    };
  }
  if (
    isPreOpen &&
    (!prewarm.clockSynced ||
      prewarm.clockDriftMs === null ||
      Math.abs(prewarm.clockDriftMs) >= config.maxClockDriftMs)
  ) {
    return {
      ok: false,
      code: "clock_drift",
      reason: `时钟漂移 ${prewarm.clockDriftMs ?? "—"}ms 超出 ${config.maxClockDriftMs}ms 盘前红线`,
    };
  }

  // 5. Flat stake & pre-open shallow-book notional cap (ZERO martingale).
  const stakeUsd = config.stakeUsd;
  if (isPreOpen && stakeUsd > config.preOpenMaxNotionalUsd) {
    return {
      ok: false,
      code: "preopen_notional_cap",
      reason: `单笔 $${stakeUsd} 超出盘前浅深度上限 $${config.preOpenMaxNotionalUsd}`,
    };
  }

  const feeRate = prewarm.feeRate ?? 0.05;
  const estFeePerShare = polymarketTakerFee(limitPrice, feeRate);
  const estShares = stakeUsd / Math.max(0.01, limitPrice);
  const estimatedCostUsd = Number(
    (stakeUsd + estShares * estFeePerShare).toFixed(2),
  );

  // 6. Hard Risk Budgets (Daily Spend / Daily Loss Stop / Max Exposure / Consecutive Loss Brake).
  if (risk.dailyLossTripped || -risk.dailyRealizedPnlUsd >= config.dailyLossLimitUsd) {
    return {
      ok: false,
      code: "daily_loss_limit",
      reason: `单日亏损已触及硬止损上限 $${config.dailyLossLimitUsd}`,
    };
  }
  if (
    config.maxConsecutiveLosses > 0 &&
    (risk.streakBrakeTripped || risk.consecutiveLosses >= config.maxConsecutiveLosses)
  ) {
    return {
      ok: false,
      code: "consecutive_loss_brake",
      reason: `连续执行亏损 ${risk.consecutiveLosses} 次，触发连错熔断（绝不加码）`,
    };
  }
  if (risk.dailySpentUsd + estimatedCostUsd > config.dailySpendCapUsd) {
    return {
      ok: false,
      code: "daily_spend_cap",
      reason: `当日支出将超出上限 $${config.dailySpendCapUsd}`,
    };
  }
  if (risk.openExposureUsd + estimatedCostUsd > config.maxOpenExposureUsd) {
    return {
      ok: false,
      code: "max_exposure_cap",
      reason: `未结算敞口将超出上限 $${config.maxOpenExposureUsd}`,
    };
  }

  // 7. Live-mode off-path pre-verified account/region checks (ZERO network calls here!).
  if (config.executionMode === "live") {
    const nowSec = Math.floor(nowMs / 1000);
    if (!sessionValidUntil || sessionValidUntil <= slotT + 300 || sessionValidUntil <= nowSec + 30) {
      return {
        ok: false,
        code: "session_expired",
        reason: "CLOB 会话授权不足以覆盖本轮交易与对账",
      };
    }
    if (prewarm.accountCheckedAgeMs === null || prewarm.accountCheckedAgeMs > 90_000) {
      return {
        ok: false,
        code: "account_cache_stale",
        reason: "后台账户状态缓存已超 90s，暂缓下单等待刷新",
      };
    }
    if (prewarm.closeOnly !== false) {
      return {
        ok: false,
        code: "account_close_only",
        reason: "账户仅允许平仓或权限未确认",
      };
    }
    if (!prewarm.allowanceOk) {
      return {
        ok: false,
        code: "insufficient_allowance",
        reason: "USDC / Exchange 授权额度不足",
      };
    }
    if (prewarm.balanceUsd === null || prewarm.balanceUsd < estimatedCostUsd) {
      return {
        ok: false,
        code: "insufficient_balance",
        reason: `预热余额 $${prewarm.balanceUsd ?? 0} 不足覆盖本笔 $${estimatedCostUsd}`,
      };
    }
    if (prewarm.issues.some((x) => /地区|region|country/i.test(x))) {
      return {
        ok: false,
        code: "region_blocked",
        reason: "地区合规核验未通过",
      };
    }
  }

  return { ok: true, estimatedCostUsd };
}

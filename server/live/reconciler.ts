import { fetchOfficial } from "../feed";
import type { Direction, ExecOrderOutcome, Official, StreakMeta } from "../../shared/pulse";
import {
  DEFAULT_LIVE_CONFIG,
  defaultLadderState,
  normalizeLiveConfig,
  type ExecutionMode,
  type LadderState,
  type LadderStep,
  type LiveEngineConfig,
  type RiskSummary,
} from "../../shared/live-v3";
import type { FastClobExecutor } from "./clob-fast";
import {
  resolveProvisionalOverlay,
  type PendingAnchorOrder,
} from "./provisional";
import type { SignalHub } from "./signal-hub";
import type { LiveStore } from "./store";

type OfficialFetcher = (
  slots: number[],
  conditions?: ReadonlyMap<number, string>,
) => Promise<Map<number, Official>>;

export type ProvisionalMismatchInfo = {
  orderId: string;
  slotT: number;
  step: LadderStep;
  side: Direction;
  provisionalWinner: Direction;
  officialWinner: Direction;
  deltaBp: number | null;
  pnlUsd: number;
  lockedStep8: boolean;
  unlockedStep8: boolean;
  message: string;
};

function fmtBjtSlot(slotT: number): string {
  const d = new Date((slotT + 8 * 3600) * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/**
 * Cold Path Async Reconciler (`Reconciler`):
 * Runs strictly OFF the hot path every 5 seconds (and on demand after Kill-Switch):
 * 1. Queries pending/submitted/resting/unknown Live orders via CLOB REST
 *    (timeout ALWAYS queries before updating state — NEVER blindly retries!).
 * 2. Settles completed slots strictly against official Chainlink Gamma resolution
 *    (NEVER uses spot proxy for official PnL!) starting at `slotEndT + 5s`,
 *    auditing & auto-correcting any mismatch against local 60s-TWAP provisional decisions.
 * 3. Keeps in-memory RiskSummary, StreakMeta, PendingAnchor, RecentOutcomes & 8-tier LadderState
 *    warm so Hot Path resolves effective state in <0.05ms with 0 REST and 0 DB reads.
 */
export class Reconciler {
  private readonly fetchOfficialFn: OfficialFetcher;
  private readonly nowMs: () => number;
  private readonly onLadderLocked?: (ladder: LadderState) => void;
  private readonly onProvisionalMismatch?: (info: ProvisionalMismatchInfo) => void;
  private readonly signalHub?: Pick<SignalHub, "estimateSlotTwapOutcome">;
  private running = false;
  private busy = false;
  private timer?: ReturnType<typeof setInterval>;

  private cachedRisk: RiskSummary = {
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
  private cachedStreak: StreakMeta = {
    prior: 0,
    lastMissDir: 0,
    lastMissAt: null,
  };
  private cachedLadder: LadderState = defaultLadderState(DEFAULT_LIVE_CONFIG);
  private cachedPendingAnchor: PendingAnchorOrder | null = null;
  private cachedRecentOutcomes: ExecOrderOutcome[] = [];

  constructor(
    private readonly store: LiveStore,
    options?: {
      fetchOfficialImpl?: OfficialFetcher;
      nowMs?: () => number;
      onLadderLocked?: (ladder: LadderState) => void;
      onProvisionalMismatch?: (info: ProvisionalMismatchInfo) => void;
      signalHub?: Pick<SignalHub, "estimateSlotTwapOutcome">;
    },
  ) {
    this.fetchOfficialFn = options?.fetchOfficialImpl ?? fetchOfficial;
    this.nowMs = options?.nowMs ?? (() => Date.now());
    this.onLadderLocked = options?.onLadderLocked;
    this.onProvisionalMismatch = options?.onProvisionalMismatch;
    this.signalHub = options?.signalHub;
  }

  getRiskSummary(): RiskSummary {
    return { ...this.cachedRisk };
  }

  getStreakMeta(): StreakMeta {
    return { ...this.cachedStreak };
  }

  getLadderState(): LadderState {
    return { ...this.cachedLadder };
  }

  getPendingAnchor(): PendingAnchorOrder | null {
    return this.cachedPendingAnchor ? { ...this.cachedPendingAnchor } : null;
  }

  getRecentOutcomes(): ExecOrderOutcome[] {
    return this.cachedRecentOutcomes.map((o) => ({ ...o }));
  }

  async refreshLadderCache(
    mode: ExecutionMode,
    config: Pick<LiveEngineConfig, "stakesUsd" | "stakeUsd" | "cycleAfterEight">,
  ): Promise<LadderState> {
    const nowSec = Math.floor(this.nowMs() / 1000);
    const nextSlotT = Math.floor(nowSec / 300) * 300 + 300;
    const [ladder, pendingAnchor, recentOutcomes] = await Promise.all([
      this.store.computeLadderState(mode, config),
      this.store.getLatestPendingAnchor(mode),
      this.store.listRecentExecOutcomes(mode, nextSlotT),
    ]);
    const wasLocked = this.cachedLadder.status === "locked";
    this.cachedLadder = ladder;
    this.cachedPendingAnchor = pendingAnchor;
    this.cachedRecentOutcomes = recentOutcomes;
    if (!wasLocked && ladder.status === "locked") {
      this.onLadderLocked?.(ladder);
    }
    return { ...ladder };
  }

  /**
   * Pure local SQLite (<1ms, 0 REST) refresh of RiskSummary, StreakMeta, PendingAnchor,
   * RecentOutcomes, and 8-tier LadderState — called immediately on Pause & Adjust apply
   * so changed limits, engines, or manual ladder pins take effect with zero 5s cold-tick lag.
   */
  async refreshLocalStateCache(params: {
    mode: ExecutionMode;
    config: Pick<
      LiveEngineConfig,
      "stakesUsd" | "stakeUsd" | "cycleAfterEight" | "signalEngine"
    >;
    dailyLossLimitUsd: number;
    maxConsecutiveLosses: number;
    decaySlots: number;
    notifyLock?: boolean;
  }): Promise<LadderState> {
    const nowSec = Math.floor(this.nowMs() / 1000);
    const nextSlotT = Math.floor(nowSec / 300) * 300 + 300;
    const streakMaxTier =
      params.config.signalEngine === "lowstreak-20d" ? 6 : 4;
    const [totals, streak, ladder, pendingAnchor, recentOutcomes] =
      await Promise.all([
        this.store.dailyRiskTotals(params.mode, nowSec),
        this.store.computeExecStreak(
          params.mode,
          nextSlotT,
          params.decaySlots,
          null,
          streakMaxTier,
        ),
        this.store.computeLadderState(params.mode, params.config),
        this.store.getLatestPendingAnchor(params.mode),
        this.store.listRecentExecOutcomes(params.mode, nextSlotT),
      ]);
    const wasLocked = this.cachedLadder.status === "locked";
    this.cachedStreak = streak;
    this.cachedLadder = ladder;
    this.cachedPendingAnchor = pendingAnchor;
    this.cachedRecentOutcomes = recentOutcomes;
    this.cachedRisk = {
      ...this.cachedRisk,
      dailySpentUsd: totals.dailySpentUsd,
      dailyRealizedPnlUsd: totals.dailyRealizedPnlUsd,
      openExposureUsd: totals.openExposureUsd,
      consecutiveLosses: totals.consecutiveLosses,
      execPriorTier: streak.prior,
      lastMissDir: streak.lastMissDir,
      dailyLossTripped: -totals.dailyRealizedPnlUsd >= params.dailyLossLimitUsd,
      streakBrakeTripped:
        params.maxConsecutiveLosses > 0 &&
        totals.consecutiveLosses >= params.maxConsecutiveLosses,
    };
    if (params.notifyLock !== false && !wasLocked && ladder.status === "locked") {
      this.onLadderLocked?.(ladder);
    }
    return { ...ladder };
  }

  setKillSwitch(active: boolean, reason: string | null = null): void {
    this.cachedRisk = {
      ...this.cachedRisk,
      killSwitched: active,
      killSwitchReason: active ? reason : null,
    };
  }

  start(
    getContext: () => {
      mode: ExecutionMode;
      config?: Pick<LiveEngineConfig, "stakesUsd" | "stakeUsd" | "cycleAfterEight">;
      dailyLossLimitUsd: number;
      maxConsecutiveLosses: number;
      decaySlots: number;
      clob: FastClobExecutor | null;
    },
  ): void {
    if (this.running) return;
    this.running = true;
    const run = () => {
      const ctx = getContext();
      void this.reconcileOnce(ctx);
    };
    run();
    this.timer = setInterval(run, 5000);
    this.timer.unref?.();
  }

  stop(): void {
    this.running = false;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  async reconcileOnce(params: {
    mode: ExecutionMode;
    config?: Pick<LiveEngineConfig, "stakesUsd" | "stakeUsd" | "cycleAfterEight">;
    dailyLossLimitUsd: number;
    maxConsecutiveLosses: number;
    decaySlots: number;
    clob: FastClobExecutor | null;
  }): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const nowSec = Math.floor(this.nowMs() / 1000);
      const pending = await this.store.listPendingReconciliation(params.mode);

      // 1. Reconcile Live order statuses (timeout/submitted/resting/unknown -> query first!).
      if (params.mode === "live" && params.clob) {
        for (const row of pending) {
          if (
            !row.orderId ||
            !["submitted", "resting", "partial", "unknown"].includes(row.status)
          ) {
            continue;
          }
          const q = await params.clob.queryOrderCold(row.orderId);
          if (q.state === "unknown" || q.state === "pending") continue;
          const nextStatus =
            q.state === "filled"
              ? "filled"
              : q.state === "partial"
                ? "partial"
                : q.state === "canceled"
                  ? "canceled"
                  : "resting";
          if (
            nextStatus !== row.status ||
            q.filledShares !== row.filledShares
          ) {
            await this.store.updateOrder(row.id, {
              status: nextStatus,
              filledShares: q.filledShares,
              filledUsd: q.filledUsd,
              fillPrice: q.avgPrice ?? row.fillPrice,
              updatedAtMs: this.nowMs(),
            });
            row.status = nextStatus;
            row.filledShares = q.filledShares;
            row.filledUsd = q.filledUsd;
          }
        }
      }

      // 2. Settle finished slots using official Polymarket Gamma Chainlink outcomes (start polling at slotEndT + 5s).
      const fullCfg = normalizeLiveConfig(
        params.config as Partial<LiveEngineConfig> | undefined,
      );
      const toSettle = pending.filter(
        (r) =>
          (r.status === "filled" ||
            r.status === "partial" ||
            (r.status === "canceled" &&
              (r.filledShares > 0 || r.filledUsd > 0))) &&
          r.winner === null &&
          nowSec >= r.slotEndT + 5,
      );
      const settledMismatches: Array<{
        row: (typeof toSettle)[number];
        winner: Direction;
        pnlUsd: number;
      }> = [];
      if (toSettle.length > 0) {
        const slotList = [...new Set(toSettle.map((r) => r.slotT))];
        const condMap = new Map<number, string>();
        for (const r of toSettle) {
          if (r.conditionId) condMap.set(r.slotT, r.conditionId);
        }
        try {
          const official = await this.fetchOfficialFn(slotList, condMap);
          for (const r of toSettle) {
            const off = official.get(r.slotT);
            if (!off || (off.side !== 1 && off.side !== -1)) continue;
            const winner: Direction = off.side;
            const payout = winner === r.side ? r.filledShares : 0;
            const pnlUsd = Number(
              (payout - r.filledUsd - r.feeUsd).toFixed(4),
            );
            const hasProv =
              r.provisionalWinner === 1 || r.provisionalWinner === -1;
            const mismatched = hasProv && r.provisionalWinner !== winner;
            await this.store.updateOrder(r.id, {
              winner,
              pnlUsd,
              provisionalMismatch: mismatched,
              updatedAtMs: this.nowMs(),
            });
            if (mismatched) {
              settledMismatches.push({ row: r, winner, pnlUsd });
            }
          }
        } catch {
          // Official settlement not yet published; will retry next cold tick.
        }
      }

      // 3. Refresh in-memory RiskSummary, execution-state anti-streak, pending anchor & 8-tier LadderState cache.
      const nextSlotT = Math.floor(nowSec / 300) * 300 + 300;
      const ladderCfg = params.config ?? DEFAULT_LIVE_CONFIG;
      const streakMaxTier =
        fullCfg.signalEngine === "lowstreak-20d" ? 6 : 4;
      const [totals, streak, ladder, pendingAnchor, recentOutcomes] =
        await Promise.all([
          this.store.dailyRiskTotals(params.mode, nowSec),
          this.store.computeExecStreak(
            params.mode,
            nextSlotT,
            params.decaySlots,
            null,
            streakMaxTier,
          ),
          this.store.computeLadderState(params.mode, ladderCfg),
          this.store.getLatestPendingAnchor(params.mode),
          this.store.listRecentExecOutcomes(params.mode, nextSlotT),
        ]);

      const wasLocked = this.cachedLadder.status === "locked";
      this.cachedStreak = streak;
      this.cachedLadder = ladder;
      this.cachedPendingAnchor = pendingAnchor;
      this.cachedRecentOutcomes = recentOutcomes;
      this.cachedRisk = {
        ...this.cachedRisk,
        dailySpentUsd: totals.dailySpentUsd,
        dailyRealizedPnlUsd: totals.dailyRealizedPnlUsd,
        openExposureUsd: totals.openExposureUsd,
        consecutiveLosses: totals.consecutiveLosses,
        execPriorTier: streak.prior,
        lastMissDir: streak.lastMissDir,
        dailyLossTripped: -totals.dailyRealizedPnlUsd >= params.dailyLossLimitUsd,
        streakBrakeTripped:
          params.maxConsecutiveLosses > 0 &&
          totals.consecutiveLosses >= params.maxConsecutiveLosses,
      };

      // 4. Audit & auto-reconcile any provisional-vs-official mismatches (including Step-8 lock/unlock safety!).
      let triggeredStep8MismatchLock = false;
      const supersededByManual =
        ladder.manualOverride === true && ladder.status === "ready";
      for (const m of settledMismatches) {
        const provLabel = m.row.provisionalWinner === 1 ? "上涨" : "下跌";
        const offLabel = m.winner === 1 ? "上涨" : "下跌";
        const sideLabel = m.row.side === 1 ? "上涨" : "下跌";
        const bpStr =
          m.row.provisionalDeltaBp != null
            ? `${m.row.provisionalDeltaBp >= 0 ? "+" : ""}${m.row.provisionalDeltaBp.toFixed(1)}bp`
            : "—";
        const lockedStep8 =
          !supersededByManual &&
          m.row.step === 8 &&
          !fullCfg.cycleAfterEight &&
          m.winner !== m.row.side;
        const unlockedStep8 =
          !supersededByManual &&
          m.row.step === 8 &&
          !fullCfg.cycleAfterEight &&
          m.winner === m.row.side &&
          m.row.provisionalWinner !== m.row.side;
        const actionText = supersededByManual
          ? `已有后续手动档位指定（保持第 ${ladder.currentStep}/8 档），官方盈亏已准确入账`
          : lockedStep8
            ? "第 8 档官方确认未命中，已触发安全锁定并暂停新单"
            : unlockedStep8
              ? "官方命中，已自动解除第 8 档本地预判锁定并重置回第 1 档"
              : `已按官方 Chainlink 纠偏对齐（当前第 ${ladder.currentStep}/8 档 · ${ladder.status}）`;
        const msg = `预判纠偏 [UTC ${new Date(m.row.slotT * 1000).toISOString().slice(11, 16)}Z / BJT ${fmtBjtSlot(m.row.slotT)}] 第${m.row.step}档买${sideLabel}：本地 60s-TWAP 预判${provLabel}(${bpStr}) ≠ 官方 Chainlink ${offLabel}（官方 PnL ${m.pnlUsd >= 0 ? "+" : ""}$${m.pnlUsd.toFixed(2)}），${actionText}`;
        await this.store.recordEvent(
          "warn",
          "provisional_mismatch",
          msg,
          m.row.slotT,
          this.nowMs(),
        );
        const info: ProvisionalMismatchInfo = {
          orderId: m.row.id,
          slotT: m.row.slotT,
          step: m.row.step,
          side: m.row.side,
          provisionalWinner: m.row.provisionalWinner as Direction,
          officialWinner: m.winner,
          deltaBp: m.row.provisionalDeltaBp ?? null,
          pnlUsd: m.pnlUsd,
          lockedStep8,
          unlockedStep8,
          message: msg,
        };
        this.onProvisionalMismatch?.(info);
        if (lockedStep8) {
          triggeredStep8MismatchLock = true;
          this.onLadderLocked?.({
            ...ladder,
            status: "locked",
            currentStep: 8,
            reason:
              "第 8 档官方 Chainlink 结算确认未命中（本地预判不一致），已触发安全锁定并暂停新单，请核对仓位与账本",
          });
        }
      }

      if (!triggeredStep8MismatchLock && !wasLocked && ladder.status === "locked") {
        this.onLadderLocked?.(ladder);
      }

      // 5. Cold-path persistence of provisional judgment when slot is closed/near-close and still awaiting official Gamma.
      if (
        this.signalHub &&
        fullCfg.provisionalSettlementMode !== "official_only" &&
        pendingAnchor &&
        pendingAnchor.winner === null &&
        pendingAnchor.provisionalWinner === null &&
        nowSec >= pendingAnchor.slotEndT - 2
      ) {
        const eff = resolveProvisionalOverlay({
          nowMs: this.nowMs(),
          evalSlotT: nextSlotT,
          config: fullCfg,
          baseLadder: ladder,
          baseStreak: streak,
          baseRisk: this.cachedRisk,
          pendingAnchor,
          recentOutcomes,
          signalHub: this.signalHub,
        });
        if (eff.provisionalDecision) {
          await this.store.updateOrder(eff.provisionalDecision.orderId, {
            provisionalWinner: eff.provisionalDecision.winner,
            provisionalDeltaBp: eff.provisionalDecision.deltaBp,
            updatedAtMs: this.nowMs(),
          });
          this.cachedPendingAnchor = {
            ...pendingAnchor,
            provisionalWinner: eff.provisionalDecision.winner,
            provisionalDeltaBp: eff.provisionalDecision.deltaBp,
          };
        }
      }
    } finally {
      this.busy = false;
    }
  }
}

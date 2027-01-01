import { fetchOfficial } from "../feed";
import type { Direction, Official, StreakMeta } from "../../shared/pulse";
import type { ExecutionMode, RiskSummary } from "../../shared/live-v3";
import type { FastClobExecutor } from "./clob-fast";
import type { LiveStore } from "./store";

type OfficialFetcher = (
  slots: number[],
  conditions?: ReadonlyMap<number, string>,
) => Promise<Map<number, Official>>;

/**
 * Cold Path Async Reconciler (`Reconciler`):
 * Runs strictly OFF the hot path every 5 seconds (and on demand after Kill-Switch):
 * 1. Queries pending/submitted/resting/unknown Live orders via CLOB REST
 *    (timeout ALWAYS queries before updating state — NEVER blindly retries!).
 * 2. Settles completed slots strictly against official Chainlink Gamma resolution
 *    (NEVER uses spot proxy for official PnL!).
 * 3. Keeps an in-memory RiskSummary & StreakMeta cache warm so Hot Path reads in 0.01ms.
 */
export class Reconciler {
  private readonly fetchOfficialFn: OfficialFetcher;
  private readonly nowMs: () => number;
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

  constructor(
    private readonly store: LiveStore,
    options?: {
      fetchOfficialImpl?: OfficialFetcher;
      nowMs?: () => number;
    },
  ) {
    this.fetchOfficialFn = options?.fetchOfficialImpl ?? fetchOfficial;
    this.nowMs = options?.nowMs ?? (() => Date.now());
  }

  getRiskSummary(): RiskSummary {
    return { ...this.cachedRisk };
  }

  getStreakMeta(): StreakMeta {
    return { ...this.cachedStreak };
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

      // 2. Settle finished slots using official Polymarket Gamma Chainlink outcomes.
      const toSettle = pending.filter(
        (r) =>
          (r.status === "filled" || r.status === "partial") &&
          r.winner === null &&
          nowSec >= r.slotEndT + 15,
      );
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
            await this.store.updateOrder(r.id, {
              winner,
              pnlUsd,
              updatedAtMs: this.nowMs(),
            });
          }
        } catch {
          // Official settlement not yet published; will retry next cold tick.
        }
      }

      // 3. Refresh in-memory RiskSummary & execution-state anti-streak cache.
      const nextSlotT = Math.floor(nowSec / 300) * 300 + 300;
      const [totals, streak] = await Promise.all([
        this.store.dailyRiskTotals(params.mode, nowSec),
        this.store.computeExecStreak(params.mode, nextSlotT, params.decaySlots),
      ]);

      this.cachedStreak = streak;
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
    } finally {
      this.busy = false;
    }
  }
}

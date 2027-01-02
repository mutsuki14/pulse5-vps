import type { D1 } from "../db";
import type { Direction, ExecOrderOutcome, StreakMeta } from "../../shared/pulse";
import { execPriorState } from "../../shared/engine";
import type { PendingAnchorOrder } from "./provisional";
import {
  clampLadderStep,
  defaultLadderState,
  stakeForStep,
  type EngineEvent,
  type ExecutionMode,
  type LadderState,
  type LadderStep,
  type LatencyBreakdownMs,
  type LatencySummary,
  type LiveEngineConfig,
  type LiveOrderRecord,
  type LivePreset,
  type OrderChannel,
  type OrderExecutionStatus,
  type SignalEngineId,
  type TrngSignalRecord,
} from "../../shared/live-v3";

const SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS live_v3_orders (
    id TEXT PRIMARY KEY NOT NULL,
    owner TEXT NOT NULL,
    mode TEXT NOT NULL CHECK(mode IN ('paper','live')),
    signal_engine TEXT NOT NULL DEFAULT 'v24',
    slot_t INTEGER NOT NULL CHECK(slot_t > 0 AND slot_t % 300 = 0),
    slot_end_t INTEGER NOT NULL,
    side INTEGER NOT NULL CHECK(side IN (-1,1)),
    step INTEGER NOT NULL DEFAULT 1 CHECK(step BETWEEN 1 AND 8),
    preset TEXT NOT NULL,
    channel TEXT NOT NULL,
    order_type TEXT NOT NULL CHECK(order_type IN ('FOK','FAK','GTD')),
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
    winner INTEGER CHECK(winner IS NULL OR winner IN (-1,1)),
    pnl_usd REAL,
    provisional_winner INTEGER CHECK(provisional_winner IS NULL OR provisional_winner IN (-1,1)),
    provisional_delta_bp REAL,
    provisional_mismatch INTEGER NOT NULL DEFAULT 0,
    reset_at_ms INTEGER,
    latency_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS live_v3_owner_mode_slot
   ON live_v3_orders (owner, mode, slot_t)`,
  `CREATE INDEX IF NOT EXISTS live_v3_mode_created
   ON live_v3_orders (mode, created_at_ms DESC)`,
  `CREATE TABLE IF NOT EXISTS live_v3_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at_ms INTEGER NOT NULL,
    slot_t INTEGER,
    level TEXT NOT NULL,
    kind TEXT NOT NULL,
    message TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS live_v3_meta (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
  )`,
];

type RawOrderRow = {
  id: string;
  mode: ExecutionMode;
  signal_engine?: SignalEngineId;
  slot_t: number;
  slot_end_t: number;
  side: Direction;
  step?: number;
  preset: LivePreset;
  channel: OrderChannel;
  order_type: "FOK" | "FAK" | "GTD";
  post_only: number;
  limit_price: number;
  fill_price: number | null;
  requested_usd: number;
  filled_shares: number;
  filled_usd: number;
  fee_usd: number;
  status: OrderExecutionStatus;
  order_id: string | null;
  condition_id: string;
  token_id: string;
  decision_reason: string;
  winner: Direction | null;
  pnl_usd: number | null;
  provisional_winner?: Direction | null;
  provisional_delta_bp?: number | null;
  provisional_mismatch?: number;
  reset_at_ms?: number | null;
  latency_json: string;
  created_at_ms: number;
  updated_at_ms: number;
};

function hasFill(r: { status: OrderExecutionStatus; filled_shares: number; filled_usd: number }): boolean {
  return (
    r.status === "filled" ||
    r.status === "partial" ||
    (r.status === "canceled" && (r.filled_shares > 0 || r.filled_usd > 0))
  );
}

function isCleanNonFill(r: { status: OrderExecutionStatus; filled_shares: number; filled_usd: number }): boolean {
  return (
    (r.status === "rejected" || r.status === "aborted" || r.status === "canceled") &&
    r.filled_shares <= 0 &&
    r.filled_usd <= 0
  );
}

function parseOrder(r: RawOrderRow): LiveOrderRecord {
  let latency: LatencyBreakdownMs;
  try {
    latency = JSON.parse(r.latency_json) as LatencyBreakdownMs;
  } catch {
    latency = {
      signalAtMs: r.created_at_ms,
      guardMs: 0,
      routeMs: 0,
      lockMs: 0,
      signMs: 0,
      dispatchMs: 0,
      localTotalMs: 0,
      clobRttMs: null,
      totalToAckMs: null,
      hotPathRestCalls: 0,
    };
  }
  const signalEngine: SignalEngineId =
    r.signal_engine === "lowstreak-20d" ||
    r.signal_engine === "volrev-trng" ||
    r.signal_engine === "booklead-20s" ||
    r.signal_engine === "tianjin-trng"
      ? r.signal_engine
      : "v24";
  return {
    id: r.id,
    mode: r.mode,
    signalEngine,
    slotT: r.slot_t,
    slotEndT: r.slot_end_t,
    side: r.side,
    step: clampLadderStep(r.step ?? 1),
    preset: r.preset,
    channel: r.channel,
    orderType: r.order_type,
    postOnly: r.post_only === 1,
    limitPrice: r.limit_price,
    fillPrice: r.fill_price,
    requestedUsd: r.requested_usd,
    filledShares: r.filled_shares,
    filledUsd: r.filled_usd,
    feeUsd: r.fee_usd,
    status: r.status,
    orderId: r.order_id,
    conditionId: r.condition_id,
    tokenId: r.token_id,
    decisionReason: r.decision_reason,
    winner: r.winner,
    pnlUsd: r.pnl_usd,
    provisionalWinner:
      r.provisional_winner === 1 || r.provisional_winner === -1
        ? r.provisional_winner
        : null,
    provisionalDeltaBp:
      typeof r.provisional_delta_bp === "number" &&
      Number.isFinite(r.provisional_delta_bp)
        ? r.provisional_delta_bp
        : null,
    provisionalMismatch: r.provisional_mismatch === 1,
    latency,
    createdAtMs: r.created_at_ms,
    updatedAtMs: r.updated_at_ms,
  };
}

/** Beijing day start (UTC+8 00:00) in Unix seconds. */
export function bjtDayStartSec(nowSec: number): number {
  const offset = 8 * 3600;
  return Math.floor((nowSec + offset) / 86400) * 86400 - offset;
}

function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * p) - 1),
  );
  return Number(sorted[idx].toFixed(2));
}

export type ManualLadderOverride = {
  step: LadderStep;
  setAtMs: number;
  anchorOrderId: string | null;
  anchorSlotT: number | null;
};

function manualOverrideKey(mode: ExecutionMode): string {
  return `ladder_override:${mode}`;
}

function isManualOverrideActive(
  ov: ManualLadderOverride | null,
  latestRow:
    | { id: string; slot_t: number; created_at_ms: number }
    | undefined,
): boolean {
  if (!ov) return false;
  if (!latestRow) return true;
  if (ov.anchorOrderId !== null && latestRow.id === ov.anchorOrderId) {
    return true;
  }
  if (
    ov.anchorOrderId !== null &&
    latestRow.created_at_ms <= ov.setAtMs &&
    (ov.anchorSlotT === null || latestRow.slot_t <= ov.anchorSlotT)
  ) {
    return true;
  }
  return false;
}

export class LiveStore {
  private initialized = false;
  private initPromise: Promise<void> | null = null;

  constructor(private readonly db: D1) {}

  async init(): Promise<void> {
    if (this.initialized) return;
    if (!this.initPromise) {
      this.initPromise = (async () => {
        // Best-effort WAL & synchronous=NORMAL for microsecond hot-path intent lock.
        try {
          await this.db.prepare("PRAGMA journal_mode=WAL").first();
          await this.db.prepare("PRAGMA synchronous=NORMAL").first();
        } catch {
          // In-memory SQLite or D1 ignores WAL pragma safely.
        }
        for (const sql of SCHEMA_SQL) {
          await this.db.prepare(sql).run();
        }
        // Safe idempotent schema upgrade for existing v3.0.0 SQLite DBs.
        const cols = await this.db
          .prepare("PRAGMA table_info(live_v3_orders)")
          .all<{ name: string }>()
          .then((r) => new Set(r.results.map((c) => c.name)))
          .catch(() => new Set<string>());
        if (cols.size > 0 && !cols.has("step")) {
          await this.db
            .prepare("ALTER TABLE live_v3_orders ADD COLUMN step INTEGER NOT NULL DEFAULT 1")
            .run();
        }
        if (cols.size > 0 && !cols.has("reset_at_ms")) {
          await this.db
            .prepare("ALTER TABLE live_v3_orders ADD COLUMN reset_at_ms INTEGER")
            .run();
        }
        if (cols.size > 0 && !cols.has("signal_engine")) {
          await this.db
            .prepare(
              "ALTER TABLE live_v3_orders ADD COLUMN signal_engine TEXT NOT NULL DEFAULT 'v24'",
            )
            .run();
        }
        if (cols.size > 0 && !cols.has("provisional_winner")) {
          await this.db
            .prepare(
              "ALTER TABLE live_v3_orders ADD COLUMN provisional_winner INTEGER",
            )
            .run();
        }
        if (cols.size > 0 && !cols.has("provisional_delta_bp")) {
          await this.db
            .prepare(
              "ALTER TABLE live_v3_orders ADD COLUMN provisional_delta_bp REAL",
            )
            .run();
        }
        if (cols.size > 0 && !cols.has("provisional_mismatch")) {
          await this.db
            .prepare(
              "ALTER TABLE live_v3_orders ADD COLUMN provisional_mismatch INTEGER NOT NULL DEFAULT 0",
            )
            .run();
        }
        this.initialized = true;
      })();
    }
    await this.initPromise;
  }

  /**
   * Atomic single-slot idempotency lock: enforces UNIQUE(owner, mode, slot_t)
   * BEFORE the order leaves the process, so crashes or timeouts can never double-order.
   */
  async claimSlotIntent(
    owner: string,
    record: LiveOrderRecord,
  ): Promise<boolean> {
    await this.init();
    const res = await this.db
      .prepare(
        `INSERT OR IGNORE INTO live_v3_orders (
          id, owner, mode, signal_engine, slot_t, slot_end_t, side, step, preset, channel, order_type, post_only,
          limit_price, fill_price, requested_usd, filled_shares, filled_usd, fee_usd,
          status, order_id, condition_id, token_id, decision_reason, winner, pnl_usd,
          latency_json, created_at_ms, updated_at_ms
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .bind(
        record.id,
        owner,
        record.mode,
        record.signalEngine ?? "v24",
        record.slotT,
        record.slotEndT,
        record.side,
        clampLadderStep(record.step),
        record.preset,
        record.channel,
        record.orderType,
        record.postOnly ? 1 : 0,
        record.limitPrice,
        record.fillPrice,
        record.requestedUsd,
        record.filledShares,
        record.filledUsd,
        record.feeUsd,
        record.status,
        record.orderId,
        record.conditionId,
        record.tokenId,
        record.decisionReason,
        record.winner,
        record.pnlUsd,
        JSON.stringify(record.latency),
        record.createdAtMs,
        record.updatedAtMs,
      )
      .run();
    return res.meta.changes === 1;
  }

  async updateOrder(
    id: string,
    patch: {
      status?: OrderExecutionStatus;
      orderId?: string | null;
      fillPrice?: number | null;
      filledShares?: number;
      filledUsd?: number;
      feeUsd?: number;
      winner?: Direction | null;
      pnlUsd?: number | null;
      provisionalWinner?: Direction | null;
      provisionalDeltaBp?: number | null;
      provisionalMismatch?: boolean;
      decisionReason?: string;
      latency?: LatencyBreakdownMs;
      updatedAtMs?: number;
    },
  ): Promise<void> {
    await this.init();
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    const push = (col: string, val: string | number | null) => {
      sets.push(`${col}=?`);
      params.push(val);
    };
    if (patch.status !== undefined) push("status", patch.status);
    if (patch.orderId !== undefined) push("order_id", patch.orderId);
    if (patch.fillPrice !== undefined) push("fill_price", patch.fillPrice);
    if (patch.filledShares !== undefined)
      push("filled_shares", patch.filledShares);
    if (patch.filledUsd !== undefined) push("filled_usd", patch.filledUsd);
    if (patch.feeUsd !== undefined) push("fee_usd", patch.feeUsd);
    if (patch.winner !== undefined) push("winner", patch.winner);
    if (patch.pnlUsd !== undefined) push("pnl_usd", patch.pnlUsd);
    if (patch.provisionalWinner !== undefined)
      push("provisional_winner", patch.provisionalWinner);
    if (patch.provisionalDeltaBp !== undefined)
      push("provisional_delta_bp", patch.provisionalDeltaBp);
    if (patch.provisionalMismatch !== undefined)
      push("provisional_mismatch", patch.provisionalMismatch ? 1 : 0);
    if (patch.decisionReason !== undefined)
      push("decision_reason", patch.decisionReason);
    if (patch.latency !== undefined)
      push("latency_json", JSON.stringify(patch.latency));
    push("updated_at_ms", patch.updatedAtMs ?? Date.now());
    params.push(id);
    await this.db
      .prepare(`UPDATE live_v3_orders SET ${sets.join(",")} WHERE id=?`)
      .bind(...params)
      .run();
  }

  async hasSlotClaim(
    owner: string,
    mode: ExecutionMode,
    slotT: number,
  ): Promise<boolean> {
    await this.init();
    const row = await this.db
      .prepare(
        "SELECT 1 AS ok FROM live_v3_orders WHERE owner=? AND mode=? AND slot_t=? LIMIT 1",
      )
      .bind(owner, mode, slotT)
      .first<{ ok: number }>();
    return !!row;
  }

  async listOrders(
    mode: ExecutionMode,
    limit = 60,
  ): Promise<LiveOrderRecord[]> {
    await this.init();
    const { results } = await this.db
      .prepare(
        "SELECT * FROM live_v3_orders WHERE mode=? ORDER BY slot_t DESC, created_at_ms DESC LIMIT ?",
      )
      .bind(mode, limit)
      .all<RawOrderRow>();
    return results.map(parseOrder);
  }

  async listPendingReconciliation(
    mode: ExecutionMode,
  ): Promise<LiveOrderRecord[]> {
    await this.init();
    const { results } = await this.db
      .prepare(
        `SELECT * FROM live_v3_orders
         WHERE mode=? AND (
           status IN ('intent','submitted','resting','partial','unknown')
           OR (status='filled' AND winner IS NULL)
           OR (status='canceled' AND (filled_shares > 0 OR filled_usd > 0) AND winner IS NULL)
         )
         ORDER BY slot_t ASC LIMIT 50`,
      )
      .bind(mode)
      .all<RawOrderRow>();
    return results.map(parseOrder);
  }

  /**
   * Returns the latest order row for `mode` if it is currently unsettled & not manually reset/overridden
   * (cached in memory by Reconciler so hot-path provisional 60s-TWAP evaluation makes 0 DB reads).
   */
  async getLatestPendingAnchor(
    mode: ExecutionMode,
  ): Promise<PendingAnchorOrder | null> {
    await this.init();
    const [row, ov] = await Promise.all([
      this.db
        .prepare(
          `SELECT id, slot_t, slot_end_t, side, step, status, filled_shares, filled_usd,
                  winner, provisional_winner, provisional_delta_bp, reset_at_ms, created_at_ms
           FROM live_v3_orders
           WHERE mode=?
           ORDER BY slot_t DESC, created_at_ms DESC
           LIMIT 1`,
        )
        .bind(mode)
        .first<{
          id: string;
          slot_t: number;
          slot_end_t: number;
          side: Direction;
          step: number;
          status: OrderExecutionStatus;
          filled_shares: number;
          filled_usd: number;
          winner: Direction | null;
          provisional_winner: Direction | null;
          provisional_delta_bp: number | null;
          reset_at_ms: number | null;
          created_at_ms: number;
        }>(),
      this.getManualLadderOverride(mode),
    ]);
    if (!row) return null;
    if (isManualOverrideActive(ov, row)) return null;
    if (row.reset_at_ms !== null && row.reset_at_ms !== undefined) return null;
    if (isCleanNonFill(row)) return null;
    if (row.winner === 1 || row.winner === -1) return null;
    return {
      id: row.id,
      slotT: row.slot_t,
      slotEndT: row.slot_end_t,
      side: row.side,
      step: clampLadderStep(row.step ?? 1),
      status: row.status,
      filledShares: row.filled_shares,
      filledUsd: row.filled_usd,
      winner: row.winner,
      provisionalWinner:
        row.provisional_winner === 1 || row.provisional_winner === -1
          ? row.provisional_winner
          : null,
      provisionalDeltaBp:
        typeof row.provisional_delta_bp === "number" &&
        Number.isFinite(row.provisional_delta_bp)
          ? row.provisional_delta_bp
          : null,
      resetAtMs: row.reset_at_ms ?? null,
    };
  }

  /**
   * Lists recent execution outcomes in the trailing 24h for in-memory hot-path streak propagation.
   */
  async listRecentExecOutcomes(
    mode: ExecutionMode,
    nowT: number,
  ): Promise<ExecOrderOutcome[]> {
    await this.init();
    const { results } = await this.db
      .prepare(
        `SELECT slot_t AS t, side, status, filled_shares, filled_usd, winner
         FROM live_v3_orders
         WHERE mode=? AND slot_t < ? AND slot_t >= ?
         ORDER BY slot_t ASC`,
      )
      .bind(mode, nowT, nowT - 86400)
      .all<{
        t: number;
        side: Direction;
        status: OrderExecutionStatus;
        filled_shares: number;
        filled_usd: number;
        winner: Direction | null;
      }>();
    const outcomes: ExecOrderOutcome[] = [];
    for (const r of results) {
      if (hasFill(r)) {
        outcomes.push({
          t: r.t,
          side: r.side,
          status: "matched",
          winner: r.winner,
        });
      } else if (r.status === "unknown" || r.status === "submitted") {
        outcomes.push({
          t: r.t,
          side: r.side,
          status: "unknown",
          assumed: true,
          winner: r.winner,
        });
      }
    }
    return outcomes;
  }

  async getManualLadderOverride(
    mode: ExecutionMode,
  ): Promise<ManualLadderOverride | null> {
    await this.init();
    const rec = await this.db
      .prepare("SELECT value FROM live_v3_meta WHERE key=?")
      .bind(manualOverrideKey(mode))
      .first<{ value: string }>();
    if (!rec?.value) return null;
    try {
      const parsed = JSON.parse(rec.value) as Partial<ManualLadderOverride>;
      if (
        typeof parsed.step !== "number" ||
        !Number.isInteger(parsed.step) ||
        parsed.step < 1 ||
        parsed.step > 8 ||
        typeof parsed.setAtMs !== "number" ||
        !Number.isFinite(parsed.setAtMs)
      ) {
        return null;
      }
      return {
        step: parsed.step as LadderStep,
        setAtMs: parsed.setAtMs,
        anchorOrderId:
          typeof parsed.anchorOrderId === "string" ? parsed.anchorOrderId : null,
        anchorSlotT:
          typeof parsed.anchorSlotT === "number" &&
          Number.isFinite(parsed.anchorSlotT)
            ? parsed.anchorSlotT
            : null,
      };
    } catch {
      return null;
    }
  }

  /**
   * Manually pins the active ladder step (1..8) for `mode` (Paper & Live strictly isolated).
   * Anchors to the latest existing order so later official settlement of pre-override orders
   * still records authoritative PnL without clobbering the user's chosen step.
   */
  async setManualLadderStep(
    mode: ExecutionMode,
    step: LadderStep,
    nowMs = Date.now(),
  ): Promise<{
    ok: true;
    step: LadderStep;
    previousOrderId: string | null;
    hadPendingOrder: boolean;
    reason: string;
  }> {
    await this.init();
    const pinned = clampLadderStep(step);
    const row = await this.db
      .prepare(
        `SELECT id, slot_t, status, filled_shares, filled_usd, winner, reset_at_ms
         FROM live_v3_orders
         WHERE mode=?
         ORDER BY slot_t DESC, created_at_ms DESC
         LIMIT 1`,
      )
      .bind(mode)
      .first<{
        id: string;
        slot_t: number;
        status: OrderExecutionStatus;
        filled_shares: number;
        filled_usd: number;
        winner: Direction | null;
        reset_at_ms: number | null;
      }>();

    const hadPendingOrder =
      !!row &&
      row.reset_at_ms === null &&
      !isCleanNonFill(row) &&
      row.winner === null;

    const override: ManualLadderOverride = {
      step: pinned,
      setAtMs: nowMs,
      anchorOrderId: row?.id ?? null,
      anchorSlotT: row?.slot_t ?? null,
    };
    await this.db
      .prepare(
        `INSERT INTO live_v3_meta (key, value, updated_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at_ms=excluded.updated_at_ms`,
      )
      .bind(manualOverrideKey(mode), JSON.stringify(override), nowMs)
      .run();

    return {
      ok: true,
      step: pinned,
      previousOrderId: row?.id ?? null,
      hadPendingOrder,
      reason: hadPendingOrder
        ? `已手动指定第 ${pinned} 档（旧未结算单仍按官方对账，不会冲刷当前档位）`
        : `已手动指定第 ${pinned} 档`,
    };
  }

  async clearManualLadderOverride(mode: ExecutionMode): Promise<void> {
    await this.init();
    await this.db
      .prepare("DELETE FROM live_v3_meta WHERE key=?")
      .bind(manualOverrideKey(mode))
      .run();
  }

  /**
   * Computes deterministic authoritative 8-tier ladder state for `mode` (Paper and Live strictly isolated).
   * - Active manual tier pin (`ladder_override:<mode>`): returns `ready` at pinned step until a newer order is placed.
   * - Clean non-fill (rejected/aborted/canceled with 0 fill): keeps exact same `step`.
   * - Any pending/filled/partial/unknown order without official Chainlink winner: `settling`.
   * - Official win: resets to Step 1.
   * - Official loss: advances to `step + 1` (or realigns to exact official consecutive losses if a prior
   *   order in the streak had `provisional_mismatch = 1`); Step 8 locks by default unless `cycleAfterEight`.
   */
  async computeLadderState(
    mode: ExecutionMode,
    config: Pick<LiveEngineConfig, "stakesUsd" | "stakeUsd" | "cycleAfterEight">,
  ): Promise<LadderState> {
    await this.init();
    const [{ results: rows }, ov] = await Promise.all([
      this.db
        .prepare(
          `SELECT id, slot_t, side, step, status, filled_shares, filled_usd, winner,
                  provisional_mismatch, reset_at_ms, created_at_ms
           FROM live_v3_orders
           WHERE mode=?
           ORDER BY slot_t DESC, created_at_ms DESC
           LIMIT 16`,
        )
        .bind(mode)
        .all<{
          id: string;
          slot_t: number;
          side: Direction;
          step: number;
          status: OrderExecutionStatus;
          filled_shares: number;
          filled_usd: number;
          winner: Direction | null;
          provisional_mismatch: number;
          reset_at_ms: number | null;
          created_at_ms: number;
        }>(),
      this.getManualLadderOverride(mode),
    ]);

    const row = rows[0];
    const outcome: LadderState["lastOutcome"] = !row
      ? null
      : row.winner === 1 || row.winner === -1
        ? row.winner === row.side
          ? "win"
          : "loss"
        : isCleanNonFill(row)
          ? null
          : "pending";

    if (isManualOverrideActive(ov, row)) {
      const pinned = ov!.step;
      const stake = stakeForStep(config, pinned);
      return {
        status: "ready",
        currentStep: pinned,
        currentStakeUsd: stake,
        lastOrderId: row?.id ?? null,
        lastSlotT: row?.slot_t ?? null,
        lastStep: row ? clampLadderStep(row.step ?? 1) : null,
        lastOutcome: outcome,
        manualOverride: true,
        manualOverrideAtMs: ov!.setAtMs,
        reason: `已手动指定第 ${pinned} 档 · $${stake.toFixed(2)}`,
      };
    }

    if (!row) return defaultLadderState(config);
    const step = clampLadderStep(row.step ?? 1);

    if (row.reset_at_ms !== null && row.reset_at_ms !== undefined) {
      return {
        status: "ready",
        currentStep: 1,
        currentStakeUsd: stakeForStep(config, 1),
        lastOrderId: row.id,
        lastSlotT: row.slot_t,
        lastStep: step,
        lastOutcome: outcome,
        reason: "已手动重置 · 第 1 档就绪",
      };
    }

    if (isCleanNonFill(row)) {
      return {
        status: "ready",
        currentStep: step,
        currentStakeUsd: stakeForStep(config, step),
        lastOrderId: row.id,
        lastSlotT: row.slot_t,
        lastStep: step,
        lastOutcome: null,
        reason: `上笔零成交/撤单，保持第 ${step} 档`,
      };
    }

    if (row.winner !== 1 && row.winner !== -1) {
      return {
        status: "settling",
        currentStep: step,
        currentStakeUsd: stakeForStep(config, step),
        lastOrderId: row.id,
        lastSlotT: row.slot_t,
        lastStep: step,
        lastOutcome: "pending",
        reason: `第 ${step} 档订单尚未官方结算，暂缓推进档位与新下单`,
      };
    }

    if (row.winner === row.side) {
      return {
        status: "ready",
        currentStep: 1,
        currentStakeUsd: stakeForStep(config, 1),
        lastOrderId: row.id,
        lastSlotT: row.slot_t,
        lastStep: step,
        lastOutcome: "win",
        reason: `上笔（第 ${step} 档）官方命中，已回到第 1 档`,
      };
    }

    // Official loss: inspect trailing streak for any prior provisional mismatch so step realigns cleanly.
    const trailingLosses: typeof rows = [];
    let boundaryWin: (typeof rows)[number] | null = null;
    for (const r of rows) {
      if (isCleanNonFill(r)) continue;
      if (
        ov &&
        (r.id === ov.anchorOrderId ||
          (r.id !== row.id && r.created_at_ms <= ov.setAtMs))
      ) {
        break;
      }
      if (r.id !== row.id && r.reset_at_ms !== null && r.reset_at_ms !== undefined) {
        break;
      }
      if (r.winner !== 1 && r.winner !== -1) break;
      if (r.winner === r.side) {
        boundaryWin = r;
        break;
      }
      trailingLosses.push(r);
    }
    const hasMismatchInStreak =
      trailingLosses.some((r) => r.provisional_mismatch === 1) ||
      boundaryWin?.provisional_mismatch === 1;

    let effectiveStepLost: number = step;
    if (hasMismatchInStreak && trailingLosses.length > 0) {
      if (boundaryWin) {
        effectiveStepLost = Math.min(8, trailingLosses.length);
      } else {
        const oldest = trailingLosses[trailingLosses.length - 1];
        effectiveStepLost = Math.min(
          8,
          clampLadderStep(oldest.step ?? 1) + trailingLosses.length - 1,
        );
      }
    }
    const alignNote = hasMismatchInStreak ? "（含预判纠偏对齐）" : "";

    if (effectiveStepLost < 8) {
      const nextStep = (effectiveStepLost + 1) as LadderStep;
      return {
        status: "ready",
        currentStep: nextStep,
        currentStakeUsd: stakeForStep(config, nextStep),
        lastOrderId: row.id,
        lastSlotT: row.slot_t,
        lastStep: step,
        lastOutcome: "loss",
        reason: `上笔（第 ${step} 档）官方未命中，已推进至第 ${nextStep} 档${alignNote}`,
      };
    }

    if (config.cycleAfterEight) {
      return {
        status: "ready",
        currentStep: 1,
        currentStakeUsd: stakeForStep(config, 1),
        lastOrderId: row.id,
        lastSlotT: row.slot_t,
        lastStep: 8,
        lastOutcome: "loss",
        reason: `第 8 档官方未命中，按设置循环回到第 1 档${alignNote}`,
      };
    }

    return {
      status: "locked",
      currentStep: 8,
      currentStakeUsd: stakeForStep(config, 8),
      lastOrderId: row.id,
      lastSlotT: row.slot_t,
      lastStep: 8,
      lastOutcome: "loss",
      reason: `第 8 档官方未命中，档位已锁定并暂停新单，请核对后手动重置回第 1 档${alignNote}`,
    };
  }

  /**
   * Manually resets ladder back to Step 1 for `mode`.
   * Refuses reset while an order is still unsettled (`settling`) to prevent concurrent exposure.
   */
  async resetLadder(
    mode: ExecutionMode,
    nowMs = Date.now(),
  ): Promise<{ ok: boolean; reason: string; previousOrderId: string | null }> {
    await this.init();
    const row = await this.db
      .prepare(
        `SELECT id, status, filled_shares, filled_usd, winner, reset_at_ms
         FROM live_v3_orders
         WHERE mode=?
         ORDER BY slot_t DESC, created_at_ms DESC
         LIMIT 1`,
      )
      .bind(mode)
      .first<{
        id: string;
        status: OrderExecutionStatus;
        filled_shares: number;
        filled_usd: number;
        winner: Direction | null;
        reset_at_ms: number | null;
      }>();

    if (!row) {
      await this.clearManualLadderOverride(mode);
      return { ok: true, reason: "当前已在第 1 档", previousOrderId: null };
    }
    if (row.reset_at_ms === null && !isCleanNonFill(row) && row.winner === null) {
      return {
        ok: false,
        reason: "上一笔订单尚未官方结算，暂不允许重置档位",
        previousOrderId: row.id,
      };
    }
    await this.clearManualLadderOverride(mode);
    await this.db
      .prepare(
        "UPDATE live_v3_orders SET reset_at_ms=?, updated_at_ms=? WHERE id=?",
      )
      .bind(nowMs, nowMs, row.id)
      .run();
    return {
      ok: true,
      reason: "已手动重置回第 1 档",
      previousOrderId: row.id,
    };
  }

  /**
   * Computes execution-state anti-streak strictly from Live Engine v3 (`live_v3_orders`).
   */
  async computeExecStreak(
    mode: ExecutionMode,
    nowT: number,
    decaySlots: number,
    prevEst?: {
      t: number;
      side: Direction;
      anchor: number;
      twapKnown: number;
      tieGuardBp?: number;
    } | null,
    maxTier = 4,
  ): Promise<StreakMeta> {
    await this.init();
    const { results: v3Rows } = await this.db
      .prepare(
        `SELECT slot_t AS t, side, status, filled_shares, filled_usd, winner
         FROM live_v3_orders
         WHERE mode=? AND slot_t < ? AND slot_t >= ?
         ORDER BY slot_t ASC`,
      )
      .bind(mode, nowT, nowT - 86400)
      .all<{
        t: number;
        side: Direction;
        status: OrderExecutionStatus;
        filled_shares: number;
        filled_usd: number;
        winner: Direction | null;
      }>();

    const outcomes: ExecOrderOutcome[] = [];
    for (const r of v3Rows) {
      if (hasFill(r)) {
        outcomes.push({
          t: r.t,
          side: r.side,
          status: "matched",
          winner: r.winner,
        });
      } else if (r.status === "unknown" || r.status === "submitted") {
        outcomes.push({
          t: r.t,
          side: r.side,
          status: "unknown",
          assumed: true,
          winner: r.winner,
        });
      }
    }

    return execPriorState(outcomes, nowT, { decaySlots, maxTier, prevEst });
  }

  /** Persist a slot-locked TianjinTRNG record so restarts mid-slot preserve exact locked direction. */
  async saveLockedTrngSlot(
    slotT: number,
    record: TrngSignalRecord,
    nowMs = Date.now(),
  ): Promise<void> {
    await this.init();
    await this.db
      .prepare(
        `INSERT INTO live_v3_meta (key, value, updated_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at_ms=excluded.updated_at_ms`,
      )
      .bind(`trng_slot:${slotT}`, JSON.stringify(record), nowMs)
      .run();
    // Prune older than 24 slots to keep SQLite tiny.
    await this.db
      .prepare(
        `DELETE FROM live_v3_meta
         WHERE key LIKE 'trng_slot:%'
           AND key NOT IN (
             SELECT key FROM live_v3_meta
             WHERE key LIKE 'trng_slot:%'
             ORDER BY updated_at_ms DESC
             LIMIT 24
           )`,
      )
      .run()
      .catch(() => {});
  }

  async listLockedTrngSlots(limit = 16): Promise<TrngSignalRecord[]> {
    await this.init();
    const { results } = await this.db
      .prepare(
        `SELECT value FROM live_v3_meta
         WHERE key LIKE 'trng_slot:%'
         ORDER BY updated_at_ms DESC
         LIMIT ?`,
      )
      .bind(limit)
      .all<{ value: string }>();
    const out: TrngSignalRecord[] = [];
    for (const r of results) {
      try {
        out.push(JSON.parse(r.value) as TrngSignalRecord);
      } catch {
        // ignore corrupted cache entry
      }
    }
    return out;
  }

  async dailyRiskTotals(
    mode: ExecutionMode,
    nowSec: number,
  ): Promise<{
    dailySpentUsd: number;
    dailyRealizedPnlUsd: number;
    openExposureUsd: number;
    consecutiveLosses: number;
  }> {
    await this.init();
    const dayStart = bjtDayStartSec(nowSec);
    const { results } = await this.db
      .prepare(
        `SELECT slot_t, side, status, requested_usd, filled_shares, filled_usd, fee_usd, winner, pnl_usd
         FROM live_v3_orders
         WHERE mode=? AND slot_t >= ?
         ORDER BY slot_t ASC`,
      )
      .bind(mode, dayStart - 86400)
      .all<{
        slot_t: number;
        side: Direction;
        status: OrderExecutionStatus;
        requested_usd: number;
        filled_shares: number;
        filled_usd: number;
        fee_usd: number;
        winner: Direction | null;
        pnl_usd: number | null;
      }>();

    let dailySpentUsd = 0;
    let dailyRealizedPnlUsd = 0;
    let openExposureUsd = 0;
    let consecutiveLosses = 0;

    for (const r of results) {
      const committed =
        hasFill(r) ||
        r.status === "submitted" ||
        r.status === "resting" ||
        r.status === "unknown" ||
        r.status === "intent";
      if (r.slot_t >= dayStart) {
        if (committed) {
          dailySpentUsd +=
            r.filled_usd > 0 ? r.filled_usd + r.fee_usd : r.requested_usd;
        }
        if (r.pnl_usd !== null && Number.isFinite(r.pnl_usd)) {
          dailyRealizedPnlUsd += r.pnl_usd;
        }
      }
      if (
        committed &&
        r.winner === null &&
        r.slot_t + 360 > nowSec // still open or awaiting official settlement
      ) {
        openExposureUsd +=
          r.filled_usd > 0 ? r.filled_usd + r.fee_usd : r.requested_usd;
      }
      if (hasFill(r) && (r.winner === 1 || r.winner === -1)) {
        if (r.winner === r.side) consecutiveLosses = 0;
        else consecutiveLosses++;
      }
    }

    return {
      dailySpentUsd: Number(dailySpentUsd.toFixed(2)),
      dailyRealizedPnlUsd: Number(dailyRealizedPnlUsd.toFixed(2)),
      openExposureUsd: Number(openExposureUsd.toFixed(2)),
      consecutiveLosses,
    };
  }

  async latencySummary(mode: ExecutionMode): Promise<LatencySummary> {
    await this.init();
    const { results } = await this.db
      .prepare(
        `SELECT latency_json FROM live_v3_orders
         WHERE mode=? AND status NOT IN ('aborted')
         ORDER BY created_at_ms DESC LIMIT 200`,
      )
      .bind(mode)
      .all<{ latency_json: string }>();
    const locals: number[] = [];
    const rtts: number[] = [];
    let zeroRestCompliant = true;
    for (const row of results) {
      try {
        const l = JSON.parse(row.latency_json) as LatencyBreakdownMs;
        if (Number.isFinite(l.localTotalMs)) locals.push(l.localTotalMs);
        if (l.clobRttMs !== null && Number.isFinite(l.clobRttMs))
          rtts.push(l.clobRttMs);
        if (l.hotPathRestCalls > 0) zeroRestCompliant = false;
      } catch {
        // ignore malformed telemetry
      }
    }
    locals.sort((a, b) => a - b);
    rtts.sort((a, b) => a - b);
    return {
      sampleCount: locals.length,
      localP50Ms: percentile(locals, 0.5),
      localP95Ms: percentile(locals, 0.95),
      localP99Ms: percentile(locals, 0.99),
      clobRttP50Ms: percentile(rtts, 0.5),
      zeroRestCompliant,
    };
  }

  async summaryStats(mode: ExecutionMode, sinceSec = 0) {
    await this.init();
    const { results } = await this.db
      .prepare(
        `SELECT status, side, filled_shares, filled_usd, winner, pnl_usd, fee_usd
         FROM live_v3_orders
         WHERE mode=? AND slot_t >= ?`,
      )
      .bind(mode, sinceSec)
      .all<{
        status: OrderExecutionStatus;
        side: Direction;
        filled_shares: number;
        filled_usd: number;
        winner: Direction | null;
        pnl_usd: number | null;
        fee_usd: number;
      }>();
    let filledOrders = 0;
    let settledOrders = 0;
    let wins = 0;
    let losses = 0;
    let realizedPnlUsd = 0;
    let totalFeesUsd = 0;
    for (const r of results) {
      if (hasFill(r)) {
        filledOrders++;
        totalFeesUsd += r.fee_usd;
        if (r.winner === 1 || r.winner === -1) {
          settledOrders++;
          if (r.winner === r.side) wins++;
          else losses++;
        }
        if (r.pnl_usd !== null && Number.isFinite(r.pnl_usd)) {
          realizedPnlUsd += r.pnl_usd;
        }
      }
    }
    return {
      totalOrders: results.length,
      filledOrders,
      settledOrders,
      wins,
      losses,
      winRatePct:
        settledOrders > 0
          ? Number(((wins / settledOrders) * 100).toFixed(2))
          : null,
      realizedPnlUsd: Number(realizedPnlUsd.toFixed(2)),
      totalFeesUsd: Number(totalFeesUsd.toFixed(2)),
    };
  }

  async recordEvent(
    level: EngineEvent["level"],
    kind: string,
    message: string,
    slotT: number | null = null,
    atMs = Date.now(),
  ): Promise<void> {
    await this.init();
    await this.db
      .prepare(
        "INSERT INTO live_v3_events (at_ms, slot_t, level, kind, message) VALUES (?,?,?,?,?)",
      )
      .bind(atMs, slotT, level, kind, message)
      .run();
    // Bounded event log (keep latest 300 entries).
    await this.db
      .prepare(
        "DELETE FROM live_v3_events WHERE id NOT IN (SELECT id FROM live_v3_events ORDER BY id DESC LIMIT 300)",
      )
      .run();
  }

  async listEvents(limit = 40): Promise<EngineEvent[]> {
    await this.init();
    const { results } = await this.db
      .prepare(
        "SELECT id, at_ms AS atMs, slot_t AS slotT, level, kind, message FROM live_v3_events ORDER BY id DESC LIMIT ?",
      )
      .bind(limit)
      .all<EngineEvent>();
    return results;
  }

  async getMeta<T>(key: string): Promise<T | null> {
    await this.init();
    const row = await this.db
      .prepare("SELECT value FROM live_v3_meta WHERE key=?")
      .bind(key)
      .first<{ value: string }>();
    if (!row) return null;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return null;
    }
  }

  async setMeta(key: string, value: unknown): Promise<void> {
    await this.init();
    await this.db
      .prepare(
        `INSERT INTO live_v3_meta (key, value, updated_at_ms) VALUES (?,?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at_ms=excluded.updated_at_ms`,
      )
      .bind(key, JSON.stringify(value), Date.now())
      .run();
  }
}

/**
 * Legacy-compatible daily digest helper consumed by selfhost/vps.mjs PushPlus daily report.
 */
export async function runStatsV3(
  db: D1,
  days: number,
  endSec = Math.floor(Date.now() / 1000),
) {
  const store = new LiveStore(db);
  await store.init();
  const safeDays = [1, 7, 30].includes(days) ? days : 1;
  const fromSec = endSec - safeDays * 86400;
  const { results } = await db
    .prepare(
      `SELECT status, side, step, filled_shares, filled_usd, winner, slot_t, created_at_ms
       FROM live_v3_orders
       WHERE mode='live' AND slot_t >= ? AND slot_t < ?`,
    )
    .bind(fromSec, endSec)
    .all<{
      status: OrderExecutionStatus;
      side: Direction;
      step: number;
      filled_shares: number;
      filled_usd: number;
      winner: Direction | null;
      slot_t: number;
      created_at_ms: number;
    }>();

  let matched = 0,
    unfilled = 0,
    unknown = 0,
    settled = 0,
    won = 0,
    lost = 0;
  const steps = Array.from({ length: 8 }, (_, i) => ({
    step: i + 1,
    attempts: 0,
    matched: 0,
    won: 0,
    lost: 0,
  }));
  for (const r of results) {
    const bucket = steps[clampLadderStep(r.step ?? 1) - 1];
    bucket.attempts++;
    if (hasFill(r)) {
      matched++;
      bucket.matched++;
      if (r.winner === 1 || r.winner === -1) {
        settled++;
        if (r.winner === r.side) {
          won++;
          bucket.won++;
        } else {
          lost++;
          bucket.lost++;
        }
      }
    } else if (isCleanNonFill(r)) {
      unfilled++;
    } else {
      unknown++;
    }
  }
  return {
    days: safeDays,
    from: fromSec,
    to: endSec,
    total: {
      attempts: results.length,
      matched,
      unfilled,
      unknown,
      settled,
      won,
      lost,
    },
    windows: [
      { key: "preopen", attempts: results.length, matched, won, lost },
      { key: "2-30", attempts: 0, matched: 0, won: 0, lost: 0 },
      { key: "30-55", attempts: 0, matched: 0, won: 0, lost: 0 },
      { key: "55-120", attempts: 0, matched: 0, won: 0, lost: 0 },
      { key: "120-180", attempts: 0, matched: 0, won: 0, lost: 0 },
    ],
    steps,
  };
}

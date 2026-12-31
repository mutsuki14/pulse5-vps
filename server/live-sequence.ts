import {
  assumesFill,
  isUncertainReceipt,
  type Sequence,
  type OrderRow,
} from "../shared/live-order";
import type { Direction } from "../shared/pulse";
import type { D1 } from "./db";
import { fetchOfficial } from "./feed";

export const accountDigest = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
export const rowId = (v: unknown): v is string =>
  typeof v === "string" &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v);

// Each automatic attempt carries the step it used, including after a rejected
// order. Its successor therefore depends only on the latest row for that account.
// Both the read and the atomic INSERT use the same transition rule. NULL blocks.
// Never rewrite an unverified receipt as matched. The only result used for
// either kind of receipt is the verified winner of this exact condition.
const outcome = "COALESCE(winner,assumed_winner)";
const resetTime = "COALESCE(reset_at,assumed_reset_at)";
// A run that started with the previous stop-after-eight rule retains it.
const nextStep = `CASE
  WHEN status IN ('aborted','rejected') THEN step
  WHEN ${outcome}=side OR ${resetTime} IS NOT NULL THEN 1
  WHEN ${outcome}=-side AND step<8 THEN step+1
  WHEN ${outcome}=-side AND step=8 AND cycle_after_eight=1 THEN 1
END`;
const latest = `FROM pulse_live_orders
 WHERE owner=? AND account=? ORDER BY t DESC LIMIT 1`;

// Bound in order: revision, current round, requested step, owner, account,
// no-previous-row fallback. Recheck the transition even for a matching revision:
// reconciliation and reset update a row in place.
export const sequenceGuard = `AND COALESCE((
  SELECT CASE WHEN id=? AND t<? AND (${nextStep})=? THEN 1 ELSE 0 END
  ${latest}
),?)=1`;

type Attempt = {
  id: string;
  t: number;
  side: Direction;
  condition_id: string;
  status: OrderRow["status"];
  step: number;
  winner: Direction | null;
  next: number | null;
  reset: number | null;
  cycle_after_eight: number | null;
};

export async function sequenceFor(
  db: D1,
  owner: string,
  account: string,
  now: number,
): Promise<Sequence> {
  const read = () =>
    db
      .prepare(
        `SELECT id,t,side,condition_id,status,step,cycle_after_eight,${outcome} AS winner,${resetTime} AS reset,
    ${nextStep} AS next ${latest}`,
      )
      .bind(owner, account)
      .first<Attempt>();
  let row = await read();
  if (
    row &&
    (row.status === "matched" || isUncertainReceipt(row.status)) &&
    row.winner === null &&
    now >= row.t + 300
  ) {
    const { t, condition_id, id } = row;
    // A market with the right timestamp and a different condition must never
    // settle this order. No fallback to spot, archive prices or model output.
    const result = await fetchOfficial([t], new Map([[t, condition_id]])).catch(
      () => null,
    );
    const winner = result?.get(t)?.side;
    if (winner === 1 || winner === -1) {
      const field = row.status === "matched" ? "winner" : "assumed_winner";
      await db
        .prepare(
          `UPDATE pulse_live_orders SET ${field}=?
        WHERE id=? AND owner=? AND account=? AND t=? AND condition_id=?
          AND status=? AND ${outcome} IS NULL`,
        )
        .bind(winner, id, owner, account, t, condition_id, row.status)
        .run();
    }
    // Another tab may already have committed a result or a later attempt.
    row = await read();
  }
  if (!row) return { status: "ready", step: 1, revision: "" };
  const { step, id: revision, side, winner, t, next } = row;
  const state = {
    step,
    revision,
    t,
    side,
    ...(winner === null ? {} : { winner }),
    ...(row.cycle_after_eight === 1 && winner === -side
      ? { cycled: true }
      : {}),
    ...(assumesFill(row.status, t, now)
      ? { assumed: true, canReconcile: row.reset === null && now >= t + 300 }
      : {}),
  };
  if (next !== null) return { ...state, step: next, status: "ready" };
  if (step === 8 && winner === -side) return { ...state, status: "locked" };
  return { ...state, status: "settling" };
}

// Only an expired ambiguous attempt can be reconciled. Neither action refunds
// the daily spend or frees the owner/slot claim.
export async function updateSequence(
  db: D1,
  owner: string,
  account: string,
  id: string,
  now: number,
  action: "reset" | "matched" | "aborted",
) {
  const reset = action === "reset";
  // Corrections are atomic with respect to the next reservation. A confirmed
  // fill keeps the official result. A non-fill discards only the assumption.
  const update = reset
    ? `reset_at=CASE WHEN status='matched' THEN ? END,
       assumed_reset_at=CASE WHEN status<>'matched' THEN ? END`
    : `status=?,finished=?,winner=${action === "matched" ? "assumed_winner" : "NULL"},assumed_winner=NULL`;
  const guard = reset
    ? `step=8 AND cycle_after_eight IS NULL AND ${outcome}=-side`
    : "status IN ('reserved','submitted','unknown')";
  // A partial fill is a trade. Recheck persisted evidence in the same
  // statement, even if it arrived after the review screen was displayed.
  const noFill =
    action === "aborted" && db.configureGtd?.(false)
      ? `AND NOT EXISTS (SELECT 1 FROM pulse_gtd g
           WHERE g.claim_id=pulse_live_orders.id AND (g.filled>0 OR g.paid>0))`
      : "";
  const result = await db
    .prepare(
      `UPDATE pulse_live_orders SET ${update}
    WHERE id=? AND id=(SELECT id ${latest}) AND t+300<=?
    AND ${resetTime} IS NULL AND ${guard} ${noFill}`,
    )
    .bind(reset ? now : action, now, id, owner, account, now)
    .run();
  return result.meta.changes === 1;
}

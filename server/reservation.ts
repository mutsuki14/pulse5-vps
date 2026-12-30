import type { LocalPlan } from "../shared/background";
import { principalFor } from "../shared/live-order";
import type { D1 } from "./db";
import { accountDigest, rowId } from "./live-sequence";

// This marker cannot be used to reconstruct or submit an order. The run
// record holds the charged total; before/previous are its last durable state.
export type PendingReservation = {
  nonce: string;
  account: string;
  t: number;
  step: number;
  side: 1 | -1;
  cost: number;
  before: number;
  previous?: number;
};

export function validReservation(
  hold: PendingReservation,
  run: { plan: LocalPlan; started: number; spent: number; lastOrder?: number },
) {
  return (
    hold &&
    rowId(hold.nonce) &&
    accountDigest(hold.account) &&
    Number.isSafeInteger(hold.t) &&
    hold.t === run.lastOrder &&
    Number.isSafeInteger(hold.step) &&
    hold.step > 0 &&
    hold.step <= 8 &&
    (hold.side === 1 || hold.side === -1) &&
    Number.isSafeInteger(hold.cost) &&
    hold.cost > principalFor(run.plan, hold.step) &&
    hold.cost <= run.plan.daily &&
    Number.isSafeInteger(hold.before) &&
    hold.before >= 0 &&
    hold.before + hold.cost === run.spent &&
    (hold.previous === undefined
      ? hold.before === 0
      : hold.before > 0 &&
        Number.isSafeInteger(hold.previous) &&
        hold.previous > run.started &&
        hold.previous < hold.t &&
        hold.previous % 300 === 0)
  );
}

// Only this VPS writes this negative ID. Market leases use positive IDs.
// A fresh nonce *before* each precharge distinguishes a missing INSERT from
// a replaced/old SQLite file, including on the first ever order.
const witness = -1701;
export async function witnessReservation(db: D1) {
  const nonce = crypto.randomUUID();
  const { meta } = await db
    .prepare(
      `INSERT INTO pulse_state(id,owner) VALUES(?,?)
       ON CONFLICT(id) DO UPDATE SET owner=excluded.owner`,
    )
    .bind(witness, nonce)
    .run();
  if (meta.changes !== 1) throw Error("预留核验标记写入失败");
  return nonce;
}

export async function readReservation(
  db: D1,
  owner: string,
  account: string,
  started: number,
  hold: PendingReservation,
): Promise<"charged" | "absent" | "review"> {
  if (hold.account !== account) return "review";
  // Never infer absence from the 30-row UI list, today's sum, or a failed
  // read. Check previous cumulative spend across *all* UTC+8 midnights.
  const integrity = await db
    .prepare("PRAGMA integrity_check('pulse_live_orders')")
    .first<{ integrity_check: string }>();
  if (integrity?.integrity_check !== "ok") return "review";
  const snapshot = await db
    .prepare(
      `WITH prior AS (
         SELECT COALESCE(SUM(cost),0) AS spent, MAX(t) AS previous
         FROM pulse_live_orders WHERE owner=? AND account=? AND t>? AND t<?
       )
       SELECT w.owner AS nonce, r.id,r.account,r.cost,r.step,r.side,
         prior.spent,prior.previous,
         EXISTS(SELECT 1 FROM pulse_live_orders WHERE owner=? AND t>?) AS newer,
         EXISTS(SELECT 1 FROM pulse_live_orders WHERE owner<>? AND t=?) AS other
       FROM pulse_state w CROSS JOIN prior
       LEFT JOIN pulse_live_orders r ON r.owner=? AND r.t=?
       WHERE w.id=?`,
    )
    .bind(
      owner,
      account,
      started,
      hold.t,
      owner,
      hold.t,
      owner,
      hold.t,
      owner,
      hold.t,
      witness,
    )
    .first();
  if (
    snapshot?.nonce !== hold.nonce ||
    snapshot.spent !== hold.before ||
    snapshot.previous !== (hold.previous ?? null) ||
    snapshot.newer !== 0 ||
    snapshot.other !== 0
  )
    return "review";
  if (snapshot.id === null) return "absent";
  return rowId(snapshot.id) &&
    snapshot.account === account &&
    snapshot.cost === hold.cost &&
    snapshot.step === hold.step &&
    snapshot.side === hold.side
    ? "charged"
    : "review";
}

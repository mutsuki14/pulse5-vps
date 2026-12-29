import type {
  LiveWallet,
  ReceiptCheck,
  ReceiptResult,
} from "../client/src/lib/liveWallet";
import { walletTag } from "../client/src/lib/livePlan";
import { isUncertainReceipt, type OrderRow } from "../shared/live-order";
import type { D1 } from "./db";
import { accountDigest, rowId } from "./live-sequence";

type Claim = Omit<ReceiptCheck, "orderId"> & {
  id: string;
  status: OrderRow["status"];
  orderId: string | null;
  settled: number | null;
  newer: number;
};

// There is deliberately no HTTP operation for this. Only authenticated,
// read-only exchange evidence can promote a still-ambiguous local receipt.
// A duplicate call can neither submit a trade nor free its slot or budget.
export async function reconcile(
  db: D1,
  owner: string,
  account: string,
  client: LiveWallet,
  t: number,
  acknowledgedId?: string,
): Promise<ReceiptResult | "done"> {
  try {
    if (
      !owner ||
      !accountDigest(account) ||
      !Number.isSafeInteger(t) ||
      t <= 0 ||
      t % 300 ||
      !client.wallet ||
      (await walletTag(client.wallet)) !== account
    )
      return "review";
    const row = await db
      .prepare(
        `SELECT id,t,claimed,side,condition_id AS conditionId,order_id AS orderId,
        price,shares,cost,status,COALESCE(winner,assumed_winner,reset_at,assumed_reset_at) AS settled,
        EXISTS(SELECT 1 FROM pulse_live_orders WHERE owner=? AND account=? AND t>?) AS newer
        FROM pulse_live_orders WHERE owner=? AND account=? AND t=?`,
      )
      .bind(owner, account, t, owner, account, t)
      .first<Claim>();
    if (!row) return "review";
    if (
      acknowledgedId !== undefined &&
      row.orderId !== null &&
      row.orderId !== acknowledgedId
    )
      return "review";
    if (!isUncertainReceipt(row.status)) return "done";
    // The same in-process execute() may have received the exchange ID even
    // though the local finish write failed. Only a still-reserved row may
    // consume this proof, and only after authoritative exchange verification.
    const orderId =
      row.orderId ?? (row.status === "reserved" ? acknowledgedId : undefined);
    // Never join by amount, outcome or time alone. A lost POST or reservation
    // acknowledgment may have no exchange order ID to look up.
    if (
      !rowId(row.id) ||
      !orderId ||
      !/^0x[0-9a-f]{64}$/i.test(orderId) ||
      !/^0x[0-9a-f]{64}$/i.test(row.conditionId) ||
      row.newer ||
      row.settled !== null
    )
      return "review";
    if (!client.verifyReceipt) return "unavailable";
    const { conditionId, side, price, shares, cost, claimed } = row;
    const verdict = await client.verifyReceipt({
      t,
      claimed,
      orderId,
      conditionId,
      side,
      price,
      shares,
      cost,
    });
    if (verdict !== "matched" && verdict !== "unfilled") return verdict;
    // Any progress while the GETs were in flight invalidates this decision.
    // Only update the latest, unsettled, unchanged attempt. The same slot
    // stays consumed and the existing next-step logic handles a non-fill.
    const result = await db
      .prepare(
        `UPDATE pulse_live_orders SET status=?, order_id=?, finished=?
       WHERE owner=? AND account=? AND t=? AND id=? AND status=? AND order_id IS ?
         AND condition_id=? AND side=? AND price=? AND shares=? AND cost=? AND claimed=?
         AND winner IS NULL AND assumed_winner IS NULL AND reset_at IS NULL AND assumed_reset_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM pulse_live_orders WHERE owner=? AND account=? AND t>?)`,
      )
      .bind(
        verdict === "matched" ? "matched" : "rejected",
        orderId,
        Math.floor(Date.now() / 1000),
        owner,
        account,
        t,
        row.id,
        row.status,
        row.orderId,
        conditionId,
        side,
        price,
        shares,
        cost,
        claimed,
        owner,
        account,
        t,
      )
      .run();
    return result.meta.changes === 1 ? verdict : "review";
  } catch {
    return "unavailable";
  }
}

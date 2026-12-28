import type { D1 } from "./db";
import type { Decision } from "../shared/pulse";
import type { ReviewSlot, ReviewVenue } from "../shared/api";

type Stored = { venue: ReviewVenue; body: string };

// Keep earlier slot locks and Coinbase-only decisions readable. The original
// pulse_reviews table has an immutable CHECK limited to the first three venues.
export async function reviewAt(db: D1, t: number, now: number) {
  const row = await db
    .prepare(
      `SELECT venue,body FROM pulse_review_slots WHERE t=?
     UNION ALL SELECT venue,body FROM pulse_reviews WHERE t=?
     UNION ALL SELECT 'coinbase' AS venue,json_extract(body,'$.ai') AS body
     FROM pulse_rounds WHERE t=? AND json_extract(body,'$.ai') IS NOT NULL
     LIMIT 1`,
    )
    .bind(t, t, t)
    .first<Stored>();
  if (!row) return null;
  const decision: Decision = JSON.parse(row.body);
  if (decision.status === "pending" && decision.at + 12 < now)
    decision.status = "timeout";
  return { slot: { t, venue: row.venue }, decision };
}

// All sources and modes compete for the same slot. Only the winning server
// request may contact Google. A timeout/error consumes the slot as before.
export async function claimReview(db: D1, slot: ReviewSlot, pending: Decision) {
  const { t, venue } = slot;
  const body = JSON.stringify(pending);
  const lock = await db
    .prepare(
      `INSERT INTO pulse_review_slots(t,venue,body)
     SELECT ?,?,? WHERE unixepoch()-? BETWEEN 0 AND 54
       AND NOT EXISTS (SELECT 1 FROM pulse_reviews WHERE t=?)
       AND NOT EXISTS (SELECT 1 FROM pulse_rounds WHERE t=? AND json_extract(body,'$.ai') IS NOT NULL)
     ON CONFLICT(t) DO NOTHING`,
    )
    .bind(t, venue, body, t, t, t)
    .run();
  if (lock.meta.changes !== 1) return false;
  if (venue !== "coinbase") return true;
  const primary = await db
    .prepare(
      `UPDATE pulse_rounds SET body=json_set(body,'$.ai',json(?)), changed=unixepoch()
      WHERE t=? AND json_extract(body,'$.ai') IS NULL AND unixepoch()-t BETWEEN 0 AND 54`,
    )
    .bind(body, t)
    .run();
  return primary.meta.changes === 1;
}

export async function finishReview(db: D1, slot: ReviewSlot, result: Decision) {
  const { t, venue } = slot;
  const body = JSON.stringify(result);
  const save = db
    .prepare(
      "UPDATE pulse_review_slots SET body=? WHERE t=? AND venue=? AND json_extract(body,'$.status')='pending'",
    )
    .bind(body, t, venue);
  if (venue !== "coinbase") {
    await save.run();
    return;
  }
  const primary = db
    .prepare(
      "UPDATE pulse_rounds SET body=json_set(body,'$.ai',json(?)),changed=unixepoch() WHERE t=? AND json_extract(body,'$.ai.status')='pending'",
    )
    .bind(body, t);
  await db.batch([save, primary]);
}

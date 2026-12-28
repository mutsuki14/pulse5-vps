import type { ReviewSlot, Venue } from "../../../shared/api";
import type { Board } from "../../../shared/calculations";
import { slot, type Mode } from "../../../shared/pulse";

export const autoReviewKey = "pulse5.autoReview";
const lastAttemptKey = "pulse5.autoReview.lastAttempt";
export type ReviewRequest = ReviewSlot & { mode: Mode };
type Context = {
  board?: Pick<Board, "configured" | "canReview" | "current" | "review">;
  mode: Mode;
  now: number;
  venue?: Venue;
  offline: boolean;
};

// Manual and automatic submissions use the same live opening and server API.
export function reviewCandidate({
  board,
  mode,
  now,
  venue,
  offline,
}: Context): ReviewRequest | null {
  const r = board?.current;
  if (
    offline ||
    !board?.configured ||
    !board.canReview ||
    !r ||
    r.t !== slot(now) ||
    now - r.t >= 55 ||
    r.source !== "live" ||
    !r.picks[mode]?.side ||
    r.ai ||
    board.review?.t === r.t
  )
    return null;
  return { t: r.t, mode, venue: venue ?? "coinbase" };
}

// Remember attempts before sending so errors, refreshes and source changes
// don't start another automatic request. The server is authoritative for races.
export function reserveAutoReview(
  storage: Pick<Storage, "getItem" | "setItem">,
  t: number,
) {
  try {
    if (storage.getItem(autoReviewKey) !== "true") return false;
    const previous = Number(storage.getItem(lastAttemptKey));
    if (!Number.isSafeInteger(previous) || previous >= t) return false;
    storage.setItem(lastAttemptKey, String(t));
    return true;
  } catch {
    return false;
  }
}

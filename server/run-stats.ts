import type { D1 } from "./db";
import { reviewLabel, type ReviewVenue } from "../shared/api";
import { latestEntryEnd, openingEnd } from "../shared/entry-window";
import { isUncertainReceipt, type OrderRow } from "../shared/live-order";
import type { RunCounts, RunStats } from "../shared/run-stats";

const bounds = [2, 30, openingEnd, 90, 120, latestEntryEnd];
const venues = Object.keys(reviewLabel) as ReviewVenue[];
type Attempt = Pick<OrderRow, "t" | "status" | "side" | "venue" | "winner"> & {
  claimed: number;
  step: number;
  account: string;
};
function empty(): RunCounts {
  return {
    attempts: 0,
    matched: 0,
    settled: 0,
    wins: 0,
    pending: 0,
    uncertain: 0,
    unfilled: 0,
  };
}
function count(target: RunCounts, row: Attempt) {
  target.attempts++;
  if (row.status === "matched") {
    target.matched++;
    if (row.winner === -1 || row.winner === 1) {
      target.settled++;
      if (row.winner === row.side) target.wins++;
    } else target.pending++;
  } else if (isUncertainReceipt(row.status)) target.uncertain++;
  else target.unfilled++;
}

// One read-only snapshot across all accounts on this instance. Never query
// upstream APIs or settle from price proxies or assumed_winner. The ledger's
// shares, price and cost are order limits, not actual fills or cash flows.
export async function runStats(
  db: D1,
  days: RunStats["days"],
  end: number,
  owner = "pulse5-selfhost-owner",
): Promise<RunStats> {
  if (
    ![1, 7, 30].includes(days) ||
    !Number.isSafeInteger(end) ||
    end <= 0 ||
    !owner
  )
    throw Error("统计时间范围无效");
  const start = end - days * 86400;
  const stats: RunStats = {
    days,
    start,
    end,
    total: empty(),
    windows: bounds
      .slice(0, -1)
      .map((from, i) => ({ from, until: bounds[i + 1], ...empty() })),
    venues: venues.map((venue) => ({ venue, ...empty() })),
    steps: Array.from({ length: 8 }, (_, i) => ({ step: i + 1, ...empty() })),
    longestLoss: 0,
  };
  // Retain the indexed owner/slot range as well as the precise [start,end)
  // reservation time filter. The database admits only one order per slot.
  const { results } = await db
    .prepare(
      `SELECT t,claimed,account,step,venue,side,status,winner FROM pulse_live_orders
     WHERE owner=? AND account IS NOT NULL AND step BETWEEN 1 AND 8
      AND t>=? AND t<? AND claimed>=? AND claimed<? ORDER BY t`,
    )
    .bind(owner, start - latestEntryEnd, end, start, end)
    .all<Attempt>();
  const losses = new Map<string, number>();
  for (const row of results) {
    const elapsed = row.claimed - row.t;
    const window = stats.windows.find(
      (w) => elapsed >= w.from && elapsed < w.until,
    );
    const venue = stats.venues.find((v) => v.venue === row.venue);
    count(stats.total, row);
    if (window) count(window, row);
    if (venue) count(venue, row);
    count(stats.steps[row.step - 1], row);
    if (row.status === "matched" && row.winner === -row.side) {
      const length = (losses.get(row.account) ?? 0) + 1;
      losses.set(row.account, length);
      stats.longestLoss = Math.max(stats.longestLoss, length);
    } else if (row.status === "matched" || isUncertainReceipt(row.status)) {
      // A missing result breaks a proven streak. A known non-fill is skipped.
      losses.delete(row.account);
    }
  }
  return stats;
}

import { isVenue } from "../shared/api";
import type { LocalPlan, OpeningCheck } from "../shared/background";
import { modes } from "../shared/pulse";

// Separate from both the authorization checkpoint and the trading ledger.
// The engine never uses these diagnostics to decide whether it may place an order.
export type HistoryStore = {
  load(): unknown;
  save(rows: OpeningCheck[]): void;
};

const limit = 72;
function parse(row: OpeningCheck): OpeningCheck[] {
  if (!row || typeof row !== "object") return [];
  const { t, at, checks, source, mode, venue, side, status, reason } = row;
  if (
    !Number.isSafeInteger(t) ||
    t <= 0 ||
    t % 300 ||
    !Number.isSafeInteger(at) ||
    at < t ||
    !Number.isSafeInteger(checks) ||
    checks < 1 ||
    !(source === "auto" || source === "coinbase" || isVenue(source)) ||
    !modes.includes(mode) ||
    !(venue === undefined || venue === "coinbase" || isVenue(venue)) ||
    !(side === undefined || side === 1 || side === -1) ||
    !(status === "skipped" || status === "attempted") ||
    typeof reason !== "string" ||
    reason.length > 120
  )
    return [];
  return [{ t, at, checks, source, mode, venue, side, status, reason }];
}

export class OpeningHistory {
  private rows: OpeningCheck[] = [];
  private current?: OpeningCheck;

  constructor(private store?: HistoryStore) {
    try {
      const data = store?.load();
      if (Array.isArray(data)) this.rows = data.slice(0, limit).flatMap(parse);
    } catch {
      /* A missing or unreadable history can't prevent a restart. */
    }
  }

  list() {
    return this.current
      ? [this.current, ...this.rows].slice(0, limit)
      : this.rows;
  }

  begin(t: number, at: number, { source, mode }: LocalPlan) {
    if (this.current?.t !== t) {
      this.finish();
      this.current = {
        t,
        at,
        source,
        mode,
        checks: 0,
        status: "checking",
        reason: "正在核验开局和上笔结果",
      };
    }
    this.current.checks++;
    this.current.at = at;
    return this.current;
  }

  // Persist once per completed opening, never on the path to submission.
  finish(reason?: string) {
    const entry = this.current;
    if (!entry) return;
    if (entry.status === "checking") {
      entry.status = "skipped";
      if (reason) entry.reason = reason;
    }
    this.rows = [entry, ...this.rows.filter((row) => row.t !== entry.t)].slice(
      0,
      limit,
    );
    this.current = undefined;
    try {
      this.store?.save(this.rows);
    } catch {
      /* Preserve the in-memory history if the disk is unavailable. */
    }
  }
}

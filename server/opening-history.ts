import { isVenue } from "../shared/api";
import type { LocalPlan, OpeningCheck } from "../shared/background";
import { modes } from "../shared/pulse";
import type { LiveMarket } from "../shared/live-market";
import { openingEnd } from "../shared/entry-window";
import { parseSpeed } from "./opening-speed";

// Separate from both the authorization checkpoint and the trading ledger.
// The engine never uses these diagnostics to decide whether it may place an order.
export type HistoryStore = {
  load(): unknown;
  save(rows: OpeningCheck[]): void;
};

const limit = 72;
const eventLimit = 36;
function parse(row: OpeningCheck): OpeningCheck[] {
  if (!row || typeof row !== "object") return [];
  const { t, at, checks, source, mode, venue, side, status, reason } = row;
  if (
    !Number.isSafeInteger(t) ||
    t <= 0 ||
    t % 300 ||
    !Number.isSafeInteger(at) ||
    at < t - 10 ||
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
  const item: OpeningCheck = {
    t,
    at,
    checks,
    source,
    mode,
    venue,
    side,
    status,
    reason,
  };
  const timestamp = (n: unknown): n is number =>
    typeof n === "number" && Number.isFinite(n) && n >= t - 10 && n < t + 86400;
  for (const k of [
    "firstInRange",
    "lastInRange",
    "claimedAt",
    "sentAt",
  ] as const)
    if (timestamp(row[k])) item[k] = row[k];
  if (
    typeof row.maxDepth === "number" &&
    Number.isFinite(row.maxDepth) &&
    row.maxDepth >= 0
  )
    item.maxDepth = row.maxDepth;
  if (typeof row.technical === "boolean") item.technical = row.technical;
  if (row.speed) item.speed = parseSpeed(row.speed, t);
  if (Array.isArray(row.timeline))
    item.timeline = row.timeline.slice(0, eventLimit).flatMap((e) =>
      e && timestamp(e.at) && typeof e.text === "string" && e.text.length <= 120
        ? [
            {
              at: e.at,
              text: e.text,
              ...(Number.isSafeInteger(e.ms) && e.ms! >= 0 ? { ms: e.ms } : {}),
            },
          ]
        : [],
    );
  return [item];
}

export class OpeningHistory {
  private rows: OpeningCheck[] = [];
  private current?: OpeningCheck;
  private lastPrice?: string;
  private lastBookAt?: number;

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

  get activeSlot() {
    return this.current?.t;
  }

  // A last poll can straddle the close after many valid, unbuyable books.
  // Keep the actual condition as the main reason, but never infer that a
  // prolonged data gap or an interruption after a viable check was harmless.
  cutoffReason(t: number, cutoff: number) {
    const row = this.current;
    if (
      !row ||
      row.t !== t ||
      !row.side ||
      !row.speed ||
      row.status !== "checking" ||
      !this.lastBookAt ||
      cutoff - this.lastBookAt > 10 ||
      row.speed.enoughAt
    )
      return;
    if (row.firstInRange !== undefined)
      return "窗口内价格曾达标，但限价内卖盘深度不足";
    return "窗口内未观察到符合价格条件的有效卖盘";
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
      this.lastPrice = undefined;
      this.lastBookAt = undefined;
      this.event(t, "开始核验开局和账本");
    }
    this.current.checks++;
    this.current.at = at;
    return this.current;
  }

  event(t: number, text: string, ms?: number) {
    const row = this.current;
    if (!row || row.t !== t) return;
    const events = (row.timeline ??= []);
    text = text.slice(0, 120);
    if (events.at(-1)?.text === text) return;
    if (events.length >= eventLimit) events.splice(6, 1);
    events.push({
      at: Date.now() / 1000,
      text,
      ...(ms === undefined ? {} : { ms: Math.max(0, Math.round(ms)) }),
    });
  }

  claimed(t: number) {
    if (this.current?.t !== t) return;
    this.current.claimedAt = Date.now() / 1000;
    this.event(t, "已确认账本预留");
  }

  dispatched(t: number) {
    if (this.current?.t !== t) return;
    this.current.sentAt = Date.now() / 1000;
    this.event(t, "已发起订单请求");
  }

  quote(
    t: number,
    book: LiveMarket,
    plan: LocalPlan,
    side: 1 | -1,
    ms: number,
  ) {
    const row = this.current;
    if (!row || row.t !== t || book.t !== t) return;
    const now = Date.now() / 1000;
    if (now >= t + (plan.late?.until ?? openingEnd)) return;
    this.lastBookAt = now;
    const asks = (side === 1 ? book.up : book.down).asks;
    const step = Math.round(Number(book.tick) * 10000);
    const cap = (Math.floor(plan.limit / step) * step) / 10000;
    const low =
      plan.late && Math.max(now, book.now) >= t + openingEnd
        ? plan.late.min / 10000
        : 0;
    const ask = asks[0]?.price;
    const depth = asks.reduce(
      (v, l) => (l.price <= cap ? v + l.price * l.size : v),
      0,
    );
    if (Number.isFinite(depth))
      row.maxDepth = Math.max(row.maxDepth ?? 0, Math.floor(depth * 100) / 100);
    const valid = ask > 0 && ask <= cap && ask >= low;
    if (valid) {
      row.firstInRange ??= now;
      row.lastInRange = now;
    }
    const text = ask
      ? "最低卖价 " +
        Math.round(ask * 10000) / 100 +
        "¢" +
        (valid ? "，在价格范围内" : "，不在价格范围内")
      : "当前无卖盘";
    if (text !== this.lastPrice) this.event(t, text, ms);
    this.lastPrice = text;
  }

  // Persist once per completed opening, never on the path to submission.
  finish(reason?: string, technical?: boolean) {
    const entry = this.current;
    if (!entry) return;
    if (entry.status === "checking") {
      entry.status = "skipped";
      if (reason) entry.reason = reason;
    }
    if (technical !== undefined) entry.technical = technical;
    this.event(entry.t, entry.reason);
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

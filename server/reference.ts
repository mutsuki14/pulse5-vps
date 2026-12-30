import { refreshingPreview } from "../shared/preview";
import { openingEnd } from "../shared/entry-window";
import type { D1 } from "./db";
import { type Bar, type Round, slot, seconds } from "../shared/pulse";
import { freshQuote, type Reference, type Venue } from "../shared/api";
import { fetchReferenceBars, fetchReferenceQuote } from "./feed";
import { derive } from "./derive";

// pulse_state id 1 is reserved for Coinbase. The other keys are short-lived
// per-venue snapshots. Neither the archive nor pulse_rounds is consulted here.
const snapshotId: Record<Venue, number> = { kraken: 2, bitstamp: 3, gate: 4 };
type Snapshot = { bars: Bar[]; rounds: Round[] };
type Cached = Snapshot & { refreshed: number };
type Sample = Reference & { missingOpening?: true };
const minute = (t: number) => Math.floor(t / 60) * 60;

async function cached(db: D1, venue: Venue): Promise<Cached> {
  const row = await db
    .prepare("SELECT refreshed,bars FROM pulse_state WHERE id=?")
    .bind(snapshotId[venue])
    .first<{ refreshed: number; bars: string }>();
  if (!row) return { refreshed: 0, bars: [], rounds: [] };
  return { ...JSON.parse(row.bars), refreshed: row.refreshed };
}

export function referenceWindow(
  bars: Bar[],
  saved: Round[],
  now: number,
): Snapshot {
  const t = slot(now);
  // Require the next minute to have appeared before treating a candle as
  // closed. Never extend a stale or gapped series with data from the cache.
  if (bars.at(-1)?.t !== minute(now)) throw Error("Stale reference candles");
  const earliest = Math.ceil((bars[0].t + 61 * 60) / 300) * 300;
  // A frozen previous opening already contains its incoming streak. Revisit
  // that slot for its review and proxy, then derive the current one. On cold
  // starts or gaps the entire chain is still needed to reconstruct the streak.
  const from = saved.some((r) => r.t === t - 300)
    ? Math.max(earliest, t - 300)
    : earliest;
  // A zero-volume placeholder has no actual opening trade yet.
  const usable = bars.filter((b) => b.v > 0 && b.t >= from - 61 * 60);
  const delta = derive(usable, saved, now, from);
  const byTime = new Map(
    [...saved, ...delta.added, ...delta.changed].map((r) => [r.t, r]),
  );
  const rounds = [...byTime.values()].filter((r) => r.t >= t - 300 && r.t <= t);
  return { bars, rounds };
}

function logUnavailable(venue: Venue, kind: string, error: unknown) {
  const reason =
    error instanceof Error
      ? (error.message.match(/Public feed HTTP [0-9]{3}/)?.[0] ?? error.name)
      : "unavailable";
  console.warn("Reference feed unavailable", venue, kind, reason);
}

async function snapshot(db: D1, venue: Venue, now: number, prior?: Cached) {
  const old = prior ?? (await cached(db, venue));
  const t = slot(now);
  const round = old.rounds.find((r) => r.t === t);
  const due =
    refreshingPreview(now) ||
    (now >= t + 2 && !round) ||
    (now >= t + 62 && !round?.review) ||
    !round?.open;
  if (
    minute(old.refreshed) === minute(now) &&
    now - old.refreshed < (due ? 3 : 18)
  )
    return old;
  const bars = await fetchReferenceBars(venue).catch((error) => {
    logUnavailable(venue, "bars", error);
    return [];
  });
  if (bars.length < 62 || bars.at(-1)?.t !== minute(now)) {
    if (bars.length)
      console.warn(
        "Reference candles incomplete",
        venue,
        bars.length,
        bars.at(-1)?.t,
      );
    return old;
  }
  const win = referenceWindow(bars, old.rounds, now);
  // Compare-and-set: concurrent requests must return the same frozen opening.
  const write = await db
    .prepare(
      `INSERT INTO pulse_state(id,refreshed,ok,last_bar,bars)
    VALUES(?,?,1,?,?) ON CONFLICT(id) DO UPDATE SET refreshed=excluded.refreshed,
    last_bar=excluded.last_bar,bars=excluded.bars
    WHERE pulse_state.refreshed=? AND pulse_state.refreshed<excluded.refreshed`,
    )
    .bind(
      snapshotId[venue],
      now,
      minute(now),
      JSON.stringify(win),
      old.refreshed,
    )
    .run();
  return write.meta.changes ? { ...win, refreshed: now } : cached(db, venue);
}

async function sample(
  db: D1,
  venue: Venue,
  executionSlot?: number,
): Promise<Sample> {
  const at = seconds();
  let prior: Cached | undefined;
  if (executionSlot !== undefined && at >= executionSlot + openingEnd) {
    // A new round first derived at +55..59 would still be labelled "live".
    // In an extended order window only refresh pre-existing openings. Check
    // each fallback separately in case a slow earlier source crossed +55.
    prior = await cached(db, venue);
    if (
      slot(at) !== executionSlot ||
      !prior.rounds.some((r) => r.t === executionSlot && r.source === "live")
    )
      return {
        venue,
        missingOpening: true,
        now: at,
        bars: [],
        quote: null,
        current: null,
        ready: false,
      };
  }
  const [data, quote] = await Promise.all([
    snapshot(db, venue, at, prior),
    fetchReferenceQuote(venue).catch((error) => {
      logUnavailable(venue, "quote", error);
      return null;
    }),
  ]);
  const now = seconds(),
    current = data.rounds.find((r) => r.t === slot(now)) ?? null;
  const ready =
    freshQuote(quote, now) &&
    data.bars.at(-1)?.t === minute(now) &&
    now - data.refreshed <= 35 &&
    !!current;
  return {
    venue,
    quote: quote && quote.t <= now + 5 ? quote : null,
    now,
    bars: data.bars,
    current: ready ? current : null,
    ready,
  };
}

export async function reference(
  db: D1,
  choice: Venue | "auto",
  executionSlot?: number,
): Promise<Sample> {
  if (choice !== "auto") return sample(db, choice, executionSlot);
  // Prefer the two USD markets before falling back to BTC/USDT. Always
  // return a single venue's entire snapshot, even when only a chart is usable.
  let best = await sample(db, "kraken", executionSlot);
  for (const venue of ["bitstamp", "gate"] as const) {
    if (best.ready) break;
    const next = await sample(db, venue, executionSlot);
    if (next.ready || (next.bars.at(-1)?.t ?? 0) > (best.bars.at(-1)?.t ?? 0))
      best = next;
  }
  return best;
}

// A review must be based on the same persisted opening the dashboard sampled.
// Never create a new candidate or fail over to another venue during a review.
export async function reviewReference(
  db: D1,
  venue: Venue,
  t: number,
): Promise<Round | null> {
  const data = await cached(db, venue);
  const round = data.rounds.find((r) => r.t === t);
  if (!round || round.source !== "live" || data.bars.at(-1)?.t !== t)
    return null;
  const quote = await fetchReferenceQuote(venue).catch(() => null);
  const now = seconds();
  if (
    !freshQuote(quote, now) ||
    now - data.refreshed > 35 ||
    now < t ||
    now - t >= 55
  )
    return null;
  return round;
}

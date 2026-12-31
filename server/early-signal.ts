import {
  isVenue,
  type ReviewVenue,
  type Source,
  type Venue,
} from "../shared/api";
import { opening, priorStateForOutcome } from "../shared/engine";
import { modes, type Mode, type Round, type Signal } from "../shared/pulse";
import type { D1 } from "./db";
import { fetchBars, fetchReferenceBars } from "./feed";

// The comparison never creates a Round, takes a collection lease, pins an
// automatic fallback or calls the order path. In auto, compare Coinbase only
// if the standard opening also uses Coinbase.
export type EarlySignal = { venue: ReviewVenue; side: Signal; at: number };

// Same isolated per-venue snapshots as reference.ts, never pulse_rounds.
const slotId: Record<Venue, number> = { kraken: 2, bitstamp: 3, gate: 4 };

async function previous(db: D1, venue: ReviewVenue, t: number) {
  let prev: Round;
  if (venue === "coinbase") {
    const row = await db
      .prepare("SELECT body FROM pulse_rounds WHERE t=?")
      .bind(t - 300)
      .first<{ body: string }>();
    if (!row) return null;
    prev = JSON.parse(row.body);
  } else {
    const row = await db
      .prepare("SELECT bars FROM pulse_state WHERE id=?")
      .bind(slotId[venue])
      .first<{ bars: string }>();
    if (!row) return null;
    const saved: Round[] = JSON.parse(row.bars).rounds;
    const prior = saved.filter((r) => r.t === t - 300);
    if (prior.length !== 1) return null;
    prev = prior[0];
  }
  // An ambiguous prior must not be counted as a zero-loss streak.
  if (
    !prev ||
    prev.t !== t - 300 ||
    (prev.source !== "live" && prev.source !== "backfill") ||
    prev.proxy !== null ||
    prev.end !== null ||
    !Number.isFinite(prev.anchor) ||
    prev.anchor <= 0 ||
    !modes.every((mode) => {
      const pick = prev.picks?.[mode];
      return (
        pick &&
        [1, -1, 0].includes(pick.side) &&
        Number.isSafeInteger(pick.prior) &&
        pick.prior >= 0
      );
    })
  )
    return null;
  return {
    anchor: prev.anchor,
    officialSide:
      prev.official?.side === 1 || prev.official?.side === -1
        ? prev.official.side
        : null,
    up: priorStateForOutcome(prev, 1),
    down: priorStateForOutcome(prev, -1),
  };
}

export function createEarlySignal(
  db: D1,
  source: Source,
  mode: Mode,
  t: number,
) {
  const venue = source === "auto" ? "coinbase" : source;
  const start = t * 1000;
  // Keep more than one 180 ms public-feed start interval clear before +2.
  const deadline = start + 1800;
  const controller = new AbortController();
  const { signal } = controller;
  let prior: ReturnType<typeof previous> | undefined;
  let active: Promise<EarlySignal | null> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const allowed = () =>
    !signal.aborted && Date.now() >= start && Date.now() < deadline;
  const close = () => {
    clearTimeout(retry);
    controller.abort();
  };
  async function prepare() {
    if (
      signal.aborted ||
      !Number.isSafeInteger(t) ||
      t <= 0 ||
      t % 300 ||
      Date.now() < start - 60000 ||
      Date.now() >= deadline ||
      !modes.includes(mode) ||
      !(venue === "coinbase" || isVenue(venue))
    )
      return;
    prior ??= previous(db, venue, t).catch(() => null);
    await prior;
  }

  async function compare(): Promise<EarlySignal | null> {
    await prepare();
    const branches = await prior;
    if (!branches || !allowed()) return null;
    const read = () =>
      venue === "coinbase"
        ? fetchBars(t - 61 * 60, t + 60, "recent", deadline, signal)
        : fetchReferenceBars(venue, deadline, signal);
    let bars = await read();
    // A response at the boundary can still be from the previous minute.
    // Retry publication lag once, never a refusal, timeout or transport error.
    // Gate's parser also drops the prior minute while its closed flag is
    // still false, leaving t-120 as the last minute on the first response.
    const tail = bars.at(-1)?.t;
    const lagging = tail === t - 60 || (venue === "gate" && tail === t - 120);
    if (allowed() && lagging && Date.now() < start + 1100) {
      await new Promise<void>((resolve) => {
        retry = setTimeout(resolve, Math.max(0, start + 650 - Date.now()));
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      if (!allowed()) return null;
      bars = await read();
    }
    // Insist on a minute rollover from this same exchange. The current
    // minute proves publication only. Its prices never enter the formula.
    if (!allowed() || bars.at(-1)?.t !== t) return null;
    const closed = bars.slice(-62, -1);
    if (
      closed.length !== 61 ||
      (venue !== "coinbase" && closed.some((b) => !(b.v > 0)))
    )
      return null;
    const last = closed[60];
    const end = (last.o + last.h + last.l + last.c) / 4;
    const outcome = branches.officialSide ?? (end >= branches.anchor ? 1 : -1);
    const branch = outcome === 1 ? branches.up : branches.down;
    const candidate = opening(t, closed, branch.prior, branch.context);
    if (!candidate || !allowed()) return null;
    return { venue, side: candidate.picks[mode].side, at: Date.now() / 1000 };
  }

  function sample(): Promise<EarlySignal | null> {
    if (!allowed()) return Promise.resolve(null);
    if (active) return active;
    const timeout = setTimeout(close, deadline - Date.now());
    const stopped = new Promise<null>((resolve) => {
      signal.addEventListener("abort", () => resolve(null), { once: true });
    });
    active = Promise.race([compare().catch(() => null), stopped]).finally(
      () => {
        clearTimeout(timeout);
      },
    );
    return active;
  }
  return { prepare, sample, close };
}

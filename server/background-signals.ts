import {
  freshQuote,
  isVenue,
  type Source,
  type ReviewVenue,
} from "../shared/api";
import { modes, seconds, slot, type Mode, type Round } from "../shared/pulse";
import {
  preferredReference,
  usableReference,
  type Pin,
} from "../shared/selection";
import { signalError } from "../shared/live-order";
import type { D1 } from "./db";
import { fetchQuote } from "./feed";
import { reference } from "./reference";

// An auto-selected fallback stays fixed for this five-minute slot, even when
// Coinbase recovers or the selected fallback later becomes unavailable.
const pins = new WeakMap<D1, Pin>();

function inWindow(t: number, now: number) {
  return now >= t + 2 && now < t + 55;
}

async function primary(db: D1, t: number) {
  // Use the same collection lease and immutable openings as /api/state, without
  // loading the history view, starting an AI review or needing a browser cookie.
  const { sync } = await import("./worker");
  const [state, quote] = await Promise.all([
    sync(db, { waitUntil() {} }),
    fetchQuote(),
  ]);
  const now = seconds();
  if (
    !state.ok ||
    !state.stored ||
    now - state.last_bar >= 135 ||
    now - state.refreshed >= 70 ||
    state.refreshed > now + 5 ||
    !freshQuote(quote, now)
  )
    return null;
  const saved = await db
    .prepare("SELECT body FROM pulse_rounds WHERE t=?")
    .bind(t)
    .first<{ body: string }>();
  return { round: saved ? (JSON.parse(saved.body) as Round) : null };
}

async function readPrimary(db: D1, t: number) {
  // A cold Coinbase backfill can take longer than the opening window. Let the
  // shared collection finish under its lease while auto mode tries a backup.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      primary(db, t).catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 5500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function backgroundSignal(
  db: D1,
  source: Source,
  mode: Mode,
  now: number,
): Promise<{ venue: ReviewVenue; round: Round } | null> {
  const t = slot(now);
  if (
    !Number.isSafeInteger(now) ||
    !inWindow(t, now) ||
    !inWindow(t, seconds()) ||
    !modes.includes(mode) ||
    !(source === "coinbase" || source === "auto" || isVenue(source))
  )
    return null;
  const pin = pins.get(db) ?? null;
  let requested = preferredReference(source, pin, now, false);
  let round: Round | null = null;
  let venue: ReviewVenue = "coinbase";
  if (!requested) {
    const data = await readPrimary(db, t);
    const at = seconds();
    if (!inWindow(t, at)) return null;
    round = data?.round ?? null;
    // A zero side means the selected strategy abstains. Do not shop for a
    // different signal. Give a healthy primary until second 15 to open.
    requested = preferredReference(
      source,
      pins.get(db) ?? null,
      at,
      !data || (!round && at - t >= 15),
    );
  }
  if (requested) {
    const sample = await reference(db, requested).catch(() => undefined);
    const at = seconds();
    if (!inWindow(t, at) || !sample || !usableReference(sample, at))
      return null;
    venue = sample.venue;
    round = sample.current;
    if (source === "auto") {
      const existing = pins.get(db);
      if (existing?.t === t && existing.venue !== venue) return null;
      pins.set(db, { t, venue });
    }
  }
  if (!round || round.t !== t || signalError(round, mode, seconds(), false))
    return null;
  const side = round.picks[mode].side;
  return side === 1 || side === -1 ? { venue, round } : null;
}

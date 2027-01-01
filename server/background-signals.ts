import {
  freshQuote,
  isVenue,
  type Source,
  type ReviewVenue,
} from "../shared/api";
import {
  modes,
  seconds,
  slot,
  type Mode,
  type Round,
  type StreakMeta,
  type StreakSource,
} from "../shared/pulse";
import { mergeDualStreak, reEvaluateOpeningPick } from "../shared/engine";
import {
  preferredReference,
  usableReference,
  type Pin,
} from "../shared/selection";
import { signalError } from "../shared/live-order";
import { openingEnd, latestEntryEnd } from "../shared/entry-window";
import type { D1 } from "./db";
import { fetchQuote } from "./feed";
import { reference } from "./reference";

// An auto-selected fallback stays fixed for this five-minute slot, even when
// Coinbase recovers or the selected fallback later becomes unavailable.
const pins = new WeakMap<D1, Pin>();

function inWindow(t: number, now: number, until: number) {
  return now >= t + 2 && now < t + until;
}

async function primary(db: D1, t: number) {
  // Use the same collection lease and immutable openings as /api/state, without
  // loading the history view, starting an AI review or needing a browser cookie.
  const { sync } = await import("./worker");
  // Never create a new Coinbase opening while checking a late price.
  // In particular +55..59 would otherwise qualify as live during collection.
  if (seconds() >= t + openingEnd) {
    const prior = await db
      .prepare(
        "SELECT 1 FROM pulse_rounds WHERE t=? AND json_extract(body,'$.source')='live'",
      )
      .bind(t)
      .first();
    if (!prior) return { round: null, stale: true };
  }
  const [state, quote] = await Promise.all([
    sync(db, { waitUntil() {} }, false, undefined, true),
    fetchQuote(),
  ]);
  const now = seconds();
  if (!state.ok || !state.stored) return null;
  if (
    now - state.last_bar >= 135 ||
    now - state.refreshed >= 70 ||
    state.refreshed > now + 5 ||
    !freshQuote(quote, now)
  )
    return { round: null, stale: true };
  const saved = await db
    .prepare("SELECT body FROM pulse_rounds WHERE t=?")
    .bind(t)
    .first<{ body: string }>();
  return {
    round: saved ? (JSON.parse(saved.body) as Round) : null,
    stale: false,
  };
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

type SignalReason = "unavailable" | "pending" | "abstain" | "stale";

export type StreakOverridePolicy = {
  source: StreakSource;
  execMeta: StreakMeta;
};

export async function backgroundSignal(
  db: D1,
  source: Source,
  mode: Mode,
  now: number,
  report?: (reason: SignalReason, venue?: ReviewVenue) => void,
  until: number = openingEnd,
  streakPolicy?: StreakOverridePolicy | null,
): Promise<{ venue: ReviewVenue; round: Round } | null> {
  const reject = (reason: SignalReason, venue?: ReviewVenue) => {
    report?.(reason, venue);
    return null;
  };
  const t = slot(now);
  if (
    !Number.isSafeInteger(now) ||
    !Number.isSafeInteger(until) ||
    until < openingEnd ||
    until > latestEntryEnd ||
    !inWindow(t, now, until) ||
    !inWindow(t, seconds(), until) ||
    !modes.includes(mode) ||
    !(source === "coinbase" || source === "auto" || isVenue(source))
  )
    return reject("stale");
  const pin = pins.get(db) ?? null;
  let requested = preferredReference(source, pin, now, false);
  let round: Round | null = null;
  let venue: ReviewVenue = "coinbase";
  if (!requested) {
    const data = await readPrimary(db, t);
    const at = seconds();
    if (!inWindow(t, at, until)) return reject("stale", venue);
    round = data?.round ?? null;
    // A zero side means the selected strategy abstains. Do not shop for a
    // different signal. Give a healthy primary until second 15 to open.
    requested = preferredReference(
      source,
      pins.get(db) ?? null,
      at,
      !data || data.stale || (!round && at - t >= 15),
    );
    if (!requested && !data) return reject("unavailable", venue);
    if (!requested && data?.stale) return reject("stale", venue);
  }
  if (requested) {
    const sample = await reference(db, requested, t).catch(() => undefined);
    const at = seconds();
    const selected = isVenue(requested) ? requested : undefined;
    if (!inWindow(t, at, until)) return reject("stale", selected);
    if (sample?.missingOpening) return reject("stale", selected);
    if (!sample || !sample.quote || !sample.bars.length)
      return reject("unavailable", selected);
    if (!usableReference(sample, at)) return reject("stale", sample.venue);
    venue = sample.venue;
    round = sample.current;
    if (source === "auto") {
      const existing = pins.get(db);
      if (existing?.t === t && existing.venue !== venue)
        return reject("stale", existing.venue);
      pins.set(db, { t, venue });
    }
  }
  if (!round) return reject("pending", venue);
  const at = seconds();
  if (!inWindow(t, at, until) || round.t !== t || round.source !== "live")
    return reject("stale", venue);
  if (streakPolicy && streakPolicy.source !== "spot") {
    const effectiveMeta =
      streakPolicy.source === "dual"
        ? mergeDualStreak(round.streakMeta?.[mode], streakPolicy.execMeta)
        : streakPolicy.execMeta;
    round = reEvaluateOpeningPick(round, mode, effectiveMeta);
  }
  const side = round.picks[mode]?.side;
  if (side === 0) return reject("abstain", venue);
  if (signalError(round, mode, at, false, until) || (side !== 1 && side !== -1))
    return reject("stale", venue);
  return { venue, round };
}

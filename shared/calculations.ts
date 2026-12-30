import { slot, type Round, type Mode } from "./pulse";
import { summarize, verdict, type Basis, type Track } from "./metrics";

export type Scope = "day" | "week" | "month" | "live" | "archive" | "all";
export interface BoardState {
  review?: import("./api").ReviewSlot | null;
  now: number;
  stored: boolean;
  feedOk: boolean;
  fetching: boolean;
  configured: boolean;
  canReview: boolean;
  lastBar: number;
}

// Both arrays are chronological and all archived rounds precede D1 records.
function since(archive: Round[], live: Round[], start: number): Round[] {
  const inArchive = archive.at(-1)!.t >= start;
  const rows = inArchive ? archive : live;
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (rows[mid].t < start) lo = mid + 1;
    else hi = mid;
  }
  return inArchive ? archive.slice(lo).concat(live) : live.slice(lo);
}

export function calculateStats(
  archive: Round[],
  live: Round[],
  now: number,
  mode: Mode,
  scope: Scope,
  basis: Basis,
) {
  const range =
    scope === "archive"
      ? archive
      : scope === "live"
        ? live.filter((r) => r.source === "live")
        : scope === "all"
          ? archive.concat(live)
          : since(
              archive,
              live,
              now - { day: 1, week: 7, month: 30 }[scope] * 86400,
            );
  let archived = 0;
  let backfill = 0;
  for (const r of range) {
    if (r.source === "archive") archived++;
    if (r.source === "backfill") backfill++;
  }
  return {
    original: summarize(range, mode, "original", basis),
    ai: summarize(range, mode, "ai", basis),
    from: range[0]?.t,
    to: range.at(-1)?.t,
    count: range.length,
    archived,
    backfill,
  };
}

// The downloaded replay is immutable for the lifetime of its promise. Check
// it once, keeping only a flag alongside the original rows (no copy or cache).
export function prepareArchive(rows: Round[]) {
  return { rows, hasAi: rows.some((r) => !!r.ai) } as const;
}

export function calculateBoard(
  replay: Round[] | ReturnType<typeof prepareArchive>,
  live: Round[],
  mode: Mode,
  state: BoardState,
) {
  // Plain arrays may change between calls, so always inspect those as before.
  const archive = Array.isArray(replay) ? replay : replay.rows;
  const skipAiArchive = !Array.isArray(replay) && !replay.hasAi;
  const recent = since(archive, live, state.now - 7 * 86400);
  const end = live.at(-1) ?? archive.at(-1)!;
  const tail =
    live.length >= 350
      ? live.slice(-350)
      : archive.slice(live.length - 350).concat(live);
  const latest = tail
    .filter(
      (r) =>
        r.source === "live" &&
        (r.picks[mode].side !== 0 || r.ai?.status === "support"),
    )
    .slice(-24);

  const length = archive.length + live.length;
  const row = (i: number) =>
    i < archive.length ? archive[i] : live[i - archive.length];
  const records: Round[] = [];
  for (let i = length - 1; i >= 0 && records.length < 10; i--) {
    const r = row(i);
    if (r.picks[mode].side !== 0) records.push(r);
  }

  // Only the current streak and warnings for the displayed alerts are needed.
  // A settled hit preceding those alerts resets every earlier streak.
  function streak(track: Track) {
    const start = latest[0]?.t ?? Infinity;
    const settled: Round[] = [];
    const lower = track === "ai" && skipAiArchive ? archive.length : 0;
    for (let i = length - 1; i >= lower; i--) {
      const r = row(i);
      const result = verdict(r, mode, track);
      if (result !== "hit" && result !== "miss") continue;
      settled.push(r);
      if (r.t < start && result === "hit") break;
    }
    return summarize(settled.reverse(), mode, track);
  }
  const alarm = streak("original");
  const aiAlarm = streak("ai");
  return {
    ...state,
    current: end.t === slot(state.now) ? end : null,
    original: summarize(recent, mode),
    ai: summarize(recent, mode, "ai"),
    run: alarm.run,
    aiRun: aiAlarm.run,
    records,
    all: tail.slice(-10).reverse(),
    alerts: latest.map((r) => ({
      t: r.t,
      d: r.picks[mode].side,
      at: r.ai?.status === "support" ? r.ai.at : null,
      alarm: alarm.warnings.includes(r.t),
      aiAlarm: aiAlarm.warnings.includes(r.t),
    })),
    archiveEnd: archive.at(-1)!.t + 300,
  };
}

export type Board = ReturnType<typeof calculateBoard>;

import type { Mode, Round, Signal } from "./pulse";
export type Track = "original" | "ai";
export type Basis = "official" | "proxy";
export type Outcome = "hit" | "miss" | "wait" | "pending";
export function signal(r: Round, m: Mode, track: Track): Signal {
  return track === "ai" && r.ai?.status !== "support" ? 0 : r.picks[m].side;
}
export function verdict(
  r: Round,
  m: Mode,
  track: Track = "original",
  basis: Basis = "official",
): Outcome {
  const d = signal(r, m, track);
  if (!d) return "wait";
  const y = basis === "official" ? r.official?.side : r.proxy;
  return !y ? "pending" : d === y ? "hit" : "miss";
}
// 输入按开局秒升序，观望、未结算和过滤掉的行既不清零也不延长连错。
export function summarize(
  rows: Round[],
  mode: Mode,
  track: Track = "original",
  basis: Basis = "official",
) {
  let hit = 0,
    miss = 0,
    pending = 0,
    run = 0,
    maximum = 0,
    doubles = 0,
    triples = 0,
    quadruples = 0,
    quintuples = 0,
    afterTwo = 0,
    eligible = 0,
    brierSum = 0,
    brierN = 0;
  const sequence: boolean[] = [];
  const warnings: number[] = [];
  for (const r of rows) {
    const result = verdict(r, mode, track, basis);
    if (result === "wait") continue;
    if (result === "pending") {
      pending++;
      continue;
    }
    if (run === 2) {
      eligible++;
      if (result === "miss") afterTwo++;
    }
    // Legacy scores are uncalibrated, even when they fall inside [0, 1].
    const prob = r.prob;
    if (typeof prob === "number" && prob >= 0 && prob <= 1) {
      const y = result === "hit" ? 1 : 0;
      brierSum += (y - prob) * (y - prob);
      brierN++;
    }
    if (result === "hit") {
      hit++;
      run = 0;
    } else {
      miss++;
      run++;
      if (run === 2) doubles++;
      if (run === 3) triples++;
      if (run === 4) quadruples++;
      if (run === 5) quintuples++;
      if (run >= 2) warnings.push(r.t);
    }
    maximum = Math.max(maximum, run);
    sequence.push(result === "hit");
  }
  return {
    hit,
    miss,
    n: hit + miss,
    pending,
    run,
    maximum,
    doubles,
    triples,
    quadruples,
    quintuples,
    afterTwo,
    eligible,
    brier: brierN > 0 ? brierSum / brierN : null,
    sequence: sequence.slice(-20),
    warnings: warnings.slice(-10),
  };
}
export type Summary = ReturnType<typeof summarize>;
export type Filter = "all" | "signal" | Outcome;
export function listRows(
  rows: Round[],
  mode: Mode,
  track: Track,
  filter: Filter,
  day: string,
  offset: number,
  limit: number,
) {
  const from = day ? Date.parse(day + "T00:00:00+08:00") / 1000 : 0;
  const items: Round[] = [];
  let total = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (day && (r.t < from || r.t >= from + 86400)) continue;
    if (track === "ai" && !r.ai) continue;
    const result = verdict(r, mode, track);
    if (
      filter === "signal"
        ? result === "wait"
        : filter !== "all" && result !== filter
    )
      continue;
    if (total >= offset && items.length < limit) items.push(r);
    total++;
  }
  return { items, total };
}

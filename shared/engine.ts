import { blank, levels, modes } from "./pulse";
import type {
  Bar,
  ByMode,
  Opening,
  Review,
  Round,
  Direction,
} from "./pulse";

// Frozen selected.json coefficients, also identical to Pine V3.2 lines 165–177.
const coef = [
  0.2906400062, 0.6299968249, 0.0177157884, 0.0867600389, -0.0911254564,
  -0.1902070039, 0.2296398942, 0.0763616735, -0.0208172713, 0.0228567787,
  0.0217819937, -0.1615979883, -0.0155020473,
];
const clip = (x: number, n: number) => Math.max(-n, Math.min(n, x));
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const direction = (z: number): Direction => (z >= 0 ? 1 : -1);
const validBar = (b: Bar) =>
  b &&
  [b.t, b.o, b.h, b.l, b.c, b.v].every(Number.isFinite) &&
  b.t % 60 === 0 &&
  b.l > 0 &&
  b.l <= Math.min(b.o, b.c) &&
  b.h >= Math.max(b.o, b.c) &&
  b.v >= 0;
const count = (n: number) => (Number.isSafeInteger(n) && n >= 0 ? n : 0);

/** Only [t-3660,t) is allowed. No current-slot price enters this function. */
export function opening(
  t: number,
  priorBars: Bar[],
  prior: ByMode<number>
): Opening | null {
  if (!Number.isSafeInteger(t) || t % 300 !== 0 || priorBars.length !== 61)
    return null;
  if (!priorBars.every((b, i) => validBar(b) && b.t === t - (61 - i) * 60))
    return null;
  const close = priorBars.map(b => b.c);
  const delta = close.slice(1).map((c, i) => c - close[i]);
  const slow = Math.sqrt(mean(delta.map(d => d * d)));
  const fast = Math.sqrt(mean(delta.slice(-12).map(d => d * d)));
  if (!(slow > 0) || !Number.isFinite(slow)) return null;
  const last = priorBars[60];
  const anchor = (last.o + last.h + last.l + last.c) / 4;
  const correction = 0.04 * clip(close[59] - close[55], 4 * slow);
  const scale = Math.max(0.5 * slow, 0.6 * fast + 0.4 * slow);
  const z = (last.c - anchor - correction) / (scale * Math.sqrt(5));
  const side = direction(z);
  const width = last.h - last.l;
  const vm = mean(priorBars.slice(-20).map(b => b.v));
  const rel = vm > 0 ? last.v / vm : 1;
  const abs14 = delta.slice(-14).reduce((s, d) => s + Math.abs(d), 0);
  const ma5 = mean(close.slice(-5));
  const ma20 = mean(close.slice(-20));
  const sd = Math.sqrt(mean(close.slice(-20).map(c => (c - ma20) ** 2)));
  const tr = priorBars.slice(-14).map((b, i) => {
    const previous = priorBars[46 + i].c;
    return Math.max(
      b.h - b.l,
      Math.abs(b.h - previous),
      Math.abs(b.l - previous)
    );
  });
  const features = [
    Math.min(Math.abs(z), 1.75),
    Math.min((Math.abs(last.c - anchor) * 10000) / anchor, 40),
    clip((side * (last.c - last.o)) / slow, 5),
    width > 0 ? (side * (2 * last.c - last.h - last.l)) / width : 0,
    Math.log(1 + rel),
    fast / slow,
    abs14 > 0 ? (side * (last.c - close[46])) / abs14 : 0,
    clip((side * (ma5 - ma20)) / slow, 6),
    sd > 0 ? clip((side * (last.c - ma20)) / (2 * sd), 2) : 0,
    clip((side * (last.c - close[55])) / slow, 6),
    Math.min(mean(tr) / slow, 4),
    clip((side * (last.c - close[0])) / slow, 18),
  ];
  let score = coef[0];
  features.forEach((x, i) => {
    score += x * coef[i + 1];
  });
  if (![anchor, z, correction, score, ...features].every(Number.isFinite))
    return null;
  const picks = {} as Opening["picks"];
  for (const mode of modes) {
    const n = count(prior[mode]);
    const need = levels[mode][Math.min(2, n)];
    // Base is the original absolute-Z filter, NOT the learned score filter.
    const take = Math.abs(z) >= 0.23 && (mode === "base" || score >= need);
    picks[mode] = { side: take ? side : 0, prior: n, need };
  }
  return { t, anchor, z, slow, correction, score, features, picks };
}

/** Frozen anchor, slow RMS and correction; the first minute closes at t+60. */
export function review(snapshot: Opening, first: Bar): Review {
  if (!validBar(first) || first.t !== snapshot.t || !(snapshot.slow > 0)) {
    throw new RangeError(
      "Review requires the closed first minute of this opening"
    );
  }
  const z =
    (first.c - snapshot.anchor - snapshot.correction) / (2 * snapshot.slow);
  if (!Number.isFinite(z)) throw new RangeError("Invalid opening snapshot");
  return { z, side: Math.abs(z) >= 0.55 ? direction(z) : 0 };
}

/** Caller must also reset on a nonadjacent slot (prev.t+300 !== next t).
 * proxy must only be assigned after all five slot bars are present. Official
 * outcome and review never change the original proxy-gated opening streak.
 */
export function nextPrior(prev: Round | null): ByMode<number> {
  if (
    !prev ||
    (prev.proxy !== 1 && prev.proxy !== -1) ||
    prev.end === null ||
    !Number.isFinite(prev.end)
  )
    return blank();
  return priorForProxy(prev, prev.proxy);
}

/** A read-only comparison can compute both outcomes before the final minute
 * closes. Only the confirmed proxy selects a branch for the live strategy. */
export function priorForProxy(prev: Round, proxy: Direction): ByMode<number> {
  const result = blank();
  for (const mode of modes) {
    const pick = prev.picks[mode];
    const before = count(pick.prior);
    result[mode] =
      pick.side === 0 ? before : pick.side === proxy ? 0 : before + 1;
  }
  return result;
}

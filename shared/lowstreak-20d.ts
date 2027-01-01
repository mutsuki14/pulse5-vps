/**
 * Pulse5-LowStreak-20D v1.0.0 (TypeScript port of verified signals.mjs)
 *
 * High-Frequency (>=20 signals/day) & Ultra-Low-Streak (<=4 max consecutive misses across 365d Blind OOS)
 * BTC 5-minute Up/Down signal module (`HybridGuard K=2`).
 *
 * Strictly causal (zero lookahead):
 *   - Opening leg (`t <= 0s`): uses ONLY 61 prior 1-minute bars `[t-3660, t)` (or live synthetic 61st bar during pre-open).
 *   - 1-Minute Confirmation Shield (`t + 60s`): adds ONLY the closed 1st-minute bar `bar[t]`.
 *
 * All model weights & progressive anti-streak ladders were frozen strictly on Full-Year 2025 Dev
 * (Coinbase BTC-USD, 2025-01-01..2025-12-31 UTC, 105,120 rounds) before one-shot Blind OOS testing
 * on Full-Year 2026 (365 days, 104,788 rounds), Official Chainlink 60s-TWAP (40,052 rounds),
 * and Binance BTCUSDT cross-exchange zero-retrain (105,120 rounds).
 */

import type { Bar, Direction, SecBar, Signal } from "./pulse";

export const LOWSTREAK_VERSION = "1.0.0" as const;

export const OPEN25_ODD_COEF = Object.freeze([
  0.03283149789943243,
  0.0693735177837216,
  0.03928490478655792,
  0.2506268002266647,
  0.06510007674636899,
  0.11366082903483896,
  -0.0630466501900342,
  -0.03584997626089322,
  -0.12630187694573902,
  -0.019525143055551288,
  -0.004489309608290829,
]);

export const OPEN25_TRADE_COEF = Object.freeze([
  0.17138507098828712,
  0.07500689581830723,
  0.0664580928115001,
  0.20473640703574936,
  0.13362625958089952,
  -0.100782933638893,
  0.06515242977351904,
  -0.0806172323436532,
  -0.01962920853640189,
  -0.012670425126070323,
  -0.004517847221040198,
]);

export const OPEN25_BLEND_ODD = 0.55;
export const OPEN25_BLEND_TRADE = 0.45;

export const REV25_COEF = Object.freeze([
  1.3820228010093574,
  0.106556343963577,
]);

export type LowStreakPreset =
  | "hybrid-quality"
  | "hybrid-balanced"
  | "hybrid-floor20";

export type LowStreakAnyPreset =
  | LowStreakPreset
  | "confirm60-28d"
  | "confirm60-floor20"
  | "open-only";

export type LowStreakRule = {
  readonly id: LowStreakAnyPreset;
  readonly track: "hybrid" | "confirm60" | "open";
  readonly switchPrior: number;
  readonly pLevels: readonly number[];
  readonly zLevels: readonly number[];
  readonly maxZ: number;
  readonly maxWick: readonly number[];
  readonly maxFlips: readonly number[];
  readonly sameDirBump: number;
  readonly revPLevels: readonly number[];
  readonly revZLevels: readonly number[];
  readonly revMaxWick: number;
  readonly revMaxFlips: number;
  readonly revSameDirBump: number;
  readonly cooldowns: readonly number[];
};

export const LOWSTREAK_PRESETS: Readonly<Record<LowStreakAnyPreset, LowStreakRule>> =
  Object.freeze({
    "hybrid-quality": Object.freeze({
      id: "hybrid-quality",
      track: "hybrid",
      switchPrior: 2,
      pLevels: [0.614, 0.652],
      zLevels: [0.22, 0.27],
      maxZ: 1.3,
      maxWick: [0.42, 0.36],
      maxFlips: [0.78, 0.72],
      sameDirBump: 0.008,
      revPLevels: [0.855, 0.89, 0.915, 0.935],
      revZLevels: [1.05, 1.25, 1.45, 1.65],
      revMaxWick: 0.3,
      revMaxFlips: 0.76,
      revSameDirBump: 0.008,
      cooldowns: [0, 0, 1, 2, 3, 4],
    }),
    "hybrid-balanced": Object.freeze({
      id: "hybrid-balanced",
      track: "hybrid",
      switchPrior: 2,
      pLevels: [0.598, 0.638],
      zLevels: [0.19, 0.25],
      maxZ: 1.35,
      maxWick: [0.45, 0.38],
      maxFlips: [0.8, 0.74],
      sameDirBump: 0.008,
      revPLevels: [0.845, 0.88, 0.905, 0.925],
      revZLevels: [1.0, 1.2, 1.4, 1.55],
      revMaxWick: 0.32,
      revMaxFlips: 0.78,
      revSameDirBump: 0.008,
      cooldowns: [0, 0, 1, 2, 3, 4],
    }),
    "hybrid-floor20": Object.freeze({
      id: "hybrid-floor20",
      track: "hybrid",
      switchPrior: 2,
      pLevels: [0.588, 0.63],
      zLevels: [0.17, 0.23],
      maxZ: 1.4,
      maxWick: [0.46, 0.4],
      maxFlips: [0.82, 0.76],
      sameDirBump: 0.008,
      revPLevels: [0.84, 0.875, 0.905, 0.925],
      revZLevels: [0.98, 1.18, 1.4, 1.55],
      revMaxWick: 0.34,
      revMaxFlips: 0.78,
      revSameDirBump: 0.008,
      cooldowns: [0, 0, 1, 2, 3, 4],
    }),
    "confirm60-28d": Object.freeze({
      id: "confirm60-28d",
      track: "confirm60",
      switchPrior: 0,
      pLevels: [0.6],
      zLevels: [0.2],
      maxZ: 1.4,
      maxWick: [0.45],
      maxFlips: [0.8],
      sameDirBump: 0.008,
      revPLevels: [0.82, 0.86, 0.89, 0.915, 0.93, 0.945],
      revZLevels: [0.9, 1.1, 1.28, 1.45, 1.6, 1.75],
      revMaxWick: 0.35,
      revMaxFlips: 0.78,
      revSameDirBump: 0.008,
      cooldowns: [0, 0, 1, 2, 3, 4],
    }),
    "confirm60-floor20": Object.freeze({
      id: "confirm60-floor20",
      track: "confirm60",
      switchPrior: 0,
      pLevels: [0.6],
      zLevels: [0.2],
      maxZ: 1.4,
      maxWick: [0.45],
      maxFlips: [0.82],
      sameDirBump: 0.008,
      revPLevels: [0.775, 0.84, 0.88, 0.91, 0.93, 0.945],
      revZLevels: [0.7, 1.0, 1.22, 1.42, 1.58, 1.72],
      revMaxWick: 0.4,
      revMaxFlips: 0.82,
      revSameDirBump: 0.008,
      cooldowns: [0, 0, 1, 2, 3, 4],
    }),
    "open-only": Object.freeze({
      id: "open-only",
      track: "open",
      switchPrior: 99,
      pLevels: [0.598, 0.635, 0.662, 0.682, 0.694, 0.702],
      zLevels: [0.19, 0.24, 0.29, 0.33, 0.36, 0.39],
      maxZ: 1.35,
      maxWick: [0.45, 0.38, 0.34, 0.3, 0.26, 0.24],
      maxFlips: [0.8, 0.75, 0.7, 0.66, 0.62, 0.6],
      sameDirBump: 0.008,
      revPLevels: [0.9],
      revZLevels: [1.3],
      revMaxWick: 0.3,
      revMaxFlips: 0.78,
      revSameDirBump: 0.008,
      cooldowns: [0, 0, 1, 2, 3, 4],
    }),
  });

export type LowStreakState = {
  prior: number;
  lastMissDir: Signal;
  lastMissSlotT: number | null;
};

export type LowStreakOpening = {
  t: number;
  anchor: number;
  slow: number;
  scaleHyb: number;
  correction: number;
  z: number;
  az: number;
  zHyb: number;
  zPhys: number;
  side: Direction;
  headAgree: number;
  oppWickRatio: number;
  flips15: number;
  prob: number;
};

export type LowStreakConfirm60 = {
  t: number;
  zRev: number;
  azRev: number;
  side: Direction;
  prob: number;
  oppWickRatio: number;
  flips15: number;
};

export type LowStreakDecision = {
  t: number;
  side: Signal;
  label: "UP" | "DOWN" | "SKIP" | "WAIT_60S";
  leg: "open0" | "rev60" | null;
  status:
    | "signal"
    | "vetoed"
    | "await_confirm60"
    | "invalid_bars"
    | "invalid_first_bar";
  veto: string | null;
  prior: number;
  need?: number;
  prob?: number;
  z?: number;
  opening?: LowStreakOpening;
  confirm60?: LowStreakConfirm60;
};

const GK_BODY_COEF = 2 * Math.LN2 - 1;
const SQRT_5 = Math.sqrt(5);
const SQRT_TWAP_5M = Math.sqrt(13 / 3);
const SQRT_TWAP_4M = Math.sqrt(10 / 3);
const VOL_PHYS_PIVOT_BP = 8.5;
const VOL_PHYS_REVIEW_PIVOT_BP = 7.5;
const VOL_PHYS_GAMMA = 0.9;
const VOL_PHYS_FLOOR_BP = 1.0;
const EPS = 1e-8;

const clip = (x: number, lo: number, hi: number) =>
  Math.max(lo, Math.min(hi, x));
const symClip = (x: number, n: number) => clip(x, -n, n);
const sigmoid = (x: number) => 1 / (1 + Math.exp(-clip(x, -25, 25)));
const mean = (xs: readonly number[]) =>
  xs.reduce((a, b) => a + b, 0) / xs.length;

function validBar(b: Bar | null | undefined): b is Bar {
  return (
    !!b &&
    [b.t, b.o, b.h, b.l, b.c, b.v].every(Number.isFinite) &&
    b.t % 60 === 0 &&
    b.l > 0 &&
    b.l <= Math.min(b.o, b.c) &&
    b.h >= Math.max(b.o, b.c) &&
    b.v >= 0
  );
}

export function createLowStreakState(): LowStreakState {
  return {
    prior: 0,
    lastMissDir: 0,
    lastMissSlotT: null,
  };
}

/**
 * Synthesizes a strictly causal 61st 1-minute bar at `t = slotT - 60` from accumulated
 * pre-open 1-second bars `[slotT - 60, slotT - secToOpen)` so LowStreak-20D can produce
 * advance pre-open predictions BEFORE the current 5m slot ends.
 * At k = 60s, volume scaling is 60/60 = 1.0 (exact full closed bar).
 */
export function synthesizeOpeningLastBar(
  slotT: number,
  secBars: readonly SecBar[],
): Bar | null {
  if (!Number.isSafeInteger(slotT) || slotT % 300 !== 0 || secBars.length < 10) {
    return null;
  }
  let o = secBars[0].o;
  let h = -Infinity;
  let l = Infinity;
  let c = secBars[secBars.length - 1].c;
  let v = 0;
  for (const b of secBars) {
    if (b.h > h) h = b.h;
    if (b.l < l) l = b.l;
    v += Math.max(0, b.v ?? 0);
  }
  if (!(o > 0) || !(c > 0) || !(l > 0) || !(h >= l)) return null;
  const scaledV = secBars.length < 60 ? (v * 60) / secBars.length : v;
  return {
    t: slotT - 60,
    o,
    h: Math.max(h, o, c),
    l: Math.min(l, o, c),
    c,
    v: Number.isFinite(scaledV) ? scaledV : 0,
  };
}

/**
 * Compute opening-time features & calibrated Open25 probability strictly from [t-3660, t).
 * priorBars must be 61 consecutive 1-minute bars ending at bar (t - 60).
 */
export function computeLowStreakOpening(
  t: number,
  priorBars: readonly Bar[],
): LowStreakOpening | null {
  if (
    !Number.isSafeInteger(t) ||
    t % 300 !== 0 ||
    !Array.isArray(priorBars) ||
    priorBars.length !== 61
  ) {
    return null;
  }
  for (let i = 0; i < 61; i++) {
    const b = priorBars[i];
    if (!validBar(b) || b.t !== t - (61 - i) * 60) return null;
  }

  const close = priorBars.map((b) => b.c);
  const delta: number[] = [];
  for (let i = 1; i < close.length; i++) delta.push(close[i] - close[i - 1]);
  const slow = Math.sqrt(mean(delta.map((d) => d * d)));
  const fast = Math.sqrt(mean(delta.slice(-12).map((d) => d * d)));
  if (!(slow > 0) || !Number.isFinite(slow)) return null;

  const gk2 = priorBars.map((b) => {
    const hl = b.h - b.l;
    const co = b.c - b.o;
    return Math.max(1e-12, 0.5 * hl * hl - GK_BODY_COEF * co * co);
  });
  const gk60 = Math.sqrt(mean(gk2));
  const gk12 = Math.sqrt(mean(gk2.slice(-12)));

  const scaleCc = Math.max(0.5 * slow, 0.6 * fast + 0.4 * slow);
  const scaleGk = Math.max(0.5 * gk60, 0.6 * gk12 + 0.4 * gk60);
  const scaleHyb = 0.5 * scaleCc + 0.5 * scaleGk;

  const last = priorBars[60];
  const anchor = 0.25 * (last.o + last.h + last.l + last.c);
  const correction = 0.04 * symClip(close[59] - close[55], 4 * slow);

  const z = (last.c - anchor - correction) / (scaleCc * SQRT_5);
  const zHyb = (last.c - anchor - correction) / (scaleHyb * SQRT_TWAP_5M);
  const s5Bp = ((scaleHyb * SQRT_TWAP_5M) / anchor) * 10000;
  const s5Adj =
    VOL_PHYS_PIVOT_BP *
    Math.pow(Math.max(s5Bp, 1e-6) / VOL_PHYS_PIVOT_BP, VOL_PHYS_GAMMA);
  const s5PhysBp = Math.sqrt(
    s5Adj * s5Adj + VOL_PHYS_FLOOR_BP * VOL_PHYS_FLOOR_BP,
  );
  const zPhys = (((last.c - anchor - correction) / anchor) * 10000) / s5PhysBp;

  const side: Direction = z >= 0 ? 1 : -1;
  const az = Math.abs(z);
  const azHyb = Math.abs(zHyb);
  const azPhys = Math.abs(zPhys);
  const headAgree = (side * (last.c - anchor)) / (scaleCc * SQRT_5);

  const width = last.h - last.l;
  const oppWick =
    side > 0
      ? last.h - Math.max(last.o, last.c)
      : Math.min(last.o, last.c) - last.l;
  const oppWickRatio = width > 0 ? oppWick / Math.max(width, 1e-12) : 0;

  const headBpLog = Math.log1p(
    Math.min((Math.abs(last.c - anchor) * 10000) / anchor, 40),
  );
  const bodyUp = symClip((last.c - last.o) / (slow + EPS), 5);
  const hl2Up = symClip((last.c - 0.5 * (last.h + last.l)) / (scaleHyb + EPS), 3.5);

  const vm20 = mean(priorBars.slice(-20).map((b) => b.v));
  const relV = vm20 > 0 ? last.v / Math.max(vm20, 1e-12) : 1;
  const logRelV = Math.min(Math.log1p(relV), 3.5);

  const last15 = delta.slice(-15);
  let flipCnt = 0;
  let maxAbs15 = 0;
  for (let i = 0; i < last15.length; i++) {
    const absD = Math.abs(last15[i]);
    if (absD > maxAbs15) maxAbs15 = absD;
    if (
      i > 0 &&
      ((last15[i] > 0 && last15[i - 1] < 0) ||
        (last15[i] < 0 && last15[i - 1] > 0))
    ) {
      flipCnt++;
    }
  }
  const flips15 = flipCnt / 14;
  const maxShock15 = clip(maxAbs15 / (slow + EPS), 0, 6);

  const ma5 = mean(close.slice(-5));
  const ma20 = mean(close.slice(-20));
  const maUp = symClip((ma5 - ma20) / (slow + EPS), 6);
  const r59Up = symClip((close[59] - close[0]) / (slow + EPS), 18);

  const zCcC = symClip(z, 2);
  const zHybC = symClip(zHyb, 2);
  const zPhysC = symClip(zPhys, 2.2);

  const oddF = [
    zCcC,
    zHybC,
    zPhysC,
    hl2Up,
    side * headBpLog,
    bodyUp,
    side * oppWickRatio,
    zHybC * oppWickRatio,
    zHybC * (logRelV - 0.8),
    maUp,
    r59Up,
  ];
  const trF = [
    Math.min(azHyb, 1.75),
    Math.min(azPhys, 1.85),
    side * hl2Up,
    side * bodyUp,
    oppWickRatio,
    flips15,
    logRelV,
    maxShock15,
    side * maUp,
    side * r59Up,
  ];

  let logitOddUp = 0;
  for (let i = 0; i < oddF.length; i++) logitOddUp += oddF[i] * OPEN25_ODD_COEF[i];
  const logitOdd = side * logitOddUp;

  let logitTrade = OPEN25_TRADE_COEF[0];
  for (let i = 0; i < trF.length; i++)
    logitTrade += trF[i] * OPEN25_TRADE_COEF[i + 1];

  const prob = sigmoid(
    OPEN25_BLEND_ODD * logitOdd + OPEN25_BLEND_TRADE * logitTrade,
  );

  return {
    t,
    anchor,
    slow,
    scaleHyb,
    correction,
    z,
    az,
    zHyb,
    zPhys,
    side,
    headAgree,
    oppWickRatio,
    flips15,
    prob,
  };
}

/**
 * Compute 1-minute confirmation signal (t + 60s) strictly from opening snapshot + closed 1st-minute bar[t].
 */
export function computeLowStreakConfirm60(
  openingSnap: LowStreakOpening | null,
  firstBar: Bar | null | undefined,
): LowStreakConfirm60 | null {
  if (!openingSnap || !validBar(firstBar) || firstBar.t !== openingSnap.t)
    return null;
  const s4Bp = ((openingSnap.scaleHyb * SQRT_TWAP_4M) / openingSnap.anchor) * 10000;
  const s4Adj =
    VOL_PHYS_REVIEW_PIVOT_BP *
    Math.pow(
      Math.max(s4Bp, 1e-6) / VOL_PHYS_REVIEW_PIVOT_BP,
      VOL_PHYS_GAMMA,
    );
  const s4PhysBp = Math.sqrt(
    s4Adj * s4Adj + VOL_PHYS_FLOOR_BP * VOL_PHYS_FLOOR_BP,
  );
  const zRev =
    (((firstBar.c - openingSnap.anchor - openingSnap.correction) /
      openingSnap.anchor) *
      10000) /
    s4PhysBp;

  const width = firstBar.h - firstBar.l;
  const closePosRaw =
    width > 0
      ? (2 * firstBar.c - firstBar.h - firstBar.l) / Math.max(width, 1e-12)
      : 0;

  const pUp = sigmoid(
    REV25_COEF[0] * symClip(zRev, 5) + REV25_COEF[1] * closePosRaw,
  );
  const side: Direction = pUp >= 0.5 ? 1 : -1;
  const prob = side === 1 ? pUp : 1 - pUp;
  const oppWick =
    side > 0
      ? firstBar.h - Math.max(firstBar.o, firstBar.c)
      : Math.min(firstBar.o, firstBar.c) - firstBar.l;
  const oppWickRatio = width > 0 ? oppWick / Math.max(width, 1e-12) : 0;

  return {
    t: openingSnap.t,
    zRev,
    azRev: Math.abs(zRev),
    side,
    prob,
    oppWickRatio,
    flips15: openingSnap.flips15,
  };
}

export function evaluateLowStreakSlot(args: {
  t: number;
  priorBars: readonly Bar[];
  firstBar?: Bar | null;
  streakState?: LowStreakState;
  preset?: LowStreakAnyPreset | LowStreakRule;
}): LowStreakDecision {
  const streakState = args.streakState ?? createLowStreakState();
  const preset = args.preset ?? "hybrid-quality";
  const rule = typeof preset === "string" ? LOWSTREAK_PRESETS[preset] : preset;
  if (!rule) throw new RangeError(`Unknown LowStreak preset: ${String(preset)}`);

  const opening = computeLowStreakOpening(args.t, args.priorBars);
  if (!opening) {
    return {
      t: args.t,
      side: 0,
      label: "SKIP",
      leg: null,
      status: "invalid_bars",
      veto: "invalid_bars",
      prior: streakState.prior,
    };
  }

  const prior =
    Number.isSafeInteger(streakState.prior) && streakState.prior >= 0
      ? streakState.prior
      : 0;
  const lastMissDir: Signal =
    streakState.lastMissDir === 1 || streakState.lastMissDir === -1
      ? streakState.lastMissDir
      : 0;
  const lastMissSlotT =
    typeof streakState.lastMissSlotT === "number"
      ? streakState.lastMissSlotT
      : null;

  const cd = rule.cooldowns[Math.min(rule.cooldowns.length - 1, prior)];
  const slotsSinceMiss =
    lastMissSlotT !== null ? Math.round((args.t - lastMissSlotT) / 300) : 999999;
  if (prior > 0 && slotsSinceMiss <= cd) {
    return {
      t: args.t,
      side: 0,
      label: "SKIP",
      leg: null,
      status: "vetoed",
      veto: "cooldown",
      prior,
      opening,
    };
  }

  const useRev =
    rule.track === "confirm60" ||
    (rule.track === "hybrid" && prior >= rule.switchPrior);

  if (!useRev) {
    const tier = Math.min(rule.pLevels.length - 1, prior);
    const wCap = rule.maxWick[Math.min(rule.maxWick.length - 1, prior)];
    const fCap = rule.maxFlips[Math.min(rule.maxFlips.length - 1, prior)];
    const zNeed = rule.zLevels[Math.min(rule.zLevels.length - 1, prior)];
    const need =
      rule.pLevels[tier] +
      (prior >= 1 && lastMissDir === opening.side ? rule.sameDirBump : 0);

    let veto: string | null = null;
    if (opening.headAgree <= 0) veto = "head_conflict";
    else if (opening.az < zNeed) veto = "low_z";
    else if (opening.az > rule.maxZ) veto = "extreme_spike";
    else if (opening.oppWickRatio > wCap) veto = "opp_wick";
    else if (opening.flips15 > fCap) veto = "whipsaw_chop";
    else if (opening.prob < need) veto = "low_prob";

    const side: Signal = veto === null ? opening.side : 0;
    return {
      t: args.t,
      side,
      label: side === 1 ? "UP" : side === -1 ? "DOWN" : "SKIP",
      leg: "open0",
      status: side !== 0 ? "signal" : "vetoed",
      veto,
      prior,
      need,
      prob: opening.prob,
      z: opening.z,
      opening,
    };
  }

  if (!args.firstBar) {
    return {
      t: args.t,
      side: 0,
      label: "WAIT_60S",
      leg: "rev60",
      status: "await_confirm60",
      veto: null,
      prior,
      opening,
    };
  }

  const rev = computeLowStreakConfirm60(opening, args.firstBar);
  if (!rev) {
    return {
      t: args.t,
      side: 0,
      label: "SKIP",
      leg: "rev60",
      status: "invalid_first_bar",
      veto: "invalid_first_bar",
      prior,
      opening,
    };
  }

  const rtier = Math.min(
    rule.revPLevels.length - 1,
    rule.track === "confirm60" ? prior : Math.max(0, prior - rule.switchPrior),
  );
  const rzNeed = rule.revZLevels[Math.min(rule.revZLevels.length - 1, rtier)];
  const rneed =
    rule.revPLevels[rtier] +
    (prior >= 1 && lastMissDir === rev.side ? rule.revSameDirBump : 0);

  let veto: string | null = null;
  if (rev.azRev < rzNeed) veto = "rev_low_z";
  else if (rev.oppWickRatio > rule.revMaxWick) veto = "rev_opp_wick";
  else if (rev.flips15 > rule.revMaxFlips) veto = "rev_whipsaw_chop";
  else if (rev.prob < rneed) veto = "rev_low_prob";

  const side: Signal = veto === null ? rev.side : 0;
  return {
    t: args.t,
    side,
    label: side === 1 ? "UP" : side === -1 ? "DOWN" : "SKIP",
    leg: "rev60",
    status: side !== 0 ? "signal" : "vetoed",
    veto,
    prior,
    need: rneed,
    prob: rev.prob,
    z: rev.zRev,
    opening,
    confirm60: rev,
  };
}

export function updateLowStreakState(
  prevState: LowStreakState,
  decision: Pick<LowStreakDecision, "t" | "side"> | null | undefined,
  officialWinner: Direction | 0 | null | undefined,
): LowStreakState {
  if (!decision || (decision.side !== 1 && decision.side !== -1)) {
    return { ...prevState };
  }
  if (officialWinner !== 1 && officialWinner !== -1) {
    return { ...prevState };
  }
  if (decision.side === officialWinner) {
    return createLowStreakState();
  }
  return {
    prior: (prevState.prior || 0) + 1,
    lastMissDir: decision.side,
    lastMissSlotT: decision.t,
  };
}

import { blank, blankMeta, modeRules, modes } from "./pulse";
import type {
  Bar,
  ByMode,
  Direction,
  ExecOrderOutcome,
  MarketSnapshot,
  Mode,
  Opening,
  OpeningV2,
  PreOpenPreset,
  PreOpenRouteDecision,
  PreOpenSignal,
  Review,
  Round,
  RouterMode,
  SecBar,
  Signal,
  StreakContext,
  StreakMeta,
  StreakSource,
} from "./pulse";

/**
 * Pulse5 v2.4.0 (V2.4_ExecGuard) frozen signal parameters:
 * - Post-open engine: V2.2_BayesRouter dual-head spot model + Bayes45 + FOK/45s GTD hybrid.
 * - Pre-open engine (Route-3b @ t=-2s / Route-1a @ t=-3s / early20s @ t=-20s..-1s):
 *   exact 1s running 60s-TWAP physics mu(u)=(k/60)*(S(u)-TWAP_known),
 *   V(x)=13/3+x-x^2+x^3/3, 29,063-round Dev calibrated 3-parameter monotone logistic,
 *   Bayes45 joint posterior, <=70c FOK/FAK + (70c,76c] PostOnly -2c Maker with 2bp
 *   SpotCancel and t+20s active TTL.
 * - V2.4_ExecGuard upgrades (29.16-day / 8,398-round end-to-end empirical audit):
 *   1) High-purity FOK-only post-open fallback behind preOpen (V2.2-T1: minNetEv=0c,
 *      no toxic 45s fb_gtd fallback);
 *   2) Execution-aware anti-streak state machine (execPriorState + 2h / 24-slot idle
 *      decay) preventing untraded >76c spot winners from falsely wiping real loss streaks
 *      while preventing 24h starvation.
 * Zero lookahead: opening() uses strictly [t-3660, t); preOpenOpening() uses strictly
 * [t-3660, t-60) 1m bars + [t-60, t+dSec) 1s bars.
 */
export const oddCoef = [
  0.26248377757770736, // z_cc (clipped [-2, 2])
  0.34271248821497124, // z_hyb (clipped [-2, 2])
  0.31628362463370746, // z_phys (vol mean-reversion + 1bp Chainlink anchor floor, clipped [-2.2, 2.2])
  0.25339047724128344, // hl2_up = (c - (h+l)/2) / scaleHyb
  0.04779753009315577, // side * log1p(min(anchor_dev_bp, 40))
  0.030453093827242685, // body_up = (c - o) / slow
  -0.1508884432455688, // side * oppWickRatio
  -0.711248140264292, // z_hyb * oppWickRatio
  -0.24239204988371096, // z_hyb * (logRelV - 0.8)
  -0.016779622680580572, // ma_up = (MA5 - MA20) / slow
  -0.005178833854988046, // r59_up = (close[59] - close[0]) / slow
] as const;

export const tradeCoef = [
  0.346012155678747, // intercept
  0.3504560585350608, // f0: min(|z_hyb|, 1.75)
  0.5055026874381606, // f1: min(|z_phys|, 1.85)
  0.01986664497170012, // f2: side * hl2_up
  0.04980537725202331, // f3: side * body_up
  -0.3995333113119608, // f4: oppWickRatio
  -0.2512757801474472, // f5: flips15 (15m 1m-bar sign-flip choppiness)
  -0.0698253450762413, // f6: logRelV
  0.025098120462091797, // f7: maxShock15
  -0.008213599233114892, // f8: maDiff
  -0.005036839613589307, // f9: rPrev59
] as const;

/** Backward-compatible alias for trade-zone head coefficients. */
export const coef = tradeCoef;

export const BLEND_ODD_WEIGHT = 0.55;
export const BLEND_TRADE_WEIGHT = 0.45;
export const VOL_PHYS_PIVOT_BP = 8.5;
export const VOL_PHYS_REVIEW_PIVOT_BP = 7.5;
export const VOL_PHYS_GAMMA = 0.9;
export const VOL_PHYS_FLOOR_BP = 1.0;

export const reviewCoef = [1.4932149365571257, 0.05696739734928575] as const;
export const reviewProbThreshold = 0.72;

export const DEFAULT_MIN_MARKET_PROB = 0.54;
export const DEFAULT_MAX_MODEL_DIVERGENCE = 0.12;
export const DEFAULT_BAYESIAN_MKT_WEIGHT = 0.45;
export const DEFAULT_MIN_FOK_EDGE = -0.005;
export const DEFAULT_MIN_MAKER_EDGE = 0.0;
export const DEFAULT_MAKER_OFFSET = 0.02;
export const DEFAULT_MAKER_TTL_SEC = 45;
export const DEFAULT_MAKER_ADVERSE_HAIRCUT = 0.1;
export const DEFAULT_NO_MAKER_AFTER_LOSSES = 2;

/**
 * Dev-frozen (n=29,063 Coinbase Dev rounds, 2026-08-14..2026-11-22 UTC) 3-param monotone
 * pre-open probability calibration: sigmoid(w0 + w1*min(|z_pre|, 2.5) + w2*oppWickRatio).
 */
export const preOpenCoef = [
  0.13947680374548482, // intercept
  1.4356616965119018, // min(|z_pre|, 2.5)
  -0.4607332742192954, // partial-bar opposing rejection wick ratio
] as const;

export const DEFAULT_PREOPEN_LEAD_SEC = 2;
export const MAX_PREOPEN_LEAD_SEC = 20;
export const DEFAULT_EARLY20S_LEAD_SEC = 20;
export const DEFAULT_EARLY20S_Z_EXTRA = 0.35;
export const DEFAULT_EARLY20S_P_EXTRA = 0.06;
export const DEFAULT_EARLY20S_P_HAIRCUT = 0.05;
export const DEFAULT_EARLY20S_MAX_OPP_WICK = 0.35;
export const DEFAULT_EARLY20S_MIN_FOK_EDGE = 0.0;
export const DEFAULT_PREOPEN_Z_BASE = 0.35;
export const DEFAULT_PREOPEN_Z_STEP = 0.04;
export const DEFAULT_PREOPEN_MAX_Z = 1.35;
export const DEFAULT_PREOPEN_P_BASE = 0.64;
export const DEFAULT_PREOPEN_P_STEP = 0.025;
export const DEFAULT_PREOPEN_SAME_DIR_BUMP = 0.008;
export const DEFAULT_PREOPEN_MAX_OPP_WICK = 0.4;
export const DEFAULT_PREOPEN_MAX_FLIPS = 0.78;
export const DEFAULT_PREOPEN_COOLDOWN_AFTER_2 = 1;
export const DEFAULT_PREOPEN_MIN_MARKET_PROB = 0.56;
export const DEFAULT_PREOPEN_MAX_DIVERGENCE = 0.1;
export const DEFAULT_PREOPEN_FOK_CAP = 0.7;
export const DEFAULT_PREOPEN_FOK_SWEEP_CAP = 0.74;
export const DEFAULT_PREOPEN_MIN_FOK_EDGE = -0.015;
export const DEFAULT_PREOPEN_MAKER_CAP = 0.74;
export const DEFAULT_PREOPEN_MAKER_FLOOR = 0.54;
export const DEFAULT_PREOPEN_MAKER_OFFSET = 0.02;
export const DEFAULT_PREOPEN_MAKER_CANCEL_AFTER_OPEN_SEC = 20;
export const DEFAULT_PREOPEN_SPOT_CANCEL_BP = 2.0;
export const DEFAULT_PREOPEN_MAX_NOTIONAL_USD = 150;
export const DEFAULT_PREOPEN_MAX_CLOCK_DRIFT_MS = 100;
/** V2.4_ExecGuard: high-purity post-open FOK-only fallback minimum EV behind preOpen (0.00c = V2.2-T1). */
export const DEFAULT_PREOPEN_FALLBACK_MIN_EV = 0.0;
/** V2.4_ExecGuard: default anti-streak source when preOpen is enabled ("exec" | "spot" | "dual"). */
export const DEFAULT_PREOPEN_STREAK_SOURCE: StreakSource = "exec";
/** V2.4_ExecGuard: idle decay window in 5-minute slots for execution-aware anti-streak (24 slots = 2h). */
export const DEFAULT_EXEC_STREAK_DECAY_SLOTS = 24;

const GK_BODY_COEF = 2 * Math.LN2 - 1;
const SQRT_5 = Math.sqrt(5);
const SQRT_TWAP_5M = Math.sqrt(13 / 3);
const SQRT_TWAP_4M = Math.sqrt(10 / 3);
const EPS = 1e-8;

const clip = (x: number, lo: number, hi: number) =>
  Math.max(lo, Math.min(hi, x));
const symClip = (x: number, n: number) => clip(x, -n, n);
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const sigmoid = (x: number) => 1 / (1 + Math.exp(-clip(x, -20, 20)));
const logitFn = (p: number) => {
  const pc = clip(p, 1e-6, 1 - 1e-6);
  return Math.log(pc / (1 - pc));
};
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

/** Only [t-3660, t) is allowed. No current-slot price enters this function. */
export function opening(
  t: number,
  priorBars: Bar[],
  prior: ByMode<number> = blank(),
  streakContext?: StreakContext | null,
): OpeningV2 | null {
  if (!Number.isSafeInteger(t) || t % 300 !== 0 || priorBars.length !== 61)
    return null;
  if (!priorBars.every((b, i) => validBar(b) && b.t === t - (61 - i) * 60))
    return null;

  const close = priorBars.map((b) => b.c);
  const delta = close.slice(1).map((c, i) => c - close[i]);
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
  const anchor = (last.o + last.h + last.l + last.c) / 4;
  const correction = 0.04 * symClip(close[59] - close[55], 4 * slow);

  const z = (last.c - anchor - correction) / (scaleCc * SQRT_5);
  const zHyb = (last.c - anchor - correction) / (scaleHyb * SQRT_TWAP_5M);
  const s5Bp = ((scaleHyb * SQRT_TWAP_5M) / anchor) * 10000;
  const s5Adj =
    VOL_PHYS_PIVOT_BP * Math.pow(s5Bp / VOL_PHYS_PIVOT_BP, VOL_PHYS_GAMMA);
  const s5PhysBp = Math.sqrt(
    s5Adj * s5Adj + VOL_PHYS_FLOOR_BP * VOL_PHYS_FLOOR_BP,
  );
  const zPhys = (((last.c - anchor - correction) / anchor) * 10000) / s5PhysBp;

  const side = direction(z);
  const az = Math.abs(z);
  const azHyb = Math.abs(zHyb);
  const azPhys = Math.abs(zPhys);
  const headAgree = (side * (last.c - anchor)) / (scaleCc * SQRT_5);

  const width = last.h - last.l;
  const oppWick =
    side > 0
      ? last.h - Math.max(last.o, last.c)
      : Math.min(last.o, last.c) - last.l;
  const oppWickRatio = width > 0 ? oppWick / width : 0;

  const headBpLog = Math.log1p(
    Math.min((Math.abs(last.c - anchor) * 10000) / anchor, 40),
  );
  const bodyUp = symClip((last.c - last.o) / (slow + EPS), 5);
  const hl2Up = symClip(
    (last.c - 0.5 * (last.h + last.l)) / (scaleHyb + EPS),
    3.5,
  );

  const vm20 = mean(priorBars.slice(-20).map((b) => b.v));
  const relV = vm20 > 0 ? last.v / vm20 : 1;
  const logRelV = Math.min(Math.log1p(relV), 3.5);

  const last15 = delta.slice(-15);
  let flipCount = 0;
  let maxAbs15 = 0;
  for (let i = 0; i < last15.length; i++) {
    const absD = Math.abs(last15[i]);
    if (absD > maxAbs15) maxAbs15 = absD;
    if (
      i > 0 &&
      ((last15[i] > 0 && last15[i - 1] < 0) ||
        (last15[i] < 0 && last15[i - 1] > 0))
    ) {
      flipCount++;
    }
  }
  const flips15 = flipCount / 14;
  const maxShock15 = clip(maxAbs15 / (slow + EPS), 0, 6);

  const ma5 = mean(close.slice(-5));
  const ma20 = mean(close.slice(-20));
  const maUp = symClip((ma5 - ma20) / (slow + EPS), 6);
  const r59Up = symClip((close[59] - close[0]) / (slow + EPS), 18);

  const zCcClip = symClip(z, 2);
  const zHybClip = symClip(zHyb, 2);
  const zPhysClip = symClip(zPhys, 2.2);

  const oddFeatures = [
    zCcClip,
    zHybClip,
    zPhysClip,
    hl2Up,
    side * headBpLog,
    bodyUp,
    side * oppWickRatio,
    zHybClip * oppWickRatio,
    zHybClip * (logRelV - 0.8),
    maUp,
    r59Up,
  ];

  const features = [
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
  for (let i = 0; i < oddFeatures.length; i++) {
    logitOddUp += oddFeatures[i] * oddCoef[i];
  }
  const logitOdd = side * logitOddUp;

  let logitTrade = tradeCoef[0];
  for (let i = 0; i < features.length; i++) {
    logitTrade += features[i] * tradeCoef[i + 1];
  }

  const logit = BLEND_ODD_WEIGHT * logitOdd + BLEND_TRADE_WEIGHT * logitTrade;
  const prob = sigmoid(logit);
  const score = prob;

  if (
    ![
      anchor,
      z,
      zHyb,
      zPhys,
      scaleHyb,
      correction,
      logit,
      logitOdd,
      logitTrade,
      prob,
      ...oddFeatures,
      ...features,
    ].every(Number.isFinite)
  ) {
    return null;
  }

  const picks = {} as Opening["picks"];
  const metaOut = blankMeta();
  for (const mode of modes) {
    const ctx = streakContext?.[mode];
    const n = count(ctx ? ctx.prior : prior[mode]);
    const lastMissDir: Signal =
      ctx && (ctx.lastMissDir === 1 || ctx.lastMissDir === -1)
        ? ctx.lastMissDir
        : 0;
    const lastMissAt =
      ctx &&
      typeof ctx.lastMissAt === "number" &&
      Number.isFinite(ctx.lastMissAt)
        ? ctx.lastMissAt
        : null;
    metaOut[mode] = { prior: n, lastMissDir, lastMissAt };

    const rule = modeRules[mode];
    const tier = Math.min(rule.pLevels.length - 1, n);
    const baseNeed = rule.pLevels[tier];
    const zNeed = rule.zLevels[tier];
    const sameDirPenalty =
      n >= 1 && lastMissDir === side ? rule.sameDirBump : 0;
    const need = baseNeed + sameDirPenalty;

    const slotsSinceMiss =
      lastMissAt !== null ? Math.floor((t - lastMissAt) / 300) : 999999;

    let veto: string | null = null;
    if (n >= 2 && slotsSinceMiss <= rule.cooldownAfter2) {
      veto = "cooldown";
    } else if (headAgree <= 0) {
      veto = "head_conflict";
    } else if (az > rule.maxZ) {
      veto = "extreme_spike";
    } else if (az < zNeed) {
      veto = "low_z";
    } else if (oppWickRatio > rule.maxOppWick) {
      veto = "opp_wick";
    } else if (flips15 > rule.maxFlips) {
      veto = "whipsaw_chop";
    } else if (prob < need) {
      veto = "low_prob";
    }

    picks[mode] = {
      side: veto === null ? side : 0,
      prior: n,
      need,
      veto,
    };
  }

  return {
    t,
    anchor,
    z,
    slow,
    correction,
    score,
    features,
    picks,
    version: "2.4.0",
    prob,
    logit,
    logitOdd,
    logitTrade,
    zHyb,
    zPhys,
    scaleHyb,
    oppWickRatio,
    flips15,
    streakMeta: metaOut,
  };
}

/**
 * Upgraded 1st-minute review (t+62s): uses physics-calibrated remaining-4m
 * volatility with Chainlink anchor floor + 1st-minute close position.
 */
export function review(snapshot: Opening, first: Bar): Review {
  if (!validBar(first) || first.t !== snapshot.t || !(snapshot.slow > 0)) {
    throw new RangeError(
      "Review requires the closed first minute of this opening",
    );
  }
  let z: number;
  if (
    typeof snapshot.scaleHyb === "number" &&
    snapshot.scaleHyb > 0 &&
    Number.isFinite(snapshot.anchor) &&
    snapshot.anchor > 0
  ) {
    const s4Bp = ((snapshot.scaleHyb * SQRT_TWAP_4M) / snapshot.anchor) * 10000;
    const s4Adj =
      VOL_PHYS_REVIEW_PIVOT_BP *
      Math.pow(s4Bp / VOL_PHYS_REVIEW_PIVOT_BP, VOL_PHYS_GAMMA);
    const s4PhysBp = Math.sqrt(
      s4Adj * s4Adj + VOL_PHYS_FLOOR_BP * VOL_PHYS_FLOOR_BP,
    );
    z =
      (((first.c - snapshot.anchor - snapshot.correction) / snapshot.anchor) *
        10000) /
      s4PhysBp;
  } else {
    z = (first.c - snapshot.anchor - snapshot.correction) / (2 * snapshot.slow);
  }
  if (!Number.isFinite(z)) throw new RangeError("Invalid opening snapshot");

  const width = first.h - first.l;
  const firstClosePos =
    width > 0 ? (2 * first.c - first.h - first.l) / width : 0;
  const pUp = sigmoid(
    reviewCoef[0] * symClip(z, 5) + reviewCoef[1] * firstClosePos,
  );
  const dir: Direction = pUp >= 0.5 ? 1 : -1;
  const prob = dir === 1 ? pUp : 1 - pUp;
  return {
    z,
    prob,
    side: prob >= reviewProbThreshold ? dir : 0,
  };
}

function resolvedOutcome(prev: Round): Direction | null {
  if (prev.official?.side === 1 || prev.official?.side === -1) {
    return prev.official.side;
  }
  if (
    (prev.proxy === 1 || prev.proxy === -1) &&
    prev.end !== null &&
    Number.isFinite(prev.end)
  ) {
    return prev.proxy;
  }
  return null;
}

/** Official-first next prior count (backward compatible with v1.12.0). */
export function nextPrior(prev: Round | null): ByMode<number> {
  if (!prev) return blank();
  const outcome = resolvedOutcome(prev);
  if (outcome === null) return blank();
  return priorForProxy(prev, outcome);
}

/** Full anti-streak state transition (tracks consecutive misses + last miss direction/time). */
export function nextPriorState(
  prev: Round | null,
  nextT?: number,
): { prior: ByMode<number>; context: ByMode<StreakMeta> } {
  if (!prev) return { prior: blank(), context: blankMeta() };
  if (nextT !== undefined && prev.t + 300 !== nextT) {
    return { prior: blank(), context: blankMeta() };
  }
  const outcome = resolvedOutcome(prev);
  if (outcome === null) return { prior: blank(), context: blankMeta() };
  return priorStateForOutcome(prev, outcome);
}

export function priorStateForOutcome(
  prev: Round,
  outcome: Direction,
): { prior: ByMode<number>; context: ByMode<StreakMeta> } {
  const prior = blank();
  const context = blankMeta();
  for (const mode of modes) {
    const pick = prev.picks[mode];
    const prevMeta = prev.streakMeta?.[mode];
    const before = count(pick.prior);
    const prevMissDir: Signal =
      prevMeta && (prevMeta.lastMissDir === 1 || prevMeta.lastMissDir === -1)
        ? prevMeta.lastMissDir
        : 0;
    const prevMissAt =
      prevMeta && typeof prevMeta.lastMissAt === "number"
        ? prevMeta.lastMissAt
        : null;

    if (pick.side === 0) {
      prior[mode] = before;
      context[mode] = {
        prior: before,
        lastMissDir: prevMissDir,
        lastMissAt: prevMissAt,
      };
    } else if (pick.side === outcome) {
      prior[mode] = 0;
      context[mode] = { prior: 0, lastMissDir: 0, lastMissAt: null };
    } else {
      const nextN = before + 1;
      prior[mode] = nextN;
      context[mode] = {
        prior: nextN,
        lastMissDir: pick.side,
        lastMissAt: prev.t,
      };
    }
  }
  return { prior, context };
}

/** Preserved for pulse5-vps early-signal.ts compatibility. */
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

/**
 * V2.4_ExecGuard: Apply idle time-decay to an execution-aware StreakMeta.
 * Steps prior down by 1 for every `decaySlots` idle 5-minute slots since `lastMissAt`,
 * preventing 24h starvation after a deep losing streak while preserving immediate toxic-regime protection.
 */
export function applyStreakDecay(
  meta: Partial<StreakMeta> | null | undefined,
  nowT: number,
  decaySlots = DEFAULT_EXEC_STREAK_DECAY_SLOTS,
  maxTier = 4,
): StreakMeta {
  const rawPrior = count(meta?.prior ?? 0);
  const lastMissDir: Signal =
    meta?.lastMissDir === 1 || meta?.lastMissDir === -1 ? meta.lastMissDir : 0;
  const lastMissAt =
    typeof meta?.lastMissAt === "number" && Number.isSafeInteger(meta.lastMissAt)
      ? meta.lastMissAt
      : null;
  if (rawPrior <= 0) {
    return { prior: 0, lastMissDir: 0, lastMissAt: null };
  }
  const cap = Math.max(1, count(maxTier));
  if (
    lastMissAt === null ||
    !Number.isSafeInteger(nowT) ||
    !Number.isFinite(decaySlots) ||
    decaySlots <= 0
  ) {
    return {
      prior: Math.min(cap, rawPrior),
      lastMissDir,
      lastMissAt,
    };
  }
  const idleSlots = Math.max(0, Math.floor((nowT - lastMissAt) / 300));
  const steps = Math.floor(idleSlots / Math.floor(decaySlots));
  const decayed = Math.max(0, rawPrior - steps);
  if (decayed <= 0) {
    return { prior: 0, lastMissDir: 0, lastMissAt: null };
  }
  return {
    prior: Math.min(cap, decayed),
    lastMissDir,
    lastMissAt,
  };
}

/**
 * V2.4_ExecGuard: Compute execution-aware anti-streak state directly from settled
 * executed order receipts (prevents untraded >76c spot winners from falsely resetting
 * protection during toxic choppy regimes).
 * Strictly causal: ignores rows with `t >= nowT`; for an in-flight `t === nowT - 300`
 * at pre-open (`u < nowT`) whose official winner is not yet settled, optionally applies
 * a 2.0bp tie-conservative running-TWAP estimate (`prevEst`).
 */
export function execPriorState(
  rows: readonly ExecOrderOutcome[],
  nowT: number,
  options: {
    decaySlots?: number;
    maxTier?: number;
    maxGapSec?: number;
    prevEst?: {
      t: number;
      side: Direction;
      anchor: number;
      twapKnown: number;
      tieGuardBp?: number;
    } | null;
  } = {},
): StreakMeta {
  const decaySlots = options.decaySlots ?? DEFAULT_EXEC_STREAK_DECAY_SLOTS;
  const maxTier = options.maxTier ?? 4;
  const maxGapSec = options.maxGapSec ?? 86400;
  const prevEst = options.prevEst ?? null;

  if (!Array.isArray(rows) || !Number.isSafeInteger(nowT)) {
    return { prior: 0, lastMissDir: 0, lastMissAt: null };
  }

  const filled = rows
    .filter(
      (r) =>
        r &&
        Number.isSafeInteger(r.t) &&
        r.t < nowT &&
        (r.side === 1 || r.side === -1) &&
        (r.status === "matched" || r.assumed === true),
    )
    .sort((a, b) => a.t - b.t);

  let cur: StreakMeta = { prior: 0, lastMissDir: 0, lastMissAt: null };
  let prevRowT: number | null = null;

  for (const row of filled) {
    if (prevRowT !== null && row.t - prevRowT > maxGapSec) {
      cur = { prior: 0, lastMissDir: 0, lastMissAt: null };
    }
    prevRowT = row.t;

    let outcome: Direction | null = null;
    if (row.winner === 1 || row.winner === -1) {
      outcome = row.winner;
    } else if (
      prevEst &&
      row.t === prevEst.t &&
      row.t === nowT - 300 &&
      prevEst.anchor > 0 &&
      prevEst.twapKnown > 0 &&
      Number.isFinite(prevEst.anchor) &&
      Number.isFinite(prevEst.twapKnown)
    ) {
      const tieBp = prevEst.tieGuardBp ?? 2.0;
      const diffBp =
        (Math.abs(prevEst.twapKnown - prevEst.anchor) / prevEst.anchor) * 10000;
      outcome =
        diffBp < tieBp
          ? ((row.side === 1 ? -1 : 1) as Direction)
          : prevEst.twapKnown >= prevEst.anchor
            ? 1
            : -1;
    }
    if (outcome === null) continue;

    if (outcome === row.side) {
      cur = { prior: 0, lastMissDir: 0, lastMissAt: null };
    } else {
      const effBefore = applyStreakDecay(cur, row.t, decaySlots, maxTier).prior;
      cur = {
        prior: Math.min(Math.max(1, count(maxTier)), effBefore + 1),
        lastMissDir: row.side,
        lastMissAt: row.t,
      };
    }
  }

  if (prevRowT !== null && nowT - prevRowT > maxGapSec) {
    return { prior: 0, lastMissDir: 0, lastMissAt: null };
  }
  return applyStreakDecay(cur, nowT, decaySlots, maxTier);
}

/**
 * V2.4_ExecGuard: Dual-Lock anti-streak merger (takes the stricter protection of
 * spot-signal streak and decayed execution-aware streak).
 */
export function mergeDualStreak(
  spot: Partial<StreakMeta> | null | undefined,
  exec: Partial<StreakMeta> | null | undefined,
): StreakMeta {
  const sp = count(spot?.prior ?? 0);
  const ep = count(exec?.prior ?? 0);
  const spDir: Signal =
    spot?.lastMissDir === 1 || spot?.lastMissDir === -1 ? spot.lastMissDir : 0;
  const epDir: Signal =
    exec?.lastMissDir === 1 || exec?.lastMissDir === -1 ? exec.lastMissDir : 0;
  const spAt =
    typeof spot?.lastMissAt === "number" && Number.isSafeInteger(spot.lastMissAt)
      ? spot.lastMissAt
      : null;
  const epAt =
    typeof exec?.lastMissAt === "number" && Number.isSafeInteger(exec.lastMissAt)
      ? exec.lastMissAt
      : null;

  const prior = Math.max(sp, ep);
  if (prior <= 0) return { prior: 0, lastMissDir: 0, lastMissAt: null };

  const lastMissAt =
    spAt !== null && epAt !== null
      ? Math.max(spAt, epAt)
      : epAt !== null
        ? epAt
        : spAt;
  const lastMissDir =
    ep > sp
      ? epDir
      : sp > ep
        ? spDir
        : epAt !== null && (spAt === null || epAt >= spAt)
          ? epDir
          : spDir;
  return { prior, lastMissDir, lastMissAt };
}

/**
 * V2.4_ExecGuard: Re-evaluate `snapshot.picks[mode]` under an execution-aware or
 * dual-lock StreakMeta without mutating the original archive/derive Round object.
 */
export function reEvaluateOpeningPick<T extends Opening>(
  snapshot: T,
  mode: Mode,
  streakMeta: StreakMeta,
): T {
  const prob =
    typeof snapshot.prob === "number" && Number.isFinite(snapshot.prob)
      ? snapshot.prob
      : snapshot.score;
  if (
    !Number.isFinite(prob) ||
    prob <= 0 ||
    prob >= 1 ||
    !Number.isFinite(snapshot.z)
  ) {
    return snapshot;
  }
  const rule = modeRules[mode];
  const n = count(streakMeta.prior);
  const tier = Math.min(rule.pLevels.length - 1, n);
  const side = direction(snapshot.z);
  const az = Math.abs(snapshot.z);
  const sameDirPenalty =
    n >= 1 && streakMeta.lastMissDir === side ? rule.sameDirBump : 0;
  const need = rule.pLevels[tier] + sameDirPenalty;
  const zNeed = rule.zLevels[tier];
  const slotsSinceMiss =
    streakMeta.lastMissAt !== null
      ? Math.floor((snapshot.t - streakMeta.lastMissAt) / 300)
      : 999999;

  const oppWickRatio =
    typeof snapshot.oppWickRatio === "number" &&
    Number.isFinite(snapshot.oppWickRatio)
      ? snapshot.oppWickRatio
      : 0;
  const flips15 =
    typeof snapshot.flips15 === "number" && Number.isFinite(snapshot.flips15)
      ? snapshot.flips15
      : 0;
  const existingVeto = snapshot.picks[mode]?.veto ?? null;

  let veto: string | null = null;
  if (n >= 2 && slotsSinceMiss <= rule.cooldownAfter2) {
    veto = "cooldown";
  } else if (existingVeto === "head_conflict") {
    veto = "head_conflict";
  } else if (az > rule.maxZ) {
    veto = "extreme_spike";
  } else if (az < zNeed) {
    veto = "low_z";
  } else if (oppWickRatio > rule.maxOppWick) {
    veto = "opp_wick";
  } else if (flips15 > rule.maxFlips) {
    veto = "whipsaw_chop";
  } else if (prob < need) {
    veto = "low_prob";
  }

  return {
    ...snapshot,
    picks: {
      ...snapshot.picks,
      [mode]: {
        side: veto === null ? side : 0,
        prior: n,
        need,
        veto,
      },
    },
    ...(snapshot.streakMeta
      ? {
          streakMeta: {
            ...snapshot.streakMeta,
            [mode]: { ...streakMeta, prior: n },
          },
        }
      : {}),
  };
}

/** Polymarket crypto_btc_5m_15m_fees parabolic taker fee per share: rate * p * (1 - p). */
export function polymarketTakerFee(price: number, rate = 0.05): number {
  if (!Number.isFinite(price) || price <= 0 || price >= 1 || rate <= 0)
    return 0;
  return rate * price * (1 - price);
}

export type OrderbookEvaluation = {
  allowed: boolean;
  reason: string;
  side: Signal;
  prob: number;
  marketMid: number | null;
  posteriorProb: number | null;
  makerConditionalProb?: number | null;
  modelDivergence: number | null;
  bestAsk: number | null;
  vwapAsk: number | null;
  depthUsd: number;
  sharesAtVwap: number;
  takerFeePerShare: number;
  effectiveCost: number | null;
  netEdgeTaker: number | null;
  spotNetEdgeTaker?: number | null;
  expectedRoiTaker: number | null;
  recommendedMaxTakerPrice: number | null;
  recommendedMakerLimitPrice: number | null;
};

export type OrderRouteDecision = {
  route: "fok" | "gtd" | "skip";
  reason: string;
  side: Signal;
  probSpot: number;
  marketMid: number | null;
  posteriorProb: number | null;
  makerConditionalProb: number | null;
  modelDivergence: number | null;
  fokEval: OrderbookEvaluation | null;
  gtdEval: OrderbookEvaluation | null;
  recommendedLimitPrice: number | null;
  recommendedTtlSec: number | null;
};

function solveMaxTakerPrice(
  prob: number,
  minEdge: number,
  feeRate: number,
  maxBuyPrice: number,
) {
  const targetEff = Math.max(0.01, prob - minEdge);
  let recMaxTaker = targetEff;
  for (let i = 0; i < 8; i++) {
    const f =
      recMaxTaker + feeRate * recMaxTaker * (1 - recMaxTaker) - targetEff;
    const df = 1 + feeRate * (1 - 2 * recMaxTaker);
    recMaxTaker -= f / df;
  }
  return Math.min(maxBuyPrice, Math.floor(recMaxTaker * 100) / 100);
}

function freshBook(
  now: number | undefined,
  timestamp: number | undefined,
  maxAge: number,
) {
  return (
    typeof now === "number" &&
    Number.isFinite(now) &&
    typeof timestamp === "number" &&
    Number.isFinite(timestamp) &&
    Number.isFinite(maxAge) &&
    maxAge >= 0 &&
    now - timestamp <= maxAge &&
    timestamp - now <= 2
  );
}

function resolveFeeRate(market: MarketSnapshot): number | null {
  if (!market.fee) return null;
  if (
    market.fee.exponent !== 1 ||
    !Number.isFinite(market.fee.rate) ||
    market.fee.rate < 0 ||
    market.fee.rate > 1
  )
    return null;
  return market.fee.rate;
}

function inferMarketMid(
  book: MarketSnapshot["up"],
  bestAsk: number | null,
): number | null {
  const bids = Array.isArray(book.bids)
    ? book.bids
        .filter(
          (lv) =>
            Number.isFinite(lv.price) &&
            lv.price > 0 &&
            lv.price < 1 &&
            Number.isFinite(lv.size) &&
            lv.size > 0,
        )
        .sort((a, b) => b.price - a.price)
    : [];
  const bestBid = bids[0]?.price ?? null;
  if (bestBid !== null && bestAsk !== null && bestBid < bestAsk) {
    return (bestBid + bestAsk) / 2;
  }
  if (bestAsk !== null) return Math.max(0.01, bestAsk - 0.01);
  if (bestBid !== null) return bestBid;
  return null;
}

export function bayesianPosteriorProb(
  modelProb: number,
  marketMid: number,
  mktWeight = DEFAULT_BAYESIAN_MKT_WEIGHT,
): number {
  if (
    !Number.isFinite(modelProb) ||
    !Number.isFinite(marketMid) ||
    marketMid <= 0 ||
    marketMid >= 1
  ) {
    return modelProb;
  }
  const w = clip(mktWeight, 0, 1);
  if (w === 0) return modelProb;
  if (w === 1) return marketMid;
  return sigmoid((1 - w) * logitFn(modelProb) + w * logitFn(marketMid));
}

/**
 * Conditional win probability given a resting passive Maker fill (applies empirical
 * log-odds adverse-selection haircut; 0 leaves posterior unchanged).
 */
export function makerConditionalProb(
  posteriorProb: number,
  adverseHaircut = DEFAULT_MAKER_ADVERSE_HAIRCUT,
): number {
  if (
    !Number.isFinite(posteriorProb) ||
    posteriorProb <= 0 ||
    posteriorProb >= 1
  ) {
    return posteriorProb;
  }
  const hc =
    Number.isFinite(adverseHaircut) && adverseHaircut > 0 ? adverseHaircut : 0;
  return sigmoid(logitFn(posteriorProb) - hc);
}

function resolveTick(market: MarketSnapshot): number {
  const n = Number(market.tick);
  return Number.isFinite(n) && n > 0 && n < 0.5 ? n : 0.01;
}

function snapDownTick(price: number, tick: number): number {
  const scale = Math.round(1 / tick);
  if (scale > 0 && Math.abs(scale * tick - 1) < 1e-9) {
    return Math.floor(price * scale + 1e-9) / scale;
  }
  return Math.floor(price / tick + 1e-9) * tick;
}

/**
 * Monotone Bayesian Posterior & Adverse-Selection Guarded EV Gate for Polymarket BTC 5m CLOB (FOK taker path).
 * Pools V2.2 spot probability with live marketMid via convex log-odds weight (default 0.45),
 * sweeps real asks for planned stakeUsd, enforces minMarketProb (market agreement) and
 * maxModelDivergence (stale-quote reversal trap guard), deducts parabolic taker fee,
 * and enforces net post-fee EV >= minEdge.
 */
export function evaluateOrderbook(
  snapshot: Opening | null,
  mode: Mode,
  market: MarketSnapshot | null,
  options: {
    stakeUsd?: number;
    minEdge?: number;
    maxBuyPrice?: number;
    maxBookAgeSec?: number;
    makerDiscount?: number;
    minMarketProb?: number;
    maxModelDivergence?: number;
    bayesianMktWeight?: number;
  } = {},
): OrderbookEvaluation {
  const stakeUsd = options.stakeUsd ?? 100;
  const bayesianMktWeight =
    options.bayesianMktWeight ?? DEFAULT_BAYESIAN_MKT_WEIGHT;
  const minEdge = options.minEdge ?? DEFAULT_MIN_FOK_EDGE;
  const maxBuyPrice = options.maxBuyPrice ?? 0.76;
  const maxBookAgeSec = options.maxBookAgeSec ?? 5;
  const makerDiscount = options.makerDiscount ?? 0.02;
  const minMarketProb = options.minMarketProb ?? DEFAULT_MIN_MARKET_PROB;
  const maxModelDivergence =
    options.maxModelDivergence ?? DEFAULT_MAX_MODEL_DIVERGENCE;

  const prob =
    snapshot && typeof snapshot.prob === "number" ? snapshot.prob : NaN;

  const reject = (
    reason: string,
    extra: Partial<OrderbookEvaluation> = {},
  ): OrderbookEvaluation => ({
    allowed: false,
    reason,
    side: snapshot?.picks[mode]?.side ?? 0,
    prob: Number.isFinite(prob) ? prob : 0,
    marketMid: null,
    posteriorProb: null,
    makerConditionalProb: null,
    modelDivergence: null,
    bestAsk: null,
    vwapAsk: null,
    depthUsd: 0,
    sharesAtVwap: 0,
    takerFeePerShare: 0,
    effectiveCost: null,
    netEdgeTaker: null,
    spotNetEdgeTaker: null,
    expectedRoiTaker: null,
    recommendedMaxTakerPrice: null,
    recommendedMakerLimitPrice: null,
    ...extra,
  });

  if (!snapshot) return reject("no_snapshot");
  const pick = snapshot.picks[mode];
  if (!pick || pick.side === 0)
    return reject(pick?.veto ? `signal_veto:${pick.veto}` : "no_signal");
  if (!Number.isFinite(prob) || prob <= 0 || prob >= 1)
    return reject("missing_prob");
  if (!market || market.t !== snapshot.t) return reject("market_mismatch");

  const book = pick.side === 1 ? market.up : market.down;
  if (!book || !Array.isArray(book.asks) || book.asks.length === 0) {
    return reject("empty_book");
  }
  if (!freshBook(market.now, book.timestamp, maxBookAgeSec)) {
    return reject("stale_book");
  }

  const asks = [...book.asks]
    .filter(
      (lv) =>
        Number.isFinite(lv.price) &&
        lv.price > 0 &&
        lv.price < 1 &&
        Number.isFinite(lv.size) &&
        lv.size > 0,
    )
    .sort((a, b) => a.price - b.price);
  if (asks.length === 0) return reject("invalid_asks");

  const feeRate = resolveFeeRate(market);
  if (feeRate === null) return reject("unknown_fee");

  const tick = resolveTick(market);
  const bestAsk = asks[0].price;
  const marketMid = inferMarketMid(book, bestAsk);
  const modelDivergence = marketMid !== null ? prob - marketMid : null;
  const posteriorProb =
    marketMid !== null
      ? bayesianPosteriorProb(prob, marketMid, bayesianMktWeight)
      : prob;
  const evalProb = posteriorProb;
  const mkrCond = makerConditionalProb(posteriorProb);

  const recMaxTaker = solveMaxTakerPrice(
    evalProb,
    minEdge,
    feeRate,
    maxBuyPrice,
  );
  const recMakerLimit = Math.max(
    tick,
    snapDownTick(Math.min(maxBuyPrice, bestAsk - makerDiscount, mkrCond), tick),
  );

  if (marketMid !== null && minMarketProb > 0 && marketMid < minMarketProb) {
    return reject("market_disagrees", {
      bestAsk,
      marketMid,
      posteriorProb,
      makerConditionalProb: mkrCond,
      modelDivergence,
      recommendedMaxTakerPrice: recMaxTaker,
      recommendedMakerLimitPrice: recMakerLimit,
    });
  }
  if (
    modelDivergence !== null &&
    maxModelDivergence < 1 &&
    modelDivergence > maxModelDivergence
  ) {
    return reject("toxic_divergence", {
      bestAsk,
      marketMid,
      posteriorProb,
      makerConditionalProb: mkrCond,
      modelDivergence,
      recommendedMaxTakerPrice: recMaxTaker,
      recommendedMakerLimitPrice: recMakerLimit,
    });
  }

  let remainingUsd = stakeUsd;
  let totalShares = 0;
  let totalNotional = 0;
  let totalFees = 0;
  let availableDepthUsd = 0;
  for (const lv of asks) {
    if (lv.price > maxBuyPrice) break;
    const lvUsd = lv.price * lv.size;
    availableDepthUsd += lvUsd;
    if (remainingUsd > 1e-8) {
      const spend = Math.min(remainingUsd, lvUsd);
      // The parabolic fee is nonlinear. Weight fees by shares at each fill.
      const filled = spend / lv.price;
      totalShares += filled;
      totalFees += filled * polymarketTakerFee(lv.price, feeRate);
      totalNotional += spend;
      remainingUsd -= spend;
    }
  }

  if (bestAsk > maxBuyPrice) {
    return reject("price_above_max", {
      bestAsk,
      marketMid,
      posteriorProb,
      makerConditionalProb: mkrCond,
      modelDivergence,
      depthUsd: availableDepthUsd,
      recommendedMaxTakerPrice: recMaxTaker,
      recommendedMakerLimitPrice: recMakerLimit,
    });
  }
  if (remainingUsd > 1e-6 || totalShares <= 0) {
    return reject("insufficient_depth", {
      bestAsk,
      marketMid,
      posteriorProb,
      makerConditionalProb: mkrCond,
      modelDivergence,
      depthUsd: availableDepthUsd,
      recommendedMaxTakerPrice: recMaxTaker,
      recommendedMakerLimitPrice: recMakerLimit,
    });
  }
  const minSize = market.minSize ?? 5;
  if (totalShares < minSize) {
    return reject("below_min_size", {
      bestAsk,
      marketMid,
      posteriorProb,
      makerConditionalProb: mkrCond,
      modelDivergence,
      vwapAsk: totalNotional / totalShares,
      depthUsd: availableDepthUsd,
      sharesAtVwap: totalShares,
      recommendedMaxTakerPrice: recMaxTaker,
      recommendedMakerLimitPrice: recMakerLimit,
    });
  }

  const vwapAsk = totalNotional / totalShares;
  const takerFeePerShare = totalFees / totalShares;
  const effectiveCost = vwapAsk + takerFeePerShare;
  const netEdgeTaker = evalProb - effectiveCost;
  const spotNetEdgeTaker = prob - effectiveCost;
  const expectedRoiTaker = (evalProb / effectiveCost - 1) * 100;

  if (netEdgeTaker < minEdge) {
    return reject("insufficient_ev", {
      bestAsk,
      marketMid,
      posteriorProb,
      makerConditionalProb: mkrCond,
      modelDivergence,
      vwapAsk,
      depthUsd: availableDepthUsd,
      sharesAtVwap: totalShares,
      takerFeePerShare,
      effectiveCost,
      netEdgeTaker,
      spotNetEdgeTaker,
      expectedRoiTaker,
      recommendedMaxTakerPrice: recMaxTaker,
      recommendedMakerLimitPrice: recMakerLimit,
    });
  }

  return {
    allowed: true,
    reason: "ok",
    side: pick.side,
    prob,
    marketMid,
    posteriorProb,
    makerConditionalProb: mkrCond,
    modelDivergence,
    bestAsk,
    vwapAsk,
    depthUsd: availableDepthUsd,
    sharesAtVwap: totalShares,
    takerFeePerShare,
    effectiveCost,
    netEdgeTaker,
    spotNetEdgeTaker,
    expectedRoiTaker,
    recommendedMaxTakerPrice: recMaxTaker,
    recommendedMakerLimitPrice: recMakerLimit,
  };
}

/**
 * Monotone Bayesian Posterior & Adverse-Selection Guarded EV bound for resting GTD limit orders.
 * - When `passiveMaker: true` AND limitPrice is strictly below bestAsk (non-marketable 0% Maker fee),
 *   applies empirical Maker adverse-selection haircut (`makerAdverseHaircut`, default 0.10 logit)
 *   and evaluates `makerConditionalProb - limitPrice >= minEdge`.
 * - Otherwise conservatively bounds effective cost by `limitPrice + takerFee(limitPrice)`.
 */
export function evaluateGtdLimit(
  snapshot: Opening | null,
  mode: Mode,
  market: MarketSnapshot | null,
  limitPrice: number,
  options: {
    stakeUsd?: number;
    minEdge?: number;
    maxBookAgeSec?: number;
    makerDiscount?: number;
    minMarketProb?: number;
    maxModelDivergence?: number;
    bayesianMktWeight?: number;
    passiveMaker?: boolean;
    makerAdverseHaircut?: number;
  } = {},
): OrderbookEvaluation {
  const stakeUsd = options.stakeUsd ?? 100;
  const bayesianMktWeight =
    options.bayesianMktWeight ?? DEFAULT_BAYESIAN_MKT_WEIGHT;
  const passiveMaker = options.passiveMaker === true;
  const minEdge =
    options.minEdge ??
    (passiveMaker ? DEFAULT_MIN_MAKER_EDGE : DEFAULT_MIN_FOK_EDGE);
  const maxBookAgeSec = options.maxBookAgeSec ?? 5;
  const makerDiscount = options.makerDiscount ?? DEFAULT_MAKER_OFFSET;
  const minMarketProb = options.minMarketProb ?? DEFAULT_MIN_MARKET_PROB;
  const maxModelDivergence =
    options.maxModelDivergence ?? DEFAULT_MAX_MODEL_DIVERGENCE;
  const adverseHaircut =
    options.makerAdverseHaircut ??
    (passiveMaker ? DEFAULT_MAKER_ADVERSE_HAIRCUT : 0);

  const prob =
    snapshot && typeof snapshot.prob === "number" ? snapshot.prob : NaN;

  const reject = (
    reason: string,
    extra: Partial<OrderbookEvaluation> = {},
  ): OrderbookEvaluation => ({
    allowed: false,
    reason,
    side: snapshot?.picks[mode]?.side ?? 0,
    prob: Number.isFinite(prob) ? prob : 0,
    marketMid: null,
    posteriorProb: null,
    makerConditionalProb: null,
    modelDivergence: null,
    bestAsk: null,
    vwapAsk: null,
    depthUsd: 0,
    sharesAtVwap: 0,
    takerFeePerShare: 0,
    effectiveCost: null,
    netEdgeTaker: null,
    spotNetEdgeTaker: null,
    expectedRoiTaker: null,
    recommendedMaxTakerPrice: null,
    recommendedMakerLimitPrice: null,
    ...extra,
  });

  if (!snapshot) return reject("no_snapshot");
  const pick = snapshot.picks[mode];
  if (!pick || pick.side === 0)
    return reject(pick?.veto ? `signal_veto:${pick.veto}` : "no_signal");
  if (!Number.isFinite(prob) || prob <= 0 || prob >= 1)
    return reject("missing_prob");
  if (!market || market.t !== snapshot.t) return reject("market_mismatch");
  if (!Number.isFinite(limitPrice) || limitPrice <= 0 || limitPrice >= 1)
    return reject("invalid_limit");

  const book = pick.side === 1 ? market.up : market.down;
  if (!book) return reject("empty_book");
  if (!freshBook(market.now, book.timestamp, maxBookAgeSec)) {
    return reject("stale_book");
  }

  const feeRate = resolveFeeRate(market);
  if (feeRate === null) return reject("unknown_fee");

  const tick = resolveTick(market);
  const asks = Array.isArray(book.asks)
    ? [...book.asks]
        .filter(
          (lv) =>
            Number.isFinite(lv.price) &&
            lv.price > 0 &&
            lv.price < 1 &&
            Number.isFinite(lv.size) &&
            lv.size > 0,
        )
        .sort((a, b) => a.price - b.price)
    : [];
  const bestAsk = asks[0]?.price ?? null;
  const marketMid = inferMarketMid(book, bestAsk);
  // A passive quote needs an observed ask and a known zero Maker fee.
  // Ordinary GTD keeps its conservative limit-price bound on thin books.
  if (passiveMaker && bestAsk === null) return reject("empty_book");
  if (passiveMaker && feeRate > 0 && market.fee?.takerOnly !== true)
    return reject("unknown_fee");
  const refProb = marketMid ?? limitPrice;
  const modelDivergence = prob - refProb;
  const posteriorProb = bayesianPosteriorProb(prob, refProb, bayesianMktWeight);
  const mkrCond = makerConditionalProb(posteriorProb, adverseHaircut);
  const isStrictMaker =
    passiveMaker && bestAsk !== null && limitPrice <= bestAsk - tick + 1e-9;

  const recMaxTaker = solveMaxTakerPrice(posteriorProb, minEdge, feeRate, 0.99);
  const recMakerLimit = Math.max(
    tick,
    snapDownTick(
      Math.min(
        bestAsk !== null ? bestAsk - makerDiscount : limitPrice,
        mkrCond,
      ),
      tick,
    ),
  );

  if (minMarketProb > 0 && refProb < minMarketProb) {
    return reject("market_disagrees", {
      bestAsk,
      marketMid,
      posteriorProb,
      makerConditionalProb: mkrCond,
      modelDivergence,
      recommendedMaxTakerPrice: recMaxTaker,
      recommendedMakerLimitPrice: recMakerLimit,
    });
  }
  if (maxModelDivergence < 1 && modelDivergence > maxModelDivergence) {
    return reject("toxic_divergence", {
      bestAsk,
      marketMid,
      posteriorProb,
      makerConditionalProb: mkrCond,
      modelDivergence,
      recommendedMaxTakerPrice: recMaxTaker,
      recommendedMakerLimitPrice: recMakerLimit,
    });
  }
  if (passiveMaker && !isStrictMaker) {
    return reject("limit_crosses_ask", {
      bestAsk,
      marketMid,
      posteriorProb,
      makerConditionalProb: mkrCond,
      modelDivergence,
      recommendedMaxTakerPrice: recMaxTaker,
      recommendedMakerLimitPrice: recMakerLimit,
    });
  }

  const depthUsd = asks.reduce(
    (sum, lv) => (lv.price <= limitPrice ? sum + lv.price * lv.size : sum),
    0,
  );
  const takerFeePerShare = isStrictMaker
    ? 0
    : polymarketTakerFee(limitPrice, feeRate);
  const effectiveCost = limitPrice + takerFeePerShare;
  const evalProb = isStrictMaker ? mkrCond : posteriorProb;
  const netEdgeTaker = evalProb - effectiveCost;
  const spotNetEdgeTaker = prob - effectiveCost;
  const expectedRoiTaker = (evalProb / effectiveCost - 1) * 100;
  const sharesAtVwap = stakeUsd / limitPrice;
  const minSize = market.minSize ?? 5;

  if (sharesAtVwap < minSize) {
    return reject("below_min_size", {
      bestAsk,
      marketMid,
      posteriorProb,
      makerConditionalProb: mkrCond,
      modelDivergence,
      vwapAsk: limitPrice,
      depthUsd,
      sharesAtVwap,
      takerFeePerShare,
      effectiveCost,
      netEdgeTaker,
      spotNetEdgeTaker,
      expectedRoiTaker,
      recommendedMaxTakerPrice: recMaxTaker,
      recommendedMakerLimitPrice: recMakerLimit,
    });
  }

  if (netEdgeTaker < minEdge) {
    return reject("insufficient_ev", {
      bestAsk,
      marketMid,
      posteriorProb,
      makerConditionalProb: mkrCond,
      modelDivergence,
      vwapAsk: limitPrice,
      depthUsd,
      sharesAtVwap,
      takerFeePerShare,
      effectiveCost,
      netEdgeTaker,
      spotNetEdgeTaker,
      expectedRoiTaker,
      recommendedMaxTakerPrice: recMaxTaker,
      recommendedMakerLimitPrice: recMakerLimit,
    });
  }

  return {
    allowed: true,
    reason: "ok",
    side: pick.side,
    prob,
    marketMid,
    posteriorProb,
    makerConditionalProb: mkrCond,
    modelDivergence,
    bestAsk,
    vwapAsk: limitPrice,
    depthUsd,
    sharesAtVwap,
    takerFeePerShare,
    effectiveCost,
    netEdgeTaker,
    spotNetEdgeTaker,
    expectedRoiTaker,
    recommendedMaxTakerPrice: recMaxTaker,
    recommendedMakerLimitPrice: recMakerLimit,
  };
}

/**
 * Pulse5 v2.2.0 Hybrid FOK / GTD Maker Execution Router:
 *   1) Enforces signal validity, freshness, fee validity, and toxic adverse-selection guards
 *      (market_disagrees < minMarketProb, toxic_divergence > maxModelDivergence).
 *   2) FOK channel (in "fok" or "hybrid"): immediately takes liquidity when Bayes posterior
 *      clears ask VWAP + parabolic taker fee by >= minEdgeFok.
 *   3) GTD Maker channel (in "gtd" or as fallback in "hybrid"): places a strictly non-marketable
 *      passive limit at min(maxBuyPrice, floor((bestAsk - makerOffset)/tick)*tick) with 0% Maker
 *      fee and short TTL (default 45s), after applying empirical adverse-selection haircut
 *      (default 0.10 logit). In "hybrid", disables passive Maker when prior >= noMakerAfterLosses
 *      (default 2) to prevent falling-knife fills during losing streaks.
 */
export function routeOrder(
  snapshot: Opening | null,
  mode: Mode,
  market: MarketSnapshot | null,
  options: {
    routerMode?: RouterMode;
    stakeUsd?: number;
    maxBuyPrice?: number;
    maxBookAgeSec?: number;
    minEdgeFok?: number;
    minEdgeMaker?: number;
    makerOffset?: number;
    makerTtlSec?: number;
    makerAdverseHaircut?: number;
    noMakerAfterLosses?: number;
    minMarketProb?: number;
    maxModelDivergence?: number;
    bayesianMktWeight?: number;
  } = {},
): OrderRouteDecision {
  const routerMode: RouterMode = options.routerMode ?? "hybrid";
  const stakeUsd = options.stakeUsd ?? 100;
  const maxBuyPrice = options.maxBuyPrice ?? 0.76;
  const maxBookAgeSec = options.maxBookAgeSec ?? 5;
  const minEdgeFok = options.minEdgeFok ?? DEFAULT_MIN_FOK_EDGE;
  const minEdgeMaker = options.minEdgeMaker ?? DEFAULT_MIN_MAKER_EDGE;
  const makerOffset = options.makerOffset ?? DEFAULT_MAKER_OFFSET;
  const makerTtlSec = options.makerTtlSec ?? DEFAULT_MAKER_TTL_SEC;
  const makerAdverseHaircut =
    options.makerAdverseHaircut ?? DEFAULT_MAKER_ADVERSE_HAIRCUT;
  const noMakerAfterLosses =
    options.noMakerAfterLosses ?? DEFAULT_NO_MAKER_AFTER_LOSSES;
  const minMarketProb = options.minMarketProb ?? DEFAULT_MIN_MARKET_PROB;
  const maxModelDivergence =
    options.maxModelDivergence ?? DEFAULT_MAX_MODEL_DIVERGENCE;
  const bayesianMktWeight =
    options.bayesianMktWeight ?? DEFAULT_BAYESIAN_MKT_WEIGHT;

  const probSpot =
    snapshot &&
    typeof snapshot.prob === "number" &&
    Number.isFinite(snapshot.prob)
      ? snapshot.prob
      : 0;
  const side: Signal = snapshot?.picks[mode]?.side ?? 0;

  const skip = (
    reason: string,
    extra: Partial<OrderRouteDecision> = {},
  ): OrderRouteDecision => ({
    route: "skip",
    reason,
    side,
    probSpot,
    marketMid: null,
    posteriorProb: null,
    makerConditionalProb: null,
    modelDivergence: null,
    fokEval: null,
    gtdEval: null,
    recommendedLimitPrice: null,
    recommendedTtlSec: null,
    ...extra,
  });

  if (!snapshot) return skip("no_snapshot");
  const pick = snapshot.picks[mode];
  if (!pick || pick.side === 0) {
    return skip(pick?.veto ? `signal_veto:${pick.veto}` : "no_signal");
  }
  if (!Number.isFinite(probSpot) || probSpot <= 0 || probSpot >= 1) {
    return skip("missing_prob");
  }
  if (!market || market.t !== snapshot.t) return skip("market_mismatch");

  let fokEval: OrderbookEvaluation | null = null;
  if (routerMode === "fok" || routerMode === "hybrid") {
    fokEval = evaluateOrderbook(snapshot, mode, market, {
      stakeUsd,
      minEdge: minEdgeFok,
      maxBuyPrice,
      maxBookAgeSec,
      makerDiscount: makerOffset,
      minMarketProb,
      maxModelDivergence,
      bayesianMktWeight,
    });
    if (fokEval.allowed) {
      return {
        route: "fok",
        reason: "ok_fok",
        side: pick.side,
        probSpot,
        marketMid: fokEval.marketMid,
        posteriorProb: fokEval.posteriorProb,
        makerConditionalProb: fokEval.makerConditionalProb ?? null,
        modelDivergence: fokEval.modelDivergence,
        fokEval,
        gtdEval: null,
        recommendedLimitPrice: fokEval.vwapAsk,
        recommendedTtlSec: null,
      };
    }
    // Fatal / toxic rejections block BOTH FOK and GTD channels!
    if (
      routerMode === "fok" ||
      [
        "market_disagrees",
        "toxic_divergence",
        "stale_book",
        "unknown_fee",
        "market_mismatch",
        "missing_prob",
        "no_snapshot",
        "no_signal",
      ].includes(fokEval.reason) ||
      fokEval.reason.startsWith("signal_veto:")
    ) {
      return skip(fokEval.reason, {
        marketMid: fokEval.marketMid,
        posteriorProb: fokEval.posteriorProb,
        makerConditionalProb: fokEval.makerConditionalProb ?? null,
        modelDivergence: fokEval.modelDivergence,
        fokEval,
      });
    }
  }

  // GTD Maker channel (pure GTD or Hybrid fallback when FOK was blocked by fee/price/depth)
  if (routerMode === "hybrid" && pick.prior >= noMakerAfterLosses) {
    return skip("streak_no_maker", {
      marketMid: fokEval?.marketMid ?? null,
      posteriorProb: fokEval?.posteriorProb ?? null,
      makerConditionalProb: fokEval?.makerConditionalProb ?? null,
      modelDivergence: fokEval?.modelDivergence ?? null,
      fokEval,
    });
  }

  const book = pick.side === 1 ? market.up : market.down;
  if (!book) return skip("empty_book", { fokEval });
  const tick = resolveTick(market);
  const asks = Array.isArray(book.asks)
    ? [...book.asks]
        .filter(
          (lv) =>
            Number.isFinite(lv.price) &&
            lv.price > 0 &&
            lv.price < 1 &&
            Number.isFinite(lv.size) &&
            lv.size > 0,
        )
        .sort((a, b) => a.price - b.price)
    : [];
  const bestAsk = asks[0]?.price ?? null;
  const marketMid = inferMarketMid(book, bestAsk);
  if (bestAsk === null) return skip("empty_book", { fokEval });

  // Compute strictly non-marketable passive Maker limit price snapped down to tick
  let limitPrice = snapDownTick(
    Math.min(maxBuyPrice, bestAsk - makerOffset),
    tick,
  );
  if (limitPrice >= bestAsk - 1e-9) {
    limitPrice = snapDownTick(bestAsk - tick, tick);
  }
  const minMakerFloor = Math.max(0.5, minMarketProb);
  if (limitPrice < minMakerFloor || limitPrice > maxBuyPrice) {
    return skip("maker_limit_out_of_range", {
      marketMid,
      posteriorProb: fokEval?.posteriorProb ?? null,
      makerConditionalProb: fokEval?.makerConditionalProb ?? null,
      modelDivergence: fokEval?.modelDivergence ?? null,
      fokEval,
    });
  }

  const gtdEval = evaluateGtdLimit(snapshot, mode, market, limitPrice, {
    stakeUsd,
    minEdge: minEdgeMaker,
    maxBookAgeSec,
    makerDiscount: makerOffset,
    minMarketProb,
    maxModelDivergence,
    bayesianMktWeight,
    passiveMaker: true,
    makerAdverseHaircut,
  });

  if (gtdEval.allowed) {
    return {
      route: "gtd",
      reason: "ok_gtd_maker",
      side: pick.side,
      probSpot,
      marketMid: gtdEval.marketMid,
      posteriorProb: gtdEval.posteriorProb,
      makerConditionalProb: gtdEval.makerConditionalProb ?? null,
      modelDivergence: gtdEval.modelDivergence,
      fokEval,
      gtdEval,
      recommendedLimitPrice: limitPrice,
      recommendedTtlSec: makerTtlSec,
    };
  }

  return skip(gtdEval.reason, {
    marketMid: gtdEval.marketMid ?? fokEval?.marketMid ?? null,
    posteriorProb: gtdEval.posteriorProb ?? fokEval?.posteriorProb ?? null,
    makerConditionalProb:
      gtdEval.makerConditionalProb ?? fokEval?.makerConditionalProb ?? null,
    modelDivergence:
      gtdEval.modelDivergence ?? fokEval?.modelDivergence ?? null,
    fokEval,
    gtdEval,
  });
}

const validSecBar = (b: SecBar) =>
  b &&
  [b.t, b.o, b.h, b.l, b.c].every(Number.isFinite) &&
  Number.isSafeInteger(b.t) &&
  b.l > 0 &&
  b.l <= Math.min(b.o, b.c) &&
  b.h >= Math.max(b.o, b.c) &&
  (b.v === undefined || (Number.isFinite(b.v) && b.v >= 0));

/**
 * Exact 1-second running 60s-TWAP pre-open signal (V2.3_PreOpenHybrid).
 * Strictly causal:
 *   - prior60Bars: 60 closed 1m bars in [t - 3660, t - 60)
 *   - secBars: k contiguous 1s bars in [t - 60, t + dSec), 10 <= k <= 60 (dSec = k - 60)
 * Computes exact partial-TWAP drift mu(u) = (k/60)*(S(u) - TWAP_known) and exact
 * Chainlink 60s-TWAP variance factor V(x) = 13/3 + x - x^2 + x^3/3 (x = tau/60),
 * calibrated via the 29,063-round Dev monotone logistic + 5-tier official-first anti-streak.
 */
export function preOpenOpening(
  t: number,
  prior60Bars: Bar[],
  secBars: SecBar[],
  prior = 0,
  streakMeta?: Partial<StreakMeta> | null,
  options: {
    zBase?: number;
    zStep?: number;
    maxZ?: number;
    pBase?: number;
    pStep?: number;
    sameDirBump?: number;
    maxOppWick?: number;
    maxFlips?: number;
    cooldownAfter2?: number;
    /**
     * Enable Dev-frozen time-decaying early-bird thresholds & TWAP-unlock calibration
     * haircut for tau = -dSec >= 3s (defaults to `tau > 3` so legacy Route-1a @ t=-3s
     * stays bit-identical while tau >= 4s ALWAYS fails closed; pass `true` for early20s).
     */
    earlyDecay?: boolean;
    earlyZExtra20?: number;
    earlyPExtra20?: number;
    earlyPHaircut20?: number;
    earlyMaxOppWick?: number;
  } = {},
): PreOpenSignal | null {
  if (!Number.isSafeInteger(t) || t % 300 !== 0 || prior60Bars.length !== 60)
    return null;
  if (!prior60Bars.every((b, i) => validBar(b) && b.t === t - (61 - i) * 60))
    return null;
  const k = secBars.length;
  if (k < 10 || k > 60) return null;
  if (!secBars.every((b, i) => validSecBar(b) && b.t === t - 60 + i))
    return null;

  const close = prior60Bars.map((b) => b.c);
  const d1m = close.slice(1).map((c, i) => c - close[i]); // 59 diffs strictly < t-60s
  const slow = Math.sqrt(mean(d1m.map((d) => d * d)));
  if (!(slow > 0) || !Number.isFinite(slow)) return null;
  const fast = Math.sqrt(mean(d1m.slice(-12).map((d) => d * d)));

  const gk2 = prior60Bars.map((b) => {
    const hl = b.h - b.l;
    const co = b.c - b.o;
    return Math.max(1e-12, 0.5 * hl * hl - GK_BODY_COEF * co * co);
  });
  const gk60 = Math.sqrt(mean(gk2));
  const gk12 = Math.sqrt(mean(gk2.slice(-12)));
  const scaleCc = Math.max(0.5 * slow, 0.6 * fast + 0.4 * slow);
  const scaleGk = Math.max(0.5 * gk60, 0.6 * gk12 + 0.4 * gk60);
  const scaleHyb = 0.5 * scaleCc + 0.5 * scaleGk;

  let twapSum = 0;
  let barH = -Infinity;
  let barL = Infinity;
  for (let i = 0; i < k; i++) {
    const b = secBars[i];
    twapSum += 0.25 * (b.o + b.h + b.l + b.c);
    if (b.h > barH) barH = b.h;
    if (b.l < barL) barL = b.l;
  }
  const twapKnown = twapSum / k;
  const spotNow = secBars[k - 1].c;
  const barO = secBars[0].o;
  if (!(twapKnown > 0) || !(spotNow > 0)) return null;

  const dSec = k - 60;
  const tau = -dSec;
  const x = tau / 60;
  const muTwap = (k / 60) * (spotNow - twapKnown);
  const correction = 0.04 * symClip(close[59] - close[55], 4 * slow);

  const scBp = (scaleHyb / twapKnown) * 10000;
  const scalePhys =
    (Math.pow(scBp, VOL_PHYS_GAMMA) *
      Math.pow(VOL_PHYS_PIVOT_BP, 1 - VOL_PHYS_GAMMA) *
      twapKnown) /
    10000;
  const floorPx = (VOL_PHYS_FLOOR_BP * twapKnown) / 10000;
  const varFactor = 13 / 3 + x - x * x + (x * x * x) / 3;
  const denomPhys = Math.sqrt(
    scalePhys * scalePhys * varFactor + floorPx * floorPx,
  );
  if (!(denomPhys > 0) || !Number.isFinite(denomPhys)) return null;

  const zPre = (muTwap - correction) / denomPhys;
  const zPreRaw = muTwap / denomPhys;
  const side = direction(zPre);
  const azPre = Math.abs(zPre);
  const headAgree: Direction = side * (spotNow - twapKnown) > 0 ? 1 : -1;

  const width = barH - barL;
  const oppWick =
    side > 0 ? barH - Math.max(barO, spotNow) : Math.min(barO, spotNow) - barL;
  const oppWickRatio = width > 0 ? oppWick / width : 0;

  // Non-zero sign-change rate on last 15 closed 1m diffs strictly before t-60s
  const d15 = d1m.slice(-15);
  const nzSigns: number[] = [];
  for (let i = 0; i < d15.length; i++) {
    if (d15[i] > 0) nzSigns.push(1);
    else if (d15[i] < 0) nzSigns.push(-1);
  }
  let flips = 0;
  for (let i = 1; i < nzSigns.length; i++) {
    if (nzSigns[i] !== nzSigns[i - 1]) flips++;
  }
  const flips15 = nzSigns.length >= 2 ? flips / (nzSigns.length - 1) : 0;

  const probRaw = sigmoid(
    preOpenCoef[0] +
      preOpenCoef[1] * Math.min(azPre, 2.5) +
      preOpenCoef[2] * oppWickRatio,
  );
  const applyEarlyDecay =
    options.earlyDecay !== undefined ? options.earlyDecay && tau >= 3 : tau > 3;
  const earlyDecayFrac = applyEarlyDecay ? clip((tau - 2) / 18, 0, 1) : 0;
  const earlyZExtra20 = options.earlyZExtra20 ?? DEFAULT_EARLY20S_Z_EXTRA;
  const earlyPExtra20 = options.earlyPExtra20 ?? DEFAULT_EARLY20S_P_EXTRA;
  const earlyPHaircut20 = options.earlyPHaircut20 ?? DEFAULT_EARLY20S_P_HAIRCUT;
  const earlyMaxOppWick =
    options.earlyMaxOppWick ?? DEFAULT_EARLY20S_MAX_OPP_WICK;
  const prob = applyEarlyDecay
    ? Math.max(0.5, probRaw - earlyPHaircut20 * earlyDecayFrac)
    : probRaw;

  if (
    ![
      twapKnown,
      spotNow,
      muTwap,
      correction,
      scaleHyb,
      scalePhys,
      denomPhys,
      zPre,
      oppWickRatio,
      flips15,
      prob,
      probRaw,
    ].every(Number.isFinite)
  ) {
    return null;
  }

  const n = count(streakMeta?.prior ?? prior);
  const lastMissDir: Signal =
    streakMeta?.lastMissDir === 1 || streakMeta?.lastMissDir === -1
      ? streakMeta.lastMissDir
      : 0;
  const lastMissAt =
    typeof streakMeta?.lastMissAt === "number" &&
    Number.isSafeInteger(streakMeta.lastMissAt)
      ? streakMeta.lastMissAt
      : null;

  const zBase = options.zBase ?? DEFAULT_PREOPEN_Z_BASE;
  const zStep = options.zStep ?? DEFAULT_PREOPEN_Z_STEP;
  const maxZ = options.maxZ ?? DEFAULT_PREOPEN_MAX_Z;
  const pBase = options.pBase ?? DEFAULT_PREOPEN_P_BASE;
  const pStep = options.pStep ?? DEFAULT_PREOPEN_P_STEP;
  const sameDirBump = options.sameDirBump ?? DEFAULT_PREOPEN_SAME_DIR_BUMP;
  const baseMaxOppWick = options.maxOppWick ?? DEFAULT_PREOPEN_MAX_OPP_WICK;
  const maxOppWick = applyEarlyDecay
    ? Math.min(baseMaxOppWick, earlyMaxOppWick)
    : baseMaxOppWick;
  const maxFlips = options.maxFlips ?? DEFAULT_PREOPEN_MAX_FLIPS;
  const cooldownAfter2 =
    options.cooldownAfter2 ?? DEFAULT_PREOPEN_COOLDOWN_AFTER_2;

  const tier = Math.min(4, n);
  const zMin = zBase + zStep * tier + earlyZExtra20 * earlyDecayFrac;
  let need = pBase + pStep * tier + earlyPExtra20 * earlyDecayFrac;
  if (n >= 1 && lastMissDir === side) need += sameDirBump;

  const slotsSinceMiss =
    lastMissAt !== null && t > lastMissAt
      ? Math.floor((t - lastMissAt) / 300)
      : Infinity;

  let veto: string | null = null;
  if (n >= 2 && slotsSinceMiss <= cooldownAfter2) {
    veto = "cooldown_after_2_losses";
  } else if (headAgree <= 0) {
    veto = "head_conflict";
  } else if (azPre < zMin) {
    veto = "low_z";
  } else if (azPre > maxZ) {
    veto = "extreme_spike";
  } else if (oppWickRatio > maxOppWick) {
    veto = "rejection_wick";
  } else if (flips15 > maxFlips) {
    veto = "whipsaw_chop";
  } else if (prob < need) {
    veto = "below_threshold";
  }

  return {
    version: "2.4.0",
    t,
    dSec,
    k,
    twapKnown,
    spotNow,
    muTwap,
    correction,
    slow,
    scaleHyb,
    scalePhys,
    varFactor,
    denomPhys,
    zPre,
    zPreRaw,
    azPre,
    headAgree,
    oppWickRatio,
    flips15,
    prob,
    probRaw,
    tau,
    earlyDecayFrac,
    side,
    pick: {
      side: veto === null ? side : 0,
      prior: n,
      need,
      veto,
    },
    streakMeta: { prior: n, lastMissDir, lastMissAt },
  };
}

/**
 * Pure adverse-move check for pre-open PostOnly Maker SpotCancel.
 * Returns true when spot moves adversely against `side` by >= thresholdBp basis points.
 */
export function shouldSpotCancel(
  side: Direction,
  anchorSpot: number,
  currentSpot: number,
  thresholdBp: number = DEFAULT_PREOPEN_SPOT_CANCEL_BP,
): boolean {
  if (
    (side !== 1 && side !== -1) ||
    !(anchorSpot > 0) ||
    !(currentSpot > 0) ||
    !Number.isFinite(anchorSpot) ||
    !Number.isFinite(currentSpot) ||
    !(thresholdBp > 0) ||
    !Number.isFinite(thresholdBp)
  ) {
    return false;
  }
  const adverseBp = ((-side * (currentSpot - anchorSpot)) / anchorSpot) * 10000;
  return adverseBp >= thresholdBp;
}

/**
 * Pre-open Route-3b (default) / Route-1a order router.
 * - Enforces dual toxic-flow guards (marketMid >= 56c, pSpot - marketMid <= 10c),
 *   book freshness, valid fee schedule, and shallow pre-open notional cap.
 * - Route-3b (preset="route3b"):
 *     * ask <= 70c & Bayes45 FOK EV >= -1.5c & sweep <= 74c & sufficient depth -> FOK
 *     * else if prior < 2 & PostOnly limit (bestAsk - 2c) in [54c, 74c] -> PostOnly GTD
 *       (active cancel at t + 20s + 2bp SpotCancel)
 * - Route-1a (preset="route1a"):
 *     * Pure pre-open FOK <= 76c (sweep <= 78c), no Maker fallback.
 */
export function routePreOpenOrder(
  preSignal: PreOpenSignal | null,
  market: MarketSnapshot | null,
  options: {
    preset?: PreOpenPreset;
    stakeUsd?: number;
    maxNotionalUsd?: number;
    maxBuyPrice?: number;
    fokCap?: number;
    fokSweepCap?: number;
    minFokEdge?: number | null;
    earlyMinFokEdge?: number | null;
    enableMaker?: boolean;
    makerOffset?: number;
    makerFloor?: number;
    makerCap?: number;
    makerCancelAfterOpenSec?: number;
    spotCancelBp?: number;
    noMakerAfterLosses?: number;
    minMarketProb?: number;
    maxModelDivergence?: number;
    bayesianMktWeight?: number;
    maxBookAgeSec?: number;
  } = {},
): PreOpenRouteDecision {
  const preset: PreOpenPreset = options.preset ?? "route3b";
  const isRoute1a = preset === "route1a";
  const isEarlyWindow =
    !isRoute1a &&
    preSignal !== null &&
    preSignal.dSec <= -3 &&
    (preset === "early20s" || preSignal.dSec <= -4);
  const stakeUsd = options.stakeUsd ?? 100;
  const maxNotionalUsd =
    options.maxNotionalUsd ?? DEFAULT_PREOPEN_MAX_NOTIONAL_USD;
  const maxBuyPrice = options.maxBuyPrice ?? 0.76;
  const fokCap = Math.min(
    maxBuyPrice,
    options.fokCap ?? (isRoute1a ? 0.76 : DEFAULT_PREOPEN_FOK_CAP),
  );
  const fokSweepCap = Math.min(
    Math.min(0.99, maxBuyPrice),
    options.fokSweepCap ?? (isRoute1a ? 0.78 : DEFAULT_PREOPEN_FOK_SWEEP_CAP),
  );
  const minFokEdge = isEarlyWindow
    ? options.earlyMinFokEdge !== undefined
      ? options.earlyMinFokEdge
      : DEFAULT_EARLY20S_MIN_FOK_EDGE
    : options.minFokEdge !== undefined
      ? options.minFokEdge
      : isRoute1a
        ? null
        : DEFAULT_PREOPEN_MIN_FOK_EDGE;
  const enableMaker = options.enableMaker ?? !isRoute1a;
  const makerOffset = options.makerOffset ?? DEFAULT_PREOPEN_MAKER_OFFSET;
  const makerFloor = options.makerFloor ?? DEFAULT_PREOPEN_MAKER_FLOOR;
  const makerCap = Math.min(
    maxBuyPrice,
    options.makerCap ?? DEFAULT_PREOPEN_MAKER_CAP,
  );
  const makerCancelAfterOpenSec =
    options.makerCancelAfterOpenSec ??
    DEFAULT_PREOPEN_MAKER_CANCEL_AFTER_OPEN_SEC;
  const spotCancelBp = options.spotCancelBp ?? DEFAULT_PREOPEN_SPOT_CANCEL_BP;
  const noMakerAfterLosses =
    options.noMakerAfterLosses ?? DEFAULT_NO_MAKER_AFTER_LOSSES;
  const minMarketProb =
    options.minMarketProb ?? DEFAULT_PREOPEN_MIN_MARKET_PROB;
  const maxModelDivergence =
    options.maxModelDivergence ?? DEFAULT_PREOPEN_MAX_DIVERGENCE;
  const bayesianMktWeight =
    options.bayesianMktWeight ?? DEFAULT_BAYESIAN_MKT_WEIGHT;
  const maxBookAgeSec = options.maxBookAgeSec ?? 8;

  const probSpot =
    preSignal && Number.isFinite(preSignal.prob) ? preSignal.prob : 0;
  const side: Signal = preSignal?.pick.side ?? 0;

  const skip = (
    reason: string,
    extra: Partial<PreOpenRouteDecision> = {},
  ): PreOpenRouteDecision => ({
    route: "skip",
    reason,
    side,
    postOnly: false,
    probSpot,
    marketMid: null,
    posteriorProb: null,
    modelDivergence: null,
    bestAsk: null,
    vwapAsk: null,
    depthUsd: 0,
    fokNetEdge: null,
    recommendedLimitPrice: null,
    recommendedCancelAt: null,
    spotCancelAnchor: null,
    spotCancelBp: null,
    ...extra,
  });

  if (!preSignal) return skip("no_preopen_signal");
  if (preSignal.pick.side === 0) {
    return skip(
      preSignal.pick.veto ? `signal_veto:${preSignal.pick.veto}` : "no_signal",
    );
  }
  if (!Number.isFinite(probSpot) || probSpot <= 0 || probSpot >= 1)
    return skip("missing_prob");
  if (!(stakeUsd > 0) || !Number.isFinite(stakeUsd))
    return skip("invalid_stake");
  if (maxNotionalUsd > 0 && stakeUsd > maxNotionalUsd)
    return skip("notional_above_preopen_cap");
  if (!market || market.t !== preSignal.t) return skip("market_mismatch");

  const book = preSignal.pick.side === 1 ? market.up : market.down;
  if (!book) return skip("empty_book");
  if (
    typeof market.now === "number" &&
    typeof book.timestamp === "number" &&
    (market.now - book.timestamp > maxBookAgeSec ||
      book.timestamp - market.now > 2)
  ) {
    return skip("stale_book");
  }

  const feeRate = resolveFeeRate(market);
  if (feeRate === null) return skip("unknown_fee");

  const tick = resolveTick(market);
  const asks = Array.isArray(book.asks)
    ? [...book.asks]
        .filter(
          (lv) =>
            Number.isFinite(lv.price) &&
            lv.price > 0 &&
            lv.price < 1 &&
            Number.isFinite(lv.size) &&
            lv.size > 0,
        )
        .sort((a, b) => a.price - b.price)
    : [];
  if (!asks.length) return skip("empty_book");

  const bestAsk = asks[0].price;
  const marketMid = inferMarketMid(book, bestAsk);
  const refProb = marketMid ?? bestAsk;
  const modelDivergence = probSpot - refProb;
  const posteriorProb = bayesianPosteriorProb(
    probSpot,
    refProb,
    bayesianMktWeight,
  );

  // Dual toxic adverse-selection guards block BOTH FOK and PostOnly Maker channels
  if (minMarketProb > 0 && refProb < minMarketProb) {
    return skip("market_disagrees", {
      marketMid,
      posteriorProb,
      modelDivergence,
      bestAsk,
    });
  }
  if (maxModelDivergence < 1 && modelDivergence > maxModelDivergence) {
    return skip("toxic_divergence", {
      marketMid,
      posteriorProb,
      modelDivergence,
      bestAsk,
    });
  }

  // Sweep real pre-open ask depth up to fokSweepCap
  let remaining = stakeUsd;
  let totalShares = 0;
  let depthUsd = 0;
  for (const lv of asks) {
    if (lv.price > fokSweepCap) break;
    const lvUsd = lv.price * lv.size;
    depthUsd += lvUsd;
    if (remaining > 1e-9) {
      const take = Math.min(remaining, lvUsd);
      totalShares += take / lv.price;
      remaining -= take;
    }
  }

  const minSize = market.minSize ?? 5;
  const vwapAsk =
    remaining <= 1e-8 && totalShares > 0 ? stakeUsd / totalShares : null;
  const fokNetEdge =
    vwapAsk !== null
      ? posteriorProb - (vwapAsk + polymarketTakerFee(vwapAsk, feeRate))
      : null;

  let fokReject = "fok_above_cap";
  if (bestAsk <= fokCap + 1e-9) {
    if (vwapAsk === null) {
      fokReject = "insufficient_depth";
    } else if (totalShares < minSize) {
      fokReject = "below_min_size";
    } else if (vwapAsk > fokSweepCap + 1e-9) {
      fokReject = "sweep_above_cap";
    } else if (minFokEdge !== null && fokNetEdge! < minFokEdge) {
      fokReject = "insufficient_ev";
    } else {
      return {
        route: "fok",
        reason: "ok_preopen_fok",
        side: preSignal.pick.side,
        postOnly: false,
        probSpot,
        marketMid,
        posteriorProb,
        modelDivergence,
        bestAsk,
        vwapAsk,
        depthUsd,
        fokNetEdge,
        recommendedLimitPrice: snapDownTick(
          Math.min(maxBuyPrice, fokSweepCap),
          tick,
        ),
        recommendedCancelAt: null,
        spotCancelAnchor: null,
        spotCancelBp: null,
      };
    }
  }

  // Fallback to PostOnly passive Maker leg (Route-3b) when ask > fokCap or FOK blocked
  if (!enableMaker) {
    return skip(fokReject, {
      marketMid,
      posteriorProb,
      modelDivergence,
      bestAsk,
      vwapAsk,
      depthUsd,
      fokNetEdge,
    });
  }
  if (preSignal.pick.prior >= noMakerAfterLosses) {
    return skip("streak_no_maker", {
      marketMid,
      posteriorProb,
      modelDivergence,
      bestAsk,
      vwapAsk,
      depthUsd,
      fokNetEdge,
    });
  }

  let limitPrice = snapDownTick(
    Math.min(makerCap, bestAsk - makerOffset),
    tick,
  );
  if (limitPrice >= bestAsk - 1e-9) {
    limitPrice = snapDownTick(bestAsk - tick, tick);
  }
  if (limitPrice < makerFloor - 1e-9 || limitPrice > makerCap + 1e-9) {
    return skip("maker_limit_out_of_range", {
      marketMid,
      posteriorProb,
      modelDivergence,
      bestAsk,
      vwapAsk,
      depthUsd,
      fokNetEdge,
    });
  }
  if (stakeUsd / limitPrice < minSize) {
    return skip("below_min_size", {
      marketMid,
      posteriorProb,
      modelDivergence,
      bestAsk,
      vwapAsk,
      depthUsd,
      fokNetEdge,
    });
  }

  return {
    route: "gtd",
    reason: "ok_preopen_postonly_maker",
    side: preSignal.pick.side,
    postOnly: true,
    probSpot,
    marketMid,
    posteriorProb,
    modelDivergence,
    bestAsk,
    vwapAsk,
    depthUsd,
    fokNetEdge,
    recommendedLimitPrice: limitPrice,
    recommendedCancelAt: preSignal.t + makerCancelAfterOpenSec,
    spotCancelAnchor: preSignal.spotNow,
    spotCancelBp: spotCancelBp > 0 ? spotCancelBp : null,
  };
}

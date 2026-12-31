import { blank, blankMeta, modeRules, modes } from "./pulse";
import type {
  Bar,
  ByMode,
  Direction,
  MarketSnapshot,
  Mode,
  Opening,
  OpeningV2,
  Review,
  Round,
  RouterMode,
  Signal,
  StreakContext,
  StreakMeta,
} from "./pulse";

/**
 * Pulse5 v2.2.0 (V2.2_BayesRouter) frozen dual-head spot probability coefficients
 * (inherited unchanged from V2.1_DualApex Dev fit: 2026-08-14 00:00 UTC to 2026-11-22 23:55 UTC,
 * 29,063 rounds; 7,646 tradeable rounds) paired with regime-invariant Monotone Bayesian
 * Spot+Orderbook Posterior Pooling (w_mkt=0.45) and Hybrid FOK/GTD Maker Execution Router.
 * Zero lookahead: only bars strictly in [t-3660, t) enter opening().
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
    version: "2.2.0",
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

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
  Signal,
  StreakContext,
  StreakMeta,
} from "./pulse";

/**
 * Pulse5 v2.0.0 (V2_Apex) frozen calibrated probability coefficients.
 * Fit strictly on Dev Coinbase BTC-USD 1m bars + official Chainlink 60s TWAP settlements
 * (2026-08-14 00:00 UTC to 2026-11-22 23:55 UTC, 29,022 rounds; 7,646 tradeable rounds).
 * Zero lookahead: only bars strictly in [t-3660, t) enter opening().
 */
export const coef = [
  0.24835795, // intercept
  0.25988661, // f0: min(|z_cc|, 1.75)
  0.54747082, // f1: min(|z_hyb|, 1.75)  [Hybrid GK+CC exact-TWAP sqrt(13/3)]
  0.03871793, // f2: log(1 + min(anchor_dev_bp, 40))
  0.07501208, // f3: clip(side * (c - o) / slow, -5, 5)
  -0.45481191, // f4: opposing rejection wick ratio in [0, 1]
  0.03139973, // f5: clip(log((fast + eps) / ATR14), -1.5, 1.5)
  -0.06881005, // f6: min(log(1 + relV), 3.5)
  -0.01008678, // f7: clip(side * (MA5 - MA20) / slow, -6, 6)
  -0.00519983, // f8: clip(side * (close[59] - close[0]) / slow, -18, 18)
] as const;

export const reviewCoef = [1.43852369, 0.0590654] as const;
export const reviewProbThreshold = 0.72;

const GK_BODY_COEF = 2 * Math.LN2 - 1;
const SQRT_5 = Math.sqrt(5);
const SQRT_TWAP_5M = Math.sqrt(13 / 3); // Exact 5m 60s-TWAP diffusion factor: sqrt(4 + 1/3)
const SQRT_TWAP_4M = Math.sqrt(10 / 3); // Exact remaining-4m 60s-TWAP factor: sqrt(3 + 1/3)
const EPS = 1e-8;

const clip = (x: number, lo: number, hi: number) =>
  Math.max(lo, Math.min(hi, x));
const symClip = (x: number, n: number) => clip(x, -n, n);
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const sigmoid = (x: number) => 1 / (1 + Math.exp(-clip(x, -20, 20)));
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

  // Garman-Klass range variance per minute (5-7x more efficient than close-to-close)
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
  const side = direction(z);
  const az = Math.abs(z);
  const azHyb = Math.abs(zHyb);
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
  const bodySlow = symClip((side * (last.c - last.o)) / slow, 5);

  const tr14 = priorBars.slice(-14).map((b, i) => {
    const previous = priorBars[46 + i].c;
    return Math.max(
      b.h - b.l,
      Math.abs(b.h - previous),
      Math.abs(b.l - previous),
    );
  });
  const atr14 = mean(tr14) + EPS;
  const logFastAtr = symClip(Math.log((fast + EPS) / atr14), 1.5);

  const vm20 = mean(priorBars.slice(-20).map((b) => b.v));
  const relV = vm20 > 0 ? last.v / vm20 : 1;
  const logRelV = Math.min(Math.log1p(relV), 3.5);

  const ma5 = mean(close.slice(-5));
  const ma20 = mean(close.slice(-20));
  const maDiff = symClip((side * (ma5 - ma20)) / slow, 6);
  const rPrev59 = symClip((side * (close[59] - close[0])) / slow, 18);

  const features = [
    Math.min(az, 1.75),
    Math.min(azHyb, 1.75),
    headBpLog,
    bodySlow,
    oppWickRatio,
    logFastAtr,
    logRelV,
    maDiff,
    rPrev59,
  ];

  let logit = coef[0];
  for (let i = 0; i < features.length; i++) {
    logit += features[i] * coef[i + 1];
  }
  const prob = sigmoid(logit);
  const score = prob; // Calibrated win probability replaces opaque linear score

  if (
    ![anchor, z, zHyb, scaleHyb, correction, logit, prob, ...features].every(
      Number.isFinite,
    )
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
    version: "2.0.0",
    prob,
    logit,
    zHyb,
    scaleHyb,
    oppWickRatio,
    streakMeta: metaOut,
  };
}

/**
 * Upgraded 1st-minute review (t+62s): uses exact remaining-4m Brownian TWAP scale
 * sqrt(10/3) * scaleHyb + 1st-minute close position, returning calibrated win probability.
 */
export function review(snapshot: Opening, first: Bar): Review {
  if (!validBar(first) || first.t !== snapshot.t || !(snapshot.slow > 0)) {
    throw new RangeError(
      "Review requires the closed first minute of this opening",
    );
  }
  const scale =
    typeof snapshot.scaleHyb === "number" && snapshot.scaleHyb > 0
      ? snapshot.scaleHyb * SQRT_TWAP_4M
      : 2 * snapshot.slow;
  const z = (first.c - snapshot.anchor - snapshot.correction) / scale;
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
  // Official Chainlink 60s TWAP outcome ALWAYS takes precedence over proxy
  // (fixes the v1.12.0 proxy false-reset bug).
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
  bestAsk: number | null;
  vwapAsk: number | null;
  depthUsd: number;
  sharesAtVwap: number;
  takerFeePerShare: number;
  effectiveCost: number | null;
  netEdgeTaker: number | null;
  expectedRoiTaker: number | null;
  recommendedMaxTakerPrice: number | null;
  recommendedMakerLimitPrice: number | null;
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

/**
 * Execution EV & Orderbook Depth Gate for Polymarket BTC 5m CLOB (FOK taker path).
 * Never treats price-touch as fill: sweeps actual asks for planned stakeUsd,
 * deducts exact parabolic taker fee, and enforces net post-fee EV >= minEdge.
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
  } = {},
): OrderbookEvaluation {
  const stakeUsd = options.stakeUsd ?? 100;
  const minEdge = options.minEdge ?? 0.02;
  const maxBuyPrice = options.maxBuyPrice ?? 0.78;
  const maxBookAgeSec = options.maxBookAgeSec ?? 5;
  const makerDiscount = options.makerDiscount ?? 0.04;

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
    bestAsk: null,
    vwapAsk: null,
    depthUsd: 0,
    sharesAtVwap: 0,
    takerFeePerShare: 0,
    effectiveCost: null,
    netEdgeTaker: null,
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
  if (
    typeof market.now !== "number" ||
    !Number.isFinite(market.now) ||
    typeof book.timestamp !== "number" ||
    !Number.isFinite(book.timestamp) ||
    market.now - book.timestamp > maxBookAgeSec ||
    book.timestamp - market.now > 2
  ) {
    return reject("stale_book");
  }

  // Sort asks lowest-first defensively (CLOB REST returns descending; LiveBook returns ascending)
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

  const bestAsk = asks[0].price;

  // Sweep real asks up to maxBuyPrice to compute true VWAP fill cost & depth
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
      // The fee is nonlinear in price. Weight each partial fill separately.
      const filled = spend / lv.price;
      totalShares += filled;
      totalFees += filled * polymarketTakerFee(lv.price, feeRate);
      totalNotional += spend;
      remainingUsd -= spend;
    }
  }

  const recMaxTaker = solveMaxTakerPrice(prob, minEdge, feeRate, maxBuyPrice);
  const recMakerLimit = Math.max(
    0.01,
    Math.min(bestAsk - 0.01, Math.floor((prob - makerDiscount) * 100) / 100),
  );

  if (bestAsk > maxBuyPrice) {
    return reject("price_above_max", {
      bestAsk,
      depthUsd: availableDepthUsd,
      recommendedMaxTakerPrice: recMaxTaker,
      recommendedMakerLimitPrice: recMakerLimit,
    });
  }
  if (remainingUsd > 1e-6 || totalShares <= 0) {
    return reject("insufficient_depth", {
      bestAsk,
      depthUsd: availableDepthUsd,
      recommendedMaxTakerPrice: recMaxTaker,
      recommendedMakerLimitPrice: recMakerLimit,
    });
  }
  const minSize = market.minSize ?? 5;
  if (totalShares < minSize) {
    return reject("below_min_size", {
      bestAsk,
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
  const netEdgeTaker = prob - effectiveCost;
  const expectedRoiTaker = (prob / effectiveCost - 1) * 100;

  if (netEdgeTaker < minEdge) {
    return reject("insufficient_ev", {
      bestAsk,
      vwapAsk,
      depthUsd: availableDepthUsd,
      sharesAtVwap: totalShares,
      takerFeePerShare,
      effectiveCost,
      netEdgeTaker,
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
    bestAsk,
    vwapAsk,
    depthUsd: availableDepthUsd,
    sharesAtVwap: totalShares,
    takerFeePerShare,
    effectiveCost,
    netEdgeTaker,
    expectedRoiTaker,
    recommendedMaxTakerPrice: recMaxTaker,
    recommendedMakerLimitPrice: recMakerLimit,
  };
}

/**
 * Conservative EV bound for resting GTD limit orders where asks may be absent.
 * Because p + rate*p*(1-p) is strictly increasing on (0, 1) for rate <= 1,
 * requiring prob - (limitPrice + takerFee(limitPrice)) >= minEdge guarantees
 * net EV >= minEdge whether filled immediately as taker or later as maker.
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
  } = {},
): OrderbookEvaluation {
  const stakeUsd = options.stakeUsd ?? 100;
  const minEdge = options.minEdge ?? 0.02;
  const maxBookAgeSec = options.maxBookAgeSec ?? 5;
  const makerDiscount = options.makerDiscount ?? 0.04;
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
    bestAsk: null,
    vwapAsk: null,
    depthUsd: 0,
    sharesAtVwap: 0,
    takerFeePerShare: 0,
    effectiveCost: null,
    netEdgeTaker: null,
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
  if (
    typeof market.now !== "number" ||
    !Number.isFinite(market.now) ||
    typeof book.timestamp !== "number" ||
    !Number.isFinite(book.timestamp) ||
    market.now - book.timestamp > maxBookAgeSec ||
    book.timestamp - market.now > 2
  ) {
    return reject("stale_book");
  }

  const feeRate = resolveFeeRate(market);
  if (feeRate === null) return reject("unknown_fee");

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
  const depthUsd = asks.reduce(
    (sum, lv) => (lv.price <= limitPrice ? sum + lv.price * lv.size : sum),
    0,
  );
  const takerFeePerShare = polymarketTakerFee(limitPrice, feeRate);
  const effectiveCost = limitPrice + takerFeePerShare;
  const netEdgeTaker = prob - effectiveCost;
  const expectedRoiTaker = (prob / effectiveCost - 1) * 100;
  const recMaxTaker = solveMaxTakerPrice(prob, minEdge, feeRate, 0.99);
  const recMakerLimit = Math.max(
    0.01,
    Math.min(
      bestAsk !== null ? bestAsk - 0.01 : limitPrice,
      Math.floor((prob - makerDiscount) * 100) / 100,
    ),
  );
  const sharesAtVwap = stakeUsd / limitPrice;

  if (netEdgeTaker < minEdge) {
    return reject("insufficient_ev", {
      bestAsk,
      vwapAsk: limitPrice,
      depthUsd,
      sharesAtVwap,
      takerFeePerShare,
      effectiveCost,
      netEdgeTaker,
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
    bestAsk,
    vwapAsk: limitPrice,
    depthUsd,
    sharesAtVwap,
    takerFeePerShare,
    effectiveCost,
    netEdgeTaker,
    expectedRoiTaker,
    recommendedMaxTakerPrice: recMaxTaker,
    recommendedMakerLimitPrice: recMakerLimit,
  };
}

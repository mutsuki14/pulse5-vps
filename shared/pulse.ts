export const modes = ["strict", "normal", "base"] as const;
export type Mode = (typeof modes)[number];
export const defaultMode: Mode = "base";
export const legacyLabels: ByMode<string> = {
  strict: "严选",
  normal: "增强",
  base: "原精选",
};
export const v2Labels: ByMode<string> = {
  strict: "严选·防连错",
  normal: "增强·低连错",
  base: "精选·稳健",
};
// Keep persisted mode keys stable across the dashboard and running plans.
export const labels = v2Labels;
export type Direction = 1 | -1;
export type Signal = Direction | 0;
export type ByMode<T> = Record<Mode, T>;

export type Bar = {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
};
export type Quote = { t: number; price: number };
export type Official = {
  side: Direction;
  start: number | null;
  end: number | null;
};
export type Review = {
  z: number;
  side: Signal;
  prob?: number;
};
export type Pick = {
  side: Signal;
  prior: number;
  need: number;
  veto?: string | null;
};
export type StreakMeta = {
  prior: number;
  lastMissDir: Signal;
  lastMissAt: number | null;
};
export type StreakContext = Partial<ByMode<StreakMeta>>;

export type Opening = {
  t: number;
  anchor: number;
  z: number;
  slow: number;
  correction: number;
  /** In v2.x, score is the calibrated official win probability in (0, 1). */
  score: number;
  features: number[];
  picks: ByMode<Pick>;
  /** Additive v2.x diagnostics (optional on Opening for legacy/archive compatibility). */
  version?: "2.0.0" | "2.1.0" | "2.2.0" | "2.3.0" | "2.4.0";
  prob?: number;
  logit?: number;
  logitOdd?: number;
  logitTrade?: number;
  zHyb?: number;
  zPhys?: number;
  scaleHyb?: number;
  oppWickRatio?: number;
  flips15?: number;
  streakMeta?: ByMode<StreakMeta>;
};

export type OpeningV2 = Opening & {
  version: "2.4.0";
  prob: number;
  logit: number;
  logitOdd: number;
  logitTrade: number;
  zHyb: number;
  zPhys: number;
  scaleHyb: number;
  oppWickRatio: number;
  flips15: number;
  streakMeta: ByMode<StreakMeta>;
};

export type RouterMode = "fok" | "gtd" | "hybrid";

/** One-second OHLC bar inside [t-60, t) for pre-open running 60s-TWAP physics. */
export type SecBar = {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v?: number;
};

export type PreOpenPreset = "route3b" | "route1a" | "early20s";

export type StreakSource = "exec" | "spot" | "dual";

/** Minimal executed-order receipt record used by execution-aware anti-streak (V2.4_ExecGuard). */
export type ExecOrderOutcome = {
  t: number;
  side: Direction;
  winner?: Direction | null;
  status: string;
  assumed?: boolean;
};

export type PreOpenSignal = {
  version: "2.4.0";
  t: number;
  dSec: number;
  k: number;
  twapKnown: number;
  spotNow: number;
  muTwap: number;
  correction: number;
  slow: number;
  scaleHyb: number;
  scalePhys: number;
  varFactor: number;
  denomPhys: number;
  zPre: number;
  zPreRaw: number;
  azPre: number;
  headAgree: Direction;
  oppWickRatio: number;
  flips15: number;
  prob: number;
  probRaw?: number;
  tau?: number;
  earlyDecayFrac?: number;
  side: Direction;
  pick: Pick;
  streakMeta: StreakMeta;
};

export type PreOpenRouteDecision = {
  route: "fok" | "gtd" | "skip";
  reason: string;
  side: Signal;
  postOnly: boolean;
  probSpot: number;
  marketMid: number | null;
  posteriorProb: number | null;
  modelDivergence: number | null;
  bestAsk: number | null;
  vwapAsk: number | null;
  depthUsd: number;
  fokNetEdge: number | null;
  recommendedLimitPrice: number | null;
  recommendedCancelAt: number | null;
  spotCancelAnchor: number | null;
  spotCancelBp: number | null;
};

export type Decision = {
  status:
    | "support"
    | "conflict"
    | "uncertain"
    | "highRisk"
    | "error"
    | "timeout"
    | "pending";
  confidence: number | null;
  at: number;
  latency: number;
};
export type Round = Opening & {
  open: number | null;
  review: Review | null;
  proxy: Direction | null;
  end: number | null;
  official: Official | null;
  ai: Decision | null;
  source: "archive" | "backfill" | "live";
};

export type OrderLevel = { price: number; size: number };
export type OrderBookSide = {
  bids: OrderLevel[];
  asks: OrderLevel[];
  timestamp?: number;
};
export type MarketFee = {
  rate: number;
  exponent: number;
  takerOnly: boolean;
};
export type MarketSnapshot = {
  t: number;
  now?: number;
  minSize?: number;
  tick?: number | string;
  fee?: MarketFee | null;
  up: OrderBookSide;
  down: OrderBookSide;
};

export type ModeRule = {
  pLevels: readonly number[];
  zLevels: readonly number[];
  maxOppWick: number;
  maxZ: number;
  maxFlips: number;
  sameDirBump: number;
  cooldownAfter2: number;
};

export const blank = (): ByMode<number> => ({ strict: 0, normal: 0, base: 0 });
export const blankMeta = (): ByMode<StreakMeta> => ({
  strict: { prior: 0, lastMissDir: 0, lastMissAt: null },
  normal: { prior: 0, lastMissDir: 0, lastMissAt: null },
  base: { prior: 0, lastMissDir: 0, lastMissAt: null },
});
export const slot = (t: number) => Math.floor(t / 300) * 300;
export const seconds = () => Math.floor(Date.now() / 1000);

/**
 * Pulse5 v2.2.0 (V2.2_BayesRouter) Markov-calibrated 5-level escalating thresholds
 * + proactive 15m whipsaw-chop veto (maxFlips) + base cooldownAfter2 = 1.
 * base uses expanded monotone base+ thresholds (paired with Bayes45 Guarded Hybrid Router);
 * normal & strict preserve v2.1.0 high-purity thresholds.
 */
export const modeRules: ByMode<ModeRule> = {
  strict: {
    pLevels: [0.722, 0.736, 0.748, 0.76, 0.77],
    zLevels: [0.3, 0.34, 0.38, 0.42, 0.46],
    maxOppWick: 0.32,
    maxZ: 1.2,
    maxFlips: 0.72,
    sameDirBump: 0.01,
    cooldownAfter2: 1,
  },
  normal: {
    pLevels: [0.678, 0.696, 0.714, 0.73, 0.746],
    zLevels: [0.24, 0.26, 0.3, 0.34, 0.38],
    maxOppWick: 0.4,
    maxZ: 1.2,
    maxFlips: 0.78,
    sameDirBump: 0.01,
    cooldownAfter2: 1,
  },
  base: {
    pLevels: [0.6, 0.638, 0.672, 0.7, 0.722],
    zLevels: [0.18, 0.22, 0.26, 0.3, 0.35],
    maxOppWick: 0.42,
    maxZ: 1.2,
    maxFlips: 0.78,
    sameDirBump: 0.008,
    cooldownAfter2: 1,
  },
};

/** Frozen display rules for existing 2.0.0 records, never used for new signals. */
export const v20ModeRules: ByMode<Omit<ModeRule, "maxFlips">> = {
  strict: {
    pLevels: [0.714, 0.728, 0.74, 0.752, 0.762],
    zLevels: [0.3, 0.34, 0.38, 0.42, 0.46],
    maxOppWick: 0.32,
    maxZ: 1.2,
    sameDirBump: 0.01,
    cooldownAfter2: 1,
  },
  normal: {
    pLevels: [0.672, 0.69, 0.708, 0.725, 0.74],
    zLevels: [0.24, 0.26, 0.3, 0.34, 0.38],
    maxOppWick: 0.4,
    maxZ: 1.2,
    sameDirBump: 0.01,
    cooldownAfter2: 1,
  },
  base: {
    pLevels: [0.618, 0.654, 0.686, 0.712, 0.732],
    zLevels: [0.23, 0.25, 0.29, 0.33, 0.38],
    maxOppWick: 0.45,
    maxZ: 1.2,
    sameDirBump: 0.008,
    cooldownAfter2: 0,
  },
};

/** Backward-compatible levels export (calibrated probability floors per prior tier). */
export const levels: ByMode<readonly number[]> = {
  strict: modeRules.strict.pLevels,
  normal: modeRules.normal.pLevels,
  base: modeRules.base.pLevels,
};

/** v2.1.0 and v2.2.0 10-feature trade-head names. */
export const names = [
  "混合波动 Z (GK+CC)",
  "物理方差地板 Z",
  "中位 TWAP 偏离 (HL2)",
  "顺向实体强度",
  "反向拒绝影线比",
  "15m 震荡翻向率",
  "相对成交量对数",
  "15m 突破冲击",
  "均线延展 (MA5-MA20)",
  "1 小时延展动量",
];

/** v2.0.0 9-feature names for inspecting v2.0 records. */
export const v20Names = [
  "绝对 Z (CC)",
  "混合波动 Z (GK+CC)",
  "起点偏差对数 (bp)",
  "顺向实体强度",
  "反向拒绝影线比",
  "快波/ATR 洁净度",
  "相对成交量对数",
  "均线延展 (MA5-MA20)",
  "1 小时延展动量",
];

/** Historical v1.12.0 12-feature names for inspecting frozen pre-v2 archive rounds. */
export const legacyNames = [
  "绝对 Z",
  "起点偏差 (bp)",
  "顺向实体",
  "收盘位置",
  "相对量对数",
  "快慢波动比",
  "RSI 方向",
  "均线差",
  "布林带位置",
  "5 分钟动量",
  "相对 ATR",
  "1 小时动量",
];

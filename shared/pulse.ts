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
  /** In v2.0, score is the calibrated official win probability in (0, 1). */
  score: number;
  features: number[];
  picks: ByMode<Pick>;
  /** Additive v2.0 diagnostics (optional on Opening for legacy/archive compatibility). */
  version?: "2.0.0";
  prob?: number;
  logit?: number;
  zHyb?: number;
  scaleHyb?: number;
  oppWickRatio?: number;
  streakMeta?: ByMode<StreakMeta>;
};

export type OpeningV2 = Opening & {
  version: "2.0.0";
  prob: number;
  logit: number;
  zHyb: number;
  scaleHyb: number;
  oppWickRatio: number;
  streakMeta: ByMode<StreakMeta>;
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
 * Markov-calibrated 5-level escalating calibrated-probability thresholds
 * (prior = 0, 1, 2, 3, 4+) + dual physics |z| floors + microstructure vetoes.
 * Frozen strictly on Dev (2026-08-14 to 2026-11-22, 29,022 rounds).
 */
export const modeRules: ByMode<ModeRule> = {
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

export const names = [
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

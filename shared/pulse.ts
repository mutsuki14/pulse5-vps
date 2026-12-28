export const modes = ["strict", "normal", "base"] as const;
export type Mode = (typeof modes)[number];
export const labels = { strict: "严选", normal: "增强", base: "原精选" };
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
export type Review = { z: number; side: Signal };
export type Pick = { side: Signal; prior: number; need: number };
export type Opening = {
  t: number;
  anchor: number;
  z: number;
  slow: number;
  correction: number;
  score: number;
  features: number[];
  picks: ByMode<Pick>;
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
export const blank = (): ByMode<number> => ({ strict: 0, normal: 0, base: 0 });
export const slot = (t: number) => Math.floor(t / 300) * 300;
export const seconds = () => Math.floor(Date.now() / 1000);
export const levels = {
  strict: [0.632002511, 0.811390341, 1.112715599],
  normal: [0.4546591, 0.600757723, 0.811390341],
  base: [0.23, 0.23, 0.23],
};
export const names = [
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

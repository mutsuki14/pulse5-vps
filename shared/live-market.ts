// Public Polymarket quotes. Numbers are displayed in dollars per share.
// Keep all on-chain IDs in their original string representation.
export type LiveLevel = { price: number; size: number };
export type LiveBook = {
  assetId: string;
  timestamp: number; // Unix seconds with millisecond precision.
  bids: LiveLevel[]; // Highest first.
  asks: LiveLevel[]; // Lowest first.
};
export type LiveMarket = {
  t: number; // 5-minute window, Unix seconds.
  closesAt: number;
  slug: string;
  conditionId: string;
  version: "v1" | "v2";
  tick: "0.1" | "0.01" | "0.001" | "0.0001";
  minSize: number; // Shares.
  negRisk: boolean;
  fee: { rate: number; exponent: number; takerOnly: boolean } | null;
  up: LiveBook;
  down: LiveBook;
  now: number;
};

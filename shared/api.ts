import type { BoardState } from "./calculations";
import type { Bar, Quote, Round } from "./pulse";
export type StatePage = BoardState & { rows: Round[]; more: boolean };
export const venueLabel = {
  kraken: "Kraken",
  bitstamp: "Bitstamp",
  gate: "Gate.io",
} as const;
export type Venue = keyof typeof venueLabel;
export type ReviewVenue = "coinbase" | Venue;
export type ReviewSlot = { t: number; venue: ReviewVenue };
export const reviewLabel = { coinbase: "Coinbase", ...venueLabel };
export type Source = "auto" | ReviewVenue;
export function isVenue(value: unknown): value is Venue {
  return typeof value === "string" && Object.hasOwn(venueLabel, value);
}
export function quoteCurrency(venue?: ReviewVenue) {
  return venue === "gate" ? "USDT" : "USD";
}
export function marketPair(venue?: ReviewVenue) {
  return `BTC/${quoteCurrency(venue)}` as const;
}
export interface Reference {
  canReview?: boolean;
  configured?: boolean;
  review?: ReviewSlot | null;
  venue: Venue;
  bars: Bar[];
  quote: Quote | null;
  current: Round | null;
  now: number;
  ready: boolean;
}
export function freshQuote(q: Quote | null, now: number): q is Quote {
  return !!q && now - q.t <= 20 && q.t - now <= 5;
}

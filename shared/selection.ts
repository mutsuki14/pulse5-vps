import {
  type Venue,
  type Source,
  type Reference,
  freshQuote,
  isVenue,
} from "./api";
import { slot } from "./pulse";

export type Pin = { t: number; venue: Venue };
export function preferredReference(
  source: Source,
  pin: Pin | null,
  now: number,
  primaryFailed: boolean,
): Venue | "auto" | undefined {
  if (isVenue(source)) return source;
  if (source !== "auto") return;
  if (pin?.t === slot(now)) return pin.venue;
  return primaryFailed ? "auto" : undefined;
}
export function usableReference(data: Reference | undefined, now: number) {
  return (
    !!data?.ready &&
    data.current?.t === slot(now) &&
    now - data.now <= 15 &&
    data.now - now <= 5 &&
    freshQuote(data.quote, now) &&
    now - (data.bars.at(-1)?.t ?? 0) < 65
  );
}

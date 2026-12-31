import { nextPriorState, opening } from "./engine";
import { freshQuote } from "./api";
import { type Bar, type OpeningV2, type Quote, type Round, slot } from "./pulse";

export const previewSeconds = 10;
export function refreshingPreview(now: number) {
  // Allow one normal poll to finish before the preview becomes visible.
  return slot(now) + 300 - now <= previewSeconds + 8;
}

/** A tentative next opening, using one market's still-forming final minute.
 * Keep it separate from Round so it cannot be settled or reviewed as a signal.
 */
export function previewNext({
  now,
  bars,
  quote,
  current,
}: {
  now: number;
  bars: readonly Bar[];
  quote: Quote | null;
  current: Round | null;
}): Pick<OpeningV2, "t" | "picks" | "prob"> | null {
  const t = slot(now) + 300;
  if (
    now < t - previewSeconds ||
    !current ||
    current.t !== t - 300 ||
    current.source === "archive" ||
    !Number.isFinite(current.anchor) ||
    current.anchor <= 0 ||
    !freshQuote(quote, now) ||
    quote.t > now ||
    !Number.isFinite(quote.price) ||
    quote.price <= 0
  )
    return null;

  const window = bars.slice(-61);
  const last = window[60];
  if (
    !last ||
    last.t !== t - 60 ||
    quote.t < last.t ||
    !window.every((bar) => bar?.v > 0) ||
    !Number.isFinite(last.c) ||
    last.c < last.l ||
    last.c > last.h ||
    last.o < last.l ||
    last.o > last.h
  )
    return null;

  // The exchange snapshot may trail the ticker. Update a copy only. The
  // normal opening validator checks all 61 timestamps and OHLCV values.
  const { price } = quote;
  const h = Math.max(last.h, price);
  const l = Math.min(last.l, price);
  window[60] = { ...last, h, l, c: price };
  const end = (last.o + h + l + price) / 4;
  const { prior, context } = nextPriorState(
    {
      ...current,
      end,
      proxy: end >= current.anchor ? 1 : -1,
    },
    t,
  );
  const result = opening(t, window, prior, context);
  return result && { t, picks: result.picks, prob: result.prob };
}

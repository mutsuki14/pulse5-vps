import { isVenue, type Source } from "../shared/api";
import type { D1 } from "./db";
import { fetchQuote } from "./feed";
import { reference } from "./reference";

// Populate the *previous* minute and warm the selected public origin. Never
// call backgroundSignal, pin a fallback, fabricate an opening or carry a quote
// across the boundary. The order path repeats all checks at t + 2 or later.
export async function warmSignalFeed(db: D1, source: Source, t: number) {
  const left = t - Math.floor(Date.now() / 1000);
  if (left < 20 || left > 60) return;
  if (isVenue(source)) {
    await reference(db, source);
    return;
  }
  // A cold collection needs room for retries before the next candle lease.
  await Promise.allSettled([
    fetchQuote(),
    left >= 50
      ? import("./worker").then(({ sync }) =>
          sync(db, { waitUntil() {} }, false, (t - 8) * 1000),
        )
      : Promise.resolve(),
  ]);
}

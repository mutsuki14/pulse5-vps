import { type Bar, type Round, slot } from "../shared/pulse";
import { opening, review, nextPriorState } from "../shared/engine";

/** Existing openings are immutable even if an exchange later revises its candles. */
export function derive(bars: Bar[], prior: Round[], now: number, from: number) {
  const grid = new Map(bars.map((b) => [b.t, b]));
  const byTime = new Map(prior.map((r) => [r.t, r]));
  const added: Round[] = [],
    changed: Round[] = [];
  for (let t = from; t <= slot(now); t += 300) {
    const first = grid.get(t);
    const prev = byTime.get(t - 300);
    const saved = byTime.get(t);
    if (saved?.source === "archive") continue;
    if (!saved && now < t + 2) continue;
    let r: Round;
    if (saved) {
      r = { ...saved };
    } else {
      const past = Array.from({ length: 61 }, (_, i) =>
        grid.get(t - 60 * (61 - i)),
      );
      if (!past.every((b): b is Bar => !!b)) continue;
      const state = nextPriorState(prev || null, t);
      const frozen = opening(t, past, state.prior, state.context);
      if (!frozen) continue;
      r = {
        ...frozen,
        open: first?.o ?? null,
        review: null,
        proxy: null,
        end: null,
        official: null,
        ai: null,
        source: now - t < 60 ? "live" : "backfill",
      };
    }
    if (first && r.open == null) r.open = first.o;
    if (first && now >= t + 62 && !r.review) r.review = review(r, first);
    if (
      now >= t + 302 &&
      !r.proxy &&
      [0, 60, 120, 180, 240].every((k) => grid.has(t + k))
    ) {
      const last = grid.get(t + 240)!;
      r.end = (last.o + last.h + last.l + last.c) / 4;
      r.proxy = r.end >= r.anchor ? 1 : -1;
    }
    byTime.set(t, r);
    if (!saved) added.push(r);
    else if (
      saved.review !== r.review ||
      saved.proxy !== r.proxy ||
      saved.open !== r.open
    )
      changed.push(r);
  }
  return { added, changed };
}

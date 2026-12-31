import { expect, it } from "vitest";
import { derive } from "../server/derive";
import { opening } from "./engine";
import { previewNext, refreshingPreview } from "./preview";
import { blank, levels, type Bar, type Round } from "./pulse";

const t = 1_800_000_000;
function fixture() {
  const bars: Bar[] = Array.from({ length: 66 }, (_, i) => ({
    t: t - (66 - i) * 60,
    o: 100,
    h: 101,
    l: 99,
    c: i % 4 < 2 ? 100 : 101,
    v: 2,
  }));
  const current: Round = {
    ...opening(t - 300, bars.slice(0, 61), blank())!,
    anchor: 100,
    picks: {
      strict: { side: -1, prior: 1, need: levels.strict[1] },
      normal: { side: 1, prior: 1, need: levels.normal[1] },
      base: { side: 0, prior: 1, need: levels.base[1] },
    },
    open: 100,
    end: null,
    proxy: null,
    review: null,
    official: null,
    ai: null,
    source: "live",
  };
  return { bars, current, now: t - 10, quote: { price: 102, t: t - 10 } };
}

it("accelerates polling before display and stops at rollover", () => {
  expect(refreshingPreview(t - 19)).toBe(false);
  expect(refreshingPreview(t - 18)).toBe(true);
  expect(refreshingPreview(t - 1)).toBe(true);
  expect(refreshingPreview(t)).toBe(false);
});

it("only previews the adjacent round from ten seconds before rollover to the last second", () => {
  const input = fixture();
  expect(
    previewNext({ ...input, now: t - 11, quote: { t: t - 11, price: 102 } }),
  ).toBeNull();
  expect(previewNext(input)?.t).toBe(t);
  expect(previewNext({ ...input, now: t - 1 })?.t).toBe(t);
  expect(previewNext({ ...input, now: t })).toBeNull();
  expect(previewNext({ ...input, current: null })).toBeNull();
  expect(
    previewNext({ ...input, current: { ...input.current, t: t - 600 } }),
  ).toBeNull();
  expect(
    previewNext({ ...input, current: { ...input.current, source: "archive" } }),
  ).toBeNull();
  expect(
    previewNext({ ...input, current: { ...input.current, source: "backfill" } })
      ?.t,
  ).toBe(t);
});

it.each([102, 98, 100])(
  "matches the next official calculation if the provisional close stays at %d",
  (price) => {
    const input = fixture();
    input.quote.price = price;
    const unchanged = structuredClone(input);
    const result = previewNext(input);
    expect(input).toEqual(unchanged);
    const bars = structuredClone(input.bars);
    const last = bars.at(-1)!;
    last.c = price;
    last.h = Math.max(price, last.h);
    last.l = Math.min(price, last.l);
    const { added } = derive(bars, [input.current], t + 2, t - 300);
    expect(result).toEqual({ t, picks: added[0].picks, prob: added[0].prob });
    expect(result?.picks.strict.prior).toBe(price >= 100 ? 2 : 0);
    expect(result?.picks.normal.prior).toBe(price >= 100 ? 0 : 2);
    expect(result?.picks.base.prior).toBe(1);
    expect(result?.picks.base.side).toBe(Math.sign(price - 100));
  },
);

it("can change as the last quote crosses the base direction threshold", () => {
  const input = fixture();
  input.quote.price = 100.5;
  expect(previewNext(input)?.picks.base.side).toBe(0);
  input.quote.price = 101.5;
  expect(previewNext(input)?.picks.base.side).toBe(1);
  input.quote.price = 98.5;
  expect(previewNext(input)?.picks.base.side).toBe(-1);
});

it("rejects absent, stale, future or invalid quotes", () => {
  const input = fixture();
  const { now } = input;
  for (const quote of [
    null,
    { price: 101, t: now - 21 },
    { price: 101, t: now + 1 },
    { price: 0, t: now },
    { price: NaN, t: now },
  ])
    expect(previewNext({ ...input, quote })).toBeNull();
  expect(previewNext({ ...input, quote: { price: 101, t: now - 20 } })?.t).toBe(
    t,
  );
});

it("requires the forming minute and 60 complete contiguous minutes of trading", () => {
  const input = fixture();
  const bars = input.bars.slice(-61);
  expect(previewNext({ ...input, bars })).toEqual(previewNext(input));
  for (const invalid of [
    bars.slice(1),
    input.bars.slice(0, -1),
    input.bars.filter((_, i) => i !== 50),
    bars.map((b, i) => (i === 10 ? { ...b, t: b.t + 60 } : b)),
    bars.map((b, i) => (i === 4 || i === 60 ? { ...b, v: 0 } : b)),
    bars.map((b, i) => (i === 60 ? { ...b, c: NaN } : b)),
    bars.map((b, i) => (i === 60 ? { ...b, t } : b)),
  ])
    expect(previewNext({ ...input, bars: invalid })).toBeNull();
});

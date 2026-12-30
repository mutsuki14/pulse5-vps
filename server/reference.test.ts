import { readFileSync } from "node:fs";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { derive } from "./derive";
import { openDatabase } from "../scripts/sqlite.mjs";
import { preferredReference, usableReference } from "../shared/selection";
import type { Bar, Decision } from "../shared/pulse";
import { isVenue, marketPair } from "../shared/api";
import { claimReview, reviewAt } from "./reviews";
import { reference, referenceWindow } from "./reference";
import { fetchReferenceBars, fetchReferenceQuote } from "./feed";

vi.mock("./feed", () => ({
  fetchReferenceBars: vi.fn(),
  fetchReferenceQuote: vi.fn(),
}));
const t = 1798351200;
let now = t + 12;
function bars(base = 50000, end = now): Bar[] {
  return Array.from({ length: 120 }, (_, i) => {
    const o = base + (i % 9);
    return {
      t: Math.floor(end / 60) * 60 - (119 - i) * 60,
      o,
      c: o + 2,
      h: o + 3,
      l: o - 2,
      v: 1,
    };
  });
}
let db: ReturnType<typeof openDatabase>;
beforeEach(() => {
  now = t + 12;
  db = openDatabase();
  vi.spyOn(Date, "now").mockImplementation(() => now * 1000);
  vi.mocked(fetchReferenceBars).mockImplementation(async (venue) =>
    bars(venue === "kraken" ? 50000 : 51000),
  );
  vi.mocked(fetchReferenceQuote).mockImplementation(async (venue) => ({
    t: now - 3,
    price: venue === "kraken" ? 50001 : 51001,
  }));
});
afterEach(() => {
  db.close();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

it("automatic selection pins only for the chosen slot and honors manual selection", () => {
  const pin = { t, venue: "bitstamp" as const };
  expect(preferredReference("auto", null, now, false)).toBeUndefined();
  expect(preferredReference("auto", null, now, true)).toBe("auto");
  expect(preferredReference("auto", pin, now, false)).toBe("bitstamp");
  expect(preferredReference("auto", pin, t + 300, false)).toBeUndefined();
  expect(preferredReference("coinbase", pin, now, true)).toBeUndefined();
  expect(preferredReference("kraken", pin, now, true)).toBe("kraken");
  expect(preferredReference("gate", pin, now, false)).toBe("gate");
  expect(preferredReference("auto", { t, venue: "gate" }, now, false)).toBe(
    "gate",
  );
  expect(marketPair("gate")).toBe("BTC/USDT");
  expect(marketPair("coinbase")).toBe("BTC/USD");
  expect(marketPair("bitstamp")).toBe("BTC/USD");
  expect(isVenue("constructor")).toBe(false);
  expect(isVenue("gate")).toBe(true);
});
it("keeps Gate USDT snapshots isolated and never borrows a USD quote or chart", async () => {
  const usd = await reference(db, "bitstamp");
  vi.mocked(fetchReferenceBars).mockResolvedValueOnce(bars(53000));
  vi.mocked(fetchReferenceQuote).mockResolvedValueOnce({
    t: now,
    price: 53001,
  });
  const gate = await reference(db, "gate");
  expect(gate.ready).toBe(true);
  expect(gate.current!.open! - usd.current!.open!).toBe(2000);
  expect(gate.quote?.price).toBe(53001);
  expect((await reference(db, "bitstamp")).bars).toEqual(usd.bars);
  vi.mocked(fetchReferenceQuote).mockResolvedValueOnce({
    t: now - 21,
    price: 53001,
  });
  const delayed = await reference(db, "gate");
  expect(delayed).toMatchObject({ ready: false, current: null, venue: "gate" });
  expect(delayed.bars).toEqual(gate.bars);
  expect(fetchReferenceQuote).toHaveBeenCalledTimes(4);
});
it("rejects a Gate claim when an existing pre-upgrade review used the same opening", async () => {
  const pending: Decision = {
    status: "pending",
    at: now,
    confidence: null,
    latency: 0,
  };
  await db
    .prepare("INSERT INTO pulse_reviews(t,venue,body) VALUES(?,?,?)")
    .bind(t, "kraken", JSON.stringify(pending))
    .run();
  const clockDb = {
    ...db,
    prepare: (sql: string) =>
      db.prepare(sql.replaceAll("unixepoch()", String(now))),
  };
  expect(await reviewAt(clockDb, t, now)).toEqual({
    slot: { t, venue: "kraken" },
    decision: pending,
  });
  expect(await claimReview(clockDb, { t, venue: "gate" }, pending)).toBe(false);
  now += 300;
  expect(
    await claimReview(
      clockDb,
      { t: t + 300, venue: "gate" },
      { ...pending, at: now },
    ),
  ).toBe(true);
  expect((await reviewAt(clockDb, t + 300, now))?.slot.venue).toBe("gate");
});
it("a stale quote skips Kraken, but a manually selected feed never silently switches", async () => {
  vi.mocked(fetchReferenceQuote).mockResolvedValueOnce({
    price: 99,
    t: now - 21,
  });
  const fallback = await reference(db, "auto");
  expect(fallback.venue).toBe("bitstamp");
  expect(fetchReferenceBars).not.toHaveBeenCalledWith("gate");
  expect(fallback.ready).toBe(true);
  expect(usableReference(fallback, now)).toBe(true);
  expect(usableReference(fallback, now + 16)).toBe(false);
  expect(usableReference(fallback, t + 300)).toBe(false);
  vi.mocked(fetchReferenceQuote).mockRejectedValueOnce(Error("429"));
  expect(await reference(db, "kraken")).toMatchObject({
    venue: "kraken",
    current: null,
    ready: false,
  });
});
it("opening, review and previous proxy are independent of the primary rounds table", async () => {
  await db.prepare("INSERT INTO pulse_state(id,bars) VALUES(1,'[]')").run();
  const open = await reference(db, "auto");
  expect(open.ready).toBe(true);
  expect(open.current?.review).toBeNull();
  const other = await reference(db, "bitstamp");
  expect(other.current!.open! - open.current!.open!).toBe(1000);
  now = t + 61;
  expect((await reference(db, "kraken")).current?.review).toBeNull();
  now = t + 69;
  vi.mocked(fetchReferenceBars).mockResolvedValueOnce(bars(50003));
  const reviewed = await reference(db, "kraken");
  expect(reviewed.current?.open).toBe(open.current?.open);
  expect(reviewed.current?.picks).toEqual(open.current?.picks);
  expect(reviewed.current?.review).toBeTruthy();
  expect(reviewed.current?.official).toBeNull();
  now = t + 305;
  const next = await reference(db, "kraken");
  expect(next.current?.t).toBe(t + 300);
  const prev = JSON.parse(
    (await db.prepare("SELECT bars FROM pulse_state WHERE id=2").first()).bars,
  ).rounds.find((r) => r.t === t);
  expect(prev.proxy).toBeTruthy();
  expect(prev.picks).toEqual(open.current?.picks);
  expect(
    await db.prepare("SELECT COUNT(*) n FROM pulse_rounds").first(),
  ).toEqual({ n: 0 });
  expect(
    await db.prepare("SELECT bars FROM pulse_state WHERE id=1").first(),
  ).toEqual({ bars: "[]" });
});
it("no opening from missing candles, no partial-minute review and no placeholder open", () => {
  const gap = bars().filter((b) => b.t !== t - 120);
  expect(
    referenceWindow(gap, [], now).rounds.find((r) => r.t === t),
  ).toBeUndefined();
  const zero = bars();
  zero.at(-1)!.v = 0;
  expect(
    referenceWindow(zero, [], now).rounds.find((r) => r.t === t)?.open,
  ).toBeNull();
  expect(() => referenceWindow(bars(), [], now + 60)).toThrow("Stale");
});
it("concurrent refreshes only accept the first opening", async () => {
  vi.mocked(fetchReferenceBars)
    .mockResolvedValueOnce(bars(45000))
    .mockResolvedValueOnce(bars(47000));
  const results = await Promise.all([
    reference(db, "kraken"),
    reference(db, "kraken"),
  ]);
  expect(results[0].current?.open).toBe(45002);
  expect(results[0].current).toEqual(results[1].current);
});
it.each([240, 720])(
  "matches a full %i-candle replay across rollover, revised bars and missing slots",
  (size) => {
    const fixture: Bar[] = JSON.parse(
      readFileSync("server/lastBars.json", "utf8"),
    );
    const slot = Math.floor(fixture.at(-1)!.t / 300) * 300;
    const past = fixture.filter((b) => b.t < slot).slice(-size);
    const saved = referenceWindow(past, [], slot - 1).rounds;
    expect(saved.at(-1)?.t).toBe(slot - 300);
    expect(saved.at(-1)?.proxy).toBeNull();
    const before = structuredClone(saved);
    for (const offset of [0, 2, 55, 62, 240]) {
      const now = slot + offset;
      const input = fixture.filter((b) => b.t <= now).slice(-size);
      const revised = input.map((b) =>
        b.t === slot - 300 ? { ...b, o: b.h } : b,
      );
      const gap = input.filter((b) => b.t !== slot - 60);
      const zero = input.map((b) =>
        b.t === slot - 61 * 60 ? { ...b, v: 0 } : b,
      );
      for (const bars of [input, revised, gap, zero]) {
        for (const prior of [saved, saved.slice(0, -1), []]) {
          const from = Math.ceil((bars[0].t + 61 * 60) / 300) * 300;
          const delta = derive(
            bars.filter((b) => b.v > 0),
            prior,
            now,
            from,
          );
          const all = new Map(
            [...prior, ...delta.added, ...delta.changed].map((r) => [r.t, r]),
          );
          const expected = [...all.values()].filter((r) => r.t >= slot - 300);
          const next = referenceWindow(bars, prior, now);
          expect(next.rounds).toStrictEqual(expected);
          expect(next.bars).toBe(bars);
        }
      }
    }
    expect(saved).toEqual(before);
  },
);
it("a failed refresh cannot turn cached candles into a current signal", async () => {
  expect((await reference(db, "kraken")).ready).toBe(true);
  now += 60;
  vi.mocked(fetchReferenceBars).mockRejectedValue(Error("offline"));
  expect(await reference(db, "auto")).toMatchObject({
    ready: false,
    current: null,
  });
});

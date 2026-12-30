import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Feed from "./feed";

const T = 1_798_347_000; // 2026-12-27T04:50:00Z, minute and five-minute aligned.
const candle = (t: number, c = 102) => [t, 99, 105, 100, c, 2];
const reply = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
function event(t = T, reverse = false): Record<string, unknown> {
  const iso = (s: number) => new Date(s * 1000).toISOString();
  return {
    slug: `btc-updown-5m-${t}`,
    closed: true,
    startTime: iso(t),
    endDate: iso(t + 300),
    eventMetadata: { priceToBeat: "100", finalPrice: "101" },
    markets: [
      {
        slug: `btc-updown-5m-${t}`,
        closed: true,
        eventStartTime: iso(t),
        endDate: iso(t + 300),
        resolutionStatus: "resolved",
        outcomes: JSON.stringify(reverse ? ["Down", "Up"] : ["Up", "Down"]),
        outcomePrices: JSON.stringify(reverse ? ["0", "1"] : ["1", "0"]),
      },
    ],
  };
}
const market = (e: Record<string, unknown>) =>
  (e.markets as Record<string, unknown>[])[0];

describe("public feed (offline)", () => {
  let feed: typeof Feed;
  let mock: ReturnType<typeof vi.fn>;
  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-27T04:51:30Z"));
    mock = vi.fn();
    vi.stubGlobal("fetch", mock);
    feed = await import("./feed");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  async function settle<T>(promise: Promise<T>): Promise<T> {
    const outcome = promise.then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await vi.runAllTimersAsync();
    const result = await outcome;
    if ("error" in result) throw result.error;
    return result.value;
  }

  it("sorts, decodes OHLCV, removes exact duplicates and never interpolates", async () => {
    mock.mockResolvedValue(
      reply([
        candle(T + 120),
        candle(T),
        candle(T),
        candle(T - 60),
        candle(T + 180),
      ]),
    );
    expect(await settle(feed.fetchBars(T, T + 180))).toEqual([
      { t: T, o: 100, h: 105, l: 99, c: 102, v: 2 },
      { t: T + 120, o: 100, h: 105, l: 99, c: 102, v: 2 },
    ]);
  });

  it("does not round a requested range into shifted candle timestamps; keeps forming minutes", async () => {
    mock.mockResolvedValue(reply([candle(T), candle(T + 60), candle(T + 120)]));
    expect(
      (await settle(feed.fetchBars(T + 10, T + 90))).map((b) => b.t),
    ).toEqual([T + 60]);
    const url = new URL(mock.mock.calls[0][0]);
    expect(url.searchParams.get("start")).toBe(String(T));
    expect(url.searchParams.get("end")).toBe(String(T + 120));
  });

  it("supports a full three days with chunks below 300 and bounded concurrency", async () => {
    let active = 0,
      peak = 0;
    mock.mockImplementation(async (input: URL) => {
      active++;
      peak = Math.max(peak, active);
      const url = new URL(input);
      const lo = Number(url.searchParams.get("start")),
        hi = Number(url.searchParams.get("end"));
      expect((hi - lo) / 60 + 1).toBeLessThan(300);
      await new Promise((resolve) => setTimeout(resolve, 500));
      active--;
      return reply(
        Array.from({ length: (hi - lo) / 60 + 1 }, (_, i) =>
          candle(lo + i * 60),
        ).reverse(),
      );
    });
    const bars = await settle(feed.fetchBars(T, T + 3 * 86400));
    expect(bars).toHaveLength(4320);
    expect(bars[0].t).toBe(T);
    expect(bars.at(-1)?.t).toBe(T + 3 * 86400 - 60);
    expect(mock).toHaveBeenCalledTimes(18);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(3);
  });

  it("reads the Coinbase public fallback using the identical OHLCV convention", async () => {
    mock.mockResolvedValue(
      reply({
        candles: [
          {
            start: String(T),
            low: "99",
            high: "105",
            open: "100",
            close: "102",
            volume: "2",
          },
        ],
      }),
    );
    const data = await settle(feed.fetchBars(T, T + 60, "advanced"));
    expect(data).toEqual([{ t: T, l: 99, h: 105, o: 100, c: 102, v: 2 }]);
    const request = new URL(mock.mock.calls[0][0]);
    expect(request.hostname).toBe("api.coinbase.com");
    expect(request.searchParams.get("granularity")).toBe("ONE_MINUTE");
    expect(Number(request.searchParams.get("end"))).toBeLessThanOrEqual(
      Date.now() / 1000,
    );
  });
  it("rejects invalid ranges before network access", async () => {
    for (const [a, b] of [
      [T, T - 1],
      [T, T + 3 * 86400 + 1],
      [NaN, T],
      [T / 100 + 0.1, T],
      [-1, T],
    ])
      await expect(feed.fetchBars(a, b)).rejects.toThrow(RangeError);
    expect(await feed.fetchBars(T, T)).toEqual([]);
    expect(mock).not.toHaveBeenCalled();
  });

  it("drops malformed, non-minute, invalid OHLC and conflicting candles", async () => {
    mock.mockResolvedValue(
      reply([
        candle(T),
        candle(T, 103),
        candle(T + 1),
        [T + 60, 105, 99, 100, 101, 1],
        [T + 120, 99, 105, 100, 101, -1],
        [T + 180, 99, 105, 100, null, 1],
        candle(T + 240),
      ]),
    );
    expect((await settle(feed.fetchBars(T, T + 300))).map((b) => b.t)).toEqual([
      T + 240,
    ]);
  });

  it("rejects failed or non-array candle responses instead of fabricating gaps", async () => {
    mock.mockResolvedValueOnce(reply({ message: "unavailable" }, 503));
    await expect(settle(feed.fetchBars(T, T + 60))).rejects.toThrow("HTTP 503");
    mock.mockResolvedValueOnce(reply({ message: "bad candles" }));
    await expect(settle(feed.fetchBars(T, T + 60))).rejects.toThrow(
      "candles response",
    );
  });

  it("uses ticker trade time and last price, not local time or bid/ask", async () => {
    mock.mockResolvedValue(
      reply({
        time: "2026-12-27T04:50:07.987Z",
        price: "49123.45",
        bid: "1",
        ask: "2",
      }),
    );
    expect(await settle(feed.fetchQuote())).toEqual({
      t: T + 7,
      price: 49123.45,
    });
    expect(new URL(mock.mock.calls[0][0]).pathname).toBe(
      "/products/BTC-USD/ticker",
    );
    expect(mock.mock.calls[0][1]).toMatchObject({
      redirect: "error",
      credentials: "omit",
      headers: {
        Accept: "application/json",
        "User-Agent": expect.stringMatching(/^Pulse5\//),
      },
    });
  });

  it("rejects a missing trade time or invalid price", async () => {
    for (const row of [
      { price: "10" },
      { time: "bad", price: "10" },
      { time: new Date().toISOString(), price: "0" },
    ]) {
      mock.mockResolvedValueOnce(reply(row));
      await expect(settle(feed.fetchQuote())).rejects.toThrow("ticker");
    }
  });

  it("reads Gate BTC/USDT minute OHLC in exchange order with BTC volume and only the current candle open", async () => {
    const bar = (t: number, v = "2", closed = "true") => [
      String(t),
      "201.42",
      "102",
      "105",
      "99",
      "100",
      v,
      closed,
    ];
    mock.mockResolvedValueOnce(
      reply([
        bar(T + 60, "3", "false"),
        bar(T),
        bar(T - 60, "2", "false"),
        bar(T - 120, "0"),
        bar(T - 180, "-1"),
        bar(T - 240),
        bar(T - 240, "1"),
        bar(T - 300).slice(0, 7),
        bar(T + 120),
      ]),
    );
    expect(await settle(feed.fetchReferenceBars("gate"))).toEqual([
      { t: T - 120, o: 100, h: 105, l: 99, c: 102, v: 0 },
      { t: T, o: 100, h: 105, l: 99, c: 102, v: 2 },
      { t: T + 60, o: 100, h: 105, l: 99, c: 102, v: 3 },
    ]);
    expect(String(mock.mock.calls[0][0])).toBe(
      "https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=BTC_USDT&interval=1m&limit=240",
    );
  });

  it("orders Gate trades by fractional milliseconds and excludes wrong pairs and inconsistent timestamps", async () => {
    const trade = {
      id: "21",
      currency_pair: "BTC_USDT",
      create_time: String(T),
      create_time_ms: `${T}452.824000`,
      price: "102.5",
    };
    mock.mockResolvedValueOnce(
      reply([
        trade,
        { ...trade, id: "22", create_time_ms: `${T}452.821000`, price: "100" },
        { ...trade, currency_pair: "BTC_USD", price: "104" },
        { ...trade, create_time: String(T - 1), price: "105" },
        {
          ...trade,
          create_time: String(T + 90),
          create_time_ms: `${T + 90}001.0`,
        },
      ]),
    );
    expect(await settle(feed.fetchReferenceQuote("gate"))).toEqual({
      t: T,
      price: 102.5,
    });
    expect(String(mock.mock.calls[0][0])).toBe(
      "https://api.gateio.ws/api/v4/spot/trades?currency_pair=BTC_USDT&limit=5",
    );
    mock.mockResolvedValueOnce(reply([trade, { ...trade, price: "101" }]));
    await expect(settle(feed.fetchReferenceQuote("gate"))).rejects.toThrow(
      "Conflicting gate trade ID",
    );
  });

  it("resolves by outcomes order and accepts arrays or JSON strings", async () => {
    const e = event(T, true);
    market(e).outcomes = ["Down", "Up"];
    market(e).outcomePrices = [0, 1];
    mock.mockResolvedValue(reply([e]));
    expect(await settle(feed.fetchOfficial([T, T]))).toEqual(
      new Map([[T, { side: 1, start: 100, end: 101 }]]),
    );
    expect(new URL(mock.mock.calls[0][0]).searchParams.getAll("slug")).toEqual([
      `btc-updown-5m-${T}`,
    ]);
  });

  it("only settles a real order against its exact condition and five-minute event", async () => {
    const e = event(T, true);
    const condition = "0x" + "bc".repeat(32);
    const required = new Map([[T, condition]]);
    for (const id of [
      undefined,
      "0x" + "cb".repeat(32),
      condition.toUpperCase(),
    ]) {
      market(e).conditionId = id;
      mock.mockResolvedValueOnce(reply([e]));
      const got = await settle(feed.fetchOfficial([T], required));
      expect(got.get(T)?.side).toBe(
        id === condition.toUpperCase() ? 1 : undefined,
      );
    }
    mock.mockResolvedValueOnce(reply([e]));
    expect((await settle(feed.fetchOfficial([T], new Map()))).size).toBe(0);
  });

  it("refreshes the settlement query across CDN cache buckets without accepting a stale or different winner", async () => {
    vi.setSystemTime((T + 302) * 1000);
    const e = event(T);
    const id = "0x" + "af".repeat(32);
    market(e).conditionId = id;
    const required = new Map([[T, id]]);
    mock.mockResolvedValueOnce(reply([{ ...e, closed: false }]));
    expect((await settle(feed.fetchOfficial([T], required))).size).toBe(0);
    vi.advanceTimersByTime(5000);
    mock.mockResolvedValueOnce(reply([e]));
    expect((await settle(feed.fetchOfficial([T], required))).get(T)?.side).toBe(
      1,
    );
    const urls = mock.mock.calls.map(([u]) => new URL(u));
    expect(
      urls.map((u) => Date.parse(u.searchParams.get("end_date_max")!)),
    ).toEqual([(T + 305) * 1000, (T + 310) * 1000]);
    expect(
      urls.every((u) => u.searchParams.get("slug") === "btc-updown-5m-" + T),
    ).toBe(true);
  });

  it("requires closed, explicitly resolved markets and exact binary winners", async () => {
    const changes: Array<(e: Record<string, unknown>) => void> = [
      (e) => {
        e.closed = false;
      },
      (e) => {
        market(e).closed = false;
      },
      (e) => {
        delete market(e).resolutionStatus;
      },
      (e) => {
        market(e).resolutionStatus = "disputed";
      },
      (e) => {
        market(e).umaResolutionStatus = "proposed";
      },
      (e) => {
        market(e).outcomePrices = '["0.999", "0.001"]';
      },
      (e) => {
        market(e).outcomePrices = '["1", "1"]';
      },
      (e) => {
        market(e).outcomes = '["Yes", "No"]';
      },
    ];
    for (const change of changes) {
      const e = event();
      change(e);
      mock.mockResolvedValueOnce(reply([e]));
      expect((await settle(feed.fetchOfficial([T]))).size).toBe(0);
    }
  });

  it("rejects shifted times, creation-time substitution and ambiguous duplicate markets/events", async () => {
    const changes: Array<(e: Record<string, unknown>) => void> = [
      (e) => {
        e.startTime = new Date((T + 300) * 1000).toISOString();
      },
      (e) => {
        delete market(e).eventStartTime;
        market(e).startDate = new Date(T * 1000).toISOString();
      },
      (e) => {
        market(e).endDate = new Date((T + 600) * 1000).toISOString();
      },
      (e) => {
        e.endDate = new Date((T + 600) * 1000).toISOString();
      },
      (e) => {
        (e.markets as unknown[]).push({ ...market(e) });
      },
    ];
    for (const change of changes) {
      const e = event();
      change(e);
      mock.mockResolvedValueOnce(reply([e]));
      expect((await settle(feed.fetchOfficial([T]))).size).toBe(0);
    }
    mock.mockResolvedValueOnce(reply([event(), event()]));
    expect((await settle(feed.fetchOfficial([T]))).size).toBe(0);
  });

  it("requires supplied start/end prices to agree with winner and each other; allows absent metadata", async () => {
    for (const metadata of [
      { priceToBeat: 100, finalPrice: 99 },
      { priceToBeat: 0, finalPrice: 101 },
      { priceToBeat: "NaN", finalPrice: 101 },
    ]) {
      const e = event();
      e.eventMetadata = metadata;
      mock.mockResolvedValueOnce(reply([e]));
      expect((await settle(feed.fetchOfficial([T]))).size).toBe(0);
    }
    const conflict = event();
    market(conflict).priceToBeat = 99;
    mock.mockResolvedValueOnce(reply([conflict]));
    expect((await settle(feed.fetchOfficial([T]))).size).toBe(0);
    const tie = event();
    tie.eventMetadata = { priceToBeat: 100, finalPrice: 100 };
    mock.mockResolvedValueOnce(reply([tie]));
    expect((await settle(feed.fetchOfficial([T]))).get(T)?.side).toBe(1);
    const absent = event();
    delete absent.eventMetadata;
    mock.mockResolvedValueOnce(reply([absent]));
    expect((await settle(feed.fetchOfficial([T]))).get(T)).toEqual({
      side: 1,
      start: null,
      end: null,
    });
  });

  it("fetches 100 exact slugs in two bounded batches, not unrelated pages", async () => {
    mock.mockImplementation(async (input: URL) => {
      const url = new URL(input);
      expect(url.origin + url.pathname).toBe(
        "https://gamma-api.polymarket.com/events",
      );
      const slugs = url.searchParams.getAll("slug");
      expect(slugs).toHaveLength(50);
      expect(url.searchParams.get("limit")).toBe("50");
      return reply(
        slugs.map((s) => event(Number(s.split("-").at(-1)), true)).reverse(),
      );
    });
    const times = Array.from({ length: 100 }, (_, i) => T - i * 300);
    const result = await settle(feed.fetchOfficial(times));
    expect(result.size).toBe(100);
    expect([...result.keys()]).toEqual([...times].sort((a, b) => a - b));
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it("checks omitted slugs once in a batch and ignores unrelated results", async () => {
    mock.mockResolvedValueOnce(reply([event(T), event(T + 600)]));
    mock.mockResolvedValueOnce(reply([event(T + 300)]));
    expect((await settle(feed.fetchOfficial([T, T + 300]))).size).toBe(2);
    expect(new URL(mock.mock.calls[1][0]).searchParams.getAll("slug")).toEqual([
      `btc-updown-5m-${T + 300}`,
    ]);
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it("returns partial settlements on transport failure and stops new calls after rate limiting", async () => {
    const times = Array.from({ length: 150 }, (_, i) => T + i * 300);
    mock.mockResolvedValueOnce(
      reply(Array.from({ length: 50 }, (_, i) => event(times[i]))),
    );
    mock.mockResolvedValueOnce(reply({ error: "rate limited" }, 429));
    const result = await settle(feed.fetchOfficial(times));
    expect(result.size).toBe(50);
    // One next batch may already have started on the other worker, but never a retry storm.
    expect(mock.mock.calls.length).toBeLessThanOrEqual(3);
    mock.mockRejectedValueOnce(new Error("timeout"));
    expect((await settle(feed.fetchOfficial([T]))).size).toBe(0);
  });

  it("bounds official inputs and avoids all I/O for empty inputs", async () => {
    expect(await feed.fetchOfficial([])).toEqual(new Map());
    await expect(feed.fetchOfficial([T + 1])).rejects.toThrow(RangeError);
    await expect(
      feed.fetchOfficial(Array.from({ length: 201 }, (_, i) => T + i * 300)),
    ).rejects.toThrow(RangeError);
    expect(mock).not.toHaveBeenCalled();
  });
});

// Opt-in only: normal pnpm exec vitest run server/feed.test.ts is entirely offline.
describe.skipIf(process.env.FEED_LIVE !== "1")(
  "public feed (live verification)",
  () => {
    it("checks recent candles, ticker, current 30 slots and a 100-slot batch with timestamps and quality", async () => {
      const feed = await import("./feed");
      const at = new Date().toISOString();
      const now = Math.floor(Date.now() / 1000);
      const slot = Math.floor(now / 300) * 300;
      const start = Math.floor((now - 90 * 60) / 60) * 60;
      const times30 = Array.from(
        { length: 30 },
        (_, i) => slot - (29 - i) * 300,
      );
      const t0 = Date.now();
      const [bars, quote, official30] = await Promise.all([
        feed.fetchBars(start, now + 1),
        feed.fetchQuote(),
        feed.fetchOfficial(times30),
      ]);
      const times100 = Array.from(
        { length: 100 },
        (_, i) => slot - (99 - i) * 300,
      );
      const official100 = await feed.fetchOfficial(times100);
      const gaps = bars
        .slice(1)
        .filter((b, i) => b.t !== bars[i].t + 60)
        .map((b, i) => b.t);
      const missing30 = times30.filter((t) => !official30.has(t));
      const missing100 = times100.filter((t) => !official100.has(t));
      console.log(
        "FEED_LIVE_QUALITY",
        JSON.stringify({
          startedAt: at,
          finishedAt: new Date().toISOString(),
          elapsedMs: Date.now() - t0,
          candles: {
            requested: [start, now + 1],
            count: bars.length,
            first: bars[0]?.t,
            last: bars.at(-1)?.t,
            gapNextTimestamps: gaps,
            includesCurrentMinute: bars.at(-1)?.t === Math.floor(now / 60) * 60,
          },
          quote: { ...quote, ageSecondsAtStart: now - quote.t },
          official30: {
            requested: [times30[0], slot + 300],
            count: official30.size,
            missing: missing30,
            withPrices: [...official30.values()].filter(
              (v) => v.start !== null && v.end !== null,
            ).length,
          },
          official100: {
            requested: [times100[0], slot + 300],
            count: official100.size,
            missing: missing100,
            withPrices: [...official100.values()].filter(
              (v) => v.start !== null && v.end !== null,
            ).length,
          },
        }),
      );
      expect(bars.length).toBeGreaterThan(60);
      expect(
        bars.every(
          (b, i) =>
            b.t >= start &&
            b.t <= now &&
            b.t % 60 === 0 &&
            (!i || b.t > bars[i - 1].t),
        ),
      ).toBe(true);
      expect(quote.price).toBeGreaterThan(0);
      expect(quote.t).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 2);
      expect(official30.size).toBeGreaterThan(20);
      expect(official100.size).toBeGreaterThan(80);
      expect([...official100.keys()].every((t) => times100.includes(t))).toBe(
        true,
      );
    }, 60_000);
  },
);

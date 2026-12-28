import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Feed from "./feed";

const T = 1_798_347_000;
const kraken = (rows: unknown[]) => ({
  error: [],
  result: { XXBTZUSD: rows, last: "123" },
});
const kBar = (t: number, c = "102") => [
  t,
  "100",
  "105",
  "99",
  c,
  "101",
  "2",
  8,
];
const kTrade = (t: number, price: string, id: number) => [
  price,
  "0.01",
  t,
  "b",
  "m",
  "",
  id,
];
const bBar = (t: number) => ({
  timestamp: String(t),
  open: "100",
  high: "105",
  low: "99",
  close: "102",
  volume: "2",
});
const bTrade = (t: number, price: string, id: number) => ({
  date: String(t),
  price,
  tid: String(id),
});
const bar = (t: number) => ({ t, o: 100, h: 105, l: 99, c: 102, v: 2 });

describe("reference feeds (offline)", () => {
  let feed: typeof Feed;
  let request: ReturnType<typeof vi.fn>;
  function reply(value: unknown) {
    request.mockResolvedValueOnce(Response.json(value));
  }
  beforeEach(async () => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime((T + 30) * 1000);
    request = vi.fn();
    vi.stubGlobal("fetch", request);
    feed = await import("./feed");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("selects Kraken BTC/USD OHLCV, keeps the forming minute and drops all conflicting copies", async () => {
    reply(
      kraken([
        kBar(T),
        kBar(T - 60),
        kBar(T - 120),
        kBar(T - 120),
        kBar(T - 60, "103"),
        kBar(T - 60),
        kBar(T + 60),
        kBar(T - 1),
        kBar(T - 180, "106"),
        kBar(T - 240, "NaN"),
      ]),
    );
    expect(await feed.fetchReferenceBars("kraken")).toEqual([
      bar(T - 120),
      bar(T),
    ]);
    expect(String(request.mock.calls[0][0])).toBe(
      "https://api.kraken.com/0/public/OHLC?pair=XBTUSD&interval=1",
    );
  });

  it("decodes Bitstamp string fields and never fills holes", async () => {
    reply({
      data: {
        pair: "BTC/USD",
        ohlc: [
          bBar(T),
          bBar(T - 180),
          bBar(T + 60),
          { ...bBar(T - 60), volume: "-1" },
          { ...bBar(T - 120), open: "0" },
          { ...bBar(T - 240), high: "98" },
          bBar(T - 300),
          { ...bBar(T - 300), volume: "1" },
        ],
      },
    });
    expect(await feed.fetchReferenceBars("bitstamp")).toEqual([
      bar(T - 180),
      bar(T),
    ]);
    expect(String(request.mock.calls[0][0])).toBe(
      "https://www.bitstamp.net/api/v2/ohlc/btcusd/?step=60&limit=240",
    );
  });

  it("picks the latest Kraken trade by fractional exchange time before truncating", async () => {
    reply(
      kraken([
        kTrade(T + 6.9, "101.5", 11),
        kTrade(T + 6.1, "101", 12),
        kTrade(T + 30.1, "103", 13),
        kTrade(T + 7, "-1", 14),
      ]),
    );
    expect(await feed.fetchReferenceQuote("kraken")).toEqual({
      t: T + 6,
      price: 101.5,
    });
    expect(String(request.mock.calls[0][0])).toBe(
      "https://api.kraken.com/0/public/Trades?pair=XBTUSD&count=5",
    );
  });

  it("resolves same-second Bitstamp trades by ID, discarding future and wrong-pair trades", async () => {
    reply([
      bTrade(T + 3, "101.2", 11),
      bTrade(T + 3, "101", 10),
      bTrade(T + 31, "500", 12),
      bTrade(T + 4, "Infinity", 13),
      { ...bTrade(T + 5, "1", 14), pair: "ETH/USD" },
      bTrade(T + 2, "100", 9),
    ]);
    expect(await feed.fetchReferenceQuote("bitstamp")).toEqual({
      t: T + 3,
      price: 101.2,
    });
    expect(String(request.mock.calls[0][0])).toBe(
      "https://www.bitstamp.net/api/v2/transactions/btcusd/?time=minute",
    );
  });

  it("rejects conflicting IDs and missing timestamps without substituting the local time", async () => {
    reply(kraken([kTrade(T, "101", 10), kTrade(T, "102", 10)]));
    await expect(feed.fetchReferenceQuote("kraken")).rejects.toThrow(
      "Conflicting",
    );
    reply([{ price: "101", tid: 12 }]);
    await expect(feed.fetchReferenceQuote("bitstamp")).rejects.toThrow(
      "Invalid",
    );
  });

  it("rejects Kraken errors and wrong markets even with plausible candles", async () => {
    reply({ ...kraken([kBar(T)]), error: ["EGeneral:Busy"] });
    await expect(feed.fetchReferenceBars("kraken")).rejects.toThrow("Invalid");
    reply({ data: { pair: "BTC/EUR", ohlc: [bBar(T)] } });
    await expect(feed.fetchReferenceBars("bitstamp")).rejects.toThrow(
      "Invalid",
    );
  });

  it("rejects unrecognized venues before I/O and never reads a different Kraken pair", async () => {
    await expect(feed.fetchReferenceBars("other" as never)).rejects.toThrow(
      RangeError,
    );
    expect(request).not.toHaveBeenCalled();
    reply({ error: [], result: { XXBTZEUR: [kTrade(T, "100", 1)] } });
    await expect(feed.fetchReferenceQuote("kraken")).rejects.toThrow("Invalid");
  });

  it("counts per-venue pacing against the request deadline", async () => {
    const deadline = vi.spyOn(AbortSignal, "timeout");
    reply(kraken([kBar(T)]));
    reply(kraken([kTrade(T, "101", 1)]));
    const jobs = Promise.all([
      feed.fetchReferenceBars("kraken"),
      feed.fetchReferenceQuote("kraken"),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][1]).toMatchObject({
      redirect: "error",
      credentials: "omit",
    });
    await vi.runAllTimersAsync();
    await jobs;
    expect(deadline.mock.calls[0][0]).toBe(6500);
    expect(deadline.mock.calls[1][0]).toBe(
      6500 - (Date.now() - (T + 30) * 1000),
    );
  });

  it("enforces response size and HTTP status bounds", async () => {
    reply(["x".repeat(200_001)]);
    await expect(feed.fetchReferenceQuote("bitstamp")).rejects.toThrow(
      "too large",
    );
    request.mockResolvedValueOnce(new Response("", { status: 429 }));
    await expect(feed.fetchReferenceBars("kraken")).rejects.toThrow("429");
  });
});

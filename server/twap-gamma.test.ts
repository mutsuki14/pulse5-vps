import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BoundaryConflict, readBoundaries } from "./twap-gamma";

const t = 1798597200;
const source = "https://data.chain.link/streams/btc-usd-twap-60s-streams";
const iso = (s: number) => new Date(s * 1000).toISOString();
const id = (s: number) => "0x" + s.toString(16).padStart(64, "0");
function event(s: number) {
  const slug = `btc-updown-5m-${s}`;
  return {
    slug,
    startTime: iso(s),
    endDate: iso(s + 300),
    resolutionSource: source,
    closed: false,
    eventMetadata: {
      priceToBeat: s === t ? "48182.5" : "48252.4",
      finalPrice: undefined as string | undefined,
    },
    markets: [
      {
        slug,
        eventStartTime: iso(s).replace(".000Z", "Z"),
        endDate: iso(s + 300),
        closed: false,
        resolutionStatus: "active",
        resolutionSource: source,
        conditionId: id(s),
        cryptoMarketConfig: {
          asset: "btc",
          duration: "5m",
          twapEnabled: true,
          twapLookbackSeconds: 60,
        },
        outcomes: '["Down","Up"]',
        outcomePrices: '["0","1"]',
      },
    ],
  };
}

const fetchMock = vi.fn();
const request = (events: unknown) => {
  fetchMock.mockResolvedValueOnce(
    new Response(
      typeof events === "string" ? events : JSON.stringify({ events }),
    ),
  );
  return readBoundaries(t, new AbortController().signal);
};

describe("read-only Gamma TWAP observations", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock.mockReset());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reads a single pair in any order, preserves raw numeric tokens and never infers the winner", async () => {
    const a = event(t),
      b = event(t + 300);
    Object.assign(a.markets[0], { priceToBeat: "48182.50000000000000000010" });
    const body = JSON.stringify({ events: [b, a] })
      .replace('"48182.5"', "48182.5000000000000000001")
      .replace('"48252.4"', "48182.5000000000000000002");
    expect(await request(body)).toEqual({
      condition: id(t),
      nextCondition: id(t + 300),
      start: "48182.5000000000000000001",
      end: "48182.5000000000000000002",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url.origin + url.pathname).toBe(
      "https://gamma-api.polymarket.com/events/keyset",
    );
    expect(url.searchParams.get("limit")).toBe("3");
    expect(url.searchParams.getAll("slug")).toEqual([a.slug, b.slug]);
    expect(options).toMatchObject({
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
    });
  });

  it("refreshes the Gamma cutoff every five seconds and retains both slugs", async () => {
    const clock = vi.spyOn(Date, "now");
    for (const offset of [0, 4, 5]) {
      clock.mockReturnValue((t + 300 + offset) * 1000);
      await request([event(t), event(t + 300)]);
    }
    expect(
      fetchMock.mock.calls.map(([url]) => url.searchParams.get("end_date_max")),
    ).toEqual([iso(t + 605), iso(t + 605), iso(t + 610)]);
  });

  it("tolerates unpublished opening metadata without substituting finalPrice", async () => {
    const a = event(t);
    a.eventMetadata.finalPrice = "48252.4";
    expect(
      await request([a, { ...event(t + 300), eventMetadata: null }]),
    ).toEqual({
      condition: id(t),
      nextCondition: id(t + 300),
      start: "48182.5",
      final: "48252.4",
    });
  });

  it("keeps the verified winner and actual final distinct from a conflicting adjacent price", async () => {
    const a = event(t),
      b = event(t + 300);
    a.closed = a.markets[0].closed = true;
    a.eventMetadata.finalPrice = "48180";
    a.markets[0].outcomePrices = '["1","0"]';
    expect((await request([a, b])).winner).toBeUndefined();
    a.markets[0].resolutionStatus = "resolved";
    // The event can remain open after the inner market reports resolution.
    expect(
      (await request([{ ...a, closed: false }, b])).winner,
    ).toBeUndefined();
    expect(await request([a, b])).toMatchObject({
      winner: -1,
      final: "48180",
      end: "48252.4",
    });
    a.markets[0].outcomePrices = '["0","1"]';
    expect((await request([a, b])).winner).toBeUndefined();
  });

  it("refuses ambiguous identity, source, labels, or metadata", async () => {
    const a = event(t),
      b = event(t + 300),
      m = b.markets[0];
    const withMarket = (patch: object) => ({
      ...b,
      markets: [{ ...m, ...patch }],
    });
    for (const bad of [
      a,
      { ...b, startTime: iso(t + 301) },
      { ...b, endDate: iso(t + 600).slice(0, -1) },
      { ...b, markets: [m, m] },
      { ...b, resolutionSource: "spot" },
      withMarket({ eventStartTime: iso(t) }),
      withMarket({ slug: a.slug }),
      withMarket({ conditionId: id(t).toUpperCase() }),
      withMarket({ conditionId: id(0) }),
      withMarket({ resolutionSource: "spot" }),
      withMarket({ outcomes: ["Up", "Up"] }),
      withMarket({
        cryptoMarketConfig: { ...m.cryptoMarketConfig, twapLookbackSeconds: 1 },
      }),
      withMarket({
        cryptoMarketConfig: { ...m.cryptoMarketConfig, asset: "eth" },
      }),
      withMarket({ eventMetadata: { priceToBeat: "48252.40000000000000001" } }),
      ...["0", "-12", "not-a-price", " 12", "3e4", false, {}].map(
        (priceToBeat) => ({ ...b, eventMetadata: { priceToBeat } }),
      ),
    ])
      await expect(request([a, bad])).rejects.toBeInstanceOf(BoundaryConflict);
  });

  it("rejects duplicate events and ambiguous pagination", async () => {
    const a = event(t),
      b = event(t + 300);
    await expect(request([a, b, a])).rejects.toBeInstanceOf(BoundaryConflict);
    await expect(
      request(JSON.stringify({ events: [a, b], next_cursor: "more" })),
    ).rejects.toBeInstanceOf(BoundaryConflict);
  });

  it("distinguishes missing events and transport errors from conflicting data", async () => {
    await expect(request([event(t)])).rejects.not.toBeInstanceOf(
      BoundaryConflict,
    );
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 429 }));
    await expect(
      readBoundaries(t, new AbortController().signal),
    ).rejects.not.toBeInstanceOf(BoundaryConflict);
    await expect(request(" ".repeat(512001))).rejects.toThrow("响应过大");
  });

  it("refuses shifted requests and honours cancellation before fetching or while reading", async () => {
    const controller = new AbortController();
    await expect(readBoundaries(t + 1, controller.signal)).rejects.toThrow(
      RangeError,
    );
    await expect(readBoundaries(t, AbortSignal.abort())).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    const cancel = vi.fn();
    fetchMock.mockResolvedValueOnce(
      new Response(new ReadableStream({ cancel })),
    );
    const pending = readBoundaries(t, controller.signal);
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

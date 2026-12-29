import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLiveMarket } from "./live-market";

const T = 1_798_389_000;
const now = T + 22;
const slug = "btc-updown-5m-" + T;
const conditionId =
  "0x011e7fd6ec513220e76720c34e047b1149000000000000000000000000000000";
const ids = [String(BigInt(conditionId)), String(BigInt(conditionId) + 1n)];
const hint = { t: T, conditionId, upId: ids[1], downId: ids[0] };
const gamma = "https://gamma-api.polymarket.com/events?slug=" + slug;
const clob = "https://clob.polymarket.com/book?token_id=";
const iso = (t: number) => new Date(t * 1000).toISOString();

function book(id: string) {
  return {
    market: conditionId,
    asset_id: id,
    timestamp: String(now * 1000 + 123),
    tick_size: "0.01",
    min_order_size: "5",
    neg_risk: false,
    version: "v2",
    asks: [
      { price: "0.65", size: "3" },
      { price: "0.61", size: "6.5" },
    ],
    bids: [
      { price: "0.34", size: "19" },
      { price: "0.39", size: "1.01" },
    ],
  };
}
function fixture() {
  const status = {
    slug,
    active: true,
    closed: false,
    negRisk: false,
    endDate: iso(T + 300),
    enableOrderBook: true,
    version: "v2",
  };
  const market = {
    ...status,
    conditionId,
    eventStartTime: iso(T),
    acceptingOrders: true,
    tradingEligible: true,
    orderMinSize: 5,
    resolutionSource:
      "https://data.chain.link/streams/btc-usd-twap-60s-streams",
    cryptoMarketConfig: {
      asset: "btc",
      duration: "5m",
      twapEnabled: true,
      twapLookbackSeconds: 60,
    },
    resolutionStatus: "active",
    positionIds: [...ids],
    clobTokenIds: '["11","22"]',
    outcomes: '["Down","Up"]',
    feesEnabled: true,
    feeSchedule: { rate: 0.05, exponent: 1, takerOnly: true },
  };
  const event = { ...status, startTime: iso(T), markets: [market] };
  return { event, market, down: book(ids[0]), up: book(ids[1]) };
}

describe("Polymarket BTC 5m market and order book (offline)", () => {
  let data: ReturnType<typeof fixture>;
  let request: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    data = fixture();
    vi.useFakeTimers();
    vi.setSystemTime(now * 1000);
    request = vi.fn(async (url: string) => {
      if (url === gamma) return Response.json([data.event]);
      if (url === clob + ids[0]) return Response.json(data.down);
      if (url === clob + ids[1]) return Response.json(data.up);
      throw Error("no unexpected URLs");
    });
    vi.stubGlobal("fetch", request);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("keeps exact V2 asset IDs, matches the source label, and sorts depth by best price", async () => {
    const quote = await loadLiveMarket(now);
    expect(quote).toMatchObject({
      t: T,
      slug,
      closesAt: T + 300,
      version: "v2",
      conditionId,
      tick: "0.01",
      minSize: 5,
      negRisk: false,
      fee: data.market.feeSchedule,
      up: { assetId: ids[1], timestamp: now + 0.123 },
      down: { assetId: ids[0] },
    });
    expect(quote.up.asks[0]).toEqual({ price: 0.61, size: 6.5 });
    expect(quote.down.bids[0]).toEqual({ price: 0.39, size: 1.01 });
    expect(request).toHaveBeenCalledTimes(3);
    for (const [url, init] of request.mock.calls) {
      expect([gamma, clob + ids[0], clob + ids[1]]).toContain(url);
      expect(init).toMatchObject({
        method: "GET",
        credentials: "omit",
        redirect: "error",
      });
      expect(init.body).toBeUndefined();
      expect(Object.keys(init.headers)).toEqual(["Accept", "Cache-Control"]);
    }
  });

  it("waits for newly verified Gamma terms even if both hinted books finish first", async () => {
    const ready = Promise.withResolvers<Response>();
    request.mockReturnValueOnce(ready.promise);
    const done = vi.fn();
    const pending = loadLiveMarket(now, false, undefined, hint).then(done);
    await vi.advanceTimersByTimeAsync(250);
    expect(request).toHaveBeenCalledTimes(3);
    expect(done).not.toHaveBeenCalled();
    data.market.feeSchedule.rate = 0.09;
    ready.resolve(Response.json([data.event]));
    await pending;
    expect(done).toHaveBeenCalledWith(
      expect.objectContaining({ fee: data.market.feeSchedule }),
    );
  });

  it.each([1, 2, 55, 179, 180])(
    "limits concurrent reads to the current opening and extension at +%is",
    async (offset) => {
      const at = T + offset;
      vi.setSystemTime(at * 1000);
      data.up.timestamp = data.down.timestamp = String(at * 1000);
      const pending = loadLiveMarket(at, false, undefined, hint);
      expect(request).toHaveBeenCalledTimes(
        offset >= 2 && offset < 180 ? 3 : 1,
      );
      await pending;
      expect(request).toHaveBeenCalledTimes(3);
    },
  );

  it("does not request contracts from another slot", async () => {
    const pending = loadLiveMarket(now, false, undefined, {
      ...hint,
      t: T - 300,
      upId: "125",
      downId: "124",
    });
    expect(request).toHaveBeenCalledOnce();
    await pending;
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      gamma,
      clob + ids[1],
      clob + ids[0],
    ]);
  });

  it.each(["condition", "direction", "Gamma retry"])(
    "discards both hinted books on a changed %s",
    async (cause) => {
      const changed = { ...hint };
      if (cause === "condition") changed.conditionId = "0x" + "a".repeat(64);
      if (cause === "direction") [changed.upId, changed.downId] = ids;
      request
        .mockResolvedValueOnce(
          cause === "Gamma retry"
            ? new Response(null, { status: 503 })
            : Response.json([data.event]),
        )
        .mockResolvedValueOnce(Response.json({ ...data.up, asks: [] }))
        .mockResolvedValueOnce(Response.json({ ...data.down, asks: [] }));
      if (cause === "Gamma retry")
        request.mockResolvedValueOnce(Response.json(data.event));
      const market = await loadLiveMarket(now, false, undefined, changed);
      expect(market.up.asks[0].price).toBe(0.61);
      expect(market.down.asks[0].price).toBe(0.61);
      expect(request.mock.calls.slice(-2).map(([url]) => url)).toEqual([
        clob + ids[1],
        clob + ids[0],
      ]);
      expect(request).toHaveBeenCalledTimes(cause === "Gamma retry" ? 6 : 5);
    },
  );

  it.each([401, 403, 429, 451])(
    "cancels a stalled sibling on HTTP %i and suppresses simultaneous transient retries",
    async (status) => {
      const cancelled = vi.fn();
      request
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(
          new Response(new ReadableStream({ cancel: cancelled })),
        )
        .mockResolvedValueOnce(new Response(null, { status }));
      await expect(
        loadLiveMarket(now, false, undefined, hint),
      ).rejects.toMatchObject({
        retryable: false,
        message: expect.stringContaining("HTTP " + status),
      });
      expect(request).toHaveBeenCalledTimes(3);
      expect(cancelled).toHaveBeenCalledOnce();
    },
  );

  it("discards concurrent books if fresh Gamma disallows trading", async () => {
    data.market.acceptingOrders = false;
    request
      .mockResolvedValueOnce(Response.json([data.event]))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(loadLiveMarket(now, false, undefined, hint)).rejects.toThrow(
      "不接受交易",
    );
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("never replaces a mismatched book on a transient error on the other side", async () => {
    request
      .mockResolvedValueOnce(Response.json([data.event]))
      .mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockResolvedValueOnce(Response.json({ ...data.down, asset_id: ids[1] }));
    await expect(loadLiveMarket(now, false, undefined, hint)).rejects.toThrow(
      "不匹配",
    );
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("replaces both parallel books if a snapshot is pre-open, even within the five second freshness bound", async () => {
    vi.setSystemTime((T + 2) * 1000);
    const up = { ...data.up, timestamp: String(T * 1000 + 300) };
    const down = { ...data.down, timestamp: String(T * 1000 + 400) };
    request
      .mockResolvedValueOnce(Response.json([data.event]))
      .mockResolvedValueOnce(
        Response.json({ ...up, timestamp: String(T * 1000 - 1) }),
      )
      .mockResolvedValueOnce(Response.json({ ...down, asks: [] }))
      .mockResolvedValueOnce(Response.json([down, up]));
    const result = await loadLiveMarket(T + 2, false, undefined, hint);
    expect(result.down.asks[0].price).toBe(0.61);
    expect(result.up.timestamp).toBe(T + 0.3);
    expect(request.mock.calls[3][0]).toBe("https://clob.polymarket.com/books");
    expect(request).toHaveBeenCalledTimes(4);
  });

  it("checks freshness again after waiting for Gamma", async () => {
    const ready = Promise.withResolvers<Response>();
    request
      .mockReturnValueOnce(ready.promise)
      .mockResolvedValueOnce(Response.json(data.up))
      .mockResolvedValueOnce(Response.json(data.down))
      .mockResolvedValueOnce(Response.json([data.down, data.up]));
    const pending = loadLiveMarket(now, false, undefined, hint);
    await vi.advanceTimersByTimeAsync(5400);
    ready.resolve(Response.json([data.event]));
    await expect(pending).rejects.toThrow("过期");
    expect(request).toHaveBeenCalledTimes(4);
  });

  it("cancels all three concurrent sources without secondary requests", async () => {
    const stop = new AbortController();
    const cancel = vi.fn();
    request.mockImplementation(
      async () => new Response(new ReadableStream({ cancel })),
    );
    const pending = loadLiveMarket(now, false, stop.signal, hint);
    await vi.advanceTimersByTimeAsync(1);
    stop.abort(new Error("private"));
    await expect(pending).rejects.toMatchObject({
      name: "AbortError",
      message: "盘口请求已取消",
    });
    expect(cancel).toHaveBeenCalledTimes(3);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("uses the encoded token list for CTF and never guesses an empty ask", async () => {
    for (const x of [data.market, data.event, data.up, data.down])
      x.version = "v1";
    data.market.outcomes = '["Up","Down"]';
    data.market.clobTokenIds = JSON.stringify(ids);
    data.market.positionIds = ["111", "222"];
    data.market.feesEnabled = false;
    data.down.asks = [];
    data.down.timestamp = String(now);
    const quote = await loadLiveMarket(now);
    expect(quote).toMatchObject({
      version: "v1",
      fee: { rate: 0 },
      up: { assetId: ids[0], asks: [], timestamp: now },
    });
  });

  it("uses CLOB for the tick and distinguishes unknown fees from a zero fee", async () => {
    Object.assign(data.market, {
      orderPriceMinTickSize: 0.01,
      feeSchedule: null,
    });
    data.up.tick_size = data.down.tick_size = "0.001";
    expect(await loadLiveMarket(now)).toMatchObject({
      tick: "0.001",
      fee: null,
    });
  });

  it.each([
    { active: false },
    { resolutionSource: "https://example.invalid/" },
    { cryptoMarketConfig: undefined },
    {
      cryptoMarketConfig: {
        asset: "eth",
        duration: "5m",
        twapEnabled: true,
        twapLookbackSeconds: 60,
      },
    },
    { closed: true },
    { archived: true },
    { acceptingOrders: false },
    { enableOrderBook: false },
    { tradingEligible: false },
    { deploying: true },
    { resolutionStatus: "resolved" },
    { umaResolutionStatus: "proposed" },
    { slug: slug + "0" },
    { eventStartTime: iso(T + 1) },
    { endDate: iso(T + 600) },
    { conditionId: "0x101" },
    { version: "v3" },
    { negRisk: true },
    { outcomes: '["Yes","No"]' },
    { outcomes: '["Up","Up"]' },
    { positionIds: null },
    { positionIds: [ids[0], ids[0]] },
    { positionIds: [ids[0], "1?invalid"] },
    { positionIds: [123, 456] },
    { positionIds: [ids[0], String(1n << 256n)] },
    { feeSchedule: { rate: -1 } },
  ])(
    "rejects bad market metadata before requesting books (%j)",
    async (patch) => {
      Object.assign(data.market, patch);
      await expect(loadLiveMarket(now)).rejects.toThrow();
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { asset_id: ids[0] },
    { market: "0x" + "c".repeat(64) },
    { version: "v1" },
    { neg_risk: true },
    { tick_size: "0.05" },
    { tick_size: "0.001" },
    { min_order_size: "2" },
    { timestamp: String((now - 6) * 1000) },
    { timestamp: String((now + 3) * 1000) },
    { timestamp: String((now - 3) * 1000) },
    { timestamp: null },
    { asks: null },
    { asks: [{ price: "0", size: "100" }] },
    { asks: [{ price: "0.38", size: "30" }] },
    { bids: [{ price: "0.09", size: "-2" }] },
    {
      bids: [
        { price: "0.1", size: "4" },
        { price: "0.1", size: "3" },
      ],
    },
  ])(
    "discards both books after a bad response on one side (%j)",
    async (patch) => {
      Object.assign(data.up, patch);
      await expect(loadLiveMarket(now)).rejects.toThrow();
    },
  );

  it("drops quotes when the event rolls over during fetch", async () => {
    const end = T + 299;
    vi.setSystemTime(end * 1000 + 990);
    data.up.timestamp = data.down.timestamp = String(end * 1000);
    request.mockImplementationOnce(async () => {
      vi.setSystemTime((end + 1) * 1000);
      return Response.json([data.event]);
    });
    await expect(loadLiveMarket(end)).rejects.toThrow(/过期/);
  });

  it("refuses duplicate or shifted event windows", async () => {
    request.mockResolvedValueOnce(Response.json([data.event, data.event]));
    await expect(loadLiveMarket(now)).rejects.toThrow(/唯一/);
    data.event.startTime = iso(T - 300);
    await expect(loadLiveMarket(now)).rejects.toThrow(/时间/);
  });

  it("uses the official single-event endpoint on a temporary failure, still checking the exact slot", async () => {
    request
      .mockRejectedValueOnce(new TypeError("private"))
      .mockResolvedValueOnce(Response.json(data.event));
    expect((await loadLiveMarket(now)).slug).toBe(slug);
    expect(request.mock.calls[1][0]).toBe(
      "https://gamma-api.polymarket.com/events/slug/" + slug,
    );
    request
      .mockResolvedValueOnce(new Response(null, { status: 502 }))
      .mockResolvedValueOnce(Response.json({ ...data.event, slug: "wrong" }));
    await expect(loadLiveMarket(now)).rejects.toThrow(/时间/);
  });
  it("matches reversed batch sides by asset after a failed single book read", async () => {
    request
      .mockResolvedValueOnce(Response.json([data.event]))
      .mockResolvedValueOnce(new Response(null, { status: 504 }))
      .mockResolvedValueOnce(Response.json(data.down))
      .mockResolvedValueOnce(Response.json([data.down, data.up]));
    const result = await loadLiveMarket(now);
    expect(result.up.assetId).toBe(ids[1]);
    expect(result.down.assetId).toBe(ids[0]);
    const [url, init] = request.mock.calls[3];
    expect(url).toBe("https://clob.polymarket.com/books");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("omit");
    expect(JSON.parse(init.body)).toEqual([
      { token_id: ids[1] },
      { token_id: ids[0] },
    ]);
  });
  it("replaces both stale books and never accepts a mixed or wrong batch", async () => {
    const stale = { ...data.up, timestamp: (now - 20) * 1000 };
    for (const other of [
      data.down,
      stale,
      { ...data.up, market: "0x" + "a".repeat(64) },
    ]) {
      request
        .mockResolvedValueOnce(Response.json([data.event]))
        .mockResolvedValueOnce(Response.json(stale))
        .mockResolvedValueOnce(Response.json(data.down))
        .mockResolvedValueOnce(Response.json([other, data.down]));
      await expect(loadLiveMarket(now)).rejects.toThrow();
    }
  });
  it.each([401, 403, 429, 451])(
    "does not switch endpoints after HTTP %i",
    async (status) => {
      request.mockResolvedValueOnce(new Response("private", { status }));
      await expect(loadLiveMarket(now)).rejects.toMatchObject({
        message: expect.stringContaining("HTTP " + status),
        retryable: false,
      });
      expect(request).toHaveBeenCalledTimes(1);
    },
  );
  it.each(["ENOTFOUND", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH"])(
    "allows another read after a transient %s failure",
    async (code) => {
      request.mockRejectedValue(new TypeError("private", { cause: { code } }));
      await expect(loadLiveMarket(now)).rejects.toMatchObject({
        retryable: true,
      });
      expect(request).toHaveBeenCalledTimes(2);
    },
  );

  it("marks an exhausted read budget as transient and never starts another fetch past it", async () => {
    request.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(15_001);
      return Response.json([data.event]);
    });
    await expect(loadLiveMarket(now)).rejects.toMatchObject({
      message: expect.stringContaining("超时"),
      retryable: true,
    });
    expect(request).toHaveBeenCalledOnce();
  });

  it("does not start a speculative read after cancellation or expose its reason", async () => {
    const stop = new AbortController();
    stop.abort(new Error("private"));
    await expect(loadLiveMarket(now, false, stop.signal)).rejects.toMatchObject(
      { name: "AbortError", message: "盘口请求已取消" },
    );
    expect(request).not.toHaveBeenCalled();
  });

  it.each(["gamma", "books", "batch"] as const)(
    "cancels all %s bodies without falling back, and leaves a concurrent order check intact",
    async (stage) => {
      const stop = new AbortController();
      const cancel = vi.fn();
      const pending = () => new Response(new ReadableStream({ cancel }));
      if (stage === "gamma") request.mockResolvedValueOnce(pending());
      else {
        request.mockResolvedValueOnce(Response.json([data.event]));
        if (stage === "books")
          request
            .mockResolvedValueOnce(pending())
            .mockResolvedValueOnce(pending());
        else
          request
            .mockResolvedValueOnce(new Response(null, { status: 503 }))
            .mockResolvedValueOnce(Response.json(data.down))
            .mockResolvedValueOnce(pending());
      }
      const read = loadLiveMarket(now, false, stop.signal);
      const failed = expect(read).rejects.toMatchObject({ name: "AbortError" });
      await vi.advanceTimersByTimeAsync(1);
      const count = stage === "gamma" ? 1 : stage === "books" ? 3 : 4;
      expect(request).toHaveBeenCalledTimes(count);
      const independent = loadLiveMarket(now);
      stop.abort(new Error("private"));
      await failed;
      expect(cancel).toHaveBeenCalledTimes(stage === "books" ? 2 : 1);
      expect((await independent).slug).toBe(slug);
      expect(request).toHaveBeenCalledTimes(count + 3);
    },
  );

  it("propagates speculative cancellation to both CLOB fetches before response headers", async () => {
    const stop = new AbortController();
    const cancels = vi.fn();
    const waiting = (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener(
          "abort",
          () => {
            cancels();
            reject(new DOMException("aborted", "AbortError"));
          },
          { once: true },
        );
      });
    request
      .mockResolvedValueOnce(Response.json([data.event]))
      .mockImplementationOnce(waiting)
      .mockImplementationOnce(waiting);
    const read = loadLiveMarket(now, false, stop.signal);
    const failed = expect(read).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(1);
    stop.abort();
    await failed;
    expect(cancels).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("cancels a stalled market body and verifies a fresh single-event response", async () => {
    const expired = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValueOnce(expired.signal);
    const cancel = vi.fn();
    try {
      request
        .mockResolvedValueOnce(new Response(new ReadableStream({ cancel })))
        .mockResolvedValueOnce(Response.json(data.event));
      const read = loadLiveMarket(now);
      await vi.advanceTimersByTimeAsync(1);
      expired.abort();
      expect((await read).slug).toBe(slug);
      expect(cancel).toHaveBeenCalledOnce();
      expect(request.mock.calls[1][0]).toBe(
        "https://gamma-api.polymarket.com/events/slug/" + slug,
      );
    } finally {
      timeout.mockRestore();
    }
  });

  it("does not retry TLS certificate failures or a mismatched market", async () => {
    request.mockRejectedValueOnce(
      new TypeError("private", { cause: { code: "CERT_HAS_EXPIRED" } }),
    );
    await expect(loadLiveMarket(now)).rejects.toMatchObject({
      retryable: false,
    });
    expect(request).toHaveBeenCalledOnce();
    data.event.slug = "wrong";
    await expect(loadLiveMarket(now)).rejects.toMatchObject({
      retryable: false,
    });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("surfaces only safe provider and error tags for failed DNS, TLS, timeout and malformed reads", async () => {
    for (const [code, expected] of [
      ["ENOTFOUND", "DNS"],
      ["UNABLE_TO_VERIFY_LEAF_SIGNATURE_TLS", "TLS"],
      ["CERT_HAS_EXPIRED", "TLS"],
      ["ETIMEDOUT", "超时"],
    ]) {
      request.mockRejectedValue(
        Object.assign(Error("private"), { cause: { code } }),
      );
      const result = await loadLiveMarket(now).catch((e) => e);
      expect(result.name).toBe("MarketError");
      expect(result.message).toContain(expected);
      expect(result.message).not.toContain("private");
    }
    request.mockImplementation(
      async () => new Response("<html>private</html>"),
    );
    await expect(loadLiveMarket(now)).rejects.toThrow(/Gamma.+网页/);
    request.mockImplementation(async () => new Response("private"));
    await expect(loadLiveMarket(now)).rejects.toThrow(/Gamma.+JSON/);
  });
  it("only reuses event metadata for the display view, never the book or trading checks", async () => {
    await loadLiveMarket(now, true);
    data.up.asks[0].size = "7";
    const fresh = await loadLiveMarket(now, true);
    expect(fresh.up.asks[1].size).toBe(7);
    expect(request).toHaveBeenCalledTimes(5);
    data.market.acceptingOrders = false;
    await expect(loadLiveMarket(now)).rejects.toThrow(/接受交易/);
    vi.setSystemTime((now + 12) * 1000);
    await expect(loadLiveMarket(now + 12, true)).rejects.toThrow(/接受交易/);
  });
  it("does not reveal internal errors or upstream response bodies", async () => {
    request
      .mockRejectedValueOnce(Error("secret"))
      .mockResolvedValueOnce(new Response("secret", { status: 429 }));
    const result = await loadLiveMarket(now).catch((e) => e);
    expect(result.message).toContain("HTTP 429");
    expect(result.message).not.toContain("secret");
    expect(request).toHaveBeenCalledTimes(2);
  });
});

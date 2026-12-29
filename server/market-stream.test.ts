import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMarketStream } from "./market-stream";

const T = 1_800_000_000;
const condition = "0x" + "cd".repeat(32);
const time = () => Date.now().toString();
const iso = (t: number) => new Date(t * 1000).toISOString();
const advance = (seconds: number) =>
  vi.advanceTimersByTimeAsync(seconds * 1000);
const wake = vi.fn();
const observe = vi.fn();
const sockets: Socket[] = [];
let stream: ReturnType<typeof createMarketStream>;
let ids: string[];

class Socket {
  readyState = 0;
  onopen?: () => void;
  onerror?: () => void;
  onclose?: (ev: { code: number }) => void;
  onmessage?: (ev: { data: string }) => void;
  send = vi.fn();
  close = vi.fn(() => {
    this.readyState = 3;
  });
  constructor(readonly url: string) {
    sockets.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
    return this;
  }
  receive(data: unknown) {
    this.onmessage?.({
      data: typeof data === "string" ? data : JSON.stringify(data),
    });
  }
}

function book(asset_id: string, price = "0.59") {
  return {
    event_type: "book",
    asset_id,
    market: condition,
    timestamp: time(),
    epoch: "e",
    seq: 11,
    asks: [{ price, size: "8" }],
    bids: [{ price: "0.33", size: "7" }],
  };
}
function pair() {
  return [book(ids[1]), book(ids[0], "0.48")];
}
function change(asset_id: string, patch: Record<string, unknown> = {}) {
  return {
    event_type: "price_change",
    market: condition,
    timestamp: time(),
    price_changes: [
      {
        asset_id,
        side: "SELL",
        price: "0.49",
        size: "5.1",
        epoch: "e",
        seq: 12,
        ...patch,
      },
    ],
  };
}
const fetchPublic = vi.fn(async (input: string) => {
  const url = new URL(input);
  if (url.hostname === "gamma-api.polymarket.com") {
    const slug = url.searchParams.get("slug");
    const t = Number(slug?.split("-").at(-1));
    const common = {
      active: true,
      closed: false,
      slug,
      version: "v2",
      endDate: iso(t + 300),
    };
    return Response.json([
      {
        ...common,
        startTime: iso(t),
        markets: [
          {
            ...common,
            conditionId: condition,
            eventStartTime: iso(t),
            acceptingOrders: true,
            enableOrderBook: true,
            orderMinSize: "5",
            negRisk: false,
            feesEnabled: false,
            positionIds: ids,
            outcomes: ["Down", "Up"],
            resolutionSource:
              "https://data.chain.link/streams/btc-usd-twap-60s-streams",
            cryptoMarketConfig: {
              asset: "btc",
              duration: "5m",
              twapEnabled: true,
              twapLookbackSeconds: 60,
            },
          },
        ],
      },
    ]);
  }
  if (url.hostname === "clob.polymarket.com" && url.pathname === "/book") {
    return Response.json({
      ...book(url.searchParams.get("token_id")!, "0.63"),
      neg_risk: false,
      min_order_size: "5",
      tick_size: "0.01",
    });
  }
  throw Error("Unexpected URL");
});
beforeEach(() => {
  vi.useFakeTimers({ now: (T + 4) * 1000 });
  ids = ["112", "113"];
  sockets.length = 0;
  vi.stubGlobal("WebSocket", Socket);
  fetchPublic.mockClear();
  vi.stubGlobal("fetch", fetchPublic);
  wake.mockClear();
  observe.mockReset();
  stream = createMarketStream(wake, observe);
});
afterEach(() => {
  stream.close();
  expect(vi.getTimerCount()).toBe(0);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("warms the next slot once and waits for post-open prices from both exact outcomes", async () => {
  vi.setSystemTime((T - 58) * 1000);
  await Promise.all([
    stream.warm(T),
    stream.warm(T),
    stream.warm(T + 300),
    stream.warm(T + 1),
  ]);
  expect(sockets).toHaveLength(1);
  expect(fetchPublic).toHaveBeenCalledOnce();
  const ws = sockets[0].open();
  expect(ws.url).toBe("wss://ws-subscriptions-clob.polymarket.com/ws/market");
  expect(JSON.parse(ws.send.mock.calls[0][0])).toEqual({
    type: "market",
    assets_ids: [ids[1], ids[0]],
  });
  ws.receive(pair());
  expect(wake).not.toHaveBeenCalled();
  expect(stream.status()).toMatchObject({
    t: T,
    connected: true,
    fresh: true,
    at: T - 58,
  });
  vi.setSystemTime((T + 2) * 1000);
  ws.receive(book(ids[1]));
  expect(stream.status().fresh).toBe(false);
  expect(wake).not.toHaveBeenCalled();
  ws.receive(book(ids[0], "0.41"));
  expect(wake).toHaveBeenCalledWith(T, 0.59, 0.41);
});

it("uses only prewarmed IDs to start both fresh books alongside Gamma at +2", async () => {
  vi.setSystemTime((T - 20) * 1000);
  await stream.warm(T);
  sockets[0].open().receive(pair());
  fetchPublic.mockClear();
  vi.setSystemTime((T + 2) * 1000);
  const pending = stream.book(T + 2);
  expect(fetchPublic.mock.calls.map(([url]) => url)).toEqual([
    "https://gamma-api.polymarket.com/events?slug=btc-updown-5m-" + T,
    "https://clob.polymarket.com/book?token_id=" + ids[1],
    "https://clob.polymarket.com/book?token_id=" + ids[0],
  ]);
  const market = await pending;
  expect(market.up.asks[0].price).toBe(0.63);
  expect(market.down.asks[0].price).toBe(0.63);
  expect(fetchPublic).toHaveBeenCalledTimes(3);
});

it("supports price wakeups during the extension but never past +180", async () => {
  vi.setSystemTime((T + 179) * 1000);
  await stream.warm(T);
  const ws = sockets[0].open();
  ws.receive(pair());
  expect(wake).toHaveBeenCalledWith(T, 0.59, 0.48);
  vi.setSystemTime((T + 180) * 1000);
  ws.receive(change(ids[1]));
  expect(wake).toHaveBeenCalledOnce();
  expect(observe).toHaveBeenCalledExactlyOnceWith(T, 0.59, 0.48);
});

it("observes paired asks from +0 while leaving the real wake-up gated until +2", async () => {
  vi.setSystemTime((T - 1) * 1000);
  await stream.warm(T);
  const ws = sockets[0].open();
  ws.receive(pair());
  expect(observe).not.toHaveBeenCalled();
  await advance(1);
  ws.receive(pair());
  expect(observe).toHaveBeenCalledExactlyOnceWith(T, 0.59, 0.48);
  ws.receive("PONG");
  ws.receive({ event_type: "last_trade_price" });
  expect(observe).toHaveBeenCalledOnce();
  await advance(0.5);
  ws.receive(change(ids[1]));
  expect(observe).toHaveBeenLastCalledWith(T, 0.49, 0.48);
  await advance(1.499);
  ws.receive(change(ids[1], { seq: 13, size: "0" }));
  expect(observe).toHaveBeenLastCalledWith(T, 0.59, 0.48);
  expect(wake).not.toHaveBeenCalled();
  await advance(0.001);
  observe.mockImplementationOnce(() => {
    throw Error("diagnostic failed");
  });
  ws.receive(change(ids[0], { price: "0.47" }));
  expect(wake).toHaveBeenCalledExactlyOnceWith(T, 0.59, 0.47);
  expect(stream.status().connected).toBe(true);
  expect(fetchPublic).toHaveBeenCalledOnce();
});

it("never infers a post-open best price from a pre-open snapshot, buys or other levels", async () => {
  vi.setSystemTime(T * 1000 - 500);
  await stream.warm(T);
  const ws = sockets[0].open();
  ws.receive(pair().map((row) => ({ ...row, timestamp: String(T * 1000) })));
  await advance(0.5);
  ws.receive(book(ids[1]));
  ws.receive(change(ids[0], { side: "BUY" }));
  ws.receive(change(ids[0], { price: "0.73", seq: 13 }));
  expect(observe).not.toHaveBeenCalled();
  ws.receive(change(ids[0], { side: "BUY", seq: 14, best_ask: "0.48" }));
  expect(observe).toHaveBeenCalledExactlyOnceWith(T, 0.59, 0.48);
  ws.receive(change(ids[0], { price: "0.48", seq: 15, size: "0" }));
  expect(observe).toHaveBeenLastCalledWith(T, 0.59, 0.73);
  expect(wake).not.toHaveBeenCalled();
});

it("keeps observer and subscription alive after cancellation of a speculative HTTP book", async () => {
  await stream.warm(T);
  const ws = sockets[0].open();
  const abort = new AbortController();
  const cancel = vi.fn();
  fetchPublic.mockResolvedValueOnce(
    new Response(new ReadableStream({ cancel })),
  );
  const read = stream.book(T + 4, abort.signal);
  const failed = expect(read).rejects.toMatchObject({ name: "AbortError" });
  await advance(0.1);
  abort.abort();
  await failed;
  expect(cancel).toHaveBeenCalledOnce();
  expect(fetchPublic).toHaveBeenCalledTimes(4); // warmup + three parallel reads
  expect(ws.close).not.toHaveBeenCalled();
  ws.receive(pair());
  expect(observe).toHaveBeenCalledExactlyOnceWith(T, 0.59, 0.48);
  expect((await stream.book(T + 4)).up.asks[0].price).toBe(0.63);
  expect(sockets).toHaveLength(1);
});
it("tracks per-asset changes and removals, and rechecks real HTTP terms on every read even with a live feed", async () => {
  await stream.warm(T);
  const ws = sockets[0].open();
  ws.receive(pair());
  ws.receive(change(ids[1]));
  expect(wake).toHaveBeenLastCalledWith(T, 0.49, 0.48);
  ws.receive(change(ids[1], { seq: 13, size: "0" }));
  expect(wake).toHaveBeenLastCalledWith(T, 0.59, 0.48);
  ws.receive(change(ids[0], { price: "0.48", size: "0" }));
  expect(wake).toHaveBeenLastCalledWith(T, 0.59, undefined);
  for (let i = 0; i < 2; i++) {
    const m = await stream.book(T + 4);
    expect(m.up.asks[0].price).toBe(0.63);
    expect(m.down.asks[0].price).toBe(0.63);
  }
  expect(fetchPublic).toHaveBeenCalledTimes(7);
  fetchPublic.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(stream.book(T + 4)).rejects.toThrow("403");
  expect(sockets).toHaveLength(1);
});

it("supports rollout snapshots without sequence, ignoring buyer-only changes", async () => {
  await stream.warm(T);
  const ws = sockets[0].open();
  ws.receive(pair().map(({ epoch, seq, ...rest }) => rest));
  ws.receive(change(ids[1], { epoch: undefined, seq: undefined, side: "BUY" }));
  expect(wake).toHaveBeenCalledTimes(1);
  ws.receive(change(ids[1]));
  expect(wake).toHaveBeenLastCalledWith(T, 0.49, 0.48);
});

it.each([
  "missing snapshot",
  "epoch",
  "gap",
  "duplicate",
  "late",
  "future",
  "market",
  "asset",
  "crossed",
  "tick",
  "invalid",
])(
  "discards invalid or incomplete updates (%s), polls safely and requires two new snapshots",
  async (why) => {
    await stream.warm(T);
    const ws = sockets[0].open();
    if (why !== "missing snapshot") ws.receive(pair());
    const captured = ws.onmessage;
    wake.mockClear();
    const updates: Record<string, unknown> = {
      "missing snapshot": change(ids[1]),
      epoch: change(ids[1], { epoch: "new" }),
      gap: change(ids[1], { seq: 13 }),
      duplicate: change(ids[1], { seq: 11 }),
      late: { ...change(ids[1]), timestamp: String(Date.now() - 1000) },
      future: { ...change(ids[1]), timestamp: String(Date.now() + 4000) },
      market: { ...change(ids[1]), market: "wrong" },
      asset: book("111"),
      crossed: book(ids[1], "0.32"),
      tick: { event_type: "tick_size_change" },
      invalid: "not-json",
    };
    ws.receive(updates[why]);
    expect(stream.status()).toMatchObject({ connected: false, fresh: false });
    expect(ws.close).toHaveBeenCalledOnce();
    expect((await stream.book(T + 4)).conditionId).toBe(condition);
    await advance(0.8);
    expect(sockets).toHaveLength(2);
    const replacement = sockets[1].open();
    replacement.receive(book(ids[1]));
    captured?.({ data: JSON.stringify(pair()) });
    expect(stream.status().fresh).toBe(false);
    expect(wake).not.toHaveBeenCalled();
    replacement.receive(book(ids[0]));
    expect(wake).toHaveBeenCalledOnce();
  },
);

it("expires silent prices after five seconds and resubscribes on a lost PONG", async () => {
  await stream.warm(T);
  const ws = sockets[0].open();
  ws.receive(pair());
  await advance(6);
  expect(stream.status().fresh).toBe(false);
  await advance(4);
  expect(ws.send).toHaveBeenCalledWith("PING");
  ws.receive("PONG");
  await advance(9);
  ws.receive(pair());
  await advance(1);
  expect(ws.send.mock.calls.map(([s]) => s).slice(1)).toEqual(["PING", "PING"]);
  await advance(9);
  ws.receive(pair());
  await advance(2);
  expect(ws.close).toHaveBeenCalledOnce();
  expect(sockets).toHaveLength(2);
});

it("keeps the current and next slots independent and expires each connection", async () => {
  vi.setSystemTime((T + 245) * 1000);
  await stream.warm(T);
  const old = sockets[0].open();
  old.receive(pair());
  ids = ["114", "115"];
  await stream.warm(T + 300);
  const next = sockets[1].open();
  expect(stream.status().t).toBe(T);
  for (let i = 0; i < 5; i++) {
    await advance(10);
    next.receive("PONG");
    next.receive(pair());
  }
  expect(wake).not.toHaveBeenCalled();
  await advance(8);
  expect(old.close).toHaveBeenCalledOnce();
  expect(stream.status().t).toBe(T + 300);
  next.receive(pair());
  expect(wake).toHaveBeenCalledWith(T + 300, 0.59, 0.48);
  stream.close();
  expect(next.close).toHaveBeenCalledOnce();
  expect(stream.status().connected).toBe(false);
  const count = sockets.length;
  await advance(300);
  await stream.warm(T + 600);
  expect(sockets).toHaveLength(count);
  await expect(stream.book(T + 603)).rejects.toThrow("已关闭");
});

it("replaces mismatched prewarmed asset IDs with the newly verified live pair", async () => {
  await stream.warm(T);
  const old = sockets[0].open();
  old.receive(pair());
  ids = ["222", "223"];
  const market = await stream.book(T + 4);
  expect(market.up.assetId).toBe("223");
  expect(market.down.assetId).toBe("222");
  expect(
    fetchPublic.mock.calls
      .slice(2)
      .map(([url]) => new URL(url).searchParams.get("token_id")),
  ).toEqual(["113", "112", "223", "222"]);
  expect(old.close).toHaveBeenCalledOnce();
  expect(stream.status().fresh).toBe(false);
  const ws = sockets[1].open();
  expect(ws.send.mock.calls[0][0]).toContain("223");
  ws.receive(pair());
  expect(stream.status().fresh).toBe(true);
});

it("allows a fresh warmup after rejected metadata and retries a stalled WebSocket", async () => {
  fetchPublic.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await expect(stream.warm(T)).rejects.toThrow("404");
  expect(sockets).toHaveLength(0);
  await advance(15);
  await stream.warm(T);
  expect(sockets).toHaveLength(1);
  await advance(7);
  expect(sockets[0].close).toHaveBeenCalledOnce();
  expect(sockets).toHaveLength(2);
});

it.each(["close", "order"])(
  "cancels a pending warmup on %s without delaying an order read",
  async (why) => {
    const cancel = vi.fn();
    fetchPublic.mockImplementationOnce(
      (_url, options?: RequestInit) =>
        new Promise((_resolve, reject) => {
          options!.signal!.addEventListener("abort", () => {
            cancel();
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    );
    const warming = stream.warm(T);
    if (why === "close") stream.close();
    else expect((await stream.book(T + 4)).up.assetId).toBe(ids[1]);
    await warming;
    expect(cancel).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(why === "close" ? 0 : 1);
  },
);

it("leaves an independent subscription warmup running when a first book is abandoned", async () => {
  const ready = Promise.withResolvers<void>();
  const stop = new AbortController();
  const cancel = vi.fn();
  const original = fetchPublic.getMockImplementation()!;
  fetchPublic
    .mockImplementationOnce(async (url, options?: RequestInit) => {
      await ready.promise;
      expect(options?.signal?.aborted).toBe(false);
      return original(url);
    })
    .mockResolvedValueOnce(new Response(new ReadableStream({ cancel })));
  const warm = stream.warm(T);
  const pending = expect(stream.book(T + 4, stop.signal)).rejects.toMatchObject(
    { name: "AbortError" },
  );
  await advance(0.01);
  stop.abort();
  await pending;
  expect(cancel).toHaveBeenCalledOnce();
  ready.resolve();
  await warm;
  expect(sockets).toHaveLength(1);
  sockets[0].open().receive(pair());
  expect(observe).toHaveBeenCalledExactlyOnceWith(T, 0.59, 0.48);
});

it("remains HTTP-only when WebSocket is unavailable", async () => {
  vi.stubGlobal("WebSocket", undefined);
  await stream.warm(T);
  expect(fetchPublic).not.toHaveBeenCalled();
  expect((await stream.book(T + 4)).up.assetId).toBe(ids[1]);
  expect(stream.status()).toMatchObject({ connected: false, fresh: false });
});

it("forces a new pair when an unsequenced change reveals a different best ask", async () => {
  await stream.warm(T);
  const ws = sockets[0].open();
  ws.receive(pair().map(({ epoch, seq, ...rest }) => rest));
  wake.mockClear();
  ws.receive(
    change(ids[1], { epoch: undefined, seq: undefined, best_ask: "0.43" }),
  );
  expect(ws.close).toHaveBeenCalledOnce();
  expect(wake).not.toHaveBeenCalled();
  await advance(1);
  sockets[1].open().receive(pair());
  expect(wake).toHaveBeenCalledOnce();
});

it("rejects staggered or stale snapshots and recovers without waiting for a signal", async () => {
  await stream.warm(T);
  const ws = sockets[0].open();
  ws.receive([
    { ...book(ids[1]), timestamp: String(Date.now() - 3000) },
    book(ids[0]),
  ]);
  expect(stream.status().fresh).toBe(false);
  ws.receive(book(ids[1]));
  expect(stream.status().fresh).toBe(true);
  await advance(10);
  ws.receive("PONG");
  await advance(11);
  expect(stream.status().fresh).toBe(false);
  expect(ws.close).toHaveBeenCalledOnce();
  sockets[1].open().receive(pair());
  expect(stream.status().fresh).toBe(true);
});

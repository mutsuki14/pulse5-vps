import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTwapStream } from "./twap-stream";

const t = 1_800_000_000;
const now = t * 1000;
const price = "78788.525642908795142144";
const auth = {
  apiKey: "test-id",
  secret: "test-secret",
  passphrase: "test-pass",
};
const key = "test-provider";
const channel = "price.crypto.twap";
const provider = "chainlink";
const meta = { symbol: "btcusd", source: provider, window_seconds: 60 };
const point = {
  timestamp: now,
  value: Number(price),
  full_accuracy_value: price,
};
const snap = {
  v: 1,
  channel,
  seq: 2,
  ts: now,
  snapshot: true,
  payload: { ...meta, data: [point] },
};
const update = {
  v: 1,
  channel,
  seq: 3,
  ts: now,
  payload: { ...meta, ...point },
};
const ack = { op: "subscribed", rid: "s1", channel, provider };
const observed = vi.fn();
const states = vi.fn();
const sockets: FakeSocket[] = [];
let stream: ReturnType<typeof createTwapStream>;
class FakeSocket {
  onopen?: () => void;
  onmessage?: (e: { data: string }) => void;
  onclose?: (e: { code: number }) => void;
  onerror?: () => void;
  close = vi.fn();
  send = vi.fn((s: string) => JSON.parse(s));
  constructor(readonly url: string) {
    sockets.push(this);
  }
  emit(frame: unknown) {
    this.onmessage?.({
      data: typeof frame === "string" ? frame : JSON.stringify(frame),
    });
  }
  ready() {
    this.onopen?.();
    this.emit({ op: "authed", rid: "a1" });
    this.emit(ack);
    return this;
  }
}

beforeEach(() => {
  vi.useFakeTimers({ now });
  vi.stubGlobal("WebSocket", FakeSocket);
  sockets.length = 0;
  observed.mockReset();
  states.mockReset();
  const supplied = { ...auth, unsent: "not-a-credential" };
  stream = createTwapStream(key, observed, supplied, states);
});
afterEach(() => {
  stream.close();
  expect(vi.getTimerCount()).toBe(0);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("sends only the allowlisted credentials, then pins the BTC/USD Chainlink 60-second TWAP", () => {
  const ws = sockets[0];
  expect(ws.url).toBe("wss://ws-live-v2.polymarket.com/ws");
  ws.onopen?.();
  expect(ws.send).toHaveBeenCalledOnce();
  expect(ws.send.mock.results[0].value).toEqual({
    op: "auth",
    rid: "a1",
    auth,
    chainlink_api_key: key,
  });
  ws.emit({ op: "authed", rid: "a1" });
  expect(ws.send.mock.results[1].value).toEqual({
    op: "subscribe",
    rid: "s1",
    subscriptions: [
      { channel, filter: { symbol: "btcusd", provider, window_seconds: 60 } },
    ],
  });
  ws.emit({ ...ack, provider: "pyth" });
  ws.emit(snap);
  expect(observed).not.toHaveBeenCalled();
  expect(ws.close).toHaveBeenCalledOnce();
});

it("never substitutes the last second, rounded spot value, or envelope time for the exact boundary", () => {
  const ws = sockets[0].ready();
  ws.emit({
    ...snap,
    payload: { ...meta, data: [{ ...point, timestamp: now - 1 }] },
  });
  expect(observed).not.toHaveBeenCalled();
  ws.emit(update);
  expect(observed.mock.calls).toEqual([[t, price]]);
});

it("recovers an exact recent observation from a snapshot but ignores stale and future points", () => {
  vi.setSystemTime(now + 110000);
  const ws = sockets[0].ready();
  ws.emit({
    ...snap,
    payload: { ...meta, data: [{ ...point, timestamp: now - 300000 }, point] },
  });
  expect(observed.mock.calls).toEqual([[t, price]]);
  vi.setSystemTime(now + 299000);
  ws.emit({
    ...update,
    payload: { ...update.payload, timestamp: now + 300000 },
  });
  expect(observed).toHaveBeenCalledOnce();
});

it.each([
  { channel: "price.crypto" },
  { payload: { ...meta, source: "binance", data: [point] } },
  { payload: { ...meta, symbol: "ethusd", data: [point] } },
  { payload: { ...meta, window_seconds: 5, data: [point] } },
  {
    payload: { ...meta, data: [{ ...point, full_accuracy_value: undefined }] },
  },
  { payload: { ...meta, data: [{ ...point, full_accuracy_value: "5e4" }] } },
  { payload: { ...meta, data: [{ ...point, timestamp: String(now) }] } },
  { payload: { ...meta, data: [point, {}] } },
  { dropped: 1 },
])("rejects invalid envelopes atomically %#", (patch) => {
  const ws = sockets[0].ready();
  ws.emit({ ...snap, ...patch });
  expect(observed).not.toHaveBeenCalled();
  expect(ws.close).toHaveBeenCalledOnce();
});

it("drops stale handlers and resubscribes from a fresh snapshot after sequence gaps or timeouts", () => {
  const ws = sockets[0].ready();
  ws.emit({ ...snap, payload: { ...meta, data: [] } });
  const stale = ws.onmessage!;
  ws.emit({ ...update, seq: 4 });
  vi.advanceTimersByTime(1001);
  expect(sockets).toHaveLength(2);
  stale({ data: JSON.stringify(update) });
  expect(observed).not.toHaveBeenCalled();
  observed.mockImplementationOnce(() => {
    throw Error("observer unavailable");
  });
  const second = sockets[1].ready();
  second.emit(snap);
  expect(observed.mock.calls).toEqual([[t, price]]);
  second.emit({
    ...update,
    payload: { ...update.payload, timestamp: now + 1000 },
  });
  vi.advanceTimersByTime(14999);
  expect(second.close).not.toHaveBeenCalled();
  vi.advanceTimersByTime(2000);
  expect(second.close).toHaveBeenCalledOnce();
  expect(sockets).toHaveLength(3);
  sockets[2].onerror?.();
  stream.close();
  vi.advanceTimersByTime(31000);
  expect(sockets).toHaveLength(3);
});

it("never loops on invalid auth, and does nothing without complete explicit credentials", () => {
  sockets[0].onopen?.();
  sockets[0].emit({ op: "error", code: "auth_invalid" });
  createTwapStream("", observed, auth).close();
  createTwapStream(key, observed, { ...auth, secret: "" }).close();
  vi.advanceTimersByTime(31000);
  expect(sockets).toHaveLength(1);
  expect(sockets[0].close).toHaveBeenCalledOnce();
  expect(observed).not.toHaveBeenCalled();
  expect(states.mock.calls).toEqual([["waiting"], ["error"]]);
});

it("reports only sanitized state changes and never invents a missing boundary after reconnect", () => {
  const ws = sockets[0].ready();
  ws.emit({ ...snap, payload: { ...meta, data: [] } });
  expect(states.mock.calls).toEqual([["waiting"]]);
  ws.emit({ ...update, payload: { ...update.payload, timestamp: now - 1000 } });
  ws.onclose?.({ code: 1006 });
  vi.advanceTimersByTime(1100);
  const next = sockets[1].ready();
  next.emit({
    ...snap,
    payload: { ...meta, data: [{ ...point, timestamp: now + 1000 }] },
  });
  next.onclose?.({ code: 4001 });
  vi.advanceTimersByTime(31000);
  expect(observed).not.toHaveBeenCalled();
  expect(sockets).toHaveLength(2);
  expect(states.mock.calls).toEqual([
    ["waiting"],
    ["active"],
    ["error"],
    ["waiting"],
    ["active"],
    ["error"],
  ]);
});

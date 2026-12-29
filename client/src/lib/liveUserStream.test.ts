import type { SecureClient } from "@polymarket/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { makeUserWatcher } from "./liveUserStream";

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", class {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function fixture(subscribe = vi.fn()) {
  const client = {
    credentials: { key: "test" },
    account: { wallet: "0x1234" },
    subscribe,
  } as unknown as SecureClient;
  const lifetime = new AbortController();
  const watch = makeUserWatcher(() => client, lifetime.signal);
  const onOrder = vi.fn(),
    onState = vi.fn();
  return { lifetime, watch, subscribe, onOrder, onState };
}

test("a late subscription is discarded and closed even if cleanup rejects", async () => {
  let resolve!: (value: unknown) => void;
  const pending = new Promise((r) => {
    resolve = r;
  });
  const { lifetime, watch, subscribe, onOrder, onState } = fixture(
    vi.fn(() => pending),
  );
  const stop = watch(onOrder, onState);
  const second = vi.fn();
  watch(onOrder, second)();
  expect(second).toHaveBeenCalledWith("unavailable");
  expect(subscribe).toHaveBeenCalledExactlyOnceWith([{ topic: "user" }]);
  lifetime.abort();
  stop();
  const close = vi.fn().mockRejectedValue(new Error("secret"));
  resolve({ close });
  await vi.advanceTimersByTimeAsync(90000);
  expect(close).toHaveBeenCalledOnce();
  expect(onOrder).not.toHaveBeenCalled();
  expect(onState.mock.calls).toEqual([["connecting"]]);
  expect(subscribe).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

test("retries failed subscriptions and failed iterators serially with a capped delay", async () => {
  const close = vi.fn();
  const { lifetime, watch, subscribe, onOrder, onState } = fixture();
  subscribe.mockRejectedValueOnce(new Error("never expose")).mockResolvedValue({
    close,
    async *[Symbol.asyncIterator]() {
      throw new Error("never expose");
    },
  });
  watch(onOrder, onState);
  await vi.advanceTimersByTimeAsync(0);
  expect(onState.mock.calls).toEqual([["connecting"], ["retrying"]]);
  let attempts = 1;
  for (const delay of [2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(subscribe).toHaveBeenCalledTimes(attempts);
    await vi.advanceTimersByTimeAsync(1);
    expect(close).toHaveBeenCalledTimes(attempts++);
    expect(vi.getTimerCount()).toBe(1);
  }
  lifetime.abort();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(120000);
  expect(subscribe).toHaveBeenCalledTimes(attempts);
  expect(onOrder).not.toHaveBeenCalled();
});

test("missing WebSocket or an expired wallet leaves polling alone", () => {
  const { watch, lifetime, subscribe, onOrder, onState } = fixture();
  vi.stubGlobal("WebSocket", undefined);
  watch(onOrder, onState)();
  vi.stubGlobal("WebSocket", class {});
  lifetime.abort();
  watch(onOrder, onState)();
  expect(subscribe).not.toHaveBeenCalled();
  expect(onState.mock.calls).toEqual([["unavailable"], ["unavailable"]]);
});

test("maker events identify only the authenticated BUY leg and never forward the opposing order", async () => {
  const { watch, subscribe, onOrder, onState } = fixture();
  const orderId = "0x" + "ab".repeat(32),
    takerOrderId = "0x" + "22".repeat(32);
  const leg = { owner: "test", makerAddress: "0x1234", orderId, side: "BUY" };
  const event = {
    owner: "test",
    traderSide: "MAKER",
    takerOrderId,
    makerOrders: [leg],
  };
  subscribe.mockResolvedValueOnce({
    close: async () => {},
    async *[Symbol.asyncIterator]() {
      for (const p of [
        { owner: "other" },
        { makerOrders: null },
        {
          makerOrders: [
            { ...leg, owner: "other" },
            { ...leg, makerAddress: "0x2345" },
            { ...leg, side: "SELL" },
            { ...leg, orderId: "junk" },
          ],
        },
        { makerOrders: [leg, leg] },
      ]) {
        yield { topic: "user", type: "trade", payload: { ...event, ...p } };
      }
    },
  });
  const stop = watch(onOrder, onState);
  await vi.advanceTimersByTimeAsync(0);
  expect(onOrder.mock.calls).toEqual([[orderId]]);
  stop();
});

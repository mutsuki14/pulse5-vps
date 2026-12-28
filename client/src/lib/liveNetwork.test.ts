import { afterEach, expect, it, vi } from "vitest";
import { NetworkPause, Reconnect, checkedReads } from "./liveNetwork";
import { deskMarket, ledger, region, RegionError } from "./liveDesk";
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("retries only read operations on a transient outage, never a mutation", async () => {
  for (const failure of [
    () => Promise.reject(TypeError("network lost")),
    async () => new Response(null, { status: 503 }),
    async () => new Response(null, { status: 429 }),
  ]) {
    const request = vi.fn(failure);
    vi.stubGlobal("fetch", request);
    for (const read of [region, deskMarket, () => ledger({ op: "list" })]) {
      await expect(read()).rejects.toBeInstanceOf(NetworkPause);
    }
    for (const op of ["reserve", "finish", "reset", "reconcile"]) {
      await expect(ledger({ op })).rejects.not.toBeInstanceOf(NetworkPause);
    }
    expect(request).toHaveBeenCalledTimes(7);
  }
});
it("holds on interrupted read bodies, never treats an explicit refusal as a timeout", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.error(new DOMException("test", "TimeoutError"));
            },
          }),
        ),
    ),
  );
  await expect(region()).rejects.toBeInstanceOf(NetworkPause);
  await expect(ledger({ op: "list" })).rejects.toBeInstanceOf(NetworkPause);
  await expect(ledger({ op: "reserve" })).rejects.not.toBeInstanceOf(
    NetworkPause,
  );
  for (const status of [401, 403, 451]) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status })),
    );
    await expect(region()).rejects.toBeInstanceOf(RegionError);
    await expect(ledger({ op: "list" })).rejects.not.toBeInstanceOf(
      NetworkPause,
    );
  }
});
it("preserves denials even when a concurrent read times out first", async () => {
  const refusal = new RegionError("closed");
  await expect(
    checkedReads(
      Promise.reject(new NetworkPause()),
      Promise.resolve().then(() => {
        throw refusal;
      }),
    ),
  ).rejects.toBe(refusal);
  await expect(
    checkedReads(Promise.resolve(4), Promise.resolve("JP")),
  ).resolves.toEqual([4, "JP"]);
});
it("does not overlap reconnection checks or accept a result from a lost connection", async () => {
  const retry = new Reconnect();
  const probe = vi.fn(async () => {});
  let answer!: () => void;
  const first = retry.probe(
    () =>
      new Promise<void>((resolve) => {
        answer = resolve;
      }),
  );
  expect(await retry.probe(probe)).toBe(false);
  retry.wake();
  answer();
  expect(await first).toBe(false);
  expect(await retry.probe(probe)).toBe(true);
  expect(probe).toHaveBeenCalledOnce();
});
it("backs off transient checks up to 30 seconds, then wakes immediately on reconnect", async () => {
  vi.useFakeTimers();
  const retry = new Reconnect(),
    check = vi.fn(async () => {
      throw new NetworkPause();
    });
  for (const ms of [2000, 4000, 8000, 16000, 30000, 30000]) {
    check.mockClear();
    expect(await retry.probe(check)).toBe(false);
    vi.advanceTimersByTime(ms - 1);
    expect(await retry.probe(check)).toBe(false);
    expect(check).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
  }
  await retry.probe(check);
  retry.wake();
  await expect(
    retry.probe(async () => {
      throw new RegionError("blocked");
    }),
  ).rejects.toThrow("blocked");
});

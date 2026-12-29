import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { watchReceipt } from "./watch-receipt";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it("coalesces overlapping hints and preserves the original schedule", async () => {
  const report = vi.fn(),
    pending = Promise.withResolvers<"pending">();
  const calls: number[] = [];
  const read = vi.fn(async () => {
    calls.push(performance.now());
    if (calls.length === 1) return pending.promise;
    return "pending" as const;
  });
  const stop = watchReceipt(read, report);
  for (let i = 0; i < 50; i++) stop.wake();
  await vi.advanceTimersByTimeAsync(200);
  for (let i = 0; i < 50; i++) stop.wake();
  await vi.advanceTimersByTimeAsync(300);
  expect(read).toHaveBeenCalledOnce();
  pending.resolve("pending");
  await vi.advanceTimersByTimeAsync(1100);
  stop.wake();
  await vi.advanceTimersByTimeAsync(1000);
  expect(stop.wake()).toBe(false);
  await vi.advanceTimersByTimeAsync(60000);
  expect(calls).toEqual([0, 1500, 2500, 5000, 15000, 30000, 60000]);
  expect(report).toHaveBeenCalledExactlyOnceWith("review");
  expect(stop.wake()).toBe(false);
});
it("merges a last-moment event into the next scheduled check", async () => {
  const read = vi.fn(async () => "pending" as const);
  const stop = watchReceipt(read, vi.fn());
  await vi.advanceTimersByTimeAsync(4900);
  stop.wake();
  await vi.advanceTimersByTimeAsync(90);
  expect(read).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(20);
  expect(read).toHaveBeenCalledOnce();
  stop();
});
it("never accelerates a failed endpoint and cancels pending reads on shutdown", async () => {
  const report = vi.fn(),
    pending = Promise.withResolvers<"matched">();
  const read = vi
    .fn(() => pending.promise)
    .mockRejectedValueOnce(new Error("network"));
  const stop = watchReceipt(read, report);
  stop.wake();
  await vi.advanceTimersByTimeAsync(10);
  expect(stop.wake()).toBe(false);
  await vi.advanceTimersByTimeAsync(4990);
  expect(read).toHaveBeenCalledTimes(2);
  stop();
  pending.resolve("matched");
  await vi.advanceTimersByTimeAsync(60000);
  expect(report).not.toHaveBeenCalled();
  expect(stop.wake()).toBe(false);
});

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBoundaryMonitor } from "./boundary-monitor";
import { BoundaryConflict, type BoundaryPair } from "./twap-gamma";
const t = 1798597200;
const pair: BoundaryPair = {
  condition: "0x" + "a".repeat(64),
  nextCondition: "0x" + "b".repeat(64),
  start: "48000.123456789012345679",
  end: "48000.123456789012345678",
};
const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const credentials = {
  apiKey: "mock-api",
  secret: "mock-secret",
  passphrase: "mock-pass",
  chainlink: "mock-user",
};
const instances: ReturnType<typeof createBoundaryMonitor>[] = [];
function fixture(
  extra: Partial<Parameters<typeof createBoundaryMonitor>[0]> = {},
) {
  let saved: unknown = null;
  const store = {
    load: () => structuredClone(saved),
    save: vi.fn((value: unknown) => {
      saved = structuredClone(value);
    }),
  };
  const read = vi.fn(async (): Promise<BoundaryPair> => pair);
  const alert = vi.fn();
  const monitor = createBoundaryMonitor({ store, read, alert, ...extra });
  instances.push(monitor);
  return {
    monitor,
    read,
    store,
    alert,
    summary: () => monitor.snapshot(),
    row: () => monitor.snapshot().rows[0],
  };
}
beforeEach(() => {
  vi.useFakeTimers({ now: (t + 300) * 1000 });
});
afterEach(() => {
  for (const monitor of instances.splice(0)) monitor.close();
  vi.useRealTimers();
});
it("keeps raw price differences beyond floating precision, pins the first call, and tracks agreement", async () => {
  const f = fixture();
  await advance();
  expect(f.row()).toMatchObject({
    predicted: -1,
    predictedMs: 0,
    start: pair.start,
    end: pair.end,
    source: "gamma",
  });
  expect(f.summary()).toMatchObject({ compared: 0, total: 1, stream: "off" });
  f.read.mockResolvedValue({ ...pair, winner: -1, final: pair.end });
  await advance(5000);
  expect(f.summary()).toMatchObject({
    compared: 1,
    agreed: 1,
    missed: 0,
    conflicts: 0,
  });
  expect(f.row()).toMatchObject({ predictedMs: 0, officialMs: 5000 });
  expect(f.alert).not.toHaveBeenCalled();
  expect(JSON.stringify(f.summary())).not.toContain(pair.condition);
  expect(f.summary().rows[0]).not.toHaveProperty("final");
});
it("equality is Up and correlation data never enters a status snapshot", async () => {
  const f = fixture({
    read: async () => ({ ...pair, start: "99.0", end: "99.00000" }),
  });
  await advance();
  expect(f.row()).toMatchObject({ predicted: 1 });
  expect(f.row()).not.toHaveProperty("condition");
});
it("never counts a concurrent official result or later price as a forecast", async () => {
  const f = fixture({ read: async () => ({ ...pair, winner: -1 }) });
  await advance();
  expect(f.row()).toMatchObject({
    official: -1,
    officialFirst: true,
    gammaMs: 0,
  });
  expect(f.row().predicted).toBeUndefined();
  expect(f.summary()).toMatchObject({ compared: 0, missed: 1 });
  const delayed = Promise.withResolvers<BoundaryPair>();
  const g = fixture({ read: () => delayed.promise });
  g.monitor.verified(t, -1);
  await advance(2100);
  delayed.resolve(pair);
  await advance();
  expect(g.row()).toMatchObject({
    officialFirst: true,
    official: -1,
    gammaMs: 2100,
  });
  expect(g.row().predicted).toBeUndefined();
});
it.each([1, -1] as const)(
  "keeps a simultaneous prediction for review but never scores or alerts on it (winner %i)",
  async (winner) => {
    const f = fixture();
    await advance();
    f.monitor.verified(t, winner);
    const simultaneous = {
      predicted: -1,
      source: "gamma",
      start: pair.start,
      end: pair.end,
      predictedMs: 0,
      official: winner,
      officialMs: 0,
      missed: true,
      officialFirst: true,
    };
    expect(f.row()).toMatchObject(simultaneous);
    expect(f.summary()).toMatchObject({
      compared: 0,
      agreed: 0,
      missed: 1,
      conflicts: 0,
    });
    expect(f.alert).not.toHaveBeenCalled();
    f.monitor.close();
    const g = fixture({ store: f.store });
    expect(g.row()).toMatchObject(simultaneous);
    expect(g.summary()).toMatchObject({ compared: 0, missed: 1 });
    expect(g.summary().storageError).toBeUndefined();
  },
);
it("flags a backwards clock without reporting a lead or mismatch alert", async () => {
  vi.setSystemTime((t + 300) * 1000 + 20);
  const f = fixture();
  await advance();
  vi.setSystemTime((t + 300) * 1000 + 10);
  f.monitor.verified(t, 1);
  expect(f.row()).toMatchObject({
    predictedMs: 20,
    officialMs: 10,
    officialFirst: true,
    missed: true,
    conflict: true,
  });
  expect(f.summary()).toMatchObject({ compared: 0, missed: 1, conflicts: 1 });
  expect(f.alert).not.toHaveBeenCalled();
});
it("records a disagreement once across retry and restart, leaving the early forecast intact", async () => {
  const f = fixture();
  await advance();
  f.monitor.close();
  const g = fixture({ store: f.store });
  await advance(6000);
  g.monitor.verified(t, 1);
  g.monitor.verified(t, 1);
  expect(g.alert).toHaveBeenCalledTimes(1);
  expect(g.row()).toMatchObject({ predicted: -1, official: 1 });
  expect(g.summary()).toMatchObject({ compared: 1, agreed: 0 });
  g.monitor.close();
  const h = fixture({ store: f.store });
  h.monitor.verified(t, 1);
  expect(h.alert).not.toHaveBeenCalled();
  expect(h.summary().compared).toBe(1);
});
it("never forecasts after a bad identity or a conflict between final and next open", async () => {
  const f = fixture({ read: async () => ({ ...pair, final: pair.start }) });
  const g = fixture({
    read: vi
      .fn()
      .mockRejectedValueOnce(new BoundaryConflict())
      .mockResolvedValue(pair),
  });
  const h = fixture({
    read: vi
      .fn()
      .mockResolvedValueOnce({ ...pair, end: undefined })
      .mockResolvedValue({ ...pair, nextCondition: "0x" + "c".repeat(64) }),
  });
  await advance(5000);
  for (const m of [f, g, h]) {
    expect(m.row().conflict).toBe(true);
    expect(m.row().predicted).toBeUndefined();
  }
});
it("rejects changed Gamma prices without overwriting the initial forecast", async () => {
  const f = fixture();
  f.read.mockResolvedValue({ ...pair, end: "48002", winner: 1 });
  await advance(5000);
  expect(f.row()).toMatchObject({
    predicted: -1,
    end: pair.end,
    conflict: true,
    official: 1,
  });
  expect(f.alert).toHaveBeenCalledTimes(1);
});
it("retries outages but never substitutes the final price or backdates a late response", async () => {
  const delayed = Promise.withResolvers<BoundaryPair>();
  let calls = 0;
  const f = fixture({
    read: async () => {
      if (++calls === 1) throw Error("unavailable");
      if (calls === 2) return { ...pair, end: undefined, final: pair.end };
      return delayed.promise;
    },
  });
  await advance();
  expect(f.row().unavailable).toBe(true);
  await advance(5000);
  expect(f.row().unavailable).toBeUndefined();
  expect(f.row().predicted).toBeUndefined();
  await advance(50000);
  delayed.resolve(pair);
  await advance();
  expect(f.row()).toMatchObject({ missed: true, gammaMs: 55000 });
  expect(f.row().predicted).toBeUndefined();
  expect(calls).toBe(3);
});
it("uses two exact Chainlink timestamps only when the adjacent price is missing and marks later conflict", async () => {
  let point!: (time: number, value: string) => void;
  const close = vi.fn();
  const f = fixture({
    credentials,
    connect: (_key, cb, _auth, status) => {
      point = cb;
      status?.("active");
      return { close };
    },
    read: async () => ({ ...pair, end: undefined }),
  });
  point(t + 300, pair.start!);
  point(t + 299, "48001");
  await advance(300000);
  expect(f.row().predicted).toBeUndefined();
  point(t + 599, "49000");
  expect(f.row().predicted).toBeUndefined();
  point(t + 600, pair.end!);
  expect(f.row()).toMatchObject({
    predicted: -1,
    source: "chainlink",
    t: t + 300,
  });
  expect(f.summary().stream).toBe("active");
  point(t + 600, "49000");
  expect(f.row().conflict).toBe(true);
  expect(JSON.stringify(f.summary())).not.toContain("mock-");
  f.monitor.close();
  expect(close).toHaveBeenCalledOnce();
});
it("never combines a single stream point with the Gamma opening price", async () => {
  let point!: (time: number, value: string) => void;
  const f = fixture({
    credentials,
    connect: (_key, cb) => {
      point = cb;
      return { close: () => {} };
    },
    read: async () => ({ ...pair, end: undefined }),
  });
  await advance();
  point(t + 300, "49001");
  expect(f.row().predicted).toBeUndefined();
});
it("continues to recheck older unresolved observations, and displays only 12 of at most 288", async () => {
  const saved = Array.from({ length: 288 }, (_, i) => ({
    t: t - 300 * (i + 1),
    missed: true,
  }));
  const f = fixture({
    store: { load: () => saved, save: vi.fn() },
    read: async () => ({ ...pair, winner: -1 }),
  });
  await advance(65000);
  expect(f.summary()).toMatchObject({ total: 288, missed: 288 });
  expect(f.summary().rows.length).toBe(12);
  expect(f.summary().rows[1].official).toBe(-1);
});
it.each(["unreadable", "invalid"])(
  "never overwrites %s existing history with partial results",
  async (kind) => {
    const save = vi.fn();
    const f = fixture({
      store: {
        load() {
          if (kind === "unreadable") throw Error("EIO");
          return [{ t, unexpected: true }];
        },
        save,
      },
    });
    await advance(1000);
    f.monitor.verified(t, -1);
    await advance(6000);
    expect(f.summary()).toMatchObject({
      storageError: true,
      compared: 1,
      agreed: 1,
    });
    f.monitor.close();
    expect(save).not.toHaveBeenCalled();
  },
);
it("retries a transient write failure and preserves both prior and current observations", async () => {
  const prior = { t: t - 300, missed: true };
  const save = vi.fn().mockImplementationOnce(() => {
    throw Error("EIO");
  });
  const store = { load: () => [prior], save };
  const f = fixture({ store });
  await advance(250);
  expect(save).toHaveBeenCalledOnce();
  expect(f.summary().storageError).toBe(true);
  await advance(5000);
  expect(save).toHaveBeenCalledTimes(2);
  expect(save.mock.calls[1][0]).toMatchObject([{ t, predicted: -1 }, prior]);
  expect(f.summary().storageError).toBeUndefined();
});
it("isolates vault and network errors, ignores unrecognized fields, and stops in-flight reads", async () => {
  const pending = Promise.withResolvers<BoundaryPair>();
  let signal: AbortSignal | undefined;
  const f = fixture({
    store: {
      load: () => [{ t, secret: "hidden" }],
      save() {
        throw Error("disk");
      },
    },
    read: (_t, s) => {
      signal = s;
      return pending.promise;
    },
  });
  await advance(2000);
  expect(f.summary().storageError).toBe(true);
  expect(JSON.stringify(f.summary())).not.toContain("hidden");
  f.monitor.close();
  expect(signal?.aborted).toBe(true);
  pending.resolve(pair);
  await advance();
  expect(f.row().predicted).toBeUndefined();
});
it("rejects contradictory provider prices even when both directions agree", async () => {
  let point!: (time: number, value: string) => void;
  const f = fixture({
    credentials,
    connect: (_key, cb) => {
      point = cb;
      return { close: () => {} };
    },
    read: async () => ({ ...pair, start: "49000", end: undefined }),
  });
  point(t + 300, "48000");
  await advance(300000);
  point(t + 600, "47000");
  expect(f.row().predicted).toBeUndefined();
  expect(f.row().conflict).toBe(true);
});

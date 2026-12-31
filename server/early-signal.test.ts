import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openDatabase } from "../scripts/sqlite.mjs";
import type { ReviewVenue } from "../shared/api";
import type { Bar, Round } from "../shared/pulse";
import { derive } from "./derive";
import { createEarlySignal } from "./early-signal";

let t = 1798351200;
let db: ReturnType<typeof openDatabase>;
let request: ReturnType<typeof vi.fn>;
beforeEach(() => {
  t += 300;
  vi.useFakeTimers({ now: (t - 10) * 1000 });
  db = openDatabase();
  request = vi.fn();
  vi.stubGlobal("fetch", request);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  db.close();
});

function bars(): Bar[] {
  return Array.from({ length: 62 }, (_, i) => {
    const o = 50000 + (i % 9);
    const c = o + (i === 60 ? 6 : 2);
    return {
      t: t - (61 - i) * 60,
      o,
      h: i === 60 ? c : c + 1,
      l: o - 2,
      c,
      v: 1,
    };
  });
}
function prior(anchor = 50000): Round {
  const pick = { side: 1, prior: 0, need: 0 };
  return {
    t: t - 300,
    anchor,
    slow: 1,
    correction: 0,
    source: "live",
    picks: { normal: pick, base: pick, strict: pick },
    proxy: null,
    end: null,
    open: 50000,
    review: null,
  } as Round;
}
async function save(venue: ReviewVenue, prev = prior()) {
  if (venue === "coinbase") {
    await db
      .prepare("INSERT INTO pulse_rounds (t,body) VALUES(?,?)")
      .bind(t - 300, JSON.stringify(prev))
      .run();
  } else {
    const id = { kraken: 2, bitstamp: 3, gate: 4 }[venue];
    await db
      .prepare("INSERT INTO pulse_state (id,bars) VALUES(?,?)")
      .bind(id, JSON.stringify({ rounds: [prev], bars: [] }))
      .run();
  }
}
function payload(venue: ReviewVenue, rows = bars()) {
  if (venue === "kraken")
    return Response.json({
      error: [],
      result: {
        XXBTZUSD: rows.map((b) => [b.t, b.o, b.h, b.l, b.c, 0, b.v, 1]),
      },
    });
  if (venue === "gate")
    return Response.json(
      rows.map((b) => [b.t, 1, b.c, b.h, b.l, b.o, b.v, String(b.t < t)]),
    );
  if (venue === "bitstamp")
    return Response.json({
      data: {
        pair: "BTC/USD",
        ohlc: rows.map((b) => ({
          timestamp: b.t,
          open: b.o,
          high: b.h,
          low: b.l,
          close: b.c,
          volume: b.v,
        })),
      },
    });
  return Response.json(rows.map((b) => [b.t, b.l, b.h, b.o, b.c, b.v]));
}
function open() {
  vi.setSystemTime(t * 1000);
}

it.each(["coinbase", "auto", "kraken", "gate", "bitstamp"] as const)(
  "prepares %s without writes or live signal changes, then uses a single sample for this slot",
  async (source) => {
    const venue = source === "auto" ? "coinbase" : source;
    await save(venue);
    if (venue !== "coinbase") await save("coinbase", prior(51000));
    const queries = vi.spyOn(db, "prepare");
    const engine = createEarlySignal(db, source, "normal", t);
    await engine.prepare();
    expect(await engine.sample()).toBeNull();
    expect(request).not.toHaveBeenCalled();
    open();
    request.mockResolvedValueOnce(payload(venue));
    const [a, b] = await Promise.all([engine.sample(), engine.sample()]);
    expect(a).toEqual({ at: t, side: 1, venue });
    expect(b).toEqual(a);
    expect(queries).toHaveBeenCalledTimes(1);
    expect(queries.mock.calls[0][0]).toMatch(/^SELECT /);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0].hostname).toContain(
      venue === "gate" ? "gateio" : venue,
    );
    engine.close();
    expect(await engine.sample()).toBeNull();
  },
);

it.each([
  [50008.25, 1],
  [50009, 0],
] as const)(
  "selects the same proxy branch as the standard algorithm for anchor %s",
  async (anchor, side) => {
    const prev = prior(anchor);
    await save("coinbase", prev);
    const data = bars();
    // Current minute is only evidence that the last one ended.
    data[61] = { ...data[61], c: 100000, h: 200000, l: 1, v: 5e6 };
    const standard = derive(data, [prev], t + 2, t - 300).added[0];
    expect(standard.picks.normal.side).toBe(side);
    const engine = createEarlySignal(db, "coinbase", "normal", t);
    await engine.prepare();
    open();
    request.mockResolvedValueOnce(payload("coinbase", data));
    expect(await engine.sample()).toEqual({ venue: "coinbase", at: t, side });
  },
);

it("accepts a fresh minute only on the post-boundary read and never uses a stale preview", async () => {
  await save("gate");
  const engine = createEarlySignal(db, "gate", "normal", t);
  await engine.prepare();
  open();
  const lagging = await payload("gate", bars().slice(0, -1)).json();
  lagging.at(-1)[7] = "false";
  request
    .mockResolvedValueOnce(Response.json(lagging))
    .mockResolvedValueOnce(payload("gate"));
  const sample = engine.sample();
  await vi.advanceTimersByTimeAsync(649);
  expect(request).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(await sample).toEqual({ venue: "gate", side: 1, at: t + 0.65 });
  expect(request).toHaveBeenCalledTimes(2);
});

it("requires evidence of rollover on Coinbase and won't use a future candle as proof", async () => {
  await save("coinbase");
  const engine = createEarlySignal(db, "coinbase", "base", t);
  open();
  const stale = bars().slice(0, -1);
  const future = { ...stale[60], t: t + 60 };
  request.mockImplementation(async () =>
    payload("coinbase", [...stale, future]),
  );
  const sample = engine.sample();
  await vi.advanceTimersByTimeAsync(1300);
  expect(await sample).toBeNull();
  expect(request).toHaveBeenCalledTimes(2);
});

it.each([
  "stale",
  "gap",
  "conflict",
  "empty",
  "placeholder",
  "refusal",
] as const)(
  "returns no comparison for %s instead of extrapolating or switching venue",
  async (issue) => {
    await save("gate");
    const engine = createEarlySignal(db, "gate", "normal", t);
    const data = bars();
    if (issue === "stale") data.pop();
    if (issue === "gap") data.splice(13, 1);
    if (issue === "conflict") data.splice(15, 0, { ...data[15], v: 25 });
    if (issue === "placeholder") data[60].v = 0;
    if (issue === "empty") data.length = 0;
    request.mockImplementation(async () =>
      issue === "refusal"
        ? new Response(null, { status: 429 })
        : payload("gate", data),
    );
    open();
    const sample = engine.sample();
    await vi.advanceTimersByTimeAsync(1500);
    expect(await sample).toBeNull();
    expect(request).toHaveBeenCalledTimes(issue === "stale" ? 2 : 1);
  },
);

it.each(["missing", "invalid", "nonadjacent", "already resolved"] as const)(
  "skips sampling when the prior is %s",
  async (issue) => {
    const prev = prior();
    if (issue === "invalid") prev.picks.normal.prior = -1;
    if (issue === "nonadjacent") prev.t -= 300;
    if (issue === "already resolved") {
      prev.end = 50000;
      prev.proxy = 1;
    }
    if (issue !== "missing") await save("coinbase", prev);
    open();
    expect(
      await createEarlySignal(db, "coinbase", "strict", t).sample(),
    ).toBeNull();
    expect(request).not.toHaveBeenCalled();
  },
);

it.each(["coinbase", "gate"] as const)(
  "aborts %s in flight before +2 even when the transport ignores cancellation",
  async (venue) => {
    await save(venue);
    const engine = createEarlySignal(db, venue, "normal", t);
    const pending = Promise.withResolvers<Response>();
    request.mockReturnValueOnce(pending.promise);
    open();
    const sample = engine.sample();
    await vi.advanceTimersByTimeAsync(1799);
    const signal = request.mock.calls[0][1].signal;
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await sample).toBeNull();
    expect(signal.aborted).toBe(true);
    pending.resolve(payload(venue));
    await vi.advanceTimersByTimeAsync(200);
    expect(await engine.sample()).toBeNull();
    expect(request).toHaveBeenCalledOnce();
  },
);

it("closing a lagging sample cancels its optional retry", async () => {
  await save("coinbase");
  const engine = createEarlySignal(db, "coinbase", "normal", t);
  request.mockResolvedValueOnce(payload("coinbase", bars().slice(0, -1)));
  open();
  const sample = engine.sample();
  await vi.advanceTimersByTimeAsync(100);
  engine.close();
  expect(await sample).toBeNull();
  await vi.advanceTimersByTimeAsync(5000);
  expect(request).toHaveBeenCalledOnce();
});

it("prefers official settlement over proxy when prior official outcome is already stored", async () => {
  // Anchor 50008.25 makes proxy=+1 (hit), but official=-1 (miss -> prior=1 + same-dir bump -> normal abstains).
  const prev = {
    ...prior(50008.25),
    official: { side: -1 as const, start: 50008.25, end: 50001 },
  };
  await save("coinbase", prev);
  const data = bars();
  const standard = derive(data, [prev], t + 2, t - 300).added[0];
  expect(standard.picks.normal.side).toBe(0);
  expect(standard.picks.normal.prior).toBe(1);
  const engine = createEarlySignal(db, "coinbase", "normal", t);
  await engine.prepare();
  open();
  request.mockResolvedValueOnce(payload("coinbase", data));
  expect(await engine.sample()).toEqual({ venue: "coinbase", at: t, side: 0 });
});

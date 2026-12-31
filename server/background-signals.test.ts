import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openDatabase } from "../scripts/sqlite.mjs";
import { type Bar, type Mode, slot } from "../shared/pulse";
import type { Source } from "../shared/api";
import { backgroundSignal } from "./background-signals";
import {
  fetchBars,
  fetchOfficial,
  fetchQuote,
  fetchReferenceBars,
  fetchReferenceQuote,
} from "./feed";
import { reviewReference } from "./reference";

vi.mock("./feed", () => ({
  fetchBars: vi.fn(),
  fetchQuote: vi.fn(),
  fetchOfficial: vi.fn(async () => new Map()),
  fetchReferenceBars: vi.fn(),
  fetchReferenceQuote: vi.fn(),
}));

const t = 1_800_000_000;
let now = t + 3;
let db: ReturnType<typeof openDatabase>;

// A clean directional body without opposing rejection wick or extreme spike produces an unambiguous v2.0 signal.
function bars(sign = 1, current = slot(now)): Bar[] {
  return Array.from({ length: 120 }, (_, i) => {
    const o = 50_000 + (i % 7);
    if (i === 118) {
      return sign > 0
        ? { t: current - 60, o, h: o + 10, l: o - 2, c: o + 10, v: 1 }
        : { t: current - 60, o, h: o + 2, l: o - 10, c: o - 10, v: 1 };
    }
    return {
      t: current - (119 - i) * 60,
      o,
      h: o + 2,
      l: o - 1,
      c: o + 1,
      v: 1,
    };
  });
}
const sample = (source: Source, mode: Mode = "base") =>
  backgroundSignal(db, source, mode, now);
beforeEach(() => {
  now = t + 3;
  db = openDatabase();
  vi.stubGlobal("__LAST_ROUND__", { t: t - 300, source: "archive" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw Error("Unexpected network access");
    }),
  );
  vi.spyOn(Date, "now").mockImplementation(() => now * 1000);
  vi.mocked(fetchBars).mockImplementation(async () => bars());
  vi.mocked(fetchQuote).mockImplementation(async () => ({
    t: now - 1,
    price: 50_001,
  }));
  vi.mocked(fetchReferenceBars).mockImplementation(async () => bars(-1));
  vi.mocked(fetchReferenceQuote).mockImplementation(async () => ({
    t: now - 2,
    price: 50_003,
  }));
});
afterEach(() => {
  db.close();
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

it("collects fresh Gate BTC/USDT without a page and reuses the same persisted opening during review", async () => {
  const first = await sample("gate");
  expect(first).toMatchObject({
    venue: "gate",
    round: { t, source: "live", picks: { base: { side: -1 } } },
  });
  expect(fetchReferenceBars).toHaveBeenCalledWith("gate");
  expect(fetchReferenceQuote).toHaveBeenCalledWith("gate");
  expect(fetchBars).not.toHaveBeenCalled();
  expect(fetchQuote).not.toHaveBeenCalled();
  expect(await reviewReference(db, "gate", t)).toEqual(
    JSON.parse(JSON.stringify(first!.round)),
  );
  now += 22;
  vi.mocked(fetchReferenceBars).mockImplementation(async () => bars(1));
  expect((await sample("gate"))?.round.picks).toEqual(first!.round.picks);
  now = t + 302;
  expect(await sample("gate")).toMatchObject({
    venue: "gate",
    round: { t: t + 300, source: "live", picks: { base: { side: 1 } } },
  });
  expect(
    await db.prepare("SELECT count(*) n FROM pulse_rounds").first(),
  ).toEqual({ n: 0 });
});

it("runs Coinbase collection with no browser and freezes the opening across updates", async () => {
  const first = await sample("auto");
  expect(first).toMatchObject({
    venue: "coinbase",
    round: { t, source: "live", picks: { base: { side: 1 } } },
  });
  expect(fetchReferenceBars).not.toHaveBeenCalled();
  expect(fetchBars).toHaveBeenCalled();
  expect(fetchQuote).toHaveBeenCalled();
  await db
    .prepare(
      "UPDATE pulse_rounds SET body=json_set(body, '$.ai',json_object('status','conflict')) WHERE t=?",
    )
    .bind(t)
    .run();
  now += 28;
  vi.mocked(fetchBars).mockImplementation(async () => bars(-1));
  const again = await sample("coinbase");
  expect(again?.round.picks).toEqual(first!.round.picks);
  expect(again?.round.ai?.status).toBe("conflict");
  now = t + 303;
  expect(await sample("auto")).toMatchObject({
    venue: "coinbase",
    round: { t: t + 300, source: "live", picks: { base: { side: -1 } } },
  });
  expect(
    await db.prepare("SELECT count(*) n FROM pulse_rounds").first(),
  ).toEqual({ n: 2 });
});

it("publishes the opening and releases the lease while historical Gamma is blocked", async () => {
  const { sync } = await import("./worker");
  await sample("coinbase");
  now = t + 307;
  const blocked =
    Promise.withResolvers<Awaited<ReturnType<typeof fetchOfficial>>>();
  vi.mocked(fetchOfficial).mockReturnValueOnce(blocked.promise);
  const pending: Promise<unknown>[] = [];
  try {
    expect((await sample("auto"))?.venue).toBe("coinbase");
    expect(fetchReferenceBars).not.toHaveBeenCalled();
    expect(fetchOfficial).toHaveBeenCalledWith([t]);
    expect(
      await db
        .prepare("SELECT lease,ok,refreshed FROM pulse_state WHERE id=1")
        .first(),
    ).toEqual({ lease: 0, ok: 1, refreshed: now });
    now += 5;
    const state = await sync(db, { waitUntil: (job) => pending.push(job) });
    expect(state.refreshed).toBe(now);
    expect(fetchOfficial).toHaveBeenCalledTimes(1);
  } finally {
    blocked.resolve(new Map([[t, { side: 1, start: null, end: null }]]));
    await Promise.all(pending);
  }
  expect(
    await db
      .prepare(
        "SELECT json_extract(body,'$.official.side') side FROM pulse_rounds WHERE t=?",
      )
      .bind(t)
      .first(),
  ).toEqual({ side: 1 });
});

it.each([
  { offset: 363, scheduled: false },
  { offset: 308, scheduled: true },
])(
  "settles history before returning at +$offset for scheduled=$scheduled",
  async ({ offset, scheduled }) => {
    const { sync } = await import("./worker");
    await sample("coinbase");
    now = t + offset;
    vi.mocked(fetchOfficial).mockResolvedValueOnce(
      new Map([[t, { side: -1, start: null, end: null }]]),
    );
    await sync(db, { waitUntil() {} }, scheduled);
    expect(fetchOfficial).toHaveBeenCalledWith([t]);
    expect(
      await db
        .prepare(
          "SELECT json_extract(body,'$.official.side') side FROM pulse_rounds WHERE t=?",
        )
        .bind(t)
        .first(),
    ).toEqual({ side: -1 });
  },
);

it("recovers a missing closed minute using another Coinbase format before trying a backup", async () => {
  vi.mocked(fetchBars).mockResolvedValueOnce(
    bars().filter((b) => b.t !== t - 60),
  );
  expect((await sample("auto"))?.venue).toBe("coinbase");
  expect(vi.mocked(fetchBars).mock.calls.map(([, , format]) => format)).toEqual(
    ["recent", "closed"],
  );
  expect(fetchReferenceBars).not.toHaveBeenCalled();
});

it("retries failed Coinbase candles promptly after second 14 and reports the outage", async () => {
  now = t + 17;
  const report = vi.fn();
  vi.mocked(fetchBars).mockResolvedValue([]);
  expect(
    await backgroundSignal(db, "coinbase", "base", now, report),
  ).toBeNull();
  expect(report).toHaveBeenCalledWith("unavailable", "coinbase");
  vi.mocked(fetchBars).mockResolvedValue(bars());
  now += 4;
  expect((await sample("coinbase"))?.venue).toBe("coinbase");
  expect(fetchReferenceBars).not.toHaveBeenCalled();
});

it("never switches an explicitly selected venue when its own quote is stale", async () => {
  const report = vi.fn();
  vi.mocked(fetchReferenceQuote).mockResolvedValue({
    t: now - 21,
    price: 50_000,
  });
  expect(await backgroundSignal(db, "gate", "base", now, report)).toBeNull();
  expect(report).toHaveBeenLastCalledWith("stale", "gate");
  expect(fetchReferenceBars).toHaveBeenCalledTimes(1);
  expect(fetchReferenceBars).toHaveBeenCalledWith("gate");
  expect(fetchBars).not.toHaveBeenCalled();
  vi.mocked(fetchQuote).mockResolvedValue({ t: now - 21, price: 50_000 });
  expect(
    await backgroundSignal(db, "coinbase", "base", now, report),
  ).toBeNull();
  expect(report).toHaveBeenLastCalledWith("stale", "coinbase");
  expect(fetchReferenceBars).toHaveBeenCalledTimes(1);
});

it("automatic mode falls back in priority order, pins the selected venue for the slot, and retries Coinbase next slot", async () => {
  vi.mocked(fetchQuote).mockResolvedValueOnce({ t: now - 21, price: 50_000 });
  vi.mocked(fetchReferenceQuote).mockImplementation(async (venue) => ({
    t: now - (venue === "gate" ? 2 : 22),
    price: 50002,
  }));
  expect((await sample("auto"))?.venue).toBe("gate");
  expect(
    vi.mocked(fetchReferenceBars).mock.calls.map(([venue]) => venue),
  ).toEqual(["kraken", "bitstamp", "gate"]);
  now += 3;
  expect((await sample("auto"))?.venue).toBe("gate");
  expect(fetchQuote).toHaveBeenCalledTimes(1);
  vi.mocked(fetchReferenceQuote).mockResolvedValueOnce({
    t: now - 22,
    price: 50_000,
  });
  expect(await sample("auto")).toBeNull();
  expect((await sample("coinbase"))?.venue).toBe("coinbase");
  now = t + 305;
  expect((await sample("auto"))?.venue).toBe("coinbase");
});

it("does not choose a different venue for an abstaining mode, or trade backfill or a stale snapshot", async () => {
  const report = vi.fn();
  await sample("coinbase");
  await db
    .prepare(
      "UPDATE pulse_rounds SET body=json_set(body,'$.picks.strict.side',0) WHERE t=?",
    )
    .bind(t)
    .run();
  expect(await backgroundSignal(db, "auto", "strict", now, report)).toBeNull();
  expect(report).toHaveBeenLastCalledWith("abstain", "coinbase");
  expect(fetchReferenceBars).not.toHaveBeenCalled();
  expect((await sample("auto", "base"))?.venue).toBe("coinbase");
  await db
    .prepare(
      "UPDATE pulse_rounds SET body=json_set(body,'$.source','backfill') WHERE t=?",
    )
    .bind(t)
    .run();
  expect(await backgroundSignal(db, "auto", "base", now, report)).toBeNull();
  expect(report).toHaveBeenLastCalledWith("stale", "coinbase");
  expect(fetchReferenceBars).not.toHaveBeenCalled();
  vi.mocked(fetchReferenceBars).mockResolvedValue(
    bars().filter((b) => b.t !== t - 60),
  );
  expect(await sample("kraken")).toBeNull();
});

it("waits for the primary before second 15 if it is healthy but has no usable history yet", async () => {
  const report = vi.fn();
  vi.mocked(fetchBars).mockImplementation(async () =>
    bars().filter((b) => b.t !== t - 60),
  );
  expect(await backgroundSignal(db, "auto", "base", now, report)).toBeNull();
  expect(report).toHaveBeenCalledWith("pending", "coinbase");
  expect(fetchReferenceBars).not.toHaveBeenCalled();
  now = t + 15;
  expect((await sample("auto"))?.venue).toBe("kraken");
});

it("refuses early, late and invalid requests and checks the clock again after a slow feed", async () => {
  for (const offset of [0, 1, 55, 59, 61, 299]) {
    now = t + offset;
    expect(await sample("auto")).toBeNull();
  }
  now = t + 54;
  expect(await sample("bogus" as Source)).toBeNull();
  expect(await sample("gate", "rogue" as Mode)).toBeNull();
  expect(fetchBars).not.toHaveBeenCalled();
  expect(fetchReferenceBars).not.toHaveBeenCalled();
  vi.mocked(fetchReferenceQuote).mockImplementationOnce(async () => {
    now = t + 55;
    return { t: now, price: 50000 };
  });
  expect(await sample("gate")).toBeNull();
});

it("bounds prewarm across Coinbase formats, releases the lease and never turns a preview into a signal", async () => {
  const { warmSignalFeed } = await import("./prewarm");
  now = t - 60;
  vi.mocked(fetchBars).mockResolvedValue([]);
  await warmSignalFeed(db, "coinbase", t);
  expect(fetchBars).toHaveBeenCalled();
  for (const call of vi.mocked(fetchBars).mock.calls)
    expect(call[3]).toEqual((t - 8) * 1000);
  expect(
    await db.prepare("SELECT lease FROM pulse_state WHERE id=1").first(),
  ).toEqual({ lease: 0 });
  expect(
    await db
      .prepare("SELECT count(*) AS n FROM pulse_rounds WHERE t>=?")
      .bind(t)
      .first(),
  ).toEqual({ n: 0 });
  expect(fetchReferenceBars).not.toHaveBeenCalled();
  now = t + 2;
  vi.mocked(fetchBars).mockResolvedValue(bars(-1));
  const opening = await sample("coinbase");
  expect(opening?.round.t).toBe(t);
  expect(opening?.round.source).toBe("live");
});

it("warms the selected backup only and skips last-second history downloads", async () => {
  const { warmSignalFeed } = await import("./prewarm");
  now = t - 60;
  await warmSignalFeed(db, "gate", t);
  expect(fetchReferenceBars).toHaveBeenCalledWith("gate");
  expect(fetchReferenceQuote).toHaveBeenCalledWith("gate");
  now = t - 10;
  await warmSignalFeed(db, "auto", t);
  expect(fetchBars).not.toHaveBeenCalled();
  expect(fetchQuote).not.toHaveBeenCalled();
});

function currentBars(sign: number) {
  // Deliberately reverse the first-minute result after the opening is saved.
  return bars(sign, Math.floor(now / 60) * 60).map((b) =>
    b.t === slot(now)
      ? { ...b, c: b.o + sign * 200, h: b.o + 210, l: b.o - 210 }
      : b,
  );
}

const extended = (source: Source, until = 180) =>
  backgroundSignal(db, source, "base", now, undefined, until);

it.each(["coinbase", "gate"] as const)(
  "keeps the frozen %s pick through minute changes, ignoring a contrary review",
  async (source) => {
    const first = await sample(source);
    expect(first!.round.source).toBe("live");
    const side = first!.round.picks.base.side;
    vi.mocked(fetchBars).mockImplementation(async () => currentBars(-side));
    vi.mocked(fetchReferenceBars).mockImplementation(async () =>
      currentBars(-side),
    );
    for (const offset of [55, 65, 125, 179]) {
      now = t + offset;
      expect(await sample(source)).toBeNull();
      const late = await extended(source);
      expect(late?.venue).toBe(source);
      expect(late?.round.t).toBe(t);
      expect(late?.round.picks).toEqual(first!.round.picks);
      if (offset >= 65) expect(late?.round.review?.side).toBe(-side);
    }
    now = t + 180;
    expect(await extended(source)).toBeNull();
  },
);

it("cannot manufacture a new live opening in the remaining five seconds or use a backfill", async () => {
  for (const offset of [55, 59, 122]) {
    now = t + offset;
    for (const source of ["auto", "coinbase", "gate"] as const) {
      const report = vi.fn();
      expect(
        await backgroundSignal(db, source, "base", now, report, 180),
      ).toBeNull();
      expect(report.mock.calls[0][0]).toBe("stale");
    }
  }
  expect(fetchReferenceBars).not.toHaveBeenCalled();
  expect(fetchBars).not.toHaveBeenCalled();
  expect(
    await db.prepare("SELECT COUNT(*) AS n FROM pulse_rounds").first(),
  ).toEqual({ n: 0 });
  const { sync } = await import("./worker");
  vi.mocked(fetchBars).mockImplementation(async () => currentBars(1));
  await sync(db, { waitUntil() {} });
  expect(
    await db
      .prepare(
        "SELECT json_extract(body,'$.source') AS source FROM pulse_rounds WHERE t=?",
      )
      .bind(t)
      .first(),
  ).toEqual({ source: "backfill" });
  expect(await extended("coinbase")).toBeNull();
});

it("uses only a previously captured auto fallback and rejects stale data from that venue", async () => {
  const first = await sample("gate");
  now = t + 55;
  expect((await extended("auto"))?.round.picks).toEqual(first!.round.picks);
  expect(
    vi.mocked(fetchReferenceQuote).mock.calls.map(([source]) => source),
  ).toEqual(["gate", "gate"]);
  now = t + 123;
  vi.mocked(fetchReferenceBars).mockImplementation(async () => currentBars(1));
  vi.mocked(fetchReferenceQuote).mockResolvedValueOnce({
    t: now - 21,
    price: 50_000,
  });
  expect(await extended("auto")).toBeNull();
  expect((await extended("auto"))?.venue).toBe("gate");
  expect(fetchQuote).not.toHaveBeenCalled();
});

it("rejects invalid extension times, stale primary quotes and completion at the chosen cutoff", async () => {
  for (const until of [0, 54, 55.5, 181, NaN, Infinity])
    expect(await extended("coinbase", until)).toBeNull();
  expect(fetchQuote).not.toHaveBeenCalled();
  await sample("coinbase");
  now = t + 75;
  vi.mocked(fetchBars).mockImplementation(async () => currentBars(1));
  vi.mocked(fetchQuote).mockResolvedValueOnce({ t: now - 21, price: 50_000 });
  expect(await extended("coinbase")).toBeNull();
  vi.mocked(fetchQuote).mockImplementationOnce(async () => {
    now = t + 76;
    return { t: now, price: 50_000 };
  });
  expect(await extended("coinbase", 76)).toBeNull();
  expect((await extended("coinbase", 77))?.venue).toBe("coinbase");
});

it("publishes extended foreground candle checks without waiting for historical settlement", async () => {
  await sample("coinbase");
  now = t + 307;
  await sample("coinbase");
  const blocked =
    Promise.withResolvers<Awaited<ReturnType<typeof fetchOfficial>>>();
  vi.mocked(fetchOfficial).mockReturnValueOnce(blocked.promise);
  vi.mocked(fetchBars).mockImplementation(async () => currentBars(-1));
  now = t + 365;
  try {
    expect((await extended("coinbase"))?.venue).toBe("coinbase");
    expect(fetchOfficial).toHaveBeenCalledTimes(2);
  } finally {
    blocked.resolve(new Map());
  }
});

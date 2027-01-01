import { describe, expect, it, vi } from "vitest";
import {
  applyStreakDecay,
  execPriorState,
  mergeDualStreak,
  opening,
  preOpenOpening,
  reEvaluateOpeningPick,
  routePreOpenOrder,
  shouldSpotCancel,
} from "../shared/engine";
import {
  checkIntent,
  defaultEvGate,
  defaultPreOpenPlan,
  effectiveFallbackEvGate,
  effectiveFallbackHybrid,
  planOrder,
  resolvePreOpenPlan,
  routePreOpenLiveOrder,
  validPreOpenPlan,
  type OrderIntent,
} from "../shared/live-order";
import type {
  Bar,
  ExecOrderOutcome,
  MarketSnapshot,
  SecBar,
} from "../shared/pulse";
import type { LiveMarket } from "../shared/live-market";
import { createPreOpenFeed } from "./preopen-feed";
import { openGtd } from "./gtd";
import { liveLedger } from "./live-ledger";
import { loadLiveMarket } from "./live-market";
import { openDatabase } from "../scripts/sqlite.mjs";
import { walletTag } from "../client/src/lib/livePlan";

const SLOT = 1798715400; // divisible by 300

function makePrior60(t: number, base = 88000): Bar[] {
  const bars: Bar[] = [];
  let px = base;
  for (let i = 0; i < 60; i++) {
    const bt = t - (61 - i) * 60;
    const step = i % 3 === 0 ? 12 : i % 3 === 1 ? -6 : 9;
    const o = px;
    const c = px + step;
    bars.push({
      t: bt,
      o,
      h: Math.max(o, c) + 8,
      l: Math.min(o, c) - 8,
      c,
      v: 20 + (i % 7),
    });
    px = c;
  }
  return bars;
}

function makeSecBars(
  t: number,
  k: number,
  startPx: number,
  deltaPx: number,
): SecBar[] {
  const out: SecBar[] = [];
  for (let i = 0; i < k; i++) {
    const prev = startPx + (deltaPx * i) / k;
    const cur = startPx + (deltaPx * (i + 1)) / k;
    out.push({
      t: t - 60 + i,
      o: prev,
      h: Math.max(prev, cur) + 1,
      l: Math.min(prev, cur) - 1,
      c: cur,
      v: 1,
    });
  }
  return out;
}

function makeBook(
  t: number,
  now: number,
  upBid: number,
  upAsk: number,
  askSize = 500,
): LiveMarket {
  return {
    t,
    closesAt: t + 300,
    slug: "btc-updown-5m-" + t,
    conditionId: "0x" + "ab".repeat(32),
    version: "v1",
    minSize: 5,
    negRisk: false,
    fee: { rate: 0.05, exponent: 1, takerOnly: true },
    now,
    tick: "0.01",
    up: {
      assetId: "111111111111111",
      timestamp: now,
      bids: [{ price: upBid, size: 500 }],
      asks: [{ price: upAsk, size: askSize }],
    },
    down: {
      assetId: "222222222222222",
      timestamp: now,
      bids: [{ price: Number((1 - upAsk).toFixed(2)), size: 500 }],
      asks: [{ price: Number((1 - upBid).toFixed(2)), size: 500 }],
    },
  };
}

describe("Pulse5 v2.4 Pre-Open Hybrid + ExecGuard (V2.4_ExecGuard)", () => {
  it("computes exact 1s running 60s-TWAP physics, variance factor, and 5-tier official anti-streak", () => {
    const prior60 = makePrior60(SLOT, 88000);
    const startPx = prior60[59].c;
    // Strong bullish 58s ramp (t = -2s) -> clear Up signal
    const secBars = makeSecBars(SLOT, 58, startPx, 85);
    const sig = preOpenOpening(SLOT, prior60, secBars, 0);
    expect(sig).not.toBeNull();
    expect(sig!.version).toBe("2.4.0");
    expect(sig!.dSec).toBe(-2);
    expect(sig!.k).toBe(58);
    // Exact variance factor V(x) = 13/3 + x - x^2 + x^3/3 with x = 2/60
    const x = 2 / 60;
    expect(sig!.varFactor).toBeCloseTo(13 / 3 + x - x * x + x ** 3 / 3, 12);
    expect(sig!.side).toBe(1);
    expect(sig!.pick.side).toBe(1);
    expect(sig!.pick.veto).toBeNull();
    expect(sig!.prob).toBeGreaterThan(0.64);

    // 2-loss cooldown vetoes immediate next slot (slotsSinceMiss === 1 <= 1)
    const cooled = preOpenOpening(SLOT, prior60, secBars, 2, {
      prior: 2,
      lastMissDir: 1,
      lastMissAt: SLOT - 300,
    });
    expect(cooled!.pick.side).toBe(0);
    expect(cooled!.pick.veto).toBe("cooldown_after_2_losses");

    // Rejects lookahead or misaligned timestamps
    expect(preOpenOpening(SLOT + 60, prior60, secBars, 0)).toBeNull();
    expect(preOpenOpening(SLOT, prior60.slice(1), secBars, 0)).toBeNull();
    expect(
      preOpenOpening(
        SLOT,
        prior60,
        secBars.map((b) => ({ ...b, t: b.t + 1 })),
        0,
      ),
    ).toBeNull();
  });

  it("routes Route-3b FOK (<=70c), PostOnly Maker (70-76c, prior<2), streak_no_maker, toxic guards & Route-1a", () => {
    const prior60 = makePrior60(SLOT, 88000);
    // Moderate-strong bullish ramp (~0.68-0.72 spot prob -> aligns cleanly with 66c/73c books!)
    const secBars = makeSecBars(SLOT, 58, prior60[59].c, 32);
    const sig = preOpenOpening(SLOT, prior60, secBars, 0)!;
    expect(sig.pick.side).toBe(1);

    // 1) Cheap ask (66c) -> FOK
    const bookCheap: MarketSnapshot = makeBook(SLOT, SLOT - 2, 0.65, 0.66, 500);
    const fok = routePreOpenOrder(sig, bookCheap, {
      preset: "route3b",
      stakeUsd: 100,
    });
    expect(fok.route).toBe("fok");
    expect(fok.postOnly).toBe(false);
    expect(fok.reason).toBe("ok_preopen_fok");

    // 2) Elevated ask (73c > 70c) & prior=0 -> PostOnly GTD at 71c, cancel t+20s, SpotCancel 2bp
    const bookHigh: MarketSnapshot = makeBook(SLOT, SLOT - 2, 0.72, 0.73, 500);
    const mkr = routePreOpenOrder(sig, bookHigh, {
      preset: "route3b",
      stakeUsd: 100,
    });
    expect(mkr.route).toBe("gtd");
    expect(mkr.postOnly).toBe(true);
    expect(mkr.recommendedLimitPrice).toBe(0.71);
    expect(mkr.recommendedCancelAt).toBe(SLOT + 20);
    expect(mkr.spotCancelAnchor).toBe(sig.spotNow);
    expect(mkr.spotCancelBp).toBe(2.0);

    // 3) Elevated ask with prior=2 (after cooldown passed) -> blocks Maker (streak_no_maker)
    const sigPrior2 = preOpenOpening(
      SLOT,
      prior60,
      makeSecBars(SLOT, 58, prior60[59].c, 42),
      2,
      {
        prior: 2,
        lastMissDir: -1,
        lastMissAt: SLOT - 900,
      },
    )!;
    expect(sigPrior2.pick.side).toBe(1);
    const noMkr = routePreOpenOrder(sigPrior2, bookHigh, {
      preset: "route3b",
      stakeUsd: 100,
    });
    expect(noMkr.route).toBe("skip");
    expect(noMkr.reason).toBe("streak_no_maker");

    // 4) Dual toxic guards block BOTH FOK and Maker
    const bookDisagree: MarketSnapshot = makeBook(
      SLOT,
      SLOT - 2,
      0.51,
      0.53,
      500,
    );
    expect(
      routePreOpenOrder(sig, bookDisagree, { preset: "route3b" }).reason,
    ).toBe("market_disagrees");
    const bookToxicDiv: MarketSnapshot = makeBook(
      SLOT,
      SLOT - 2,
      0.57,
      0.58,
      500,
    );
    expect(
      routePreOpenOrder({ ...sig, prob: 0.75 }, bookToxicDiv, {
        preset: "route3b",
      }).reason,
    ).toBe("toxic_divergence");

    // 5) Shallow depth & notional cap fail-closed cleanly
    expect(
      routePreOpenOrder(sig, bookCheap, {
        preset: "route3b",
        stakeUsd: 200,
        maxNotionalUsd: 150,
      }).reason,
    ).toBe("notional_above_preopen_cap");
    const bookThin: MarketSnapshot = makeBook(SLOT, SLOT - 2, 0.65, 0.66, 20);
    const thinRes = routePreOpenOrder(sig, bookThin, {
      preset: "route3b",
      stakeUsd: 100,
      enableMaker: false,
    });
    expect(thinRes.route).toBe("skip");
    expect(thinRes.reason).toBe("insufficient_depth");

    // 6) Route-1a preset: pure FOK up to 76c, no Maker fallback
    const r1a = routePreOpenOrder(sig, bookHigh, {
      preset: "route1a",
      stakeUsd: 100,
    });
    expect(r1a.route).toBe("fok");
    const book78: MarketSnapshot = makeBook(SLOT, SLOT - 2, 0.77, 0.78, 500);
    expect(
      routePreOpenOrder(sig, book78, { preset: "route1a", stakeUsd: 100 })
        .route,
    ).toBe("skip");

    // 7) SpotCancel helper symmetry & precision
    expect(shouldSpotCancel(1, 100000, 99980, 2.0)).toBe(true); // -2.0bp against Up
    expect(shouldSpotCancel(1, 100000, 99985, 2.0)).toBe(false); // -1.5bp noise
    expect(shouldSpotCancel(1, 100000, 100050, 2.0)).toBe(false); // favorable
    expect(shouldSpotCancel(-1, 100000, 100021, 2.0)).toBe(true); // +2.1bp against Down
  });

  it("enforces clock-drift fail-closed and dual-venue return-divergence breaker while tolerating normal USDT premium", () => {
    let fakeNow = (SLOT - 2) * 1000 + 200;
    const feed = createPreOpenFeed({
      nowMs: () => fakeNow,
      maxClockDriftMs: 100,
      maxCrossReturnDiffBp: 15,
      requireDualFeed: true,
    });

    // Populate 58s Coinbase BTC-USD + Binance BTCUSDT with normal +14bp USDT premium & identical returns
    for (let i = 0; i < 58; i++) {
      const secMs = (SLOT - 60 + i) * 1000 + 100;
      const cbPx = 88000 + i * 1.5;
      const bnPx = cbPx * 1.0014; // +14bp USDT premium
      feed.ingestCoinbase(cbPx, secMs);
      feed.ingestBinance(bnPx, secMs);
    }

    // 1) Before clock sync -> fail-closed
    expect(feed.buildSecBars(SLOT, -2, fakeNow)).toEqual({
      ok: false,
      reason: "clock_drift_unsynced",
    });

    // 2) Drift >= 100ms -> fail-closed
    feed.setClockSample(115, 20, "binance", fakeNow);
    expect(feed.buildSecBars(SLOT, -2, fakeNow)).toEqual({
      ok: false,
      reason: "clock_drift_unsynced",
    });

    // 3) Drift < 100ms & matching dual-venue returns -> passes despite +14bp USDT level basis!
    feed.setClockSample(24, 18, "binance", fakeNow);
    const ok = feed.buildSecBars(SLOT, -2, fakeNow);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.secBars).toHaveLength(58);
      expect(ok.basisBp!).toBeGreaterThan(10);
      expect(ok.crossReturnDiffBp!).toBeLessThan(1);
    }

    // 4) Divergent Binance return (>15bp diff vs Coinbase) -> trips circuit breaker
    feed.ingestBinance(88000 * 1.0014 - 220, (SLOT - 3) * 1000 + 100);
    const tripped = feed.buildSecBars(SLOT, -2, fakeNow);
    expect(tripped).toEqual({
      ok: false,
      reason: "dual_feed_return_divergence",
    });
  });

  it.each([7400, 7600, 9000])(
    "binds FOK to the tick-rounded sweep cap with user limit %i",
    (limit) => {
      const prior = makePrior60(SLOT);
      const signal = preOpenOpening(
        SLOT,
        prior,
        makeSecBars(SLOT, 58, prior[59].c, 32),
        0,
      )!;
      const now = SLOT - 2;
      const book = makeBook(SLOT, now, 0.65, 0.66);
      const plan = defaultPreOpenPlan();
      const decision = routePreOpenLiveOrder(
        signal,
        book,
        now,
        20,
        limit,
        plan,
      ).decision!;
      expect(decision).toMatchObject({
        route: "fok",
        recommendedLimitPrice: 0.74,
      });
      const funds = { cost: 2101, daily: 50000, preOpen: true as const };
      const order: OrderIntent = {
        ...funds,
        limit,
        preOpenPlan: plan,
        t: SLOT,
        venue: "coinbase",
        mode: "base",
        side: 1,
        automated: true,
        requireAI: false,
        account: "b".repeat(64),
        step: 1,
        revision: "",
        stakes: Array(8).fill(2000),
        ...planOrder(book, now, 1, { ...funds, limit: 7400 }, 2000),
      };
      expect(() => checkIntent(order, book, now)).not.toThrow();
      expect(() => checkIntent({ ...order, price: 0.76 }, book, now)).toThrow();
      expect(() => checkIntent({ ...order, limit: 7300 }, book, now)).toThrow();
      expect(() =>
        checkIntent({ ...order, hybrid: true }, book, now),
      ).toThrow();
      expect(() =>
        checkIntent(
          { ...order, preOpenPlan: { ...plan, maxNotionalCents: 1000 } },
          book,
          now,
        ),
      ).toThrow();
      expect(() => checkIntent(order, book, now - 0.001)).toThrow();
      expect(() => checkIntent(order, book, SLOT)).toThrow();
    },
  );

  it("does not count out-of-limit depth when selecting FOK", () => {
    const prior = makePrior60(SLOT);
    const signal = preOpenOpening(
      SLOT,
      prior,
      makeSecBars(SLOT, 58, prior[59].c, 32),
      0,
    )!;
    const book = makeBook(SLOT, SLOT - 2, 0.62, 0.63, 5);
    book.up.asks.push({ price: 0.65, size: 400 });
    const { decision } = routePreOpenLiveOrder(
      signal,
      book,
      SLOT - 2,
      20,
      6300,
      defaultPreOpenPlan(),
    );
    expect(decision?.depthUsd).toBeCloseTo(3.15);
    expect(decision?.route).toBe("gtd");
  });

  it("does not replace missing, replayed, or out-of-order feed timestamps with local time", () => {
    let n = SLOT * 1000 - 2000;
    const sockets: { onmessage?: (event: { data: string }) => void }[] = [];
    class FakeWs {
      onmessage?: (event: { data: string }) => void;
      constructor() {
        sockets.push(this);
      }
      close() {}
    }
    const feed = createPreOpenFeed({
      nowMs: () => n,
      webSocketCtor: FakeWs as unknown as typeof WebSocket,
      fetchImpl: async () => {
        throw Error("offline");
      },
    });
    const callback = vi.fn();
    feed.onSpot(callback);
    const send = (time?: number) =>
      sockets[0].onmessage!({
        data: JSON.stringify({
          type: "ticker",
          product_id: "BTC-USD",
          price: "88000",
          ...(time !== undefined ? { time: new Date(time).toISOString() } : {}),
        }),
      });
    feed.start();
    try {
      send();
      send(n - 60000);
      send(n + 5000);
      expect(feed.latestSpot()).toBeNull();
      send(n - 1000);
      send(n - 2000);
      expect(feed.latestSpot()?.at).toBe(n - 1000);
      expect(callback).toHaveBeenCalledTimes(1);
      n += 1600;
      expect(feed.latestSpot()).toBeNull();
      expect(feed.status().coinbaseAgeMs).toBe(2600);
    } finally {
      feed.stop();
    }
  });

  it("triggers immediate SpotCancel in openGtd on >=2bp adverse Coinbase spot move", async () => {
    vi.useFakeTimers();
    vi.setSystemTime((SLOT - 2) * 1000);
    const db = openDatabase(":memory:");
    try {
      expect(db.configureGtd(true)).toBe(true);
      expect(db.configureHybrid(true)).toBe(true);
      expect(db.configurePreOpen(true)).toBe(true);
      const wallet = "0x1111111111111111111111111111111111111111";
      const account = await walletTag(wallet);
      const prePlan = defaultPreOpenPlan("route3b");
      expect(validPreOpenPlan(prePlan)).toBe(true);
      const book = makeBook(SLOT, SLOT - 2, 0.72, 0.73, 500);
      const stakeCents = 10000;
      const costCents = 10501;
      const plan = planOrder(
        book,
        SLOT - 2,
        1,
        {
          cost: costCents,
          daily: 50000,
          limit: 7100,
          gtd: true,
          preOpen: true,
        },
        stakeCents,
      );
      const intent: OrderIntent = {
        cost: costCents,
        daily: 50000,
        limit: 7600,
        preOpen: true,
        preOpenPlan: prePlan,
        gtd: true,
        postOnly: true,
        gtdUntil: SLOT + 20,
        t: SLOT,
        venue: "coinbase",
        mode: "base",
        side: 1,
        automated: true,
        cycleAfterEight: true,
        requireAI: false,
        account,
        step: 1,
        revision: "",
        stakes: Array(8).fill(stakeCents),
        price: plan.price,
        amount: plan.amount,
        shares: plan.shares,
        assetId: plan.assetId,
        conditionId: plan.conditionId,
        version: plan.version,
        negRisk: plan.negRisk,
      };
      checkIntent(intent, book, SLOT - 2);
      for (const patch of [
        { postOnly: undefined },
        { gtdUntil: undefined },
        { gtdUntil: SLOT + 180 },
        { preOpenPlan: { ...prePlan, enableMaker: false } },
      ]) {
        expect(() =>
          checkIntent({ ...intent, ...patch }, book, SLOT - 2),
        ).toThrow();
      }

      // 1) Reserve at t - 2s succeeds on SQLite with configurePreOpen(true)
      const resPre = await liveLedger(
        db,
        "owner1",
        { ...intent, op: "reserve" },
        SLOT - 2,
        {
          limit: 7600,
          hybrid: true,
          preOpen: prePlan,
          stakes: Array(8).fill(stakeCents),
          daily: 50000,
        },
      );
      expect(resPre.status).toBe(200);
      const { id } = (await resPre.json()) as { id: string };

      // 2) Post-open duplicate reserve for SAME slot t at t + 2s is REJECTED (409)
      const resDup = await liveLedger(
        db,
        "owner1",
        {
          ...intent,
          hybrid: true,
          preOpen: undefined,
          preOpenPlan: undefined,
          postOnly: undefined,
          gtd: undefined,
          gtdUntil: undefined,
          op: "reserve",
        },
        SLOT + 2,
        {
          limit: 7600,
          hybrid: true,
          stakes: Array(8).fill(stakeCents),
          daily: 50000,
        },
      );
      expect(resDup.status).toBe(409);

      // 3) openGtd wires SpotCancel and immediately cancels when spot drops >= 2bp
      const orderId = "0x" + "cd".repeat(32);
      const cancelGtd = vi.fn().mockResolvedValue(undefined);
      const readGtd = vi
        .fn()
        .mockResolvedValueOnce({ state: "live", filled: 0, paid: 0 })
        .mockResolvedValue({ state: "closed", filled: 0, paid: 0 });
      let emitSpot: ((px: number) => void) | undefined;
      let triggered = false;
      const tracker = await openGtd(
        db,
        "owner1",
        account,
        { wallet, readGtd, cancelGtd },
        SLOT,
        () => {},
        { id, candidate: orderId },
        SLOT + 20,
        {
          anchorSpot: 88000,
          thresholdBp: 2.0,
          subscribe: (cb) => {
            emitSpot = cb;
            return () => {
              emitSpot = undefined;
            };
          },
          onTrigger: () => {
            triggered = true;
          },
        },
      );
      tracker.response("submitted", orderId);
      // Favorable move (+5bp) does not cancel
      emitSpot?.(88044);
      expect(triggered).toBe(false);
      // Adverse move (-2.5bp = -22 USD) immediately triggers SpotCancel!
      emitSpot?.(87978);
      expect(triggered).toBe(true);
      await vi.advanceTimersByTimeAsync(100);
      expect(cancelGtd).toHaveBeenCalledWith(orderId);
      tracker.close();
      expect(emitSpot).toBeUndefined();
    } finally {
      db.close();
      vi.useRealTimers();
    }
  });

  it("routePreOpenLiveOrder maps skip reasons cleanly", () => {
    const prior60 = makePrior60(SLOT, 88000);
    const secBars = makeSecBars(SLOT, 58, prior60[59].c, 85);
    const sig = preOpenOpening(SLOT, prior60, secBars, 0)!;
    const book = makeBook(SLOT, SLOT - 2, 0.65, 0.66, 500);
    const plan = defaultPreOpenPlan("route3b");
    const overCap = routePreOpenLiveOrder(sig, book, SLOT - 2, 200, 7600, plan);
    expect(overCap.decision?.route).toBe("skip");
    expect(overCap.reason).toContain("盘前浅深度上限");
  });

  it("loadLiveMarket supports explicit pre-open targetT with fresh pre-open book timestamps", async () => {
    vi.useFakeTimers();
    const nowSec = SLOT - 2;
    vi.setSystemTime(nowSec * 1000);
    const slug = "btc-updown-5m-" + SLOT;
    const cid = "0x" + "ef".repeat(32);
    const upId = "1000000000000001";
    const downId = "2000000000000002";
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes("gamma-api")) {
        return new Response(
          JSON.stringify([
            {
              slug,
              startTime: new Date(SLOT * 1000).toISOString(),
              endDate: new Date((SLOT + 300) * 1000).toISOString(),
              active: true,
              closed: false,
              negRisk: false,
              markets: [
                {
                  slug,
                  eventStartTime: new Date(SLOT * 1000).toISOString(),
                  endDate: new Date((SLOT + 300) * 1000).toISOString(),
                  resolutionSource:
                    "https://data.chain.link/streams/btc-usd-twap-60s-streams",
                  cryptoMarketConfig: {
                    asset: "btc",
                    duration: "5m",
                    twapEnabled: true,
                    twapLookbackSeconds: 60,
                  },
                  active: true,
                  closed: false,
                  enableOrderBook: true,
                  acceptingOrders: true,
                  negRisk: false,
                  conditionId: cid,
                  outcomes: ["Up", "Down"],
                  clobTokenIds: [upId, downId],
                  orderMinSize: 5,
                  feesEnabled: true,
                  feeSchedule: { rate: 0.05, exponent: 1, takerOnly: true },
                },
              ],
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      const id = url.endsWith(upId) ? upId : downId;
      return new Response(
        JSON.stringify({
          asset_id: id,
          market: cid,
          neg_risk: false,
          min_order_size: "5",
          tick_size: "0.01",
          timestamp: String(nowSec * 1000),
          bids: [{ price: id === upId ? "0.68" : "0.30", size: "150" }],
          asks: [{ price: id === upId ? "0.70" : "0.32", size: "150" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    try {
      const m = await loadLiveMarket(nowSec, false, undefined, undefined, SLOT);
      expect(m.t).toBe(SLOT);
      expect(m.up.timestamp).toBe(nowSec);
      expect(m.up.asks[0].price).toBe(0.7);
      // Rejects far-future slot (>15s away)
      await expect(
        loadLiveMarket(nowSec, false, undefined, undefined, SLOT + 300),
      ).rejects.toThrow();
    } finally {
      globalThis.fetch = origFetch;
      vi.useRealTimers();
    }
  });

  it("configurePreOpen upgrades cleanly from both original and late-entry SQLite schemas", () => {
    const db1 = openDatabase(":memory:");
    const db2 = openDatabase(":memory:");
    try {
      expect(db1.configurePreOpen(false)).toBe(false);
      expect(db1.configurePreOpen(true)).toBe(true);
      expect(db1.configurePreOpen(false)).toBe(true);

      expect(db2.configureLateEntry(true)).toBe(true);
      expect(db2.configurePreOpen(false)).toBe(false);
      expect(db2.configurePreOpen(true)).toBe(true);
      expect(db2.configurePreOpen(false)).toBe(true);
    } finally {
      db1.close();
      db2.close();
    }
  });

  it("V2.4 applyStreakDecay steps down prior every 24 idle slots (2h) and prevents 24h starvation", () => {
    const meta = { prior: 4, lastMissDir: 1 as const, lastMissAt: SLOT };
    expect(applyStreakDecay(meta, SLOT + 300, 24)).toEqual(meta);
    expect(applyStreakDecay(meta, SLOT + 23 * 300, 24).prior).toBe(4);
    expect(applyStreakDecay(meta, SLOT + 24 * 300, 24)).toEqual({
      prior: 3,
      lastMissDir: 1,
      lastMissAt: SLOT,
    });
    expect(applyStreakDecay(meta, SLOT + 72 * 300, 24).prior).toBe(1);
    expect(applyStreakDecay(meta, SLOT + 96 * 300, 24)).toEqual({
      prior: 0,
      lastMissDir: 0,
      lastMissAt: null,
    });
    expect(applyStreakDecay(meta, SLOT + 200 * 300, 0).prior).toBe(4);
  });

  it("V2.4 execPriorState tracks real executed orders with causal 2bp tie-guard and ignores aborted/future rows", () => {
    const rows: ExecOrderOutcome[] = [
      { t: SLOT - 900, side: 1, winner: -1, status: "matched" },
      { t: SLOT - 600, side: 1, winner: 1, status: "aborted" },
      { t: SLOT - 600, side: -1, winner: 1, status: "matched" },
      { t: SLOT, side: 1, winner: 1, status: "matched" },
    ];
    const st = execPriorState(rows, SLOT, { decaySlots: 24 });
    expect(st).toEqual({ prior: 2, lastMissDir: -1, lastMissAt: SLOT - 600 });

    const withInFlight: ExecOrderOutcome[] = [
      ...rows,
      { t: SLOT - 300, side: 1, winner: null, status: "matched" },
    ];
    const stTie = execPriorState(withInFlight, SLOT, {
      decaySlots: 24,
      prevEst: {
        t: SLOT - 300,
        side: 1,
        anchor: 88000,
        twapKnown: 88008,
      },
    });
    expect(stTie.prior).toBe(3);
    expect(stTie.lastMissAt).toBe(SLOT - 300);

    const stWin = execPriorState(withInFlight, SLOT, {
      decaySlots: 24,
      prevEst: {
        t: SLOT - 300,
        side: 1,
        anchor: 88000,
        twapKnown: 88044,
      },
    });
    expect(stWin).toEqual({ prior: 0, lastMissDir: 0, lastMissAt: null });

    expect(execPriorState(rows, SLOT + 90000, { decaySlots: 0 })).toEqual({
      prior: 0,
      lastMissDir: 0,
      lastMissAt: null,
    });
  });

  it("V2.4 mergeDualStreak and reEvaluateOpeningPick enforce stricter streak without mutating original Round", () => {
    const spot = { prior: 1, lastMissDir: 1 as const, lastMissAt: SLOT - 600 };
    const exec = { prior: 2, lastMissDir: -1 as const, lastMissAt: SLOT - 300 };
    expect(mergeDualStreak(spot, exec)).toEqual({
      prior: 2,
      lastMissDir: -1,
      lastMissAt: SLOT - 300,
    });

    const prior60 = makePrior60(SLOT, 88000);
    const bar60: Bar = {
      t: SLOT - 60,
      o: prior60[59].c,
      h: prior60[59].c + 32,
      l: prior60[59].c - 2,
      c: prior60[59].c + 30,
      v: 25,
    };
    const snap = opening(
      SLOT,
      [...prior60, bar60],
      { strict: 0, normal: 0, base: 2 },
      { base: { prior: 2, lastMissDir: 1, lastMissAt: SLOT - 300 } },
    )!;
    expect(snap).not.toBeNull();
    expect(snap.picks.base.side).toBe(0);
    expect(snap.picks.base.veto).toBe("cooldown");

    const unlocked = reEvaluateOpeningPick(snap, "base", {
      prior: 0,
      lastMissDir: 0,
      lastMissAt: null,
    });
    expect(unlocked.picks.base.side).toBe(1);
    expect(unlocked.picks.base.prior).toBe(0);
    expect(snap.picks.base.side).toBe(0);
  });

  it("V2.4 effectiveFallbackEvGate & effectiveFallbackHybrid enforce V2.2-T1 FOK-only behind preOpen and stay backward compatible with v2.3 plans", () => {
    const preDefault = defaultPreOpenPlan("route3b");
    expect(preDefault.fallbackMinNetEv).toBe(0);
    expect(preDefault.fallbackHybrid).toBe(false);
    expect(preDefault.streakSource).toBe("exec");
    expect(preDefault.execStreakDecaySlots).toBe(24);
    expect(validPreOpenPlan(preDefault)).toBe(true);

    const legacyV23 = { ...preDefault };
    delete legacyV23.fallbackMinNetEv;
    delete legacyV23.fallbackHybrid;
    delete legacyV23.streakSource;
    delete legacyV23.execStreakDecaySlots;
    expect(validPreOpenPlan(legacyV23)).toBe(true);
    expect(resolvePreOpenPlan(legacyV23).fallbackMinNetEv).toBe(0);
    expect(resolvePreOpenPlan(legacyV23).fallbackHybrid).toBe(false);
    expect(resolvePreOpenPlan(legacyV23).streakSource).toBe("exec");

    expect(
      effectiveFallbackHybrid({ hybrid: true, preOpen: preDefault }),
    ).toBe(false);
    expect(
      effectiveFallbackEvGate({ evGate: defaultEvGate(), preOpen: preDefault })
        ?.minNetEv,
    ).toBe(0);

    expect(effectiveFallbackHybrid({ hybrid: true })).toBe(true);
    expect(effectiveFallbackEvGate({ evGate: defaultEvGate() })?.minNetEv).toBe(
      -50,
    );
    expect(effectiveFallbackEvGate({})).toBeUndefined();
  });

  it("V2.4 liveLedger blocks post-open fb_gtd behind preOpen when fallbackHybrid is false", async () => {
    const db = openDatabase(":memory:");
    try {
      expect(db.configureGtd(true)).toBe(true);
      expect(db.configureHybrid(true)).toBe(true);
      expect(db.configurePreOpen(true)).toBe(true);
      const wallet = "0x2222222222222222222222222222222222222222";
      const account = await walletTag(wallet);
      const prePlan = defaultPreOpenPlan("route3b");
      const book = makeBook(SLOT, SLOT + 3, 0.65, 0.67, 500);
      const stakeCents = 10000;
      const costCents = 10501;
      const plan = planOrder(
        book,
        SLOT + 3,
        1,
        { cost: costCents, daily: 50000, limit: 6500, gtd: true },
        stakeCents,
      );
      const resBlocked = await liveLedger(
        db,
        "owner2",
        {
          op: "reserve",
          cost: costCents,
          daily: 50000,
          limit: 7600,
          hybrid: true,
          gtd: true,
          gtdUntil: SLOT + 48,
          t: SLOT,
          venue: "coinbase",
          mode: "base",
          side: 1,
          automated: true,
          cycleAfterEight: true,
          requireAI: false,
          account,
          step: 1,
          revision: "",
          stakes: Array(8).fill(stakeCents),
          price: plan.price,
          amount: plan.amount,
          shares: plan.shares,
          assetId: plan.assetId,
          conditionId: plan.conditionId,
          version: plan.version,
          negRisk: plan.negRisk,
        },
        SLOT + 3,
        {
          limit: 7600,
          hybrid: true,
          preOpen: prePlan,
          stakes: Array(8).fill(stakeCents),
          daily: 50000,
        },
      );
      expect(resBlocked.status).toBe(409);
    } finally {
      db.close();
    }
  });

  it("V2.4 early20s preset: leadSec in [1,20], time-decaying z/p & -5pp TWAP haircut, and t=-20s ledger/planOrder acceptance", async () => {
    const e20 = defaultPreOpenPlan("early20s");
    expect(e20.preset).toBe("early20s");
    expect(e20.leadSec).toBe(20);
    expect(e20.earlyMinFokEdge).toBe(0);
    expect(e20.postCancelSilent).toBe(true);
    expect(e20.fallbackHybrid).toBe(false);
    expect(e20.streakSource).toBe("exec");
    expect(validPreOpenPlan(e20)).toBe(true);
    expect(validPreOpenPlan({ ...e20, leadSec: 1 })).toBe(true);
    expect(validPreOpenPlan({ ...e20, leadSec: 20 })).toBe(true);
    expect(validPreOpenPlan({ ...e20, leadSec: 21 })).toBe(false);
    expect(validPreOpenPlan({ ...e20, leadSec: 0 })).toBe(false);

    const prior60 = makePrior60(SLOT);
    const startPx = prior60[59].c;
    const modBars20 = makeSecBars(SLOT, 40, startPx, 28);
    const modSig20 = preOpenOpening(SLOT, prior60, modBars20, 0, null, {
      earlyDecay: true,
    })!;
    expect(modSig20.dSec).toBe(-20);
    expect(modSig20.tau).toBe(20);
    expect(modSig20.earlyDecayFrac).toBe(1);
    expect(modSig20.prob).toBeCloseTo(
      Math.max(0.5, modSig20.probRaw! - 0.05),
      12,
    );
    expect(modSig20.pick.side).toBe(0);

    const extBars15 = makeSecBars(SLOT, 45, startPx, 58);
    const extSig15 = preOpenOpening(SLOT, prior60, extBars15, 0, null, {
      earlyDecay: true,
    })!;
    expect(extSig15.dSec).toBe(-15);
    expect(extSig15.pick.side).toBe(1);
    const bookFok = makeBook(SLOT, SLOT - 15, 0.65, 0.66, 500);
    expect(
      routePreOpenOrder(extSig15, bookFok, {
        preset: "early20s",
        stakeUsd: 100,
      }).route,
    ).toBe("fok");
    const bookTight = makeBook(SLOT, SLOT - 15, 0.68, 0.69, 500);
    expect(
      routePreOpenOrder(extSig15, bookTight, {
        preset: "early20s",
        stakeUsd: 100,
      }).route,
    ).toBe("gtd");
    const bookHigh = makeBook(SLOT, SLOT - 15, 0.72, 0.73, 500);
    const decGtd = routePreOpenOrder(extSig15, bookHigh, {
      preset: "early20s",
      stakeUsd: 100,
    });
    expect(decGtd.route).toBe("gtd");
    expect(decGtd.postOnly).toBe(true);
    expect(decGtd.recommendedLimitPrice).toBe(0.71);

    const db = openDatabase(":memory:");
    try {
      expect(db.configureGtd(true)).toBe(true);
      expect(db.configureHybrid(true)).toBe(true);
      expect(db.configurePreOpen(true)).toBe(true);
      const wallet = "0x3333333333333333333333333333333333333333";
      const account = await walletTag(wallet);
      const book20 = makeBook(SLOT, SLOT - 20, 0.72, 0.73, 500);
      const stakeCents = 10000;
      const costCents = 10501;
      const plan = planOrder(
        book20,
        SLOT - 20,
        1,
        { cost: costCents, daily: 50000, limit: 7100, preOpen: true, gtd: true },
        stakeCents,
      );
      const resOk = await liveLedger(
        db,
        "owner20",
        {
          op: "reserve",
          cost: costCents,
          daily: 50000,
          limit: 7600,
          preOpen: true,
          preOpenPlan: e20,
          gtd: true,
          postOnly: true,
          gtdUntil: SLOT + 20,
          t: SLOT,
          venue: "coinbase",
          mode: "base",
          side: 1,
          automated: true,
          cycleAfterEight: true,
          requireAI: false,
          account,
          step: 1,
          revision: "",
          stakes: Array(8).fill(stakeCents),
          price: plan.price,
          amount: plan.amount,
          shares: plan.shares,
          assetId: plan.assetId,
          conditionId: plan.conditionId,
          version: plan.version,
          negRisk: plan.negRisk,
        },
        SLOT - 20,
        {
          limit: 7600,
          hybrid: true,
          preOpen: e20,
          stakes: Array(8).fill(stakeCents),
          daily: 50000,
        },
      );
      expect(resOk.status).toBe(200);
    } finally {
      db.close();
    }
  });
});

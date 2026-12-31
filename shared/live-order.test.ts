import { describe, expect, it } from "vitest";
import type { LiveMarket } from "./live-market";
import { defaultMode, type Direction, type Round } from "./pulse";
import { opening } from "./engine";
import { defaultMinimum, validLateEntry } from "./entry-window";
import {
  autoCost,
  badSizing,
  badStakes,
  checkEvGate,
  checkIntent,
  checkOrderEv,
  DEFAULT_MIN_NET_EV,
  defaultEvGate,
  evGateError,
  gtdSize,
  normalizeEvGate,
  OrderCondition,
  planOrder,
  principalFor,
  routeLiveOrder,
  sameEvGate,
  signalError,
  validEvGate,
  type OrderIntent,
} from "./live-order";

const t = 1_800_000_000;
const now = t + 12;
const stakes = [300, 533, 700, 513, 802, 600, 443, 1200];
const daily = 3000;
const limit = 5299;
function market(at = now): LiveMarket {
  const book = (assetId: string) => ({
    assetId,
    timestamp: at,
    bids: [],
    asks: [
      { price: 0.51, size: 4 },
      { price: 0.52, size: 50 },
    ],
  });
  return {
    t,
    now: at,
    closesAt: t + 300,
    slug: "btc-updown-5m-" + t,
    conditionId: "0x" + "1".repeat(64),
    version: "v2",
    tick: "0.01",
    minSize: 5,
    negRisk: false,
    fee: { rate: 0.05, exponent: 1, takerOnly: true },
    up: book("222"),
    down: book("111"),
  };
}
function automatic(step = 2, side: Direction = 1): OrderIntent {
  const m = market();
  const principal = stakes[step - 1];
  const l = { daily, limit, cost: autoCost(principal, m) };
  return {
    ...l,
    ...planOrder(m, now, side, l, principal),
    t,
    side,
    automated: true,
    requireAI: false,
    mode: "normal",
    venue: "gate",
    account: "a".repeat(64),
    step,
    stakes: [...stakes],
    revision: step === 1 ? "" : "ed332c69-910a-4f82-963a-99b2f8938d01",
  };
}
describe("confirmed late entry on the selected side", () => {
  const window = { min: 5000, until: 180 };
  const principal = stakes[1];
  const ceiling = 6000;
  const settings = {
    limit: ceiling,
    late: window,
    daily,
    cost: autoCost(principal, market()),
  };
  const order: OrderIntent = {
    ...automatic(2, -1),
    ...settings,
    ...planOrder(market(), now, -1, settings, principal),
  };
  function at(elapsed: number, ask: number) {
    const m = market(t + elapsed);
    m.down.asks = [{ price: ask, size: 100 }];
    return m;
  }
  it("uses integer hundredths of a cent and refuses invalid floors or deadlines", () => {
    expect(defaultMinimum(6000)).toBe(5000);
    expect(defaultMinimum(6050)).toBe(5050);
    expect(defaultMinimum(999)).toBe(1);
    expect(validLateEntry({ min: 6000, until: 56 }, 6000)).toBe(true);
    for (const late of [
      null,
      {},
      [],
      { min: 0, until: 180 },
      { min: 6001, until: 180 },
      { min: 5000.1, until: 180 },
      { min: 5000, until: 55 },
      { min: 5000, until: 181 },
      { min: 5000, until: 110.1 },
    ]) {
      expect(validLateEntry(late, 6000)).toBe(false);
      expect(() =>
        checkIntent({ ...order, late } as OrderIntent, market(), now),
      ).toThrow();
    }
  });
  it.each([
    [54.99, 0.49],
    [55, 0.5],
    [125, 0.6],
    [179.999, 0.54],
  ])("allows second %f and ask %f", (elapsed, ask) => {
    expect(() =>
      checkIntent(order, at(elapsed, ask), t + elapsed),
    ).not.toThrow();
  });
  it("enforces the floor when either clock passes +55 and stops at either deadline", () => {
    for (const [a, b] of [
      [54.9, 55],
      [55, 54.9],
      [170, 170],
    ]) {
      expect(() => checkIntent(order, at(a, 0.4999), t + b)).toThrow(/下限/);
      expect(() => checkIntent(order, at(a, 0.6001), t + b)).toThrow(/上限/);
    }
    for (const [a, b] of [
      [179, 180],
      [180, 179],
      [180, 180],
    ]) {
      expect(() => checkIntent(order, at(a, 0.51), t + b)).toThrow(/时间/);
    }
    const shorter = { ...order, late: { min: 5300, until: 120 } };
    expect(() => checkIntent(shorter, at(95, 0.52), t + 95)).toThrow(/下限/);
    expect(() => checkIntent(shorter, at(119, 0.53), t + 119)).not.toThrow();
    expect(() => checkIntent(shorter, at(120, 0.53), t + 120)).toThrow(/时间/);
    expect(() =>
      checkIntent({ ...order, late: undefined }, at(55, 0.55), t + 55),
    ).toThrow();
    expect(() =>
      checkIntent({ ...order, automated: false }, at(55, 0.55), t + 55),
    ).toThrow();
  });
});

describe("eight principal amounts", () => {
  it("accepts independent, nonmonotone whole-cent amounts", () => {
    expect(badStakes(stakes, daily)).toBe("");
    expect(badStakes(Array(8).fill(100), 100)).toBe("");
    expect(badStakes(Array(8).fill(1e9), 1e9)).toBe("");
  });
  it("refuses invalid vector lengths, holes, non-integers and excesses", () => {
    for (const x of [
      undefined,
      null,
      "100",
      {},
      Array(8),
      stakes.slice(1),
      [...stakes, 100],
      ...[0, 99, -1, 1.1, NaN, Infinity, 3001, "100", true].map((n) => [
        ...stakes.slice(1),
        n,
      ]),
    ]) {
      expect(badStakes(x, daily)).toBeTruthy();
    }
    for (const d of [0, NaN, 100.01, 1e9 + 1])
      expect(badStakes(stakes, d)).toBeTruthy();
  });
  it("reserves the principal plus a rounded-up fee and one extra cent", () => {
    expect(autoCost(300, market())).toBe(316);
    expect(autoCost(533, market())).toBe(561);
    const m = market();
    m.fee!.rate = 0;
    expect(autoCost(100, m)).toBe(101);
    for (const n of [99, 100.25, NaN, Infinity, 1e9 + 1])
      expect(() => autoCost(n, m)).toThrow();
    for (const fee of [
      null,
      { ...m.fee!, exponent: 2 },
      { ...m.fee!, rate: NaN },
      { ...m.fee!, rate: -1 },
    ]) {
      expect(() => autoCost(200, { ...m, fee })).toThrow(/费率/);
    }
  });
  it("keeps every exact principal even when fees or tick rounding would change a manual spend", () => {
    for (let n = 1; n <= 8; n++) {
      const i = automatic(n, n % 2 ? -1 : 1);
      expect(i.amount).toBe(stakes[n - 1] / 100);
      expect(i.price).toBe(0.52);
      expect(i.assetId).toBe(n % 2 ? "111" : "222");
      expect(i.shares).toBeLessThanOrEqual(i.amount / i.price + 1e-8);
      expect(() => checkIntent(i, market(), now)).not.toThrow();
    }
  });
  it("never shrinks principal to fit the daily cap, price cap or available depth", () => {
    const i = automatic();
    expect(() =>
      planOrder(market(), now, 1, { ...i, daily: i.cost - 1 }, 533),
    ).toThrow(/每日/);
    expect(() =>
      planOrder(market(), now, 1, { ...i, cost: i.cost + 1 }, 533),
    ).toThrow(/本金/);
    expect(() =>
      planOrder(market(), now, 1, { ...i, limit: 5099 }, 533),
    ).toThrow(/上限/);
    expect(() =>
      planOrder(market(), now, 1, { ...i, limit: 5199 }, 533),
    ).toThrow(/深度/);
    expect(() =>
      planOrder(market(), now, 1, { ...i, cost: autoCost(100, market()) }, 100),
    ).toThrow(/最小份数/);
  });
  it("validates every automation field and recomputes current fees, side, ID and price", () => {
    const i = automatic();
    for (const patch of [
      { requireAI: true },
      { requireAI: undefined },
      { automated: false },
      { automated: 1 },
      { step: 1 },
      { step: undefined },
      { step: 0 },
      { step: 1.2 },
      { step: 9 },
      { revision: undefined },
      { revision: "nonsense" },
      { revision: 2 },
      { account: undefined },
      { account: "A".repeat(64) },
      { account: "1".repeat(63) },
      { stakes: undefined },
      { stakes: [300] },
      { stakes: [99, ...stakes.slice(1)] },
      { stakes: [300, 534, ...stakes.slice(2)] },
      { amount: 5.34 },
      { cost: i.cost + 1 },
      { cost: i.cost - 1 },
      { side: 0 },
      { side: -1 },
      { price: 0.53 },
      { shares: i.shares + 0.01 },
      { assetId: "111" },
      { version: "v1" },
    ])
      expect(() =>
        checkIntent({ ...i, ...patch } as OrderIntent, market(), now),
      ).toThrow();
    const m = market();
    m.fee!.rate = 0.08;
    expect(() => checkIntent(i, m, now)).toThrow(/手续费/);
  });
  it("rejects stale snapshots or either clock outside the live entry window", () => {
    const i = automatic();
    for (const [a, b] of [
      [2, 2],
      [54.999, 54.999],
      [12, 17],
    ])
      expect(() => checkIntent(i, market(t + a), t + b)).not.toThrow();
    for (const [a, b] of [
      [1.99, 2],
      [2, 1.99],
      [54, 55],
      [55, 54],
      [12, 17.01],
      [14.01, 12],
      [300, 300],
    ])
      expect(() => checkIntent(i, market(t + a), t + b)).toThrow();
    const stale = market();
    stale.down.timestamp = now - 5.01;
    expect(() => checkIntent(i, stale, now)).toThrow(/5 秒/);
  });
  it("retains manual fee-inclusive budget semantics and optional review", () => {
    const l = { cost: 500, daily, limit };
    const plan = planOrder(market(), now, 1, l);
    expect(plan.amount).toBe(4.75);
    for (const requireAI of [false, true]) {
      const order: OrderIntent = {
        t,
        ...l,
        ...plan,
        side: 1,
        venue: "gate",
        mode: "strict",
        automated: false,
        requireAI,
      };
      expect(() => checkIntent(order, market(), now)).not.toThrow();
    }
  });
});
it("optional AI never overrides strategy, time or provenance", () => {
  const base = {
    t,
    source: "live",
    picks: { normal: { side: -1 } },
    ai: null,
  } as unknown as Round;
  const error = (r: Round, required = false, when = now) =>
    signalError(r, "normal", when, required);
  expect(error(base)).toBe("");
  expect(error(base, true)).toBeTruthy();
  for (const status of [
    "pending",
    "support",
    "conflict",
    "highRisk",
    "uncertain",
    "timeout",
    "error",
  ] as const) {
    const round = {
      ...base,
      ai: { status, confidence: null, latency: 1, at: now },
    };
    expect(error(round)).toBe("");
    expect(Boolean(error(round, true))).toBe(status !== "support");
  }
  expect(error({ ...base, source: "backfill" })).toBeTruthy();
  expect(error({ ...base, t: t - 300 })).toBeTruthy();
  expect(error(base, false, t + 55)).toBeTruthy();
  expect(
    error({
      ...base,
      picks: { ...base.picks, normal: { side: 0, need: 0, prior: 0 } },
    }),
  ).toBeTruthy();
});

describe("fixed GTD share ladder", () => {
  const ladder = {
    gtd: true as const,
    stakes: [],
    shareSteps: [500, 1001, 625, 890, 940, 700, 875, 1300],
    limit: 5301,
  };
  it("uses each exact target while reserving whole USD cents from the configured cap", () => {
    const m = market();
    m.up.asks = [];
    expect(badSizing(ladder, daily)).toBe("");
    expect(principalFor(ladder, 2)).toBe(531);
    for (const [index, units] of ladder.shareSteps.entries()) {
      const step = index + 1;
      const principal = principalFor(ladder, step);
      const l = { ...ladder, daily, cost: autoCost(principal, m) };
      const next = planOrder(m, now, 1, l, principal, units);
      expect(next).toMatchObject({
        shares: units / 100,
        price: 0.53,
        amount: (units * 5300) / 1e6,
      });
      expect(() =>
        checkIntent({ ...automatic(step), ...l, ...next }, m, now),
      ).not.toThrow();
    }
    // A cheaper effective price must not turn a USD buffer into more shares.
    m.tick = "0.1";
    expect(gtdSize(m, ladder.limit, 531, 1001)).toEqual({
      price: 0.5,
      shares: 10.01,
    });
    m.tick = "0.0001";
    const l = { ...ladder, daily, cost: autoCost(531, m) };
    expect(planOrder(m, now, 1, l, 531, 1001).amount).toBe(5.306301);
  });
  it("rejects invalid share ladders, mixed units, undersized orders and budget overflow", () => {
    for (const shareSteps of [
      null,
      [],
      [1000],
      Array(8),
      Array(8).fill(100.1),
      ...[0, NaN, -5, 188, 9999999999, "500"].map((n) => [
        ...ladder.shareSteps.slice(0, 7),
        n,
      ]),
    ]) {
      expect(
        badSizing({ ...ladder, shareSteps: shareSteps as number[] }, daily),
      ).toBeTruthy();
    }
    expect(badSizing({ ...ladder, stakes }, daily)).toBeTruthy();
    expect(badSizing({ ...ladder, gtd: undefined }, daily)).toBeTruthy();
    expect(badSizing(ladder, 689)).toBeTruthy();
    expect(badSizing(ladder, 690)).toBe("");
    expect(() => gtdSize(market(), 6000, 300, 499)).toThrow(/最低/);
    expect(() => gtdSize(market(), 1999, 100, 500)).toThrow(/1 美元/);
    expect(() => gtdSize(market(), 6000, 302, 500)).toThrow();
  });
  it("refuses changes to the terms after preview even when cents round to the same reserve", () => {
    const m = market();
    const l = { ...ladder, daily, cost: autoCost(531, m) };
    const i = { ...automatic(), ...l, ...planOrder(m, now, 1, l, 531, 1001) };
    expect(i.amount).toBe(5.3053);
    for (const patch of [
      { shareSteps: Array(8).fill(1000) },
      { stakes },
      { shareSteps: undefined },
      { gtd: undefined },
      { late: { min: 5000, until: 180 } },
      { automated: false },
      { amount: 5.31 },
      { shares: 10 },
      { cost: l.cost - 1 },
      { price: 0.5301 },
    ])
      expect(() => checkIntent({ ...i, ...patch }, m, now)).toThrow();
    const manual = {
      ...automatic(),
      automated: false,
      account: undefined,
      revision: undefined,
      step: undefined,
      stakes: undefined,
      shareSteps: ladder.shareSteps,
    };
    expect(() => checkIntent(manual, m, now)).toThrow(/模式/);
    expect(() =>
      planOrder(m, now, 1, { ...l, gtd: undefined }, 531, 1001),
    ).toThrow(/限价挂单/);
    expect(() => checkIntent(i, { ...m, tick: "0.0001" }, now)).toThrow();
    expect(() => checkIntent(i, { ...m, minSize: 10.02 }, now)).toThrow();
    expect(() =>
      checkIntent(i, { ...m, fee: { ...m.fee!, rate: 0.1 } }, now),
    ).toThrow();
  });
});

describe("GTD buy limit and slot guards", () => {
  it.each([2, 54])(
    "can rest with no asks and below the cap at +%i",
    (elapsed) => {
      const m = market(t + elapsed);
      m.down.asks = [];
      const l = {
        limit: 6099,
        daily,
        cost: autoCost(500, m),
        gtd: true as const,
      };
      const plan = planOrder(m, t + elapsed, -1, l, 500);
      expect(plan).toMatchObject({
        price: 0.6,
        amount: 5,
        assetId: "111",
        shares: 8.33,
      });
      const order: OrderIntent = {
        ...automatic(1, -1),
        ...l,
        ...plan,
        stakes: [500, ...stakes.slice(1)],
      };
      m.down.asks = [{ price: 0.22, size: 0.01 }];
      expect(() => checkIntent(order, m, t + elapsed)).not.toThrow();
      expect(() =>
        checkIntent({ ...order, shares: 8.34 }, m, t + elapsed),
      ).toThrow();
      expect(() =>
        checkIntent({ ...order, automated: false }, m, t + elapsed),
      ).toThrow();
      expect(() =>
        checkIntent(
          { ...order, late: { min: 5000, until: 180 } },
          m,
          t + elapsed,
        ),
      ).toThrow();
      expect(() =>
        planOrder(m, t + elapsed, -1, { ...l, gtd: undefined }, 500),
      ).toThrow();
      m.minSize = 8.34;
      expect(() => planOrder(m, t + elapsed, -1, l, 500)).toThrow(/最低/);
    },
  );
  it.each([1, 55, 60, 179])(
    "fails at +%i even when the price is eligible",
    (elapsed) => {
      const m = market(t + elapsed);
      expect(() =>
        planOrder(
          m,
          t + elapsed,
          1,
          { limit: 6000, daily, cost: autoCost(500, m), gtd: true },
          500,
        ),
      ).toThrow();
    },
  );
});

describe("v2.2 default base mode & EV-Gate orderbook filter", () => {
  function v2Round(probOverride?: number): Round {
    const bars = Array.from({ length: 61 }, (_, i) => {
      const o = 50_000 + (i % 7);
      if (i === 60) {
        return { t: t - 60, o, h: o + 10, l: o - 2, c: o + 10, v: 1 };
      }
      return {
        t: t - (61 - i) * 60,
        o,
        h: o + 2,
        l: o - 1,
        c: o + 1,
        v: 1,
      };
    });
    const snap = opening(t, bars)!;
    return {
      ...snap,
      ...(probOverride !== undefined
        ? { prob: probOverride, score: probOverride }
        : {}),
      open: 50_010,
      review: null,
      proxy: null,
      end: null,
      official: null,
      ai: null,
      source: "live",
    };
  }

  it("defaults to base+ mode and enabled Bayes45 (-0.5¢) Adverse-Selection Guarded EV-Gate", () => {
    expect(defaultMode).toBe("base");
    expect(DEFAULT_MIN_NET_EV).toBe(-50);
    expect(defaultEvGate()).toEqual({
      enabled: true,
      minNetEv: -50,
      minMarketProb: 5400,
      maxDivergence: 1200,
      bayesianMktWeight: 4500,
      makerOffset: 200,
      makerTtlSec: 45,
      minMakerEv: 0,
    });
    expect(validEvGate({ enabled: true, minNetEv: -50 })).toBe(true);
    expect(validEvGate({ enabled: true, minNetEv: -500 })).toBe(true);
    expect(
      validEvGate({
        enabled: true,
        minNetEv: 200,
        minMarketProb: 5400,
        maxDivergence: 1200,
        bayesianMktWeight: 4500,
        makerOffset: 200,
        makerTtlSec: 45,
        minMakerEv: 0,
      }),
    ).toBe(true);
    expect(validEvGate({ enabled: false, minNetEv: 0 })).toBe(true);
    expect(validEvGate({ enabled: true, minNetEv: 2500 })).toBe(true);
    expect(
      sameEvGate(
        { enabled: true, minNetEv: -50 },
        {
          enabled: true,
          minNetEv: -50,
          minMarketProb: 5400,
          maxDivergence: 1200,
          bayesianMktWeight: 4500,
          makerOffset: 200,
          makerTtlSec: 45,
          minMakerEv: 0,
        },
      ),
    ).toBe(true);
    expect(
      sameEvGate(
        { enabled: true, minNetEv: 200, minMarketProb: 5000 },
        { enabled: true, minNetEv: 200, minMarketProb: 5400 },
      ),
    ).toBe(false);
    expect(normalizeEvGate({ enabled: true, minNetEv: 200 })).toEqual({
      enabled: true,
      minNetEv: 200,
    });
    for (const bad of [
      null,
      undefined,
      [],
      {},
      { enabled: "true", minNetEv: 200 },
      { enabled: true, minNetEv: -501 },
      { enabled: true, minNetEv: 2501 },
      { enabled: true, minNetEv: 1.5 },
      { enabled: true, minNetEv: NaN },
      { enabled: true, minNetEv: 200, minMarketProb: -1 },
      { enabled: true, minNetEv: 200, minMarketProb: 9600 },
      { enabled: true, minNetEv: 200, maxDivergence: 50 },
      { enabled: true, minNetEv: 200, maxDivergence: 10001 },
      { enabled: true, minNetEv: 0, bayesianMktWeight: -1 },
      { enabled: true, minNetEv: 0, bayesianMktWeight: 10001 },
      { enabled: true, minNetEv: 0, makerOffset: 50 },
      { enabled: true, minNetEv: 0, makerTtlSec: 5 },
      { enabled: true, minNetEv: 0, makerTtlSec: 181 },
    ]) {
      expect(validEvGate(bad)).toBe(false);
    }
  });

  it("keeps a frozen 2.0.0 spot floor and never treats a missing hybrid opening as legacy", () => {
    const current = v2Round(0.64);
    const frozen = { ...current, version: "2.0.0" as const };
    const m = market();
    m.up.bids = [{ price: 0.61, size: 100 }];
    m.up.asks = [{ price: 0.62, size: 100 }];
    expect(() => checkEvGate(frozen, "base", m, now, 5, 7000)).toThrow(
      OrderCondition,
    );
    expect(checkEvGate(current, "base", m, now, 5, 7000)?.allowed).toBe(true);
    const fok = {
      ...automatic(1),
      hybrid: true as const,
      mode: "base" as const,
      limit: 7000,
    };
    for (const missing of [null, undefined, { ...current, prob: undefined }]) {
      expect(() => checkOrderEv(missing, fok, m, now)).toThrow(/校准/);
      expect(() =>
        checkOrderEv(
          missing,
          { ...fok, evGate: { enabled: false, minNetEv: 0 } },
          m,
          now,
        ),
      ).toThrow(/校准/);
    }
  });

  it("passes Bayes45 post-fee EV, blocks adverse-selection traps (market_disagrees <54¢ / toxic_divergence >12¢), and rejects overpriced/shallow books", () => {
    const round = v2Round(0.65);
    const m = market();
    m.up.bids = [{ price: 0.56, size: 100 }];
    m.up.asks = [
      { price: 0.57, size: 4 },
      { price: 0.58, size: 50 },
    ];
    // Bayes45 posterior ~ 0.6126 vs VWAP ~ 0.578 + fee 0.0122 => edge ~ +2.27¢ >= -0.5¢
    const pass = checkEvGate(round, "base", m, now, 10, 7000);
    expect(pass?.allowed).toBe(true);
    expect(pass?.netEdgeTaker).toBeGreaterThan(0.02);
    expect(pass?.posteriorProb).toBeLessThan(0.65);
    expect(pass?.posteriorProb).toBeGreaterThan(0.565);

    // Pure spot mode (bayesianMktWeight=0) recovers full >5¢ raw spot edge
    const pureSpot = checkEvGate(round, "base", m, now, 10, 7000, {
      evGate: { enabled: true, minNetEv: 200, bayesianMktWeight: 0 },
    });
    expect(pureSpot?.allowed).toBe(true);
    expect(pureSpot?.netEdgeTaker).toBeGreaterThan(0.05);

    // Market flipped below 54¢ -> rejected as retryable market_disagrees (blocks toxic reversal!)
    const flipped = market();
    flipped.up.bids = [{ price: 0.51, size: 100 }];
    flipped.up.asks = [{ price: 0.53, size: 100 }];
    expect(() => checkEvGate(round, "base", flipped, now, 10, 7000)).toThrow(
      OrderCondition,
    );
    const flipDiag = evGateError(round, "base", flipped, now, 10, 7000);
    expect(flipDiag.retryable).toBe(true);
    expect(flipDiag.evaluation?.reason).toBe("market_disagrees");
    expect(flipDiag.reason).toContain("逆向选择下限");

    // Market >= 54¢ but model-vs-market divergence > 12¢ -> rejected as retryable toxic_divergence!
    const highProbRound = v2Round(0.74);
    expect(() => checkEvGate(highProbRound, "base", m, now, 10, 7000)).toThrow(
      OrderCondition,
    );
    const divDiag = evGateError(highProbRound, "base", m, now, 10, 7000);
    expect(divDiag.retryable).toBe(true);
    expect(divDiag.evaluation?.reason).toBe("toxic_divergence");
    expect(divDiag.reason).toContain("逆向选择上限");

    // Ask at 0.65 + fee 0.0114 = 0.6614 vs Bayes45(0.65, 0.645)=0.6478 => edge -1.36¢ < -0.50¢ => retryable OrderCondition
    const overpriced = market();
    overpriced.up.bids = [{ price: 0.64, size: 100 }];
    overpriced.up.asks = [{ price: 0.65, size: 100 }];
    expect(() => checkEvGate(round, "base", overpriced, now, 10, 7000)).toThrow(
      OrderCondition,
    );
    const diag = evGateError(round, "base", overpriced, now, 10, 7000);
    expect(diag.retryable).toBe(true);
    expect(diag.reason).toContain("EV-Gate");
    expect(diag.evaluation?.reason).toBe("insufficient_ev");

    // Shallow depth cannot cover $100 stake inside limit
    const shallow = market();
    shallow.up.bids = [{ price: 0.56, size: 100 }];
    shallow.up.asks = [{ price: 0.57, size: 20 }]; // $11.40 depth
    expect(() => checkEvGate(round, "base", shallow, now, 100, 7000)).toThrow(
      OrderCondition,
    );

    // Explicit opt-out bypasses EV-Gate; custom 15¢ threshold rejects even 0.57 ask
    expect(
      checkEvGate(round, "base", overpriced, now, 10, 7000, {
        evGate: { enabled: false, minNetEv: 0 },
      }),
    ).toBeNull();
    expect(() =>
      checkEvGate(round, "base", m, now, 10, 7000, {
        evGate: { enabled: true, minNetEv: 1500 },
      }),
    ).toThrow(OrderCondition);
  });

  it("weights fees by the shares taken from each ask, including partial fills", () => {
    const m = market();
    m.up.asks = [
      { price: 0.4, size: 5 },
      { price: 0.6, size: 30 },
    ];
    // $5 buys 5 shares from each level. Each costs 1.2¢ in fees.
    const ev = checkEvGate(v2Round(0.65), "base", m, now, 5, 7000, {
      evGate: {
        enabled: true,
        minNetEv: 200,
        minMarketProb: 0,
        maxDivergence: 10000,
        bayesianMktWeight: 0,
      },
    });
    expect(ev?.vwapAsk).toBeCloseTo(0.5, 12);
    expect(ev?.takerFeePerShare).toBeCloseTo(0.012, 12);
    expect(ev?.netEdgeTaker).toBeCloseTo(0.138, 12);
  });

  it("requires known fee terms and a valid quote time on both order paths", () => {
    const round = v2Round(0.65);
    for (const gtd of [false, true]) {
      const m = market();
      const run = () => checkEvGate(round, "base", m, now, 5, 5500, { gtd });
      Object.assign(m, { fee: undefined });
      expect(run).toThrow(/费率/);
      m.fee = market().fee;
      m.up.timestamp = NaN;
      expect(run).toThrow(/5 秒/);
    }
  });

  it("enforces GTD resting limit EV bound even with empty asks and fails closed on stale/bad data", () => {
    const round = v2Round(0.65);
    const empty = market();
    empty.up.asks = [];
    // Limit 58¢ + fee 1.218¢ = 59.22¢ => edge +5.78¢ >= -0.5¢ => allowed
    const ok = checkEvGate(round, "base", empty, now, 10, 5800, { gtd: true });
    expect(ok?.allowed).toBe(true);
    // Limit 65¢ + fee 1.1375¢ = 66.14¢ => edge -1.14¢ < -0.5¢ => rejected
    expect(() =>
      checkEvGate(round, "base", empty, now, 10, 6500, { gtd: true }),
    ).toThrow(OrderCondition);

    // Stale book, unknown fee, and corrupted v2 prob fail closed (non-retryable Error)
    const stale = market();
    stale.up.timestamp = now - 6;
    expect(() => checkEvGate(round, "base", stale, now, 10, 7000)).toThrow(
      /5 秒/,
    );
    const noFee = { ...market(), fee: null };
    expect(() => checkEvGate(round, "base", noFee, now, 10, 7000)).toThrow(
      /费率/,
    );
    const badProb = { ...round, prob: NaN };
    expect(() => checkEvGate(badProb, "base", market(), now, 10, 7000)).toThrow(
      /校准胜率/,
    );

    // Legacy pre-v2 round without prob/version stays compatible only when evGate is omitted
    const legacy = {
      t,
      source: "live",
      picks: { base: { side: 1, prior: 0, need: 0.23 } },
    } as unknown as Round;
    expect(checkEvGate(legacy, "base", market(), now, 10, 7000)).toBeNull();
    expect(() =>
      checkEvGate(legacy, "base", market(), now, 10, 7000, {
        evGate: { enabled: true, minNetEv: 200 },
      }),
    ).toThrow(/校准胜率/);
  });

  it("routes Hybrid FOK / passive short-TTL GTD Maker orders and validates hybrid checkIntent", () => {
    const round = v2Round(0.74);
    const makerBook = market();
    makerBook.up.bids = [{ price: 0.72, size: 100 }];
    makerBook.up.asks = [{ price: 0.74, size: 100 }];
    // Bayes45(0.75, 0.73) = 0.7411, ask 0.74 + fee 0.0096 = 0.7496 => FOK edge -0.85¢ < -0.5¢
    // Passive GTD Maker at 0.72 (0% fee, post-haircut prob ~0.7215) => Maker edge +0.15¢ >= 0¢ -> routes to GTD!
    const strongRound = v2Round(0.75);
    const routed = routeLiveOrder(
      strongRound,
      "base",
      makerBook,
      now,
      10,
      7600,
    );
    expect(routed.reason).toBe("");
    expect(routed.decision?.route).toBe("gtd");
    expect(routed.decision?.recommendedLimitPrice).toBe(0.72);
    expect(routed.decision?.recommendedTtlSec).toBe(45);

    // checkIntent accepts hybrid passive GTD limit (0.72) strictly under user cap (0.76) with valid gtdUntil
    const plan = planOrder(
      makerBook,
      now,
      1,
      { cost: autoCost(1000, makerBook), daily: 5000, limit: 7200, gtd: true },
      1000,
    );
    const hybridIntent: OrderIntent = {
      t,
      venue: "coinbase",
      mode: "base",
      side: 1,
      automated: true,
      requireAI: false,
      account: "a".repeat(64),
      step: 1,
      revision: "",
      stakes: Array(8).fill(1000),
      cycleAfterEight: true,
      cost: autoCost(1000, makerBook),
      daily: 5000,
      limit: 7600,
      hybrid: true,
      gtd: true,
      gtdUntil: now + 45,
      price: plan.price,
      shares: plan.shares,
      amount: plan.amount,
      assetId: plan.assetId,
      conditionId: plan.conditionId,
      version: plan.version,
      negRisk: plan.negRisk,
    };
    expect(() => checkIntent(hybridIntent, makerBook, now)).not.toThrow();
    expect(() =>
      checkOrderEv(strongRound, hybridIntent, makerBook, now),
    ).not.toThrow();
    for (const gtdUntil of [undefined, now, now + 46, now + 3.5]) {
      expect(() =>
        checkIntent({ ...hybridIntent, gtdUntil }, makerBook, now),
      ).toThrow(/有效期/);
    }
    expect(() =>
      checkIntent({ ...hybridIntent, hybrid: undefined }, makerBook, now),
    ).toThrow(/有效期/);
    expect(() =>
      checkIntent({ ...hybridIntent, gtd: undefined }, makerBook, now),
    ).toThrow(/有效期/);
    expect(() =>
      checkOrderEv(strongRound, hybridIntent, makerBook, now + 45),
    ).toThrow(/撤单时间/);
    // Still passive at 72¢, but a new recommended cap at 71¢ must not
    // validate the original 72¢ order. A crossed ask is unsafe as well.
    const cheaper = structuredClone(makerBook);
    cheaper.up.asks[0].price = 0.73;
    expect(
      routeLiveOrder(strongRound, "base", cheaper, now, 10, 7600, {
        routerMode: "gtd",
      }).decision?.recommendedLimitPrice,
    ).toBe(0.71);
    expect(() => checkOrderEv(strongRound, hybridIntent, cheaper, now)).toThrow(
      OrderCondition,
    );
    cheaper.up.asks[0].price = 0.72;
    expect(() =>
      checkOrderEv(strongRound, hybridIntent, cheaper, now),
    ).toThrow();
    expect(() =>
      checkOrderEv(
        strongRound,
        hybridIntent,
        { ...makerBook, now: now - 6 },
        now,
      ),
    ).toThrow(/5 秒/);
    expect(() =>
      checkOrderEv(strongRound, hybridIntent, { ...makerBook, fee: null }, now),
    ).toThrow(/费率/);
    expect(() =>
      checkOrderEv({ ...strongRound, prob: NaN }, hybridIntent, makerBook, now),
    ).toThrow(/校准/);
    // Invalid gtdUntil or price above cap is rejected
    expect(() =>
      checkIntent({ ...hybridIntent, gtdUntil: t + 10 }, makerBook, now),
    ).toThrow(/有效期/);
    expect(() =>
      checkIntent({ ...hybridIntent, limit: 7000 }, makerBook, now),
    ).toThrow(/高于最高买价/);

    // Toxic flipped book (<54¢) blocks BOTH FOK and GTD channels
    const flipped = market();
    flipped.up.bids = [{ price: 0.49, size: 100 }];
    flipped.up.asks = [{ price: 0.51, size: 100 }];
    const blocked = routeLiveOrder(round, "base", flipped, now, 10, 7600);
    expect(blocked.decision?.route).toBe("skip");
    expect(blocked.decision?.reason).toBe("market_disagrees");
    expect(blocked.retryable).toBe(true);
  });
});

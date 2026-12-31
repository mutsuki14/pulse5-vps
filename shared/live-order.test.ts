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
  DEFAULT_MIN_NET_EV,
  defaultEvGate,
  evGateError,
  gtdSize,
  OrderCondition,
  planOrder,
  principalFor,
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

describe("v2.0 default base mode & EV-Gate orderbook filter", () => {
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

  it("defaults to base mode and enabled 2¢ (200 bps) EV-Gate", () => {
    expect(defaultMode).toBe("base");
    expect(DEFAULT_MIN_NET_EV).toBe(200);
    expect(defaultEvGate()).toEqual({ enabled: true, minNetEv: 200 });
    expect(validEvGate({ enabled: true, minNetEv: 200 })).toBe(true);
    expect(validEvGate({ enabled: false, minNetEv: 0 })).toBe(true);
    expect(validEvGate({ enabled: true, minNetEv: 2500 })).toBe(true);
    for (const bad of [
      null,
      undefined,
      [],
      {},
      { enabled: "true", minNetEv: 200 },
      { enabled: true, minNetEv: -1 },
      { enabled: true, minNetEv: 2501 },
      { enabled: true, minNetEv: 1.5 },
      { enabled: true, minNetEv: NaN },
    ]) {
      expect(validEvGate(bad)).toBe(false);
    }
  });

  it("passes positive post-fee EV and rejects overpriced or shallow books as retryable OrderCondition", () => {
    const round = v2Round(0.65);
    const m = market();
    // Best ask 0.51 (4 shares = $2.04) + 0.52 (50 shares = $26) => VWAP ~ 0.517, fee ~ 0.0125 => edge ~ +12.0¢ >= 2¢
    const pass = checkEvGate(round, "base", m, now, 10, 7000);
    expect(pass?.allowed).toBe(true);
    expect(pass?.netEdgeTaker).toBeGreaterThan(0.1);

    // Ask at 0.625 + parabolic fee 0.0117 = 0.6367 => edge +1.33¢ < 2.00¢ => retryable OrderCondition
    const overpriced = market();
    overpriced.up.asks = [{ price: 0.625, size: 100 }];
    expect(() =>
      checkEvGate(round, "base", overpriced, now, 10, 7000),
    ).toThrow(OrderCondition);
    const diag = evGateError(round, "base", overpriced, now, 10, 7000);
    expect(diag.retryable).toBe(true);
    expect(diag.reason).toContain("EV-Gate");
    expect(diag.evaluation?.reason).toBe("insufficient_ev");

    // Shallow depth cannot cover $100 stake inside limit
    const shallow = market();
    shallow.up.asks = [{ price: 0.52, size: 20 }]; // $10.40 depth
    expect(() => checkEvGate(round, "base", shallow, now, 100, 7000)).toThrow(
      OrderCondition,
    );

    // Explicit opt-out bypasses EV-Gate; custom 15¢ threshold rejects even 0.52 ask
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
    const ev = checkEvGate(v2Round(0.65), "base", m, now, 5, 7000);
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
    // Limit 58¢ + fee 1.218¢ = 59.22¢ => edge +5.78¢ >= 2¢ => allowed
    const ok = checkEvGate(round, "base", empty, now, 10, 5800, { gtd: true });
    expect(ok?.allowed).toBe(true);
    // Limit 63¢ + fee 1.166¢ = 64.17¢ => edge +0.83¢ < 2¢ => rejected
    expect(() =>
      checkEvGate(round, "base", empty, now, 10, 6300, { gtd: true }),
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
});

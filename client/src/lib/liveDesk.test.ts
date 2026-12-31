import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LiveMarket } from "../../../shared/live-market";
import type { Round } from "../../../shared/pulse";
import {
  autoCost,
  badLimits,
  cents,
  checkIntent,
  defaultPreOpenPlan,
  planOrder,
  signalError,
  type OrderIntent,
} from "../../../shared/live-order";
import { execute, region, openingIssue, InsufficientFunds } from "./liveDesk";
import { NetworkPause } from "./liveNetwork";
import { UnknownExecution, type LiveWallet } from "./liveWallet";

vi.mock("./liveWallet", () => ({
  UnknownExecution: class UnknownExecution extends Error {},
}));
const t = 1_800_000_000;
const limits = { cost: 500, daily: 1500, limit: 5299 };
function book(at = t + 10): LiveMarket {
  const side = (assetId: string) => ({
    assetId,
    timestamp: at,
    bids: [],
    asks: [
      { price: 0.51, size: 5 },
      { price: 0.52, size: 10 },
    ],
  });
  return {
    t,
    now: at,
    closesAt: t + 300,
    slug: "btc-updown-5m-" + t,
    conditionId: "0x" + "b".repeat(64),
    version: "v2",
    tick: "0.01",
    minSize: 5,
    negRisk: false,
    fee: { rate: 0.05, exponent: 1, takerOnly: true },
    up: side("123"),
    down: side("456"),
  };
}
function intent(): OrderIntent {
  const stakes = [475, 300, 200, 499, 350, 450, 500, 250];
  const autoLimits = { ...limits, cost: autoCost(stakes[0], book()) };
  return {
    t,
    stakes,
    step: 1,
    account: "d".repeat(64),
    revision: "",
    ...autoLimits,
    ...planOrder(book(), t + 10, 1, autoLimits, stakes[0]),
    mode: "strict",
    venue: "gate",
    side: 1,
    automated: true,
    requireAI: false,
  };
}
let now = t + 10;
beforeEach(() => {
  now = t + 10;
  vi.spyOn(Date, "now").mockImplementation(() => now * 1000);
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw Error("unexpected network request");
    }),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
it("rounds price down to the tick, maps both assets, preserves fees and checks depth", () => {
  const m = book();
  const plan = planOrder(m, now, 1, limits);
  expect(plan).toMatchObject({ price: 0.52, assetId: "123", amount: 4.75 });
  expect(plan.amount * 1.05).toBeLessThanOrEqual(5);
  expect(planOrder(m, now, -1, limits).assetId).toBe("456");
  expect(plan.estimate).toBeGreaterThan(plan.shares);
  m.up.asks[1].price = 0.53;
  expect(() => planOrder(m, now, 1, limits)).toThrow(/深度/);
  m.up.asks.shift();
  expect(() => planOrder(m, now, 1, limits)).toThrow(/上限/);
});
it("rejects invalid inputs, changed terms, missing fees and stale books", () => {
  expect(cents("52.99")).toBe(5299);
  for (const invalid of ["0.001", "5e2", "-2", "Infinity", ""])
    expect(cents(invalid)).toBe(0);
  for (const patch of [
    { cost: 1501 },
    { limit: 10000 },
    { cost: NaN },
    { daily: 1.4 },
  ])
    expect(badLimits({ ...limits, ...patch })).toBeTruthy();
  const i = intent();
  for (const patch of [
    { assetId: "456" },
    { conditionId: "other" },
    { negRisk: true },
    { price: 0.53 },
    { amount: 8 },
    { shares: 100 },
    { version: "v1" as const },
  ])
    expect(() => checkIntent({ ...i, ...patch }, book(), now)).toThrow();
  expect(() => planOrder({ ...book(), fee: null }, now, 1, limits)).toThrow();
  expect(() => planOrder(book(now - 6), now, 1, limits)).toThrow();
});
it("only allows live directional openings and ignores any AI outcome unless requested", () => {
  const r = {
    t,
    source: "live",
    picks: { strict: { side: 1 } },
    ai: null,
  } as unknown as Round;
  const check = (round: Round, required = true) =>
    signalError(round, "strict", now, required);
  expect(check(r)).toBeTruthy();
  expect(check(r, false)).toBe("");
  for (const status of [
    "timeout",
    "conflict",
    "uncertain",
    "error",
    "highRisk",
    "pending",
  ] as const) {
    const withAI = {
      ...r,
      ai: { status, at: now, confidence: null, latency: 1 },
    };
    expect(check(withAI, false)).toBe("");
    expect(check(withAI, true)).toBeTruthy();
  }
  const approved: Round = {
    ...r,
    ai: { status: "support", at: now, confidence: 0.8, latency: 1 },
  };
  expect(check(approved)).toBe("");
  expect(check({ ...approved, source: "backfill" })).toBeTruthy();
  expect(check({ ...approved, t: t - 300 })).toBeTruthy();
  expect(
    check({
      ...approved,
      picks: { ...approved.picks, strict: { side: 0, prior: 0, need: 1 } },
    }),
  ).toBeTruthy();
});
it("fails closed when the geographic response is missing, blocked or close-only", async () => {
  for (const data of [
    {},
    { blocked: true, country: "US" },
    { blocked: false, country: "XX" },
    { country: "SG", blocked: false, close_only: true },
    { country: "ZZ", blocked: false, closeOnly: true },
  ]) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(data)),
    );
    await expect(region()).rejects.toThrow();
  }
});

function desk() {
  const sent = vi.fn(async () => ({
    status: "matched" as const,
    orderId: "test-order",
  }));
  const state = {
    paused: false,
    market: book(),
    country: "HK",
    afterSignature: () => {},
  };
  const ledger = vi.fn(async (payload: { op: string }) =>
    payload.op === "reserve" ? { ok: true, id: "hold" } : { ok: true },
  );
  const deps = {
    ledger: ledger as unknown as typeof import("./liveDesk").ledger,
    region: vi.fn(async () => state.country),
    deskMarket: vi.fn(async () => state.market),
  };
  const buy = vi.fn(async (_request: unknown, guard: () => Promise<void>) => {
    await guard();
    state.afterSignature();
    await guard();
    return sent();
  });
  const wallet = { balance: 10, refresh: vi.fn(async () => {}), buy };
  const run = () =>
    execute(
      wallet as unknown as LiveWallet,
      intent(),
      () => {
        if (state.paused) throw Error("paused");
      },
      "HK",
      deps,
    );
  return { sent, ledger, run, wallet, state, buy, deps };
}
it("reserves once before signing, rechecks twice and persists one receipt", async () => {
  const d = desk();
  await expect(d.run()).resolves.toEqual({
    status: "matched",
    orderId: "test-order",
  });
  expect(d.deps.region).toHaveBeenCalledTimes(3);
  expect(d.ledger).toHaveBeenCalledBefore(d.buy);
  expect(d.buy.mock.calls[0][0]).toMatchObject({
    amount: 4.75,
    maxSpend: 5,
    automated: true,
  });
  expect(d.ledger.mock.calls.map(([p]) => p.op)).toEqual(["reserve", "finish"]);
  expect(d.ledger).toHaveBeenLastCalledWith({
    id: "hold",
    op: "finish",
    status: "matched",
    orderId: "test-order",
  });
  expect(d.sent).toHaveBeenCalledTimes(1);
});
it("passes the exact GTD target and signed notional separately from its fee-inclusive reserve", async () => {
  const d = desk();
  const order: OrderIntent = {
    ...intent(),
    stakes: [],
    shareSteps: Array(8).fill(1001),
    gtd: true,
    limit: 5301,
    price: 0.53,
    amount: 5.3053,
    shares: 10.01,
    cost: autoCost(531, book()),
  };
  const wallet = {
    ...d.wallet,
    readGtd: vi.fn(),
    cancelGtd: vi.fn(),
  } as unknown as LiveWallet;
  const hooks = {
    refresh: d.wallet.refresh,
    dispatch: vi.fn(),
    beforeGtdPost: vi.fn(),
  };
  await execute(wallet, order, () => {}, "HK", d.deps, hooks);
  expect(d.ledger.mock.calls[0][0]).toMatchObject({
    op: "reserve",
    stakes: [],
    shareSteps: order.shareSteps,
    cost: 559,
  });
  expect(d.buy.mock.calls[0][0]).not.toHaveProperty("gtd.postOnly");
  expect(d.buy.mock.calls[0][0]).toMatchObject({
    amount: 5.3053,
    maxPrice: 0.53,
    maxSpend: 5.59,
    gtd: { t, fixedShares: true, shares: 10.01 },
  });
  wallet.balance = 5.58;
  await expect(
    execute(wallet, order, () => {}, "HK", d.deps, hooks),
  ).rejects.toBeInstanceOf(InsufficientFunds);
  expect(d.ledger.mock.calls.map(([p]) => p.op)).toEqual(["reserve", "finish"]);
  expect(d.buy).toHaveBeenCalledTimes(1);
});
it("never signs on a missing reservation, budget error, or low balance", async () => {
  for (const error of ["balance", "ledger", "missing"]) {
    const d = desk();
    if (error === "balance") d.wallet.balance = 4.99;
    if (error === "ledger") d.ledger.mockRejectedValueOnce(Error("exhausted"));
    if (error === "missing") d.ledger.mockResolvedValueOnce({ ok: true });
    await expect(d.run()).rejects.toThrow();
    expect(d.ledger).toHaveBeenCalledTimes(error === "balance" ? 0 : 1);
    expect(d.buy).not.toHaveBeenCalled();
  }
});
it.each(["region", "stop", "book", "local cutoff", "server cutoff"])(
  "cancels after signature on %s",
  async (why) => {
    const d = desk();
    d.state.afterSignature = () => {
      if (why === "region") d.state.country = "SG";
      if (why === "stop") d.state.paused = true;
      if (why === "book") d.state.market.up.asks = [];
      if (why === "local cutoff") {
        now = t + 55;
        d.state.market = book(t + 54);
      }
      if (why === "server cutoff") {
        now = t + 54;
        d.state.market = book(t + 55);
      }
    };
    await expect(d.run()).rejects.toThrow();
    expect(d.sent).not.toHaveBeenCalled();
    expect(d.ledger).toHaveBeenLastCalledWith({
      op: "finish",
      id: "hold",
      status: "aborted",
    });
  },
);
it("unknown submission remains unknown and is never retried", async () => {
  const d = desk();
  d.sent.mockRejectedValueOnce(new UnknownExecution());
  await expect(d.run()).resolves.toEqual({ status: "unknown" });
  expect(d.ledger).toHaveBeenLastCalledWith({
    op: "finish",
    id: "hold",
    status: "unknown",
  });
  expect(d.sent).toHaveBeenCalledTimes(1);
  expect(d.ledger).toHaveBeenCalledTimes(2);
});
it("a lost automatic receipt defers to the existing reservation without posting or finishing twice", async () => {
  const d = desk();
  d.ledger
    .mockResolvedValueOnce({ ok: true, id: "hold" })
    .mockRejectedValueOnce(Error("offline"));
  await expect(d.run()).resolves.toMatchObject({
    status: "unknown",
    receiptPending: true,
  });
  expect(d.sent).toHaveBeenCalledTimes(1);
  expect(d.ledger).toHaveBeenCalledTimes(2);
});

it("requires both clocks inside the admission window", () => {
  const order = intent();
  for (const elapsed of [2, 54])
    expect(() =>
      checkIntent(order, book(t + elapsed), t + elapsed),
    ).not.toThrow();
  for (const [local, server] of [
    [2, 1],
    [1, 2],
    [55, 54],
    [54, 55],
  ]) {
    expect(() => checkIntent(order, book(t + server), t + local)).toThrow();
  }
});
it("aborts before wallet signing if the stop arrives while reserving the slot", async () => {
  const d = desk();
  d.ledger.mockImplementationOnce(async () => {
    d.state.paused = true;
    return { ok: true, id: "hold" };
  });
  await expect(d.run()).rejects.toThrow();
  expect(d.buy).not.toHaveBeenCalled();
  expect(d.ledger).toHaveBeenLastCalledWith({
    op: "finish",
    id: "hold",
    status: "aborted",
  });
});
it("does not reserve when the exchange market or country loads unsuccessfully", async () => {
  for (const which of ["region", "deskMarket"] as const) {
    const d = desk();
    d.deps[which].mockRejectedValueOnce(Error("network unavailable"));
    await expect(d.run()).rejects.toThrow();
    expect(d.ledger).not.toHaveBeenCalled();
    expect(d.buy).not.toHaveBeenCalled();
  }
});

it("handles Japan using the returned order permission and separates lookup failures", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ country: " jp ", blocked: false })),
  );
  await expect(region()).resolves.toBe("JP");
  for (const [data, detail] of [
    [{ country: "US", blocked: true }, /US.*blocked=true/],
    [
      { country: "JP", blocked: true, apiBlocked: true },
      /JP.*API 开仓权限未通过/,
    ],
    [{ country: "JP", blocked: false, closeOnly: true }, /仅允许平仓/],
    [{ country: "JP", blocked: false, close_only: "false" }, /权限状态异常/],
    [{ country: "JP" }, /未提供有效地区或交易状态/],
  ] as const) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(data)),
    );
    await expect(region()).rejects.toThrow(detail);
  }
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("denied", { status: 403 })),
  );
  await expect(region()).rejects.toThrow(/HTTP 403.*尚未确认/);
  vi.stubGlobal(
    "fetch",
    vi.fn().mockRejectedValue(new DOMException("test", "TimeoutError")),
  );
  await expect(region()).rejects.toThrow(/查询超时.*尚未确认/);
});

it("does not reserve if the account is now close-only during preflight", async () => {
  for (const outage of [true, false]) {
    const d = desk();
    d.wallet.refresh.mockImplementationOnce(async () => {
      Object.assign(d.wallet, { closeOnly: true });
    });
    if (outage) d.deps.deskMarket.mockRejectedValueOnce(new NetworkPause());
    await expect(d.run()).rejects.toThrow("只允许平仓");
    expect(d.ledger).not.toHaveBeenCalled();
    expect(d.buy).not.toHaveBeenCalled();
  }
});
it("prioritizes a country change over a simultaneous book outage", async () => {
  const d = desk();
  d.deps.deskMarket.mockRejectedValueOnce(new NetworkPause());
  d.state.country = "JP";
  await expect(d.run()).rejects.toThrow("访问地区已变化");
  expect(d.ledger).not.toHaveBeenCalled();
  expect(d.sent).not.toHaveBeenCalled();
});

it("checks authenticated CLOB permission in JP independently of the website flag", async () => {
  for (const blocked of [true, false]) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ country: "JP", blocked })),
    );
    await expect(region()).resolves.toBe("JP");
    for (const closeOnly of [undefined, true, false]) {
      const d = desk();
      Object.assign(d.wallet, { closeOnly });
      d.deps.region.mockImplementation(region);
      const submit = execute(
        d.wallet as unknown as LiveWallet,
        intent(),
        () => {},
        "JP",
        d.deps,
      );
      if (closeOnly === false) {
        await expect(submit).resolves.toMatchObject({ status: "matched" });
        expect(d.sent).toHaveBeenCalledOnce();
      } else {
        await expect(submit).rejects.toThrow(openingIssue("JP", { closeOnly }));
        expect(d.sent).not.toHaveBeenCalled();
        expect(d.ledger).not.toHaveBeenCalled();
      }
    }
  }
});

it.each(["unknown", "lost-finish"])(
  "manual orders still report an ambiguous result: %s",
  async (kind) => {
    const d = desk();
    const manual: OrderIntent = {
      ...intent(),
      ...limits,
      ...planOrder(book(), now, 1, limits),
      automated: false,
      account: undefined,
      step: undefined,
      revision: undefined,
      stakes: undefined,
    };
    if (kind === "unknown")
      d.sent.mockRejectedValueOnce(new UnknownExecution());
    else
      d.ledger
        .mockResolvedValueOnce({ ok: true, id: "hold" })
        .mockRejectedValueOnce(Error("offline"));
    const result = execute(
      d.wallet as unknown as LiveWallet,
      manual,
      () => {},
      "HK",
      d.deps,
    );
    if (kind === "unknown")
      await expect(result).rejects.toBeInstanceOf(UnknownExecution);
    else await expect(result).rejects.toThrow(/回执/);
    expect(d.sent).toHaveBeenCalledOnce();
    expect(d.ledger).toHaveBeenCalledTimes(2);
  },
);

it.each([NaN, Infinity, -1, 0, 4.99])(
  "distinguishes unavailable funds from a verified shortage (%s)",
  async (balance) => {
    const d = desk();
    d.wallet.balance = balance;
    const error = await d.run().catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof InsufficientFunds).toBe(
      Number.isFinite(balance) && balance >= 0,
    );
    expect(d.ledger).not.toHaveBeenCalled();
    expect(d.buy).not.toHaveBeenCalled();
  },
);

it.each(["stable", "lower ask", "crossed", "expired"])(
  "rechecks the original passive GTD price and maker deadline after signing (%s)",
  async (scenario) => {
    const d = desk();
    const m = d.state.market;
    m.up.asks = [{ price: 0.74, size: 100 }];
    m.up.bids = [{ price: 0.72, size: 100 }];
    const opening = {
      t,
      version: "2.2.0",
      prob: 0.75,
      picks: { base: { side: 1, prior: 0 } },
    } as unknown as Round;
    const order: OrderIntent = {
      ...intent(),
      mode: "base",
      ...planOrder(m, now, 1, { ...limits, limit: 7200, gtd: true }, 475),
      hybrid: true,
      gtd: true,
      gtdUntil: now + 45,
      limit: 7600,
    };
    const wallet = {
      ...d.wallet,
      readGtd: vi.fn(),
      cancelGtd: vi.fn(),
    } as unknown as LiveWallet;
    const hooks = {
      refresh: d.wallet.refresh,
      dispatch: vi.fn(),
      beforeGtdPost: vi.fn(),
    };
    d.state.afterSignature = () => {
      if (scenario === "lower ask") m.up.asks[0].price = 0.73;
      if (scenario === "crossed") {
        m.up.asks[0].price = 0.72;
        m.up.bids[0].price = 0.71;
      }
      if (scenario === "expired") {
        now += 10;
        m.up.timestamp = m.down.timestamp = m.now = now;
      }
    };
    if (scenario === "expired") {
      order.evGate = { enabled: true, minNetEv: -50, makerTtlSec: 10 };
      order.gtdUntil = now + 10;
    }
    const run = execute(wallet, order, () => {}, "HK", d.deps, hooks, opening);
    if (scenario === "stable") {
      await expect(run).resolves.toMatchObject({ status: "matched" });
      expect(d.sent).toHaveBeenCalledOnce();
    } else {
      await expect(run).rejects.toThrow();
      expect(d.sent).not.toHaveBeenCalled();
      expect(d.ledger).toHaveBeenLastCalledWith({
        op: "finish",
        id: "hold",
        status: "aborted",
      });
    }
    expect(d.buy).toHaveBeenCalledOnce();
    expect(d.buy.mock.calls[0][0]).toMatchObject({
      maxPrice: 0.72,
      gtd: { postOnly: true },
    });
  },
);

it.each(["missing", "stable", "expired", "changed"])(
  "requires a live pre-open check at reservation, signing and dispatch (%s)",
  async (scenario) => {
    const d = desk();
    const i = intent();
    now = t - 2;
    d.state.market = book(now);
    const order: OrderIntent = {
      ...i,
      preOpen: true,
      preOpenPlan: defaultPreOpenPlan(),
      venue: "coinbase",
    };
    const verify = vi.fn(() => {});
    d.state.afterSignature = () => {
      if (scenario === "expired") now = t;
      if (scenario === "changed")
        verify.mockImplementation(() => {
          throw Error("route changed");
        });
    };
    const run = execute(
      d.wallet as unknown as LiveWallet,
      order,
      () => {},
      "HK",
      d.deps,
      {
        refresh: d.wallet.refresh,
        dispatch: vi.fn(),
        ...(scenario === "missing" ? {} : { verifyPreOpen: verify }),
      },
    );
    if (scenario === "stable") {
      await expect(run).resolves.toMatchObject({ status: "matched" });
      expect(verify).toHaveBeenCalledTimes(3);
      expect(d.buy.mock.calls[0][0]).toMatchObject({
        preOpen: true,
        preOpenT: t,
      });
      expect(d.sent).toHaveBeenCalledOnce();
    } else {
      await expect(run).rejects.toThrow();
      expect(d.sent).not.toHaveBeenCalled();
      if (scenario === "missing") {
        expect(d.ledger).not.toHaveBeenCalled();
      } else {
        expect(d.ledger).toHaveBeenLastCalledWith({
          op: "finish",
          id: "hold",
          status: "aborted",
        });
      }
    }
  },
);

import { afterEach, beforeEach, expect, it } from "vitest";
import { openDatabase } from "../scripts/sqlite.mjs";
import { defaultPreOpenPlan } from "../shared/live-order";
import { liveLedger } from "./live-ledger";

const t = Date.UTC(2026, 11, 27, 16) / 1000; // Midnight on Dec 28 in UTC+8.
const valid = {
  op: "reserve",
  t,
  side: 1,
  price: 0.43,
  shares: 5,
  cost: 215,
  daily: 430,
  venue: "gate",
  mode: "strict",
  conditionId: "0x" + "a".repeat(64),
};
let db: ReturnType<typeof openDatabase>;
beforeEach(() => {
  db = openDatabase();
});
afterEach(() => db.close());
const send = (payload: unknown, at = t + 2, owner = "alice") =>
  liveLedger(db, owner, payload, at);
const list = async (at = t + 2, owner = "alice") =>
  (await send({ op: "list" }, at, owner)).json();
const reserveAt = (when: number, change: object = {}) =>
  send({ ...valid, t: when, ...change }, when + 2);

const prePlan = {
  hybrid: true as const,
  preOpen: defaultPreOpenPlan(),
  limit: 7600,
  stakes: Array(8).fill(500),
  daily: 526,
};
const preFok = {
  ...valid,
  venue: "coinbase",
  preOpen: true,
  preOpenPlan: prePlan.preOpen,
  limit: prePlan.limit,
  daily: prePlan.daily,
  stakes: prePlan.stakes,
  automated: true,
  requireAI: false,
  account: "b".repeat(64),
  step: 1,
  revision: "",
  amount: 5,
  price: 0.74,
  shares: 6.756756,
  cost: 526,
};
const preMaker = {
  ...preFok,
  gtd: true,
  postOnly: true,
  assetId: "123",
  price: 0.71,
  shares: 7.04,
  gtdUntil: t + 20,
};

it("binds pre-open claims to separate consent, the actual stake and the strict lead window", async () => {
  const post = (change: object = {}, at = t - 2) =>
    liveLedger(db, "alice", { ...preFok, ...change }, at, prePlan);
  expect((await post()).status).toBe(409);
  db.configurePreOpen(true);
  expect((await send(preFok, t - 2)).status).toBe(409);
  expect(
    (
      await liveLedger(db, "alice", preFok, t - 2, {
        ...prePlan,
        preOpen: undefined,
      })
    ).status,
  ).toBe(409);
  for (const delta of [-4, -3, 0, 1, 2, 54])
    expect((await post({}, t + delta)).status).toBe(409);
  for (const bad of [
    { preOpenPlan: undefined },
    { preOpenPlan: { ...prePlan.preOpen, leadSec: 3 } },
    { hybrid: true },
    { postOnly: true },
    { automated: false },
    { requireAI: true },
    { daily: 1000 },
    { stakes: [500, 501, ...Array(6).fill(500)] },
    { amount: 4.99 },
    { shares: 6.75 },
    { price: 0.75, shares: 6.666666 },
    { gtdUntil: t + 20 },
    { limit: 7800 },
    { shareSteps: Array(8).fill(500) },
  ])
    expect((await post(bad)).ok).toBe(false);
  const large = { stakes: Array(8).fill(20000), daily: 25000 };
  expect(
    (
      await liveLedger(
        db,
        "alice",
        {
          ...preFok,
          ...large,
          amount: 200,
          cost: 21001,
          shares: 270.27027,
        },
        t - 2,
        { ...prePlan, ...large },
      )
    ).status,
  ).toBe(409);
  expect(await list()).toEqual({ rows: [], today: 0 });
  expect((await post({}, t - 1)).ok).toBe(true);
});

it("requires a passive pre-open GTD and persists its exact cancellation deadline", async () => {
  db.configurePreOpen(true);
  db.configureGtd(true);
  const post = (change: object = {}) =>
    liveLedger(db, "alice", { ...preMaker, ...change }, t - 2, prePlan);
  expect((await post()).status).toBe(409);
  db.configureHybrid(true);
  for (const bad of [
    { postOnly: undefined },
    { postOnly: false },
    { gtdUntil: undefined },
    { gtdUntil: t + 19 },
    { gtdUntil: t + 180 },
    { price: 0.75, shares: 6.66 },
    { price: 0.5, shares: 10 },
    { shares: 7 },
  ])
    expect((await post(bad)).ok).toBe(false);
  const noMaker = defaultPreOpenPlan("route1a");
  expect(
    (
      await liveLedger(
        db,
        "alice",
        {
          ...preMaker,
          preOpenPlan: noMaker,
        },
        t - 2,
        { ...prePlan, preOpen: noMaker },
      )
    ).status,
  ).toBe(409);
  expect((await post()).ok).toBe(true);
  expect((await list()).rows[0].resting).toMatchObject({
    until: t + 20,
    state: "sending",
  });
  expect((await list(t + 20)).rows[0].resting.state).toBe("review");
  expect((await send({ ...valid, daily: 5000 })).status).toBe(409);
  expect((await list()).rows).toHaveLength(1);
});

it("charges the midnight pre-open order to its market day and keeps the previous daily total intact", async () => {
  db.configurePreOpen(true);
  expect((await reserveAt(t - 300, { daily: 215 })).ok).toBe(true);
  expect((await liveLedger(db, "alice", preFok, t - 2, prePlan)).ok).toBe(true);
  expect((await list(t - 1)).today).toBe(215);
  expect((await list(t)).today).toBe(526);
  expect((await reserveAt(t + 300, { daily: 740 })).status).toBe(409);
  expect((await reserveAt(t + 300, { daily: 741 })).ok).toBe(true);
});

it("keeps one owner/slot claim across pre-open routes, accounts and the regular opening", async () => {
  db.configurePreOpen(true);
  db.configureGtd(true);
  db.configureHybrid(true);
  const route1a = defaultPreOpenPlan("route1a");
  const [first, duplicate] = await Promise.all([
    liveLedger(db, "alice", { ...preFok, preOpenPlan: route1a }, t - 3, {
      ...prePlan,
      preOpen: route1a,
    }),
    liveLedger(
      db,
      "alice",
      { ...preMaker, account: "a".repeat(64), daily: 2000 },
      t - 2,
      {
        ...prePlan,
        daily: 2000,
      },
    ),
  ]);
  expect(first.ok).toBe(true);
  expect(duplicate.status).toBe(409);
  expect((await send({ ...valid, daily: 2000 })).status).toBe(409);
  expect(
    (await db.prepare("SELECT claim_id FROM pulse_gtd").all()).results,
  ).toEqual([]);
  expect((await list()).rows).toHaveLength(1);
});

it("allows an EV override only when it matches the separately approved plan", async () => {
  const evGate = { enabled: true, minNetEv: 300 };
  const approved = { limit: 5000, evGate };
  const weakened = { enabled: false, minNetEv: 0 };
  const post = (change: object) =>
    liveLedger(db, "alice", { ...valid, ...change }, t + 2, approved);
  expect((await send({ ...valid, evGate: weakened })).status).toBe(409);
  expect((await post({})).status).toBe(409);
  expect((await post({ evGate: weakened })).status).toBe(409);
  expect((await post({ evGate: { ...evGate, minNetEv: 100 } })).status).toBe(
    409,
  );
  expect(await list()).toEqual({ today: 0, rows: [] });
  expect((await post({ evGate })).ok).toBe(true);
});

it("claims one owner/slot atomically across concurrent tabs, sources, modes and outcomes", async () => {
  const replies = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      send({
        ...valid,
        side: i % 2 ? 1 : -1,
        venue: i % 3 ? "gate" : "bitstamp",
        mode: i % 2 ? "normal" : "base",
        conditionId: "0x" + String(i).repeat(64),
      }),
    ),
  );
  expect(replies.filter((r) => r.ok)).toHaveLength(1);
  expect(replies.filter((r) => r.status === 409)).toHaveLength(9);
  expect(
    replies.every((r) => r.headers.get("cache-control")?.includes("no-store")),
  ).toBe(true);
  const { id } = await replies.find((r) => r.ok)!.json();
  expect(await list()).toEqual({
    today: 215,
    rows: [
      {
        id,
        t,
        side: -1,
        price: 0.43,
        shares: 5,
        cost: 215,
        status: "reserved",
        orderId: null,
        venue: "bitstamp",
        mode: "base",
      },
    ],
  });
  expect((await send(valid, t + 12, "bob")).ok).toBe(true);
  expect((await list(t + 12, "bob")).rows[0].id).not.toBe(id);
});

it.each(["matched", "submitted", "unknown", "rejected", "aborted"])(
  "finalizes %s once, with no refund or replacement order",
  async (status) => {
    const { id } = await (await send(valid)).json();
    const finish = { op: "finish", id, status, orderId: "0x" + "b".repeat(64) };
    expect(
      (await send({ ...finish, owner: "alice" }, t + 5, "bob")).status,
    ).toBe(409);
    expect((await send({ ...finish, status: "reserved" })).status).toBe(400);
    expect((await send({ ...finish, orderId: "<invalid>" })).status).toBe(400);
    expect((await send(finish)).ok).toBe(true);
    expect((await send({ ...finish, status: "unknown" })).status).toBe(409);
    expect((await send(valid)).status).toBe(409);
    expect((await reserveAt(t + 300)).ok).toBe(true);
    expect((await reserveAt(t + 600)).status).toBe(409);
    const info = await list(t + 603);
    expect(info.today).toBe(430);
    expect(info.rows[1]).toMatchObject({ id, status, orderId: finish.orderId });
  },
);

it("preserves a reservation if the browser disappears, counts every attempt and rolls at UTC+8 midnight", async () => {
  expect((await reserveAt(t - 300, { daily: 215 })).ok).toBe(true);
  expect((await list(t - 1)).today).toBe(215);
  expect((await list(t)).today).toBe(0);
  expect((await reserveAt(t, { daily: 215 })).ok).toBe(true);
  expect((await reserveAt(t + 300, { daily: 429 })).status).toBe(409);
  expect((await reserveAt(t + 300, { daily: 430 })).ok).toBe(true);
  expect((await list(t + 300)).today).toBe(430);
  expect((await list(t + 86400)).today).toBe(0);
});
it("limits history, not the budget calculation, to 30 rows", async () => {
  for (let i = 0; i < 32; i++)
    expect((await reserveAt(t + i * 300, { daily: 32 * 215 })).ok).toBe(true);
  const state = await list(t + 32 * 300);
  expect(state.today).toBe(32 * 215);
  expect(state.rows).toHaveLength(30);
  expect(state.rows[0].t).toBe(t + 31 * 300);
  expect(state.rows.at(-1).t).toBe(t + 2 * 300);
  expect((await reserveAt(t + 32 * 300, { daily: 32 * 215 })).status).toBe(409);
});

it("checks the server slot, not the client clock, and rejects stale and preview slots", async () => {
  for (const offset of [-10, -1, 0, 1, 55, 56, 60, 301]) {
    expect((await send(valid, t + offset)).status).toBe(409);
  }
  expect((await send({ ...valid, t: t + 1 }, t + 12)).status).toBe(409);
  expect((await send(valid, t + 54)).ok).toBe(true);
});

it("cannot widen the slot by posting a forged late field to an upgraded ledger", async () => {
  db.configureLateEntry(true);
  const late = { min: 4000, until: 125 };
  const payload = {
    ...valid,
    limit: 4300,
    late,
    automated: true,
    requireAI: false,
    step: 1,
    account: "a".repeat(64),
    revision: "",
  };
  const grant = { limit: 4300, late };
  for (const time of [t + 3, t + 55, t + 124]) {
    expect((await send(payload, time)).status).toBe(409);
  }
  for (const patch of [
    { automated: false },
    { requireAI: true },
    { limit: 5000 },
    { late: undefined },
    { late: { ...late, min: 3000 } },
    { late: { ...late, until: 180 } },
    { price: 0.39 },
  ]) {
    expect(
      (await liveLedger(db, "alice", { ...payload, ...patch }, t + 55, grant))
        .status,
    ).toBe(409);
  }
  expect((await liveLedger(db, "alice", payload, t + 125, grant)).status).toBe(
    409,
  );
  expect((await liveLedger(db, "alice", payload, t + 124, grant)).status).toBe(
    200,
  );
  expect((await liveLedger(db, "alice", payload, t + 124, grant)).status).toBe(
    409,
  );
  expect((await list(t + 126)).today).toBe(215);
});
it("rejects invalid owners, markets, unsupported operations, non-integer cents and understated notional", async () => {
  expect((await send(valid, t + 12, "")).status).toBe(403);
  for (const payload of [
    null,
    [],
    undefined,
    { op: "clear" },
    { op: "finish" },
    ...[
      { cost: 214 },
      { cost: 215.1 },
      { daily: 0 },
      { daily: "430" },
      { daily: Infinity },
      { daily: 214 },
      { daily: 2 ** 53 },
      { price: NaN },
      { price: 0 },
      { price: 1 },
      { price: 0.12345 },
      { side: 0 },
      { mode: "auto" },
      { mode: "constructor" },
      { venue: "auto" },
      { conditionId: "not-a-market" },
      { shares: 0 },
      { shares: 1.0000001 },
      { shares: 5.000001 },
    ].map((patch) => ({ ...valid, ...patch })),
  ]) {
    const r = await send(payload);
    expect(r.ok).toBe(false);
    expect((await r.json()).error).toBeTruthy();
  }
  expect(await list()).toEqual({ today: 0, rows: [] });
});

it("uses exact decimal prices, allows fees and rounds fractional notional up", async () => {
  expect((await reserveAt(t, { price: 0.07, shares: 10, cost: 70 })).ok).toBe(
    true,
  );
  expect(
    (await reserveAt(t + 300, { price: 0.07, shares: 10.000001, cost: 70 })).ok,
  ).toBe(false);
  expect(
    (await reserveAt(t + 300, { price: 0.07, shares: 10.000001, cost: 71 })).ok,
  ).toBe(true);
  expect(
    (await reserveAt(t + 600, { price: 0.5123, shares: 5.001, cost: 260 })).ok,
  ).toBe(true);
  expect((await list(t + 600)).today).toBe(401);
});

it("fails closed on missing storage and hides internal errors", async () => {
  await db.prepare("DROP TABLE pulse_live_orders").run();
  const r = await send(valid);
  expect(r.status).toBe(503);
  expect((await r.json()).error).not.toContain("pulse_live_orders");
});

it("requires an explicitly approved GTD plan and atomically binds the metadata to that one claim", async () => {
  const plan = { gtd: true as const, limit: 6000, stakes: Array(8).fill(500) };
  const order = {
    ...valid,
    ...plan,
    account: "b".repeat(64),
    step: 1,
    revision: "",
    assetId: "111",
    price: 0.6,
    shares: 8.33,
    automated: true,
    requireAI: false,
    cost: 526,
    daily: 2000,
  };
  const post = (change: object = {}) =>
    liveLedger(db, "alice", { ...order, ...change }, t + 2, plan);
  expect((await post()).ok).toBe(false);
  db.configureGtd(true);
  expect((await send(order)).ok).toBe(false);
  for (const bad of [
    { gtd: undefined },
    { assetId: "0" },
    { shares: 8.34 },
    { shares: 8.32 },
    { late: { min: 5000, until: 180 } },
    { automated: false },
    { price: 0.61 },
  ]) {
    expect((await post(bad)).ok).toBe(false);
  }
  expect((await list()).rows).toHaveLength(0);
  await db
    .prepare(
      "CREATE TRIGGER failGtd BEFORE INSERT ON pulse_gtd BEGIN SELECT RAISE(ABORT,'storage'); END",
    )
    .run();
  expect((await post()).ok).toBe(false);
  expect((await list()).rows).toHaveLength(0);
  await db.prepare("DROP TRIGGER failGtd").run();
  expect((await post()).ok).toBe(true);
  expect((await post()).ok).toBe(false);
  expect(await list()).toMatchObject({
    today: 526,
    rows: [
      {
        status: "reserved",
        resting: { state: "sending", filled: 0, shares: 8.33 },
      },
    ],
  });
  expect(db.configureLateEntry(true)).toBe(true);
  expect((await list()).rows).toHaveLength(1);
  expect((await list()).rows[0].resting.shares).toBe(8.33);
});

it("never erases a known partial GTD fill during a late manual review", async () => {
  db.configureGtd(true);
  const plan = { gtd: true as const, limit: 6000, stakes: Array(8).fill(500) };
  const account = "b".repeat(64);
  const reply = await liveLedger(
    db,
    "alice",
    {
      ...valid,
      ...plan,
      account,
      step: 1,
      revision: "",
      assetId: "111",
      price: 0.6,
      shares: 8.33,
      automated: true,
      requireAI: false,
      cost: 526,
      daily: 2000,
    },
    t + 2,
    plan,
  );
  const { id } = await reply.json();
  const review = { op: "reconcile", account, id, matched: false };
  await db
    .prepare(
      "UPDATE pulse_gtd SET phase='review',filled=2,paid=1.2 WHERE claim_id=?",
    )
    .bind(id)
    .run();
  expect((await send(review, t + 301)).status).toBe(409);
  expect((await send({ ...review, matched: true }, t + 301)).ok).toBe(true);
  expect(await list(t + 301)).toMatchObject({
    today: 526,
    rows: [{ id, status: "matched", resting: { filled: 2, paid: 1.2 } }],
  });
});

it("only claims a fixed share order against the matching authorized GTD ladder and USD budget", async () => {
  db.configureGtd(true);
  const plan = {
    gtd: true as const,
    stakes: [],
    shareSteps: [1001, ...Array(7).fill(800)],
    limit: 5301,
    daily: 1000,
  };
  const order = {
    ...valid,
    ...plan,
    account: "a".repeat(64),
    step: 1,
    revision: "",
    assetId: "111",
    price: 0.53,
    shares: 10.01,
    amount: 5.3053,
    automated: true,
    requireAI: false,
    cost: 559,
  };
  const post = (change: object = {}) =>
    liveLedger(db, "alice", { ...order, ...change }, t + 2, plan);
  expect((await send(order)).ok).toBe(false);
  expect((await send({ ...order, gtd: undefined })).ok).toBe(false);
  expect(
    (
      await liveLedger(db, "alice", order, t + 2, {
        ...plan,
        shareSteps: undefined,
        stakes: Array(8).fill(531),
      })
    ).ok,
  ).toBe(false);
  for (const change of [
    { gtd: undefined },
    { shareSteps: undefined },
    { stakes: Array(8).fill(531) },
    { shareSteps: Array(8).fill(1001) },
    { shareSteps: [1001] },
    { shareSteps: null },
    { shares: 10, amount: 5.3 },
    { amount: 5.31 },
    { step: 2 },
    { daily: 1100 },
    { cost: 531 },
    { price: 0.1 },
    { automated: false },
    { late: { min: 5000, until: 180 } },
  ])
    expect((await post(change)).ok).toBe(false);
  expect(await list()).toEqual({ rows: [], today: 0 });
  expect((await post()).ok).toBe(true);
  expect((await post()).ok).toBe(false);
  expect(await list()).toMatchObject({
    today: 559,
    rows: [{ shares: 10.01, resting: { state: "sending", shares: 10.01 } }],
  });
});

it("authorizes both FOK and passive GTD legs for a Hybrid plan and rejects unauthorized hybrid claims", async () => {
  db.configureGtd(true);
  const hybridPlan = {
    hybrid: true as const,
    stakes: Array(8).fill(500),
    limit: 7600,
    daily: 2000,
  };
  const baseOrder = {
    ...valid,
    account: "b".repeat(64),
    step: 1,
    revision: "",
    stakes: hybridPlan.stakes,
    limit: 7600,
    daily: 2000,
    assetId: "222",
    automated: true,
    requireAI: false,
    cost: 526,
  };
  const passive = {
    ...baseOrder,
    hybrid: true,
    gtd: true,
    gtdUntil: t + 47,
    price: 0.72,
    shares: 6.94,
    amount: 5,
  };
  const claim = (changes: object = {}) =>
    liveLedger(db, "alice", { ...passive, ...changes }, t + 2, hybridPlan);
  expect((await claim()).status).toBe(409);
  expect(db.configureHybrid(true)).toBe(true);
  for (const bad of [
    { gtdUntil: undefined },
    { gtdUntil: t + 48 },
    { gtdUntil: t + 11 },
    { gtdUntil: t + 20.1 },
    { gtd: undefined },
    { stakes: Array(8).fill(400) },
    { daily: 2100 },
    { amount: 4 },
    { evGate: { enabled: false, minNetEv: -500 } },
  ])
    expect((await claim(bad)).ok).toBe(false);
  expect(
    (
      await liveLedger(db, "alice", { ...passive, hybrid: undefined }, t + 2, {
        ...hybridPlan,
        hybrid: undefined,
        gtd: true,
      })
    ).status,
  ).toBe(409);
  expect(await list()).toEqual({ rows: [], today: 0 });
  // Reject hybrid flag without approved.hybrid
  expect(
    (
      await liveLedger(
        db,
        "alice",
        { ...baseOrder, hybrid: true, price: 0.6, shares: 8.33, amount: 5 },
        t + 2,
      )
    ).ok,
  ).toBe(false);
  // Reject missing hybrid flag when approved.hybrid is set
  expect(
    (
      await liveLedger(
        db,
        "alice",
        { ...baseOrder, price: 0.6, shares: 8.33, amount: 5 },
        t + 2,
        hybridPlan,
      )
    ).ok,
  ).toBe(false);
  // Reject hybrid GTD leg with price exceeding cap
  expect(
    (
      await liveLedger(
        db,
        "alice",
        {
          ...baseOrder,
          hybrid: true,
          gtd: true,
          gtdUntil: t + 47,
          price: 0.78,
          shares: 6.41,
          amount: 5,
        },
        t + 2,
        hybridPlan,
      )
    ).ok,
  ).toBe(false);
  // Accept Hybrid passive GTD leg (at 0.72 <= 0.76 cap) and insert pulse_gtd row
  const reserved = await claim();
  expect(reserved.ok).toBe(true);
  const { id } = await reserved.json();
  expect(await list()).toMatchObject({
    today: 526,
    rows: [
      {
        t,
        price: 0.72,
        shares: 6.94,
        resting: { state: "sending", shares: 6.94, until: t + 47 },
      },
    ],
  });
  // Existing slot still blocks another order until its outcome is known.
  const t2 = t + 300;
  expect(
    (
      await liveLedger(
        db,
        "alice",
        {
          ...baseOrder,
          t: t2,
          hybrid: true,
          step: 1,
          revision: "",
          price: 0.6,
          shares: 8.33,
          amount: 5,
          automated: true,
        },
        t2 + 2,
        hybridPlan,
      )
    ).status,
  ).toBe(409); // sequence still settling for slot t (proves sequenceGuard stays active!)
  expect(
    (await send({ op: "finish", id, status: "rejected" }, t + 48)).ok,
  ).toBe(true);
  const fok = {
    ...baseOrder,
    t: t2,
    revision: id,
    hybrid: true,
    price: 0.76,
    shares: 6.578947,
    amount: 5,
  };
  expect((await liveLedger(db, "alice", fok, t2 + 2, hybridPlan)).ok).toBe(
    true,
  );
  expect((await list(t2 + 2)).rows[0].resting).toBeUndefined();
  expect(
    (await db.prepare("SELECT claim_id, cancel_at FROM pulse_gtd").all())
      .results,
  ).toEqual([{ claim_id: id, cancel_at: t + 47 }]);
});

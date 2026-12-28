// Compiled Worker, local migrations, simulated public books and receipts only.
import assert from "node:assert/strict";
import worker from "../dist/server/index.js";
import { openDatabase } from "./sqlite.mjs";

const db = openDatabase();
const env = { DB: db, PULSE_OWNER_EMAIL: "owner@pulse.invalid" };
const originalNow = Date.now,
  originalFetch = globalThis.fetch;
const unexpected = [];
const first = 1_800_000_000,
  account = "ab".repeat(32);
const iso = (x) => new Date(x * 1000).toISOString();
const condition = (x) => "0x" + x.toString(16).padStart(64, "0");
let t = first,
  now = t + 5,
  resolved = false;

// Both events settle Down. The first choice (base) loses and the second
// (normal) wins. The movement of the spot ticker never determines settlement.
function event(start) {
  const closed = start < t && resolved;
  const common = {
    slug: "btc-updown-5m-" + start,
    endDate: iso(start + 300),
    closed,
    active: !closed,
  };
  return {
    ...common,
    startTime: iso(start),
    markets: [
      {
        ...common,
        conditionId: condition(start),
        eventStartTime: iso(start),
        version: "v2",
        negRisk: false,
        enableOrderBook: true,
        acceptingOrders: !closed,
        orderMinSize: 5,
        positionIds: ["11", "22"],
        outcomes: ["Up", "Down"],
        resolutionSource:
          "https://data.chain.link/streams/btc-usd-twap-60s-streams",
        cryptoMarketConfig: {
          asset: "btc",
          duration: "5m",
          twapEnabled: true,
          twapLookbackSeconds: 60,
        },
        feeSchedule: { rate: 0.05, exponent: 1, takerOnly: true },
        resolutionStatus: closed ? "resolved" : "active",
        outcomePrices: closed ? [0, 1] : [0.5, 0.5],
      },
    ],
  };
}

async function mockFetch(url, init) {
  const u = new URL(url);
  if ((init?.method ?? "GET") === "GET") {
    if (
      u.href ===
      "https://api.gateio.ws/api/v4/spot/trades?currency_pair=BTC_USDT&limit=5"
    )
      return Response.json([
        {
          id: "90001",
          currency_pair: "BTC_USDT",
          create_time: String(now - 1),
          create_time_ms: String((now - 1) * 1000),
          price: "51000",
          amount: "0.01",
          side: "buy",
        },
      ]);
    if (u.origin + u.pathname === "https://gamma-api.polymarket.com/events")
      return Response.json([
        event(Number(u.searchParams.get("slug").split("-").at(-1))),
      ]);
    if (u.origin + u.pathname === "https://clob.polymarket.com/book")
      return Response.json({
        market: condition(t),
        asset_id: u.searchParams.get("token_id"),
        timestamp: String(now * 1000),
        tick_size: "0.01",
        min_order_size: "5",
        neg_risk: false,
        bids: [],
        asks: [{ price: "0.5", size: "100" }],
      });
  }
  unexpected.push(u.href);
  throw Error("Unexpected network request");
}

async function seed(conflict) {
  const round = {
    t,
    source: "live",
    picks: { strict: { side: 0 }, normal: { side: -1 }, base: { side: 1 } },
  };
  await db
    .prepare(
      "INSERT OR REPLACE INTO pulse_state(id,refreshed,bars) VALUES(4,?,?)",
    )
    .bind(now, JSON.stringify({ bars: [{ t }], rounds: [round] }))
    .run();
  if (conflict)
    await db
      .prepare("INSERT INTO pulse_review_slots(t,venue,body) VALUES(?,?,?)")
      .bind(t, conflict, JSON.stringify({ status: "conflict", at: now }))
      .run();
}

async function post(input, expected = 200) {
  now++;
  const origin = "https://pulse.invalid";
  const response = await worker.fetch(
    new Request(origin + "/api/live/ledger", {
      method: "POST",
      headers: {
        "oai-authenticated-user-email": env.PULSE_OWNER_EMAIL,
        "oai-authenticated-user-id": "owner-id",
        "X-Pulse5": "1",
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify(input),
    }),
    env,
    { waitUntil() {} },
  );
  const data = await response.json();
  assert.equal(response.status, expected, JSON.stringify({ input, data }));
  return data;
}
const list = () => post({ op: "list", account });
const matched = (id) =>
  post({ op: "finish", id, status: "matched", orderId: "mock-" + t });

try {
  Date.now = () => now * 1000;
  globalThis.fetch = mockFetch;
  await seed("kraken");
  const buy = {
    op: "reserve",
    automated: true,
    cycleAfterEight: true,
    requireAI: false,
    account,
    t,
    step: 1,
    revision: "",
    stakes: [500, 300, 600, 400, 700, 300, 300, 500],
    daily: 10000,
    limit: 5000,
    price: 0.5,
    amount: 5,
    cost: 526,
    shares: 10,
    conditionId: condition(t),
    version: "v2",
    negRisk: false,
    venue: "gate",
    mode: "base",
    side: 1,
    assetId: "11",
  };
  await post({ ...buy, requireAI: true }, 409);
  await post({ ...buy, mode: "strict" }, 409);
  await post({ ...buy, mode: "normal" }, 409);
  await post({ ...buy, venue: "coinbase" }, 409);
  await post({ ...buy, cost: 525 }, 409);
  await post({ ...buy, amount: 4 }, 409);
  assert.equal((await list()).today, 0);

  // An existing AI conflict on another venue must not veto a Gate signal.
  const { id } = await post(buy);
  await matched(id);
  assert.equal((await list()).sequence.status, "settling");
  t += 300;
  now = t + 5;
  await seed("gate");
  const next = { ...buy, t, conditionId: condition(t), revision: id };
  const second = {
    ...next,
    step: 2,
    mode: "normal",
    side: -1,
    assetId: "22",
    amount: 3,
    cost: 316,
    shares: 6,
  };
  assert.equal((await list()).sequence.status, "settling");
  await post(second, 409);
  resolved = true;
  const settled = await list();
  assert.equal(settled.sequence.winner, -1);
  assert.equal(settled.sequence.step, 2);
  await post(next, 409); // Re-using the previous step after a loss.
  await post({ ...second, revision: "" }, 409);
  await post({ ...second, amount: 5, cost: 526, shares: 10 }, 409);
  // A conflict on the selected venue also has no authority over the next order.
  const filled = await post(second);
  await matched(filled.id);
  t += 300;
  now = t + 5;
  const result = await list();
  assert.equal(result.sequence.step, 1);
  assert.equal(result.sequence.status, "ready");
  assert.equal(result.today, 526 + 316);
  assert.deepEqual(
    result.rows.map((r) => [r.step, r.mode, r.winner]),
    [
      [2, "normal", -1],
      [1, "base", -1],
    ],
  );
  // No Gemini credentials or review records at all for this third opening.
  await seed();
  const third = await post({
    ...buy,
    t,
    conditionId: condition(t),
    revision: filled.id,
  });
  assert.ok(third.id);
  await post({ op: "finish", id: third.id, status: "unknown" });
  assert.equal((await list()).sequence.status, "settling");
  t += 300;
  now = t + 5;
  await seed();
  const assumed = await list();
  assert.equal(assumed.sequence.status, "ready");
  assert.equal(assumed.sequence.assumed, true);
  assert.equal(assumed.sequence.step, 2);
  assert.equal(assumed.rows[0].status, "unknown");
  assert.equal(assumed.today, 526 + 316 + 526);
  const fourth = {
    ...second,
    t,
    conditionId: condition(t),
    revision: third.id,
  };
  const nextOrder = await post(fourth);
  assert.ok(nextOrder.id);
  await post(fourth, 409);
  assert.equal((await list()).today, 526 + 316 + 526 + 316);
  assert.deepEqual(unexpected, []);
  console.log(
    "Automatic ledger checks passed: Gate signal selection, no AI dependence, exact stake, wait for settlement, loss and reset, ambiguous receipt and no replay",
  );
} finally {
  globalThis.fetch = originalFetch;
  Date.now = originalNow;
  db.close();
}

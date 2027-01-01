// Real 0.24 SDK response codecs and authenticated reads, no remote I/O or signatures.
import { createSecureClient, type Signer } from "@polymarket/client";
import { expect, test } from "vitest";
import type { GtdCheck } from "../../../shared/gtd";
import { readGtd } from "./gtdReceipt";

const wallet = "0x" + "12".repeat(20);
const other = "0x" + "34".repeat(20);
const key = "11111111-1111-4111-8111-111111111111";
const orderId = "0x" + "ef".repeat(32);
const peer = "0x" + "ba".repeat(32);
const assetId = BigInt(peer).toString();
const conditionId = "0x" + "ab".repeat(32);
const t = 1_800_000_000;
const check: GtdCheck = {
  t,
  claimed: t + 3,
  conditionId,
  assetId,
  orderId,
  side: 1,
  shares: 8.33,
  price: 0.6,
};
const leg = {
  order_id: orderId,
  asset_id: assetId,
  side: "BUY",
  outcome: "Up",
  owner: key,
  maker_address: wallet,
  matched_amount: "3.33",
  price: "0.60",
  fee_rate_bps: "0",
};
const taker = {
  id: "11111111-1111-4111-8111-222222222222",
  market: conditionId,
  asset_id: assetId,
  maker_address: wallet,
  owner: key,
  taker_order_id: orderId,
  side: "BUY",
  outcome: "Up",
  price: "0.59",
  size: "5",
  status: "TRADE_STATUS_CONFIRMED",
  trader_side: "TAKER",
  match_time: String(t + 4),
  last_update: String(t + 7),
  bucket_index: 0,
  fee_rate_bps: "700",
  transaction_hash: "0x" + "ae".repeat(32),
  maker_orders: [] as (typeof leg)[],
};
const maker = {
  ...taker,
  id: "11111111-1111-4111-8111-333333333333",
  taker_order_id: peer,
  trader_side: "MAKER",
  asset_id: "222",
  outcome: "Down",
  size: "30",
  price: "0.40",
  maker_orders: [
    { ...leg, order_id: peer, maker_address: other, matched_amount: "26.67" },
    leg,
  ],
};

async function setup() {
  const order = {
    id: orderId,
    owner: key,
    market: conditionId,
    asset_id: assetId,
    maker_address: wallet,
    side: "BUY",
    outcome: "Up",
    order_type: "GTD",
    price: "0.6000",
    original_size: "8.33",
    size_matched: "8.33",
    status: "MATCHED",
    created_at: t + 4,
    expiration: String(t + 240),
    associate_trades: [] as string[],
  };
  const data = {
    order,
    pages: [[taker, maker]],
    status: 200,
    tokens: [
      { t: assetId, o: "Up" },
      { t: "222", o: "Down" },
    ],
  };
  const queries: Request[] = [];
  const client = await createSecureClient({
    wallet,
    signer: { getAddress: async () => wallet } as Signer,
    credentials: { key, secret: btoa("offline"), passphrase: "test" },
    fetch: async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname === "/auth/api-keys")
        return Response.json({ apiKeys: [key] });
      queries.push(req);
      if (url.pathname === "/data/order/" + orderId)
        return Response.json(
          data.status === 200 ? order : { error: "never expose" },
          { status: data.status },
        );
      if (url.pathname === "/clob-markets/" + conditionId)
        return Response.json({
          mts: 0.01,
          nr: false,
          fd: { r: 0.07, e: 1 },
          t: data.tokens,
        });
      if (url.pathname === "/data/trades") {
        const index = Number(
          atob(url.searchParams.get("next_cursor") ?? "MA=="),
        );
        const page = data.pages[index] ?? [];
        return Response.json({
          count: page.length,
          data: page,
          limit: 50,
          next_cursor:
            index + 1 < data.pages.length ? btoa(String(index + 1)) : "LTE=",
        });
      }
      throw Error("unexpected network request");
    },
  });
  return {
    data,
    queries,
    order,
    run: (patch: Partial<GtdCheck> = {}) =>
      readGtd(client, wallet, { ...check, ...patch }),
  };
}
test("combines improved taker execution and the exact maker leg across pages with no posted requests", async () => {
  const { run, data, queries } = await setup();
  data.pages = [[taker], [maker]];
  expect(await run()).toEqual({ state: "closed", filled: 8.33, paid: 4.948 });
  expect(queries.map((q) => new URL(q.url).pathname)).toEqual([
    "/data/order/" + orderId,
    "/clob-markets/" + conditionId,
    "/data/trades",
    "/data/trades",
  ]);
  for (const q of queries) {
    expect(q.method).toBe("GET");
    if (q.url.includes("/data/"))
      expect(q.headers.get("POLY_API_KEY")).toBe(key);
    if (q.url.includes("/data/trades")) {
      expect(new URL(q.url).searchParams.get("market")).toBe(conditionId);
      expect(new URL(q.url).searchParams.has("asset_id")).toBe(false);
    }
  }
});
test("only finalized maker quantities count and canceled unfilled shares are excluded", async () => {
  const { data, order, run } = await setup();
  order.status = "LIVE";
  order.size_matched = "3.33";
  data.pages = [[maker]];
  expect(await run()).toEqual({ state: "live", filled: 3.33, paid: 1.998 });
  order.status = "CANCELED";
  expect(await run()).toEqual({ state: "closed", filled: 3.33, paid: 1.998 });
  order.status = "CANCELED_MARKET_RESOLVED";
  expect(await run()).toEqual({ state: "closed", filled: 3.33, paid: 1.998 });
});
test("empty receipt under a live, unknown or missing order can never certify zero", async () => {
  const { data, order, run } = await setup();
  order.status = "LIVE";
  order.size_matched = "0";
  data.pages = [[]];
  expect(await run()).toEqual({ state: "live", filled: 0, paid: 0 });
  order.status = "MATCHED";
  expect((await run()).state).toBe("pending");
  order.status = "CANCELED";
  expect(await run()).toEqual({ state: "closed", filled: 0, paid: 0 });
  order.associate_trades = [maker.id];
  expect((await run()).state).toBe("pending");
  order.associate_trades = [];
  for (const status of [404, 403, 429, 500]) {
    data.status = status;
    expect(await run()).toEqual({ state: "unavailable", filled: 0, paid: 0 });
  }
});
test("a race, nonterminal settlement or incomplete page is not a final receipt", async () => {
  const { data, run, order } = await setup();
  data.pages = [[taker]];
  expect(await run()).toEqual({ state: "pending", filled: 5, paid: 2.95 });
  data.pages = [[taker, { ...maker, status: "TRADE_STATUS_MINED" }]];
  expect(await run()).toEqual({ state: "pending", filled: 5, paid: 2.95 });
  data.pages = [[taker, { ...maker, status: "TRADE_STATUS_FAILED" }]];
  expect(await run()).toEqual({ state: "closed", filled: 5, paid: 2.95 });
  order.status = "CANCELED";
  order.size_matched = "0";
  data.pages = [[maker]];
  expect((await run()).state).toBe("pending");
  data.pages = [[], [], [], [maker]];
  expect((await run()).state).toBe("review");
});
test("rejects an invalid order identifier, slot or claim before making any request", async () => {
  const { run, queries } = await setup();
  for (const patch of [
    { orderId: "junk" },
    { assetId: "0" },
    { conditionId: "junk" },
    { price: 0.6000001 },
    { t: t + 1 },
    { claimed: t + 1 },
    { claimed: t + 55 },
    { shares: 0 },
  ])
    expect((await run(patch)).state).toBe("review");
  expect(queries).toHaveLength(0);
});
test("rejects conflicting metadata, price, side, owner, time, expiration and asset mapping", async () => {
  const { data, order, run } = await setup();
  const original = { ...order };
  for (const patch of [
    { id: peer },
    { market: peer },
    { owner: other },
    { maker_address: other },
    { asset_id: "222" },
    { outcome: "Down" },
    { side: "SELL" },
    { price: "0.61" },
    { original_size: "8.34" },
    { size_matched: "8.34" },
    { order_type: "GTC" },
    { expiration: "0" },
    { expiration: String(t + 180) },
    { created_at: t - 100 },
  ]) {
    Object.assign(order, original, patch);
    expect((await run()).state).toBe("review");
  }
  Object.assign(order, original);
  data.tokens[0].t = "222";
  expect((await run()).state).toBe("review");
});
test("never counts another maker's quantities, duplicate trades or a taker amount over limit", async () => {
  const { data, run } = await setup();
  for (const patch of [
    { maker_address: other },
    { owner: other },
    { asset_id: "222" },
    { side: "SELL" },
    { price: "0.61" },
    { price: "0.58" },
    { outcome: "Down" },
    { matched_amount: "-1" },
    { matched_amount: "0.0000001" },
  ]) {
    data.pages = [[taker, { ...maker, maker_orders: [{ ...leg, ...patch }] }]];
    expect(["review", "unavailable"]).toContain((await run()).state);
  }
  for (const fills of [
    [taker, taker],
    [taker, { ...maker, maker_orders: [leg, leg] }],
    [{ ...taker, price: "0.601" }, maker],
    [{ ...taker, trader_side: "MAKER" }, maker],
    [{ ...taker, market: peer }, maker],
    [taker, { ...maker, taker_order_id: orderId }],
  ]) {
    data.pages = [fills];
    expect((await run()).state).toBe("review");
  }
});

test("a partially filled Down order retains exact sub-cent principal after expiration", async () => {
  const { data, order, run } = await setup();
  Object.assign(order, {
    asset_id: "222",
    outcome: "Down",
    status: "EXPIRED",
    size_matched: "0.123456",
  });
  data.pages = [
    [
      {
        ...taker,
        asset_id: "222",
        outcome: "Down",
        size: "0.123456",
        price: "0.5123",
      },
    ],
  ];
  expect(await run({ assetId: "222", side: -1 })).toEqual({
    state: "closed",
    filled: 0.123456,
    paid: (123456 * 5123) / 1e10,
  });
});
test("a linked trade for a different order is conflicting evidence even when the rest matches", async () => {
  const { data, order, run } = await setup();
  const unrelated = {
    ...taker,
    id: "11111111-1111-4111-8111-444444444444",
    taker_order_id: peer,
  };
  data.pages = [[unrelated, taker, maker]];
  expect(await run()).toEqual({ state: "closed", filled: 8.33, paid: 4.948 });
  order.associate_trades = [unrelated.id];
  expect((await run()).state).toBe("review");
});

test("pre-open reads require a separate, strictly pre-open claim", async () => {
  const { run, queries, order, data } = await setup();
  expect((await run({ claimed: t - 2 })).state).toBe("review");
  for (const claimed of [t - 21, t, t + 2])
    expect((await run({ preOpen: true, claimed })).state).toBe("review");
  expect(queries).toHaveLength(0);
  order.created_at = t - 20;
  order.status = "CANCELED";
  order.size_matched = "0";
  data.pages = [[]];
  expect(await run({ preOpen: true, claimed: t - 20 })).toEqual({
    state: "closed",
    filled: 0,
    paid: 0,
  });
  order.created_at = t - 2;
  expect(await run({ preOpen: true, claimed: t - 2 })).toEqual({
    state: "closed",
    filled: 0,
    paid: 0,
  });
});

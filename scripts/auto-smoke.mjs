// Offline end-to-end smoke test for the compiled Worker + Live Engine v3.0 route contract.
import assert from "node:assert/strict";
import worker from "../dist/server/index.js";
import { openDatabase } from "./sqlite.mjs";

const db = openDatabase();
const env = { DB: db, PULSE_OWNER_EMAIL: "owner@pulse.invalid" };
const originalFetch = globalThis.fetch;
const t = Math.floor(Date.now() / 300000) * 300;
const cid = "0x" + "aa".repeat(32);

try {
  globalThis.fetch = async (url) => {
    const u = new URL(String(url));
    if (u.hostname === "gamma-api.polymarket.com") {
      const slug = `btc-updown-5m-${t}`;
      const startTime = new Date(t * 1000).toISOString();
      const endDate = new Date((t + 300) * 1000).toISOString();
      return Response.json([
        {
          slug,
          active: true,
          closed: false,
          startTime,
          endDate,
          markets: [
            {
              slug,
              active: true,
              closed: false,
              enableOrderBook: true,
              acceptingOrders: true,
              conditionId: cid,
              eventStartTime: startTime,
              endDate,
              version: "v2",
              negRisk: false,
              orderMinSize: 5,
              positionIds: ["111", "222"],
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
            },
          ],
        },
      ]);
    }
    if (u.hostname === "clob.polymarket.com" && u.pathname === "/book") {
      return Response.json({
        market: cid,
        asset_id: u.searchParams.get("token_id"),
        timestamp: Date.now(),
        tick_size: "0.01",
        bids: [{ price: "0.60", size: "120" }],
        asks: [{ price: "0.62", size: "180" }],
      });
    }
    throw new Error("Unexpected fetch: " + u.href);
  };

  // Public read-only market endpoint returns validated v2 snapshot.
  const mktRes = await worker.fetch(
    new Request("https://pulse.local/api/live/market"),
    env,
    { waitUntil() {} },
  );
  assert.equal(mktRes.status, 200);
  const mkt = await mktRes.json();
  assert.equal(mkt.conditionId, cid);
  assert.equal(mkt.upAssetId, "111");
  assert.equal(mkt.downAssetId, "222");

  // Legacy browser-side ledger write must be cleanly rejected in favor of Live Engine v3.0.
  const writeRes = await worker.fetch(
    new Request("https://pulse.local/api/live/ledger", {
      method: "POST",
      headers: {
        Origin: "https://pulse.local",
        "X-Pulse5": "1",
        "Content-Type": "application/json",
        "oai-authenticated-user-id": "owner-1",
        "oai-authenticated-user-email": "owner@pulse.invalid",
      },
      body: JSON.stringify({ op: "reserve" }),
    }),
    env,
    { waitUntil() {} },
  );
  assert.equal(writeRes.status, 409);

  // Read-only list still responds cleanly for backwards compatibility.
  const listRes = await worker.fetch(
    new Request("https://pulse.local/api/live/ledger", {
      method: "POST",
      headers: {
        Origin: "https://pulse.local",
        "X-Pulse5": "1",
        "Content-Type": "application/json",
        "oai-authenticated-user-id": "owner-1",
        "oai-authenticated-user-email": "owner@pulse.invalid",
      },
      body: JSON.stringify({ op: "list", account: "ab".repeat(32) }),
    }),
    env,
    { waitUntil() {} },
  );
  assert.equal(listRes.status, 200);
  const list = await listRes.json();
  assert.deepEqual(list, {
    rows: [],
    today: 0,
    sequence: { status: "ready", step: 1, revision: "" },
  });

  console.log("Auto smoke v3 passed: public market snapshot + legacy browser write guard");
} finally {
  globalThis.fetch = originalFetch;
  db.close();
}

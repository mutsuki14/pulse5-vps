// Exercise the compiled Worker with isolated SQLite, a simulated clock and no network.
import assert from "node:assert/strict";
import worker from "../dist/server/index.js";
import { openDatabase } from "./sqlite.mjs";

const db = openDatabase();
const originalNow = Date.now,
  originalFetch = globalThis.fetch;
const first = 1_800_000_000;
let t = first,
  now = t + 5,
  tradeAge = 1,
  staleUsd = false,
  neutral = false;
const origin = "https://pulse.invalid";
const env = {
  DB: {
    ...db,
    prepare: (sql) => db.prepare(sql.replaceAll("unixepoch()", String(now))),
  },
  GEMINI_API_KEY: "local-fixture-only",
  PULSE_OWNER_EMAIL: "owner@pulse.invalid",
};
const inputs = [],
  unexpected = [];
const primaryTicker =
  "https://api.exchange.coinbase.com/products/BTC-USD/ticker";
const google = "https://generativelanguage.googleapis.com/v1beta/decisions";
const gateSpot = "https://api.gateio.ws/api/v4/spot/";
const sources = [
  ["kraken", "bitstamp"],
  ["bitstamp", "gate"],
  ["gate", "kraken"],
];
const primarySlot = first + sources.length * 300;

// Distinct opening signals and quotes. Flat OHLC in the neutral case.
function candles(venue) {
  const price = { kraken: 48_000, bitstamp: 49_000, gate: 51_000 }[venue];
  const movement = { kraken: 2, bitstamp: -2, gate: -2.5 }[venue];
  return Array.from({ length: 90 }, (_, i) => {
    const at = Math.floor(now / 60) * 60 - (89 - i) * 60;
    const c = price + (Math.floor(at / 120) % 2);
    const sig = at === t - 60 && !neutral;
    const o = c - (sig ? movement : 0);
    const h = Math.max(o, c) + (sig && movement > 0 ? 0 : 1),
      l = Math.min(o, c) - (sig && movement < 0 ? 0 : 1);
    if (venue === "gate")
      return [at, c * 0.25, c, h, l, o, 0.25, at + 60 <= now].map(String);
    return venue === "kraken"
      ? [at, o, h, l, c, c, 1, 5]
      : { timestamp: at, open: o, high: h, low: l, close: c, volume: 1 };
  });
}

async function mockFetch(url, options) {
  const u = new URL(url),
    date = now - (staleUsd ? 21 : tradeAge);
  if (
    u.hostname === "api.kraken.com" &&
    u.searchParams.get("pair") === "XBTUSD"
  ) {
    const rows = u.pathname.endsWith("/OHLC")
      ? candles("kraken")
      : [[48000, 0.1, date, "b", "m", "", 1]];
    return Response.json({ error: [], result: { XXBTZUSD: rows } });
  }
  if (u.hostname === "www.bitstamp.net" && u.pathname.endsWith("/btcusd/"))
    return Response.json(
      u.pathname.includes("/ohlc/")
        ? { data: { pair: "BTC/USD", ohlc: candles("bitstamp") } }
        : [{ date, price: 49000, tid: 2 }],
    );
  if (
    String(url) ===
    gateSpot + "candlesticks?currency_pair=BTC_USDT&interval=1m&limit=240"
  )
    return Response.json(candles("gate"));
  if (String(url) === gateSpot + "trades?currency_pair=BTC_USDT&limit=5")
    return Response.json([
      {
        id: "50001",
        currency_pair: "BTC_USDT",
        create_time: String(now - tradeAge),
        create_time_ms: String((now - tradeAge) * 1000) + ".125",
        price: "51000",
        amount: "0.01",
        side: "buy",
      },
    ]);
  if (String(url) === primaryTicker && t === primarySlot)
    return Response.json({
      time: new Date(date * 1000).toISOString(),
      price: "50000",
    });
  if (String(url) === google) {
    const payload = JSON.parse(options.body);
    inputs.push(JSON.parse(payload.input));
    assert.doesNotMatch(options.body, /USD|\bgate\b|Coinbase|Kraken|Bitstamp/i);
    assert.equal(options.headers["x-goog-api-key"], env.GEMINI_API_KEY);
    assert.equal(payload.model, "gemini-decision-2");
    return Response.json({
      answers: {
        direction: {
          type: "choice",
          choice: "support",
          confidence: 0.9,
          probabilities: { support: 0.9, conflict: 0.05, uncertain: 0.05 },
        },
        high_risk: { type: "noul", noul: 0.03, confidence: 0.97 },
      },
    });
  }
  unexpected.push(String(url));
  throw Error("Unexpected feed");
}

async function post(path, payload = {}, headers = {}) {
  const res = await worker.fetch(
    new Request(origin + path, {
      method: "POST",
      headers: {
        "oai-authenticated-user-email": env.PULSE_OWNER_EMAIL,
        "oai-authenticated-user-id": "owner-id",
        "X-Pulse5": "1",
        "Content-Type": "application/json",
        Origin: origin,
        "Sec-Fetch-Site": "same-origin",
        ...headers,
      },
      body: JSON.stringify(payload),
    }),
    env,
    { waitUntil() {} },
  );
  return { status: res.status, data: await res.json() };
}
const review = (venue, headers) =>
  post("/api/review", { t, mode: "base", venue }, headers);
async function reference(venue) {
  const res = await post("/api/reference?venue=" + venue);
  assert.equal(res.status, 200);
  assert.equal(res.data.venue, venue);
  assert.ok(res.data.ready);
  return res.data;
}
function frozen({ z, slow, correction, score, features }) {
  return { direction: Math.sign(z), z, slow, correction, score, features };
}

try {
  Date.now = () => now * 1000;
  globalThis.fetch = mockFetch;
  // Keep the Coinbase collector offline, with no Coinbase opening at all.
  await db
    .prepare("INSERT INTO pulse_state(id,ok,lease) VALUES(1,0,?)")
    .bind(first + 2000)
    .run();
  for (const [venue, other] of sources) {
    const count = inputs.length;
    const opening = await reference(venue);
    if (venue === "gate") {
      assert.equal(opening.quote.price, 51_000);
      assert.equal(opening.bars.at(-1).v, 0.25); // Base volume in BTC.
    }
    assert.equal(opening.review, null);
    assert.ok(opening.configured && opening.canReview);
    assert.equal((await review("auto")).status, 400);
    assert.equal((await review(other)).status, 409);
    assert.equal(opening.current.picks.base.side, venue === "kraken" ? 1 : -1);
    now += 2;
    assert.equal(
      (await review(venue, { "oai-authenticated-user-id": "" })).status,
      403,
    );
    assert.equal((await review("unknown")).status, 400);
    tradeAge = 21;
    assert.equal((await review(venue)).status, 409);
    assert.equal(inputs.length, count);
    tradeAge = 1;
    now += 2;
    const decision = await review(venue);
    assert.equal(decision.status, 200);
    assert.equal(decision.data.status, "support");
    assert.deepEqual(inputs[count], frozen(opening.current));
    // Force a candle refresh, then reopen the application and switch venues.
    now = t + 32;
    const stamp = { venue, t };
    const [same, switched, state] = await Promise.all([
      reference(venue),
      reference(other),
      post("/api/state"),
    ]);
    assert.deepEqual(same.current.ai, decision.data);
    assert.equal(switched.current.ai, null);
    for (const data of [same, switched, state.data])
      assert.deepEqual(data.review, stamp);
    assert.deepEqual(state.data.rows, []);
    now += 2;
    assert.equal((await review(other)).status, 409);
    assert.equal(inputs.length, count + 1);
    t += 300;
    now = t + 5;
  }

  // All four venues are eligible, but only one may reserve this slot.
  const [kraken, bitstamp, gate] = await Promise.all([
    reference("kraken"),
    reference("bitstamp"),
    reference("gate"),
  ]);
  const coinbase = {
    ...kraken.current,
    z: 0.73,
    features: Array(12).fill(0.17),
  };
  await db
    .prepare("INSERT INTO pulse_rounds(t,body) VALUES(?,?)")
    .bind(t, JSON.stringify(coinbase))
    .run();
  await db
    .prepare("UPDATE pulse_state SET ok=1,refreshed=?,last_bar=? WHERE id=1")
    .bind(now, t)
    .run();
  const rounds = {
    kraken: kraken.current,
    bitstamp: bitstamp.current,
    gate: gate.current,
    coinbase,
  };
  const venues = Object.keys(rounds);
  now += 2;
  const race = await Promise.all(venues.map((v) => review(v)));
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 409, 409, 409]);
  const winner = venues[race.findIndex((r) => r.status === 200)];
  assert.equal(inputs.length, sources.length + 1);
  assert.deepEqual(inputs.at(-1), frozen(rounds[winner]));
  const state = (await post("/api/state")).data;
  assert.deepEqual(state.review, { t, venue: winner });
  assert.equal(state.rows.length, 1);
  assert.equal(
    state.rows[0].ai?.status ?? null,
    winner === "coinbase" ? "support" : null,
  );

  t += 300;
  now = t + 5;
  neutral = true;
  assert.equal((await reference("kraken")).current.picks.base.side, 0);
  now += 2;
  assert.equal((await review("kraken")).status, 409);
  neutral = false;
  assert.notEqual((await reference("bitstamp")).current.picks.base.side, 0);
  now = t + 55;
  assert.equal((await review("bitstamp")).status, 409);

  // With both USD references stale, auto selection can use the USDT venue.
  t += 300;
  now = t + 5;
  staleUsd = true;
  const fallback = await post("/api/reference?venue=auto");
  assert.equal(fallback.status, 200);
  assert.equal(fallback.data.venue, "gate");
  assert.equal(fallback.data.ready, true);
  assert.equal(fallback.data.quote.price, 51_000);
  assert.equal(inputs.length, sources.length + 1);
  assert.deepEqual(unexpected, []);
  console.log(
    "Venue review checks passed: Gate.io BTC/USDT fallback, frozen inputs, freshness, authorization, shared slot, source isolation and deadline",
  );
} finally {
  globalThis.fetch = originalFetch;
  Date.now = originalNow;
  db.close();
}

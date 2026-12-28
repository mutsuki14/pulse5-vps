// Local Worker + temporary SQLite only. No live API keys or outbound requests.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import worker from "../dist/server/index.js";
import { openDatabase } from "./sqlite.mjs";
const db = openDatabase();
const originalNow = Date.now,
  originalFetch = globalThis.fetch;
const t = 1800000000;
let now = t + 5;
const fake = randomBytes(24).toString("hex");
const other = randomBytes(24).toString("hex");
const origin = "https://pulse.local";
const headers = {
  "oai-authenticated-user-email": "Owner@pulse.invalid",
  "oai-authenticated-user-id": "owner-id",
  "X-Pulse5": "1",
  "Content-Type": "application/json",
  Origin: origin,
  "Sec-Fetch-Site": "same-origin",
};
const env = {
  DB: {
    ...db,
    // Match the simulated clock in the Worker's atomic deadline guard.
    prepare(sql) {
      return db.prepare(sql.replaceAll("unixepoch()", String(now)));
    },
  },
  PULSE_OWNER_EMAIL: "owner@pulse.invalid",
  PULSE_GEMINI_WRAP_KEY: randomBytes(32).toString("hex"),
};
const inputs = [];
let bad = false;
const request = async (path, body, override = {}, base = origin) => {
  const r = await worker.fetch(
    new Request(base + path, {
      method: body ? "POST" : "GET",
      headers: { ...headers, ...override },
      body: body ? JSON.stringify(body) : undefined,
    }),
    env,
    { waitUntil() {} },
  );
  const raw = await r.text();
  for (const privateValue of [
    fake,
    other,
    env.PULSE_GEMINI_WRAP_KEY,
    "sensitive-response",
    "owner-id",
    "owner@pulse.invalid",
  ])
    assert.ok(!raw.includes(privateValue));
  assert.match(r.headers.get("Cache-Control"), /no-store/);
  return [r.status, JSON.parse(raw)];
};
const api = (body, override, base) =>
  request("/api/gemini", body, override, base);
const connect = { action: "connect", key: fake };
const test = { action: "test" };
const disconnect = { action: "disconnect" };
try {
  Date.now = () => now * 1000;
  globalThis.fetch = async (url, options) => {
    if (
      String(url) ===
      "https://api.exchange.coinbase.com/products/BTC-USD/ticker"
    )
      return Response.json({
        time: new Date(Date.now()).toISOString(),
        price: "49000",
      });
    assert.equal(
      String(url),
      "https://generativelanguage.googleapis.com/v1beta/decisions",
    );
    const input = JSON.parse(options.body);
    assert.equal(input.model, "gemini-decision-2");
    assert.equal(options.headers["x-goog-api-key"], bad ? other : fake);
    inputs.push(input.input);
    if (bad)
      return Response.json({ error: "sensitive-response" }, { status: 403 });
    return Response.json({
      answers: input.questions.color
        ? {
            color: {
              type: "choice",
              choice: "blue",
              confidence: 0.9,
              probabilities: { blue: 0.9, red: 0.1 },
            },
            circle: { type: "noul", noul: 0.9, confidence: 0.9 },
          }
        : {
            direction: {
              type: "choice",
              choice: "support",
              confidence: 0.9,
              probabilities: { support: 0.9, conflict: 0.05, uncertain: 0.05 },
            },
            high_risk: { type: "noul", noul: 0.02, confidence: 0.98 },
          },
    });
  };
  for (const override of [
    { "oai-authenticated-user-email": "other@pulse.invalid" },
    { "oai-authenticated-user-id": "" },
    { Origin: "https://other.invalid" },
    { "X-Pulse5": "" },
    { "Sec-Fetch-Site": "cross-site" },
  ])
    assert.equal((await api(connect, override))[0], 403);
  assert.equal((await api(connect, {}, "http://pulse.local"))[0], 403);
  assert.equal(
    (await api(undefined, { "oai-authenticated-user-id": "" }))[0],
    403,
  );
  assert.deepEqual(await api(), [
    200,
    { source: "none", canSave: true, verifiedAt: null },
  ]);
  assert.equal((await api({ action: "connect", key: "bad" }))[0], 400);
  assert.equal((await api(test))[0], 412);
  assert.equal((await request("/api/review", { mode: "base", t }))[0], 412);
  assert.equal(inputs.length, 0);
  const pair = await Promise.all([api(connect), api(connect)]);
  assert.deepEqual(pair.map((r) => r[0]).sort(), [200, 429]);
  assert.deepEqual(inputs, ["A blue circle."]);
  const saved = { source: "saved", canSave: true, verifiedAt: now };
  assert.deepEqual(await api(), [200, saved]);
  assert.equal(
    (await api(undefined, { "oai-authenticated-user-id": "different-id" }))[1]
      .source,
    "none",
  );
  const stored = await db.prepare("SELECT * FROM pulse_gemini").first();
  assert.ok(stored.box && !JSON.stringify(stored).includes(fake));
  now += 11;
  bad = true;
  assert.deepEqual(await api({ ...connect, key: other }), [
    422,
    { error: "denied" },
  ]);
  assert.deepEqual(await api(), [200, saved]);
  bad = false;
  now += 11;
  assert.deepEqual(await api(test), [200, { ...saved, verifiedAt: now }]);
  const active = {
    t,
    ai: null,
    source: "live",
    z: 0.75,
    slow: 1,
    score: 0.75,
    correction: 0.2,
    features: Array(12).fill(0.2),
    picks: { base: { side: 1 } },
  };
  await db
    .prepare("INSERT INTO pulse_rounds(t,body) VALUES(?,?)")
    .bind(t, JSON.stringify(active))
    .run();
  await db
    .prepare(
      "INSERT INTO pulse_state(id,refreshed,ok,stored,last_bar,lease) VALUES(1,?,1,1,?,?)",
    )
    .bind(now, t, now + 15)
    .run();
  const state = (await request("/api/state", {}))[1];
  assert.ok(state.configured && state.canReview);
  const payload = { mode: "base", t };
  assert.equal(
    (
      await request("/api/review", payload, {
        "oai-authenticated-user-email": "",
      })
    )[0],
    403,
  );
  assert.equal(inputs.length, 3);
  const results = await Promise.all([
    request("/api/review", payload),
    request("/api/review", payload),
  ]);
  assert.deepEqual(results.map((x) => x[0]).sort(), [200, 409]);
  assert.equal(inputs.length, 4);
  assert.deepEqual(Object.keys(JSON.parse(inputs[3])).sort(), [
    "correction",
    "direction",
    "features",
    "score",
    "slow",
    "z",
  ]);
  assert.equal(
    (await request("/api/state", {}))[1].rows[0].ai.status,
    "support",
  );
  assert.equal((await api(disconnect))[1].source, "none");
  assert.equal(await db.prepare("SELECT * FROM pulse_gemini").first(), null);
  assert.equal((await request("/api/state", {}))[1].configured, false);
  env.GEMINI_API_KEY = fake;
  assert.equal((await api())[1].source, "env");
  assert.equal((await api(disconnect))[0], 409);
  assert.equal((await api(connect))[0], 409);
  assert.equal((await api(test))[0], 200);
  assert.equal(inputs.length, 5);
  console.log(
    "Gemini Worker checks passed (isolated mock): owner, same-origin, test, save, replace failure, read, review once, disconnect and environment key",
  );
} finally {
  globalThis.fetch = originalFetch;
  Date.now = originalNow;
  db.close();
}

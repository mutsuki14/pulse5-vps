import assert from "node:assert/strict";
import { openDatabase } from "./sqlite.mjs";
import worker from "../dist/server/index.js";
import { gunzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
const replay = JSON.parse(
  gunzipSync(readFileSync("dist/client/assets/replay-20261226.bin")).toString(),
);
assert.equal(replay.length, 38843);
const first = replay.at(-1).t + 300;
const jobs = [];
const db = openDatabase();
const ctx = {
  waitUntil(job) {
    jobs.push(job);
  },
};
const env = { DB: db };
const request = (path, post = false, headers = {}, body = {}) =>
  worker.fetch(
    new Request(
      "https://pulse.local" + path,
      post
        ? {
            method: "POST",
            headers: { "X-Pulse5": "1", ...headers },
            body: JSON.stringify(body),
          }
        : {},
    ),
    env,
    ctx,
  );
const get = async (path, post = false) => {
  const res = await request(path, post);
  assert.equal(res.status, 200, path);
  return res.json();
};
for (const path of ["/", "/stats", "/history"]) {
  const r = await request(path);
  assert.ok((await r.text()).includes("Pulse5"));
}
assert.equal((await request("/api/scheduled/pulse", true)).status, 403);
assert.equal((await request("/api/review", true)).status, 403);
assert.equal(
  (await request("/api/state", true, { Origin: "https://other.example" }))
    .status,
  403,
);
assert.equal((await get("/api/health")).db.n, 0);
const real = process.env.FEED_LIVE === "1";
const originalNow = Date.now;
const originalFetch = globalThis.fetch;
let offline = false,
  clock = first + 7;
if (!real) {
  Date.now = () => clock * 1000;
  globalThis.fetch = async (url) => {
    if (offline) throw Error("offline");
    const u = new URL(url),
      p = u.searchParams;
    const iso = (t) => new Date(t * 1000).toISOString();
    if (u.pathname.endsWith("/candles")) {
      const lo = Number(p.get("start")),
        hi = Number(p.get("end"));
      return Response.json(
        Array.from({ length: (hi - lo) / 60 }, (_, i) => [
          lo + i * 60,
          99,
          111,
          100,
          101 + (((lo + i * 60) / 60) % 5),
          1,
        ]),
      );
    }
    if (u.pathname.endsWith("/ticker"))
      return Response.json({ price: "109", time: iso(clock) });
    assert.equal(u.hostname, "gamma-api.polymarket.com");
    return Response.json(
      p.getAll("slug").map((slug) => {
        const t = Number(slug.split("-").at(-1));
        return {
          slug,
          closed: true,
          startTime: iso(t),
          endDate: iso(t + 300),
          markets: [
            {
              slug,
              closed: true,
              eventStartTime: iso(t),
              endDate: iso(t + 300),
              resolutionStatus: "resolved",
              outcomes: ["Up", "Down"],
              outcomePrices: ["1", "0"],
            },
          ],
        };
      }),
    );
  };
}
const state = () => get("/api/state", true);
const [a, b] = await Promise.all([state(), state()]);
assert.equal(jobs.length, 1);
await Promise.all(jobs.splice(0));
const current = await state();
const health = await get("/api/health");
console.log("Snapshot after opening", health);
assert.ok(current.rows.length && current.stored && current.feedOk);
assert.ok(current.rows.every((r) => r.t >= first && r.source !== "archive"));
assert.equal(current.configured, false);
assert.equal((await get("/api/chart")).bars.length > 60, true);
assert.ok((await get("/api/ticker")).quote);
if (!real) {
  const saved = current.rows[0];
  assert.equal(saved.source, "live");
  assert.equal(saved.review, null);
  const secret = crypto.randomUUID();
  env.PULSE_CRON_SECRET = secret;
  const run = () =>
    request("/api/scheduled/pulse", true, { "X-Pulse-Cron": secret });
  clock = first + 68;
  assert.equal((await run()).status, 200);
  const updated = (await state()).rows[0];
  assert.ok(updated.review);
  assert.deepEqual(updated.picks, saved.picks);
  clock = first + 308;
  assert.equal((await run()).status, 200);
  const end = await state();
  assert.equal(end.rows.length, 2);
  assert.equal(end.rows[0].official.side, 1);
  assert.equal((await run()).status, 200);
  assert.equal((await get("/api/health")).db.n, 2);
  offline = true;
  clock += 320;
  assert.equal((await run()).status, 503);
  const delayed = await state();
  assert.equal(delayed.feedOk, false);
  assert.equal(delayed.rows.length, 2);
}
await Promise.all(jobs);
globalThis.fetch = originalFetch;
Date.now = originalNow;
db.close();
console.log("Worker checks passed", real ? "public feeds" : "offline fixtures");

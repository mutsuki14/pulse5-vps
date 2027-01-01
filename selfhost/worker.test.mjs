import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openDatabase } from "../scripts/sqlite.mjs";

const { test } = process.env.VITEST
  ? await import("vitest")
  : await import("node:test");
async function loadWorker() {
  const tmp = mkdtempSync(join(tmpdir(), "pulse-test-"));
  try {
    copyFileSync(
      new URL("./worker.mjs", import.meta.url),
      join(tmp, "worker.mjs"),
    );
    writeFileSync(
      join(tmp, "app.mjs"),
      `export default {async fetch(req, env) {
      return Response.json({headers:Object.fromEntries(req.headers),body:await req.text(),
        owner:env.PULSE_OWNER_EMAIL,wrap:env.PULSE_GEMINI_WRAP_KEY,env:Object.keys(env)});
    }}`,
    );
    return (await import(pathToFileURL(join(tmp, "worker.mjs")).href)).default;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
const worker = await loadWorker();
const origin = "https://private.example",
  admin = "ab".repeat(32);
const spoof = {
  "oai-authenticated-user-id": "hacker",
  "oai-authenticated-user-email": "admin@fake.invalid",
  authorization: "Bearer bad",
  "x-forwarded-host": "evil.invalid",
  "x-pulse-cron": "bad",
};

function fixture() {
  const DB = openDatabase();
  const env = {
    DB,
    PULSE_ADMIN_KEY: admin,
    ASSETS: {
      fetch: (req) =>
        Response.json({
          url: req.url,
          headers: Object.fromEntries(req.headers),
        }),
    },
  };
  const get = (path, headers = {}, method = "GET", body) =>
    worker.fetch(
      new Request(new URL(path, origin), { headers, method, body }),
      env,
      {},
    );
  const form = (path, body, headers = {}) =>
    get(
      path,
      {
        origin,
        "content-type": "application/x-www-form-urlencoded",
        ...headers,
      },
      "POST",
      body,
    );
  const login = (extra = "", headers = {}) =>
    form("/_pulse/login", "key=" + admin + extra, headers);
  const start = async () => {
    const response = await login();
    assert.equal(response.status, 303);
    return response.headers.get("set-cookie").split(";")[0];
  };
  return { DB, env, get, form, login, start };
}

test("healthy database and HTTPS are mandatory; public health has no metadata", async () => {
  const { env, get, DB } = fixture();
  assert.deepEqual(await (await get("/_pulse/health")).json(), { ok: true });
  env.BACKGROUND = { healthy: false };
  assert.equal((await get("/_pulse/health")).status, 503);
  env.BACKGROUND.healthy = true;
  assert.deepEqual(await (await get("/_pulse/health")).json(), { ok: true });
  assert.equal(
    (await get("http://private.example/", { "x-forwarded-proto": "https" }))
      .status,
    403,
  );
  await DB.prepare("DROP TABLE pulse_live_orders").run();
  assert.equal((await get("/_pulse/health")).status, 503);
  env.PULSE_ADMIN_KEY = admin.toUpperCase();
  assert.equal((await get("/")).status, 503);
  DB.close();
});
test("spoofed owner and proxy headers cannot open protected resources", async () => {
  const { get, form, DB } = fixture();
  for (const path of [
    "/api/gemini",
    "/api/live/market",
    "/pulse.png",
    "/assets/test.js",
  ]) {
    assert.equal((await get(path, spoof)).status, 401);
  }
  const page = await get("/live", spoof);
  assert.equal(page.headers.get("referrer-policy"), "same-origin");
  assert.match(
    page.headers.get("content-security-policy"),
    /frame-ancestors 'none'/,
  );
  assert.match(page.headers.get("cache-control"), /no-store/);
  assert.match(await page.text(), /name="next" value="\/live"/);
  const bad = await form("/_pulse/login", "key=" + "cc".repeat(32), spoof);
  assert.equal(bad.status, 401);
  assert.equal(bad.headers.get("set-cookie"), null);
  assert.doesNotMatch(await bad.text(), /c{64}/);
  DB.close();
});
test("login issues a fresh origin-bound, expiring cookie; standalone owner and wrap key are isolated", async () => {
  const { get, env, login, start, DB } = fixture();
  const response = await login("&next=/live");
  assert.equal(response.headers.get("location"), "/live");
  const set = response.headers.get("set-cookie");
  assert.match(
    set,
    /^__Host-pulse=[a-f0-9]{64}; Path=\/; Max-Age=3600; Secure; HttpOnly; SameSite=Strict$/,
  );
  const cookie = set.split(";")[0];
  assert.notEqual(
    (await DB.prepare("SELECT id FROM pulse_auth").first()).id,
    cookie.split("=")[1],
  );
  const app = await (await get("/api/gemini", { cookie, ...spoof })).json();
  assert.deepEqual(app.headers, {
    "oai-authenticated-user-id": "pulse5-selfhost-owner",
    "oai-authenticated-user-email": app.owner,
  });
  assert.match(app.wrap, /^[a-f0-9]{64}$/);
  assert.notEqual(app.wrap, admin);
  assert(!app.env.includes("PULSE_ADMIN_KEY"));
  const other = await start();
  assert.notEqual(cookie, other);
  assert.equal(
    (await (await get("/api/gemini", { cookie: other })).json()).wrap,
    app.wrap,
  );
  assert.equal(
    (await get("https://another.example/api/gemini", { cookie })).status,
    401,
  );
  assert.equal(
    (await get("/api/gemini", { cookie: cookie + "; " + other })).status,
    401,
  );
  env.PULSE_ADMIN_KEY = "dd".repeat(32);
  assert.equal((await get("/api/gemini", { cookie })).status, 401);
  env.PULSE_ADMIN_KEY = admin;
  await DB.prepare("UPDATE pulse_auth SET expires=1").run();
  assert.equal((await get("/api/gemini", { cookie })).status, 401);
  DB.close();
});
test("assets receive no user credentials, identity, custom headers or query data", async () => {
  const { get, start, DB } = fixture();
  const cookie = await start();
  assert.deepEqual(
    await (await get("/assets/bundle.js?key=bad", { cookie, ...spoof })).json(),
    { url: origin + "/assets/bundle.js", headers: {} },
  );
  for (const path of [
    "/assets/%2fsecret",
    "/app.mjs",
    "/assets/subdir/unsafe",
    "/index.html",
  ])
    assert.equal((await get(path, { cookie })).status, 404);
  DB.close();
});
test("strict POST origin, no open redirect, no CSRF on logout, immediate revocation", async () => {
  const { get, login, start, form, DB } = fixture();
  assert.equal((await login("", { origin: "null" })).status, 403);
  assert.equal(
    (await login("", { "sec-fetch-site": "same-site" })).status,
    403,
  );
  assert.equal(
    (await login("&next=//evil.invalid")).headers.get("location"),
    "/",
  );
  assert.equal((await login("&key=" + admin)).status, 401);
  assert.equal((await login("&x=" + "x".repeat(512))).status, 413);
  const cookie = await start();
  const path = "/api/live/ledger",
    headers = { cookie, "content-type": "application/json", "x-pulse5": "1" };
  assert.equal((await get(path, headers, "POST", "{}")).status, 403);
  assert.equal(
    (await get(path, { ...headers, origin, "x-pulse5": "" }, "POST", "{}"))
      .status,
    403,
  );
  assert.equal(
    (
      await form("/_pulse/logout", "", {
        origin: "https://evil.invalid",
        cookie,
      })
    ).status,
    403,
  );
  assert.equal(
    (await (await get(path, { ...headers, origin }, "POST", "{}")).json()).body,
    "{}",
  );
  const out = await form("/_pulse/logout", "", { cookie });
  assert.equal(out.status, 303);
  assert.match(out.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal((await get(path, { cookie })).status, 401);
  DB.close();
});

test("external links reach the sign-in page without disclosing any private content", async () => {
  const { get, start } = fixture();
  const cookie = await start();
  const headers = {
    cookie,
    "sec-fetch-site": "cross-site",
    "sec-fetch-mode": "navigate",
  };
  const login = await get("/live", headers);
  assert.equal(login.status, 200);
  assert.match(await login.text(), /登录私人工作台/);
  assert.equal((await get("/api/health", headers)).status, 403);
});

test("POST /api/live/ladder/step forwards authenticated step overrides to background controller", async () => {
  const { env, get, start, DB } = fixture();
  let forwarded = null;
  env.BACKGROUND = {
    healthy: true,
    active: true,
    async handle(cmd) {
      forwarded = cmd;
      return Response.json({ ok: true, step: cmd.step });
    },
  };
  const cookie = await start();
  const headers = {
    origin,
    cookie,
    "content-type": "application/json",
    "x-pulse5": "1",
  };
  const res = await get(
    "/api/live/ladder/step",
    headers,
    "POST",
    JSON.stringify({ step: 4 }),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(forwarded, {
    op: "set_ladder_step",
    step: 4,
    confirmed: true,
  });
  const bad = await get("/api/live/ladder/step", headers, "POST", "not-json");
  assert.equal(bad.status, 400);
  DB.close();
});

import assert from "node:assert/strict";
const { test } = process.env.VITEST
  ? await import("vitest")
  : await import("node:test");
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  statSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { request, createServer } from "node:http";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import {
  createLocalServer,
  localKey,
  lockDirectory,
  bindLocal,
  attachControls,
  diagnoseMarket,
} from "./local.mjs";

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "pulse-local-"));
  (t.after ?? t.onTestFinished).call(t, () =>
    rmSync(root, { recursive: true, force: true }),
  );
  return root;
}

test("login key is generated once and refuses insecure replacement", (t) => {
  const root = setup(t),
    a = localKey(root);
  assert.match(a.key, /^[0-9a-f]{64}$/);
  assert.equal(localKey(root).key, a.key);
  if (process.platform !== "win32")
    assert.equal(statSync(a.path).mode & 0o777, 0o600);
  writeFileSync(a.path, "corrupt");
  assert.throws(() => localKey(root));
  assert.equal(readFileSync(a.path, "utf8"), "corrupt");
});

async function serve(t, token = null, background = null) {
  const root = setup(t);
  mkdirSync(join(root, "public/assets"), { recursive: true });
  writeFileSync(join(root, "public/assets/demo.js"), "demo");
  writeFileSync(join(root, "public/assets/key.txt"), "private");
  const { key } = localKey(root);
  const db = {};
  const worker = {
    async fetch(req, env) {
      if (background) {
        assert.equal(env.BACKGROUND, background);
        assert.equal(env.DB, db);
      }
      const url = new URL(req.url);
      if (url.pathname === "/_pulse/login") {
        const valid =
          req.headers.get("Origin") === url.origin &&
          url.protocol === "https:" &&
          (await req.text()) === "key=" + env.PULSE_ADMIN_KEY;
        return valid
          ? new Response(null, {
              status: 303,
              headers: {
                location: "/",
                "set-cookie":
                  "__Host-pulse=protected; Secure; HttpOnly; Path=/; SameSite=Strict; Max-Age=3600",
              },
            })
          : new Response(null, { status: 401 });
      }
      if (url.pathname === "/_pulse/logout")
        return new Response(null, {
          status: 303,
          headers: {
            location: "/",
            "set-cookie":
              "__Host-pulse=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict",
          },
        });
      if (url.pathname === "/")
        return Response.json({
          session: req.headers.get("Cookie") === "__Host-pulse=protected",
          spoof: req.headers.has("oai-authenticated-user-id"),
        });
      return env.ASSETS.fetch(req);
    },
  };
  let created = 0;
  const server = createLocalServer(
    worker,
    root,
    db,
    key,
    token,
    background &&
      ((bound) => {
        assert.equal(bound, db);
        assert.equal(++created, 1);
        return background;
      }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  (t.after ?? t.onTestFinished).call(t, () => server.close());
  const port = server.address().port;
  const origin = "http://127.0.0.1:" + port;
  function send(path, headers = {}, method = "GET", body = "") {
    return new Promise((ok, bad) => {
      const r = request(
        { host: "127.0.0.1", port, path, method, headers, agent: false },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () =>
            ok({
              code: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks).toString(),
            }),
          );
        },
      );
      r.on("error", bad);
      if (body) r.write(body);
      r.end();
    });
  }
  return { send, origin, key, server };
}

test("local HTTP cookie is opaque; the worker receives an HTTPS request and only its own cookie", async (t) => {
  const { send, origin, key } = await serve(t);
  const login = await send("/_pulse/login", { origin }, "POST", "key=" + key);
  assert.equal(login.code, 303);
  assert.equal(login.headers["referrer-policy"], "same-origin");
  const set = login.headers["set-cookie"][0];
  assert.match(
    set,
    /^pulse_local_\d+=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=3600$/,
  );
  const cookie = set.split(";")[0];
  assert.deepEqual(JSON.parse((await send("/", { cookie })).body), {
    session: true,
    spoof: false,
  });
  assert.deepEqual(
    JSON.parse(
      (
        await send("/", {
          cookie: "__Host-pulse=protected",
          "oai-authenticated-user-id": "spoof",
        })
      ).body,
    ),
    { session: false, spoof: false },
  );
  const logout = await send("/_pulse/logout", { origin, cookie }, "POST");
  assert.match(logout.headers["set-cookie"][0], /Max-Age=0/);
  assert.equal(JSON.parse((await send("/", { cookie })).body).session, false);
});

test("rejects DNS rebinding, cross-origin requests and oversized chunked bodies", async (t) => {
  const { send, origin } = await serve(t);
  for (const h of [
    { host: "fake.invalid" },
    { origin: "null" },
    { origin: origin + "0" },
    { "sec-fetch-site": "same-site" },
  ])
    assert.equal((await send("/", h)).code, 403);
  assert.equal((await send("/", {}, "POST")).code, 403);
  assert.equal(
    (await send("/", { origin }, "POST", "x".repeat(16385))).code,
    413,
  );
  assert.equal(
    (await send("/", { origin, "content-length": "16385" }, "POST")).code,
    413,
  );
  assert.equal((await send("//evil.invalid/")).code, 400);
});

test("serves allowlisted public files only", async (t) => {
  const { send } = await serve(t);
  assert.equal((await send("/assets/demo.js?v=3")).body, "demo");
  for (const path of [
    "/.pulse/local-key.txt",
    "/local.mjs",
    "/assets/key.txt",
    "/assets/../private.js",
    "/%2e%2e/key",
    "/worker.mjs",
  ])
    assert.ok([400, 404].includes((await send(path)).code));
});

test("one-time launch clears the fragment first and only accepts same-origin exchange", async (t) => {
  const token = "a".repeat(64);
  const { send, origin, key } = await serve(t, token);
  const path = "/_pulse/open";
  const page = await send(path);
  assert.equal(page.code, 200);
  assert.ok(!page.body.includes(key) && !page.body.includes(token));
  assert.ok(
    page.body.indexOf("history.replaceState") <
      page.body.indexOf("await fetch"),
  );
  assert.match(page.headers["content-security-policy"], /script-src 'nonce-/);
  assert.match(page.headers["cache-control"], /no-store/);
  const headers = {
    origin,
    "content-type": "text/plain",
    "x-pulse-open": "1",
    "sec-fetch-site": "same-origin",
  };
  assert.equal(
    (await send(path, { ...headers, origin: "null" }, "POST", token)).code,
    403,
  );
  assert.equal((await send(path, { origin }, "POST", token)).code, 403);
  assert.equal((await send(path, headers, "POST", "b".repeat(64))).code, 403);
  const results = await Promise.all([
    send(path, headers, "POST", token),
    send(path, headers, "POST", token),
  ]);
  assert.deepEqual(results.map((r) => r.code).sort(), [204, 403]);
  const good = results.find((r) => r.code === 204);
  assert.equal(good.body, "");
  const cookie = good.headers["set-cookie"][0].split(";")[0];
  assert.ok(JSON.parse((await send("/", { cookie })).body).session);
  assert.equal((await send(path, headers, "POST", token)).code, 403);
});

test("expired launches require manual login", async (t) => {
  const token = "e".repeat(64);
  const { send, origin } = await serve(t, token);
  const original = Date.now;
  try {
    Date.now = () => original() + 61_000;
    const res = await send(
      "/_pulse/open",
      { origin, "content-type": "text/plain", "x-pulse-open": "1" },
      "POST",
      token,
    );
    assert.equal(res.code, 403);
    assert.ok(!res.headers["set-cookie"]);
  } finally {
    Date.now = original;
  }
});

test("an occupied port falls back to the OS and never calls the foreign listener", async (t) => {
  let touched = false;
  const foreign = createServer((_req, res) => {
    touched = true;
    res.end();
  });
  const ours = createServer();
  (t.after ?? t.onTestFinished).call(t, () => {
    foreign.close();
    ours.close();
  });
  const port = await bindLocal(foreign, 0);
  const selected = await bindLocal(ours, port);
  assert.notEqual(selected, port);
  assert.equal(ours.address().address, "127.0.0.1");
  assert.equal(ours.address().port, selected);
  assert.equal(touched, false);
});

test("a second process cannot open a parallel session in this portable folder", async (t) => {
  const root = setup(t);
  localKey(root);
  const first = await lockDirectory(root);
  try {
    assert.equal(await lockDirectory(root), null);
  } finally {
    first.close();
  }
  const next = await lockDirectory(root);
  assert.ok(next);
  next.close();
});

test("one background survives closed browser sockets, only TTY and server shutdown stop it", async (t) => {
  let stops = 0;
  const { server, send } = await serve(t, null, {
    stop() {
      ++stops;
    },
  });
  const pipe = new PassThrough();
  const print = () => {};
  assert.equal(attachControls(server, { input: pipe, print }), undefined);
  pipe.end("s\n");
  assert.equal(stops, 0);
  const input = new PassThrough();
  input.isTTY = true;
  const lines = attachControls(server, { input, print });
  for (let i = 0; i < 3; ++i) {
    assert.equal((await send("/")).code, 200);
    assert.equal(stops, 0);
  }
  input.write("other\nS\r\n");
  assert.equal(stops, 1);
  assert.equal((await send("/")).code, 200);
  input.write(" s \n");
  assert.equal(stops, 2);
  input.write("S\r");
  input.write("\n");
  assert.equal(stops, 3);
  const closed = once(server, "close");
  server.close();
  await closed;
  assert.equal(stops, 4);
  assert.ok(lines.closed);
  input.write("s\r\n");
  assert.equal(stops, 4);
});

test("O + Enter reopens /live after login expiry and creates one fresh, single-use bootstrap", async (t) => {
  const firstToken = "a".repeat(64);
  let stops = 0;
  const { server, origin, key, send } = await serve(t, firstToken, {
    stop() {
      ++stops;
    },
  });
  const input = new PassThrough();
  input.isTTY = true;
  const links = [],
    output = [];
  attachControls(server, {
    input,
    open: (url) => links.push(new URL(url)),
    print: (text) => output.push(text),
  });
  const original = Date.now;
  try {
    Date.now = () => original() + 3601_000;
    input.write("O\r\n");
    input.write("o\n");
    assert.equal(links.length, 2);
    const [previous, link] = links;
    assert.equal(link.origin, origin);
    assert.equal(link.pathname, "/_pulse/reopen");
    assert.equal(link.search, "");
    assert.match(link.hash, /^#[a-f0-9]{64}$/);
    const token = link.hash.slice(1);
    assert.notEqual(token, key);
    assert.notEqual(previous.hash, link.hash);
    const page = await send(link.pathname);
    assert.equal(page.code, 200);
    assert.match(page.body, /location\.replace\("\/live"\)/);
    assert.ok(!page.body.includes(token));
    assert.ok(
      !output.join(" ").includes(key) && !output.join(" ").includes(token),
    );
    const headers = {
      origin,
      "content-type": "text/plain",
      "x-pulse-open": "1",
    };
    const redeem = (value) => send("/_pulse/open", headers, "POST", value);
    assert.equal((await send(link.pathname, headers, "POST", token)).code, 403);
    assert.equal((await redeem(firstToken)).code, 403);
    assert.equal((await redeem(previous.hash.slice(1))).code, 403);
    const login = await redeem(token);
    assert.equal(login.code, 204);
    assert.equal((await redeem(token)).code, 403);
    const cookie = login.headers["set-cookie"][0].split(";")[0];
    assert.ok(JSON.parse((await send("/", { cookie })).body).session);
    assert.equal(stops, 0);
  } finally {
    Date.now = original;
  }
});

test("public diagnostic probes only official reads for this BTC slot, with no account data", async () => {
  for (const version of ["v1", "v2"]) {
    const urls = [],
      output = [];
    const conditionId = "0x" + "ab".repeat(32);
    const tokenId = version === "v2" ? "123" : "456";
    const send = async (url, options) => {
      urls.push({ url, options });
      const u = new URL(url);
      if (u.pathname === "/events") {
        const slug = u.searchParams.get("slug");
        return Response.json([
          {
            slug,
            markets: [
              {
                slug,
                conditionId,
                version,
                closed: false,
                positionIds: ["123", "321"],
                clobTokenIds: '["456","654"]',
              },
            ],
          },
        ]);
      }
      if (u.pathname === "/time")
        return Response.json(Math.floor(Date.now() / 1000) - 70);
      if (u.pathname === "/book")
        return Response.json({
          asset_id: tokenId,
          market: conditionId,
          bids: [],
          asks: [],
        });
      throw Error("unexpected");
    };
    await diagnoseMarket((t) => output.push(t), send);
    assert.equal(urls.length, 3);
    assert.match(
      urls[0].url,
      /^https:\/\/gamma-api\.polymarket\.com\/events\?slug=btc-updown-5m-\d{10}$/,
    );
    assert.equal(urls[1].url, "https://clob.polymarket.com/time");
    assert.equal(
      urls[2].url,
      "https://clob.polymarket.com/book?token_id=" + tokenId,
    );
    for (const { options } of urls) {
      assert.equal(options.method, "GET");
      assert.equal(options.credentials, "omit");
      assert.equal(options.redirect, "error");
      assert.equal(options.body, undefined);
      assert.deepEqual(Object.keys(options.headers), [
        "Accept",
        "Cache-Control",
      ]);
      assert.ok(options.signal instanceof AbortSignal);
    }
    assert.match(output[0], /已找到/);
    assert.match(output[1], /请检查自动校时/);
    assert.match(output[2], /收到对应场次数据/);
    assert.ok(!output.join("").includes(conditionId));
  }
});

test("terminal diagnosis does not follow arbitrary tokens or leak untrusted response content", async () => {
  for (const bad of [
    (slug) =>
      Response.json([
        {
          slug,
          markets: [
            {
              slug,
              closed: false,
              conditionId: "0x" + "b".repeat(64),
              clobTokenIds: ["123&url=private", "456"],
            },
          ],
        },
      ]),
    () => Response.json([{ slug: "wrong", markets: [] }]),
    () => new Response("<html>private</html>"),
    () => new Response("private".repeat(225000)),
  ]) {
    const urls = [],
      output = [];
    await diagnoseMarket(
      (t) => output.push(t),
      async (url) => {
        urls.push(url);
        return new URL(url).pathname === "/time"
          ? Response.json(Date.now())
          : bad(new URL(url).searchParams.get("slug"));
      },
    );
    assert.equal(urls.length, 2);
    assert.match(output[2], /跳过/);
    assert.ok(!output.join("").includes("private"));
  }
});

test("diagnoses DNS, TLS, timeout, reset and HTTP status without exposing embedded secrets", async () => {
  for (const [fail, pattern] of [
    ["ENOTFOUND", /DNS/],
    ["EAI_AGAIN", /DNS/],
    ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", /TLS/],
    ["SELF_SIGNED_CERT_IN_CHAIN", /TLS/],
    ["ERR_TLS_CERT_ALTNAME_INVALID", /TLS/],
    ["ETIMEDOUT", /超时/],
    ["ECONNRESET", /中断/],
    ["UND_ERR_CONNECT_TIMEOUT", /超时/],
    ["AbortError", /超时/],
    [403, /HTTP 403.+受限/],
    [429, /HTTP 429.+频繁/],
    [502, /HTTP 502.+平台/],
  ]) {
    const output = [];
    await diagnoseMarket(
      (t) => output.push(t),
      async () => {
        if (typeof fail === "number")
          return new Response("private", { status: fail });
        if (fail === "AbortError")
          throw new DOMException("private", "AbortError");
        const cause = new AggregateError([
          Object.assign(Error("private"), { code: fail }),
        ]);
        throw new TypeError("private", { cause });
      },
    );
    assert.match(output[0], pattern);
    assert.match(output[1], pattern);
    assert.match(output[2], /跳过/);
    assert.ok(!output.join("").includes("private"));
  }
});

test("D + Enter is read-only, single flight and never blocks an emergency stop", async (t) => {
  const input = new PassThrough();
  input.isTTY = true;
  let stops = 0,
    probes = 0;
  const { server } = await serve(t, null, {
    stop() {
      stops++;
    },
  });
  const pending = Promise.withResolvers();
  attachControls(server, {
    input,
    print() {},
    diagnose: async () => {
      probes++;
      await pending.promise;
    },
  });
  input.write("D\r\nd\ns\r\n");
  assert.equal(probes, 1);
  assert.equal(stops, 1);
  pending.resolve();
  await new Promise((r) => setImmediate(r));
  input.write("d\n");
  assert.equal(probes, 2);
  assert.equal(stops, 1);
});

test("portable launchers request OS trust and dual-stack DNS without disabling TLS", () => {
  for (const name of ["Start-Pulse5.cmd", "Start-Pulse5.command"]) {
    const script = readFileSync(join("selfhost", name), "utf8");
    assert.match(
      script,
      /--use-system-ca --dns-result-order=ipv4first --enable-network-family-autoselection/,
    );
    assert.doesNotMatch(
      script,
      /NODE_TLS_REJECT_UNAUTHORIZED=0|--use-env-proxy/,
    );
  }
});

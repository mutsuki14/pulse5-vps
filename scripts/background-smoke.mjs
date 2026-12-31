// Offline end-to-end check of the shipped local controller, auth gateway,
// feed parsers and SQLite ledger. Only the fake browser uses a real HTTP
// connection, and it addresses this test's loopback listener exclusively.
import assert from "node:assert/strict";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { unzipSync } from "fflate";

const initial = 1_800_000_000;
const day = 86_400;
const t = initial + 2 * day + 300; // First test opening beyond two full days.
let now = initial - 1;
const conditionId = "0x" + "ab".repeat(32);
const owner = "0x" + "11".repeat(20);
const wallet = "0x" + "22".repeat(20);
const address = "0x" + "33".repeat(20);
const secondWallet = "0x" + "44".repeat(20);
const unexpected = [],
  orders = [];
let closed = 0;
const reads = { gamma: 0, books: 0, geo: 0, permissions: 0 };
const plan = {
  source: "gate",
  mode: "base",
  stakes: [500, 350, 400, 500, 600, 700, 800, 900],
  daily: 8000,
  limit: 7000,
};
const prepare = { op: "prepare", owner, wallet, country: "JP" };
const permissionUrl = "https://clob.polymarket.com/auth/ban-status/closed-only";

async function makeSigner(user, deposit) {
  assert.equal(user, owner);
  assert([wallet, secondWallet].includes(deposit));
  return {
    address,
    close() {
      closed++;
    },
    async connect(validUntil) {
      return {
        owner,
        wallet: deposit,
        sessionAddress: address,
        validUntil,
        balance: 100,
        async refresh() {
          // Emulate the signed account read only when the bundled controller
          // asks for it. The website response is independent of this result.
          assert.equal(globalThis.fetch, fixture);
          const response = await fetch(permissionUrl, {
            headers: { POLY_ADDRESS: address },
          });
          assert.equal(response.status, 200);
          this.closeOnly = (await response.json()).closed_only;
          assert.equal(this.closeOnly, false);
        },
        async buy(order, guard) {
          await guard();
          assert.equal(this.closeOnly, false);
          assert(reads.permissions >= 2);
          orders.push(order);
          return { status: "matched", orderId: "simulated-fill" };
        },
      };
    },
  };
}

async function fixture(input, init) {
  const url = new URL(input?.url ?? input);
  if ((init?.method ?? input?.method ?? "GET") === "GET") {
    if (url.href === "https://polymarket.com/api/geoblock") {
      reads.geo++;
      return Response.json({ blocked: true, country: "JP" });
    }
    if (url.href === permissionUrl) {
      assert.equal(new Headers(init?.headers).get("POLY_ADDRESS"), address);
      reads.permissions++;
      return Response.json({ closed_only: false });
    }
    if (
      url.origin === "https://api.gateio.ws" &&
      url.searchParams.get("currency_pair") === "BTC_USDT"
    ) {
      if (url.pathname === "/api/v4/spot/candlesticks")
        return Response.json(
          Array.from({ length: 120 + Math.floor((now - t) / 60) }, (_, i) => {
            const o = 50000 + (i % 7);
            const signalBar = i === 118;
            // Clean bullish body on the final closed minute produces a v2.0 base Up signal.
            return [
              t - (119 - i) * 60,
              50000,
              signalBar ? o + 10 : o + 1,
              signalBar ? o + 10 : o + 2,
              signalBar ? o - 2 : o - 1,
              o,
              1,
              i === 119 + Math.floor((now - t) / 60) ? "false" : "true",
            ];
          }),
        );
      if (url.pathname === "/api/v4/spot/trades")
        return Response.json([
          {
            currency_pair: "BTC_USDT",
            id: 8,
            price: "50003",
            create_time: now - 1,
            create_time_ms: (now - 1) * 1000,
          },
        ]);
    }
    if (
      url.href ===
      "https://gamma-api.polymarket.com/events?slug=btc-updown-5m-" + t
    ) {
      reads.gamma++;
      const common = {
        slug: "btc-updown-5m-" + t,
        active: true,
        closed: false,
        endDate: new Date((t + 300) * 1000).toISOString(),
      };
      const startTime = new Date(t * 1000).toISOString();
      return Response.json([
        {
          ...common,
          startTime,
          markets: [
            {
              ...common,
              conditionId,
              eventStartTime: startTime,
              version: "v2",
              negRisk: false,
              enableOrderBook: true,
              acceptingOrders: true,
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
            },
          ],
        },
      ]);
    }
    if (url.origin + url.pathname === "https://clob.polymarket.com/book") {
      reads.books++;
      return Response.json({
        market: conditionId,
        asset_id: url.searchParams.get("token_id"),
        timestamp: now * 1000,
        tick_size: "0.01",
        min_order_size: "5",
        neg_risk: false,
        bids: [{ price: now < t + 55 ? "0.73" : "0.68", size: "100" }],
        asks: [{ price: now < t + 55 ? "0.75" : "0.69", size: "100" }],
      });
    }
  }
  unexpected.push(url.origin + url.pathname);
  throw Error("Unexpected network request");
}

const cwd = process.cwd();
const root = mkdtempSync(join(tmpdir(), "pulse5-background-"));
const http = globalThis.fetch,
  clock = Date.now;
let server, db, controller;
try {
  const zip = unzipSync(
    readFileSync("dist/client/assets/Pulse5-Windows-Lite.zip"),
  );
  const mac = unzipSync(
    readFileSync("dist/client/assets/Pulse5-Mac-Lite.zip"),
    {
      filter: ({ name }) =>
        name.startsWith("Pulse5-Mac/app/") && name.endsWith(".mjs"),
    },
  );
  const prefix = "Pulse5-Windows/app/";
  for (const [path, body] of Object.entries(zip)) {
    if (!path.startsWith(prefix)) continue;
    const file = path.slice(prefix.length);
    if (!/^(?:[a-z]+\.mjs|drizzle\/[a-z0-9_]+\.sql)$/.test(file)) continue;
    if (file.endsWith(".mjs"))
      assert.deepEqual(
        body,
        mac["Pulse5-Mac/app/" + file],
        file + " must match across Windows and Mac",
      );
    const target = join(root, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
  }
  process.chdir(root);
  globalThis.fetch = fixture;
  Date.now = () => now * 1000;
  const load = (name) => import(pathToFileURL(join(root, name)).href);
  const { createLocalServer, localKey, attachControls } =
    await load("local.mjs");
  const { default: worker } = await load("worker.mjs");
  const { openDatabase } = await load("sqlite.mjs");
  const { createBackground } = await load("background.mjs");
  const { key } = localKey(root);
  db = openDatabase(".pulse/local.sqlite");
  const launch = "b".repeat(64);
  server = createLocalServer(worker, root, db, key, launch, (database) => {
    controller = createBackground(database, { makeSigner });
    return controller;
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const input = new PassThrough();
  input.isTTY = true;
  let reopen;
  attachControls(server, {
    input,
    print() {},
    open(url) {
      reopen = new URL(url);
    },
  });
  const consume = (body) =>
    http(origin + "/_pulse/open", {
      method: "POST",
      redirect: "error",
      body,
      headers: { origin, "content-type": "text/plain", "x-pulse-open": "1" },
    });
  const login = async (token) => {
    const res = await consume(token);
    assert.equal(res.status, 204);
    return res.headers.get("set-cookie").split(";")[0];
  };
  let cookie = "";
  async function command(
    body,
    expected = 200,
    path = "background",
    headers = {},
  ) {
    const response = await http(origin + "/api/live/" + path, {
      method: "POST",
      redirect: "error",
      body: JSON.stringify(body),
      headers: {
        origin,
        cookie,
        "x-pulse5": "1",
        "content-type": "application/json",
        ...headers,
      },
    });
    const text = await response.text();
    assert.equal(response.status, expected, body.op + " " + text.slice(0, 140));
    return expected === 200 ? JSON.parse(text) : null;
  }
  const status = { op: "status" },
    stop = { op: "stop" };
  await command(prepare, 401);
  cookie = await login(launch);
  await command(prepare, 403, "background", {
    origin: "https://cross-site.invalid",
  });
  await command(prepare, 403, "background", { "x-pulse5": "0" });
  assert.equal((await command(status)).phase, "idle");
  const ticket = await command(prepare);
  assert.equal(ticket.address, address);
  assert(ticket.token);
  const prepared = await command(status);
  assert.equal(prepared.phase, "prepared");
  assert(!JSON.stringify(prepared).includes(ticket.token));
  const start = {
    op: "start",
    ...ticket,
    plan,
    // An unbounded job relies on the platform grant. A naïve setTimeout
    // overflows at about 25 days, so use a realistic 90-day expiration.
    validUntil: now + 90 * day,
    confirmed: true,
    continuous: true,
    cycleAfterEight: true,
    step: 1,
    revision: "",
  };
  // Omission is what the 24-hour v15 client actually sent. Do not silently
  // upgrade that previous confirmation to an open-ended authorization.
  await command({ ...start, continuous: undefined }, 409);
  await command({ ...start, continuous: false }, 409);
  await command({ ...start, cycleAfterEight: undefined }, 409);
  await command({ ...start, cycleAfterEight: false }, 409);
  assert.equal((await command(status)).phase, "prepared");
  await command({ ...start, confirmed: false }, 409);
  await command({ ...start, token: "wrong-ticket" }, 409);
  const running = await command(start);
  assert.equal(running.phase, "running");
  assert.equal(running.end, start.validUntil);
  assert.equal(running.first, initial);
  assert(reads.geo >= 2);
  assert(reads.permissions > 0);
  // A pause holds the existing session. A stale tab or a request without
  // explicit confirmation cannot resume it. No second wallet ticket is used.
  const paused = await command({ op: "pause", session: address });
  assert.equal(paused.paused, true);
  const resume = { op: "resume", session: address, pausedAt: paused.pausedAt };
  await command(resume, 409);
  assert.equal((await command(status)).paused, true);
  const late = { min: 6500, until: 180 };
  assert.equal(db.configureLateEntry(false), false);
  const runningAgain = await command({ ...resume, confirmed: true, late });
  assert.equal(db.configureLateEntry(false), true);
  assert.deepEqual(runningAgain.plan, { ...plan, late });
  assert.equal(runningAgain.first, initial);
  assert.equal(runningAgain.session, address);
  assert.ok(!runningAgain.paused);
  await command({ ...resume, confirmed: true }, 409);
  const beforeDisconnect = { ...reads };
  await command(start, 409);
  await command({ op: "reserve", automated: false }, 409, "ledger");
  assert.equal(orders.length, 0);
  // Close every browser connection. Simulate expiry of the one-hour web
  // login, then let the real scheduler handle an eligible slot on day three.
  server.closeAllConnections();
  now = t + 3;
  const deadline = performance.now() + 12000;
  while (performance.now() < deadline && reads.books < 2) await delay(25);
  assert.equal(orders.length, 0);
  assert.equal(reads.books, 2);
  // Now in minute three: the original frozen Gate opening has not changed.
  now = t + 125;
  const row = db.prepare(
    "SELECT t,claimed,side,venue,mode,cost,step,status,order_id FROM pulse_live_orders",
  );
  let fill;
  while (performance.now() < deadline) {
    fill = await row.first();
    if (fill?.status === "matched" || !controller.active) break;
    await delay(25);
  }
  assert.deepEqual(
    { ...fill },
    {
      t,
      claimed: t + 125,
      side: 1,
      venue: "gate",
      mode: "base",
      cost: 526,
      step: 1,
      status: "matched",
      order_id: "simulated-fill",
    },
  );
  assert.equal(orders.length, 1);
  assert(reads.geo > beforeDisconnect.geo);
  assert(reads.permissions > beforeDisconnect.permissions);
  assert.equal(orders[0].amount, 5);
  assert.equal(orders[0].assetId, "11");
  const stored = await db
    .prepare("SELECT bars FROM pulse_state WHERE id=4")
    .first();
  const round = JSON.parse(stored.bars).rounds.find((r) => r.t === t);
  assert.equal(round.source, "live");
  assert.equal(round.picks.base.side, 1);
  await command(stop, 401);
  assert(controller.active);
  input.write("o\n");
  assert.equal(reopen.origin, origin);
  assert.equal(reopen.pathname, "/_pulse/reopen");
  cookie = await login(reopen.hash.slice(1));
  assert.equal((await consume(reopen.hash.slice(1))).status, 403);
  // Display polls may cache validated market metadata, never order books.
  // The order-check path must bypass that cache.
  const baseline = { ...reads };
  for (const suffix of ["?view=1", "?view=1", ""]) {
    const quoteResponse = await http(origin + "/api/live/market" + suffix, {
      headers: { cookie },
      redirect: "error",
    });
    assert.equal(quoteResponse.status, 200);
    const quote = await quoteResponse.json();
    assert.equal(quote.t, t);
    assert.equal(quote.conditionId, conditionId);
    assert.equal(quote.up.assetId, "11");
    assert.equal(quote.down.assetId, "22");
    assert.deepEqual(quote.up.asks, [{ price: 0.69, size: 100 }]);
    assert.equal(reads.gamma, baseline.gamma + (suffix ? 1 : 2));
  }
  assert.equal(reads.books, baseline.books + 6);
  const resumed = await command(status);
  assert.equal(resumed.phase, "running");
  assert.equal(resumed.lastOrder, t);
  assert(resumed.lastOrder - resumed.started > 2 * day);
  assert.equal(resumed.end, start.validUntil);
  assert.equal(resumed.today, 526);
  assert.equal(resumed.spent, 526);
  assert.deepEqual(resumed.plan, { ...plan, late });
  assert.equal((await command(stop)).phase, "stopped");
  assert.equal(closed, 1);
  assert(!controller.active);
  // A short-lived signer expires at the next scheduler check. The strategy
  // remains armed, without a signing key, until the owner confirms renewal.
  now = t + 299;
  const second = await command({ ...prepare, wallet: secondWallet });
  assert(second.token !== ticket.token);
  const shortGrant = now + 90;
  const restarted = await command({
    ...start,
    ...second,
    validUntil: shortGrant,
  });
  assert.equal(restarted.phase, "running");
  assert.equal(restarted.end, shortGrant);
  now = shortGrant + 1;
  const releaseDeadline = performance.now() + 4500;
  while (closed < 2 && performance.now() < releaseDeadline) await delay(25);
  const waiting = await command(status);
  assert.equal(closed, 2);
  assert.equal(waiting.phase, "running");
  assert.equal(waiting.waiting, "authorization");
  assert.deepEqual(waiting.plan, plan);
  assert(controller.active);
  await command({ ...prepare, renew: true }, 409);
  const renewal = await command({
    ...prepare,
    wallet: secondWallet,
    renew: true,
  });
  const newGrant = now + 3600;
  const renewed = await command({ ...start, ...renewal, validUntil: newGrant });
  assert.equal(renewed.phase, "running");
  assert.equal(renewed.waiting, undefined);
  assert.equal(renewed.started, restarted.started);
  assert.equal(renewed.end, newGrant);
  // A renewed session can still be stopped directly at the terminal.
  input.write("s\n");
  assert.equal((await command(status)).phase, "stopped");
  assert.equal(closed, 3);
  // An explicit management logout is different from simple session expiry.
  const third = await command({ ...prepare, wallet: secondWallet });
  assert.equal(
    (await command({ ...start, ...third, validUntil: newGrant })).phase,
    "running",
  );
  const out = await http(origin + "/_pulse/logout", {
    method: "POST",
    redirect: "manual",
    headers: { origin, cookie },
  });
  assert.equal(out.status, 303);
  assert.equal(controller.active, false);
  assert.equal(closed, 4);
  await command(status, 401);
  assert.equal(orders.length, 1);
  assert.deepEqual(unexpected, []);
  console.log(
    "Windows/Mac background ZIP passed: local market route, explicit continuous consent, long and short grants, same-account renewal, disconnected browser >48h, expired login, real Gate parser, simulated JP website and CLOB account checks, simulated CLOB fill, SQLite, reopen, web and terminal stop, explicit logout.",
  );
} finally {
  server?.close();
  db?.close();
  Date.now = clock;
  globalThis.fetch = http;
  process.chdir(cwd);
  rmSync(root, { recursive: true, force: true });
}

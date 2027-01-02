// Offline end-to-end check of the shipped Live Engine v3.0 bundle (Windows/Mac Lite ZIPs),
// auth gateway, zero-REST pre-open hot path, Kill-Switch, and SQLite persistence.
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
import { pathToFileURL } from "node:url";
import { unzipSync } from "fflate";

const cwd = process.cwd();
const root = mkdtempSync(join(tmpdir(), "pulse5-v3-background-"));
const http = globalThis.fetch;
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
    if (file.endsWith(".mjs")) {
      assert.deepEqual(
        body,
        mac["Pulse5-Mac/app/" + file],
        file + " must match across Windows and Mac",
      );
    }
    const target = join(root, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
  }

  process.chdir(root);
  const load = (name) => import(pathToFileURL(join(root, name)).href);
  const { createLocalServer, localKey, attachControls } =
    await load("local.mjs");
  const { default: worker } = await load("worker.mjs");
  const { openDatabase } = await load("sqlite.mjs");
  const { createBackground } = await load("background.mjs");
  const { key } = localKey(root);
  db = openDatabase(".pulse/local.sqlite");
  const launch = "b".repeat(64);

  const slotT = 1_800_000_300;
  let fakeNowMs = (slotT - 2) * 1000;
  const cid = "0x" + "ab".repeat(32);

  server = createLocalServer(worker, root, db, key, launch, (database) => {
    controller = createBackground(database, {
      autoStartFeeds: false,
      nowMs: () => fakeNowMs,
      fetchOfficialImpl: async (slots) =>
        new Map(slots.map((t) => [t, { side: -1, start: 50000, end: 49900 }])),
      fetchImpl: async (url) => {
        if (String(url).includes("/api/geoblock")) {
          return Response.json({ country: "NZ", blocked: false });
        }
        return new Response("{}", { status: 404 });
      },
    });
    return controller;
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;

  const input = new PassThrough();
  input.isTTY = true;
  attachControls(server, { input, print() {}, open() {} });

  const openRes = await http(origin + "/_pulse/open", {
    method: "POST",
    redirect: "error",
    body: launch,
    headers: { origin, "content-type": "text/plain", "x-pulse-open": "1" },
  });
  assert.equal(openRes.status, 204);
  const cookie = openRes.headers.get("set-cookie").split(";")[0];

  async function cmd(body, expected = 200, path = "engine", headers = {}) {
    const res = await http(origin + "/api/live/" + path, {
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
    const text = await res.text();
    assert.equal(res.status, expected, body.op + " " + text.slice(0, 140));
    return expected === 200 ? JSON.parse(text) : null;
  }

  // Auth & CSRF guards
  await cmd({ op: "snapshot" }, 403, "engine", { origin: "https://evil.invalid" });
  await cmd({ op: "snapshot" }, 403, "engine", { "x-pulse5": "0" });

  // Initial standby snapshot
  const init = await cmd({ op: "snapshot" });
  assert.equal(init.version, "3.7.0");
  assert.equal(init.phase, "idle");
  assert.equal(init.executionMode, "paper");
  assert.equal(init.config.signalEngine, "v24");
  assert.equal("enablePostOpenFallback" in init.config, false);
  assert.equal("mode" in init.config, false);

  // Verify read-only GET /api/live/trng/preview works cleanly with verified HKDF-SHA512 digest.
  controller.trngPrewarmer.seedWarmFactors({
    weather: { ok: true, source: "open-meteo", tempMaxC: 2.5, forecastDateBjt: "2027-01-01" },
    drand: { ok: true, source: "drand-quicknet", round: 35334001, randomness: "a".repeat(64) },
    btcTip: { ok: true, source: "mempool.space", height: 982700, hash: "b".repeat(64) },
  });
  const trngPreviewRes = await http(origin + "/api/live/trng/preview", {
    method: "GET",
    redirect: "error",
    headers: { origin, cookie },
  });
  assert.equal(trngPreviewRes.status, 200);
  const trngSample = await trngPreviewRes.json();
  assert.equal(trngSample.algorithm, "Pulse5-TianjinTRNG");
  assert.equal(trngSample.tianjinForecastMaxTempC, 2.5);
  assert.equal(trngSample.verified, true);
  assert.ok(trngSample.side === 1 || trngSample.side === -1);

  // Seed pre-warmed slot + multi-source 1s bars & run a zero-REST paper execution tick!
  let px = 50000;
  const p60 = Array.from({ length: 60 }, (_, i) => {
    const t = slotT - (61 - i) * 60;
    const o = px;
    const c = o + Math.sin(i / 4) * 18 + 3;
    px = c;
    return { t, o, h: Math.max(o, c) + 5, l: Math.min(o, c) - 5, c, v: 25 };
  });
  controller.signalHub.seedContextBars(p60, "smoke");
  for (let i = 0; i < 58; i++) {
    const tSec = slotT - 60 + i;
    const o = p60[59].c + i * 0.58;
    const c = o + 0.58;
    fakeNowMs = tSec * 1000 + 100;
    controller.signalHub.ingestTick("coinbase", c, fakeNowMs, { o, h: c + 0.05, l: o - 0.05, v: 2 });
  }
  fakeNowMs = (slotT - 2) * 1000;
  const meta = {
    slotT,
    conditionId: cid,
    upTokenId: "11",
    downTokenId: "22",
    version: "v2",
    tickSize: 0.01,
    minOrderSize: 5,
    negRisk: false,
    fee: { rate: 0.05, exponent: 1, takerOnly: true },
  };
  controller.prewarmer.seedSlotContext({
    meta,
    slug: `btc-updown-5m-${slotT}`,
    acceptingOrders: true,
    warmedAtMs: fakeNowMs - 20_000,
    warmedInMs: 88,
  });
  controller.prewarmer.seedWarmHealth({
    clock: { synced: true, driftMs: 7, rttMs: 22, checkedAtMs: fakeNowMs, source: "binance" },
    keepAliveWarm: true,
  });
  controller.bookCache.seedBookSnapshot(slotT, "11", [{ price: 0.63, size: 100 }], [{ price: 0.65, size: 200 }]);
  controller.bookCache.seedBookSnapshot(slotT, "22", [{ price: 0.34, size: 100 }], [{ price: 0.36, size: 200 }]);

  // Must require explicit confirmation to start
  await cmd({ op: "start", executionMode: "paper", confirmed: false }, 409);
  const running = await cmd({
    op: "start",
    executionMode: "paper",
    config: {
      preset: "fast-hybrid",
      stakesUsd: [10, 20, 40, 80, 100, 100, 100, 100],
      dailySpendCapUsd: 500,
      maxOpenExposureUsd: 150,
    },
    confirmed: true,
  });
  assert.equal(running.phase, "running");
  assert.equal(running.ladder.currentStep, 1);
  assert.equal(running.ladder.currentStakeUsd, 10);
  assert.equal(running.nextSlot.side, 1);
  assert.equal(running.nextSlot.readyToFire, true);

  await controller.tick();
  const after = await cmd({ op: "snapshot" });
  assert.equal(after.orders.length, 1);
  assert.equal(after.orders[0].step, 1);
  assert.equal(after.orders[0].requestedUsd, 10);
  assert.equal(after.orders[0].status, "filled");
  assert.equal(after.orders[0].latency.hotPathRestCalls, 0);
  assert.ok(after.orders[0].latency.localTotalMs < 20);
  assert.equal(after.ladder.status, "settling");

  // Official loss settles Step 1 -> advances ladder to Step 2 ($20).
  fakeNowMs = (slotT + 330) * 1000;
  const settled = await cmd({ op: "reconcile" });
  assert.equal(settled.ladder.status, "ready");
  assert.equal(settled.ladder.currentStep, 2);
  assert.equal(settled.ladder.currentStakeUsd, 20);

  // Pause & Adjust: verify POST /api/live/ladder/step and atomic apply_and_resume keep session online.
  await cmd({ op: "pause" });
  const stepped = await cmd({ step: 3, confirmed: true }, 200, "ladder/step");
  assert.equal(stepped.ladder.currentStep, 3);
  assert.equal(stepped.ladder.currentStakeUsd, 40);
  assert.equal(stepped.ladder.manualOverride, true);
  const adjusted = await cmd({
    op: "apply_and_resume",
    config: { signalEngine: "lowstreak-20d", provisionalSettlementMode: "local_always" },
    targetLadderStep: 2,
    confirmed: true,
  });
  assert.equal(adjusted.phase, "running");
  assert.equal(adjusted.config.signalEngine, "lowstreak-20d");
  assert.equal(adjusted.config.provisionalSettlementMode, "local_always");
  assert.equal(adjusted.ladder.currentStep, 2);
  assert.equal(adjusted.ladder.currentStakeUsd, 20);

  // Pause and verify POST /api/live/ladder/reset resets cleanly back to Step 1 ($10).
  await cmd({ op: "pause" });
  const reset = await cmd({ confirmed: true }, 200, "ladder/reset");
  assert.equal(reset.ladder.currentStep, 1);
  assert.equal(reset.ladder.currentStakeUsd, 10);

  // Kill-Switch immediately blocks trading until cleared
  const killed = await cmd({ op: "kill_switch", reason: "smoke-test" });
  assert.equal(killed.phase, "killed");
  assert.equal(killed.risk.killSwitched, true);
  await cmd({ op: "resume", confirmed: true }, 409);
  await cmd({ op: "clear_kill_switch", confirmed: true });
  const stopped = await cmd({ op: "stop" });
  assert.equal(stopped.phase, "stopped");

  console.log(
    "Windows/Mac Live Engine v3.0 ZIP passed: identical bundles, auth/CSRF, 8-tier ladder progression & reset, advance next-slot prediction, zero-REST pre-open fill, Kill-Switch & stop.",
  );
} finally {
  controller?.shutdown();
  server?.close();
  db?.close();
  process.chdir(cwd);
  rmSync(root, { recursive: true, force: true });
}

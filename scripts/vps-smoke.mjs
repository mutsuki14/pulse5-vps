// Real packaged Linux VPS server and SQLite for Live Engine v3.0.
// Tests dist/vps directly when built (so release/ stays untouched until explicit release packaging).
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { openVault } from "../selfhost/vault.mjs";

const root = mkdtempSync(join(tmpdir(), "pulse5-linux-v3-"));
const state = join(root, ".pulse");
const keyFile = join(root, "recovery.key");
const script = join(root, "vps.mjs");
const mock = join(root, "offline.mjs");
const token = "S".repeat(32);

const server = createServer();
server.listen(0, "127.0.0.1");
await once(server, "listening");
const port = server.address().port;
await new Promise((resolve) => server.close(resolve));
const url = "http://127.0.0.1:" + port;

let proc,
  log = "",
  cookie = "";
const children = new Set();

async function boot(mode = "1", duplicate = false) {
  const child = spawn(process.execPath, ["--import", mock, script], {
    env: {
      PULSE_DATA_DIR: root,
      CREDENTIALS_DIRECTORY: root,
      PULSE_PORT: String(port),
      PULSE_RECOVER_SIGNER: mode,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  child.on("exit", () => children.delete(child));
  child.stdout.on("data", (x) => {
    log += String(x);
  });
  child.stderr.on("data", (x) => {
    log += String(x);
  });
  if (duplicate) {
    assert.equal((await once(child, "exit"))[0], 1);
    return;
  }
  proc = child;
  for (let n = 0; n < 100; n++) {
    if (proc.exitCode !== null)
      throw Error("Startup failed: " + log.slice(-260));
    try {
      const r = await fetch(url + "/_pulse/health", {
        signal: AbortSignal.timeout(500),
      });
      if (r.ok && (await r.json()).ok === true) return;
    } catch {}
    await delay(60);
  }
  throw Error("Startup timeout");
}

async function shutdown(signal = "SIGTERM") {
  const done = once(proc, "exit");
  proc.kill(signal);
  const [code, why] = await done;
  if (signal === "SIGKILL") assert.equal(why, signal);
  else assert.equal(code, 0);
}

async function login() {
  const key = readFileSync(join(state, "local-key.txt"), "utf8").trim();
  const res = await fetch(url + "/_pulse/login", {
    method: "POST",
    redirect: "manual",
    headers: {
      Origin: url,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ key, next: "/live" }),
  });
  assert.equal(res.status, 303);
  cookie = res.headers.get("set-cookie").split(";")[0];
  assert(!cookie.includes(key));
  const page = await (
    await fetch(url + "/live", { headers: { cookie } })
  ).text();
  assert.match(page, /meta name="pulse-vps" content="1"/);
  assert.match(page, /meta name="pulse-private"/);
  const path = page.match(/src="(\/assets\/index-[^"]+\.js)"/)?.[1];
  assert(path);
  assert.equal((await fetch(url + path, { headers: { cookie } })).status, 200);
}

const post = (body, path = "vps", headers = {}) =>
  fetch(url + "/api/live/" + path, {
    method: "POST",
    headers: {
      Origin: url,
      cookie,
      "Content-Type": "application/json",
      "X-Pulse5": "1",
      ...headers,
    },
    body: JSON.stringify(body),
  });
const get = async (path = "vps") => (await post({ op: "status" }, path)).json();

try {
  if (existsSync("dist/vps/vps.mjs")) {
    cpSync("dist/vps", root, { recursive: true });
  } else {
    execFileSync("sha256sum", ["--check", "--strict", "release/SHA256SUMS"]);
    execFileSync("tar", ["-xzf", "release/pulse5-linux.tar.gz", "-C", root]);
  }
  writeFileSync(keyFile, randomBytes(32), { mode: 0o400 });
  writeFileSync(
    mock,
    `let geoChecks = 0;
globalThis.WebSocket = class DummyWs {
  constructor() { setTimeout(() => this.onclose?.({ code: 1000 }), 50); }
  send() {}
  close() {}
};
globalThis.fetch = async (url, init) => {
  const s = String(url);
  if (s === "https://polymarket.com/api/geoblock") return Response.json({ country: "NZ", blocked: ++geoChecks <= 2 });
  if (s === "https://www.pushplus.plus/send" && JSON.parse(init.body).token === "${token}") return Response.json({ code: 200 });
  if (s.includes("clob.polymarket.com/time")) return Response.json(Math.floor(Date.now() / 1000));
  if (s.includes("data-api.binance.vision/api/v3/time")) return Response.json({ serverTime: Date.now() });
  return new Response("[]", { status: 503 });
};`,
  );

  await boot();
  assert.equal((await post({ op: "status" })).status, 401);
  assert.equal(
    (await post({ op: "statistics", days: 1 }, "engine")).status,
    401,
  );
  assert.equal((await post({ op: "check" }, "update")).status, 401);
  assert.match(
    await (await fetch(url + "/live")).text(),
    /sudo pulse5 admin-key/,
  );

  await login();
  assert.equal((await get()).recoverSigner, true);

  // PushPlus encryption & test
  const save = await post({
    op: "save",
    token,
    enabled: false,
    service: true,
    alert: true,
    trade: false,
  });
  assert.equal(save.status, 200);
  assert(!(await save.text()).includes(token));
  assert(!readFileSync(join(state, "pushplus.enc")).includes(token));
  assert.equal((await post({ op: "test" })).status, 200);
  assert.match((await get()).push.lastResult, /已受理/);

  // Duplicate instance must exit(1)
  await boot("1", true);

  // Live Engine v3.6 status, stats, and server-side geoblock check on prepare
  const snap = await get("engine");
  assert.equal(snap.version, "3.6.0");
  assert.equal(snap.phase, "idle");
  assert.equal(snap.executionMode, "paper");
  assert.equal(snap.config.signalEngine, "v24");
  assert.equal("enablePostOpenFallback" in snap.config, false);

  for (const days of [1, 7, 30]) {
    const stats = await (
      await post({ op: "statistics", days }, "engine")
    ).json();
    assert.equal(stats.total.attempts, 0);
    assert.equal(stats.windows.length, 5);
    assert.equal(stats.steps.length, 8);
  }
  assert.equal(
    (await post({ op: "statistics", days: 90 }, "engine")).status,
    409,
  );

  const prepare = {
    op: "prepare",
    owner: "0x" + "12".repeat(20),
    wallet: "0x24c199f82d05977f511dd217b22e76184daa12d2",
    country: "CH",
  };
  // First check returns blocked:true -> server must reject even if client sent CH
  const denied = await post(prepare, "engine");
  assert.equal(denied.status, 409);
  const approved = await post(prepare, "engine");
  assert.equal(approved.status, 200);
  await approved.body?.cancel();
  const prepared = await get("engine");
  assert.equal(prepared.phase, "prepared");
  assert.equal(prepared.executionCountry, "NZ");
  assert.equal((await post({ op: "stop" }, "engine")).status, 200);

  // Start paper mode, SIGKILL crash recovery, legacy v1 safe pause, and SIGUSR2 halt
  assert.equal(
    (
      await post(
        { op: "start", executionMode: "paper", confirmed: true },
        "engine",
      )
    ).status,
    200,
  );
  await shutdown("SIGKILL");

  const vault = openVault(state, keyFile)("execution");
  assert.equal(vault.load().version, 3);
  await boot();
  await login();
  assert.equal((await get("engine")).phase, "running");

  // SIGUSR2 stop.request immediately halts & clears vault
  writeFileSync(join(state, "stop.request"), "");
  proc.kill("SIGUSR2");
  for (let i = 0; i < 40 && existsSync(join(state, "stop.request")); i++)
    await delay(50);
  assert.equal(vault.load(), null);
  assert.equal((await get("engine")).phase, "stopped");

  // Deprecated non-v3 vault checkpoints are cleanly ignored -> safe idle paper mode (never silent live!)
  await shutdown();
  vault.save({
    version: 1,
    owner: "0x" + "1".repeat(40),
    wallet: "0x" + "2".repeat(40),
    country: "JP",
  });
  await boot();
  await login();
  const legacyRestored = await get("engine");
  assert.equal(legacyRestored.phase, "idle");
  assert.equal(legacyRestored.executionMode, "paper");
  await shutdown();

  assert(!log.includes(token));
  assert(
    !log.includes(readFileSync(join(state, "local-key.txt"), "utf8").trim()),
  );
  console.log(
    "VPS package v3.2 passed: auth, single-instance lock, mock PushPlus, server geoblock, Live Engine v3.2 vault crash recovery, SIGUSR2 halt & non-v3 vault isolation",
  );
} finally {
  for (const p of children) p.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
}

// Real packaged server and SQLite. Only simulated geography and PushPlus
// responses are allowed. Never create an order or grant.
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import {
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

const root = mkdtempSync(join(tmpdir(), "pulse5-linux-"));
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
      throw Error("Startup failed: " + log.slice(-230));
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
  execFileSync("sha256sum", ["--check", "--strict", "release/SHA256SUMS"]);
  execFileSync("tar", ["-xzf", "release/pulse5-linux.tar.gz", "-C", root]);
  writeFileSync(keyFile, randomBytes(32), { mode: 0o400 });
  writeFileSync(
    mock,
    `let checks = 0;
  globalThis.fetch=async(url,init)=>{
  if(url==="https://polymarket.com/api/geoblock") return Response.json({country:"NZ",blocked:++checks===1});
  if(url==="https://www.pushplus.plus/send" && JSON.parse(init.body).token==="S".repeat(32))return Response.json({code:200});
  throw Error("Unexpected network"); };`,
  );
  await boot();
  assert.equal((await post({ op: "status" })).status, 401);
  assert.equal(
    (await post({ op: "statistics", days: 1 }, "background")).status,
    401,
  );
  assert.equal((await post({ op: "check" }, "update")).status, 401);
  assert.match(
    await (await fetch(url + "/live")).text(),
    /sudo pulse5 admin-key/,
  );
  await login();
  assert.equal(
    (
      await post({ op: "check" }, "update", {
        Origin: "https://external.invalid",
      })
    ).status,
    403,
  );
  assert.equal(
    (await post({ op: "apply" }, "update", { "X-Pulse5": "0" })).status,
    403,
  );
  assert.equal(
    (await post({ op: "check", url: "file:///tmp" }, "update")).status,
    400,
  );
  assert.equal(
    (await post({ op: "apply", version: "1.0.0" }, "update")).status,
    400,
  );
  const updateInfo = await get("update");
  assert.match(updateInfo.current, /^\d+\.\d+\.\d+$/);
  assert.equal(updateInfo.phase, "unavailable");
  assert.equal(
    (await post({ op: "status" }, "vps", { Origin: "https://example.com" }))
      .status,
    403,
  );
  assert.equal(
    (await post({ op: "status" }, "vps", { "X-Pulse5": "0" })).status,
    403,
  );
  assert.equal((await post({ op: "xxx" })).status, 400);
  assert.equal((await get()).recoverSigner, true);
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
  await boot("1", true);
  assert.equal((await get("background")).phase, "idle");
  const compact = await (
    await post({ op: "status", compact: true }, "background")
  ).json();
  assert.equal(compact.health.length, 9);
  assert.equal(compact.supportsGtd, true);
  assert.equal(compact.supportsFixedShares, true);
  assert.equal(compact.supportsReconfigure, true);
  assert.equal(compact.resting, undefined);
  assert.deepEqual(compact.openings, []);
  assert.equal(compact.boundary.stream, "off");
  assert.equal(compact.boundary.compared, 0);
  assert.equal(compact.boundary.storageError, undefined);
  for (const days of [1, 7, 30]) {
    const stats = await (
      await post({ op: "statistics", days }, "background")
    ).json();
    assert.equal(stats.total.attempts, 0);
    assert.equal(stats.windows.length, 5);
    assert.equal(stats.steps.length, 8);
  }
  assert.equal(
    (await post({ op: "statistics", days: 90 }, "background")).status,
    409,
  );
  assert.equal(
    (await post({ op: "timeline", t: 0 }, "background")).status,
    409,
  );
  // The controller bundled in the release must use the server's own check,
  // ignoring a country sent by the client as evidence of VPS eligibility.
  const prepare = {
    op: "prepare",
    owner: "0x" + "12".repeat(20),
    wallet: "0x24c199f82d05977f511dd217b22e76184daa12d2",
    country: "CH",
  };
  const denied = await post(prepare, "background");
  assert.equal(denied.status, 409);
  assert.match((await denied.json()).error, /NZ.*blocked/);
  const approved = await post(prepare, "background");
  assert.equal(approved.status, 200);
  await approved.body?.cancel();
  const prepared = await get("background");
  assert.equal(prepared.phase, "prepared");
  assert.equal(prepared.executionCountry, "NZ");
  assert.equal((await post({ op: "stop" }, "background")).status, 200);
  assert.equal((await get("background")).executionCountry, undefined);
  await shutdown("SIGKILL");
  const vault = openVault(state, keyFile)("execution");
  const now = Math.floor(Date.now() / 1000);
  const record = {
    version: 1,
    owner: "0x" + "1".repeat(40),
    wallet: "0x" + "2".repeat(40),
    address: "0x" + "3".repeat(40),
    country: "JP",
    plan: {
      source: "gate",
      mode: "strict",
      daily: 1500,
      limit: 5200,
      stakes: Array(8).fill(100),
    },
    started: now - 650,
    previousClock: now,
    end: now - 20,
    lastOrder: Math.floor(now / 300) * 300 - 300,
    spent: 124,
  };
  vault.save(record);
  await boot();
  assert.equal((await post({ op: "status" })).status, 401);
  await login();
  assert.equal((await get()).push.configured, true);
  assert.equal((await get("background")).waiting, "authorization");
  assert.equal((await get("background")).spent, 124);
  await shutdown();
  assert.equal(vault.load().spent, 124);
  // The encrypted run must round-trip share units and the USD reservation
  // independently, even when the recovered session needs reauthorization.
  const fixedPlan = {
    ...record.plan,
    stakes: [],
    shareSteps: [501, 620, 711, 805, 910, 1000, 1100, 1200],
    gtd: true,
  };
  vault.save({ ...record, plan: fixedPlan, spent: 275 });
  await boot();
  await login();
  const recovered = await get("background");
  assert.equal(recovered.waiting, "authorization");
  assert.deepEqual(recovered.plan, fixedPlan);
  assert.equal(recovered.spent, 275);
  await shutdown();
  assert.deepEqual(vault.load().plan, fixedPlan);
  vault.save(record);
  await boot("0");
  await login();
  assert.equal((await get()).recoverSigner, false);
  assert.equal((await get("background")).waiting, "authorization");
  writeFileSync(join(state, "stop.request"), "");
  proc.kill("SIGUSR2");
  for (let i = 0; i < 40 && existsSync(join(state, "stop.request")); i++)
    await delay(50);
  assert.equal(vault.load(), null);
  assert.equal((await get("background")).phase, "stopped");
  assert.equal((await post({ op: "clear" })).status, 200);
  await shutdown();
  await boot();
  await login();
  assert.equal((await get("background")).phase, "idle");
  assert.equal((await get()).push.configured, false);
  await shutdown();
  assert(!log.includes(token));
  assert(
    !log.includes(readFileSync(join(state, "local-key.txt"), "utf8").trim()),
  );
  console.log(
    "VPS package passed: authentication, locked assets, one process, independent browser and VPS checks, blocked VPS, mock PushPlus, encrypted data, crash, renewal, stop and reboot",
  );
} finally {
  for (const p of children) p.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
}

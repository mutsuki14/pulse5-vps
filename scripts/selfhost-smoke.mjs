import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { unzipSync } from "fflate";
import { once } from "node:events";
const root = mkdtempSync(join(tmpdir(), "pulse5-bundle-"));
const start = process.cwd();
for (const system of ["Windows", "Mac"]) {
  const zip = unzipSync(
    readFileSync("dist/client/assets/Pulse5-" + system + "-Lite.zip"),
  );
  const prefix = "Pulse5-" + system + "/";
  assert(
    zip[prefix + "Start-Pulse5." + (system === "Windows" ? "cmd" : "command")],
  );
  assert(
    !Object.keys(zip).some((name) =>
      /cloud\.mjs|wrangler|node_modules|^runtime|\.pulse\//.test(name),
    ),
  );
  for (const [file, content] of Object.entries(zip)) {
    assert(
      !file.includes("..") && !file.startsWith("/") && !file.includes("\\"),
    );
    assert(
      !/\.pulse\/|\.git\/|\.local\/|\.openai\/|(^|\/)\.env|\.sqlite|_key\.txt|\.map$|\.zip$/.test(
        file,
      ),
    );
    assert(
      !/appgprj_[a-f0-9]{24,}|\/workspace\/sites\/|\bAIza[\w-]{35}|-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/.test(
        Buffer.from(content).toString("utf8"),
      ),
      file,
    );
    assert(file.startsWith(prefix));
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
}
let server, db;
try {
  const app = join(root, "Pulse5-Windows/app");
  process.chdir(app);
  const load = (name) => import(pathToFileURL(join(app, name)).href);
  const { createLocalServer, localKey } = await load("local.mjs");
  const { default: worker } = await load("worker.mjs");
  const { openDatabase } = await load("sqlite.mjs");
  const { key } = localKey(app);

  db = openDatabase();
  server = createLocalServer(worker, app, db, key, "b".repeat(64));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const get = (path, cookie = "") =>
    fetch(origin + path, { headers: { cookie }, redirect: "manual" });
  const form = (path, payload, cookie = "") =>
    fetch(origin + path, {
      method: "POST",
      headers: { origin, cookie },
      body: new URLSearchParams(payload),
      redirect: "manual",
    });
  assert.equal((await get("/_pulse/health")).status, 200);
  assert.equal((await get("/api/health")).status, 401);
  assert.equal((await get("/pulse.png")).status, 401);
  assert.equal((await form("/_pulse/login", { key: "bad" })).status, 401);
  const consume = () =>
    fetch(origin + "/_pulse/open", {
      method: "POST",
      headers: { origin, "content-type": "text/plain", "x-pulse-open": "1" },
      body: "b".repeat(64),
    });
  const first = await consume();
  assert.equal(first.status, 204);
  assert.equal(
    (await get("/api/health", first.headers.get("set-cookie").split(";")[0]))
      .status,
    200,
  );
  assert.equal((await consume()).status, 403);
  const login = await form("/_pulse/login", { key, next: "/live" });
  assert.equal(login.status, 303);
  assert.equal(login.headers.get("location"), "/live");
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const html = await (await get("/live", cookie)).text();
  assert(html.includes('name="pulse-private"'));
  const src = html.match(/src="(\/assets\/[^"]+\.js)"/)[1];
  assert.equal((await get(src, cookie)).status, 200);
  assert.equal((await get("/deploy", cookie)).status, 404);
  assert.equal((await get("/api/gemini", cookie)).status, 200);
  const ledger = await fetch(origin + "/api/live/ledger", {
    method: "POST",
    headers: {
      origin,
      cookie,
      "x-pulse5": "1",
      "content-type": "application/json",
    },
    body: '{"op":"list"}',
  });
  assert.deepEqual(await ledger.json(), { rows: [], today: 0 });
  const progress = await fetch(origin + "/api/live/ledger", {
    method: "POST",
    headers: {
      origin,
      cookie,
      "x-pulse5": "1",
      "content-type": "application/json",
    },
    body: JSON.stringify({ op: "list", account: "ab".repeat(32) }),
  });
  assert.equal(progress.status, 200);
  assert.deepEqual(await progress.json(), {
    rows: [],
    today: 0,
    sequence: { status: "ready", step: 1, revision: "" },
  });
  assert.equal((await form("/_pulse/logout", {}, cookie)).status, 303);
  assert.equal((await get("/api/health", cookie)).status, 401);
  console.log(
    "Selfhost ZIP passed: file allowlist, Windows & Mac launchers, one-time startup, local sign-in, protected assets, Gemini settings, empty ledger, automatic step 1, logout.",
  );
} finally {
  server?.close();
  db?.close();
  process.chdir(start);
  rmSync(root, { recursive: true, force: true });
}

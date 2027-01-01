// Boot the shipping Linux bundle with a disposable SQLite database, Unix
// socket and trusted test certificate. No upstream service or wallet is used.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { makeCredentials } from "../selfhost/web-credentials.mjs";

process.umask(0o077);
const host = "127.0.0.1";
async function port() {
  const server = createServer().listen(0, host);
  await once(server, "listening");
  const result = server.address().port;
  await new Promise((done) => server.close(done));
  return result;
}
// A CI runner that forbids filesystem sockets can exercise the HTTPS layer
// separately. Never use this option when validating the real Unix transport.
const mockIpc = process.argv.includes("--mock-ipc");
const localPort = mockIpc ? 8787 : await port();
const local = "http://" + host + ":" + localPort;
const root = mkdtempSync(join(tmpdir(), "pulse5-web-"));
const file = (name) => join(root, name);
const socket = file("console.sock");
const username = "test-" + randomBytes(6).toString("hex");
const password = randomBytes(24).toString("base64url");
const secrets = [password];
const children = new Set();
let log = "",
  ca,
  origin;
function launch(name, env) {
  const child = spawn(
    process.execPath,
    ["--import", file("offline.mjs"), file(name)],
    {
      env: { CREDENTIALS_DIRECTORY: root, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  children.add(child);
  child.once("exit", () => children.delete(child));
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (b) => {
      log += String(b);
    });
  return child;
}
async function ready(child, check) {
  for (let i = 0; i < 100; i++) {
    assert(children.has(child), "Packaged service exited during startup");
    try {
      if (await check()) return;
    } catch (err) {
      if (!["ECONNREFUSED", "ECONNRESET"].includes(err.cause?.code ?? err.code))
        throw err;
    }
    await delay(60);
  }
  if (log.includes("公网管理服务连接失败"))
    throw Error(
      "Could not create the test Unix socket. If AF_UNIX is unavailable use --mock-ipc to test only the HTTPS layer.",
    );
  throw Error("Packaged service did not start in time");
}
async function stop(child) {
  assert(children.has(child), "Service exited unexpectedly");
  const done = once(child, "exit");
  child.kill("SIGTERM");
  const kill = setTimeout(() => child.kill("SIGKILL"), 4000);
  const [, signal] = await done;
  clearTimeout(kill);
  assert(signal !== "SIGKILL", "Service did not shut down");
}
function web(path, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const req = request(
      origin + path,
      {
        method: body === undefined ? "GET" : "POST",
        ca,
        rejectUnauthorized: true,
        agent: false,
        headers:
          body === undefined
            ? headers
            : {
                Origin: origin,
                "Content-Length": Buffer.byteLength(body),
                ...headers,
              },
        signal: AbortSignal.timeout(6000),
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (b) => {
          text += b;
        });
        res.on("error", reject);
        res.on("end", () =>
          resolve({ code: res.statusCode, headers: res.headers, text }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}
async function startBackend() {
  const backend = launch("vps.mjs", {
    PULSE_DATA_DIR: root,
    PULSE_PORT: String(localPort),
    ...(mockIpc ? {} : { RUNTIME_DIRECTORY: root }),
  });
  await ready(
    backend,
    async () =>
      (mockIpc
        ? existsSync(file(".pulse/local-key.txt"))
        : existsSync(socket)) && (await fetch(local + "/_pulse/health")).ok,
  );
  return backend;
}
async function startWeb() {
  const child = launch("web.mjs", {
    WEB_HOST: host,
    WEB_BIND: host,
    WEB_PORT: new URL(origin).port,
    PULSE_SOCKET: socket,
  });
  await ready(child, async () => (await web("/live")).code === 200);
  return child;
}
const form = { "Content-Type": "application/x-www-form-urlencoded" };
const login = (pass, headers = {}) =>
  web(
    "/_pulse/login",
    { ...form, ...headers },
    new URLSearchParams({ username, password: pass, next: "/live" }).toString(),
  );
const status = (cookie, headers = {}) =>
  web(
    "/api/live/vps",
    {
      Cookie: cookie,
      "Content-Type": "application/json",
      "X-Pulse5": "1",
      ...headers,
    },
    JSON.stringify({ op: "status" }),
  );
async function signIn() {
  const reply = await login(password);
  assert.equal(reply.code, 303);
  assert.equal(reply.headers.location, "/live");
  const line = reply.headers["set-cookie"]?.[0] ?? "";
  assert(line.startsWith("__Host-pulse5="));
  assert(!line.toLowerCase().includes("domain="));
  for (const flag of ["Secure", "HttpOnly", "SameSite=Strict", "Path=/"])
    assert(line.split(/;\s*/).includes(flag), "Missing cookie flag " + flag);
  assert(!line.includes("pulse_local_"));
  const cookie = line.split(";")[0];
  secrets.push(cookie);
  return cookie;
}

try {
  if (existsSync("dist/vps/vps.mjs")) {
    cpSync("dist/vps", root, { recursive: true });
  } else {
    execFileSync("sha256sum", ["--check", "--strict", "release/SHA256SUMS"]);
    execFileSync("tar", ["-xzf", "release/pulse5-linux.tar.gz", "-C", root]);
  }
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=" + host,
      "-addext",
      "subjectAltName=IP:" + host,
      "-keyout",
      file("privkey.pem"),
      "-out",
      file("fullchain.pem"),
    ],
    { stdio: "ignore" },
  );
  ca = readFileSync(file("fullchain.pem"));
  writeFileSync(
    file("offline.mjs"),
    `import http from "node:http";
    import {syncBuiltinESMExports} from "node:module";
    if (${mockIpc} && process.env.PULSE_SOCKET) {
      const original = http.request;
      http.request = ({socketPath, ...options}, callback) => {
        if (socketPath !== process.env.PULSE_SOCKET) throw Error("Unexpected gateway destination");
        return original({...options,hostname:"127.0.0.1",port:8787}, callback);
      };
      syncBuiltinESMExports();
    }
    const localFetch = globalThis.fetch;
    globalThis.WebSocket = class DummyWs {
      constructor() { setTimeout(() => this.onclose?.({ code: 1000 }), 50); }
      send() {}
      close() {}
    };
    globalThis.fetch = (input,...args) => {
      if (new URL(input?.url ?? input).hostname !== "127.0.0.1") throw Error("Upstream disabled");
      return localFetch(input,...args);
    };`,
  );
  writeFileSync(file("recovery.key"), randomBytes(32), { mode: 0o400 });
  const credentials = await makeCredentials(username, password);
  secrets.push(credentials.hash);
  writeFileSync(file("login.json"), JSON.stringify(credentials), {
    mode: 0o400,
  });
  const backend = await startBackend();
  const key = readFileSync(file(".pulse/local-key.txt"), "utf8").trim();
  secrets.push(key);
  writeFileSync(file("local-key.txt"), key + "\n", { mode: 0o400 });
  const localLogin = await fetch(local + "/_pulse/login", {
    method: "POST",
    redirect: "manual",
    headers: { Origin: local, ...form },
    body: new URLSearchParams({ key, next: "/live" }),
  });
  assert.equal(localLogin.status, 303);
  const localCookie = localLogin.headers.get("set-cookie").split(";")[0];
  secrets.push(localCookie);
  origin = "https://" + host + ":" + (await port());
  const gateway = await startWeb();
  const page = await web("/live");
  assert.equal(page.code, 200);
  assert(!/content="no-referrer"/i.test(page.text));
  assert(page.headers["referrer-policy"] !== "no-referrer");
  assert(page.headers["cache-control"]?.includes("no-store"));
  assert(/name="username"/.test(page.text));
  assert(/name="password"/.test(page.text));
  assert(!/admin-key|pulse-private|local-key|name="key"/.test(page.text));
  for (const secret of secrets) assert(!page.text.includes(secret));
  assert.equal((await status("")).code, 401);
  assert.equal((await status(localCookie)).code, 401);
  assert(
    [400, 403, 421].includes(
      (await web("/live", { Host: "127.0.0.1:9" })).code,
    ),
  );
  assert.equal(
    (await login(password, { Origin: "https://example.invalid" })).code,
    403,
  );
  for (const path of ["/_pulse/open", "/_pulse/reopen"]) {
    const res = await web(
      path,
      { "Content-Type": "text/plain", "X-Pulse-Open": "1" },
      "0".repeat(64),
    );
    assert([401, 403, 404].includes(res.code));
  }
  assert.equal((await login(password + "x")).code, 401);
  const cookie = await signIn();
  const link = {
    Cookie: cookie,
    "Sec-Fetch-Site": "cross-site",
    "Sec-Fetch-Mode": "navigate",
  };
  const arrival = await web("/live", link);
  assert.equal(arrival.code, 200);
  assert(arrival.text.includes('name="username"'));
  assert(!arrival.text.includes('name="pulse-vps"'));
  assert.equal((await status(cookie, link)).code, 403);
  const desk = await web("/live", { Cookie: cookie });
  assert.equal(desk.code, 200);
  assert(desk.text.includes('name="pulse-vps"'));
  assert(!desk.text.includes(key));
  const asset = desk.text.match(/src="(\/assets\/index-[^"]+\.js)"/)?.[1];
  assert(asset);
  assert.equal((await web(asset)).code, 401);
  assert.equal((await web(asset, { Cookie: cookie })).code, 200);
  const api = await status(cookie);
  assert.equal(api.code, 200);
  assert.equal(JSON.parse(api.text).recoverSigner, true);
  assert.equal(
    (await status(cookie, { Origin: "https://example.invalid" })).code,
    403,
  );
  assert.equal((await status(cookie, { "X-Pulse5": "0" })).code, 403);
  const logout = await web("/_pulse/logout", { ...form, Cookie: cookie }, "");
  assert.equal(logout.code, 303);
  assert(
    logout.headers["set-cookie"]?.some((line) => line.includes("Max-Age=0")),
  );
  assert.equal((await status(cookie)).code, 401);
  const old = await signIn();
  assert(old !== cookie);
  await stop(gateway);
  const localDesk = await fetch(local + "/live", {
    headers: { Cookie: localCookie },
  });
  assert((await localDesk.text()).includes('name="pulse-private"'));
  const restarted = await startWeb();
  assert.equal((await status(old)).code, 401);
  // A restarted backend forgets its session. The gateway must never expose
  // the local-key recovery form or silently re-authenticate an old browser.
  const previous = await signIn();
  await stop(backend);
  const replacement = await startBackend();
  const reauth = await web("/live", { Cookie: previous });
  assert(/name="username"/.test(reauth.text));
  assert(!/admin-key|name="key"/.test(reauth.text));
  assert.equal((await status(previous)).code, 401);
  for (let i = 0; i < 5; i++)
    assert.equal((await login(password + "x")).code, 401);
  assert.equal((await login(password)).code, 429);
  await stop(restarted);
  await stop(replacement);
  for (const secret of secrets)
    assert(!log.includes(secret), "Credentials leaked into service logs");
  console.log(
    (mockIpc
      ? "HTTPS package (mock IPC, Unix transport untested)"
      : "HTTPS package (Unix socket)") +
      " passed: trusted TLS, isolated sessions, login, resources, API, origin, logout, gateway restart, throttling",
  );
} finally {
  for (const child of children) child.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
}

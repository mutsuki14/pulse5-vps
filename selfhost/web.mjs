// Dedicated HTTPS gateway. Only authenticated application calls traverse the
// local Unix socket. No client-selected destination or forwarded identity.
import { createServer } from "node:https";
import { request } from "node:http";
import { readFileSync } from "node:fs";
import { createPrivateKey, randomBytes, X509Certificate } from "node:crypto";
import { join } from "node:path";
import { isIP } from "node:net";
import { pipeline } from "node:stream/promises";
import { createVerifier } from "./web-credentials.mjs";
import { loginPage } from "./web-login.mjs";

const pages = new Set(["/", "/live", "/history", "/stats", "/404"]);
const cookieName = "__Host-pulse5";
const localHost = "127.0.0.1:8787";
const localOrigin = "http://" + localHost;
const ttl = 3600;
function check(condition) {
  if (!condition) throw Error("Invalid configuration");
}
function endpoint(host, port) {
  check(
    typeof host === "string" &&
      host.length <= 253 &&
      (isIP(host) === 4 ||
        (/^[a-z0-9.-]+$/.test(host) &&
          host.includes(".") &&
          /^[a-z]{2,63}$/.test(host.split(".").at(-1)) &&
          host
            .split(".")
            .every((p) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(p)))),
  );
  check(
    /^[1-9]\d{3,4}$/.test(port) &&
      +port >= 1024 &&
      +port <= 65535 &&
      ![
        2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
        6669, 6697, 8787, 10080,
      ].includes(+port),
  );
  return host + ":" + port;
}
function certificate(host, cert, key) {
  const leaf = new X509Certificate(cert);
  if (key) check(leaf.checkPrivateKey(createPrivateKey(key)));
  check(
    isIP(host)
      ? leaf.checkIP(host)
      : leaf.checkHost(host, { subject: "never" }),
  );
  check(leaf.validFromDate <= new Date() && leaf.validToDate > new Date());
}
function sessionID(req) {
  const cookies = (req.headers.cookie || "")
    .split(";")
    .map((t) => t.trim())
    .filter((t) => t.startsWith(cookieName + "="));
  const id =
    cookies.length === 1 ? cookies[0].slice(cookieName.length + 1) : "";
  return /^[a-f0-9]{64}$/.test(id) ? id : "";
}
const cookie = (id) =>
  cookieName +
  "=" +
  id +
  "; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=" +
  (id ? ttl : 0);
function forward(socketPath, path, method, body, headers) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        method,
        path,
        agent: false,
        headers: {
          Host: localHost,
          Origin: localOrigin,
          "Sec-Fetch-Site": "same-origin",
          ...(method === "POST" ? { "Content-Length": body.length } : {}),
          ...headers,
        },
        signal: AbortSignal.timeout(100000),
      },
      resolve,
    );
    req.on("error", reject);
    req.end(body);
  });
}
async function start() {
  const host = process.env.WEB_HOST,
    port = process.env.WEB_PORT;
  const authority = endpoint(host, port);
  const origin = "https://" + authority;
  const path = process.env.PULSE_SOCKET || "/run/pulse5/console.sock";
  const read = (n) => readFileSync(join(process.env.CREDENTIALS_DIRECTORY, n));
  const cert = read("fullchain.pem");
  certificate(host, cert);
  const verify = createVerifier(JSON.parse(read("login.json").toString()));
  const localKey = read("local-key.txt").toString().trim();
  check(/^[a-f0-9]{64}$/.test(localKey));
  // Verify access to the private service before accepting public traffic.
  const health = await forward(path, "/_pulse/health", "GET", undefined, {});
  health.resume();
  check(health.statusCode === 200);
  const sessions = new Map();

  async function handle(req, res) {
    res.setHeader("Cache-Control", "no-store, private");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    );
    const fail = (status) => {
      res.writeHead(status, { Connection: "close" });
      res.end();
    };
    const form = (next, reason = "", status = 200) => {
      res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
      res.end(loginPage(next, reason));
    };
    const { headers: h, headersDistinct: all, method, url } = req;
    const post = method === "POST";
    if (!["POST", "GET", "HEAD"].includes(method)) return fail(405);
    if (
      h.host?.toLowerCase() !== authority ||
      all.host?.length !== 1 ||
      (h.origin !== undefined && h.origin !== origin) ||
      (post && h.origin !== origin)
    )
      return fail(403);
    const route = url.split("?")[0];
    if (
      url.length > 4096 ||
      !/^\/(?!\/)[a-zA-Z0-9/_\-.]*$/.test(route) ||
      route.includes("..") ||
      url.includes("#") ||
      new URL(url, origin).pathname !== route ||
      h["content-encoding"] ||
      all["content-type"]?.length > 1 ||
      (!post && (h["transfer-encoding"] || Number(h["content-length"]) > 0))
    )
      return fail(400);
    const login = route === "/_pulse/login",
      logout = route === "/_pulse/logout";
    const page = pages.has(route),
      api = route.startsWith("/api/");
    if (
      !login &&
      !logout &&
      !page &&
      !api &&
      !/^\/(?:assets\/[\w-][\w.-]*|pulse\.png)$/.test(route)
    )
      return fail(404);
    const site = h["sec-fetch-site"];
    if (
      site !== undefined &&
      site !== "same-origin" &&
      (post || site !== "none")
    ) {
      // A link from mail or a bookmark service may show the login form only.
      if (
        method === "GET" &&
        page &&
        !h.origin &&
        h["sec-fetch-mode"] === "navigate"
      )
        return form(route);
      return fail(403);
    }
    if (post && !login && !logout && !api) return fail(405);
    const id = sessionID(req);
    for (const [key, entry] of sessions)
      if (entry.until <= performance.now()) sessions.delete(key);
    const session = sessions.get(id);
    if (login && !post) return form("/");
    if (!login && !session) {
      if (id) res.setHeader("Set-Cookie", cookie(""));
      if (!post && (page || logout))
        return form(page ? route : "/", id ? "expired" : "");
      return fail(401);
    }
    const limit = login ? 2048 : 16384;
    if (Number(h["content-length"]) > limit) return fail(413);
    if (
      post &&
      api &&
      (h["x-pulse5"] !== "1" ||
        !/^application\/json(?:\s*;|$)/i.test(h["content-type"] || ""))
    )
      return fail(403);
    if (
      login &&
      !/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(
        h["content-type"] || "",
      )
    )
      return fail(415);
    let length = 0;
    const parts = [];
    if (post)
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        length += chunk.length;
        if (length > limit) return fail(413);
        parts.push(chunk);
      }
    const body = Buffer.concat(parts);
    if (login) {
      const values = new URLSearchParams(body.toString("utf8"));
      const field = (name) =>
        values.getAll(name).length === 1 ? values.get(name) : "";
      const next = pages.has(field("next")) ? field("next") : "/";
      const checked = await verify(
        req.socket.remoteAddress,
        field("username"),
        field("password"),
      );
      if (checked === "limited") {
        res.setHeader("Retry-After", "600");
        return form(next, checked, 429);
      }
      if (checked !== "ok") return form(next, "invalid", 401);
      // Credentials and the internal session stay in the gateway. Never
      // accept the local key or a localhost cookie via the public form.
      const internal = await forward(
        path,
        "/_pulse/login",
        "POST",
        Buffer.from("key=" + localKey),
        { "Content-Type": "application/x-www-form-urlencoded" },
      );
      internal.resume();
      const ticket = internal.headers["set-cookie"]?.[0]?.split(";")[0];
      if (
        internal.statusCode !== 303 ||
        !/^pulse_local_8787=[a-f0-9]{64}$/.test(ticket || "")
      )
        return form(next, "unavailable", 503);
      sessions.delete(id);
      if (sessions.size >= 16) sessions.delete(sessions.keys().next().value);
      const alias = randomBytes(32).toString("hex");
      sessions.set(alias, { ticket, until: performance.now() + ttl * 1000 });
      res.writeHead(303, { "Set-Cookie": cookie(alias), Location: next });
      return res.end();
    }
    const headers = { Cookie: session.ticket };
    if (post) {
      if (api) headers["X-Pulse5"] = "1";
      headers["Content-Type"] = api
        ? "application/json"
        : "application/x-www-form-urlencoded";
    }
    const response = await forward(path, url, method, body, headers);
    const status = response.statusCode;
    // Local sessions also expire on service restart. Never show the internal
    // management key form to a public client, even through an expired session.
    if (status === 401 || response.headers["x-pulse-login"] === "1") {
      sessions.delete(id);
      res.setHeader("Set-Cookie", cookie(""));
      response.resume();
      if (!post && (page || logout)) return form(page ? route : "/", "expired");
      return fail(401);
    }
    if (logout && post) {
      sessions.delete(id);
      res.setHeader("Set-Cookie", cookie(""));
      response.resume();
      if (status !== 303) return fail(503);
      res.writeHead(303, { Location: "/" });
      return res.end();
    }
    if (status >= 300 && status < 400) {
      response.resume();
      return fail(502);
    }
    for (const k of [
      "content-type",
      "content-security-policy",
      "retry-after",
    ]) {
      if (response.headers[k]) res.setHeader(k, response.headers[k]);
    }
    res.writeHead(status);
    await pipeline(response, res);
  }

  const server = createServer(
    {
      key: read("privkey.pem"),
      cert,
      minVersion: "TLSv1.2",
      handshakeTimeout: 10000,
      maxHeaderSize: 16384,
      headersTimeout: 10000,
      requestTimeout: 20000,
      keepAliveTimeout: 5000,
    },
    (req, res) =>
      void handle(req, res).catch(() => {
        if (res.headersSent) res.destroy();
        else {
          res.writeHead(503, { Connection: "close" });
          res.end("服务暂不可用，请稍后再试。");
        }
      }),
  );
  server.maxConnections = 256;
  server.maxRequestsPerSocket = 150;
  server.setTimeout(115000);
  server.on("error", () => {
    console.error("HTTPS 端口无法监听，请检查端口配置。");
    process.exit(1);
  });
  server.listen(
    { port: +port, host: process.env.WEB_BIND || "0.0.0.0", exclusive: true },
    () => console.log("Pulse5 HTTPS 管理入口已启动。"),
  );
}
if (import.meta.main) {
  try {
    if (process.argv[2] === "--validate")
      endpoint(process.argv[3], process.argv[4]);
    else if (process.argv[2] === "--certificate")
      certificate(
        process.argv[3],
        readFileSync(process.argv[4]),
        readFileSync(process.argv[5]),
      );
    else await start();
  } catch {
    console.error("请核对后台连接、HTTPS 地址、端口、证书、私钥和登录凭据。");
    process.exit(1);
  }
}

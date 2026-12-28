// Node 24+ launcher for the unpacked Pulse5 bundle, bound solely to IPv4 loopback.
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HOST = "127.0.0.1",
  LIMIT = 16 * 1024;
const random = () => randomBytes(32).toString("hex");
const types = {
  ".png": "image/png",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".woff2": "font/woff2",
  ".bin": "application/octet-stream",
};

export function localKey(root) {
  const dir = join(root, ".pulse");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw Error("Invalid storage");
  if (process.platform !== "win32") chmodSync(dir, 0o700);
  const path = join(dir, "local-key.txt");
  if (!existsSync(path))
    writeFileSync(path, random() + "\n", { flag: "wx", mode: 0o600 });
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 80)
    throw Error("Invalid key file");
  if (process.platform !== "win32") chmodSync(path, 0o600);
  const key = readFileSync(path, "utf8").trim();
  if (!/^[a-f0-9]{64}$/.test(key)) throw Error("Invalid key");
  return { path, key };
}

function assets(root) {
  return {
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const type = types[extname(path)];
      const missing = () => new Response(null, { status: 404 });
      if (
        !type ||
        !/^\/(?:assets\/[A-Za-z0-9_-][A-Za-z0-9_.-]*|pulse\.png)$/.test(path)
      )
        return missing();
      try {
        const file = resolve(root, "public", path.slice(1));
        if ((await realpath(file)) !== file) return missing();
        return new Response(
          req.method === "HEAD" ? null : await readFile(file),
          {
            headers: {
              "Content-Type": type,
              "X-Content-Type-Options": "nosniff",
            },
          },
        );
      } catch {
        return missing();
      }
    },
  };
}

// Browsers differ on Secure cookies over local HTTP. Keep the real gateway
// cookie in memory. The port-specific opaque handle expires on restart/logout.
function localSession() {
  const sessions = new Map();
  return {
    read(req, name) {
      const cookies = (req.headers.cookie ?? "")
        .split(";")
        .map((s) => s.trim())
        .filter((s) => s.startsWith(name + "="));
      const id = cookies.length === 1 ? cookies[0].slice(name.length + 1) : "";
      const session = sessions.get(id);
      return {
        id,
        cookie: session?.expires > Date.now() ? session.cookie : null,
      };
    },
    update(res, response, id, name) {
      for (const value of response.headers.getSetCookie()) {
        const pair = value.split(";")[0];
        if (!pair.startsWith("__Host-pulse=")) continue;
        sessions.delete(id);
        const max = /;\s*Max-Age=(\d+)(?:;|$)/i.exec(value);
        const ttl =
          pair === "__Host-pulse=" ? 0 : Math.min(3600, Number(max?.[1] || 0));
        const alias = ttl ? random() : "";
        if (ttl) {
          for (const [key, item] of sessions)
            if (item.expires <= Date.now()) sessions.delete(key);
          if (sessions.size >= 16)
            sessions.delete(sessions.keys().next().value);
          sessions.set(alias, {
            cookie: pair,
            expires: Date.now() + ttl * 1000,
          });
        }
        res.setHeader(
          "Set-Cookie",
          name +
            "=" +
            alias +
            "; Path=/; HttpOnly; SameSite=Strict; Max-Age=" +
            ttl,
        );
      }
    },
  };
}

// This transient page never receives the administrator key. Browser fragments
// are not sent in HTTP requests. Remove this one before the same-origin POST.
function bootstrapPage(res, live) {
  const csp = random();
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cross-Origin-Opener-Policy": "same-origin",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy":
      "default-src 'none'; script-src 'nonce-" +
      csp +
      "'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  });
  res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Pulse5 · 本机登录</title>
    <body>正在打开 Pulse5… <a href="/">手动登录</a>
    <script nonce="${csp}">
      (async () => {
        const token = location.hash.slice(1);
        history.replaceState(null,"","/_pulse/open");
        try {
          if (/^[a-f0-9]{64}$/.test(token)) {
            await fetch("/_pulse/open",{method:"POST",mode:"same-origin",
              credentials:"same-origin",redirect:"error",cache:"no-store",
              headers:{"Content-Type":"text/plain","X-Pulse-Open":"1"},body:token});
          }
        } finally { location.replace("${live ? "/live" : "/"}"); }
      })();
    </script></body></html>`);
}

export function createLocalServer(
  worker,
  root,
  DB,
  key,
  launchToken = null,
  createBackground = null,
  vps = null,
) {
  let deadline = Date.now() + 60_000;
  let maxAge = performance.now() + 60_000;

  const env = { PULSE_ADMIN_KEY: key, DB, ASSETS: assets(root) };
  // A single controller belongs to the process, independent of HTTP sessions.
  const background = createBackground?.(DB);
  if (background) env.BACKGROUND = background;
  if (vps) env.VPS = vps;
  const sessions = localSession();
  const server = createServer(
    { requestTimeout: 15000, headersTimeout: 10000 },
    async (req, res) => {
      const fail = (status) => {
        res.writeHead(status, {
          Connection: "close",
          "Cache-Control": "no-store",
        });
        res.end("本机请求被拒绝或服务暂不可用");
      };
      try {
        // A second, filesystem-protected Unix listener is private to the
        // Linux HTTPS service. TCP clients must always be loopback peers.
        const addr = server.address();
        const ipc = !!vps && typeof addr === "string";
        const port = ipc ? 8787 : addr.port;
        const host = HOST + ":" + port,
          local = "http://" + host,
          internal = "https://" + host;
        const h = req.headers;
        const origin = h.origin;
        const site = h["sec-fetch-site"];
        const post = req.method === "POST";
        if (
          (!ipc && req.socket.remoteAddress !== HOST) ||
          h.host !== host ||
          req.headersDistinct.host?.length !== 1 ||
          (origin !== undefined && origin !== local) ||
          (post && origin !== local) ||
          (site !== undefined &&
            site !== "same-origin" &&
            (post || site !== "none"))
        )
          return fail(403);
        if (!["GET", "HEAD", "POST"].includes(req.method)) return fail(405);
        const path = req.url.split("?")[0];
        if (
          !/^\/(?!\/)[A-Za-z0-9._/-]*$/.test(path) ||
          path.includes("..") ||
          req.url.length > 4096
        )
          return fail(400);
        const url = new URL(req.url, internal);
        if (url.origin !== internal || url.pathname !== path || url.hash)
          return fail(400);
        if (
          h["content-encoding"] ||
          (!post &&
            (h["transfer-encoding"] || Number(h["content-length"] || 0) > 0))
        )
          return fail(400);
        if (Number(h["content-length"] || 0) > LIMIT) return fail(413);
        const parts = [];
        let length = 0;
        if (post) {
          for await (const part of req.iterator({ destroyOnReturn: false })) {
            length += part.length;
            if (length > LIMIT) return fail(413);
            parts.push(part);
          }
        }
        // Never forward browser claims about identities, peer IP, or proxies.
        const headers = new Headers();
        for (const k of [
          "content-type",
          "accept",
          "x-pulse5",
          "sec-fetch-site",
        ]) {
          if (typeof h[k] === "string") headers.set(k, h[k]);
        }
        if (origin) headers.set("Origin", internal);
        if (post) headers.set("Content-Length", String(length));
        const name = "pulse_local_" + port;
        const current = sessions.read(req, name);
        if (current.cookie) headers.set("Cookie", current.cookie);
        const reopen = path === "/_pulse/reopen";
        const bootstrap = path === "/_pulse/open" || reopen;
        if (bootstrap) {
          if (url.search) return fail(400);
          if (req.method === "GET") return bootstrapPage(res, reopen);
          if (
            reopen ||
            !post ||
            h["x-pulse-open"] !== "1" ||
            h["content-type"] !== "text/plain" ||
            !launchToken ||
            length !== 64 ||
            Date.now() >= deadline ||
            performance.now() >= maxAge ||
            !timingSafeEqual(Buffer.concat(parts), Buffer.from(launchToken))
          )
            return fail(403);
          // Consume synchronously before any asynchronous gateway work.
          launchToken = null;
          url.pathname = "/_pulse/login";
          const login = Buffer.from("key=" + key);
          parts.splice(0, parts.length, login);
          headers.set("Content-Length", String(login.length));
          headers.set("Content-Type", "application/x-www-form-urlencoded");
        }
        const request = new Request(url, {
          method: req.method,
          headers,
          body: post ? Buffer.concat(parts) : undefined,
        });
        const response = await worker.fetch(request, env, {
          waitUntil(work) {
            Promise.resolve(work).catch(() => {});
          },
        });
        if (bootstrap) {
          await response.body?.cancel();
          if (
            response.status !== 303 ||
            response.headers.get("location") !== "/"
          )
            return fail(403);
          sessions.update(res, response, current.id, name);
          if (!res.hasHeader("Set-Cookie")) return fail(403);
          res.writeHead(204, { "Cache-Control": "no-store" });
          res.end();
          return;
        }
        const body =
          req.method === "HEAD"
            ? null
            : Buffer.from(await response.arrayBuffer());
        for (const [k, v] of response.headers) {
          if (
            [
              "set-cookie",
              "strict-transport-security",
              "connection",
              "transfer-encoding",
              "content-length",
            ].includes(k)
          )
            continue;
          if (k === "location") {
            const target = new URL(v, internal);
            if (target.origin !== internal || target.pathname.startsWith("//"))
              return fail(500);
            res.setHeader(k, target.pathname + target.search);
          } else res.setHeader(k, v);
        }
        res.setHeader("X-Frame-Options", "DENY");
        res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
        // Keep localhost form POST origins available to the CSRF checks.
        res.setHeader("Referrer-Policy", "same-origin");
        sessions.update(res, response, current.id, name);
        res.writeHead(response.status);
        res.end(body);
      } catch {
        if (!res.headersSent) fail(500);
        else res.destroy();
      }
    },
  );
  // Only a local terminal action can mint a new short-lived login token.
  // Use a URL fragment so neither the token nor admin key reaches access logs.
  server.reopenLive = (open) => {
    if (!server.listening) return;
    launchToken = random();
    deadline = Date.now() + 60_000;
    maxAge = performance.now() + 60_000;
    open(
      "http://" +
        HOST +
        ":" +
        server.address().port +
        "/_pulse/reopen#" +
        launchToken,
    );
  };
  server.stopBackground = () => background?.stop();
  if (!vps) server.once("close", server.stopBackground);
  return server;
}

// Diagnostic probes use the same Node HTTPS stack as the local application.
// No wallet, browser session, transaction or user-provided address enters a probe.
function networkProblem(error) {
  const cause = error?.cause ?? error;
  const codes = [
    cause?.code,
    ...(Array.isArray(cause?.errors) ? cause.errors.map((e) => e?.code) : []),
  ];
  if (
    ["TimeoutError", "AbortError"].includes(error?.name) ||
    codes.some((v) => /TIMEOUT|ETIMEDOUT/.test(v))
  )
    return "连接超时，请检查网络或稍后重试";
  if (codes.some((v) => ["ENOTFOUND", "EAI_AGAIN", "EAI_FAIL"].includes(v)))
    return "DNS 解析失败，请检查网络和系统 DNS";
  if (
    codes.some((v) =>
      /CERT|SSL|TLS|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER/.test(v),
    )
  )
    return "TLS 证书验证失败，请检查电脑时间与受信任证书";
  if (codes.some((v) => v === "ECONNRESET" || v === "UND_ERR_SOCKET"))
    return "网络连接被中断";
  return "无法连接，请检查网络与防火墙";
}

async function probe(url, send) {
  try {
    const response = await send(url, {
      method: "GET",
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(6500),
      headers: { Accept: "application/json", "Cache-Control": "no-cache" },
    });
    const status = "HTTP " + response.status;
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      return {
        status:
          status +
          (response.status === 429
            ? " · 请求过于频繁，请稍后重试"
            : [401, 403, 451].includes(response.status)
              ? " · 访问受限，请核对平台可用地区和权限"
              : response.status >= 500
                ? " · 平台服务暂不可用"
                : " · 未收到可用数据"),
      };
    }
    const parts = [];
    let bytes = 0;
    for await (const part of response.body) {
      bytes += part.byteLength;
      if (bytes > 1_500_000) return { status: status + " · 响应过大" };
      parts.push(part);
    }
    try {
      return {
        status,
        data: JSON.parse(Buffer.concat(parts).toString("utf8")),
      };
    } catch {
      return { status: status + " · 返回内容不是有效 JSON" };
    }
  } catch (error) {
    return { status: networkProblem(error) };
  }
}

function publicToken(event, slug) {
  if (
    event?.slug !== slug ||
    !Array.isArray(event.markets) ||
    event.markets.length !== 1
  )
    return;
  const market = event.markets[0];
  if (
    market?.slug !== slug ||
    market.closed !== false ||
    typeof market.conditionId !== "string" ||
    !/^0x[a-f0-9]{64}$/i.test(market.conditionId)
  )
    return;
  let ids = market.version === "v2" ? market.positionIds : market.clobTokenIds;
  if (typeof ids === "string") {
    try {
      ids = JSON.parse(ids);
    } catch {
      return;
    }
  }
  if (
    Array.isArray(ids) &&
    ids.length === 2 &&
    ids[0] !== ids[1] &&
    ids.every(
      (v) =>
        typeof v === "string" &&
        /^[1-9]\d{0,77}$/.test(v) &&
        BigInt(v) < 2n ** 256n,
    )
  )
    return { id: ids[0], condition: market.conditionId };
}

export async function diagnoseMarket(print, send = fetch) {
  const now = Date.now();
  const slug = "btc-updown-5m-" + Math.floor(now / 300000) * 300;
  const [gamma, clock] = await Promise.all([
    probe("https://gamma-api.polymarket.com/events?slug=" + slug, send),
    probe("https://clob.polymarket.com/time", send).then((result) => ({
      ...result,
      received: Date.now(),
    })),
  ]);
  const events = gamma.data;
  const token =
    Array.isArray(events) &&
    events.length === 1 &&
    publicToken(events[0], slug);
  print(
    "Gamma 场次 · " +
      gamma.status +
      (token
        ? " · 已找到 BTC 五分钟场次"
        : events !== undefined
          ? " · 未取得当前场次的有效交易标识"
          : ""),
  );
  let time = "";
  if (clock.data !== undefined) {
    const timestamp = ["number", "string"].includes(typeof clock.data)
      ? String(clock.data)
      : "";
    if (/^\d{10}(?:\d{3})?$/.test(timestamp)) {
      const value = Number(timestamp) * (timestamp.length === 10 ? 1000 : 1);
      const diff = Math.round((value - (now + clock.received) / 2) / 1000);
      time =
        " · 平台与本机时间相差约 " +
        Math.abs(diff) +
        " 秒" +
        (Math.abs(diff) > 4 ? "，请检查自动校时和网络延迟" : "");
    } else time = " · 时间格式异常";
  }
  print("CLOB 时钟 · " + clock.status + time);
  if (!token) {
    print("CLOB 盘口 · 缺少当前场次标识，已跳过");
    return;
  }
  const book = await probe(
    "https://clob.polymarket.com/book?token_id=" + token.id,
    send,
  );
  const b = book.data;
  const matches =
    b?.asset_id === token.id &&
    typeof b.market === "string" &&
    b.market.toLowerCase() === token.condition.toLowerCase() &&
    Array.isArray(b.asks) &&
    Array.isArray(b.bids);
  print(
    "CLOB 单侧盘口 · " +
      book.status +
      (matches
        ? " · 收到对应场次数据"
        : b !== undefined
          ? " · 返回数据与场次不匹配"
          : ""),
  );
}

export function attachControls(
  server,
  {
    input = process.stdin,
    open = launch,
    print = console.log,
    diagnose = diagnoseMarket,
  } = {},
) {
  if (!input.isTTY) return;
  // Leave the terminal in cooked mode for normal Ctrl+C / SIGINT handling.
  const lines = createInterface({
    input,
    terminal: false,
    crlfDelay: Infinity,
  });
  let probing = false;
  lines.on("line", (value) => {
    if (!server.listening) return;
    switch (value.trim().toLowerCase()) {
      case "s":
        server.stopBackground();
        print(
          "后台已停止新下单。已提交订单请到 Polymarket 核对，平台会话授权需另行撤销。",
        );
        break;
      case "d":
        if (probing) break;
        probing = true;
        print("正在检查 Polymarket 公开行情，仅测试连接，不读取账户或下单。");
        void diagnose(print)
          .catch(() => print("行情诊断未完成，请稍后重试。"))
          .finally(() => {
            probing = false;
          });
        break;
      case "o":
        server.reopenLive(open);
        print("正在重新打开实盘页。此操作不会启动交易。");
        break;
    }
  });
  server.once("close", () => lines.close());
  return lines;
}

function launch(url) {
  const [cmd, ...args] =
    process.platform === "win32"
      ? ["rundll32.exe", "url.dll,FileProtocolHandler", url]
      : process.platform === "darwin"
        ? ["open", url]
        : ["xdg-open", url];
  const child = spawn(cmd, args, {
    stdio: "ignore",
    detached: true,
    windowsHide: true,
  });
  child.on("error", () => console.log("请手动在浏览器打开上方本机地址。"));
  child.unref();
}

// Hold a separate OS-backed SQLite lock. A crash releases it automatically,
// and there is no need to probe any process occupying the preferred port.
export async function lockDirectory(root) {
  const { DatabaseSync } = await import("node:sqlite");
  const file = join(root, ".pulse", "launcher.sqlite");
  if (existsSync(file) && !lstatSync(file).isFile())
    throw Error("Invalid lock");
  const db = new DatabaseSync(file);
  try {
    db.exec("BEGIN EXCLUSIVE");
    return db;
  } catch (error) {
    db.close();
    if (error.errcode === 5) return null;
    throw error;
  }
}

export async function bindLocal(server, port) {
  const bind = (value) =>
    new Promise((ok, bad) => {
      function failed(error) {
        server.off("listening", ready);
        bad(error);
      }
      function ready() {
        server.off("error", failed);
        ok(server.address().port);
      }
      server.once("error", failed);
      server.once("listening", ready);
      server.listen({ port: value, host: HOST, exclusive: true });
    });
  try {
    return await bind(port);
  } catch (error) {
    if (error.code !== "EADDRINUSE" && error.code !== "EACCES") throw error;
    return bind(0);
  }
}

async function main() {
  const root = await realpath(dirname(fileURLToPath(import.meta.url)));
  process.chdir(root);
  process.umask(0o077);
  const args = process.argv.slice(2);
  const port = args.includes("--port")
    ? Number(args[args.indexOf("--port") + 1])
    : 8787;
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw Error("Invalid port");
  const { key, path } = localKey(root);
  const lock = await lockDirectory(root);
  if (!lock) {
    console.log(
      "此文件夹中的 Pulse5 已在运行。请在原终端输入 O 并按回车，重新打开实盘页。无需重启。",
    );
    return;
  }
  const [{ default: worker }, { openDatabase }, { createBackground }] =
    await Promise.all([
      import("./worker.mjs"),
      import("./sqlite.mjs"),
      import("./background.mjs"),
    ]);
  const dbName = ".pulse/local.sqlite";
  if (existsSync(dbName) && !lstatSync(dbName).isFile())
    throw Error("Invalid database");
  const db = openDatabase(dbName);
  const launchToken = args.includes("--no-open") ? null : random();
  const server = createLocalServer(
    worker,
    root,
    db,
    key,
    launchToken,
    createBackground,
  );
  server.once("close", () => {
    db.close();
    lock.close();
  });
  const actual = await bindLocal(server, port);
  if (actual !== port)
    console.log("默认端口已被占用，已切换到本机端口 " + actual + "。");
  const url = "http://" + HOST + ":" + actual + "/";
  console.log(
    "Pulse5 本机版已启动，仅本机可访问。请保持此窗口开启，按 Ctrl+C 停止。\n" +
      url,
  );
  if (launchToken)
    console.log("正在自动打开浏览器并登录本机工作台。不会连接钱包或授权交易。");
  console.log(
    "如未自动登录，请在上方地址手动登录。用文本编辑器打开此文件，粘贴其中的 64 位管理密钥。\n" +
      path,
  );
  console.log("请勿分享登录密钥或 .pulse 文件夹。");
  console.log(
    "手动启动后台策略后可关闭浏览器。请保持电脑开机、联网、不休眠，并保留此终端。",
  );
  console.log(
    "关闭终端将停止本机服务。已提交订单请到 Polymarket 核对，平台会话授权需另行撤销。",
  );
  if (attachControls(server))
    console.log(
      "输入 S 并按回车可立即停止后台下单。输入 O 并按回车可重新登录并打开实盘页。输入 D 并按回车可诊断 Polymarket 行情连接。",
    );
  if (launchToken) launch(url + "_pulse/open#" + launchToken);
}

if (
  import.meta.main ??
  (process.argv[1] &&
    resolve(process.argv[1]) === fileURLToPath(import.meta.url))
)
  main().catch(() => {
    console.error(
      "启动失败。请使用 Node.js 24 或更新版本，完整解压文件并检查 .pulse 目录的读写权限。",
    );
    process.exitCode = 1;
  });

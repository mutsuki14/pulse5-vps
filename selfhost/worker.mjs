import app from "./app.mjs";

const COOKIE = "__Host-pulse";
const TTL = 3600;
const EMAIL = "owner@pulse5.invalid";
const ROUTES = new Set(["/", "/live", "/history", "/stats", "/404"]);
const validKey = (value) =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const encode = (text) => new TextEncoder().encode(text);
const hex = (bytes) =>
  Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
const key = (secret) =>
  crypto.subtle.importKey(
    "raw",
    encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
const digest = async (admin, purpose) =>
  hex(
    await crypto.subtle.sign(
      "HMAC",
      admin,
      encode("pulse5/selfhost/v1/" + purpose),
    ),
  );
const fail = (status) => Response.json({ ok: false }, { status });
const target = (path) => (ROUTES.has(path) ? path : "/");

function respond(response) {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "private, no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  // Preserve the Origin header on same-origin form submissions and API POSTs.
  headers.set("Referrer-Policy", "same-origin");
  headers.append("Content-Security-Policy", "frame-ancestors 'none'");
  return new Response(response.body, { status: response.status, headers });
}

function accountPage(next, logout = false, invalid = false, vps = false) {
  const title = logout ? "退出当前设备" : "登录私人工作台";
  const detail = logout
    ? "退出后将停止后台交易并结束管理登录。平台交易授权需另行撤销。"
    : invalid
      ? "管理密钥无效，请重新输入。"
      : vps
        ? "请在 VPS 上执行 sudo pulse5 admin-key，输入 64 位管理密钥。"
        : "请使用部署时生成的 64 位管理密钥。";
  const form = logout
    ? '<button>确认退出</button><a href="/">返回工作台</a>'
    : '<input type="hidden" name="next" value="' +
      target(next) +
      '"><label for="key">管理密钥</label><input id="key" type="password" name="key" autocomplete="off" autocapitalize="none" spellcheck="false" required minlength="64" maxlength="64" pattern="[0-9a-f]{64}" placeholder="粘贴管理密钥"><button>登录工作台</button><small>此处只需管理密钥。请勿输入钱包私钥或助记词。</small>';
  return new Response(
    `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · Pulse5</title><style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;min-height:100dvh;display:grid;place-items:center;padding:18px;background:radial-gradient(ellipse at 25% 0,#133535,transparent 60%),#080f15;color:#edf7fa;font:16px/1.6 system-ui,sans-serif}
main{width:min(100%,420px);padding:clamp(22px,6vw,38px);border:1px solid #29404b;border-radius:22px;background:#101b25;box-shadow:0 20px 60px #0004}
b{color:#49e2bd;font-size:20px}svg{vertical-align:middle;margin-right:8px}h1{font-size:25px;margin:24px 0 4px}p{margin:0 0 24px;font-size:14px;color:#b6c8d1}p[role=alert]{color:#ff9c92}
label,small,a{display:block;font-size:14px}small,a{margin-top:18px;color:#a6bdc8;font-size:13px}a{text-align:center}input,button{width:100%;border:1px solid #345061;border-radius:10px;background:#09141d;color:inherit;font:inherit;margin-top:8px;padding:11px 14px}
button{margin-top:18px;border:none;background:#49e2bd;color:#092420;font-weight:700;cursor:pointer}button:hover{background:#73efd0}input:focus,button:focus{outline:2px solid #9bf6e1;outline-offset:3px}</style>
<main><b><svg width="36" height="28" viewBox="0 0 36 28" aria-hidden="true"><path d="M1 15h8l5-12 7 22 5-14 3 4h6" fill="none" stroke="currentColor" stroke-width="3" stroke-linejoin="round"/></svg>Pulse5</b><h1>${title}</h1><p${invalid ? ' role="alert"' : ""}>${detail}</p>
<form method="post" action="/_pulse/${logout ? "logout" : "login"}" autocomplete="off">${form}</form></main></html>`,
    {
      status: invalid ? 401 : 200,
      headers: {
        ...(!logout ? { "X-Pulse-Login": "1" } : {}),
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'",
      },
    },
  );
}
function redirect(token, next) {
  return new Response(null, {
    status: 303,
    headers: {
      Location: target(next),
      "Set-Cookie":
        COOKIE +
        "=" +
        token +
        "; Path=/; Max-Age=" +
        (token ? TTL : 0) +
        "; Secure; HttpOnly; SameSite=Strict",
    },
  });
}

async function sessionId(req, admin, origin) {
  const pairs = (req.headers.get("cookie") || "")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.startsWith(COOKIE + "="));
  const token = pairs.length === 1 ? pairs[0].slice(COOKIE.length + 1) : "";
  return validKey(token)
    ? digest(admin, "session/" + origin + "/" + token)
    : null;
}

async function login(req, url, db, admin, id, now) {
  if (
    !/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(
      req.headers.get("content-type") || "",
    )
  )
    return fail(415);
  if (Number(req.headers.get("content-length")) > 512) return fail(413);
  let body = "";
  if (req.body) {
    const reader = req.body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length + body.length > 512) {
        await reader.cancel();
        return fail(413);
      }
      body += decoder.decode(value);
    }
  }
  const fields = new URLSearchParams(body);
  const next = fields.get("next") ?? url.searchParams.get("next");
  const candidate = fields.get("key"),
    label = encode("pulse5/selfhost/v1/login");
  if (
    fields.getAll("key").length !== 1 ||
    !validKey(candidate) ||
    !(await crypto.subtle.verify(
      "HMAC",
      admin,
      await crypto.subtle.sign("HMAC", await key(candidate), label),
      label,
    ))
  )
    return accountPage(next, false, true);
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  const hash = await digest(admin, "session/" + url.origin + "/" + token);
  await db
    .prepare(
      "CREATE TABLE IF NOT EXISTS pulse_auth (id TEXT PRIMARY KEY, expires INTEGER NOT NULL)",
    )
    .run();
  await db
    .prepare("DELETE FROM pulse_auth WHERE expires<=? OR id=?")
    .bind(now, id ?? "")
    .run();
  await db
    .prepare("INSERT INTO pulse_auth (id,expires) VALUES (?,?)")
    .bind(hash, now + TTL)
    .run();
  return redirect(token, next);
}

async function handle(req, env, ctx) {
  const url = new URL(req.url),
    path = url.pathname;
  if (url.protocol !== "https:") return fail(403);
  if (!validKey(env.PULSE_ADMIN_KEY) || !env.DB) return fail(503);
  const post = req.method === "POST";
  if (!post && req.method !== "GET" && req.method !== "HEAD") return fail(405);
  const origin = req.headers.get("origin"),
    site = req.headers.get("sec-fetch-site");
  if (
    req.method === "GET" &&
    !origin &&
    site &&
    site !== "none" &&
    site !== "same-origin" &&
    req.headers.get("sec-fetch-mode") === "navigate" &&
    ROUTES.has(path)
  )
    return accountPage(path, false, false, !!env.VPS);
  if (
    ((post || origin !== null) && origin !== url.origin) ||
    (site !== null && site !== "same-origin" && (post || site !== "none"))
  )
    return fail(403);
  const db = env.DB;
  if (path === "/_pulse/health" && req.method === "GET") {
    if (env.BACKGROUND?.healthy === false) return fail(503);
    const row = await db
      .prepare(
        "SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('pulse_state','pulse_rounds','pulse_gemini','pulse_reviews','pulse_review_slots','pulse_live_orders')",
      )
      .first();
    return row?.n === 6 ? Response.json({ ok: true }) : fail(503);
  }
  const admin = await key(env.PULSE_ADMIN_KEY);
  const now = Math.floor(Date.now() / 1000);
  const id = await sessionId(req, admin, url.origin);
  if (path === "/_pulse/login")
    return post
      ? login(req, url, db, admin, id, now)
      : accountPage(url.searchParams.get("next"), false, false, !!env.VPS);
  if (path === "/_pulse/logout" && post) {
    if (id) {
      const valid = await db
        .prepare("DELETE FROM pulse_auth WHERE id=? AND expires>?")
        .bind(id, now)
        .run();
      if (valid.meta.changes === 1) env.BACKGROUND?.stop();
    }
    return redirect("", "/");
  }
  const session =
    id &&
    (await db
      .prepare("SELECT expires FROM pulse_auth WHERE id=?")
      .bind(id)
      .first());
  if (!session || !(session.expires > now))
    return !post && (ROUTES.has(path) || path === "/_pulse/logout")
      ? accountPage(path, false, false, !!env.VPS)
      : fail(401);
  if (path === "/_pulse/logout") return accountPage("/", true);
  if (
    !post &&
    /^\/(?:assets\/[A-Za-z0-9_-][A-Za-z0-9_.-]*|pulse\.png)$/.test(path)
  ) {
    return env.ASSETS.fetch(
      new Request(url.origin + path, { method: req.method }),
    );
  }
  if (!ROUTES.has(path) && !path.startsWith("/api/")) return fail(404);
  if (
    post &&
    (req.headers.get("x-pulse5") !== "1" ||
      !/^application\/json(?:\s*;|$)/i.test(
        req.headers.get("content-type") || "",
      ))
  )
    return fail(403);
  if (path === "/api/live/vps" || path === "/api/live/update") {
    if (!post || !env.VPS) return fail(404);
    const body = await req.text();
    if (body.length > 1024) return fail(413);
    let input;
    try {
      input = JSON.parse(body);
    } catch {
      return fail(400);
    }
    if (path === "/api/live/update") return env.VPS(input, true);
    if (!input || !["status", "save", "clear", "test"].includes(input.op))
      return fail(400);
    return env.VPS(input);
  }
  if (path === "/api/live/trng/preview") {
    if (req.method !== "GET" || !env.BACKGROUND) return fail(404);
    return env.BACKGROUND.handle({ op: "trng_preview" });
  }
  if (path === "/api/live/ladder/reset") {
    if (!post || !env.BACKGROUND) return fail(404);
    const body = await req.text();
    if (body.length > 1024) return fail(413);
    let input = {};
    if (body.trim()) {
      try {
        input = JSON.parse(body);
      } catch {
        return fail(400);
      }
    }
    return env.BACKGROUND.handle({
      op: "reset_ladder",
      confirmed: input?.confirmed !== false,
    });
  }
  if (path === "/api/live/ladder/step") {
    if (!post || !env.BACKGROUND) return fail(404);
    const body = await req.text();
    if (body.length > 1024) return fail(413);
    let input;
    try {
      input = JSON.parse(body);
    } catch {
      return fail(400);
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return fail(400);
    }
    return env.BACKGROUND.handle({
      op: "set_ladder_step",
      step: input.step,
      confirmed: input.confirmed !== false,
    });
  }
  if (path === "/api/live/background" || path === "/api/live/engine") {
    if (!post || !env.BACKGROUND) return fail(404);
    const body = await req.text();
    if (body.length > 4096) return fail(413);
    let input;
    try {
      input = JSON.parse(body);
    } catch {
      return fail(400);
    }
    return env.BACKGROUND.handle(input);
  }
  if (post && path === "/api/live/ledger" && env.BACKGROUND) {
    const data = await req
      .clone()
      .json()
      .catch(() => null);
    // Only the in-process controller can post a receipt for a scheduled buy.
    // A user may still reconcile an expired ambiguous order via its separate action.
    if (data?.op === "finish" && typeof data.id === "string") {
      const auto = await db
        .prepare(
          "SELECT 1 FROM pulse_live_orders WHERE id=? AND step IS NOT NULL",
        )
        .bind(data.id)
        .first();
      if (auto)
        return Response.json(
          { error: "后台交易回执由本机进程核对" },
          { status: 409 },
        );
    }
    if (
      (data?.op === "reserve" && data.automated === true) ||
      (env.BACKGROUND.active && !["list", "finish"].includes(data?.op))
    ) {
      return Response.json(
        { error: "请先停止本机后台任务，再手动操作" },
        { status: 409 },
      );
    }
  }
  // Only the in-process app receives the synthetic identity. No cookies or proxy claims.
  const headers = new Headers();
  for (const name of ["content-type", "origin", "sec-fetch-site", "x-pulse5"])
    if (req.headers.has(name)) headers.set(name, req.headers.get(name));
  headers.set("oai-authenticated-user-id", "pulse5-selfhost-owner");
  headers.set("oai-authenticated-user-email", EMAIL);
  return app.fetch(
    new Request(req, { headers }),
    {
      DB: db,
      PULSE_OWNER_EMAIL: EMAIL,
      PULSE_GEMINI_WRAP_KEY: await digest(admin, "gemini-wrap"),
      GEMINI_API_KEY: env.GEMINI_API_KEY,
    },
    ctx,
  );
}

export default {
  async fetch(req, env, ctx) {
    try {
      return respond(await handle(req, env, ctx));
    } catch {
      return respond(fail(503));
    }
  },
};

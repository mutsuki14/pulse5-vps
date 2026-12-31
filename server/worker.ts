import { loadLiveMarket, MarketError } from "./live-market";
import { liveLedger } from "./live-ledger";
import {
  checkEvGate,
  checkIntent,
  signalError,
  type OrderIntent,
} from "../shared/live-order";
import { refreshingPreview } from "../shared/preview";
import type { D1 } from "./db";
import { collect, settleHistory } from "./collect";
import { decide } from "./decision";
import { geminiOwner, geminiKey, hasGemini, manageGemini } from "./gemini";
import { fetchQuote, fetchBars, fetchOfficial } from "./feed";
import {
  modes,
  seconds,
  slot,
  type Bar,
  type Round,
  type Decision,
  type Mode,
} from "../shared/pulse";
import { freshQuote, isVenue, type StatePage } from "../shared/api";
import { reference, reviewReference } from "./reference";
import { claimReview, finishReview, reviewAt } from "./reviews";
import baseline from "./lastBars.json";

declare const __SHELL__: string, __LAST_ROUND__: Round;
const lastArchive = __LAST_ROUND__;
type Env = {
  DB: D1;
  ASSETS?: { fetch(req: Request): Promise<Response> };
  GEMINI_API_KEY?: string;
  PULSE_OWNER_EMAIL?: string;
  PULSE_GEMINI_WRAP_KEY?: string;
  PULSE_CRON_SECRET?: string;
};
type Context = { waitUntil(promise: Promise<unknown>): void };
type Cache = {
  lease: number;
  refreshed: number;
  ok: number;
  last_bar: number;
  stored: number;
};
const initial: Cache = {
  lease: 0,
  refreshed: 0,
  ok: 0,
  last_bar: baseline.at(-1)!.t,
  stored: 1,
};
const reply = (data: unknown, status = 200) =>
  Response.json(data, {
    status,
    headers: {
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
const fail = (message: string, status = 400) =>
  reply({ error: message }, status);
async function cache(db: D1) {
  return (
    (await db
      .prepare(
        "SELECT lease,refreshed,ok,last_bar,stored FROM pulse_state WHERE id=1",
      )
      .first<Cache>()) ?? initial
  );
}
async function chart(db: D1): Promise<Bar[]> {
  const data = await db
    .prepare("SELECT bars FROM pulse_state WHERE id=1")
    .first<{ bars: string }>();
  return data && data.bars !== "[]" ? JSON.parse(data.bars) : baseline;
}
async function refresh(db: D1, owner: string, now: number, stopAt?: number) {
  try {
    const res = await collect(db, lastArchive, now, await chart(db), stopAt);
    const tail = res.bars.at(-1)?.t ?? 0;
    const write = await db
      .prepare(
        "UPDATE pulse_state SET owner='',lease=0,refreshed=?,ok=?,last_bar=?,stored=1,bars=? WHERE id=1 AND owner=?",
      )
      .bind(now, +res.feedOk, tail, JSON.stringify(res.bars), owner)
      .run();
    if (!write.meta.changes) throw Error("Lease expired");
  } catch (error) {
    await db
      .prepare(
        "UPDATE pulse_state SET owner='',lease=0,refreshed=?,ok=0,stored=0 WHERE id=1 AND owner=?",
      )
      .bind(now, owner)
      .run();
    throw error;
  }
}
// The VPS can run with no dashboard and only poll during openings. Keep
// updating history in that case, but never hold the candle lease for Gamma.
const historyJobs = new WeakMap<D1, Promise<number | void>>();
function updateHistory(db: D1, now: number) {
  const active = historyJobs.get(db);
  if (active) return active;
  const work = settleHistory(db, now, lastArchive.t + 300)
    .catch(() => console.warn("Historical settlement unavailable"))
    .finally(() => historyJobs.delete(db));
  historyJobs.set(db, work);
  return work;
}
// Each isolate may disappear between requests. The update lease and last usable
// bars live in D1. A second, overlapping page will read the same saved rows.
export async function sync(
  db: D1,
  ctx: Context,
  scheduled = false,
  stopAt?: number,
  foregroundOpening = false,
) {
  const now = seconds();
  const meta = await cache(db);
  // Opening and review need prompt sampling. In between, avoid requesting a
  // new copy of the same candle on every client refresh.
  const retryOpening = now - slot(now) < 55 && (!meta.ok || !meta.stored);
  const interval =
    retryOpening || now % 60 < 14 || refreshingPreview(now) ? 4 : 22;
  if (
    meta.lease > now ||
    (!scheduled &&
      now - meta.refreshed < interval &&
      Math.floor(meta.refreshed / 60) === Math.floor(now / 60))
  )
    return meta;
  const owner = crypto.randomUUID();
  const threshold = scheduled
    ? now
    : Math.max(now - interval, Math.floor(now / 60) * 60 - 1);
  const lock = await db
    .prepare(
      `INSERT INTO pulse_state(id,owner,lease) VALUES(1,?,?)
 ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,lease=excluded.lease
 WHERE pulse_state.lease<=? AND pulse_state.refreshed<=?`,
    )
    .bind(
      owner,
      Math.min(now + 65, stopAt ? Math.ceil(stopAt / 1000) + 2 : Infinity),
      now,
      threshold,
    )
    .run();
  if (!lock.meta.changes) return cache(db);
  // Complete the write while this request is alive. Other clients holding
  // a valid snapshot can still read it instead of racing the collector.
  const job = refresh(db, owner, now, stopAt);
  // Register one lifetime promise per lease. A foreground opening only has
  // to await the candle write, even though the worker keeps settling history.
  const history = job.then(() => updateHistory(db, now));
  ctx.waitUntil(history.catch(() => undefined));
  // Cron callers expect to read any new results when their run completes.
  // Their wait is outside the lease and cannot delay a live snapshot.
  if (
    !scheduled &&
    (foregroundOpening || now - slot(now) < 55 || refreshingPreview(now))
  )
    await job;
  else await history;
  return cache(db);
}
function positive(value: string | null) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}
async function readPage(req: Request, env: Env, ctx: Context, url: URL) {
  const db = env.DB,
    after = positive(url.searchParams.get("after")),
    since = positive(url.searchParams.get("since"));
  const now = seconds();
  const state = after ? await cache(db) : await sync(db, ctx);
  const limit = 750;
  const { results } = await db
    .prepare(
      "SELECT body FROM pulse_rounds WHERE changed>=? AND t>? ORDER BY t ASC LIMIT ?",
    )
    .bind(Math.max(0, since - 4), Math.max(lastArchive.t, after), limit + 1)
    .all<{ body: string }>();
  const rows = results.slice(0, limit).map(({ body }) => {
    const row: Round = JSON.parse(body);
    if (row.ai?.status === "pending" && row.ai.at + 12 < now)
      row.ai.status = "timeout";
    return row;
  });
  const owner = geminiOwner(req, env);
  const activeReview = await reviewAt(db, slot(now), now);
  const page: StatePage = {
    review: activeReview?.slot ?? null,
    rows,
    now,
    more: results.length > limit,
    configured: await hasGemini(env, owner),
    canReview: !!owner,
    feedOk:
      !!state.ok && now - state.last_bar < 135 && now - state.refreshed < 70,
    stored: !!state.stored,
    fetching: state.lease > now,
    lastBar: state.last_bar || initial.last_bar,
  };
  return reply(page);
}
async function reviewCoinbase(
  db: D1,
  t: number,
  allowReviewed = false,
): Promise<Round | null> {
  const row = await db
    .prepare("SELECT body FROM pulse_rounds WHERE t=?")
    .bind(t)
    .first<{ body: string }>();
  if (!row) return null;
  const r: Round = JSON.parse(row.body);
  if ((!allowReviewed && r.ai) || r.source !== "live") return null;
  const [meta, quote] = await Promise.all([
    cache(db),
    fetchQuote().catch(() => null),
  ]);
  const now = seconds();
  return meta.ok &&
    meta.stored &&
    now - meta.last_bar <= 135 &&
    now - meta.refreshed <= 70 &&
    freshQuote(quote, now)
    ? r
    : null;
}

async function review(req: Request, env: Env) {
  const owner = geminiOwner(req, env);
  if (!owner) return fail("仅管理员可复核", 403);
  const input = (await req.json().catch(() => null)) as {
    mode: Mode;
    t: number;
    venue?: unknown;
  } | null;
  if (!input || !modes.includes(input.mode) || input.t !== slot(seconds()))
    return fail("场次或模式无效");
  // Legacy clients only submitted Coinbase rounds. Never treat "auto" as a
  // specific source or accept client-supplied features, quotes or directions.
  const { mode, t, venue = "coinbase" } = input;
  if (venue !== "coinbase" && !isVenue(venue)) return fail("行情来源无效");
  const key = await geminiKey(env, owner);
  if (!key) return fail("AI 未接入", 412);
  if (seconds() - t >= 55 || (await reviewAt(env.DB, t, seconds())))
    return fail("本场已发起复核或已过期", 409);
  const r =
    venue === "coinbase"
      ? await reviewCoinbase(env.DB, t)
      : await reviewReference(env.DB, venue, t);
  const now = seconds();
  if (
    !r ||
    r.t !== t ||
    r.source !== "live" ||
    r.ai ||
    !r.picks[mode]?.side ||
    now < t ||
    now - t >= 55
  )
    return fail("本场不满足实时复核条件", 409);
  const pending: Decision = {
    status: "pending",
    confidence: null,
    at: now,
    latency: 0,
  };
  const chosen = { t, venue } as const;
  if (!(await claimReview(env.DB, chosen, pending)))
    return fail("本场已发起复核或已过期", 409);
  let result: Decision;
  try {
    result =
      seconds() - t >= 55
        ? { ...pending, status: "timeout" }
        : await decide(r, key);
  } catch {
    result = { ...pending, status: "error" };
  }
  if (seconds() >= t + 60) result = { ...pending, status: "timeout" };
  await finishReview(env.DB, chosen, result);
  return reply(result);
}
async function scheduled(req: Request, env: Env, ctx: Context) {
  // Private Sites enforce access before dispatch. A separate secret is required
  // for unattended calls so that a future audience change cannot open writes.
  if (
    !env.PULSE_CRON_SECRET ||
    req.headers.get("X-Pulse-Cron") !== env.PULSE_CRON_SECRET
  )
    return fail("后台任务未启用或未授权", 403);
  const meta = await sync(env.DB, ctx, true);
  const t = slot(seconds());
  const saved = await env.DB.prepare("SELECT body FROM pulse_rounds WHERE t=?")
    .bind(t)
    .first<{ body: string }>();
  const ready =
    !!saved && (seconds() - t < 62 || !!JSON.parse(saved.body).review);
  const ok =
    !!meta.ok &&
    !!meta.stored &&
    ready &&
    meta.lease <= seconds() &&
    seconds() - meta.refreshed <= 65;
  return reply(
    {
      ok,
      slot: t,
      lastBar: meta.last_bar,
      refreshed: meta.refreshed,
      stored: !!saved,
    },
    ok ? 200 : 503,
  );
}
async function route(req: Request, env: Env, ctx: Context) {
  const url = new URL(req.url),
    path = url.pathname;
  if (path === "/api/gemini") return manageGemini(req, env);
  if (req.method === "GET" || req.method === "HEAD") {
    if (["/", "/stats", "/history", "/live", "/deploy", "/404"].includes(path))
      return new Response(req.method === "HEAD" ? null : __SHELL__, {
        status: path === "/404" ? 404 : 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-cache",
          "referrer-policy": "same-origin",
          "x-content-type-options": "nosniff",
          "content-security-policy":
            "script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; connect-src 'self' https://polymarket.com https://clob.polymarket.com https://relayer-v2.polymarket.com",
        },
      });
    if (path === "/api/live/market") {
      try {
        return reply(
          await loadLiveMarket(seconds(), url.searchParams.get("view") === "1"),
        );
      } catch (error) {
        return fail(
          error instanceof MarketError ? error.message : "公开盘口暂不可用",
          503,
        );
      }
    }
    if (path === "/api/ticker") {
      const q = await fetchQuote().catch(() => null),
        now = seconds();
      return reply({ quote: q && q.t <= now + 5 ? q : null, now });
    }
    if (path === "/api/chart") return reply({ bars: await chart(env.DB) });
    if (path === "/api/health") {
      const meta = await cache(env.DB);
      const data = await env.DB.prepare(
        "SELECT COUNT(*) n, MAX(t) latest FROM pulse_rounds",
      ).first();
      return reply({
        status: "ok",
        archiveEnd: lastArchive.t + 300,
        db: data,
        lastBar: meta.last_bar,
        refreshed: meta.refreshed,
        feedOk: !!meta.ok && seconds() - meta.last_bar < 135,
        stored: !!meta.stored,
      });
    }
    if (env.ASSETS && !path.startsWith("/api/")) return env.ASSETS.fetch(req);
    return fail("页面不存在", 404);
  }
  if (req.method !== "POST") return fail("不支持该请求", 405);
  if (path === "/api/scheduled/pulse") return scheduled(req, env, ctx);
  if (
    req.headers.get("X-Pulse5") !== "1" ||
    req.headers.get("sec-fetch-site") === "cross-site" ||
    (req.headers.get("Origin") && req.headers.get("Origin") !== url.origin)
  )
    return fail("无效来源", 403);
  if (path === "/api/live/ledger") {
    const owner = geminiOwner(req, env);
    if (!owner) return fail("仅站点所有者可使用实盘", 403);
    if (
      req.headers.get("Origin") !== url.origin ||
      !req.headers.get("Content-Type")?.includes("application/json")
    )
      return fail("请在本站内操作", 403);
    const body = await req.text();
    if (body.length > 3000) return fail("请求过长");
    let input;
    try {
      input = JSON.parse(body);
    } catch {
      return fail("请求无效");
    }
    if (input?.op === "reserve") {
      const i = input as OrderIntent;
      if (
        !modes.includes(i.mode) ||
        !(isVenue(i.venue) || i.venue === "coinbase") ||
        i.t !== slot(seconds()) ||
        ![1, -1].includes(i.side) ||
        typeof i.automated !== "boolean" ||
        i.late !== undefined ||
        i.evGate !== undefined ||
        i.gtd !== undefined ||
        i.hybrid !== undefined ||
        i.gtdUntil !== undefined ||
        typeof i.requireAI !== "boolean" ||
        (i.automated && i.requireAI) ||
        seconds() - i.t < 2 ||
        seconds() - i.t >= 55
      )
        return fail("实盘场次或参数无效", 409);
      // No signing credentials reach this endpoint. Re-read both the public book
      // and the site's own frozen opening before claiming the daily budget.
      const [decision, opening, book] = await Promise.all([
        i.requireAI ? reviewAt(env.DB, i.t, seconds()) : null,
        i.venue === "coinbase"
          ? reviewCoinbase(env.DB, i.t, true)
          : reviewReference(env.DB, i.venue, i.t),
        loadLiveMarket(seconds()).catch(() => null),
      ]);
      if (!opening || opening.picks[i.mode]?.side !== i.side || !book)
        return fail("当前信号或盘口无法确认", 409);
      if (decision && decision.slot.venue !== i.venue)
        return fail("复核行情来源已变化", 409);
      const msg = signalError(
        { ...opening, ai: decision?.decision ?? null },
        i.mode,
        seconds(),
        i.requireAI,
      );
      if (msg) return fail(msg, 409);
      try {
        const checkedAt = seconds();
        checkIntent(i, book, checkedAt);
        // A browser reservation has no independently confirmed override.
        checkEvGate(opening, i.mode, book, checkedAt, i.amount, i.limit);
      } catch {
        return fail("市场、报价、净期望或额度未通过核验", 409);
      }
    }
    return liveLedger(env.DB, owner, input, seconds());
  }
  if (path === "/api/reference") {
    const venue = url.searchParams.get("venue") ?? "auto";
    if (venue !== "auto" && !isVenue(venue)) return fail("行情来源无效");
    const data = await reference(env.DB, venue);
    const owner = geminiOwner(req, env);
    const [match, configured] = await Promise.all([
      reviewAt(env.DB, slot(data.now), data.now),
      hasGemini(env, owner),
    ]);
    data.configured = configured;
    data.canReview = !!owner;
    data.review = match?.slot ?? null;
    if (match?.slot.venue === data.venue && data.current?.t === match.slot.t)
      data.current = { ...data.current, ai: match.decision };
    return reply(data);
  }
  if (path === "/api/health/feed") {
    const now = seconds(),
      minute = Math.floor(now / 60) * 60;
    const format = url.searchParams.get("format");
    if (format === "official") {
      const slots = Array.from(
        { length: 5 },
        (_, i) => slot(now) - (i + 3) * 300,
      );
      const official = await fetchOfficial(slots);
      return reply({ now, count: official.size, requested: slots.length });
    }
    if (
      format !== "iso" &&
      format !== "recent" &&
      format !== "unix" &&
      format !== "advanced" &&
      format !== "closed"
    )
      return fail("时间格式无效");
    try {
      const bars = await fetchBars(minute - 84 * 60, minute + 60, format);
      return reply({
        now,
        count: bars.length,
        first: bars.at(0)?.t ?? null,
        last: bars.at(-1)?.t ?? null,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "";
      return reply({
        now,
        count: 0,
        reason:
          reason.match(/Public feed HTTP [0-9]{3}/)?.[0] ??
          (error instanceof Error ? error.name : "unavailable"),
      });
    }
  }
  if (path === "/api/state") return readPage(req, env, ctx, url);
  if (path === "/api/review") return review(req, env);
  return fail("无对应接口", 404);
}
export default {
  async fetch(req: Request, env: Env, ctx: Context) {
    try {
      return await route(req, env, ctx);
    } catch (error) {
      console.warn(
        "Pulse5 request failed",
        error instanceof Error ? error.name : "Error",
      );
      return fail("数据暂不可用，请稍后重试", 503);
    }
  },
};

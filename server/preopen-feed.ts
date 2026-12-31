import type { SecBar } from "../shared/pulse";
import { DEFAULT_PREOPEN_MAX_CLOCK_DRIFT_MS } from "../shared/engine";

const COINBASE_WS_URL = "wss://ws-feed.exchange.coinbase.com";
const BINANCE_WS_URL = "wss://data-stream.binance.vision/ws/btcusdt@kline_1s";
const BINANCE_TIME_URL = "https://data-api.binance.vision/api/v3/time";
const COINBASE_TIME_URL = "https://api.exchange.coinbase.com/time";

type Timer = ReturnType<typeof setTimeout>;
type SpotListener = (price: number, tsMs: number) => void;

export type PreOpenClockStatus = {
  synced: boolean;
  driftMs: number | null;
  rttMs: number | null;
  at: number | null;
  source: "binance" | "coinbase" | null;
  reason: string;
};

export type PreOpenFeedStatus = {
  running: boolean;
  coinbaseConnected: boolean;
  binanceConnected: boolean;
  coinbaseAgeMs: number | null;
  binanceAgeMs: number | null;
  spotUsd: number | null;
  binanceUsd: number | null;
  basisBp: number | null;
  clock: PreOpenClockStatus;
};

export type PreOpenSecBarsResult =
  | {
      ok: true;
      secBars: SecBar[];
      spotNow: number;
      driftMs: number;
      crossReturnDiffBp: number | null;
      basisBp: number | null;
    }
  | { ok: false; reason: string };

export type PreOpenFeedOptions = {
  maxClockDriftMs?: number;
  maxTickAgeMs?: number;
  maxGapSec?: number;
  maxCrossReturnDiffBp?: number;
  maxBasisBp?: number;
  requireDualFeed?: boolean;
  nowMs?: () => number;
  fetchImpl?: typeof fetch;
  webSocketCtor?: typeof WebSocket;
};

type SecBucket = {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
};

function updateBucket(
  map: Map<number, SecBucket>,
  sec: number,
  price: number,
  vol = 0,
  o?: number,
  h?: number,
  l?: number,
) {
  if (!Number.isSafeInteger(sec) || !(price > 0) || !Number.isFinite(price))
    return;
  const existing = map.get(sec);
  const open = o !== undefined && o > 0 ? o : price;
  const high = h !== undefined && h > 0 ? h : price;
  const low = l !== undefined && l > 0 ? l : price;
  if (!existing) {
    map.set(sec, {
      t: sec,
      o: open,
      h: Math.max(open, high, price),
      l: Math.min(open, low, price),
      c: price,
      v: Math.max(0, vol),
    });
  } else {
    if (high > existing.h) existing.h = high;
    if (low < existing.l) existing.l = low;
    if (price > existing.h) existing.h = price;
    if (price < existing.l) existing.l = price;
    existing.c = price;
    existing.v += Math.max(0, vol);
  }
  // Retain trailing 180 seconds only (bounded memory).
  if (map.size > 220) {
    const cutoff = sec - 180;
    for (const key of map.keys()) {
      if (key < cutoff) map.delete(key);
    }
  }
}

/**
 * Zero-cold-start USD-native pre-open 1-second feed for V2.3_PreOpenHybrid:
 * - Primary: public Coinbase BTC-USD Ticker WS (zero USDT/USD premium bias)
 * - Secondary circuit breaker: public Binance BTCUSDT 1s kline WS (checks
 *   60s relative-return divergence so normal +11..+16bp USDT premium never
 *   causes false alarms while catching stale/erroneous primary feeds)
 * - Precision millisecond clock-drift guard (|drift| < 100ms fail-closed)
 * - Sub-second SpotCancel listener hook for resting PostOnly Maker orders
 */
export function createPreOpenFeed(options: PreOpenFeedOptions = {}) {
  const maxClockDriftMs =
    options.maxClockDriftMs ?? DEFAULT_PREOPEN_MAX_CLOCK_DRIFT_MS;
  const maxTickAgeMs = options.maxTickAgeMs ?? 2500;
  const maxGapSec = options.maxGapSec ?? 3;
  const maxCrossReturnDiffBp = options.maxCrossReturnDiffBp ?? 15;
  const maxBasisBp = options.maxBasisBp ?? 100;
  const requireDualFeed = options.requireDualFeed ?? true;
  const nowMs = options.nowMs ?? (() => Date.now());
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const WsCtor = options.webSocketCtor ?? globalThis.WebSocket;

  const cbBuckets = new Map<number, SecBucket>();
  const bnBuckets = new Map<number, SecBucket>();
  const listeners = new Set<SpotListener>();

  let running = false;
  let cbWs: WebSocket | undefined;
  let bnWs: WebSocket | undefined;
  let cbRetry: Timer | undefined;
  let bnRetry: Timer | undefined;
  let clockTimer: Timer | undefined;
  let cbFailures = 0;
  let bnFailures = 0;

  let cbLastPrice: number | null = null;
  let cbLastAt: number | null = null;
  let bnLastPrice: number | null = null;
  let bnLastAt: number | null = null;

  let clockState: PreOpenClockStatus = {
    synced: false,
    driftMs: null,
    rttMs: null,
    at: null,
    source: null,
    reason: "尚未完成毫秒级时钟同步核验",
  };

  function ingestCoinbase(price: number, tsMs = nowMs(), size = 0) {
    if (!(price > 0) || !Number.isFinite(price) || !Number.isFinite(tsMs))
      return;
    if (
      (cbLastAt !== null && tsMs < cbLastAt) ||
      tsMs > nowMs() + maxClockDriftMs
    )
      return;
    const sec = Math.floor(tsMs / 1000);
    updateBucket(cbBuckets, sec, price, size);
    cbLastPrice = price;
    cbLastAt = tsMs;
    for (const fn of listeners) {
      try {
        fn(price, tsMs);
      } catch {
        // Never allow an observer failure to break tick ingestion.
      }
    }
  }

  function ingestBinance(
    price: number,
    tsMs = nowMs(),
    ohlc?: { o?: number; h?: number; l?: number; v?: number },
  ) {
    if (!(price > 0) || !Number.isFinite(price) || !Number.isFinite(tsMs))
      return;
    if (
      (bnLastAt !== null && tsMs < bnLastAt) ||
      tsMs > nowMs() + maxClockDriftMs
    )
      return;
    const sec = Math.floor(tsMs / 1000);
    updateBucket(
      bnBuckets,
      sec,
      price,
      ohlc?.v ?? 0,
      ohlc?.o,
      ohlc?.h,
      ohlc?.l,
    );
    bnLastPrice = price;
    bnLastAt = tsMs;
  }

  function setClockSample(
    driftMs: number,
    rttMs: number,
    source: "binance" | "coinbase",
    atMs = nowMs(),
  ) {
    const ok =
      Number.isFinite(driftMs) &&
      Number.isFinite(rttMs) &&
      rttMs >= 0 &&
      rttMs <= 1500 &&
      Math.abs(driftMs) < maxClockDriftMs;
    clockState = {
      synced: ok,
      driftMs: Math.round(driftMs),
      rttMs: Math.round(rttMs),
      at: atMs,
      source,
      reason: ok
        ? "时钟已同步"
        : rttMs > 1500
          ? "对时往返延迟过高"
          : `时钟偏差 ${Math.round(driftMs)}ms 超出 ${maxClockDriftMs}ms 盘前上限`,
    };
    return clockState;
  }

  async function probeEndpoint(
    url: string,
    parseMs: (data: Record<string, unknown>) => number | null,
    source: "binance" | "coinbase",
  ): Promise<PreOpenClockStatus | null> {
    if (typeof fetchFn !== "function") return null;
    const t0 = nowMs();
    const m0 = performance.now();
    try {
      const res = await fetchFn(url, {
        cache: "no-store",
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.timeout(2500),
        headers: { Accept: "application/json" },
      });
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        return null;
      }
      const data = (await res.json()) as Record<string, unknown>;
      const t1 = nowMs();
      const rtt = performance.now() - m0;
      const wallJump = Math.abs(t1 - t0 - rtt);
      if (rtt < 0 || rtt > 1500 || wallJump > 100) return null;
      const serverMs = parseMs(data);
      if (serverMs === null || !Number.isFinite(serverMs)) return null;
      const mid = (t0 + t1) / 2;
      return setClockSample(serverMs - mid, rtt, source, t1);
    } catch {
      return null;
    }
  }

  async function checkClock(): Promise<PreOpenClockStatus> {
    const primary = await probeEndpoint(
      BINANCE_TIME_URL,
      (d) =>
        typeof d.serverTime === "number" && Number.isFinite(d.serverTime)
          ? d.serverTime
          : null,
      "binance",
    );
    if (primary) return primary;
    const fallback = await probeEndpoint(
      COINBASE_TIME_URL,
      (d) =>
        typeof d.epoch === "number" && Number.isFinite(d.epoch)
          ? d.epoch * 1000
          : null,
      "coinbase",
    );
    if (fallback) return fallback;
    clockState = {
      ...clockState,
      synced: false,
      reason: "毫秒级时钟对时接口暂不可用，盘前腿自动降级",
    };
    return clockState;
  }

  function closeSocket(ws?: WebSocket) {
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    try {
      ws.close();
    } catch {
      /* already closed */
    }
  }

  function connectCoinbase() {
    if (!running || typeof WsCtor === "undefined") return;
    let ws: WebSocket;
    try {
      ws = cbWs = new WsCtor(COINBASE_WS_URL);
    } catch {
      scheduleCbRetry();
      return;
    }
    ws.onopen = () => {
      if (cbWs !== ws) return;
      cbFailures = 0;
      try {
        ws.send(
          JSON.stringify({
            type: "subscribe",
            product_ids: ["BTC-USD"],
            channels: ["ticker"],
          }),
        );
      } catch {
        if (cbWs === ws) scheduleCbRetry();
      }
    };
    ws.onmessage = ({ data }) => {
      if (cbWs !== ws || typeof data !== "string" || data.length > 65536)
        return;
      try {
        const msg = JSON.parse(data) as Record<string, unknown>;
        if (msg.type !== "ticker" || msg.product_id !== "BTC-USD") return;
        const price = Number(msg.price);
        const size = Number(msg.last_size ?? 0);
        const parsedTime =
          typeof msg.time === "string" ? Date.parse(msg.time) : NaN;
        // A replay or malformed timestamp must never refresh the spot or trigger a cancel.
        if (!Number.isFinite(parsedTime) || nowMs() - parsedTime > maxTickAgeMs)
          return;
        ingestCoinbase(price, parsedTime, Number.isFinite(size) ? size : 0);
      } catch {
        /* ignore malformed tick */
      }
    };
    ws.onerror = () => {
      if (cbWs === ws) scheduleCbRetry();
    };
    ws.onclose = () => {
      if (cbWs === ws) scheduleCbRetry();
    };
  }

  function scheduleCbRetry() {
    closeSocket(cbWs);
    cbWs = undefined;
    if (!running) return;
    clearTimeout(cbRetry);
    const delay = Math.min(15000, 750 * 2 ** Math.min(cbFailures++, 4));
    cbRetry = setTimeout(connectCoinbase, delay);
    cbRetry.unref?.();
  }

  function connectBinance() {
    if (!running || typeof WsCtor === "undefined") return;
    let ws: WebSocket;
    try {
      ws = bnWs = new WsCtor(BINANCE_WS_URL);
    } catch {
      scheduleBnRetry();
      return;
    }
    ws.onopen = () => {
      if (bnWs !== ws) return;
      bnFailures = 0;
    };
    ws.onmessage = ({ data }) => {
      if (bnWs !== ws || typeof data !== "string" || data.length > 65536)
        return;
      try {
        const msg = JSON.parse(data) as {
          k?: {
            t?: number;
            o?: string;
            h?: string;
            l?: string;
            c?: string;
            v?: string;
          };
        };
        const k = msg.k;
        if (
          !k ||
          typeof k.t !== "number" ||
          !Number.isSafeInteger(k.t) ||
          k.t % 1000 !== 0 ||
          nowMs() - k.t > Math.max(maxTickAgeMs, 3500)
        )
          return;
        const c = Number(k.c),
          o = Number(k.o),
          h = Number(k.h),
          l = Number(k.l),
          v = Number(k.v ?? 0);
        if (!(c > 0)) return;
        ingestBinance(c, k.t, {
          o: o > 0 ? o : c,
          h: h > 0 ? h : c,
          l: l > 0 ? l : c,
          v: Number.isFinite(v) ? v : 0,
        });
      } catch {
        /* ignore malformed kline */
      }
    };
    ws.onerror = () => {
      if (bnWs === ws) scheduleBnRetry();
    };
    ws.onclose = () => {
      if (bnWs === ws) scheduleBnRetry();
    };
  }

  function scheduleBnRetry() {
    closeSocket(bnWs);
    bnWs = undefined;
    if (!running) return;
    clearTimeout(bnRetry);
    const delay = Math.min(15000, 750 * 2 ** Math.min(bnFailures++, 4));
    bnRetry = setTimeout(connectBinance, delay);
    bnRetry.unref?.();
  }

  function scheduleClockPoll() {
    if (!running) return;
    clearTimeout(clockTimer);
    clockTimer = setTimeout(() => {
      if (!running) return;
      void checkClock().finally(scheduleClockPoll);
    }, 60_000);
    clockTimer.unref?.();
  }

  function start() {
    if (running) return;
    running = true;
    connectCoinbase();
    connectBinance();
    void checkClock().finally(scheduleClockPoll);
  }

  function stop() {
    running = false;
    clearTimeout(cbRetry);
    clearTimeout(bnRetry);
    clearTimeout(clockTimer);
    closeSocket(cbWs);
    closeSocket(bnWs);
    cbWs = undefined;
    bnWs = undefined;
  }

  function buildSecBars(
    t: number,
    dSec: number,
    atMs = nowMs(),
  ): PreOpenSecBarsResult {
    if (!Number.isSafeInteger(t) || t % 300 !== 0) {
      return { ok: false, reason: "invalid_slot" };
    }
    const k = 60 + dSec;
    if (!Number.isSafeInteger(k) || k < 10 || k > 60) {
      return { ok: false, reason: "invalid_preopen_lead" };
    }
    // 1. Strict millisecond clock-sync guard (fail-closed if >= 100ms or stale > 120s)
    if (
      !clockState.synced ||
      clockState.driftMs === null ||
      clockState.at === null ||
      !Number.isFinite(atMs) ||
      atMs < clockState.at ||
      atMs - clockState.at > 120_000 ||
      Math.abs(clockState.driftMs) >= maxClockDriftMs
    ) {
      return { ok: false, reason: "clock_drift_unsynced" };
    }
    // 2. Freshness of primary USD-native Coinbase 1s feed
    if (
      cbLastAt === null ||
      cbLastPrice === null ||
      cbLastAt > atMs + maxClockDriftMs ||
      atMs - cbLastAt > maxTickAgeMs
    ) {
      return { ok: false, reason: "coinbase_feed_stale" };
    }

    // 3. Assemble contiguous [t - 60 .. t - 60 + k - 1] 1s OHLC bars (carry <= maxGapSec)
    const startSec = t - 60;
    let seedPrice: number | null = null;
    for (let lookback = 0; lookback <= maxGapSec; lookback++) {
      const b = cbBuckets.get(startSec - lookback);
      if (b) {
        seedPrice = b.c;
        break;
      }
    }
    if (seedPrice === null) {
      return { ok: false, reason: "incomplete_twap_window" };
    }

    const secBars: SecBar[] = [];
    let gap = 0;
    let lastC = seedPrice;
    let populated = 0;
    for (let i = 0; i < k; i++) {
      const sec = startSec + i;
      const b = cbBuckets.get(sec);
      if (b) {
        gap = 0;
        populated++;
        lastC = b.c;
        secBars.push({ t: sec, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v });
      } else {
        gap++;
        if (gap > maxGapSec) {
          return { ok: false, reason: "twap_feed_gap" };
        }
        secBars.push({ t: sec, o: lastC, h: lastC, l: lastC, c: lastC, v: 0 });
      }
    }
    if (populated < Math.floor(k * 0.5)) {
      return { ok: false, reason: "sparse_twap_ticks" };
    }

    // 4. Dual-venue circuit breaker: compare window return divergence (cancels USDT premium)
    const bnFresh =
      bnLastAt !== null &&
      bnLastPrice !== null &&
      bnLastAt <= atMs + maxClockDriftMs &&
      atMs - bnLastAt <= Math.max(maxTickAgeMs, 3500);
    if (requireDualFeed && !bnFresh) {
      return { ok: false, reason: "secondary_feed_stale" };
    }
    let crossReturnDiffBp: number | null = null;
    let basisBp: number | null = null;
    if (bnFresh && bnLastPrice !== null) {
      basisBp = ((bnLastPrice - cbLastPrice) / cbLastPrice) * 10000;
      if (Math.abs(basisBp) > maxBasisBp) {
        return { ok: false, reason: "extreme_cross_venue_basis" };
      }
      // Find earliest & latest Binance 1s buckets inside [startSec, startSec + k - 1]
      let bnFirst: SecBucket | undefined;
      let bnLast: SecBucket | undefined;
      for (let i = 0; i < Math.min(5, k); i++) {
        bnFirst = bnBuckets.get(startSec + i);
        if (bnFirst) break;
      }
      for (let i = k - 1; i >= Math.max(0, k - 5); i--) {
        bnLast = bnBuckets.get(startSec + i);
        if (bnLast) break;
      }
      if (bnFirst && bnLast && bnFirst.o > 0 && secBars[0].o > 0) {
        const cbRetBp = ((lastC - secBars[0].o) / secBars[0].o) * 10000;
        const bnRetBp = ((bnLast.c - bnFirst.o) / bnFirst.o) * 10000;
        crossReturnDiffBp = Math.abs(cbRetBp - bnRetBp);
        if (crossReturnDiffBp > maxCrossReturnDiffBp) {
          return { ok: false, reason: "dual_feed_return_divergence" };
        }
      } else if (requireDualFeed) {
        return { ok: false, reason: "secondary_window_incomplete" };
      }
    }

    return {
      ok: true,
      secBars,
      spotNow: lastC,
      driftMs: clockState.driftMs,
      crossReturnDiffBp,
      basisBp,
    };
  }

  function status(): PreOpenFeedStatus {
    const n = nowMs();
    const basisBp =
      cbLastPrice && bnLastPrice
        ? Math.round(((bnLastPrice - cbLastPrice) / cbLastPrice) * 100000) / 10
        : null;
    return {
      running,
      coinbaseConnected: cbWs?.readyState === 1,
      binanceConnected: bnWs?.readyState === 1,
      coinbaseAgeMs: cbLastAt === null ? null : Math.max(0, n - cbLastAt),
      binanceAgeMs: bnLastAt === null ? null : Math.max(0, n - bnLastAt),
      spotUsd: cbLastPrice,
      binanceUsd: bnLastPrice,
      basisBp,
      clock: {
        ...clockState,
        synced:
          clockState.synced &&
          clockState.at !== null &&
          n >= clockState.at &&
          n - clockState.at <= 120_000,
      },
    };
  }

  function onSpot(fn: SpotListener) {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }

  return {
    start,
    stop,
    status,
    latestSpot: () =>
      cbLastPrice !== null &&
      cbLastAt !== null &&
      cbLastAt <= nowMs() + maxClockDriftMs &&
      nowMs() - cbLastAt <= maxTickAgeMs
        ? { price: cbLastPrice, at: cbLastAt }
        : null,
    buildSecBars,
    checkClock,
    setClockSample,
    ingestCoinbase,
    ingestBinance,
    onSpot,
  };
}

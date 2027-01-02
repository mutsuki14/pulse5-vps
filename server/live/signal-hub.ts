import type { Bar, Direction, SecBar } from "../../shared/pulse";
import type {
  FeedSourceId,
  SignalHubSnapshot,
  SignalSourceHealth,
} from "../../shared/live-v3";

const COINBASE_WS_URL = "wss://ws-feed.exchange.coinbase.com";
const KRAKEN_WS_URL = "wss://ws.kraken.com/v2";
const BITSTAMP_WS_URL = "wss://ws.bitstamp.net";
const BINANCE_WS_URL = "wss://data-stream.binance.vision/ws/btcusdt@kline_1s";

const COINBASE_CANDLES_URL =
  "https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=60";
const BINANCE_KLINES_URL =
  "https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1m&limit=120";
const BINANCE_1S_BACKFILL_URL =
  "https://data-api.binance.vision/api/v3/klines?symbol=BTCUSDT&interval=1s&limit=420";
const KRAKEN_OHLC_URL =
  "https://api.kraken.com/0/public/OHLC?pair=XBTUSD&interval=1";

type Timer = ReturnType<typeof setTimeout>;
type SpotListener = (price: number, tsMs: number, source: FeedSourceId) => void;

type SecBucket = {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
};

type SourceRuntime = {
  id: FeedSourceId;
  label: string;
  role: SignalSourceHealth["role"];
  staleLimitMs: number;
  ws?: WebSocket;
  retryTimer?: Timer;
  connected: boolean;
  lastPrice: number | null;
  lastTickAtMs: number | null;
  lastFrameAtMs: number | null;
  failures: number;
  reconnects: number;
  zombieKills: number;
  buckets: Map<number, SecBucket>;
};

export type SignalHubSecBarsResult =
  | {
      ok: true;
      secBars: SecBar[];
      spotNow: number;
      sourceUsed: FeedSourceId;
      basisBp: number | null;
      crossReturnDiffBp: number | null;
    }
  | { ok: false; reason: string };

export type LocalSlotTwapEstimate =
  | {
      ok: true;
      slotT: number;
      openTwap: number;
      closeTwap: number;
      deltaBp: number;
      winner: Direction;
      openCount: number;
      closeCount: number;
      remSec: number;
      sigma1sBp: number;
      remStdBp: number;
      sourceUsed: FeedSourceId;
      crossSourceStitched: boolean;
    }
  | { ok: false; reason: string };

export type SignalHubOptions = {
  maxGapSec?: number;
  maxCrossReturnDiffBp?: number;
  maxBasisBp?: number;
  enableBitstamp?: boolean;
  nowMs?: () => number;
  fetchImpl?: typeof fetch;
  webSocketCtor?: typeof WebSocket;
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
  const open = o !== undefined && o > 0 ? o : price;
  const high = h !== undefined && h > 0 ? h : price;
  const low = l !== undefined && l > 0 ? l : price;
  const cur = map.get(sec);
  if (!cur) {
    map.set(sec, {
      t: sec,
      o: open,
      h: Math.max(open, high, price),
      l: Math.min(open, low, price),
      c: price,
      v: Math.max(0, vol),
    });
  } else {
    if (high > cur.h) cur.h = high;
    if (low < cur.l) cur.l = low;
    if (price > cur.h) cur.h = price;
    if (price < cur.l) cur.l = price;
    cur.c = price;
    cur.v += Math.max(0, vol);
  }
  if (map.size > 1020) {
    const cutoff = sec - 960;
    for (const k of map.keys()) {
      if (k < cutoff) map.delete(k);
    }
  }
}

/**
 * Multi-source redundant real-time market data hub (Live Engine v3.0):
 * - 3 USD-native WS sources (Coinbase BTC-USD primary + Kraken BTC/USD + Bitstamp btcusd)
 * - 1 ultra-stable 1s kline WS (Binance BTCUSDT) with online USDT/USD basis tracker
 *   serving BOTH as cross-exchange divergence circuit breaker AND seamless calibrated fallback
 * - 2.5s silent-stall / half-open TCP zombie socket watchdog per source
 * - 3-tier 1m context bar backfill (Coinbase -> basis-calibrated Binance -> Kraken)
 *   + local 1s->1m bar rollup so 60m context never drops even under REST rate limits
 */
export class SignalHub {
  private readonly maxGapSec: number;
  private readonly maxCrossReturnDiffBp: number;
  private readonly maxBasisBp: number;
  private readonly enableBitstamp: boolean;
  private readonly nowMs: () => number;
  private readonly fetchFn: typeof fetch;
  private readonly WsCtor: typeof WebSocket | undefined;

  private readonly sources: Record<FeedSourceId, SourceRuntime>;
  private readonly listeners = new Set<SpotListener>();
  private readonly minuteBars = new Map<number, Bar>();
  private readonly slotOpenTwapCache = new Map<
    string,
    { twap: number; count: number; source: FeedSourceId }
  >();

  private running = false;
  private watchdogTimer?: Timer;
  private contextTimer?: Timer;
  private basisEmaBp: number | null = null;
  private basisUpdatedAtMs = 0;
  private lastCrossReturnDiffBp: number | null = null;
  private contextSource: string | null = null;
  private contextFetching = false;

  constructor(options: SignalHubOptions = {}) {
    this.maxGapSec = options.maxGapSec ?? 3;
    this.maxCrossReturnDiffBp = options.maxCrossReturnDiffBp ?? 15;
    this.maxBasisBp = options.maxBasisBp ?? 100;
    this.enableBitstamp = options.enableBitstamp ?? true;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.fetchFn = options.fetchImpl ?? globalThis.fetch;
    this.WsCtor = options.webSocketCtor ?? globalThis.WebSocket;

    this.sources = {
      coinbase: {
        id: "coinbase",
        label: "Coinbase BTC-USD",
        role: "primary_usd",
        staleLimitMs: 2500,
        connected: false,
        lastPrice: null,
        lastTickAtMs: null,
        lastFrameAtMs: null,
        failures: 0,
        reconnects: 0,
        zombieKills: 0,
        buckets: new Map(),
      },
      kraken: {
        id: "kraken",
        label: "Kraken BTC/USD",
        role: "backup_usd",
        staleLimitMs: 6500,
        connected: false,
        lastPrice: null,
        lastTickAtMs: null,
        lastFrameAtMs: null,
        failures: 0,
        reconnects: 0,
        zombieKills: 0,
        buckets: new Map(),
      },
      bitstamp: {
        id: "bitstamp",
        label: "Bitstamp BTC/USD",
        role: "backup_usd",
        staleLimitMs: 15000,
        connected: false,
        lastPrice: null,
        lastTickAtMs: null,
        lastFrameAtMs: null,
        failures: 0,
        reconnects: 0,
        zombieKills: 0,
        buckets: new Map(),
      },
      binance_1s: {
        id: "binance_1s",
        label: "Binance BTCUSDT 1s",
        role: "basis_fallback",
        staleLimitMs: 2500,
        connected: false,
        lastPrice: null,
        lastTickAtMs: null,
        lastFrameAtMs: null,
        failures: 0,
        reconnects: 0,
        zombieKills: 0,
        buckets: new Map(),
      },
    };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.connectSource("coinbase");
    this.connectSource("kraken");
    if (this.enableBitstamp) this.connectSource("bitstamp");
    this.connectSource("binance_1s");

    this.watchdogTimer = setInterval(() => this.runWatchdog(), 1000);
    this.watchdogTimer.unref?.();

    void this.refreshContextBars();
    void this.backfillRecent1sBars();
    this.contextTimer = setInterval(() => {
      this.rollupCompletedMinuteFromSeconds();
      void this.refreshContextBars();
    }, 30_000);
    this.contextTimer.unref?.();
  }

  stop(): void {
    this.running = false;
    clearInterval(this.watchdogTimer);
    clearInterval(this.contextTimer);
    this.watchdogTimer = undefined;
    this.contextTimer = undefined;
    for (const s of Object.values(this.sources)) {
      clearTimeout(s.retryTimer);
      s.retryTimer = undefined;
      this.closeSocket(s);
    }
    this.listeners.clear();
  }

  onSpot(listener: SpotListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Direct tick ingestion (also used by deterministic chaos/failover unit tests). */
  ingestTick(
    id: FeedSourceId,
    price: number,
    tsMs = this.nowMs(),
    ohlc?: { o?: number; h?: number; l?: number; v?: number },
  ): void {
    if (!(price > 0) || !Number.isFinite(price) || !Number.isFinite(tsMs))
      return;
    const now = this.nowMs();
    if (tsMs > now + 2000 || now - tsMs > 30_000) return;
    const s = this.sources[id];
    if (s.lastTickAtMs !== null && tsMs < s.lastTickAtMs - 1000) return;
    const sec = Math.floor(tsMs / 1000);
    updateBucket(s.buckets, sec, price, ohlc?.v ?? 0, ohlc?.o, ohlc?.h, ohlc?.l);
    s.lastPrice = price;
    s.lastTickAtMs = tsMs;
    s.lastFrameAtMs = now;
    s.connected = true;

    this.updateBasisTracker(now);

    const active = this.selectActiveUsdSource(now);
    const calibratedPrice =
      id === "binance_1s" ? this.calibrateBinanceToUsd(price) : price;
    if (
      calibratedPrice !== null &&
      (active === id || (active === null && id === "binance_1s"))
    ) {
      for (const fn of this.listeners) {
        try {
          fn(calibratedPrice, tsMs, id);
        } catch {
          // Observer failures must never interrupt tick ingestion.
        }
      }
    }
  }

  /** Seed historical 1m bars directly (used by startup backfill & tests). */
  seedContextBars(bars: Bar[], source = "seed"): void {
    for (const b of bars) {
      if (
        Number.isSafeInteger(b.t) &&
        b.t % 60 === 0 &&
        b.l > 0 &&
        b.h >= Math.max(b.o, b.c) &&
        b.l <= Math.min(b.o, b.c)
      ) {
        this.minuteBars.set(b.t, { ...b });
      }
    }
    this.trimMinuteBars();
    if (bars.length) this.contextSource = source;
  }

  private trimMinuteBars(): void {
    if (this.minuteBars.size <= 240) return;
    const keys = [...this.minuteBars.keys()].sort((a, b) => a - b);
    for (let i = 0; i < keys.length - 180; i++) {
      this.minuteBars.delete(keys[i]);
    }
  }

  private updateBasisTracker(now: number): void {
    const bn = this.sources.binance_1s;
    if (
      bn.lastPrice === null ||
      bn.lastTickAtMs === null ||
      now - bn.lastTickAtMs > 2500
    )
      return;
    const usdSource = this.selectNativeUsdSource(now);
    if (!usdSource) return;
    const usd = this.sources[usdSource];
    if (usd.lastPrice === null || !(usd.lastPrice > 0)) return;
    const rawBp = ((bn.lastPrice - usd.lastPrice) / usd.lastPrice) * 10000;
    if (!Number.isFinite(rawBp) || Math.abs(rawBp) > this.maxBasisBp) return;
    this.basisEmaBp =
      this.basisEmaBp === null ? rawBp : 0.9 * this.basisEmaBp + 0.1 * rawBp;
    this.basisUpdatedAtMs = now;
  }

  private calibrateBinanceToUsd(bnPrice: number): number | null {
    if (!(bnPrice > 0)) return null;
    const bp = this.basisEmaBp;
    if (bp === null || this.nowMs() - this.basisUpdatedAtMs > 30 * 60_000) {
      return bnPrice;
    }
    return bnPrice / (1 + bp / 10000);
  }

  private isSourceFresh(id: FeedSourceId, now: number): boolean {
    const s = this.sources[id];
    return (
      s.lastPrice !== null &&
      s.lastTickAtMs !== null &&
      now - s.lastTickAtMs <= s.staleLimitMs
    );
  }

  private selectNativeUsdSource(now: number): FeedSourceId | null {
    if (this.isSourceFresh("coinbase", now)) return "coinbase";
    if (this.isSourceFresh("kraken", now)) return "kraken";
    if (this.isSourceFresh("bitstamp", now)) return "bitstamp";
    return null;
  }

  private selectActiveUsdSource(now: number): FeedSourceId | null {
    const native = this.selectNativeUsdSource(now);
    if (native) return native;
    if (this.isSourceFresh("binance_1s", now)) return "binance_1s";
    return null;
  }

  latestSpot(): {
    price: number;
    tsMs: number;
    source: FeedSourceId;
    basisBp: number | null;
  } | null {
    const now = this.nowMs();
    const id = this.selectActiveUsdSource(now);
    if (!id) return null;
    const s = this.sources[id];
    if (s.lastPrice === null || s.lastTickAtMs === null) return null;
    const price =
      id === "binance_1s"
        ? this.calibrateBinanceToUsd(s.lastPrice)
        : s.lastPrice;
    if (price === null) return null;
    return {
      price,
      tsMs: s.lastTickAtMs,
      source: id,
      basisBp:
        this.basisEmaBp !== null ? Number(this.basisEmaBp.toFixed(2)) : null,
    };
  }

  /**
   * Roll completed local 1-second buckets into a closed 1m bar so 60m context
   * and LowStreak-20D `t+60s` confirmation stay 100% in-memory with 0 REST calls.
   */
  rollupCompletedMinuteFromSeconds(targetMin?: number): Bar | null {
    const nowSec = Math.floor(this.nowMs() / 1000);
    const prevMin =
      targetMin !== undefined ? targetMin : Math.floor(nowSec / 60) * 60 - 60;
    if (!Number.isSafeInteger(prevMin) || prevMin % 60 !== 0) return null;
    if (nowSec < prevMin + 60) return null;
    const existing = this.minuteBars.get(prevMin);
    if (existing) return existing;
    const sourceOrder: FeedSourceId[] = [
      "coinbase",
      "kraken",
      "bitstamp",
      "binance_1s",
    ];
    for (const id of sourceOrder) {
      const s = this.sources[id];
      const scale =
        id === "binance_1s" && this.basisEmaBp !== null
          ? 1 / (1 + this.basisEmaBp / 10000)
          : 1;
      let o = 0,
        h = -Infinity,
        l = Infinity,
        c = 0,
        v = 0,
        hits = 0;
      for (let sec = prevMin; sec < prevMin + 60; sec++) {
        const b = s.buckets.get(sec);
        if (!b) continue;
        if (hits === 0) o = b.o * scale;
        if (b.h * scale > h) h = b.h * scale;
        if (b.l * scale < l) l = b.l * scale;
        c = b.c * scale;
        v += b.v;
        hits++;
      }
      if (hits >= 30 && o > 0 && l > 0 && h >= l) {
        const bar: Bar = { t: prevMin, o, h, l, c, v };
        this.minuteBars.set(prevMin, bar);
        this.trimMinuteBars();
        return bar;
      }
    }
    return null;
  }

  /** Return a specific closed 1m bar (`minuteT % 60 === 0`) strictly from memory (0 REST). */
  getClosedMinuteBar(minuteT: number): Bar | null {
    const existing = this.minuteBars.get(minuteT);
    if (existing) return existing;
    return this.rollupCompletedMinuteFromSeconds(minuteT);
  }

  /** Return strictly contiguous 60 closed 1m bars in [targetT - 3660, targetT - 60). */
  getPrior60Bars(targetT: number): Bar[] | null {
    this.rollupCompletedMinuteFromSeconds();
    const out: Bar[] = [];
    for (let i = 0; i < 60; i++) {
      const t = targetT - (61 - i) * 60;
      const b = this.minuteBars.get(t);
      if (!b) return null;
      out.push(b);
    }
    return out;
  }

  /** Return strictly contiguous 61 closed 1m bars in [targetT - 3660, targetT) for LowStreak-20D +60s confirmation shield. */
  getOpening61Bars(targetT: number): Bar[] | null {
    this.rollupCompletedMinuteFromSeconds();
    const out: Bar[] = [];
    for (let i = 0; i < 61; i++) {
      const t = targetT - (61 - i) * 60;
      const b = this.minuteBars.get(t);
      if (!b) return null;
      out.push(b);
    }
    return out;
  }

  /**
   * Return contiguous closed 1m bars ending at `targetT - 120` strictly from memory (0 REST)
   * for Pulse5-VolRev-TRNG (paired with the causal live synthesized bar at `targetT - 60`).
   * Collects up to 99 closed 1m bars (20 full 5m bars including the live last minute),
   * requiring at least 64 closed 1m bars (13 full 5m bars: 1 prior + 12 baseline sigma).
   */
  getPriorMinuteBarsForVolRev(targetT: number): Bar[] | null {
    this.rollupCompletedMinuteFromSeconds();
    this.rollupCompletedMinuteFromSeconds(targetT - 120);
    const rev: Bar[] = [];
    for (let i = 0; i < 99; i++) {
      const t = targetT - 120 - i * 60;
      const b = this.minuteBars.get(t);
      if (!b) {
        if (i < 64) return null;
        break;
      }
      rev.push(b);
    }
    if (rev.length < 64) return null;
    rev.reverse();
    return rev;
  }

  /**
   * Build contiguous causal 1-second bars for [targetT - 60, targetT + dSec)
   * with automatic multi-source failover, gap stitching (<=3s), and cross-exchange
   * relative-return divergence circuit breaker.
   */
  buildSecBars(targetT: number, dSec: number): SignalHubSecBarsResult {
    const now = this.nowMs();
    if (!Number.isSafeInteger(targetT) || targetT % 300 !== 0) {
      return { ok: false, reason: "invalid_slot" };
    }
    if (!Number.isSafeInteger(dSec) || dSec < -59 || dSec > 0) {
      return { ok: false, reason: "invalid_dsec" };
    }
    const k = 60 + dSec;
    if (k < 1 || k > 60) return { ok: false, reason: "invalid_k" };

    const activeSource = this.selectActiveUsdSource(now);
    if (!activeSource) {
      return { ok: false, reason: "all_feeds_stale" };
    }

    const startSec = targetT - 60;
    const endSec = targetT + dSec - 1;
    const bn = this.sources.binance_1s;
    const bnScale =
      this.basisEmaBp !== null ? 1 / (1 + this.basisEmaBp / 10000) : 1;

    // Choose best source order starting with activeSource, then other USD sources, then calibrated Binance.
    const order: FeedSourceId[] = [
      activeSource,
      ...(["coinbase", "kraken", "bitstamp", "binance_1s"] as FeedSourceId[]).filter(
        (x) => x !== activeSource,
      ),
    ];

    const pickBucket = (sec: number): SecBucket | null => {
      for (const id of order) {
        const b = this.sources[id].buckets.get(sec);
        if (!b) continue;
        if (id === "binance_1s") {
          return {
            t: sec,
            o: b.o * bnScale,
            h: b.h * bnScale,
            l: b.l * bnScale,
            c: b.c * bnScale,
            v: b.v,
          };
        }
        return b;
      }
      return null;
    };

    // Anchor price immediately prior to startSec if needed for first second carry-forward.
    let lastClose: number | null = null;
    for (let look = 1; look <= 5; look++) {
      const prev = pickBucket(startSec - look);
      if (prev) {
        lastClose = prev.c;
        break;
      }
    }

    const secBars: SecBar[] = [];
    let gapRun = 0;
    let totalMissing = 0;

    for (let sec = startSec; sec <= endSec; sec++) {
      const b = pickBucket(sec);
      if (b) {
        gapRun = 0;
        lastClose = b.c;
        secBars.push({ t: sec, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v });
      } else {
        gapRun++;
        totalMissing++;
        if (gapRun > this.maxGapSec || lastClose === null) {
          return { ok: false, reason: "sec_bar_gap_exceeded" };
        }
        secBars.push({
          t: sec,
          o: lastClose,
          h: lastClose,
          l: lastClose,
          c: lastClose,
          v: 0,
        });
      }
    }

    if (totalMissing > Math.max(4, Math.floor(k * 0.2))) {
      return { ok: false, reason: "excessive_missing_seconds" };
    }

    const spotNow = secBars[secBars.length - 1].c;
    let crossReturnDiffBp: number | null = null;

    // Cross-exchange relative-return circuit breaker when active source is USD-native and Binance is fresh.
    if (activeSource !== "binance_1s" && this.isSourceFresh("binance_1s", now)) {
      let bnStart: SecBucket | undefined;
      let bnEnd: SecBucket | undefined;
      for (let i = 0; i < 4 && !bnStart; i++) bnStart = bn.buckets.get(startSec + i);
      for (let i = 0; i < 4 && !bnEnd; i++) bnEnd = bn.buckets.get(endSec - i);
      if (bnStart && bnEnd && bnStart.o > 0 && secBars[0].o > 0) {
        const retUsdBp = ((spotNow - secBars[0].o) / secBars[0].o) * 10000;
        const retBnBp = ((bnEnd.c - bnStart.o) / bnStart.o) * 10000;
        crossReturnDiffBp = Math.abs(retUsdBp - retBnBp);
        this.lastCrossReturnDiffBp = Number(crossReturnDiffBp.toFixed(2));
        if (crossReturnDiffBp > this.maxCrossReturnDiffBp) {
          return {
            ok: false,
            reason: `cross_exchange_divergence_${crossReturnDiffBp.toFixed(1)}bp`,
          };
        }
      }
    }

    return {
      ok: true,
      secBars,
      spotNow,
      sourceUsed: activeSource,
      basisBp:
        this.basisEmaBp !== null ? Number(this.basisEmaBp.toFixed(2)) : null,
      crossReturnDiffBp:
        crossReturnDiffBp !== null ? Number(crossReturnDiffBp.toFixed(2)) : null,
    };
  }

  /**
   * Pure in-memory (<0.05ms, 0 REST) local 60s-TWAP settlement estimator for a 5m slot `[slotT, slotT+300]`.
   * Aligns with Polymarket Chainlink `btc-usd-twap-60s-streams`:
   *   - Opening reference = 60s TWAP of `[slotT - 60, slotT)`
   *   - Closing reference = martingale-completed 60s TWAP of `[slotT + 240, slotT + 300)`
   *     using `(sum(locked_k) + (60 - k) * lastClose) / 60`
   *   - Exact official tie rule: `closeTwap >= openTwap` => UP (1), `<` => DOWN (-1)
   * Prefers a single consistent exchange for both open & close windows so any constant USDT/USD basis cancels out.
   */
  estimateSlotTwapOutcome(
    slotT: number,
    nowMs = this.nowMs(),
  ): LocalSlotTwapEstimate {
    if (!Number.isSafeInteger(slotT) || slotT % 300 !== 0) {
      return { ok: false, reason: "invalid_slot" };
    }
    const slotEndT = slotT + 300;
    const nowSec = Math.floor(nowMs / 1000);
    if (nowSec < slotEndT - 25) {
      return { ok: false, reason: "closing_window_too_early" };
    }
    const activeSource = this.selectActiveUsdSource(nowMs);
    if (!activeSource) {
      return { ok: false, reason: "all_feeds_stale" };
    }

    const bnScale =
      this.basisEmaBp !== null ? 1 / (1 + this.basisEmaBp / 10000) : 1;
    const order: FeedSourceId[] = [
      activeSource,
      ...(["coinbase", "kraken", "bitstamp", "binance_1s"] as FeedSourceId[]).filter(
        (x) => x !== activeSource,
      ),
    ];

    const getScaled = (id: FeedSourceId, sec: number): SecBucket | null => {
      const b = this.sources[id].buckets.get(sec);
      if (!b) return null;
      if (id === "binance_1s") {
        return {
          t: sec,
          o: b.o * bnScale,
          h: b.h * bnScale,
          l: b.l * bnScale,
          c: b.c * bnScale,
          v: b.v,
        };
      }
      return b;
    };

    const extractWindow = (
      pick: (sec: number) => SecBucket | null,
      startSec: number,
      endSec: number,
      maxGap: number,
    ): { bars: SecBar[]; rawHits: number } | null => {
      if (endSec < startSec) return null;
      let lastClose: number | null = null;
      for (let look = 1; look <= 5; look++) {
        const prev = pick(startSec - look);
        if (prev) {
          lastClose = prev.c;
          break;
        }
      }
      const bars: SecBar[] = [];
      let gapRun = 0;
      let rawHits = 0;
      for (let sec = startSec; sec <= endSec; sec++) {
        const b = pick(sec);
        if (b) {
          gapRun = 0;
          rawHits++;
          lastClose = b.c;
          bars.push({ t: sec, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v });
        } else {
          gapRun++;
          if (gapRun > maxGap || lastClose === null) return null;
          bars.push({
            t: sec,
            o: lastClose,
            h: lastClose,
            l: lastClose,
            c: lastClose,
            v: 0,
          });
        }
      }
      return { bars, rawHits };
    };

    const meanOhlc4 = (bars: SecBar[]): number => {
      let sum = 0;
      for (const b of bars) sum += 0.25 * (b.o + b.h + b.l + b.c);
      return sum / bars.length;
    };

    const cacheOpen = (
      key: string,
      twap: number,
      count: number,
      source: FeedSourceId,
    ) => {
      if (nowSec < slotT) return;
      this.slotOpenTwapCache.set(key, { twap, count, source });
      if (this.slotOpenTwapCache.size > 48) {
        const firstKey = this.slotOpenTwapCache.keys().next().value;
        if (firstKey) this.slotOpenTwapCache.delete(firstKey);
      }
    };

    const openStart = slotT - 60;
    const openEnd = slotT - 1;
    const closeStart = slotEndT - 60;

    let openTwap: number | null = null;
    let openCount = 0;
    let closeBars: SecBar[] | null = null;
    let closeCount = 0;
    let sourceUsed: FeedSourceId = activeSource;
    let crossSourceStitched = false;

    // 1. Prefer a single consistent exchange covering both opening & closing 60s windows.
    for (const id of order) {
      const closeEnd =
        nowSec >= slotEndT
          ? slotEndT - 1
          : this.sources[id].buckets.has(nowSec)
            ? Math.min(slotEndT - 1, nowSec)
            : Math.min(slotEndT - 1, nowSec - 1);
      if (closeEnd - closeStart + 1 < 40) continue;

      const cacheKey = `${slotT}:${id}`;
      let cached = this.slotOpenTwapCache.get(cacheKey);
      if (!cached) {
        const openWin = extractWindow(
          (sec) => getScaled(id, sec),
          openStart,
          openEnd,
          5,
        );
        if (openWin && openWin.rawHits >= 45) {
          const tw = meanOhlc4(openWin.bars);
          cacheOpen(cacheKey, tw, openWin.rawHits, id);
          cached = { twap: tw, count: openWin.rawHits, source: id };
        }
      }
      if (!cached) continue;

      const closeWin = extractWindow(
        (sec) => getScaled(id, sec),
        closeStart,
        closeEnd,
        this.maxGapSec,
      );
      if (!closeWin || closeWin.rawHits < 36 || closeWin.bars.length < 40) {
        continue;
      }

      openTwap = cached.twap;
      openCount = cached.count;
      closeBars = closeWin.bars;
      closeCount = closeWin.rawHits;
      sourceUsed = id;
      crossSourceStitched = false;
      break;
    }

    // 2. Fallback: stitch across calibrated sources if primary dropped mid-slot.
    if (openTwap === null || !closeBars) {
      const pickStitched = (sec: number): SecBucket | null => {
        for (const id of order) {
          const b = getScaled(id, sec);
          if (b) return b;
        }
        return null;
      };
      const stitchKey = `${slotT}:stitched`;
      let cached = this.slotOpenTwapCache.get(stitchKey);
      if (!cached) {
        const openWin = extractWindow(pickStitched, openStart, openEnd, 5);
        if (openWin && openWin.rawHits >= 45) {
          const tw = meanOhlc4(openWin.bars);
          cacheOpen(stitchKey, tw, openWin.rawHits, activeSource);
          cached = { twap: tw, count: openWin.rawHits, source: activeSource };
        }
      }
      if (!cached) {
        return { ok: false, reason: "open_twap_1s_unavailable" };
      }
      const closeEnd =
        nowSec >= slotEndT
          ? slotEndT - 1
          : pickStitched(nowSec)
            ? Math.min(slotEndT - 1, nowSec)
            : Math.min(slotEndT - 1, nowSec - 1);
      if (closeEnd - closeStart + 1 < 40) {
        return { ok: false, reason: "closing_window_insufficient" };
      }
      const closeWin = extractWindow(
        pickStitched,
        closeStart,
        closeEnd,
        this.maxGapSec,
      );
      if (!closeWin || closeWin.rawHits < 36 || closeWin.bars.length < 40) {
        return { ok: false, reason: "close_twap_1s_unavailable" };
      }
      openTwap = cached.twap;
      openCount = cached.count;
      closeBars = closeWin.bars;
      closeCount = closeWin.rawHits;
      sourceUsed = activeSource;
      crossSourceStitched = true;
    }

    // 3. Live cross-exchange divergence guard on closing window when USD-native source + fresh Binance coexist.
    if (
      sourceUsed !== "binance_1s" &&
      this.isSourceFresh("binance_1s", nowMs) &&
      closeBars.length >= 2
    ) {
      const bn = this.sources.binance_1s;
      const firstSec = closeBars[0].t;
      const lastSec = closeBars[closeBars.length - 1].t;
      let bnStart: SecBucket | undefined;
      let bnEnd: SecBucket | undefined;
      for (let i = 0; i < 4 && !bnStart; i++) bnStart = bn.buckets.get(firstSec + i);
      for (let i = 0; i < 4 && !bnEnd; i++) bnEnd = bn.buckets.get(lastSec - i);
      if (bnStart && bnEnd && bnStart.o > 0 && closeBars[0].o > 0) {
        const retUsdBp =
          ((closeBars[closeBars.length - 1].c - closeBars[0].o) /
            closeBars[0].o) *
          10000;
        const retBnBp = ((bnEnd.c - bnStart.o) / bnStart.o) * 10000;
        const diffBp = Math.abs(retUsdBp - retBnBp);
        if (diffBp > this.maxCrossReturnDiffBp) {
          return {
            ok: false,
            reason: `cross_exchange_divergence_${diffBp.toFixed(1)}bp`,
          };
        }
      }
    }

    if (!(openTwap > 0)) {
      return { ok: false, reason: "invalid_open_twap" };
    }

    const k = Math.min(60, closeBars.length);
    const remSec = Math.max(0, 60 - k);
    let closeSum = 0;
    for (let i = 0; i < k; i++) {
      const b = closeBars[i];
      closeSum += 0.25 * (b.o + b.h + b.l + b.c);
    }
    const lastClose = closeBars[k - 1].c;
    const closeTwap = (closeSum + remSec * lastClose) / 60;
    const deltaBp = ((closeTwap - openTwap) / openTwap) * 10000;
    const winner: Direction = closeTwap >= openTwap ? 1 : -1;

    // Empirical 1s log-return std in bps over the locked closing seconds.
    let sumR = 0;
    let sumR2 = 0;
    let nR = 0;
    for (let i = 1; i < k; i++) {
      const prevC = closeBars[i - 1].c;
      const curC = closeBars[i].c;
      if (prevC > 0 && curC > 0) {
        const r = Math.log(curC / prevC) * 10000;
        sumR += r;
        sumR2 += r * r;
        nR++;
      }
    }
    let sigma1sBp = 1.5;
    if (nR >= 3) {
      const meanR = sumR / nR;
      const variance = Math.max(0, sumR2 / nR - meanR * meanR);
      sigma1sBp = Math.min(30, Math.max(0.5, Math.sqrt(variance)));
    }
    const remStdBp =
      remSec > 0
        ? (sigma1sBp *
            Math.sqrt((remSec * (remSec + 1) * (2 * remSec + 1)) / 6)) /
          60
        : 0;

    return {
      ok: true,
      slotT,
      openTwap,
      closeTwap,
      deltaBp: Number(deltaBp.toFixed(2)),
      winner,
      openCount,
      closeCount,
      remSec,
      sigma1sBp: Number(sigma1sBp.toFixed(2)),
      remStdBp: Number(remStdBp.toFixed(2)),
      sourceUsed,
      crossSourceStitched,
    };
  }

  /**
   * Zero-cold-start 1s backfill: fetches trailing 70s of Binance 1s klines once on startup
   * (into binance_1s buckets only, never overriding live USD-native ticks) so even a VPS restart
   * mid-minute immediately has full 60s-TWAP continuity!
   */
  async backfillRecent1sBars(): Promise<number> {
    if (typeof this.fetchFn !== "function") return 0;
    const data = await this.fetchJson(BINANCE_1S_BACKFILL_URL);
    if (!Array.isArray(data)) return 0;
    const bn = this.sources.binance_1s;
    let added = 0;
    for (const row of data) {
      if (!Array.isArray(row) || row.length < 6) continue;
      const sec = Math.floor(Number(row[0]) / 1000);
      const o = Number(row[1]),
        h = Number(row[2]),
        l = Number(row[3]),
        c = Number(row[4]),
        v = Number(row[5]);
      if (!Number.isSafeInteger(sec) || !(c > 0) || bn.buckets.has(sec))
        continue;
      updateBucket(bn.buckets, sec, c, Number.isFinite(v) ? v : 0, o, h, l);
      added++;
    }
    return added;
  }

  /**
   * 3-tier off-path 1m context backfill: Coinbase -> basis-adjusted Binance -> Kraken.
   */
  async refreshContextBars(): Promise<boolean> {
    if (this.contextFetching || typeof this.fetchFn !== "function") return false;
    this.contextFetching = true;
    try {
      const nowSec = Math.floor(this.nowMs() / 1000);
      const endMin = Math.floor(nowSec / 60) * 60;
      const startMin = endMin - 90 * 60;

      // Tier 1: Coinbase Exchange 1m candles (USD-native).
      const cb = await this.fetchCoinbaseCandles(startMin, endMin);
      if (cb.length >= 60) {
        this.seedContextBars(cb, "coinbase");
        return true;
      }

      // Tier 2: Binance Vision 1m klines calibrated with online USDT/USD basis.
      const bn = await this.fetchBinanceKlines();
      if (bn.length >= 60) {
        this.seedContextBars(bn, "binance_calibrated");
        return true;
      }

      // Tier 3: Kraken 1m OHLC (USD-native).
      const kr = await this.fetchKrakenOhlc(startMin);
      if (kr.length >= 60) {
        this.seedContextBars(kr, "kraken");
        return true;
      }
      return false;
    } finally {
      this.contextFetching = false;
    }
  }

  private async fetchJson(url: string): Promise<unknown | null> {
    try {
      const res = await this.fetchFn(url, {
        cache: "no-store",
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.timeout(4500),
        headers: { Accept: "application/json" },
      });
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        return null;
      }
      return await res.json();
    } catch {
      return null;
    }
  }

  private async fetchCoinbaseCandles(
    startSec: number,
    endSec: number,
  ): Promise<Bar[]> {
    const url = `${COINBASE_CANDLES_URL}&start=${startSec}&end=${endSec}`;
    const data = await this.fetchJson(url);
    if (!Array.isArray(data)) return [];
    const out: Bar[] = [];
    for (const row of data) {
      if (!Array.isArray(row) || row.length < 6) continue;
      const [t, l, h, o, c, v] = row.map(Number);
      if (
        Number.isSafeInteger(t) &&
        t % 60 === 0 &&
        l > 0 &&
        h >= Math.max(o, c) &&
        l <= Math.min(o, c)
      ) {
        out.push({ t, o, h, l, c, v: Math.max(0, v) });
      }
    }
    return out.sort((a, b) => a.t - b.t);
  }

  private async fetchBinanceKlines(): Promise<Bar[]> {
    const data = await this.fetchJson(BINANCE_KLINES_URL);
    if (!Array.isArray(data)) return [];
    const scale =
      this.basisEmaBp !== null ? 1 / (1 + this.basisEmaBp / 10000) : 1;
    const out: Bar[] = [];
    for (const row of data) {
      if (!Array.isArray(row) || row.length < 6) continue;
      const t = Math.floor(Number(row[0]) / 1000);
      const o = Number(row[1]) * scale;
      const h = Number(row[2]) * scale;
      const l = Number(row[3]) * scale;
      const c = Number(row[4]) * scale;
      const v = Number(row[5]);
      if (
        Number.isSafeInteger(t) &&
        t % 60 === 0 &&
        l > 0 &&
        h >= Math.max(o, c) &&
        l <= Math.min(o, c)
      ) {
        out.push({ t, o, h, l, c, v: Math.max(0, v) });
      }
    }
    return out.sort((a, b) => a.t - b.t);
  }

  private async fetchKrakenOhlc(sinceSec: number): Promise<Bar[]> {
    const data = (await this.fetchJson(
      `${KRAKEN_OHLC_URL}&since=${sinceSec}`,
    )) as { result?: { XXBTZUSD?: unknown[] } } | null;
    const rows = data?.result?.XXBTZUSD;
    if (!Array.isArray(rows)) return [];
    const out: Bar[] = [];
    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 7) continue;
      const t = Number(row[0]);
      const o = Number(row[1]);
      const h = Number(row[2]);
      const l = Number(row[3]);
      const c = Number(row[4]);
      const v = Number(row[6]);
      if (
        Number.isSafeInteger(t) &&
        t % 60 === 0 &&
        l > 0 &&
        h >= Math.max(o, c) &&
        l <= Math.min(o, c)
      ) {
        out.push({ t, o, h, l, c, v: Math.max(0, v) });
      }
    }
    return out.sort((a, b) => a.t - b.t);
  }

  /** Watchdog kills silent/zombie sockets (>staleLimitMs without frames) and reconnects cleanly. */
  runWatchdog(): void {
    if (!this.running) return;
    const now = this.nowMs();
    for (const s of Object.values(this.sources)) {
      if (s.id === "bitstamp" && !this.enableBitstamp) continue;
      if (s.ws && s.connected) {
        const silentMs =
          s.lastFrameAtMs !== null ? now - s.lastFrameAtMs : Infinity;
        if (silentMs > s.staleLimitMs * 2) {
          s.zombieKills++;
          this.scheduleRetry(s);
        }
      }
    }
  }

  private closeSocket(s: SourceRuntime): void {
    const ws = s.ws;
    s.ws = undefined;
    s.connected = false;
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
    try {
      ws.close();
    } catch {
      /* already closed */
    }
  }

  private scheduleRetry(s: SourceRuntime): void {
    this.closeSocket(s);
    if (!this.running) return;
    clearTimeout(s.retryTimer);
    s.reconnects++;
    const base = Math.min(8000, 500 * 2 ** Math.min(s.failures++, 4));
    const jitter = Math.floor(Math.random() * 250);
    s.retryTimer = setTimeout(() => this.connectSource(s.id), base + jitter);
    s.retryTimer.unref?.();
  }

  private connectSource(id: FeedSourceId): void {
    if (!this.running || typeof this.WsCtor === "undefined") return;
    const s = this.sources[id];
    const url =
      id === "coinbase"
        ? COINBASE_WS_URL
        : id === "kraken"
          ? KRAKEN_WS_URL
          : id === "bitstamp"
            ? BITSTAMP_WS_URL
            : BINANCE_WS_URL;
    let ws: WebSocket;
    try {
      ws = s.ws = new this.WsCtor(url);
    } catch {
      this.scheduleRetry(s);
      return;
    }

    ws.onopen = () => {
      if (s.ws !== ws) return;
      s.connected = true;
      s.failures = 0;
      s.lastFrameAtMs = this.nowMs();
      try {
        if (id === "coinbase") {
          ws.send(
            JSON.stringify({
              type: "subscribe",
              product_ids: ["BTC-USD"],
              channels: ["ticker"],
            }),
          );
        } else if (id === "kraken") {
          ws.send(
            JSON.stringify({
              method: "subscribe",
              params: { channel: "ticker", symbol: ["BTC/USD"] },
            }),
          );
        } else if (id === "bitstamp") {
          ws.send(
            JSON.stringify({
              event: "bts:subscribe",
              data: { channel: "live_trades_btcusd" },
            }),
          );
        }
      } catch {
        if (s.ws === ws) this.scheduleRetry(s);
      }
    };

    ws.onmessage = ({ data }) => {
      if (s.ws !== ws || typeof data !== "string" || data.length > 65536) return;
      s.lastFrameAtMs = this.nowMs();
      try {
        const msg = JSON.parse(data) as Record<string, unknown>;
        if (id === "coinbase") {
          if (msg.type !== "ticker" || msg.product_id !== "BTC-USD") return;
          const price = Number(msg.price);
          const size = Number(msg.last_size ?? 0);
          const tsMs =
            typeof msg.time === "string" ? Date.parse(msg.time) : this.nowMs();
          if (price > 0 && Number.isFinite(tsMs)) {
            this.ingestTick("coinbase", price, tsMs, {
              v: Number.isFinite(size) ? size : 0,
            });
          }
        } else if (id === "kraken") {
          if (msg.channel !== "ticker" || !Array.isArray(msg.data)) return;
          for (const row of msg.data as Array<Record<string, unknown>>) {
            if (row?.symbol !== "BTC/USD") continue;
            const last = Number(row.last);
            const bid = Number(row.bid);
            const ask = Number(row.ask);
            const px =
              last > 0
                ? last
                : bid > 0 && ask > 0
                  ? 0.5 * (bid + ask)
                  : 0;
            if (px > 0) this.ingestTick("kraken", px, this.nowMs());
          }
        } else if (id === "bitstamp") {
          if (msg.event !== "trade") return;
          const d = msg.data as Record<string, unknown> | undefined;
          const price = Number(d?.price);
          const amount = Number(d?.amount ?? 0);
          const micro = Number(d?.microtimestamp ?? 0);
          const tsMs =
            micro > 1e14 ? Math.floor(micro / 1000) : this.nowMs();
          if (price > 0) {
            this.ingestTick("bitstamp", price, tsMs, {
              v: Number.isFinite(amount) ? amount : 0,
            });
          }
        } else if (id === "binance_1s") {
          const k = msg.k as Record<string, unknown> | undefined;
          if (!k || typeof k.t !== "number") return;
          const c = Number(k.c),
            o = Number(k.o),
            h = Number(k.h),
            l = Number(k.l),
            v = Number(k.v ?? 0);
          if (c > 0) {
            this.ingestTick("binance_1s", c, k.t, { o, h, l, v });
          }
        }
      } catch {
        // Ignore malformed frame safely.
      }
    };

    ws.onerror = () => {
      if (s.ws === ws) this.scheduleRetry(s);
    };
    ws.onclose = () => {
      if (s.ws === ws) this.scheduleRetry(s);
    };
  }

  snapshot(): SignalHubSnapshot {
    const now = this.nowMs();
    const activeSource = this.selectActiveUsdSource(now);
    const spot = this.latestSpot();
    const sources: SignalSourceHealth[] = (
      ["coinbase", "kraken", "bitstamp", "binance_1s"] as FeedSourceId[]
    ).map((id) => {
      const s = this.sources[id];
      const ageMs = s.lastTickAtMs !== null ? Math.max(0, now - s.lastTickAtMs) : null;
      const fresh = this.isSourceFresh(id, now);
      const status: SignalSourceHealth["status"] = fresh
        ? "healthy"
        : s.connected
          ? "degraded"
          : "offline";
      return {
        id: s.id,
        label: s.label,
        role: s.role,
        connected: s.connected,
        status,
        price: s.lastPrice,
        lastTickAgeMs: ageMs,
        reconnects: s.reconnects,
        zombieKills: s.zombieKills,
        basisBp:
          id === "binance_1s" && this.basisEmaBp !== null
            ? Number(this.basisEmaBp.toFixed(2))
            : null,
      };
    });
    const healthyUsdCount = sources.filter(
      (s) => s.role !== "basis_fallback" && s.status === "healthy",
    ).length;
    const keys = [...this.minuteBars.keys()].sort((a, b) => a - b);
    const lastBarT = keys.length ? keys[keys.length - 1] : null;
    const usable = activeSource !== null;
    return {
      running: this.running,
      usable,
      activeSource,
      spotUsd: spot?.price ?? null,
      basisBp:
        this.basisEmaBp !== null ? Number(this.basisEmaBp.toFixed(2)) : null,
      crossReturnDiffBp: this.lastCrossReturnDiffBp,
      contextBarsReady: this.minuteBars.size >= 60,
      contextLastBarT: lastBarT,
      contextSource: this.contextSource,
      healthyUsdCount,
      sources,
      reason: usable
        ? activeSource === "binance_1s"
          ? "美元原生源暂降级，已无缝切换至基差校准 Binance 1s"
          : `活跃主源：${this.sources[activeSource].label}`
        : "全部实时行情源暂不可用",
    };
  }
}

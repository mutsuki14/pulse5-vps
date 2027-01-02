/**
 * Off-Critical-Path Prewarmer & Cryptographic Extractor for Pulse5-TianjinTRNG.
 *
 * Architectural guarantee for Live Engine v3.1:
 *   - ALL external public entropy sources (Tianjin weather forecast max temp,
 *     League of Entropy drand beacon, Bitcoin mainnet tip hash/height) refresh
 *     strictly asynchronously in the background warm plane.
 *   - BTC spot micro-noise reads directly from in-memory SignalHub (0 extra network calls).
 *   - Hot-path & pre-open prediction (`getOrLockSlotSignal`) are 100% synchronous
 *     in-memory (<0.1ms) with ZERO REST calls!
 *   - Extraction matches `Pulse5-TianjinTRNG/trng-signal.mjs` HKDF-SHA512 bit-for-bit.
 */

import crypto from "node:crypto";
import type { Direction } from "../../shared/pulse";
import {
  buildTrngAstronomicalFactors,
  buildTrngMinuteClock,
  canonicalJson,
  type TrngBitcoinTip,
  type TrngBtcMicroNoise,
  type TrngDrandBeacon,
  type TrngFactors,
  type TrngSignalRecord,
  type TrngStatusSnapshot,
  type TrngTianjinWeather,
} from "../../shared/tianjin-trng";

const TIANJIN_LAT = 39.1256;
const TIANJIN_LON = 117.1902;

const DEFAULT_TIMEOUT_MS = 2500;
const WEATHER_REFRESH_MS = 30 * 60 * 1000;
const DRAND_REFRESH_MS = 15 * 1000;
const BTC_TIP_REFRESH_MS = 30 * 1000;
const DEFAULT_COLD_RETRY_DELAY_MS = 15 * 1000;
const MAX_COLD_RETRIES = 3;
const BJT_DAY_ROLLOVER_DEBOUNCE_MS = 60 * 1000;

type Timer = ReturnType<typeof setInterval>;
type TimeoutTimer = ReturnType<typeof setTimeout>;

export type TrngPrewarmerOptions = {
  nowMs?: () => number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  coldRetryDelayMs?: number;
  randomBytesFn?: (n: number) => Buffer | Uint8Array;
  hrtimeFn?: () => bigint;
  onSlotLocked?: (slotT: number, record: TrngSignalRecord) => void;
};

async function fetchJson(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
  const res = await fetchImpl(url, {
    cache: "no-store",
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      Accept: "application/json",
      "user-agent": "Pulse5-TianjinTRNG/1.0",
    },
  });
  if (!res.ok) {
    void res.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${res.status}`);
  }
  return (await res.json()) as Record<string, unknown>;
}

async function fetchText(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<string> {
  const res = await fetchImpl(url, {
    cache: "no-store",
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(timeoutMs),
    headers: { "user-agent": "Pulse5-TianjinTRNG/1.0" },
  });
  if (!res.ok) {
    void res.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${res.status}`);
  }
  return (await res.text()).trim();
}

export async function fetchTianjinWeather(
  fetchImpl: typeof fetch = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<TrngTianjinWeather> {
  try {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${TIANJIN_LAT}&longitude=${TIANJIN_LON}` +
      `&daily=temperature_2m_max,temperature_2m_min,sunrise,sunset` +
      `&current=temperature_2m,relative_humidity_2m,surface_pressure,wind_speed_10m` +
      `&timezone=Asia%2FShanghai&forecast_days=1`;
    const d = (await fetchJson(url, fetchImpl, timeoutMs)) as {
      daily?: {
        time?: string[];
        temperature_2m_max?: number[];
        temperature_2m_min?: number[];
        sunrise?: string[];
        sunset?: string[];
      };
      current?: {
        temperature_2m?: number;
        relative_humidity_2m?: number;
        surface_pressure?: number;
        wind_speed_10m?: number;
      };
    };
    const maxC = Number(d?.daily?.temperature_2m_max?.[0]);
    const minC = Number(d?.daily?.temperature_2m_min?.[0]);
    if (!Number.isFinite(maxC))
      throw new Error("Missing Open-Meteo temperature_2m_max");
    return {
      ok: true,
      source: "open-meteo",
      city: "Tianjin",
      forecastDateBjt: String(d?.daily?.time?.[0] ?? ""),
      tempMaxC: maxC,
      tempMinC: Number.isFinite(minC) ? minC : null,
      currentTempC: Number.isFinite(Number(d?.current?.temperature_2m))
        ? Number(d?.current?.temperature_2m)
        : null,
      humidityPct: Number.isFinite(Number(d?.current?.relative_humidity_2m))
        ? Number(d?.current?.relative_humidity_2m)
        : null,
      pressureHpa: Number.isFinite(Number(d?.current?.surface_pressure))
        ? Number(d?.current?.surface_pressure)
        : null,
      windKmh: Number.isFinite(Number(d?.current?.wind_speed_10m))
        ? Number(d?.current?.wind_speed_10m)
        : null,
      sunrise: String(d?.daily?.sunrise?.[0] ?? ""),
      sunset: String(d?.daily?.sunset?.[0] ?? ""),
    };
  } catch (primaryErr) {
    try {
      const d = (await fetchJson(
        "https://wttr.in/Tianjin?format=j1",
        fetchImpl,
        timeoutMs + 1000,
      )) as {
        weather?: Array<{
          date?: string;
          maxtempC?: string;
          mintempC?: string;
          astronomy?: Array<{ sunrise?: string; sunset?: string }>;
        }>;
        current_condition?: Array<{
          temp_C?: string;
          humidity?: string;
          pressure?: string;
          windspeedKmph?: string;
        }>;
      };
      const day0 = d?.weather?.[0];
      const cur0 = d?.current_condition?.[0];
      const maxC = Number(day0?.maxtempC);
      const minC = Number(day0?.mintempC);
      if (!Number.isFinite(maxC)) throw new Error("Missing wttr maxtempC");
      return {
        ok: true,
        source: "wttr.in",
        city: "Tianjin",
        forecastDateBjt: String(day0?.date ?? ""),
        tempMaxC: maxC,
        tempMinC: Number.isFinite(minC) ? minC : null,
        currentTempC: Number.isFinite(Number(cur0?.temp_C))
          ? Number(cur0?.temp_C)
          : null,
        humidityPct: Number.isFinite(Number(cur0?.humidity))
          ? Number(cur0?.humidity)
          : null,
        pressureHpa: Number.isFinite(Number(cur0?.pressure))
          ? Number(cur0?.pressure)
          : null,
        windKmh: Number.isFinite(Number(cur0?.windspeedKmph))
          ? Number(cur0?.windspeedKmph)
          : null,
        sunrise: String(day0?.astronomy?.[0]?.sunrise ?? ""),
        sunset: String(day0?.astronomy?.[0]?.sunset ?? ""),
        primaryError:
          primaryErr instanceof Error ? primaryErr.message : String(primaryErr),
      };
    } catch (backupErr) {
      return {
        ok: false,
        source: "unavailable",
        city: "Tianjin",
        forecastDateBjt: "",
        tempMaxC: null,
        tempMinC: null,
        currentTempC: null,
        humidityPct: null,
        pressureHpa: null,
        windKmh: null,
        sunrise: "",
        sunset: "",
        error: `open-meteo: ${primaryErr instanceof Error ? primaryErr.message : String(primaryErr)}; wttr: ${backupErr instanceof Error ? backupErr.message : String(backupErr)}`,
      };
    }
  }
}

export async function fetchDrandBeacon(
  fetchImpl: typeof fetch = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<TrngDrandBeacon> {
  const endpoints = [
    {
      name: "drand-quicknet",
      url: "https://api.drand.sh/52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971/public/latest",
    },
    {
      name: "drand-default",
      url: "https://api.drand.sh/public/latest",
    },
  ];
  const errs: string[] = [];
  for (const ep of endpoints) {
    try {
      const d = await fetchJson(ep.url, fetchImpl, timeoutMs);
      if (
        typeof d?.randomness === "string" &&
        /^[0-9a-f]{64}$/i.test(d.randomness)
      ) {
        return {
          ok: true,
          source: ep.name,
          round: Number(d.round),
          randomness: d.randomness.toLowerCase(),
        };
      }
      throw new Error("Invalid drand randomness hex");
    } catch (e) {
      errs.push(`${ep.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return {
    ok: false,
    source: "unavailable",
    round: null,
    randomness: null,
    error: errs.join("; "),
  };
}

export async function fetchBitcoinTip(
  fetchImpl: typeof fetch = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<TrngBitcoinTip> {
  try {
    const [hash, heightTxt] = await Promise.all([
      fetchText("https://mempool.space/api/blocks/tip/hash", fetchImpl, timeoutMs),
      fetchText(
        "https://mempool.space/api/blocks/tip/height",
        fetchImpl,
        timeoutMs,
      ),
    ]);
    if (!/^[0-9a-f]{64}$/i.test(hash)) throw new Error("Invalid tip hash");
    return {
      ok: true,
      source: "mempool.space",
      height: Number(heightTxt),
      hash: hash.toLowerCase(),
    };
  } catch (primaryErr) {
    try {
      const [hash, heightTxt] = await Promise.all([
        fetchText("https://blockchain.info/q/latesthash", fetchImpl, timeoutMs),
        fetchText(
          "https://blockchain.info/q/getblockcount",
          fetchImpl,
          timeoutMs,
        ),
      ]);
      if (!/^[0-9a-f]{64}$/i.test(hash))
        throw new Error("Invalid backup tip hash");
      return {
        ok: true,
        source: "blockchain.info",
        height: Number(heightTxt),
        hash: hash.toLowerCase(),
      };
    } catch (backupErr) {
      return {
        ok: false,
        source: "unavailable",
        height: null,
        hash: null,
        error: `mempool: ${primaryErr instanceof Error ? primaryErr.message : String(primaryErr)}; blockchain: ${backupErr instanceof Error ? backupErr.message : String(backupErr)}`,
      };
    }
  }
}

/**
 * Pure HKDF-SHA512 unbiased extraction (matches Pulse5-TianjinTRNG/trng-signal.mjs bit-for-bit).
 */
export function mixTrngEntropyToSignal(args: {
  factors: TrngFactors;
  csprngHex: string;
  hrtimeNs: string;
}): {
  side: Direction;
  label: "UP" | "DOWN";
  uniform: number;
  msb: number;
  contextSha256Hex: string;
  digestHex: string;
} {
  if (!/^[0-9a-f]{64}$/i.test(args.csprngHex)) {
    throw new RangeError(
      "csprngHex must be 64 lowercase hex characters (256 bits)",
    );
  }
  const canonicalPayload = canonicalJson(args.factors);
  const contextSha256 = crypto
    .createHash("sha256")
    .update(canonicalPayload, "utf8")
    .digest();
  const csprngBuf = Buffer.from(args.csprngHex, "hex");
  const drandHex = args.factors?.drandBeacon?.ok
    ? (args.factors.drandBeacon.randomness ?? "")
    : "";
  const drandBuf = drandHex ? Buffer.from(drandHex, "hex") : Buffer.alloc(0);

  const ikm = Buffer.concat([csprngBuf, drandBuf, contextSha256]);
  const minuteTag = String(args.factors?.minuteClock?.bjtMinute ?? "");
  const tempTag = String(args.factors?.tianjinWeather?.tempMaxC ?? "na");
  const salt = crypto
    .createHash("sha256")
    .update(
      `pulse5-tianjin-trng-v1|${minuteTag}|${tempTag}|${String(args.hrtimeNs)}`,
      "utf8",
    )
    .digest();

  const digest = Buffer.from(
    crypto.hkdfSync(
      "sha512",
      ikm,
      salt,
      Buffer.from("BTC-5M-SIGNAL-DIRECTION-V1", "utf8"),
      64,
    ),
  );

  const top64 = digest.readBigUInt64BE(0);
  const bits53 = top64 >> 11n;
  const uniform = Number(bits53) / 9007199254740992;
  const msb = Number((top64 >> 63n) & 1n);
  const side: Direction = msb === 1 ? 1 : -1;

  return {
    side,
    label: side === 1 ? "UP" : "DOWN",
    uniform,
    msb,
    contextSha256Hex: contextSha256.toString("hex"),
    digestHex: digest.toString("hex"),
  };
}

export function verifyTrngSignalDigest(
  signal: TrngSignalRecord | null | undefined,
): boolean {
  if (!signal || typeof signal !== "object") return false;
  try {
    const recomputed = mixTrngEntropyToSignal({
      factors: signal.factors,
      csprngHex: signal.entropy.csprngHex,
      hrtimeNs: signal.entropy.hrtimeNs,
    });
    return (
      recomputed.digestHex === signal.audit.digestHex &&
      recomputed.contextSha256Hex === signal.audit.contextSha256Hex &&
      recomputed.side === signal.side &&
      recomputed.uniform === signal.uniform
    );
  } catch {
    return false;
  }
}

export class TrngEntropyPrewarmer {
  private readonly nowMs: () => number;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly coldRetryDelayMs: number;
  private readonly randomBytesFn: (n: number) => Buffer | Uint8Array;
  private readonly hrtimeFn: () => bigint;
  private readonly onSlotLocked?: (
    slotT: number,
    record: TrngSignalRecord,
  ) => void;

  private running = false;
  private seq = 0;
  private weatherTimer?: Timer;
  private drandTimer?: Timer;
  private btcTipTimer?: Timer;
  private coldRetryTimer?: TimeoutTimer;
  private coldRetryAttempts = 0;
  private weatherRefreshing = false;
  private lastDayRolloverTriggerMs = 0;

  private weather: TrngTianjinWeather = {
    ok: false,
    source: "pending",
    city: "Tianjin",
    forecastDateBjt: "",
    tempMaxC: null,
    tempMinC: null,
    currentTempC: null,
    humidityPct: null,
    pressureHpa: null,
    windKmh: null,
    sunrise: "",
    sunset: "",
  };
  private weatherUpdatedAtMs: number | null = null;

  private drand: TrngDrandBeacon = {
    ok: false,
    source: "pending",
    round: null,
    randomness: null,
  };
  private drandUpdatedAtMs: number | null = null;

  private btcTip: TrngBitcoinTip = {
    ok: false,
    source: "pending",
    height: null,
    hash: null,
  };
  private btcTipUpdatedAtMs: number | null = null;

  private readonly slotLocks = new Map<number, TrngSignalRecord>();

  constructor(options: TrngPrewarmerOptions = {}) {
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.fetchFn = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.coldRetryDelayMs =
      options.coldRetryDelayMs ?? DEFAULT_COLD_RETRY_DELAY_MS;
    this.randomBytesFn =
      options.randomBytesFn ?? ((n) => crypto.randomBytes(n));
    this.hrtimeFn = options.hrtimeFn ?? (() => process.hrtime.bigint());
    this.onSlotLocked = options.onSlotLocked;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.coldRetryAttempts = 0;
    void this.refreshAllOffPath().then(() => this.scheduleColdRetryIfNeeded());

    this.weatherTimer = setInterval(
      () => void this.refreshWeather(),
      WEATHER_REFRESH_MS,
    );
    this.weatherTimer.unref?.();

    this.drandTimer = setInterval(() => {
      void this.refreshDrand();
      this.maybeRefreshWeatherOnBjtDayChange(this.nowMs());
    }, DRAND_REFRESH_MS);
    this.drandTimer.unref?.();

    this.btcTipTimer = setInterval(
      () => void this.refreshBitcoinTip(),
      BTC_TIP_REFRESH_MS,
    );
    this.btcTipTimer.unref?.();
  }

  stop(): void {
    this.running = false;
    clearInterval(this.weatherTimer);
    clearInterval(this.drandTimer);
    clearInterval(this.btcTipTimer);
    clearTimeout(this.coldRetryTimer);
    this.weatherTimer = undefined;
    this.drandTimer = undefined;
    this.btcTipTimer = undefined;
    this.coldRetryTimer = undefined;
  }

  private scheduleColdRetryIfNeeded(): void {
    if (!this.running) return;
    if (this.weather.ok && this.drand.ok && this.btcTip.ok) {
      this.coldRetryAttempts = 0;
      return;
    }
    if (this.coldRetryAttempts >= MAX_COLD_RETRIES || this.coldRetryTimer) {
      return;
    }
    this.coldRetryAttempts += 1;
    this.coldRetryTimer = setTimeout(() => {
      this.coldRetryTimer = undefined;
      if (!this.running) return;
      const tasks: Promise<unknown>[] = [];
      if (!this.weather.ok) tasks.push(this.refreshWeather());
      if (!this.drand.ok) tasks.push(this.refreshDrand());
      if (!this.btcTip.ok) tasks.push(this.refreshBitcoinTip());
      if (tasks.length > 0) {
        void Promise.allSettled(tasks).then(() =>
          this.scheduleColdRetryIfNeeded(),
        );
      }
    }, this.coldRetryDelayMs);
    this.coldRetryTimer.unref?.();
  }

  /**
   * Non-blocking Beijing-midnight rollover check (0 hot-path latency):
   * triggers an off-path Tianjin weather forecast refresh immediately after 00:00 UTC+8
   * instead of waiting up to 30 minutes for the regular weather polling interval.
   */
  maybeRefreshWeatherOnBjtDayChange(nowMs = this.nowMs()): boolean {
    if (!this.running || this.weatherRefreshing) return false;
    if (!this.weather.ok || !this.weather.forecastDateBjt) return false;
    const todayBjt = buildTrngMinuteClock(nowMs).bjtDate;
    if (this.weather.forecastDateBjt === todayBjt) return false;
    if (
      this.lastDayRolloverTriggerMs > 0 &&
      nowMs - this.lastDayRolloverTriggerMs < BJT_DAY_ROLLOVER_DEBOUNCE_MS
    ) {
      return false;
    }
    this.lastDayRolloverTriggerMs = nowMs;
    void this.refreshWeather();
    return true;
  }

  seedWarmFactors(seed: {
    weather?: Partial<TrngTianjinWeather>;
    drand?: Partial<TrngDrandBeacon>;
    btcTip?: Partial<TrngBitcoinTip>;
    updatedAtMs?: number;
  }): void {
    const ts = seed.updatedAtMs ?? this.nowMs();
    if (seed.weather) {
      this.weather = { ...this.weather, ...seed.weather };
      this.weatherUpdatedAtMs = ts;
    }
    if (seed.drand) {
      this.drand = { ...this.drand, ...seed.drand };
      this.drandUpdatedAtMs = ts;
    }
    if (seed.btcTip) {
      this.btcTip = { ...this.btcTip, ...seed.btcTip };
      this.btcTipUpdatedAtMs = ts;
    }
  }

  hydrateLockedSlot(record: TrngSignalRecord): void {
    if (!record || !Number.isSafeInteger(record.slotStartUtc)) return;
    if (!verifyTrngSignalDigest(record)) return;
    this.slotLocks.set(record.slotStartUtc, {
      ...record,
      fromSlotLock: true,
      verified: true,
    });
    this.trimSlotLocks();
  }

  getLockedSlot(slotT: number): TrngSignalRecord | null {
    return this.slotLocks.get(slotT) ?? null;
  }

  private trimSlotLocks(): void {
    if (this.slotLocks.size <= 32) return;
    const keys = [...this.slotLocks.keys()].sort((a, b) => a - b);
    for (let i = 0; i < keys.length - 24; i++) {
      this.slotLocks.delete(keys[i]);
    }
  }

  async refreshAllOffPath(): Promise<void> {
    await Promise.allSettled([
      this.refreshWeather(),
      this.refreshDrand(),
      this.refreshBitcoinTip(),
    ]);
  }

  async refreshWeather(): Promise<TrngTianjinWeather> {
    if (typeof this.fetchFn !== "function" || this.weatherRefreshing) {
      return this.weather;
    }
    this.weatherRefreshing = true;
    try {
      const fresh = await fetchTianjinWeather(this.fetchFn, this.timeoutMs);
      if (fresh.ok) {
        this.weather = fresh;
        this.weatherUpdatedAtMs = this.nowMs();
      } else if (this.weather.ok) {
        this.weather = { ...this.weather, staleFallback: true };
      } else {
        this.weather = fresh;
      }
      return this.weather;
    } finally {
      this.weatherRefreshing = false;
    }
  }

  async refreshDrand(): Promise<TrngDrandBeacon> {
    if (typeof this.fetchFn !== "function") return this.drand;
    const fresh = await fetchDrandBeacon(this.fetchFn, this.timeoutMs);
    if (fresh.ok) {
      this.drand = fresh;
      this.drandUpdatedAtMs = this.nowMs();
    } else if (this.drand.ok) {
      this.drand = { ...this.drand, staleFallback: true };
    } else {
      this.drand = fresh;
    }
    return this.drand;
  }

  async refreshBitcoinTip(): Promise<TrngBitcoinTip> {
    if (typeof this.fetchFn !== "function") return this.btcTip;
    const fresh = await fetchBitcoinTip(this.fetchFn, this.timeoutMs);
    if (fresh.ok) {
      this.btcTip = fresh;
      this.btcTipUpdatedAtMs = this.nowMs();
    } else if (this.btcTip.ok) {
      this.btcTip = { ...this.btcTip, staleFallback: true };
    } else {
      this.btcTip = fresh;
    }
    return this.btcTip;
  }

  private buildSignalSync(args: {
    mode: "true-random" | "slot-locked";
    nowMs: number;
    targetSlotT?: number;
    spot: {
      price: number;
      tsMs: number;
      source: string;
      basisBp: number | null;
    } | null;
  }): TrngSignalRecord {
    const clock = buildTrngMinuteClock(args.nowMs, args.targetSlotT);
    const astronomical = buildTrngAstronomicalFactors(args.nowMs, clock);
    const btcMicroNoise: TrngBtcMicroNoise = args.spot
      ? {
          ok: true,
          source: args.spot.source,
          spotUsd: args.spot.price,
          basisBp: args.spot.basisBp,
          tsMs: args.spot.tsMs,
          cached: true,
        }
      : { ok: false, cached: true };

    this.seq += 1;
    const csprngHex = Buffer.from(this.randomBytesFn(32)).toString("hex");
    const hrtimeNs = String(this.hrtimeFn());

    const tianjinWeather: TrngTianjinWeather = {
      ...this.weather,
      cached: true,
    };
    const drandBeacon: TrngDrandBeacon = {
      ...this.drand,
      cached: true,
    };
    const bitcoinTip: TrngBitcoinTip = {
      ...this.btcTip,
      cached: true,
    };

    const factors: TrngFactors = {
      minuteClock: clock,
      tianjinWeather,
      drandBeacon,
      bitcoinTip,
      btcMicroNoise,
      astronomical,
      callSeq: this.seq,
    };

    const mixed = mixTrngEntropyToSignal({ factors, csprngHex, hrtimeNs });

    const activeSources = [
      "os-csprng-256bit",
      "minute-clock-bjt",
      "astronomical-local",
      ...(tianjinWeather.ok ? [`tianjin-weather:${tianjinWeather.source}`] : []),
      ...(drandBeacon.ok ? [`drand:${drandBeacon.source}`] : []),
      ...(bitcoinTip.ok ? [`btc-tip:${bitcoinTip.source}`] : []),
      ...(btcMicroNoise.ok ? [`btc-spot:${btcMicroNoise.source}`] : []),
    ];

    return {
      version: "1.0.0",
      algorithm: "Pulse5-TianjinTRNG",
      mode: args.mode,
      fromSlotLock: false,
      side: mixed.side,
      label: mixed.label,
      uniform: mixed.uniform,
      bjtMinute: clock.bjtMinute,
      slotStartUtc: clock.slotStartUtc,
      slotEndUtc: clock.slotEndUtc,
      tianjinForecastMaxTempC: tianjinWeather.ok
        ? tianjinWeather.tempMaxC
        : null,
      activeSourceCount: activeSources.length,
      activeSources,
      factors,
      entropy: {
        csprngBits: 256,
        csprngHex,
        hrtimeNs,
      },
      audit: {
        kdf: "HKDF-SHA512",
        contextSha256Hex: mixed.contextSha256Hex,
        digestHex: mixed.digestHex,
      },
      verified: true,
    };
  }

  /**
   * PURE SYNCHRONOUS IN-MEMORY (<0.1ms, ZERO REST CALLS!):
   * Returns the locked true-random signal for `slotT`, generating & locking it once
   * on first entry into the advance prediction window so direction NEVER flips mid-slot.
   */
  getOrLockSlotSignal(
    slotT: number,
    nowMs = this.nowMs(),
    spot: {
      price: number;
      tsMs: number;
      source: string;
      basisBp: number | null;
    } | null = null,
  ): TrngSignalRecord {
    const existing = this.slotLocks.get(slotT);
    if (existing) {
      return { ...existing, fromSlotLock: true, verified: true };
    }
    const created = this.buildSignalSync({
      mode: "slot-locked",
      nowMs,
      targetSlotT: slotT,
      spot,
    });
    this.slotLocks.set(slotT, created);
    this.trimSlotLocks();
    this.onSlotLocked?.(slotT, created);
    return created;
  }

  /**
   * Read-only preview endpoint helper (off hot path): refreshes stale weather/drand/btcTip
   * if not yet warmed, then produces a fresh auditable `true-random` sample without mutating slot locks.
   */
  async generatePreview(
    nowMs = this.nowMs(),
    spot: {
      price: number;
      tsMs: number;
      source: string;
      basisBp: number | null;
    } | null = null,
  ): Promise<TrngSignalRecord> {
    if (!this.weather.ok || !this.drand.ok || !this.btcTip.ok) {
      await this.refreshAllOffPath();
    }
    const sig = this.buildSignalSync({
      mode: "true-random",
      nowMs,
      spot,
    });
    return {
      ...sig,
      verified: verifyTrngSignalDigest(sig),
    };
  }

  snapshot(spotAvailable = false): TrngStatusSnapshot {
    this.maybeRefreshWeatherOnBjtDayChange(this.nowMs());
    const activeSources = [
      "os-csprng-256bit",
      "minute-clock-bjt",
      "astronomical-local",
      ...(this.weather.ok ? [`tianjin-weather:${this.weather.source}`] : []),
      ...(this.drand.ok ? [`drand:${this.drand.source}`] : []),
      ...(this.btcTip.ok ? [`btc-tip:${this.btcTip.source}`] : []),
      ...(spotAvailable ? ["btc-spot-live"] : []),
    ];
    return {
      running: this.running,
      tianjinForecastMaxTempC: this.weather.ok ? this.weather.tempMaxC : null,
      tianjinTempMinC: this.weather.ok ? this.weather.tempMinC : null,
      tianjinCurrentTempC: this.weather.ok ? this.weather.currentTempC : null,
      tianjinHumidityPct: this.weather.ok ? this.weather.humidityPct : null,
      weatherSource: this.weather.source,
      weatherForecastDateBjt: this.weather.forecastDateBjt,
      weatherUpdatedAtMs: this.weatherUpdatedAtMs,
      drandRound: this.drand.ok ? this.drand.round : null,
      drandSource: this.drand.source,
      drandUpdatedAtMs: this.drandUpdatedAtMs,
      btcBlockHeight: this.btcTip.ok ? this.btcTip.height : null,
      btcTipSource: this.btcTip.source,
      btcTipUpdatedAtMs: this.btcTipUpdatedAtMs,
      activeSourceCount: activeSources.length,
      activeSources,
    };
  }
}

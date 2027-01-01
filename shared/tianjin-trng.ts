/**
 * Pulse5-TianjinTRNG shared types and pure browser-safe helpers.
 * Cryptographic extraction (HKDF-SHA512 + 256-bit OS CSPRNG) & off-path pre-warming
 * live in `server/live/trng-prewarmer.ts` so client bundles stay zero-Node-dep.
 */

import type { Direction } from "./pulse";

const BJT_OFFSET_MS = 8 * 3600 * 1000;
const SYNODIC_MONTH_SEC = 2551442.89;
const KNOWN_NEW_MOON_UTC = 947182440;

export type TrngMinuteClock = {
  bjtDate: string;
  bjtMinute: string;
  utcMinute: string;
  minuteUtcSec: number;
  slotStartUtc: number;
  slotEndUtc: number;
  bjtMinuteOfDay: number;
  bjtWeekday: number;
  dayOfYearBjt: number;
};

export type TrngTianjinWeather = {
  ok: boolean;
  source: string;
  city: string;
  forecastDateBjt: string;
  tempMaxC: number | null;
  tempMinC: number | null;
  currentTempC: number | null;
  humidityPct: number | null;
  pressureHpa: number | null;
  windKmh: number | null;
  sunrise: string;
  sunset: string;
  cached?: boolean;
  staleFallback?: boolean;
  primaryError?: string;
  error?: string;
};

export type TrngDrandBeacon = {
  ok: boolean;
  source: string;
  round: number | null;
  randomness: string | null;
  cached?: boolean;
  staleFallback?: boolean;
  error?: string;
};

export type TrngBitcoinTip = {
  ok: boolean;
  source: string;
  height: number | null;
  hash: string | null;
  cached?: boolean;
  staleFallback?: boolean;
  error?: string;
};

export type TrngBtcMicroNoise = {
  ok: boolean;
  source?: string;
  spotUsd?: number | null;
  basisBp?: number | null;
  tsMs?: number | null;
  cached?: boolean;
};

export type TrngAstroFactors = {
  moonPhaseDeg: number;
  minsFromTianjinSolarNoon: number;
  yearPhaseDeg: number;
  dayOfYearBjt: number;
  bjtWeekday: number;
};

export type TrngFactors = {
  minuteClock: TrngMinuteClock;
  tianjinWeather: TrngTianjinWeather;
  drandBeacon: TrngDrandBeacon;
  bitcoinTip: TrngBitcoinTip;
  btcMicroNoise: TrngBtcMicroNoise;
  astronomical: TrngAstroFactors;
  callSeq: number;
};

export type TrngSignalRecord = {
  version: "1.0.0";
  algorithm: "Pulse5-TianjinTRNG";
  mode: "true-random" | "slot-locked";
  fromSlotLock: boolean;
  side: Direction;
  label: "UP" | "DOWN";
  uniform: number;
  bjtMinute: string;
  slotStartUtc: number;
  slotEndUtc: number;
  tianjinForecastMaxTempC: number | null;
  activeSourceCount: number;
  activeSources: string[];
  factors: TrngFactors;
  entropy: {
    csprngBits: 256;
    csprngHex: string;
    hrtimeNs: string;
  };
  audit: {
    kdf: "HKDF-SHA512";
    contextSha256Hex: string;
    digestHex: string;
  };
  verified?: boolean;
};

export type TrngStatusSnapshot = {
  running: boolean;
  tianjinForecastMaxTempC: number | null;
  tianjinTempMinC: number | null;
  tianjinCurrentTempC: number | null;
  tianjinHumidityPct: number | null;
  weatherSource: string;
  weatherForecastDateBjt: string;
  weatherUpdatedAtMs: number | null;
  drandRound: number | null;
  drandSource: string;
  drandUpdatedAtMs: number | null;
  btcBlockHeight: number | null;
  btcTipSource: string;
  btcTipUpdatedAtMs: number | null;
  activeSourceCount: number;
  activeSources: string[];
};

/** Format UTC epoch ms into exact minute-precision Beijing + UTC time + target 5m slot metadata. */
export function buildTrngMinuteClock(
  nowMs = Date.now(),
  overrideSlotStartUtc?: number,
): TrngMinuteClock {
  const bjt = new Date(nowMs + BJT_OFFSET_MS);
  const utc = new Date(nowMs);
  const pad2 = (n: number) => String(n).padStart(2, "0");

  const bjtDate = `${bjt.getUTCFullYear()}-${pad2(bjt.getUTCMonth() + 1)}-${pad2(bjt.getUTCDate())}`;
  const bjtMinute = `${bjtDate} ${pad2(bjt.getUTCHours())}:${pad2(bjt.getUTCMinutes())}`;
  const utcMinute = `${utc.getUTCFullYear()}-${pad2(utc.getUTCMonth() + 1)}-${pad2(utc.getUTCDate())}T${pad2(utc.getUTCHours())}:${pad2(utc.getUTCMinutes())}Z`;

  const minuteUtcSec = Math.floor(nowMs / 60000) * 60;
  const slotStartUtc =
    typeof overrideSlotStartUtc === "number" &&
    Number.isSafeInteger(overrideSlotStartUtc) &&
    overrideSlotStartUtc % 300 === 0
      ? overrideSlotStartUtc
      : Math.floor(nowMs / 300000) * 300;
  const slotEndUtc = slotStartUtc + 300;
  const bjtMinuteOfDay = bjt.getUTCHours() * 60 + bjt.getUTCMinutes();

  const startOfYearUtc = Date.UTC(bjt.getUTCFullYear(), 0, 1);
  const bjtStartOfDayUtc = Date.UTC(
    bjt.getUTCFullYear(),
    bjt.getUTCMonth(),
    bjt.getUTCDate(),
  );
  const dayOfYearBjt =
    Math.floor((bjtStartOfDayUtc - startOfYearUtc) / 86400000) + 1;

  return {
    bjtDate,
    bjtMinute,
    utcMinute,
    minuteUtcSec,
    slotStartUtc,
    slotEndUtc,
    bjtMinuteOfDay,
    bjtWeekday: bjt.getUTCDay(),
    dayOfYearBjt,
  };
}

export function buildTrngAstronomicalFactors(
  nowMs = Date.now(),
  clock = buildTrngMinuteClock(nowMs),
): TrngAstroFactors {
  const secUtc = Math.floor(nowMs / 1000);
  const lunarCycle =
    (((secUtc - KNOWN_NEW_MOON_UTC) % SYNODIC_MONTH_SEC) + SYNODIC_MONTH_SEC) %
    SYNODIC_MONTH_SEC;
  const moonPhaseDeg = Number(((lunarCycle / SYNODIC_MONTH_SEC) * 360).toFixed(4));
  const minsFromTianjinSolarNoon = Number(
    (clock.bjtMinuteOfDay - 731.2).toFixed(2),
  );
  const yearPhaseDeg = Number(
    (((clock.dayOfYearBjt - 1) / 365.2425) * 360).toFixed(4),
  );

  return {
    moonPhaseDeg,
    minsFromTianjinSolarNoon,
    yearPhaseDeg,
    dayOfYearBjt: clock.dayOfYearBjt,
    bjtWeekday: clock.bjtWeekday,
  };
}

/** Deterministic canonical JSON serialization (recursively sorted keys) for verifiable hashing. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return (
    "{" +
    keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(rec[k])).join(",") +
    "}"
  );
}

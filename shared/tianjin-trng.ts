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

export type TrngBoostMode =
  | "booklead-k1"
  | "booklead-3tier"
  | "booklead-coincide"
  | "balanced-boost"
  | "pure-shield"
  | "low-bleed"
  | "early45"
  | "classic";

export type TrngBoostLeg =
  | "trng_pure"
  | "trng_early45"
  | "trng_tilted"
  | "trng_toxic_flip"
  | "trng_preopen_shield"
  | "trng_shield60"
  | "trng_booklead_k1_recovery"
  | "trng_booklead_3tier_recovery"
  | "trng_booklead_coincide";

export type TrngBoostRule = {
  readonly id: TrngBoostMode;
  readonly gamma: number;
  readonly toxicFlipAsk: number;
  readonly preOpenShieldPrior: number;
  readonly shield60Prior: number;
  readonly minAskFloorOverride: number | null;
  readonly usesBoostMaxBuyPrice: boolean;
  readonly leadSecOverride: number | null;
  readonly bookLeadFusion: "k1" | "3tier" | "coincide" | null;
  readonly rev60MinProb: number;
  readonly rev60MinAz: number;
  readonly rev60MaxOppWick: number;
  readonly rev60MaxFlips15: number;
  readonly rev60MinAsk: number;
};

/**
 * Dev-frozen & 200-seed CRN Blind OOS verified TianjinTRNG boost & BookLead20s fusion presets (v3.7.0).
 * Strictly FOK/FAK Taker only — PostOnly Maker & Paradigm-A complementary flat-book fallback were
 * falsified in Blind OOS and are intentionally forbidden across all TRNG modes.
 */
export const TRNG_BOOST_PRESETS: Readonly<Record<TrngBoostMode, TrngBoostRule>> =
  Object.freeze({
    "booklead-k1": Object.freeze({
      id: "booklead-k1",
      gamma: 0,
      toxicFlipAsk: 0,
      preOpenShieldPrior: 99,
      shield60Prior: 99,
      minAskFloorOverride: null,
      usesBoostMaxBuyPrice: false,
      leadSecOverride: 45,
      bookLeadFusion: "k1",
      rev60MinProb: 0.85,
      rev60MinAz: 1.0,
      rev60MaxOppWick: 0.35,
      rev60MaxFlips15: 0.78,
      rev60MinAsk: 0.5,
    }),
    "booklead-3tier": Object.freeze({
      id: "booklead-3tier",
      gamma: 0,
      toxicFlipAsk: 0,
      preOpenShieldPrior: 99,
      shield60Prior: 4,
      minAskFloorOverride: null,
      usesBoostMaxBuyPrice: false,
      leadSecOverride: 45,
      bookLeadFusion: "3tier",
      rev60MinProb: 0.85,
      rev60MinAz: 1.0,
      rev60MaxOppWick: 0.35,
      rev60MaxFlips15: 0.78,
      rev60MinAsk: 0.5,
    }),
    "booklead-coincide": Object.freeze({
      id: "booklead-coincide",
      gamma: 0,
      toxicFlipAsk: 0,
      preOpenShieldPrior: 99,
      shield60Prior: 99,
      minAskFloorOverride: null,
      usesBoostMaxBuyPrice: false,
      leadSecOverride: 10,
      bookLeadFusion: "coincide",
      rev60MinProb: 0.85,
      rev60MinAz: 1.0,
      rev60MaxOppWick: 0.35,
      rev60MaxFlips15: 0.78,
      rev60MinAsk: 0.5,
    }),
    "balanced-boost": Object.freeze({
      id: "balanced-boost",
      gamma: 2.0,
      toxicFlipAsk: 0.42,
      preOpenShieldPrior: 2,
      shield60Prior: 3,
      minAskFloorOverride: null,
      usesBoostMaxBuyPrice: true,
      leadSecOverride: null,
      bookLeadFusion: null,
      rev60MinProb: 0.85,
      rev60MinAz: 1.0,
      rev60MaxOppWick: 0.35,
      rev60MaxFlips15: 0.78,
      rev60MinAsk: 0.5,
    }),
    "pure-shield": Object.freeze({
      id: "pure-shield",
      gamma: 0,
      toxicFlipAsk: 0.42,
      preOpenShieldPrior: 2,
      shield60Prior: 3,
      minAskFloorOverride: 0.42,
      usesBoostMaxBuyPrice: true,
      leadSecOverride: null,
      bookLeadFusion: null,
      rev60MinProb: 0.85,
      rev60MinAz: 1.0,
      rev60MaxOppWick: 0.35,
      rev60MaxFlips15: 0.78,
      rev60MinAsk: 0.5,
    }),
    "low-bleed": Object.freeze({
      id: "low-bleed",
      gamma: 3.0,
      toxicFlipAsk: 0.42,
      preOpenShieldPrior: 99,
      shield60Prior: 2,
      minAskFloorOverride: null,
      usesBoostMaxBuyPrice: true,
      leadSecOverride: null,
      bookLeadFusion: null,
      rev60MinProb: 0.85,
      rev60MinAz: 1.0,
      rev60MaxOppWick: 0.35,
      rev60MaxFlips15: 0.78,
      rev60MinAsk: 0.5,
    }),
    early45: Object.freeze({
      id: "early45",
      gamma: 0,
      toxicFlipAsk: 0,
      preOpenShieldPrior: 99,
      shield60Prior: 99,
      minAskFloorOverride: null,
      usesBoostMaxBuyPrice: false,
      leadSecOverride: 45,
      bookLeadFusion: null,
      rev60MinProb: 0.85,
      rev60MinAz: 1.0,
      rev60MaxOppWick: 0.35,
      rev60MaxFlips15: 0.78,
      rev60MinAsk: 0.5,
    }),
    classic: Object.freeze({
      id: "classic",
      gamma: 0,
      toxicFlipAsk: 0,
      preOpenShieldPrior: 99,
      shield60Prior: 99,
      minAskFloorOverride: null,
      usesBoostMaxBuyPrice: false,
      leadSecOverride: null,
      bookLeadFusion: null,
      rev60MinProb: 0.85,
      rev60MinAz: 1.0,
      rev60MaxOppWick: 0.35,
      rev60MaxFlips15: 0.78,
      rev60MinAsk: 0.5,
    }),
  });

export type TrngBoostPreOpenDecision = {
  action: "order" | "wait_shield60" | "skip";
  mode: TrngBoostMode;
  leg: TrngBoostLeg;
  side: Direction;
  rawSide: Direction;
  thetaUp: number;
  open25ProbUp: number | null;
  flippedFromToxic: boolean;
  toxicOriginalAsk: number | null;
  signalFallbackToPure: boolean;
  minPrice: number;
  maxPrice: number;
  reason: string;
};

/**
 * Power/logit tilt matching `sigmoid(gamma * logit(clip(p_up, 1e-6, 1 - 1e-6)))` bit-for-bit.
 * Returns 0.5 when gamma <= 0 or pUp is non-finite.
 */
export function computeTiltedUpProb(pUp: number, gamma: number): number {
  if (!Number.isFinite(pUp) || !(gamma > 0)) return 0.5;
  const clipped = Math.min(1 - 1e-6, Math.max(1e-6, pUp));
  const logit = Math.log(clipped / (1 - clipped));
  const z = Math.min(25, Math.max(-25, gamma * logit));
  return 1 / (1 + Math.exp(-z));
}

/**
 * Maps locked cryptographic `uniform ∈ [0, 1)` to UP (+1) or DOWN (-1) with exact P(UP) = thetaUp.
 * Bit-exact invariant: at thetaUp = 0.5, `uniform >= 0.5 ? 1 : -1` matches HKDF-SHA512 MSB identically!
 */
export function sampleTiltedDirection(
  uniform: number,
  thetaUp: number,
): Direction {
  const th = Math.min(1, Math.max(0, Number.isFinite(thetaUp) ? thetaUp : 0.5));
  return uniform >= 1 - th ? 1 : -1;
}

/**
 * Paradigm-C BookLead20s x TianjinTRNG Coincidence Gate (`booklead-coincide`):
 *   - Draws toward `favSide` with probability `thetaFav = clamp(coincideTilt, 0.50, 0.90)`.
 *   - Bit-exact invariant at `thetaFav = 0.50`:
 *       favSide ===  1 -> uniform >= 0.5  (exact raw MSB === UP)
 *       favSide === -1 -> uniform <  0.5  (exact raw MSB === DOWN)
 *   - When rejected (disagreement), STRICTLY SKIPS — never takes toxic underdog side!
 */
export function evaluateTrngCoincideGate(
  uniform: number,
  favSide: Direction,
  coincideTilt = 0.75,
): { ok: boolean; thetaFav: number; rawSide: Direction } {
  const thetaFav = Math.min(
    0.9,
    Math.max(0.5, Number.isFinite(coincideTilt) ? coincideTilt : 0.75),
  );
  const rawSide: Direction = uniform >= 0.5 ? 1 : -1;
  const ok =
    favSide === 1 ? uniform >= 1 - thetaFav : uniform < thetaFav;
  return { ok, thetaFav, rawSide };
}

export function evaluateTrngBoostPreOpen(args: {
  mode: TrngBoostMode;
  uniform: number;
  rawSide: Direction;
  prior: number;
  open25ProbUp: number | null;
  open25Side: Direction | null;
  askUp: number | null;
  askDown: number | null;
  minBuyPrice: number;
  maxBuyPrice: number;
  boostMaxBuyPrice: number;
}): TrngBoostPreOpenDecision {
  const rule = TRNG_BOOST_PRESETS[args.mode] ?? TRNG_BOOST_PRESETS["balanced-boost"];
  const minPrice = rule.minAskFloorOverride ?? args.minBuyPrice;
  const maxPrice = rule.usesBoostMaxBuyPrice
    ? args.boostMaxBuyPrice
    : args.maxBuyPrice;
  const prior = Number.isSafeInteger(args.prior) && args.prior >= 0 ? args.prior : 0;

  // 1. +60s confirmation shield threshold reached -> skip pre-open and wait for t+60s confirm leg.
  if (prior >= rule.shield60Prior) {
    return {
      action: "wait_shield60",
      mode: rule.id,
      leg: "trng_shield60",
      side: args.rawSide,
      rawSide: args.rawSide,
      thetaUp: 0.5,
      open25ProbUp: args.open25ProbUp,
      flippedFromToxic: false,
      toxicOriginalAsk: null,
      signalFallbackToPure: false,
      minPrice: rule.rev60MinAsk,
      maxPrice,
      reason: `已切入 ${prior} 连错 +60s 确认护盾，跳过盘前等待开盘后首分钟确认`,
    };
  }

  // 2. Two-stage pre-open trend shield (prior == 2 for balanced-boost / pure-shield, zero wait).
  if (prior >= rule.preOpenShieldPrior) {
    if (args.open25Side !== 1 && args.open25Side !== -1) {
      return {
        action: "skip",
        mode: rule.id,
        leg: "trng_preopen_shield",
        side: args.rawSide,
        rawSide: args.rawSide,
        thetaUp: 0.5,
        open25ProbUp: null,
        flippedFromToxic: false,
        toxicOriginalAsk: null,
        signalFallbackToPure: false,
        minPrice,
        maxPrice,
        reason: "trng_preopen_shield_signal_unavailable",
      };
    }
    return {
      action: "order",
      mode: rule.id,
      leg: "trng_preopen_shield",
      side: args.open25Side,
      rawSide: args.rawSide,
      thetaUp: args.open25Side === 1 ? 1 : 0,
      open25ProbUp: args.open25ProbUp,
      flippedFromToxic: false,
      toxicOriginalAsk: null,
      signalFallbackToPure: false,
      minPrice,
      maxPrice,
      reason: `trng_preopen_shield_prior${prior}`,
    };
  }

  // 3. Pure classic / early45 (no tilt, no toxic flip).
  if (rule.gamma <= 0 && rule.toxicFlipAsk <= 0) {
    return {
      action: "order",
      mode: rule.id,
      leg: rule.id === "early45" ? "trng_early45" : "trng_pure",
      side: args.rawSide,
      rawSide: args.rawSide,
      thetaUp: 0.5,
      open25ProbUp: args.open25ProbUp,
      flippedFromToxic: false,
      toxicOriginalAsk: null,
      signalFallbackToPure: false,
      minPrice,
      maxPrice,
      reason: rule.id === "early45" ? "trng_early45_ready" : "trng_classic_ready",
    };
  }

  // 4. Routine boosted draw (dynamic probability tilt + optional 42c toxic-flip).
  let thetaUp = 0.5;
  let side: Direction = args.rawSide;
  let leg: TrngBoostLeg = "trng_pure";
  let signalFallbackToPure = false;

  if (rule.gamma > 0) {
    if (args.open25ProbUp !== null && Number.isFinite(args.open25ProbUp)) {
      thetaUp = computeTiltedUpProb(args.open25ProbUp, rule.gamma);
      side = sampleTiltedDirection(args.uniform, thetaUp);
      leg = "trng_tilted";
    } else {
      signalFallbackToPure = true;
    }
  }

  let flippedFromToxic = false;
  let toxicOriginalAsk: number | null = null;
  if (rule.toxicFlipAsk > 0) {
    const pickedAsk = side === 1 ? args.askUp : args.askDown;
    if (pickedAsk !== null && pickedAsk < rule.toxicFlipAsk - 1e-9) {
      toxicOriginalAsk = pickedAsk;
      side = (side === 1 ? -1 : 1) as Direction;
      flippedFromToxic = true;
      leg = "trng_toxic_flip";
    }
  }

  const reason = flippedFromToxic
    ? `trng_toxic_flip (${((toxicOriginalAsk ?? 0) * 100).toFixed(1)}¢ < ${(rule.toxicFlipAsk * 100).toFixed(0)}¢)`
    : signalFallbackToPure
      ? "trng_signal_fallback_pure"
      : leg === "trng_tilted"
        ? `trng_tilted_g${rule.gamma} (θ=${(thetaUp * 100).toFixed(1)}%)`
        : "trng_pure_shield_ready";

  return {
    action: "order",
    mode: rule.id,
    leg,
    side,
    rawSide: args.rawSide,
    thetaUp,
    open25ProbUp: args.open25ProbUp,
    flippedFromToxic,
    toxicOriginalAsk,
    signalFallbackToPure,
    minPrice,
    maxPrice,
    reason,
  };
}

export function evaluateTrngShield60Gate(
  confirm60: {
    prob: number;
    azRev: number;
    oppWickRatio: number;
    flips15: number;
  },
  mode: TrngBoostMode,
): { ok: boolean; reason: string } {
  const rule = TRNG_BOOST_PRESETS[mode] ?? TRNG_BOOST_PRESETS["balanced-boost"];
  if (confirm60.prob < rule.rev60MinProb) {
    return { ok: false, reason: "trng_shield60_low_prob" };
  }
  if (confirm60.azRev < rule.rev60MinAz) {
    return { ok: false, reason: "trng_shield60_low_z" };
  }
  if (confirm60.oppWickRatio > rule.rev60MaxOppWick) {
    return { ok: false, reason: "trng_shield60_opp_wick" };
  }
  if (confirm60.flips15 > rule.rev60MaxFlips15) {
    return { ok: false, reason: "trng_shield60_whipsaw_chop" };
  }
  return { ok: true, reason: "trng_shield60_ok" };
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

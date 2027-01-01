import type { ReviewVenue } from "./api";
import type { LiveMarket } from "./live-market";
import {
  openingEnd,
  latestEntryEnd,
  validLateEntry,
  type LateEntry,
} from "./entry-window";
import {
  DEFAULT_BAYESIAN_MKT_WEIGHT,
  DEFAULT_EARLY20S_LEAD_SEC,
  DEFAULT_EARLY20S_MIN_FOK_EDGE,
  DEFAULT_EXEC_STREAK_DECAY_SLOTS,
  DEFAULT_MAKER_ADVERSE_HAIRCUT,
  DEFAULT_MAKER_OFFSET,
  DEFAULT_MAKER_TTL_SEC,
  DEFAULT_MIN_FOK_EDGE,
  DEFAULT_MIN_MAKER_EDGE,
  DEFAULT_NO_MAKER_AFTER_LOSSES,
  DEFAULT_PREOPEN_FALLBACK_MIN_EV,
  DEFAULT_PREOPEN_FOK_CAP,
  DEFAULT_PREOPEN_FOK_SWEEP_CAP,
  DEFAULT_PREOPEN_LEAD_SEC,
  DEFAULT_PREOPEN_MAKER_CANCEL_AFTER_OPEN_SEC,
  DEFAULT_PREOPEN_MAKER_CAP,
  DEFAULT_PREOPEN_MAKER_FLOOR,
  DEFAULT_PREOPEN_MAKER_OFFSET,
  DEFAULT_PREOPEN_MAX_DIVERGENCE,
  DEFAULT_PREOPEN_MAX_NOTIONAL_USD,
  DEFAULT_PREOPEN_MIN_FOK_EDGE,
  DEFAULT_PREOPEN_MIN_MARKET_PROB,
  DEFAULT_PREOPEN_SPOT_CANCEL_BP,
  DEFAULT_PREOPEN_STREAK_SOURCE,
  MAX_PREOPEN_LEAD_SEC,
  evaluateGtdLimit,
  evaluateOrderbook,
  routeOrder,
  routePreOpenOrder,
  type OrderbookEvaluation,
  type OrderRouteDecision,
} from "./engine";
import {
  slot,
  type Mode,
  type Opening,
  type PreOpenPreset,
  type PreOpenRouteDecision,
  type PreOpenSignal,
  type Round,
  type Direction,
  type StreakSource,
} from "./pulse";

/** Minimum allowed post-fee net EV in ten-thousandths of $1 (-500 = -5.00¢; allows consensus-only mode while keeping toxic guards). */
export const MIN_NET_EV = -500;
/** Default minimum post-fee Bayesian net EV in ten-thousandths of $1 (-50 = -0.50¢ on Bayes45 posterior; V2.2 balanced ~13-16/d sweet spot). */
export const DEFAULT_MIN_NET_EV = Math.round(DEFAULT_MIN_FOK_EDGE * 10000);
export const MAX_MIN_NET_EV = 2500;
/** Default minimum live Polymarket implied probability (5400 = 54.00¢) to block market-flipped reversals. */
export const DEFAULT_MIN_MARKET_PROB_UNITS = 5400;
/** Default maximum model-vs-market divergence (1200 = 12.00¢) to block stale-quote adverse selection. */
export const DEFAULT_MAX_DIVERGENCE_UNITS = 1200;
/** Default convex Bayesian weight on live Polymarket mid (4500 = 0.45, pre-registered Dev frozen; 0 = spot-only). */
export const DEFAULT_BAYESIAN_MKT_WEIGHT_UNITS = Math.round(
  DEFAULT_BAYESIAN_MKT_WEIGHT * 10000,
);
/** Default non-marketable Maker passive offset below bestAsk (200 = 2.00¢, 0% Maker fee). */
export const DEFAULT_MAKER_OFFSET_UNITS = Math.round(
  DEFAULT_MAKER_OFFSET * 10000,
);
/** Default short GTD Maker TTL in seconds (45s cuts late-slot adverse selection vs 180s). */
export const DEFAULT_MAKER_TTL_SEC_VALUE = DEFAULT_MAKER_TTL_SEC;
/** Default minimum post-haircut Maker net EV in 1/10000 units (0 = 0.00¢). */
export const DEFAULT_MIN_MAKER_EV_UNITS = Math.round(
  DEFAULT_MIN_MAKER_EDGE * 10000,
);

export type EvGate = {
  enabled: boolean;
  /** Minimum post-fee net edge in ten-thousandths of $1 (e.g. -50 = -0.50¢, 0 = 0.00¢, 200 = +2.00¢). */
  minNetEv: number;
  /** Optional minimum market implied probability in 1/10000 units (default 5400 = 54¢; 0 disables). */
  minMarketProb?: number;
  /** Optional maximum model-minus-market divergence in 1/10000 units (default 1200 = 12¢; 10000 disables). */
  maxDivergence?: number;
  /** Optional Bayesian log-odds weight on market mid in 1/10000 units (default 4500 = 0.45; 0 = pure spot). */
  bayesianMktWeight?: number;
  /** Optional passive Maker offset below bestAsk in 1/10000 units (default 200 = 2.00¢). */
  makerOffset?: number;
  /** Optional short GTD Maker TTL in seconds (default 45, range 10..180). */
  makerTtlSec?: number;
  /** Optional minimum post-haircut Maker net EV in 1/10000 units (default 0 = 0.00¢). */
  minMakerEv?: number;
};
export const defaultEvGate = (): Required<EvGate> => ({
  enabled: true,
  minNetEv: DEFAULT_MIN_NET_EV,
  minMarketProb: DEFAULT_MIN_MARKET_PROB_UNITS,
  maxDivergence: DEFAULT_MAX_DIVERGENCE_UNITS,
  bayesianMktWeight: DEFAULT_BAYESIAN_MKT_WEIGHT_UNITS,
  makerOffset: DEFAULT_MAKER_OFFSET_UNITS,
  makerTtlSec: DEFAULT_MAKER_TTL_SEC_VALUE,
  minMakerEv: DEFAULT_MIN_MAKER_EV_UNITS,
});
export function validEvGate(value: unknown): value is EvGate {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const g = value as Record<string, unknown>;
  if (
    typeof g.enabled !== "boolean" ||
    typeof g.minNetEv !== "number" ||
    !Number.isSafeInteger(g.minNetEv) ||
    g.minNetEv < MIN_NET_EV ||
    g.minNetEv > MAX_MIN_NET_EV
  )
    return false;
  if (
    g.minMarketProb !== undefined &&
    (typeof g.minMarketProb !== "number" ||
      !Number.isSafeInteger(g.minMarketProb) ||
      g.minMarketProb < 0 ||
      g.minMarketProb > 9500)
  )
    return false;
  if (
    g.maxDivergence !== undefined &&
    (typeof g.maxDivergence !== "number" ||
      !Number.isSafeInteger(g.maxDivergence) ||
      g.maxDivergence < 100 ||
      g.maxDivergence > 10000)
  )
    return false;
  if (
    g.bayesianMktWeight !== undefined &&
    (typeof g.bayesianMktWeight !== "number" ||
      !Number.isSafeInteger(g.bayesianMktWeight) ||
      g.bayesianMktWeight < 0 ||
      g.bayesianMktWeight > 10000)
  )
    return false;
  if (
    g.makerOffset !== undefined &&
    (typeof g.makerOffset !== "number" ||
      !Number.isSafeInteger(g.makerOffset) ||
      g.makerOffset < 100 ||
      g.makerOffset > 1000)
  )
    return false;
  if (
    g.makerTtlSec !== undefined &&
    (typeof g.makerTtlSec !== "number" ||
      !Number.isSafeInteger(g.makerTtlSec) ||
      g.makerTtlSec < 10 ||
      g.makerTtlSec > 180)
  )
    return false;
  if (
    g.minMakerEv !== undefined &&
    (typeof g.minMakerEv !== "number" ||
      !Number.isSafeInteger(g.minMakerEv) ||
      g.minMakerEv < MIN_NET_EV ||
      g.minMakerEv > MAX_MIN_NET_EV)
  )
    return false;
  return true;
}
export function normalizeEvGate(gate: EvGate): EvGate {
  return {
    enabled: gate.enabled,
    minNetEv: gate.minNetEv,
    ...(gate.minMarketProb !== undefined
      ? { minMarketProb: gate.minMarketProb }
      : {}),
    ...(gate.maxDivergence !== undefined
      ? { maxDivergence: gate.maxDivergence }
      : {}),
    ...(gate.bayesianMktWeight !== undefined
      ? { bayesianMktWeight: gate.bayesianMktWeight }
      : {}),
    ...(gate.makerOffset !== undefined
      ? { makerOffset: gate.makerOffset }
      : {}),
    ...(gate.makerTtlSec !== undefined
      ? { makerTtlSec: gate.makerTtlSec }
      : {}),
    ...(gate.minMakerEv !== undefined ? { minMakerEv: gate.minMakerEv } : {}),
  };
}
export function sameEvGate(a: EvGate, b: EvGate): boolean {
  return (
    a.enabled === b.enabled &&
    a.minNetEv === b.minNetEv &&
    (a.minMarketProb ?? DEFAULT_MIN_MARKET_PROB_UNITS) ===
      (b.minMarketProb ?? DEFAULT_MIN_MARKET_PROB_UNITS) &&
    (a.maxDivergence ?? DEFAULT_MAX_DIVERGENCE_UNITS) ===
      (b.maxDivergence ?? DEFAULT_MAX_DIVERGENCE_UNITS) &&
    (a.bayesianMktWeight ?? DEFAULT_BAYESIAN_MKT_WEIGHT_UNITS) ===
      (b.bayesianMktWeight ?? DEFAULT_BAYESIAN_MKT_WEIGHT_UNITS) &&
    (a.makerOffset ?? DEFAULT_MAKER_OFFSET_UNITS) ===
      (b.makerOffset ?? DEFAULT_MAKER_OFFSET_UNITS) &&
    (a.makerTtlSec ?? DEFAULT_MAKER_TTL_SEC_VALUE) ===
      (b.makerTtlSec ?? DEFAULT_MAKER_TTL_SEC_VALUE) &&
    (a.minMakerEv ?? DEFAULT_MIN_MAKER_EV_UNITS) ===
      (b.minMakerEv ?? DEFAULT_MIN_MAKER_EV_UNITS)
  );
}
export function resolveEvGate(
  gate?: EvGate,
  version?: Opening["version"],
): Required<EvGate> {
  // An opening frozen under v2.0.0 retains its default 2¢ spot-only floor.
  if (!gate && version === "2.0.0")
    return {
      ...defaultEvGate(),
      minNetEv: 200,
      minMarketProb: 0,
      maxDivergence: 10000,
      bayesianMktWeight: 0,
    };
  if (!gate) return defaultEvGate();
  return {
    enabled: gate.enabled,
    minNetEv: gate.minNetEv,
    minMarketProb: gate.minMarketProb ?? DEFAULT_MIN_MARKET_PROB_UNITS,
    maxDivergence: gate.maxDivergence ?? DEFAULT_MAX_DIVERGENCE_UNITS,
    bayesianMktWeight:
      gate.bayesianMktWeight ?? DEFAULT_BAYESIAN_MKT_WEIGHT_UNITS,
    makerOffset: gate.makerOffset ?? DEFAULT_MAKER_OFFSET_UNITS,
    makerTtlSec: gate.makerTtlSec ?? DEFAULT_MAKER_TTL_SEC_VALUE,
    minMakerEv: gate.minMakerEv ?? DEFAULT_MIN_MAKER_EV_UNITS,
  };
}

// Absolute controller cancellation deadline (not the exchange expiration).
// The earliest claim is at t+2 and the shortest permitted TTL is 10 seconds.
export function validMakerDeadline(
  until: unknown,
  t: number,
  now: number,
  gate?: EvGate,
): until is number {
  const ttl = gate?.makerTtlSec ?? DEFAULT_MAKER_TTL_SEC_VALUE;
  return (
    typeof until === "number" &&
    Number.isSafeInteger(until) &&
    until >= t + 12 &&
    until > now &&
    until <= Math.min(t + 180, Math.floor(now) + ttl)
  );
}

/** Integer-unit serializable pre-open plan (Pulse5 v2.4 V2.4_ExecGuard: Route-3b / Route-1a / early20s + Tight T1 Fallback + ExecPrior). */
export type PreOpenPlan = {
  enabled: boolean;
  preset: PreOpenPreset;
  /** Seconds before slot start t to start scanning (1..20; Route-3b=2, Route-1a=3, early20s=20). */
  leadSec: number;
  /** Max best ask for FOK leg in 1/10000 USD units (Route-3b=7000, Route-1a=7600). */
  fokCap: number;
  /** Max sweep VWAP for FOK leg in 1/10000 USD units (Route-3b=7400, Route-1a=7800). */
  fokSweepCap: number;
  /** Min Bayes45 FOK net edge at t=-2s..-1s in 1/10000 USD units (Route-3b=-150; Route-1a=-500). */
  minFokEdge: number;
  /** Min Bayes45 FOK net edge inside early window [-20s,-3s] in 1/10000 units (early20s default 0 = 0.00c). */
  earlyMinFokEdge?: number;
  /** Enable passive PostOnly GTD Maker leg when ask > fokCap and prior < 2. */
  enableMaker: boolean;
  /** Passive Maker offset below bestAsk in 1/10000 USD units (default 200 = 2.00c). */
  makerOffset: number;
  /** Active Maker cancel time in seconds after open t (default 20 -> t+20s; range 15..60). */
  makerCancelAfterOpenSec: number;
  /** SpotCancel adverse move threshold in tenths of 1 bp (default 20 = 2.0 bp; 0 disables). */
  spotCancelTenthsBp: number;
  /** Keep slot silent (no re-entry) once a pre-open PostOnly order is canceled by SpotCancel (default true). */
  postCancelSilent?: boolean;
  /** Max single-order notional in USD cents for shallow pre-open books (default 15000 = $150; range 1000..20000). */
  maxNotionalCents: number;
  /** Min live pre-open market mid in 1/10000 units (default 5600 = 56c). */
  minMarketProb: number;
  /** Max pSpot - pmMid divergence in 1/10000 units (default 1000 = 10c). */
  maxDivergence: number;
  /** V2.4_ExecGuard: post-open fallback min Bayes45 FOK net EV in 1/10000 units (default 0 = 0.00c = V2.2-T1). */
  fallbackMinNetEv?: number;
  /** V2.4_ExecGuard: allow post-open 45s fb_gtd fallback behind preOpen (default false; FOK-only cuts MaxDD -44%). */
  fallbackHybrid?: boolean;
  /** V2.4_ExecGuard: anti-streak source ("exec" default | "spot" | "dual"). */
  streakSource?: StreakSource;
  /** V2.4_ExecGuard: idle decay window in 5m slots for exec streak (default 24 = 2h; 0 = no decay). */
  execStreakDecaySlots?: number;
};

export const DEFAULT_PREOPEN_FALLBACK_MIN_EV_UNITS = Math.round(
  DEFAULT_PREOPEN_FALLBACK_MIN_EV * 10000,
);
export const DEFAULT_EARLY20S_MIN_FOK_EDGE_UNITS = Math.round(
  DEFAULT_EARLY20S_MIN_FOK_EDGE * 10000,
);

export function defaultPreOpenPlan(
  preset: PreOpenPreset = "route3b",
): PreOpenPlan {
  if (preset === "route1a") {
    return {
      enabled: true,
      preset: "route1a",
      leadSec: 3,
      fokCap: 7600,
      fokSweepCap: 7800,
      minFokEdge: -500,
      enableMaker: false,
      makerOffset: Math.round(DEFAULT_PREOPEN_MAKER_OFFSET * 10000),
      makerCancelAfterOpenSec: DEFAULT_PREOPEN_MAKER_CANCEL_AFTER_OPEN_SEC,
      spotCancelTenthsBp: Math.round(DEFAULT_PREOPEN_SPOT_CANCEL_BP * 10),
      postCancelSilent: true,
      maxNotionalCents: Math.round(DEFAULT_PREOPEN_MAX_NOTIONAL_USD * 100),
      minMarketProb: Math.round(DEFAULT_PREOPEN_MIN_MARKET_PROB * 10000),
      maxDivergence: Math.round(DEFAULT_PREOPEN_MAX_DIVERGENCE * 10000),
      fallbackMinNetEv: DEFAULT_PREOPEN_FALLBACK_MIN_EV_UNITS,
      fallbackHybrid: false,
      streakSource: DEFAULT_PREOPEN_STREAK_SOURCE,
      execStreakDecaySlots: DEFAULT_EXEC_STREAK_DECAY_SLOTS,
    };
  }
  if (preset === "early20s") {
    return {
      enabled: true,
      preset: "early20s",
      leadSec: DEFAULT_EARLY20S_LEAD_SEC,
      fokCap: Math.round(DEFAULT_PREOPEN_FOK_CAP * 10000),
      fokSweepCap: Math.round(DEFAULT_PREOPEN_FOK_SWEEP_CAP * 10000),
      minFokEdge: Math.round(DEFAULT_PREOPEN_MIN_FOK_EDGE * 10000),
      earlyMinFokEdge: DEFAULT_EARLY20S_MIN_FOK_EDGE_UNITS,
      enableMaker: true,
      makerOffset: Math.round(DEFAULT_PREOPEN_MAKER_OFFSET * 10000),
      makerCancelAfterOpenSec: DEFAULT_PREOPEN_MAKER_CANCEL_AFTER_OPEN_SEC,
      spotCancelTenthsBp: Math.round(DEFAULT_PREOPEN_SPOT_CANCEL_BP * 10),
      postCancelSilent: true,
      maxNotionalCents: Math.round(DEFAULT_PREOPEN_MAX_NOTIONAL_USD * 100),
      minMarketProb: Math.round(DEFAULT_PREOPEN_MIN_MARKET_PROB * 10000),
      maxDivergence: Math.round(DEFAULT_PREOPEN_MAX_DIVERGENCE * 10000),
      fallbackMinNetEv: DEFAULT_PREOPEN_FALLBACK_MIN_EV_UNITS,
      fallbackHybrid: false,
      streakSource: DEFAULT_PREOPEN_STREAK_SOURCE,
      execStreakDecaySlots: DEFAULT_EXEC_STREAK_DECAY_SLOTS,
    };
  }
  return {
    enabled: true,
    preset: "route3b",
    leadSec: DEFAULT_PREOPEN_LEAD_SEC,
    fokCap: Math.round(DEFAULT_PREOPEN_FOK_CAP * 10000),
    fokSweepCap: Math.round(DEFAULT_PREOPEN_FOK_SWEEP_CAP * 10000),
    minFokEdge: Math.round(DEFAULT_PREOPEN_MIN_FOK_EDGE * 10000),
    enableMaker: true,
    makerOffset: Math.round(DEFAULT_PREOPEN_MAKER_OFFSET * 10000),
    makerCancelAfterOpenSec: DEFAULT_PREOPEN_MAKER_CANCEL_AFTER_OPEN_SEC,
    spotCancelTenthsBp: Math.round(DEFAULT_PREOPEN_SPOT_CANCEL_BP * 10),
    postCancelSilent: true,
    maxNotionalCents: Math.round(DEFAULT_PREOPEN_MAX_NOTIONAL_USD * 100),
    minMarketProb: Math.round(DEFAULT_PREOPEN_MIN_MARKET_PROB * 10000),
    maxDivergence: Math.round(DEFAULT_PREOPEN_MAX_DIVERGENCE * 10000),
    fallbackMinNetEv: DEFAULT_PREOPEN_FALLBACK_MIN_EV_UNITS,
    fallbackHybrid: false,
    streakSource: DEFAULT_PREOPEN_STREAK_SOURCE,
    execStreakDecaySlots: DEFAULT_EXEC_STREAK_DECAY_SLOTS,
  };
}

export function validPreOpenPlan(value: unknown): value is PreOpenPlan {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  const intIn = (v: unknown, lo: number, hi: number): v is number =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= lo && v <= hi;
  if (
    p.earlyMinFokEdge !== undefined &&
    !intIn(p.earlyMinFokEdge, MIN_NET_EV, MAX_MIN_NET_EV)
  )
    return false;
  if (p.postCancelSilent !== undefined && typeof p.postCancelSilent !== "boolean")
    return false;
  if (
    p.fallbackMinNetEv !== undefined &&
    !intIn(p.fallbackMinNetEv, MIN_NET_EV, MAX_MIN_NET_EV)
  )
    return false;
  if (p.fallbackHybrid !== undefined && typeof p.fallbackHybrid !== "boolean")
    return false;
  if (
    p.streakSource !== undefined &&
    p.streakSource !== "exec" &&
    p.streakSource !== "spot" &&
    p.streakSource !== "dual"
  )
    return false;
  if (
    p.execStreakDecaySlots !== undefined &&
    !intIn(p.execStreakDecaySlots, 0, 144)
  )
    return false;
  return (
    typeof p.enabled === "boolean" &&
    (p.preset === "route3b" ||
      p.preset === "route1a" ||
      p.preset === "early20s") &&
    intIn(p.leadSec, 1, MAX_PREOPEN_LEAD_SEC) &&
    intIn(p.fokCap, 5000, 9000) &&
    intIn(p.fokSweepCap, p.fokCap as number, 9500) &&
    intIn(p.minFokEdge, MIN_NET_EV, MAX_MIN_NET_EV) &&
    typeof p.enableMaker === "boolean" &&
    (p.preset !== "route1a" || !p.enableMaker) &&
    intIn(p.makerOffset, 100, 1000) &&
    intIn(p.makerCancelAfterOpenSec, 15, 60) &&
    intIn(p.spotCancelTenthsBp, 0, 200) &&
    intIn(p.maxNotionalCents, 1000, 20000) &&
    intIn(p.minMarketProb, 5000, 9000) &&
    intIn(p.maxDivergence, 200, 3000)
  );
}

export function normalizePreOpenPlan(p: PreOpenPlan): PreOpenPlan {
  return {
    enabled: p.enabled,
    preset: p.preset,
    leadSec: p.leadSec,
    fokCap: p.fokCap,
    fokSweepCap: p.fokSweepCap,
    minFokEdge: p.minFokEdge,
    ...(p.earlyMinFokEdge !== undefined
      ? { earlyMinFokEdge: p.earlyMinFokEdge }
      : {}),
    enableMaker: p.enableMaker,
    makerOffset: p.makerOffset,
    makerCancelAfterOpenSec: p.makerCancelAfterOpenSec,
    spotCancelTenthsBp: p.spotCancelTenthsBp,
    ...(p.postCancelSilent !== undefined
      ? { postCancelSilent: p.postCancelSilent }
      : {}),
    maxNotionalCents: p.maxNotionalCents,
    minMarketProb: p.minMarketProb,
    maxDivergence: p.maxDivergence,
    ...(p.fallbackMinNetEv !== undefined
      ? { fallbackMinNetEv: p.fallbackMinNetEv }
      : {}),
    ...(p.fallbackHybrid !== undefined
      ? { fallbackHybrid: p.fallbackHybrid }
      : {}),
    ...(p.streakSource !== undefined ? { streakSource: p.streakSource } : {}),
    ...(p.execStreakDecaySlots !== undefined
      ? { execStreakDecaySlots: p.execStreakDecaySlots }
      : {}),
  };
}

export function resolvePreOpenPlan(p: PreOpenPlan): Required<PreOpenPlan> {
  return {
    ...p,
    earlyMinFokEdge:
      p.earlyMinFokEdge ??
      (p.preset === "early20s"
        ? DEFAULT_EARLY20S_MIN_FOK_EDGE_UNITS
        : p.minFokEdge),
    postCancelSilent: p.postCancelSilent ?? true,
    fallbackMinNetEv:
      p.fallbackMinNetEv ?? DEFAULT_PREOPEN_FALLBACK_MIN_EV_UNITS,
    fallbackHybrid: p.fallbackHybrid ?? false,
    streakSource: p.streakSource ?? DEFAULT_PREOPEN_STREAK_SOURCE,
    execStreakDecaySlots:
      p.execStreakDecaySlots ?? DEFAULT_EXEC_STREAK_DECAY_SLOTS,
  };
}

export function samePreOpenPlan(a: PreOpenPlan, b: PreOpenPlan): boolean {
  const ra = resolvePreOpenPlan(a);
  const rb = resolvePreOpenPlan(b);
  return (
    ra.enabled === rb.enabled &&
    ra.preset === rb.preset &&
    ra.leadSec === rb.leadSec &&
    ra.fokCap === rb.fokCap &&
    ra.fokSweepCap === rb.fokSweepCap &&
    ra.minFokEdge === rb.minFokEdge &&
    ra.earlyMinFokEdge === rb.earlyMinFokEdge &&
    ra.enableMaker === rb.enableMaker &&
    ra.makerOffset === rb.makerOffset &&
    ra.makerCancelAfterOpenSec === rb.makerCancelAfterOpenSec &&
    ra.spotCancelTenthsBp === rb.spotCancelTenthsBp &&
    ra.postCancelSilent === rb.postCancelSilent &&
    ra.maxNotionalCents === rb.maxNotionalCents &&
    ra.minMarketProb === rb.minMarketProb &&
    ra.maxDivergence === rb.maxDivergence &&
    ra.fallbackMinNetEv === rb.fallbackMinNetEv &&
    ra.fallbackHybrid === rb.fallbackHybrid &&
    ra.streakSource === rb.streakSource &&
    ra.execStreakDecaySlots === rb.execStreakDecaySlots
  );
}

/**
 * V2.4_ExecGuard: Resolve effective post-open fallback EV gate.
 * When `preOpen.enabled` is active and `evGate` is enabled (or default), tightens
 * post-open fallback FOK threshold to `preOpen.fallbackMinNetEv` (default 0c = V2.2-T1).
 */
export function effectiveFallbackEvGate(plan: {
  evGate?: EvGate;
  preOpen?: PreOpenPlan;
}): EvGate | undefined {
  if (!plan.preOpen?.enabled) return plan.evGate;
  const base = resolveEvGate(plan.evGate);
  if (!base.enabled) return base;
  const pre = resolvePreOpenPlan(plan.preOpen);
  return {
    ...base,
    minNetEv: Math.max(base.minNetEv, pre.fallbackMinNetEv),
  };
}

/**
 * V2.4_ExecGuard: Resolve whether post-open fallback may post passive 45s fb_gtd orders.
 * Disabled by default behind `preOpen` (eliminates toxic leftover-round GTD Maker drag).
 */
export function effectiveFallbackHybrid(plan: {
  hybrid?: true;
  preOpen?: PreOpenPlan;
}): boolean {
  if (!plan.hybrid) return false;
  if (plan.preOpen?.enabled) {
    return resolvePreOpenPlan(plan.preOpen).fallbackHybrid;
  }
  return true;
}

// Store caps as integer USD cents. The limit is in ten-thousandths of one dollar.
export type Limits = { cost: number; daily: number; limit: number };
export type Sequence = {
  step: number;
  status: "ready" | "settling" | "locked";
  // An assumption belongs to strategy sizing only, never the exchange receipt.
  assumed?: boolean;
  canReconcile?: boolean;
  cycled?: boolean;
  revision: string;
  t?: number;
  side?: Direction;
  winner?: Direction;
};
export type OrderIntent = Limits & {
  gtd?: true;
  hybrid?: true;
  preOpen?: true;
  preOpenPlan?: PreOpenPlan;
  postOnly?: true;
  gtdUntil?: number;
  late?: LateEntry;
  evGate?: EvGate;
  account?: string;
  step?: number;
  revision?: string;
  stakes?: number[];
  shareSteps?: number[]; // Hundredths of a share, only on automated GTD.
  cycleAfterEight?: true;
  t: number;
  venue: ReviewVenue;
  mode: Mode;
  side: Direction;
  automated: boolean;
  requireAI: boolean;
  conditionId: string;
  assetId: string;
  price: number;
  amount: number;
  shares: number;
  version: LiveMarket["version"];
  negRisk: boolean;
};
export type OrderRow = Pick<
  OrderIntent,
  "t" | "venue" | "mode" | "side" | "price" | "shares" | "cost"
> & {
  id: string;
  resting?: import("./gtd").Resting;
  step?: number;
  assumed?: boolean;
  winner?: Direction | null;
  status:
    "reserved" | "aborted" | "unknown" | "matched" | "submitted" | "rejected";
  orderId: string | null;
};
export function isUncertainReceipt(status: OrderRow["status"]) {
  return (
    status === "unknown" || status === "submitted" || status === "reserved"
  );
}
export function assumesFill(
  status: OrderRow["status"],
  t: number,
  now: number,
) {
  // A reservation may still be in flight until its finish window closes.
  return (
    isUncertainReceipt(status) && (status !== "reserved" || now >= t + 300)
  );
}
export type Ledger = { rows: OrderRow[]; today: number; sequence?: Sequence };
export function cents(s: string) {
  const match = /^(0|[1-9]\d{0,6})(?:\.(\d{1,2}))?$/.exec(s.trim());
  return match
    ? Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"))
    : 0;
}
export function badLimits({ cost, daily, limit }: Limits) {
  if (
    ![cost, daily, limit].every(Number.isSafeInteger) ||
    cost <= 0 ||
    daily <= 0 ||
    cost > 1000000000 ||
    daily > 1000000000
  )
    return "请填写单笔和每日上限，最多两位小数";
  if (cost > daily) return "每日上限不能低于单笔上限";
  if (limit <= 0 || limit >= 10000)
    return "每份最高买价须大于 0 且低于 100 美分";
  return "";
}
const validStake = (n: unknown): n is number =>
  typeof n === "number" &&
  Number.isSafeInteger(n) &&
  n >= 100 &&
  n <= 1_000_000_000;

export function badStakes(stakes: unknown, daily: number): string {
  if (!Number.isSafeInteger(daily) || daily < 100 || daily > 1_000_000_000)
    return "请设置有效的每日上限";
  if (!Array.isArray(stakes) || stakes.length !== 8)
    return "请填写全部八档本金";
  // A sparse array must not bypass validation by skipping unset indexes.
  for (const n of stakes) {
    if (!validStake(n)) return "每档本金至少为 1 美元，最多两位小数";
    if (n > daily) return "每档本金均不得超过每日上限";
  }
  return "";
}

type Sizing = Pick<
  import("./background").LocalPlan,
  "stakes" | "shareSteps" | "gtd" | "limit"
>;

// Hundredths of a share × 1/10000 USD gives exact microdollars. Reserve
// against the configured cap even when the market rounds the price down.
const sharePrincipal = (units: number, limit: number) =>
  Math.ceil((units * limit) / 10000);
const validShareUnits = (units: number) =>
  Number.isSafeInteger(units) && units > 0 && units <= 1_000_000_000;

export function badSizing(plan: Sizing, max: number): string {
  const { stakes, shareSteps, gtd, limit } = plan;
  if (shareSteps === undefined) return badStakes(stakes, max);
  if (gtd !== true || !Array.isArray(stakes) || stakes.length !== 0)
    return "固定份额仅适用于限价挂单，不能同时指定本金";
  if (!Array.isArray(shareSteps) || shareSteps.length !== 8)
    return "请填写全部八档份额";
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit >= 10000)
    return "每份最高买价须大于 0 且低于 100 美分";
  if (!Number.isSafeInteger(max) || max < 100 || max > 1_000_000_000)
    return "请设置有效的美元预算上限";
  for (const units of shareSteps) {
    if (!validShareUnits(units)) return "每档份数须大于 0，最多两位小数";
    if (units * limit < 1_000_000)
      return "每档份额按最高买价计算须至少为 1 美元";
    if (sharePrincipal(units, limit) > max)
      return "每档份额按最高买价计算均不得超过预算上限";
  }
  return "";
}

// For a validated ladder. Step numbers are one-based throughout the ledger.
export function principalFor(plan: Sizing, step: number): number {
  return plan.shareSteps === undefined
    ? plan.stakes[step - 1]
    : sharePrincipal(plan.shareSteps[step - 1], plan.limit);
}

// The first argument is the validated plan owned by the background service.
export function confirmsShareSteps(
  approved: number[] | undefined,
  input: unknown,
) {
  return approved === undefined
    ? input === undefined
    : Array.isArray(input) &&
        input.length === approved.length &&
        approved.every((n, i) => n === input[i]);
}

function feeRate(m: LiveMarket) {
  const f = m.fee;
  return f &&
    f.exponent === 1 &&
    Number.isFinite(f.rate) &&
    f.rate >= 0 &&
    f.rate <= 1
    ? f.rate
    : null;
}

// For exponent 1 the taker fee is bounded by principal × rate.
// Reserve a full cent for rounding without shrinking the selected principal.
export function autoCost(principalCents: number, m: LiveMarket): number {
  if (!validStake(principalCents)) throw Error("自动本金无效");
  const rate = feeRate(m);
  if (rate === null) throw Error("未能核验当前场次费率，暂停下单");
  return principalCents + Math.ceil(principalCents * rate) + 1;
}

export function signalError(
  r: Round | undefined | null,
  mode: Mode,
  now: number,
  requireAI: boolean,
  until: number = openingEnd,
) {
  const elapsed = now - slot(now);
  if (elapsed < 2) return "等待新场次的正式开局";
  if (
    requireAI ||
    !Number.isInteger(until) ||
    until < openingEnd ||
    until > latestEntryEnd
  )
    until = openingEnd;
  if (elapsed >= until) return "已过开局前 " + until + " 秒，等待下一场";
  if (!r || r.t !== slot(now) || r.source !== "live")
    return "缺少实时开局，补录和预参考不会触发交易";
  if (!r.picks[mode]?.side) return "策略观望，本场不下单";
  if (!requireAI) return "";
  if (r.ai && r.ai.status !== "support")
    return r.ai.status === "pending"
      ? "等待 Gemini 复核"
      : "Gemini 未通过，本场跳过";
  if (r.ai?.status !== "support") return "等待同一来源的 Gemini 复核通过";
  return "";
}
export function validateBook(
  m: LiveMarket | undefined,
  now: number,
  targetT?: number,
) {
  const expectedT =
    targetT !== undefined &&
    Number.isSafeInteger(targetT) &&
    targetT % 300 === 0 &&
    ((targetT === slot(now) + 300 &&
      targetT - now >= 0 &&
      targetT - now <= MAX_PREOPEN_LEAD_SEC + 3) ||
      targetT === slot(now))
      ? targetT
      : slot(now);
  if (
    !m ||
    !Number.isFinite(now) ||
    m.t !== expectedT ||
    m.closesAt !== m.t + 300 ||
    m.slug !== "btc-updown-5m-" + m.t
  )
    return "等待当前场次的 Polymarket 盘口";
  if (
    ![m.now, m.up.timestamp, m.down.timestamp].every(
      (n) => Number.isFinite(n) && now - n <= 5 && n <= now + 2,
    )
  )
    return "盘口超过 5 秒或时钟不同步，暂停下单";
  if (feeRate(m) === null) return "未能核验当前场次费率，暂停下单";
  return "";
}
// A price or depth change is safe to retry before the first claim.
// Never confuse it with an invalid market identity or intent.
export class OrderCondition extends Error {}

const fmtCents = (dollars: number) =>
  (Math.round(dollars * 10000) / 100).toFixed(2) + "¢";
const fmtSignedCents = (dollars: number) =>
  (dollars >= 0 ? "+" : "") + fmtCents(dollars);

function hasCalibration(
  round: Opening | Round | null | undefined,
): round is Opening & { prob: number } {
  return (
    !!round &&
    typeof round.prob === "number" &&
    Number.isFinite(round.prob) &&
    round.prob > 0 &&
    round.prob < 1
  );
}

export type EvGateCheck = {
  evaluation: OrderbookEvaluation | null;
  reason: string;
  retryable: boolean;
};

/**
 * Evaluate post-fee net EV and sweep depth against the frozen opening.
 * Only legacy openings without a calibrated probability can omit the gate.
 */
export function evGateError(
  round: Opening | Round | null | undefined,
  mode: Mode,
  book: LiveMarket,
  now: number,
  stakeUsd: number,
  limit: number,
  options: { evGate?: EvGate; gtd?: boolean } = {},
): EvGateCheck {
  const gate = resolveEvGate(options.evGate, round?.version);
  const isV2 =
    round?.version === "2.0.0" ||
    round?.version === "2.1.0" ||
    round?.version === "2.2.0" ||
    round?.version === "2.3.0" ||
    round?.version === "2.4.0" ||
    round?.prob !== undefined;
  if (!hasCalibration(round)) {
    if (options.evGate?.enabled === true || isV2) {
      return {
        evaluation: null,
        reason: "当前信号缺少校准胜率，无法通过 EV-Gate 核验",
        retryable: false,
      };
    }
    return { evaluation: null, reason: "", retryable: false };
  }
  const issue = validateBook(book, now);
  if (issue) return { evaluation: null, reason: issue, retryable: false };
  if (!gate.enabled) return { evaluation: null, reason: "", retryable: false };
  const step = Math.round(Number(book.tick) * 10000);
  const roundedLimit = step > 0 ? Math.floor(limit / step) * step : limit;
  const maxBuyPrice = roundedLimit / 10000;
  const minEdge = gate.minNetEv / 10000;
  const minMarketProb = gate.minMarketProb / 10000;
  const maxModelDivergence = gate.maxDivergence / 10000;
  const bayesianMktWeight = gate.bayesianMktWeight / 10000;
  const market = { ...book, now };
  const evaluation = options.gtd
    ? evaluateGtdLimit(round, mode, market, maxBuyPrice, {
        stakeUsd,
        minEdge,
        maxBookAgeSec: 5,
        minMarketProb,
        maxModelDivergence,
        bayesianMktWeight,
      })
    : evaluateOrderbook(round, mode, market, {
        stakeUsd,
        minEdge,
        maxBuyPrice,
        maxBookAgeSec: 5,
        minMarketProb,
        maxModelDivergence,
        bayesianMktWeight,
      });
  if (evaluation.allowed) {
    return { evaluation, reason: "", retryable: false };
  }
  switch (evaluation.reason) {
    case "market_disagrees": {
      const mktText =
        evaluation.marketMid !== null
          ? (evaluation.marketMid * 100).toFixed(1) + "%"
          : "—";
      const minText = (minMarketProb * 100).toFixed(1) + "%";
      return {
        evaluation,
        reason:
          "实时盘口隐含概率 " +
          mktText +
          " 低于逆向选择下限 " +
          minText +
          "（盘口已反向，EV-Gate 拦截）",
        retryable: true,
      };
    }
    case "toxic_divergence": {
      const divText =
        evaluation.modelDivergence !== null
          ? fmtSignedCents(evaluation.modelDivergence)
          : "—";
      return {
        evaluation,
        reason:
          "模型胜率与盘口偏离 " +
          divText +
          " 超过逆向选择上限 " +
          fmtCents(maxModelDivergence) +
          "（防过期毒单，EV-Gate 拦截）",
        retryable: true,
      };
    }
    case "insufficient_ev": {
      const evText =
        evaluation.netEdgeTaker !== null
          ? fmtSignedCents(evaluation.netEdgeTaker)
          : "—";
      const probText = (evaluation.prob * 100).toFixed(1) + "%";
      const priceText =
        evaluation.vwapAsk !== null ? fmtCents(evaluation.vwapAsk) : "—";
      const capText =
        evaluation.recommendedMaxTakerPrice !== null
          ? "，建议≤" + fmtCents(evaluation.recommendedMaxTakerPrice)
          : "";
      return {
        evaluation,
        reason:
          "扣费净期望 " +
          evText +
          " 低于 EV-Gate 门槛 " +
          fmtCents(minEdge) +
          "（胜率 " +
          probText +
          "，均价 " +
          priceText +
          capText +
          "）",
        retryable: true,
      };
    }
    case "insufficient_depth":
      return {
        evaluation,
        reason: "限价内卖盘深度不足以覆盖本笔金额（EV-Gate）",
        retryable: true,
      };
    case "price_above_max":
      return {
        evaluation,
        reason: "最低卖价高于最高买价上限（EV-Gate）",
        retryable: true,
      };
    case "empty_book":
      return {
        evaluation,
        reason: "当前卖盘为空（EV-Gate）",
        retryable: true,
      };
    case "stale_book":
      return {
        evaluation,
        reason: "盘口超过 5 秒或时钟不同步，暂停下单（EV-Gate）",
        retryable: false,
      };
    case "below_min_size":
      return {
        evaluation,
        reason: "按卖盘均价折算不足市场最低份数（EV-Gate）",
        retryable: false,
      };
    case "unknown_fee":
      return {
        evaluation,
        reason: "未能核验当前场次费率，暂停下单（EV-Gate）",
        retryable: false,
      };
    case "market_mismatch":
      return {
        evaluation,
        reason: "盘口场次与信号不一致，暂停下单（EV-Gate）",
        retryable: false,
      };
    default:
      return {
        evaluation,
        reason: "EV-Gate 核验未通过（" + evaluation.reason + "）",
        retryable: false,
      };
  }
}

export function checkEvGate(
  round: Opening | Round | null | undefined,
  mode: Mode,
  book: LiveMarket,
  now: number,
  stakeUsd: number,
  limit: number,
  options: { evGate?: EvGate; gtd?: boolean } = {},
): OrderbookEvaluation | null {
  const checked = evGateError(round, mode, book, now, stakeUsd, limit, options);
  if (checked.reason) {
    if (checked.retryable) throw new OrderCondition(checked.reason);
    throw Error(checked.reason);
  }
  return checked.evaluation;
}

export type LiveRouteCheck = {
  decision: OrderRouteDecision | null;
  reason: string;
  retryable: boolean;
};

/**
 * Evaluate Pulse5 v2.2.0 Hybrid FOK / GTD Maker Router for a live opening slot.
 * Selects FOK when Bayes45 posterior clears ask VWAP + taker fee, falls back to
 * non-marketable short-TTL (45s) 0%-fee GTD Maker when FOK is fee/price blocked
 * (and prior < 2), or blocks both channels on toxic market disagreement / divergence.
 */
export function routeLiveOrder(
  round: Opening | Round | null | undefined,
  mode: Mode,
  book: LiveMarket,
  now: number,
  stakeUsd: number,
  limit: number,
  options: { evGate?: EvGate; routerMode?: "fok" | "gtd" | "hybrid" } = {},
): LiveRouteCheck {
  const issue = validateBook(book, now);
  if (issue) return { decision: null, reason: issue, retryable: false };
  const gate = resolveEvGate(options.evGate);
  if (!hasCalibration(round)) {
    return {
      decision: null,
      reason: "当前信号缺少校准胜率，无法执行混合路由核验",
      retryable: false,
    };
  }
  const step = Math.round(Number(book.tick) * 10000);
  const roundedLimit = step > 0 ? Math.floor(limit / step) * step : limit;
  const maxBuyPrice = roundedLimit / 10000;
  const minEdgeFok = gate.enabled ? gate.minNetEv / 10000 : -1;
  const minEdgeMaker = gate.enabled ? gate.minMakerEv / 10000 : -1;
  const minMarketProb = gate.enabled ? gate.minMarketProb / 10000 : 0;
  const maxModelDivergence = gate.enabled ? gate.maxDivergence / 10000 : 1;
  const bayesianMktWeight = gate.bayesianMktWeight / 10000;
  const makerOffset = gate.makerOffset / 10000;
  const makerTtlSec = gate.makerTtlSec;

  const decision = routeOrder(
    round,
    mode,
    { ...book, now },
    {
      routerMode: options.routerMode ?? "hybrid",
      stakeUsd,
      maxBuyPrice,
      maxBookAgeSec: 5,
      minEdgeFok,
      minEdgeMaker,
      makerOffset,
      makerTtlSec,
      makerAdverseHaircut: DEFAULT_MAKER_ADVERSE_HAIRCUT,
      noMakerAfterLosses: DEFAULT_NO_MAKER_AFTER_LOSSES,
      minMarketProb,
      maxModelDivergence,
      bayesianMktWeight,
    },
  );

  if (decision.route !== "skip") {
    return { decision, reason: "", retryable: false };
  }
  switch (decision.reason) {
    case "market_disagrees": {
      const mktText =
        decision.marketMid !== null
          ? (decision.marketMid * 100).toFixed(1) + "%"
          : "—";
      const minText = (minMarketProb * 100).toFixed(1) + "%";
      return {
        decision,
        reason:
          "实时盘口隐含概率 " +
          mktText +
          " 低于逆向选择下限 " +
          minText +
          "（盘口已反向，混合路由拦截）",
        retryable: true,
      };
    }
    case "toxic_divergence": {
      const divText =
        decision.modelDivergence !== null
          ? fmtSignedCents(decision.modelDivergence)
          : "—";
      return {
        decision,
        reason:
          "模型胜率与盘口偏离 " +
          divText +
          " 超过上限 " +
          fmtCents(maxModelDivergence) +
          "（防过期毒单，混合路由拦截）",
        retryable: true,
      };
    }
    case "streak_no_maker":
      return {
        decision,
        reason: "FOK 净期望不足且处于连错保护期（禁止被动挂单接飞刀）",
        retryable: true,
      };
    case "insufficient_ev":
    case "maker_limit_out_of_range":
    case "price_above_max":
    case "insufficient_depth":
    case "empty_book":
      return {
        decision,
        reason:
          "FOK 与被动 GTD Maker 双通道均未达标（" + decision.reason + "）",
        retryable: true,
      };
    case "stale_book":
      return {
        decision,
        reason: "盘口超过 5 秒或时钟不同步，暂停下单（混合路由）",
        retryable: false,
      };
    case "unknown_fee":
      return {
        decision,
        reason: "未能核验当前场次费率，暂停下单（混合路由）",
        retryable: false,
      };
    default:
      return {
        decision,
        reason: "混合路由核验未通过（" + decision.reason + "）",
        retryable: false,
      };
  }
}
// Recheck the original order at each dispatch guard. A better price computed
// for a different Maker order must never authorize the already signed price.
export function checkOrderEv(
  round: Opening | Round | null | undefined,
  order: OrderIntent,
  book: LiveMarket,
  now: number,
  evGateOverride?: EvGate,
): void {
  const { mode, amount, limit, gtd, hybrid } = order;
  const evGate = evGateOverride ?? order.evGate;
  if (
    round &&
    (round.t !== order.t || round.picks[mode]?.side !== order.side)
  ) {
    throw Error("场次或信号方向已变化，停止提交");
  }
  if (hybrid && !hasCalibration(round))
    throw Error("混合路由缺少校准胜率，停止提交");
  if (!hybrid || !gtd) {
    checkEvGate(round, mode, book, now, amount, limit, {
      evGate: hybrid ? resolveEvGate(evGate) : evGate,
      gtd,
    });
    return;
  }
  if (!validMakerDeadline(order.gtdUntil, order.t, now, evGate))
    throw Error("混合路由挂单已到撤单时间或有效期无效");
  if ((round?.picks[mode]?.prior ?? 0) >= DEFAULT_NO_MAKER_AFTER_LOSSES)
    throw new OrderCondition("连错保护期间不能提交被动挂单");
  const { decision, reason, retryable } = routeLiveOrder(
    round,
    mode,
    book,
    now,
    amount,
    limit,
    {
      evGate,
      routerMode: "gtd",
    },
  );
  if (reason || decision?.route !== "gtd") {
    if (retryable) throw new OrderCondition(reason);
    throw Error(reason || "混合路由被动挂单复查未通过");
  }
  const ask = (order.side === 1 ? book.up : book.down).asks[0]?.price;
  if (!(ask > order.price))
    throw new OrderCondition(
      "盘口最低卖价已触及或低于被动限价，暂停挂单以防跨盘吃单",
    );
  if (
    decision.recommendedLimitPrice === null ||
    !(
      order.price <= decision.recommendedLimitPrice &&
      order.price <= limit / 10000
    )
  )
    throw new OrderCondition("原挂单价格已高于最新被动限价，暂停挂单");
}

export type PreOpenLiveRouteCheck = {
  decision: PreOpenRouteDecision | null;
  reason: string;
  retryable: boolean;
};

/**
 * Evaluate Pulse5 v2.4.0 Pre-Open Hybrid Router (Route-3b / Route-1a / early20s)
 * against live pre-open orderbook depth with shallow-book notional cap and dual toxic guards.
 */
export function routePreOpenLiveOrder(
  preSignal: PreOpenSignal | null,
  book: LiveMarket,
  now: number,
  stakeUsd: number,
  limit: number,
  plan: PreOpenPlan,
): PreOpenLiveRouteCheck {
  if (!plan.enabled || !validPreOpenPlan(plan)) {
    return {
      decision: null,
      reason: "盘前混合路由未启用或参数无效",
      retryable: false,
    };
  }
  const step = Math.round(Number(book.tick) * 10000);
  const roundedLimit = step > 0 ? Math.floor(limit / step) * step : limit;
  const maxBuyPrice = roundedLimit / 10000;
  const resolved = resolvePreOpenPlan(plan);
  const decision = routePreOpenOrder(
    preSignal,
    { ...book, now },
    {
      preset: resolved.preset,
      stakeUsd,
      maxNotionalUsd: resolved.maxNotionalCents / 100,
      maxBuyPrice,
      fokCap: resolved.fokCap / 10000,
      fokSweepCap: resolved.fokSweepCap / 10000,
      minFokEdge:
        resolved.preset === "route1a" ? null : resolved.minFokEdge / 10000,
      earlyMinFokEdge:
        resolved.preset === "route1a" ? null : resolved.earlyMinFokEdge / 10000,
      enableMaker: resolved.enableMaker,
      makerOffset: resolved.makerOffset / 10000,
      makerFloor: DEFAULT_PREOPEN_MAKER_FLOOR,
      makerCap: Math.min(maxBuyPrice, DEFAULT_PREOPEN_MAKER_CAP),
      makerCancelAfterOpenSec: resolved.makerCancelAfterOpenSec,
      spotCancelBp: resolved.spotCancelTenthsBp / 10,
      minMarketProb: resolved.minMarketProb / 10000,
      maxModelDivergence: resolved.maxDivergence / 10000,
      bayesianMktWeight: DEFAULT_BAYESIAN_MKT_WEIGHT,
      maxBookAgeSec: 5,
    },
  );
  if (decision.route !== "skip") {
    return { decision, reason: "", retryable: false };
  }
  switch (decision.reason) {
    case "notional_above_preopen_cap":
      return {
        decision,
        reason:
          "本档金额超过盘前浅深度上限（$" +
          (plan.maxNotionalCents / 100).toFixed(0) +
          "），盘前跳过并回落常规开局",
        retryable: false,
      };
    case "market_disagrees":
      return {
        decision,
        reason: "盘前实时盘口隐含概率低于逆向选择下限，盘前拦截",
        retryable: true,
      };
    case "toxic_divergence":
      return {
        decision,
        reason: "盘前模型与盘口偏离超限，防毒单拦截",
        retryable: true,
      };
    case "streak_no_maker":
      return {
        decision,
        reason: "盘前处于连错保护期，禁止被动挂单接飞刀",
        retryable: false,
      };
    case "insufficient_depth":
      return {
        decision,
        reason: "盘前卖盘深度不足，跳过盘前 FOK 并回落常规开局",
        retryable: true,
      };
    default:
      return {
        decision,
        reason: "盘前路由未达标（" + decision.reason + "），等待常规开局回落",
        retryable: false,
      };
  }
}
export function gtdSize(
  m: LiveMarket,
  limit: number,
  principalCents: number,
  shareUnits?: number,
) {
  const tick = Math.round(Number(m.tick) * 10000);
  if (
    !validStake(principalCents) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit >= 10000 ||
    ![1, 10, 100, 1000].includes(tick) ||
    limit < tick
  )
    throw Error("请检查本金、限价和最小报价单位");
  const cap = Math.floor(limit / tick) * tick;
  if (shareUnits !== undefined) {
    if (
      !validShareUnits(shareUnits) ||
      sharePrincipal(shareUnits, limit) !== principalCents
    )
      throw Error("固定份额与预留本金不一致");
    if (shareUnits * cap < 1_000_000)
      throw Error("本档份额按实际挂单价计算不足 1 美元");
  }
  // Only dollar sizing converts a budget back into shares.
  const shares =
    (shareUnits ?? Math.floor((principalCents * 10000) / cap)) / 100;
  if (!Number.isFinite(m.minSize) || m.minSize <= 0 || shares < m.minSize)
    throw Error(
      shareUnits === undefined
        ? "本档本金按限价折算后不足市场最低挂单份数"
        : "本档份额不足市场最低挂单份数",
    );
  return { price: cap / 10000, shares };
}
export function planOrder(
  m: LiveMarket,
  now: number,
  side: Direction,
  l: Limits & { late?: LateEntry; gtd?: true; preOpen?: true },
  principalCents?: number,
  shareUnits?: number,
) {
  const error =
    badLimits(l) || validateBook(m, now, l.preOpen ? m.t : undefined);
  if (error) throw Error(error);
  if (side !== 1 && side !== -1) throw Error("交易方向无效");
  if (
    l.preOpen &&
    (![now, m.now].every(
      (n) => n >= m.t - MAX_PREOPEN_LEAD_SEC - 2 && n < m.t,
    ) ||
      l.late !== undefined ||
      shareUnits !== undefined ||
      principalCents === undefined)
  )
    throw Error("盘前订单必须在开盘前的授权窗口提交");
  if (shareUnits !== undefined && l.gtd !== true)
    throw Error("固定份额仅适用于限价挂单");
  if (principalCents !== undefined && autoCost(principalCents, m) !== l.cost)
    throw Error("本档本金或手续费已变化，请重新核对金额");
  const b = side === 1 ? m.up : m.down;
  const step = Math.round(Number(m.tick) * 10000);
  // Round the user limit down, never silently allow a higher price.
  const limit = Math.floor(l.limit / step) * step;
  if (!limit || limit >= 10000) throw Error("最高买价低于本场最小报价单位");
  const price = limit / 10000;
  if (l.gtd !== undefined) {
    const earliest = l.preOpen ? m.t - (MAX_PREOPEN_LEAD_SEC + 2) : m.t + 2;
    if (
      l.gtd !== true ||
      l.late !== undefined ||
      principalCents === undefined ||
      ![now, m.now].every((n) => n >= earliest && n < m.t + openingEnd)
    )
      throw Error(
        l.preOpen
          ? "盘前限价挂单须在开盘前提交"
          : "限价挂单须在开局第 2 秒起至第 55 秒前提交",
      );
    const { shares } = gtdSize(m, l.limit, principalCents, shareUnits);
    return {
      price,
      shares,
      amount:
        shareUnits === undefined
          ? principalCents / 100
          : (shareUnits * limit) / 1_000_000,
      assetId: b.assetId,
      conditionId: m.conditionId,
      version: m.version,
      negRisk: m.negRisk,
      estimate: shares,
    };
  }
  if (!b.asks.length) throw new OrderCondition("当前卖盘为空");
  if (l.late !== undefined) {
    if (principalCents === undefined || !validLateEntry(l.late, l.limit))
      throw Error("延长时段设置无效");
    // A fast price move or a check spanning second 55 must be evaluated on
    // the selected side again, right through the final pre-dispatch guard.
    const elapsed = Math.max(now, m.now) - m.t;
    if (elapsed >= l.late.until) throw Error("已过延长下单时段");
    if (elapsed >= openingEnd && !(b.asks[0].price >= l.late.min / 10000))
      throw new OrderCondition(
        "最低卖价 " +
          Math.round(b.asks[0].price * 10000) / 100 +
          "¢ 低于延长时段下限 " +
          l.late.min / 100 +
          "¢",
      );
  }
  if (b.asks[0].price > price)
    throw new OrderCondition(
      "最低卖价 " +
        Math.round(b.asks[0].price * 10000) / 100 +
        "¢ 超过买价上限 " +
        limit / 100 +
        "¢",
    );
  // For exponent 1, taker fee <= notional * rate. Keep one extra cent for rounding.
  const amountCents =
    principalCents ?? Math.floor((l.cost - 1) / (1 + m.fee!.rate));
  const amount = amountCents / 100;
  const shares = Math.floor((amountCents * 100 * 1e6) / limit) / 1e6;
  if (amountCents < 100 || shares < m.minSize)
    throw Error("金额不足以覆盖最低成交额、最小份数和费用");
  let remaining = amount,
    estimate = 0;
  for (const level of b.asks) {
    if (level.price > price || remaining <= 1e-8) break;
    const spend = Math.min(remaining, level.price * level.size);
    estimate += spend / level.price;
    remaining -= spend;
  }
  if (remaining > 1e-8)
    throw new OrderCondition("限价内卖盘深度不足，跳过本次交易");
  return {
    price,
    shares,
    amount,
    assetId: b.assetId,
    conditionId: m.conditionId,
    version: m.version,
    negRisk: m.negRisk,
    estimate,
  };
}
export function checkIntent(i: OrderIntent, m: LiveMarket, now: number) {
  if (
    i.hybrid !== undefined &&
    (i.hybrid !== true ||
      !i.automated ||
      i.late !== undefined ||
      i.shareSteps !== undefined)
  )
    throw Error("混合路由仅适用于已确认的自动本金任务");
  if (
    i.preOpen !== undefined &&
    (i.preOpen !== true ||
      i.hybrid !== undefined ||
      !i.automated ||
      i.late !== undefined ||
      i.shareSteps !== undefined ||
      !i.preOpenPlan?.enabled ||
      !validPreOpenPlan(i.preOpenPlan))
  )
    throw Error("盘前混合路由仅适用于已确认的自动本金任务");
  if (i.preOpenPlan !== undefined && !i.preOpen)
    throw Error("盘前配置与下单方式不匹配");
  if (i.preOpen) {
    const plan = i.preOpenPlan!;
    if (
      badLimits(i) ||
      !(i.amount > 0 && i.amount <= plan.maxNotionalCents / 100)
    )
      throw Error("盘前限价或本档金额超限");
    if (
      i.gtd &&
      (!plan.enableMaker ||
        (plan.preset !== "route3b" && plan.preset !== "early20s") ||
        i.postOnly !== true ||
        !(
          i.price >= DEFAULT_PREOPEN_MAKER_FLOOR &&
          i.price <= DEFAULT_PREOPEN_MAKER_CAP
        ))
    )
      throw Error("盘前被动限价或只挂单保护无效");
  }
  if (
    i.postOnly !== undefined &&
    (i.postOnly !== true || i.gtd !== true || !i.preOpen)
  )
    throw Error("postOnly 仅适用于被动限价挂单");
  if (
    i.gtd !== undefined &&
    (i.gtd !== true || !i.automated || i.late !== undefined)
  )
    throw Error("限价挂单仅适用于已确认的后台任务");
  if (
    i.preOpen && i.gtd
      ? i.gtdUntil !== m.t + i.preOpenPlan!.makerCancelAfterOpenSec
      : i.hybrid && i.gtd
        ? !validMakerDeadline(i.gtdUntil, m.t, now, i.evGate)
        : i.gtdUntil !== undefined
  )
    throw Error("限价挂单有效期设置无效");
  if (
    i.late !== undefined &&
    (i.automated !== true || !validLateEntry(i.late, i.limit))
  )
    throw Error("延长时段仅适用于已确认的自动任务");
  if (i.evGate !== undefined && !validEvGate(i.evGate))
    throw Error("EV-Gate 净期望门槛设置无效");
  const until = i.preOpen ? 0 : (i.late?.until ?? openingEnd);
  const earliestOffset = i.preOpen
    ? -((i.preOpenPlan?.leadSec ?? MAX_PREOPEN_LEAD_SEC) + 2)
    : 2;
  if (
    i.t !== m.t ||
    (i.preOpen && now < i.t - i.preOpenPlan!.leadSec) ||
    [now, m.now].some(
      (clock) =>
        !Number.isFinite(clock) ||
        clock - i.t < earliestOffset ||
        clock - i.t >= until,
    )
  )
    throw Error("场次或交易时间窗口已变化");
  let principalCents: number | undefined;
  let shareUnits: number | undefined;
  if (i.automated === true) {
    const { account, revision, step, stakes } = i;
    const sizing = stakes && {
      stakes,
      limit: i.limit,
      gtd: i.gtd,
      shareSteps: i.shareSteps,
    };
    if (
      i.requireAI !== false ||
      (i.cycleAfterEight !== undefined && i.cycleAfterEight !== true) ||
      typeof account !== "string" ||
      !/^[0-9a-f]{64}$/.test(account) ||
      typeof revision !== "string" ||
      (revision !== "" &&
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
          revision,
        )) ||
      typeof step !== "number" ||
      !Number.isSafeInteger(step) ||
      step < 1 ||
      step > 8 ||
      !sizing ||
      badSizing(sizing, i.daily)
    )
      throw Error("自动交易账户、档位或下单设置无效");
    principalCents = principalFor(sizing, step);
    shareUnits = i.shareSteps?.[step - 1];
  } else if (
    i.automated !== false ||
    i.account !== undefined ||
    i.revision !== undefined ||
    i.step !== undefined ||
    i.cycleAfterEight !== undefined ||
    i.stakes !== undefined ||
    i.shareSteps !== undefined
  ) {
    throw Error("交易模式或档位参数不匹配");
  }
  const effectiveLimits =
    (i.hybrid || i.preOpen) && i.gtd
      ? { ...i, limit: Math.round(i.price * 10000) }
      : i.preOpen
        ? { ...i, limit: Math.min(i.limit, i.preOpenPlan!.fokSweepCap) }
        : i;
  if (
    (i.hybrid || i.preOpen) &&
    i.gtd &&
    (badLimits(i) || effectiveLimits.limit > i.limit)
  ) {
    throw Error("混合路由被动限价高于最高买价上限");
  }
  const next = planOrder(
    m,
    now,
    i.side,
    effectiveLimits,
    principalCents,
    shareUnits,
  );
  for (const k of [
    "price",
    "shares",
    "amount",
    "assetId",
    "conditionId",
    "version",
    "negRisk",
  ] as const) {
    if (next[k] !== i[k]) throw Error("场次、费用或限价发生变化，已停止提交");
  }
}

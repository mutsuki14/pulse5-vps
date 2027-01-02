import {
  polymarketTakerFee,
  preOpenOpening,
  routePreOpenOrder,
} from "../../shared/engine";
import {
  BookLeadSlotTracker,
  resolveBookLeadRule,
  type BookLeadEvalResult,
  type BookLeadPreset,
} from "../../shared/booklead-20s";
import {
  computeLowStreakConfirm60,
  computeLowStreakOpening,
  evaluateLowStreakSlot,
  LOWSTREAK_PRESETS,
  synthesizeOpeningLastBar,
  type LowStreakDecision,
  type LowStreakState,
} from "../../shared/lowstreak-20d";
import {
  TRNG_BOOST_PRESETS,
  evaluateTrngBoostPreOpen,
  evaluateTrngCoincideGate,
  evaluateTrngShield60Gate,
  type TrngBoostPreOpenDecision,
} from "../../shared/tianjin-trng";
import {
  computeVolRevFeatures,
  evaluateVolRevTrng,
  VOLREV_PRESETS,
  type VolRevDecision,
} from "../../shared/volrev-trng";
import type {
  Direction,
  MarketSnapshot,
  PreOpenPreset,
  PreOpenRouteDecision,
  PreOpenSignal,
  StreakMeta,
} from "../../shared/pulse";
import {
  effectivePreOpenLeadSec,
  engineUsesShield60,
  type LiveEngineConfig,
  type NextSlotBookLeadSummary,
  type NextSlotPrediction,
  type NextSlotTrngSummary,
  type NextSlotVolRevSummary,
  type TrngSignalRecord,
} from "../../shared/live-v3";
import { estimateSweepFromAsks } from "./book-cache";
import type { SignalHub } from "./signal-hub";
import type { TrngEntropyPrewarmer } from "./trng-prewarmer";

export type TrngRouteDecision = {
  route: "fok" | "fak" | "skip";
  side: Direction;
  limitPrice: number;
  bestAsk: number | null;
  vwapAsk: number | null;
  depthUsd: number;
  reason: string;
};

export type EvaluatedPreOpen = {
  prediction: NextSlotPrediction;
  signal: PreOpenSignal | null;
  routeDecision: PreOpenRouteDecision | null;
  lowStreakDecision?: LowStreakDecision | null;
  trngRecord?: TrngSignalRecord | null;
  trngBoost?: TrngBoostPreOpenDecision | null;
  trngRoute?: TrngRouteDecision | null;
  volRevDecision?: VolRevDecision | null;
  volRevRoute?: TrngRouteDecision | null;
  bookLeadEval?: BookLeadEvalResult | null;
  bookLeadRoute?: TrngRouteDecision | null;
};

export type EvaluatedShield60 = {
  decision: LowStreakDecision;
  fillable: boolean;
  side: Direction;
  limitPrice: number;
  bestAsk: number | null;
  vwapAsk: number | null;
  depthUsd: number;
  netEvCents: number | null;
  reason: string;
};

export function toEnginePreOpenPreset(
  preset: LiveEngineConfig["preset"],
): PreOpenPreset {
  if (preset === "early20s") return "early20s";
  if (preset === "fast-fak") return "route1a";
  return "route3b";
}

function toLowStreakState(meta: StreakMeta): LowStreakState {
  return {
    prior: meta.prior,
    lastMissDir: meta.lastMissDir,
    lastMissSlotT: meta.lastMissAt,
  };
}

function summarizeBookLead(
  ev: BookLeadEvalResult,
  stageNote: string,
): NextSlotBookLeadSummary {
  return {
    preset: ev.preset,
    upAsk: ev.upAsk !== null ? Number(ev.upAsk.toFixed(4)) : null,
    downAsk: ev.downAsk !== null ? Number(ev.downAsk.toFixed(4)) : null,
    askDiff: ev.askDiff !== null ? Number(ev.askDiff.toFixed(4)) : null,
    overround: ev.overround !== null ? Number(ev.overround.toFixed(4)) : null,
    favSide: ev.favSide,
    favAsk: ev.favAsk !== null ? Number(ev.favAsk.toFixed(4)) : null,
    sustainSec: ev.sustainSec,
    needSustainSec: ev.needSustainSec,
    spotGapBp:
      ev.spotDiffBp !== null ? Number(ev.spotDiffBp.toFixed(2)) : null,
    spotConfirmed: ev.spotConfirmed,
    stageNote,
  };
}

function summarizeTrng(
  rec: TrngSignalRecord,
  boost?: TrngBoostPreOpenDecision | null,
  extra?: Partial<NextSlotTrngSummary>,
): NextSlotTrngSummary {
  return {
    bjtMinute: rec.bjtMinute,
    tianjinForecastMaxTempC: rec.tianjinForecastMaxTempC,
    weatherSource: rec.factors.tianjinWeather.source,
    drandRound: rec.factors.drandBeacon.round,
    btcBlockHeight: rec.factors.bitcoinTip.height,
    activeSourceCount: rec.activeSourceCount,
    digestShort: rec.audit.digestHex.slice(0, 12),
    digestHex: rec.audit.digestHex,
    verified: rec.verified !== false,
    fromSlotLock: rec.fromSlotLock,
    ...(boost
      ? {
          boostMode: boost.mode,
          effectiveLeg: boost.leg,
          rawTrngSide: boost.rawSide,
          tiltedThreshold: Number(boost.thetaUp.toFixed(4)),
          open25ProbUp:
            boost.open25ProbUp !== null
              ? Number(boost.open25ProbUp.toFixed(4))
              : null,
          flippedFromToxic: boost.flippedFromToxic,
          toxicOriginalAsk: boost.toxicOriginalAsk,
          signalFallbackToPure: boost.signalFallbackToPure,
          priceBand: [boost.minPrice, boost.maxPrice] as [number, number],
        }
      : {}),
    ...extra,
  };
}

function summarizeVolRev(
  preset: LiveEngineConfig["volRevPreset"],
  dec: VolRevDecision,
): NextSlotVolRevSummary | null {
  const f = dec.features;
  if (!f) return null;
  return {
    preset,
    regime: dec.regime,
    triggerKind: dec.triggerKind,
    prevDBp: Number(f.prevDBp.toFixed(2)),
    prevDUsd: Number(f.prevDUsd.toFixed(2)),
    prevZ: Number(f.prevZ.toFixed(2)),
    net3Bp: Number(f.net3Bp.toFixed(2)),
    net3Z: Number(f.net3Z.toFixed(2)),
    runLen: f.runLen,
    cumSameBp: Number(f.cumSameBp.toFixed(2)),
    sig12Bp: Number(f.sig12Bp.toFixed(2)),
    prevHeadTwapBp: Number(f.prevHeadTwapBp.toFixed(2)),
    alignedHeadBp:
      dec.alignedHeadBp !== null
        ? Number(dec.alignedHeadBp.toFixed(2))
        : null,
    priceBand: dec.priceBand ? [dec.priceBand[0], dec.priceBand[1]] : null,
    reason: dec.reason,
  };
}

function evaluateBandBookRoute(args: {
  side: Direction;
  market: MarketSnapshot | null;
  config: LiveEngineConfig;
  activeStakeUsd: number;
  minPrice: number;
  maxPrice: number;
  limitPriceOverride?: number | null;
  prefix: "trng" | "volrev_rev" | "volrev_trng" | "booklead";
}): TrngRouteDecision {
  const {
    side,
    market,
    config,
    activeStakeUsd,
    minPrice,
    maxPrice,
    limitPriceOverride,
    prefix,
  } = args;
  const effectiveCap =
    typeof limitPriceOverride === "number" &&
    Number.isFinite(limitPriceOverride) &&
    limitPriceOverride > 0 &&
    limitPriceOverride < 1
      ? limitPriceOverride
      : maxPrice;
  if (!market) {
    return {
      route: "skip",
      side,
      limitPrice: effectiveCap,
      bestAsk: null,
      vwapAsk: null,
      depthUsd: 0,
      reason: "book_not_ready",
    };
  }
  const sideBook = side === 1 ? market.up : market.down;
  const bestAsk = sideBook.asks[0]?.price ?? null;
  if (bestAsk === null) {
    return {
      route: "skip",
      side,
      limitPrice: effectiveCap,
      bestAsk: null,
      vwapAsk: null,
      depthUsd: 0,
      reason: `${prefix}_empty_asks`,
    };
  }
  if (bestAsk < minPrice - 1e-9) {
    return {
      route: "skip",
      side,
      limitPrice: effectiveCap,
      bestAsk,
      vwapAsk: null,
      depthUsd: 0,
      reason: `${prefix}_ask_below_min (${(bestAsk * 100).toFixed(1)}¢ < ${(minPrice * 100).toFixed(0)}¢ 防逆向偏差)`,
    };
  }
  if (bestAsk > maxPrice + 1e-9) {
    return {
      route: "skip",
      side,
      limitPrice: effectiveCap,
      bestAsk,
      vwapAsk: null,
      depthUsd: 0,
      reason: `${prefix}_ask_above_cap (${(bestAsk * 100).toFixed(1)}¢ > ${(maxPrice * 100).toFixed(0)}¢)`,
    };
  }
  const sweep = estimateSweepFromAsks(
    sideBook.asks,
    activeStakeUsd,
    effectiveCap,
  );
  const useFak = config.preset === "fast-fak";
  const ok = useFak ? sweep.filledShares > 0 : sweep.fillable;
  if (!ok || sweep.vwapAsk === null) {
    return {
      route: "skip",
      side,
      limitPrice: effectiveCap,
      bestAsk,
      vwapAsk: sweep.vwapAsk,
      depthUsd: Number(sweep.depthUsdWithinCap.toFixed(2)),
      reason: `${prefix}_insufficient_depth ($${sweep.depthUsdWithinCap.toFixed(1)} < $${activeStakeUsd})`,
    };
  }
  return {
    route: useFak ? "fak" : "fok",
    side,
    limitPrice: effectiveCap,
    bestAsk,
    vwapAsk: Number(sweep.vwapAsk.toFixed(4)),
    depthUsd: Number(sweep.depthUsdWithinCap.toFixed(2)),
    reason: useFak ? `${prefix}_fast_fak_ready` : `${prefix}_fok_ready`,
  };
}

function evaluateTrngBookRoute(
  side: Direction,
  market: MarketSnapshot | null,
  config: LiveEngineConfig,
  activeStakeUsd: number,
  minPrice = config.trngMinBuyPrice,
  maxPrice = config.trngMaxBuyPrice,
): TrngRouteDecision {
  return evaluateBandBookRoute({
    side,
    market,
    config,
    activeStakeUsd,
    minPrice,
    maxPrice,
    prefix: "trng",
  });
}

/**
 * Advance Next-Slot Predictor (Live Engine v3.7):
 * Strictly limited to the 5 first-class live engines (all in-memory <0.2ms, ZERO network calls):
 *   1. `v24`: V2.4_ExecGuard calibrated 1s running 60s-TWAP + Guarded EV-Gate (default).
 *   2. `lowstreak-20d`: Pulse5-LowStreak-20D HybridGuard K=2 (prior<2 pre-open, prior>=2 t+60s shield).
 *   3. `volrev-trng`: Pulse5-VolRev-TRNG (cumulative volatility exhaustion reversal + balanced TianjinTRNG fallback).
 *   4. `booklead-20s`: Pulse5-BookLead20s positive-EV favorite-follow with integer-second deduplicated debounce.
 *   5. `tianjin-trng`: Pulse5-TianjinTRNG slot-locked true-random with 8 boost & BookLead20s fusion modes.
 */
export class AdvancePredictor {
  private readonly bookLeadTracker = new BookLeadSlotTracker();

  constructor(
    private readonly signalHub: SignalHub,
    private readonly trngPrewarmer?: TrngEntropyPrewarmer,
  ) {}

  resetBookLeadTracker(slotT?: number): void {
    if (slotT !== undefined) this.bookLeadTracker.resetSlot(slotT);
    else this.bookLeadTracker.clear();
  }

  private evaluateBookLeadWithTracker(args: {
    slotT: number;
    dSec: number;
    preset: BookLeadPreset;
    config: LiveEngineConfig;
    market: MarketSnapshot | null;
  }): {
    evalRes: BookLeadEvalResult;
    twapKnown: number | null;
    spotUsd: number | null;
    sourceUsed: NextSlotPrediction["sourceUsed"];
  } {
    const rule = resolveBookLeadRule(args.preset, {
      minDiff: args.config.bookLeadMinDiff,
      minAsk: args.config.bookLeadMinBuyPrice,
      maxAsk: args.config.bookLeadMaxBuyPrice,
      maxOverround: args.config.bookLeadMaxOverround,
    });
    const hubSnap = this.signalHub.snapshot();
    let spotNow: number | null = null;
    let twapKnown: number | null = null;
    let sourceUsed: NextSlotPrediction["sourceUsed"] =
      this.signalHub.latestSpot()?.source ?? null;

    if (hubSnap.usable) {
      const secRes = this.signalHub.buildSecBars(args.slotT, args.dSec);
      if (secRes.ok && secRes.secBars.length > 0) {
        twapKnown =
          secRes.secBars.reduce(
            (acc, b) => acc + 0.25 * (b.o + b.h + b.l + b.c),
            0,
          ) / secRes.secBars.length;
        spotNow = secRes.spotNow;
        sourceUsed = secRes.sourceUsed;
      }
    }

    const upAsk = args.market?.up.asks[0]?.price ?? null;
    const downAsk = args.market?.down.asks[0]?.price ?? null;
    const evalRes = this.bookLeadTracker.evaluate(
      args.slotT,
      {
        dt: args.dSec,
        upAsk,
        downAsk,
        spotNow,
        twapKnown,
      },
      rule,
    );
    return {
      evalRes,
      twapKnown,
      spotUsd: spotNow ?? this.signalHub.latestSpot()?.price ?? null,
      sourceUsed,
    };
  }

  evaluateNextSlot(
    nowMs: number,
    config: LiveEngineConfig,
    streakMeta: StreakMeta,
    prewarmedMarket: MarketSnapshot | null,
    prewarmReady: boolean,
    activeStakeUsd = config.stakeUsd,
  ): EvaluatedPreOpen {
    const nowSec = Math.floor(nowMs / 1000);
    const curSlotT = Math.floor(nowSec / 300) * 300;
    const nextSlotT = curSlotT + 300;
    const secondsToOpen = nextSlotT - nowSec;
    const dSec = -secondsToOpen; // negative in [-300, -1]
    const spot = this.signalHub.latestSpot();
    const engineId = config.signalEngine;

    const basePrediction = (
      overrides: Partial<NextSlotPrediction>,
    ): NextSlotPrediction => ({
      signalEngine: engineId,
      slotT: nextSlotT,
      slotEndT: nextSlotT + 300,
      nowMs,
      secondsToOpen,
      stage: "waiting",
      lowStreakLeg: null,
      trng: null,
      volRev: null,
      bookLead: null,
      twapLockedSec: 0,
      twapLockedPct: 0,
      twapKnown: null,
      spotUsd: spot?.price ?? null,
      sourceUsed: spot?.source ?? null,
      side: 0,
      rawSide: 0,
      zPre: null,
      probSpot: null,
      probPosterior: null,
      needProb: null,
      priorLosses: streakMeta.prior,
      veto: null,
      route: "skip",
      routeReason: "waiting_for_twap_window",
      bestAsk: null,
      vwapAsk: null,
      depthUsd: 0,
      netEvCents: null,
      limitPrice: null,
      prewarmed: prewarmReady,
      readyToFire: false,
      ...overrides,
    });

    // === Engine 5: Pulse5-BookLead20s (Pre-Open Favorite-Follow, Integer-Second Debounce, 0 REST, 0 Maker!) ===
    if (engineId === "booklead-20s") {
      const blPreset = config.bookLeadPreset ?? "booklead-balanced";
      const blRule = resolveBookLeadRule(blPreset, {
        minDiff: config.bookLeadMinDiff,
        minAsk: config.bookLeadMinBuyPrice,
        maxAsk: config.bookLeadMaxBuyPrice,
        maxOverround: config.bookLeadMaxOverround,
      });
      const winSec = Math.abs(blRule.dtStart);
      if (secondsToOpen > 60 || secondsToOpen <= 0) {
        return {
          prediction: basePrediction({
            stage: "waiting",
            routeReason:
              secondsToOpen > 60
                ? `BookLead20s (${blPreset} · t-${winSec}s) 距下轮盘前观察还有 ${secondsToOpen - 60} 秒`
                : "已进入开局",
          }),
          signal: null,
          routeDecision: null,
        };
      }

      const lockedSec = Math.max(0, 60 - secondsToOpen);
      const lockedPct = Number(((lockedSec / 60) * 100).toFixed(1));
      const inActionableWindow =
        secondsToOpen >= 1 && secondsToOpen <= winSec;

      const { evalRes, twapKnown, spotUsd, sourceUsed } =
        this.evaluateBookLeadWithTracker({
          slotT: nextSlotT,
          dSec,
          preset: blPreset,
          config,
          market: prewarmedMarket,
        });

      const stageNote =
        evalRes.action === "fire"
          ? `优势达标 ${evalRes.sustainSec}/${evalRes.needSustainSec}s · 准备直吃`
          : evalRes.action === "hold_debounce"
            ? `防抖确认 ${evalRes.sustainSec}/${evalRes.needSustainSec}s`
            : evalRes.action === "wait"
              ? `距 ${blPreset} 触发窗 (t-${winSec}s) 还有 ${Math.max(0, secondsToOpen - winSec)}s`
              : evalRes.reason;
      const blSummary = summarizeBookLead(evalRes, stageNote);

      if (evalRes.action !== "fire" || evalRes.side === 0) {
        return {
          prediction: basePrediction({
            stage: inActionableWindow ? "actionable" : "preview",
            bookLead: blSummary,
            twapLockedSec: lockedSec,
            twapLockedPct: lockedPct,
            twapKnown,
            spotUsd,
            sourceUsed,
            side: 0,
            rawSide: evalRes.favSide,
            probSpot: evalRes.favAsk,
            veto: evalRes.action === "skip" ? evalRes.reason : null,
            route: "skip",
            routeReason:
              evalRes.action === "hold_debounce"
                ? `booklead_debounce_${evalRes.sustainSec}_of_${evalRes.needSustainSec}`
                : evalRes.reason,
            bestAsk: evalRes.favAsk,
            prewarmed: prewarmReady,
            readyToFire: false,
          }),
          signal: null,
          routeDecision: null,
          bookLeadEval: evalRes,
          bookLeadRoute: null,
        };
      }

      const blRoute = evaluateBandBookRoute({
        side: evalRes.side,
        market: prewarmedMarket,
        config,
        activeStakeUsd,
        minPrice: blRule.minAsk,
        maxPrice: blRule.maxAsk,
        limitPriceOverride: evalRes.limitPrice,
        prefix: "booklead",
      });
      const readyToFire =
        inActionableWindow && prewarmReady && blRoute.route !== "skip";

      return {
        prediction: basePrediction({
          stage: inActionableWindow ? "actionable" : "preview",
          bookLead: blSummary,
          twapLockedSec: lockedSec,
          twapLockedPct: lockedPct,
          twapKnown,
          spotUsd,
          sourceUsed,
          side: evalRes.side,
          rawSide: evalRes.favSide,
          probSpot: evalRes.favAsk,
          probPosterior: evalRes.favAsk,
          route: blRoute.route,
          routeReason: `${evalRes.reason} · ${blRoute.reason}`,
          bestAsk: blRoute.bestAsk,
          vwapAsk: blRoute.vwapAsk,
          depthUsd: blRoute.depthUsd,
          limitPrice: blRoute.limitPrice,
          prewarmed: prewarmReady,
          readyToFire,
        }),
        signal: null,
        routeDecision: null,
        bookLeadEval: evalRes,
        bookLeadRoute: blRoute,
      };
    }

    // === Engine 4: Pulse5-VolRev-TRNG (Cumulative Volatility Exhaustion Reversal + Balanced TianjinTRNG Fallback, 0 REST!) ===
    if (engineId === "volrev-trng") {
      const presetId = config.volRevPreset;
      const presetRule = VOLREV_PRESETS[presetId] ?? VOLREV_PRESETS["volrev-pro"];
      if (secondsToOpen >= 60 || secondsToOpen <= 0) {
        return {
          prediction: basePrediction({
            stage: secondsToOpen === 60 ? "accumulating" : "waiting",
            routeReason:
              secondsToOpen > 60
                ? `VolRev-TRNG (${presetId}) · 距下轮 60s 衰竭与回吐评估还有 ${secondsToOpen - 60} 秒`
                : "已进入开局",
          }),
          signal: null,
          routeDecision: null,
        };
      }

      const secRes = this.signalHub.buildSecBars(nextSlotT, dSec);
      if (!secRes.ok) {
        return {
          prediction: basePrediction({
            stage: "accumulating",
            twapLockedSec: Math.max(0, 60 - secondsToOpen),
            twapLockedPct: Number(
              ((Math.max(0, 60 - secondsToOpen) / 60) * 100).toFixed(1),
            ),
            routeReason: `signal_unavailable:${secRes.reason}`,
          }),
          signal: null,
          routeDecision: null,
        };
      }

      const lockedSec = secRes.secBars.length;
      const lockedPct = Number(((lockedSec / 60) * 100).toFixed(1));
      const twapKnown =
        secRes.secBars.reduce(
          (acc, b) => acc + 0.25 * (b.o + b.h + b.l + b.c),
          0,
        ) / lockedSec;

      if (lockedSec < 10) {
        return {
          prediction: basePrediction({
            stage: "accumulating",
            twapLockedSec: lockedSec,
            twapLockedPct: lockedPct,
            twapKnown,
            spotUsd: secRes.spotNow,
            sourceUsed: secRes.sourceUsed,
            routeReason: `twap_accumulating_${lockedSec}s`,
          }),
          signal: null,
          routeDecision: null,
        };
      }

      const priorBars = this.signalHub.getPriorMinuteBarsForVolRev(nextSlotT);
      const synthLast = synthesizeOpeningLastBar(nextSlotT, secRes.secBars);
      if (!priorBars || !synthLast) {
        return {
          prediction: basePrediction({
            stage: "preview",
            twapLockedSec: lockedSec,
            twapLockedPct: lockedPct,
            twapKnown,
            spotUsd: secRes.spotNow,
            sourceUsed: secRes.sourceUsed,
            routeReason: "volrev_history_65m_bars_missing",
          }),
          signal: null,
          routeDecision: null,
        };
      }

      const feat = computeVolRevFeatures(
        nextSlotT,
        [...priorBars, synthLast],
        {
          spotNow: secRes.spotNow,
          twapLast1: twapKnown,
        },
      );
      if (!feat) {
        return {
          prediction: basePrediction({
            stage: "preview",
            twapLockedSec: lockedSec,
            twapLockedPct: lockedPct,
            twapKnown,
            spotUsd: secRes.spotNow,
            sourceUsed: secRes.sourceUsed,
            routeReason: "volrev_features_invalid",
          }),
          signal: null,
          routeDecision: null,
        };
      }

      const revBand: readonly [number, number] = [
        config.volRevMinBuyPrice,
        config.volRevMaxBuyPrice,
      ];
      const trngBand: readonly [number, number] = [
        config.trngMinBuyPrice,
        config.trngMaxBuyPrice,
      ];

      let lockedTrng: TrngSignalRecord | null = null;
      const volRevDec = evaluateVolRevTrng(
        feat,
        presetRule,
        () => {
          if (!this.trngPrewarmer) return null;
          lockedTrng = this.trngPrewarmer.getOrLockSlotSignal(
            nextSlotT,
            nowMs,
            spot,
          );
          return lockedTrng;
        },
        { revPriceBand: revBand, trngPriceBand: trngBand },
      );
      const volRevSummary = summarizeVolRev(presetId, volRevDec);
      const trngSummary = lockedTrng ? summarizeTrng(lockedTrng) : null;
      const inActionableWindow =
        secondsToOpen >= 1 && secondsToOpen <= config.leadSec;

      if (volRevDec.regime === "skip" || volRevDec.side === 0) {
        return {
          prediction: basePrediction({
            stage: inActionableWindow ? "actionable" : "preview",
            volRev: volRevSummary,
            trng: trngSummary,
            twapLockedSec: lockedSec,
            twapLockedPct: lockedPct,
            twapKnown,
            spotUsd: secRes.spotNow,
            sourceUsed: secRes.sourceUsed,
            side: 0,
            rawSide: volRevDec.domDir,
            zPre: Number(feat.prevZ.toFixed(4)),
            veto:
              volRevDec.regime === "trng" && !lockedTrng
                ? "trng_prewarmer_unavailable"
                : volRevDec.triggerKind,
            route: "skip",
            routeReason:
              volRevDec.regime === "trng" && !lockedTrng
                ? "trng_prewarmer_unavailable"
                : volRevDec.reason,
            prewarmed: prewarmReady,
            readyToFire: false,
          }),
          signal: null,
          routeDecision: null,
          volRevDecision: volRevDec,
          trngRecord: lockedTrng,
          volRevRoute: null,
        };
      }

      const side = volRevDec.side as Direction;
      const activeBand = volRevDec.regime === "reversal" ? revBand : trngBand;
      const volRevRoute = evaluateBandBookRoute({
        side,
        market: prewarmedMarket,
        config,
        activeStakeUsd,
        minPrice: activeBand[0],
        maxPrice: activeBand[1],
        prefix: volRevDec.regime === "reversal" ? "volrev_rev" : "volrev_trng",
      });
      const readyToFire =
        inActionableWindow && prewarmReady && volRevRoute.route !== "skip";

      return {
        prediction: basePrediction({
          stage: inActionableWindow ? "actionable" : "preview",
          volRev: volRevSummary,
          trng: trngSummary,
          twapLockedSec: lockedSec,
          twapLockedPct: lockedPct,
          twapKnown,
          spotUsd: secRes.spotNow,
          sourceUsed: secRes.sourceUsed,
          side,
          rawSide: side,
          zPre: Number(feat.prevZ.toFixed(4)),
          probSpot: volRevDec.regime === "trng" ? 0.5 : null,
          probPosterior: volRevDec.regime === "trng" ? 0.5 : null,
          route: volRevRoute.route,
          routeReason:
            volRevRoute.route === "skip"
              ? `${volRevDec.reason} · ${volRevRoute.reason}`
              : `${volRevDec.reason} · ${volRevRoute.reason}`,
          bestAsk: volRevRoute.bestAsk,
          vwapAsk: volRevRoute.vwapAsk,
          depthUsd: volRevRoute.depthUsd,
          limitPrice: volRevRoute.limitPrice,
          prewarmed: prewarmReady,
          readyToFire,
        }),
        signal: null,
        routeDecision: null,
        trngRecord: lockedTrng,
        volRevDecision: volRevDec,
        volRevRoute,
      };
    }

    // === Engine 3: Pulse5-TianjinTRNG (5 Boost Modes: balanced-boost / pure-shield / low-bleed / early45 / classic, 0 hot-path REST, 0 Maker!) ===
    if (engineId === "tianjin-trng") {
      if (!this.trngPrewarmer) {
        return {
          prediction: basePrediction({
            routeReason: "trng_prewarmer_unavailable",
          }),
          signal: null,
          routeDecision: null,
        };
      }
      const boostMode = config.trngBoostMode ?? "balanced-boost";
      const boostRule =
        TRNG_BOOST_PRESETS[boostMode] ?? TRNG_BOOST_PRESETS["balanced-boost"];
      const elapsedCur = nowSec - curSlotT;

      // Check +60s confirmation shield takeover immediately so UI shows shield state clearly!
      if (streakMeta.prior >= boostRule.shield60Prior) {
        const inShieldWindow = elapsedCur >= 60 && elapsedCur <= 68;
        const st = this.trngPrewarmer.snapshot(!!spot);
        return {
          prediction: basePrediction({
            stage: inShieldWindow ? "shield_actionable" : "shield_wait",
            lowStreakLeg: "rev60",
            trng: {
              bjtMinute: "",
              tianjinForecastMaxTempC: st.tianjinForecastMaxTempC,
              weatherSource: st.weatherSource,
              drandRound: st.drandRound,
              btcBlockHeight: st.btcBlockHeight,
              activeSourceCount: st.activeSourceCount,
              digestShort: "",
              digestHex: "",
              verified: true,
              fromSlotLock: false,
              boostMode,
              effectiveLeg: "trng_shield60",
              priceBand: [boostRule.rev60MinAsk, config.shieldMaxBuyPrice],
            },
            routeReason: inShieldWindow
              ? `TianjinTRNG(${boostMode}) ${streakMeta.prior} 连错 +60s 确认护盾评估中（本轮 +${elapsedCur}s）`
              : `TianjinTRNG(${boostMode}) 已切入 ${streakMeta.prior} 连错 +60s 确认护盾，跳过盘前并等待开盘后首分钟确认`,
          }),
          signal: null,
          routeDecision: null,
        };
      }

      if (secondsToOpen > 60 || secondsToOpen <= 0) {
        const st = this.trngPrewarmer.snapshot(!!spot);
        const leadSec = effectivePreOpenLeadSec(config, streakMeta.prior);
        return {
          prediction: basePrediction({
            stage: "waiting",
            routeReason:
              secondsToOpen > 60
                ? `TianjinTRNG(${boostMode} · t-${leadSec}s) 距下轮锁轮还有 ${secondsToOpen - 60} 秒（天津最高温 ${st.tianjinForecastMaxTempC ?? "—"}°C · ${st.activeSourceCount} 源在线）`
                : "已进入开局",
          }),
          signal: null,
          routeDecision: null,
        };
      }

      const trngRec = this.trngPrewarmer.getOrLockSlotSignal(
        nextSlotT,
        nowMs,
        spot,
      );
      const lockedSec = Math.max(0, 60 - secondsToOpen);
      const lockedPct = Number(((lockedSec / 60) * 100).toFixed(1));
      const effectiveLead = effectivePreOpenLeadSec(config, streakMeta.prior);
      const inActionableWindow =
        effectiveLead > 0 &&
        secondsToOpen >= 1 &&
        secondsToOpen <= effectiveLead;

      // === Paradigm B / C: BookLead20s x TianjinTRNG verified fusion modes (`booklead-k1`, `booklead-3tier`, `booklead-coincide`) ===
      if (boostRule.bookLeadFusion) {
        const fusionKind = boostRule.bookLeadFusion;

        // Paradigm B (`booklead-k1` & `booklead-3tier`) at prior === 0 -> Step 1 early45 equilibrium TRNG!
        if (
          (fusionKind === "k1" || fusionKind === "3tier") &&
          streakMeta.prior === 0
        ) {
          const boostDec: TrngBoostPreOpenDecision = {
            action: "order",
            mode: boostMode,
            leg: "trng_early45",
            side: trngRec.side,
            rawSide: trngRec.side,
            thetaUp: 0.5,
            open25ProbUp: null,
            flippedFromToxic: false,
            toxicOriginalAsk: null,
            signalFallbackToPure: false,
            minPrice: config.trngMinBuyPrice,
            maxPrice: config.trngMaxBuyPrice,
            reason: `trng_${fusionKind}_step1_early45`,
          };
          const trngSummary = summarizeTrng(trngRec, boostDec);
          const trngRoute = evaluateTrngBookRoute(
            trngRec.side,
            prewarmedMarket,
            config,
            activeStakeUsd,
            config.trngMinBuyPrice,
            config.trngMaxBuyPrice,
          );
          const readyToFire =
            inActionableWindow && prewarmReady && trngRoute.route !== "skip";
          return {
            prediction: basePrediction({
              stage: inActionableWindow ? "actionable" : "preview",
              trng: trngSummary,
              twapLockedSec: lockedSec,
              twapLockedPct: lockedPct,
              side: trngRec.side,
              rawSide: trngRec.side,
              probSpot: 0.5,
              probPosterior: 0.5,
              route: trngRoute.route,
              routeReason: `${boostDec.reason} · ${trngRoute.reason}`,
              bestAsk: trngRoute.bestAsk,
              vwapAsk: trngRoute.vwapAsk,
              depthUsd: trngRoute.depthUsd,
              limitPrice: trngRoute.limitPrice,
              prewarmed: prewarmReady,
              readyToFire,
            }),
            signal: null,
            routeDecision: null,
            trngRecord: trngRec,
            trngBoost: boostDec,
            trngRoute,
          };
        }

        // Paradigm B recovery (`prior >= 1` for k1, `prior in 1..3` for 3tier) OR Paradigm C (`booklead-coincide`):
        // Driven by `booklead-balanced` ([-10s, -1s], 2s integer-second debounce, spot >= 3bp).
        const blRule = resolveBookLeadRule("booklead-balanced", {
          minDiff: config.bookLeadMinDiff,
          minAsk: config.bookLeadMinBuyPrice,
          maxAsk: config.bookLeadMaxBuyPrice,
          maxOverround: config.bookLeadMaxOverround,
        });
        const { evalRes, twapKnown, spotUsd, sourceUsed } =
          this.evaluateBookLeadWithTracker({
            slotT: nextSlotT,
            dSec,
            preset: "booklead-balanced",
            config,
            market: prewarmedMarket,
          });
        const legId =
          fusionKind === "coincide"
            ? "trng_booklead_coincide"
            : fusionKind === "3tier"
              ? "trng_booklead_3tier_recovery"
              : "trng_booklead_k1_recovery";

        const stageNote =
          evalRes.action === "fire"
            ? fusionKind === "coincide"
              ? "优势开局达标 · 校验天气同向门控"
              : `${streakMeta.prior}错切61¢优势开局回本就绪`
            : evalRes.action === "hold_debounce"
              ? `优势防抖 ${evalRes.sustainSec}/${evalRes.needSustainSec}s`
              : evalRes.action === "wait"
                ? `等待优势开局窗 (t-10s)`
                : evalRes.reason;
        const blSummary = summarizeBookLead(evalRes, stageNote);

        if (evalRes.action !== "fire" || evalRes.side === 0) {
          const skipDec: TrngBoostPreOpenDecision = {
            action: "skip",
            mode: boostMode,
            leg: legId,
            side: trngRec.side,
            rawSide: trngRec.side,
            thetaUp: 0.5,
            open25ProbUp: null,
            flippedFromToxic: false,
            toxicOriginalAsk: null,
            signalFallbackToPure: false,
            minPrice: blRule.minAsk,
            maxPrice: blRule.maxAsk,
            reason:
              evalRes.action === "hold_debounce"
                ? `booklead_debounce_${evalRes.sustainSec}_of_${evalRes.needSustainSec}`
                : evalRes.reason,
          };
          return {
            prediction: basePrediction({
              stage: inActionableWindow ? "actionable" : "preview",
              trng: summarizeTrng(trngRec, skipDec, {
                coincideTilt:
                  fusionKind === "coincide" ? config.trngCoincideTilt : null,
              }),
              bookLead: blSummary,
              twapLockedSec: lockedSec,
              twapLockedPct: lockedPct,
              twapKnown,
              spotUsd,
              sourceUsed,
              side: 0,
              rawSide: evalRes.favSide,
              probSpot: evalRes.favAsk,
              veto: evalRes.action === "skip" ? evalRes.reason : null,
              route: "skip",
              routeReason: skipDec.reason,
              bestAsk: evalRes.favAsk,
              prewarmed: prewarmReady,
              readyToFire: false,
            }),
            signal: null,
            routeDecision: null,
            trngRecord: trngRec,
            trngBoost: skipDec,
            trngRoute: null,
            bookLeadEval: evalRes,
          };
        }

        // Paradigm C: apply TianjinTRNG coincidence gate (disagreement -> strict skip, NEVER buy toxic underdog!).
        if (fusionKind === "coincide") {
          const gate = evaluateTrngCoincideGate(
            trngRec.uniform,
            evalRes.side,
            config.trngCoincideTilt,
          );
          if (!gate.ok) {
            const rejDec: TrngBoostPreOpenDecision = {
              action: "skip",
              mode: boostMode,
              leg: legId,
              side: evalRes.side,
              rawSide: gate.rawSide,
              thetaUp: evalRes.side === 1 ? gate.thetaFav : 1 - gate.thetaFav,
              open25ProbUp: null,
              flippedFromToxic: false,
              toxicOriginalAsk: null,
              signalFallbackToPure: false,
              minPrice: blRule.minAsk,
              maxPrice: blRule.maxAsk,
              reason: `trng_coincide_rejected (天气反向跳过·不吃劣势毒单 θ=${Math.round(gate.thetaFav * 100)}%)`,
            };
            return {
              prediction: basePrediction({
                stage: inActionableWindow ? "actionable" : "preview",
                trng: summarizeTrng(trngRec, rejDec, {
                  coincideTilt: gate.thetaFav,
                }),
                bookLead: summarizeBookLead(
                  evalRes,
                  `天气同向门控未通过（θ=${Math.round(gate.thetaFav * 100)}%），反向跳过绝不买毒单`,
                ),
                twapLockedSec: lockedSec,
                twapLockedPct: lockedPct,
                twapKnown,
                spotUsd,
                sourceUsed,
                side: 0,
                rawSide: evalRes.favSide,
                probSpot: evalRes.favAsk,
                veto: "trng_coincide_rejected",
                route: "skip",
                routeReason: rejDec.reason,
                bestAsk: evalRes.favAsk,
                prewarmed: prewarmReady,
                readyToFire: false,
              }),
              signal: null,
              routeDecision: null,
              trngRecord: trngRec,
              trngBoost: rejDec,
              trngRoute: null,
              bookLeadEval: evalRes,
            };
          }
        }

        const fusionTilt =
          fusionKind === "coincide" ? config.trngCoincideTilt : null;
        const orderDec: TrngBoostPreOpenDecision = {
          action: "order",
          mode: boostMode,
          leg: legId,
          side: evalRes.side,
          rawSide: trngRec.side,
          thetaUp:
            fusionKind === "coincide"
              ? evalRes.side === 1
                ? config.trngCoincideTilt
                : 1 - config.trngCoincideTilt
              : evalRes.side === 1
                ? 1
                : 0,
          open25ProbUp: null,
          flippedFromToxic: false,
          toxicOriginalAsk: null,
          signalFallbackToPure: false,
          minPrice: blRule.minAsk,
          maxPrice: blRule.maxAsk,
          reason:
            fusionKind === "coincide"
              ? `trng_booklead_coincide_ok (θ=${Math.round(config.trngCoincideTilt * 100)}%)`
              : `trng_${fusionKind}_booklead_recovery_prior${streakMeta.prior}`,
        };

        const fusionRoute = evaluateBandBookRoute({
          side: evalRes.side,
          market: prewarmedMarket,
          config,
          activeStakeUsd,
          minPrice: blRule.minAsk,
          maxPrice: blRule.maxAsk,
          limitPriceOverride: evalRes.limitPrice,
          prefix: "booklead",
        });
        const readyToFire =
          inActionableWindow && prewarmReady && fusionRoute.route !== "skip";
        return {
          prediction: basePrediction({
            stage: inActionableWindow ? "actionable" : "preview",
            trng: summarizeTrng(trngRec, orderDec, {
              coincideTilt: fusionTilt,
            }),
            bookLead: blSummary,
            twapLockedSec: lockedSec,
            twapLockedPct: lockedPct,
            twapKnown,
            spotUsd,
            sourceUsed,
            side: evalRes.side,
            rawSide: trngRec.side,
            probSpot: evalRes.favAsk,
            probPosterior: evalRes.favAsk,
            route: fusionRoute.route,
            routeReason: `${orderDec.reason} · ${fusionRoute.reason}`,
            bestAsk: fusionRoute.bestAsk,
            vwapAsk: fusionRoute.vwapAsk,
            depthUsd: fusionRoute.depthUsd,
            limitPrice: fusionRoute.limitPrice,
            prewarmed: prewarmReady,
            readyToFire,
          }),
          signal: null,
          routeDecision: null,
          trngRecord: trngRec,
          trngBoost: orderDec,
          trngRoute: fusionRoute,
          bookLeadEval: evalRes,
          bookLeadRoute: fusionRoute,
        };
      }

      // Compute strictly causal Open25 prior in memory (0 REST) only when boost mode uses tilt or 2-loss pre-open shield.
      let open25ProbUp: number | null = null;
      let open25Side: Direction | null = null;
      let twapKnown: number | null = null;
      let sourceUsed = spot?.source ?? null;
      const needsOpen25 =
        boostRule.gamma > 0 || streakMeta.prior >= boostRule.preOpenShieldPrior;
      if (needsOpen25 && this.signalHub.snapshot().usable) {
        const secRes = this.signalHub.buildSecBars(nextSlotT, dSec);
        if (secRes.ok && secRes.secBars.length >= 10) {
          twapKnown =
            secRes.secBars.reduce(
              (acc, b) => acc + 0.25 * (b.o + b.h + b.l + b.c),
              0,
            ) / secRes.secBars.length;
          sourceUsed = secRes.sourceUsed;
          const prior60 = this.signalHub.getPrior60Bars(nextSlotT);
          const synthLast = synthesizeOpeningLastBar(nextSlotT, secRes.secBars);
          if (prior60 && synthLast) {
            const opening = computeLowStreakOpening(nextSlotT, [
              ...prior60,
              synthLast,
            ]);
            if (opening) {
              open25Side = opening.side;
              open25ProbUp =
                opening.side === 1 ? opening.prob : 1 - opening.prob;
            }
          }
        }
      }

      const askUp = prewarmedMarket?.up.asks[0]?.price ?? null;
      const askDown = prewarmedMarket?.down.asks[0]?.price ?? null;
      const boostDec = evaluateTrngBoostPreOpen({
        mode: boostMode,
        uniform: trngRec.uniform,
        rawSide: trngRec.side,
        prior: streakMeta.prior,
        open25ProbUp,
        open25Side,
        askUp,
        askDown,
        minBuyPrice: config.trngMinBuyPrice,
        maxBuyPrice: config.trngMaxBuyPrice,
        boostMaxBuyPrice: config.trngBoostMaxBuyPrice ?? 0.72,
      });

      const trngSummary = summarizeTrng(trngRec, boostDec);

      if (boostDec.action !== "order") {
        return {
          prediction: basePrediction({
            stage: inActionableWindow ? "actionable" : "preview",
            trng: trngSummary,
            twapLockedSec: lockedSec,
            twapLockedPct: lockedPct,
            twapKnown,
            sourceUsed,
            side: 0,
            rawSide: trngRec.side,
            probSpot: open25ProbUp,
            veto: boostDec.reason,
            route: "skip",
            routeReason: boostDec.reason,
            prewarmed: prewarmReady,
            readyToFire: false,
          }),
          signal: null,
          routeDecision: null,
          trngRecord: trngRec,
          trngBoost: boostDec,
          trngRoute: null,
        };
      }

      const trngRoute = evaluateTrngBookRoute(
        boostDec.side,
        prewarmedMarket,
        config,
        activeStakeUsd,
        boostDec.minPrice,
        boostDec.maxPrice,
      );
      const readyToFire =
        inActionableWindow && prewarmReady && trngRoute.route !== "skip";
      const sideProb =
        open25ProbUp !== null
          ? boostDec.side === 1
            ? open25ProbUp
            : 1 - open25ProbUp
          : 0.5;

      return {
        prediction: basePrediction({
          stage: inActionableWindow ? "actionable" : "preview",
          trng: trngSummary,
          twapLockedSec: lockedSec,
          twapLockedPct: lockedPct,
          twapKnown,
          sourceUsed,
          side: boostDec.side,
          rawSide: trngRec.side,
          probSpot: Number(sideProb.toFixed(4)),
          probPosterior: Number(
            (boostDec.side === 1 ? boostDec.thetaUp : 1 - boostDec.thetaUp).toFixed(4),
          ),
          route: trngRoute.route,
          routeReason:
            trngRoute.route === "skip"
              ? `${boostDec.reason} · ${trngRoute.reason}`
              : `${boostDec.reason} · ${trngRoute.reason}`,
          bestAsk: trngRoute.bestAsk,
          vwapAsk: trngRoute.vwapAsk,
          depthUsd: trngRoute.depthUsd,
          limitPrice: trngRoute.limitPrice,
          prewarmed: prewarmReady,
          readyToFire,
        }),
        signal: null,
        routeDecision: null,
        trngRecord: trngRec,
        trngBoost: boostDec,
        trngRoute,
      };
    }

    // === Engine 2: Pulse5-LowStreak-20D (HybridGuard K=2) ===
    if (engineId === "lowstreak-20d") {
      const rule = LOWSTREAK_PRESETS[config.lowStreakPreset];
      const lsState = toLowStreakState(streakMeta);
      const elapsedCur = nowSec - curSlotT;

      // Check cooldown or shield mode immediately so UI shows clear status well before slot open!
      const cd =
        rule.cooldowns[Math.min(rule.cooldowns.length - 1, lsState.prior)];
      const slotsSinceMiss =
        lsState.lastMissSlotT !== null
          ? Math.round((nextSlotT - lsState.lastMissSlotT) / 300)
          : 999999;
      if (lsState.prior > 0 && slotsSinceMiss <= cd) {
        return {
          prediction: basePrediction({
            stage: "waiting",
            lowStreakLeg: lsState.prior >= rule.switchPrior ? "rev60" : "open0",
            veto: "cooldown",
            routeReason: `低连错冷静期（${lsState.prior} 错后需冷却 ${cd} 轮）`,
          }),
          signal: null,
          routeDecision: null,
        };
      }

      if (lsState.prior >= rule.switchPrior) {
        const inShieldWindow = elapsedCur >= 60 && elapsedCur <= 68;
        return {
          prediction: basePrediction({
            stage: inShieldWindow ? "shield_actionable" : "shield_wait",
            lowStreakLeg: "rev60",
            routeReason: inShieldWindow
              ? `2+ 连错 +60s 确认护盾评估中（本轮 +${elapsedCur}s）`
              : `已切入 ${lsState.prior} 连错 +60s 确认护盾，跳过盘前并等待开盘后首分钟确认`,
          }),
          signal: null,
          routeDecision: null,
        };
      }

      // prior < 2 (~92% of trades): causal pre-open evaluation using synthetic 61st bar + LowStreak-20D Open25!
      if (secondsToOpen >= 60 || secondsToOpen <= 0) {
        return {
          prediction: basePrediction({
            stage: secondsToOpen === 60 ? "accumulating" : "waiting",
            lowStreakLeg: "open0",
            routeReason:
              secondsToOpen > 60
                ? `LowStreak-20D (${config.lowStreakPreset}) · 距下轮 60s 窗口还有 ${secondsToOpen - 60} 秒`
                : "已进入开局",
          }),
          signal: null,
          routeDecision: null,
        };
      }

      const secRes = this.signalHub.buildSecBars(nextSlotT, dSec);
      if (!secRes.ok) {
        return {
          prediction: basePrediction({
            stage: "accumulating",
            lowStreakLeg: "open0",
            twapLockedSec: Math.max(0, 60 - secondsToOpen),
            twapLockedPct: Number(
              ((Math.max(0, 60 - secondsToOpen) / 60) * 100).toFixed(1),
            ),
            routeReason: `signal_unavailable:${secRes.reason}`,
          }),
          signal: null,
          routeDecision: null,
        };
      }

      const lockedSec = secRes.secBars.length;
      const lockedPct = Number(((lockedSec / 60) * 100).toFixed(1));
      const twapKnown =
        secRes.secBars.reduce(
          (acc, b) => acc + 0.25 * (b.o + b.h + b.l + b.c),
          0,
        ) / lockedSec;

      if (lockedSec < 10) {
        return {
          prediction: basePrediction({
            stage: "accumulating",
            lowStreakLeg: "open0",
            twapLockedSec: lockedSec,
            twapLockedPct: lockedPct,
            twapKnown,
            spotUsd: secRes.spotNow,
            sourceUsed: secRes.sourceUsed,
            rawSide: secRes.spotNow >= twapKnown ? 1 : -1,
            routeReason: `twap_accumulating_${lockedSec}s`,
          }),
          signal: null,
          routeDecision: null,
        };
      }

      const prior60 = this.signalHub.getPrior60Bars(nextSlotT);
      const synthLast = synthesizeOpeningLastBar(nextSlotT, secRes.secBars);
      if (!prior60 || !synthLast) {
        return {
          prediction: basePrediction({
            stage: "preview",
            lowStreakLeg: "open0",
            twapLockedSec: lockedSec,
            twapLockedPct: lockedPct,
            twapKnown,
            spotUsd: secRes.spotNow,
            sourceUsed: secRes.sourceUsed,
            routeReason: "context_60m_bars_missing",
          }),
          signal: null,
          routeDecision: null,
        };
      }

      const lsDec = evaluateLowStreakSlot({
        t: nextSlotT,
        priorBars: [...prior60, synthLast],
        streakState: lsState,
        preset: config.lowStreakPreset,
      });

      const openingSnap = lsDec.opening;
      if (!openingSnap) {
        return {
          prediction: basePrediction({
            stage: "preview",
            lowStreakLeg: "open0",
            twapLockedSec: lockedSec,
            twapLockedPct: lockedPct,
            twapKnown,
            spotUsd: secRes.spotNow,
            sourceUsed: secRes.sourceUsed,
            routeReason: "lowstreak_math_invalid",
          }),
          signal: null,
          routeDecision: null,
        };
      }

      // Adapt LowStreak Open25 calibrated probability into PreOpenSignal for unified L2 sweep & Guarded EV-Gate.
      const denomPhys = openingSnap.scaleHyb * Math.sqrt(13 / 3);
      const adaptedSig: PreOpenSignal = {
        version: "2.4.0",
        t: nextSlotT,
        dSec,
        k: lockedSec,
        twapKnown,
        spotNow: secRes.spotNow,
        muTwap: (lockedSec / 60) * (secRes.spotNow - twapKnown),
        correction: openingSnap.correction,
        slow: openingSnap.slow,
        scaleHyb: openingSnap.scaleHyb,
        scalePhys: openingSnap.scaleHyb,
        varFactor: 13 / 3,
        denomPhys,
        zPre: openingSnap.z,
        zPreRaw: openingSnap.z,
        azPre: openingSnap.az,
        headAgree: openingSnap.headAgree > 0 ? 1 : -1,
        oppWickRatio: openingSnap.oppWickRatio,
        flips15: openingSnap.flips15,
        prob: openingSnap.prob,
        side: openingSnap.side,
        pick: {
          side: lsDec.side,
          need: lsDec.need ?? rule.pLevels[0],
          prior: lsDec.prior,
          veto: lsDec.veto,
        },
        streakMeta,
      };

      const inActionableWindow =
        secondsToOpen >= 1 && secondsToOpen <= config.leadSec;
      const enginePreset = toEnginePreOpenPreset(config.preset);
      const routeDecision = routePreOpenOrder(adaptedSig, prewarmedMarket, {
        preset: enginePreset,
        stakeUsd: activeStakeUsd,
        maxNotionalUsd: config.preOpenMaxNotionalUsd,
        maxBuyPrice: config.maxBuyPrice,
        fokCap: config.fokCap,
        fokSweepCap: config.fokSweepCap,
        enableMaker: config.enableMaker,
        makerOffset: config.makerOffset,
        makerCancelAfterOpenSec: config.makerCancelAfterOpenSec,
        spotCancelBp: config.spotCancelBp,
        minMarketProb: config.minMarketProb,
        maxModelDivergence: config.maxModelDivergence,
        maxBookAgeSec: Math.max(2, config.maxBookAgeMs / 1000),
      });

      const route: NextSlotPrediction["route"] =
        routeDecision.route === "fok"
          ? config.preset === "fast-fak"
            ? "fak"
            : "fok"
          : routeDecision.route === "gtd"
            ? "gtd"
            : "skip";

      const readyToFire =
        inActionableWindow &&
        prewarmReady &&
        adaptedSig.pick.side !== 0 &&
        route !== "skip";

      return {
        prediction: basePrediction({
          stage: inActionableWindow ? "actionable" : "preview",
          lowStreakLeg: "open0",
          twapLockedSec: lockedSec,
          twapLockedPct: lockedPct,
          twapKnown,
          spotUsd: secRes.spotNow,
          sourceUsed: secRes.sourceUsed,
          side: adaptedSig.pick.side,
          rawSide: openingSnap.side,
          zPre: Number(openingSnap.z.toFixed(4)),
          probSpot: Number(openingSnap.prob.toFixed(4)),
          probPosterior:
            routeDecision.posteriorProb !== null
              ? Number(routeDecision.posteriorProb.toFixed(4))
              : null,
          needProb: Number(adaptedSig.pick.need.toFixed(4)),
          veto: lsDec.veto,
          route,
          routeReason: routeDecision.reason,
          bestAsk: routeDecision.bestAsk,
          vwapAsk: routeDecision.vwapAsk,
          depthUsd: Number(routeDecision.depthUsd.toFixed(2)),
          netEvCents:
            routeDecision.fokNetEdge !== null
              ? Number((routeDecision.fokNetEdge * 100).toFixed(2))
              : null,
          limitPrice: routeDecision.recommendedLimitPrice,
          prewarmed: prewarmReady,
          readyToFire,
        }),
        signal: adaptedSig,
        routeDecision,
        lowStreakDecision: lsDec,
      };
    }

    // === Engine 1: V2.4_ExecGuard (default proven pre-open engine) ===
    if (secondsToOpen >= 60 || secondsToOpen <= 0) {
      return {
        prediction: basePrediction({
          stage: secondsToOpen === 60 ? "accumulating" : "waiting",
          routeReason:
            secondsToOpen === 60
              ? "twap_accumulating_0s"
              : secondsToOpen > 60
                ? `距下轮 60s-TWAP 窗口还有 ${secondsToOpen - 60} 秒`
                : "已进入开局",
        }),
        signal: null,
        routeDecision: null,
      };
    }

    const secRes = this.signalHub.buildSecBars(nextSlotT, dSec);
    if (!secRes.ok) {
      return {
        prediction: basePrediction({
          stage: "accumulating",
          twapLockedSec: Math.max(0, 60 - secondsToOpen),
          twapLockedPct: Number(
            ((Math.max(0, 60 - secondsToOpen) / 60) * 100).toFixed(1),
          ),
          routeReason: `signal_unavailable:${secRes.reason}`,
        }),
        signal: null,
        routeDecision: null,
      };
    }

    const lockedSec = secRes.secBars.length;
    const lockedPct = Number(((lockedSec / 60) * 100).toFixed(1));
    const twapKnown =
      secRes.secBars.reduce(
        (acc, b) => acc + 0.25 * (b.o + b.h + b.l + b.c),
        0,
      ) / lockedSec;

    if (lockedSec < 10) {
      const rawSide = secRes.spotNow >= twapKnown ? 1 : -1;
      return {
        prediction: basePrediction({
          stage: "accumulating",
          twapLockedSec: lockedSec,
          twapLockedPct: lockedPct,
          twapKnown,
          spotUsd: secRes.spotNow,
          sourceUsed: secRes.sourceUsed,
          rawSide,
          routeReason: `twap_accumulating_${lockedSec}s`,
        }),
        signal: null,
        routeDecision: null,
      };
    }

    const prior60 = this.signalHub.getPrior60Bars(nextSlotT);
    if (!prior60) {
      return {
        prediction: basePrediction({
          stage: "preview",
          twapLockedSec: lockedSec,
          twapLockedPct: lockedPct,
          twapKnown,
          spotUsd: secRes.spotNow,
          sourceUsed: secRes.sourceUsed,
          routeReason: "context_60m_bars_missing",
        }),
        signal: null,
        routeDecision: null,
      };
    }

    const enginePreset = toEnginePreOpenPreset(config.preset);
    const sig = preOpenOpening(
      nextSlotT,
      prior60,
      secRes.secBars,
      streakMeta.prior,
      streakMeta,
      {
        earlyDecay:
          config.preset === "early20s" ||
          (config.preset !== "fast-fak" && secondsToOpen > 3),
      },
    );

    if (!sig) {
      return {
        prediction: basePrediction({
          stage: "preview",
          twapLockedSec: lockedSec,
          twapLockedPct: lockedPct,
          twapKnown,
          spotUsd: secRes.spotNow,
          sourceUsed: secRes.sourceUsed,
          routeReason: "preopen_math_invalid",
        }),
        signal: null,
        routeDecision: null,
      };
    }

    const inActionableWindow =
      secondsToOpen >= 1 && secondsToOpen <= config.leadSec;

    const routeDecision = routePreOpenOrder(sig, prewarmedMarket, {
      preset: enginePreset,
      stakeUsd: activeStakeUsd,
      maxNotionalUsd: config.preOpenMaxNotionalUsd,
      maxBuyPrice: config.maxBuyPrice,
      fokCap: config.fokCap,
      fokSweepCap: config.fokSweepCap,
      enableMaker: config.enableMaker,
      makerOffset: config.makerOffset,
      makerCancelAfterOpenSec: config.makerCancelAfterOpenSec,
      spotCancelBp: config.spotCancelBp,
      minMarketProb: config.minMarketProb,
      maxModelDivergence: config.maxModelDivergence,
      maxBookAgeSec: Math.max(2, config.maxBookAgeMs / 1000),
    });

    const route: NextSlotPrediction["route"] =
      routeDecision.route === "fok"
        ? config.preset === "fast-fak"
          ? "fak"
          : "fok"
        : routeDecision.route === "gtd"
          ? "gtd"
          : "skip";

    const readyToFire =
      inActionableWindow &&
      prewarmReady &&
      sig.pick.side !== 0 &&
      route !== "skip";

    return {
      prediction: basePrediction({
        stage: inActionableWindow ? "actionable" : "preview",
        twapLockedSec: lockedSec,
        twapLockedPct: lockedPct,
        twapKnown: sig.twapKnown,
        spotUsd: sig.spotNow,
        sourceUsed: secRes.sourceUsed,
        side: sig.pick.side,
        rawSide: sig.side,
        zPre: Number(sig.zPre.toFixed(4)),
        probSpot: Number(sig.prob.toFixed(4)),
        probPosterior:
          routeDecision.posteriorProb !== null
            ? Number(routeDecision.posteriorProb.toFixed(4))
            : null,
        needProb: Number(sig.pick.need.toFixed(4)),
        veto: sig.pick.veto,
        route,
        routeReason: routeDecision.reason,
        bestAsk: routeDecision.bestAsk,
        vwapAsk: routeDecision.vwapAsk,
        depthUsd: Number(routeDecision.depthUsd.toFixed(2)),
        netEvCents:
          routeDecision.fokNetEdge !== null
            ? Number((routeDecision.fokNetEdge * 100).toFixed(2))
            : null,
        limitPrice: routeDecision.recommendedLimitPrice,
        prewarmed: prewarmReady,
        readyToFire,
      }),
      signal: sig,
      routeDecision,
    };
  }

  /**
   * 1-Minute Confirmation Shield (`t + 60..68s`):
   * Triggered ONLY when:
   *   - `signalEngine === "lowstreak-20d"` and `prior >= 2` (HybridGuard K=2), OR
   *   - `signalEngine === "tianjin-trng"` with shield boost mode (`pure-shield`/`balanced-boost` prior >= 3, `low-bleed` prior >= 2).
   * Reads 61 prior bars + freshly closed 1st-minute bar `bar[slotT]` + BookCache L2
   * strictly from memory (ZERO REST calls!).
   */
  evaluateLowStreakShield60(
    slotT: number,
    config: LiveEngineConfig,
    streakMeta: StreakMeta,
    market: MarketSnapshot | null,
    activeStakeUsd = config.stakeUsd,
  ): EvaluatedShield60 | null {
    if (!engineUsesShield60(config)) return null;

    let decision: LowStreakDecision;
    let minShieldAsk = 0.01;

    if (config.signalEngine === "tianjin-trng") {
      const boostMode = config.trngBoostMode ?? "balanced-boost";
      const boostRule =
        TRNG_BOOST_PRESETS[boostMode] ?? TRNG_BOOST_PRESETS["balanced-boost"];
      if (streakMeta.prior < boostRule.shield60Prior) return null;

      const bars61 = this.signalHub.getOpening61Bars(slotT);
      const firstBar = this.signalHub.getClosedMinuteBar(slotT);
      if (!bars61 || !firstBar) return null;

      const opening = computeLowStreakOpening(slotT, bars61);
      const confirm60 = computeLowStreakConfirm60(opening, firstBar);
      if (!opening || !confirm60) return null;

      const gate = evaluateTrngShield60Gate(confirm60, boostMode);
      decision = {
        t: slotT,
        side: gate.ok ? confirm60.side : 0,
        label: gate.ok ? (confirm60.side === 1 ? "UP" : "DOWN") : "SKIP",
        leg: "rev60",
        status: gate.ok ? "signal" : "vetoed",
        veto: gate.ok ? null : gate.reason,
        prior: streakMeta.prior,
        need: boostRule.rev60MinProb,
        prob: confirm60.prob,
        z: confirm60.zRev,
        opening,
        confirm60,
      };
      minShieldAsk = boostRule.rev60MinAsk;
    } else {
      const rule = LOWSTREAK_PRESETS[config.lowStreakPreset];
      if (streakMeta.prior < rule.switchPrior) return null;

      const bars61 = this.signalHub.getOpening61Bars(slotT);
      const firstBar = this.signalHub.getClosedMinuteBar(slotT);
      if (!bars61 || !firstBar) return null;

      decision = evaluateLowStreakSlot({
        t: slotT,
        priorBars: bars61,
        firstBar,
        streakState: toLowStreakState(streakMeta),
        preset: config.lowStreakPreset,
      });
    }

    if (decision.side === 0 || !decision.confirm60) {
      return {
        decision,
        fillable: false,
        side: 1,
        limitPrice: config.shieldMaxBuyPrice,
        bestAsk: null,
        vwapAsk: null,
        depthUsd: 0,
        netEvCents: null,
        reason: decision.veto ?? "shield_vetoed",
      };
    }

    const side = decision.side as Direction;
    const cap = config.shieldMaxBuyPrice;
    if (!market) {
      return {
        decision,
        fillable: false,
        side,
        limitPrice: cap,
        bestAsk: null,
        vwapAsk: null,
        depthUsd: 0,
        netEvCents: null,
        reason: "shield_book_missing",
      };
    }

    const sideBook = side === 1 ? market.up : market.down;
    const bestAsk = sideBook.asks[0]?.price ?? null;
    if (bestAsk === null || bestAsk < minShieldAsk - 1e-9 || bestAsk > cap + 1e-9) {
      return {
        decision,
        fillable: false,
        side,
        limitPrice: cap,
        bestAsk,
        vwapAsk: null,
        depthUsd: 0,
        netEvCents: null,
        reason:
          bestAsk !== null && bestAsk < minShieldAsk - 1e-9
            ? `shield_ask_below_min (${(bestAsk * 100).toFixed(1)}¢ < ${(minShieldAsk * 100).toFixed(0)}¢)`
            : `shield_ask_above_cap (${bestAsk !== null ? (bestAsk * 100).toFixed(1) + "¢" : "—"} > ${(cap * 100).toFixed(0)}¢)`,
      };
    }

    const sweep = estimateSweepFromAsks(sideBook.asks, activeStakeUsd, cap);
    if (!sweep.fillable || sweep.vwapAsk === null) {
      return {
        decision,
        fillable: false,
        side,
        limitPrice: cap,
        bestAsk,
        vwapAsk: sweep.vwapAsk,
        depthUsd: Number(sweep.depthUsdWithinCap.toFixed(2)),
        netEvCents: null,
        reason: `shield_insufficient_depth ($${sweep.depthUsdWithinCap.toFixed(1)} < $${activeStakeUsd})`,
      };
    }

    const feeRate = market.fee?.rate ?? 0.05;
    const feePerShare = polymarketTakerFee(sweep.vwapAsk, feeRate);
    const netEv = decision.confirm60.prob - sweep.vwapAsk - feePerShare;
    return {
      decision,
      fillable: true,
      side,
      limitPrice: cap,
      bestAsk,
      vwapAsk: Number(sweep.vwapAsk.toFixed(4)),
      depthUsd: Number(sweep.depthUsdWithinCap.toFixed(2)),
      netEvCents: Number((netEv * 100).toFixed(2)),
      reason: "shield_confirm60_ready",
    };
  }
}

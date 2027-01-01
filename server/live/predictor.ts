import {
  bayesianPosteriorProb,
  opening,
  polymarketTakerFee,
  preOpenOpening,
  routeOrder,
  routePreOpenOrder,
} from "../../shared/engine";
import {
  evaluateLowStreakSlot,
  LOWSTREAK_PRESETS,
  synthesizeOpeningLastBar,
  type LowStreakDecision,
  type LowStreakState,
} from "../../shared/lowstreak-20d";
import type {
  Direction,
  MarketSnapshot,
  Opening,
  PreOpenPreset,
  PreOpenRouteDecision,
  PreOpenSignal,
  StreakMeta,
} from "../../shared/pulse";
import type {
  LiveEngineConfig,
  NextSlotPrediction,
  NextSlotTrngSummary,
  TrngSignalRecord,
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
  trngRoute?: TrngRouteDecision | null;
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

function summarizeTrng(rec: TrngSignalRecord): NextSlotTrngSummary {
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
  };
}

function evaluateTrngBookRoute(
  side: Direction,
  market: MarketSnapshot | null,
  config: LiveEngineConfig,
  activeStakeUsd: number,
): TrngRouteDecision {
  const cap = config.trngMaxBuyPrice;
  if (!market) {
    return {
      route: "skip",
      side,
      limitPrice: cap,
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
      limitPrice: cap,
      bestAsk: null,
      vwapAsk: null,
      depthUsd: 0,
      reason: "trng_empty_asks",
    };
  }
  if (bestAsk > cap + 1e-9) {
    return {
      route: "skip",
      side,
      limitPrice: cap,
      bestAsk,
      vwapAsk: null,
      depthUsd: 0,
      reason: `trng_ask_above_cap (${(bestAsk * 100).toFixed(1)}¢ > ${(cap * 100).toFixed(0)}¢)`,
    };
  }
  const sweep = estimateSweepFromAsks(sideBook.asks, activeStakeUsd, cap);
  const useFak = config.preset === "fast-fak";
  const ok = useFak ? sweep.filledShares > 0 : sweep.fillable;
  if (!ok || sweep.vwapAsk === null) {
    return {
      route: "skip",
      side,
      limitPrice: cap,
      bestAsk,
      vwapAsk: sweep.vwapAsk,
      depthUsd: Number(sweep.depthUsdWithinCap.toFixed(2)),
      reason: `trng_insufficient_depth ($${sweep.depthUsdWithinCap.toFixed(1)} < $${activeStakeUsd})`,
    };
  }
  return {
    route: useFak ? "fak" : "fok",
    side,
    limitPrice: cap,
    bestAsk,
    vwapAsk: Number(sweep.vwapAsk.toFixed(4)),
    depthUsd: Number(sweep.depthUsdWithinCap.toFixed(2)),
    reason: useFak ? "trng_fast_fak_ready" : "trng_fok_ready",
  };
}

/**
 * Advance Next-Slot Predictor (Live Engine v3.1):
 * Supports all 3 first-class signal engines strictly in memory (<0.2ms, ZERO network calls):
 *   1. `v24`: V2.4_ExecGuard calibrated 1s running 60s-TWAP + Guarded EV-Gate (default).
 *   2. `lowstreak-20d`: Pulse5-LowStreak-20D HybridGuard K=2 (prior<2 opening/pre-open, prior>=2 t+60s shield).
 *   3. `tianjin-trng`: Pulse5-TianjinTRNG slot-locked true-random (minute clock + Tianjin max temp + prewarmed drand/BTC + 256-bit OS CSPRNG).
 */
export class AdvancePredictor {
  constructor(
    private readonly signalHub: SignalHub,
    private readonly trngPrewarmer?: TrngEntropyPrewarmer,
  ) {}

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

    // === Engine 3: Pulse5-TianjinTRNG (Pre-warmed external factors + OS CSPRNG, 0 hot-path REST!) ===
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
      if (secondsToOpen > 60 || secondsToOpen <= 0) {
        const st = this.trngPrewarmer.snapshot(!!spot);
        return {
          prediction: basePrediction({
            stage: "waiting",
            routeReason:
              secondsToOpen > 60
                ? `距下轮真随机锁轮还有 ${secondsToOpen - 60} 秒（天津最高温 ${st.tianjinForecastMaxTempC ?? "—"}°C · ${st.activeSourceCount} 源在线）`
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
      const trngSummary = summarizeTrng(trngRec);
      const lockedSec = Math.max(0, 60 - secondsToOpen);
      const lockedPct = Number(((lockedSec / 60) * 100).toFixed(1));
      const inActionableWindow =
        secondsToOpen >= 1 && secondsToOpen <= config.leadSec;
      const trngRoute = evaluateTrngBookRoute(
        trngRec.side,
        prewarmedMarket,
        config,
        activeStakeUsd,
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
          routeReason: trngRoute.reason,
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
   * Post-open single-shot FOK fallback (evaluated strictly once at t + 0..6s if pre-open did not fire,
   * using already pre-warmed BookCache with ZERO blocking REST calls).
   */
  evaluatePostOpenFallback(
    slotT: number,
    config: LiveEngineConfig,
    streakMeta: StreakMeta,
    market: MarketSnapshot | null,
    activeStakeUsd = config.stakeUsd,
    nowMs = Date.now(),
  ): {
    opening: Opening | null;
    route: ReturnType<typeof routeOrder> | null;
    lowStreakFallback?: {
      decision: LowStreakDecision;
      side: Direction;
      limitPrice: number;
      netEvCents: number | null;
      reason: string;
    } | null;
    trngFallback?: {
      record: TrngSignalRecord;
      route: TrngRouteDecision;
    } | null;
  } {
    if (config.signalEngine === "tianjin-trng") {
      if (!this.trngPrewarmer) return { opening: null, route: null };
      const spot = this.signalHub.latestSpot();
      const record = this.trngPrewarmer.getOrLockSlotSignal(slotT, nowMs, spot);
      const trngRoute = evaluateTrngBookRoute(
        record.side,
        market,
        config,
        activeStakeUsd,
      );
      return {
        opening: null,
        route: null,
        trngFallback: { record, route: trngRoute },
      };
    }

    if (config.signalEngine === "lowstreak-20d") {
      const rule = LOWSTREAK_PRESETS[config.lowStreakPreset];
      if (streakMeta.prior >= rule.switchPrior) {
        // Defer to evaluateLowStreakShield60 at t + 60s!
        return { opening: null, route: null };
      }
      const bars61 = this.signalHub.getOpening61Bars(slotT);
      if (!bars61 || !market) return { opening: null, route: null };
      const decision = evaluateLowStreakSlot({
        t: slotT,
        priorBars: bars61,
        streakState: toLowStreakState(streakMeta),
        preset: config.lowStreakPreset,
      });
      if (decision.side === 0 || !decision.opening) {
        return { opening: null, route: null };
      }
      const side = decision.side as Direction;
      const sideBook = side === 1 ? market.up : market.down;
      const bestAsk = sideBook.asks[0]?.price ?? null;
      const bestBid = sideBook.bids[0]?.price ?? null;
      if (bestAsk === null || bestAsk > config.maxBuyPrice + 1e-9) {
        return { opening: null, route: null };
      }
      const marketProb =
        bestBid !== null ? 0.5 * (bestBid + bestAsk) : bestAsk;
      if (marketProb < 0.54 || decision.opening.prob - marketProb > 0.12) {
        return { opening: null, route: null };
      }
      const sweep = estimateSweepFromAsks(
        sideBook.asks,
        activeStakeUsd,
        config.maxBuyPrice,
      );
      if (!sweep.fillable || sweep.vwapAsk === null) {
        return { opening: null, route: null };
      }
      const feeRate = market.fee?.rate ?? 0.05;
      const posterior = bayesianPosteriorProb(
        decision.opening.prob,
        marketProb,
        0.45,
      );
      const netEdge =
        posterior - sweep.vwapAsk - polymarketTakerFee(sweep.vwapAsk, feeRate);
      if (netEdge < 0) return { opening: null, route: null };
      return {
        opening: null,
        route: null,
        lowStreakFallback: {
          decision,
          side,
          limitPrice: config.maxBuyPrice,
          netEvCents: Number((netEdge * 100).toFixed(2)),
          reason: "lowstreak_open_fok_ok",
        },
      };
    }

    const bars61 = this.signalHub.getOpening61Bars(slotT);
    if (!bars61) return { opening: null, route: null };
    const snap = opening(
      slotT,
      bars61,
      {
        strict: streakMeta.prior,
        normal: streakMeta.prior,
        base: streakMeta.prior,
      },
      {
        strict: streakMeta,
        normal: streakMeta,
        base: streakMeta,
      },
    );
    if (!snap || snap.picks[config.mode].side === 0) {
      return { opening: snap, route: null };
    }
    const route = routeOrder(snap, config.mode, market, {
      routerMode: "fok",
      stakeUsd: activeStakeUsd,
      maxBuyPrice: config.maxBuyPrice,
      minEdgeFok: 0.0,
      minMarketProb: 0.54,
      maxModelDivergence: 0.12,
      maxBookAgeSec: Math.max(2, config.maxBookAgeMs / 1000),
    });
    return { opening: snap, route };
  }

  /**
   * LowStreak-20D HybridGuard K=2 1-Minute Confirmation Shield (`t + 60..68s`):
   * Triggered ONLY when `signalEngine === "lowstreak-20d"` and `prior >= 2`.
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
    if (config.signalEngine !== "lowstreak-20d") return null;
    const rule = LOWSTREAK_PRESETS[config.lowStreakPreset];
    if (streakMeta.prior < rule.switchPrior) return null;

    const bars61 = this.signalHub.getOpening61Bars(slotT);
    const firstBar = this.signalHub.getClosedMinuteBar(slotT);
    if (!bars61 || !firstBar) return null;

    const decision = evaluateLowStreakSlot({
      t: slotT,
      priorBars: bars61,
      firstBar,
      streakState: toLowStreakState(streakMeta),
      preset: config.lowStreakPreset,
    });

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
    if (bestAsk === null || bestAsk > cap + 1e-9) {
      return {
        decision,
        fillable: false,
        side,
        limitPrice: cap,
        bestAsk,
        vwapAsk: null,
        depthUsd: 0,
        netEvCents: null,
        reason: `shield_ask_above_cap (${bestAsk !== null ? (bestAsk * 100).toFixed(1) + "¢" : "—"} > ${(cap * 100).toFixed(0)}¢)`,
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

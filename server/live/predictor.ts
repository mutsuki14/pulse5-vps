import {
  opening,
  preOpenOpening,
  routeOrder,
  routePreOpenOrder,
} from "../../shared/engine";
import type {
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
} from "../../shared/live-v3";
import type { SignalHub } from "./signal-hub";

export type EvaluatedPreOpen = {
  prediction: NextSlotPrediction;
  signal: PreOpenSignal | null;
  routeDecision: PreOpenRouteDecision | null;
};

export function toEnginePreOpenPreset(
  preset: LiveEngineConfig["preset"],
): PreOpenPreset {
  if (preset === "early20s") return "early20s";
  if (preset === "fast-fak") return "route1a";
  return "route3b";
}

/**
 * Advance Next-Slot Predictor:
 * - Continuously predicts the upcoming 5-minute slot `t_next` during `[t_next - 60s, t_next)`
 *   BEFORE the current slot closes, using strictly causal 1s running 60s-TWAP math from
 *   V2.4 `shared/engine.ts` (`preOpenOpening` + `routePreOpenOrder`).
 * - Pure in-memory calculation (<0.15ms): ZERO network calls.
 */
export class AdvancePredictor {
  constructor(private readonly signalHub: SignalHub) {}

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

    const basePrediction = (
      overrides: Partial<NextSlotPrediction>,
    ): NextSlotPrediction => ({
      slotT: nextSlotT,
      slotEndT: nextSlotT + 300,
      nowMs,
      secondsToOpen,
      stage: "waiting",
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

    // Outside the final 59s accumulated TWAP window: show live pre-warm readiness & countdown.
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

    // First 9 seconds of the 60s TWAP window: show accumulating drift preview.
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
   * High-purity V2.2-T1 FOK-only post-open fallback (evaluated strictly once right after open
   * if pre-open didn't fire, using the already pre-warmed BookCache with ZERO blocking REST).
   */
  evaluatePostOpenFallback(
    slotT: number,
    config: LiveEngineConfig,
    streakMeta: StreakMeta,
    market: MarketSnapshot | null,
    activeStakeUsd = config.stakeUsd,
  ): {
    opening: Opening | null;
    route: ReturnType<typeof routeOrder> | null;
  } {
    const bars61 = this.signalHub.getOpening61Bars(slotT);
    if (!bars61) return { opening: null, route: null };
    const snap = opening(
      slotT,
      bars61,
      { strict: streakMeta.prior, normal: streakMeta.prior, base: streakMeta.prior },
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
      routerMode: "fok", // V2.4 proven T1 FOK-only fallback (no 45s GTD drag!)
      stakeUsd: activeStakeUsd,
      maxBuyPrice: config.maxBuyPrice,
      minEdgeFok: 0.0,
      minMarketProb: 0.54,
      maxModelDivergence: 0.12,
      maxBookAgeSec: Math.max(2, config.maxBookAgeMs / 1000),
    });
    return { opening: snap, route };
  }
}

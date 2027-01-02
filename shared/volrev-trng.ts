/**
 * Pulse5-VolRev-TRNG v1.0.0 — Pure Shared Module (Zero Node Dependencies).
 *
 * Combines:
 *   1) Large-Volatility / 15m Cumulative Exhaustion Reversal (Polymarket 60s-TWAP Native)
 *      - Detects single-5m or 15m-cumulative / consecutive same-direction shock using
 *        adaptive basis points (bp) & rolling 1h 5m-return sigma (12 prior 5m bars).
 *      - Confirms last-1m exhaustion (`domDir * prevHeadTwapBp <= -exhaustHeadBp`)
 *        so we NEVER catch a mechanical 60s-TWAP sprint knife.
 *   2) Small-Volatility Fallback to Pulse5-TianjinTRNG
 *      - Uses balanced anti-adverse-selection price band (default 45c..55c) to avoid
 *        filtering out winning trend asks while filling toxic <45c counter-trend asks.
 *   3) Sprint / Mid Gray Zone Protection (skip in `volrev-pro`, off in `volrev-allweather`).
 *
 * Strictly causal (zero lookahead), synchronous in-memory (<0.05ms, 0 REST calls),
 * bit-exact parity with research prototype `Pulse5-VolRev-TRNG/volrev-trng.mjs`.
 */

import type { Bar, Direction, Signal } from "./pulse";
import type { TrngSignalRecord } from "./tianjin-trng";

export const VOLREV_TRNG_VERSION = "1.0.0" as const;

export type VolRevPreset = "volrev-pro" | "volrev-pure" | "volrev-allweather";

export type VolRevPresetRule = {
  readonly id: VolRevPreset;
  readonly label: string;
  readonly singleBigBp: number;
  readonly singleBigZ: number;
  readonly cum3BigBp: number;
  readonly cum3BigZ: number;
  readonly cumSameMinRun: number;
  readonly cumSameBigBp: number;
  readonly exhaustHeadBp: number;
  readonly enableTrng: boolean;
  readonly trngSmallSingleBp: number;
  readonly trngSmallCum3Bp: number;
  readonly trngAllowGrayZone: boolean;
  readonly revPriceBand: readonly [number, number];
  readonly trngPriceBand: readonly [number, number];
};

export const VOLREV_PRESETS: Readonly<Record<VolRevPreset, VolRevPresetRule>> =
  Object.freeze({
    "volrev-pure": Object.freeze({
      id: "volrev-pure",
      label: "VolRev-Pure（严选累计大波动衰竭反转 · 纯正EV）",
      singleBigBp: 18.0,
      singleBigZ: 1.6,
      cum3BigBp: 28.0,
      cum3BigZ: 1.6,
      cumSameMinRun: 2,
      cumSameBigBp: 28.0,
      exhaustHeadBp: 1.8,
      enableTrng: false,
      trngSmallSingleBp: 0.0,
      trngSmallCum3Bp: 0.0,
      trngAllowGrayZone: false,
      revPriceBand: Object.freeze([0.45, 0.7] as const),
      trngPriceBand: Object.freeze([0.45, 0.55] as const),
    }),
    "volrev-pro": Object.freeze({
      id: "volrev-pro",
      label:
        "VolRev-Pro（三区推荐：累计大波动衰竭反转 + 冲刺灰区观望 + 小波均衡天津天气）",
      singleBigBp: 15.0,
      singleBigZ: 1.5,
      cum3BigBp: 25.0,
      cum3BigZ: 1.5,
      cumSameMinRun: 2,
      cumSameBigBp: 25.0,
      exhaustHeadBp: 1.5,
      enableTrng: true,
      trngSmallSingleBp: 8.0,
      trngSmallCum3Bp: 18.0,
      trngAllowGrayZone: false,
      revPriceBand: Object.freeze([0.45, 0.7] as const),
      trngPriceBand: Object.freeze([0.45, 0.55] as const),
    }),
    "volrev-allweather": Object.freeze({
      id: "volrev-allweather",
      label:
        "VolRev-AllWeather（全天候双轨：大波动衰竭反转 + 其余全走均衡天津天气）",
      singleBigBp: 15.0,
      singleBigZ: 1.5,
      cum3BigBp: 25.0,
      cum3BigZ: 1.5,
      cumSameMinRun: 2,
      cumSameBigBp: 25.0,
      exhaustHeadBp: 1.5,
      enableTrng: true,
      trngSmallSingleBp: 9999.0,
      trngSmallCum3Bp: 9999.0,
      trngAllowGrayZone: true,
      revPriceBand: Object.freeze([0.45, 0.7] as const),
      trngPriceBand: Object.freeze([0.45, 0.55] as const),
    }),
  });

export type VolRevLiveLastMinute = {
  spotNow: number;
  twapLast1: number;
};

export type VolRevFeatures = {
  slotT: number;
  sig12Bp: number;
  prevDUsd: number;
  prevDBp: number;
  prevZ: number;
  net3Bp: number;
  net3Z: number;
  runLen: number;
  runDir: Direction;
  cumSameBp: number;
  prevHeadTwapBp: number;
};

export type VolRevRegime = "reversal" | "trng" | "skip";

export type VolRevTriggerKind =
  | "insufficient_history"
  | "cum3_exhaustion"
  | "run_cum_exhaustion"
  | "single_exhaustion"
  | "small_vol_trng"
  | "allweather_trng"
  | "sprint_gray_skip"
  | "mid_gray_skip";

export type VolRevDecision = {
  regime: VolRevRegime;
  regimeCode: 0 | 1 | 2;
  side: Signal;
  label: "UP" | "DOWN" | "SKIP" | "PENDING_TRNG";
  triggerKind: VolRevTriggerKind;
  domDir: Signal;
  alignedHeadBp: number | null;
  priceBand: readonly [number, number] | null;
  reason: string;
  trng?: TrngSignalRecord | null;
  features: VolRevFeatures | null;
};

/**
 * Aggregate strictly closed 1m OHLC bars aligned to 5m boundaries prior to `slotT`.
 * Requires at least 13 complete prior 5m bars (`[slotT - 3900 .. slotT - 60]`),
 * ideally 20 prior 5m bars (100 1m bars) for exact long run-length tracking.
 *
 * When `liveLastMinute` is supplied (pre-open t-2s causal snapshot), the immediately
 * prior 5m bar's final 1m close and 60s-TWAP are substituted causally from live 1s bars.
 */
export function computeVolRevFeatures(
  slotT: number,
  bars1m: readonly Pick<Bar, "t" | "o" | "h" | "l" | "c">[],
  liveLastMinute: VolRevLiveLastMinute | null = null,
): VolRevFeatures | null {
  if (!Array.isArray(bars1m) || bars1m.length < 65) return null;
  const map = new Map<number, Pick<Bar, "t" | "o" | "h" | "l" | "c">>();
  for (const b of bars1m) {
    if (b && Number.isFinite(b.t) && b.o > 0 && b.c > 0 && b.h >= b.l) {
      map.set(b.t, b);
    }
  }

  // Collect contiguous 5m bars ending at [slotT - 300 .. slotT - 60], walking backwards up to 20 bars.
  const bars5m: Array<{
    startT: number;
    o5: number;
    c5: number;
    dUsd: number;
    dBp: number;
    twapLast1: number;
  }> = [];

  for (let k = 1; k <= 20; k++) {
    const startT = slotT - 300 * k;
    const b0 = map.get(startT);
    const b1 = map.get(startT + 60);
    const b2 = map.get(startT + 120);
    const b3 = map.get(startT + 180);
    const b4 = map.get(startT + 240);
    if (!b0 || !b1 || !b2 || !b3 || !b4) {
      if (k <= 13) return null; // Need at least 13 contiguous 5m bars (1 prior + 12 baseline vol)
      break;
    }
    const o5 = b0.o;
    let c5 = b4.c;
    let twapLast1 = 0.25 * (b4.o + b4.h + b4.l + b4.c);
    if (
      k === 1 &&
      liveLastMinute &&
      Number.isFinite(liveLastMinute.spotNow) &&
      liveLastMinute.spotNow > 0 &&
      Number.isFinite(liveLastMinute.twapLast1) &&
      liveLastMinute.twapLast1 > 0
    ) {
      c5 = liveLastMinute.spotNow;
      twapLast1 = liveLastMinute.twapLast1;
    }
    const dUsd = c5 - o5;
    const dBp = (dUsd / o5) * 10000.0;
    bars5m.push({ startT, o5, c5, dUsd, dBp, twapLast1 });
  }
  if (bars5m.length < 13) return null;

  // bars5m[0] is bar i-1 (immediately prior 5m bar)
  // bars5m[1..12] are the 12 baseline 5m bars strictly before bar i-1 ([i-13 .. i-2])
  let sumBp2 = 0.0;
  for (let j = 1; j <= 12; j++) {
    sumBp2 += bars5m[j].dBp * bars5m[j].dBp;
  }
  const sig12Bp = Math.sqrt(Math.max(1e-8, sumBp2 / 12.0));

  const prev = bars5m[0];
  const prevDBp = prev.dBp;
  const prevDUsd = prev.dUsd;
  const prevZ = sig12Bp > 0 ? prevDBp / sig12Bp : 0.0;
  const prevHeadTwapBp = ((prev.c5 - prev.twapLast1) / prev.twapLast1) * 10000.0;

  // 3-bar (15m) net cumulative move: C[i-1] - O[i-3]
  const bar3Open = bars5m[2].o5;
  const net3Bp = ((prev.c5 - bar3Open) / bar3Open) * 10000.0;
  const net3Z = sig12Bp > 0 ? net3Bp / (sig12Bp * Math.sqrt(3.0)) : 0.0;

  // Consecutive same-direction run length & cumulative bp ending at bar i-1
  const runDir: Direction = prevDUsd >= 0.0 ? 1 : -1;
  let runLen = 1;
  let cumSameBp = prevDBp;
  for (let j = 1; j < bars5m.length; j++) {
    const s: Direction = bars5m[j].dUsd >= 0.0 ? 1 : -1;
    if (s === runDir) {
      runLen += 1;
      cumSameBp += bars5m[j].dBp;
    } else {
      break;
    }
  }

  return {
    slotT,
    sig12Bp,
    prevDUsd,
    prevDBp,
    prevZ,
    net3Bp,
    net3Z,
    runLen,
    runDir,
    cumSameBp,
    prevHeadTwapBp,
  };
}

/**
 * Evaluate Pulse5-VolRev-TRNG decision strictly synchronously in memory (<0.05ms, 0 REST).
 */
export function evaluateVolRevTrng(
  feat: VolRevFeatures | null,
  presetOrCfg: VolRevPreset | VolRevPresetRule = "volrev-pro",
  trngProvider: (() => TrngSignalRecord | null) | null = null,
  bandOverrides?: {
    revPriceBand?: readonly [number, number];
    trngPriceBand?: readonly [number, number];
  },
): VolRevDecision {
  const cfg =
    typeof presetOrCfg === "string"
      ? (VOLREV_PRESETS[presetOrCfg] ?? VOLREV_PRESETS["volrev-pro"])
      : presetOrCfg;
  const revBand = bandOverrides?.revPriceBand ?? cfg.revPriceBand;
  const trngBand = bandOverrides?.trngPriceBand ?? cfg.trngPriceBand;

  if (!feat) {
    return {
      regime: "skip",
      regimeCode: 0,
      side: 0,
      label: "SKIP",
      triggerKind: "insufficient_history",
      domDir: 0,
      alignedHeadBp: null,
      priceBand: null,
      reason: "insufficient_1m_history",
      features: null,
    };
  }

  const absD1 = Math.abs(feat.prevDBp);
  const absZ1 = Math.abs(feat.prevZ);
  const absCum3 = Math.abs(feat.net3Bp);
  const absCum3Z = Math.abs(feat.net3Z);
  const absSame = Math.abs(feat.cumSameBp);

  const useNet3 = absCum3 >= cfg.cum3BigBp || absCum3Z >= cfg.cum3BigZ;
  const useSame =
    !useNet3 && feat.runLen >= cfg.cumSameMinRun && absSame >= cfg.cumSameBigBp;
  const bigCum = useNet3 || useSame;
  const bigSingle = absD1 >= cfg.singleBigBp || absZ1 >= cfg.singleBigZ;
  const bigAny = bigCum || bigSingle;

  const domVal = useNet3
    ? feat.net3Bp
    : useSame
      ? feat.cumSameBp
      : feat.prevDBp;
  const domDir: Direction = domVal >= 0.0 ? 1 : -1;

  const alignedHead = domDir * feat.prevHeadTwapBp;
  const exhausted = alignedHead <= -cfg.exhaustHeadBp;

  if (bigAny && exhausted) {
    const revSide: Direction = domDir === 1 ? -1 : 1;
    return {
      regime: "reversal",
      regimeCode: 1,
      side: revSide,
      label: revSide === 1 ? "UP" : "DOWN",
      triggerKind: useNet3
        ? "cum3_exhaustion"
        : useSame
          ? "run_cum_exhaustion"
          : "single_exhaustion",
      domDir,
      alignedHeadBp: alignedHead,
      priceBand: revBand,
      reason: `大波动${domDir > 0 ? "暴涨" : "暴跌"}后末1m已回吐(${alignedHead.toFixed(2)}bp≤-${cfg.exhaustHeadBp}bp)→押反转${revSide > 0 ? "UP" : "DOWN"}`,
      features: feat,
    };
  }

  let useTrng = false;
  if (cfg.enableTrng) {
    if (cfg.trngAllowGrayZone) {
      useTrng = true;
    } else if (
      !bigAny &&
      absD1 < cfg.trngSmallSingleBp &&
      absCum3 < cfg.trngSmallCum3Bp
    ) {
      useTrng = true;
    }
  }

  if (useTrng) {
    const trng = typeof trngProvider === "function" ? trngProvider() : null;
    return {
      regime: "trng",
      regimeCode: 2,
      side: trng ? trng.side : 0,
      label: trng ? trng.label : "PENDING_TRNG",
      triggerKind: bigAny ? "allweather_trng" : "small_vol_trng",
      domDir,
      alignedHeadBp: alignedHead,
      priceBand: trngBand,
      reason: bigAny
        ? `全天候非衰竭区间(|d1|=${absD1.toFixed(1)}bp)→启用天津天气真随机(均衡区间 ${(trngBand[0] * 100).toFixed(0)}-${(trngBand[1] * 100).toFixed(0)}¢)`
        : `小波动区间(|d1|=${absD1.toFixed(1)}bp, |cum3|=${absCum3.toFixed(1)}bp)→启用天津天气真随机(均衡区间 ${(trngBand[0] * 100).toFixed(0)}-${(trngBand[1] * 100).toFixed(0)}¢)`,
      trng,
      features: feat,
    };
  }

  return {
    regime: "skip",
    regimeCode: 0,
    side: 0,
    label: "SKIP",
    triggerKind: bigAny ? "sprint_gray_skip" : "mid_gray_skip",
    domDir,
    alignedHeadBp: alignedHead,
    priceBand: null,
    reason: bigAny
      ? `大波动末1m仍在冲刺(head=${alignedHead.toFixed(2)}bp)→跳过不接飞刀`
      : `中度波动过渡区(|d1|=${absD1.toFixed(1)}bp)→观望`,
    features: feat,
  };
}

/**
 * Evaluate whether a Polymarket ask price falls inside the regime's anti-adverse-selection band.
 */
export function isAskInBand(
  askPrice: number,
  priceBand: readonly [number, number] | null | undefined,
): boolean {
  if (!priceBand || !Number.isFinite(askPrice)) return false;
  return askPrice >= priceBand[0] - 1e-9 && askPrice <= priceBand[1] + 1e-9;
}

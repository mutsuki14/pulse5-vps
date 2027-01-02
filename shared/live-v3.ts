import type { Direction, Signal, StreakSource } from "./pulse";
import type { LowStreakPreset } from "./lowstreak-20d";
import type {
  TrngBoostLeg,
  TrngBoostMode,
  TrngStatusSnapshot,
} from "./tianjin-trng";
import { TRNG_BOOST_PRESETS } from "./tianjin-trng";
import type { VolRevPreset, VolRevRegime } from "./volrev-trng";

export type { LowStreakPreset } from "./lowstreak-20d";
export type {
  TrngBoostLeg,
  TrngBoostMode,
  TrngSignalRecord,
  TrngStatusSnapshot,
} from "./tianjin-trng";
export type { VolRevPreset, VolRevRegime } from "./volrev-trng";

export const LIVE_ENGINE_VERSION = "3.6.0" as const;

export type SignalEngineId =
  | "v24"
  | "lowstreak-20d"
  | "volrev-trng"
  | "tianjin-trng";

export type ProvisionalSettlementMode =
  | "local_guarded"
  | "local_always"
  | "official_only";

export const LADDER_STEPS = 8 as const;

export type LadderStep = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

export type EightTierStakes = [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

export type LadderStatus = "ready" | "settling" | "locked";

export type LadderState = {
  status: LadderStatus;
  currentStep: LadderStep;
  currentStakeUsd: number;
  lastOrderId: string | null;
  lastSlotT: number | null;
  lastStep: LadderStep | null;
  lastOutcome: "win" | "loss" | "pending" | null;
  /** True when the current step/status is provisionally advanced from local 60s-TWAP while awaiting official Chainlink. */
  provisional?: boolean;
  /** Signed local 60s-TWAP delta in bps used for the provisional evaluation (+ = UP, - = DOWN). */
  provisionalDeltaBp?: number | null;
  /** Effective confidence guard in bps (base + 2.5 * remStd) applied in `local_guarded` mode. */
  provisionalGuardBp?: number | null;
  /** Seconds remaining until official slot close when provisionally evaluated. */
  provisionalRemainingSec?: number | null;
  /** True when the current active step was manually pinned via Pause & Adjust and not yet superseded by a new order. */
  manualOverride?: boolean;
  /** Epoch ms when the manual ladder step pin was applied. */
  manualOverrideAtMs?: number | null;
  reason: string;
};

export type ExecutionMode = "paper" | "live";

export type LivePreset = "fast-hybrid" | "early20s" | "fast-fak";

export type OrderChannel =
  | "preopen_fok"
  | "preopen_fak"
  | "preopen_maker"
  | "shield_fok";

export type OrderExecutionStatus =
  | "intent"
  | "submitted"
  | "resting"
  | "partial"
  | "filled"
  | "canceled"
  | "rejected"
  | "unknown"
  | "aborted";

export type EnginePhase =
  | "idle"
  | "preparing"
  | "prepared"
  | "running"
  | "paused"
  | "killed"
  | "stopped";

export type FeedSourceId = "coinbase" | "kraken" | "bitstamp" | "binance_1s";

export type LiveEngineConfig = {
  /** Paper/Shadow mode is the mandatory safe default; Live requires explicit unlock + session grant. */
  executionMode: ExecutionMode;
  /** First-class signal engine: proven V2.4 (default), LowStreak-20D, VolRev-TRNG, or TianjinTRNG. */
  signalEngine: SignalEngineId;
  /** Preset for LowStreak-20D HybridGuard K=2 (`hybrid-quality` default, `hybrid-floor20`, `hybrid-balanced`). */
  lowStreakPreset: LowStreakPreset;
  /** Dedicated max buy price for LowStreak-20D 2+ consecutive-loss t+60s confirmation shield (0.60..0.96, default 0.90). */
  shieldMaxBuyPrice: number;
  /** Preset for VolRev-TRNG (`volrev-pro` default, `volrev-pure`, `volrev-allweather`). */
  volRevPreset: VolRevPreset;
  /** Dedicated min buy price for VolRev-TRNG exhaustion reversal orders (0.05..0.80, default 0.45). */
  volRevMinBuyPrice: number;
  /** Dedicated max buy price for VolRev-TRNG exhaustion reversal orders (0.50..0.90, default 0.70). */
  volRevMaxBuyPrice: number;
  /** Dedicated min buy price for TianjinTRNG & VolRev TRNG fallback balanced band (0.05..0.80, default 0.45). */
  trngMinBuyPrice: number;
  /** Dedicated max buy price for classic/early45 TianjinTRNG & VolRev TRNG fallback balanced band (0.50..0.85, default 0.55). */
  trngMaxBuyPrice: number;
  /** Boost mode for standalone TianjinTRNG (`balanced-boost` default, `pure-shield`, `low-bleed`, `early45`, `classic`). */
  trngBoostMode: TrngBoostMode;
  /** Dedicated max buy price for TianjinTRNG boost modes (`balanced-boost`/`pure-shield`/`low-bleed`, 0.55..0.85, default 0.72). */
  trngBoostMaxBuyPrice: number;
  preset: LivePreset;
  /** Seconds before next 5m boundary to begin actionable pre-open scanning (1..20). */
  leadSec: number;
  /**
   * Eight user-configurable principal tiers in USD (Step 1..8).
   * Safe default is 8 equal tiers ($10 × 8) — never pre-configured to escalate on loss.
   * On official win -> reset to Step 1; on official loss -> advance to next step.
   */
  stakesUsd: EightTierStakes;
  /** Convenience alias mirroring Step 1 (`stakesUsd[0]`). */
  stakeUsd: number;
  /** Whether a loss at Step 8 automatically cycles back to Step 1 (default false: lock & pause). */
  cycleAfterEight: boolean;
  /** Hard pre-open shallow-book notional cap in USD (default $150). */
  preOpenMaxNotionalUsd: number;
  /** Maximum acceptable buy price (0.50..0.85, default 0.76). */
  maxBuyPrice: number;
  /** Daily cumulative spend cap in USD. */
  dailySpendCapUsd: number;
  /** Hard daily realized loss stop in USD (halts new entries when hit). */
  dailyLossLimitUsd: number;
  /** Maximum unsettled concurrent open exposure in USD. */
  maxOpenExposureUsd: number;
  /** Pause trading after N consecutive execution losses (0 = rely on Step-8 lock / model anti-streak). */
  maxConsecutiveLosses: number;
  /** Anti-streak source: execution receipts with 2h decay (default), spot, or dual-lock. */
  streakSource: StreakSource;
  /** Idle decay slots for execution streak (default 24 = 2 hours). */
  execStreakDecaySlots: number;
  /** Pre-open FOK aggressive cap (default 0.70 for hybrid, 0.76 for fast-fak). */
  fokCap: number;
  /** Pre-open FOK sweep cap (default 0.74 for hybrid, 0.78 for fast-fak). */
  fokSweepCap: number;
  /** Enable PostOnly maker channel between fokCap and maxBuyPrice when prior < 2. */
  enableMaker: boolean;
  /** PostOnly offset below bestAsk (default 0.02 = 2¢). */
  makerOffset: number;
  /** Seconds after slot open to actively cancel resting pre-open maker (default 20s). */
  makerCancelAfterOpenSec: number;
  /** Adverse spot move in bps that triggers immediate SpotCancel (default 2.0bp). */
  spotCancelBp: number;
  /** Minimum market implied probability guard (default 0.56). */
  minMarketProb: number;
  /** Max positive divergence probSpot - marketMid before toxic-flow block (default 0.10). */
  maxModelDivergence: number;
  /** Max allowed NTP/CLOB server clock drift in ms (default 100ms). */
  maxClockDriftMs: number;
  /** Max allowed L2 WS book age in ms on the hot path (default 1500ms). */
  maxBookAgeMs: number;
  /** Consecutive-slot provisional settlement mode using local 60s-TWAP to avoid missing back-to-back rounds. */
  provisionalSettlementMode: ProvisionalSettlementMode;
  /** Base confidence boundary in bps for `local_guarded` (0.5..50.0, default 4.0bp + 2.5*remStd). */
  provisionalGuardBp: number;
};

export const DEFAULT_EIGHT_TIER_STAKES: EightTierStakes = [
  10, 10, 10, 10, 10, 10, 10, 10,
];

export const DEFAULT_LIVE_CONFIG: LiveEngineConfig = {
  executionMode: "paper",
  signalEngine: "v24",
  lowStreakPreset: "hybrid-quality",
  shieldMaxBuyPrice: 0.9,
  volRevPreset: "volrev-pro",
  volRevMinBuyPrice: 0.45,
  volRevMaxBuyPrice: 0.7,
  trngMinBuyPrice: 0.45,
  trngMaxBuyPrice: 0.55,
  trngBoostMode: "balanced-boost",
  trngBoostMaxBuyPrice: 0.72,
  preset: "fast-hybrid",
  leadSec: 2,
  stakesUsd: [...DEFAULT_EIGHT_TIER_STAKES] as EightTierStakes,
  stakeUsd: 10,
  cycleAfterEight: false,
  preOpenMaxNotionalUsd: 150,
  maxBuyPrice: 0.76,
  dailySpendCapUsd: 500,
  dailyLossLimitUsd: 150,
  maxOpenExposureUsd: 150,
  maxConsecutiveLosses: 8,
  streakSource: "exec",
  execStreakDecaySlots: 24,
  fokCap: 0.7,
  fokSweepCap: 0.74,
  enableMaker: true,
  makerOffset: 0.02,
  makerCancelAfterOpenSec: 20,
  spotCancelBp: 2.0,
  minMarketProb: 0.56,
  maxModelDivergence: 0.1,
  maxClockDriftMs: 100,
  maxBookAgeMs: 1500,
  provisionalSettlementMode: "local_guarded",
  provisionalGuardBp: 4.0,
};

export function clampLadderStep(step: number): LadderStep {
  if (!Number.isFinite(step)) return 1;
  const n = Math.trunc(step);
  if (n <= 1) return 1;
  if (n >= 8) return 8;
  return n as LadderStep;
}

export function validateLadderStep(step: unknown): string {
  if (
    typeof step !== "number" ||
    !Number.isInteger(step) ||
    step < 1 ||
    step > LADDER_STEPS
  ) {
    return "目标档位须为 1–8 的整数";
  }
  return "";
}

const ENGINE_DIFF_NAMES: Record<SignalEngineId, string> = {
  v24: "V2.4",
  "lowstreak-20d": "LowStreak-20D",
  "volrev-trng": "VolRev-TRNG",
  "tianjin-trng": "TianjinTRNG",
};

const PROV_DIFF_NAMES: Record<ProvisionalSettlementMode, string> = {
  local_guarded: "置信边界秒判",
  local_always: "100% 立即秒判",
  official_only: "严格等官方",
};

const TRNG_BOOST_DIFF_NAMES: Record<TrngBoostMode, string> = {
  "balanced-boost": "均衡增效",
  "pure-shield": "原味护盾",
  "low-bleed": "低抽水冲正",
  early45: "提前45s纯天气",
  classic: "经典原版",
};

/**
 * Effective pre-open actionable lead window in seconds (expands to 45s for `tianjin-trng` + `early45`).
 */
export function effectivePreOpenLeadSec(
  config: Pick<LiveEngineConfig, "signalEngine" | "trngBoostMode" | "leadSec">,
): number {
  if (config.signalEngine === "tianjin-trng") {
    const override = TRNG_BOOST_PRESETS[config.trngBoostMode]?.leadSecOverride;
    if (override !== null && override !== undefined) {
      return Math.max(config.leadSec, override);
    }
  }
  return config.leadSec;
}

/**
 * Whether the active engine configuration can invoke the +60s Rev25 confirmation shield leg.
 */
export function engineUsesShield60(
  config: Pick<LiveEngineConfig, "signalEngine" | "trngBoostMode">,
): boolean {
  if (config.signalEngine === "lowstreak-20d") return true;
  if (config.signalEngine === "tianjin-trng") {
    const rule = TRNG_BOOST_PRESETS[config.trngBoostMode];
    return !!rule && rule.shield60Prior < 99;
  }
  return false;
}

/**
 * Produces a concise, sanitized Chinese diff summary for Pause & Adjust audit logs and UI banners.
 * Never includes credentials, keys, or wallet secrets.
 */
export function describeConfigChanges(
  prev: LiveEngineConfig,
  next: LiveEngineConfig,
  prevStep?: LadderStep,
  nextStep?: LadderStep,
): string[] {
  const changes: string[] = [];
  if (prev.signalEngine !== next.signalEngine) {
    changes.push(
      `信号算法 ${ENGINE_DIFF_NAMES[prev.signalEngine]}→${ENGINE_DIFF_NAMES[next.signalEngine]}`,
    );
  } else if (
    next.signalEngine === "lowstreak-20d" &&
    (prev.lowStreakPreset !== next.lowStreakPreset ||
      prev.shieldMaxBuyPrice !== next.shieldMaxBuyPrice)
  ) {
    changes.push(
      `LowStreak 参数(${next.lowStreakPreset} · 护盾≤${(next.shieldMaxBuyPrice * 100).toFixed(0)}¢)`,
    );
  } else if (
    next.signalEngine === "volrev-trng" &&
    (prev.volRevPreset !== next.volRevPreset ||
      prev.volRevMinBuyPrice !== next.volRevMinBuyPrice ||
      prev.volRevMaxBuyPrice !== next.volRevMaxBuyPrice ||
      prev.trngMinBuyPrice !== next.trngMinBuyPrice ||
      prev.trngMaxBuyPrice !== next.trngMaxBuyPrice)
  ) {
    changes.push(
      `VolRev 参数(${next.volRevPreset} · 反转 ${(next.volRevMinBuyPrice * 100).toFixed(0)}–${(next.volRevMaxBuyPrice * 100).toFixed(0)}¢ · 天气 ${(next.trngMinBuyPrice * 100).toFixed(0)}–${(next.trngMaxBuyPrice * 100).toFixed(0)}¢)`,
    );
  } else if (
    next.signalEngine === "tianjin-trng" &&
    (prev.trngBoostMode !== next.trngBoostMode ||
      prev.trngMinBuyPrice !== next.trngMinBuyPrice ||
      prev.trngMaxBuyPrice !== next.trngMaxBuyPrice ||
      prev.trngBoostMaxBuyPrice !== next.trngBoostMaxBuyPrice ||
      prev.shieldMaxBuyPrice !== next.shieldMaxBuyPrice)
  ) {
    const usesBoostCap =
      TRNG_BOOST_PRESETS[next.trngBoostMode]?.usesBoostMaxBuyPrice ?? false;
    const cap = usesBoostCap ? next.trngBoostMaxBuyPrice : next.trngMaxBuyPrice;
    const lo =
      TRNG_BOOST_PRESETS[next.trngBoostMode]?.minAskFloorOverride ??
      next.trngMinBuyPrice;
    const shieldPart =
      (TRNG_BOOST_PRESETS[next.trngBoostMode]?.shield60Prior ?? 99) < 99
        ? ` · 护盾≤${(next.shieldMaxBuyPrice * 100).toFixed(0)}¢`
        : "";
    changes.push(
      `TRNG 模式(${TRNG_BOOST_DIFF_NAMES[next.trngBoostMode]} · ${(lo * 100).toFixed(0)}–${(cap * 100).toFixed(0)}¢${shieldPart})`,
    );
  }

  if (
    prev.provisionalSettlementMode !== next.provisionalSettlementMode ||
    (next.provisionalSettlementMode === "local_guarded" &&
      prev.provisionalGuardBp !== next.provisionalGuardBp)
  ) {
    const label =
      next.provisionalSettlementMode === "local_guarded"
        ? `${PROV_DIFF_NAMES[next.provisionalSettlementMode]}(${next.provisionalGuardBp}bp)`
        : PROV_DIFF_NAMES[next.provisionalSettlementMode];
    changes.push(`预判模式→${label}`);
  }

  if (prevStep !== undefined && nextStep !== undefined && prevStep !== nextStep) {
    changes.push(`当前档位 第${prevStep}档→第${nextStep}档`);
  }

  const stakesChanged = prev.stakesUsd.some(
    (v, i) => Math.abs(v - (next.stakesUsd[i] ?? v)) > 1e-6,
  );
  if (stakesChanged || prev.cycleAfterEight !== next.cycleAfterEight) {
    const parts: string[] = [];
    if (stakesChanged) parts.push(`[$${next.stakesUsd.join("/$")}]`);
    if (prev.cycleAfterEight !== next.cycleAfterEight) {
      parts.push(next.cycleAfterEight ? "第8档循环" : "第8档锁定");
    }
    changes.push(`八档本金(${parts.join(" · ")})`);
  }

  if (prev.preset !== next.preset || prev.leadSec !== next.leadSec) {
    changes.push(`盘前路由 ${next.preset}(t-${next.leadSec}s)`);
  }

  const riskOrExecChanged =
    prev.preOpenMaxNotionalUsd !== next.preOpenMaxNotionalUsd ||
    prev.maxBuyPrice !== next.maxBuyPrice ||
    prev.dailySpendCapUsd !== next.dailySpendCapUsd ||
    prev.dailyLossLimitUsd !== next.dailyLossLimitUsd ||
    prev.maxOpenExposureUsd !== next.maxOpenExposureUsd ||
    prev.maxConsecutiveLosses !== next.maxConsecutiveLosses ||
    prev.streakSource !== next.streakSource ||
    prev.execStreakDecaySlots !== next.execStreakDecaySlots ||
    prev.fokCap !== next.fokCap ||
    prev.fokSweepCap !== next.fokSweepCap ||
    prev.enableMaker !== next.enableMaker ||
    prev.makerOffset !== next.makerOffset ||
    prev.makerCancelAfterOpenSec !== next.makerCancelAfterOpenSec ||
    prev.spotCancelBp !== next.spotCancelBp ||
    prev.minMarketProb !== next.minMarketProb ||
    prev.maxModelDivergence !== next.maxModelDivergence ||
    prev.maxClockDriftMs !== next.maxClockDriftMs ||
    prev.maxBookAgeMs !== next.maxBookAgeMs;
  if (riskOrExecChanged) {
    changes.push("风控与执行参数");
  }

  return changes;
}

export function stakeForStep(
  config: Pick<LiveEngineConfig, "stakesUsd" | "stakeUsd">,
  step: LadderStep,
): number {
  const idx = clampLadderStep(step) - 1;
  const raw = config.stakesUsd?.[idx];
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 1) {
    return Number(raw.toFixed(2));
  }
  return Number((config.stakeUsd || 10).toFixed(2));
}

export function defaultLadderState(
  config: Pick<LiveEngineConfig, "stakesUsd" | "stakeUsd">,
): LadderState {
  return {
    status: "ready",
    currentStep: 1,
    currentStakeUsd: stakeForStep(config, 1),
    lastOrderId: null,
    lastSlotT: null,
    lastStep: null,
    lastOutcome: null,
    reason: "初始就绪 · 第 1 档",
  };
}

export function isEscalatingStakes(stakes: readonly number[]): boolean {
  for (let i = 1; i < stakes.length; i++) {
    if (stakes[i] > stakes[i - 1] + 1e-9) return true;
  }
  return false;
}

export function validatePriceBands(
  cfg: Pick<
    LiveEngineConfig,
    | "trngMinBuyPrice"
    | "trngMaxBuyPrice"
    | "volRevMinBuyPrice"
    | "volRevMaxBuyPrice"
  > & { trngBoostMaxBuyPrice?: number },
): string {
  const {
    trngMinBuyPrice,
    trngMaxBuyPrice,
    trngBoostMaxBuyPrice = 0.72,
    volRevMinBuyPrice,
    volRevMaxBuyPrice,
  } = cfg;
  if (
    !Number.isFinite(trngMinBuyPrice) ||
    trngMinBuyPrice < 0.05 ||
    trngMinBuyPrice > 0.8
  ) {
    return "天津天气最低买价须在 0.05–0.80 之间";
  }
  if (
    !Number.isFinite(trngMaxBuyPrice) ||
    trngMaxBuyPrice < 0.5 ||
    trngMaxBuyPrice > 0.85
  ) {
    return "天津天气最高买价须在 0.50–0.85 之间";
  }
  if (trngMinBuyPrice >= trngMaxBuyPrice - 1e-6) {
    return `天津天气最低买价 (${(trngMinBuyPrice * 100).toFixed(0)}¢) 须严格低于最高买价 (${(trngMaxBuyPrice * 100).toFixed(0)}¢)`;
  }
  if (
    !Number.isFinite(trngBoostMaxBuyPrice) ||
    trngBoostMaxBuyPrice < 0.55 ||
    trngBoostMaxBuyPrice > 0.85
  ) {
    return "天津天气增效最高买价须在 0.55–0.85 之间";
  }
  if (trngMinBuyPrice >= trngBoostMaxBuyPrice - 1e-6) {
    return `天津天气最低买价 (${(trngMinBuyPrice * 100).toFixed(0)}¢) 须严格低于增效最高买价 (${(trngBoostMaxBuyPrice * 100).toFixed(0)}¢)`;
  }
  if (
    !Number.isFinite(volRevMinBuyPrice) ||
    volRevMinBuyPrice < 0.05 ||
    volRevMinBuyPrice > 0.8
  ) {
    return "VolRev 反转最低买价须在 0.05–0.80 之间";
  }
  if (
    !Number.isFinite(volRevMaxBuyPrice) ||
    volRevMaxBuyPrice < 0.5 ||
    volRevMaxBuyPrice > 0.9
  ) {
    return "VolRev 反转最高买价须在 0.50–0.90 之间";
  }
  if (volRevMinBuyPrice >= volRevMaxBuyPrice - 1e-6) {
    return `VolRev 反转最低买价 (${(volRevMinBuyPrice * 100).toFixed(0)}¢) 须严格低于最高买价 (${(volRevMaxBuyPrice * 100).toFixed(0)}¢)`;
  }
  return "";
}

export function validateStakesUsd(
  stakes: unknown,
  dailySpendCapUsd: number,
  maxOpenExposureUsd: number,
): string {
  if (!Number.isFinite(dailySpendCapUsd) || dailySpendCapUsd < 1 || dailySpendCapUsd > 50000) {
    return "请设置有效的单日支出上限（$1–$50,000）";
  }
  if (!Number.isFinite(maxOpenExposureUsd) || maxOpenExposureUsd < 1 || maxOpenExposureUsd > 50000) {
    return "请设置有效的最大未结算敞口上限（$1–$50,000）";
  }
  if (!Array.isArray(stakes) || stakes.length !== LADDER_STEPS) {
    return "请填写全部八档本金";
  }
  for (let i = 0; i < LADDER_STEPS; i++) {
    if (!(i in stakes)) return `第 ${i + 1} 档本金未填写`;
    const n = stakes[i];
    if (
      typeof n !== "number" ||
      !Number.isFinite(n) ||
      n < 1 ||
      n > 50000 ||
      Math.abs(n * 100 - Math.round(n * 100)) > 1e-6
    ) {
      return `第 ${i + 1} 档本金须在 $1–$50,000 之间且最多两位小数`;
    }
    if (n > dailySpendCapUsd + 1e-9) {
      return `第 ${i + 1} 档本金 ($${n}) 不得超过单日支出上限 ($${dailySpendCapUsd})`;
    }
    if (n > maxOpenExposureUsd + 1e-9) {
      return `第 ${i + 1} 档本金 ($${n}) 不得超过最大未结算敞口上限 ($${maxOpenExposureUsd})`;
    }
  }
  return "";
}

export function presetDefaults(preset: LivePreset): Partial<LiveEngineConfig> {
  if (preset === "early20s") {
    return {
      preset: "early20s",
      leadSec: 20,
      fokCap: 0.7,
      fokSweepCap: 0.74,
      enableMaker: true,
      makerOffset: 0.02,
      makerCancelAfterOpenSec: 20,
      spotCancelBp: 2.0,
    };
  }
  if (preset === "fast-fak") {
    return {
      preset: "fast-fak",
      leadSec: 3,
      fokCap: 0.76,
      fokSweepCap: 0.78,
      enableMaker: false,
    };
  }
  return {
    preset: "fast-hybrid",
    leadSec: 2,
    fokCap: 0.7,
    fokSweepCap: 0.74,
    enableMaker: true,
    makerOffset: 0.02,
    makerCancelAfterOpenSec: 20,
    spotCancelBp: 2.0,
  };
}

export function normalizeLiveConfig(
  patch?: Partial<LiveEngineConfig> | null,
  base: LiveEngineConfig = DEFAULT_LIVE_CONFIG,
): LiveEngineConfig {
  const preset: LivePreset =
    patch?.preset && ["fast-hybrid", "early20s", "fast-fak"].includes(patch.preset)
      ? patch.preset
      : base.preset;
  const presetPatch =
    patch?.preset && patch.preset !== base.preset ? presetDefaults(preset) : {};
  const merged = { ...base, ...presetPatch, ...patch, preset };
  const clamp = (v: number, lo: number, hi: number, fallback: number) =>
    Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;
  const executionMode: ExecutionMode =
    merged.executionMode === "live" ? "live" : "paper";
  const signalEngine: SignalEngineId =
    merged.signalEngine === "lowstreak-20d" ||
    merged.signalEngine === "volrev-trng" ||
    merged.signalEngine === "tianjin-trng"
      ? merged.signalEngine
      : "v24";
  const lowStreakPreset: LowStreakPreset =
    merged.lowStreakPreset === "hybrid-floor20" ||
    merged.lowStreakPreset === "hybrid-balanced"
      ? merged.lowStreakPreset
      : "hybrid-quality";
  const shieldMaxBuyPrice = Number(
    clamp(merged.shieldMaxBuyPrice, 0.6, 0.96, 0.9).toFixed(2),
  );
  const volRevPreset: VolRevPreset =
    merged.volRevPreset === "volrev-pure" ||
    merged.volRevPreset === "volrev-allweather"
      ? merged.volRevPreset
      : "volrev-pro";
  const volRevMaxBuyPrice = Number(
    clamp(merged.volRevMaxBuyPrice, 0.5, 0.9, 0.7).toFixed(2),
  );
  const volRevMinBuyPrice = Number(
    Math.min(
      Number((volRevMaxBuyPrice - 0.01).toFixed(2)),
      clamp(merged.volRevMinBuyPrice, 0.05, 0.8, 0.45),
    ).toFixed(2),
  );
  const trngMaxBuyPrice = Number(
    clamp(merged.trngMaxBuyPrice, 0.5, 0.85, 0.55).toFixed(2),
  );
  const trngBoostMaxBuyPrice = Number(
    clamp(merged.trngBoostMaxBuyPrice, 0.55, 0.85, 0.72).toFixed(2),
  );
  const trngMinBuyPrice = Number(
    Math.min(
      Number((Math.min(trngMaxBuyPrice, trngBoostMaxBuyPrice) - 0.01).toFixed(2)),
      clamp(merged.trngMinBuyPrice, 0.05, 0.8, 0.45),
    ).toFixed(2),
  );
  const trngBoostMode: TrngBoostMode =
    merged.trngBoostMode === "pure-shield" ||
    merged.trngBoostMode === "low-bleed" ||
    merged.trngBoostMode === "early45" ||
    merged.trngBoostMode === "classic" ||
    merged.trngBoostMode === "balanced-boost"
      ? merged.trngBoostMode
      : "balanced-boost";
  const streakSource: StreakSource =
    merged.streakSource === "spot" ||
    merged.streakSource === "dual" ||
    merged.streakSource === "exec"
      ? merged.streakSource
      : "exec";
  const maxBuyPrice = Number(
    clamp(merged.maxBuyPrice, 0.5, 0.85, 0.76).toFixed(2),
  );
  const fokCap = Number(
    Math.min(maxBuyPrice, clamp(merged.fokCap, 0.5, 0.85, 0.7)).toFixed(2),
  );
  const fokSweepCap = Number(
    Math.min(
      Math.max(maxBuyPrice, fokCap),
      clamp(merged.fokSweepCap, fokCap, 0.88, 0.74),
    ).toFixed(2),
  );
  const provisionalSettlementMode: ProvisionalSettlementMode =
    merged.provisionalSettlementMode === "local_always" ||
    merged.provisionalSettlementMode === "official_only"
      ? merged.provisionalSettlementMode
      : "local_guarded";
  const provisionalGuardBp = Number(
    clamp(merged.provisionalGuardBp, 0.5, 50, 4.0).toFixed(1),
  );
  const baseStakes: EightTierStakes =
    Array.isArray(base.stakesUsd) && base.stakesUsd.length === LADDER_STEPS
      ? (base.stakesUsd.map((v) =>
          Number(clamp(Number(v), 1, 50000, 10).toFixed(2)),
        ) as EightTierStakes)
      : (Array.from({ length: LADDER_STEPS }, () =>
          Number(clamp(Number(base.stakeUsd), 1, 50000, 10).toFixed(2)),
        ) as EightTierStakes);

  let stakesUsd: EightTierStakes;
  if (Array.isArray(patch?.stakesUsd) && patch.stakesUsd.length === LADDER_STEPS) {
    stakesUsd = patch.stakesUsd.map((v, idx) =>
      Number(clamp(Number(v), 1, 50000, baseStakes[idx]).toFixed(2)),
    ) as EightTierStakes;
  } else if (patch && patch.stakeUsd !== undefined && patch.stakesUsd === undefined) {
    // Legacy v3.0.0 migration: single stakeUsd expands cleanly into 8 equal tiers.
    const flat = Number(clamp(Number(patch.stakeUsd), 1, 50000, baseStakes[0]).toFixed(2));
    stakesUsd = Array.from({ length: LADDER_STEPS }, () => flat) as EightTierStakes;
  } else {
    stakesUsd = [...baseStakes] as EightTierStakes;
  }

  const stakeUsd = stakesUsd[0];
  const preOpenMaxNotionalUsd = Number(
    clamp(merged.preOpenMaxNotionalUsd, 5, 50000, 150).toFixed(2),
  );
  return {
    executionMode,
    signalEngine,
    lowStreakPreset,
    shieldMaxBuyPrice,
    volRevPreset,
    volRevMinBuyPrice,
    volRevMaxBuyPrice,
    trngMinBuyPrice,
    trngMaxBuyPrice,
    trngBoostMode,
    trngBoostMaxBuyPrice,
    preset,
    leadSec: Math.round(clamp(merged.leadSec, 1, 20, preset === "early20s" ? 20 : preset === "fast-fak" ? 3 : 2)),
    stakesUsd,
    stakeUsd,
    cycleAfterEight: Boolean(merged.cycleAfterEight),
    preOpenMaxNotionalUsd,
    maxBuyPrice,
    dailySpendCapUsd: Number(
      clamp(merged.dailySpendCapUsd, 1, 50000, 500).toFixed(2),
    ),
    dailyLossLimitUsd: Number(
      clamp(merged.dailyLossLimitUsd, 5, 50000, 150).toFixed(2),
    ),
    maxOpenExposureUsd: Number(
      clamp(merged.maxOpenExposureUsd, 1, 50000, 150).toFixed(2),
    ),
    maxConsecutiveLosses: Math.round(
      clamp(merged.maxConsecutiveLosses, 0, 10, 8),
    ),
    streakSource,
    execStreakDecaySlots: Math.round(
      clamp(merged.execStreakDecaySlots, 0, 288, 24),
    ),
    fokCap,
    fokSweepCap,
    enableMaker: Boolean(merged.enableMaker),
    makerOffset: Number(clamp(merged.makerOffset, 0.01, 0.08, 0.02).toFixed(2)),
    makerCancelAfterOpenSec: Math.round(
      clamp(merged.makerCancelAfterOpenSec, 5, 60, 20),
    ),
    spotCancelBp: Number(clamp(merged.spotCancelBp, 0.5, 20, 2.0).toFixed(1)),
    minMarketProb: Number(
      clamp(merged.minMarketProb, 0.5, 0.7, 0.56).toFixed(2),
    ),
    maxModelDivergence: Number(
      clamp(merged.maxModelDivergence, 0.03, 0.3, 0.1).toFixed(2),
    ),
    maxClockDriftMs: Math.round(clamp(merged.maxClockDriftMs, 30, 500, 100)),
    maxBookAgeMs: Math.round(clamp(merged.maxBookAgeMs, 300, 8000, 1500)),
    provisionalSettlementMode,
    provisionalGuardBp,
  };
}

export type SignalSourceHealth = {
  id: FeedSourceId;
  label: string;
  role: "primary_usd" | "backup_usd" | "basis_fallback";
  connected: boolean;
  status: "healthy" | "degraded" | "offline";
  price: number | null;
  lastTickAgeMs: number | null;
  reconnects: number;
  zombieKills: number;
  basisBp: number | null;
};

export type SignalHubSnapshot = {
  running: boolean;
  usable: boolean;
  activeSource: FeedSourceId | null;
  spotUsd: number | null;
  basisBp: number | null;
  crossReturnDiffBp: number | null;
  contextBarsReady: boolean;
  contextLastBarT: number | null;
  contextSource: string | null;
  healthyUsdCount: number;
  sources: SignalSourceHealth[];
  reason: string;
};

export type BookLevelSnapshot = {
  price: number;
  size: number;
};

export type BookSideSnapshot = {
  assetId: string;
  bestBid: number | null;
  bestAsk: number | null;
  top3AskDepthUsd: number;
  bids: BookLevelSnapshot[];
  asks: BookLevelSnapshot[];
  updatedAtMs: number;
};

export type PrewarmSnapshot = {
  slotT: number;
  slotEndT: number;
  ready: boolean;
  conditionId: string | null;
  upTokenId: string | null;
  downTokenId: string | null;
  version: "v1" | "v2" | null;
  tickSize: number | null;
  minOrderSize: number | null;
  negRisk: boolean | null;
  feeRate: number | null;
  feeExponent: number | null;
  acceptingOrders: boolean;
  bookConnected: boolean;
  bookReady: boolean;
  bookAgeMs: number | null;
  up: BookSideSnapshot | null;
  down: BookSideSnapshot | null;
  accountCheckedAgeMs: number | null;
  balanceUsd: number | null;
  allowanceOk: boolean;
  closeOnly: boolean | null;
  country: string | null;
  clockSynced: boolean;
  clockDriftMs: number | null;
  clockRttMs: number | null;
  keepAliveWarm: boolean;
  warmedInMs: number | null;
  issues: string[];
};

export type NextSlotTrngSummary = {
  bjtMinute: string;
  tianjinForecastMaxTempC: number | null;
  weatherSource: string;
  drandRound: number | null;
  btcBlockHeight: number | null;
  activeSourceCount: number;
  digestShort: string;
  digestHex: string;
  verified: boolean;
  fromSlotLock: boolean;
  boostMode?: TrngBoostMode;
  effectiveLeg?: TrngBoostLeg;
  rawTrngSide?: Direction;
  tiltedThreshold?: number;
  open25ProbUp?: number | null;
  flippedFromToxic?: boolean;
  toxicOriginalAsk?: number | null;
  signalFallbackToPure?: boolean;
  priceBand?: [number, number];
};

export type NextSlotVolRevSummary = {
  preset: VolRevPreset;
  regime: VolRevRegime;
  triggerKind: string;
  prevDBp: number;
  prevDUsd: number;
  prevZ: number;
  net3Bp: number;
  net3Z: number;
  runLen: number;
  cumSameBp: number;
  sig12Bp: number;
  prevHeadTwapBp: number;
  alignedHeadBp: number | null;
  priceBand: [number, number] | null;
  reason: string;
};

export type NextSlotPrediction = {
  signalEngine: SignalEngineId;
  slotT: number;
  slotEndT: number;
  nowMs: number;
  secondsToOpen: number;
  stage:
    | "waiting"
    | "accumulating"
    | "preview"
    | "actionable"
    | "shield_wait"
    | "shield_actionable";
  lowStreakLeg?: "open0" | "rev60" | null;
  trng?: NextSlotTrngSummary | null;
  volRev?: NextSlotVolRevSummary | null;
  twapLockedSec: number;
  twapLockedPct: number;
  twapKnown: number | null;
  spotUsd: number | null;
  sourceUsed: FeedSourceId | null;
  side: Signal;
  rawSide: Signal;
  zPre: number | null;
  probSpot: number | null;
  probPosterior: number | null;
  needProb: number | null;
  priorLosses: number;
  veto: string | null;
  route: "fok" | "fak" | "gtd" | "skip";
  routeReason: string;
  bestAsk: number | null;
  vwapAsk: number | null;
  depthUsd: number;
  netEvCents: number | null;
  limitPrice: number | null;
  prewarmed: boolean;
  readyToFire: boolean;
};

export type LatencyBreakdownMs = {
  signalAtMs: number;
  guardMs: number;
  routeMs: number;
  lockMs: number;
  signMs: number;
  dispatchMs: number;
  localTotalMs: number;
  clobRttMs: number | null;
  totalToAckMs: number | null;
  /** Hard architectural invariant: MUST always be 0 on the hot path. */
  hotPathRestCalls: number;
};

export type LiveOrderRecord = {
  id: string;
  mode: ExecutionMode;
  signalEngine: SignalEngineId;
  slotT: number;
  slotEndT: number;
  side: Direction;
  step: LadderStep;
  preset: LivePreset;
  channel: OrderChannel;
  orderType: "FOK" | "FAK" | "GTD";
  postOnly: boolean;
  limitPrice: number;
  fillPrice: number | null;
  requestedUsd: number;
  filledShares: number;
  filledUsd: number;
  feeUsd: number;
  status: OrderExecutionStatus;
  orderId: string | null;
  conditionId: string;
  tokenId: string;
  decisionReason: string;
  winner: Direction | null;
  pnlUsd: number | null;
  /** Local 60s-TWAP provisional outcome recorded off hot path (NEVER substitutes for official winner/PnL). */
  provisionalWinner?: Direction | null;
  /** Signed local 60s-TWAP delta in bps at provisional decision time. */
  provisionalDeltaBp?: number | null;
  /** True once official Chainlink settlement disagrees with the recorded local provisional judgment. */
  provisionalMismatch?: boolean;
  latency: LatencyBreakdownMs;
  createdAtMs: number;
  updatedAtMs: number;
};

export type LatencySummary = {
  sampleCount: number;
  localP50Ms: number | null;
  localP95Ms: number | null;
  localP99Ms: number | null;
  clobRttP50Ms: number | null;
  zeroRestCompliant: boolean;
};

export type RiskSummary = {
  dailySpentUsd: number;
  dailyRealizedPnlUsd: number;
  openExposureUsd: number;
  consecutiveLosses: number;
  execPriorTier: number;
  lastMissDir: Signal;
  dailyLossTripped: boolean;
  streakBrakeTripped: boolean;
  killSwitched: boolean;
  killSwitchReason: string | null;
};

export type EngineEvent = {
  id: number;
  atMs: number;
  slotT: number | null;
  level: "info" | "warn" | "error" | "trade";
  kind: string;
  message: string;
};

export type WalletBindingSummary = {
  owner: string | null;
  wallet: string | null;
  sessionAddress: string | null;
  validUntil: number | null;
  authorized: boolean;
};

export type EngineSnapshot = {
  version: typeof LIVE_ENGINE_VERSION;
  nowMs: number;
  phase: EnginePhase;
  executionMode: ExecutionMode;
  paused: boolean;
  message: string;
  config: LiveEngineConfig;
  wallet: WalletBindingSummary;
  signalHub: SignalHubSnapshot;
  trngStatus: TrngStatusSnapshot;
  nextSlot: NextSlotPrediction;
  prewarm: PrewarmSnapshot;
  ladder: LadderState;
  risk: RiskSummary;
  latency: LatencySummary;
  orders: LiveOrderRecord[];
  events: EngineEvent[];
  stats: {
    totalOrders: number;
    filledOrders: number;
    settledOrders: number;
    wins: number;
    losses: number;
    winRatePct: number | null;
    realizedPnlUsd: number;
    totalFeesUsd: number;
  };
};

export type EngineCommand =
  | { op: "snapshot" }
  | { op: "status"; compact?: boolean }
  | {
      op: "configure";
      config: Partial<LiveEngineConfig>;
      targetLadderStep?: LadderStep;
    }
  | { op: "prepare"; owner: string; wallet: string; country?: string }
  | {
      op: "start";
      executionMode: ExecutionMode;
      config?: Partial<LiveEngineConfig>;
      targetLadderStep?: LadderStep;
      token?: string;
      validUntil?: number;
      confirmed: boolean;
    }
  | { op: "pause" }
  | { op: "resume"; confirmed: boolean }
  | {
      op: "apply_and_resume";
      config?: Partial<LiveEngineConfig>;
      targetLadderStep?: LadderStep;
      confirmed: boolean;
    }
  | { op: "kill_switch"; reason?: string }
  | { op: "clear_kill_switch"; confirmed: boolean }
  | { op: "reset_ladder"; confirmed: boolean }
  | { op: "set_ladder_step"; step: LadderStep; confirmed: boolean }
  | { op: "trng_preview" }
  | { op: "stop" }
  | { op: "reconcile" }
  | { op: "statistics"; days: number };

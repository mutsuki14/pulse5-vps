import { describe, expect, it } from "vitest";
import { BOOKLEAD_PRESETS, type BookLeadPreset } from "./booklead-20s";
import {
  DEFAULT_LIVE_CONFIG,
  LIVE_ENGINE_VERSION,
  applyBookLeadPresetDefaults,
  applyLowStreakPresetDefaults,
  applyProvisionalModeDefaults,
  applyRoutePresetDefaults,
  applyTrngBoostModeDefaults,
  applyVolRevPresetDefaults,
  describeConfigChanges,
  normalizeLiveConfig,
  validatePriceBands,
  type EightTierStakes,
  type LiveEngineConfig,
  type LivePreset,
  type LowStreakPreset,
  type ProvisionalSettlementMode,
  type TrngBoostMode,
  type VolRevPreset,
} from "./live-v3";
import { TRNG_BOOST_PRESETS } from "./tianjin-trng";
import { VOLREV_PRESETS } from "./volrev-trng";

function buildDirtyConfig(): LiveEngineConfig {
  const customStakes: EightTierStakes = [5, 8, 13, 21, 33, 53, 85, 136];
  return {
    ...DEFAULT_LIVE_CONFIG,
    // Global capital / risk fields that MUST NEVER be touched by preset clicks
    executionMode: "live",
    stakesUsd: customStakes,
    stakeUsd: customStakes[0],
    cycleAfterEight: true,
    preOpenMaxNotionalUsd: 260,
    dailySpendCapUsd: 1200,
    dailyLossLimitUsd: 320,
    maxOpenExposureUsd: 420,
    maxConsecutiveLosses: 5,
    streakSource: "dual",
    execStreakDecaySlots: 48,
    maxClockDriftMs: 85,
    maxBookAgeMs: 2200,
    // Dirty preset-scoped customizable fields across all 6 preset families
    preset: "early20s",
    leadSec: 9,
    maxBuyPrice: 0.61,
    fokCap: 0.59,
    fokSweepCap: 0.63,
    enableMaker: false,
    makerOffset: 0.06,
    makerCancelAfterOpenSec: 45,
    spotCancelBp: 7.5,
    minMarketProb: 0.64,
    maxModelDivergence: 0.22,
    lowStreakPreset: "hybrid-floor20",
    shieldMaxBuyPrice: 0.77,
    volRevPreset: "volrev-allweather",
    volRevMinBuyPrice: 0.62,
    volRevMaxBuyPrice: 0.84,
    bookLeadPreset: "booklead-pure",
    bookLeadMinDiff: 0.08,
    bookLeadMinBuyPrice: 0.52,
    bookLeadMaxBuyPrice: 0.79,
    bookLeadMaxOverround: 1.08,
    trngBoostMode: "booklead-coincide",
    trngMinBuyPrice: 0.31,
    trngMaxBuyPrice: 0.69,
    trngBoostMaxBuyPrice: 0.81,
    trngCoincideTilt: 0.55,
    provisionalSettlementMode: "local_guarded",
    provisionalGuardBp: 12.5,
  };
}

function expectGlobalRiskPreserved(
  before: LiveEngineConfig,
  after: LiveEngineConfig,
) {
  expect(after.executionMode).toBe(before.executionMode);
  expect(after.stakesUsd).toEqual(before.stakesUsd);
  expect(after.stakeUsd).toBe(before.stakeUsd);
  expect(after.cycleAfterEight).toBe(before.cycleAfterEight);
  expect(after.preOpenMaxNotionalUsd).toBe(before.preOpenMaxNotionalUsd);
  expect(after.dailySpendCapUsd).toBe(before.dailySpendCapUsd);
  expect(after.dailyLossLimitUsd).toBe(before.dailyLossLimitUsd);
  expect(after.maxOpenExposureUsd).toBe(before.maxOpenExposureUsd);
  expect(after.maxConsecutiveLosses).toBe(before.maxConsecutiveLosses);
  expect(after.streakSource).toBe(before.streakSource);
  expect(after.execStreakDecaySlots).toBe(before.execStreakDecaySlots);
  expect(after.maxClockDriftMs).toBe(before.maxClockDriftMs);
  expect(after.maxBookAgeMs).toBe(before.maxBookAgeMs);
}

describe("Pulse5 v3.7.1 Preset Click Default Reset Suite", () => {
  it("bumps LIVE_ENGINE_VERSION to 3.7.1", () => {
    expect(LIVE_ENGINE_VERSION).toBe("3.7.1");
  });

  it("resets all route-related custom fields on route preset switch AND same-preset re-click while preserving capital/risk", () => {
    const dirty = buildDirtyConfig();
    const cases: Array<{
      preset: LivePreset;
      leadSec: number;
      fokCap: number;
      fokSweepCap: number;
      enableMaker: boolean;
    }> = [
      {
        preset: "early20s", // same as dirty.preset -> re-click reset!
        leadSec: 20,
        fokCap: 0.7,
        fokSweepCap: 0.74,
        enableMaker: true,
      },
      {
        preset: "fast-hybrid",
        leadSec: 2,
        fokCap: 0.7,
        fokSweepCap: 0.74,
        enableMaker: true,
      },
      {
        preset: "fast-fak",
        leadSec: 3,
        fokCap: 0.76,
        fokSweepCap: 0.78,
        enableMaker: false,
      },
    ];

    for (const c of cases) {
      const next = applyRoutePresetDefaults(dirty, c.preset);
      expect(next.preset).toBe(c.preset);
      expect(next.leadSec).toBe(c.leadSec);
      expect(next.maxBuyPrice).toBe(DEFAULT_LIVE_CONFIG.maxBuyPrice);
      expect(next.fokCap).toBe(c.fokCap);
      expect(next.fokSweepCap).toBe(c.fokSweepCap);
      expect(next.enableMaker).toBe(c.enableMaker);
      expect(next.makerOffset).toBe(DEFAULT_LIVE_CONFIG.makerOffset);
      expect(next.makerCancelAfterOpenSec).toBe(
        DEFAULT_LIVE_CONFIG.makerCancelAfterOpenSec,
      );
      expect(next.spotCancelBp).toBe(DEFAULT_LIVE_CONFIG.spotCancelBp);
      expect(next.minMarketProb).toBe(DEFAULT_LIVE_CONFIG.minMarketProb);
      expect(next.maxModelDivergence).toBe(
        DEFAULT_LIVE_CONFIG.maxModelDivergence,
      );
      expectGlobalRiskPreserved(dirty, next);
    }
  });

  it("resets all BookLead20s custom fields from BOOKLEAD_PRESETS on switch and re-click", () => {
    const dirty = buildDirtyConfig();
    const presets: BookLeadPreset[] = [
      "booklead-pure", // same as dirty.bookLeadPreset -> re-click reset!
      "booklead-balanced",
      "booklead-pure-20s",
    ];
    for (const pid of presets) {
      const rule = BOOKLEAD_PRESETS[pid];
      const next = applyBookLeadPresetDefaults(dirty, pid);
      expect(next.bookLeadPreset).toBe(pid);
      expect(next.bookLeadMinDiff).toBe(rule.minDiff);
      expect(next.bookLeadMinBuyPrice).toBe(rule.minAsk);
      expect(next.bookLeadMaxBuyPrice).toBe(rule.maxAsk);
      expect(next.bookLeadMaxOverround).toBe(rule.maxOverround);
      expect(validatePriceBands(next)).toBe("");
      expectGlobalRiskPreserved(dirty, next);
    }
  });

  it("resets all TianjinTRNG 8 modes' scoped fields accurately on switch and same-mode re-click", () => {
    const dirty = buildDirtyConfig();
    const blBal = BOOKLEAD_PRESETS["booklead-balanced"];
    const modes: TrngBoostMode[] = [
      "booklead-coincide", // same as dirty.trngBoostMode -> re-click reset!
      "booklead-k1",
      "booklead-3tier",
      "balanced-boost",
      "pure-shield",
      "low-bleed",
      "early45",
      "classic",
    ];

    for (const mode of modes) {
      const rule = TRNG_BOOST_PRESETS[mode];
      const next = applyTrngBoostModeDefaults(dirty, mode);
      expect(next.trngBoostMode).toBe(mode);
      expect(next.trngMinBuyPrice).toBe(
        rule.minAskFloorOverride ?? DEFAULT_LIVE_CONFIG.trngMinBuyPrice,
      );
      expect(next.trngMaxBuyPrice).toBe(DEFAULT_LIVE_CONFIG.trngMaxBuyPrice);

      if (rule.usesBoostMaxBuyPrice) {
        expect(next.trngBoostMaxBuyPrice).toBe(
          DEFAULT_LIVE_CONFIG.trngBoostMaxBuyPrice,
        );
      }
      if (rule.shield60Prior < 99) {
        expect(next.shieldMaxBuyPrice).toBe(
          DEFAULT_LIVE_CONFIG.shieldMaxBuyPrice,
        );
      }
      if (rule.bookLeadFusion !== null) {
        expect(next.bookLeadMinDiff).toBe(blBal.minDiff);
        expect(next.bookLeadMinBuyPrice).toBe(blBal.minAsk);
        expect(next.bookLeadMaxBuyPrice).toBe(blBal.maxAsk);
        expect(next.bookLeadMaxOverround).toBe(blBal.maxOverround);
      }
      if (rule.bookLeadFusion === "coincide") {
        expect(next.trngCoincideTilt).toBe(
          DEFAULT_LIVE_CONFIG.trngCoincideTilt,
        );
      }
      expect(validatePriceBands(next)).toBe("");
      expectGlobalRiskPreserved(dirty, next);
    }

    // Specific verify: pure-shield resets floor to 0.42, then switching to classic restores 0.45
    const pureShield = applyTrngBoostModeDefaults(dirty, "pure-shield");
    expect(pureShield.trngMinBuyPrice).toBe(0.42);
    const backToClassic = applyTrngBoostModeDefaults(pureShield, "classic");
    expect(backToClassic.trngMinBuyPrice).toBe(0.45);
    expect(backToClassic.trngMaxBuyPrice).toBe(0.55);
  });

  it("resets VolRev-TRNG reversal band (and TRNG fallback band when enabled) on switch and re-click", () => {
    const dirty = buildDirtyConfig();
    const presets: VolRevPreset[] = [
      "volrev-allweather", // same as dirty.volRevPreset -> re-click reset!
      "volrev-pro",
      "volrev-pure",
    ];
    for (const pid of presets) {
      const rule = VOLREV_PRESETS[pid];
      const next = applyVolRevPresetDefaults(dirty, pid);
      expect(next.volRevPreset).toBe(pid);
      expect(next.volRevMinBuyPrice).toBe(rule.revPriceBand[0]);
      expect(next.volRevMaxBuyPrice).toBe(rule.revPriceBand[1]);
      if (rule.enableTrng) {
        expect(next.trngMinBuyPrice).toBe(rule.trngPriceBand[0]);
        expect(next.trngMaxBuyPrice).toBe(rule.trngPriceBand[1]);
      } else {
        // volrev-pure disables TRNG leg, so existing custom TRNG band is left intact
        expect(next.trngMinBuyPrice).toBe(dirty.trngMinBuyPrice);
        expect(next.trngMaxBuyPrice).toBe(dirty.trngMaxBuyPrice);
      }
      expect(validatePriceBands(next)).toBe("");
      expectGlobalRiskPreserved(dirty, next);
    }
  });

  it("resets LowStreak-20D shieldMaxBuyPrice on switch and same-preset re-click", () => {
    const dirty = buildDirtyConfig();
    const presets: LowStreakPreset[] = [
      "hybrid-floor20", // same as dirty.lowStreakPreset -> re-click reset!
      "hybrid-quality",
      "hybrid-balanced",
    ];
    for (const pid of presets) {
      const next = applyLowStreakPresetDefaults(dirty, pid);
      expect(next.lowStreakPreset).toBe(pid);
      expect(next.shieldMaxBuyPrice).toBe(
        DEFAULT_LIVE_CONFIG.shieldMaxBuyPrice,
      );
      expectGlobalRiskPreserved(dirty, next);
    }
  });

  it("resets provisionalGuardBp to 4.0 when clicking local_guarded (including re-click) while preserving global risk", () => {
    const dirty = buildDirtyConfig();
    const reClicked = applyProvisionalModeDefaults(dirty, "local_guarded");
    expect(reClicked.provisionalSettlementMode).toBe("local_guarded");
    expect(reClicked.provisionalGuardBp).toBe(4.0);
    expectGlobalRiskPreserved(dirty, reClicked);

    const modes: ProvisionalSettlementMode[] = [
      "local_always",
      "official_only",
    ];
    for (const m of modes) {
      const next = applyProvisionalModeDefaults(dirty, m);
      expect(next.provisionalSettlementMode).toBe(m);
      expectGlobalRiskPreserved(dirty, next);
    }
  });

  it("surfaces preset-reset diffs cleanly in describeConfigChanges & survives normalizeLiveConfig", () => {
    const customServerCfg = normalizeLiveConfig({
      signalEngine: "booklead-20s",
      bookLeadPreset: "booklead-balanced",
      bookLeadMinDiff: 0.08,
      bookLeadMinBuyPrice: 0.52,
      bookLeadMaxBuyPrice: 0.78,
      stakesUsd: [5, 8, 13, 21, 33, 53, 85, 136],
      dailyLossLimitUsd: 300,
    });
    const resetDraft = applyBookLeadPresetDefaults(
      customServerCfg,
      "booklead-balanced",
    );
    const diffs = describeConfigChanges(customServerCfg, resetDraft);
    expect(diffs.some((d) => d.includes("BookLead20s(booklead-balanced"))).toBe(
      true,
    );
    const normalized = normalizeLiveConfig(resetDraft, customServerCfg);
    expect(normalized.bookLeadMinDiff).toBe(0.16);
    expect(normalized.bookLeadMinBuyPrice).toBe(0.58);
    expect(normalized.bookLeadMaxBuyPrice).toBe(0.68);
    expect(normalized.bookLeadMaxOverround).toBe(1.03);
    expect(normalized.stakesUsd).toEqual([5, 8, 13, 21, 33, 53, 85, 136]);
    expect(normalized.dailyLossLimitUsd).toBe(300);
  });
});

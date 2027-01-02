/**
 * Pulse5-BookLead20s v1.0.0 — Pre-Open 20s Book-Advantage Favorite-Follow Module
 *
 * Pure, synchronous, zero-Node-dep, zero-REST (<0.05ms) decision module for Live Engine v3.7.
 * Strictly restricted to the 3 Blind-OOS positive-EV Favorite presets (Underdog presets were
 * 5/5 falsified at -7.82% to -12.07% ROI with 12-23 eight-tier breaches in 19.16d and are
 * intentionally excluded from production):
 *   - `booklead-balanced` (default): dt in [-10s, -1s], 2s sustain, diff >= 16c, ask in [58c, 68c],
 *                                    overround <= 1.03, spot 60s-TWAP agreement >= 3.0bp.
 *   - `booklead-pure`:               dt in [-15s, -1s], 3s sustain, diff >= 16c, ask in [58c, 68c],
 *                                    overround <= 1.03, 0 spot dependency (4/4 weekly blocks green).
 *   - `booklead-pure-20s`:           dt in [-20s, -1s], 2s sustain, diff >= 16c, ask in [58c, 68c],
 *                                    overround <= 1.03, 0 spot dependency (full 20s scan).
 *
 * Bit-exact parity with research prototype `Pulse5-BookLead20s/booklead20s.mjs`.
 */

import type { Direction } from "./pulse";

export const BOOKLEAD20S_VERSION = "1.0.0" as const;

export type BookLeadPreset =
  | "booklead-balanced"
  | "booklead-pure"
  | "booklead-pure-20s";

export type BookLeadRule = {
  readonly id: BookLeadPreset;
  readonly dtStart: number;
  readonly dtEnd: number;
  readonly minDiff: number;
  readonly maxDiff: number;
  readonly minAsk: number;
  readonly maxAsk: number;
  readonly maxOverround: number;
  readonly sustainSec: number;
  readonly spotMode: "none" | "agree_target";
  readonly minSpotBp: number;
  readonly fokSlipAllow: number;
};

export const BOOKLEAD_PRESETS: Readonly<Record<BookLeadPreset, BookLeadRule>> =
  Object.freeze({
    "booklead-balanced": Object.freeze({
      id: "booklead-balanced",
      dtStart: -10,
      dtEnd: -1,
      minDiff: 0.16,
      maxDiff: 1.0,
      minAsk: 0.58,
      maxAsk: 0.68,
      maxOverround: 1.03,
      sustainSec: 2,
      spotMode: "agree_target",
      minSpotBp: 3.0,
      fokSlipAllow: 0.02,
    }),
    "booklead-pure": Object.freeze({
      id: "booklead-pure",
      dtStart: -15,
      dtEnd: -1,
      minDiff: 0.16,
      maxDiff: 1.0,
      minAsk: 0.58,
      maxAsk: 0.68,
      maxOverround: 1.03,
      sustainSec: 3,
      spotMode: "none",
      minSpotBp: 0.0,
      fokSlipAllow: 0.02,
    }),
    "booklead-pure-20s": Object.freeze({
      id: "booklead-pure-20s",
      dtStart: -20,
      dtEnd: -1,
      minDiff: 0.16,
      maxDiff: 1.0,
      minAsk: 0.58,
      maxAsk: 0.68,
      maxOverround: 1.03,
      sustainSec: 2,
      spotMode: "none",
      minSpotBp: 0.0,
      fokSlipAllow: 0.02,
    }),
  });

export type BookLeadConfigOverrides = {
  minDiff?: number;
  minAsk?: number;
  maxAsk?: number;
  maxOverround?: number;
};

export type BookLeadFrameInput = {
  dt: number;
  upAsk: number | null;
  downAsk: number | null;
  spotNow?: number | null;
  twapKnown?: number | null;
};

export type BookLeadFrameState = {
  streakSide: Direction | 0;
  streakLen: number;
  fired: boolean;
};

export type BookLeadEvalResult = {
  action: "fire" | "hold_debounce" | "skip" | "wait" | "already_fired";
  preset: BookLeadPreset;
  side: Direction | 0;
  favSide: Direction | 0;
  dt: number;
  upAsk: number | null;
  downAsk: number | null;
  favAsk: number | null;
  askDiff: number | null;
  overround: number | null;
  spotDiffBp: number | null;
  spotConfirmed: boolean;
  sustainSec: number;
  needSustainSec: number;
  limitPrice: number | null;
  reason: string;
  nextState: BookLeadFrameState;
};

function round4(x: number): number {
  return Math.round(x * 10000) / 10000;
}

export function resolveBookLeadRule(
  preset: BookLeadPreset = "booklead-balanced",
  overrides?: BookLeadConfigOverrides,
): BookLeadRule {
  const base = BOOKLEAD_PRESETS[preset] ?? BOOKLEAD_PRESETS["booklead-balanced"];
  if (!overrides) return base;
  return {
    ...base,
    minDiff:
      typeof overrides.minDiff === "number" && Number.isFinite(overrides.minDiff)
        ? overrides.minDiff
        : base.minDiff,
    minAsk:
      typeof overrides.minAsk === "number" && Number.isFinite(overrides.minAsk)
        ? overrides.minAsk
        : base.minAsk,
    maxAsk:
      typeof overrides.maxAsk === "number" && Number.isFinite(overrides.maxAsk)
        ? overrides.maxAsk
        : base.maxAsk,
    maxOverround:
      typeof overrides.maxOverround === "number" &&
      Number.isFinite(overrides.maxOverround)
        ? overrides.maxOverround
        : base.maxOverround,
  };
}

export function bookLeadRequiresSpot(
  preset: BookLeadPreset = "booklead-balanced",
): boolean {
  const base = BOOKLEAD_PRESETS[preset] ?? BOOKLEAD_PRESETS["booklead-balanced"];
  return base.spotMode === "agree_target";
}

function inspectBookLeadInstant(
  frame: BookLeadFrameInput,
  rule: BookLeadRule,
): {
  inWindow: boolean;
  qualifies: boolean;
  favSide: Direction | 0;
  upAsk: number | null;
  downAsk: number | null;
  favAsk: number | null;
  askDiff: number | null;
  overround: number | null;
  spotDiffBp: number | null;
  spotConfirmed: boolean;
  reason: string;
} {
  const dt = frame.dt;
  const upAsk =
    typeof frame.upAsk === "number" && Number.isFinite(frame.upAsk) && frame.upAsk > 0
      ? frame.upAsk
      : null;
  const downAsk =
    typeof frame.downAsk === "number" &&
    Number.isFinite(frame.downAsk) &&
    frame.downAsk > 0
      ? frame.downAsk
      : null;

  let spotDiffBp: number | null = null;
  if (
    typeof frame.spotNow === "number" &&
    Number.isFinite(frame.spotNow) &&
    typeof frame.twapKnown === "number" &&
    Number.isFinite(frame.twapKnown) &&
    frame.twapKnown > 0
  ) {
    spotDiffBp = ((frame.spotNow - frame.twapKnown) / frame.twapKnown) * 10000;
  }

  const inWindow =
    Number.isFinite(dt) && dt >= rule.dtStart && dt <= rule.dtEnd;

  if (upAsk === null || downAsk === null) {
    return {
      inWindow,
      qualifies: false,
      favSide: 0,
      upAsk,
      downAsk,
      favAsk: null,
      askDiff: null,
      overround: null,
      spotDiffBp,
      spotConfirmed: rule.spotMode === "none",
      reason: inWindow ? "book_missing" : "outside_window",
    };
  }

  const overround = upAsk + downAsk;
  const signedDiff = upAsk - downAsk;
  const favSide: Direction | 0 =
    signedDiff > 1e-9 ? 1 : signedDiff < -1e-9 ? -1 : 0;
  const askDiff = Math.abs(signedDiff);
  const favAsk = favSide === 1 ? upAsk : favSide === -1 ? downAsk : Math.max(upAsk, downAsk);

  if (!inWindow) {
    return {
      inWindow: false,
      qualifies: false,
      favSide,
      upAsk,
      downAsk,
      favAsk,
      askDiff,
      overround,
      spotDiffBp,
      spotConfirmed:
        rule.spotMode === "none"
          ? true
          : favSide !== 0 &&
            spotDiffBp !== null &&
            favSide * spotDiffBp >= rule.minSpotBp - 1e-9,
      reason: "outside_window",
    };
  }

  if (favSide === 0) {
    return {
      inWindow: true,
      qualifies: false,
      favSide: 0,
      upAsk,
      downAsk,
      favAsk,
      askDiff: 0,
      overround,
      spotDiffBp,
      spotConfirmed: rule.spotMode === "none",
      reason: "tie_book",
    };
  }

  const okBook =
    askDiff >= rule.minDiff - 1e-9 &&
    askDiff <= rule.maxDiff + 1e-9 &&
    favAsk >= rule.minAsk - 1e-9 &&
    favAsk <= rule.maxAsk + 1e-9 &&
    overround <= rule.maxOverround + 1e-9;

  let okSpot = true;
  if (rule.spotMode === "agree_target") {
    if (spotDiffBp === null) {
      okSpot = false;
    } else {
      const spotSide: Direction | 0 =
        spotDiffBp > 0 ? 1 : spotDiffBp < 0 ? -1 : 0;
      if (
        spotSide !== favSide ||
        favSide * spotDiffBp < rule.minSpotBp - 1e-9
      ) {
        okSpot = false;
      }
    }
  }

  if (!okBook || !okSpot) {
    const reason = !okBook
      ? overround > rule.maxOverround + 1e-9
        ? "overround_too_wide"
        : askDiff < rule.minDiff - 1e-9
          ? "diff_below_min"
          : favAsk < rule.minAsk - 1e-9
            ? "ask_below_min"
            : "ask_above_max"
      : "spot_not_confirmed";
    return {
      inWindow: true,
      qualifies: false,
      favSide,
      upAsk,
      downAsk,
      favAsk,
      askDiff,
      overround,
      spotDiffBp,
      spotConfirmed: okSpot,
      reason,
    };
  }

  return {
    inWindow: true,
    qualifies: true,
    favSide,
    upAsk,
    downAsk,
    favAsk,
    askDiff,
    overround,
    spotDiffBp,
    spotConfirmed: okSpot,
    reason:
      rule.spotMode === "agree_target"
        ? "booklead_fav_spot_ok"
        : "booklead_fav_pure",
  };
}

/**
 * Pure single-second step evaluation matching `Pulse5-BookLead20s/booklead20s.mjs` bit-for-bit.
 */
export function evaluateBookLeadFrame(
  frame: BookLeadFrameInput,
  presetOrRule: BookLeadPreset | BookLeadRule = "booklead-balanced",
  state: BookLeadFrameState = { streakSide: 0, streakLen: 0, fired: false },
): BookLeadEvalResult {
  const rule =
    typeof presetOrRule === "string"
      ? resolveBookLeadRule(presetOrRule)
      : presetOrRule;
  if (state.fired) {
    return {
      action: "already_fired",
      preset: rule.id,
      side: 0,
      favSide: 0,
      dt: frame.dt,
      upAsk: frame.upAsk,
      downAsk: frame.downAsk,
      favAsk: null,
      askDiff: null,
      overround: null,
      spotDiffBp: null,
      spotConfirmed: false,
      sustainSec: state.streakLen,
      needSustainSec: rule.sustainSec,
      limitPrice: null,
      reason: "slot_already_fired",
      nextState: state,
    };
  }

  const snap = inspectBookLeadInstant(frame, rule);
  if (!snap.inWindow) {
    return {
      action: "wait",
      preset: rule.id,
      side: 0,
      favSide: snap.favSide,
      dt: frame.dt,
      upAsk: snap.upAsk,
      downAsk: snap.downAsk,
      favAsk: snap.favAsk,
      askDiff: snap.askDiff,
      overround: snap.overround,
      spotDiffBp: snap.spotDiffBp,
      spotConfirmed: snap.spotConfirmed,
      sustainSec: 0,
      needSustainSec: rule.sustainSec,
      limitPrice: null,
      reason: snap.reason,
      nextState: { streakSide: 0, streakLen: 0, fired: false },
    };
  }

  if (!snap.qualifies || snap.favSide === 0 || snap.favAsk === null) {
    return {
      action: "skip",
      preset: rule.id,
      side: 0,
      favSide: snap.favSide,
      dt: frame.dt,
      upAsk: snap.upAsk,
      downAsk: snap.downAsk,
      favAsk: snap.favAsk,
      askDiff: snap.askDiff,
      overround: snap.overround,
      spotDiffBp: snap.spotDiffBp,
      spotConfirmed: snap.spotConfirmed,
      sustainSec: 0,
      needSustainSec: rule.sustainSec,
      limitPrice: null,
      reason: snap.reason,
      nextState: { streakSide: 0, streakLen: 0, fired: false },
    };
  }

  const nextStreakLen =
    state.streakSide === snap.favSide ? state.streakLen + 1 : 1;
  if (nextStreakLen < rule.sustainSec) {
    return {
      action: "hold_debounce",
      preset: rule.id,
      side: 0,
      favSide: snap.favSide,
      dt: frame.dt,
      upAsk: snap.upAsk,
      downAsk: snap.downAsk,
      favAsk: snap.favAsk,
      askDiff: snap.askDiff,
      overround: snap.overround,
      spotDiffBp: snap.spotDiffBp,
      spotConfirmed: snap.spotConfirmed,
      sustainSec: nextStreakLen,
      needSustainSec: rule.sustainSec,
      limitPrice: null,
      reason: `debounce_${nextStreakLen}_of_${rule.sustainSec}`,
      nextState: {
        streakSide: snap.favSide,
        streakLen: nextStreakLen,
        fired: false,
      },
    };
  }

  const limitPrice = round4(
    Math.min(rule.maxAsk + 0.01, snap.favAsk + rule.fokSlipAllow),
  );
  return {
    action: "fire",
    preset: rule.id,
    side: snap.favSide,
    favSide: snap.favSide,
    dt: frame.dt,
    upAsk: snap.upAsk,
    downAsk: snap.downAsk,
    favAsk: snap.favAsk,
    askDiff: snap.askDiff,
    overround: snap.overround,
    spotDiffBp: snap.spotDiffBp,
    spotConfirmed: snap.spotConfirmed,
    sustainSec: nextStreakLen,
    needSustainSec: rule.sustainSec,
    limitPrice,
    reason: snap.reason,
    nextState: {
      streakSide: snap.favSide,
      streakLen: nextStreakLen,
      fired: true,
    },
  };
}

/**
 * Evaluates a causal sequence of 1s pre-open frames (dt = -20..-1) for one 5m slot.
 */
export function evaluateBookLeadSlot(
  frames: readonly BookLeadFrameInput[],
  presetOrRule: BookLeadPreset | BookLeadRule = "booklead-balanced",
): BookLeadEvalResult {
  const rule =
    typeof presetOrRule === "string"
      ? resolveBookLeadRule(presetOrRule)
      : presetOrRule;
  let state: BookLeadFrameState = { streakSide: 0, streakLen: 0, fired: false };
  let last: BookLeadEvalResult | null = null;
  for (const frame of frames) {
    const res = evaluateBookLeadFrame(frame, rule, state);
    state = res.nextState;
    last = res;
    if (res.action === "fire") return res;
  }
  return (
    last ?? {
      action: "skip",
      preset: rule.id,
      side: 0,
      favSide: 0,
      dt: -1,
      upAsk: null,
      downAsk: null,
      favAsk: null,
      askDiff: null,
      overround: null,
      spotDiffBp: null,
      spotConfirmed: false,
      sustainSec: 0,
      needSustainSec: rule.sustainSec,
      limitPrice: null,
      reason: "window_ended",
      nextState: state,
    }
  );
}

type SecondSample = {
  ok: boolean;
  side: Direction | 0;
};

type SlotTrack = {
  ruleKey: string;
  samples: Map<number, SecondSample>;
};

function ruleFingerprint(rule: BookLeadRule): string {
  return `${rule.id}|${rule.dtStart}|${rule.dtEnd}|${rule.minDiff.toFixed(4)}|${rule.minAsk.toFixed(4)}|${rule.maxAsk.toFixed(4)}|${rule.maxOverround.toFixed(4)}|${rule.sustainSec}|${rule.spotMode}|${rule.minSpotBp.toFixed(2)}`;
}

/**
 * Live-Safe Integer-Second Deduplicated Debounce Tracker (`BookLeadSlotTracker`):
 *
 * Critical live-trading guard:
 *   `evaluateNextSlot()` is invoked multiple times per second (500ms timer, sub-100ms L2 WS
 *   updates, and UI 1s snapshot polling). Calling it 10 times inside the SAME integer second
 *   MUST count as ONLY 1 second of sustain — never falsely triggering 2s/3s debounce in 300ms!
 *
 * Semantics:
 *   - Samples are keyed strictly by `(slotT, integer dt)` where `dt = nowSec - slotT`.
 *   - Repeated evaluations within the same integer `dt` overwrite only that second's sample.
 *   - `sustainSec` counts contiguous backward integer seconds `[dt, dt-1, ...]` inside
 *     `[rule.dtStart, rule.dtEnd]` with `ok === true && side === favSide`.
 *   - Any gap second, failed check, overround breach, or side flip immediately resets the streak.
 *   - Bounded memory: retains at most 8 recent slots; pure synchronous (<0.05ms, 0 REST).
 */
export class BookLeadSlotTracker {
  private readonly slots = new Map<number, SlotTrack>();

  resetSlot(slotT: number): void {
    this.slots.delete(slotT);
  }

  clear(): void {
    this.slots.clear();
  }

  evaluate(
    slotT: number,
    frame: BookLeadFrameInput,
    rule: BookLeadRule,
  ): BookLeadEvalResult {
    const dtInt = Math.trunc(frame.dt);
    const snap = inspectBookLeadInstant({ ...frame, dt: dtInt }, rule);
    const key = ruleFingerprint(rule);

    let track = this.slots.get(slotT);
    if (!track || track.ruleKey !== key) {
      track = { ruleKey: key, samples: new Map<number, SecondSample>() };
      this.slots.set(slotT, track);
      if (this.slots.size > 8) {
        const oldest = Math.min(...this.slots.keys());
        this.slots.delete(oldest);
      }
    }

    if (!snap.inWindow) {
      return {
        action: "wait",
        preset: rule.id,
        side: 0,
        favSide: snap.favSide,
        dt: dtInt,
        upAsk: snap.upAsk,
        downAsk: snap.downAsk,
        favAsk: snap.favAsk,
        askDiff: snap.askDiff,
        overround: snap.overround,
        spotDiffBp: snap.spotDiffBp,
        spotConfirmed: snap.spotConfirmed,
        sustainSec: 0,
        needSustainSec: rule.sustainSec,
        limitPrice: null,
        reason: snap.reason,
        nextState: { streakSide: 0, streakLen: 0, fired: false },
      };
    }

    const curOk = snap.qualifies && snap.favSide !== 0 && snap.favAsk !== null;
    track.samples.set(dtInt, {
      ok: curOk,
      side: curOk ? snap.favSide : 0,
    });

    if (!curOk || snap.favSide === 0 || snap.favAsk === null) {
      return {
        action: "skip",
        preset: rule.id,
        side: 0,
        favSide: snap.favSide,
        dt: dtInt,
        upAsk: snap.upAsk,
        downAsk: snap.downAsk,
        favAsk: snap.favAsk,
        askDiff: snap.askDiff,
        overround: snap.overround,
        spotDiffBp: snap.spotDiffBp,
        spotConfirmed: snap.spotConfirmed,
        sustainSec: 0,
        needSustainSec: rule.sustainSec,
        limitPrice: null,
        reason: snap.reason,
        nextState: { streakSide: 0, streakLen: 0, fired: false },
      };
    }

    // Count contiguous backward integer seconds matching `snap.favSide` inside `[rule.dtStart, dtInt]`.
    let sustain = 0;
    for (let d = dtInt; d >= rule.dtStart; d--) {
      const s = track.samples.get(d);
      if (!s || !s.ok || s.side !== snap.favSide) break;
      sustain += 1;
    }

    if (sustain < rule.sustainSec) {
      return {
        action: "hold_debounce",
        preset: rule.id,
        side: 0,
        favSide: snap.favSide,
        dt: dtInt,
        upAsk: snap.upAsk,
        downAsk: snap.downAsk,
        favAsk: snap.favAsk,
        askDiff: snap.askDiff,
        overround: snap.overround,
        spotDiffBp: snap.spotDiffBp,
        spotConfirmed: snap.spotConfirmed,
        sustainSec: sustain,
        needSustainSec: rule.sustainSec,
        limitPrice: null,
        reason: `debounce_${sustain}_of_${rule.sustainSec}`,
        nextState: {
          streakSide: snap.favSide,
          streakLen: sustain,
          fired: false,
        },
      };
    }

    const limitPrice = round4(
      Math.min(rule.maxAsk + 0.01, snap.favAsk + rule.fokSlipAllow),
    );
    return {
      action: "fire",
      preset: rule.id,
      side: snap.favSide,
      favSide: snap.favSide,
      dt: dtInt,
      upAsk: snap.upAsk,
      downAsk: snap.downAsk,
      favAsk: snap.favAsk,
      askDiff: snap.askDiff,
      overround: snap.overround,
      spotDiffBp: snap.spotDiffBp,
      spotConfirmed: snap.spotConfirmed,
      sustainSec: sustain,
      needSustainSec: rule.sustainSec,
      limitPrice,
      reason: snap.reason,
      nextState: {
        streakSide: snap.favSide,
        streakLen: sustain,
        fired: true,
      },
    };
  }
}

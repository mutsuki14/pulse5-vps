import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { gzipSync, gunzipSync } from "node:zlib";
import {
  bayesianPosteriorProb,
  evaluateGtdLimit,
  evaluateOrderbook,
  makerConditionalProb,
  nextPrior,
  nextPriorState,
  opening,
  polymarketTakerFee,
  review,
  routeOrder,
} from "../shared/engine";
import {
  blank,
  defaultMode,
  levels,
  modeRules,
  modes,
} from "../shared/pulse";
import type {
  Bar,
  Direction,
  MarketSnapshot,
  Opening,
  Round,
} from "../shared/pulse";

const t = 1798300800;
function fixture(): Bar[] {
  return Array.from({ length: 61 }, (_, i) => ({
    t: t - (61 - i) * 60,
    o: 100 + i,
    c: 100.5 + i,
    h: 102 + i,
    l: 99 + i,
    v: 10 + i,
  }));
}
function cleanBullishBars(): Bar[] {
  return Array.from({ length: 61 }, (_, i) => {
    const o = 50_000 + (i % 7);
    if (i === 60) {
      return {
        t: t - 60,
        o,
        h: o + 10,
        l: o - 2,
        c: o + 10,
        v: 1,
      };
    }
    return {
      t: t - (61 - i) * 60,
      o,
      h: o + 2,
      l: o - 1,
      c: o + 1,
      v: 1,
    };
  });
}
function completed(o: Opening): Round {
  return {
    ...o,
    open: 161,
    review: null,
    proxy: 1,
    end: 162,
    official: null,
    ai: null,
    source: "archive",
  };
}
function unitTests() {
  assert.equal(defaultMode, "base");
  const bars = fixture();
  const snap = opening(t, bars, blank())!;
  assert(snap);
  assert.equal(snap.version, "2.2.0");
  assert.equal(snap.features.length, 10);
  assert.equal(snap.slow, 1);
  assert.equal(snap.correction, 0.16);
  assert.equal(snap.anchor, 160.375);
  assert.equal(snap.score, snap.prob);
  assert(snap.prob > 0 && snap.prob < 1);
  assert(snap.scaleHyb > 0 && Number.isFinite(snap.zHyb) && Number.isFinite(snap.zPhys));
  assert(snap.flips15 >= 0 && snap.flips15 <= 1);
  assert.equal(snap.picks.base.need, modeRules.base.pLevels[0]);
  assert.equal(opening(t, bars.slice(1), blank()), null);
  assert.equal(opening(t, [...bars, bars[60]], blank()), null);
  assert.equal(opening(t, [...bars].reverse(), blank()), null);
  assert.equal(opening(t + 60, bars, blank()), null);
  const gap = bars.map((b) => ({ ...b }));
  gap[20].t -= 60;
  assert.equal(opening(t, gap, blank()), null);
  const invalid = bars.map((b) => ({ ...b }));
  invalid[20].c = NaN;
  assert.equal(opening(t, invalid, blank()), null);
  assert.equal(
    opening(
      t,
      bars.map((b) => ({ ...b, o: 100, c: 100, h: 100, l: 100 })),
      blank(),
    ),
    null,
  );
  const changedFirst: Bar = { t, o: 200, h: 201, l: 199, c: 200, v: 5 };
  assert.deepEqual(opening(t, bars, blank()), snap); // Future first bar is never an argument.
  const frozen = JSON.stringify(snap);
  const r = review(snap, changedFirst);
  const s4Bp = ((snap.scaleHyb * Math.sqrt(10 / 3)) / snap.anchor) * 10000;
  const s4Adj = 7.5 * Math.pow(s4Bp / 7.5, 0.9);
  const s4PhysBp = Math.sqrt(s4Adj * s4Adj + 1.0);
  assert.equal(
    r.z,
    (((200 - snap.anchor - snap.correction) / snap.anchor) * 10000) / s4PhysBp,
  );
  assert.equal(r.side, 1);
  assert(typeof r.prob === "number" && r.prob >= 0.72);
  assert.equal(JSON.stringify(snap), frozen);
  assert.throws(() => review(snap, { ...changedFirst, t: t + 60 }), RangeError);
  // Review fallback for legacy openings without scaleHyb still respects calibrated threshold.
  const legacySnap: Opening = {
    t,
    anchor: 100,
    z: 0.5,
    slow: 1,
    correction: 0,
    score: 0.7,
    features: Array(12).fill(0),
    picks: snap.picks,
  };
  const flatReview = review(legacySnap, {
    t,
    o: 100,
    h: 101,
    l: 99,
    c: 100,
    v: 1,
  });
  assert.equal(flatReview.side, 0);
  const strongReview = review(legacySnap, {
    t,
    o: 100,
    h: 104,
    l: 100,
    c: 104,
    v: 1,
  });
  assert.equal(strongReview.side, 1);

  // Official-first streak transitions: official Chainlink settlement overrides proxy.
  assert.deepEqual(nextPrior(null), blank());
  const done = completed(snap);
  for (const mode of modes)
    done.picks[mode] = { side: 0, prior: 2, need: levels[mode][2] };
  assert.deepEqual(nextPrior(done), { strict: 2, normal: 2, base: 2 });
  done.picks.strict.side = -1;
  done.picks.normal.side = 1;
  assert.deepEqual(nextPrior(done), { strict: 3, normal: 0, base: 2 });
  assert.deepEqual(nextPrior({ ...done, proxy: null }), blank());
  assert.deepEqual(nextPrior({ ...done, end: null }), blank());

  // Proxy says +1 (normal hit), but official says -1 (normal miss, strict hit): official MUST win!
  const conflictRound: Round = {
    ...done,
    proxy: 1,
    official: { side: -1, start: 100, end: 99 },
  };
  assert.deepEqual(nextPrior(conflictRound), { strict: 0, normal: 3, base: 2 });
  const nextState = nextPriorState(conflictRound, t + 300);
  assert.deepEqual(nextState.prior, { strict: 0, normal: 3, base: 2 });
  assert.equal(nextState.context.normal.lastMissDir, 1);
  assert.equal(nextState.context.normal.lastMissAt, t);
  assert.equal(nextState.context.strict.lastMissDir, 0);
  assert.equal(nextState.context.strict.lastMissAt, null);
  // Non-adjacent slot resets streak state cleanly.
  assert.deepEqual(nextPriorState(conflictRound, t + 600).prior, blank());

  // 5-level escalating thresholds (no cap at prior=2, no martingale loosening).
  const high = opening(t, bars, { strict: 9, normal: 9, base: 9 })!;
  assert.equal(high.picks.strict.need, modeRules.strict.pLevels[4]);
  assert.equal(high.picks.normal.need, modeRules.normal.pLevels[4]);
  assert.equal(high.picks.base.need, modeRules.base.pLevels[4]);
  for (const mode of modes) {
    const pLevels = modeRules[mode].pLevels;
    for (let i = 1; i < pLevels.length; i++) {
      assert(pLevels[i] > pLevels[i - 1]);
    }
  }

  // Same-direction miss penalty, 2-loss short cooldown, and extreme_spike / opp_wick vetoes.
  const bull = cleanBullishBars();
  const bull0 = opening(t, bull, blank())!;
  // Frozen outputs for this fixture from the supplied v2.2.0 model.
  assert(Math.abs(bull0.logitOdd - 1.3995326769067955) < 1e-12);
  assert(Math.abs(bull0.logitTrade - 1.182554769522921) < 1e-12);
  assert(Math.abs(bull0.prob - 0.7861533353348639) < 1e-12);
  assert.equal(bull0.picks.base.side, 1);
  assert.equal(bull0.picks.normal.side, 1);
  assert.equal(bull0.picks.strict.side, 1);
  const sameDir = opening(
    t,
    bull,
    { strict: 1, normal: 1, base: 1 },
    {
      base: { prior: 1, lastMissDir: 1, lastMissAt: t - 300 },
      normal: { prior: 1, lastMissDir: 1, lastMissAt: t - 300 },
      strict: { prior: 1, lastMissDir: -1, lastMissAt: t - 300 },
    },
  )!;
  assert.equal(
    sameDir.picks.base.need,
    modeRules.base.pLevels[1] + modeRules.base.sameDirBump,
  );
  assert.equal(
    sameDir.picks.normal.need,
    modeRules.normal.pLevels[1] + modeRules.normal.sameDirBump,
  );
  assert.equal(sameDir.picks.strict.need, modeRules.strict.pLevels[1]);
  const cooled = opening(
    t,
    bull,
    { strict: 2, normal: 2, base: 2 },
    {
      base: { prior: 2, lastMissDir: 1, lastMissAt: t - 300 },
      normal: { prior: 2, lastMissDir: 1, lastMissAt: t - 300 },
      strict: { prior: 2, lastMissDir: 1, lastMissAt: t - 300 },
    },
  )!;
  assert.equal(cooled.picks.normal.side, 0);
  assert.equal(cooled.picks.normal.veto, "cooldown");
  assert.equal(cooled.picks.strict.side, 0);
  assert.equal(cooled.picks.strict.veto, "cooldown");
  assert.equal(cooled.picks.base.side, 0);
  assert.equal(cooled.picks.base.veto, "cooldown");

  // Proactive 15m whipsaw-chop veto (flips15 > maxFlips).
  const chopBars: Bar[] = Array.from({ length: 61 }, (_, i) => {
    const up = i % 2 === 0;
    const c = 80000 + (up ? 20 : -20);
    return {
      t: t - (61 - i) * 60,
      o: 80000,
      h: Math.max(80000, c) + 5,
      l: Math.min(80000, c) - 5,
      c,
      v: 10,
    };
  });
  chopBars[60] = { t: t - 60, o: 79980, h: 80080, l: 79980, c: 80080, v: 10 };
  const chopRes = opening(t, chopBars, blank())!;
  assert(chopRes.flips15 > modeRules.base.maxFlips);
  assert.equal(chopRes.picks.base.side, 0);
  assert.equal(chopRes.picks.base.veto, "whipsaw_chop");

  // Extreme spike veto (|z| > 1.20) & opposing rejection wick veto.
  const spike = cleanBullishBars();
  spike[60] = {
    ...spike[60],
    l: spike[60].o - 70,
    c: spike[60].o + 1,
    h: spike[60].o + 2,
  };
  const spiked = opening(t, spike, blank())!;
  assert(Math.abs(spiked.z) > modeRules.base.maxZ);
  assert.equal(spiked.picks.base.side, 0);
  assert.equal(spiked.picks.base.veto, "extreme_spike");

  // Bullish close above anchor with >50% opposing upper rejection wick hits opp_wick veto.
  const wicked = cleanBullishBars();
  wicked[60] = {
    ...wicked[60],
    o: wicked[60].o,
    l: wicked[60].o - 2,
    c: wicked[60].o + 10,
    h: wicked[60].o + 22,
  };
  const wickRes = opening(t, wicked, blank())!;
  assert(wickRes.oppWickRatio > modeRules.base.maxOppWick);
  assert.equal(wickRes.picks.base.side, 0);
  assert.equal(wickRes.picks.base.veto, "opp_wick");
  assert.equal(wickRes.picks.strict.side, 0);

  // Polymarket parabolic taker fee & sweep-VWAP EV-Gate evaluation.
  assert.equal(polymarketTakerFee(0.5, 0.05), 0.0125);
  assert.equal(polymarketTakerFee(0.6, 0.05), 0.012);
  const market: MarketSnapshot = {
    t,
    now: t + 5,
    minSize: 5,
    tick: "0.01",
    fee: { rate: 0.05, exponent: 1, takerOnly: true },
    up: {
      timestamp: t + 4,
      bids: [{ price: 0.68, size: 100 }],
      asks: [
        { price: 0.69, size: 50 },
        { price: 0.71, size: 200 },
      ],
    },
    down: {
      timestamp: t + 4,
      bids: [{ price: 0.29, size: 100 }],
      asks: [{ price: 0.32, size: 100 }],
    },
  };
  const okEv = evaluateOrderbook(bull0, "base", market, {
    stakeUsd: 100,
    minEdge: 0.02,
    maxBuyPrice: 0.78,
  });
  assert.equal(okEv.allowed, true);
  assert.equal(okEv.reason, "ok");
  assert(okEv.vwapAsk! > 0.69 && okEv.vwapAsk! < 0.71);
  assert(okEv.netEdgeTaker! >= 0.02);

  // Market-disagrees (<54¢) & toxic-divergence (>12¢) adverse-selection vetoes.
  const flipped: MarketSnapshot = {
    ...market,
    up: {
      timestamp: t + 4,
      bids: [{ price: 0.46, size: 200 }],
      asks: [{ price: 0.48, size: 200 }],
    },
  };
  assert.equal(
    evaluateOrderbook(bull0, "base", flipped, { stakeUsd: 100 }).reason,
    "market_disagrees",
  );
  const toxicDiv: MarketSnapshot = {
    ...market,
    up: {
      timestamp: t + 4,
      bids: [{ price: 0.54, size: 200 }],
      asks: [{ price: 0.56, size: 200 }],
    },
  };
  assert.equal(
    evaluateOrderbook(bull0, "base", toxicDiv, { stakeUsd: 100 }).reason,
    "toxic_divergence",
  );

  const overpriced: MarketSnapshot = {
    ...market,
    up: {
      timestamp: t + 4,
      bids: [{ price: 0.75, size: 200 }],
      asks: [{ price: 0.76, size: 200 }],
    },
  };
  const lowEv = evaluateOrderbook(bull0, "base", overpriced, {
    stakeUsd: 100,
    minEdge: 0.02,
    maxBuyPrice: 0.78,
  });
  assert.equal(lowEv.allowed, false);
  assert.equal(lowEv.reason, "insufficient_ev");

  const emptyBook: MarketSnapshot = {
    ...market,
    up: { ...market.up, asks: [] },
  };
  assert.equal(
    evaluateOrderbook(bull0, "base", emptyBook, { stakeUsd: 50 }).reason,
    "empty_book",
  );
  // GTD resting limit still evaluates EV bound cleanly with empty asks (mid falls back to bid 0.68).
  const gtdOk = evaluateGtdLimit(bull0, "base", emptyBook, 0.68, {
    stakeUsd: 50,
    minEdge: 0.02,
  });
  assert.equal(gtdOk.allowed, true);
  const gtdBad = evaluateGtdLimit(bull0, "base", emptyBook, 0.76, {
    stakeUsd: 50,
    minEdge: 0.02,
  });
  assert.equal(gtdBad.allowed, false);
  assert.equal(gtdBad.reason, "insufficient_ev");

  // V2.2 Bayesian posterior pooling, Maker adverse-selection haircut & Hybrid FOK/GTD Router.
  const bayes = bayesianPosteriorProb(0.65, 0.60, 0.45);
  assert(bayes > 0.60 && bayes < 0.65);
  assert.equal(bayesianPosteriorProb(0.65, 0.60, 0), 0.65);
  assert(makerConditionalProb(bayes, 0.1) < bayes);

  // Hybrid router chooses FOK when netEdgeTaker >= -0.5¢
  const fokRoute = routeOrder(bull0, "base", market, {
    routerMode: "hybrid",
    stakeUsd: 100,
    maxBuyPrice: 0.78,
  });
  assert.equal(fokRoute.route, "fok");
  assert.equal(fokRoute.reason, "ok_fok");

  // When bestAsk makes FOK negative (< -0.5¢) but passive -2¢ Maker (0% fee, post-haircut) is >= 0¢ -> routes to GTD Maker!
  const makerBook: MarketSnapshot = {
    ...market,
    up: {
      timestamp: t + 4,
      bids: [{ price: 0.72, size: 200 }],
      asks: [{ price: 0.74, size: 200 }],
    },
  };
  const base75: Opening = {
    ...bull0,
    prob: 0.75,
    score: 0.75,
    picks: {
      ...bull0.picks,
      base: { side: 1, prior: 0, need: modeRules.base.pLevels[0] },
    },
  };
  const gtdRoute = routeOrder(base75, "base", makerBook, {
    routerMode: "hybrid",
    stakeUsd: 100,
    maxBuyPrice: 0.78,
  });
  assert.equal(gtdRoute.route, "gtd");
  assert.equal(gtdRoute.recommendedLimitPrice, 0.72);
  assert.equal(gtdRoute.recommendedTtlSec, 45);

  // A missing ask, unverifiable fee or invalid book clock must never
  // turn a failed FOK check into an unpriced or unfunded Maker order.
  for (const routerMode of ["hybrid", "gtd"] as const) {
    const check = (book: MarketSnapshot, reason: string) => {
      const result = routeOrder(base75, "base", book, { routerMode });
      assert.equal(result.route, "skip");
      assert.equal(result.reason, reason);
      assert.equal(result.recommendedLimitPrice, null);
    };
    check(emptyBook, "empty_book");
    check({ ...makerBook, fee: undefined }, "unknown_fee");
    check({ ...makerBook, fee: { ...makerBook.fee!, takerOnly: false } }, "unknown_fee");
    check({ ...makerBook, now: undefined }, "stale_book");
    for (const timestamp of [undefined, NaN, t - 1, t + 8]) {
      check({ ...makerBook, up: { ...makerBook.up, timestamp } }, "stale_book");
    }
  }

  // On prior >= 2 loss streak, Hybrid router refuses passive Maker fallback (streak_no_maker) to avoid catching knives!
  const streak75: Opening = {
    ...base75,
    picks: {
      ...base75.picks,
      base: { side: 1, prior: 2, need: modeRules.base.pLevels[2] },
    },
  };
  const streakBlocked = routeOrder(streak75, "base", makerBook, {
    routerMode: "hybrid",
    stakeUsd: 100,
    maxBuyPrice: 0.78,
  });
  assert.equal(streakBlocked.route, "skip");
  assert.equal(streakBlocked.reason, "streak_no_maker");
}

type Input = {
  bars: (number | null)[][];
  reference: (number | null)[][];
  oracle: [number, number, number | null, number[] | null, number][];
  fromTime: number;
  toTime: number;
  output: string;
};
function exportArchive(input: Input) {
  unitTests();
  const bars: Bar[] = input.bars.map(b => ({
    t: b[0]!,
    l: b[1] ?? NaN,
    h: b[2] ?? NaN,
    o: b[3] ?? NaN,
    c: b[4] ?? NaN,
    v: b[5] ?? NaN,
  }));
  const firstTime = bars[0].t;
  const archive: Round[] = [];
  let prev: Round | null = null;
  const differences: Record<string, number> = {};
  const examples: Record<string, unknown[]> = {};
  const maxError: Record<string, number> = {};
  let openingCount = 0,
    completeCount = 0,
    reviewCount = 0;
  const diff = (
    key: string,
    time: number,
    actual: unknown,
    expected: unknown
  ) => {
    differences[key] = (differences[key] ?? 0) + 1;
    if (!examples[key]) examples[key] = [];
    if (examples[key].length < 10)
      examples[key].push({ time, actual, expected });
  };
  const exact = (key: string, time: number, a: unknown, b: unknown) => {
    if (a !== b) diff(key, time, a, b);
  };
  const near = (
    key: string,
    time: number,
    a: number,
    b: number,
    tolerance = 1e-9
  ) => {
    const error = Math.abs(a - b);
    maxError[key] = Math.max(maxError[key] ?? 0, error);
    if (!Number.isFinite(error) || error > tolerance) diff(key, time, a, b);
  };
  input.reference.forEach((ref, i) => {
    // CSV schema: t,ready,complete,anchor,end,proxy,z,score,baseSide,
    // normalPrior,normalNeed,normalSide,strictPrior,strictNeed,strictSide,
    // officialStart,officialEnd,officialSide.
    const time = ref[0]!;
    const ix = (time - firstTime) / 60;
    const before = prev && prev.t + 300 === time ? nextPrior(prev) : blank();
    const snap = opening(time, bars.slice(ix - 61, ix), before);
    exact("ready", time, Number(Boolean(snap)), ref[1]);
    if (!snap) {
      prev = null;
      return;
    }
    openingCount++;
    const first = bars[ix];
    const firstOK = [first.o, first.h, first.l, first.c, first.v].every(
      Number.isFinite
    );
    if (ref[1] === 0) {
      assert(
        !firstOK,
        "Only missing current-slot data may explain a ready difference"
      );
      assert.equal(input.oracle[i][1], 0);
    }
    const firstReview = firstOK ? review(snap, first) : null;
    if (firstReview) reviewCount++;
    const complete =
      bars.slice(ix, ix + 5).length === 5 &&
      bars
        .slice(ix, ix + 5)
        .every(
          (b, j) =>
            b.t === time + j * 60 &&
            [b.o, b.h, b.l, b.c, b.v].every(Number.isFinite)
        );
    const last = bars[ix + 4];
    const end = complete ? (last.o + last.h + last.l + last.c) / 4 : null;
    const proxy: Direction | null =
      end === null ? null : end >= snap.anchor ? 1 : -1;
    if (complete) completeCount++;
    exact("complete", time, Number(complete), ref[2]);
    if (ref[1] === 1) {
      near("anchorCSV", time, snap.anchor, ref[3]!, 0.000051);
      near("zCSV", time, snap.z, ref[6]!);
      near("scoreCSV", time, snap.score, ref[7]!);
      exact("baseSide", time, snap.picks.base.side, ref[8]);
      for (const [mode, j] of [
        ["normal", 9],
        ["strict", 12],
      ] as const) {
        exact(`${mode}Prior`, time, snap.picks[mode].prior, ref[j]);
        near(`${mode}Need`, time, snap.picks[mode].need, ref[j + 1]!);
        exact(`${mode}Side`, time, snap.picks[mode].side, ref[j + 2]);
      }
    }
    if (complete && ref[2] === 1) near("endCSV", time, end!, ref[4]!, 0.000051);
    exact("proxyCSV", time, proxy, ref[5]);
    const oracle = input.oracle[i];
    if (oracle[1]) {
      near("slowOriginal", time, snap.slow, oracle[2]!);
      exact("basePriorOriginal", time, snap.picks.base.prior, oracle[4]);
      snap.features.forEach((x, j) =>
        near(`feature${j + 1}`, time, x, oracle[3]![j])
      );
    }
    if (firstReview) {
      // Pine line 128: independent first-minute formula, frozen opening terms.
      const z1 = (first.c - snap.anchor - snap.correction) / (2 * snap.slow);
      near("reviewZ", time, firstReview.z, z1);
      exact(
        "reviewSide",
        time,
        firstReview.side,
        Math.abs(z1) >= 0.55 ? (z1 >= 0 ? 1 : -1) : 0
      );
    }
    const round: Round = {
      ...snap,
      open: firstOK ? first.o : null,
      review: firstReview,
      end,
      proxy,
      official:
        ref[17] === null
          ? null
          : {
              side: ref[17] as Direction,
              start: ref[15],
              end: ref[16],
            },
      ai: null,
      source: "archive",
    };
    prev = round; // full precision state; round-tripping never affects gate decisions
    if (time >= input.fromTime && time < input.toTime) archive.push(round);
  });
  // Truncate numbers only at the serialization boundary (not timestamps, state or gates).
  const raw = JSON.stringify(archive, (_key, value) =>
    typeof value === "number" && !Number.isInteger(value)
      ? Math.trunc(value * 1e8) / 1e8
      : value
  );
  const compressed = gzipSync(raw, { level: 9 });
  writeFileSync(input.output, compressed);
  const parsed = JSON.parse(gunzipSync(compressed).toString()) as Round[];
  assert.equal(parsed.length, archive.length);
  assert(
    parsed.every(
      (r, i) =>
        r.t >= input.fromTime &&
        r.t < input.toTime &&
        (!i || r.t > parsed[i - 1].t) &&
        r.source === "archive" &&
        r.ai === null
    )
  );
  const report = {
    slotsCompared: input.reference.length,
    days: 373,
    openingCount,
    completeCount,
    reviewCount,
    differences,
    examples,
    maxError,
    archive: {
      rounds: archive.length,
      complete: archive.filter(r => r.proxy !== null).length,
      official: archive.filter(r => r.official !== null).length,
      missingOfficial: archive.filter(r => r.official === null).length,
      first: archive[0]?.t,
      last: archive.at(-1)?.t,
      uncompressedBytes: Buffer.byteLength(raw),
      gzipBytes: compressed.length,
      output: input.output,
    },
  };
  console.log(JSON.stringify(report, null, 2));
  // First current minute must never gate a historical opening. This one expected
  // divergence from model.data's np.isfinite(o[ix]) is deliberately reported.
  const unexpected = Object.keys(differences).filter(k => k !== "ready");
  assert.deepEqual(
    unexpected,
    [],
    "Unexpected old-CSV / original-feature discrepancies"
  );
  assert(compressed.length < 11_000_000, "Archive exceeds 11MB budget");
}

if (process.argv.includes("--archive")) {
  let text = "";
  for await (const chunk of process.stdin) text += chunk.toString();
  exportArchive(JSON.parse(text));
} else {
  const { describe, it } = await import("vitest");
  describe("V2.2 (V2.2_BayesRouter) frozen pure engine", () => {
    it("enforces causality, continuity, review, official-first streaks and EV-Gate", unitTests);
    it("ships a well-formed, bounded, chronological 135-day archive", () => {
      const path = new URL("./archive.json.gz", import.meta.url);
      assert(existsSync(path), "Run python3 scripts/archive.py first");
      const bytes = readFileSync(path);
      assert(bytes.length < 11_000_000);
      const rounds = JSON.parse(gunzipSync(bytes).toString()) as Round[];
      assert(rounds.length > 38000);
      for (const [i, r] of rounds.entries()) {
        assert(r.t >= Date.parse("2026-08-14T00:00:00Z") / 1000);
        assert(r.t < Date.parse("2026-12-27T00:00:00Z") / 1000);
        assert(!i || rounds[i - 1].t < r.t);
        assert.equal(r.features.length, 12);
        assert.equal(r.source, "archive");
        assert.equal(r.ai, null);
        assert.equal(r.picks.base.need, 0.23);
        assert.equal(r.proxy === null, r.end === null);
        if (r.official) assert([1, -1].includes(r.official.side));
      }
    });
  });
}

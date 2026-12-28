import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { gzipSync, gunzipSync } from "node:zlib";
import { opening, review, nextPrior } from "../shared/engine";
import { blank, modes } from "../shared/pulse";
import type { Bar, Round, Opening, Direction } from "../shared/pulse";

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
  const bars = fixture();
  const snap = opening(t, bars, blank())!;
  assert(snap);
  assert.equal(snap.features.length, 12);
  assert.equal(snap.slow, 1);
  assert.equal(snap.correction, 0.16);
  assert.equal(snap.anchor, 160.375);
  assert.equal(snap.picks.base.need, 0.23);
  assert.equal(opening(t, bars.slice(1), blank()), null);
  assert.equal(opening(t, [...bars, bars[60]], blank()), null);
  assert.equal(opening(t, [...bars].reverse(), blank()), null);
  assert.equal(opening(t + 60, bars, blank()), null);
  const gap = bars.map(b => ({ ...b }));
  gap[20].t -= 60;
  assert.equal(opening(t, gap, blank()), null);
  const invalid = bars.map(b => ({ ...b }));
  invalid[20].c = NaN;
  assert.equal(opening(t, invalid, blank()), null);
  assert.equal(
    opening(
      t,
      bars.map(b => ({ ...b, o: 100, c: 100, h: 100, l: 100 })),
      blank()
    ),
    null
  );
  const changedFirst: Bar = { t, o: 200, h: 201, l: 199, c: 200, v: 5 };
  assert.deepEqual(opening(t, bars, blank()), snap); // Future first bar is never an argument.
  const frozen = JSON.stringify(snap);
  const r = review(snap, changedFirst);
  assert.equal(r.z, (200 - snap.anchor - snap.correction) / (2 * snap.slow));
  assert.equal(r.side, 1);
  assert.equal(JSON.stringify(snap), frozen);
  assert.throws(() => review(snap, { ...changedFirst, t: t + 60 }), RangeError);
  for (const z of [0.55, -0.55, 0.54999, -0.54999, 0]) {
    const fake = { ...snap, anchor: 100, correction: 0, slow: 1 };
    const c = 100 + 2 * z;
    const value = review(fake, { t, o: c, c, h: c + 1, l: c - 1, v: 0 });
    assert.equal(
      value.side,
      Math.abs(value.z) >= 0.55 ? (value.z >= 0 ? 1 : -1) : 0
    );
  }
  assert.deepEqual(nextPrior(null), blank());
  const done = completed(snap);
  for (const mode of modes)
    done.picks[mode] = { side: 0, prior: 2, need: 0.23 };
  assert.deepEqual(nextPrior(done), { strict: 2, normal: 2, base: 2 });
  done.picks.strict.side = -1;
  done.picks.normal.side = 1;
  assert.deepEqual(nextPrior(done), { strict: 3, normal: 0, base: 2 });
  assert.deepEqual(nextPrior({ ...done, proxy: null }), blank());
  assert.deepEqual(nextPrior({ ...done, end: null }), blank());
  const high = opening(t, bars, { strict: 9, normal: 9, base: 9 })!;
  assert.equal(high.picks.strict.need, 1.112715599);
  assert.equal(high.picks.normal.need, 0.811390341);
  assert.equal(high.picks.base.need, 0.23);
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
  describe("V3.2 frozen pure engine", () => {
    it("enforces causality, continuity, review and streak rules", unitTests);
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

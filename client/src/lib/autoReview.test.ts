import { expect, it } from "vitest";
import type { Round } from "../../../shared/pulse";
import { reserveAutoReview, reviewCandidate } from "./autoReview";

const t = 1_800_000_000;
const current: Round = {
  t,
  source: "live",
  anchor: 100,
  z: 1,
  slow: 1,
  correction: 0,
  score: 0.5,
  features: Array(12).fill(0),
  picks: {
    strict: { side: 0, prior: 0, need: 0.63 },
    normal: { side: 1, prior: 0, need: 0.45 },
    base: { side: 1, prior: 0, need: 0.23 },
  },
  open: null,
  review: null,
  proxy: null,
  end: null,
  official: null,
  ai: null,
};
const board = { canReview: true, configured: true, current };
const live = { board, mode: "normal" as const, offline: false, now: t + 54 };

it.each([undefined, "kraken", "bitstamp", "gate"] as const)(
  "uses the selected market %s and mode through second 54",
  (venue) => {
    expect(reviewCandidate({ ...live, venue })).toEqual({
      t,
      mode: live.mode,
      venue: venue ?? "coinbase",
    });
  },
);

it("rejects stale, future, offline, unconfigured, unauthorized and neutral signals", () => {
  const cases: Partial<Parameters<typeof reviewCandidate>[0]>[] = [
    { now: t - 1 },
    { now: t + 55 },
    { now: t + 300 },
    { offline: true },
    { mode: "strict" },
    { board: undefined },
    { board: { ...board, current: null } },
    { board: { ...board, configured: false } },
    { board: { ...board, canReview: false } },
  ];
  for (const change of cases)
    expect(reviewCandidate({ ...live, ...change })).toBeNull();
});

it("excludes non-live rounds, AI attempts and another market's same-slot lock", () => {
  const ai = {
    status: "pending" as const,
    at: t,
    confidence: null,
    latency: 0,
  };
  const cases: Partial<Round>[] = [
    { source: "archive" },
    { source: "backfill" },
    { ai },
  ];
  for (const change of cases)
    expect(
      reviewCandidate({
        ...live,
        board: { ...board, current: { ...current, ...change } },
      }),
    ).toBeNull();
  const fromKraken = (at: number) =>
    reviewCandidate({
      ...live,
      venue: "bitstamp",
      board: { ...board, review: { t: at, venue: "kraken" } },
    });
  expect(fromKraken(t)).toBeNull();
  expect(fromKraken(t - 300)).not.toBeNull();
  expect(
    reviewCandidate({
      ...live,
      board: { ...board, review: { t, venue: "gate" } },
    }),
  ).toBeNull();
  expect(
    reviewCandidate({
      ...live,
      venue: "gate",
      board: { ...board, review: { t, venue: "coinbase" } },
    }),
  ).toBeNull();
});

function browser() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
}
const setting = "pulse5.autoReview";

it("defaults off, accepts only explicit true and keeps attempts local across reloads", () => {
  const a = browser(),
    b = browser();
  expect(reserveAutoReview(a, t)).toBe(false);
  for (const invalid of ["false", "1", '"true"', "invalid"]) {
    a.setItem(setting, invalid);
    expect(reserveAutoReview(a, t)).toBe(false);
  }
  a.setItem(setting, "true");
  expect(reserveAutoReview(a, t)).toBe(true);
  expect(reserveAutoReview({ ...a }, t)).toBe(false);
  expect(reserveAutoReview(a, t - 300)).toBe(false);
  expect(reserveAutoReview(a, t + 300)).toBe(true);
  a.setItem(setting, "false");
  expect(reserveAutoReview(a, t + 600)).toBe(false);
  expect(reserveAutoReview(b, t)).toBe(false);
  b.setItem(setting, "true");
  expect(reserveAutoReview(b, t)).toBe(true);
});

it("fails closed if local storage is blocked or full", () => {
  const storage = browser();
  storage.setItem(setting, "true");
  const fail = (): never => {
    throw new Error("storage unavailable");
  };
  expect(reserveAutoReview({ ...storage, getItem: fail }, t)).toBe(false);
  expect(reserveAutoReview({ ...storage, setItem: fail }, t)).toBe(false);
});

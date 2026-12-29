import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { OpeningTrace, parseSpeed } from "./opening-speed";
import { OpeningHistory } from "./opening-history";
import type { LocalPlan, OpeningSpeed } from "../shared/background";

const t = 1798386900;
const plan: LocalPlan = {
  source: "gate",
  mode: "normal",
  limit: 6000,
  daily: 5000,
  stakes: [500, 400, 500, 500, 500, 500, 500, 500],
  late: { min: 5000, until: 180 },
  earlyCompare: true,
};
beforeEach(() => vi.useFakeTimers({ now: t * 1000 }));
afterEach(() => vi.useRealTimers());
const at = (offset: number) => vi.setSystemTime((t + offset) * 1000);
it("keeps only actual post-opening prices from each window, never infers timestamps or opposing asks", () => {
  const trace = new OpeningTrace(t, plan);
  at(-0.2);
  trace.observe(0.32, 0.69);
  at(0);
  trace.observe(0.48, 0.54);
  at(0.3);
  trace.observe(0.42, 0.6);
  at(1.499);
  trace.observe(0.55, 0.45);
  at(1.5);
  trace.observe(0.51, 0.51);
  at(2.01);
  trace.observe(0.64, 0.37);
  at(2.511);
  trace.standard("gate", 1);
  expect(trace.data.samples.map((s) => [s.offset, s.up])).toEqual([
    [0, 0.48],
    [1, 0.55],
    [2, 0.64],
  ]);
  expect(trace.data.standard?.price).toBeUndefined();
  expect(trace.data.wsInRangeAt).toBe(t);
  trace.close();
  at(3);
  trace.observe(0.32, 0.78);
  expect(trace.data.standard?.price).toBeUndefined();
});
it("applies the late floor and cutoff to recorded touches on the selected side", () => {
  const trace = new OpeningTrace(t, plan);
  at(2);
  trace.standard("gate", -1);
  at(55);
  trace.observe(0.55, 0.49);
  expect(trace.data.wsInRangeAt).toBeUndefined();
  at(179.9);
  trace.observe(0.52, 0.5);
  expect(trace.data.wsInRangeAt).toBe(t + 179.9);
  const late = new OpeningTrace(t, plan);
  at(180);
  late.observe(0.54, 0.5);
  late.standard("gate", -1);
  expect(late.data.wsInRangeAt).toBeUndefined();
  expect(late.data.standard).toBeUndefined();
});
it("keeps a safe subset of persisted prices and tolerates old or malformed comparison data", () => {
  const trace = new OpeningTrace(t, plan);
  trace.observe(0.49, 0.52);
  at(2.1);
  trace.observe(0.61, 0.4);
  trace.standard("gate", 1);
  const publicData = JSON.parse(JSON.stringify(trace.data));
  const raw = {
    ...publicData,
    wallet: "secret",
    early: { at: t + 2, venue: "gate", side: 1 },
    minAsk: -1,
    firstCheck: { at: t - 1 },
    samples: [
      ...publicData.samples,
      { offset: 2, at: t + 9, up: 0.08, secret: "test" },
    ],
  };
  expect(JSON.parse(JSON.stringify(parseSpeed(raw, t)))).toEqual(publicData);
  expect(parseSpeed({ limit: 6000 } as OpeningSpeed, t)).toBeUndefined();
  let saved: unknown;
  const store = {
    load: () => saved,
    save: (rows: unknown) => {
      saved = JSON.parse(JSON.stringify(rows));
    },
  };
  const history = new OpeningHistory(store);
  const row = history.begin(t, t + 2, plan);
  row.speed = trace.data;
  history.finish("窗口结束", false);
  const reopened = new OpeningHistory(store).list()[0];
  expect(JSON.parse(JSON.stringify(reopened.speed))).toEqual(publicData);
});
it("never starts the reader when disabled, the session ends, or preparation fails", async () => {
  at(-11);
  const make = vi.fn(() => ({
    prepare: vi.fn(async () => {
      throw Error("unavailable");
    }),
    sample: vi.fn(async () => null),
    close: vi.fn(),
  }));
  const disabled = new OpeningTrace(t, { ...plan, earlyCompare: undefined });
  disabled.arm(make, () => true);
  const cancelled = new OpeningTrace(t, plan);
  cancelled.arm(make, () => false);
  const failed = new OpeningTrace(t, plan);
  failed.arm(make, () => true);
  await vi.advanceTimersByTimeAsync(13500);
  expect(make).toHaveBeenCalledOnce();
  expect(make.mock.results[0].value.sample).not.toHaveBeenCalled();
  expect(make.mock.results[0].value.close).toHaveBeenCalledOnce();
  expect(failed.data.early).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

import { expect, it } from "vitest";
import { listRows, summarize, verdict } from "../shared/metrics";
import type { Round } from "../shared/pulse";
const r = (side: number, y: number, ai = true, t = 1) =>
  ({
    t,
    picks: { strict: { side } },
    official: y ? { side: y } : null,
    proxy: 1,
    ai: { status: ai ? "support" : "uncertain" },
  }) as Round;
it("观望与还未确定的终局不是正确预测，长连错只计算一段", () => {
  const data = [
    r(1, -1),
    r(0, 1),
    r(1, -1),
    r(1, 0),
    r(1, -1),
    r(1, -1),
    r(1, 1),
    r(-1, 1),
    r(-1, 1),
  ];
  expect(summarize(data, "strict")).toMatchObject({
    n: 7,
    pending: 1,
    run: 2,
    maximum: 4,
    triples: 1,
    eligible: 1,
    afterTwo: 1,
  });
  expect(verdict(data[0], "strict", "original", "proxy")).toBe("hit");
});
it("Brier 只统计有有效预测概率的已判信号，旧版线性评分仍可计入胜负", () => {
  const legacy = { ...r(1, -1), score: 0.91 };
  expect(summarize([legacy], "strict")).toMatchObject({ n: 1, brier: null });
  const stats = summarize(
    [
      legacy,
      { ...r(1, 1), prob: 0.8 },
      { ...r(1, -1), prob: 0.7 },
      { ...r(0, 1), prob: 0.9 },
      { ...r(1, 0), prob: 0.9 },
      { ...r(1, -1), prob: NaN },
      { ...r(1, 1), prob: 1.1 },
    ],
    "strict",
  );
  expect(stats).toMatchObject({ n: 5, hit: 2, miss: 3, pending: 1 });
  expect(stats.brier).toBeCloseTo(((1 - 0.8) ** 2 + 0.7 ** 2) / 2);
});
it("独立 AI 过滤的正确结果不打断已保留提示的连错", () => {
  const data = [r(1, -1), r(1, -1), r(1, 1, false), r(1, -1)];
  expect(summarize(data, "strict", "ai")).toMatchObject({
    n: 3,
    triples: 1,
    run: 3,
  });
  expect(summarize(data, "strict")).toMatchObject({
    n: 4,
    triples: 0,
    eligible: 1,
    afterTwo: 0,
  });
});
it("北京时间筛选与分页按提示时间降序", () => {
  const t = Date.parse("2026-12-20T16:00Z") / 1000;
  const data = [
    r(-1, 1, true, t - 300),
    r(1, -1, true, t),
    r(1, 1, true, t + 300),
    r(0, 1, true, t + 600),
  ];
  const a = listRows(data, "strict", "original", "signal", "2026-12-21", 0, 1);
  expect(a.total).toBe(2);
  expect(a.items[0].t).toBe(t + 300);
});

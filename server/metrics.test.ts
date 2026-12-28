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

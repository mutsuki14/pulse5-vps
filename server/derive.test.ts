import { it, expect } from "vitest";
import { derive } from "./derive";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import type { Bar, Round } from "../shared/pulse";
import { summarize } from "../shared/metrics";
const rows: Bar[] = JSON.parse(readFileSync("server/lastBars.json", "utf8"));
const t = rows.at(-5)!.t;
it("首分钟尚未出现也可判断，补写开盘价和首分钟复核不能改变开局", () => {
  const r = derive(rows.slice(0, -5), [], t + 6, t).added[0];
  expect(r.open).toBeNull();
  expect(r.review).toBeNull();
  expect(r.proxy).toBeNull();
  const patch = derive(rows, [r], t + 12, t).changed[0];
  expect(patch.open).toBe(rows.at(-5)?.o);
  expect(patch.review).toBeNull();
  const next = derive(rows, [patch], t + 65, t).changed[0];
  expect(next.review).not.toBeNull();
  expect(next.picks).toEqual(r.picks);
  expect(next.proxy).toBeNull();
  const settled = derive(rows, [next], t + 310, t).changed[0];
  expect(settled.proxy).not.toBeNull();
  expect(settled.official).toBeNull();
  expect(settled.picks).toEqual(r.picks);
  expect(derive(rows, [settled], t + 310, t).changed).toHaveLength(0);
});
it("缺分钟不插值，复核永远不用首分钟后的价格", () => {
  expect(
    derive(
      rows.filter(b => b.t !== t - 60),
      [],
      t + 80,
      t
    ).added
  ).toHaveLength(0);
  const r = derive(
    rows.filter(b => b.t !== t),
    [],
    t + 302,
    t
  ).added[0];
  expect(r.open).toBeNull();
  expect(r.review).toBeNull();
  expect(r.proxy).toBeNull();
});
it("归档与已核验的严选官方回放逐项对齐，且没有模拟 AI 结果", () => {
  const a: Round[] = JSON.parse(
    gunzipSync(readFileSync("server/archive.json.gz")).toString()
  );
  expect(summarize(a, "strict")).toMatchObject({
    n: 784,
    hit: 552,
    triples: 8,
    maximum: 4,
    afterTwo: 8,
    eligible: 44,
  });
  expect(summarize(a, "strict", "ai").n).toBe(0);
});

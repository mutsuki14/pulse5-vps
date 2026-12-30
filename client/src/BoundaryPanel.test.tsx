import { afterEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { BoundarySummary, LocalState } from "@shared/background";
import { BackgroundPanel } from "./BackgroundPanel";

const t = Date.UTC(2026, 11, 30, 2, 20) / 1000;
const empty: BoundarySummary = {
  rows: [],
  total: 0,
  compared: 0,
  agreed: 0,
  conflicts: 0,
  missed: 0,
  stream: "off",
};

function render(boundary?: BoundarySummary, failed = false) {
  const state: LocalState = {
    phase: "running",
    message: "运行中",
    pending: false,
    checked: t,
    spent: 0,
    boundary,
  };
  return renderToStaticMarkup(
    <BackgroundPanel state={state} failed={failed} stop={async () => {}} />,
  );
}

function vps() {
  vi.stubGlobal("document", {
    querySelector: () => ({ getAttribute: () => "1" }),
  });
}

afterEach(() => vi.unstubAllGlobals());

it("stays hidden on older backends and desktops, and distinguishes an empty sample from zero agreement", () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect(render(empty)).not.toContain("结算预判");
  vps();
  expect(render()).not.toContain("结算预判");
  const view = render(empty);
  expect(view).toContain("结算预判模拟 · 与官方一致率 —");
  expect(view).toContain("暂无结算预判记录");
  expect(view).toContain("Chainlink 直连未启用");
  expect(view).not.toMatch(/NaN|Infinity|0\.0%/);
  expect(fetch).not.toHaveBeenCalled();
});

it("shows the rolling comparison independently of the most recent orders, preserving exact prices and arrival offsets", () => {
  vps();
  const view = render({
    total: 288,
    compared: 200,
    agreed: 199,
    conflicts: 1,
    missed: 86,
    stream: "active",
    rows: [
      {
        t,
        side: -1,
        predicted: -1,
        predictedMs: 0,
        source: "gamma",
        start: "48252.403313518930000001",
        end: "48252.403313518930000000",
      },
      {
        t: t - 300,
        side: 1,
        predicted: -1,
        predictedMs: 5190,
        official: -1,
        officialMs: 64256,
        source: "chainlink",
      },
      {
        t: t - 600,
        predicted: 1,
        predictedMs: 20,
        official: -1,
        officialMs: 4040,
        conflict: true,
      },
    ],
  });
  for (const phrase of [
    "结算预判模拟 · 与官方一致率 99.5%（199 / 200）",
    "1 场不一致",
    "1 场数据冲突",
    "实盘按官方结果定档",
    "包含未下单的场次",
    "最近观察 288 场",
    "未能提前判定 86 场",
    "最近 3 场 · UTC+8",
    "12-30 10:20 – 10:25",
    "相邻场开盘价",
    "待官方核对",
    "预判 跌 +0 秒",
    "官方 —",
    "$48252.403313518930000001",
    "$48252.403313518930000000",
    "提交方向 看跌 · 预判命中",
    "提交方向 看涨 · 预判未命中",
    "Chainlink 60 秒 TWAP",
    "预判 跌 +5.19 秒",
    "官方 跌 +64.256 秒",
    "预判提前 59.066 秒",
    "预判 涨 +0.02 秒",
  ])
    expect(view).toContain(phrase);
  expect(view.indexOf("10:20 – 10:25")).toBeLessThan(
    view.indexOf("10:15 – 10:20"),
  );
  expect(view).not.toContain("命中率");
});

it("distinguishes simultaneous official data, missing prices, and storage or network errors while preserving stop controls", () => {
  vps();
  const view = render(
    {
      ...empty,
      total: 3,
      missed: 2,
      stream: "error",
      storageError: true,
      rows: [
        { t, unavailable: true },
        {
          t: t - 300,
          missed: true,
          official: 1,
          officialMs: 510,
          officialFirst: true,
          gammaMs: 1850,
        },
        { t: t - 600, missed: true, start: "48200.0" },
      ],
    },
    true,
  );
  for (const phrase of [
    "上次读取",
    "存储异常",
    "读取暂时失败",
    "Chainlink 直连暂不可用",
    "官方先到或同时到达",
    "下场开盘价 +1.85 秒",
    "55 秒内未预判",
    "止价 —",
    "停止后台",
  ])
    expect(view).toContain(phrase);
  expect(view).not.toMatch(/预判命中|预判未命中|NaN/);
});

it.each([1, -1] as const)(
  "shows simultaneous results without claiming an early hit or disagreement (official %i)",
  (official) => {
    vps();
    const view = render({
      ...empty,
      total: 1,
      missed: 1,
      rows: [
        {
          t,
          predicted: 1,
          predictedMs: 22000,
          official,
          officialMs: 22000,
          missed: true,
          officialFirst: true,
          side: 1,
        },
      ],
    });
    expect(view).toContain("官方先到或同时到达");
    expect(view).toContain("未能提前判定 1 场");
    expect(view).toContain("预判 涨 +22 秒");
    expect(view).toContain("提交方向 看涨");
    expect(view).not.toMatch(/预判提前|预判命中|预判未命中|不一致|>一致</);
  },
);

it("preserves emergency controls if an invalid timestamp arrives with a status snapshot", () => {
  vps();
  const view = render({ ...empty, total: 1, rows: [{ t: NaN }] });
  expect(view).toContain("结算预判记录不完整");
  expect(view).toContain("停止后台");
});

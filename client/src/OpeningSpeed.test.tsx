import { afterEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup as render } from "react-dom/server";
import type {
  OpeningCheck,
  OpeningSpeed,
  LocalState,
} from "@shared/background";
import { EarlyOption } from "./EntryWindow";
import { BackgroundPanel } from "./BackgroundPanel";
import {
  compareOpenings,
  EarlyComparison,
  OpeningPriceTrace,
} from "./OpeningSpeed";

const t = Date.UTC(2026, 11, 29, 10, 10) / 1000;
const early = {
  venue: "coinbase",
  side: -1,
  at: t + 0.4,
  price: { at: t + 0.1, down: 0.6, up: 0.41 },
} as const;
const standard = {
  venue: "coinbase",
  side: -1,
  at: t + 2.743,
  price: { at: t + 2.25, down: 0.74, up: 0.27 },
} as const;
const speed: OpeningSpeed = {
  limit: 6000,
  compare: true,
  early,
  standard,
  samples: [
    { ...early.price, offset: 0 },
    { ...standard.price, offset: 2 },
  ],
  firstCheck: { at: t + 3.441, up: 0.28, down: 0.73 },
  minAsk: 0.73,
  wsInRangeAt: t + 0.1,
};
const row = (patch: Partial<OpeningSpeed> = {}): OpeningCheck => ({
  t,
  at: t + 180,
  checks: 37,
  source: "auto",
  mode: "normal",
  side: -1,
  status: "skipped",
  reason: "卖价超限",
  speed: { ...speed, ...patch },
});
afterEach(() => vi.unstubAllGlobals());

it("marks the VPS-only opt-in as observation only, preserving standard execution", () => {
  const option = render(
    <EarlyOption checked={false} disabled={false} onChange={() => {}} />,
  );
  expect(option).not.toContain("checked=");
  expect(option).toContain("极速开局模拟（只读）");
  expect(option).toContain("模拟不下单、不占额度");
  expect(
    render(<EarlyOption checked disabled onChange={() => {}} />),
  ).toContain('disabled="" checked=""');
  const state: LocalState = {
    phase: "running",
    checked: t + 200,
    pending: false,
    spent: 0,
    message: "运行中",
    plan: {
      source: "coinbase",
      mode: "normal",
      limit: 6000,
      daily: 2000,
      stakes: Array(8).fill(500),
      earlyCompare: true,
    },
    openings: [],
  };
  const html = () =>
    render(
      <BackgroundPanel state={state} failed={false} stop={async () => {}} />,
    );
  expect(html()).not.toContain("极速开局模拟");
  vi.stubGlobal("document", {
    querySelector: () => ({ getAttribute: () => "1" }),
  });
  expect(html()).toContain("已开启 · 只读");
  expect(html()).toContain("等待首场模拟结束");
  state.openings = [row()];
  expect(html()).toContain("1 场可比");
  expect(html()).toContain("开局卖价追踪");
  state.plan!.earlyCompare = undefined;
  expect(html()).toContain("关闭");
  expect(html()).toContain("1 场可比");
  vi.stubGlobal("document", {
    querySelector: (selector: string) =>
      selector.includes("private") ? {} : null,
  });
  expect(html()).not.toMatch(/极速开局模拟|开局卖价追踪/);
});

it("keeps exact zero-time samples, zero price difference, zero reversals and abstention distinct", () => {
  const first = { at: t, offset: 0 as const, up: 0.4, down: 0.6 };
  const observed = row({
    early: { ...early, at: t, price: first },
    standard: { ...standard, price: { at: standard.at, down: 0.6 } },
    samples: [first],
    wsInRangeAt: t,
  });
  const trace = render(<OpeningPriceTrace speed={observed.speed!} t={t} />);
  expect(trace).toContain("实时盘口首次符合价格 +0 秒");
  expect(trace).toContain("开局采样至首次核验 60¢ → 73¢");
  expect(trace).toContain("核验时已超限");
  const summary = render(
    <EarlyComparison rows={[observed]} enabled stale={false} />,
  );
  expect(summary).toContain("0.00¢");
  expect(summary).toContain("0.0%");
  expect(summary).toContain("0 / 1 场");
  const abstain = render(
    <OpeningPriceTrace
      t={t}
      speed={{ ...speed, early: { ...early, side: 0 } }}
    />,
  );
  expect(abstain).toContain("含观望，不计入对比");
  expect(abstain).not.toContain("方向反转");
});

it("only compares finished simulation pairs from the same venue; opposite contracts never enter price averages", () => {
  const rows = [
    row(),
    row({ early: { ...early, side: 1 } }),
    row({ early: { ...early, venue: "gate" } }),
    row({ early: { ...early, side: 0 } }),
    row({ early: undefined }),
    row({ standard: undefined }),
    row({ compare: false }),
    { ...row(), status: "checking" as const },
    { ...row(), speed: undefined },
  ];
  expect(compareOpenings(rows)).toEqual({
    count: 6,
    paired: 2,
    lead: 4686,
    matched: 1,
    priced: 1,
    change: 1400,
    crossed: 1,
  });
  const view = render(<EarlyComparison enabled rows={rows} stale />);
  for (const text of [
    "6 场已结束 · 2 场可比",
    "50.0%",
    "方向反转",
    "2.343 秒",
    "+14.00¢",
    "1 / 1 场",
    "上次读取",
  ])
    expect(view).toContain(text);
});

it("honors historical caps and the selected side and excludes absent, stale and future observations from paired prices", () => {
  const earlier = {
    ...early,
    side: 1 as const,
    price: { at: t + 0.4, up: 0.601 },
  };
  const later = {
    ...standard,
    side: 1 as const,
    price: { at: t + 2.7, up: 0.6101 },
  };
  const a = row({ early: earlier, standard: later, limit: 6010 });
  const b = row({ early: earlier, standard: later, limit: 6000 });
  const c = row({
    early: earlier,
    standard: { ...later, price: { ...later.price, up: 0.5 } },
  });
  expect(compareOpenings([a, b, c])).toMatchObject({
    priced: 3,
    change: -828,
    crossed: 1,
  });
  const noQuote = [
    row({ early: { ...early, price: undefined } }),
    row({ standard: { ...standard, price: { at: t + 2.1, down: 0.74 } } }),
    row({ early: { ...early, price: { at: t + 0.9, down: 0.61 } } }),
  ];
  expect(compareOpenings(noQuote)).toMatchObject({
    paired: 3,
    matched: 3,
    priced: 0,
    crossed: 0,
  });
  expect(
    render(<EarlyComparison enabled rows={noQuote} stale={false} />),
  ).not.toMatch(/NaN|Infinity|0.00¢/);
  expect(
    compareOpenings([
      ...Array.from({ length: 72 }, () => row({ compare: false })),
      row(),
    ]).count,
  ).toBe(0);
});

it("renders actual quote, signal and check timings, leaving gaps explicit and unfilled", () => {
  const view = render(<OpeningPriceTrace speed={speed} t={t} />);
  for (const label of [
    "开局卖价追踪",
    "方向一致",
    "60¢ → 74¢",
    "+0.1 秒",
    "+0.4 秒",
    "+2.743 秒",
    "+3.441 秒",
    "标准方向 HTTP 最低卖价 73¢",
    "实时盘口首次符合价格 +0.1 秒",
    "报价不代表成交价",
  ])
    expect(view).toContain(label);
  expect(view).toMatch(/\+0.5 秒<\/th><td>—<\/td><td>—<\/td><td>—<\/td>/);
  expect(view).toMatch(/发送前复查<\/th><td>—<\/td>/);
  const strict = render(
    <OpeningPriceTrace
      t={t}
      speed={{
        ...speed,
        compare: false,
        early: undefined,
        enoughAt: t + 3.5,
        dispatch: { at: t + 4.4, down: 0.55 },
      }}
    />,
  );
  expect(strict).not.toContain("模拟信号");
  expect(strict).toContain("首次满足价格和深度 +3.5 秒");
  expect(strict).toContain("+4.4 秒");
});

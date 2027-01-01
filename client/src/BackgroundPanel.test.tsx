import { afterEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { BackgroundPanel } from "./BackgroundPanel";
import { SignalFields } from "./TradingFields";
import { ModeSelect, signalVersion } from "./ui";
import type { Round } from "@shared/pulse";
import { defaultPreOpenPlan, type PreOpenPlan } from "@shared/live-order";
import {
  EntryWindow,
  entryDraft,
  readEntry,
  entrySummary,
} from "./EntryWindow";
import { localCommand, useBackground } from "./lib/localBackground";
import { pairKey } from "./lib/walletMemory";
import { StatisticsReport } from "./ExecutionDashboard";
import type { RunStats } from "@shared/run-stats";
import type { LocalState, OpeningCheck } from "@shared/background";
const idle: LocalState = {
  phase: "idle",
  message: "未启动",
  checked: 1800000000,
  spent: 0,
  pending: false,
};
const html = (state?: LocalState, failed = false) =>
  renderToStaticMarkup(
    <BackgroundPanel state={state} failed={failed} stop={async () => {}} />,
  );
afterEach(() => vi.unstubAllGlobals());
it("keeps saved mode IDs and uses V2 names in the dashboard and live selectors", () => {
  for (const [mode, name] of [
    ["strict", "严选·防连错"],
    ["normal", "增强·低连错"],
    ["base", "精选·稳健"],
  ] as const) {
    const props = { mode, setMode: vi.fn() };
    const selected = `<option value="${mode}" selected="">${name}</option>`;
    const dashboard = renderToStaticMarkup(<ModeSelect {...props} />);
    const live = renderToStaticMarkup(
      <SignalFields
        {...props}
        source="gate"
        setSource={vi.fn()}
        disabled={false}
      />,
    );
    expect(dashboard).toContain(`<span>${name}</span>`);
    expect(dashboard).toContain(selected);
    expect(live).toContain(selected);
  }
});
it("displays the fixed plan on reopening, even without a browser wallet", () => {
  const view = html({
    ...idle,
    phase: "running",
    end: 1800086400,
    step: 2,
    plan: {
      source: "gate",
      mode: "base",
      stakes: [500, 425, 300, 450, 600, 530, 350, 900],
      daily: 5000,
      limit: 5000,
    },
  });
  for (const text of [
    "运行中",
    "Gate.io",
    "精选·稳健",
    "$4.25",
    "停止后台",
    "可关闭浏览器",
    "平台授权到期",
  ])
    expect(view).toContain(text);
});
it("distinguishes waiting, prepared, stopped and unavailable sessions", () => {
  expect(html(idle)).not.toContain("停止后台");
  expect(html({ ...idle, phase: "prepared" })).toContain("取消准备");
  expect(html({ ...idle, phase: "stopped" })).toContain("已停止");
  expect(html(undefined, true)).toContain("停止后台");
  expect(html(undefined, true)).toContain("无法确定");
});
it("shows each opening independently of the order log with the actual venue and elapsed time", () => {
  const t = Date.UTC(2026, 11, 29, 2) / 1000;
  const state: LocalState = {
    ...idle,
    phase: "running",
    nextCheck: t + 58,
    openings: [
      {
        t,
        at: t + 52,
        checks: 8,
        mode: "normal",
        source: "auto",
        venue: "coinbase",
        side: -1,
        status: "skipped",
        reason: "限价内卖盘深度不足",
      },
      {
        t: t - 300,
        at: t - 294,
        checks: 1,
        mode: "base",
        source: "gate",
        status: "attempted",
        reason: "预留后未发送",
      },
    ],
  };
  const view = html(state);
  for (const text of [
    "下次检查 10:00:58 · UTC+8",
    "开局诊断 · 最近 2 场 · UTC+8",
    "12-29 10:00",
    "核验 8 轮 · 末次 +52 秒",
    "Coinbase · 增强·低连错",
    "看跌",
    "已跳过",
    "限价内卖盘深度不足",
    "12-29 09:55",
    "配置来源 Gate.io · 精选·稳健",
    "已尝试",
    "预留后未发送",
    "不代表订单已发送或成交",
  ])
    expect(view).toContain(text);
  expect(view.indexOf("12-29 10:00")).toBeLessThan(view.indexOf("12-29 09:55"));
  expect(html({ ...state, pending: true })).not.toContain("下次检查");
  const stale = html(state, true);
  expect(stale).not.toContain("下次检查");
  expect(stale).toContain("记录可能已过时");
  expect(html(idle)).not.toContain("开局诊断");
  expect(html({ ...idle, openings: [] })).toContain("暂无开局核验记录");
});
it("does not contact the local controller from a hosted page", async () => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  vi.stubGlobal("document", { querySelector: () => null });
  await expect(localCommand({ op: "status" })).rejects.toThrow(/本机版/);
  expect(request).not.toHaveBeenCalled();
});
it("never treats an expired admin login as a stopped task or retries a command", async () => {
  const request = vi.fn(async () => new Response("{}", { status: 401 }));
  vi.stubGlobal("fetch", request);
  vi.stubGlobal("document", { querySelector: () => ({}) });
  await expect(localCommand({ op: "stop" })).rejects.toThrow(/终端输入 O/);
  expect(request).toHaveBeenCalledOnce();
});

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import Trading from "./Trading";
it("makes stop available on a reopened desk before connecting any wallet", () => {
  vi.stubGlobal("document", { querySelector: () => ({}) });
  const cache = new QueryClient();
  cache.setQueryData(["local-background"], {
    ...idle,
    phase: "running",
    message: "已启动",
  });
  const render = () =>
    renderToStaticMarkup(
      <QueryClientProvider client={cache}>
        <Trading
          mode="strict"
          source="gate"
          setSource={() => {}}
          setMode={() => {}}
          board={undefined}
          now={idle.checked}
          offline={true}
          openModal={() => {}}
          requireAI={false}
          setRequireAI={() => {}}
          autoReview={false}
          anyModal={false}
        />
      </QueryClientProvider>,
    );
  const view = render();
  expect(view).toContain("停止后台");
  expect(view).not.toContain("连接 OKX 并验证账户");
  expect(view).not.toContain("核对本场实盘订单");
  cache.setQueryData(["local-background"], idle);
  const fresh = render();
  expect(fresh).toContain("连接 OKX 并验证账户");
  expect(fresh).toContain("本机后台");
  expect(fresh).toContain("用 OKX 识别地址");
  expect(fresh).toContain("验证通过后在此浏览器记住账户");
  const pair = { wallet: "0x" + "a".repeat(40), owner: "0x" + "b".repeat(40) };
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => (k === pairKey ? JSON.stringify(pair) : null),
  });
  const saved = render();
  expect(saved).toContain("忘记配对");
  expect(saved).toContain('value="' + pair.wallet + '"');
  expect(saved).not.toContain(pair.owner);
  expect(saved).toContain("连接 OKX 并验证账户");
  expect(saved).not.toContain("用 OKX 识别地址");
  expect(saved).not.toContain("已连接 · 待命");
  cache.setQueryData(["local-background"], {
    ...running,
    paused: true,
    pausedAt: idle.checked,
  });
  const paused = render();
  expect(paused).toContain("本机后台已暂停");
  expect(paused).not.toContain("连接 OKX 并验证账户");
  expect(paused).not.toContain("Relayer API Key");
  expect(paused).toContain("继续执行");
  expect(paused).not.toContain("核对本场实盘订单");
  vi.stubGlobal("document", { querySelector: () => null });
  expect(render()).not.toContain("本机后台 · 持续运行");
  expect(render()).not.toContain(pair.wallet);
  cache.clear();
});

it("shows the next budget reset separately from the platform grant expiry", () => {
  const view = html({
    ...idle,
    phase: "running",
    started: 1800000000,
    end: 1800900000,
    resumeAt: 1800057600,
    spent: 5000,
    today: 100,
    plan: {
      source: "gate",
      mode: "strict",
      stakes: Array(8).fill(500),
      daily: 2000,
      total: 10000,
      limit: 5000,
    },
  });
  for (const text of ["平台授权到期", "等待次日额度", "累计已预留", "恢复时间"])
    expect(view).toContain(text);
});

const running: LocalState = {
  ...idle,
  message: "已核验",
  phase: "running",
  session: "0x" + "3".repeat(40),
  walletLabel: "0xaaaa…bbb",
  end: idle.checked + 7200,
  balance: 31.05,
  balanceAt: idle.checked - 30,
  warmAt: idle.checked - 15,
  stream: { connected: true, fresh: true, at: idle.checked - 1 },
  reconciliation: "已核对订单",
  plan: {
    source: "coinbase",
    mode: "normal",
    daily: 8000,
    total: 20000,
    limit: 6000,
    stakes: Array(8).fill(500),
  },
  spent: 600,
};

it("displays the protected account snapshot, preheat and reconciliation without browser credentials", () => {
  const view = html(running);
  for (const phrase of [
    "后台账户",
    "0xaaaa…bbb",
    "$31.05",
    "可用余额快照",
    "平台授权到期",
    "暂停新单",
    "停止后台",
    "WebSocket 实时",
    "最近预热",
    "已核对订单",
  ])
    expect(view).toContain(phrase);
  expect(view).not.toContain("Relayer API Key");
  expect(
    html({ ...running, stream: { connected: true, fresh: false } }),
  ).toContain("HTTP 核验 · 等待实时盘口");
  expect(html({ ...running, balance: 0 })).toContain("$0.00");
  expect(html({ ...running, balanceAt: undefined })).not.toContain("$31.05");
});

it("requires an explicit second step before resuming a paused live session and keeps stop available", () => {
  const paused = { ...running, paused: true, pausedAt: idle.checked };
  const view = html(paused);
  expect(view).toContain("已暂停新单");
  expect(view).toContain(">继续执行</button>");
  expect(view).not.toContain("确认继续实盘");
  expect(view).toContain("停止后台");
  expect(view).toContain("平台授权需单独撤销");
  for (const invalid of [
    html(paused, true),
    html({ ...paused, pausedAt: undefined }),
    html({ ...paused, session: undefined }),
    html({ ...paused, waiting: "authorization" }),
  ]) {
    expect(invalid).not.toContain(">继续执行</button>");
    expect(invalid).toContain("停止后台");
  }
  expect(html(paused, true)).toContain("已过时");
  expect(html(paused, true)).not.toContain("WebSocket 实时");
});

it("only offers the extended window by opt-in, with both the active plan and the renewed plan reflecting confirmed values", () => {
  const off = entryDraft();
  expect(readEntry(off, 6000)).toMatchObject({ late: undefined, error: "" });
  expect(html(running)).toContain("第 2 秒起，第 55 秒截止");
  const draft = { ...off, enabled: true };
  const late = readEntry(draft, 6000).late;
  expect(late).toEqual({ min: 5000, until: 180 });
  expect(readEntry(draft, 6200).late).toEqual({ min: 5200, until: 180 });
  const fixed = entryDraft({ min: 5135, until: 120 });
  expect(readEntry(fixed, 6200).late).toEqual({ min: 5135, until: 120 });
  const plan = { ...running.plan!, late };
  const view = html({ ...running, plan });
  expect(view).toContain("第 55 秒起，最低卖价 50–60¢，第 180 秒截止");
  expect(view).not.toContain("第 2 秒起，第 55 秒截止");
  const editor = renderToStaticMarkup(
    <EntryWindow
      draft={draft}
      limit={6000}
      disabled={false}
      onChange={() => {}}
    />,
  );
  for (const phrase of [
    "延长下单时段",
    'value="50"',
    'value="180"',
    "50–60¢（含两端）",
    "不重复下单",
    "不改用 60 秒复核",
  ]) {
    expect(editor).toContain(phrase);
  }
});

it("validates late entry prices and exclusive seconds before a real launch or resumption", () => {
  const fields = { enabled: true, minimum: "60", until: "56" };
  expect(readEntry(fields, 6000).late).toEqual({ min: 6000, until: 56 });
  for (const patch of [
    { minimum: "60.01" },
    { minimum: "0" },
    { minimum: "" },
    { minimum: "50.001" },
    { until: "55" },
    { until: "181" },
    { until: "2e2" },
    { until: "120.5" },
    { until: "" },
  ]) {
    const parsed = readEntry({ ...fields, ...patch }, 6000);
    expect(parsed.error).not.toBe("");
    expect(parsed.late).toBeUndefined();
  }
  expect(
    readEntry({ ...fields, enabled: false, until: "55" }, 6000).error,
  ).toBe("");
});

const ten = Date.UTC(2026, 11, 29, 2) / 1000;
const resting: NonNullable<LocalState["resting"]> = {
  t: ten,
  until: ten + 180,
  price: 0.6,
  shares: 8.33,
  state: "live",
  filled: 2.05,
  paid: 1.23,
};
const vpsDocument = () =>
  vi.stubGlobal("document", {
    querySelector: () => ({ getAttribute: () => "1" }),
  });
it("leaves old tasks on FOK and disables the late window when GTD is explicitly selected", () => {
  const draft = entryDraft({ min: 5000, until: 180 });
  const form = (gtd = false, supportsGtd = true) =>
    renderToStaticMarkup(
      <EntryWindow
        draft={draft}
        limit={6000}
        disabled={false}
        onChange={() => {}}
        supportsGtd={supportsGtd}
        gtd={gtd}
        onGtdChange={() => {}}
      />,
    );
  expect(form(false, false)).not.toContain("限价挂单");
  expect(form()).toContain('value="fok" selected');
  expect(form()).toContain("50–60¢");
  const view = form(true);
  expect(view).toContain('value="gtd" selected');
  for (const term of [
    "没有最低触发价",
    "180 秒到期",
    "部分成交",
    "确认零成交不升档",
    "撤单确认前仍可能成交",
    "0.01 份",
  ])
    expect(view).toContain(term);
  expect(view).not.toContain("延长下单时段");
  expect(view).not.toContain("50–60¢");
  expect(form(true, false)).toContain("当前后台未确认支持限价挂单");
  expect(readEntry(draft, 6000, true)).toMatchObject({
    late: undefined,
    error: "",
  });
  expect(readEntry({ ...draft, until: "999" }, 6000, true)).toMatchObject({
    late: undefined,
    error: "",
  });
  expect(readEntry(draft, 6000, false).late).toEqual({ min: 5000, until: 180 });
});
it("shows the fixed quantity and locks the GTD order type on a paused share ladder", () => {
  vpsDocument();
  const view = html({
    ...running,
    paused: true,
    pausedAt: idle.checked,
    supportsGtd: true,
    supportsFixedShares: true,
    step: 2,
    plan: {
      ...running.plan!,
      gtd: true,
      stakes: [],
      shareSteps: [500, 1234, 600, 700, 800, 900, 1000, 1123],
    },
  });
  for (const label of [
    "第 2 笔 · 12.34 份",
    "八档固定份额",
    "11.23 份",
    "限价挂单 · GTD",
    "停止后台",
  ])
    expect(view).toContain(label);
  expect(view).not.toMatch(/八笔本金|\$12\.34|NaN/);
  const editor = renderToStaticMarkup(
    <EntryWindow
      draft={entryDraft()}
      limit={6000}
      disabled={false}
      onChange={() => {}}
      supportsGtd
      gtd
      fixedShares
      onGtdChange={() => {}}
    />,
  );
  expect(editor).toContain("<select disabled");
  expect(editor).toContain('value="gtd" selected');
  expect(editor).toContain("按本档指定份数挂单");
  expect(editor).not.toMatch(/本金折算|延长下单时段/);
});
it("shows the confirmed VPS mode, partial fill, expiry and emergency stop with no browser wallet", () => {
  vpsDocument();
  const state: LocalState = {
    ...running,
    supportsGtd: true,
    resting,
    plan: { ...running.plan!, gtd: true },
    pricePollMs: 500,
  };
  const view = html(state);
  for (const term of [
    "限价挂单 · GTD",
    "第 2 秒起至第 55 秒前提交，第 180 秒到期",
    "无最低触发价",
    "部分成交 · 余单挂单中",
    "2.05 / 8.33 份",
    "成交本金 $1.23",
    "10:03:00 UTC+8",
    "暂停新单",
    "停止后台",
  ])
    expect(view).toContain(term);
  expect(view).not.toContain("盘口复查目标间隔");
  expect(html(state, true)).toContain("上次读取");
  expect(
    html({ ...state, resting: { ...resting, state: "canceling" } }),
  ).toContain("撤单待确认");
  expect(
    html({
      ...state,
      phase: "stopped",
      resting: { ...resting, state: "review" },
    }),
  ).toContain("必要时在平台撤销余单");
  expect(
    html({ ...state, resting: { ...resting, state: "closed" } }),
  ).toContain("已结束 · 部分成交");
  expect(
    html({
      ...state,
      resting: { ...resting, state: "closed", paid: 0, filled: 0 },
    }),
  ).toContain("已结束 · 未成交");
  expect(
    html({
      ...state,
      resting: { ...resting, state: "closed", paid: 4.998, filled: 8.33 },
    }),
  ).toContain("全部成交");
  expect(html({ ...state, resting: { ...resting, until: NaN } })).toContain(
    "停止后台",
  );
  expect(html({ ...running, supportsGtd: true })).toContain("原有模式 · FOK");
});
it("distinguishes actual GTD spend from the ledger reservation and regular FOK receipts", () => {
  vpsDocument();
  const cache = new QueryClient();
  cache.setQueryData(["local-background"], idle);
  const row = {
    t: ten,
    step: 1,
    price: 0.6,
    side: 1,
    venue: "gate",
    mode: "normal",
    id: "1",
    cost: 526,
    status: "submitted",
    resting,
  };
  cache.setQueryData(["live-ledger", ""], {
    rows: [
      { ...row, assumed: true },
      { ...row, t: ten - 300, id: "2", resting: undefined, status: "matched" },
      {
        ...row,
        t: ten - 600,
        id: "3",
        status: "matched",
        resting: {
          ...resting,
          t: ten - 600,
          until: ten - 420,
          filled: 0,
          paid: 0,
          state: "closed",
        },
      },
    ],
    today: 1578,
  });
  const view = renderToStaticMarkup(
    <QueryClientProvider client={cache}>
      <Trading
        mode="strict"
        source="gate"
        setSource={() => {}}
        setMode={() => {}}
        board={undefined}
        now={ten + 5}
        offline
        openModal={() => {}}
        requireAI={false}
        setRequireAI={() => {}}
        autoReview={false}
        anyModal={false}
      />
    </QueryClientProvider>,
  );
  expect(view).toContain("已确认 2.05 / 8.33 份 · $1.23");
  expect(view).toContain("$5.26");
  expect(view).toContain("已撮合");
  expect(view).toContain("档位暂按已成交计算");
  expect(view).toContain("已标记成交，金额请在平台核对");
  expect(view).not.toContain("已结束 · 未成交");
  cache.clear();
});
it("shows the UTC+8 clock sample uncertainty, round trip and opening lag including zero values", () => {
  const view = html({
    ...running,
    health: [
      {
        key: "clock",
        status: "ok",
        clock: {
          offsetMs: 0,
          uncertaintyMs: 590,
          rttMs: 180,
          scheduling: {
            slot: ten,
            delayMs: 0,
            p95Ms: 5,
            count: 8,
            sustained: false,
          },
        },
      },
    ],
  });
  expect(view).toContain("Polymarket 时间减 VPS 时间约 0 ms（±590 ms）");
  expect(view).toContain("对时往返 180 ms");
  expect(view).toContain("10:00:00 场 · 首次核验比第 2 秒晚 0 ms");
  expect(view).toContain("最近 8 场 P95 为 5 ms");
});

it("prioritizes unhealthy checks and the reservation warning, and hides stale retry times", () => {
  const state: LocalState = {
    ...running,
    reservationWarning: "请核对预留金额。",
    health: [
      { key: "book", status: "ok", at: ten + 1, ms: 0 },
      {
        key: "ledger",
        status: "error",
        at: ten,
        failures: 2,
        ms: 125,
        next: ten + 9,
      },
      { key: "stream", status: "idle", note: "等待订阅" },
    ],
  };
  const view = html(state);
  expect(view).toContain("系统健康中心");
  expect(view).toContain("订单账本异常");
  expect(view).toContain("请核对预留金额。");
  expect(view.indexOf("请核对预留金额。")).toBeLessThan(
    view.indexOf("系统健康中心"),
  );
  expect(view.indexOf(">订单账本<")).toBeLessThan(view.indexOf(">盘口查询<"));
  expect(view).toContain("10:00:00 · 125 ms · 连续失败 2 次 · 下次 10:00:09");
  expect(view).toContain("10:00:01 · 0 ms");
  expect(view).toContain("等待订阅");
  const stale = html(state, true);
  expect(stale).not.toContain("下次 10:00:09");
  expect(stale).toContain("连接中断，显示上次读取");
});

it("uses explicit technical classifications, retaining old, paused and in-progress rows outside the rate", () => {
  const base: OpeningCheck = {
    t: ten,
    at: ten + 56,
    checks: 5,
    mode: "normal",
    source: "auto",
    venue: "gate",
    side: -1,
    status: "skipped",
    reason: "已超过窗口",
  };
  const view = html({
    ...running,
    openings: [
      {
        ...base,
        technical: true,
        timeline: [{ at: ten + 54.019, text: "读取盘口" }],
        firstInRange: ten + 54.019,
        lastInRange: ten + 55.733,
        maxDepth: 0,
      },
      {
        ...base,
        t: ten - 300,
        status: "attempted",
        technical: false,
        claimedAt: ten - 297,
        sentAt: ten - 296.9,
        maxDepth: 5.26,
      },
      { ...base, t: ten - 600 },
      { ...base, t: ten - 900, status: "checking", technical: false },
      { ...base, t: ten - 1200, side: undefined, technical: false },
      { ...base, t: ten - 1500, reason: "已暂停" },
    ],
  });
  for (const phrase of [
    "开局诊断 · 最近 6 场",
    "技术漏单 1 / 2（50.0%）",
    "仅看技术漏单",
    "首次符合价格 +54.019 秒",
    "限价内最大深度 $0.00",
    "限价内最大深度 $5.26",
    "最后符合价格 +55.733 秒",
    "预留 +3 秒 · 发送 +3.1 秒",
  ])
    expect(view).toContain(phrase);
  expect(html({ ...idle, openings: [base] })).not.toMatch(
    /技术漏单|执行时间线/,
  );
});

const counts = {
  attempts: 10,
  matched: 6,
  settled: 4,
  wins: 3,
  pending: 2,
  uncertain: 1,
  unfilled: 3,
};
const stats: RunStats = {
  days: 7,
  start: ten - 7 * 86400,
  end: ten,
  longestLoss: 1,
  total: counts,
  windows: [{ from: 55, until: 90, ...counts }],
  venues: [{ venue: "gate", ...counts }],
  steps: [{ step: 2, ...counts }],
};
it("shows fill, confirmed hit and unresolved counts separately, with no guessed outcomes or P/L", () => {
  const props = { group: "windows" as const, setGroup: vi.fn() };
  const view = renderToStaticMarkup(
    <StatisticsReport {...props} data={stats} />,
  );
  expect(
    renderToStaticMarkup(
      <StatisticsReport {...props} data={stats} group="venues" />,
    ),
  ).toContain("Gate.io");
  expect(
    renderToStaticMarkup(
      <StatisticsReport {...props} data={stats} group="steps" />,
    ),
  ).toContain("第 2 笔");
  for (const phrase of [
    "12-22 10:00 至 12-29 10:00",
    "成交率",
    "60.0%",
    "75.0%",
    "55–90 秒",
    "单账户最长连错",
    "撮合待结算 2",
    "成交待确认 1",
    "未成交 3",
  ])
    expect(view).toContain(phrase);
  expect(view).not.toMatch(/利润|盈亏|收益/);
  const noResults = { ...counts, settled: 0, wins: 0, pending: 6 };
  const unknown = renderToStaticMarkup(
    <StatisticsReport
      {...props}
      data={{
        ...stats,
        total: noResults,
        windows: [{ from: 55, until: 90, ...noResults }],
      }}
    />,
  );
  expect(unknown).toContain("命中率</small><b>—</b>");
  expect(unknown).not.toMatch(/NaN|Infinity/);
  const empty = renderToStaticMarkup(
    <StatisticsReport
      {...props}
      data={{
        ...stats,
        total: {
          attempts: 0,
          matched: 0,
          settled: 0,
          wins: 0,
          pending: 0,
          uncertain: 0,
          unfilled: 0,
        },
      }}
    />,
  );
  expect(empty).toContain("这段时间没有自动订单预留记录");
});

it("keeps statistics dormant on initial render and requests only the selected range via the authenticated route", async () => {
  vi.stubGlobal("document", { querySelector: () => ({}) });
  const request = vi.fn(async () => Response.json(stats));
  vi.stubGlobal("fetch", request);
  expect(html(running)).toContain("实盘统计");
  expect(request).not.toHaveBeenCalled();
  const reply = await localCommand({ op: "statistics", days: 7 });
  expect(reply.days).toBe(7);
  expect(request).toHaveBeenCalledWith(
    "/api/live/background",
    expect.objectContaining({
      method: "POST",
      cache: "no-store",
      redirect: "error",
      credentials: "same-origin",
      body: JSON.stringify({ op: "statistics", days: 7 }),
    }),
  );
  expect(request).toHaveBeenCalledOnce();
});

it("rejects an incompatible statistics snapshot without exposing a raw payload", async () => {
  vi.stubGlobal("document", { querySelector: () => ({}) });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ ...stats, windows: [null] })),
  );
  await expect(localCommand({ op: "statistics", days: 7 })).rejects.toThrow(
    "统计数据不完整",
  );
});

it("requests compact status on the polling path, retaining expandable rows for history without fetching them", async () => {
  const snapshot: LocalState = {
    ...running,
    openings: [
      {
        t: ten,
        at: ten + 50,
        checks: 5,
        mode: "normal",
        source: "auto",
        status: "skipped",
        reason: "核验超时",
        timelineCount: 4,
      },
    ],
  };
  vi.stubGlobal("document", { querySelector: () => ({}) });
  const request = vi.fn(async () => Response.json(snapshot));
  vi.stubGlobal("fetch", request);
  const cache = new QueryClient();
  let refresh!: ReturnType<typeof useBackground>["refetch"];
  function Poll() {
    refresh = useBackground(true).refetch;
    return null;
  }
  renderToStaticMarkup(
    <QueryClientProvider client={cache}>
      <Poll />
    </QueryClientProvider>,
  );
  const { data } = await refresh();
  expect(request).toHaveBeenCalledWith(
    "/api/live/background",
    expect.objectContaining({
      body: JSON.stringify({ op: "status", compact: true }),
    }),
  );
  // Rendering the collapsed history must not need a QueryClient or query all slots.
  expect(html(data)).toContain("执行时间线 · 4 条");
  expect(request).toHaveBeenCalledOnce();
  cache.clear();
});

it("requests one opening and rejects mismatched or damaged execution timelines", async () => {
  vi.stubGlobal("document", { querySelector: () => ({}) });
  const timeline = [{ at: ten + 2.019, text: "读取盘口", ms: 0 }];
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ t: ten, timeline }))
    .mockResolvedValueOnce(Response.json({ t: ten - 300, timeline }))
    .mockResolvedValueOnce(Response.json({ t: ten, timeline: [null] }));
  vi.stubGlobal("fetch", request);
  const command = { op: "timeline", t: ten } as const;
  const reply = await localCommand(command);
  expect(reply.timeline).toEqual(timeline);
  expect(request).toHaveBeenCalledWith(
    "/api/live/background",
    expect.objectContaining({
      body: JSON.stringify(command),
      cache: "no-store",
      credentials: "same-origin",
    }),
  );
  await expect(localCommand(command)).rejects.toThrow("执行时间线不可用");
  await expect(localCommand(command)).rejects.toThrow("执行时间线不可用");
});

it("distinguishes the latest model from archived signals", () => {
  expect(signalVersion(null)).toBe("V2.4");
  for (const version of ["2.0.0", "2.1.0", "2.2.0", "2.3.0", "2.4.0"] as const)
    expect(signalVersion({ version } as Round)).toBe("V" + version.slice(0, 3));
  expect(signalVersion({} as Round)).toBe("旧版 V3.2");
});
it("only offers hybrid on supported VPS dollar plans and suppresses late entry", () => {
  const draft = entryDraft({ min: 4800, until: 120 });
  const view = (supportsHybrid: boolean, hybrid = false, fixed = false) =>
    renderToStaticMarkup(
      <EntryWindow
        draft={draft}
        limit={6000}
        disabled={false}
        onChange={vi.fn()}
        supportsGtd
        supportsHybrid={supportsHybrid}
        gtd={fixed}
        fixedShares={fixed}
        hybrid={hybrid}
        onGtdChange={vi.fn()}
        onHybridChange={vi.fn()}
      />,
    );
  expect(view(false)).not.toContain('value="hybrid"');
  expect(view(true)).toContain('value="fok" selected');
  expect(view(true, true)).toContain('value="hybrid" selected');
  expect(view(true, true)).toContain("45 秒后");
  expect(view(true, true)).not.toContain("延长下单时段");
  expect(view(true, false, true)).toContain('value="hybrid" disabled');
  expect(view(false, true)).toContain("当前后台未确认支持智能混合路由");
  expect(readEntry(draft, 6000, false, true)).toMatchObject({
    late: undefined,
    error: "",
  });
});
it("labels an early cancellation request separately from the actual exchange expiry", () => {
  vpsDocument();
  const panel = (delay: number) =>
    html({
      ...running,
      supportsGtd: true,
      supportsHybrid: true,
      plan: { ...running.plan!, hybrid: true },
      resting: { ...resting, until: ten + delay },
    });
  for (const delay of [12, 47, 179]) {
    expect(panel(delay)).toContain("计划请求撤单");
    expect(panel(delay)).not.toContain("设定到期");
  }
  for (const delay of [11, 180.5, 181])
    expect(panel(delay)).toContain("挂单状态异常");
  expect(panel(180)).toContain("设定到期");
});

it("requires an explicit pre-open choice on a compatible dollar plan and shows its separate risk limits", () => {
  const draft = entryDraft({ min: 4500, until: 90 });
  const view = (preOpen?: PreOpenPlan, supported = true, fixed = false) =>
    renderToStaticMarkup(
      <EntryWindow
        draft={draft}
        limit={7600}
        disabled={false}
        onChange={vi.fn()}
        supportsGtd
        supportsHybrid
        supportsPreOpen={supported}
        gtd={fixed}
        hybrid={!!preOpen}
        fixedShares={fixed}
        preOpen={preOpen}
        onGtdChange={vi.fn()}
        onHybridChange={vi.fn()}
        onPreOpenChange={vi.fn()}
      />,
    );
  expect(view()).toContain('value="fok" selected');
  expect(view(undefined, false)).not.toContain('value="preopen');
  expect(view(undefined, true, true)).toContain('value="preopen3b" disabled');
  const maker = defaultPreOpenPlan("route3b");
  const early = defaultPreOpenPlan("early20s");
  const pure = defaultPreOpenPlan("route1a");
  expect(view(maker, false)).toContain("当前后台未确认支持盘前");
  expect(view(maker)).toContain('value="preopen3b" selected');
  expect(view(maker)).toContain("Coinbase BTC-USD");
  expect(view(maker)).toContain("可能出现负净期望");
  expect(view(maker)).toContain("-1.5¢");
  expect(view(maker)).toContain("开盘后 20 秒请求撤单");
  expect(view(maker)).toContain("V2.2-T1 纯 FOK");
  expect(view(maker)).toContain('name="preOpenStreakSource"');
  expect(view(maker)).not.toContain("延长下单时段");
  expect(view(early)).toContain('value="preopen20s" selected');
  expect(view(early)).toContain('name="preOpenLeadSec"');
  expect(view(early)).toContain("[-20s,-15s]");
  expect(view(early)).toContain("时间衰减高门槛");
  expect(view(pure)).toContain('value="preopen1a" selected');
  expect(view(pure)).toContain("不设扣费后净期望门槛");
  expect(view(pure)).not.toContain("PostOnly");
  expect(readEntry(draft, 7600, false, true, maker).late).toBeUndefined();
  expect(entrySummary(undefined, 7600, false, true, undefined, pure)).toContain(
    "开盘前 3 秒",
  );
  expect(
    entrySummary(undefined, 7600, false, true, undefined, early),
  ).toContain("开盘前 20 秒起每秒扫描");
});

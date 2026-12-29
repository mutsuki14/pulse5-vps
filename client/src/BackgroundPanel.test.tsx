import { afterEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { BackgroundPanel } from "./BackgroundPanel";
import { EntryWindow, entryDraft, readEntry } from "./EntryWindow";
import { localCommand } from "./lib/localBackground";
import { pairKey } from "./lib/walletMemory";
import type { LocalState } from "@shared/background";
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
    "原精选",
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
    "Coinbase · 增强",
    "看跌",
    "已跳过",
    "限价内卖盘深度不足",
    "12-29 09:55",
    "配置来源 Gate.io · 原精选",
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

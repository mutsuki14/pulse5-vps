import { afterEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { BackgroundPanel } from "./BackgroundPanel";
import { localCommand } from "./lib/localBackground";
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
  vi.stubGlobal("document", { querySelector: () => null });
  expect(render()).not.toContain("本机后台 · 持续运行");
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

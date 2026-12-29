import { afterEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { vpsCommand, vpsQueryKey, recoveryText } from "./lib/vps";
import { localCommand } from "./lib/localBackground";
import Trading from "./Trading";

const server = {
  since: 1800000000,
  recoverSigner: true,
  push: {
    configured: true,
    enabled: true,
    service: true,
    trade: false,
    alert: true,
  },
};
const tag = (vps = true) =>
  vi.stubGlobal("document", {
    querySelector: (key: string) =>
      key.includes("pulse-private") || (vps && key.includes("pulse-vps"))
        ? { getAttribute: () => "1" }
        : null,
  });
afterEach(() => vi.unstubAllGlobals());
it.each([true, false])(
  "identifies Linux separately from desktop and reports the recovery mode %s",
  (recoverSigner) => {
    tag();
    const cache = new QueryClient();
    cache.setQueryData(vpsQueryKey, { ...server, recoverSigner });
    cache.setQueryData(["local-background"], {
      phase: "running",
      executionCountry: "NZ",
      message: "已启动",
      checked: server.since,
      pending: false,
      spent: 0,
    });
    const render = () =>
      renderToStaticMarkup(
        <QueryClientProvider client={cache}>
          <Trading
            source="gate"
            setSource={() => {}}
            mode="strict"
            setMode={() => {}}
            offline={false}
            now={server.since + 87060}
            board={undefined}
            openModal={() => {}}
            anyModal={false}
            requireAI={false}
            setRequireAI={() => {}}
            autoReview={false}
          />
        </QueryClientProvider>,
      );
    const html = render();
    for (const phrase of [
      "VPS 自动执行",
      "自动交易使用 VPS 出口 IP · 任务绑定地区 NZ",
      "Linux VPS",
      "1 天 0 小时 11 分钟",
      "sudo pulse5 stop",
      "停止后台",
      "PushPlus 通知",
      "已开启",
      "服务与推送",
      "检查更新",
      recoverSigner ? "核验后自动执行" : "等待原账户授权",
    ])
      expect(html).toContain(phrase);
    expect(html).not.toMatch(/终端窗口|本机后台/);
    tag(false);
    expect(render()).not.toContain("PushPlus 通知");
    expect(render()).not.toContain("检查更新");
    expect(render()).not.toContain("任务绑定地区");
    cache.clear();
  },
);
it("shows the actual storage and restart behavior before acceptance", () => {
  expect(recoveryText(true)).toMatch(/加密保存.*自动继续实盘/);
  expect(recoveryText(false)).toMatch(/内存.*重新授权并确认/);
  expect(recoveryText(undefined)).toMatch(/尚未确认/);
});
it("sends only an authenticated same-origin POST and drops extra response fields", async () => {
  tag();
  const response = vi.fn(async () =>
    Response.json({
      ...server,
      token: "dummy",
      push: { ...server.push, token: "dummy" },
    }),
  );
  vi.stubGlobal("fetch", response);
  const settings = {
    op: "save" as const,
    enabled: true,
    trade: false,
    service: true,
    alert: false,
  };
  await expect(vpsCommand(settings)).resolves.toEqual(server);
  expect(response).toHaveBeenCalledWith(
    "/api/live/vps",
    expect.objectContaining({
      body: JSON.stringify(settings),
      method: "POST",
      cache: "no-store",
      redirect: "error",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-Pulse5": "1" },
    }),
  );
});
it("does not retry tests or leak a failed payload back into the UI", async () => {
  tag();
  const response = vi.fn(async () =>
    Response.json({ error: "dummy" }, { status: 400 }),
  );
  vi.stubGlobal("fetch", response);
  await expect(
    vpsCommand({
      op: "save",
      enabled: true,
      trade: false,
      service: true,
      alert: true,
      token: "dummy",
    }),
  ).rejects.not.toThrow("dummy");
  response.mockImplementation(async () =>
    Response.json({ error: "no" }, { status: 401 }),
  );
  await expect(vpsCommand({ op: "test" })).rejects.toThrow(
    "sudo pulse5 admin-key",
  );
  await expect(localCommand({ op: "stop" })).rejects.toThrow(
    "sudo pulse5 admin-key",
  );
  expect(response).toHaveBeenCalledTimes(3);
});
it("refuses to contact the admin endpoint from desktop or hosted pages", async () => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  tag(false);
  await expect(vpsCommand({ op: "status" })).rejects.toThrow("Linux VPS");
  vi.stubGlobal("document", { querySelector: () => null });
  await expect(vpsCommand({ op: "test" })).rejects.toThrow("Linux VPS");
  expect(request).not.toHaveBeenCalled();
});
it("never silently guesses the recovery mode", async () => {
  tag();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ ...server, recoverSigner: "false" })),
  );
  await expect(vpsCommand({ op: "status" })).rejects.toThrow("不完整");
});
it("accepts only a boolean daily opt-in and never caches the persisted digest cursor", async () => {
  tag();
  let daily: unknown = true;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        ...server,
        push: { ...server.push, daily, lastDailyEnd: 1800000000 },
      }),
    ),
  );
  await expect(vpsCommand({ op: "status" })).resolves.toEqual({
    ...server,
    push: { ...server.push, daily: true },
  });
  daily = "yes";
  await expect(vpsCommand({ op: "status" })).rejects.toThrow("不完整");
});

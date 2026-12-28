import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  updateCommand,
  updateKey,
  updateLabels,
  updating,
  type UpdateState,
} from "./lib/vpsUpdate";
import { subscribeLogin } from "./lib/managementSession";
import { VpsUpdate } from "./VpsUpdate";

const release = {
  version: "1.5.0",
  commit: "b".repeat(40),
  sha256: "f".repeat(64),
  notes: "改进运行状态 <script>unsafe</script>",
};
const available = {
  current: "1.4.0",
  phase: "available" as const,
  latest: release,
  checkedAt: 1800000000,
};
beforeEach(() => {
  vi.stubGlobal("document", {
    querySelector: () => ({ getAttribute: () => "1" }),
  });
});
afterEach(() => vi.unstubAllGlobals());

function render(state: UpdateState, recoverSigner?: boolean) {
  const client = new QueryClient();
  client.setQueryData(updateKey, state);
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <VpsUpdate recoverSigner={recoverSigner} />
    </QueryClientProvider>,
  );
  client.clear();
  return html;
}

it("shows the exact release and commit without fetching or applying during rendering", () => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  const page = render(available, true);
  for (const phrase of [
    "v1.4.0",
    "检查更新",
    "发现新版本",
    "v1.5.0",
    "一键更新",
    "&lt;script&gt;",
    "https://github.com/mutsuki14/pulse5-vps/commit/" + release.commit,
  ])
    expect(page).toContain(phrase);
  expect(page).not.toMatch(/<script>|确认更新至/);
  expect(render(available)).toMatch(/class="pm-button" disabled/);
  expect(request).not.toHaveBeenCalled();
});

it.each(["checking", "queued", "downloading", "backup", "switching"] as const)(
  "polls during %s without offering another update",
  (phase) => {
    expect(updating(phase)).toBe(true);
    const page = render({ ...available, phase }, true);
    expect(page).toContain(updateLabels[phase]);
    expect(page).not.toContain("一键更新");
    expect(page).toContain("disabled");
  },
);
it.each(["current", "success", "rolledBack", "failed", "unavailable"] as const)(
  "shows %s without treating cached release data as an offer",
  (phase) => {
    expect(updating(phase)).toBe(false);
    const page = render({ ...available, phase }, true);
    expect(page).toContain(updateLabels[phase]);
    expect(page).not.toContain("一键更新");
  },
);

it("checks GitHub through the authenticated VPS and strips extra fields in both directions", async () => {
  const request = vi.fn(async () =>
    Response.json({
      ...available,
      arbitrary: "no",
      latest: { ...release, url: "https://example.invalid" },
    }),
  );
  vi.stubGlobal("fetch", request);
  const data = await updateCommand({ op: "check" });
  expect(data).toEqual(available);
  expect(request).toHaveBeenCalledWith(
    "/api/live/update",
    expect.objectContaining({
      method: "POST",
      credentials: "same-origin",
      redirect: "error",
      cache: "no-store",
      body: JSON.stringify({ op: "check" }),
      headers: { "Content-Type": "application/json", "X-Pulse5": "1" },
    }),
  );
  await updateCommand({ op: "apply", ...release });
  expect(request).toHaveBeenLastCalledWith(
    "/api/live/update",
    expect.objectContaining({
      body: JSON.stringify({
        op: "apply",
        version: release.version,
        commit: release.commit,
        sha256: release.sha256,
      }),
    }),
  );
});
it("rejects hosted and desktop contexts, invalid pins and malformed status replies", async () => {
  const request = vi.fn(async () =>
    Response.json({ ...available, latest: { ...release, commit: "main" } }),
  );
  vi.stubGlobal("fetch", request);
  await expect(
    updateCommand({ op: "apply", ...release, sha256: "invalid" }),
  ).rejects.toThrow("不完整");
  vi.stubGlobal("document", {
    querySelector: (key: string) => (key.includes("private") ? {} : null),
  });
  await expect(updateCommand({ op: "check" })).rejects.toThrow("Linux VPS");
  vi.stubGlobal("document", { querySelector: () => null });
  await expect(updateCommand({ op: "apply", ...release })).rejects.toThrow(
    "Linux VPS",
  );
  expect(request).not.toHaveBeenCalled();
  vi.stubGlobal("document", {
    querySelector: () => ({ getAttribute: () => "1" }),
  });
  await expect(updateCommand({ op: "status" })).rejects.toThrow("不完整");
});
it("never resends an ambiguous apply request or logs in automatically after restart", async () => {
  const request = vi
    .fn()
    .mockRejectedValueOnce(new Error("disconnected"))
    .mockResolvedValueOnce(new Response(null, { status: 401 }));
  vi.stubGlobal("fetch", request);
  vi.stubGlobal("location", { protocol: "https:" });
  await expect(updateCommand({ op: "apply", ...release })).rejects.toThrow(
    "勿重复提交",
  );
  expect(request).toHaveBeenCalledOnce();
  const notify = vi.fn();
  const unsubscribe = subscribeLogin(notify);
  await expect(updateCommand({ op: "status" })).rejects.toThrow("用户名和密码");
  expect(notify).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledTimes(2);
  unsubscribe();
});

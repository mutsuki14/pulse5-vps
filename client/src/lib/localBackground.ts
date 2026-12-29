import { checkManagementSession } from "./managementSession";
import { onVps, vpsLogin, vpsStop } from "./vps";
import { useQuery } from "@tanstack/react-query";
import type { LocalCommand, LocalState, LocalTicket } from "@shared/background";

export const onDevice = () =>
  !!document.querySelector("meta[name=pulse-private]");
export async function localCommand<T extends LocalCommand>(
  body: T,
): Promise<T extends { op: "prepare" } ? LocalTicket : LocalState> {
  if (!onDevice()) throw Error("后台功能仅限本机版");
  const res = await fetch("/api/live/background", {
    method: "POST",
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    headers: { "Content-Type": "application/json", "X-Pulse5": "1" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(
      body.op === "start" ? 95000 : body.op === "resume" ? 45000 : 15000,
    ),
  }).catch(() => null);
  checkManagementSession(res?.status);
  if (res?.status === 401)
    throw Error(
      onVps()
        ? vpsLogin()
        : "本机登录已过期，请在终端输入 O 并按回车重新打开。",
    );
  const data = await res?.json().catch(() => null);
  if (!data || !res?.ok)
    throw Error(
      data?.error ||
        (onVps()
          ? "未能确认后台状态。" + vpsStop
          : "未能确认后台状态。请在终端输入 S 并按回车停止新订单。"),
    );
  return data;
}

export function useBackground(enable: boolean) {
  return useQuery({
    enabled: enable && onDevice(),
    queryKey: ["local-background"],
    queryFn: () => localCommand({ op: "status" }),
    retry: false,
    networkMode: "always",
    refetchOnWindowFocus: "always",
    refetchOnMount: "always",
    refetchInterval: (q) =>
      q.state.data?.phase === "running" || q.state.data?.phase === "starting"
        ? 3000
        : 7000,
  });
}
export function isRunning(s?: LocalState) {
  return !!s?.waiting || s?.phase === "running" || s?.phase === "starting";
}

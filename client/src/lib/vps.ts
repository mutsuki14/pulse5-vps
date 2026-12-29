import { useQuery } from "@tanstack/react-query";

import { checkManagementSession, onVps, publicVps } from "./managementSession";
export { onVps, publicVps } from "./managementSession";
export function vpsLogin() {
  return publicVps()
    ? "管理登录已过期，请使用用户名和密码重新登录。"
    : "管理登录已过期，请在 VPS 上执行 sudo pulse5 admin-key，刷新页面并重新登录。";
}
export const vpsStop = "如需停止新订单，请在 VPS 上执行 sudo pulse5 stop。";

export type PushChoices = {
  enabled: boolean;
  service: boolean;
  trade: boolean;
  alert: boolean;
  daily?: boolean;
};
export type VPSState = {
  since: number;
  recoverSigner: boolean;
  push: PushChoices & {
    configured: boolean;
    lastAt?: number;
    lastResult?: string;
  };
};
export type VPSCommand =
  | { op: "status" | "clear" | "test" }
  | ({ op: "save"; token?: string } & PushChoices);
export const vpsQueryKey = ["pulse-vps"];
export async function vpsCommand(
  body: VPSCommand,
  signal?: AbortSignal,
): Promise<VPSState> {
  if (!onVps()) throw Error("此功能仅限 Linux VPS 版。");
  const timeout = AbortSignal.timeout(20000);
  const response = await fetch("/api/live/vps", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    headers: { "Content-Type": "application/json", "X-Pulse5": "1" },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  }).catch(() => null);
  checkManagementSession(response?.status);
  if (response?.status === 401) throw Error(vpsLogin());
  const data = await response?.json().catch(() => null);
  if (!response?.ok || !data) {
    const detail = data?.error;
    if (
      typeof detail === "string" &&
      detail.length < 180 &&
      !(body.op === "save" && body.token && detail.includes(body.token))
    )
      throw Error(detail);
    throw Error(
      publicVps()
        ? "未能确认 VPS 响应，请检查网络并刷新状态。"
        : "未能确认 VPS 响应，请检查 SSH 隧道并刷新状态。",
    );
  }
  if (
    !Number.isSafeInteger(data.since) ||
    data.since <= 0 ||
    typeof data.recoverSigner !== "boolean" ||
    !data.push ||
    (data.push.daily !== undefined && typeof data.push.daily !== "boolean") ||
    !["configured", "enabled", "service", "alert", "trade"].every(
      (key) => typeof data.push[key] === "boolean",
    )
  )
    throw Error("VPS 状态返回不完整，请刷新重试。");
  const {
    since,
    recoverSigner,
    push: { configured, enabled, service, trade, alert, lastAt, lastResult },
  } = data;
  // Never return the request body or cache unexpected response fields.
  return {
    since,
    recoverSigner,
    push: {
      configured,
      enabled,
      service,
      trade,
      alert,
      ...(data.push.daily === true ? { daily: true } : {}),
      ...(Number.isSafeInteger(lastAt) && lastAt > 0 ? { lastAt } : {}),
      ...(typeof lastResult === "string" ? { lastResult } : {}),
    },
  };
}
export function useVpsStatus(enabled: boolean) {
  return useQuery({
    enabled,
    queryKey: vpsQueryKey,
    queryFn: ({ signal }) => vpsCommand({ op: "status" }, signal),
    retry: false,
    refetchInterval: 15000,
    networkMode: "always",
    refetchOnWindowFocus: "always",
    refetchOnMount: "always",
  });
}
export function recoveryText(allowed: boolean | undefined) {
  if (allowed === undefined)
    return "尚未确认 VPS 的会话密钥保存方式，请刷新服务状态。";
  return allowed
    ? "VPS 会加密保存仅限 CLOB 交易的会话签名密钥。服务重启后，原本运行的任务在授权仍有效且核验通过时将自动继续实盘。已暂停的任务保持暂停。拥有服务器控制权的人可能使用此权限。"
    : "VPS 仅在内存中使用会话签名密钥。服务重启后保留原计划与已用额度，须用原账户重新授权并确认恢复。";
}

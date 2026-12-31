import { checkManagementSession } from "./managementSession";
import { onVps, vpsLogin, vpsStop } from "./vps";
import { useQuery } from "@tanstack/react-query";
import type { RunCounts, RunStats } from "@shared/run-stats";
import type {
  LocalCommand,
  LocalState,
  LocalTicket,
  OpeningCheck,
} from "@shared/background";

type TimelineResponse = {
  speed?: OpeningCheck["speed"];
  t: number;
  timeline: NonNullable<OpeningCheck["timeline"]>;
};

function hasCounts(row: RunCounts | null) {
  return (
    row &&
    [
      row.attempts,
      row.matched,
      row.settled,
      row.wins,
      row.pending,
      row.uncertain,
      row.unfilled,
    ].every((n) => Number.isSafeInteger(n) && n >= 0)
  );
}

export const onDevice = () =>
  !!document.querySelector("meta[name=pulse-private]");
export class BackgroundConflict extends Error {}
export async function localCommand<T extends LocalCommand>(
  body: T,
): Promise<
  T extends { op: "prepare" }
    ? LocalTicket
    : T extends { op: "statistics" }
      ? RunStats
      : T extends { op: "timeline" }
        ? TimelineResponse
        : LocalState
> {
  if (!onDevice()) throw Error("后台功能仅限本机版");
  const res = await fetch("/api/live/background", {
    method: "POST",
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    headers: { "Content-Type": "application/json", "X-Pulse5": "1" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(
      body.op === "start"
        ? 95000
        : body.op === "resume" ||
            body.op === "reconfigure" ||
            body.op === "reviewPaused"
          ? 45000
          : 15000,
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
  if (res?.status === 409 && typeof data?.error === "string" && data.error)
    throw new BackgroundConflict(data.error);
  if (!data || !res?.ok)
    throw Error(
      data?.error ||
        (onVps()
          ? "未能确认后台状态。" + vpsStop
          : "未能确认后台状态。请在终端输入 S 并按回车停止新订单。"),
    );
  if (
    body.op === "timeline" &&
    (data.t !== body.t ||
      (data.speed !== undefined &&
        (!data.speed ||
          !Array.isArray(data.speed.samples) ||
          data.speed.samples.length > 4 ||
          !data.speed.samples.every(
            (p: unknown) => p && typeof p === "object",
          ))) ||
      !Array.isArray(data.timeline) ||
      !data.timeline.every(
        (event: TimelineResponse["timeline"][number]) =>
          Number.isFinite(event?.at) &&
          typeof event.text === "string" &&
          (event.ms == null || Number.isFinite(event.ms)),
      ))
  )
    throw Error("本场执行时间线不可用。");
  // An outdated controller may still reply with an ordinary status snapshot.
  // Keep malformed reports from taking down the live controls.
  if (
    body.op === "statistics" &&
    (data.days !== body.days ||
      !Number.isSafeInteger(data.start) ||
      !Number.isSafeInteger(data.end) ||
      data.start < 0 ||
      !Number.isFinite(new Date((data.end + 28800) * 1000).getTime()) ||
      data.end - data.start !== body.days * 86400 ||
      !Number.isSafeInteger(data.longestLoss) ||
      !hasCounts(data.total) ||
      ![data.windows, data.venues, data.steps].every(
        (rows) => Array.isArray(rows) && rows.every(hasCounts),
      ))
  )
    throw Error("统计数据不完整，请刷新重试。");
  return data;
}

export function useBackground(enable: boolean) {
  return useQuery({
    enabled: enable && onDevice(),
    queryKey: ["local-background"],
    queryFn: () => localCommand({ op: "status", compact: true }),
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

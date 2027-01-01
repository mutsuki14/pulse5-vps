import { useQuery } from "@tanstack/react-query";
import type {
  EngineCommand,
  EngineSnapshot,
  TrngSignalRecord,
} from "@shared/live-v3";
import { checkManagementSession } from "./managementSession";

export const liveEngineKey = ["live-engine-v3"] as const;

export const onDevice = () =>
  typeof document !== "undefined" &&
  !!document.querySelector("meta[name=pulse-private]");

export const isEngineActive = (s?: EngineSnapshot | null) =>
  s?.phase === "running" || s?.phase === "paused";

export class EngineCommandError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export async function engineCommand<T = EngineSnapshot>(
  body: EngineCommand,
): Promise<T> {
  const res = await fetch("/api/live/engine", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "Content-Type": "application/json", "X-Pulse5": "1" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12_000),
  }).catch(() => null);
  if (!res) throw new EngineCommandError("无法连接本地/VPS 实盘引擎", 0);
  checkManagementSession(res.status);
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) {
    throw new EngineCommandError(
      data?.error || `引擎请求失败（HTTP ${res.status}）`,
      res.status,
    );
  }
  return data as T;
}

export async function fetchTrngPreview(): Promise<TrngSignalRecord> {
  const res = await fetch("/api/live/trng/preview", {
    method: "GET",
    credentials: "same-origin",
    cache: "no-store",
    signal: AbortSignal.timeout(8_000),
  }).catch(() => null);
  if (!res) throw new EngineCommandError("无法获取真随机预览", 0);
  checkManagementSession(res.status);
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) {
    throw new EngineCommandError(
      data?.error || `真随机预览请求失败（HTTP ${res.status}）`,
      res.status,
    );
  }
  return data as TrngSignalRecord;
}

export function useLiveEngine(enabled: boolean, fastPoll = false) {
  return useQuery<EngineSnapshot>({
    queryKey: liveEngineKey,
    enabled: enabled && onDevice(),
    queryFn: () => engineCommand<EngineSnapshot>({ op: "snapshot" }),
    refetchInterval: fastPoll ? 1000 : 3000,
    refetchOnWindowFocus: true,
    retry: false,
  });
}

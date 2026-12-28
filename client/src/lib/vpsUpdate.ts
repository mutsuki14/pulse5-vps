import { checkManagementSession, onVps } from "./managementSession";
import { vpsLogin } from "./vps";

export const updateKey = ["pulse-vps-update"] as const;
export const updateLabels = {
  idle: "",
  checking: "正在检查 GitHub…",
  available: "发现新版本",
  current: "已是最新版本",
  queued: "更新已排队",
  downloading: "正在下载并校验更新包…",
  backup: "正在备份数据…",
  switching: "正在切换版本并重启服务…",
  success: "更新成功",
  rolledBack: "更新未通过，已回退",
  failed: "更新失败",
  unavailable: "更新服务暂不可用",
};

type Release = {
  version: string;
  commit: string;
  sha256: string;
  notes: string;
};
export type UpdateState = {
  current: string;
  phase: keyof typeof updateLabels;
  latest?: Release;
  message?: string;
  checkedAt?: number;
  updatedAt?: number;
};
export type UpdateCommand =
  { op: "status" | "check" } | ({ op: "apply" } & Omit<Release, "notes">);

export function updating(phase?: UpdateState["phase"]) {
  return (
    !!phase &&
    ["checking", "queued", "downloading", "backup", "switching"].includes(phase)
  );
}

const version = (value: unknown): value is string =>
  typeof value === "string" &&
  /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(value);
const validTarget = (r: Partial<Release>) =>
  version(r.version) &&
  typeof r.commit === "string" &&
  /^[0-9a-f]{40}$/.test(r.commit) &&
  typeof r.sha256 === "string" &&
  /^[0-9a-f]{64}$/.test(r.sha256);
const timestamp = (value: unknown) =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value > 0 &&
  value < 253402300800
    ? value
    : undefined;

export async function updateCommand(
  command: UpdateCommand,
  signal?: AbortSignal,
): Promise<UpdateState> {
  if (!onVps()) throw Error("更新仅适用于 Linux VPS。");
  if (command.op === "apply" && !validTarget(command))
    throw Error("更新版本信息不完整，请重新检查。");
  // Do not pass release notes, URLs, paths or arbitrary response properties back.
  const body =
    command.op === "apply"
      ? {
          op: "apply",
          version: command.version,
          commit: command.commit,
          sha256: command.sha256,
        }
      : { op: command.op };
  const timeout = AbortSignal.timeout(15000);
  const response = await fetch("/api/live/update", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Pulse5": "1" },
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    body: JSON.stringify(body),
  }).catch(() => null);
  checkManagementSession(response?.status);
  if (response?.status === 401) throw Error(vpsLogin());
  const result = await response?.json().catch(() => null);
  if (!response?.ok) {
    if (
      typeof result?.error === "string" &&
      result.error.length > 0 &&
      result.error.length < 180
    )
      throw Error(result.error);
    throw Error(
      command.op === "apply"
        ? "未收到更新回执，请刷新状态核对结果，勿重复提交。"
        : "暂时无法获取更新状态，请稍后刷新。",
    );
  }
  const candidate = result?.latest;
  if (
    !version(result?.current) ||
    typeof result.phase !== "string" ||
    !Object.hasOwn(updateLabels, result.phase) ||
    (result.phase === "available" && !candidate) ||
    (candidate != null && !validTarget(candidate))
  )
    throw Error("更新状态不完整，请刷新后重试。");
  return {
    current: result.current,
    phase: result.phase,
    checkedAt: timestamp(result.checkedAt),
    updatedAt: timestamp(result.updatedAt),
    message:
      typeof result.message === "string"
        ? result.message.slice(0, 300)
        : undefined,
    latest: candidate
      ? {
          version: candidate.version,
          commit: candidate.commit,
          sha256: candidate.sha256,
          notes:
            typeof candidate.notes === "string"
              ? candidate.notes.slice(0, 2000)
              : "",
        }
      : undefined,
  };
}

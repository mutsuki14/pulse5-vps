import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CloudDownload, ExternalLink, Package, RefreshCw } from "lucide-react";
import { dateTime } from "./ui";
import { onVps } from "./lib/managementSession";
import {
  updateCommand,
  updateKey,
  updateLabels,
  updating,
  type UpdateCommand,
} from "./lib/vpsUpdate";

export function VpsUpdate({ recoverSigner }: { recoverSigner?: boolean }) {
  const cache = useQueryClient();
  const lock = useRef(false);
  const [pending, setPending] = useState<UpdateCommand["op"] | null>(null);
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState("");
  const query = useQuery({
    queryKey: updateKey,
    queryFn: ({ signal }) => updateCommand({ op: "status" }, signal),
    enabled: onVps() && !pending,
    retry: false,
    networkMode: "always",
    refetchInterval: ({ state }) =>
      updating(state.data?.phase) ? 2000 : 30000,
  });
  const { data } = query;
  const phase = data?.phase;
  const progress = updating(phase);
  const busy = !!pending || progress;
  const candidate =
    phase === "available" && !query.isError && !error
      ? data?.latest
      : undefined;
  // A newer check or change in recovery policy invalidates the user's selection.
  const target =
    candidate &&
    JSON.stringify([
      data?.current,
      data?.checkedAt,
      candidate.version,
      candidate.commit,
      candidate.sha256,
      recoverSigner,
    ]);
  const confirming = !!target && confirm === target;
  const problem = query.error?.message || error;
  const completedAt =
    phase === "success" || phase === "rolledBack" ? data?.updatedAt : undefined;
  const at = completedAt || data?.checkedAt;
  const failed =
    phase === "failed" || phase === "rolledBack" || phase === "unavailable";
  const label =
    pending === "check"
      ? updateLabels.checking
      : pending === "apply"
        ? "正在提交更新…"
        : phase
          ? updateLabels[phase]
          : "正在读取版本…";

  async function send(command: UpdateCommand) {
    if (lock.current || busy) return;
    lock.current = true;
    setConfirm("");
    setError("");
    setPending(command.op);
    try {
      await cache.cancelQueries({ queryKey: updateKey });
      const next = await updateCommand(command);
      cache.setQueryData(updateKey, next);
    } catch (e) {
      setError(e instanceof Error ? e.message : "请刷新更新状态。");
    } finally {
      setPending(null);
      lock.current = false;
    }
  }

  return (
    <section className="vp-update" aria-label="程序更新">
      <div className="pm-flex">
        <div className="vp-version">
          <Package aria-hidden />
          <span>
            当前版本 <b>{data ? "v" + data.current : "—"}</b>
          </span>
          <span
            role="status"
            aria-live="polite"
            className={failed ? "vp-failed" : ""}
          >
            {!problem && label}
            {candidate && !pending && " v" + candidate.version}
          </span>
          {at && !busy && !problem && (
            <small>
              {completedAt ? "完成于" : "上次检查"} {dateTime(at)} UTC+8
            </small>
          )}
        </div>
        <div className="vp-controls">
          {problem ? (
            <button
              className="pm-text"
              disabled={query.isFetching}
              onClick={() => {
                setConfirm("");
                void query.refetch().then(() => setError(""));
              }}
            >
              <RefreshCw aria-hidden />
              刷新状态
            </button>
          ) : (
            <button
              className="pm-text"
              title="检查 GitHub 最新版本"
              disabled={!data || busy || confirming}
              onClick={() => void send({ op: "check" })}
            >
              <RefreshCw aria-hidden />
              检查更新
            </button>
          )}
          {candidate && !confirming && (
            <button
              className="pm-button"
              disabled={busy || recoverSigner === undefined}
              onClick={() => setConfirm(target || "")}
            >
              <CloudDownload aria-hidden />
              一键更新
            </button>
          )}
        </div>
      </div>
      {problem ? (
        <p className="pm-field-error" role="alert">
          {problem}
        </p>
      ) : candidate && !pending ? (
        <div className="vp-release">
          {candidate.notes && <p className="pm-meta">{candidate.notes}</p>}
          <a
            href={
              "https://github.com/mutsuki14/pulse5-vps/commit/" +
              candidate.commit
            }
            target="_blank"
            rel="noreferrer noopener"
          >
            GitHub 提交 {candidate.commit.slice(0, 7)}{" "}
            <ExternalLink aria-hidden />
          </a>
        </div>
      ) : data?.message && data.message !== label && !pending ? (
        <p
          className={failed ? "pm-field-error" : "pm-meta"}
          role={failed ? "alert" : "status"}
        >
          {data.message}
        </p>
      ) : null}
      {candidate && recoverSigner === undefined && (
        <p className="pm-meta">尚未确认服务恢复方式，请先刷新服务状态。</p>
      )}
      {progress && phase !== "checking" && (
        <p className="pm-meta">
          进度会自动刷新。服务重启后，请重新登录查看结果。
        </p>
      )}
      {confirming && candidate && (
        <div className="vp-confirm" role="group" aria-label="确认程序更新">
          <strong>确认更新至 {"v" + candidate.version}？</strong>
          <p className="pm-meta">
            已保存的配置和交易记录会保留。服务重启期间自动执行会短暂中断，可能错过交易机会。更新后请重新登录。
            {recoverSigner
              ? "原授权仍有效且核验通过后，运行中的任务会自动继续执行。已暂停的任务保持暂停。"
              : "请使用原账户重新授权并确认恢复，后台才会继续执行。"}
          </p>
          <div className="vp-controls">
            <button
              className="pm-button"
              disabled={busy || recoverSigner === undefined}
              onClick={() =>
                void send({
                  op: "apply",
                  version: candidate.version,
                  commit: candidate.commit,
                  sha256: candidate.sha256,
                })
              }
            >
              确认更新
            </button>
            <button className="pm-text" onClick={() => setConfirm("")}>
              取消
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

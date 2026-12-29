import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { LockKeyhole, RefreshCw, SlidersHorizontal, Radio } from "lucide-react";
import { dateTime } from "./ui";
import { VpsUpdate } from "./VpsUpdate";
import {
  publicVps,
  vpsCommand,
  recoveryText,
  vpsQueryKey,
  type PushChoices,
  type VPSCommand,
  type VPSState,
  type useVpsStatus,
} from "./lib/vps";

function uptime(since: number, now: number) {
  const m = Math.max(0, Math.floor((now - since) / 60));
  if (!m) return "不足 1 分钟";
  return [
    m >= 1440 && Math.floor(m / 1440) + " 天",
    m >= 60 && Math.floor((m % 1440) / 60) + " 小时",
    (m % 60) + " 分钟",
  ]
    .filter(Boolean)
    .join(" ");
}
export function VpsPanel({
  query,
  now,
}: {
  query: ReturnType<typeof useVpsStatus>;
  now: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const data = query.isError ? undefined : query.data;
  const push = data?.push;
  return (
    <section className="surface pm-bg vp-service" aria-label="Linux VPS 服务">
      <div className="vp-summary">
        <div>
          <h2>
            <Radio aria-hidden />
            Linux VPS
          </h2>
          <p className="pm-meta">
            {data
              ? "服务已运行 " + uptime(data.since, now)
              : query.isError
                ? "连接异常"
                : "正在核验服务"}
          </p>
        </div>
        <div>
          <small>服务重启后</small>
          <b>
            {data
              ? data.recoverSigner
                ? "核验后自动执行"
                : "等待原账户授权"
              : "等待核验"}
          </b>
        </div>
        <div>
          <small>PushPlus 通知</small>
          <b>
            {!push
              ? "等待核验"
              : !push.configured
                ? "未配置"
                : push.enabled
                  ? "已开启"
                  : "已关闭"}
          </b>
        </div>
        <div className="vp-controls">
          <button
            className="pm-text"
            title="刷新服务状态"
            aria-label="刷新服务状态"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            <RefreshCw aria-hidden />
          </button>
          <button
            className="pm-button alt"
            aria-expanded={expanded}
            aria-controls="vp-settings"
            onClick={() => setExpanded(!expanded)}
          >
            <SlidersHorizontal aria-hidden />
            {expanded ? "收起设置" : "服务与推送"}
          </button>
        </div>
      </div>
      {query.isError && (
        <p className="pm-field-error" role="alert">
          {query.error.message}
        </p>
      )}
      <VpsUpdate recoverSigner={data?.recoverSigner} />
      <div id="vp-settings" hidden={!expanded}>
        {expanded && data && (
          <div className="vp-sheet">
            <div className="vp-about">
              <h3>
                <LockKeyhole aria-hidden />
                故障恢复
              </h3>
              <p className="pm-meta">{recoveryText(data.recoverSigner)}</p>
              <p className="pm-meta">
                本次服务启动于 {dateTime(data.since)}{" "}
                UTC+8。服务在线与实盘启动状态分开显示。
              </p>
              <details>
                <summary>登录与紧急停止</summary>
                <p className="pm-meta">
                  {publicVps() ? (
                    "使用配置好的 HTTPS 地址、用户名和密码访问工作台。管理登录自然过期不会停止后台任务。"
                  ) : (
                    <>
                      通过 SSH 隧道访问 <code>127.0.0.1:8787</code>。在 VPS
                      上执行 <code>sudo pulse5 admin-key</code> 获取管理密钥。
                    </>
                  )}
                </p>
                <p className="pm-meta">
                  可在 VPS 上执行 <code>sudo pulse5 stop</code>{" "}
                  停止后续下单。已经提交的订单仍需在 Polymarket 核对。
                </p>
              </details>
            </div>
            <PushSettings push={data.push} />
          </div>
        )}
      </div>
    </section>
  );
}

const options = [
  ["alert", "异常提醒"],
  ["trade", "交易动态"],
  ["service", "服务状态"],
  ["daily", "自动执行日报"],
] as const;
function PushSettings({ push }: { push: VPSState["push"] }) {
  const cache = useQueryClient();
  const token = useRef<HTMLInputElement>(null);
  const [changed, setChanged] = useState(false);
  const [draft, setDraft] = useState<PushChoices | null>(null);
  const [confirm, setConfirm] = useState<"test" | "clear" | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  const [error, setError] = useState("");
  const { enabled, service, alert, trade, daily = false } = draft ?? push;
  const dirty = changed || !!draft;
  async function apply(body: VPSCommand) {
    if (busy) return;
    setBusy(true);
    setConfirm(null);
    setError("");
    setResult("");
    try {
      const data = await vpsCommand(body);
      await cache.cancelQueries({ queryKey: vpsQueryKey });
      cache.setQueryData(vpsQueryKey, data);
      setDraft(null);
      setResult(
        body.op === "save"
          ? "推送设置已保存。"
          : body.op === "clear"
            ? "已清除令牌并关闭推送。"
            : "测试消息已提交，请在接收端核对。",
      );
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "未能确认推送结果，请刷新服务状态。",
      );
    } finally {
      setBusy(false);
    }
  }
  function save() {
    const value = token.current?.value.trim();
    if (!value && !push.configured) {
      setError("请先填写 PushPlus 令牌。");
      return;
    }
    if (token.current) token.current.value = "";
    setChanged(false);
    void apply({
      op: "save",
      enabled,
      service,
      alert,
      trade,
      daily,
      ...(value ? { token: value } : {}),
    });
  }
  return (
    <div className="vp-push">
      <div className="pm-flex">
        <h3>PushPlus 微信推送</h3>
        <label className="pm-check">
          <input
            type="checkbox"
            checked={enabled}
            disabled={busy || !!confirm}
            onChange={(e) =>
              setDraft({
                enabled: e.target.checked,
                service,
                alert,
                trade,
                daily,
              })
            }
          />
          开启推送
        </label>
      </div>
      <label className="pm-input">
        PushPlus 令牌
        <span>
          <input
            ref={token}
            type="password"
            autoComplete="off"
            spellCheck={false}
            disabled={busy || !!confirm}
            maxLength={128}
            placeholder={
              push.configured
                ? "已保存，留空沿用原令牌"
                : "填写 PushPlus 一对一令牌"
            }
            onChange={(e) => setChanged(!!e.target.value.trim())}
          />
        </span>
      </label>
      <p className="pm-meta">
        令牌加密保存在 VPS，页面不回显。开启后，所选类别的事件摘要会发送至
        PushPlus。
      </p>
      <div className="vp-controls">
        {options.map(([key, label]) => (
          <label key={key} className="pm-check">
            <input
              type="checkbox"
              checked={(draft ?? push)[key] ?? false}
              disabled={busy || !!confirm}
              onChange={(e) =>
                setDraft({
                  enabled,
                  service,
                  trade,
                  alert,
                  daily,
                  [key]: e.target.checked,
                })
              }
            />
            {label}
          </label>
        ))}
      </div>
      {daily && (
        <p className="pm-meta">
          每日 00:05
          左右（UTC+8）推送前一日自动订单的预留、撮合和结算笔数。日报不含账户和金额。
        </p>
      )}
      {confirm ? (
        <div className="vp-confirm">
          <p>
            {confirm === "test"
              ? "向已保存令牌对应的接收端发送一条测试通知？"
              : "清除已保存的令牌并关闭全部推送？"}
          </p>
          <div className="vp-controls">
            <button
              className={confirm === "clear" ? "pm-stop" : "pm-button"}
              onClick={() => void apply({ op: confirm })}
            >
              {confirm === "test" ? "确认发送" : "确认清除"}
            </button>
            <button className="pm-text" onClick={() => setConfirm(null)}>
              取消
            </button>
          </div>
        </div>
      ) : (
        <div className="vp-controls">
          <button
            className="pm-button"
            disabled={busy || !dirty}
            onClick={save}
          >
            {busy ? "处理中…" : "保存设置"}
          </button>
          <button
            className="pm-button alt"
            disabled={busy || dirty || !push.configured}
            onClick={() => setConfirm("test")}
          >
            测试推送
          </button>
          {push.configured && (
            <button
              className="pm-text vp-delete"
              disabled={busy}
              onClick={() => setConfirm("clear")}
            >
              清除令牌
            </button>
          )}
        </div>
      )}
      {enabled && !service && !trade && !alert && !daily && (
        <p className="pm-meta">未选择通知类别，将不会收到自动推送。</p>
      )}
      {dirty && <p className="pm-meta">设置尚未保存。请保存后再测试推送。</p>}
      {error && (
        <p role="alert" className="pm-field-error">
          {error}
        </p>
      )}
      {result && !dirty && (
        <p role="status" className="pm-result">
          {result}
        </p>
      )}
      {push.lastResult && (
        <p className="pm-meta">
          最近推送{push.lastAt ? " · " + dateTime(push.lastAt) + " UTC+8" : ""}{" "}
          · {push.lastResult}
        </p>
      )}
    </div>
  );
}

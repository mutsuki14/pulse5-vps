import { onVps, vpsStop, publicVps } from "./lib/vps";
import { useMemo, useState } from "react";
import { CircleStop, Monitor, Radio } from "lucide-react";
import type { LocalState, OpeningCheck } from "@shared/background";
import { labels } from "@shared/pulse";
import { reviewLabel } from "@shared/api";
import { clock, dateTime, num, Side } from "./ui";
import { isRunning } from "./lib/localBackground";

const money = (x: number) => "$" + num(x / 100);
const captions = {
  idle: "待启动",
  preparing: "准备中",
  prepared: "等待确认",
  starting: "核验中",
  running: "运行中",
  stopped: "已停止",
};

const checkLabels = {
  checking: "核验中",
  skipped: "已跳过",
  attempted: "已尝试",
};

function OpeningHistory({
  rows,
  stale,
}: {
  rows: OpeningCheck[];
  stale: boolean;
}) {
  // The desk clock ticks every second even when the diagnostics are closed.
  const items = useMemo(
    () =>
      rows.map((r) => (
        <li key={r.t}>
          <div className="pm-opening-meta">
            <b>{dateTime(r.t)}</b>
            <span data-status={r.status}>{checkLabels[r.status]}</span>
            <span className="pm-opening-signal">
              <span>
                {r.venue
                  ? reviewLabel[r.venue]
                  : "配置来源 " +
                    (r.source === "auto" ? "自动选择" : reviewLabel[r.source])}
                {" · "}
                {labels[r.mode]}
              </span>
              {r.side && <Side value={r.side} />}
            </span>
            <span className="pm-opening-time">
              核验 {r.checks} 轮 · 末次 +{r.at - r.t} 秒
            </span>
          </div>
          <p>{r.reason}</p>
        </li>
      )),
    [rows],
  );
  return (
    <details className="pm-openings">
      <summary>
        开局诊断 · 最近 {rows.length} 场 · UTC+8{stale && " · 上次读取"}
      </summary>
      {stale && <p className="pm-note">连接中断，以下记录可能已过时。</p>}
      {rows.length ? (
        <>
          <p className="pm-meta">
            每场汇总核验轮数和最后结果。「已尝试」不代表订单已发送或成交，请核对本站提交记录和
            Polymarket 持仓。
          </p>
          <ol
            className="pm-scroll"
            aria-label="按开局时间倒序排列"
            tabIndex={0}
          >
            {items}
          </ol>
        </>
      ) : (
        <p className="pm-meta">暂无开局核验记录。</p>
      )}
    </details>
  );
}

export function BackgroundPanel({
  state,
  failed,
  stop,
}: {
  state?: LocalState;
  failed: boolean;
  stop: () => Promise<void>;
}) {
  const vps = onVps();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const hot = isRunning(state) || !!state?.waiting,
    p = state?.plan;
  const canStop =
    hot ||
    failed ||
    state?.phase === "preparing" ||
    state?.phase === "prepared";
  async function halt() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await stop();
    } catch {
      setError(
        vps
          ? "停止未确认。" + vpsStop
          : "停止未确认。请立即在本机终端输入 S 并按回车。",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className={"surface pm-bg" + (hot ? " active" : "")}>
      <div className="pm-flex">
        <h2>
          <Monitor />
          {vps ? "VPS 自动执行" : "本机后台 · 持续运行"}
        </h2>
        {canStop && (
          <button className="pm-stop" onClick={halt} disabled={busy}>
            <CircleStop />
            {busy ? "正在停止" : hot || failed ? "停止后台" : "取消准备"}
          </button>
        )}
      </div>
      <p className="pm-bg-info" role="status">
        <strong>
          <Radio />
          {failed
            ? "无法连接"
            : state?.waiting === "authorization"
              ? "等待重新授权"
              : state?.waiting === "permission"
                ? "等待权限恢复"
                : state?.waiting === "network"
                  ? "等待恢复"
                  : state?.resumeAt && hot
                    ? "等待次日额度"
                    : state
                      ? captions[state.phase]
                      : "正在读取"}
        </strong>
        <span>
          {failed
            ? vps
              ? "无法确定 VPS 任务状态，请检查连接。" + vpsStop
              : "无法确定后台是否仍在运行。请在终端输入 O 回车重新登录，或输入 S 回车停止交易。"
            : state?.message}
        </span>
      </p>
      {!failed &&
        state?.phase === "running" &&
        !state.pending &&
        !!state.nextCheck && (
          <p className="pm-meta">
            下次检查 {clock(state.nextCheck, true)} · UTC+8
          </p>
        )}
      {vps && state?.executionCountry && (
        <p className="pm-meta">
          自动交易使用 VPS 出口 IP · 任务绑定地区 {state.executionCountry}
        </p>
      )}
      {error && (
        <p className="pm-field-error" role="alert">
          {error}
        </p>
      )}
      {state && p && (
        <div className="pm-bg-grid">
          <div>
            <small>已确认策略 · {state.walletLabel}</small>
            <b>
              {p.source === "auto" ? "自动选择" : reviewLabel[p.source]} ·{" "}
              {labels[p.mode]}
            </b>
          </div>
          <div>
            <small>今日已预留 / 每日上限</small>
            <b>
              {state.today === undefined ? "—" : money(state.today)} /{" "}
              {money(p.daily)}
            </b>
          </div>
          <div>
            <small>累计已预留 / 本次上限</small>
            <b>
              {money(state.spent)} /{" "}
              {p.total === undefined ? "未设置" : money(p.total)}
            </b>
          </div>
          <div>
            <small>
              {hot ? "当前档位" : "停止前档位"} · 最高买价 {p.limit / 100}¢
            </small>
            <b>
              {state.step
                ? "第 " +
                  state.step +
                  " 笔 · " +
                  money(p.stakes[state.step - 1])
                : "等待核对"}
            </b>
          </div>
          {hot && state.resumeAt && (
            <div>
              <small>恢复时间 · UTC+8</small>
              <b>{dateTime(state.resumeAt)}</b>
            </div>
          )}
          <div>
            <small>{hot ? "平台授权到期" : "最后状态更新"} · UTC+8</small>
            <b>
              {hot && state.end ? dateTime(state.end) : dateTime(state.checked)}
            </b>
          </div>
        </div>
      )}
      {state?.openings && (
        <OpeningHistory rows={state.openings} stale={failed} />
      )}
      {p && (
        <details>
          <summary>查看已确认的八笔本金</summary>
          <div className="pm-ladder pm-confirm-stakes">
            {p.stakes.map((n, i) => (
              <span key={i}>
                第 {i + 1} 笔 <b>{money(n)}</b>
              </span>
            ))}
          </div>
        </details>
      )}
      {state?.session && (
        <details>
          <summary>核对本次 CLOB 会话地址</summary>
          <code>{state.session}</code>
          <p className="pm-meta">
            请在 Polymarket 核对这一公开地址。显示地址不代表平台授权仍然有效。
          </p>
        </details>
      )}
      <p className="pm-meta">
        {state?.waiting === "authorization"
          ? "任务与已用额度已保留。请在下方连接原账户，核对旧会话并重新授权，再确认恢复。"
          : state?.phase === "starting"
            ? "请在本页等待状态变为「运行中」。"
            : hot
              ? "可关闭浏览器。任务使用启动时确认的设置，工作台中的改动不会更改本次交易。"
              : "在「执行设置 → 自动执行」核对并启动，关闭浏览器后仍可运行。"}
        {vps ? (
          <>
            {publicVps()
              ? "关闭浏览器或电脑不会停止 VPS 上的任务。"
              : "断开 SSH 或关闭电脑不会停止 VPS 上的任务。"}
            {vpsStop}
          </>
        ) : (
          <>
            请保持电脑开机、联网且不休眠，保留终端窗口。终端输入 <kbd>S</kbd>{" "}
            回车停止新订单，<kbd>O</kbd> 回车重开本页，<kbd>D</kbd>{" "}
            回车诊断行情。
          </>
        )}
        停止后需单独撤销平台授权。
      </p>
    </section>
  );
}

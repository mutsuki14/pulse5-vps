import { onVps, vpsStop, publicVps } from "./lib/vps";
import { memo, useEffect, useState } from "react";
import { CircleStop, Monitor, Radio } from "lucide-react";
import type { LocalPlan, LocalState, OpeningCheck } from "@shared/background";
import { PausedOrderReview, PausedPlan } from "./PausedPlan";
import { labels } from "@shared/pulse";
import { reviewLabel } from "@shared/api";
import { clock, dateTime, num, pct, Side } from "./ui";
import { EarlyComparison } from "./OpeningSpeed";
import { BoundaryPanel } from "./BoundaryPanel";
import { RestingOrder } from "./RestingOrder";
import {
  ExecutionStatistics,
  OpeningTimeline,
  SystemHealth,
} from "./ExecutionDashboard";
import {
  BackgroundConflict,
  isRunning,
  localCommand,
} from "./lib/localBackground";
import { samePlan, samePreOpen } from "./lib/livePlan";
import {
  EarlyOption,
  EntryWindow,
  entryDraft,
  entrySummary,
  readEntry,
} from "./EntryWindow";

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

// The desk clock ticks every second even when the diagnostics are closed.
const OpeningHistory = memo(function OpeningHistory({
  rows,
  stale,
  vps,
}: {
  rows: OpeningCheck[];
  stale: boolean;
  vps: boolean;
}) {
  const [onlyMisses, setOnlyMisses] = useState(false);
  const tagged = rows.filter(
    (r) => r.side && r.status !== "checking" && r.technical != null,
  );
  const misses = tagged.filter((r) => r.technical);
  const items = (onlyMisses ? misses : rows).map((r) => (
    <li key={r.t}>
      <div className="pm-opening-meta">
        <b>{dateTime(r.t)}</b>
        <span data-status={r.status}>{checkLabels[r.status]}</span>
        {r.technical && <strong className="pm-caution">技术漏单</strong>}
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
          核验 {r.checks} 轮 · 末次 {r.at >= r.t ? "+" : ""}
          {r.at - r.t} 秒
        </span>
      </div>
      <p>{r.reason}</p>
      <OpeningTimeline row={r} vps={vps} />
    </li>
  ));
  return (
    <details className="pm-openings">
      <summary>
        开局诊断 · 最近 {rows.length} 场 · UTC+8{stale && " · 上次读取"}
        {!!tagged.length && (
          <span className={misses.length ? "pm-caution" : ""}>
            {" · 技术漏单 "}
            {misses.length} / {tagged.length}（
            {pct(misses.length, tagged.length)}）
          </span>
        )}
      </summary>
      {stale && <p className="pm-note">连接中断，以下记录可能已过时。</p>}
      {rows.length ? (
        <>
          <p className="pm-meta">
            每场汇总核验轮数和最后结果。「已尝试」不代表订单已发送或成交，请核对本站提交记录和
            Polymarket 持仓。
          </p>
          {(!!tagged.length || onlyMisses) && (
            <div className="pm-flex">
              <p className="pm-meta">
                漏单率仅统计已标记、有信号且核验结束的场次。
              </p>
              <button
                className="pm-text"
                type="button"
                aria-pressed={onlyMisses}
                onClick={() => setOnlyMisses(!onlyMisses)}
              >
                {onlyMisses ? "查看全部场次" : "仅看技术漏单"}
              </button>
            </div>
          )}
          {onlyMisses && !misses.length && (
            <p className="pm-meta">近期没有标记为技术漏单的场次。</p>
          )}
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
});

export function BackgroundPanel({
  state,
  failed,
  stop,
  refresh,
}: {
  state?: LocalState;
  failed: boolean;
  stop: () => Promise<void>;
  refresh?: () => Promise<void>;
}) {
  const vps = onVps();
  const [busy, setBusy] = useState(false);
  const [switching, setSwitching] = useState<
    "pause" | "resume" | "review" | null
  >(null);
  const [confirmation, setConfirmation] = useState("");
  const [adjusting, setAdjusting] = useState("");
  const [entry, setEntry] = useState(entryDraft);
  const [gtd, setGtd] = useState(false);
  const [hybrid, setHybrid] = useState(false);
  const [preOpen, setPreOpen] = useState<
    import("@shared/live-order").PreOpenPlan | undefined
  >(undefined);
  const [earlyCompare, setEarlyCompare] = useState(false);
  const [switchError, setSwitchError] = useState("");
  const [error, setError] = useState("");
  const hot = isRunning(state) || !!state?.waiting,
    p = state?.plan;
  const canStop =
    hot ||
    failed ||
    state?.phase === "preparing" ||
    state?.phase === "prepared";
  const paused = state?.phase === "running" && state.paused;
  const canChange =
    !failed &&
    state?.phase === "running" &&
    state.waiting !== "authorization" &&
    !!state.session &&
    !!p &&
    (!paused || !!state.pausedAt);
  const pauseKey =
    canChange && paused ? state.session + "/" + state.pausedAt : "";
  const confirming = !!pauseKey && confirmation === pauseKey;
  const hold = pauseKey ? state?.planHold : undefined;
  const review = hold?.review;
  // A conflict can race the status poll. Once the dashboard shows the
  // live reason, do not leave its old copy behind after settlement.
  useEffect(() => {
    if (hold?.message && switchError === hold.message) setSwitchError("");
  }, [hold?.message, switchError]);
  const changingDisabled = busy || !!switching || !!(paused && state?.pending);
  const supportsGtd = vps && state?.supportsGtd === true;
  const supportsHybrid = supportsGtd && state?.supportsHybrid === true;
  const supportsPreOpen = supportsHybrid && state?.supportsPreOpen === true;
  const canAdjust = supportsGtd && state?.supportsReconfigure === true;
  const cancelOnly =
    !failed &&
    vps &&
    state?.supportsReconfigure &&
    state.phase === "prepared" &&
    !!state.session;
  const editing = canAdjust && !!pauseKey && adjusting === pauseKey;
  const fixedShares = p?.shareSteps !== undefined;
  const steps = p?.shareSteps ?? p?.stakes;
  const formatStep = (n: number) =>
    fixedShares ? num(n / 100) + " 份" : money(n);
  const preOpenChanged = !samePreOpen(preOpen, p?.preOpen);
  const modeChanged =
    vps && (gtd !== !!p?.gtd || hybrid !== !!p?.hybrid || preOpenChanged);
  const { late, error: entryError } = readEntry(
    entry,
    p?.limit ?? 0,
    gtd,
    hybrid,
    preOpen,
  );
  const shareIssue =
    fixedShares && (!gtd || state?.supportsFixedShares !== true);
  const blocked =
    !!entryError ||
    (gtd && !supportsGtd) ||
    (hybrid && (!supportsHybrid || fixedShares)) ||
    (!!preOpen?.enabled && (!supportsPreOpen || fixedShares)) ||
    shareIssue;
  const edited = late?.min !== p?.late?.min || late?.until !== p?.late?.until;
  const editedOptions =
    edited || modeChanged || (vps && earlyCompare !== !!p?.earlyCompare);
  async function perform(
    action: NonNullable<typeof switching>,
    label: string,
    run: () => Promise<void>,
  ) {
    setSwitchError("");
    setSwitching(action);
    try {
      await run();
    } catch (cause) {
      const detail =
        cause instanceof Error && /[\u4e00-\u9fff]/.test(cause.message)
          ? cause.message
          : "请核对后台最新状态及订单记录。";
      setSwitchError(
        cause instanceof BackgroundConflict
          ? detail
          : label + "结果未确认。" + detail,
      );
    } finally {
      try {
        await refresh?.();
      } catch {
        setSwitchError("未能刷新状态，请重新登录并核对任务状态。");
      }
      setSwitching(null);
    }
  }
  async function reviewOrder(matched: boolean) {
    if (
      !state?.session ||
      !state.pausedAt ||
      !pauseKey ||
      confirming ||
      changingDisabled ||
      !review ||
      (review.filled && !matched)
    )
      return;
    const { session, pausedAt } = state;
    await perform("review", "订单核对", async () => {
      const reply = await localCommand({
        op: "reviewPaused",
        session,
        pausedAt,
        confirmed: true,
        revision: review.revision,
        t: review.t,
        matched,
      });
      if (
        reply.phase !== "running" ||
        !reply.paused ||
        reply.session !== session ||
        reply.pausedAt !== pausedAt ||
        reply.planHold?.review?.revision === review.revision
      )
        throw Error("unconfirmed");
    });
  }
  async function change(revised?: LocalPlan) {
    if (!state?.session || !canChange || changingDisabled) return;
    if (revised && (!editing || confirming)) return;
    if (paused && !confirming && !revised) {
      setSwitchError("");
      setEntry(entryDraft(p?.late));
      setGtd(vps && p?.gtd === true);
      setHybrid(vps && p?.hybrid === true);
      setPreOpen(vps && p?.preOpen ? { ...p.preOpen } : undefined);
      setEarlyCompare(vps && p?.earlyCompare === true);
      setConfirmation(pauseKey);
      return;
    }
    if (paused && !revised && (blocked || (hold && editedOptions))) return;
    const expected: LocalPlan = revised ?? {
      ...p,
      gtd: (vps ? gtd : p.gtd) || undefined,
      hybrid: (vps ? hybrid : p.hybrid) || undefined,
      preOpen: vps ? preOpen : p.preOpen,
      earlyCompare: (vps ? earlyCompare : p.earlyCompare) || undefined,
      late,
    };
    const reconfigure = revised && !samePlan(revised, p);
    if (reconfigure && hold) return;
    const { session } = state;
    setConfirmation("");
    await perform(
      paused ? "resume" : "pause",
      reconfigure ? "应用新方案" : paused ? "继续执行" : "暂停",
      async () => {
        const reply = await localCommand(
          reconfigure
            ? {
                op: "reconfigure",
                session,
                pausedAt: state.pausedAt!,
                confirmed: true,
                plan: expected,
              }
            : paused
              ? {
                  op: "resume",
                  confirmed: true,
                  session,
                  pausedAt: state.pausedAt!,
                  ...(p.shareSteps ? { shareSteps: p.shareSteps } : {}),
                  // An unchanged editor submission must not copy options
                  // from a separate, possibly cancelled, resume form.
                  ...(!revised && edited ? { late: late ?? null } : {}),
                  ...(!revised && vps && gtd !== !!p.gtd ? { gtd } : {}),
                  ...(!revised && vps && hybrid !== !!p.hybrid
                    ? { hybrid }
                    : {}),
                  // Echo the approved pre-open rules even for a plain resume.
                  // Older tabs cannot acknowledge a strategy they do not show.
                  ...(vps && (p.preOpen || expected.preOpen)
                    ? { preOpen: expected.preOpen ?? null }
                    : {}),
                  ...(!revised && vps && earlyCompare !== !!p?.earlyCompare
                    ? { earlyCompare }
                    : {}),
                }
              : { op: "pause", session },
        );
        if (
          reply.phase !== "running" ||
          !!reply.paused !== !paused ||
          reply.session !== session ||
          (paused && (!reply.plan || !samePlan(reply.plan, expected)))
        )
          throw Error("unconfirmed");
        setAdjusting("");
      },
    );
  }
  async function halt() {
    if (busy) return;
    setBusy(true);
    setAdjusting("");
    setConfirmation("");
    setSwitchError("");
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
    <section
      className={
        "surface pm-bg" + (hot ? " active" : "") + (paused ? " paused" : "")
      }
    >
      <div className="pm-flex">
        <h2>
          <Monitor />
          {vps ? "VPS 自动执行" : "本机后台 · 持续运行"}
        </h2>
        <div className="pm-run-actions">
          {canChange && !confirming && (!editing || hold) && (
            <button
              type="button"
              className="pm-button alt"
              onClick={() => change()}
              disabled={changingDisabled}
            >
              {switching === "pause"
                ? "正在暂停"
                : switching === "resume"
                  ? "正在核验"
                  : paused && state?.pending
                    ? "等待核验"
                    : hold
                      ? "按原方案继续"
                      : paused
                        ? "继续执行"
                        : canAdjust
                          ? "暂停新单 · 保留授权"
                          : "暂停新单"}
            </button>
          )}
          {canAdjust && pauseKey && !editing && !confirming && (
            <button
              type="button"
              className="pm-button alt"
              disabled={changingDisabled}
              onClick={() => {
                setSwitchError("");
                setAdjusting(pauseKey);
              }}
            >
              调整方案
            </button>
          )}
          {canStop && (
            <button className="pm-stop" onClick={halt} disabled={busy}>
              <CircleStop />
              {busy
                ? "正在停止"
                : cancelOnly
                  ? "取消准备"
                  : hot || failed
                    ? "停止后台"
                    : "取消准备"}
            </button>
          )}
        </div>
      </div>
      {cancelOnly && (
        <p className="pm-meta">
          请在发起授权的原页面确认启动。若页面已关闭或刷新，请点「取消准备」后重新授权。
          {state?.waiting === "authorization" &&
            "取消准备会保留原任务与已用额度。"}
        </p>
      )}
      {hold && (
        <div className="pm-step-state waiting pm-continue pm-adjust">
          <strong>
            {hold.reason === "settlement"
              ? "等待官方结算"
              : "调整方案前需核对原订单"}
            {hold.t && !review && " · " + dateTime(hold.t) + " UTC+8"}
          </strong>
          <p role="status">{hold.message}</p>
          {review && !confirming && (
            <PausedOrderReview
              key={[
                pauseKey,
                review.revision,
                review.t,
                review.side,
                review.filled,
              ].join("/")}
              order={review}
              wallet={state?.walletLabel}
              disabled={changingDisabled}
              submit={reviewOrder}
            />
          )}
          {switching === "review" && <p role="status">正在更新成交记录…</p>}
        </div>
      )}
      {editing && state && p && (
        <div hidden={confirming}>
          <PausedPlan
            key={pauseKey}
            state={state}
            original={p}
            disabled={changingDisabled}
            cancel={() => {
              if (!switching) {
                setSwitchError("");
                setAdjusting("");
              }
            }}
            submit={change}
          />
        </div>
      )}
      {canAdjust && canChange && !hold && !editing && !confirming && (
        <p className="pm-meta">
          {paused
            ? "当前已暂停。可直接继续，或调整信号、八档和最高买价。授权有效时无需重新填写 API 密钥。"
            : "临时关闭请选「暂停新单」，可保留授权再继续或调整方案。「停止后台」会结束会话，重开需要重新授权。"}
        </p>
      )}
      {confirming && state && p && (
        <div
          className="pm-step-state waiting pm-continue"
          role="group"
          aria-label="确认继续实盘"
        >
          <strong>确认继续使用 {state.walletLabel} 的实盘任务？</strong>
          {editing && <p>将按原方案继续，不应用本次调整。取消可返回草稿。</p>}
          {hold && (
            <p>
              {editedOptions
                ? "核对期间无法应用改动，请取消后重新选择原方案。"
                : "继续执行不会确认成交。回执不明时，档位暂按已成交计算。"}
            </p>
          )}
          <p>
            {p.source === "auto" ? "自动选择" : reviewLabel[p.source]} ·{" "}
            {labels[p.mode]} · 最高买价 {p.limit / 100}¢ · 每日上限{" "}
            {money(p.daily)}。将沿用已确认的
            {fixedShares ? "八档固定份额" : "八档本金"}
            和已用额度，核验通过后从下一场开始，不补发暂停期间的订单。
          </p>
          {p.shareSteps && (
            <p>
              第 1 至 8 笔（份） {p.shareSteps.map((n) => n / 100).join(" / ")}
            </p>
          )}
          {shareIssue && (
            <p role="alert" className="pm-field-error">
              请确认 VPS 后台支持固定份额限价挂单。
            </p>
          )}
          <EntryWindow
            draft={entry}
            onChange={setEntry}
            limit={p.limit}
            disabled={busy || !!switching || !!hold || editing}
            gtd={gtd}
            hybrid={hybrid}
            evGate={p.evGate}
            preOpen={preOpen}
            fixedShares={fixedShares}
            supportsGtd={supportsGtd}
            supportsHybrid={supportsHybrid}
            supportsPreOpen={supportsPreOpen}
            onGtdChange={vps ? setGtd : undefined}
            onHybridChange={vps ? setHybrid : undefined}
            onPreOpenChange={vps ? setPreOpen : undefined}
          />
          {vps && (
            <EarlyOption
              checked={earlyCompare}
              disabled={busy || !!switching || !!hold || editing}
              onChange={setEarlyCompare}
            />
          )}
          {(edited || modeChanged) && !blocked && (
            <p role="status">
              {modeChanged
                ? preOpen?.enabled
                  ? "确认后启用盘前实盘，盘前未预留时按常规回落策略核验。"
                  : hybrid
                    ? "确认后改用智能混合路由（FOK + 短时 GTD Maker）。"
                    : gtd
                      ? "确认后改用限价挂单。"
                      : "确认后改用原有模式。"
                : "确认后更改下单时段。"}
              {entrySummary(late, p.limit, gtd, hybrid, p.evGate, preOpen)}。
            </p>
          )}
          <div className="pm-run-actions">
            <button
              type="button"
              className="pm-text"
              onClick={() => setConfirmation("")}
            >
              取消
            </button>
            <button
              type="button"
              className="pm-button"
              disabled={
                changingDisabled || blocked || (!!hold && editedOptions)
              }
              onClick={() => change()}
            >
              {preOpen?.enabled
                ? "确认盘前策略并继续实盘"
                : hybrid
                  ? "确认混合路由并继续实盘"
                  : gtd
                    ? "确认限价挂单并继续实盘"
                    : "确认继续实盘"}
            </button>
          </div>
        </div>
      )}
      <p className="pm-bg-info" role="status">
        <strong>
          <Radio />
          {failed
            ? "无法连接"
            : state?.waiting === "authorization"
              ? "等待重新授权"
              : paused
                ? "已暂停新单"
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
      {state?.reservationWarning && (
        <p className="pm-alert" role="alert">
          {failed && "上次读取 · "}
          {state.reservationWarning}
        </p>
      )}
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
      {vps && p?.preOpen?.enabled && state?.preOpenFeed && (
        <p className="pm-meta" role="status">
          盘前秒线 · Coinbase{" "}
          {state.preOpenFeed.coinbaseConnected ? "在线" : "重连中"} · Binance
          校验 {state.preOpenFeed.binanceConnected ? "在线" : "重连中"} ·
          毫秒对时{" "}
          {state.preOpenFeed.synced
            ? `已同步 (${state.preOpenFeed.driftMs ?? 0}ms)`
            : `未同步（${state.preOpenFeed.driftMs ?? "—"}ms，跳过盘前评估）`}
        </p>
      )}
      {error && (
        <p className="pm-field-error" role="alert">
          {error}
        </p>
      )}
      {switchError && (
        <p className="pm-field-error" role="alert">
          {switchError}
        </p>
      )}
      {state && p && (
        <div className="pm-bg-grid">
          {hot && (
            <div>
              <small>后台账户 · Deposit Wallet</small>
              <b>{state.walletLabel || "等待核对"}</b>
            </div>
          )}
          {hot && (
            <div>
              <small>可用余额快照{failed && " · 已过时"}</small>
              <b>
                {state.balance === undefined || !state.balanceAt
                  ? "等待核验"
                  : "$" + num(state.balance)}
              </b>
              {!!state.balanceAt && (
                <small>{dateTime(state.balanceAt)} · UTC+8</small>
              )}
            </div>
          )}
          <div>
            <small>
              已确认策略{!hot && state.walletLabel && " · " + state.walletLabel}
            </small>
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
              {state.step && steps
                ? "第 " +
                  state.step +
                  " 笔 · " +
                  formatStep(steps[state.step - 1])
                : "等待核对"}
            </b>
            {fixedShares && <small>固定份额</small>}
          </div>
          <div>
            <small>
              {p.preOpen?.enabled
                ? p.preOpen.preset === "route1a"
                  ? "盘前纯 FOK · Route-1a"
                  : "盘前混合 · Route-3b"
                : p.hybrid
                  ? "智能混合路由 · FOK/GTD"
                  : p.gtd
                    ? "限价挂单 · GTD"
                    : p.late
                      ? "延长时段 · 沿用原开局"
                      : supportsGtd
                        ? "原有模式 · FOK"
                        : "下单时段"}
            </small>
            <b>
              {entrySummary(
                p.late,
                p.limit,
                p.gtd,
                p.hybrid,
                p.evGate,
                p.preOpen,
              )}
            </b>
            {p.gtd && <small>无最低触发价 · 允许部分成交</small>}
            {p.hybrid && <small>FOK 优先 · 连错两次起不回退挂单</small>}
          </div>
          {vps && (
            <div>
              <small>极速开局模拟</small>
              <b>{p.earlyCompare ? "已开启 · 只读" : "关闭"}</b>
              <small>模拟信号不参与实盘</small>
            </div>
          )}
          {hot && state.resumeAt && (
            <div>
              <small>{paused ? "额度重置时间" : "恢复时间"} · UTC+8</small>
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
      {!failed && hot && state && (state.stream || state.warmAt) && (
        <p className="pm-meta">
          {state.stream && (
            <>
              {state.stream.t ? clock(state.stream.t) + " 场盘口" : "盘口"} ·{" "}
              {state.stream.connected && state.stream.fresh
                ? "WebSocket 实时 + HTTP 核验"
                : "HTTP 核验 · 等待实时盘口"}
              {!!state.stream.at &&
                " · 最近推送 " + clock(state.stream.at, true)}
            </>
          )}
          {!!state.warmAt &&
            (state.stream ? " · " : "") + "最近预热 " + dateTime(state.warmAt)}
          {" · UTC+8"}
        </p>
      )}
      {vps && state?.resting && (
        <RestingOrder order={state.resting} stale={failed} />
      )}
      {vps && !p?.gtd && !failed && hot && state?.pricePollMs && (
        <p className="pm-meta">盘口复查目标间隔 · {state.pricePollMs} ms</p>
      )}
      {vps && !failed && hot && state?.userStream && (
        <p className="pm-meta">
          账户回执 ·{" "}
          {
            {
              connecting: "正在订阅",
              connected: "已订阅",
              retrying: "等待重连",
              unavailable: "订阅不可用",
            }[state.userStream.status]
          }{" "}
          · 保留 HTTP 定时对账
          {state.userStream.checkedAt &&
            " · 最近触发核验 " +
              dateTime(state.userStream.checkedAt) +
              " UTC+8"}
        </p>
      )}
      {state?.reconciliation && (
        <p className="pm-meta">
          订单对账{failed ? "（上次读取）" : ""} · {state.reconciliation}
        </p>
      )}
      {state?.health && <SystemHealth items={state.health} stale={failed} />}
      {vps && state?.boundary && (
        <BoundaryPanel data={state.boundary} stale={failed} />
      )}
      {vps && state?.openings && (
        <EarlyComparison
          rows={state.openings}
          enabled={hot && !!p?.earlyCompare}
          stale={failed}
        />
      )}
      {state?.openings && (
        <OpeningHistory rows={state.openings} stale={failed} vps={vps} />
      )}
      {state && <ExecutionStatistics stale={failed} />}
      {steps && (
        <details>
          <summary>
            查看已确认的{fixedShares ? "八档固定份额" : "八笔本金"}
          </summary>
          <div className="pm-ladder pm-confirm-stakes">
            {steps.map((n, i) => (
              <span key={i}>
                第 {i + 1} 笔 <b>{formatStep(n)}</b>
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
            : canAdjust && hot
              ? p?.gtd || p?.hybrid
                ? "暂停或停止会请求撤销余单，撤单确认前仍可能成交。"
                : "已提交的订单仍可能成交。"
              : fixedShares && hot
                ? "固定份额使用限价挂单。更改份数或切换至固定本金须先停止，再重新授权。暂停或停止会请求撤销余单，撤单确认前仍可能成交。"
                : supportsGtd && hot
                  ? (paused
                      ? "暂停期间保留当前会话。点击「继续执行」可调整下单模式。"
                      : "点「暂停新单 → 继续执行」可调整下单模式。工作台的改动不会更改本次任务。") +
                    (p?.gtd
                      ? "暂停或停止会请求撤销余单，撤单确认前仍可能成交。"
                      : "已提交的订单仍可能成交。")
                  : paused
                    ? "暂停期间保留当前会话，已提交的订单仍可能成交。点「继续执行」可调整延长时段，会话有效时无需重新授权。"
                    : hot
                      ? "可关闭浏览器。点「暂停新单 → 继续执行」可调整延长时段。暂停会保留会话，已提交的订单仍可能成交。工作台的改动不会更改本次任务。"
                      : "在「执行设置 → 自动执行」核对并启动，关闭浏览器后仍可运行。"}
        {vps ? (
          <>
            {hot &&
              state?.waiting !== "authorization" &&
              "确认继续时也可开关极速开局模拟。"}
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
        {hot && "停止后台会清除执行会话，平台授权需单独撤销。"}
      </p>
    </section>
  );
}

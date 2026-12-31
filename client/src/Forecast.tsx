import { useState } from "react";
import { Link } from "wouter";
import {
  Activity,
  ChevronRight,
  Timer,
  RadioTower,
  ScanLine,
  ShieldCheck,
  ShieldAlert,
  Sparkles,
  Hourglass,
  ChartNoAxesCombined,
} from "lucide-react";
import type { Mode, Round, Signal } from "@shared/pulse";
import { slot } from "@shared/pulse";
import { previewSeconds } from "@shared/preview";
import { venueLabel, reviewLabel, type Venue } from "@shared/api";
import {
  type Board,
  type Modal,
  ModeSelect,
  Side,
  num,
  pct,
  clock,
  range,
  timer,
  aiLabel,
  title,
  color,
} from "./ui";
import type { Summary } from "@shared/metrics";

function Gauge({
  round,
  side,
  waiting,
}: {
  round: Round | null;
  side: Signal;
  waiting: string;
}) {
  const R = 97,
    Y = 112,
    X = 131;
  const xy = (n: number, r: number) => [
    X - r * Math.cos(n * Math.PI),
    Y - r * Math.sin(n * Math.PI),
  ];
  const [cx, cy] = xy(
    0.5 + 0.48 * Math.min(1, Math.max(-1, (round?.z ?? 0) / 0.8)),
    R
  );
  return (
    <div className="gauge">
      <svg viewBox="0 0 262 134" aria-hidden="true">
        <defs>
          <linearGradient id="signal" x1="0" y1="0" x2="1" y2="0">
            <stop stopColor="#fe627a" />
            <stop offset=".29" stopColor="#ff976a" />
            <stop offset=".48" stopColor="#ecc369" />
            <stop offset=".54" stopColor="#ecc369" />
            <stop offset=".72" stopColor="#79d8b0" />
            <stop offset="1" stopColor="#1bddac" />
          </linearGradient>
        </defs>
        <path
          d="M34 112 A97 97 0 0 1 228 112"
          fill="none"
          stroke="url(#signal)"
          strokeWidth="12"
          pathLength="100"
          strokeDasharray="1.65 .85"
          opacity={round ? 1 : 0.24}
        />
        {Array.from({ length: 31 }, (_, i) => {
          const [x1, y1] = xy(i / 30, 84),
            [x2, y2] = xy(i / 30, i % 5 ? 80 : 76);
          return (
            <line
              key={i}
              x1={x1}
              x2={x2}
              y1={y1}
              y2={y2}
              stroke="#8591a6"
              strokeOpacity={i % 5 ? 0.4 : 0.8}
            />
          );
        })}
        {round && (
          <>
            <circle cx={cx} cy={cy} r="9" fill="#10151e" />
            <circle cx={cx} cy={cy} r="6.2" fill="white" />
          </>
        )}
        <text x="32" y="131" fill="var(--red)" textAnchor="middle">
          看跌
        </text>
        <text x="230" y="131" fill="var(--up)" textAnchor="middle">
          看涨
        </text>
      </svg>
      <div className="gauge-center">
        <strong className={round ? (side ? color(side) : "amber") : "muted"}>
          {round ? title(side) : waiting}
        </strong>
        <small className="mono">Z {round ? num(round.z, 3) : "—"}</small>
      </div>
    </div>
  );
}
export type MainProps = {
  mode: Mode;
  setMode: (m: Mode) => void;
  board: Board | undefined;
  now: number;
  openModal: (v: Modal) => void;
  offline: boolean;
  venue?: Venue;
};
export type LiveProps = Omit<MainProps, "board"> & {
  board:
    | (Pick<Board, "current" | "canReview" | "configured" | "review"> &
        Partial<Pick<Board, "run" | "aiRun">>)
    | undefined;
};
export function Forecast({
  mode,
  setMode,
  board: b,
  now,
  openModal,
  offline,
  venue,
  autoReview,
  reviewPending,
  nextSide,
}: LiveProps & {
  autoReview: boolean;
  reviewPending: boolean;
  nextSide?: Signal;
}) {
  const t = slot(now),
    elapsed = now - t;
  const r = !offline && b?.current?.t === t ? b.current : null;
  const p = r?.picks[mode];
  const ai = r?.ai;
  const used = b?.review?.t === t ? b.review.venue : null;
  const isV2 = r?.version === "2.0.0";
  const value = isV2
    ? (r?.prob ?? r?.score)
    : mode === "base"
      ? Math.abs(r?.z ?? 0)
      : r?.score;
  const danger = venue
    ? (p?.prior ?? 0) >= 2
    : Math.max(b?.run ?? 0, p?.prior ?? 0, b?.aiRun ?? 0) >= 2;
  const aiText = !b
    ? "同步中"
    : reviewPending
      ? "复核中"
      : ai
        ? aiLabel[ai.status]
        : used
          ? used === (venue ?? "coinbase")
            ? "已提交"
            : `${reviewLabel[used]} 已用`
          : !b.configured
            ? "连接模型"
            : offline
              ? "行情暂停"
              : !p?.side
                ? "无候选"
                : r?.source !== "live" || elapsed >= 55
                  ? "已过复核期"
                  : autoReview
                    ? "自动复核"
                    : "发起复核";
  return (
    <section className="surface prediction">
      <div className="sectionHead">
        <h2>
          <RadioTower />
          {venue ? (
            <>
              本场参考{" "}
              <span className="tag referenceTag">{venueLabel[venue]}</span>
            </>
          ) : r?.source === "backfill" ? (
            "本场补录"
          ) : (
            "本场预测"
          )}
        </h2>
        <ModeSelect mode={mode} setMode={setMode} />
      </div>
      <div className="timebar">
        <span className="mono">{range(t)}</span>
        <span className="timeleft">
          <Timer size={15} />
          剩余 <b className="mono">{timer(300 - elapsed)}</b>
        </span>
      </div>
      <div className="progress">
        <i style={{ width: `${(100 * (300 - elapsed)) / 300}%` }} />
      </div>
      {300 - elapsed <= previewSeconds && (
        <div className="nextPreview" role="status" aria-atomic="true">
          <div>
            <strong>下一场预参考</strong>
            <span className="mono">{clock(t + 300)} 开局</span>
            <small>分钟线未收盘，方向可能变化</small>
          </div>
          {nextSide == null || !r ? (
            <span className="quiet">数据不足</span>
          ) : (
            <Side value={nextSide} />
          )}
        </div>
      )}
      <div className="signalarea">
        <Gauge
          round={r}
          side={p?.side ?? 0}
          waiting={offline ? "暂停" : !b || elapsed < 15 ? "同步中" : "待数据"}
        />
        <button
          className="threshold"
          disabled={!r}
          onClick={() => r && openModal(r)}
        >
          {isV2 ? "模型概率" : mode === "base" ? "绝对 Z" : "筛选分"}{" "}
          <b>{r ? (isV2 ? pct(value ?? 0, 1) : num(value, 3)) : "—"}</b>
          <i />
          门槛 <b>{isV2 ? pct(p?.need ?? 0, 1) : num(p?.need, 3)}</b>
          <ChevronRight size={14} />
        </button>
      </div>
      <div className="decisions">
        <button
          className="line"
          disabled={!r}
          onClick={() => r && openModal(r)}
        >
          <span>
            <Activity />
            {!r || isV2
              ? r?.source === "backfill"
                ? "V2.0 补录开局"
                : "V2.0 开局"
              : r?.source === "backfill"
                ? "V3.2 补录开局"
                : "V3.2 开局"}
          </span>
          <Side value={p?.side} />
        </button>
        <button
          className="line"
          disabled={!r}
          onClick={() => r && openModal(r)}
        >
          <span>
            <ScanLine />第 60 秒复核
          </span>
          {r?.review ? (
            <Side value={r.review.side} />
          ) : (
            <span className="quiet">
              <Hourglass size={13} />
              {elapsed < 60 ? `${60 - elapsed} 秒后` : "等待数据"}
            </span>
          )}
        </button>
        <button className="line" onClick={() => openModal("ai")}>
          <span>
            <Sparkles className="purple" />
            Gemini Decision 2
          </span>
          <span className={ai?.status === "support" ? "up" : "quiet"}>
            {aiText}
            <ChevronRight size={14} />
          </span>
        </button>
      </div>
      {ai && p?.side !== 0 && (
        <div className="consensus">
          双模型判断 <Side value={ai.status === "support" ? p?.side : 0} />
        </div>
      )}
      <button
        className={"mobileRisk " + (danger ? "risk" : "")}
        onClick={() => openModal("about")}
      >
        {danger ? <ShieldAlert /> : <ShieldCheck />}{" "}
        {danger ? "连错警戒" : "当前连错"} ·{" "}
        {venue ? venueLabel[venue] : `官方 ${b?.run ?? "—"} 次 /`} 开局前{" "}
        {p?.prior ?? "—"} 次 <ChevronRight />
      </button>
    </section>
  );
}
export function Sequence({ s }: { s: Summary }) {
  return (
    <div
      className="sequence"
      aria-label={`最近 ${s.sequence.length} 次，按时间顺序，${s.sequence.map(v => (v ? "对" : "错")).join("、")}`}
    >
      {s.sequence.map((v, i) => (
        <i
          className={v ? "win" : "loss"}
          key={i}
          title={`${i + 1} · ${v ? "命中" : "错误"}`}
        />
      ))}
    </div>
  );
}
export function Risk({
  board: b,
  mode,
  openModal,
}: Pick<MainProps, "board" | "mode" | "openModal">) {
  const [ai, useAi] = useState(false);
  const s = ai ? b?.ai : b?.original;
  const run = ai ? b?.aiRun : b?.run;
  const prior = b?.current?.picks[mode].prior;
  const danger = (run ?? 0) >= 2 || (!ai && (prior ?? 0) >= 2);
  return (
    <section className="surface riskBox">
      <div className="sectionHead">
        <h2>
          {danger ? <ShieldAlert className="down" /> : <ShieldCheck />}连错监测
        </h2>
        <button
          className={"state " + (danger ? "warning" : "")}
          onClick={() => openModal("about")}
        >
          {danger
            ? "连错警戒"
            : !b
              ? "同步中"
              : ai && !s?.n
                ? "暂无样本"
                : "未触发警戒"}
        </button>
      </div>
      <div className="riskSelect">
        <button onClick={() => useAi(false)} className={!ai ? "sel" : ""}>
          原始信号
        </button>
        <button onClick={() => useAi(true)} className={ai ? "sel" : ""}>
          AI 筛选
        </button>
        <span>官方终局</span>
      </div>
      {danger && (
        <div className="dangerText">
          {(run ?? 0) >= 2 ? `官方已连续错 ${run} 次。` : ""}
          {!ai && (prior ?? 0) >= 2
            ? `开局前已连错 ${prior} 次。`
            : ""}
          请勿追损。
        </div>
      )}
      {ai && !s?.n ? (
        <div className="quietbox">
          {b?.configured
            ? "暂无 AI 通过且已结算的提示。"
            : "AI 未接入，暂无筛选记录。"}
          <button onClick={() => openModal("ai")}>
            查看接口说明 <ChevronRight />
          </button>
        </div>
      ) : (
        <>
          <div className="countrow">
            <div>
              <span>当前连错</span>
              <b className={"mono " + ((run ?? 0) >= 2 ? "down" : "")}>
                {run ?? "—"}
                <small> 次</small>
              </b>
            </div>
            <div>
              <span>7 天最大连错</span>
              <b className="mono">
                {s?.maximum ?? "—"}
                <small> 次</small>
              </b>
            </div>
            <div>
              <span>7 天 ≥3 连错</span>
              <b className="mono">
                {s?.triples ?? "—"}
                <small> 段</small>
              </b>
            </div>
          </div>
          {s && (
            <>
              <div className="seqtitle">
                近 {s.sequence.length} 次结果{" "}
                <span>
                  <i />
                  命中
                  <i />
                  错误
                </span>
              </div>
              <Sequence s={s} />
            </>
          )}
          <div className="weekstats">
            <span>
              7 天命中率<b>{s ? pct(s.hit, s.n) : "—"}</b>
            </span>
            <span>
              二错后第三错<b>{s ? pct(s.afterTwo, s.eligible) : "—"}</b>
            </span>
          </div>
        </>
      )}
      <Link className="statslink" href="/stats">
        <ChartNoAxesCombined /> 查看风险统计 <ChevronRight />
      </Link>
    </section>
  );
}

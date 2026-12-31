import { onVps, vpsStop } from "../lib/vps";
import { useBackground, isRunning } from "../lib/localBackground";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import {
  CloudDownload,
  LogOut,
  Wallet,
  Activity,
  Bell,
  BookOpen,
  ChartCandlestick,
  ChevronRight,
  CircleHelp,
  CircleCheck,
  History,
  Info,
  RefreshCw,
  Settings2,
  Settings,
  ShieldCheck,
  Sparkles,
  TriangleAlert,
  Radio,
  WifiOff,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { market } from "@/lib/market";
import { useReview } from "@/lib/useReview";
import {
  freshQuote,
  isVenue,
  marketPair,
  venueLabel,
  reviewLabel,
  type Venue,
  type Source,
} from "@shared/api";
import {
  preferredReference,
  usableReference,
  type Pin,
} from "@shared/selection";
import "./sources.css";
import {
  defaultMode,
  labels,
  modes,
  slot,
  type Mode,
  type Round,
  seconds,
} from "@shared/pulse";
import { previewNext, refreshingPreview } from "@shared/preview";
import { Market } from "@/Market";
import { GeminiSetup } from "@/GeminiSetup";
import { Forecast, Risk, type MainProps, type LiveProps } from "@/Forecast";
import { Recent, About, Detail, HistoryView, StatsView } from "@/Records";
import {
  type Modal,
  type Board,
  aiLabel,
  clock,
  dateTime,
  local,
  Panel,
  Toggle,
  Side,
  pct,
  title,
} from "@/ui";
const Trading = lazy(() => import("@/Trading"));
const nav = [
  { url: "/", text: "实时监测", Icon: ChartCandlestick },
  { url: "/live", text: "实盘", Icon: Wallet },
  { url: "/history", text: "预测记录", Icon: History },
  { url: "/stats", text: "风险统计", Icon: ShieldCheck },
];
const kinds = ["开局信号提示", "双模型共识通过", "连续错误警戒"];
const descriptions = [
  "所选模式出现新的开局方向时",
  "Gemini 通过原始方向时",
  "官方或代理连续错两次及以上时",
];
type Notice = { key: string; at: number; text: string; kind: number };
function notices(b: Board | undefined, mode: Mode, now: number) {
  const out: Notice[] = [];
  const label = labels[mode];
  for (const a of b?.alerts ?? []) {
    if (!a.d) continue;
    const key = mode + a.t;
    out.push({
      key: key + "s",
      at: a.t,
      kind: 0,
      text: `${label}开局 · ${title(a.d)}`,
    });
    if (a.at)
      out.push({
        key: key + "a",
        at: a.at,
        kind: 1,
        text: `${label} · 共识${title(a.d)}`,
      });
    if (a.alarm || a.aiAlarm)
      out.push({
        key: key + "r",
        at: a.t + 300,
        kind: 2,
        text: `${label}${a.aiAlarm ? " AI " : ""}官方连错警戒，请勿追损`,
      });
  }
  if (
    b?.current &&
    b.current.t === slot(now) &&
    b.current.picks[mode].prior >= 2
  ) {
    const prev = b.all[1];
    const prevOutcome = prev?.official?.side ?? prev?.proxy;
    if (
      prev?.picks[mode].side &&
      prevOutcome &&
      prev.picks[mode].side !== prevOutcome
    )
      out.push({
        key: mode + b.current.t + "p",
        at: b.current.t,
        kind: 2,
        text: `${label}已连错 ${b.current.picks[mode].prior} 次`,
      });
  }
  return out.sort((a, b) => b.at - a.at).slice(0, 30);
}
function AI({
  board: b,
  mode,
  now,
  offline,
  venue,
  review,
}: LiveProps & { review: ReturnType<typeof useReview> }) {
  const [connected, setConnected] = useState<boolean>();
  const enabled = connected ?? b?.configured;
  const utils = market.useUtils();
  const { auto, call, candidate } = review;
  const r = b?.current?.t === slot(now) ? b.current : null;
  const marketId = venue ?? "coinbase";
  const sourceName = reviewLabel[marketId];
  const submitted =
    call.variables?.t === slot(now) && call.variables.venue === marketId;
  const used = b?.review?.t === slot(now) ? b.review.venue : null;
  const ai = (submitted ? call.data : null) ?? r?.ai;
  const direction = r?.picks[mode].side;
  const available = enabled && !ai && !!candidate;
  return (
    <div className="details">
      <div className="aiCard">
        <Sparkles className="purple" />
        <div>
          <b>Gemini Decision 2</b>
          <p>
            {enabled == null
              ? "正在读取模型连接"
              : enabled
                ? auto
                  ? "自动复核已开启 · 仅此浏览器"
                  : "密钥已配置 · 手动复核"
                : "支持 Coinbase、Kraken、Bitstamp 和 Gate.io 的开局信号"}
          </p>
        </div>
      </div>
      <GeminiSetup
        onChange={(configured) => {
          setConnected(configured);
          if (configured !== b?.configured) {
            void utils.board.invalidate();
            void utils.reference.invalidate();
          }
        }}
      />
      {enabled && b && (
        <>
          <div className="statline">
            <span>
              {sourceName} 开局 · {labels[mode]}
            </span>
            <Side value={direction} />
          </div>
          {venue && (
            <p>
              仅复核 {sourceName} 的 {marketPair(venue)} 开局，结果不计入
              Coinbase 历史和统计。
            </p>
          )}
          {ai ? (
            <>
              <div className="statline">
                <span>复核结论</span>
                <b>{aiLabel[ai.status]}</b>
              </div>
              <div className="statline">
                <span>筛选后</span>
                <Side value={ai.status === "support" ? direction : 0} />
              </div>
              {ai.confidence != null && (
                <p>分类置信度 {pct(ai.confidence, 1)}，不是预测胜率。</p>
              )}
            </>
          ) : (
            <>
              <p>
                {!b.canReview
                  ? "仅项目管理员可发起复核。"
                  : used
                    ? used === marketId
                      ? "本场已提交，正在同步复核结果。"
                      : `本场已用 ${reviewLabel[used]} 发起复核，切换来源后不能重复提交。`
                    : offline
                      ? "行情暂停，暂不复核。"
                      : !direction
                        ? "当前没有符合门槛的方向。"
                        : !available
                          ? "仅在实时开局的前 55 秒内可以复核。"
                          : "仅向 Google 发送该来源冻结的开局特征，可能按用量收费。"}
              </p>
              <button
                className="primary"
                disabled={!available || call.isPending}
                onClick={() => available && candidate && call.mutate(candidate)}
              >
                {call.isPending
                  ? "复核中…"
                  : used
                    ? "本场已提交"
                    : `复核 ${sourceName} 本场开局`}
              </button>
              {call.isError && submitted && !used && (
                <p className="down">未取得有效结果，保持观望。不会自动重试。</p>
              )}
            </>
          )}
        </>
      )}
      <h3>双模型如何筛选</h3>
      <p>
        所有来源的手动和自动复核每场合计一次。原方向需获得模型支持，支持概率至少
        70%，且高风险分类概率低于 20%。这是未校准的过滤条件，并非真实胜率。
      </p>
      <p>
        方向冲突、风险较高、证据不足或 4
        秒超时都按观望处理，不反向、不代替原判断。AI 只统计实际通过的提示。
      </p>
    </div>
  );
}
export default function Home() {
  const [path] = useLocation();
  const [armedWeb, setArmedWeb] = useState(false);
  const [mode, setMode] = local<Mode>("mode", defaultMode);
  const [modal, showModal] = useState<Modal>(() =>
    new URLSearchParams(window.location.search).get("gemini") === "1"
      ? "ai"
      : null,
  );
  const [detailVenue, setDetailVenue] = useState<Venue>();
  const openModal = (value: Modal, venue?: Venue) => {
    if (value === null && modal === "ai") {
      const url = new URL(window.location.href);
      if (url.searchParams.has("gemini")) {
        url.searchParams.delete("gemini");
        window.history.replaceState(window.history.state, "", url);
      }
    }
    setDetailVenue(venue);
    showModal(value);
  };
  const vps = onVps();
  const selfHost = !!document.querySelector("meta[name=pulse-private]");
  const background = useBackground(selfHost && path !== "/live");
  const [preference, chooseSource] = local<Source>("source", "auto");
  const source =
    isVenue(preference) || preference === "coinbase" ? preference : "auto";
  const [pin, setPin] = useState<Pin | null>(null);
  const [stepLine, setLine] = local("segments", false);
  const [averages, showMA] = local("avg", true);
  const [sub, subscribe] = local<boolean[]>("sub", [true, true, true]);
  const [seen, mark] = local<string[]>("seen", []);
  const mounted = useRef(Date.now());
  const [tick, setTick] = useState(Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setTick(Date.now()), 500);
    return () => window.clearInterval(id);
  }, []);
  // Start refreshing before the final ten seconds, so the preview can use
  // the latest forming minute immediately rather than waiting for a new poll.
  const ticker = market.ticker.useQuery(undefined, {
    refetchInterval: (q) =>
      !q.state.data?.quote ||
      Date.now() - mounted.current < 5000 ||
      (path === "/" && !isVenue(source) && refreshingPreview(q.state.data.now))
        ? 1100
        : 3200,
    retry: 1,
    refetchOnWindowFocus: true,
  });
  const now = ticker.data
    ? Math.floor(
        ticker.data.now + Math.max(0, tick - ticker.dataUpdatedAt) / 1000,
      )
    : Math.floor(tick / 1000);
  const monitoring = path === "/" || path === "/live";
  const warming = monitoring && refreshingPreview(now);
  const board = market.board.useQuery(mode, {
    refetchInterval: (q) =>
      q.state.data?.fetching ||
      Date.now() - mounted.current < 6000 ||
      (warming && !isVenue(source)) ||
      seconds() % 60 < 16
        ? 1750
        : 7500,
    retry: 1,
    refetchOnWindowFocus: true,
  });
  const b = board.data;
  const mainQuote = ticker.data?.quote ?? null;
  const primaryCurrent = b?.current?.t === slot(now) ? b.current : null;
  const primaryOk =
    !!b?.feedOk &&
    freshQuote(mainQuote, now) &&
    now - b.now <= 32 &&
    now - b.lastBar <= 135 &&
    !board.isError;
  // Allow primary collection to finish at rollover. Keep a selected reference
  // for this five-minute slot even if Coinbase recovers part way through it.
  const primaryFailed =
    (!primaryOk || (!primaryCurrent && now % 300 >= 15)) &&
    ((!ticker.isLoading && !board.isLoading) || tick - mounted.current >= 5500);
  const requested =
    monitoring || modal === "ai"
      ? preferredReference(source, pin, now, primaryFailed)
      : undefined;
  const backup = market.reference.useQuery(requested ?? "auto", {
    enabled: !!requested,
    placeholderData: (prev) => (prev?.venue === requested ? prev : undefined),
    refetchInterval: warming ? 1800 : 4100,
    refetchOnWindowFocus: true,
    retry: false,
  });
  const data =
    requested &&
    backup.data &&
    (requested === "auto" || backup.data.venue === requested)
      ? backup.data
      : undefined;
  const refOk = usableReference(data, now) && !backup.isError;
  useEffect(() => {
    if (requested === "auto" && refOk && data?.current)
      setPin({ t: data.current.t, venue: data.venue });
  }, [requested, refOk, data?.venue, data?.current?.t]);
  const venue = isVenue(requested) ? requested : data?.venue;
  const pending = !!requested && !venue;
  const quote = requested ? (data?.quote ?? null) : mainQuote;
  const fresh = freshQuote(quote, now);
  const loading = requested
    ? backup.isLoading && !backup.isError
    : (ticker.isLoading ||
        board.isLoading ||
        (!primaryOk && tick - mounted.current < 9000)) &&
      !ticker.isError &&
      !board.isError;
  const offline = !loading && !(requested ? refOk : primaryOk);
  const r = requested
    ? refOk
      ? (data?.current ?? null)
      : null
    : primaryCurrent;
  const chart = market.chart.useQuery(undefined, {
    enabled: path === "/" && !requested,
    refetchInterval: (q) =>
      warming || now - (q.state.data?.bars.at(-1)?.t ?? 0) > 115 ? 2200 : 12000,
    retry: 1,
  });
  // Use exactly the chart's venue. Never put projected picks in the board,
  // the review request, alerts, or the persisted history.
  const bars = (requested ? data?.bars : chart.data?.bars) ?? [];
  const preview =
    path === "/" &&
    !loading &&
    (requested ? refOk : primaryOk && !chart.isError && !ticker.isError)
      ? previewNext({ now, bars, quote, current: r })
      : null;
  const content: MainProps = {
    mode,
    setMode,
    board: b,
    now,
    openModal,
    offline: !primaryOk,
  };
  // Both manual and automatic reviews follow the same active forecast.
  // Never write the selected reference into the canonical records or alerts.
  const forecast: LiveProps = requested
    ? {
        ...content,
        venue,
        board: data
          ? {
              current: r,
              configured: data.configured ?? b?.configured ?? false,
              canReview: data.canReview ?? b?.canReview ?? false,
              review: data.review?.t === slot(now) ? data.review : b?.review,
            }
          : undefined,
        offline: offline || pending,
        openModal: (value) => openModal(value, venue),
      }
    : content;
  const [manualAI, setManualAI] = useState(false);
  const review = useReview(
    forecast,
    path === "/" || (path === "/live" && manualAI),
  );
  const generated = useMemo(() => notices(b, mode, now), [b, mode, slot(now)]);
  const [inbox, save] = local<Notice[]>("inbox", []);
  const ready = useRef(false);
  useEffect(() => {
    if (!b) return;
    const newest = generated.filter(
      (msg) => sub[msg.kind] && !inbox.some((m) => m.key === msg.key),
    );
    if (newest.length) {
      save([...newest, ...inbox].sort((a, b) => b.at - a.at).slice(0, 60));
      if (ready.current && now - newest[0].at < 70)
        toast(newest[0].text, {
          description: dateTime(newest[0].at) + " 北京时间",
        });
    }
    ready.current = true;
  }, [generated, sub]);
  const unread = inbox.filter((item) => !seen.includes(item.key)).length;
  const modalHead =
    typeof modal === "object"
      ? "场次详情"
      : (
          {
            bell: "通知中心",
            settings: "工作台设置",
            ai: "AI 决策复核",
            about: "判断与统计口径",
          } as const
        )[modal];
  const utils = market.useUtils();
  const refresh = () => {
    if (requested) void backup.refetch();
    void ticker.refetch();
    void board.refetch();
    void utils.chart.invalidate();
  };
  return (
    <>
      <header className="mast">
        <div className="mastinner">
          <Link href="/" className="brand" aria-label="Pulse5 首页">
            <Activity size={34} strokeWidth={2.8} />
            <strong>
              Pulse<span>5</span>
            </strong>
          </Link>
          <nav>
            {nav.map(({ url, text, Icon }) => (
              <Link
                key={url}
                href={url}
                className={path === url ? "active" : ""}
                aria-current={path === url ? "page" : undefined}
              >
                <Icon />
                {text}
              </Link>
            ))}
          </nav>
          <div className="tools">
            <span
              className={
                "connection " + (offline ? "lost" : loading ? "connecting" : "")
              }
            >
              <i />
              {offline
                ? "行情延迟"
                : loading
                  ? "同步中"
                  : venue
                    ? "参考在线"
                    : "行情在线"}
            </span>
            <span className="systemtime mono">
              {clock(now, true)} <small>UTC+8</small>
            </span>
            <i className="divider" />
            <button
              aria-label="通知中心"
              className="icon"
              onClick={() => openModal("bell")}
            >
              <Bell />
              {unread > 0 && <i className="unread" />}
            </button>
            <button
              aria-label="设置"
              className="icon"
              onClick={() => openModal("settings")}
            >
              <Settings />
            </button>
          </div>
        </div>
      </header>
      <main className="workbench">
        {selfHost &&
          path !== "/live" &&
          (isRunning(background.data) || background.isError) && (
            <div className="referenceInfo" role="status">
              <Wallet aria-hidden />
              <span>
                {vps
                  ? background.isError
                    ? "VPS 任务状态未知，请检查连接。" + vpsStop
                    : background.data?.waiting === "authorization"
                      ? "VPS 保留了原任务，请用原账户重新授权。"
                      : "VPS 已保留自动执行任务。关闭页面不会停止，工作台设置不会更改已确认的方案。"
                  : background.isError
                    ? "本机后台状态未知。终端输入 S 回车可停止新订单，输入 O 回车重新登录。"
                    : "本机后台交易正在运行。关闭页面不会停止，当前监测设置不会更改已确认的方案。"}
              </span>
              <Link href="/live">查看和停止</Link>
            </div>
          )}
        {requested && (
          <div className="referenceInfo" role="status">
            <Radio aria-hidden />
            <span>
              {venue ? (
                <>
                  <strong>
                    {venueLabel[venue]} {marketPair(venue)} ·{" "}
                    {source === "auto" ? "自动备用" : "手动参考"}
                  </strong>
                  图表和本场参考均来自该交易所。历史、统计与通知仍使用 Coinbase
                  BTC/USD。
                </>
              ) : backup.isError ? (
                "备用行情暂不可用"
              ) : (
                "正在检查备用行情…"
              )}
            </span>
            <button onClick={() => openModal("settings")}>
              切换来源 <ChevronRight />
            </button>
          </div>
        )}
        {offline && (
          <div className="outage">
            <WifiOff />
            {quote ? `最新成交 ${dateTime(quote.t)}，` : "连接暂不可用，"}
            {requested
              ? "备用数据不完整或延迟，已暂停本场参考。"
              : "数据有延迟，已暂停当前提示。"}
            <button onClick={refresh}>
              <RefreshCw />
              重试
            </button>
          </div>
        )}
        {board.isError && (
          <div className="outage">
            <TriangleAlert />
            历史数据加载失败。<button onClick={refresh}>重新加载</button>
          </div>
        )}
        {b && !b.stored && (
          <div className="outage">
            <TriangleAlert />
            Coinbase 记录暂未写入数据库，历史仅显示已保存数据。
          </div>
        )}
        {!offline && !loading && b && !r && now % 300 >= 20 && (
          <div className="outage">
            <Info />
            尚未收到完整的开局行情，本场暂不提示。
            <button onClick={refresh}>
              <RefreshCw />
              刷新
            </button>
          </div>
        )}
        {armedWeb && path !== "/live" && (
          <div className="outage">
            <Radio />
            自动执行已保留，返回实盘页后核验并继续。
            <Link href="/live">返回实盘</Link>
          </div>
        )}
        {(path === "/live" || armedWeb) && (
          <div hidden={path !== "/live"}>
            <Suspense
              fallback={<div className="surface">正在加载实盘工作台…</div>}
            >
              <Trading
                {...forecast}
                foreground={path === "/live"}
                onArmedChange={setArmedWeb}
                signalUpdatedAt={
                  requested
                    ? backup.dataUpdatedAt
                    : Math.min(board.dataUpdatedAt, ticker.dataUpdatedAt)
                }
                refreshSignal={refresh}
                autoReview={review.auto}
                source={source}
                setSource={(v) => {
                  chooseSource(v);
                  setPin(null);
                }}
                requireAI={manualAI}
                setRequireAI={setManualAI}
                anyModal={modal !== null}
              />
            </Suspense>
          </div>
        )}
        {path === "/live" ? null : path === "/history" ? (
          <HistoryView {...content} />
        ) : path === "/stats" ? (
          <StatsView {...content} />
        ) : (
          <>
            <div className="layout">
              <Market
                venue={venue}
                bars={bars}
                retryChart={
                  !requested && chart.isError
                    ? () => void chart.refetch()
                    : undefined
                }
                now={now}
                quote={fresh ? quote : null}
                open={r?.open ?? null}
                stepLine={stepLine}
                averages={averages}
              />
              <Forecast
                {...forecast}
                nextSide={preview?.picks[mode].side}
                autoReview={review.auto}
                reviewPending={
                  review.call.isPending &&
                  review.call.variables?.t === slot(now) &&
                  review.call.variables.venue === (venue ?? "coinbase")
                }
              />
              <Recent {...content} />
              <Risk {...content} />
            </div>
          </>
        )}
        <footer>
          <span>
            <Info size={15} />
            预测仅供参考。实盘默认关闭，交易可能损失全部投入。
          </span>
          {!selfHost && (
            <a
              href="/deploy"
              target={armedWeb ? "_blank" : undefined}
              rel="noopener"
              className="private-install"
            >
              <CloudDownload size={15} />
              下载本机版
            </a>
          )}
          <button onClick={() => openModal("about")}>
            判断与统计口径 <CircleHelp size={14} />
          </button>
        </footer>
      </main>
      {modal && (
        <Panel heading={modalHead} close={() => openModal(null)}>
          {typeof modal === "object" ? (
            <Detail
              venue={detailVenue}
              r={
                detailVenue
                  ? data?.venue === detailVenue && data.current?.t === modal.t
                    ? data.current
                    : modal
                  : (b?.all.find((q) => q.t === modal.t) ?? modal)
              }
              mode={mode}
            />
          ) : modal === "ai" ? (
            <AI {...forecast} review={review} />
          ) : modal === "about" ? (
            <About mode={mode} />
          ) : modal === "settings" ? (
            <div className="details">
              <h3>实时行情来源</h3>
              <div
                className="switchline full sources"
                role="group"
                aria-label="实时行情来源"
              >
                {(
                  ["auto", "coinbase", "kraken", "bitstamp", "gate"] as const
                ).map((value) => (
                  <button
                    key={value}
                    aria-pressed={source === value}
                    className={source === value ? "chosen" : ""}
                    onClick={() => {
                      chooseSource(value);
                      setPin(null);
                    }}
                  >
                    {value === "auto" ? "自动" : reviewLabel[value]}
                    <small>
                      {value === "auto" ? "USD 优先" : marketPair(value)}
                    </small>
                  </button>
                ))}
              </div>
              <p>
                {source === "auto"
                  ? "优先使用 Coinbase。行情延迟时依次检查 Kraken、Bitstamp 和 Gate.io，选中后保持至本场结束。Gate.io 使用 BTC/USDT，不换算为美元。"
                  : source === "coinbase"
                    ? "只看 Coinbase。数据延迟时暂停，不切换来源。"
                    : `仅用 ${venueLabel[source]} 的 ${marketPair(source)} 生成本场参考，数据延迟时暂停。支持手动和自动 AI 复核，结果不参与历史统计和通知。`}
              </p>
              <h3>开局筛选</h3>
              <div className="switchline full mode-options">
                {modes.map((m) => (
                  <button
                    className={mode === m ? "chosen" : ""}
                    key={m}
                    onClick={() => setMode(m)}
                  >
                    {labels[m]}
                  </button>
                ))}
              </div>
              <p>
                {labels[mode]}
                {mode === defaultMode ? "（默认）" : ""}
                {mode === "strict"
                  ? "的概率和 |Z| 门槛最高。同向连错时加严，两错起暂停一场。"
                  : mode === "normal"
                    ? "按五级门槛平衡筛选强度与频次，两错起暂停一场。"
                    : "常规开局沿用 V2.2 扩展筛选范围，起始概率门槛 60%，两错起暂停一场。"}
              </p>
              <p>
                实盘采用 Bayes45，默认结合现货信号和盘口。FOK 每份扣费后净期望门槛为
                −0.5¢，允许小幅负期望。VPS 可另选 FOK 与短时挂单的混合路由。
              </p>
              <div className="statline">
                均线 MA7 / MA25
                <Toggle
                  label="显示均线"
                  on={averages}
                  click={() => showMA(!averages)}
                />
              </div>
              <div className="statline">
                1 分图显示历场开盘线
                <Toggle
                  label="历场开盘线"
                  on={stepLine}
                  click={() => setLine(!stepLine)}
                />
              </div>
              <div className="statline option">
                <div>
                  <b>自动 AI 复核</b>
                  <p id="auto-review-note">
                    仅保存在此浏览器。在实时监测或勾选复核的逐笔签名页，按当前来源和模式复核前
                    55 秒内的有效信号。自动执行不使用 AI。每场最多一次，Google
                    可能收费。
                  </p>
                  {review.auto && !forecast.board?.configured && (
                    <p className="amber">连接 Gemini 后生效。</p>
                  )}
                </div>
                <Toggle
                  label="自动 AI 复核"
                  on={review.auto}
                  click={review.toggle}
                  describedBy="auto-review-note"
                />
              </div>
              <button className="line" onClick={() => openModal("ai")}>
                <span>
                  <Sparkles className="purple" />
                  Gemini Decision 2
                </span>
                <span>
                  {forecast.board?.configured ? "管理连接" : "连接模型"}
                  <ChevronRight />
                </span>
              </button>
              <button className="line" onClick={() => openModal("bell")}>
                <span>
                  <Bell />
                  站内通知订阅
                </span>
                <ChevronRight />
              </button>
              <button className="line" onClick={() => openModal("about")}>
                <span>
                  <BookOpen />
                  判断与统计口径
                </span>
                <ChevronRight />
              </button>
              {vps && (
                <Link
                  className="line"
                  href="/live"
                  onClick={() => openModal(null)}
                >
                  <span>
                    <Radio />
                    VPS 服务与 PushPlus
                  </span>
                  <ChevronRight />
                </Link>
              )}
              {selfHost ? (
                <a className="line" href="/_pulse/logout">
                  <span>
                    <LogOut />
                    退出登录并停止后台
                  </span>
                  <ChevronRight />
                </a>
              ) : (
                <a
                  className="line"
                  href="/deploy"
                  target={armedWeb ? "_blank" : undefined}
                  rel="noopener"
                >
                  <span>
                    <CloudDownload />
                    下载本机版
                  </span>
                  <span>
                    Windows / Mac
                    <ChevronRight />
                  </span>
                </a>
              )}
              <h3>数据来源</h3>
              <p>
                BTC/USD 主源为 Coinbase，官方结果来自 Polymarket Gamma。时间均为
                UTC+8。打开页面时自动采集，重新打开后最多补录 48
                小时。补录与当时采集分开标记。关页后持续采集需要另行启用后台任务。
              </p>
            </div>
          ) : (
            <div className="details">
              <div className="alertHead">
                <h3>本设备站内订阅</h3>
                <button
                  className="moreLink"
                  onClick={() => mark(inbox.map((v) => v.key))}
                >
                  全部已读
                </button>
              </div>
              {kinds.map((kind, i) => (
                <div className="statline option" key={i}>
                  <div>
                    <b>{kind}</b>
                    <p>{descriptions[i]}</p>
                  </div>
                  <Toggle
                    label={kind}
                    on={sub[i]}
                    click={() =>
                      subscribe(sub.map((v, j) => (i === j ? !v : v)))
                    }
                  />
                </div>
              ))}
              <p>
                只在本设备网页内提醒，不发送邮件或系统推送。重新打开后会核对近期的开局采集记录。
              </p>
              <h3>最近通知</h3>
              {!inbox.length ? (
                <p>暂无通知，出现符合条件的提示后会显示在这里。</p>
              ) : (
                inbox.map((a) => (
                  <button
                    key={a.key}
                    className={"note " + (seen.includes(a.key) ? "read" : "")}
                    onClick={() =>
                      mark([...new Set([...seen, a.key])].slice(-80))
                    }
                  >
                    {a.kind === 2 ? (
                      <TriangleAlert className="down" />
                    ) : (
                      <Radio />
                    )}
                    <span>
                      {a.text}
                      <small>{dateTime(a.at)}</small>
                    </span>
                    {!seen.includes(a.key) && <i />}
                  </button>
                ))
              )}
            </div>
          )}
        </Panel>
      )}
    </>
  );
}

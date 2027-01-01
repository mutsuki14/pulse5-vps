import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowUpRight,
  ArrowDownRight,
  CircleStop,
  RefreshCw,
  SlidersHorizontal,
  LockKeyhole,
  Wallet,
  BookOpen,
  Fingerprint,
  Radio,
} from "lucide-react";
import { slot, labels, legacyLabels, type Direction } from "@shared/pulse";
import { reviewLabel, marketPair, type Source } from "@shared/api";
import type { LiveBook } from "@shared/live-market";
import {
  evGateError,
  resolveEvGate,
  isUncertainReceipt,
  gtdSize,
  planOrder,
  routeLiveOrder,
  signalError,
  type OrderIntent,
  type Ledger,
} from "@shared/live-order";
import {
  deskMarket,
  openingIssue,
  ledger,
  execute,
  region,
  receiptLabels,
  InsufficientFunds,
} from "./lib/liveDesk";
import { NetworkPause, Reconnect, checkedReads } from "./lib/liveNetwork";
import type { LiveWallet } from "./lib/liveWallet";
import type { LiveProps } from "./Forecast";
import {
  clock,
  dateTime,
  range,
  num,
  Side,
  timer,
  Panel,
  aiLabel,
  signalVersion,
} from "./ui";
import {
  readDraft,
  draftKey,
  shareDraftKey,
  budgetFor,
  samePlan,
  walletTag,
} from "./lib/livePlan";
import {
  changedOwner,
  forgetPair,
  pairKey,
  readPair,
  rememberPair,
  type WalletPair,
} from "./lib/walletMemory";
import {
  onDevice,
  useBackground,
  isRunning,
  localCommand,
} from "./lib/localBackground";
import { planKey, readPlan, rememberPlan, type WebPlan } from "./lib/webPlan";
import type { LocalPlan, LocalTicket } from "@shared/background";
import { VpsPanel } from "./VpsPanel";
import { useVpsStatus, onVps, recoveryText } from "./lib/vps";
import { BackgroundPanel } from "./BackgroundPanel";
import { RestingOrder } from "./RestingOrder";
import { CashInput, LadderFields, SignalFields } from "./TradingFields";
import {
  EarlyOption,
  EntryWindow,
  GtdTerms,
  HybridTerms,
  PreOpenTerms,
  entryDraft,
  entrySummary,
  readEntry,
} from "./EntryWindow";
import "./trading.css";

type Props = LiveProps & {
  source: Source;
  setSource: (source: Source) => void;
  requireAI: boolean;
  setRequireAI: (value: boolean) => void;
  autoReview: boolean;
  anyModal: boolean;
  foreground?: boolean;
  onArmedChange?: (value: boolean) => void;
  signalUpdatedAt?: number;
  refreshSignal?: () => void;
};
type Sheet =
  | { type: "manual"; order: OrderIntent }
  | { type: "arm"; key: string; step: number; revision: string }
  | { type: "authorize"; previous?: string; reuse?: boolean }
  | { type: "revoke" | "recover" | "forget" };
type Armed = {
  plan: WebPlan;
  key: string;
  first: number;
  end: number;
  session: string;
};
const fmtPrice = (p?: number) =>
  p === undefined ? "—" : Number((p * 100).toFixed(2)) + "¢";
const evThreshold = (gate: ReturnType<typeof resolveEvGate>) =>
  gate.enabled ? "≥ " + fmtPrice(gate.minNetEv / 10000) : "已关闭";
const money = (c: number) => "$" + num(c / 100);
const abbr = (s: string) => s.slice(0, 6) + "…" + s.slice(-5);
const recoveryKey = (w: LiveWallet) =>
  "pulse5.sessionPublic." + w.wallet.toLowerCase();
const note = (err: unknown) =>
  err instanceof Error && /[\u4e00-\u9fff]/.test(err.message)
    ? err.message
    : "连接或授权未完成，请检查钱包、网络和账户状态";
function Depth({ book, side }: { book?: LiveBook; side: Direction }) {
  const up = side === 1;
  const ask = book?.asks[0]?.price,
    bid = book?.bids[0]?.price;
  const rows = book?.asks.slice(0, 4) ?? [];
  const max = Math.max(1, ...rows.map((x) => x.size));
  return (
    <section className={"pm-depth " + (up ? "is-up" : "is-down")}>
      <div className="pm-flex">
        <h3>
          {up ? <ArrowUpRight /> : <ArrowDownRight />}
          {up ? "上涨 Up" : "下跌 Down"}
        </h3>
        <strong>{fmtPrice(ask)}</strong>
      </div>
      <div className="pm-flex pm-meta">
        <span>最高买价 {fmtPrice(bid)}</span>
        <span>最低卖价</span>
      </div>
      <div className="pm-flex pm-meta pm-columns">
        <span>卖价</span>
        <span>份数</span>
      </div>
      {rows.length ? (
        rows.map((l) => (
          <div key={l.price} className="pm-flex pm-level">
            <i style={{ width: (l.size / max) * 100 + "%" }} />
            <b>{fmtPrice(l.price)}</b>
            <span>{num(l.size, 2)}</span>
          </div>
        ))
      ) : (
        <div className="pm-empty">{book ? "暂时没有卖盘" : "等待报价"}</div>
      )}
    </section>
  );
}
function Line({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="pm-flex pm-line">
      <span>{name}</span>
      <strong>{children}</strong>
    </div>
  );
}
function ActivityLog({
  data,
  error,
  reload,
}: {
  data?: Ledger;
  error: boolean;
  reload: () => void;
}) {
  return (
    <section className="surface pm-log">
      <div className="pm-flex">
        <h2>
          <BookOpen />
          本站提交记录
        </h2>
        <button onClick={reload} className="pm-text">
          <RefreshCw />
          刷新
        </button>
      </div>
      <p className="pm-meta">
        最近 30 次尝试 · UTC+8 · 成交和最终结算请在{" "}
        <a
          href="https://polymarket.com/portfolio"
          target="_blank"
          rel="noreferrer"
        >
          Polymarket 持仓
        </a>{" "}
        核对。
      </p>
      {error ? (
        <p className="pm-alert">暂时无法核对额度，已暂停下单。</p>
      ) : !data?.rows.length ? (
        <div className="pm-empty">
          {data ? "暂无实盘提交记录" : "登录站点所有者账户后可查看记录"}
        </div>
      ) : (
        <div className="pm-scroll">
          <table>
            <thead>
              <tr>
                <th>开局</th>
                <th>来源</th>
                <th>方向</th>
                <th>档位 / 结果</th>
                <th>最高价</th>
                <th>预留</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r) => (
                <tr key={r.id}>
                  <td>
                    <a
                      href={"https://polymarket.com/event/btc-updown-5m-" + r.t}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {dateTime(r.t)}
                    </a>
                  </td>
                  <td>
                    {reviewLabel[r.venue]} · {labels[r.mode]}
                  </td>
                  <td>
                    <Side value={r.side} />
                  </td>
                  <td>
                    {r.step ? (
                      <>
                        第 {r.step} 笔
                        {r.winner ? (
                          <span className={r.winner === r.side ? "up" : "down"}>
                            {r.winner === r.side ? " · 命中" : " · 错"}
                          </span>
                        ) : r.resting && r.resting.state !== "closed" ? (
                          " · 待核验"
                        ) : r.status === "matched" || r.assumed ? (
                          " · 待结算"
                        ) : (
                          ""
                        )}
                      </>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td>{fmtPrice(r.price)}</td>
                  <td>{money(r.cost)}</td>
                  <td>
                    {r.resting ? (
                      <>
                        {r.status === "matched" && r.resting.filled === 0 ? (
                          "限价挂单 · 已标记成交，金额请在平台核对"
                        ) : (
                          <RestingOrder order={r.resting} compact />
                        )}
                        {r.assumed && <small>档位暂按已成交计算</small>}
                      </>
                    ) : r.assumed ? (
                      (r.status === "submitted" ? "已提交" : "回执未确认") +
                      " · 按已成交计算"
                    ) : (
                      receiptLabels[r.status]
                    )}
                    {r.orderId && (
                      <details>
                        <summary>订单号</summary>
                        <code>{r.orderId}</code>
                      </details>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
export default function Trading({
  board,
  now,
  mode,
  setMode,
  venue,
  offline,
  openModal,
  source,
  setSource,
  requireAI,
  setRequireAI,
  autoReview,
  anyModal,
  foreground = true,
  onArmedChange,
  signalUpdatedAt,
  refreshSignal,
}: Props) {
  const t = slot(now),
    elapsed = now - t;
  const actual = venue ?? "coinbase";
  const local = onDevice();
  const vps = onVps();
  const service = useVpsStatus(vps);
  const recoveryMode = service.isError
    ? undefined
    : service.data?.recoverSigner;
  const runtimeName = vps ? "VPS 后台" : "本机后台";
  const background = useBackground(local);
  const renewingLocal =
    local &&
    background.data?.waiting === "authorization" &&
    !!background.data.plan;
  const localActive =
    local &&
    isRunning(background.data) &&
    (!renewingLocal || background.data?.phase === "starting");
  const paused = localActive && !!background.data?.paused;
  const ticket = useRef<LocalTicket | null>(null);
  const owner = local || board?.canReview === true;
  const round = !offline && board?.current?.t === t ? board.current : null;
  const side = round?.picks[mode]?.side ?? 0;
  const [pair, setPair] = useState(() => (owner ? readPair() : null));
  const [address, setAddress] = useState(pair?.wallet ?? ""),
    [saveOnVerify, setSaveOnVerify] = useState(false),
    [memoryIssue, setMemoryIssue] = useState(""),
    [legal, setLegal] = useState(false);
  const remembered =
    owner && pair?.wallet.toLowerCase() === address.trim().toLowerCase();
  useEffect(() => {
    if (!owner) {
      setPair(null);
      setAddress("");
      setSaveOnVerify(false);
      return;
    }
    const sync = (event?: StorageEvent) => {
      if (event && event.key !== pairKey && event.key !== null) return;
      const next = readPair();
      setPair(next);
      // Never silently swap an address during verification or while editing.
      if (!event && next) setAddress((value) => value || next.wallet);
      if (event) setSaveOnVerify(false);
    };
    sync();
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [owner]);

  function saveVerified({ owner, wallet }: WalletPair) {
    const verified = rememberPair({ owner, wallet });
    setSaveOnVerify(false);
    if (!verified) {
      setMemoryIssue("本浏览器无法记住地址，账户连接不受影响。");
      return;
    }
    setPair(verified);
    setAddress(verified.wallet);
    setMemoryIssue("");
  }

  function clearPair() {
    if (!forgetPair()) {
      setMemoryIssue("无法清除已记住的地址，请检查浏览器存储权限。");
      return;
    }
    if (remembered) setAddress("");
    setPair(null);
    setSaveOnVerify(false);
    setMemoryIssue("");
  }
  const [budget, setBudget] = useState(""),
    [day, setDay] = useState(""),
    [totalText, setTotalText] = useState(""),
    [cap, setCap] = useState("");
  const [automated, setAutomated] = useState(false);
  const [entry, setEntry] = useState(entryDraft);
  const [gtdSelected, setGtdSelected] = useState(false);
  const [hybridSelected, setHybridSelected] = useState(false);
  const [preOpenSelected, setPreOpenSelected] = useState<
    import("@shared/live-order").PreOpenPlan | undefined
  >(undefined);
  const [earlyCompare, setEarlyCompare] = useState(false);
  const [shareSelected, setShareSelected] = useState(false);
  const [principalFields, setPrincipalFields] = useState(readDraft);
  const [shareFields, setShareFields] = useState(() =>
    readDraft(shareDraftKey),
  );
  const fixedShares = automated && shareSelected;
  const fields = fixedShares ? shareFields : principalFields;
  const [draftError, setDraftError] = useState(false);
  const [accountId, setAccountId] = useState("");
  const [repair, setRepair] = useState<{
    id: string;
    action: "reset" | "filled" | "empty";
  } | null>(null);
  function updateFields(next: string[]) {
    if (fixedShares) setShareFields(next);
    else setPrincipalFields(next);
    try {
      localStorage.setItem(
        fixedShares ? shareDraftKey : draftKey,
        JSON.stringify(next),
      );
      setDraftError(false);
    } catch {
      setDraftError(true);
    }
  }
  const [sheet, setSheet] = useState<Sheet | null>(null),
    [ack, setAck] = useState(false);
  const needsRecoveryConsent =
    vps && (sheet?.type === "authorize" || sheet?.type === "arm");
  useEffect(() => {
    if (needsRecoveryConsent) setAck(false);
  }, [needsRecoveryConsent, recoveryMode]);
  const [feedback, setFeedback] = useState(""),
    [busy, setBusy] = useState("");
  const [armed, setArmed] = useState<Armed | null>(null);
  const gap = useRef<Reconnect | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [reason, setReason] = useState("");
  const [saved, setSaved] = useState(true);
  const [client, setClient] = useState<LiveWallet | null>(null);
  const [recovery, setRecovery] = useState("");
  const [, bump] = useState(0);
  const keyField = useRef<HTMLInputElement>(null);
  const wallet = useRef<LiveWallet | null>(null),
    geo = useRef("");
  const live = useRef(true),
    running = useRef<Armed | null>(null),
    lock = useRef(false),
    generation = useRef(0),
    attempted = useRef(0);
  const shown = useRef(true);
  function loadPlan(p: LocalPlan) {
    const amount = (n: number) => (n / 100).toFixed(2);
    setShareSelected(p.shareSteps !== undefined);
    setHybridSelected(vps && p.hybrid === true);
    setPreOpenSelected(vps && p.preOpen ? { ...p.preOpen } : undefined);
    if (p.shareSteps) setShareFields(p.shareSteps.map(amount));
    else {
      setPrincipalFields(p.stakes.map(amount));
      setGtdSelected(vps && p.gtd === true);
    }
    setDay(amount(p.daily));
    setCap(amount(p.limit));
    setEntry(entryDraft(p.late));
    setEarlyCompare(vps && p.earlyCompare === true);
    setTotalText(p.total === undefined ? "" : amount(p.total));
    setAutomated(true);
    setMode(p.mode);
    setSource(p.source);
  }
  useEffect(() => {
    if (renewingLocal && background.data?.plan) loadPlan(background.data.plan);
  }, [renewingLocal, background.data?.started]);
  useEffect(() => {
    if (local) return;
    const plan = readPlan();
    if (!plan) return;
    loadPlan(plan);
    const run = { plan, key: planKey(plan), first: 0, end: 0, session: "" };
    running.current = run;
    setArmed(run);
    waitForNetwork("本页已重新加载，请用原账户重新连接、授权并确认恢复。");
  }, []);
  useEffect(() => {
    onArmedChange?.(!!armed);
  }, [!!armed, onArmedChange]);
  const market = useQuery({
    queryKey: ["live-book", t],
    queryFn: () => deskMarket(true),
    retry: false,
    refetchInterval: (q) =>
      q.state.error?.message.includes("HTTP 429")
        ? 30000
        : q.state.error?.message.match(/HTTP (403|451|401)/)
          ? 60000
          : elapsed < 60
            ? 2000
            : 3900,
    refetchOnWindowFocus: true,
  });
  const book = market.isError ? undefined : market.data;
  const geoCheck = useQuery({
    queryKey: ["live-region"],
    queryFn: region,
    retry: false,
    refetchInterval: 60000,
    refetchOnWindowFocus: true,
  });
  const account = client ? accountId : undefined;
  const logs = useQuery({
    queryKey: ["live-ledger", account ?? ""],
    queryFn: () => ledger({ op: "list", account }),
    enabled: owner || !!armed,
    retry: false,
    refetchInterval: automated && account && elapsed < 55 ? 3500 : 12000,
    refetchOnWindowFocus: true,
  });
  const sequence = logs.data?.sequence;
  const {
    limits,
    stakes,
    shareSteps,
    shareCaps,
    total,
    dailyWait,
    next,
    principal,
    quote: quoteIssue,
    wait: sequenceIssue,
    error: limitError,
  } = budgetFor(
    fields,
    day,
    cap,
    budget,
    automated,
    logs.data,
    book,
    now,
    client?.balance,
    local ? totalText : automated ? "" : undefined,
    fixedShares,
  );
  const steps = shareSteps ?? stakes;
  const formatStep = (n: number) =>
    fixedShares ? num(n / 100) + " 份" : money(n);
  const stepsTotal = steps.every((n) => n > 0 && (fixedShares || n >= 100))
    ? formatStep(steps.reduce((sum, n) => sum + n, 0))
    : "—";
  const stepsLabel = fixedShares ? "八笔份数合计" : "八笔本金合计";
  const backendPlan = localActive ? background.data?.plan : undefined;
  // Only the saved task can supply a custom gate on renewal.
  const evGate = renewingLocal ? background.data?.plan?.evGate : undefined;
  const shownGate = resolveEvGate(localActive ? backendPlan?.evGate : evGate);
  const supportsGtd = vps && background.data?.supportsGtd === true;
  const supportsHybrid =
    supportsGtd && background.data?.supportsHybrid === true;
  const supportsPreOpen =
    supportsHybrid && background.data?.supportsPreOpen === true;
  const supportsFixedShares =
    supportsGtd && background.data?.supportsFixedShares === true;
  const gtd = vps && local && automated && (gtdSelected || fixedShares);
  const preOpen =
    vps &&
    local &&
    automated &&
    !fixedShares &&
    !gtd &&
    preOpenSelected?.enabled
      ? preOpenSelected
      : undefined;
  const hybrid =
    vps &&
    local &&
    automated &&
    !fixedShares &&
    !gtd &&
    (hybridSelected || !!preOpen);
  const shownGtd = localActive ? !!backendPlan?.gtd : gtd;
  const shownHybrid = localActive ? !!backendPlan?.hybrid : hybrid;
  const previewGate = resolveEvGate(
    evGate,
    hybrid ? undefined : round?.version,
  );
  const shownPreOpen = localActive ? backendPlan?.preOpen : preOpen;
  const { late, error: entryError } = readEntry(
    entry,
    limits.limit,
    gtd,
    hybrid,
    preOpen,
  );
  const plannedEntry = local && automated ? late : undefined;
  const compare = vps && local && automated && earlyCompare;
  const shownEntry = localActive ? backendPlan?.late : plannedEntry;
  const aiRequired = !automated && requireAI;
  // Sequence progress and market fees may change; the authorized settings cannot.
  const settings =
    !local && automated && account && client
      ? planKey({
          source,
          mode,
          stakes,
          daily: limits.daily,
          limit: limits.limit,
          account,
          owner: client.owner,
          country: geo.current,
        })
      : JSON.stringify([
          automated ? stakes : limits.cost,
          total,
          limits.daily,
          limits.limit,
          plannedEntry,
          evGate,
          ...(vps && local && automated
            ? [compare, gtd, hybrid, preOpen, shareSteps]
            : []),
          mode,
          source,
          automated ? null : actual,
          automated,
          aiRequired,
          account,
        ]);
  const record = logs.data?.rows.find((row) => row.t === t);
  const authReady =
    !!client?.sessionAddress &&
    !!client.validUntil &&
    client.validUntil > now + 5;
  const previousGrant = client?.sessionAddress || recovery;
  const preparing =
    local &&
    (background.data?.phase === "prepared" ||
      background.data?.phase === "preparing");
  const replaceGrant =
    vps &&
    local &&
    !localActive &&
    !preparing &&
    !background.isError &&
    !!background.data &&
    !!previousGrant;
  const renewingWeb =
    !!armed &&
    (!authReady ||
      client?.sessionAddress !== armed.session ||
      Date.now() / 1000 >= armed.end);
  const renewing = renewingWeb || renewingLocal;
  const localIssue = local
    ? background.isError || !background.data
      ? "请先确认" + runtimeName + "状态"
      : localActive
        ? "后台执行期间不能另行交易"
        : ""
    : "";
  const status =
    local && background.isError
      ? "后台状态未知"
      : renewing
        ? "任务保留 · 等待重新授权"
        : localActive
          ? runtimeName + (paused ? "已暂停" : "执行")
          : armed
            ? waiting
              ? "任务保留 · 等待恢复"
              : dailyWait
                ? "等待次日额度"
                : "自动执行中"
            : client
              ? "已连接 · 待命"
              : "实盘关闭";
  const apiIssue =
    client && geoCheck.data ? openingIssue(geoCheck.data, client) : "";
  const authIssue =
    localIssue ||
    (!owner
      ? "仅站点所有者可使用实盘"
      : geoCheck.isError
        ? note(geoCheck.error)
        : !geoCheck.data
          ? "正在核验可用地区"
          : apiIssue
            ? apiIssue
            : !legal
              ? "请在账户区域确认交易资格和风险"
              : !client
                ? "等待连接 OKX 钱包"
                : geoCheck.data !== geo.current
                  ? "访问地区有变化，请重新连接钱包"
                  : "");
  // A successful wallet check alone never grants trading permission. If
  // the lookup was offline during login, pin the first verified country.
  useEffect(() => {
    if (
      client &&
      !geo.current &&
      !geoCheck.isError &&
      geoCheck.data &&
      !running.current
    ) {
      geo.current = geoCheck.data;
      bump((v) => v + 1);
    }
  }, [client, geoCheck.data, geoCheck.isError]);
  const configIssue =
    limitError ||
    (fixedShares && (!supportsFixedShares || !gtd)
      ? "请确认 VPS 后台支持固定份额限价挂单。"
      : "") ||
    (gtd && !supportsGtd
      ? "后台未确认支持限价挂单，请先检查 VPS 版本。"
      : "") ||
    (hybrid && !supportsHybrid
      ? "后台未确认支持智能混合路由，请先检查 VPS 版本。"
      : "") ||
    (preOpen && !supportsPreOpen
      ? "后台未确认支持盘前混合路由，请先检查 VPS 版本。"
      : "") ||
    (local && automated && entryError) ||
    (!logs.data || logs.isError ? "等待核验今日额度" : "");
  const signalIssue =
    (source !== "auto" && source !== actual ? "所选行情来源暂不可用" : "") ||
    signalError(round, mode, now, aiRequired, plannedEntry?.until) ||
    (aiRequired && board?.review?.t === t && board.review.venue !== actual
      ? "AI 复核与当前来源不同，本场跳过"
      : "");
  let preview: ReturnType<typeof gtdSize> | undefined,
    plan: ReturnType<typeof planOrder> | null = null,
    bookIssue = quoteIssue;
  if (!quoteIssue && book && !limitError && !sequenceIssue)
    try {
      // A GTD size preview depends only on the cap and market terms. Only
      // the VPS may choose a side and issue the actual live request.
      if (hybrid) {
        if (side && round && principal) {
          const routed = routeLiveOrder(
            round,
            mode,
            book,
            now,
            principal / 100,
            limits.limit,
            { evGate },
          );
          if (
            routed.reason ||
            !routed.decision ||
            routed.decision.route === "skip"
          ) {
            bookIssue = routed.reason || "混合路由暂不满足提交条件";
          } else if (routed.decision.route === "gtd") {
            if (routed.decision.recommendedLimitPrice == null)
              throw Error("未取得被动挂单限价");
            const makerCap = Math.min(
              limits.limit,
              Math.round(routed.decision.recommendedLimitPrice * 10000),
            );
            preview = gtdSize(book, makerCap, principal);
          } else {
            plan = planOrder(book, now, side, limits, principal);
          }
        }
      } else if (gtd) {
        if (principal && next) {
          preview = gtdSize(
            book,
            limits.limit,
            principal,
            shareSteps?.[next - 1],
          );
          if (side && round) {
            const ev = evGateError(
              round,
              mode,
              book,
              now,
              shareSteps ? preview.shares * preview.price : principal / 100,
              limits.limit,
              { gtd: true, evGate },
            );
            if (ev.reason) bookIssue = ev.reason;
          }
        }
      } else if (side) {
        plan = planOrder(book, now, side, limits, principal);
        if (round) {
          const ev = evGateError(
            round,
            mode,
            book,
            now,
            plan.amount,
            limits.limit,
            { evGate },
          );
          if (ev.reason) {
            plan = null;
            bookIssue = ev.reason;
          }
        }
      }
    } catch (e) {
      bookIssue = note(e);
    }
  const block =
    authIssue ||
    sequenceIssue ||
    configIssue ||
    (dailyWait ? "今日额度不足，UTC+8 次日零点后自动核验" : "") ||
    (record ? "本场已预留过额度，不得重复下单" : "") ||
    signalIssue ||
    bookIssue;
  const armIssue =
    authIssue ||
    (armed && armed.key !== settings ? "请恢复启动时的设置及原账户" : "") ||
    sequenceIssue ||
    configIssue ||
    (preparing && background.data?.phase === "prepared" && !ticket.current
      ? "请回到原授权页，或在上方取消准备后重试。"
      : replaceGrant
        ? "请点「核对旧会话并重新授权」，无需清除浏览器记录。"
        : !authReady
          ? "需要单独授权 CLOB 会话"
          : local &&
              (!ticket.current ||
                background.data?.phase !== "prepared" ||
                background.data.session !== ticket.current.address ||
                client?.sessionAddress?.toLowerCase() !==
                  ticket.current.address.toLowerCase())
            ? "后台准备已结束。请先核对并撤销原授权，再重新授权。"
            : quoteIssue);
  const intent: OrderIntent | null =
    plan && side && !gtd && !hybrid && !fixedShares
      ? {
          ...limits,
          ...(automated
            ? {
                stakes,
                step: next,
                revision: sequence?.revision,
                account,
                cycleAfterEight: true,
              }
            : {}),
          t,
          venue: actual,
          mode,
          side,
          automated,
          requireAI: aiRequired,
          conditionId: plan.conditionId,
          price: plan.price,
          assetId: plan.assetId,
          shares: plan.shares,
          amount: plan.amount,
          version: plan.version,
          negRisk: plan.negRisk,
        }
      : null;
  const latest = useRef({
    settings,
    cost: limits.cost,
    revision: sequence?.revision,
    signalIssue,
    authIssue,
    actual,
    offline,
    refreshSignal,
    t,
    side,
    anyModal,
    foreground,
  });
  latest.current = {
    settings,
    cost: limits.cost,
    revision: sequence?.revision,
    signalIssue,
    authIssue,
    actual,
    offline,
    refreshSignal,
    t,
    side,
    anyModal,
    foreground,
  };
  function waitForNetwork(
    message = "网络或数据暂不可用，正在等待恢复并核验。",
  ) {
    if (!running.current) return;
    setReason(message);
    if (gap.current) return;
    gap.current = new Reconnect();
    generation.current++;
    setWaiting(true);
  }
  function stop(msg = "已停止新的提交。已发往交易所的请求无法撤回。") {
    generation.current++;
    if (running.current && !rememberPlan(null))
      msg += " 浏览器未能清除待恢复设置，刷新后仍需重新授权。";
    running.current = null;
    gap.current = null;
    setWaiting(false);
    setArmed(null);
    setSheet(null);
    setFeedback(msg);
  }
  async function stopLocal() {
    // Invalidate an outstanding signing prompt before awaiting the controller.
    ticket.current = null;
    const prepared =
      vps &&
      !background.isError &&
      background.data?.phase === "prepared" &&
      background.data.supportsReconfigure &&
      background.data.session;
    const result = await localCommand(
      prepared
        ? { op: "cancelPreparation", session: prepared }
        : { op: "stop" },
    );
    setSheet(null);
    setFeedback(
      prepared
        ? "已取消准备。可重新授权，平台已有授权需另行核对。"
        : result.resting && result.resting.state !== "closed"
          ? "已停止新单。请立即到 Polymarket 核对成交，必要时撤销余单。平台授权需单独撤销。"
          : "已停止后台。已提交的订单请到 Polymarket 核对。平台授权需单独撤销。",
    );
    await background.refetch();
    void logs.refetch();
  }
  function disconnect(msg = "已断开连接。若有会话授权，仍需单独撤销。") {
    if (running.current) {
      generation.current++;
      gap.current?.wake();
      waitForNetwork("请重新连接原账户，核对原会话后授权恢复。");
    }
    setFeedback(msg);
    wallet.current?.close();
    wallet.current = null;
    geo.current = "";
    ticket.current = null;
    setRepair(null);
    setClient(null);
    setSheet(null);
    setLegal(false);
    setRecovery("");
  }
  function preserve(w: LiveWallet, address: string) {
    if (!live.current || wallet.current !== w) throw Error("账户已断开");
    const key = recoveryKey(w);
    if (localStorage.getItem(key))
      throw Error("此浏览器已有会话待核对，请先重新连接");
    localStorage.setItem(key, address);
    if (localStorage.getItem(key) !== address)
      throw Error("无法保存撤销所需的公开地址");
    setRecovery(address);
  }
  function forget(w: LiveWallet, address: string) {
    const key = recoveryKey(w);
    if (localStorage.getItem(key) === address) localStorage.removeItem(key);
    setRecovery(localStorage.getItem(key) || "");
  }
  useEffect(() => {
    live.current = true;
    const lost = () => {
      // Any in-flight read belongs to the previous connection.
      gap.current?.wake();
      waitForNetwork("连接中断，网络恢复后自动核验。");
    };
    const online = () => {
      if (
        !running.current ||
        document.hidden ||
        !shown.current ||
        !latest.current.foreground
      )
        return;
      waitForNetwork();
      gap.current?.wake();
      latest.current.refreshSignal?.();
      bump((v) => v + 1);
    };
    const onVisibility = () => {
      if (document.hidden) {
        gap.current?.wake();
        waitForNetwork("实盘页未在前台，返回后自动核验。");
      } else online();
    };
    const onExit = () => {
      shown.current = false;
      gap.current?.wake();
      waitForNetwork("实盘页已隐藏，返回后自动核验。");
    };
    const onReturn = () => {
      shown.current = true;
      online();
    };
    window.addEventListener("pageshow", onReturn);
    window.addEventListener("pagehide", onExit);
    window.addEventListener("offline", lost);
    window.addEventListener("online", online);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      live.current = false;
      generation.current++;
      running.current = null;
      gap.current = null;
      wallet.current?.close();
      wallet.current = null;
      window.removeEventListener("pageshow", onReturn);
      window.removeEventListener("pagehide", onExit);
      window.removeEventListener("offline", lost);
      window.removeEventListener("online", online);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);
  useEffect(() => {
    if (!armed || running.current !== armed) return;
    const w = wallet.current;
    if (!shown.current || document.hidden || !foreground || anyModal) {
      waitForNetwork("等待返回实盘页前台并关闭弹窗，随后自动核验。");
      return;
    }
    if (renewingWeb || !w || !legal) {
      waitForNetwork(
        "等待原账户连接、核对会话并重新授权。未经确认不会恢复下单。",
      );
      return;
    }
    if (
      armed.key !== settings ||
      armed.plan.owner.toLowerCase() !== w.owner.toLowerCase() ||
      armed.plan.country !== geo.current
    ) {
      waitForNetwork("等待恢复原账户和启动时的策略设置。");
      return;
    }
    if (
      !navigator.onLine ||
      offline ||
      !owner ||
      geoCheck.isError ||
      logs.isError ||
      geoCheck.data !== geo.current ||
      openingIssue(geo.current, w) ||
      market.isError ||
      sequence?.status === "locked"
    ) {
      if (!gap.current) waitForNetwork(authIssue || sequenceIssue || undefined);
    }
    const recovery = gap.current;
    if (recovery) {
      if (!navigator.onLine || lock.current) return;
      // Keep polling the selected live source and current book. The signal
      // and both sides must have been received since this interruption.
      if (
        offline ||
        !owner ||
        (signalUpdatedAt !== undefined && signalUpdatedAt < recovery.since) ||
        quoteIssue ||
        market.dataUpdatedAt < recovery.since
      )
        return;
      void recovery
        .probe(async () => {
          try {
            await checkedReads(
              geoCheck.refetch({ cancelRefetch: false }).then((r) => {
                if (r.isError) throw r.error;
                if (r.data !== geo.current)
                  throw Error("访问地区变化，请重新连接钱包");
              }),
              logs.refetch({ cancelRefetch: false }).then((r) => {
                if (r.isError) throw r.error;
                if (!r.data?.sequence || r.data.sequence.status === "locked")
                  throw Error("请先核对上笔订单和连错档位");
              }),
              w.refresh(),
            );
            const issue = openingIssue(geo.current, w);
            if (issue) throw Error(issue);
            if (!Number.isFinite(w.balance) || w.balance < 0)
              throw Error("暂时无法核验余额");
            if (
              w.sessionAddress !== armed.session ||
              !w.validUntil ||
              w.validUntil <= Date.now() / 1000 + 5
            )
              throw Error("平台授权已失效，请重新授权");
          } catch (error) {
            // Only read-only verification is retried. A denial keeps the run
            // armed but cannot allow the next order until every check passes.
            if (
              running.current === armed &&
              gap.current === recovery &&
              wallet.current === w
            ) {
              setReason(note(error));
              bump((v) => v + 1);
            }
            throw new NetworkPause();
          }
        })
        .then((ok) => {
          if (
            !ok ||
            gap.current !== recovery ||
            running.current !== armed ||
            wallet.current !== w ||
            document.hidden ||
            !shown.current ||
            !latest.current.foreground ||
            latest.current.anyModal ||
            latest.current.settings !== armed.key ||
            !navigator.onLine ||
            latest.current.offline
          )
            return;
          // Cached balances can be stale after a settlement or a deposit.
          // End the run only on a fresh reading for the same next stake.
          if (
            limits.cost > 0 &&
            latest.current.cost === limits.cost &&
            latest.current.revision === sequence?.revision &&
            w.balance < limits.cost / 100
          ) {
            stop("账户余额不足以覆盖本金与费用预留，自动执行已停止。");
            return;
          }
          gap.current = null;
          setWaiting(false);
          setFeedback(
            "已重连并重新核验。只处理当前有效开局，不补下错过的订单。",
          );
        })
        .catch((e) => {
          if (gap.current === recovery && running.current === armed)
            waitForNetwork(note(e));
        });
      return;
    }
    if (!lock.current && limitError) {
      if (limits.cost > limits.daily) stop(limitError);
      else waitForNetwork("正在重新核验可用余额和额度。");
    }
  }, [
    armed,
    renewingWeb,
    foreground,
    settings,
    authReady,
    authIssue,
    owner,
    offline,
    legal,
    anyModal,
    now,
    limitError,
    geoCheck.isError,
    geoCheck.data,
    logs.isError,
    sequence?.status,
    sequenceIssue,
    busy,
    waiting,
    market.isError,
    signalUpdatedAt,
  ]);
  useEffect(() => {
    if (
      waiting &&
      navigator.onLine &&
      running.current &&
      foreground &&
      !anyModal &&
      !document.hidden
    ) {
      gap.current?.wake();
      refreshSignal?.();
    }
  }, [waiting, foreground, anyModal]);
  function open(next: Sheet) {
    setSheet(next);
    setAck(false);
    setFeedback("");
  }
  async function work(label: string, fn: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(label);
    setFeedback("");
    try {
      await fn();
    } catch (e) {
      if (live.current) {
        if (running.current) waitForNetwork(note(e));
        setFeedback(note(e));
      }
    } finally {
      lock.current = false;
      if (live.current) {
        setBusy("");
        bump((v) => v + 1);
      }
    }
  }
  async function discover() {
    if (
      !owner ||
      lock.current ||
      wallet.current ||
      localActive ||
      address.trim()
    )
      return;
    const gen = ++generation.current;
    await work("正在识别地址", async () => {
      const { discoverWallet } = await import("./lib/discoverWallet");
      if (!live.current || generation.current !== gen) return;
      const candidate = await discoverWallet();
      if (!live.current || generation.current !== gen || wallet.current) return;
      if (!/^0x[0-9a-f]{40}$/i.test(candidate))
        throw Error("无法识别已部署的钱包，请手动填写 Deposit Wallet 地址。");
      setAddress((value) => (value.trim() ? value : candidate));
      setFeedback(
        "已填入候选地址，请与 Polymarket 个人菜单核对，再点「连接 OKX 并验证账户」。",
      );
    });
  }
  async function connect() {
    if (!owner || wallet.current || localActive) return;
    if (!/^0x[0-9a-fA-F]{40}$/.test(address.trim())) {
      setFeedback("请从 Polymarket 的个人菜单复制完整的账户钱包地址。");
      return;
    }
    const gen = ++generation.current;
    await work("核验钱包中", async () => {
      const { connectOKX } = await import("./lib/liveWallet");
      if (!live.current || generation.current !== gen) return;
      const tag = await walletTag(address.trim());
      const w = await connectOKX(address.trim(), () =>
        disconnect("钱包账户或网络已变化，请重新连接。"),
      );
      if (!live.current || generation.current !== gen) {
        w.close();
        return;
      }
      if (changedOwner(pair, w)) {
        w.close();
        throw Error(
          "当前 OKX 与记住的签名账户不一致，请切回原账户或先忘记配对后重新核验。",
        );
      }
      const previous = running.current?.plan;
      if (
        previous &&
        (previous.account !== tag ||
          previous.owner.toLowerCase() !== w.owner.toLowerCase())
      ) {
        w.close();
        throw Error("任务已保留，只可用原 OKX 与原 Deposit Wallet 恢复。");
      }
      wallet.current = w;
      geo.current =
        previous?.country ?? (geoCheck.isError ? "" : (geoCheck.data ?? ""));
      setAccountId(tag);
      setClient(w);
      if (saveOnVerify && !remembered) saveVerified(w);
      try {
        const last = localStorage.getItem(recoveryKey(w));
        if (last && /^0x[0-9a-f]{40}$/i.test(last)) setRecovery(last);
      } catch {}
      setFeedback(
        previous || renewingLocal
          ? "账户已验证。请核对原会话并授权恢复。"
          : "OKX 与 Deposit Wallet 已验证。尚未开启自动交易。",
      );
    });
  }
  async function send(order: OrderIntent, run: Armed | null) {
    const w = wallet.current;
    if (
      !w ||
      lock.current ||
      attempted.current === order.t ||
      !!run !== order.automated
    )
      return;
    const gen = generation.current,
      expected = settings;
    const guard = () => {
      const c = latest.current;
      if (
        run &&
        running.current === run &&
        (gap.current || !navigator.onLine || c.offline)
      )
        throw new NetworkPause();
      if (
        !live.current ||
        !shown.current ||
        !c.foreground ||
        document.hidden ||
        !navigator.onLine ||
        gen !== generation.current ||
        w !== wallet.current ||
        c.settings !== expected ||
        c.actual !== order.venue ||
        c.authIssue ||
        c.signalIssue ||
        c.anyModal ||
        c.t !== order.t ||
        c.side !== order.side ||
        Date.now() / 1000 - order.t < 2 ||
        Date.now() / 1000 - order.t >= 55
      )
        throw Error("授权、信号、前台状态或交易时段已变化，停止提交");
      if (
        run &&
        (running.current !== run ||
          c.settings !== run.key ||
          w.sessionAddress !== run.session ||
          !w.validUntil ||
          Date.now() / 1000 >= Math.min(run.end, w.validUntil) ||
          order.t < run.first)
      )
        throw Error("自动授权已停止或过期");
    };
    attempted.current = order.t;
    await work("复查并提交中", async () => {
      try {
        const result = await execute(
          w,
          order,
          guard,
          geo.current,
          undefined,
          undefined,
          round,
        );
        const assumed = !!run && isUncertainReceipt(result.status);
        const text =
          (assumed
            ? (result.receiptPending
                ? "回执保存未确认"
                : result.status === "submitted"
                  ? "已提交，成交待确认"
                  : "回执未确认") +
              "，按已成交计算。等待官方结算，不会重复下单。"
            : receiptLabels[result.status] + "。请在 Polymarket 核对成交。") +
          (result.orderId ? " · " + abbr(result.orderId) : "");
        if (!run || running.current === run) setFeedback(text);
        if (
          run &&
          running.current === run &&
          result.status !== "matched" &&
          !assumed
        )
          waitForNetwork("本场未成交，跳过本场，核验后等待下一场。");
        if (wallet.current === w && !gap.current) {
          try {
            await w.refresh();
          } catch (error) {
            if (run && running.current === run) throw error;
          }
        }
      } catch (error) {
        // An attempt consumes this slot, even when reserve or finish fails.
        if (!run) throw error;
        if (running.current === run) {
          if (error instanceof InsufficientFunds) {
            stop(note(error));
            return;
          }
          setFeedback(note(error) + "。本场不重试。");
          waitForNetwork(note(error));
        }
      } finally {
        void logs.refetch();
      }
    });
  }
  useEffect(() => {
    if (
      !armed ||
      !foreground ||
      !shown.current ||
      renewingWeb ||
      armed !== running.current ||
      waiting ||
      gap.current ||
      !navigator.onLine ||
      document.hidden ||
      armed.key !== settings ||
      anyModal ||
      !intent ||
      block ||
      busy ||
      sheet ||
      t < armed.first ||
      !authReady ||
      Date.now() / 1000 >= armed.end ||
      attempted.current === t
    )
      return;
    void send(intent, armed);
  }, [
    armed,
    foreground,
    renewingWeb,
    waiting,
    settings,
    anyModal,
    now,
    side,
    block,
    busy,
    sheet,
    authReady,
    market.dataUpdatedAt,
    logs.dataUpdatedAt,
  ]);
  async function confirm() {
    if (!sheet || !ack || !client || lock.current) return;
    const action = sheet.type,
      w = client;
    const secret = keyField.current?.value.trim() ?? "";
    if (keyField.current) keyField.current.value = "";
    setSheet(null);
    if (sheet.type === "manual") {
      if (
        block ||
        !intent ||
        JSON.stringify(intent) !== JSON.stringify(sheet.order)
      ) {
        setFeedback("下单条件有变化，请重新核对本场。");
        return;
      }
      await send(sheet.order, null);
      return;
    }
    if (action === "arm") {
      if (
        armIssue ||
        sheet.type !== "arm" ||
        sheet.key !== settings ||
        sheet.step !== next ||
        sheet.revision !== sequence?.revision ||
        !w.validUntil ||
        !w.sessionAddress ||
        !automated ||
        !foreground ||
        !shown.current ||
        anyModal ||
        !account ||
        document.hidden ||
        !navigator.onLine
      ) {
        setFeedback(armIssue || "当前档位或启动条件已改变，请重新核对。");
        return;
      }
      if (local) {
        const launch = ticket.current;
        const validUntil = w.validUntil;
        if (!launch) return;
        await work("正在启动" + runtimeName, async () => {
          try {
            const confirmedPlan: LocalPlan = {
              source,
              mode,
              stakes,
              ...(shareSteps ? { shareSteps } : {}),
              daily: limits.daily,
              ...(total !== undefined ? { total } : {}),
              limit: limits.limit,
              ...(gtd ? { gtd: true as const } : {}),
              ...(hybrid ? { hybrid: true as const } : {}),
              ...(preOpen ? { preOpen } : {}),
              ...(plannedEntry ? { late: plannedEntry } : {}),
              ...(compare ? { earlyCompare: true as const } : {}),
              ...(evGate ? { evGate } : {}),
            };
            const reply = await localCommand({
              op: "start",
              ...launch,
              confirmed: true,
              continuous: true,
              cycleAfterEight: true,
              plan: confirmedPlan,
              validUntil,
              step: sheet.step,
              revision: sheet.revision,
            });
            if (reply.phase !== "running")
              throw Error("未能确认启动，请核对后台状态。");
            ticket.current = null;
            if (vps && (!reply.plan || !samePlan(reply.plan, confirmedPlan)))
              throw Error(
                "实盘任务已运行，暂时无法确认信号、档位、模式和风控设置。请核对 VPS 后台状态。",
              );
            setFeedback("");
          } finally {
            await background.refetch();
          }
        });
        return;
      }
      const run: Armed = {
        plan: {
          source,
          mode,
          stakes,
          daily: limits.daily,
          limit: limits.limit,
          account,
          owner: w.owner,
          country: geo.current,
        },
        key: settings,
        first: t + 300,
        end: w.validUntil,
        session: w.sessionAddress,
      };
      if (run.end <= run.first + 2) {
        setFeedback("会话剩余时间不足");
        return;
      }
      if (
        armed &&
        (running.current !== armed ||
          armed.plan.country !== run.plan.country ||
          armed.plan.owner.toLowerCase() !== run.plan.owner.toLowerCase() ||
          armed.key !== settings)
      )
        return;
      generation.current++;
      gap.current = null;
      setWaiting(false);
      running.current = run;
      setSaved(rememberPlan(run.plan));
      setArmed(run);
      setFeedback("将从下一场开始。保持实盘页在前台，断网后会自动重连。");
      return;
    }
    await work(action === "authorize" ? "等待授权" : "正在撤销", async () => {
      if (action === "authorize") {
        const old = sheet.previous;
        if (
          authIssue ||
          preparing ||
          (old ? !replaceGrant || old !== previousGrant : !!previousGrant) ||
          (!secret && !(old && sheet.reuse && w.canReuseRelayer))
        )
          throw Error(authIssue || "请检查旧会话、账户及 Relayer 密钥。");
        if ((await region()) !== geo.current || wallet.current !== w)
          throw Error("连接状态发生变化，请重试");
        if (local) {
          let expected = recovery || null;
          const check = () => {
            if (
              !live.current ||
              wallet.current !== w ||
              latest.current.authIssue
            )
              throw Error("连接或交易资格发生变化，请重新核对。");
            if (localStorage.getItem(recoveryKey(w)) !== expected)
              throw Error("浏览器中的会话记录已变化，请重新连接原账户核对。");
          };
          check();
          if (old && expected && old.toLowerCase() !== expected.toLowerCase())
            throw Error("本页与已保存的授权地址不一致，请重新连接后核对。");
          const grant = await localCommand({
            op: "prepare",
            ...(renewingLocal ? { renew: true as const } : {}),
            owner: w.owner,
            wallet: w.wallet,
            country: geo.current,
          });
          ticket.current = grant;
          try {
            check();
            await w.authorize(
              secret,
              (address) => {
                check();
                if (
                  ticket.current !== grant ||
                  address.toLowerCase() !== grant.address.toLowerCase()
                )
                  throw Error("后台会话已变化，请重新核对。");
                preserve(w, address);
                expected = address;
              },
              grant.address,
              old
                ? {
                    previous: old,
                    check: () => {
                      check();
                      if (ticket.current !== grant)
                        throw Error("本次授权准备已取消。");
                    },
                    retired: () => {
                      check();
                      if (expected) forget(w, expected);
                      expected = null;
                    },
                  }
                : undefined,
            );
          } catch (error) {
            if (vps) {
              if (ticket.current === grant) ticket.current = null;
              // Never send an unconditional stop for a failed or expired ticket.
              await localCommand({
                op: "cancelPreparation",
                session: grant.address,
              }).catch(() => {});
            }
            throw error;
          } finally {
            await background.refetch();
          }
        } else await w.authorize(secret, (address) => preserve(w, address));
        setFeedback(
          renewing
            ? "会话已授权，请核对并恢复原任务。"
            : "会话已授权，自动执行仍处于关闭状态。",
        );
      } else {
        if (action === "forget") {
          if (!w.sessionAddress && recovery) {
            forget(w, recovery);
            setFeedback("已清除浏览器记录，平台授权状态未变。");
          }
          return;
        }
        const previous = w.sessionAddress || recovery;
        if (
          local &&
          !renewingLocal &&
          background.data?.phase === "prepared" &&
          background.data.session?.toLowerCase() === previous.toLowerCase()
        )
          await stopLocal();
        if (action === "recover") await w.revokeStored(recovery, secret);
        else await w.revoke();
        forget(w, previous);
        setFeedback("已撤销会话授权。");
      }
    });
  }
  async function applyRepair() {
    if (
      !repair ||
      !account ||
      !sequence ||
      sequence.revision !== repair.id ||
      !ack ||
      running.current ||
      lock.current
    )
      return;
    const { action, id } = repair;
    setRepair(null);
    setAck(false);
    await work("更新记录中", async () => {
      await ledger({
        op: action === "reset" ? "reset" : "reconcile",
        id,
        account,
        ...(action === "reset" ? {} : { matched: action === "filled" }),
      });
      await logs.refetch();
      setFeedback(
        action === "reset"
          ? "本轮已重置为第 1 笔，自动执行保持关闭。"
          : "已更新成交记录。自动执行保持关闭。",
      );
    });
  }
  const pending = !!busy;
  const disabled = pending || !!armed || localActive || renewingLocal;
  const walletDisabled = pending || (!!armed && !renewingWeb) || localActive;
  const manual = sheet?.type === "manual" ? sheet.order : null;
  const needsKey = sheet?.type === "authorize" || sheet?.type === "recover";
  const forgetting = sheet?.type === "forget";
  const revoking = sheet?.type === "revoke" || sheet?.type === "recover";
  return (
    <div className="pm-desk">
      <div className="pm-top pm-flex">
        <div>
          <h1>Polymarket 实盘</h1>
          <p>
            BTC 涨跌 · 5 分钟 <span>UTC+8</span>
          </p>
        </div>
        <div className="pm-actions">
          <span
            className={
              "pm-status " +
              (paused
                ? "paused"
                : armed || localActive
                  ? "hot"
                  : client
                    ? "ready"
                    : "")
            }
          >
            <i />
            {status}
          </span>
          {(armed || busy === "复查并提交中") && (
            <button className="pm-stop" onClick={() => stop()}>
              <CircleStop />
              立即停止
            </button>
          )}
        </div>
      </div>
      {local && (
        <BackgroundPanel
          key={background.data?.session}
          state={background.data}
          failed={background.isError}
          stop={stopLocal}
          refresh={async () => {
            const snapshot = await background.refetch();
            void logs.refetch();
            if (snapshot.isError) throw Error("无法核对后台状态");
          }}
        />
      )}
      {vps && <VpsPanel query={service} now={now} />}
      {armed && !saved && (
        <p className="pm-alert">此浏览器无法保存待恢复设置，请保持本页打开。</p>
      )}
      {armed && waiting && (
        <p className="pm-alert" role="status">
          自动执行仍开启，暂不下单。{reason}
        </p>
      )}
      {(armed || renewingLocal) &&
        (() => {
          const plan = armed?.plan ?? background.data?.plan;
          return plan && (plan.mode !== mode || plan.source !== source) ? (
            <button className="pm-text" onClick={() => loadPlan(plan)}>
              恢复原信号和行情来源
            </button>
          ) : null;
        })()}
      <div className="pm-grid">
        <div className="pm-left">
          <section className="surface pm-market">
            <div className="pm-flex">
              <h2>
                <Radio />
                本场盘口
              </h2>
              <strong className="pm-time">
                {range(t)} <span>{timer(300 - elapsed)}</span>
              </strong>
            </div>
            <div className="pm-flex pm-meta pm-market-info">
              <span>
                {market.isError
                  ? note(market.error)
                  : book
                    ? quoteIssue ||
                      "Polymarket · " + clock(book.now, true) + " 更新"
                    : "正在读取真实盘口"}
              </span>
              <button
                className="pm-text"
                disabled={market.isFetching}
                onClick={() => market.refetch()}
              >
                <RefreshCw />
                刷新
              </button>
            </div>
            {market.isError && local && (
              <p className="pm-alert" role="status">
                {vps
                  ? "行情会自动重试。请检查 VPS 的网络、系统时间及 Gamma 与 CLOB 连接。"
                  : "行情会自动重试。可在本机终端输入 D 并按回车，检查 Gamma、CLOB 和系统时间。"}
                请勿分享密钥。
              </p>
            )}
            <div className="pm-books">
              <Depth book={!quoteIssue ? book?.up : undefined} side={1} />
              <Depth book={!quoteIssue ? book?.down : undefined} side={-1} />
            </div>
            <div className="pm-flex pm-meta pm-terms">
              <span>
                {book
                  ? "最少 " +
                    num(book.minSize, 2) +
                    " 份 · 报价单位 " +
                    fmtPrice(Number(book.tick))
                  : "等待交易规则"}
              </span>
              <a
                href={"https://polymarket.com/event/btc-updown-5m-" + t}
                target="_blank"
                rel="noreferrer"
              >
                查看本场规则
              </a>
            </div>
          </section>
          <section className="surface pm-strategy">
            <div className="pm-flex">
              <h2>
                {localActive ? "工作台参考 · 独立于后台方案" : "开局信号"}
              </h2>
              <button
                className="pm-text"
                onClick={() => openModal("settings")}
                disabled={disabled}
              >
                <SlidersHorizontal />
                策略设置
              </button>
            </div>
            <div className="pm-data">
              <div>
                <small>实际信号源</small>
                <b>{reviewLabel[actual]}</b>
                <span>{marketPair(actual)}</span>
              </div>
              <div>
                <small>
                  {signalVersion(round)} ·{" "}
                  {!round || round.version ? labels[mode] : legacyLabels[mode]}
                </small>
                <b>
                  <Side value={round?.picks[mode]?.side} />
                </b>
                <span>
                  {round?.source === "live"
                    ? round.prob != null
                      ? "实时 · 模型估计 " + (round.prob * 100).toFixed(1) + "%"
                      : "实时采集"
                    : round
                      ? "补录"
                      : "等待数据"}
                </span>
              </div>
              <div>
                {automated || localActive ? (
                  <>
                    <small>自动执行</small>
                    <b>跟随信号</b>
                    <span>不使用 AI</span>
                  </>
                ) : (
                  <>
                    <small>Gemini Decision 2</small>
                    <b>
                      {round?.ai
                        ? aiLabel[round.ai.status]
                        : board?.configured
                          ? "待复核"
                          : "未配置"}
                    </b>
                    <button
                      className="pm-text"
                      onClick={() => openModal("ai")}
                      disabled={disabled}
                    >
                      {aiRequired && autoReview ? "自动复核已开" : "复核设置"}
                    </button>
                  </>
                )}
              </div>
            </div>
            <p className="pm-note">
              {localActive
                ? "后台按已确认的开局信号执行，进度见开局诊断"
                : signalIssue || "已取得本场实时方向"}
              。
              {shownPreOpen?.enabled || shownHybrid
                ? entrySummary(
                    undefined,
                    backendPlan?.limit ?? limits.limit,
                    false,
                    true,
                    shownGate,
                    shownPreOpen,
                  ) + "。"
                : shownGtd
                  ? "第 2 秒起至第 55 秒前提交限价挂单，余单设为第 180 秒到期。"
                  : shownEntry
                    ? "第 2 秒起按原限价尝试。" +
                      entrySummary(
                        shownEntry,
                        backendPlan?.limit ?? limits.limit,
                      ) +
                      "。"
                    : "只在开局后第 2 秒至第 55 秒前提交。"}
              预参考与补录不参与交易。事件按 Chainlink BTC/USD 的 60
              秒时间加权均价结算，可能与信号源不同。
            </p>
          </section>
          <ActivityLog
            data={owner ? logs.data : undefined}
            error={logs.isError}
            reload={() => {
              if (owner) void logs.refetch();
            }}
          />
        </div>
        <div className="pm-right">
          <section className="surface pm-wallet">
            <div className="pm-flex">
              <h2>
                <Wallet />
                账户
              </h2>
              {client && !localActive ? (
                <button
                  className="pm-text"
                  disabled={pending}
                  onClick={() => disconnect()}
                >
                  {armed ? "断开钱包并保留任务" : "断开连接"}
                </button>
              ) : (
                <span className="pm-meta">OKX Wallet · Polygon</span>
              )}
            </div>
            {owner && pair && (
              <div className="pm-wallet-pair">
                <div className="pm-flex">
                  <b>本浏览器已记住</b>
                  <button
                    type="button"
                    className="pm-text"
                    disabled={pending}
                    onClick={clearPair}
                  >
                    忘记配对
                  </button>
                </div>
                <p className="pm-meta">
                  OKX {abbr(pair.owner)} · Deposit Wallet {abbr(pair.wallet)}
                </p>
                {!client && !localActive && (
                  <div className="pm-flex">
                    <span className="pm-meta">
                      {remembered
                        ? "连接时仍需用原 OKX 验证。"
                        : "需重新验证账户。"}
                    </span>
                    <button
                      type="button"
                      className="pm-text"
                      disabled={pending || !!armed || renewingLocal}
                      onClick={() => {
                        setSaveOnVerify(false);
                        setFeedback("");
                        setAddress(remembered ? "" : pair.wallet);
                      }}
                    >
                      {remembered ? "切换账户" : "填入已记住的地址"}
                    </button>
                  </div>
                )}
              </div>
            )}
            {memoryIssue && (
              <p role="alert" className="pm-field-error">
                {memoryIssue}
              </p>
            )}
            {localActive ? (
              <p className="pm-meta">
                {background.isError
                  ? "账户状态未确认，请检查后台连接。"
                  : "可在上方查看后台账户和余额快照，无需重新连接 OKX。"}
                {pair && "忘记配对只清除本浏览器保存的地址。"}
                如需更换账户或撤销授权，请先停止后台。
              </p>
            ) : !client ? (
              <>
                <p className="pm-alert">
                  香港投委会提示，预测市场交易可能构成非法赌博，且不受相关证券法规保障。
                  <a
                    href="https://www.ifec.org.hk/web/tc/investment/features/prediction-markets.page"
                    target="_blank"
                    rel="noreferrer"
                  >
                    查看提示
                  </a>
                </p>
                <label className="pm-input">
                  Polymarket 账户钱包地址
                  <span>
                    <input
                      value={owner ? address : ""}
                      disabled={!owner || pending}
                      autoComplete="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      maxLength={42}
                      placeholder="0x…"
                      onChange={(e) => {
                        setAddress(e.target.value);
                        if (remembered) setSaveOnVerify(false);
                      }}
                    />
                  </span>
                </label>
                {owner && !address.trim() && (
                  <button
                    type="button"
                    className="pm-button alt"
                    onClick={discover}
                    disabled={pending}
                  >
                    {busy === "正在识别地址" ? busy : "用 OKX 识别地址"}
                  </button>
                )}
                {!remembered && (
                  <>
                    <p className="pm-meta">
                      只识别已部署的钱包。也可从 Polymarket 个人菜单复制 Deposit
                      Wallet 地址。用原 OKX
                      钱包连接并签名验证。请勿填写私钥、助记词或交易所密钥。
                    </p>
                    <label className="pm-check">
                      <input
                        type="checkbox"
                        checked={saveOnVerify}
                        disabled={!owner || pending}
                        onChange={(e) => setSaveOnVerify(e.target.checked)}
                      />
                      {pair
                        ? "验证通过后替换本浏览器记住的账户"
                        : "验证通过后在此浏览器记住账户"}
                      ，只保存两个公开地址。共用设备请勿勾选。
                    </label>
                  </>
                )}
                <button
                  className="pm-button"
                  disabled={!address || !owner || pending}
                  onClick={connect}
                >
                  <Fingerprint />
                  {pending ? busy : "连接 OKX 并验证账户"}
                </button>
                <p className="pm-meta">
                  验证账户只核对身份和余额，不会授权下单。地区检查单独进行。
                </p>
              </>
            ) : (
              <>
                <Line name="Deposit Wallet">{abbr(client.wallet)}</Line>
                <Line name="OKX 签名地址">{abbr(client.owner)}</Line>
                {owner &&
                  (!pair ||
                    pair.wallet.toLowerCase() !== client.wallet.toLowerCase() ||
                    changedOwner(pair, client)) && (
                    <button
                      type="button"
                      className="pm-text"
                      disabled={pending}
                      onClick={() => saveVerified(client)}
                    >
                      {pair
                        ? "用当前账户替换已记住的配对"
                        : "在此浏览器记住两个公开地址"}
                    </button>
                  )}
                <Line name="可用余额">
                  <button
                    className="pm-text"
                    disabled={walletDisabled}
                    onClick={() => work("刷新余额", () => client.refresh())}
                  >
                    {"$" + num(client.balance)} <RefreshCw />
                  </button>
                </Line>
                {(client.sessionAddress || recovery) && (
                  <>
                    <Line name="CLOB 会话">
                      {authReady && !replaceGrant ? "已授权" : "待核对"}
                    </Line>
                    <code>{client.sessionAddress || recovery}</code>
                    {replaceGrant && (
                      <p className="pm-meta">
                        重开实盘请在「自动执行」中核对旧会话并重新授权，无需清除浏览器记录。
                      </p>
                    )}
                    <button
                      className="pm-text pm-revoke"
                      disabled={walletDisabled}
                      onClick={() =>
                        open({
                          type: client.sessionAddress ? "revoke" : "recover",
                        })
                      }
                    >
                      撤销会话授权
                    </button>
                    {!client.sessionAddress && recovery && (
                      <button
                        type="button"
                        className="pm-text"
                        disabled={walletDisabled}
                        onClick={() => open({ type: "forget" })}
                      >
                        {vps
                          ? "已在平台核对，清除浏览器记录"
                          : "已在平台核对，清除本机记录"}
                      </button>
                    )}
                  </>
                )}
              </>
            )}
            {!localActive && (
              <>
                {client?.closeOnly && (
                  <p className="pm-alert">
                    此账户仅允许平仓，当前可查看余额和撤销已有授权。
                  </p>
                )}
                <div className="pm-meta pm-flex">
                  <span>
                    {geoCheck.isError
                      ? note(geoCheck.error)
                      : geoCheck.data
                        ? (vps ? "浏览器地区 · " : "开仓地区检查 · ") +
                          geoCheck.data +
                          "（不代表法律许可）"
                        : "正在核验地区…"}
                  </span>
                  {geoCheck.isError && (
                    <button
                      className="pm-text"
                      onClick={() => geoCheck.refetch()}
                    >
                      重试
                    </button>
                  )}
                </div>
                {vps && (
                  <p className="pm-meta">
                    授权和手动下单使用浏览器网络。自动下单使用 VPS 出口
                    IP。两端独立核验交易资格，地区可以不同。
                  </p>
                )}
                {(geoCheck.data === "JP" || geoCheck.isError) && (
                  <p className="pm-meta">
                    {!geoCheck.isError && geoCheck.data === "JP"
                      ? client?.closeOnly === false
                        ? "日本（JP）· 已通过 CLOB 账户开仓检查，可按 API 权限开仓。Polymarket 官网的仅平仓限制不适用于 API。"
                        : "日本（JP）· Polymarket 官网仅允许平仓，API 可开仓。连接后会单独核验 CLOB 账户权限。"
                      : "可继续核对账户。只有地区和账户权限均通过，才可授权或开仓。"}{" "}
                    <a
                      href="https://docs.polymarket.com/api-reference/geoblock"
                      target="_blank"
                      rel="noreferrer"
                    >
                      查看官方地区规则
                    </a>
                  </p>
                )}
                <label className="pm-check">
                  <input
                    type="checkbox"
                    disabled={walletDisabled}
                    checked={legal}
                    onChange={(e) => setLegal(e.target.checked)}
                  />
                  交易前确认所在地法律和平台条款允许本人交易，并了解可能损失全部投入。仅验证账户可跳过。
                </label>
              </>
            )}
            {!localActive && feedback && (
              <p className="pm-result" role="status">
                {feedback}
              </p>
            )}
          </section>
          {!localActive && (
            <section className="surface pm-ticket">
              <div className="pm-flex">
                <h2>
                  <LockKeyhole />
                  执行设置
                </h2>
                <span className="pm-meta">
                  {preOpen
                    ? "买入 · 盘前策略"
                    : hybrid
                      ? "买入 · 混合路由"
                      : gtd
                        ? "买入 · GTD"
                        : "买入 · FOK"}
                </span>
              </div>
              <div className="pm-tabs">
                {["逐笔签名", "自动执行"].map((s, n) => (
                  <button
                    key={s}
                    aria-pressed={automated === !!n}
                    disabled={disabled}
                    onClick={() => {
                      if (n) setRequireAI(false);
                      setAutomated(!!n);
                      setFeedback("");
                    }}
                  >
                    {s}
                  </button>
                ))}
              </div>
              {automated && (
                <>
                  <SignalFields
                    source={source}
                    mode={mode}
                    setSource={setSource}
                    setMode={setMode}
                    disabled={disabled}
                  />
                  <p className="pm-meta">
                    {preOpen
                      ? "以下行情源与模式用于常规开局。盘前使用独立的 Coinbase 模型，方向可能不同，不调用 AI。"
                      : "与工作台设置同步。按所选实时开局方向买入，观望时跳过，不调用 AI。"}
                    {vps && background.data?.supportsReconfigure
                      ? "暂停新单后可调整信号、八档或最高买价，原会话有效时无需重新授权。"
                      : supportsGtd
                        ? "更改信号、档位设置或最高买价须先停止，再重新授权。"
                        : local
                          ? "暂停新单后可在继续执行时调整延长时段。更改信号、金额或最高买价须先停止，再重新授权。"
                          : "启动后锁定已确认的信号和来源。更改后须恢复原设置才能继续。"}
                  </p>
                  <LadderFields
                    fixedShares={fixedShares}
                    setShareSelected={setShareSelected}
                    supportsFixedShares={supportsFixedShares}
                    fields={fields}
                    updateFields={updateFields}
                    disabled={disabled}
                    next={next}
                    shareCaps={shareCaps}
                  />
                  <Line name={stepsLabel}>{stepsTotal}</Line>
                  <p className="pm-meta">
                    {draftError
                      ? "本地保存失败，请勿刷新。"
                      : fixedShares
                        ? "份数和本金分别保存在此浏览器。"
                        : "金额保存在此浏览器。"}
                    {fixedShares
                      ? "每档最多两位小数，须满足市场最低份数，按挂单价计算至少 1 美元。按最高买价预留本金，向上取整至美分。"
                      : "每笔本金至少 1 美元，还需满足市场最小份数。"}
                    手续费另计。命中回第 1 笔，错一笔进一档，连续错 8 笔回到第 1
                    笔继续，已用额度不清零。自动单回执不明时按已成交计算，等官方结算后自动进档或复位。切换信号、重启或跨日不清零。
                  </p>
                  <div
                    className={
                      "pm-step-state" + (sequenceIssue ? " waiting" : "")
                    }
                    role="status"
                  >
                    {sequence?.t && (
                      <small>
                        上一笔 · {dateTime(sequence.t)}
                        {sequence.assumed ? " · 按已成交计算" : ""}{" "}
                        {sequence.winner
                          ? sequence.winner === sequence.side
                            ? " · 命中"
                            : " · 错"
                          : ""}
                      </small>
                    )}
                    <b>
                      {sequence?.cycled && "第 8 笔未命中，已回到首档 · "}
                      {sequenceIssue ||
                        "下一笔 · 第 " +
                          next +
                          " 笔" +
                          (next && steps[next - 1]
                            ? "  " + formatStep(steps[next - 1])
                            : "")}
                    </b>
                    {sequence?.status === "locked" && (
                      <button
                        disabled={disabled}
                        className="pm-text"
                        onClick={() => {
                          setAck(false);
                          setRepair({ action: "reset", id: sequence.revision });
                        }}
                      >
                        重置至第 1 笔
                      </button>
                    )}
                    {sequence?.canReconcile && !disabled && (
                      <div className="pm-reconcile">
                        <button
                          disabled={disabled}
                          className="pm-text"
                          onClick={() => {
                            setAck(false);
                            setRepair({
                              action: "filled",
                              id: sequence.revision,
                            });
                          }}
                        >
                          确认已成交
                        </button>
                        <button
                          disabled={disabled}
                          className="pm-text"
                          onClick={() => {
                            setAck(false);
                            setRepair({
                              action: "empty",
                              id: sequence.revision,
                            });
                          }}
                        >
                          确认未成交
                        </button>
                      </div>
                    )}
                  </div>
                </>
              )}
              <div className="pm-fields">
                {!automated && (
                  <CashInput
                    label="单笔上限"
                    unit="USD"
                    value={budget}
                    onChange={setBudget}
                    disabled={disabled}
                  />
                )}
                <CashInput
                  label="每日上限"
                  unit="USD"
                  value={day}
                  onChange={setDay}
                  disabled={disabled}
                />
                {automated && (
                  <CashInput
                    label="每份最高买价"
                    unit="美分"
                    value={cap}
                    onChange={setCap}
                    disabled={disabled}
                  />
                )}
              </div>
              {automated && local && (
                <>
                  <EntryWindow
                    draft={entry}
                    limit={limits.limit}
                    disabled={disabled}
                    onChange={setEntry}
                    gtd={gtd}
                    hybrid={hybrid}
                    evGate={shownGate}
                    preOpen={preOpen}
                    fixedShares={fixedShares}
                    supportsGtd={supportsGtd}
                    supportsHybrid={supportsHybrid}
                    supportsPreOpen={supportsPreOpen}
                    onGtdChange={vps ? setGtdSelected : undefined}
                    onHybridChange={vps ? setHybridSelected : undefined}
                    onPreOpenChange={vps ? setPreOpenSelected : undefined}
                  />
                  {vps && (
                    <EarlyOption
                      checked={compare}
                      disabled={disabled}
                      onChange={setEarlyCompare}
                    />
                  )}
                  <CashInput
                    label="本次运行累计上限（可选）"
                    unit="USD"
                    value={totalText}
                    onChange={setTotalText}
                    disabled={disabled}
                  />
                  <p className="pm-meta">
                    留空只限制每日预留。达到每日上限时暂停，UTC+8
                    次日零点自动恢复。累计上限跨日不重置，用完即停止。
                  </p>
                  {dailyWait && (
                    <p className="pm-alert">
                      今日剩余额度不足。启动后将等待次日额度恢复。
                    </p>
                  )}
                </>
              )}
              {!automated && (
                <CashInput
                  label="每份最高买价"
                  unit="美分"
                  value={cap}
                  onChange={setCap}
                  disabled={disabled}
                />
              )}
              {automated ? (
                <>
                  {limitError && (
                    <p className="pm-meta pm-field-error">{limitError}</p>
                  )}
                  <Line name="本笔含费预留">
                    {limits.cost ? money(limits.cost) : "—"}
                  </Line>
                  <p className="pm-meta">
                    等待官方结算时可能跳过后续场次。
                    {vps
                      ? "启动后由 VPS 执行。关闭浏览器后仍会运行，授权失效需用原账户重新授权。"
                      : local
                        ? "保持终端运行，可关闭浏览器。异常时保留任务，授权失效需用原账户重新授权。"
                        : "实盘页在前台时执行。断网或切走后保留任务，恢复后自动核验。刷新或授权失效需重新授权。"}
                    {!local && (
                      <a href="/deploy">
                        下载 Windows 或 Mac 本机版，关页后也能持续运行
                      </a>
                    )}
                  </p>
                </>
              ) : (
                <label className="pm-check">
                  <input
                    type="checkbox"
                    checked={requireAI}
                    disabled={disabled}
                    onChange={(e) => setRequireAI(e.target.checked)}
                  />
                  仅当 Gemini 复核通过时允许提交
                </label>
              )}
              <Line
                name={
                  preOpen
                    ? "常规开局 FOK 每份扣费净期望"
                    : hybrid
                      ? "本场 FOK 每份扣费净期望"
                      : "本场每份扣费净期望"
                }
              >
                {evThreshold(previewGate)}
              </Line>
              {preOpen && (
                <p className="pm-meta">
                  以下按本场常规开局盘口预览，下一场的盘前信号与报价将在开盘前单独核验。
                </p>
              )}
              <Line name="今日已预留">
                {logs.data ? money(logs.data.today) : "—"}
              </Line>
              <Line
                name={
                  fixedShares
                    ? "本笔挂单价 × 份数"
                    : hybrid
                      ? preview
                        ? "路由预览 · 被动 GTD"
                        : plan
                          ? "路由预览 · FOK"
                          : "路由预览"
                      : gtd
                        ? "按当前盘口估算挂单"
                        : "预计买入"
                }
              >
                {preview
                  ? fmtPrice(preview.price) +
                    " × " +
                    num(preview.shares) +
                    " 份"
                  : plan
                    ? num(plan.estimate) + " 份"
                    : "—"}
              </Line>
              {(gtd || hybrid) && !quoteIssue && bookIssue && (
                <p className="pm-meta pm-caution">
                  按本场规则估算，{bookIssue}。后台会在下次开局重新核验。
                </p>
              )}
              <Line name="订单本金上限">
                {(gtd || hybrid) && principal
                  ? money(principal)
                  : plan
                    ? "$" + num(plan.amount)
                    : "—"}
              </Line>
              <p className="pm-meta">
                {automated
                  ? "每日上限包含费用预留。"
                  : "单笔上限包含费用余量。"}
                本站按本次确认的日限额核对跨页面累计用量，平台不会强制执行此限额。
                {gtd || hybrid
                  ? "每场最多一单。未成交或仅部分成交也保留全额预留，"
                  : "每场最多一次，未全部即时成交则取消。失败、取消或结果未知也占用当日预留额度，"}
                UTC+8 零点重置。
              </p>
              {armed && !renewingWeb ? (
                <>
                  <p className="pm-alert">
                    平台授权到期 · {dateTime(armed.end)} UTC+8
                    <br />
                    {waiting ? reason : block || "等待执行"}
                  </p>
                  <button className="pm-stop pm-button" onClick={() => stop()}>
                    立即停止
                  </button>
                </>
              ) : (
                <>
                  {automated && client && (!previousGrant || replaceGrant) && (
                    <button
                      className="pm-button alt"
                      disabled={!!authIssue || pending || preparing}
                      onClick={() =>
                        open(
                          replaceGrant
                            ? {
                                type: "authorize",
                                previous: previousGrant,
                                reuse: !!client.canReuseRelayer,
                              }
                            : { type: "authorize" },
                        )
                      }
                    >
                      {replaceGrant
                        ? "核对旧会话并重新授权"
                        : local
                          ? "授权" + runtimeName + "交易会话"
                          : "授权本页交易会话"}
                    </button>
                  )}
                  <button
                    className="pm-button"
                    disabled={
                      pending ||
                      !!(automated ? armIssue : block) ||
                      (!automated && (!intent || attempted.current === t))
                    }
                    onClick={() =>
                      automated
                        ? next &&
                          sequence &&
                          open({
                            type: "arm",
                            key: settings,
                            step: next,
                            revision: sequence.revision,
                          })
                        : intent && open({ type: "manual", order: intent })
                    }
                  >
                    {pending
                      ? busy
                      : renewing
                        ? "核对并恢复原任务"
                        : automated
                          ? local
                            ? "核对并启动持续运行"
                            : "核对并启动自动执行"
                          : "核对本场实盘订单"}
                  </button>
                  <p className="pm-meta pm-hint">
                    {automated
                      ? armIssue
                      : attempted.current === t
                        ? "本场已尝试，请核对记录"
                        : block}
                  </p>
                </>
              )}
            </section>
          )}
        </div>
      </div>
      {repair && client && sequence && (
        <Panel
          heading={
            repair.action === "reset" ? "确认重置档位" : "核对上笔自动订单"
          }
          close={() => setRepair(null)}
        >
          <div className="details pm-confirm">
            <Line name="实盘账户">{abbr(client.wallet)}</Line>
            <Line name="订单场次">
              {sequence.t ? dateTime(sequence.t) : "—"}
            </Line>
            {sequence.side && (
              <Line name="订单方向">
                <Side value={sequence.side} />
              </Line>
            )}
            {repair.action === "reset" ? (
              <p>
                本轮连续错 8 笔，重置后下一笔将按第 1
                笔设置执行。保留历史记录和今日预留额度，不会自动启动。
              </p>
            ) : (
              <p>
                请在{" "}
                <a
                  href="https://polymarket.com/portfolio"
                  target="_blank"
                  rel="noreferrer"
                >
                  Polymarket 持仓
                </a>{" "}
                核对本场实际成交。
                {repair.action === "filled"
                  ? "标记为已成交后，按官方结果计算下一档。"
                  : "标记未成交后保持原档位，仍占用今日预留。"}
                此操作只更新策略记录，不能撤单或退款。
              </p>
            )}
            <label className="pm-check">
              <input
                type="checkbox"
                checked={ack}
                onChange={(e) => setAck(e.target.checked)}
              />
              {repair.action === "reset"
                ? "已核对本轮记录，确认重置"
                : repair.action === "filled"
                  ? "已在平台确认成交"
                  : "已在平台确认未成交"}
            </label>
            <button
              className="pm-button"
              disabled={disabled || !ack || sequence.revision !== repair.id}
              onClick={applyRepair}
            >
              {repair.action === "reset" ? "重置至第 1 笔" : "更新记录"}
            </button>
          </div>
        </Panel>
      )}
      {sheet && client && (
        <Panel
          heading={
            forgetting
              ? "只清除浏览器记录"
              : manual
                ? "确认真实买入"
                : revoking
                  ? "撤销 CLOB 授权"
                  : sheet.type === "authorize"
                    ? local
                      ? "授权" + runtimeName + "会话"
                      : "授权本页会话"
                    : "确认启动自动执行"
          }
          close={() => setSheet(null)}
        >
          <div className="details pm-confirm">
            {sheet.type === "authorize" && sheet.previous && (
              <>
                <p>
                  核对以下旧会话。若仍有效，请在 OKX
                  签名撤销。确认失效后再授权新会话，其他地址不变。授权完成后还需单独确认启动。
                </p>
                <code>{sheet.previous}</code>
                {sheet.reuse && (
                  <p>
                    可留空以沿用本页的 Relayer
                    密钥。刷新或断开账户后需重新填写一次。
                  </p>
                )}
              </>
            )}
            {needsKey && (
              <>
                <label className="pm-input">
                  Polymarket Relayer API Key
                  <span>
                    <input
                      ref={keyField}
                      name="polymarket-relayer-api-key"
                      autoComplete="off"
                      type="password"
                      placeholder={
                        sheet.type === "authorize" && sheet.reuse
                          ? "留空沿用本页密钥"
                          : "仅用于本次会话"
                      }
                      maxLength={512}
                    />
                  </span>
                </label>
                <p>
                  在 Polymarket 设置的 API Keys 中创建，签名地址须与当前 OKX
                  一致。只在本页内存中使用，直接发送给 Polymarket。不要填写 OKX
                  私钥。
                </p>
                <p>
                  可从密码管理器中单独保存的 Relayer
                  条目手动填入，请勿使用管理页登录密码。
                  {local &&
                    "临时休息请选择「暂停新单」，会话有效时继续执行无需再次填写。"}
                </p>
              </>
            )}
            {forgetting ? (
              <>
                <code>{recovery}</code>
                <p>
                  清除记录不会撤销交易权限。仅在已从 Polymarket
                  确认此会话未生效、已过期或已撤销后操作。清除后此浏览器将失去该地址的撤销入口。
                </p>
              </>
            ) : revoking ? (
              <>
                <p>
                  在 OKX 签名撤销此交易会话。已发出的订单无法通过撤销授权取消。
                </p>
                <code>{client.sessionAddress || recovery}</code>
              </>
            ) : sheet.type === "authorize" ? (
              <>
                <p>
                  将用 OKX 签名授权一个新生成的会话地址。权限仅限 CLOB
                  交易，不能提现，但可交易该钱包内的资金。平台授权约 180
                  天。授权失效后保留任务，需重新授权并确认恢复。
                </p>
                <p>
                  {vps
                    ? "浏览器只接收公开会话地址，Relayer 密钥不会发送至 VPS。授权后仍需另行确认启动。"
                    : local
                      ? "交易会话的签名密钥仅存于本机后台内存。浏览器只接收公开地址，Relayer 密钥不会发送至后台。授权后仍需另行确认启动。"
                      : "会话私钥仅存本页内存。"}
                  关闭页面或停止执行不会撤销平台授权，请在停止后点击「撤销会话授权」。浏览器记录公开会话地址，便于恢复撤销。
                </p>
              </>
            ) : (
              <>
                <Line name="实盘账户">{abbr(client.wallet)}</Line>
                <Line name={preOpen ? "常规开局来源与模式" : "来源与模式"}>
                  {!manual && source === "auto"
                    ? "自动选择"
                    : reviewLabel[actual]}{" "}
                  · {labels[mode]}
                </Line>
                <Line name="交易场次">
                  {manual
                    ? range(manual.t)
                    : local
                      ? "下一场起持续执行"
                      : "下一场起，前台持续执行"}
                </Line>
                <Line name="方向">
                  {manual ? (
                    <Side value={manual.side} />
                  ) : preOpen ? (
                    "盘前按 Coinbase 独立模型，常规开局按所选信号，不用 AI"
                  ) : (
                    "跟随所选开局信号，不用 AI"
                  )}
                </Line>
                <Line name="买价上限">
                  {fmtPrice(manual?.price ?? limits.limit / 10000)}
                </Line>
                <Line
                  name={
                    preOpen
                      ? "常规开局 FOK 每份扣费净期望"
                      : hybrid
                        ? "FOK 每份扣费净期望"
                        : "每份扣费净期望"
                  }
                >
                  {evThreshold(manual ? previewGate : shownGate)}
                </Line>
                {manual ? (
                  <Line name="单笔 / 每日上限">
                    {money(limits.cost)} / {money(limits.daily)}
                  </Line>
                ) : (
                  <>
                    <Line name="本轮从第几笔开始">第 {next} 笔</Line>
                    {fixedShares && (
                      <Line name="下单单位">固定份额 · 按档位提交指定份数</Line>
                    )}
                    <div className="pm-ladder pm-confirm-stakes">
                      {steps.map((c, i) => (
                        <span
                          key={i}
                          className={next === i + 1 ? "current" : ""}
                        >
                          第 {i + 1} 笔 <b>{formatStep(c)}</b>
                          {shareCaps && (
                            <small className="pm-share-cap">
                              本金 ≤ {money(shareCaps[i])}
                            </small>
                          )}
                        </span>
                      ))}
                    </div>
                    <Line name={stepsLabel}>{stepsTotal}</Line>
                    {fixedShares && (
                      <>
                        <Line name="本笔本金上限">
                          {principal ? money(principal) : "—"}
                        </Line>
                        <Line name="本笔含费预留">
                          {limits.cost ? money(limits.cost) : "—"}
                        </Line>
                      </>
                    )}
                    <Line name="每日上限（含费）">{money(limits.daily)}</Line>
                    {local && (
                      <>
                        {supportsGtd && (
                          <Line name="下单模式">
                            {preOpen?.enabled
                              ? preOpen.preset === "route1a"
                                ? "盘前纯 FOK（Route-1a）+ V2.2-T1 回落"
                                : preOpen.preset === "early20s"
                                  ? `盘前 ${preOpen.leadSec} 秒早鸟扫描（early20s）+ V2.2-T1 回落`
                                  : "盘前混合路由（Route-3b）+ V2.2-T1 回落"
                              : hybrid
                                ? "智能混合路由 · FOK/GTD"
                                : gtd
                                  ? "限价挂单 · GTD"
                                  : "原有模式 · FOK"}
                          </Line>
                        )}
                        <Line name={plannedEntry ? "延长时段" : "下单时段"}>
                          {entrySummary(
                            plannedEntry,
                            limits.limit,
                            gtd,
                            hybrid,
                            shownGate,
                            preOpen,
                          )}
                        </Line>
                        {preOpen && <PreOpenTerms plan={preOpen} />}
                        {hybrid &&
                          (!preOpen ||
                            preOpen.fallbackHybrid === true) && (
                            <HybridTerms evGate={shownGate} />
                          )}
                        {gtd && <GtdTerms fixedShares={fixedShares} />}
                        {vps && (
                          <Line name="极速开局模拟">
                            {compare
                              ? "开启 · 只读，不影响实盘"
                              : "关闭"}
                          </Line>
                        )}
                        <Line name="本次累计上限（含费）">
                          {total !== undefined
                            ? money(total)
                            : "未设置，仅限每日额度"}
                        </Line>
                        {client.validUntil && (
                          <Line name="平台授权到期 · UTC+8">
                            {dateTime(client.validUntil)}
                          </Line>
                        )}
                        <p className="pm-alert">
                          {runtimeName}
                          按以上策略持续签单，关闭浏览器、断开钱包扩展或管理登录自然过期后仍会执行。每日额度在
                          UTC+8 零点重置并自动恢复，累计预留跨日保留。
                          {vps
                            ? "可在本页停止，或在 VPS 上执行 sudo pulse5 stop。"
                            : "可在本页停止或在终端输入 S 回车。"}
                          平台授权到期后需重新授权，停止后请另行撤销权限。
                        </p>
                      </>
                    )}
                    {!local && client.validUntil && (
                      <>
                        <Line name="平台授权到期 · UTC+8">
                          {dateTime(client.validUntil)}
                        </Line>
                        <p className="pm-alert">
                          只在本实盘页前台持续执行。断网期间不下单，恢复后会自动重新核验并继续，不补单。每日额度不足时暂停至
                          UTC+8
                          次日零点。切走后保留任务，返回前台自动核验。刷新、断开钱包或授权失效后须用原账户重新授权并确认。
                        </p>
                      </>
                    )}
                    <p>
                      命中回到第 1 笔，错一笔进一档。连续错 8 笔后按第 1
                      笔设置继续，已用额度不清零。仅手动停止或资金不足时结束任务。回执不明按已成交计算，实际未成交时也可能进入下一档。等待官方结果时不下新单。
                    </p>
                  </>
                )}
                <p>
                  只买入符合条件的 BTC 五分钟合约。资金可能全部损失。
                  {gtd || hybrid
                    ? "已成交部分无法撤回。"
                    : "停止只阻止后续提交，不会撤回已经发出的请求。"}
                </p>
              </>
            )}
            {needsRecoveryConsent && (
              <p className="pm-hint" role="status">
                {recoveryText(recoveryMode)}
              </p>
            )}
            <label className="pm-check">
              <input
                type="checkbox"
                checked={ack}
                disabled={needsRecoveryConsent && recoveryMode === undefined}
                onChange={(e) => setAck(e.target.checked)}
              />
              {forgetting
                ? "我已在平台确认此授权无效"
                : revoking
                  ? "确认撤销以上会话"
                  : sheet.type === "authorize"
                    ? sheet.previous
                      ? "我同意核对并按需撤销上述旧授权，了解新会话权限、密钥保存方式和重启规则"
                      : vps
                        ? "我已了解会话权限、密钥保存方式和重启后的执行规则"
                        : "我已了解权限、有效期和撤销方式"
                    : needsRecoveryConsent && recoveryMode
                      ? "我同意 VPS 加密保存会话密钥，并在重启核验通过后继续使用真实资金"
                      : "我确认以上条件，并同意使用真实资金"}
            </label>
            <button
              className="pm-button"
              disabled={
                !ack ||
                walletDisabled ||
                (needsRecoveryConsent && recoveryMode === undefined) ||
                !!(manual ? block : sheet.type === "arm" ? armIssue : "")
              }
              onClick={confirm}
            >
              {forgetting
                ? vps
                  ? "清除浏览器记录"
                  : "清除本机记录"
                : revoking
                  ? "签名撤销"
                  : manual
                    ? "前往 OKX 签名买入"
                    : sheet.type === "authorize"
                      ? sheet.previous
                        ? "核对旧授权并前往 OKX 签名"
                        : "前往 OKX 签名授权"
                      : preOpen
                        ? renewing
                          ? "确认恢复盘前实盘"
                          : "确认启动盘前实盘"
                        : hybrid
                          ? renewing
                            ? "确认恢复混合路由实盘"
                            : "确认启动混合路由实盘"
                          : renewing
                            ? gtd
                              ? "确认恢复限价挂单实盘"
                              : "确认恢复实盘"
                            : gtd
                              ? "确认启动限价挂单实盘"
                              : local
                                ? "启动持续后台实盘"
                                : "启动自动实盘"}
            </button>
            {manual && block && <p className="pm-hint">{block}</p>}
          </div>
        </Panel>
      )}
    </div>
  );
}

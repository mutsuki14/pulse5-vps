// Desktop execution is volatile. Linux installations may supply a trusted,
// encrypted checkpoint store. Never accept checkpoint material via HTTP.
import { isAddress, zeroAddress, type Hex } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { freshQuote, isVenue, type ReviewVenue } from "../shared/api";
import {
  modes,
  slot,
  type Bar,
  type Direction,
  type Round,
  type StreakMeta,
} from "../shared/pulse";
import {
  execPriorState,
  mergeDualStreak,
  preOpenOpening,
  priorStateForOutcome,
  reEvaluateOpeningPick,
  shouldSpotCancel,
} from "../shared/engine";
import { openingEnd, validLateEntry } from "../shared/entry-window";
import { runStats } from "./run-stats";
import { RunHealth } from "./health";
import { createEarlySignal } from "./early-signal";
import { OpeningTrace } from "./opening-speed";
import { fetchBars, fetchQuote, fetchReferenceQuote } from "./feed";
import { createPreOpenFeed } from "./preopen-feed";
export { runStats };
import type {
  LocalCommand,
  LocalState,
  LocalPlan,
  PlanHold,
  OpeningCheck,
} from "../shared/background";
import {
  autoCost,
  badLimits,
  badSizing,
  checkEvGate,
  checkOrderEv,
  checkIntent,
  confirmsShareSteps,
  effectiveFallbackEvGate,
  effectiveFallbackHybrid,
  isUncertainReceipt,
  normalizeEvGate,
  normalizePreOpenPlan,
  OrderCondition,
  planOrder,
  principalFor,
  resolvePreOpenPlan,
  routeLiveOrder,
  routePreOpenLiveOrder,
  signalError,
  validateBook,
  validEvGate,
  validPreOpenPlan,
  type Ledger,
  type OrderIntent,
} from "../shared/live-order";
import {
  execute,
  region,
  openingIssue,
  InsufficientFunds,
  QuoteExpired,
  RegionError,
  receiptLabels,
} from "../client/src/lib/liveDesk";
import { walletTag, sequenceNote } from "../client/src/lib/livePlan";
import {
  InvalidSession,
  WalletRateLimit,
  type LiveWallet,
} from "../client/src/lib/liveWallet";
import { NetworkPause } from "../client/src/lib/liveNetwork";
import { OpeningHistory, type HistoryStore } from "./opening-history";
import type { D1 } from "./db";
import { liveLedger } from "./live-ledger";
import { loadLiveMarket, MarketError } from "./live-market";
import { createLocalSigner } from "./session-wallet";
import {
  backgroundSignal,
  type StreakOverridePolicy,
} from "./background-signals";
import { createMarketStream } from "./market-stream";
import { warmSignalFeed } from "./prewarm";
import { reconcile } from "./reconcile";
import { watchReceipt } from "./watch-receipt";
import { openGtd, recoverUnsignedGtd, type SpotCancelGuard } from "./gtd";
import { gtdGrantThrough } from "../shared/gtd";
import { createTimeMonitor } from "./time-monitor";
import { priceCadence } from "./price-cadence";
import {
  readReservation,
  validReservation,
  witnessReservation,
  type PendingReservation,
} from "./reservation";

const OWNER = "pulse5-selfhost-owner";
const DAY = 86400,
  OFFSET = 8 * 3600;
const midnightAfter = (now: number) =>
  (Math.floor((now + OFFSET) / DAY) + 1) * DAY - OFFSET;
const expiryMessage = "交易会话授权已到期，等待原账户重新授权。";
const totalMessage = "累计上限已用完或不足以覆盖下一笔，后台已停止。";
const money = (cents: number) => "$" + (cents / 100).toFixed(2);
const deps = {
  makeSigner: createLocalSigner,
  signal: backgroundSignal,
  book: loadLiveMarket,
  country: region,
  stream: createMarketStream,
  prime: warmSignalFeed,
  early: createEarlySignal,
  preOpenFeed: createPreOpenFeed,
  async preOpenContext(
    db: D1,
    t: number,
  ): Promise<{ bars: Bar[]; prev: Round | null } | null> {
    const [prevRow, bars] = await Promise.all([
      db
        .prepare("SELECT body FROM pulse_rounds WHERE t=?")
        .bind(t - 300)
        .first<{ body: string }>(),
      fetchBars(t - 61 * 60, t - 60, "recent", Date.now() + 3000),
    ]);
    const grid = new Map(bars.map((b) => [b.t, b]));
    const prior60: Bar[] = [];
    for (let i = 0; i < 60; i++) {
      const b = grid.get(t - (61 - i) * 60);
      if (!b) return null;
      prior60.push(b);
    }
    return {
      bars: prior60,
      prev: prevRow ? (JSON.parse(prevRow.body) as Round) : null,
    };
  },
  async ticker(venue: ReviewVenue) {
    const quote = await (isVenue(venue)
      ? fetchReferenceQuote(venue)
      : fetchQuote());
    return freshQuote(quote, Math.floor(Date.now() / 1000));
  },
  reconcile,
};
type Signer = Awaited<ReturnType<typeof createLocalSigner>>;
const interruptions = {
  signal: "开局行情暂不可用，等待恢复",
  ledger: "交易记录暂不可用，等待恢复",
  book: "Polymarket 盘口暂不可用，等待恢复",
  country: "地区查询暂不可用，等待恢复",
  wallet: "账户核验暂不可用，等待恢复",
} as const;
type ReadStage = keyof typeof interruptions;
type Active = {
  signer: Signer;
  sessionKey?: Hex;
  owner: string;
  failures: number;
  failureSlot?: number;
  faults?: Map<ReadStage, number>;
  signalVenue?: ReviewVenue;
  country: string;
  account: string;
  wallet: string;
  token: string;
  expires: number;
  expiresMono: number;
  client?: LiveWallet;
  stream?: ReturnType<typeof createMarketStream>;
  preOpenFeed?: ReturnType<typeof createPreOpenFeed>;
  preOpenCache?: { t: number; bars: Bar[]; prev: Round | null };
  preOpenLogCache?: { t: number; log: Ledger };
  preOpenLastScanKey?: string;
  preOpenDone?: number;
  monitor?: ReturnType<typeof watchReceipt>;
  // Status display only. Mutations always read the account ledger afresh.
  latestLog?: Ledger;
  gtd?: Awaited<ReturnType<typeof openGtd>>;
  watchedId?: string;
  userStream?: LocalState["userStream"];
  stopUser?: () => void;
  earlyReceipts?: Set<string>;
  trace?: OpeningTrace;
  firstBook?: AbortController;
  priceWatch?: {
    t: number;
    side: 1 | -1;
    round?: Round;
    after: number;
    ask?: number;
    fullAt: number;
    principal: number;
    slow?: boolean;
    queued?: { price: number; at: number };
  };
  opening?: { t: number; venue: ReviewVenue; side: 1 | -1 };
  warmed?: number;
  refreshAfter?: number;
  lastPause?: number;
  attempted: number;
  completed: number;
  previousClock: number;
};
const seconds = () => Math.floor(Date.now() / 1000);
const validAddress = (v: unknown): v is string =>
  typeof v === "string" && isAddress(v) && v.toLowerCase() !== zeroAddress;
function validPlan(p: LocalPlan) {
  return (
    p &&
    (p.source === "auto" || p.source === "coinbase" || isVenue(p.source)) &&
    modes.includes(p.mode) &&
    !badSizing(p, p.daily) &&
    (p.late === undefined || validLateEntry(p.late, p.limit)) &&
    (p.gtd === undefined ||
      (p.gtd === true && p.late === undefined && p.hybrid === undefined)) &&
    (p.hybrid === undefined ||
      (p.hybrid === true &&
        p.gtd === undefined &&
        p.late === undefined &&
        p.shareSteps === undefined)) &&
    (p.preOpen === undefined ||
      (validPreOpenPlan(p.preOpen) &&
        p.gtd === undefined &&
        p.late === undefined &&
        p.shareSteps === undefined)) &&
    (p.earlyCompare === undefined || p.earlyCompare === true) &&
    (p.evGate === undefined || validEvGate(p.evGate)) &&
    (p.total === undefined || !badSizing(p, p.total)) &&
    !badLimits({ cost: principalFor(p, 1), daily: p.daily, limit: p.limit })
  );
}
class LocalFailure extends Error {}
class PermissionFailure extends LocalFailure {}
class ReservationDeclined extends LocalFailure {}
function requirePermission(v: unknown, message: string): asserts v {
  if (!v) throw new PermissionFailure(message);
}
// Only locally authored diagnostics may reach the dashboard. Never expose an
// upstream payload, wallet error, or arbitrary fetch exception.
class QuoteUnavailable extends Error {
  constructor(
    message: string,
    readonly skipSlot = false,
  ) {
    super(message);
  }
}
function unavailable(e: unknown) {
  return e instanceof MarketError
    ? new QuoteUnavailable(e.message, !e.retryable)
    : new QuoteUnavailable("盘口暂不可用");
}
function ensure(v: unknown, message: string): asserts v {
  if (!v) throw new LocalFailure(message);
}
function message(e: unknown, fallback: string) {
  return e instanceof LocalFailure || e instanceof RegionError
    ? e.message
    : fallback;
}
function validCountry(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Z]{2}$/.test(value) &&
    !["XX", "ZZ"].includes(value)
  );
}

type EventKind = "service" | "trade" | "alert";
export { createBoundaryMonitor } from "./boundary-monitor";
export interface BackgroundRuntime {
  boundary?: Pick<
    ReturnType<typeof import("./boundary-monitor").createBoundaryMonitor>,
    "snapshot" | "verified"
  >;
  allowSigner: boolean;
  prewarm?: boolean;
  clock?: boolean;
  history?: HistoryStore;
  load(): unknown;
  save(data: object | null): void;
  notify(kind: EventKind, text: string): void;
}
type Identity = Pick<Active, "owner" | "wallet" | "country" | "previousClock">;
const reservationAlert = "预留进度与账本不一致，请核对累计额度";
const correctedHold = "已核实预留未写入账本，已还原累计额度，未补发订单。";
type RunRecord = Identity & {
  version: 1;
  plan: LocalPlan;
  address: string;
  end: number;
  started: number;
  spent: number;
  lastOrder?: number;
  pendingReservation?: PendingReservation;
  reservationReview?: "review" | "corrected";
  sessionKey?: Hex;
  pausedAt?: number;
  // Older releases must never see a usable signer when rolling back a pause.
  pausedKey?: Hex;
  // Older programs must not silently trade FOK with a GTD-only grant.
  gtdKey?: Hex;
  // Older programs must not silently trade FOK with a Hybrid FOK/GTD grant.
  hybridKey?: Hex;
  // Older programs must not silently run a v2.3 Pre-Open Hybrid grant.
  preOpenKey?: Hex;
};

function copyPlan(p: LocalPlan): LocalPlan {
  return {
    source: p.source,
    mode: p.mode,
    stakes: [...p.stakes],
    ...(p.shareSteps ? { shareSteps: [...p.shareSteps] } : {}),
    daily: p.daily,
    ...(p.total === undefined ? {} : { total: p.total }),
    limit: p.limit,
    ...(p.gtd ? { gtd: true as const } : {}),
    ...(p.hybrid ? { hybrid: true as const } : {}),
    ...(p.preOpen ? { preOpen: normalizePreOpenPlan(p.preOpen) } : {}),
    ...(p.earlyCompare ? { earlyCompare: true as const } : {}),
    ...(p.late ? { late: { min: p.late.min, until: p.late.until } } : {}),
    ...(p.evGate ? { evGate: normalizeEvGate(p.evGate) } : {}),
  };
}

function parseRun(value: unknown): RunRecord {
  const p = value as RunRecord;
  ensure(
    p &&
      p.version === 1 &&
      validPlan(p.plan) &&
      validAddress(p.owner) &&
      validAddress(p.wallet) &&
      validAddress(p.address) &&
      new Set([p.owner, p.wallet, p.address].map((a) => a.toLowerCase()))
        .size === 3 &&
      validCountry(p.country) &&
      [p.end, p.started, p.previousClock, p.spent].every(
        Number.isSafeInteger,
      ) &&
      p.started > 0 &&
      p.end > p.started &&
      p.previousClock >= p.started &&
      p.spent >= 0 &&
      (p.plan.total === undefined || p.spent <= p.plan.total) &&
      (p.lastOrder === undefined
        ? p.spent === 0
        : Number.isSafeInteger(p.lastOrder) &&
          p.lastOrder > p.started &&
          p.lastOrder <=
            p.previousClock +
              (p.plan.preOpen?.enabled ? p.plan.preOpen.leadSec : 2) &&
          p.lastOrder % 300 === 0 &&
          p.spent > 0) &&
      (p.pendingReservation === undefined ||
        validReservation(p.pendingReservation, p)) &&
      (p.reservationReview === undefined ||
        p.reservationReview === "review" ||
        p.reservationReview === "corrected") &&
      (p.pausedAt === undefined
        ? p.pausedKey === undefined
        : Number.isSafeInteger(p.pausedAt) &&
          p.pausedAt > 0 &&
          p.sessionKey === undefined) &&
      (p.plan.preOpen?.enabled
        ? p.sessionKey === undefined &&
          p.pausedKey === undefined &&
          p.gtdKey === undefined &&
          p.hybridKey === undefined
        : p.preOpenKey === undefined) &&
      (p.plan.gtd
        ? p.sessionKey === undefined &&
          p.pausedKey === undefined &&
          p.hybridKey === undefined &&
          p.preOpenKey === undefined
        : p.gtdKey === undefined) &&
      (p.plan.hybrid && !p.plan.preOpen?.enabled
        ? p.sessionKey === undefined &&
          p.pausedKey === undefined &&
          p.gtdKey === undefined &&
          p.preOpenKey === undefined
        : p.hybridKey === undefined) &&
      [p.sessionKey, p.pausedKey, p.gtdKey, p.hybridKey, p.preOpenKey].every(
        (k) =>
          k === undefined ||
          (typeof k === "string" && /^0x[a-fA-F0-9]{64}$/.test(k)),
      ),
    "任务恢复记录无效，已拒绝加载",
  );
  return p;
}

export function createBackground(
  db: D1 & { configureLateEntry?(confirmed: boolean): boolean },
  overrides: Partial<typeof deps> = {},
  runtime?: BackgroundRuntime,
) {
  const io = { ...deps, ...overrides };
  const health = new RunHealth();
  const history = new OpeningHistory(runtime?.history);
  const clock = runtime?.clock ? createTimeMonitor(notify) : undefined;
  const supportsGtd = !!runtime?.prewarm && !!db.configureGtd;
  const supportsHybrid = supportsGtd && !!db.configureHybrid;
  const supportsPreOpen = supportsHybrid && !!db.configurePreOpen;
  const supportsReconfigure = !!runtime?.prewarm;
  function prepareWindow(plan: LocalPlan, confirmed: boolean) {
    if (plan.preOpen?.enabled) {
      ensure(
        supportsPreOpen &&
          !plan.gtd &&
          !plan.late &&
          !plan.shareSteps &&
          db.configureGtd?.(confirmed) &&
          db.configureHybrid?.(confirmed) &&
          db.configurePreOpen?.(confirmed),
        "VPS 盘前混合路由账本未就绪，请检查存储及版本",
      );
      return;
    }
    if (plan.gtd || plan.hybrid) {
      ensure(
        supportsGtd &&
          !plan.late &&
          db.configureGtd?.(confirmed) &&
          (!plan.hybrid || db.configureHybrid?.(confirmed)),
        "VPS 限价挂单账本未就绪，请检查存储及版本",
      );
      return;
    }
    if (!plan.late) return;
    try {
      if (db.configureLateEntry?.(confirmed)) return;
    } catch {
      // Preserve the old plan and never send on a failed upgrade.
    }
    throw new LocalFailure(
      "订单表未能启用延长时段，请检查存储或关闭延长下单。",
    );
  }
  let nextCheck: number | undefined;
  // Watch scheduled work, not the last signal, trade, or status message.
  // One hung request must not leave an otherwise responsive VPS looking healthy.
  let loopDeadline = Infinity;
  function expectProgress(delay: number) {
    loopDeadline = performance.now() + delay + 180_000;
    nextCheck = Math.ceil((Date.now() + delay) / 1000);
  }
  const initial = (): LocalState => ({
    phase: "idle",
    message: "尚未启动后台交易",
    spent: 0,
    checked: seconds(),
    pending: false,
  });
  let state = initial();
  let session: Active | undefined;
  // A pending renewal retains only public identity and the clock watermark.
  // The original plan and cumulative expenditure remain in state.
  let renewal: Identity | undefined;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let priceTimer: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let busy = false;
  let resumeAttempt = 0;
  let missed: number | undefined;
  let shuttingDown = false;
  let pendingWrite: ReturnType<typeof setTimeout> | undefined;
  let notifiedSettlement = 0;
  function notify(kind: EventKind, text: string) {
    if (!runtime || shuttingDown) return;
    try {
      void Promise.resolve(runtime.notify(kind, text)).catch(() => {});
    } catch {
      /* Reporting must never affect execution or settlement. */
    }
  }
  function set(patch: Partial<LocalState>, fault?: ReadStage) {
    const previous = state.waiting;
    state = { ...state, ...patch, checked: seconds() };
    if (previous === state.waiting) return;
    if (state.waiting === "network")
      notify(
        "alert",
        fault ? interruptions[fault] : "交易数据暂不可用，等待恢复",
      );
    if (state.waiting === "permission")
      notify("alert", "交易权限异常，等待恢复");
    if (
      !state.waiting &&
      state.phase === "running" &&
      (previous === "permission" || previous === "network")
    )
      notify("service", "交易核验已恢复");
  }
  // Only the explicit, confirmed plan, its watermark and identity are saved.
  // Never persist a browser ticket, client, relayer credential or order payload.
  // A pause during the SQLite write must also preserve the pending marker.
  // Pass null after confirmation to explicitly seal the charged checkpoint.
  let pendingReservation: PendingReservation | undefined;
  function checkpoint(
    who: Identity,
    key?: Hex,
    progress = state,
    hold: PendingReservation | null | undefined = pendingReservation?.t ===
    progress.lastOrder
      ? pendingReservation
      : undefined,
  ) {
    if (!runtime) return;
    const record: RunRecord = {
      version: 1,
      owner: who.owner,
      wallet: who.wallet,
      country: who.country,
      previousClock: Math.max(who.previousClock, progress.started!),
      plan: copyPlan(progress.plan!),
      address: progress.session!,
      end: progress.end!,
      started: progress.started!,
      spent: progress.spent,
      lastOrder: progress.lastOrder,
      ...(hold ? { pendingReservation: hold } : {}),
      reservationReview: progress.reservationWarning
        ? progress.reservationWarning === correctedHold
          ? "corrected"
          : "review"
        : undefined,
      ...(progress.paused ? { pausedAt: progress.pausedAt } : {}),
      ...(runtime.allowSigner && key
        ? progress.plan?.preOpen?.enabled
          ? { preOpenKey: key }
          : progress.plan?.gtd
            ? { gtdKey: key }
            : progress.plan?.hybrid
              ? { hybridKey: key }
              : progress.paused
                ? { pausedKey: key }
                : { sessionKey: key }
        : {}),
    };
    try {
      runtime.save(record);
      pendingReservation = hold ?? undefined;
      health.result("storage", true);
      return record;
    } catch {
      health.result("storage", false);
      notify("alert", "任务记录保存失败，请检查服务器存储");
      throw new LocalFailure("服务器无法保存任务进度，暂不提交，请检查存储");
    }
  }
  // Expiration and stop must invalidate the saved grant even if storage
  // momentarily fails. No new start is accepted while cleanup is pending.
  function invalidateGrant() {
    if (!runtime) return;
    clearTimeout(pendingWrite);
    pendingWrite = undefined;
    try {
      if (renewal) checkpoint(renewal);
      else runtime.save(null);
    } catch {
      if (!renewal) notify("alert", "任务记录保存失败，请检查服务器存储");
      set({
        message:
          "已禁止提交，正在重试清除服务端授权记录。请检查存储，确认清除前不要重启服务。",
      });
      pendingWrite = setTimeout(() => {
        invalidateGrant();
        if (!pendingWrite)
          set({ message: renewal ? "等待原账户重新授权。" : "后台已停止。" });
      }, 5000);
      pendingWrite.unref?.();
    }
  }
  function status(): LocalState {
    return structuredClone(statusView());
  }
  // Return live references only to the synchronous JSON serializer.
  function statusView(compact = false): LocalState {
    const stream = session?.stream?.status();
    const executionCountry = runtime && (session?.country ?? renewal?.country);
    const openings = history.list();
    let boundary: LocalState["boundary"];
    try {
      boundary = runtime?.boundary?.snapshot();
      for (const row of boundary?.rows ?? []) {
        const dispatched = openings.find(
          (o) => o.t === row.t && o.status === "attempted" && o.sentAt,
        );
        if (dispatched?.side) row.side = dispatched.side;
      }
    } catch {
      // The stop button and account status must remain available.
      boundary = undefined;
    }
    return {
      ...state,
      pending: busy,
      ...(boundary ? { boundary } : {}),
      ...(supportsGtd
        ? ({
            supportsGtd: true,
            ...(supportsHybrid ? { supportsHybrid: true } : {}),
            supportsFixedShares: true,
          } as const)
        : {}),
      ...(supportsPreOpen ? { supportsPreOpen: true as const } : {}),
      ...(supportsReconfigure ? { supportsReconfigure: true as const } : {}),
      ...(supportsReconfigure &&
      session &&
      state.paused &&
      state.phase === "running"
        ? { planHold: planHold(session, session.latestLog) }
        : {}),
      ...(session?.preOpenFeed
        ? (() => {
            const st = session.preOpenFeed.status();
            return {
              preOpenFeed: {
                running: st.running,
                coinbaseConnected: st.coinbaseConnected,
                binanceConnected: st.binanceConnected,
                driftMs: st.clock.driftMs,
                synced: st.clock.synced,
                spotUsd: st.spotUsd,
                basisBp: st.basisBp,
              },
            };
          })()
        : {}),
      stream,
      userStream: session?.userStream,
      pricePollMs: session && pollInterval(session, seconds()),
      health: health.snapshot(
        stream,
        nextCheck,
        loopDeadline,
        busy,
        session?.faults,
        clock?.snapshot(),
      ),
      openings: openings.map((row) => {
        if (!runtime?.prewarm && row.speed) {
          const { speed: _, ...withoutSpeed } = row;
          row = withoutSpeed;
        }
        if (!compact || row.status === "checking" || !row.timeline?.length)
          return row;
        const { timeline, speed, ...summary } = row;
        // Poll only the pair needed to compute the comparison totals.
        // The historical 0–2s snapshots are loaded on expansion.
        if (speed) {
          const { compare, limit, early, standard } = speed;
          return {
            ...summary,
            timelineCount: timeline.length,
            speed: {
              compare,
              limit,
              samples: [],
              ...(compare ? { early, standard } : {}),
            },
          };
        }
        return { ...summary, timelineCount: timeline.length };
      }),
      nextCheck,
      ...(executionCountry ? { executionCountry } : {}),
    };
  }
  function dispose(cancel = false) {
    ++generation;
    ++resumeAttempt;
    missed = undefined;
    nextCheck = undefined;
    loopDeadline = Infinity;
    clearTimeout(priceTimer);
    clearTimeout(timer);
    clearTimeout(expiry);
    const old = session;
    session = undefined;
    clock?.stop();
    if (old) {
      old.sessionKey = undefined;
      old.trace?.close();
      old.firstBook?.abort();
      old.earlyReceipts = undefined;
      old.stopUser?.();
      if (cancel && old.gtd && !old.gtd.done)
        old.gtd.stop(() => old.signer.close());
      else {
        old.gtd?.close();
        old.signer.close();
      }
      if (old.monitor)
        state.reconciliation =
          "自动对账已停止，请在 Polymarket 核对成交和档位。";
      old.monitor?.();
      old.stream?.close();
      old.preOpenFeed?.stop();
    }
  }
  function stop(reason?: string) {
    const wasRunning = !!renewal || state.phase === "running";
    renewal = undefined;
    dispose(true);
    set({
      phase: "stopped",
      paused: undefined,
      pausedAt: undefined,
      balance: undefined,
      balanceAt: undefined,
      message:
        reason ??
        "后台已停止。已发送的订单请在 Polymarket 核对，平台授权需单独撤销。",
      resumeAt: undefined,
      waiting: undefined,
    });
    if (wasRunning || pendingWrite) invalidateGrant();
    history.finish(reason ? undefined : "手动停止，已结束本场核验");
    if (wasRunning) {
      if (reason) notify("alert", "可用资金或额度不足，任务已停止");
      else notify("service", "自动执行已停止");
    }
  }
  function releaseGrant(reason: string, restarting = false) {
    if (!renewal && session && state.phase === "running") {
      const { owner, wallet, country, previousClock } = session;
      renewal = { owner, wallet, country, previousClock };
    }
    if (!renewal) return stop(reason); // first launch has not been confirmed
    dispose();
    set({
      phase: "running",
      waiting: "authorization",
      message: reason,
      resumeAt: undefined,
    });
    invalidateGrant();
    history.finish("等待重新授权");
    notify(
      "alert",
      restarting
        ? "服务重启后需要原账户重新授权"
        : "授权失效，请使用原账户重新授权",
    );
  }
  function expired(s: Active) {
    return seconds() >= s.expires || performance.now() >= s.expiresMono;
  }
  function validGrant(s: Active, w: LiveWallet, until: number) {
    return (
      Number.isSafeInteger(w.validUntil) &&
      w.validUntil !== null &&
      w.validUntil >= until &&
      validAddress(w.owner) &&
      w.owner.toLowerCase() === s.owner.toLowerCase() &&
      validAddress(w.wallet) &&
      w.wallet.toLowerCase() === s.wallet.toLowerCase() &&
      validAddress(w.sessionAddress) &&
      w.sessionAddress.toLowerCase() === s.signer.address.toLowerCase()
    );
  }
  function invalidGrant(s: Active) {
    return !!s.client && !validGrant(s, s.client, s.expires);
  }
  function setExpiry(ms: number, reason: string) {
    clearTimeout(expiry);
    const id = generation;
    // Node would clamp a delay greater than 2^31-1 ms to 1 ms.
    const deadline = performance.now() + ms;
    function arm() {
      if (generation !== id) return;
      const left = Math.ceil(deadline - performance.now());
      if (left <= 0) return releaseGrant(reason);
      expiry = setTimeout(arm, Math.min(left, 2_147_483_647));
      expiry.unref?.();
    }
    arm();
  }
  function check(active: Active) {
    ensure(session === active, "会话已停止");
    ensure(!expired(active), expiryMessage);
    ensure(!invalidGrant(active), "交易会话已失效，等待原账户重新授权。");
    const synced = seconds() >= active.previousClock - 2;
    health.result(
      "clock",
      synced,
      undefined,
      synced ? "未检测到本机时间回拨" : "检测到本机时间回拨",
    );
    requirePermission(synced, "设备时间异常，请检查自动校时");
    active.previousClock = Math.max(active.previousClock, seconds());
  }
  async function ledger<T = Ledger>(
    body: unknown,
    approved?: LocalPlan,
  ): Promise<T> {
    const res = await liveLedger(db, OWNER, body, seconds(), approved);
    const op = (body as { op: string }).op;
    // Local validation and a conditional INSERT that changed zero rows are
    // definitive denials. A server error or lost reply is inconclusive.
    if (op === "reserve" && [400, 403, 409].includes(res.status))
      throw new ReservationDeclined("本场未获预留，请核对进度及额度");
    const value = await res.json();
    ensure(res.ok, "订单记录或预算有变化，请核对");
    // Veto later forecasts as soon as each list reply is verified, including
    // both reads across midnight. Parallel signal checks may finish much later.
    if (op === "list" && runtime?.boundary) {
      try {
        const seq = (value as Ledger).sequence;
        if (seq?.t && seq.winner) runtime.boundary.verified(seq.t, seq.winner);
      } catch {
        // Observer failures never affect the ledger or order loop.
      }
    }
    return value as T;
  }
  async function list(s: Active) {
    try {
      const log = await health.read("ledger", () => readLedger(s));
      s.latestLog = log;
      return log;
    } catch (e) {
      s.latestLog = undefined;
      throw e;
    }
  }
  function refresh(w: LiveWallet) {
    return health.read(
      "wallet",
      () => w.refresh(),
      () => Number.isFinite(w.balance) && w.balance >= 0,
    );
  }
  async function readLedger(s: Active) {
    const rollover = midnightAfter(seconds());
    const request = { op: "list", account: s.account, includeReview: true };
    const snapshot = await ledger(request);
    if (seconds() < rollover) return snapshot;
    // Settlement polling can straddle midnight. An old budget must not
    // suspend a newly authorized account through the whole following day.
    check(s);
    return ledger(request);
  }
  async function readExecutionCountry() {
    const actual = await io.country();
    requirePermission(validCountry(actual), "后台地区无效");
    return actual;
  }
  function verifyCountry(expected: string) {
    return health.read("country", () => compareCountry(expected));
  }
  async function compareCountry(expected: string) {
    const actual = await readExecutionCountry();
    requirePermission(validCountry(expected), "后台地区无效");
    requirePermission(
      actual === expected,
      runtime
        ? "VPS 出口地区已变化，原任务 " +
            expected +
            "，当前 " +
            actual +
            "。等待原出口地区恢复。"
        : "地区核验不一致，浏览器 " +
            expected +
            "，执行后台 " +
            actual +
            "。请核对实际网络。",
    );
    return actual;
  }
  const prepare = async (input: Extract<LocalCommand, { op: "prepare" }>) => {
    const { wallet, owner, country: browserCountry } = input;
    ensure(
      !session &&
        !busy &&
        !pendingWrite &&
        (renewal
          ? state.phase === "running" &&
            state.waiting === "authorization" &&
            input.renew === true
          : ["idle", "stopped"].includes(state.phase) &&
            input.renew === undefined),
      "后台已有任务或待授权会话，请先停止",
    );
    ensure(
      validAddress(wallet) &&
        validAddress(owner) &&
        wallet.toLowerCase() !== owner.toLowerCase() &&
        validCountry(browserCountry),
      "请核对钱包和地区",
    );
    if (renewal) {
      ensure(
        owner.toLowerCase() === renewal.owner.toLowerCase() &&
          wallet.toLowerCase() === renewal.wallet.toLowerCase(),
        "只能使用原账户重新授权",
      );
      if (!runtime)
        ensure(
          browserCountry === renewal.country,
          "只能使用原账户和原地区重新授权",
        );
      ensure(
        seconds() >= renewal.previousClock - 2,
        "设备时间异常，请检查自动校时",
      );
    } else {
      state = initial();
      health.reset();
    }
    const id = ++generation;
    set({ phase: "preparing", message: "正在核对后台网络和会话" });
    setExpiry(60000, "会话准备超时");
    let signer: Signer | undefined;
    try {
      // VPS and browser are independent clients. Pin the region observed by
      // this process for a new run, and check that same region on renewal,
      // restart and every order. Desktop still shares the browser's location.
      const country = !runtime
        ? await verifyCountry(browserCountry)
        : renewal
          ? await verifyCountry(renewal.country)
          : await readExecutionCountry();
      const account = await walletTag(wallet);
      ensure(generation === id, "准备已取消");
      const sessionKey = runtime?.allowSigner
        ? generatePrivateKey()
        : undefined;
      signer = sessionKey
        ? await io.makeSigner(owner, wallet, sessionKey)
        : await io.makeSigner(owner, wallet);
      ensure(
        generation === id && validAddress(signer.address),
        "会话创建失败或已取消",
      );
      const token = crypto.randomUUID();
      session = {
        signer,
        sessionKey,
        owner,
        failures: 0,
        account,
        country,
        wallet,
        token,
        expires: seconds() + 900,
        expiresMono: performance.now() + 900000,
        attempted: 0,
        completed: 0,
        previousClock: Math.max(seconds(), renewal?.previousClock ?? 0),
      };
      setExpiry(900000, "准备已过期，请核对并撤销原会话");
      set({
        phase: "prepared",
        message: "等待钱包授权和启动确认，15 分钟内有效",
        session: signer.address,
        walletLabel: wallet.slice(0, 6) + "…" + wallet.slice(-5),
      });
      // Only the initiating tab receives this one-use launch ticket.
      return { token, address: signer.address };
    } catch (e) {
      if (id === generation)
        releaseGrant(message(e, "未能验证后台地区或生成会话"));
      signer?.close();
      throw e;
    }
  };
  async function start(input: Extract<LocalCommand, { op: "start" }>) {
    const s = session;
    ensure(
      s &&
        state.phase === "prepared" &&
        !busy &&
        input.confirmed === true &&
        input.continuous === true &&
        input.cycleAfterEight === true &&
        s.token === input.token &&
        input.address === s.signer.address,
      "请在原授权页核对并启动",
    );
    check(s);
    const { plan: p, validUntil } = input;
    ensure(validPlan(p), "请核对来源、模式、八档本金或份额和上限");
    ensure(
      (!p.gtd || supportsGtd) && (!p.hybrid || supportsHybrid),
      "此版本仅在 Linux VPS 支持限价挂单或混合路由",
    );
    ensure(
      !p.preOpen?.enabled || supportsPreOpen,
      "此版本仅在支持盘前账本的 Linux VPS 启用盘前混合路由",
    );
    ensure(
      Number.isSafeInteger(validUntil) &&
        validUntil >
          slot(seconds()) +
            300 +
            (p.gtd || p.hybrid || p.preOpen?.enabled ? gtdGrantThrough : 15),
      "授权有效期不足以覆盖下一场开局",
    );
    ensure(
      !p.earlyCompare || runtime?.prewarm,
      "极速开局模拟仅适用于 VPS 后台",
    );
    const plan = copyPlan(p);
    if (renewal)
      ensure(
        JSON.stringify(plan) === JSON.stringify(state.plan),
        "重新授权须沿用原策略及上限",
      );
    s.token = "";
    set({
      phase: "starting",
      message: "后台正在验证交易会话、余额和档位",
      plan,
    });
    busy = true;
    setExpiry(90000, "启动核验超时");
    try {
      await verifyCountry(s.country);
      check(s);
      const client = await s.signer.connect(validUntil);
      check(s);
      ensure(
        (!plan.gtd && !plan.hybrid && !plan.preOpen?.enabled) ||
          (client.cancelGtd && client.readGtd),
        "当前交易会话不支持限价挂单",
      );
      ensure(validGrant(s, client, validUntil), "交易账户或会话不匹配");
      await refresh(client);
      check(s);
      ensure(validGrant(s, client, validUntil), "交易账户或会话不匹配");
      const denial = openingIssue(s.country, client);
      ensure(!denial, denial);
      const log = await list(s);
      check(s);
      const seq = log.sequence;
      ensure(
        seq?.status === "ready" &&
          seq.revision === input.revision &&
          seq.step === input.step,
        "当前档位已变化或仍待结算，请重新核对",
      );
      const cost = principalFor(plan, seq.step);
      ensure(
        Number.isFinite(client.balance) && client.balance >= cost / 100,
        "可用余额不足",
      );
      prepareWindow(plan, true);
      check(s);
      const started = seconds(),
        first = slot(started) + 300;
      ensure(
        validUntil >
          first +
            (plan.gtd || plan.hybrid || plan.preOpen?.enabled
              ? gtdGrantThrough
              : 15),
        "授权有效期不足以覆盖下一场开局",
      );
      s.expires = validUntil;
      const remaining = validUntil * 1000 - Date.now();
      s.expiresMono = performance.now() + remaining;
      s.client = client;
      const progress: LocalState = {
        ...state,
        phase: "running",
        ...balanceOf(client),
        waiting: undefined,
        resumeAt: undefined,
        started: renewal ? state.started : started,
        first,
        end: validUntil,
        step: seq.step,
        today: log.today,
        message: state.paused
          ? "已重新授权，仍暂停新单"
          : "已启动，从下一场开始监测",
      };
      checkpoint(s, s.sessionKey, progress);
      set(progress);
      activate(s);
      notify(
        "service",
        state.paused
          ? "后台已恢复，仍暂停新单"
          : renewal
            ? "后台已恢复原任务"
            : "自动执行已启动",
      );
      renewal = undefined;
      setExpiry(remaining, expiryMessage);
      if (
        !state.paused &&
        log.today > 0 &&
        log.today + cost > plan.daily &&
        (!plan.preOpen?.enabled || first < midnightAfter(started))
      )
        waitForBudget(started);
      schedule(s);
    } catch (e) {
      if (session === s)
        releaseGrant(
          message(e, "后台未能核实授权、余额或网络。请核对平台会话。"),
        );
      throw e;
    } finally {
      busy = false;
    }
    return status();
  }
  function balanceOf(client: LiveWallet) {
    return Number.isFinite(client.balance) && client.balance >= 0
      ? { balance: client.balance, balanceAt: seconds() }
      : {};
  }
  function pollInterval(s: Active, now: number) {
    const watch = s.priceWatch,
      p = state.plan;
    if (
      !runtime?.prewarm ||
      !p ||
      p.gtd ||
      !watch ||
      !watch.ask ||
      s.completed === watch.t ||
      s.attempted === watch.t ||
      state.paused ||
      state.resumeAt ||
      state.waiting ||
      s.failures ||
      s.faults?.size ||
      now < watch.t + 2 ||
      now >= watch.t + (p.late?.until ?? openingEnd)
    )
      return;
    return Math.max(
      watch.slow ? 2500 : 0,
      priceCadence(p, now - watch.t, watch.ask),
    );
  }
  function mayWake(s: Active, t: number, price: number | undefined) {
    const p = state.plan,
      now = seconds();
    return (
      session === s &&
      p &&
      !p.gtd &&
      s.priceWatch?.t === t &&
      !state.paused &&
      !state.resumeAt &&
      state.phase === "running" &&
      !state.waiting &&
      !s.failures &&
      !s.faults?.size &&
      s.attempted !== t &&
      s.completed !== t &&
      now >= t + 2 &&
      now < t + (p.late?.until ?? openingEnd) &&
      price !== undefined &&
      price > 0 &&
      price <= p.limit / 10000 &&
      (!p.late || now < t + openingEnd || price >= p.late.min / 10000)
    );
  }
  function scheduleWake(s: Active) {
    const watch = s.priceWatch;
    if (!watch?.queued) return;
    clearTimeout(priceTimer);
    priceTimer = setTimeout(
      () => {
        if (
          session !== s ||
          s.priceWatch !== watch ||
          busy ||
          !watch.queued ||
          Date.now() - watch.queued.at >= 2500 ||
          !mayWake(s, watch.t, watch.queued.price)
        )
          return;
        clearTimeout(timer);
        void tick(s);
      },
      Math.max(10, watch.after - Date.now()),
    );
    priceTimer.unref?.();
  }
  function syncPreOpenFeed(s: Active) {
    if (state.plan?.preOpen?.enabled && runtime?.prewarm) {
      if (!s.preOpenFeed) {
        s.preOpenFeed = io.preOpenFeed();
        s.preOpenFeed.start();
      }
    } else if (s.preOpenFeed) {
      s.preOpenFeed.stop();
      s.preOpenFeed = undefined;
      s.preOpenCache = undefined;
      s.preOpenLogCache = undefined;
      s.preOpenLastScanKey = undefined;
    }
  }
  function activate(s: Active) {
    clock?.start();
    syncPreOpenFeed(s);
    if (runtime?.prewarm && s.client?.watchUser) {
      const channel: NonNullable<LocalState["userStream"]> = {
        status: "connecting",
      };
      s.userStream = channel;
      try {
        s.stopUser = s.client.watchUser(
          (id) => {
            if (session !== s || !/^0x[0-9a-f]{64}$/i.test(id)) return;
            if (s.gtd?.wake(id)) {
              channel.checkedAt = seconds();
              return;
            }
            const key = id.toLowerCase();
            if (key === s.watchedId) wakeReceipt(s);
            // A user event can arrive before the order POST returns. Remember
            // IDs only during that dispatch, never infer a missing response ID.
            else if (s.earlyReceipts && s.earlyReceipts.size < 16)
              s.earlyReceipts.add(key);
          },
          (status) => {
            if (session === s) channel.status = status;
          },
        );
      } catch {
        channel.status = "unavailable";
      }
    }
    if (!runtime?.prewarm || (overrides.book && !overrides.stream)) return;
    // Coalesce a burst to one wake-up, never an order. Discard it when the
    // selected side leaves the band or the active slot or session changes.
    s.stream = io.stream(
      (t, up, down) => {
        const watch = s.priceWatch;
        if (!watch || watch.t !== t || session !== s) return;
        const price = watch.side === 1 ? up : down;
        if (price === undefined || !mayWake(s, t, price)) {
          watch.queued = undefined;
          return;
        }
        const queued = watch.queued;
        watch.queued = { price, at: Date.now() };
        if (busy) return;
        if (Date.now() < watch.after) {
          if (!queued) scheduleWake(s);
          return;
        }
        clearTimeout(timer);
        void tick(s);
      },
      (t, up, down) => {
        if (
          session === s &&
          !state.paused &&
          !state.resumeAt &&
          s.trace?.t === t
        )
          s.trace.observe(up, down);
      },
    );
  }
  function wakeReceipt(s: Active) {
    if (s.monitor?.wake() && s.userStream) s.userStream.checkedAt = seconds();
  }
  function trackGtd(
    s: Active,
    t: number,
    signing?: { id: string; candidate: string },
    untilSec?: number,
    spotCancel?: SpotCancelGuard,
  ) {
    return openGtd(
      db,
      OWNER,
      s.account,
      s.client!,
      t,
      (resting) => {
        // A manual stop may have detached this watcher to confirm cancellation.
        // It cannot change the state of a later job, even for the same account.
        if (
          (session !== s &&
            !(
              state.phase === "stopped" && state.session === s.signer.address
            )) ||
          state.lastOrder !== t
        )
          return;
        const final = resting.state === "closed";
        const text = final
          ? resting.filled === 0
            ? "挂单已结束，确认零成交，档位不变"
            : resting.filled < resting.shares
              ? "挂单已结束，部分成交，按一次交易结算"
              : "挂单已全部成交，等待官方结算"
          : resting.state === "live"
            ? "限价挂单在簿，等待成交或到期"
            : resting.state === "canceling"
              ? "正在撤销剩余挂单，结果须以平台记录为准"
              : resting.state === "review"
                ? "挂单结果仍待核对，请检查平台订单与成交"
                : "限价挂单正在核对，不重复提交";
        const changed =
          state.resting?.state !== resting.state || state.resting?.t !== t;
        set({
          resting,
          reconciliation: text,
          ...(session === s &&
          !state.paused &&
          !state.waiting &&
          !state.resumeAt &&
          state.phase === "running"
            ? { message: text }
            : {}),
        });
        if (changed && final)
          notify(
            "trade",
            resting.filled
              ? "挂单成交已核实，等待官方结算"
              : "挂单已结束，确认零成交",
          );
        if (changed && resting.state === "review")
          notify("alert", "挂单状态待核对，请检查平台订单和成交");
        // openGtd detaches the watcher immediately after this callback.
        if (state.paused && (final || resting.state === "review"))
          queueMicrotask(() => void syncPausedOrder(s));
        if (
          session === s &&
          state.plan?.total !== undefined &&
          state.spent >= state.plan.total
        ) {
          // Never cancel the just-authorized last stake simply because its
          // reservation reached the cap. Keep only its reconciliation alive.
          queueMicrotask(() => {
            if (session === s && s.gtd?.done)
              stop("已达累计上限，后台已停止。请核对平台挂单与成交。");
          });
        }
      },
      signing,
      untilSec,
      spotCancel,
    );
  }
  function observeReceipt(s: Active, t: number, acknowledgedId?: string) {
    if (session !== s || !s.client) return;
    s.monitor?.();
    s.watchedId = acknowledgedId?.toLowerCase();
    const label =
      new Date((t + OFFSET) * 1000)
        .toISOString()
        .slice(5, 16)
        .replace("T", " ") + " · ";
    set({ reconciliation: label + "正在核对订单回执，期间不重发" });
    s.monitor = watchReceipt(
      () => io.reconcile(db, OWNER, s.account, s.client!, t, acknowledgedId),
      (result) => {
        if (session !== s) return;
        s.monitor = undefined;
        s.watchedId = undefined;
        if (result === "matched") {
          set({ reconciliation: label + "已核实成交" });
          notify("trade", "对账已确认成交，等待官方结算");
        } else if (result === "unfilled") {
          set({
            reconciliation:
              label + "已核实未成交，保留本场预留，下一档以账本为准",
          });
          notify("alert", "对账确认未成交，请核对下一档");
        } else if (result === "done") {
          set({ reconciliation: label + "已处理，请核对提交记录" });
        } else {
          set({
            reconciliation:
              label + "证据不足，仍按已成交计算，请核对平台记录和档位",
          });
          notify("alert", "订单仍需人工核对，请检查成交与档位");
        }
        void syncPausedOrder(s);
      },
    );
    if (s.watchedId && s.earlyReceipts?.has(s.watchedId)) wakeReceipt(s);
  }
  // The last pre-order snapshot may still refer to the previous slot.
  // Refresh it after the pause has been saved and when a watcher finishes.
  async function syncPausedOrder(s: Active) {
    if (
      !supportsReconfigure ||
      session !== s ||
      !state.paused ||
      state.phase !== "running" ||
      busy ||
      s.monitor ||
      (s.gtd && !s.gtd.done)
    )
      return;
    busy = true;
    clearTimeout(timer);
    expectProgress(0);
    nextCheck = undefined;
    try {
      const log = await list(s);
      if (session === s && state.paused) updateProgress(log);
    } catch {
      // A read failure cannot undo a persisted pause. The next tick retries.
      s.latestLog = undefined;
    } finally {
      busy = false;
      if (session === s) schedule(s);
    }
  }
  async function pause(input: Extract<LocalCommand, { op: "pause" }>) {
    const s = session;
    ensure(
      s?.client &&
        state.phase === "running" &&
        !renewal &&
        input.session === s.signer.address,
      "任务已变化，请刷新后核对",
    );
    ++resumeAttempt;
    if (state.paused) return status();
    const pausedAt = Math.max(seconds(), (s.lastPause ?? 0) + 1);
    s.lastPause = pausedAt;
    s.trace?.close();
    s.trace = undefined;
    s.firstBook?.abort();
    s.priceWatch = undefined;
    missed = undefined;
    set({
      paused: true,
      pausedAt,
      message: "已暂停新单，保留会话和原策略。已发出的订单仍需核对。",
    });
    s.gtd?.cancel();
    // Deny new guards immediately, even if a read or signature is underway.
    // If persistence fails invalidate the grant rather than recover unpaused.
    try {
      checkpoint(s, s.sessionKey);
    } catch {
      stop();
      throw new LocalFailure(
        "无法持久保存暂停状态，已禁止新单，请检查服务器存储和任务状态。",
      );
    }
    if (!busy) history.finish("已暂停新单");
    notify("service", "已暂停新单，保留交易会话");
    if (state.lastOrder) await syncPausedOrder(s);
    return status();
  }
  // A plan change and the paused dashboard must agree on which order is
  // blocking the change. Only the latest expired ambiguous receipt is editable.
  function planHold(s: Active, log?: Ledger): PlanHold | undefined {
    const seq = log?.sequence;
    if (pendingReservation || state.reservationWarning === reservationAlert)
      return {
        reason: "ledger",
        message: "请先核对原任务的预留记录与累计额度。",
      };
    if (s.gtd && !s.gtd.done)
      return {
        reason: "cancel",
        t: s.gtd.t,
        message:
          "正在撤销剩余挂单并核对成交，请等待平台回执。撤单确认前仍可能成交。",
      };
    if (s.monitor)
      return {
        reason: "receipt",
        t: state.lastOrder,
        message: "正在自动核对订单回执，请等待核对结束。",
      };
    if (!seq || (state.lastOrder && seq.t !== state.lastOrder))
      return {
        reason: "ledger",
        t: state.lastOrder,
        message:
          "正在同步原订单与账本。若持续不一致，请核对预留记录与累计额度。",
      };
    const { t, side, revision } = seq;
    if (seq.assumed && seq.canReconcile && t && side && seconds() >= t + 300) {
      const row = log?.rows.find(
        (r) => r.id === revision && r.t === t && r.side === side,
      );
      if (!row || !isUncertainReceipt(row.status))
        return {
          reason: "ledger",
          t,
          message: "未能核实最新订单，请等待账本同步后再核对。",
        };
      // Neither a later failed read nor a partial fill can undo known fills.
      const filled = [row.resting, state.resting].some(
        (order) => order?.t === t && (order.filled > 0 || order.paid > 0),
      );
      return {
        reason: "review",
        t,
        message: filled
          ? "已核实有成交，最终回执不完整。请在平台核对后确认成交。"
          : "本场已结束，成交回执仍不明确。请先在 Polymarket 核对这笔订单和成交记录。",
        review: { revision, t, side, filled },
      };
    }
    if (seq.status === "locked")
      return {
        reason: "locked",
        t,
        message: "原任务档位已锁定，请先核对第八档结果。",
      };
    if (
      seq.assumed ||
      (t &&
        log?.rows.some(
          (r) => r.id === revision && isUncertainReceipt(r.status),
        ))
    )
      return {
        reason: "receipt",
        t,
        message:
          "成交回执尚未确认。本场结束且自动核对完成后，可在这里核对成交。",
      };
    if (seq.status !== "ready")
      return {
        reason: "settlement",
        t,
        message:
          "订单已成交，正在等待本场官方结算。后台会自动更新档位，结算后请再确认新方案。",
      };
  }
  type ContinueCommand = Extract<
    LocalCommand,
    { op: "resume" | "reconfigure" }
  >;
  function confirmedPlan(input: ContinueCommand) {
    if (input.op === "reconfigure") {
      ensure(supportsReconfigure, "仅 VPS 后台支持暂停后更改方案");
      ensure(validPlan(input.plan), "请核对来源、模式、八档本金或份额和上限");
      ensure(
        input.plan.daily === state.plan!.daily &&
          input.plan.total === state.plan!.total,
        "更改方案须沿用原每日和累计上限",
      );
      return copyPlan(input.plan);
    }
    // Ordinary resume edits the entry window, comparison and EV settings.
    const plan = copyPlan(state.plan!);
    ensure(
      confirmsShareSteps(plan.shareSteps, input.shareSteps),
      "下单单位或八档份额与原任务不符，请刷新页面后重新确认",
    );
    // Older tabs cannot see pre-open authorization. An explicit null
    // opts out, while a full plan is validated below before resuming.
    ensure(
      !plan.preOpen?.enabled || input.preOpen !== undefined,
      "继续执行须明确确认或关闭盘前下单，请刷新页面后重新确认",
    );
    if (input.gtd !== undefined) {
      ensure(
        !plan.shareSteps || input.gtd,
        "固定份额仅支持限价挂单，请停止后重新设置",
      );
      ensure(
        typeof input.gtd === "boolean" && (!input.gtd || supportsGtd),
        "请核对限价挂单模式",
      );
      if (input.gtd) plan.gtd = true;
      else delete plan.gtd;
    }
    if (input.hybrid !== undefined) {
      ensure(
        !plan.shareSteps || !input.hybrid,
        "固定份额不支持混合路由，请停止后重新设置",
      );
      ensure(
        typeof input.hybrid === "boolean" && (!input.hybrid || supportsHybrid),
        "请核对混合路由模式",
      );
      if (input.hybrid) plan.hybrid = true;
      else delete plan.hybrid;
    }
    if (input.earlyCompare !== undefined) {
      ensure(
        typeof input.earlyCompare === "boolean" &&
          (!input.earlyCompare || runtime?.prewarm),
        "请核对极速模拟设置",
      );
      if (input.earlyCompare) plan.earlyCompare = true;
      else delete plan.earlyCompare;
    }
    if (input.late === null) delete plan.late;
    else if (input.late !== undefined) {
      ensure(
        validLateEntry(input.late, plan.limit),
        "请核对延长下单的最低卖价与截止时间",
      );
      plan.late = { min: input.late.min, until: input.late.until };
    }
    if (input.evGate === null) delete plan.evGate;
    else if (input.evGate !== undefined) {
      ensure(validEvGate(input.evGate), "请核对 EV-Gate 净期望门槛设置");
      plan.evGate = normalizeEvGate(input.evGate);
    }
    if (input.preOpen === null) delete plan.preOpen;
    else if (input.preOpen !== undefined) {
      ensure(
        validPreOpenPlan(input.preOpen) &&
          (!input.preOpen.enabled || supportsPreOpen),
        "请核对盘前混合路由设置",
      );
      plan.preOpen = normalizePreOpenPlan(input.preOpen);
    }
    ensure(
      validPlan(plan),
      "限价挂单、混合路由、盘前路由与延长下单设置冲突，请核对",
    );
    // Canonical key order keeps renewed plans identical to their checkpoint.
    return copyPlan(plan);
  }
  type ReviewCommand = Extract<LocalCommand, { op: "reviewPaused" }>;
  function pausedSession(input: ContinueCommand | ReviewCommand) {
    const s = session;
    ensure(
      s?.client &&
        state.phase === "running" &&
        !renewal &&
        !busy &&
        state.paused &&
        state.pausedAt &&
        input.pausedAt === state.pausedAt &&
        input.confirmed === true &&
        input.session === s.signer.address,
      "请刷新并重新确认本次暂停的任务，或等待当前核验完成",
    );
    const attempt = ++resumeAttempt;
    const guard = () => {
      check(s);
      ensure(
        attempt === resumeAttempt &&
          state.paused &&
          state.pausedAt === input.pausedAt,
        "本次暂停操作已取消",
      );
    };
    return { s, w: s.client, guard };
  }
  async function reviewPaused(input: ReviewCommand) {
    const { s, guard } = pausedSession(input);
    ensure(
      supportsReconfigure && typeof input.matched === "boolean",
      "请核对成交选择",
    );
    clearTimeout(timer);
    busy = true;
    expectProgress(0);
    nextCheck = undefined;
    try {
      guard();
      const before = await list(s);
      guard();
      const review = planHold(s, before)?.review;
      ensure(
        review && review.revision === input.revision && review.t === input.t,
        "该订单尚不可核对或记录已变化，请刷新后查看最新状态。",
      );
      ensure(!review.filled || input.matched, "已有成交记录，不能标为未成交。");
      // Account comes only from this paused signer. The database rechecks
      // the latest claim, age and status atomically. Never reserve or resume.
      await ledger({
        op: "reconcile",
        account: s.account,
        id: review.revision,
        matched: input.matched,
      });
      s.latestLog = undefined;
      guard();
      set({
        step: undefined,
        ...(state.resting?.t === review.t ? { resting: undefined } : {}),
        reconciliation: input.matched
          ? "已手动确认成交，实际份额与金额以平台为准。"
          : "已手动确认未成交，保留原场次和预留额度。",
        message: "已记录核对结果，新单仍暂停，正在同步档位。",
      });
      const after = await list(s);
      guard();
      ensure(
        after.sequence?.revision === review.revision && !after.sequence.assumed,
        "订单已变化，请刷新后核对成交和档位。",
      );
      updateProgress(after);
      set({ message: "已核对订单，新单仍暂停。请核对档位和方案后再继续。" });
    } catch (e) {
      throw new LocalFailure(
        message(e, "暂时无法确认核对结果，请刷新并检查订单记录。"),
      );
    } finally {
      busy = false;
      if (session === s) schedule(s);
    }
    return status();
  }
  async function resume(input: ContinueCommand) {
    const { s, w, guard } = pausedSession(input);
    const plan = confirmedPlan(input);
    ensure(
      (!plan.gtd && !plan.hybrid && !plan.preOpen?.enabled) ||
        (w.cancelGtd && w.readGtd),
      "当前交易会话不支持限价挂单",
    );
    clearTimeout(timer);
    busy = true;
    expectProgress(0);
    nextCheck = undefined;
    try {
      guard();
      await verifyCountry(s.country);
      guard();
      await refresh(w);
      guard();
      const issue = openingIssue(s.country, w);
      requirePermission(!issue, issue);
      const log = await list(s);
      guard();
      const seq = log.sequence;
      if (input.op === "reconfigure") {
        const hold = planHold(s, log);
        if (hold) throw new LocalFailure(hold.message);
      }
      ensure(seq && seq.status !== "locked", "请先核对档位");
      prepareWindow(plan, true);
      guard();
      const now = seconds(),
        first = Math.max(slot(now) + 300, (state.lastOrder ?? 0) + 300);
      ensure(
        s.expires >
          first +
            (plan.gtd || plan.hybrid || plan.preOpen?.enabled
              ? gtdGrantThrough
              : 15),
        "授权有效期不足以覆盖下一场开局",
      );
      const cost = seq.status === "ready" ? principalFor(plan, seq.step) : 0;
      ensure(
        Number.isFinite(w.balance) && w.balance >= cost / 100 && w.balance > 0,
        "余额不足或暂时无法核验",
      );
      ensure(
        plan.total === undefined || state.spent + cost <= plan.total,
        "累计上限不足以覆盖下一笔，仍暂停新单",
      );
      const next: LocalState = {
        ...state,
        plan,
        paused: undefined,
        pausedAt: undefined,
        waiting: undefined,
        first,
        ...balanceOf(w),
        step: seq.status === "ready" ? seq.step : undefined,
        today: log.today,
        resumeAt: undefined,
        message:
          input.op === "reconfigure"
            ? "已确认新方案，从下一场重新核验，不补发暂停期间的订单。"
            : "已确认继续，从下一场重新核验，不补发暂停期间的订单。",
      };
      checkpoint(s, s.sessionKey, next);
      if (plan.source !== state.plan!.source) {
        s.warmed = undefined;
        next.warmAt = undefined;
      }
      s.faults?.clear();
      s.failures = 0;
      set(next);
      syncPreOpenFeed(s);
      notify(
        "service",
        input.op === "reconfigure"
          ? "已确认新方案，从下一场执行"
          : "已确认继续，从下一场执行",
      );
      if (
        log.today + cost > plan.daily &&
        (!plan.preOpen?.enabled || first < midnightAfter(now))
      )
        waitForBudget(now);
    } catch (e) {
      if (
        session === s &&
        (expired(s) || invalidGrant(s) || e instanceof InvalidSession)
      )
        releaseGrant("会话失效，仍暂停新单，请重新授权。");
      throw new LocalFailure(
        message(e, "未能核验原账户、地区、授权或余额，请刷新后重试。"),
      );
    } finally {
      busy = false;
      if (session === s) schedule(s);
    }
    return status();
  }
  function waitForBudget(now: number) {
    notify("alert", "今日额度不足，等待次日恢复");
    set({
      waiting: undefined,
      resumeAt: midnightAfter(now),
      message:
        "今日剩余额度不足，暂停至 UTC+8 次日零点。恢复后仍按当前档位核验。",
    });
  }
  function freshBook() {
    return health.read("book", readBook);
  }
  async function readBook(stop?: AbortSignal) {
    const book = await (
      stop
        ? (session?.stream?.book(seconds(), stop) ??
          io.book(seconds(), false, stop))
        : (session?.stream?.book(seconds()) ?? io.book(seconds()))
    ).catch((e: unknown) => {
      throw unavailable(e);
    });
    const issue = validateBook(book, seconds());
    if (issue) throw new QuoteUnavailable(issue);
    return book;
  }
  // The first public snapshot does not depend on the chosen side. Never
  // block abstention or ledger failure on this optional, cancellable read.
  function beginBook(s: Active) {
    const start = performance.now();
    let reported = false;
    const controller = (s.firstBook = new AbortController());
    const result = readBook(controller.signal).then(
      (value) => ({
        value,
        at: Date.now() / 1000,
        ms: performance.now() - start,
      }),
      (error: unknown) => ({ error, ms: performance.now() - start }),
    );
    return {
      async use() {
        const response = await result;
        check(s);
        ensure(
          !state.paused && !controller.signal.aborted,
          "已取消本场首份盘口核验",
        );
        if (!reported)
          health.result("book", "value" in response, Math.round(response.ms));
        reported = true;
        if ("error" in response) throw response.error;
        const elapsed = Date.now() / 1000 - response.at;
        if (
          elapsed < 0 ||
          elapsed > 0.75 ||
          validateBook(response.value, seconds())
        )
          return null;
        return response;
      },
      cancel() {
        controller.abort();
        if (s.firstBook === controller) s.firstBook = undefined;
      },
    };
  }

  function fault(s: Active, stage: ReadStage, due = seconds() + 30) {
    (s.faults ??= new Map()).set(stage, due);
  }
  function failedRead(s: Active, stage: ReadStage, message: string) {
    s.failures++;
    fault(s, stage);
    set({ waiting: "network", message }, stage);
  }
  function healthy(s: Active, stage: ReadStage) {
    if (session !== s || !s.faults?.delete(stage) || s.faults.size) return;
    s.failures = 0;
  }

  // Probe failed channels independently with reads only. A price ping outside
  // the window must never create or pin an opening, or reuse stale data.
  async function probe(s: Active, now: number) {
    if (!s.faults?.size || now - slot(now) > 265 || state.waiting !== "network")
      return;
    const checks = await Promise.allSettled(
      [...s.faults].map(async ([stage, due]) => {
        if (now < due) return;
        if (stage === "signal" && overrides.signal && !overrides.ticker) return;
        fault(s, stage, now + 30);
        try {
          if (stage === "signal") {
            const source = state.plan!.source;
            const venue =
              s.signalVenue ?? (source === "auto" ? "coinbase" : source);
            if (
              !(await health.read(
                "signal",
                () => io.ticker(venue),
                (v) => v,
              ))
            )
              return;
          }
          if (stage === "book") await freshBook();
          if (stage === "ledger") await list(s);
          if (stage === "country") await verifyCountry(s.country);
          if (stage === "wallet") {
            const w = s.client!;
            await refresh(w);
            const issue = openingIssue(s.country, w);
            requirePermission(!issue, issue);
            if (!Number.isFinite(w.balance) || w.balance < 0) return;
          }
          check(s);
          if (!state.paused) healthy(s, stage);
        } catch (error) {
          if (session !== s) return;
          if (
            error instanceof RegionError ||
            error instanceof PermissionFailure ||
            error instanceof InvalidSession ||
            invalidGrant(s) ||
            expired(s)
          )
            throw error;
          if (
            (error instanceof QuoteUnavailable && error.skipSlot) ||
            (error instanceof NetworkPause && error.rateLimited) ||
            error instanceof WalletRateLimit
          )
            fault(s, stage, slot(now) + 355);
        }
      }),
    );
    const errors = checks.flatMap((r) =>
      r.status === "rejected" ? [r.reason] : [],
    );
    if (errors.length)
      throw errors.find((e) => e instanceof InvalidSession) ?? errors[0];
  }
  function traceFor(s: Active, t: number) {
    if (s.trace?.t === t) return s.trace;
    s.trace?.close();
    const plan = state.plan!;
    const trace = (s.trace = new OpeningTrace(t, plan));
    if (runtime?.prewarm && plan.earlyCompare)
      trace.arm(
        () => io.early(db, plan.source, plan.mode, t),
        () =>
          session === s &&
          s.trace === trace &&
          state.phase === "running" &&
          !state.paused &&
          !state.resumeAt &&
          !state.waiting &&
          t >= state.first! &&
          seconds() >= s.previousClock - 2 &&
          !expired(s) &&
          !invalidGrant(s),
      );
    return trace;
  }
  function schedule(s: Active) {
    if (session !== s) return;
    const ms = Date.now(),
      now = seconds(),
      t = slot(now),
      until = state.plan?.late?.until ?? openingEnd;
    if (
      runtime?.prewarm &&
      !state.paused &&
      !state.resumeAt &&
      now >= t + 240 &&
      t + 300 >= state.first! &&
      now >= s.previousClock - 2 &&
      t + 310 < s.expires
    )
      traceFor(s, t + 300);
    const active =
      t >= state.first! &&
      now - t < until &&
      s.completed !== t &&
      s.attempted !== t;
    // Never carry the previous opening's backoff into the next one. Keep
    // separate deadlines for the first eligible read, floor and cutoff.
    const margin = runtime?.prewarm ? 0 : 100;
    let delay = Math.min(15000, (t + 302) * 1000 + margin - ms);
    if (state.paused) delay = 30000;
    else if (state.resumeAt && state.resumeAt > now)
      delay = Math.min(60000, state.resumeAt * 1000 - ms + 100);
    else if (active) {
      delay =
        now - t < 2
          ? (t + 2) * 1000 + margin - ms
          : Math.min(
              pollInterval(s, now) ?? (s.failures >= 2 ? 5000 : 2500),
              (t + (now - t < openingEnd ? openingEnd : until)) * 1000 +
                50 -
                ms,
            );
    }
    scheduleWake(s);
    if (
      runtime?.prewarm &&
      !state.paused &&
      !state.resumeAt &&
      now >= s.previousClock - 2 &&
      s.warmed !== t + 300 &&
      t + 300 >= state.first! &&
      t + 310 < s.expires
    )
      delay = Math.min(delay, (t + 240) * 1000 + 100 - ms);
    const preOpen = state.plan?.preOpen;
    if (
      runtime?.prewarm &&
      preOpen?.enabled &&
      !state.waiting &&
      (!s.gtd || s.gtd.done) &&
      !state.paused &&
      !state.resumeAt &&
      now >= s.previousClock - 2 &&
      t + 300 >= state.first! &&
      t + 300 + gtdGrantThrough < s.expires &&
      s.preOpenDone !== t + 300 &&
      s.attempted !== t + 300 &&
      s.completed !== t + 300 &&
      !(s.gtd && !s.gtd.done)
    ) {
      const nextSlot = t + 300;
      const winStartMs = (nextSlot - preOpen.leadSec) * 1000;
      if (ms < winStartMs) {
        delay = Math.min(delay, Math.max(50, winStartMs - ms));
      } else if (now < nextSlot) {
        // 1Hz whole-second scan across [t - leadSec, t - 1] (reuses live WS book, zero REST spam)
        const nextSecMs = (now + 1) * 1000 + 25;
        delay = Math.min(delay, Math.max(120, Math.min(1000, nextSecMs - ms)));
      }
    }
    delay = Math.max(100, delay);
    expectProgress(delay);
    timer = setTimeout(() => void tick(s), delay);
    timer.unref?.();
  }
  function finishOpening() {
    const current = history.activeSlot;
    if (current !== undefined && session?.trace?.t === current)
      session.trace.close();
    history.finish(undefined, missed !== undefined);
    if (missed !== undefined) {
      notify("alert", "本场有信号，技术核验未通过，请查看开局诊断");
      missed = undefined;
    }
  }
  async function prewarm(s: Active, t: number, now: number) {
    if (
      !runtime?.prewarm ||
      now < t - 60 ||
      now >= t ||
      t < state.first! ||
      t + 10 >= s.expires
    )
      return;
    // Network work for next market metadata and the current minute is
    // independent. It cannot make an order eligible or suppress a real read.
    traceFor(s, t);
    if (s.warmed !== t) {
      s.warmed = t;
      set({ warmAt: now });
      void io.prime(db, state.plan!.source, t).catch(() => {});
    }
    if (
      state.plan?.preOpen?.enabled &&
      s.preOpenCache?.t !== t &&
      now >= t - 60 &&
      now < t - 1
    ) {
      void io
        .preOpenContext(db, t)
        .then((ctx) => {
          if (session === s && ctx && ctx.bars.length === 60) {
            s.preOpenCache = { t, bars: ctx.bars, prev: ctx.prev };
          }
        })
        .catch(() => {});
    }
    void s.stream?.warm(t).catch(() => {});
    if (t - now < 25 || (s.refreshAfter ?? 0) > now) return;
    s.refreshAfter = t;
    const w = s.client!;
    // A failed channel is already covered by its dedicated recovery probe.
    // Do not issue a duplicate read or suppress work on healthy channels.
    const [regionRead, accountRead, log] = await Promise.allSettled([
      s.faults?.has("country") ? undefined : verifyCountry(s.country),
      s.faults?.has("wallet") ? undefined : refresh(w).then(() => true),
      s.faults?.has("ledger") ? undefined : list(s),
    ]);
    check(s);
    if (state.paused) return;
    if (
      log.status === "fulfilled" &&
      log.value?.sequence &&
      log.value.sequence.status !== "locked"
    ) {
      updateProgress(log.value);
    }
    if (accountRead.status === "fulfilled") {
      if (accountRead.value) set(balanceOf(w));
    } else if (accountRead.reason instanceof InvalidSession)
      throw accountRead.reason;
    if (
      regionRead.status === "rejected" ||
      accountRead.status === "rejected" ||
      log.status === "rejected"
    )
      set({ message: "部分预热检查未完成，开局时重新核验。" });
  }
  async function pausedTick(s: Active) {
    const w = s.client!;
    const [account, ledger] = await Promise.allSettled([refresh(w), list(s)]);
    check(s);
    if (
      account.status === "rejected" &&
      account.reason instanceof InvalidSession
    )
      throw account.reason;
    if (ledger.status === "fulfilled") updateProgress(ledger.value);
    set({
      ...(account.status === "fulfilled" ? balanceOf(w) : {}),
      message:
        account.status === "fulfilled" && ledger.status === "fulfilled"
          ? "新单已暂停，继续同步余额与账本。"
          : "新单已暂停，余额或账本暂时无法同步。",
    });
  }
  async function attemptPreOpen(
    s: Active,
    nextT: number,
    now: number,
  ): Promise<boolean> {
    const p = state.plan!;
    const prePlan = p.preOpen!;
    const resolvedPre = resolvePreOpenPlan(prePlan);
    const w = s.client!;

    // Hard single-round mutex: never evaluate or dispatch a second order once
    // this slot is locked, attempted, completed, or has an unclosed resting GTD.
    if (
      s.preOpenDone === nextT ||
      s.attempted === nextT ||
      s.completed === nextT ||
      (s.gtd && !s.gtd.done)
    ) {
      return false;
    }

    const dSec = -(nextT - now);
    const tau = -dSec;
    if (tau < 1 || tau > resolvedPre.leadSec) return false;

    const scanKey = nextT + ":" + now;
    if (s.preOpenLastScanKey === scanKey) return false;
    s.preOpenLastScanKey = scanKey;
    const isFinalPreSecond = tau <= 1;

    const secRes = s.preOpenFeed?.buildSecBars(nextT, dSec);
    if (!secRes || !secRes.ok) {
      const why = secRes ? secRes.reason : "preopen_feed_unavailable";
      if (isFinalPreSecond || resolvedPre.leadSec <= 3) {
        s.preOpenDone = nextT;
        set({
          message: "盘前腿已降级（" + why + "），等待常规开局回落。",
        });
      }
      return false;
    }

    const ctx =
      s.preOpenCache?.t === nextT
        ? s.preOpenCache
        : await io.preOpenContext(db, nextT).catch(() => null);
    check(s);
    if (state.paused || !ctx || ctx.bars.length !== 60 || seconds() >= nextT)
      return false;
    s.preOpenCache = { t: nextT, bars: ctx.bars, prev: ctx.prev };

    // Missing data is not evidence of zero losses. When the previous slot
    // is still open, require the signal to survive its losing branch. With
    // no pick, both branches preserve the prior and the last missed side.
    const prev = ctx.prev;
    if (
      !prev ||
      prev.t !== nextT - 300 ||
      (prev.source !== "live" && prev.source !== "backfill") ||
      !Number.isFinite(prev.anchor) ||
      prev.anchor <= 0 ||
      !modes.every((mode) => {
        const pick = prev.picks?.[mode];
        return (
          pick &&
          [0, 1, -1].includes(pick.side) &&
          Number.isSafeInteger(pick.prior) &&
          pick.prior >= 0
        );
      })
    )
      return false;

    // Reuse cached per-slot ledger during idle 1Hz scanning (zero REST/DB spam);
    // authoritative reserve still verifies live ledger atomically inside execute().
    const log =
      s.preOpenLogCache?.t === nextT
        ? s.preOpenLogCache.log
        : await list(s).catch(() => null);
    check(s);
    if (state.paused || !log || seconds() >= nextT) return false;
    healthy(s, "ledger");
    if (!updateProgress(log)) return false;
    // Only cache once sequence is ready so settling-to-ready transitions are seen immediately.
    s.preOpenLogCache = { t: nextT, log };
    const seq = log.sequence!;
    if (log.rows.some((row) => row.t === nextT)) {
      s.preOpenDone = nextT;
      s.completed = nextT;
      return true;
    }

    const twapKnown =
      secRes.secBars.reduce(
        (acc, b) => acc + 0.25 * (b.o + b.h + b.l + b.c),
        0,
      ) / secRes.secBars.length;

    const official = prev.official?.side;
    const previousSide = prev.picks[p.mode].side;
    const outcome =
      official === 1 || official === -1
        ? official
        : previousSide === 1
          ? -1
          : 1;
    const spotMeta: StreakMeta = priorStateForOutcome(prev, outcome).context[
      p.mode
    ];

    const prevExecRow = log.rows.find(
      (row) =>
        row.t === nextT - 300 &&
        (row.status === "matched" || row.assumed === true),
    );
    const execMeta = execPriorState(log.rows, nextT, {
      decaySlots: resolvedPre.execStreakDecaySlots,
      prevEst:
        prevExecRow && prev.anchor > 0
          ? {
              t: nextT - 300,
              side: prevExecRow.side,
              anchor: prev.anchor,
              twapKnown,
              tieGuardBp: 2.0,
            }
          : null,
    });
    const activeMeta: StreakMeta =
      resolvedPre.streakSource === "spot"
        ? spotMeta
        : resolvedPre.streakSource === "dual"
          ? mergeDualStreak(spotMeta, execMeta)
          : execMeta;

    const preSignal = preOpenOpening(
      nextT,
      ctx.bars,
      secRes.secBars,
      activeMeta.prior,
      activeMeta,
      {
        earlyDecay:
          resolvedPre.preset === "early20s" ||
          (resolvedPre.preset !== "route1a" && tau > 3),
      },
    );
    if (!preSignal || preSignal.pick.side === 0) {
      if (isFinalPreSecond) s.preOpenDone = nextT;
      return false;
    }
    const side = preSignal.pick.side as Direction;

    const principal = principalFor(p, seq.step);
    if (principal > resolvedPre.maxNotionalCents) {
      s.preOpenDone = nextT;
      set({
        message:
          "盘前本金超出浅深度上限（$" +
          (resolvedPre.maxNotionalCents / 100).toFixed(0) +
          "），等待常规开局回落。",
      });
      return false;
    }

    const readPreBook = async () => {
      const readAt = seconds();
      const left = nextT * 1000 - Date.now();
      if (left <= 0) throw new OrderCondition("盘前提交时段已结束");
      const signal = AbortSignal.timeout(left);
      const b = await (
        s.stream
          ? s.stream.book(readAt, signal, nextT)
          : io.book(readAt, false, signal, undefined, nextT)
      ).catch((error) => {
        throw unavailable(error);
      });
      const err = validateBook(b, seconds(), nextT);
      if (err) throw new QuoteUnavailable(err);
      return b;
    };

    let book: Awaited<ReturnType<typeof loadLiveMarket>>;
    try {
      book = await readPreBook();
      healthy(s, "book");
    } catch (e) {
      if (session !== s || state.paused) return true;
      if (e instanceof QuoteUnavailable && e.skipSlot) {
        s.completed = nextT;
        set({ message: e.message + "，跳过本场。" });
        return true;
      }
      return false;
    }
    check(s);
    if (state.paused || seconds() >= nextT) return false;

    const cost = autoCost(principal, book);
    if (cost > p.daily) {
      stop(
        "第 " +
          seq.step +
          " 笔含费预留 " +
          money(cost) +
          " 高于每日上限 " +
          money(p.daily) +
          "，后台已停止。",
      );
      return true;
    }
    if (p.total !== undefined && state.spent + cost > p.total) {
      stop(totalMessage);
      return true;
    }
    // The ledger checks the day of the target market atomically. At
    // midnight the list returned the previous day, not the new budget.
    const today = nextT >= midnightAfter(now) ? 0 : log.today;
    if (today + cost > p.daily) {
      s.preOpenDone = nextT;
      s.completed = nextT;
      waitForBudget(seconds());
      return true;
    }

    const evaluatedAt = seconds();
    const routed = routePreOpenLiveOrder(
      preSignal,
      book,
      evaluatedAt,
      principal / 100,
      p.limit,
      resolvedPre,
    );
    if (!routed.decision || routed.reason) {
      if (isFinalPreSecond || !routed.retryable) {
        if (isFinalPreSecond) s.preOpenDone = nextT;
        if (routed.reason) set({ message: routed.reason });
      }
      return false;
    }

    // Lock the slot's pre-open window before entering order execution so any
    // dispatch or SpotCancel-driven cancellation strictly prevents duplicate entry.
    s.preOpenDone = nextT;

    const decision = routed.decision;
    const isGtd = decision.route === "gtd";
    if (
      (!isGtd && decision.route !== "fok") ||
      decision.side !== side ||
      decision.postOnly !== isGtd ||
      !decision.recommendedLimitPrice ||
      !(
        decision.recommendedLimitPrice > 0 && decision.recommendedLimitPrice < 1
      ) ||
      (isGtd &&
        decision.recommendedCancelAt !==
          nextT + prePlan.makerCancelAfterOpenSec)
    )
      return false;
    const effLimit = Math.min(
      p.limit,
      Math.round(decision.recommendedLimitPrice * 10000),
    );
    const gtdUntil = isGtd
      ? nextT + prePlan.makerCancelAfterOpenSec
      : undefined;

    let plan: ReturnType<typeof planOrder>;
    try {
      plan = planOrder(
        book,
        evaluatedAt,
        side,
        {
          cost,
          daily: p.daily,
          limit: effLimit,
          preOpen: true,
          ...(isGtd ? { gtd: true as const } : {}),
        },
        principal,
      );
    } catch {
      return false;
    }

    const entry = history.begin(nextT, now, p);
    entry.venue = "coinbase";
    entry.side = side;
    history.event(
      nextT,
      "盘前信号（" +
        prePlan.preset +
        " · " +
        (isGtd ? "PostOnly GTD" : "FOK") +
        " · z=" +
        preSignal.zPre.toFixed(2) +
        "）",
    );

    const order: OrderIntent = {
      cost,
      daily: p.daily,
      limit: p.limit,
      preOpen: true,
      preOpenPlan: prePlan,
      ...(isGtd ? { gtd: true as const, postOnly: true as const } : {}),
      ...(gtdUntil !== undefined ? { gtdUntil } : {}),
      ...(p.evGate ? { evGate: p.evGate } : {}),
      t: nextT,
      venue: "coinbase",
      side,
      mode: p.mode,
      automated: true,
      cycleAfterEight: true,
      requireAI: false,
      account: s.account,
      step: seq.step,
      revision: seq.revision,
      stakes: p.stakes,
      price: plan.price,
      amount: plan.amount,
      shares: plan.shares,
      assetId: plan.assetId,
      conditionId: plan.conditionId,
      version: plan.version,
      negRisk: plan.negRisk,
    };

    let claiming = false;
    let reserved = false;
    let aborted = false;
    let latestBook = book;
    let countryFailure: unknown;
    let walletFailure: unknown;
    const preGuard = () => {
      check(s);
      if (claiming) {
        const issue = openingIssue(s.country, w);
        requirePermission(!issue, issue);
      }
      ensure(
        state.phase === "running" &&
          !state.paused &&
          state.plan === p &&
          w.validUntil &&
          w.validUntil > nextT + gtdGrantThrough,
        "盘前交易授权已变化",
      );
      const cur = seconds();
      if (cur < nextT - resolvedPre.leadSec || cur >= nextT)
        throw new OrderCondition("盘前提交时段已结束");
      if (s.gtd?.t === nextT && s.gtd.cancelRequested)
        throw new OrderCondition("盘前挂单已触发撤单保护");
    };
    // This callback is invoked after the concurrent wallet/region reads
    // and on each signing/dispatch guard, not just at the first reservation.
    const verifyLatestPreOpen = (current = latestBook, cur = seconds()) => {
      preGuard();
      const feed = s.preOpenFeed;
      const snap = feed?.buildSecBars(nextT, dSec);
      const liveSpot = feed?.latestSpot()?.price;
      if (!snap?.ok || !liveSpot)
        throw new OrderCondition("盘前行情或时钟已失效");
      const recheck = routePreOpenLiveOrder(
        preSignal,
        current,
        cur,
        plan.amount,
        p.limit,
        resolvedPre,
      );
      const latest = recheck.decision;
      if (
        !latest ||
        recheck.reason ||
        latest.route !== decision.route ||
        latest.side !== side ||
        latest.postOnly !== isGtd ||
        latest.recommendedLimitPrice === null ||
        !(
          plan.price <= latest.recommendedLimitPrice &&
          plan.price <= p.limit / 10000
        ) ||
        (isGtd && latest.recommendedCancelAt !== gtdUntil)
      )
        throw new OrderCondition(recheck.reason || "盘前路由或限价已变化");
      if (isGtd) {
        const latestAsk = (side === 1 ? current.up : current.down).asks[0]
          ?.price;
        if (!(latestAsk > plan.price))
          throw new OrderCondition("盘前卖一已触及被动限价，拦截以防跨盘");
        if (
          decision.spotCancelAnchor !== null &&
          decision.spotCancelBp !== null &&
          shouldSpotCancel(
            side,
            decision.spotCancelAnchor,
            liveSpot,
            decision.spotCancelBp,
          )
        )
          throw new OrderCondition("盘前现货已反向异动，取消提交");
      }
    };

    const spotCancelGuard: SpotCancelGuard | undefined =
      isGtd &&
      s.preOpenFeed &&
      decision.spotCancelAnchor !== null &&
      decision.spotCancelBp !== null
        ? {
            anchorSpot: decision.spotCancelAnchor,
            thresholdBp: decision.spotCancelBp,
            subscribe: (cb) => s.preOpenFeed!.onSpot((px) => cb(px)),
            onTrigger: () => history.event(nextT, "触发现货反向保护，立即撤单"),
          }
        : undefined;

    try {
      verifyLatestPreOpen();
      checkIntent(order, book, seconds());
      set({ message: "正在盘前复核第 " + seq.step + " 笔订单" });
      const result = await execute(
        w,
        order,
        preGuard,
        s.country,
        {
          region: async () => {
            try {
              const actual = await verifyCountry(s.country);
              healthy(s, "country");
              return actual;
            } catch (e) {
              countryFailure = e;
              throw e;
            }
          },
          deskMarket: async () => {
            latestBook = await readPreBook();
            healthy(s, "book");
            return latestBook;
          },
          ledger: async <T = Ledger>(body: unknown): Promise<T> => {
            const op = (body as { op: string }).op;
            if (op === "reserve") {
              verifyLatestPreOpen();
              ensure(
                p.total === undefined || state.spent + cost <= p.total,
                totalMessage,
              );
              const issue = openingIssue(s.country, w);
              requirePermission(!issue, issue);
              s.attempted = nextT;
              entry.status = "attempted";
              entry.reason = "已进入盘前预留流程";
              set(balanceOf(w));
              let hold: PendingReservation | undefined;
              if (runtime) {
                const nonce = await witnessReservation(db).catch((error) => {
                  health.result("storage", false);
                  throw error;
                });
                verifyLatestPreOpen();
                hold = {
                  nonce,
                  account: s.account,
                  t: nextT,
                  step: seq.step,
                  side,
                  cost,
                  before: state.spent,
                  previous: state.lastOrder,
                };
              }
              const before = state;
              const charged = {
                ...state,
                waiting: undefined,
                spent: state.spent + cost,
                today: today + cost,
                lastOrder: nextT,
                step: undefined,
              };
              checkpoint(s, s.sessionKey, charged, hold);
              set(charged);
              try {
                verifyLatestPreOpen();
                claiming = true;
                const res = await ledger<T>(body, p);
                reserved = true;
                history.claimed(nextT);
                if (session === s && runtime)
                  checkpoint(s, s.sessionKey, state, null);
                return res;
              } catch (error) {
                if (session !== s || reserved) throw error;
                const denied =
                  !claiming || error instanceof ReservationDeclined;
                let verdict: "absent" | "charged" | "review" | undefined;
                if (!denied && hold) {
                  // A lost response is NOT a denial. Read once, never repeat
                  // the INSERT or continue into the exchange submission.
                  verdict = await readReservation(
                    db,
                    OWNER,
                    s.account,
                    before.started!,
                    hold,
                  ).catch(() => "review" as const);
                  if (session !== s) throw error;
                  if (verdict === "charged") history.claimed(nextT);
                  else notify("alert", reservationAlert);
                  if (verdict === "review")
                    set({ reservationWarning: reservationAlert });
                  if (verdict !== "absent")
                    checkpoint(s, s.sessionKey, state, null);
                }
                if (denied || verdict === "absent") {
                  claiming = false;
                  // Never credit the in-memory budget until the rollback is durable.
                  const reverted = {
                    ...before,
                    paused: state.paused,
                    pausedAt: state.pausedAt,
                    reservationWarning:
                      state.reservationWarning ??
                      (verdict === "absent" ? correctedHold : undefined),
                  };
                  checkpoint(s, s.sessionKey, reverted, null);
                  set(reverted);
                }
                throw error;
              }
            }
            ensure(op === "finish", "交易记录操作无效");
            const receipt = body as {
              status: import("../shared/live-order").OrderRow["status"];
              orderId?: string;
            };
            aborted = receipt.status === "aborted";
            try {
              return await ledger<T>(body);
            } finally {
              if (isGtd && s.gtd?.t === nextT)
                s.gtd.response(receipt.status, receipt.orderId);
            }
          },
        },
        {
          verifyPreOpen: verifyLatestPreOpen,
          refresh: async () => {
            try {
              await refresh(w);
              healthy(s, "wallet");
            } catch (e) {
              walletFailure = e;
              throw e;
            }
          },
          dispatch: () => {
            history.dispatched(nextT);
            if (s.stopUser) s.earlyReceipts = new Set();
          },
          beforeGtdPost: async (id, candidate) => {
            verifyLatestPreOpen();
            ensure(
              isGtd && reserved && (!s.gtd || s.gtd.done),
              "上笔挂单尚待核实",
            );
            const tracker = await trackGtd(
              s,
              nextT,
              { id, candidate },
              gtdUntil,
              spotCancelGuard,
            );
            try {
              verifyLatestPreOpen();
            } catch (error) {
              tracker.close();
              throw error;
            }
            s.gtd = tracker;
            set({
              resting: {
                t: nextT,
                until: gtdUntil ?? nextT + prePlan.makerCancelAfterOpenSec,
                price: order.price,
                shares: order.shares,
                filled: 0,
                paid: 0,
                state: "sending",
              },
            });
          },
        },
      );
      check(s);
      s.completed = nextT;
      const assumed = isUncertainReceipt(result.status);
      if (isGtd && assumed) {
        entry.reason =
          "盘前被动挂单已发出，" +
          (spotCancelGuard ? "启用反向撤单保护，" : "") +
          "计划开盘后 " +
          prePlan.makerCancelAfterOpenSec +
          "s 撤单";
        history.event(nextT, entry.reason);
        if (!state.paused) set({ message: entry.reason });
        return true;
      }
      if (assumed) observeReceipt(s, nextT, result.orderId);
      entry.reason = assumed
        ? "盘前回执未确认，按已成交计算，本场不重发"
        : "盘前" + receiptLabels[result.status];
      history.event(nextT, entry.reason);
      if (result.status === "matched" || assumed) {
        notify(
          "trade",
          assumed
            ? "盘前订单回执未确认，按已成交计算"
            : "盘前订单已成交，等待结算",
        );
      }
      set({ message: entry.reason });
      return true;
    } catch (error) {
      if (session !== s) return true;
      const attempted = s.attempted === nextT || reserved;
      if (attempted) {
        s.completed = nextT;
        if (claiming && !aborted && !isGtd) observeReceipt(s, nextT);
        if (claiming && !reserved) notify("alert", reservationAlert);
      }
      if (
        error instanceof InvalidSession ||
        walletFailure instanceof InvalidSession ||
        expired(s) ||
        invalidGrant(s)
      ) {
        releaseGrant("交易会话已失效，等待原账户重新授权。");
        return true;
      }
      if (state.paused) return true;
      const denial = openingIssue(s.country, w);
      const permission =
        countryFailure instanceof PermissionFailure ||
        countryFailure instanceof RegionError ||
        error instanceof PermissionFailure ||
        error instanceof RegionError ||
        !!denial;
      const limited =
        error instanceof WalletRateLimit ||
        walletFailure instanceof WalletRateLimit ||
        (countryFailure instanceof NetworkPause && countryFailure.rateLimited);
      if (permission || limited) {
        s.completed = nextT;
        if (permission) {
          entry.reason = message(
            countryFailure ?? error,
            denial || "盘前交易权限核验未通过",
          );
          set({ waiting: "permission", message: entry.reason });
        } else {
          entry.reason = "盘前账户或地区接口请求受限，跳过本场";
          const stage = countryFailure ? "country" : "wallet";
          failedRead(s, stage, entry.reason);
          fault(s, stage, nextT + 355);
        }
        history.finish(entry.reason);
        return true;
      }
      if (error instanceof InsufficientFunds) {
        stop("可用余额不足，后台已停止。");
        return true;
      }
      if (attempted) {
        entry.reason = aborted
          ? "盘前已预留但未发送，保留额度，本场不重发"
          : error instanceof ReservationDeclined
            ? "盘前预留未获准，本场不重试"
            : "盘前预留或回执待核对，本场不重发";
        history.event(nextT, entry.reason);
        set({ message: entry.reason });
        return true;
      }
      if (
        error instanceof OrderCondition ||
        error instanceof QuoteExpired ||
        (error instanceof QuoteUnavailable && !error.skipSlot)
      ) {
        entry.reason = "盘前提交前撤回：" + error.message + "，回落常规开局";
        history.finish(entry.reason);
        set({ message: entry.reason });
        return false;
      }
      // Unknown failures, including SDK errors, are not a second entry window.
      s.completed = nextT;
      entry.reason = "盘前账户或交易核验未通过，跳过本场";
      history.finish(entry.reason);
      failedRead(s, countryFailure ? "country" : "wallet", entry.reason);
      return true;
    }
  }
  async function tick(s: Active) {
    if (session !== s || busy) return;
    clearTimeout(priceTimer);
    const previousMessage = state.message;
    // Only safe reads may be retried within an opening. A reservation
    // attempt always consumes this slot, including a lost response.
    nextCheck = undefined;
    let entry: OpeningCheck | undefined;
    let firstBook: ReturnType<typeof beginBook> | undefined;
    let checkingLedger = true,
      claiming = false,
      reserved = false,
      aborted = false,
      orderGtd = false,
      walletFailure: unknown,
      countryFailure: unknown,
      quoteFailure: QuoteUnavailable | undefined;
    busy = true;
    const now = seconds(),
      t = slot(now),
      until = state.plan?.late?.until ?? openingEnd,
      cutoff = t + until,
      missedDeadline = "核验完成时已过 " + until + " 秒";
    const cutoffResult = (row: OpeningCheck, reason: string) => {
      const diagnosis = history.cutoffReason(t, cutoff);
      if (diagnosis) {
        history.event(t, reason);
        row.reason = diagnosis + "，末次核验跨过 " + until + " 秒截止时间";
        missed = undefined;
      } else {
        row.reason = reason;
        if (row.side) missed = t;
      }
      set({ message: row.reason + "，跳过本场。" });
    };
    try {
      check(s);
      const p = state.plan!,
        w = s.client!;
      const polling = pollInterval(s, now);
      const queued = s.priceWatch?.queued;
      const woke =
        queued && Date.now() - queued.at < 2500 && mayWake(s, t, queued.price);
      if (s.priceWatch?.t !== t || now >= cutoff) s.priceWatch = undefined;
      else {
        s.priceWatch.queued = undefined;
        s.priceWatch.ask = undefined;
      }
      if (state.paused) {
        await pausedTick(s);
        return;
      }
      if (now >= cutoff || (missed !== undefined && missed !== t))
        finishOpening();
      if (state.resumeAt) {
        if (now < state.resumeAt) return;
        notify("service", "已跨日，重新核验额度");
        // Re-read today's authoritative amount on the next opening. Preserve
        // previous fills, the cumulative cap and the actual next step.
        set({
          resumeAt: undefined,
          today: undefined,
          message: "已跨日，正在重新核对额度和档位",
        });
      }
      if (now - t >= 240 && runtime?.prewarm) {
        await prewarm(s, t + 300, now);
        check(s);
        if (state.paused) return;
      }
      const prePlan = p.preOpen;
      const nextT = t + 300;
      if (
        runtime?.prewarm &&
        prePlan?.enabled &&
        !state.waiting &&
        (!s.gtd || s.gtd.done) &&
        now >= nextT - prePlan.leadSec &&
        now < nextT &&
        nextT >= state.first! &&
        nextT + gtdGrantThrough < s.expires &&
        s.preOpenDone !== nextT &&
        s.attempted !== nextT &&
        s.completed !== nextT
      ) {
        const preHandled = await attemptPreOpen(s, nextT, now);
        if (preHandled) return;
        check(s);
        if (state.paused) return;
      }
      if (t < state.first! || now + 10 >= s.expires) return;
      if (
        (p.gtd || p.hybrid) &&
        s.expires <= t + gtdGrantThrough &&
        now < t + openingEnd
      )
        return releaseGrant("授权无法覆盖挂单有效期，请重新授权。");
      if (s.failureSlot !== t) {
        s.failureSlot = t;
        s.failures = 0;
      }
      if (now >= cutoff || s.completed === t || s.attempted === t) {
        finishOpening();
        // Leave room for the 7.5 s official-result deadline (twice if a
        // budget day rolls over). Don't delay the next opening's first read.
        if (
          now - t <= 280 &&
          state.lastOrder &&
          state.lastOrder < t &&
          state.step === undefined
        ) {
          const log = await list(s);
          check(s);
          healthy(s, "ledger");
          updateProgress(log);
        }
        if (now - t >= openingEnd) await probe(s, now);
        return;
      }
      if (now - t < 2) return;
      const fbHybrid = effectiveFallbackHybrid(p);
      const fbEvGate = effectiveFallbackEvGate(p);
      const trace = traceFor(s, t);
      trace.stopSampler();
      clock?.opening(t);
      entry = history.begin(t, now, p);
      entry.speed = trace.data;
      if (
        runtime?.prewarm &&
        (entry.checks === 1 || polling !== undefined) &&
        !s.faults?.size &&
        !state.waiting
      )
        firstBook = beginBook(s);
      const prior = s.priceWatch;
      // Accelerate public prices, not every upstream API. Between regular
      // checks a negative book can only defer work. Any possible order must
      // still pass a fresh strategy, ledger, age, budget and dispatch check.
      if (
        prior &&
        firstBook &&
        polling &&
        !woke &&
        performance.now() - prior.fullAt < 2500
      ) {
        prior.after = Date.now() + 500;
        const sample = await firstBook.use();
        check(s);
        if (state.paused) return;
        if (seconds() >= cutoff) {
          cutoffResult(entry, "取得盘口时已过 " + until + " 秒");
          return;
        }
        if (sample) {
          const { value, ms, at } = sample;
          try {
            const checkTime = seconds();
            if (fbHybrid && prior.round) {
              const routed = routeLiveOrder(
                prior.round,
                p.mode,
                value,
                checkTime,
                prior.principal / 100,
                p.limit,
                { evGate: fbEvGate },
              );
              if (routed.reason) {
                if (routed.retryable) throw new OrderCondition(routed.reason);
                throw Error(routed.reason);
              }
            } else {
              const quick = planOrder(
                value,
                checkTime,
                prior.side,
                {
                  cost: autoCost(prior.principal, value),
                  daily: p.daily,
                  limit: p.limit,
                  late: p.late,
                },
                prior.principal,
              );
              if (prior.round)
                checkEvGate(
                  prior.round,
                  p.mode,
                  value,
                  checkTime,
                  quick.amount,
                  p.limit,
                  { evGate: fbEvGate },
                );
            }
          } catch (error) {
            if (error instanceof OrderCondition) {
              prior.ask = (prior.side === 1 ? value.up : value.down).asks[0]
                ?.price;
              prior.slow = ms >= 1000;
              trace.book(value, prior.side, prior.principal, at);
              history.quote(t, value, p, prior.side, ms);
              entry.reason = error.message;
              set({ message: entry.reason });
              return;
            }
          }
        }
      }
      const previousSide = entry.side;
      const readStart = performance.now();
      if (woke) history.event(t, "收到实时价格提醒，重新核验");
      // The extended window follows the original opening, even if the
      // automatic source would otherwise change before a later check.
      const pinned = s.opening?.t === t ? s.opening : undefined;
      const report: {
        reason?: "pending" | "abstain" | "stale" | "unavailable";
        venue?: ReviewVenue;
      } = {};
      const resolvedPreForFb = p.preOpen?.enabled
        ? resolvePreOpenPlan(p.preOpen)
        : null;
      const useExecStreak =
        resolvedPreForFb !== null && resolvedPreForFb.streakSource !== "spot";

      let records: PromiseSettledResult<Ledger>;
      let streakPolicy: StreakOverridePolicy | null = null;
      let resultSignal: PromiseSettledResult<
        Awaited<ReturnType<typeof io.signal>>
      >;
      const readSignal = () =>
        health
          .read(
            "signal",
            () =>
              io.signal(
                db,
                pinned?.venue ?? p.source,
                p.mode,
                now,
                (reason, venue) => Object.assign(report, { reason, venue }),
                until,
                streakPolicy,
              ),
            () => report.reason !== "unavailable" && report.reason !== "stale",
          )
          .then((sig) => {
            const adjSig =
              sig?.round && streakPolicy
                ? {
                    ...sig,
                    round: reEvaluateOpeningPick(
                      sig.round,
                      p.mode,
                      streakPolicy.source === "dual"
                        ? mergeDualStreak(
                            sig.round.streakMeta?.[p.mode],
                            streakPolicy.execMeta,
                          )
                        : streakPolicy.execMeta,
                    ),
                  }
                : sig;
            if (adjSig?.round && adjSig.round.picks[p.mode]?.side === 0) {
              report.reason = "abstain";
              report.venue = adjSig.venue;
              if (session === s && !state.paused && !trace.data.standard)
                trace.standard(adjSig.venue, 0);
              return null;
            }
            if (session === s && !state.paused && !trace.data.standard) {
              const side = adjSig?.round.picks[p.mode]?.side;
              if (
                adjSig &&
                adjSig.round.t === t &&
                adjSig.round.source === "live" &&
                (p.source === "auto" || adjSig.venue === p.source) &&
                (side === 1 || side === -1 || side === 0)
              ) {
                trace.standard(adjSig.venue, side);
                if (side)
                  history.event(
                    t,
                    side === 1 ? "开局信号看涨" : "开局信号看跌",
                    performance.now() - readStart,
                  );
              } else if (!adjSig && report.reason === "abstain" && report.venue)
                trace.standard(report.venue, 0);
            }
            return adjSig;
          });

      if (useExecStreak) {
        try {
          const val = await list(s);
          records = { status: "fulfilled", value: val };
          streakPolicy = {
            source: resolvedPreForFb.streakSource,
            execMeta: execPriorState(val.rows, t, {
              decaySlots: resolvedPreForFb.execStreakDecaySlots,
            }),
          };
        } catch (reason) {
          records = { status: "rejected", reason };
        }
        [resultSignal] = await Promise.allSettled([readSignal()]);
      } else {
        [records, resultSignal] = await Promise.allSettled([
          list(s),
          readSignal(),
        ]);
      }
      check(s);
      if (state.paused) return;
      const signal =
        resultSignal.status === "fulfilled" ? resultSignal.value : null;
      if (signal && signal.round.t === t && signal.round.source === "live") {
        const direction = signal.round.picks[p.mode]?.side;
        if (
          pinned &&
          (signal.venue !== pinned.venue || direction !== pinned.side)
        ) {
          entry.reason = "原开局来源或方向已变化，不切换信号";
          set({ message: entry.reason });
          return;
        }
        if (
          p.late &&
          !pinned &&
          (p.source === "auto" || p.source === signal.venue) &&
          (direction === 1 || direction === -1)
        )
          s.opening = { t, venue: signal.venue, side: direction };
        entry.venue = signal.venue;
        entry.side =
          direction === 1 || direction === -1 ? direction : undefined;
      } else if (report.venue && !entry.side) entry.venue = report.venue;
      const unavailable =
        resultSignal.status === "rejected" || report.reason === "unavailable";
      if (unavailable) {
        s.signalVenue = pinned?.venue ?? report.venue;
        fault(s, "signal");
      }
      if (records.status === "rejected") fault(s, "ledger");
      if (
        !unavailable &&
        (signal || report.reason === "pending" || report.reason === "abstain")
      )
        healthy(s, "signal");
      if (records.status === "rejected") throw records.reason;
      const log = records.value;
      healthy(s, "ledger");
      if (!updateProgress(log)) {
        missed = undefined;
        entry.reason =
          log.sequence?.status === "locked"
            ? "上笔档位锁定，等待核对"
            : "上笔官方结果尚未核实，无法确定下一档";
        return;
      }
      checkingLedger = false;
      if (slot(seconds()) !== t || seconds() >= cutoff) {
        cutoffResult(entry, "开局或上笔" + missedDeadline);
        return;
      }
      const seq = log.sequence!;
      if (log.rows.some((row) => row.t === t)) {
        missed = undefined;
        s.completed = t;
        entry.reason = "本场已有提交记录，不重复尝试";
        set({ message: "本场已有记录，等待下一场" });
        return;
      }
      if (unavailable) {
        entry.reason = "所选开局行情暂不可用";
        failedRead(s, "signal", entry.reason + "，仅在开局窗口内重试。");
        return;
      }
      if (!signal || (p.source !== "auto" && p.source !== signal.venue)) {
        entry.reason = signal
          ? "实际来源与所选来源不一致"
          : report.reason === "abstain"
            ? "策略观望，本场没有交易信号"
            : report.reason === "stale"
              ? "行情不够新或缺少实时开局"
              : "尚未取得所选来源的实时开局";
        if (report.reason === "abstain") {
          missed = undefined;
          s.completed = t;
        }
        set({ message: entry.reason });
        return;
      }
      const { round, venue } = signal;
      const issue = signalError(round, p.mode, seconds(), false, until);
      const side = round.picks[p.mode]?.side;
      if (issue || !side || round.t !== t) {
        entry.reason = issue || "信号或场次已变化，跳过本场";
        set({ message: entry.reason });
        return;
      }
      if (entry.side !== previousSide)
        history.event(t, "账本就绪，使用第 " + seq.step + " 笔");
      const principal = principalFor(p, seq.step);
      const shareUnits = p.shareSteps?.[seq.step - 1];
      entry.reason = "正在核验 Polymarket 盘口";
      if (s.priceWatch?.t !== t || s.priceWatch.side !== side)
        s.priceWatch = {
          t,
          side,
          round,
          after: 0,
          fullAt: readStart,
          principal,
        };
      const watch = s.priceWatch;
      watch.round = round;
      watch.fullAt = readStart;
      watch.principal = principal;
      watch.after = Date.now() + 500;
      const quote = async (first = false) => {
        const prepared = first && firstBook ? await firstBook.use() : null;
        check(s);
        ensure(!state.paused && seconds() < cutoff, "已暂停或过了下单时段");
        const start = performance.now();
        const current = prepared?.value ?? (await freshBook());
        if (session === s && !state.paused && seconds() < cutoff) {
          watch.ask = (side === 1 ? current.up : current.down).asks[0]?.price;
          watch.slow = (prepared?.ms ?? performance.now() - start) >= 1000;
          trace.book(
            current,
            side,
            shareUnits ?? principal,
            prepared?.at ?? Date.now() / 1000,
          );
          history.quote(
            t,
            current,
            p,
            side,
            prepared?.ms ?? performance.now() - start,
          );
        }
        return current;
      };
      const book = await quote(true);
      check(s);
      if (state.paused) return;
      if (slot(seconds()) !== t || seconds() >= cutoff) {
        cutoffResult(entry, "取得盘口时已过 " + until + " 秒");
        return;
      }
      const cost = autoCost(principal, book);
      if (cost > p.daily) {
        entry.reason = "本档含费预留高于每日上限";
        return stop(
          "第 " +
            seq.step +
            " 笔含费预留 " +
            money(cost) +
            " 高于每日上限 " +
            money(p.daily) +
            "，后台已停止。",
        );
      }
      if (p.total !== undefined && state.spent + cost > p.total) {
        entry.reason = totalMessage;
        return stop(totalMessage);
      }
      if (log.today + cost > p.daily) {
        missed = undefined;
        entry.reason = "今日剩余额度不足";
        s.completed = t;
        waitForBudget(now);
        return;
      }
      let plan: ReturnType<typeof planOrder>;
      let gtdUntil: number | undefined;
      orderGtd = !!p.gtd;
      try {
        const evaluatedAt = seconds();
        if (fbHybrid) {
          const routed = routeLiveOrder(
            round,
            p.mode,
            book,
            evaluatedAt,
            principal / 100,
            p.limit,
            { evGate: fbEvGate },
          );
          const decision = routed.decision;
          if (
            routed.reason ||
            (decision?.route !== "fok" && decision?.route !== "gtd")
          ) {
            if (routed.retryable) throw new OrderCondition(routed.reason);
            throw Error(routed.reason || "混合路由核验未通过");
          }
          if (decision.route === "gtd") {
            const price = decision.recommendedLimitPrice;
            const ttl = decision.recommendedTtlSec;
            if (
              price === null ||
              !(price > 0 && price < 1) ||
              ttl === null ||
              !Number.isInteger(ttl) ||
              ttl <= 0
            )
              throw Error("混合路由缺少有效被动限价或撤单时间");
            orderGtd = true;
            const makerLimit = Math.min(p.limit, Math.round(price * 10000));
            gtdUntil = Math.min(t + 180, evaluatedAt + ttl);
            plan = planOrder(
              book,
              evaluatedAt,
              side,
              { cost, daily: p.daily, limit: makerLimit, gtd: true },
              principal,
            );
          } else {
            orderGtd = false;
            plan = planOrder(
              book,
              evaluatedAt,
              side,
              { cost, daily: p.daily, limit: p.limit },
              principal,
            );
          }
        } else {
          plan = planOrder(
            book,
            evaluatedAt,
            side,
            {
              cost,
              daily: p.daily,
              limit: p.limit,
              ...(p.gtd ? { gtd: true as const } : {}),
              ...(p.late ? { late: p.late } : {}),
            },
            principal,
            shareUnits,
          );
          checkEvGate(round, p.mode, book, evaluatedAt, plan.amount, p.limit, {
            evGate: fbEvGate,
            gtd: p.gtd,
          });
        }
      } catch (error) {
        healthy(s, "book");
        missed = undefined;
        if (!(error instanceof OrderCondition)) s.priceWatch = undefined;
        entry.reason =
          error instanceof OrderCondition
            ? error.message
            : "最小份数、金额、净期望或盘口条件未满足";
        set({ message: entry.reason });
        return;
      }
      const order: OrderIntent = {
        cost,
        daily: p.daily,
        limit: p.limit,
        ...(orderGtd ? { gtd: true as const } : {}),
        ...(p.hybrid ? { hybrid: true as const } : {}),
        ...(gtdUntil !== undefined ? { gtdUntil } : {}),
        ...(p.late ? { late: p.late } : {}),
        ...(p.evGate ? { evGate: p.evGate } : {}),
        t,
        venue,
        side,
        mode: p.mode,
        automated: true,
        cycleAfterEight: true,
        requireAI: false,
        account: s.account,
        step: seq.step,
        revision: seq.revision,
        stakes: p.stakes,
        ...(p.shareSteps ? { shareSteps: p.shareSteps } : {}),
        price: plan.price,
        amount: plan.amount,
        shares: plan.shares,
        assetId: plan.assetId,
        conditionId: plan.conditionId,
        version: plan.version,
        negRisk: plan.negRisk,
      };
      const guard = () => {
        check(s);
        if (claiming) {
          const issue = openingIssue(s.country, w);
          requirePermission(!issue, issue);
        }
        ensure(
          state.phase === "running" &&
            !state.paused &&
            w.validUntil &&
            w.validUntil > seconds() + 5 &&
            seconds() - t >= 2 &&
            seconds() < cutoff &&
            (gtdUntil === undefined || seconds() < gtdUntil) &&
            !signalError(round, p.mode, seconds(), false, until) &&
            round.picks[p.mode].side === side,
          "交易时段、授权或信号已变化",
        );
      };
      guard();
      checkIntent(order, book, seconds());
      set({ message: "正在复查并提交第 " + seq.step + " 笔" });
      entry.reason = "正在复查账户、地区和盘口";
      let latestBook = book;
      const guardStart = performance.now();
      const result = await execute(
        w,
        order,
        guard,
        s.country,
        {
          region: async () => {
            // Keep a concurrent denial visible even if the SDK normalizes
            // the error or a simultaneous public read also fails.
            try {
              const actual = await verifyCountry(s.country);
              healthy(s, "country");
              return actual;
            } catch (error) {
              countryFailure = error;
              throw error;
            }
          },
          deskMarket: async () => {
            // Record a public data failure so a verified pre-dispatch abort
            // can skip the slot without losing the configured budget.
            try {
              latestBook = await quote();
              healthy(s, "book");
              return latestBook;
            } catch (e) {
              if (e instanceof QuoteUnavailable) quoteFailure = e;
              throw e;
            }
          },
          ledger: async <T = Ledger>(body: unknown): Promise<T> => {
            const op = (body as { op: string }).op;
            if (op === "reserve") {
              guard();
              if (p.late) checkIntent(order, latestBook, seconds());
              checkOrderEv(round, order, latestBook, seconds(), fbEvGate);
              ensure(
                p.total === undefined || state.spent + cost <= p.total,
                totalMessage,
              );
              const issue = openingIssue(s.country, w);
              requirePermission(!issue, issue);
              s.priceWatch = undefined;
              history.event(
                t,
                "账户、地区和盘口复核通过，开始预留",
                performance.now() - guardStart,
              );
              s.attempted = t;
              missed = undefined;
              set(balanceOf(w));
              s.faults?.clear();
              entry!.status = "attempted";
              entry!.reason = "已进入预留流程，请核对提交记录";
              s.failures = 0;
              // Link this precharge to this SQLite file before saving it.
              // Stop, pause or expiry may invalidate the run across any await.
              let hold: PendingReservation | undefined;
              if (runtime) {
                const nonce = await witnessReservation(db).catch((error) => {
                  health.result("storage", false);
                  throw error;
                });
                guard();
                if (p.late) checkIntent(order, latestBook, seconds());
                checkOrderEv(round, order, latestBook, seconds(), fbEvGate);
                hold = {
                  nonce,
                  account: s.account,
                  t,
                  step: seq.step,
                  side,
                  cost,
                  before: state.spent,
                  previous: state.lastOrder,
                };
              }
              const before = state;
              const charged = {
                ...state,
                waiting: undefined,
                spent: state.spent + cost,
                today: log.today + cost,
                lastOrder: t,
                step: undefined,
              };
              checkpoint(s, s.sessionKey, charged, hold);
              set(charged);
              try {
                guard();
                claiming = true;
                const result = await ledger<T>(body, p);
                reserved = true;
                history.claimed(t);
                // Never let a dispatch start with an unresolved marker on disk.
                if (session === s && runtime)
                  checkpoint(s, s.sessionKey, state, null);
                return result;
              } catch (error) {
                if (session !== s || reserved) throw error;
                const denied =
                  !claiming || error instanceof ReservationDeclined;
                let verdict: "absent" | "charged" | "review" | undefined;
                if (!denied && hold) {
                  // A lost response is NOT a denial. Read once, never repeat
                  // the INSERT or continue into the exchange submission.
                  verdict = await readReservation(
                    db,
                    OWNER,
                    s.account,
                    before.started!,
                    hold,
                  ).catch(() => "review" as const);
                  if (session !== s) throw error;
                  if (verdict === "charged") history.claimed(t);
                  else notify("alert", reservationAlert);
                  if (verdict === "review")
                    set({ reservationWarning: reservationAlert });
                  if (verdict !== "absent")
                    checkpoint(s, s.sessionKey, state, null);
                }
                if (denied || verdict === "absent") {
                  claiming = false;
                  // Never credit the in-memory budget until the rollback is durable.
                  const reverted = {
                    ...before,
                    paused: state.paused,
                    pausedAt: state.pausedAt,
                    reservationWarning:
                      state.reservationWarning ??
                      (verdict === "absent" ? correctedHold : undefined),
                  };
                  checkpoint(s, s.sessionKey, reverted, null);
                  set(reverted);
                }
                throw error;
              }
            }
            // Finalizing an existing claim is required even after an emergency stop.
            ensure(op === "finish", "交易记录操作无效");
            const receipt = body as {
              status: import("../shared/live-order").OrderRow["status"];
              orderId?: string;
            };
            aborted = receipt.status === "aborted";
            try {
              return await ledger<T>(body);
            } finally {
              if (orderGtd && s.gtd?.t === t)
                s.gtd.response(receipt.status, receipt.orderId);
            }
          },
        },
        {
          evGateOverride: fbEvGate,
          refresh: async () => {
            try {
              await refresh(w);
            } catch (error) {
              walletFailure = error;
              throw error;
            }
            if (
              session === s &&
              Number.isFinite(w.balance) &&
              w.balance >= 0 &&
              !openingIssue(s.country, w)
            )
              healthy(s, "wallet");
          },
          dispatch: () => {
            trace.dispatch();
            history.dispatched(t);
            if (s.stopUser) s.earlyReceipts = new Set();
          },
          beforeGtdPost: async (id, candidate) => {
            guard();
            ensure(
              orderGtd && reserved && (!s.gtd || s.gtd.done),
              "上笔挂单尚待核实",
            );
            const tracker = await trackGtd(s, t, { id, candidate }, gtdUntil);
            try {
              guard();
            } catch (error) {
              tracker.close();
              throw error;
            }
            s.gtd = tracker;
            set({
              resting: {
                t,
                until: gtdUntil ?? t + 180,
                price: order.price,
                shares: order.shares,
                filled: 0,
                paid: 0,
                state: "sending",
              },
            });
          },
        },
        round,
      );
      check(s);
      s.completed = t;
      const assumed = isUncertainReceipt(result.status);
      if (orderGtd && assumed) {
        entry.reason = p.hybrid
          ? "混合路由被动限价单已发出，核对成交与短时撤单"
          : "限价挂单已发出，核对成交与剩余挂单";
        history.event(t, entry.reason);
        if (!state.paused)
          set({ message: "已提交限价挂单，等待平台核验。本场不重发。" });
        return;
      }
      if (assumed) observeReceipt(s, t, result.orderId);
      entry.reason = assumed
        ? "回执未确认，按已成交计算，不重复下单"
        : receiptLabels[result.status];
      history.event(t, entry.reason);
      if (result.status !== "matched" && !assumed) {
        notify("trade", "自动订单未成交，本场不重试");
        const reason = receiptLabels[result.status] || "订单未确认";
        if (p.total !== undefined && state.spent >= p.total)
          return stop(reason + "，" + totalMessage);
        set({ message: reason + "，本场不重试，等待下一场重新核验。" });
        return;
      }
      // The reservation has already charged this slot. Preserve the actual
      // receipt and let official settlement determine the next stake.
      notify(
        "trade",
        assumed
          ? "自动订单回执未确认，按已成交计算"
          : "自动订单已成交，等待结算",
      );
      const receipt =
        "第 " +
        seq.step +
        " 笔" +
        (assumed ? "回执未确认，按已成交计算" : "已成交");
      if (p.total !== undefined && state.spent >= p.total) {
        stop(receipt + "，已达累计上限，后台已停止。请核对平台结果。");
        return;
      }
      set({ message: receipt + "，等待官方结果" });
    } catch (e) {
      if (session !== s) return;
      if (claiming && !aborted && !orderGtd) observeReceipt(s, t);
      if (state.paused) {
        if (entry && aborted) entry.reason = "已暂停，本场未发送";
        if (e instanceof InvalidSession || invalidGrant(s) || expired(s))
          releaseGrant("会话失效，仍暂停新单，请重新授权。");
        return;
      }
      const w = s.client!;
      const p = state.plan!;
      if (p.total !== undefined && state.spent >= p.total)
        return stop("本场含费预留已达累计上限，后台已停止。请核对平台记录。");
      if (expired(s)) return releaseGrant(expiryMessage);
      if (e instanceof InvalidSession || invalidGrant(s))
        return releaseGrant("交易会话已失效，等待原账户重新授权。");

      const denial = openingIssue(s.country, w);
      const permission =
        countryFailure instanceof PermissionFailure ||
        countryFailure instanceof RegionError ||
        e instanceof PermissionFailure ||
        e instanceof RegionError ||
        !!denial;
      const attempted = s.attempted === t;
      const limited =
        e instanceof WalletRateLimit ||
        (countryFailure instanceof NetworkPause && countryFailure.rateLimited);
      // checkedReads selects one primary error. Keep concurrent transient
      // failures too; a successful probe must not erase unrelated failures.
      if (!permission) {
        const due =
          limited || quoteFailure?.skipSlot ? t + 355 : seconds() + 30;
        if (
          walletFailure instanceof NetworkPause ||
          walletFailure instanceof WalletRateLimit
        )
          fault(s, "wallet", due);
        if (countryFailure instanceof NetworkPause) fault(s, "country", due);
        if (quoteFailure && !quoteFailure.skipSlot) fault(s, "book", due);
      }
      const closing = seconds() >= cutoff;
      if (
        entry?.side &&
        !permission &&
        !(e instanceof InsufficientFunds) &&
        !(e instanceof OrderCondition) &&
        !(e instanceof ReservationDeclined) &&
        (!attempted || aborted || (!claiming && !reserved && !entry.sentAt))
      )
        missed = t;
      if (
        entry &&
        closing &&
        !attempted &&
        !permission &&
        !limited &&
        e instanceof LocalFailure
      ) {
        cutoffResult(entry, missedDeadline);
        return;
      }
      if (!permission && !attempted && !limited) {
        if (e instanceof OrderCondition) {
          healthy(s, "book");
          missed = undefined;
          // Keep the latest WS wake that arrived while the guard was busy.
          if (entry) entry.reason = "提交前复查时" + e.message;
          set({ message: "提交前复查时" + e.message });
          return;
        }
        if (e instanceof QuoteUnavailable || e instanceof QuoteExpired) {
          if (entry) entry.reason = e.message;
          if (e instanceof QuoteUnavailable && e.skipSlot) {
            s.completed = t;
            if (s.faults?.has("book")) fault(s, "book", t + 355);
            set({ message: e.message + "，跳过本场。" });
          } else
            failedRead(
              s,
              "book",
              e.message + (closing ? "，已过本场窗口。" : "，等待新报价。"),
            );
          return;
        }
        if (e instanceof NetworkPause && !e.rateLimited) {
          const stage = countryFailure ? "country" : "wallet";
          if (entry) entry.reason = interruptions[stage];
          failedRead(s, stage, interruptions[stage]);
          return;
        }
        if (checkingLedger) {
          if (entry) entry.reason = "无法读取交易记录或档位";
          failedRead(s, "ledger", "无法读取交易记录或档位，等待自动复查。");
          return;
        }
      }
      // Only a verified, freshly read balance can stop the run.
      if (!permission && e instanceof InsufficientFunds) {
        if (entry) entry.reason = "可用余额不足";
        return stop("可用余额不足，后台已停止。");
      }
      if (claiming && !reserved) notify("alert", "预留结果未确认，本场不重试");
      if (entry || attempted) s.completed = t;
      const detail = limited
        ? "账户或地区接口请求受限（HTTP 429）"
        : message(
            countryFailure ?? e,
            denial || (closing ? missedDeadline : "账户或提交前核验未通过"),
          );
      const reason =
        claiming && !reserved
          ? "预留结果未确认，保留本次额度，本场不重试，等待下一场核验。"
          : aborted && quoteFailure && !permission
            ? quoteFailure.message + "，本场未发送，保留预留额度，等待下一场。"
            : (aborted ? "本场未发送，" : "") +
              detail +
              (entry ? "，跳过本场，等待下一场重新核验。" : "，等待自动复查。");
      if (entry) entry.reason = reason;
      if (permission) {
        missed = undefined;
        set({ waiting: "permission", message: reason });
      } else if (limited) {
        failedRead(
          s,
          e instanceof WalletRateLimit ? "wallet" : "country",
          reason,
        );
        fault(s, e instanceof WalletRateLimit ? "wallet" : "country", t + 355);
      } else if (e instanceof ReservationDeclined) {
        set({ message: reason });
      } else if (
        aborted &&
        (e instanceof OrderCondition || e instanceof QuoteExpired)
      ) {
        const detail = e.message + "，本场未发送，保留预留额度，等待下一场。";
        if (entry) entry.reason = detail;
        set({ message: detail });
      } else if (attempted) {
        const stage = !aborted
          ? "ledger"
          : countryFailure
            ? "country"
            : quoteFailure
              ? "book"
              : "wallet";
        failedRead(s, stage, reason);
        // A ledger read cannot prove that an ambiguous submission succeeded.
        if (!aborted) fault(s, stage, Infinity);
        else if (quoteFailure?.skipSlot) fault(s, stage, t + 355);
      } else {
        failedRead(s, "wallet", reason);
        // Unexpected SDK errors consume this window. Retry only a read later.
        fault(s, "wallet", Math.max(t + 90, seconds() + 30));
      }
    } finally {
      s.earlyReceipts = undefined;
      firstBook?.cancel();
      busy = false;
      if (session === s) {
        // Wait for every parallel check to settle before announcing recovery.
        if (
          state.waiting === "network" &&
          s.faults?.size === 0 &&
          !state.paused
        )
          set({
            waiting: undefined,
            message:
              state.message === previousMessage
                ? "数据核验已恢复，按原计划监测开局。"
                : state.message,
          });
        if (entry) {
          entry.at = Math.max(entry.at, seconds());
          history.event(t, entry.reason);
          if (state.paused) history.finish("已暂停新单");
          else if (
            s.completed === t ||
            s.attempted === t ||
            seconds() >= cutoff
          )
            finishOpening();
        }
        schedule(s);
      }
    }
  }
  function updateProgress(log: Ledger) {
    const seq = log.sequence;
    ensure(seq, "无法读取自动交易进度");
    set({
      today: log.today,
      step: seq.status === "ready" ? seq.step : undefined,
    });
    if (seq.status !== "ready") {
      set({ message: sequenceNote(seq) });
      return false;
    }
    if (state.lastOrder && seq.t === state.lastOrder && seq.winner) {
      if (notifiedSettlement !== seq.t) {
        notifiedSettlement = seq.t;
        notify(
          "trade",
          seq.side === seq.winner
            ? "上笔命中，回到首档"
            : "上笔未命中，已更新档位",
        );
      }
      set({
        message:
          (seq.assumed ? "按已成交计算，" : "") +
          (seq.side === seq.winner ? "命中" : "本笔未命中") +
          "，下一笔为第 " +
          seq.step +
          " 笔",
      });
    }
    return true;
  }
  function restore(saved: RunRecord) {
    const {
      owner,
      wallet,
      country,
      previousClock,
      end,
      address,
      started,
      spent,
      lastOrder,
    } = saved;
    const plan = copyPlan(saved.plan);
    renewal = { owner, wallet, country, previousClock };
    set({
      phase: "running",
      plan,
      started,
      end,
      session: address,
      paused: saved.pausedAt ? true : undefined,
      pausedAt: saved.pausedAt,
      spent,
      lastOrder,
      reservationWarning:
        saved.reservationReview === "review"
          ? reservationAlert
          : saved.reservationReview === "corrected"
            ? correctedHold
            : undefined,
      walletLabel: wallet.slice(0, 6) + "…" + wallet.slice(-5),
      message: "正在核验上次运行的任务和平台授权。",
    });
    const key = plan.preOpen?.enabled
      ? saved.preOpenKey
      : plan.gtd
        ? saved.gtdKey
        : plan.hybrid
          ? saved.hybridKey
          : saved.pausedAt
            ? saved.pausedKey
            : saved.sessionKey;
    const hold = saved.pendingReservation;
    if (hold) {
      // Resolve before testing the cap or allowing renewal. A precharge
      // alone may appear to have used the last available cents.
      const id = ++generation;
      let failures = 0;
      const recover = async () => {
        if (id !== generation) return;
        nextCheck = undefined;
        try {
          const account = await walletTag(wallet);
          if (id !== generation) return;
          const verdict = await health.read("ledger", () =>
            readReservation(db, OWNER, account, started, hold),
          );
          if (id !== generation || !renewal) return;
          const corrected = verdict === "absent";
          const warning =
            verdict === "review" || saved.reservationReview === "review"
              ? reservationAlert
              : corrected || saved.reservationReview === "corrected"
                ? correctedHold
                : undefined;
          const settled = checkpoint(
            renewal,
            end > seconds() + 10 ? key : undefined,
            {
              ...state,
              spent: corrected ? hold.before : spent,
              lastOrder: corrected ? hold.previous : lastOrder,
              reservationWarning: warning,
            },
            null,
          );
          if (!settled || id !== generation) return;
          if (verdict !== "charged") notify("alert", reservationAlert);
          restore(settled);
        } catch {
          if (id !== generation) return;
          if (!failures) notify("alert", reservationAlert);
          set(
            {
              waiting: "network",
              reservationWarning: reservationAlert,
              message: "正在重试核对预留进度与账本，不补发订单。",
            },
            "ledger",
          );
          const delay = Math.min(30_000, 2500 * 2 ** Math.min(4, failures++));
          expectProgress(delay);
          timer = setTimeout(() => void recover(), delay);
          timer.unref?.();
        }
      };
      expectProgress(0);
      void recover();
      return;
    }
    if (
      plan.total !== undefined &&
      spent >= plan.total &&
      !(
        (plan.gtd || plan.hybrid || plan.preOpen?.enabled) &&
        lastOrder &&
        seconds() < lastOrder + 300
      )
    )
      return stop(totalMessage);
    if (end <= seconds() + 10) return releaseGrant(expiryMessage);
    if (!runtime?.allowSigner || !key)
      return releaseGrant("服务已重新启动，等待原账户重新授权。", true);
    try {
      prepareWindow(plan, false);
    } catch {
      return releaseGrant(
        "未找到支持延长时段的订单表，等待核对账本并重新授权。",
        true,
      );
    }
    const deadline = end * 1000 - Date.now();
    const expiresMono = performance.now() + deadline;
    const id = ++generation;
    setExpiry(deadline, expiryMessage);
    let failures = 0;

    // A restored grant is never treated as pre-verified. Repeat all account,
    // network and ledger checks and start at a future opening, never mid-slot.
    async function retry(sessionKey: Hex) {
      if (generation !== id) return;
      nextCheck = undefined;
      if (end <= seconds() + 10) return releaseGrant(expiryMessage);
      let candidate: Active | undefined;
      try {
        requirePermission(
          seconds() >= previousClock - 2,
          "设备时间异常，请检查自动校时",
        );
        await verifyCountry(country);
        if (generation !== id) return;
        const account = await walletTag(wallet);
        if (generation !== id) return;
        const signer = await io.makeSigner(owner, wallet, sessionKey);
        if (generation !== id) {
          signer.close();
          return;
        }
        if (
          !validAddress(signer.address) ||
          signer.address.toLowerCase() !== address.toLowerCase()
        ) {
          signer.close();
          return releaseGrant("保存的会话地址不匹配，需要原账户重新授权。");
        }
        candidate = {
          owner,
          wallet,
          country,
          account,
          previousClock,
          signer,
          sessionKey,
          lastPause: saved.pausedAt,
          token: "",
          expires: end,
          expiresMono,
          attempted: lastOrder ?? 0,
          completed: 0,
          failures: 0,
        };
        session = candidate;
        check(candidate);
        const client = await signer.connect(end);
        candidate.client = client;
        check(candidate);
        ensure(
          (!plan.gtd && !plan.hybrid && !plan.preOpen?.enabled) ||
            (client.readGtd && client.cancelGtd),
          "挂单会话未就绪",
        );
        await refresh(client);
        check(candidate);
        const denial = openingIssue(country, client);
        requirePermission(!denial, denial);
        ensure(
          Number.isFinite(client.balance) && client.balance >= 0,
          "余额数据异常",
        );
        if (lastOrder && (plan.gtd || plan.hybrid || plan.preOpen?.enabled)) {
          await recoverUnsignedGtd(db, OWNER, candidate.account, lastOrder);
          check(candidate);
        }
        const log = await list(candidate);
        check(candidate);
        const seq = log.sequence;
        ensure(seq && seq.status !== "locked", "等待核对账本档位");
        const pending = log.rows.find(
          (row) => row.t === lastOrder && isUncertainReceipt(row.status),
        );
        if (pending?.resting) {
          candidate.gtd = await trackGtd(candidate, pending.t);
          check(candidate);
        }
        if (plan.total !== undefined && spent >= plan.total && !candidate.gtd)
          return stop(totalMessage);
        const now = seconds();
        checkpoint(candidate, sessionKey);
        renewal = undefined;
        set({
          phase: "running",
          waiting: undefined,
          first: Math.max(slot(now) + 300, (lastOrder ?? 0) + 300),
          ...balanceOf(client),
          today: log.today,
          step: seq.status === "ready" ? seq.step : undefined,
          message: state.paused
            ? "服务已重启，仍暂停新单。请确认后继续。"
            : "任务已恢复，从下一场开始监测，不补发中断期间的订单。",
        });
        activate(candidate);
        if (candidate.gtd) candidate.gtd.restore(!!state.paused);
        else if (pending)
          observeReceipt(candidate, pending.t, pending.orderId ?? undefined);
        notify(
          "service",
          state.paused ? "后台已恢复，仍暂停新单" : "后台已恢复原任务",
        );
        if (
          !state.paused &&
          seq.status === "ready" &&
          (!plan.preOpen?.enabled || slot(now) + 300 < midnightAfter(now)) &&
          log.today + principalFor(plan, seq.step) > plan.daily
        )
          waitForBudget(now);
        schedule(candidate);
      } catch (e) {
        if (generation !== id) return;
        if (end <= seconds() + 10 || performance.now() >= expiresMono)
          return releaseGrant(expiryMessage);
        if (
          e instanceof InvalidSession ||
          (candidate && invalidGrant(candidate))
        )
          return releaseGrant("交易会话已失效，等待原账户重新授权。");
        const permission =
          e instanceof PermissionFailure || e instanceof RegionError;
        if (candidate) {
          candidate.signer.close();
          candidate.sessionKey = undefined;
          session = undefined;
        }
        set({
          waiting: permission ? "permission" : "network",
          message: permission
            ? "服务恢复中，等待原地区、时钟或账户权限恢复。"
            : "服务恢复中，暂时无法核验行情、账户、存储或账本，将自动重试。",
        });
        const delay = Math.min(30_000, 2500 * 2 ** Math.min(4, failures++));
        expectProgress(delay);
        timer = setTimeout(() => void retry(sessionKey), delay);
        timer.unref?.();
      }
    }
    expectProgress(0);
    timer = setTimeout(() => void retry(key), 0);
    timer.unref?.();
  }
  const saved = runtime?.load();
  if (saved !== null && saved !== undefined) restore(parseRun(saved));
  return {
    get healthy() {
      return performance.now() < loopDeadline;
    },
    get active() {
      return (
        !!renewal ||
        state.phase === "running" ||
        state.phase === "starting" ||
        busy
      );
    },
    stop: () => stop(),
    shutdown() {
      shuttingDown = true;
      if (pendingWrite) invalidateGrant();
      dispose();
      history.finish("服务重启，未完成本场核验");
      clearTimeout(pendingWrite);
      ensure(!pendingWrite, "服务器未能清理恢复记录，请检查存储");
    },
    async handle(input: LocalCommand): Promise<Response> {
      try {
        ensure(!shuttingDown, "服务正在关闭");
        switch (input?.op) {
          case "statistics":
            ensure([1, 7, 30].includes(input.days), "无效统计范围");
            return Response.json(await runStats(db, input.days, seconds() + 1));
          case "timeline": {
            const row = history.list().find((row) => row.t === input.t);
            ensure(
              row && Number.isSafeInteger(input.t),
              "该场次的诊断已不可用",
            );
            return Response.json({
              t: row.t,
              timeline: row.timeline ?? [],
              ...(runtime?.prewarm && row.speed ? { speed: row.speed } : {}),
            });
          }
          case "status":
            return Response.json(statusView(input.compact === true));
          case "stop":
            stop();
            ensure(
              !pendingWrite,
              "后台已停止提交，但未能清除恢复记录，请检查服务器存储并再次停止",
            );
            return Response.json(status());
          case "pause":
            return Response.json(await pause(input));
          case "reviewPaused":
            return Response.json(await reviewPaused(input));
          case "resume":
          case "reconfigure":
            return Response.json(await resume(input));
          case "cancelPreparation":
            ensure(
              state.phase === "prepared" &&
                session &&
                input.session === session.signer.address,
              "待授权会话已变化，请刷新后核对",
            );
            releaseGrant("已取消会话准备，请核对旧授权后重试。");
            return Response.json(status());
          case "prepare":
            return Response.json(await prepare(input));
          case "start":
            return Response.json(await start(input));
          default:
            throw new LocalFailure("无效的后台操作");
        }
      } catch (e) {
        return Response.json(
          { error: message(e, "后台请求未完成，请查看运行状态和平台授权") },
          { status: 409 },
        );
      }
    },
  };
}

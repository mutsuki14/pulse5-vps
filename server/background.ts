// Desktop execution is volatile. Linux installations may supply a trusted,
// encrypted checkpoint store. Never accept checkpoint material via HTTP.
import { isAddress, zeroAddress, type Hex } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { isVenue, type ReviewVenue } from "../shared/api";
import { modes, slot } from "../shared/pulse";
import { openingEnd, validLateEntry } from "../shared/entry-window";
import type {
  LocalCommand,
  LocalState,
  LocalPlan,
  OpeningCheck,
} from "../shared/background";
import {
  autoCost,
  badLimits,
  badStakes,
  checkIntent,
  isUncertainReceipt,
  OrderCondition,
  planOrder,
  signalError,
  validateBook,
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
import { backgroundSignal } from "./background-signals";
import { createMarketStream } from "./market-stream";
import { warmSignalFeed } from "./prewarm";
import { reconcile } from "./reconcile";
import { watchReceipt } from "./watch-receipt";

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
  fault?: ReadStage;
  probeAfter?: number;
  country: string;
  account: string;
  wallet: string;
  token: string;
  expires: number;
  expiresMono: number;
  client?: LiveWallet;
  stream?: ReturnType<typeof createMarketStream>;
  monitor?: () => void;
  priceWatch?: { t: number; side: 1 | -1; after: number };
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
    !badStakes(p.stakes, p.daily) &&
    (p.late === undefined || validLateEntry(p.late, p.limit)) &&
    (p.total === undefined || !badStakes(p.stakes, p.total)) &&
    !badLimits({ cost: p.stakes[0], daily: p.daily, limit: p.limit })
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
export interface BackgroundRuntime {
  allowSigner: boolean;
  prewarm?: boolean;
  history?: HistoryStore;
  load(): unknown;
  save(data: object | null): void;
  notify(kind: EventKind, text: string): void;
}
type Identity = Pick<Active, "owner" | "wallet" | "country" | "previousClock">;
type RunRecord = Identity & {
  version: 1;
  plan: LocalPlan;
  address: string;
  end: number;
  started: number;
  spent: number;
  lastOrder?: number;
  sessionKey?: Hex;
  pausedAt?: number;
  // Older releases must never see a usable signer when rolling back a pause.
  pausedKey?: Hex;
};

function copyPlan(p: LocalPlan): LocalPlan {
  return {
    source: p.source,
    mode: p.mode,
    stakes: [...p.stakes],
    daily: p.daily,
    ...(p.total === undefined ? {} : { total: p.total }),
    limit: p.limit,
    ...(p.late ? { late: { min: p.late.min, until: p.late.until } } : {}),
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
          p.lastOrder <= p.previousClock + 2 &&
          p.lastOrder % 300 === 0 &&
          p.spent > 0) &&
      (p.pausedAt === undefined
        ? p.pausedKey === undefined
        : Number.isSafeInteger(p.pausedAt) &&
          p.pausedAt > 0 &&
          p.sessionKey === undefined) &&
      [p.sessionKey, p.pausedKey].every(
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
  const history = new OpeningHistory(runtime?.history);
  function prepareWindow(plan: LocalPlan, confirmed: boolean) {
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
  function checkpoint(who: Identity, key?: Hex, progress = state) {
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
      ...(progress.paused ? { pausedAt: progress.pausedAt } : {}),
      ...(runtime.allowSigner && key
        ? progress.paused
          ? { pausedKey: key }
          : { sessionKey: key }
        : {}),
    };
    try {
      runtime.save(record);
    } catch {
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
    const executionCountry = runtime && (session?.country ?? renewal?.country);
    return structuredClone({
      ...state,
      pending: busy,
      stream: session?.stream?.status(),
      openings: history.list(),
      nextCheck,
      ...(executionCountry ? { executionCountry } : {}),
    });
  }
  function dispose() {
    ++generation;
    ++resumeAttempt;
    missed = undefined;
    nextCheck = undefined;
    loopDeadline = Infinity;
    clearTimeout(timer);
    clearTimeout(expiry);
    const old = session;
    session = undefined;
    if (old) {
      old.sessionKey = undefined;
      old.signer.close();
      if (old.monitor)
        state.reconciliation =
          "自动对账已停止，请在 Polymarket 核对成交和档位。";
      old.monitor?.();
      old.stream?.close();
    }
  }
  function stop(reason?: string) {
    const wasRunning = !!renewal || state.phase === "running";
    renewal = undefined;
    dispose();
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
    requirePermission(
      seconds() >= active.previousClock - 2,
      "设备时间异常，请检查自动校时",
    );
    active.previousClock = Math.max(active.previousClock, seconds());
  }
  async function ledger<T = Ledger>(
    body: unknown,
    approved?: LocalPlan,
  ): Promise<T> {
    const res = await liveLedger(db, OWNER, body, seconds(), approved);
    // Local validation and a conditional INSERT that changed zero rows are
    // definitive denials. A server error or lost reply is inconclusive.
    if (
      (body as { op: string }).op === "reserve" &&
      [400, 403, 409].includes(res.status)
    )
      throw new ReservationDeclined("本场未获预留，请核对进度及额度");
    const value = await res.json();
    ensure(res.ok, "订单记录或预算有变化，请核对");
    return value as T;
  }
  async function list(s: Active) {
    const rollover = midnightAfter(seconds());
    const request = { op: "list", account: s.account };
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
  async function verifyCountry(expected: string) {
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
    } else state = initial();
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
    ensure(validPlan(p), "请核对来源、模式、八笔本金和上限");
    ensure(
      Number.isSafeInteger(validUntil) &&
        validUntil > slot(seconds()) + 300 + 15,
      "授权有效期不足以覆盖下一场开局",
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
      ensure(validGrant(s, client, validUntil), "交易账户或会话不匹配");
      await client.refresh();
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
      const cost = plan.stakes[seq.step - 1];
      ensure(
        Number.isFinite(client.balance) && client.balance >= cost / 100,
        "可用余额不足",
      );
      prepareWindow(plan, true);
      check(s);
      const started = seconds(),
        first = slot(started) + 300;
      ensure(validUntil > first + 15, "授权有效期不足以覆盖下一场开局");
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
      if (!state.paused && log.today > 0 && log.today + cost > plan.daily)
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
  function activate(s: Active) {
    if (!runtime?.prewarm || (overrides.book && !overrides.stream)) return;
    // The stream is advisory. A fresh, independently validated HTTP book
    // remains mandatory at every guard, including after a price wake-up.
    s.stream = io.stream((t, up, down) => {
      const watch = s.priceWatch;
      const now = seconds(),
        p = state.plan;
      if (
        session !== s ||
        !p ||
        !watch ||
        busy ||
        state.paused ||
        state.resumeAt ||
        state.phase !== "running" ||
        s.attempted === t ||
        s.completed === t ||
        watch.t !== t ||
        Date.now() < watch.after ||
        now < t + 2 ||
        now >= t + (p.late?.until ?? openingEnd)
      )
        return;
      const ask = watch.side === 1 ? up : down;
      if (
        !Number.isFinite(ask) ||
        !ask ||
        ask <= 0 ||
        ask > p.limit / 10000 ||
        (p.late && now >= t + openingEnd && ask < p.late.min / 10000)
      )
        return;
      s.priceWatch = undefined;
      clearTimeout(timer);
      void tick(s);
    });
  }
  function observeReceipt(s: Active, t: number, acknowledgedId?: string) {
    if (session !== s || !s.client) return;
    s.monitor?.();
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
      },
    );
  }
  function pause(input: Extract<LocalCommand, { op: "pause" }>) {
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
    s.priceWatch = undefined;
    missed = undefined;
    set({
      paused: true,
      pausedAt,
      message: "已暂停新单，保留会话和原策略。已发出的订单仍需核对。",
    });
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
    return status();
  }
  async function resume(input: Extract<LocalCommand, { op: "resume" }>) {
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
    // Only this explicit, confirmed transition can change an existing
    // task's window. Keep all other settings and budgets from the server.
    const plan = copyPlan(state.plan!);
    if (input.late === null) delete plan.late;
    else if (input.late !== undefined) {
      ensure(
        validLateEntry(input.late, plan.limit),
        "请核对延长下单的最低卖价与截止时间",
      );
      plan.late = { min: input.late.min, until: input.late.until };
    }
    const attempt = ++resumeAttempt,
      w = s.client;
    const guard = () => {
      check(s);
      ensure(
        attempt === resumeAttempt &&
          state.paused &&
          state.pausedAt === input.pausedAt,
        "继续操作已取消",
      );
    };
    clearTimeout(timer);
    busy = true;
    expectProgress(0);
    nextCheck = undefined;
    try {
      guard();
      await verifyCountry(s.country);
      guard();
      await w.refresh();
      guard();
      const issue = openingIssue(s.country, w);
      requirePermission(!issue, issue);
      const log = await list(s);
      guard();
      const seq = log.sequence;
      ensure(seq && seq.status !== "locked", "请先核对档位");
      prepareWindow(plan, true);
      guard();
      const now = seconds(),
        first = Math.max(slot(now) + 300, (state.lastOrder ?? 0) + 300);
      ensure(s.expires > first + 15, "授权有效期不足以覆盖下一场开局");
      const cost = seq.status === "ready" ? plan.stakes[seq.step - 1] : 0;
      ensure(
        Number.isFinite(w.balance) && w.balance >= cost / 100 && w.balance > 0,
        "余额不足或暂时无法核验",
      );
      ensure(
        plan.total === undefined || state.spent + cost <= plan.total,
        totalMessage,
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
        message: "已确认继续，从下一场重新核验，不补发暂停期间的订单。",
      };
      checkpoint(s, s.sessionKey, next);
      s.fault = undefined;
      s.failures = 0;
      set(next);
      notify("service", "已确认继续，从下一场执行");
      if (log.today + cost > plan.daily) waitForBudget(now);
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
  async function freshBook() {
    const book = await (
      session?.stream?.book(seconds()) ?? io.book(seconds())
    ).catch((e: unknown) => {
      throw unavailable(e);
    });
    const issue = validateBook(book, seconds());
    if (issue) throw new QuoteUnavailable(issue);
    return book;
  }
  function failedRead(s: Active, stage: ReadStage, message: string) {
    s.failures++;
    s.fault = stage;
    s.probeAfter = seconds() + 30;
    set({ waiting: "network", message }, stage);
  }
  function healthy(s: Active, stage: ReadStage) {
    if (s.fault !== stage) return;
    s.failures = 0;
    s.fault = undefined;
    s.probeAfter = undefined;
    if (state.waiting === "network")
      set({
        waiting: undefined,
        message: "数据核验已恢复，按原计划监测开局。",
      });
  }

  // A strategy may abstain for hours. Recheck the actual failed read without
  // requiring a trade signal, preparing an order or extending the window.
  async function probe(s: Active, now: number) {
    const stage = s.fault;
    if (
      !stage ||
      stage === "signal" ||
      !s.probeAfter ||
      now < s.probeAfter ||
      now - slot(now) > 265 ||
      state.waiting !== "network"
    )
      return;
    s.probeAfter = now + 30;
    try {
      if (stage === "book") await freshBook();
      if (stage === "ledger") await list(s);
      if (stage === "country") await verifyCountry(s.country);
      if (stage === "wallet") {
        const w = s.client!;
        await w.refresh();
        const issue = openingIssue(s.country, w);
        requirePermission(!issue, issue);
        if (!Number.isFinite(w.balance) || w.balance < 0) return;
      }
      check(s);
      healthy(s, stage);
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
        s.probeAfter = slot(now) + 355;
    }
  }
  function schedule(s: Active) {
    if (session !== s) return;
    const ms = Date.now(),
      now = seconds(),
      t = slot(now),
      until = state.plan?.late?.until ?? openingEnd;
    const active =
      t >= state.first! &&
      now - t < until &&
      s.completed !== t &&
      s.attempted !== t;
    // Never carry the previous opening's backoff into the next one. Keep
    // separate deadlines for the first eligible read, floor and cutoff.
    let delay = Math.min(15000, (t + 302) * 1000 + 100 - ms);
    if (state.paused) delay = 30000;
    else if (state.resumeAt && state.resumeAt > now)
      delay = Math.min(60000, state.resumeAt * 1000 - ms + 100);
    else if (active) {
      delay =
        now - t < 2
          ? (t + 2) * 1000 + 100 - ms
          : Math.min(
              s.failures >= 2 ? 5000 : 2500,
              (t + (now - t < openingEnd ? openingEnd : until)) * 1000 +
                50 -
                ms,
            );
    }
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
    delay = Math.max(100, delay);
    expectProgress(delay);
    timer = setTimeout(() => void tick(s), delay);
    timer.unref?.();
  }
  function finishOpening() {
    history.finish();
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
    if (s.warmed !== t) {
      s.warmed = t;
      set({ warmAt: now });
      void io.prime(db, state.plan!.source, t).catch(() => {});
    }
    void s.stream?.warm(t).catch(() => {});
    if (
      t - now < 25 ||
      (s.refreshAfter ?? 0) > now ||
      (s.probeAfter ?? 0) > now
    )
      return;
    s.refreshAfter = t;
    const w = s.client!;
    const [regionRead, accountRead, log] = await Promise.allSettled([
      verifyCountry(s.country),
      w.refresh(),
      list(s),
    ]);
    check(s);
    if (state.paused) return;
    if (
      log.status === "fulfilled" &&
      log.value.sequence &&
      log.value.sequence.status !== "locked"
    ) {
      updateProgress(log.value);
    }
    if (accountRead.status === "fulfilled") set(balanceOf(w));
    else if (accountRead.reason instanceof InvalidSession)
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
    const [account, ledger] = await Promise.allSettled([w.refresh(), list(s)]);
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
  async function tick(s: Active) {
    if (session !== s || busy) return;
    // Only safe reads may be retried within an opening. A reservation
    // attempt always consumes this slot, including a lost response.
    nextCheck = undefined;
    let entry: OpeningCheck | undefined;
    let checkingLedger = true,
      claiming = false,
      reserved = false,
      aborted = false,
      countryFailure: unknown,
      quoteFailure: QuoteUnavailable | undefined;
    busy = true;
    const now = seconds(),
      t = slot(now),
      until = state.plan?.late?.until ?? openingEnd,
      cutoff = t + until,
      missedDeadline = "核验完成时已过 " + until + " 秒";
    try {
      check(s);
      const p = state.plan!,
        w = s.client!;
      s.priceWatch = undefined;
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
      if (t < state.first! || now + 10 >= s.expires) return;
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
      entry = history.begin(t, now, p);
      // The extended window follows the original opening, even if the
      // automatic source would otherwise change before a later check.
      const pinned = s.opening?.t === t ? s.opening : undefined;
      const report: {
        reason?: "pending" | "abstain" | "stale" | "unavailable";
        venue?: ReviewVenue;
      } = {};
      const [records, resultSignal] = await Promise.allSettled([
        list(s),
        io.signal(
          db,
          pinned?.venue ?? p.source,
          p.mode,
          now,
          (reason, venue) => Object.assign(report, { reason, venue }),
          until,
        ),
      ]);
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
      if (records.status === "rejected") throw records.reason;
      const log = records.value;
      healthy(s, "ledger");
      const unavailable =
        resultSignal.status === "rejected" || report.reason === "unavailable";
      if (
        !unavailable &&
        (signal || report.reason === "pending" || report.reason === "abstain")
      )
        healthy(s, "signal");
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
        entry.reason = "开局或上笔" + missedDeadline;
        if (entry.side) missed = t;
        set({ message: entry.reason + "，跳过本场。" });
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
      const principal = p.stakes[seq.step - 1];
      entry.reason = "正在核验 Polymarket 盘口";
      const book = await freshBook();
      check(s);
      if (state.paused) return;
      if (slot(seconds()) !== t || seconds() >= cutoff) {
        entry.reason = "取得盘口时已过 " + until + " 秒";
        missed = t;
        set({ message: entry.reason + "，跳过本场。" });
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
      const limits = {
        cost,
        daily: p.daily,
        limit: p.limit,
        ...(p.late ? { late: p.late } : {}),
      };
      let plan;
      try {
        plan = planOrder(book, seconds(), side, limits, principal);
      } catch (error) {
        healthy(s, "book");
        missed = undefined;
        if (error instanceof OrderCondition)
          s.priceWatch = { t, side, after: Date.now() + 1000 };
        entry.reason =
          error instanceof OrderCondition
            ? error.message
            : "最小份数、金额或盘口条件未满足";
        set({ message: entry.reason });
        return;
      }
      const order: OrderIntent = {
        ...limits,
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
      const result = await execute(w, order, guard, s.country, {
        region: async () => {
          // Keep a concurrent denial visible even if the SDK normalizes
          // the error or a simultaneous public read also fails.
          try {
            return await verifyCountry(s.country);
          } catch (error) {
            countryFailure = error;
            throw error;
          }
        },
        deskMarket: async () => {
          // Record a public data failure so a verified pre-dispatch abort
          // can skip the slot without losing the configured budget.
          try {
            latestBook = await freshBook();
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
            ensure(
              p.total === undefined || state.spent + cost <= p.total,
              totalMessage,
            );
            const issue = openingIssue(s.country, w);
            requirePermission(!issue, issue);
            s.attempted = t;
            missed = undefined;
            set(balanceOf(w));
            s.fault = undefined;
            s.probeAfter = undefined;
            entry!.status = "attempted";
            entry!.reason = "已进入预留流程，请核对提交记录";
            s.failures = 0;
            // The cumulative charge must survive a crash between SQLite
            // commit and response. Never post a claim before this succeeds.
            const before = state;
            const charged = {
              ...state,
              waiting: undefined,
              spent: state.spent + cost,
              today: log.today + cost,
              lastOrder: t,
              step: undefined,
            };
            checkpoint(s, s.sessionKey, charged);
            set(charged);
            guard();
            claiming = true;
            try {
              const result = await ledger<T>(body, p);
              reserved = true;
              return result;
            } catch (error) {
              if (error instanceof ReservationDeclined && session === s) {
                claiming = false;
                // Revert only a definitive rejection whose new checkpoint is durable.
                const reverted = {
                  ...before,
                  paused: state.paused,
                  pausedAt: state.pausedAt,
                };
                checkpoint(s, s.sessionKey, reverted);
                set(reverted);
              }
              throw error;
            }
          }
          // Finalizing an existing claim is required even after an emergency stop.
          ensure(op === "finish", "交易记录操作无效");
          const finished = await ledger<T>(body);
          aborted = (body as { status: string }).status === "aborted";
          return finished;
        },
      });
      check(s);
      s.completed = t;
      const assumed = isUncertainReceipt(result.status);
      if (assumed) observeReceipt(s, t, result.orderId);
      entry.reason = assumed
        ? "回执未确认，按已成交计算，不重复下单"
        : receiptLabels[result.status];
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
      if (claiming && !aborted) observeReceipt(s, t);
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
      const closing = seconds() >= cutoff;
      if (
        entry?.side &&
        !permission &&
        !(e instanceof InsufficientFunds) &&
        !(e instanceof OrderCondition) &&
        !(e instanceof ReservationDeclined) &&
        (!attempted || aborted)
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
        entry.reason = missedDeadline;
        set({ message: entry.reason + "，跳过本场。" });
        return;
      }
      if (!permission && !attempted && !limited) {
        if (e instanceof OrderCondition) {
          healthy(s, "book");
          missed = undefined;
          if (entry?.side)
            s.priceWatch = { t, side: entry.side, after: Date.now() + 1000 };
          if (entry) entry.reason = "提交前复查时" + e.message;
          set({ message: "提交前复查时" + e.message });
          return;
        }
        if (e instanceof QuoteUnavailable || e instanceof QuoteExpired) {
          if (entry) entry.reason = e.message;
          if (e instanceof QuoteUnavailable && e.skipSlot) {
            s.completed = t;
            if (s.fault === "book") s.probeAfter = t + 355;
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
        s.probeAfter = undefined;
        set({ waiting: "permission", message: reason });
      } else if (limited) {
        failedRead(
          s,
          e instanceof WalletRateLimit ? "wallet" : "country",
          reason,
        );
        s.probeAfter = t + 355;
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
        if (!aborted) s.probeAfter = undefined;
        else if (quoteFailure?.skipSlot) s.probeAfter = t + 355;
      } else {
        failedRead(s, "wallet", reason);
        // Unexpected SDK errors consume this window. Retry only a read later.
        s.probeAfter = Math.max(t + 90, seconds() + 30);
      }
    } finally {
      busy = false;
      if (session === s) {
        if (entry) {
          entry.at = Math.max(entry.at, seconds());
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
      walletLabel: wallet.slice(0, 6) + "…" + wallet.slice(-5),
      message: "正在核验上次运行的任务和平台授权。",
    });
    if (plan.total !== undefined && spent >= plan.total)
      return stop(totalMessage);
    const key = saved.pausedAt ? saved.pausedKey : saved.sessionKey;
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
        await client.refresh();
        check(candidate);
        const denial = openingIssue(country, client);
        requirePermission(!denial, denial);
        ensure(
          Number.isFinite(client.balance) && client.balance >= 0,
          "余额数据异常",
        );
        const log = await list(candidate);
        check(candidate);
        const seq = log.sequence;
        ensure(seq && seq.status !== "locked", "等待核对账本档位");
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
        if (
          lastOrder &&
          log.rows.some(
            (row) => row.t === lastOrder && isUncertainReceipt(row.status),
          )
        )
          observeReceipt(candidate, lastOrder);
        notify(
          "service",
          state.paused ? "后台已恢复，仍暂停新单" : "后台已恢复原任务",
        );
        if (
          !state.paused &&
          seq.status === "ready" &&
          log.today + plan.stakes[seq.step - 1] > plan.daily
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
          case "status":
            return Response.json(status());
          case "stop":
            stop();
            ensure(
              !pendingWrite,
              "后台已停止提交，但未能清除恢复记录，请检查服务器存储并再次停止",
            );
            return Response.json(status());
          case "pause":
            return Response.json(pause(input));
          case "resume":
            return Response.json(await resume(input));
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

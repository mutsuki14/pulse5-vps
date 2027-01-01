/** Shared wallet checks for the browser owner and the in-memory local session.
 * Both clients speak directly to the exchange. No owner secret leaves OKX. */
import {
  AssetType,
  createPublicClient,
  createSecureClient,
  OrderPostStatus,
  OrderSide,
  OrderType,
  RateLimitError,
  relayerApiKey,
  RequestRejectedError,
  SessionKeyKnownScope,
  SignatureType,
  SignerType,
  SigningError,
  TransportError,
  WalletType,
  type AcceptedOrderResponse,
  type ClobTrade,
  type SecureClient,
  type SessionKey,
  type Signer,
} from "@polymarket/client";
import {
  fetchBalanceAllowance,
  fetchMarketInfo,
  isWalletDeployed,
} from "@polymarket/client/actions";
import { privateKey, signerFrom } from "@polymarket/client/viem";
import { latestEntryEnd, openingEnd } from "../../../shared/entry-window";
import { MAX_PREOPEN_LEAD_SEC } from "../../../shared/engine";
import { gtdGrantThrough } from "../../../shared/gtd";
import type { GtdCheck, GtdReport } from "../../../shared/gtd";
import { readGtd } from "./gtdReceipt";
import {
  createWalletClient,
  custom,
  getAddress,
  hashTypedData,
  isAddress,
  toFunctionSelector,
  type EIP1193Provider,
  zeroAddress,
} from "viem";
import { generatePrivateKey } from "viem/accounts";
import { polygon } from "viem/chains";
import { checkedReads, isTransientStatus, NetworkPause } from "./liveNetwork";
import { makeUserWatcher, type WatchUser } from "./liveUserStream";

type Buy = {
  assetId: string;
  amount: number;
  maxSpend: number;
  maxPrice: number;
  version: "v1" | "v2";
  negRisk: boolean;
  automated: boolean;
  preOpen?: true;
  preOpenT?: number;
  gtd?: {
    t: number;
    shares: number;
    fixedShares?: true;
    postOnly?: true;
    preOpen?: true;
    beforePost(expectedOrderId: string): Promise<void>;
  };
};
type Guard = () => Promise<void>;
type Outcome = {
  status: "matched" | "submitted" | "rejected";
  orderId?: string;
};
export type ReceiptCheck = {
  t: number;
  claimed: number;
  orderId: string;
  conditionId: string;
  side: 1 | -1;
  price: number;
  shares: number;
  cost: number;
};
export type ReceiptResult =
  "matched" | "unfilled" | "pending" | "unavailable" | "review";
type GrantReplacement = {
  previous: string;
  check(): void;
  retired(): void;
};
export type LiveWallet = {
  readonly owner: string;
  readonly wallet: string;
  readonly balance: number;
  readonly closeOnly?: boolean;
  readonly sessionAddress: string | null;
  readonly validUntil: number | null;
  readonly canReuseRelayer?: boolean;
  refresh(): Promise<void>;
  verifyReceipt?(request: ReceiptCheck): Promise<ReceiptResult>;
  readGtd?(expected: GtdCheck): Promise<GtdReport>;
  cancelGtd?(orderId: string): Promise<void>;
  watchUser?: WatchUser;
  authorize(
    relayerKey: string,
    beforeGrant?: (address: string) => void,
    externalAddress?: string,
    replace?: GrantReplacement,
  ): Promise<void>;
  revoke(): Promise<void>;
  revokeStored(address: string, relayerKey: string): Promise<void>;
  close(): void;
  buy(req: Buy, guard: Guard, onDispatch?: () => void): Promise<Outcome>;
};

export class UnknownExecution extends Error {
  constructor() {
    super("提交结果未知，请在 Polymarket 核对订单。不要重复下单。");
  }
}
class WalletError extends Error {}
export class InvalidSession extends WalletError {}
export class WalletRateLimit extends WalletError {
  constructor() {
    super("CLOB 账户查询受限（HTTP 429）");
  }
}
function check(value: unknown, message = "钱包核验未通过"): asserts value {
  if (!value) throw new WalletError(message);
}
function safe(e: unknown, fallback: string): never {
  if (e instanceof WalletError || e instanceof UnknownExecution) throw e;
  throw new WalletError(fallback);
}
function rateLimited(error: unknown) {
  return (
    error instanceof RateLimitError ||
    (error instanceof RequestRejectedError && error.status === 429)
  );
}
// The SDK wraps fetch and pre-dispatch guard failures. A TransportError
// alone can also mean a failed wallet check and is never enough to resume.
function interruptedRead(error: unknown, local: boolean) {
  // The browser uses its existing reconnect cooldown. The daemon must not
  // enter its short, same-opening retry loop after a rate limit.
  if (rateLimited(error)) return !local;
  if (error instanceof RequestRejectedError)
    return !error.restriction && isTransientStatus(error.status);
  if (error instanceof NetworkPause) return true;
  if (!(error instanceof TransportError || error instanceof SigningError))
    return false;
  const cause = error.cause;
  if (cause instanceof NetworkPause) return true;
  // The SDK's own request deadline races fetch and retains the GET request.
  return (
    error instanceof TransportError &&
    cause instanceof Error &&
    cause.name === "TimeoutError" &&
    "request" in cause &&
    cause.request instanceof Request &&
    cause.request.method === "GET"
  );
}
const same = (a: unknown, b: string) =>
  typeof a === "string" && a.toLowerCase() === b.toLowerCase();
const options = { retries: 0, timeout: 6000 };

// The SDK's timeout ends when the transport returns response headers. Keep
// the socket and body under one deadline, even during login and order POST.
// Return the complete response to the SDK so its own validation still runs.
async function walletFetch(request: Request, closed: AbortSignal) {
  const deadline = new AbortController();
  const read = request.method === "GET";
  // Stop cancels reads. Once a POST was dispatched, preserve its chance of
  // returning a definitive receipt, bounded by the same transport deadline.
  const signal = AbortSignal.any(
    read
      ? [request.signal, closed, deadline.signal]
      : [request.signal, deadline.signal],
  );
  // Leave time for the SDK to handle a read deadline before its own timer.
  const timer = setTimeout(
    () => deadline.abort(new DOMException("Wallet timeout", "TimeoutError")),
    read ? options.timeout - 250 : 20_000,
  );
  try {
    signal.throwIfAborted();
    const response = await fetch(request, {
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      signal,
    });
    if (!response.body) return response;
    // A definitive refusal must survive even if its error body never ends.
    if ([401, 403, 429, 451].includes(response.status)) {
      void response.body.cancel().catch(() => {});
      return new Response(null, response);
    }
    const reader = response.body.getReader();
    const cancel = () => void reader.cancel().catch(() => {});
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        signal.throwIfAborted();
        const { value, done } = await reader.read();
        signal.throwIfAborted();
        if (done) break;
        size += value.byteLength;
        check(size <= 4_000_000, "钱包接口响应过大");
        chunks.push(value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return new Response(bytes, response);
    } catch (error) {
      cancel();
      if (!response.ok) return new Response(null, response);
      throw error;
    } finally {
      signal.removeEventListener("abort", cancel);
      reader.releaseLock();
    }
  } catch (error) {
    // Some fetch implementations reject a body read with AbortError even
    // when the abort controller carries a more specific timeout reason.
    if (deadline.signal.aborted) throw deadline.signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function temporaryFetchFailure(error: unknown) {
  if (error instanceof DOMException)
    return error.name === "TimeoutError" || error.name === "NetworkError";
  if (!(error instanceof TypeError)) return false;
  const cause = error.cause as { code?: string } | undefined;
  return !/CERT|TLS|SSL|ISSUER|SELF_SIGNED|UNABLE_TO_VERIFY_LEAF_SIGNATURE/.test(
    cause?.code ?? "",
  );
}
const now = () => Math.floor(Date.now() / 1000);
const orderHash = (s: unknown): s is string =>
  typeof s === "string" && /^0x[0-9a-f]{64}$/i.test(s);
// CLOB expires GTD orders 60 s before the supplied timestamp and only
// accepts timestamps >= 180 s in the future. Leave 5 s of dispatch margin.
const expiration = (t: number) => t + latestEntryEnd + 60;
// Both FOK and Maker can cross the opening while awaiting a guard or signing.
// Recheck just before signature and again at the final transport boundary.
function checkPreOpenWindow(req: Buy) {
  if (req.preOpen === undefined) {
    check(req.preOpenT === undefined && req.gtd?.preOpen === undefined);
    return;
  }
  const t = req.preOpenT;
  const at = now();
  check(
    req.preOpen === true &&
      req.automated &&
      typeof t === "number" &&
      Number.isSafeInteger(t) &&
      t > 0 &&
      t % 300 === 0 &&
      at >= t - MAX_PREOPEN_LEAD_SEC &&
      at < t &&
      (!req.gtd ||
        (req.gtd.preOpen === true &&
          req.gtd.t === t &&
          req.gtd.postOnly === true &&
          req.gtd.fixedShares === undefined)),
    "盘前下单时段或订单类型不符",
  );
}
function gtdWindow(t: number, validUntil: number | null, allowPreOpen = false) {
  const at = now();
  const earliest = allowPreOpen ? t - MAX_PREOPEN_LEAD_SEC : t + 2;
  check(
    Number.isSafeInteger(t) &&
      t > 0 &&
      t % 300 === 0 &&
      at >= earliest &&
      at < (allowPreOpen ? t : t + openingEnd) &&
      expiration(t) >= at + 180,
    "已过限价挂单提交时段或场次不符",
  );
  check(
    validUntil && validUntil > t + gtdGrantThrough,
    "会话有效期不足以覆盖限价挂单时段",
  );
}
// Explicit Polygon allowlist from @polymarket/client 0.24.0 production.
// Future exchange migrations fail closed until reviewed.
const contracts = {
  standardExchange: "0xE111180000d2663C0091e4f400237545B87B996B",
  negRiskExchange: "0xe2222d279d744050d28e00520010520000310F59",
  exchangeV3: "0xe3333700cA9d93003F00f0F71f8515005F6c00Aa",
} as const;
const spender = (r: Buy) =>
  r.version === "v2"
    ? contracts.exchangeV3
    : r.negRisk
      ? contracts.negRiskExchange
      : contracts.standardExchange;
const validAddress = (a: string) => isAddress(a) && !same(a, zeroAddress);
const micros = (v: number) => {
  const n = Math.round(v * 1e6);
  check(
    n > 0 && Number.isSafeInteger(n) && n / 1e6 === v,
    "请检查金额和价格精度",
  );
  return BigInt(n);
};
function verifyAmount(
  r: Buy,
  order: { makerAmount: unknown; takerAmount: unknown },
) {
  const paid = BigInt(String(order.makerAmount)),
    received = BigInt(String(order.takerAmount));
  if (r.gtd) {
    check(
      received === micros(r.gtd.shares) &&
        paid > 0n &&
        paid <= micros(r.amount) &&
        paid <= micros(r.maxSpend) &&
        paid * 1000000n === received * micros(r.maxPrice),
      "限价挂单金额、份数或价格与确认内容不一致",
    );
    return;
  }
  check(
    paid > 0n &&
      (r.automated ? paid === micros(r.amount) : paid <= micros(r.amount)) &&
      paid <= micros(r.maxSpend) &&
      received > 0n &&
      // Match the SDK protected BUY rule. Fractional shares are floored, so
      // the bid must stay strictly below the next executable 0.0001 tick.
      paid * 1000000n < received * (micros(r.maxPrice) + 100n),
    "签名金额或成交限价不符",
  );
}

// CLOB receipts use decimal USD/shares, unlike the integer amounts we sign.
function fillUnits(value: string) {
  const match = /^(\d{1,16})(?:\.(\d{1,6})0*)?$/.exec(value);
  check(match);
  return BigInt(match[1]) * 1000000n + BigInt((match[2] ?? "").padEnd(6, "0"));
}

function filled(
  req: Buy,
  reply: AcceptedOrderResponse,
  minShares: bigint,
  trades: ClobTrade[],
): boolean | "pending" {
  const matched = reply.status === OrderPostStatus.MATCHED;
  const principal = micros(req.amount);
  if (
    matched &&
    (fillUnits(reply.makingAmount) !== principal ||
      fillUnits(reply.takingAmount) < minShares)
  )
    return false;
  const ids = new Set(reply.tradeIds);
  const seen = new Set<string>();
  let shares = 0n,
    notional = 0n;
  let pending = false;
  for (const fill of trades) {
    if (!same(fill.takerOrderId, reply.orderId)) {
      if (ids.has(fill.id)) return false;
      continue;
    }
    const size = fillUnits(fill.size),
      price = fillUnits(fill.price);
    if (
      !fill.id ||
      seen.has(fill.id) ||
      fill.assetId !== req.assetId ||
      fill.side !== OrderSide.BUY ||
      fill.traderSide !== "TAKER" ||
      size <= 0n ||
      price <= 0n ||
      price > micros(req.maxPrice) ||
      fill.status === "TRADE_STATUS_FAILED"
    )
      return false;
    seen.add(fill.id);
    if (fill.status !== "TRADE_STATUS_CONFIRMED") pending = true;
    shares += size;
    notional += size * price;
  }
  if (pending || !seen.size || reply.tradeIds.some((id) => !seen.has(id)))
    return "pending";
  // A queued order has no quantities at placement. Require exact execution
  // value from the authenticated trades in that case. For an immediate fill,
  // use the CLOB's principal and share totals, not rounded average prices.
  if (matched) {
    const taken = fillUnits(reply.takingAmount);
    return shares < taken ? "pending" : shares === taken;
  }
  if (shares < minShares || notional < principal * 1000000n) return "pending";
  return notional === principal * 1000000n;
}

// A MATCHED response can precede a failed settlement. The SDK's hash helper
// accepts partial failures, so inspect every fill before advancing a step.
async function confirmAutomatic(
  client: SecureClient,
  req: Buy,
  reply: AcceptedOrderResponse,
  minShares: bigint,
  controller: AbortController,
) {
  const { signal } = controller;
  const timeout = setTimeout(() => controller.abort(), 25_000);
  const stopped = new Promise<null>((resolve) =>
    signal.addEventListener("abort", () => resolve(null), { once: true }),
  );
  try {
    while (!signal.aborted) {
      const page = await Promise.race([
        client
          .listAccountTrades({ assetId: req.assetId }, { ...options, signal })
          .firstPage(),
        stopped,
      ]);
      if (!page || signal.aborted) return false;
      // A failed trade is not an ambiguous receipt when the complete set
      // of trade IDs linked to this order is present and every one failed.
      const linked = page.items.filter((item) =>
        same(item.takerOrderId, reply.orderId),
      );
      if (
        reply.tradeIds.length > 0 &&
        linked.length === reply.tradeIds.length &&
        new Set(linked.map((item) => item.id)).size === linked.length &&
        linked.every(
          (item) =>
            reply.tradeIds.includes(item.id) &&
            item.assetId === req.assetId &&
            item.side === OrderSide.BUY &&
            item.traderSide === "TAKER" &&
            item.status === "TRADE_STATUS_FAILED",
        )
      )
        return "failed" as const;
      const result = filled(req, reply, minShares, page.items);
      if (result !== "pending") return result;
      await Promise.race([
        new Promise((resolve) => setTimeout(resolve, 1500)),
        stopped,
      ]);
    }
  } catch {
    // The order has already been accepted. Preserve its ID on read failure.
  } finally {
    clearTimeout(timeout);
  }
  return false;
}

// Read a single known order. A queue acknowledgment, empty trade page or
// transport failure alone never proves either settlement or cancellation.
async function readReceipt(
  client: SecureClient,
  wallet: string,
  expected: ReceiptCheck,
): Promise<ReceiptResult> {
  const { orderId, conditionId, side, price, shares, cost, t, claimed } =
    expected;
  if (
    !/^0x[0-9a-f]{64}$/i.test(orderId) ||
    !/^0x[0-9a-f]{64}$/i.test(conditionId) ||
    !(side === 1 || side === -1) ||
    !Number.isSafeInteger(t) ||
    t % 300 ||
    !Number.isSafeInteger(claimed) ||
    !((claimed >= t - MAX_PREOPEN_LEAD_SEC && claimed < t) || claimed >= t + 2) ||
    claimed >= t + latestEntryEnd ||
    !Number.isSafeInteger(cost) ||
    cost <= 0 ||
    price <= 0 ||
    price >= 1 ||
    !(shares > 0)
  )
    return "review";
  // Bound the entire lookup, even when several pages are needed.
  const read = { ...options, signal: AbortSignal.timeout(8000) };
  const order = await client.fetchOrder({ orderId }, read);
  const outcome = side === 1 ? "Up" : "Down";
  const at = Date.parse(order.createdAt) / 1000;
  const cap = micros(price);
  if (
    !same(order.id, orderId) ||
    !same(order.conditionId, conditionId) ||
    !same(order.makerAddress, wallet) ||
    order.owner !== client.credentials.key ||
    order.outcome !== outcome ||
    order.side !== OrderSide.BUY ||
    order.orderType !== OrderType.FOK ||
    !(
      at >= claimed - 5 && at < Math.min(claimed + 65, t + latestEntryEnd + 10)
    ) ||
    fillUnits(order.price) <= 0n ||
    fillUnits(order.price) > cap ||
    fillUnits(order.originalSize) <= 0n
  )
    return "review";
  // The legacy ledger stores the condition and direction, not a token ID.
  // Resolve their exact mapping from CLOB, including V2 position IDs.
  const { tokens } = await fetchMarketInfo(client, { conditionId }, read);
  if (
    tokens.length !== 2 ||
    tokens[0].assetId === tokens[1].assetId ||
    !tokens.some((token) => token.outcome === "Up") ||
    !tokens.some((token) => token.outcome === "Down") ||
    tokens.find((token) => token.outcome === outcome)?.assetId !== order.assetId
  )
    return "review";

  const sizeMatched = fillUnits(order.sizeMatched);
  const state = order.status.toUpperCase().replace(/^ORDER_STATUS_/, "");
  const cancelled =
    state === "CANCELED" || state === "CANCELLED" || state === "REJECTED";
  if (!cancelled && state !== "MATCHED") return "pending";
  const seen = new Set<string>();
  const linked = new Set(order.associateTrades);
  let pages = 0,
    confirmed = 0,
    failed = 0,
    units = 0n,
    notional = 0n;
  for await (const page of client.listAccountTrades(
    { assetId: order.assetId, market: conditionId },
    read,
  )) {
    if (page.limitReached || (++pages >= 3 && page.hasMore)) return "review";
    for (const fill of page.items) {
      if (!same(fill.takerOrderId, orderId)) {
        if (linked.has(fill.id)) return "review";
        continue;
      }
      const size = fillUnits(fill.size),
        paid = fillUnits(fill.price);
      if (
        !fill.id ||
        seen.has(fill.id) ||
        !same(fill.makerAddress, wallet) ||
        fill.owner !== order.owner ||
        !same(fill.conditionId, conditionId) ||
        fill.assetId !== order.assetId ||
        fill.outcome !== outcome ||
        fill.side !== OrderSide.BUY ||
        fill.traderSide !== "TAKER" ||
        size <= 0n ||
        paid <= 0n ||
        paid > cap
      )
        return "review";
      seen.add(fill.id);
      units += size;
      notional += size * paid;
      if (fill.status === "TRADE_STATUS_FAILED") failed++;
      else if (fill.status === "TRADE_STATUS_CONFIRMED") confirmed++;
      else return "pending";
    }
  }
  if (order.associateTrades.some((id) => !seen.has(id))) return "pending";
  if (cancelled)
    return sizeMatched === 0n && !seen.size ? "unfilled" : "review";
  if (!sizeMatched || units < sizeMatched) return "pending";
  if (units !== sizeMatched || (failed && confirmed)) return "review";
  // Automatic attempts reserve principal plus fee. Recover the principal
  // in integer cents from the six-place minimum share amount and price cap.
  const minimum = micros(shares);
  const cents = (minimum * cap + 5_000_000_000n) / 10_000_000_000n;
  const target = cents * 10_000_000_000n;
  if (
    units < minimum ||
    cents < 100n ||
    cents > BigInt(cost) ||
    target / cap !== minimum ||
    notional > target ||
    target - notional > BigInt(seen.size) * 1_000_000n
  )
    return "review";
  return failed ? "unfilled" : "matched";
}

function onlyClob(key: SessionKey) {
  return key.scopes.length === 1 && key.scopes[0] === SessionKeyKnownScope.CLOB;
}
function active(key: SessionKey | undefined, address: string) {
  check(
    key &&
      onlyClob(key) &&
      same(key.address, address) &&
      Number.isSafeInteger(key.validUntil) &&
      key.validUntil > now() + 10,
    "未找到有效的仅限订单簿交易授权，请暂停并核对授权",
  );
  return key.validUntil;
}

type Provider = EIP1193Provider & {
  isOkxWallet?: boolean;
  isOKExWallet?: boolean;
};
export function findOKX(): Provider {
  const host = window as Window & {
    okxwallet?: Provider & { ethereum?: Provider };
    ethereum?: Provider;
  };
  const injected = host.okxwallet?.ethereum ?? host.okxwallet;
  let discovered: Provider | undefined;
  const listen = (e: Event) => {
    const detail = (e as CustomEvent).detail;
    if (
      /^(?:com\.okex\.wallet|com\.okx\.wallet|com\.okx)$/i.test(
        detail?.info?.rdns,
      )
    ) {
      discovered = detail.provider;
    }
  };
  window.addEventListener("eip6963:announceProvider", listen);
  try {
    window.dispatchEvent(new Event("eip6963:requestProvider"));
  } finally {
    window.removeEventListener("eip6963:announceProvider", listen);
  }
  const okx =
    injected ??
    discovered ??
    (host.ethereum?.isOkxWallet || host.ethereum?.isOKExWallet
      ? host.ethereum
      : undefined);
  check(
    okx &&
      typeof okx.request === "function" &&
      typeof okx.on === "function" &&
      typeof okx.removeListener === "function",
    "请在安装 OKX 钱包扩展的浏览器或 OKX 钱包内置浏览器中打开本站",
  );
  return okx;
}

type Trade = {
  expectedId?: string;
  signedLimit?: Awaited<ReturnType<SecureClient["createLimitOrder"]>>;
  onDispatch?: () => void;
  req: Buy;
  guard: Guard;
  signed: boolean;
  ready: boolean;
  dispatched: boolean;
};
type Permit = {
  kind: "authorizations" | "revocations";
  address: string;
  sent: boolean;
  guard?: () => void;
  beforeGrant?: (address: string) => void;
};

export async function connectOKX(
  address: string,
  onDisconnect: () => void,
): Promise<LiveWallet> {
  try {
    check(
      validAddress(address.trim()),
      "请粘贴 Polymarket 个人菜单里的账户钱包地址",
    );
    const wallet = getAddress(address.trim());
    const provider = findOKX();
    const [account] = await provider.request({ method: "eth_requestAccounts" });
    check(account && validAddress(account), "请在 OKX 确认钱包连接");
    const owner = getAddress(account);
    check(
      !same(wallet, owner),
      "请输入 Polymarket Deposit Wallet 地址，不能填写 OKX 登录地址",
    );
    return await openWallet(
      { kind: "owner", provider, onDisconnect },
      owner,
      wallet,
    );
  } catch (error) {
    safe(error, "连接未完成，请核对 OKX 登录账户、Polygon 网络和钱包签名");
  }
}

type SessionAuthority = {
  kind: "session";
  address: string;
  signer: Signer;
  validUntil: number;
  stop: AbortSignal;
};

/** Local process entry point. The address and signer come from the same
 * freshly generated key. No key or signer is accepted from an HTTP request. */
export async function connectSession(
  owner: `0x${string}`,
  wallet: `0x${string}`,
  authority: SessionAuthority,
): Promise<LiveWallet> {
  try {
    check(
      Number.isSafeInteger(authority.validUntil) &&
        authority.validUntil > now() + 10 &&
        authority.validUntil <= now() + 180 * 86400,
      "请核对本机会话的授权期限",
    );
    check(same(await authority.signer.getAddress(), authority.address));
    return await openWallet(authority, owner, wallet);
  } catch (error) {
    if (error instanceof RequestRejectedError && error.status === 401)
      throw new InvalidSession("本机会话已失效，请重新授权");
    safe(error, "本机会话登录失败，请核对钱包、网络及授权。");
  }
}

async function openWallet(
  authority:
    | SessionAuthority
    | { kind: "owner"; provider: Provider; onDisconnect: () => void },
  owner: `0x${string}`,
  wallet: `0x${string}`,
): Promise<LiveWallet> {
  const provider = authority.kind === "owner" ? authority.provider : undefined;
  const onDisconnect =
    authority.kind === "owner" ? authority.onDisconnect : undefined;
  // Keep only public metadata in the long-lived closures. Dropping the secure
  // client on close also releases the last reference to the ephemeral signer.
  const local =
    authority.kind === "session"
      ? {
          address: authority.address,
          stop: authority.stop,
          validUntil: authority.validUntil,
        }
      : undefined;
  let closed = false,
    closeOnly: boolean | undefined,
    busy = false,
    balance = 0;
  let ownerClient: SecureClient | undefined,
    session: SecureClient | undefined,
    admin: SecureClient | undefined;
  let sessionAddress: string | null = local?.address ?? null,
    validUntil: number | null = local?.validUntil ?? null;
  let trade: Trade | undefined, permit: Permit | undefined;
  // Cancellation has its own one-shot permit. It can only target a known
  // local GTD acknowledgement or a GTD verified with the restored session.
  let cancelPermit: { id: string; sent: boolean } | undefined;
  const cancellable = new Set<string>();
  function acceptCancel(id: string) {
    if (cancellable.size >= 8)
      cancellable.delete(cancellable.values().next().value!);
    cancellable.add(id.toLowerCase());
  }
  let confirmation: AbortController | undefined;
  const lifetime = new AbortController();
  const alive = () =>
    check(!closed && !local?.stop.aborted, "钱包已断开，请重新连接");
  const allowOpening = () =>
    check(
      closeOnly === false,
      closeOnly ? "该账户当前只允许平仓" : "未确认账户开仓权限",
    );
  const canPause = () =>
    !closed &&
    closeOnly === false &&
    !trade?.dispatched &&
    !!session &&
    !!validUntil &&
    validUntil > now() + 10;
  function close() {
    if (closed) return;
    closed = true;
    lifetime.abort();
    confirmation?.abort();
    cancellable.clear();
    cancelPermit = undefined;
    ownerClient = admin = session = undefined;
    validUntil = null;
    balance = 0;
    local?.stop.removeEventListener("abort", close);
    for (const ev of ["accountsChanged", "chainChanged", "disconnect"] as const)
      provider?.removeListener(ev, disconnect);
  }
  function disconnect() {
    if (closed) return;
    close();
    onDisconnect?.();
  }
  async function connected() {
    alive();
    if (!provider) {
      check(validUntil && validUntil > now() + 10, "本机交易会话已过期");
      return;
    }
    const [accounts, chain] = await Promise.all([
      provider.request({ method: "eth_accounts" }),
      provider.request({ method: "eth_chainId" }),
    ]);
    alive();
    if (!same(accounts[0], owner) || Number(chain) !== polygon.id) {
      disconnect();
      throw new WalletError(
        "请将 OKX 切换至原登录账户和 Polygon 主网后重新连接",
      );
    }
  }
  function primary() {
    alive();
    const client = local ? session : ownerClient;
    check(client);
    return client;
  }
  async function exclusive<T>(
    run: () => Promise<T>,
    fallback: string,
    automatic = false,
  ): Promise<T> {
    alive();
    check(!busy, "请等待当前钱包操作完成");
    busy = true;
    try {
      return await run();
    } catch (e) {
      // A daemon buy already owns a durable reservation. Only refresh() may
      // expose a transient read as eligible for a same-opening preflight.
      if (!local && automatic && canPause() && e instanceof NetworkPause)
        throw e;
      safe(e, fallback);
    } finally {
      busy = false;
    }
  }

  // Narrow the SDK transport instead of proxying signed requests through the site.
  // A single-use permit is consumed at dispatch, including in the ambiguous timeout case.
  const transport: typeof fetch = async (input, init) => {
    alive();
    const request = new Request(input, init);
    const { origin, pathname } = new URL(request.url);
    const clob = origin === "https://clob.polymarket.com";
    const relay = origin === "https://relayer-v2.polymarket.com";
    const order = trade,
      approval = permit;
    if (local) {
      await connected();
      if (request.headers.has("POLY_ADDRESS"))
        check(
          same(request.headers.get("POLY_ADDRESS"), local.address),
          "交易会话地址不符",
        );
      check(
        !request.headers.has("RELAYER_API_KEY") &&
          (!relay || request.method === "GET"),
      );
      alive();
    }
    if (request.method === "POST" && clob && pathname === "/order") {
      check(order?.ready && !order.dispatched, "本场订单不可重复提交");
      if (order.req.gtd) {
        // GTD expiry and order type are wire fields outside the EIP-712
        // Order struct. Verify the final request before releasing the POST.
        const signed = order.signedLimit;
        const body = await request.clone().json();
        check(
          local &&
            signed &&
            session &&
            body.owner === session.credentials.key &&
            body.orderType === OrderType.GTD &&
            (body.postOnly ?? false) === (order.req.gtd.postOnly === true) &&
            body.order.expiration === String(expiration(order.req.gtd.t)) &&
            body.order.signature === signed.signature &&
            body.order.signatureType === signed.signatureType &&
            body.order.tokenId === signed.tokenId &&
            body.order.side === OrderSide.BUY &&
            body.order.makerAmount === signed.makerAmount &&
            body.order.takerAmount === signed.takerAmount &&
            same(body.order.maker, wallet) &&
            same(body.order.signer, wallet) &&
            String(body.order.salt) === signed.salt &&
            body.order.timestamp === signed.timestamp &&
            body.order.metadata === signed.metadata &&
            body.order.builder === signed.builder,
          "挂单请求与签名不一致",
        );
      }
      await connected();
      await order.guard();
      alive();
      allowOpening();
      request.signal.throwIfAborted();
      checkPreOpenWindow(order.req);
      if (order.req.gtd)
        gtdWindow(order.req.gtd.t, validUntil, order.req.gtd.preOpen === true);
      check(
        order === trade &&
          !order.dispatched &&
          (!order.req.automated ||
            (session && validUntil && validUntil > now() + 5)),
      );
      order.dispatched = true;
      try {
        order.onDispatch?.();
      } catch {
        /* Diagnostics never block a POST. */
      }
    } else if (
      local &&
      request.method === "DELETE" &&
      clob &&
      pathname === "/order"
    ) {
      const permit = cancelPermit;
      check(
        permit &&
          !permit.sent &&
          !new URL(request.url).search &&
          same(request.headers.get("POLY_ADDRESS"), local.address),
      );
      const body = await request.clone().json();
      await connected();
      check(
        permit === cancelPermit &&
          !permit.sent &&
          cancellable.has(permit.id) &&
          Object.keys(body).length === 1 &&
          body.orderID === permit.id,
      );
      request.signal.throwIfAborted();
      permit.sent = true;
    } else if (
      request.method === "POST" &&
      relay &&
      approval &&
      pathname === "/v1/session-signers/" + approval.kind
    ) {
      await connected();
      check(approval === permit && !approval.sent);
      if (approval.kind === "authorizations") allowOpening();
      approval.guard?.();
      approval.beforeGrant?.(approval.address);
      approval.sent = true;
    } else {
      check(
        (request.method === "GET" && (clob || relay)) ||
          (clob && request.method === "POST" && pathname === "/auth/api-key"),
        "已阻止不受支持的钱包操作",
      );
    }
    return walletFetch(request, lifetime.signal).catch((error: unknown) => {
      // Only mark exceptions at the actual read boundary. TypeErrors in
      // signer code, arguments or response validation must remain hard errors.
      if (
        request.method === "GET" &&
        !order?.dispatched &&
        canPause() &&
        temporaryFetchFailure(error)
      )
        throw new NetworkPause();
      throw error;
    });
  };

  function restricted(signer: Signer, automatic: boolean): Signer {
    return {
      getAddress: () => signer.getAddress(),
      async sendTransaction() {
        throw new WalletError("不允许钱包直接转账");
      },
      async signMessage() {
        throw new WalletError("不允许签署任意消息");
      },
      async signTypedData(data) {
        await connected();
        check(data.domain.chainId === polygon.id);
        if (data.primaryType === "TypedDataSign") {
          const current = trade;
          check(
            current && !current.signed && current.req.automated === automatic,
          );
          const { req } = current;
          const contents = data.message.contents as Record<string, unknown>;
          check(
            same(data.domain.verifyingContract, spender(req)) &&
              same(data.message.verifyingContract, wallet) &&
              same(contents.maker, wallet) &&
              same(contents.signer, wallet) &&
              contents.side === 0 &&
              contents.signatureType === SignatureType.POLY_1271 &&
              String(contents.tokenId) === req.assetId,
            "签名的市场、交易方向或钱包不符",
          );
          verifyAmount(req, {
            makerAmount: contents.makerAmount,
            takerAmount: contents.takerAmount,
          });
          await current.guard();
          alive();
          allowOpening();
          check(current === trade && !current.signed);
          checkPreOpenWindow(req);
          if (req.gtd) {
            check(
              local &&
                automatic &&
                data.domain.name === "Polymarket CTF Exchange" &&
                data.domain.version === (req.version === "v2" ? "3" : "2"),
            );
            gtdWindow(req.gtd.t, validUntil, req.gtd.preOpen === true);
            // Hash the inner exchange Order, not the Deposit Wallet envelope.
            // This ID is only a lookup candidate until the authenticated
            // endpoint verifies the original account, market and order terms.
            current.expectedId = hashTypedData({
              domain: data.domain,
              types: { Order: data.types.Order },
              primaryType: "Order",
              message: contents,
            });
          }
          current.signed = true;
        } else if (data.primaryType === "Batch") {
          const p = permit;
          check(
            !automatic &&
              p &&
              !p.sent &&
              same(data.domain.verifyingContract, wallet) &&
              same(data.message.wallet, wallet),
          );
          const calls = data.message.calls as Array<{
            value: bigint;
            target: string;
            data: string;
          }>;
          const grant = p.kind === "authorizations";
          const selector = toFunctionSelector(
            grant
              ? "authorizeSessionSigner(address,uint256)"
              : "revokeSessionSigner(address)",
          );
          const prefix =
            selector + p.address.slice(2).toLowerCase().padStart(64, "0");
          check(
            calls.length === 1 &&
              same(calls[0].target, wallet) &&
              calls[0].value === 0n &&
              calls[0].data.toLowerCase().startsWith(prefix) &&
              calls[0].data.length === prefix.length + (grant ? 64 : 0),
            "该签名包含不允许的操作",
          );
          if (grant) {
            const expiry = Number(BigInt("0x" + calls[0].data.slice(-64)));
            check(expiry > now() && expiry <= now() + 180 * 86400);
          }
          p.guard?.();
        } else
          check(
            data.primaryType === "ClobAuth" &&
              data.domain.name === "ClobAuthDomain" &&
              same(data.message.address, await signer.getAddress()),
          );
        alive();
        return signer.signTypedData(data);
      },
    };
  }
  const ownerSigner = provider
    ? restricted(
        signerFrom(
          createWalletClient({
            account: owner,
            chain: polygon,
            transport: custom(provider, { retryCount: 0 }),
          }),
        ),
        false,
      )
    : undefined;
  async function login(
    signer: Signer,
    sessionOwner?: string,
    relayKey?: string,
  ) {
    const client = await createSecureClient({
      wallet,
      signer,
      fetch: transport,
      ...(relayKey
        ? {
            apiKey: relayerApiKey({ address: owner, key: relayKey }),
            credentials: primary().credentials,
          }
        : {}),
    });
    alive();
    // An unknown address is classified as a session signer by the SDK. Checking
    // DEPOSIT_WALLET on its own is insufficient evidence of wallet ownership.
    check(
      client.account.walletType === WalletType.DEPOSIT_WALLET &&
        client.account.signerType ===
          (sessionOwner ? SignerType.SESSION_KEY : SignerType.OWNER) &&
        same(client.account.wallet, wallet) &&
        same(client.account.signer, sessionOwner ?? owner),
      "OKX 登录账户与 Polymarket Deposit Wallet 不匹配",
    );
    return client;
  }

  async function inspect(req?: Buy, viewOnly = false) {
    await connected();
    const account = primary();
    // fetchSessionKeys is restricted to the owner by the SDK. The browser
    // verifies CLOB scope and expiry from that list at grant. The local signer
    // must pass authenticated CLOB permission and collateral reads on each buy.
    const inspectGrant = !local && !!sessionAddress && validUntil !== null;
    const read = <T>(request: Promise<T>) =>
      request.catch((error: unknown) => {
        if (
          local &&
          error instanceof RequestRejectedError &&
          error.status === 401
        ) {
          validUntil = null;
          throw new InvalidSession("本机会话已失效，请重新授权");
        }
        if (local && !req && rateLimited(error)) throw new WalletRateLimit();
        if (
          req?.automated !== false &&
          canPause() &&
          interruptedRead(error, !!local)
        )
          throw new NetworkPause();
        throw error;
      });
    // Validate each successful read before choosing which failure to report.
    // A temporary balance outage must never hide a concurrent revocation.
    const [restricted, nextBalance] = await checkedReads(
      read(account.fetchClosedOnlyMode(options)).then((closedOnly) => {
        // Only an owner looking at the account without a session may
        // continue in this state. Revocation remains available separately.
        check(typeof closedOnly === "boolean", "未能核对 CLOB 账户权限");
        if (closedOnly) closeOnly = true;
        check(
          !closedOnly || (viewOnly && !req && !local && !sessionAddress),
          "该账户当前只允许平仓",
        );
        return closedOnly;
      }),
      read(
        fetchBalanceAllowance(
          account,
          { assetType: AssetType.COLLATERAL },
          options,
        ),
      ).then((funds) => {
        check(
          BigInt(funds.balance) >= 0n &&
            BigInt(funds.balance) <= BigInt(Number.MAX_SAFE_INTEGER),
          "余额数据异常",
        );
        if (req) {
          const cost = micros(req.maxSpend);
          check(
            BigInt(funds.balance) >= cost,
            "可用余额不足，请先在 Polymarket 核对余额",
          );
          const amount = Object.entries(funds.allowances).find(([address]) =>
            same(address, spender(req)),
          )?.[1];
          check(
            typeof amount === "bigint" && amount >= cost,
            "交易授权额度不足，请到 Polymarket 官方页面检查",
          );
        }
        return Number(funds.balance) / 1e6;
      }),
      inspectGrant
        ? read(account.fetchSessionKeys(options)).then((keys) => {
            alive();
            check(sessionAddress && validUntil, "会话授权已变化");
            const record = keys.find((k) => same(k.address, sessionAddress!));
            try {
              validUntil = active(record, sessionAddress);
            } catch (error) {
              // Revoked and expired keys must be re-authorized.
              session = undefined;
              validUntil = null;
              throw error;
            }
          })
        : Promise.resolve(),
    );
    alive();
    if (viewOnly) closeOnly = restricted;
    balance = nextBalance;
  }

  async function sessionAdmin(relayerKey: string) {
    check(ownerSigner, "请用 OKX 钱包管理会话授权");
    check(
      /^[!-~]{8,512}$/.test(relayerKey.trim()) &&
        !/^(?:0x)?(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(relayerKey.trim()),
      "请核对 Relayer API Key，切勿填写私钥、助记词或钱包地址",
    );
    await connected();
    return login(ownerSigner, undefined, relayerKey.trim());
  }
  async function remove(address: string, key?: string) {
    check(!local, "请用 OKX 钱包管理会话授权");
    check(validAddress(address), "请核对要撤销的会话地址");
    await connected();
    if (sessionAddress && same(address, sessionAddress)) {
      session = undefined;
      validUntil = null;
    }
    const controller = key !== undefined ? await sessionAdmin(key) : admin;
    check(controller, "请提供原账户的 Relayer API Key 以撤销授权");
    await retire(controller, address);
  }
  async function retire(
    controller: SecureClient,
    address: string,
    replacement?: { next: string; guard: () => void },
  ) {
    // Only an authenticated owner list can prove an old receipt is stale.
    // Neither local expiry nor a failed read is evidence of revocation.
    const list = await primary().fetchSessionKeys(options);
    const matches = list.filter((k) => same(k.address, address));
    if (replacement)
      check(
        !list.some((k) => same(k.address, replacement.next)),
        "新会话地址已有授权，请重新准备",
      );
    if (!replacement || matches.length > 0) {
      check(
        matches.length === 1 && onlyClob(matches[0]),
        "未找到该地址的唯一仅限订单簿授权，请在 Polymarket 核对",
      );
      permit = {
        kind: "revocations",
        address,
        sent: false,
        guard: replacement?.guard,
      };
      try {
        await controller.revokeSessionKey({ address });
      } finally {
        permit = undefined;
      }
      if (replacement) {
        const updated = await primary().fetchSessionKeys(options);
        check(
          !updated.some(
            (k) =>
              same(k.address, address) || same(k.address, replacement.next),
          ),
          "会话授权状态有变，请重新核对",
        );
      }
    }
    if (replacement) {
      await connected();
      replacement.guard();
    }
    if (sessionAddress && same(address, sessionAddress)) {
      sessionAddress = null;
      admin = undefined;
    }
  }

  const result: LiveWallet = {
    owner,
    wallet,
    get balance() {
      return balance;
    },
    get closeOnly() {
      return closeOnly;
    },
    get sessionAddress() {
      return sessionAddress;
    },
    get validUntil() {
      return validUntil;
    },
    get canReuseRelayer() {
      return !closed && !!ownerSigner && !!admin && !session;
    },
    close,
    async verifyReceipt(request) {
      if (!local || !session || closed) return "review";
      try {
        await connected();
        const verdict = await readReceipt(primary(), wallet, request);
        await connected();
        return verdict;
      } catch (error) {
        if (rateLimited(error)) return "review";
        if (error instanceof RequestRejectedError) {
          if (error.status === 404) return "pending";
          if (!isTransientStatus(error.status)) return "review";
        }
        return error instanceof WalletError ? "review" : "unavailable";
      }
    },
    async refresh() {
      try {
        await inspect(undefined, true);
      } catch (e) {
        // A 401 invalidates the local grant immediately. A concurrent read
        // may then fail its own session guard before sending its request.
        if (local && !closed && validUntil === null)
          throw new InvalidSession("本机会话已失效，请重新授权");
        if (canPause() && e instanceof NetworkPause) throw e;
        safe(e, "账户核验失败，请检查余额、授权和网络");
      }
    },
    async authorize(key, beforeGrant, externalAddress, replacement) {
      return exclusive(async () => {
        // Keep the address and callbacks bound to the same confirmation
        // across account reads, wallet prompts and relayer polling.
        const replace = replacement && {
          previous: replacement.previous,
          check: replacement.check,
          retired: replacement.retired,
        };
        if (externalAddress !== undefined) {
          check(
            typeof externalAddress === "string" &&
              validAddress(externalAddress) &&
              !same(externalAddress, owner) &&
              !same(externalAddress, wallet),
            "本机会话地址无效",
          );
        }
        if (replace) {
          check(
            !local &&
              !session &&
              externalAddress &&
              typeof beforeGrant === "function" &&
              typeof replace.retired === "function" &&
              typeof replace.check === "function" &&
              validAddress(replace.previous) &&
              !same(replace.previous, owner) &&
              !same(replace.previous, wallet) &&
              !same(replace.previous, externalAddress) &&
              (!sessionAddress || same(sessionAddress, replace.previous)),
            "原会话与当前账户或新会话不符，请重新核对",
          );
          replace.check();
          // A stopped external signer cannot be used again. Its grant may
          // already be absent, so retire() checks it separately from inspect().
          validUntil = null;
        } else check(!sessionAddress, "已有会话，请先核对并撤销原授权");
        allowOpening();
        await inspect();
        const controller =
          replace && key === "" ? admin : await sessionAdmin(key);
        check(controller, "请提供原账户的 Relayer API Key 以更新授权");
        const signer =
          externalAddress === undefined
            ? restricted(privateKey(generatePrivateKey()), true)
            : undefined;
        const address = signer
          ? await signer.getAddress()
          : getAddress(externalAddress!);
        if (replace) {
          await retire(controller, replace.previous, {
            next: address,
            guard: replace.check,
          });
          alive();
          replace.check();
          replace.retired();
          replace.check();
        }
        alive();
        admin = controller;
        sessionAddress = address;
        permit = {
          kind: "authorizations",
          address,
          sent: false,
          beforeGrant,
          guard: replace?.check,
        };
        try {
          const { sessionKey } = await controller.authorizeSessionKey({
            address,
            scopes: [SessionKeyKnownScope.CLOB],
          });
          active(sessionKey, address);
          // For local execution only the public address crosses the loopback
          // boundary. The browser has no signer for an external grant.
          const candidate = signer ? await login(signer, address) : undefined;
          const keys = await controller.fetchSessionKeys(options);
          alive();
          const expires = active(
            keys.find((k) => same(k.address, address)),
            address,
          );
          check(
            expires === sessionKey.validUntil,
            "会话有效期已变化，请重新核对",
          );
          validUntil = expires;
          session = candidate;
        } catch (e) {
          if (!permit.sent) {
            admin = undefined;
            sessionAddress = null;
          }
          throw e;
        } finally {
          permit = undefined;
        }
      }, "授权未完成，请核对 Relayer 密钥、钱包请求与会话授权记录");
    },
    revoke() {
      return exclusive(async () => {
        check(sessionAddress, "当前没有本机会话");
        await remove(sessionAddress);
      }, "撤销未确认，本机自动签名已停用，请在 Polymarket 核对");
    },
    revokeStored(address, key) {
      return exclusive(
        () => remove(address, key),
        "撤销未确认，请检查原账户授权记录",
      );
    },
    async buy(request, guard, onDispatch) {
      const req = { ...request };
      const placeOrder = async (): Promise<Outcome> => {
        allowOpening();
        check(!local || req.automated === true, "后台会话只允许已授权的自动单");
        check(!req.preOpen || local, "仅限已授权的后台盘前订单");
        checkPreOpenWindow(req);
        check(
          /^[1-9]\d{0,77}$/.test(req.assetId) &&
            BigInt(req.assetId) < 1n << 256n &&
            (req.version === "v1" || req.version === "v2") &&
            typeof req.automated === "boolean" &&
            typeof req.negRisk === "boolean" &&
            micros(req.amount) <= micros(req.maxSpend) &&
            micros(req.maxPrice) < 1000000n,
          "交易参数无效",
        );
        if (req.gtd !== undefined) {
          check(
            local && req.automated && req.gtd && typeof req.gtd === "object",
            "仅限已授权的后台自动挂单",
          );
          req.gtd = { ...req.gtd };
          gtdWindow(req.gtd.t, validUntil, req.gtd.preOpen === true);
          const principal = micros(req.amount),
            price = micros(req.maxPrice),
            shares = micros(req.gtd.shares);
          // A share target fixes the exact signed notional, down to
          // microdollars. Only a dollar target is rounded down to whole lots.
          check(
            typeof req.gtd.beforePost === "function" &&
              (req.gtd.postOnly === undefined ||
                (req.gtd.postOnly === true &&
                  req.gtd.fixedShares === undefined)) &&
              price % 100n === 0n &&
              shares % 10000n === 0n &&
              (req.gtd.fixedShares === true
                ? principal >= 1000000n &&
                  principal * 1000000n === shares * price
                : req.gtd.fixedShares === undefined &&
                  principal % 10000n === 0n &&
                  shares ===
                    ((principal * 1000000n) / price / 10000n) * 10000n),
            "限价挂单本金或份数无效",
          );
        }
        await inspect(req);
        const client = req.automated ? session : primary();
        check(client, "没有可用的交易会话");
        const current: Trade = {
          onDispatch,
          req,
          guard,
          ready: false,
          signed: false,
          dispatched: false,
        };
        trade = current;
        try {
          // placeMarketOrder may automatically approve an allowance and retry.
          // Use create + one post instead, never granting new spending approvals.
          const order = req.gtd
            ? await client.createLimitOrder({
                assetId: req.assetId,
                side: OrderSide.BUY,
                price: req.maxPrice,
                size: req.gtd.shares,
                expiration: expiration(req.gtd.t),
                // Keep the maker leg passive even if the book moves in transit.
                postOnly: req.gtd.postOnly === true,
              })
            : await client.createMarketOrder({
                assetId: req.assetId,
                side: OrderSide.BUY,
                amount: req.amount,
                maxSpend: req.maxSpend,
                maxPrice: req.maxPrice,
                orderType: OrderType.FOK,
              });
          alive();
          check(
            current.signed &&
              (req.gtd
                ? order.orderType === OrderType.GTD &&
                  order.expiration === expiration(req.gtd.t) &&
                  (order.postOnly ?? false) === (req.gtd.postOnly === true)
                : order.orderType === OrderType.FOK) &&
              order.side === OrderSide.BUY &&
              order.signatureType === SignatureType.POLY_1271 &&
              same(order.maker, wallet) &&
              same(order.signer, wallet) &&
              order.tokenId === req.assetId,
            "订单与确认内容不一致",
          );
          verifyAmount(req, order);
          if (req.gtd) {
            check(orderHash(current.expectedId));
            current.signedLimit = order;
            await req.gtd.beforePost(current.expectedId);
            alive();
            gtdWindow(req.gtd.t, validUntil, req.gtd.preOpen === true);
          }
          current.ready = true;
          const reply = await client.postOrder(order);
          if (!reply.ok) return { status: "rejected" };
          if (req.gtd) {
            if (!orderHash(reply.orderId)) throw new UnknownExecution();
            // A different acknowledgement is only a lookup hint. Require
            // a verified read before DELETE even if its shape looks valid.
            if (
              !closed &&
              current.expectedId &&
              same(reply.orderId, current.expectedId)
            )
              acceptCancel(reply.orderId);
            // An exchange MATCHED ack may still be partial or unsettled.
            return { status: "submitted", orderId: reply.orderId };
          }
          if (req.automated) {
            confirmation = new AbortController();
            const confirmed =
              !closed &&
              (await confirmAutomatic(
                client,
                req,
                reply,
                BigInt(order.takerAmount),
                confirmation,
              ));
            return {
              status:
                confirmed === "failed"
                  ? "rejected"
                  : confirmed
                    ? "matched"
                    : "submitted",
              orderId: reply.orderId,
            };
          }
          return {
            status:
              reply.status === OrderPostStatus.MATCHED
                ? "matched"
                : "submitted",
            orderId: reply.orderId,
          };
        } catch (error) {
          if (
            local &&
            error instanceof RequestRejectedError &&
            error.status === 401
          )
            validUntil = null;
          if (current.dispatched) {
            // A final, explicit refusal of the order must not be sized as
            // a fill. A timeout, server error, or lost reply remains unknown.
            if (
              req.automated &&
              error instanceof RequestRejectedError &&
              [400, 401, 403, 422, 451].includes(error.status)
            )
              return { status: "rejected" };
            throw new UnknownExecution();
          }
          if (req.automated && canPause() && interruptedRead(error, !!local))
            throw new NetworkPause();
          throw error;
        } finally {
          confirmation = undefined;
          trade = undefined;
        }
      };
      return exclusive(
        placeOrder,
        "订单未提交，请检查限价、钱包确认、市场时效和交易权限",
        req.automated,
      );
    },
  };
  try {
    local?.stop.addEventListener("abort", close, { once: true });
    for (const ev of ["accountsChanged", "chainChanged", "disconnect"] as const)
      provider?.on(ev, disconnect);
    await connected();
    const deployed = await isWalletDeployed(
      createPublicClient({ fetch: transport }),
      { wallet, type: WalletType.DEPOSIT_WALLET },
      options,
    );
    check(
      deployed,
      "未找到已部署的 Deposit Wallet，请先在 Polymarket 官方页面完成开户",
    );
    if (authority.kind === "session") {
      session = await login(
        restricted(authority.signer, true),
        authority.address,
      );
    } else {
      check(ownerSigner);
      ownerClient = await login(ownerSigner);
    }
    await result.refresh();
    alive();
    if (local) {
      result.watchUser = makeUserWatcher(() => session, lifetime.signal);
      result.readGtd = async (expected) => {
        const unavailable: GtdReport = {
          state: "unavailable",
          filled: 0,
          paid: 0,
        };
        if (!session || closed) return unavailable;
        const input = { ...expected };
        if (!orderHash(input.orderId))
          return { ...unavailable, state: "review" };
        try {
          await connected();
          const report = await readGtd(primary(), wallet, input);
          await connected();
          if (report.state === "live" || report.state === "pending")
            acceptCancel(input.orderId);
          else if (report.state === "closed")
            cancellable.delete(input.orderId.toLowerCase());
          return report;
        } catch {
          return unavailable;
        }
      };
      result.cancelGtd = async (orderId) => {
        check(
          orderHash(orderId) && cancellable.has(orderId.toLowerCase()),
          "未核实本站限价挂单，禁止撤单",
        );
        await connected();
        check(session && !cancelPermit && !closed);
        const id = orderId.toLowerCase();
        const authorization = { id, sent: false };
        cancelPermit = authorization;
        try {
          const response = await session.cancelOrder({ orderId: id });
          check(
            authorization.sent &&
              response.canceled.length === 1 &&
              same(response.canceled[0], id) &&
              Object.keys(response.notCanceled).length === 0,
          );
          cancellable.delete(id);
        } catch {
          throw new WalletError("未确认撤单，请核对挂单与实际成交");
        } finally {
          cancelPermit = undefined;
        }
      };
    }
    return result;
  } catch (e) {
    close();
    throw e;
  }
}

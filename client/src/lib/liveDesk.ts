import { checkManagementSession } from "./managementSession";
import { NetworkPause, checkedReads, isTransientStatus } from "./liveNetwork";
import type { LiveMarket } from "../../../shared/live-market";
import type { Opening } from "../../../shared/pulse";
import {
  checkOrderEv,
  checkIntent,
  type EvGate,
  type Ledger,
  type OrderIntent,
  type OrderRow,
} from "../../../shared/live-order";
import type { LiveWallet } from "./liveWallet";

async function readBody(response: Response, read = true) {
  try {
    return await response.json();
  } catch (error) {
    if (
      read &&
      response.ok &&
      (error instanceof TypeError ||
        (error instanceof Error &&
          ["TimeoutError", "AbortError", "NetworkError"].includes(error.name)))
    )
      throw new NetworkPause("读取响应时连接中断");
    return null;
  }
}
export const deskMarket = async (display = false): Promise<LiveMarket> => {
  const res = await fetch(
    display ? "/api/live/market?view=1" : "/api/live/market",
    {
      cache: "no-store",
      credentials: "same-origin",
      signal: AbortSignal.timeout(17500),
    },
  ).catch(() => null);
  if (!res) throw new NetworkPause("行情请求未完成，请检查工作台连接和网络");
  checkManagementSession(res.status);
  if (res.status === 401) throw Error("登录已过期，请重新登录后读取行情");
  const data = await readBody(res);
  if (isTransientStatus(res.status))
    throw new NetworkPause(data?.error || "盘口暂不可用");
  if (!res.ok || !data?.up || !data?.down)
    throw Error(data?.error || "盘口暂不可用");
  return data;
};
export async function ledger<T = Ledger>(body: unknown): Promise<T> {
  const read = (body as { op?: string } | null)?.op === "list";
  const res = await fetch("/api/live/ledger", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "Content-Type": "application/json", "X-Pulse5": "1" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(19000),
  }).catch((error) => {
    if (read) throw new NetworkPause("暂时无法连接订单记录");
    throw error;
  });
  checkManagementSession(res.status);
  if (read && isTransientStatus(res.status))
    throw new NetworkPause("订单记录暂不可用");
  const data = await readBody(res, read);
  if (!res.ok || !data)
    throw Error(data?.error || "未能确认订单记录，请在官网核对");
  return data;
}
// Each caller checks its own outbound connection. Never substitute the other endpoint's result.
export class RegionError extends Error {
  override name = "RegionError";
}
export async function region() {
  const result = await fetch("https://polymarket.com/api/geoblock", {
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  }).catch((error) => {
    throw new NetworkPause(
      error?.name === "TimeoutError"
        ? "Polymarket 地区查询超时，尚未确认交易资格"
        : "Polymarket 地区接口连接失败，尚未确认交易资格",
    );
  });
  if (!result.ok) void result.body?.cancel().catch(() => {});
  if (isTransientStatus(result.status))
    throw new NetworkPause(
      "Polymarket 地区查询失败（HTTP " + result.status + "），尚未确认交易资格",
      result.status === 429,
    );
  if (!result.ok)
    throw new RegionError(
      "Polymarket 地区查询失败（HTTP " + result.status + "），尚未确认交易资格",
    );
  const data = await readBody(result);
  const country =
    typeof data?.country === "string" ? data.country.trim().toUpperCase() : "";
  if (
    !/^[A-Z]{2}$/.test(country) ||
    ["XX", "T1", "ZZ"].includes(country) ||
    typeof data?.blocked !== "boolean"
  )
    throw new RegionError("Polymarket 未提供有效地区或交易状态，请重新核验");
  // https://docs.polymarket.com/api-reference/geoblock lists JP as
  // close-only on the Polymarket frontend, not on CLOB. Resolve this
  // country before login, then require explicit authenticated API status
  // before a grant, a reservation, or an order. Never override a CLOB denial.
  if (data.blocked && country !== "JP")
    throw new RegionError(
      "Polymarket 地区检查 · " + country + " · blocked=true，已暂停开仓。",
    );
  for (const status of [data.apiBlocked, data.api_blocked]) {
    if (status !== undefined && status !== false)
      throw new RegionError(
        "Polymarket 地区检查 · " + country + " · API 开仓权限未通过",
      );
  }
  for (const status of [data.closeOnly, data.close_only]) {
    if (status === true)
      throw new RegionError(
        "Polymarket 地区检查 · " + country + " · 当前仅允许平仓",
      );
    if (status !== undefined && status !== false)
      throw new RegionError(
        "Polymarket 地区检查 · " + country + " · 权限状态异常",
      );
  }
  return country;
}
// A country code is not evidence of account permissions.
export function openingIssue(
  country: string,
  wallet: Pick<LiveWallet, "closeOnly">,
) {
  if (wallet.closeOnly === true) return "该账户当前只允许平仓";
  if (country === "JP" && wallet.closeOnly !== false)
    return "尚未获得 CLOB 账户开仓权限，请重新核验账户";
  return "";
}

export const receiptLabels: Record<OrderRow["status"], string> = {
  reserved: "已预留，待核对",
  aborted: "未发送",
  unknown: "结果未知，请核对",
  matched: "已撮合",
  submitted: "已提交，待核对",
  rejected: "已拒绝",
};
export function checkTime(m: LiveMarket) {
  const now = Date.now() / 1000;
  if (Math.abs(now - m.now) > 4)
    throw Error("设备时钟或网络延迟异常，请开启自动校时");
  return now;
}
export class InsufficientFunds extends Error {}
export class QuoteExpired extends Error {}
export async function execute(
  wallet: LiveWallet,
  i: OrderIntent,
  localGuard: () => void,
  expectedCountry: string,
  deps = { ledger, region, deskMarket },
  hooks?: {
    refresh(): Promise<void>;
    dispatch(): void;
    verifyPreOpen?(book: LiveMarket, now: number): void;
    beforeGtdPost?(id: string, candidate: string): Promise<void>;
    evGateOverride?: EvGate;
  },
  opening?: Opening | null,
) {
  if (
    i.gtd &&
    (!i.automated ||
      !hooks?.beforeGtdPost ||
      !wallet.cancelGtd ||
      !wallet.readGtd)
  )
    throw Error("当前会话不支持限价挂单");
  let id: string | undefined,
    result: {
      status: OrderRow["status"];
      orderId?: string;
      receiptPending?: boolean;
    } = {
      status: "aborted",
    };
  const readMarket = async () => {
    localGuard();
    const [, book] = await checkedReads(
      deps.region().then((country) => {
        if (country !== expectedCountry)
          throw new RegionError("访问地区已变化，请重新核验");
      }),
      deps.deskMarket(),
    );
    localGuard();
    return book;
  };
  const validate = (book: LiveMarket) => {
    const now = Date.now() / 1000;
    if (
      now - book.now > 4 ||
      now - Math.min(book.up.timestamp, book.down.timestamp) > 5
    ) {
      // Only a formerly valid quote may be classified as stale. Never reuse it.
      checkIntent(i, book, book.now);
      throw new QuoteExpired("等待账户或地区核验时盘口已过期");
    }
    const checkedAt = checkTime(book);
    checkIntent(i, book, checkedAt);
    // A later quote can still fit the price cap while failing the net edge.
    // Recheck the same frozen opening on every wallet guard, including dispatch.
    if (i.preOpen) {
      if (!hooks?.verifyPreOpen) throw Error("盘前订单缺少信号复核");
      hooks.verifyPreOpen(book, checkedAt);
    } else {
      checkOrderEv(opening, i, book, checkedAt, hooks?.evGateOverride);
    }
  };
  localGuard();
  const [, market] = await checkedReads(
    // A hard account refusal or rate limit takes precedence over a
    // simultaneous transient public quote or price change.
    (hooks ? hooks.refresh() : wallet.refresh()).then(() => {
      const issue = openingIssue(expectedCountry, wallet);
      if (issue) throw new RegionError(issue);
    }),
    readMarket(),
  );
  localGuard();
  // Account reads can outlast the quote. Check freshness after both return.
  validate(market);
  if (!Number.isFinite(wallet.balance) || wallet.balance < 0)
    throw Error("暂时无法核验余额");
  if (wallet.balance < i.cost / 100)
    throw new InsufficientFunds("账户余额不足以覆盖本金与费用预留");
  // The atomic reservation is never retried or refunded automatically, even if
  // the browser is closed during a wallet request or an exchange reply is lost.
  const hold = await deps.ledger<{ ok: boolean; id: string }>({
    ...i,
    op: "reserve",
  });
  if (!hold.ok || !hold.id) throw Error("本站未确认预留，暂停交易");
  id = hold.id;
  try {
    localGuard();
    result = await wallet.buy(
      {
        assetId: i.assetId,
        amount: i.amount,
        maxSpend: i.cost / 100,
        maxPrice: i.price,
        version: i.version,
        negRisk: i.negRisk,
        automated: i.automated,
        ...(i.preOpen ? { preOpen: true as const, preOpenT: i.t } : {}),
        ...(i.gtd
          ? {
              gtd: {
                t: i.t,
                shares: i.shares,
                ...(i.hybrid || i.postOnly ? { postOnly: true as const } : {}),
                ...(i.shareSteps !== undefined
                  ? { fixedShares: true as const }
                  : {}),
                ...(i.preOpen ? { preOpen: true as const } : {}),
                beforePost: (candidate: string) =>
                  hooks!.beforeGtdPost!(hold.id, candidate),
              },
            }
          : {}),
      },
      async () => validate(await readMarket()),
      ...(hooks ? ([hooks.dispatch] as const) : []),
    );
  } catch (err) {
    const { UnknownExecution } = await import("./liveWallet");
    if (!(err instanceof UnknownExecution)) throw err;
    // UnknownExecution is emitted only after dispatch. Never send it again.
    result = { status: "unknown" };
    if (!i.automated) throw err;
  } finally {
    try {
      await deps.ledger({ op: "finish", id, ...result });
    } catch {
      // A committed reservation survives a lost finish response. Read it
      // back on the normal polling path. Never repeat either mutation.
      if (
        i.automated &&
        (result.status === "matched" ||
          result.status === "submitted" ||
          result.status === "unknown")
      ) {
        result = { ...result, status: "unknown", receiptPending: true };
      } else {
        throw Error("订单回执未能保存，请在 Polymarket 查看成交，切勿重复提交");
      }
    }
  }
  return result;
}

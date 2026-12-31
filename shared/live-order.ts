import type { ReviewVenue } from "./api";
import type { LiveMarket } from "./live-market";
import {
  openingEnd,
  latestEntryEnd,
  validLateEntry,
  type LateEntry,
} from "./entry-window";
import {
  evaluateGtdLimit,
  evaluateOrderbook,
  type OrderbookEvaluation,
} from "./engine";
import {
  slot,
  type Mode,
  type Opening,
  type Round,
  type Direction,
} from "./pulse";

/** Default minimum post-fee net EV in ten-thousandths of $1 (200 = 2.00¢ = 0.02). */
export const DEFAULT_MIN_NET_EV = 200;
export const MAX_MIN_NET_EV = 2500;
export type EvGate = {
  enabled: boolean;
  /** Minimum post-fee net edge in ten-thousandths of $1 (e.g. 200 = 2.00¢). */
  minNetEv: number;
};
export const defaultEvGate = (): EvGate => ({
  enabled: true,
  minNetEv: DEFAULT_MIN_NET_EV,
});
export function validEvGate(value: unknown): value is EvGate {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const g = value as Record<string, unknown>;
  return (
    typeof g.enabled === "boolean" &&
    typeof g.minNetEv === "number" &&
    Number.isSafeInteger(g.minNetEv) &&
    g.minNetEv >= 0 &&
    g.minNetEv <= MAX_MIN_NET_EV
  );
}
export function resolveEvGate(gate?: EvGate): EvGate {
  return gate ?? defaultEvGate();
}

// Store caps as integer USD cents. The limit is in ten-thousandths of one dollar.
export type Limits = { cost: number; daily: number; limit: number };
export type Sequence = {
  step: number;
  status: "ready" | "settling" | "locked";
  // An assumption belongs to strategy sizing only, never the exchange receipt.
  assumed?: boolean;
  canReconcile?: boolean;
  cycled?: boolean;
  revision: string;
  t?: number;
  side?: Direction;
  winner?: Direction;
};
export type OrderIntent = Limits & {
  gtd?: true;
  late?: LateEntry;
  evGate?: EvGate;
  account?: string;
  step?: number;
  revision?: string;
  stakes?: number[];
  shareSteps?: number[]; // Hundredths of a share, only on automated GTD.
  cycleAfterEight?: true;
  t: number;
  venue: ReviewVenue;
  mode: Mode;
  side: Direction;
  automated: boolean;
  requireAI: boolean;
  conditionId: string;
  assetId: string;
  price: number;
  amount: number;
  shares: number;
  version: LiveMarket["version"];
  negRisk: boolean;
};
export type OrderRow = Pick<
  OrderIntent,
  "t" | "venue" | "mode" | "side" | "price" | "shares" | "cost"
> & {
  id: string;
  resting?: import("./gtd").Resting;
  step?: number;
  assumed?: boolean;
  winner?: Direction | null;
  status:
    "reserved" | "aborted" | "unknown" | "matched" | "submitted" | "rejected";
  orderId: string | null;
};
export function isUncertainReceipt(status: OrderRow["status"]) {
  return (
    status === "unknown" || status === "submitted" || status === "reserved"
  );
}
export function assumesFill(
  status: OrderRow["status"],
  t: number,
  now: number,
) {
  // A reservation may still be in flight until its finish window closes.
  return (
    isUncertainReceipt(status) && (status !== "reserved" || now >= t + 300)
  );
}
export type Ledger = { rows: OrderRow[]; today: number; sequence?: Sequence };
export function cents(s: string) {
  const match = /^(0|[1-9]\d{0,6})(?:\.(\d{1,2}))?$/.exec(s.trim());
  return match
    ? Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"))
    : 0;
}
export function badLimits({ cost, daily, limit }: Limits) {
  if (
    ![cost, daily, limit].every(Number.isSafeInteger) ||
    cost <= 0 ||
    daily <= 0 ||
    cost > 1000000000 ||
    daily > 1000000000
  )
    return "请填写单笔和每日上限，最多两位小数";
  if (cost > daily) return "每日上限不能低于单笔上限";
  if (limit <= 0 || limit >= 10000)
    return "每份最高买价须大于 0 且低于 100 美分";
  return "";
}
const validStake = (n: unknown): n is number =>
  typeof n === "number" &&
  Number.isSafeInteger(n) &&
  n >= 100 &&
  n <= 1_000_000_000;

export function badStakes(stakes: unknown, daily: number): string {
  if (!Number.isSafeInteger(daily) || daily < 100 || daily > 1_000_000_000)
    return "请设置有效的每日上限";
  if (!Array.isArray(stakes) || stakes.length !== 8)
    return "请填写全部八档本金";
  // A sparse array must not bypass validation by skipping unset indexes.
  for (const n of stakes) {
    if (!validStake(n)) return "每档本金至少为 1 美元，最多两位小数";
    if (n > daily) return "每档本金均不得超过每日上限";
  }
  return "";
}

type Sizing = Pick<
  import("./background").LocalPlan,
  "stakes" | "shareSteps" | "gtd" | "limit"
>;

// Hundredths of a share × 1/10000 USD gives exact microdollars. Reserve
// against the configured cap even when the market rounds the price down.
const sharePrincipal = (units: number, limit: number) =>
  Math.ceil((units * limit) / 10000);
const validShareUnits = (units: number) =>
  Number.isSafeInteger(units) && units > 0 && units <= 1_000_000_000;

export function badSizing(plan: Sizing, max: number): string {
  const { stakes, shareSteps, gtd, limit } = plan;
  if (shareSteps === undefined) return badStakes(stakes, max);
  if (gtd !== true || !Array.isArray(stakes) || stakes.length !== 0)
    return "固定份额仅适用于限价挂单，不能同时指定本金";
  if (!Array.isArray(shareSteps) || shareSteps.length !== 8)
    return "请填写全部八档份额";
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit >= 10000)
    return "每份最高买价须大于 0 且低于 100 美分";
  if (!Number.isSafeInteger(max) || max < 100 || max > 1_000_000_000)
    return "请设置有效的美元预算上限";
  for (const units of shareSteps) {
    if (!validShareUnits(units)) return "每档份数须大于 0，最多两位小数";
    if (units * limit < 1_000_000)
      return "每档份额按最高买价计算须至少为 1 美元";
    if (sharePrincipal(units, limit) > max)
      return "每档份额按最高买价计算均不得超过预算上限";
  }
  return "";
}

// For a validated ladder. Step numbers are one-based throughout the ledger.
export function principalFor(plan: Sizing, step: number): number {
  return plan.shareSteps === undefined
    ? plan.stakes[step - 1]
    : sharePrincipal(plan.shareSteps[step - 1], plan.limit);
}

// The first argument is the validated plan owned by the background service.
export function confirmsShareSteps(
  approved: number[] | undefined,
  input: unknown,
) {
  return approved === undefined
    ? input === undefined
    : Array.isArray(input) &&
        input.length === approved.length &&
        approved.every((n, i) => n === input[i]);
}

function feeRate(m: LiveMarket) {
  const f = m.fee;
  return f &&
    f.exponent === 1 &&
    Number.isFinite(f.rate) &&
    f.rate >= 0 &&
    f.rate <= 1
    ? f.rate
    : null;
}

// For exponent 1 the taker fee is bounded by principal × rate.
// Reserve a full cent for rounding without shrinking the selected principal.
export function autoCost(principalCents: number, m: LiveMarket): number {
  if (!validStake(principalCents)) throw Error("自动本金无效");
  const rate = feeRate(m);
  if (rate === null) throw Error("未能核验当前场次费率，暂停下单");
  return principalCents + Math.ceil(principalCents * rate) + 1;
}

export function signalError(
  r: Round | undefined | null,
  mode: Mode,
  now: number,
  requireAI: boolean,
  until: number = openingEnd,
) {
  const elapsed = now - slot(now);
  if (elapsed < 2) return "等待新场次的正式开局";
  if (
    requireAI ||
    !Number.isInteger(until) ||
    until < openingEnd ||
    until > latestEntryEnd
  )
    until = openingEnd;
  if (elapsed >= until) return "已过开局前 " + until + " 秒，等待下一场";
  if (!r || r.t !== slot(now) || r.source !== "live")
    return "缺少实时开局，补录和预参考不会触发交易";
  if (!r.picks[mode]?.side) return "策略观望，本场不下单";
  if (!requireAI) return "";
  if (r.ai && r.ai.status !== "support")
    return r.ai.status === "pending"
      ? "等待 Gemini 复核"
      : "Gemini 未通过，本场跳过";
  if (r.ai?.status !== "support") return "等待同一来源的 Gemini 复核通过";
  return "";
}
export function validateBook(m: LiveMarket | undefined, now: number) {
  if (
    !m ||
    !Number.isFinite(now) ||
    m.t !== slot(now) ||
    m.closesAt !== m.t + 300 ||
    m.slug !== "btc-updown-5m-" + m.t
  )
    return "等待当前场次的 Polymarket 盘口";
  if (
    ![m.now, m.up.timestamp, m.down.timestamp].every(
      (n) => Number.isFinite(n) && now - n <= 5 && n <= now + 2,
    )
  )
    return "盘口超过 5 秒或时钟不同步，暂停下单";
  if (feeRate(m) === null) return "未能核验当前场次费率，暂停下单";
  return "";
}
// A price or depth change is safe to retry before the first claim.
// Never confuse it with an invalid market identity or intent.
export class OrderCondition extends Error {}

const fmtCents = (dollars: number) =>
  (Math.round(dollars * 10000) / 100).toFixed(2) + "¢";
const fmtSignedCents = (dollars: number) =>
  (dollars >= 0 ? "+" : "") + fmtCents(dollars);

export type EvGateCheck = {
  evaluation: OrderbookEvaluation | null;
  reason: string;
  retryable: boolean;
};

/**
 * Evaluate Polymarket post-fee net EV & sweep depth against a v2.0.0 calibrated opening.
 * - Enabled by default at minNetEv = 200 (2.00¢) for all v2.0.0 rounds.
 * - Preserves backward compatibility with pre-v2 legacy rounds/fixtures only when
 *   evGate is omitted AND the round has neither version "2.0.0" nor prob.
 * - Fails closed when evGate is explicitly enabled or when a v2.0.0 round lacks valid prob.
 */
export function evGateError(
  round: Opening | Round | null | undefined,
  mode: Mode,
  book: LiveMarket,
  now: number,
  stakeUsd: number,
  limit: number,
  options: { evGate?: EvGate; gtd?: boolean } = {},
): EvGateCheck {
  const gate = resolveEvGate(options.evGate);
  if (!gate.enabled) return { evaluation: null, reason: "", retryable: false };
  const hasV2Prob =
    !!round &&
    typeof round.prob === "number" &&
    Number.isFinite(round.prob) &&
    round.prob > 0 &&
    round.prob < 1;
  const isV2 = round?.version === "2.0.0" || round?.prob !== undefined;
  if (!hasV2Prob) {
    if (options.evGate?.enabled === true || isV2) {
      return {
        evaluation: null,
        reason: "当前信号缺少校准胜率，无法通过 EV-Gate 核验",
        retryable: false,
      };
    }
    return { evaluation: null, reason: "", retryable: false };
  }
  const step = Math.round(Number(book.tick) * 10000);
  const roundedLimit = step > 0 ? Math.floor(limit / step) * step : limit;
  const maxBuyPrice = roundedLimit / 10000;
  const minEdge = gate.minNetEv / 10000;
  const market = { ...book, now };
  const evaluation = options.gtd
    ? evaluateGtdLimit(round, mode, market, maxBuyPrice, {
        stakeUsd,
        minEdge,
        maxBookAgeSec: 5,
      })
    : evaluateOrderbook(round, mode, market, {
        stakeUsd,
        minEdge,
        maxBuyPrice,
        maxBookAgeSec: 5,
      });
  if (evaluation.allowed) {
    return { evaluation, reason: "", retryable: false };
  }
  switch (evaluation.reason) {
    case "insufficient_ev": {
      const evText =
        evaluation.netEdgeTaker !== null
          ? fmtSignedCents(evaluation.netEdgeTaker)
          : "—";
      const probText = (evaluation.prob * 100).toFixed(1) + "%";
      const priceText =
        evaluation.vwapAsk !== null ? fmtCents(evaluation.vwapAsk) : "—";
      const capText =
        evaluation.recommendedMaxTakerPrice !== null
          ? "，建议≤" + fmtCents(evaluation.recommendedMaxTakerPrice)
          : "";
      return {
        evaluation,
        reason:
          "扣费净期望 " +
          evText +
          " 低于 EV-Gate 门槛 " +
          fmtCents(minEdge) +
          "（胜率 " +
          probText +
          "，均价 " +
          priceText +
          capText +
          "）",
        retryable: true,
      };
    }
    case "insufficient_depth":
      return {
        evaluation,
        reason: "限价内卖盘深度不足以覆盖本笔金额（EV-Gate）",
        retryable: true,
      };
    case "price_above_max":
      return {
        evaluation,
        reason: "最低卖价高于最高买价上限（EV-Gate）",
        retryable: true,
      };
    case "empty_book":
      return {
        evaluation,
        reason: "当前卖盘为空（EV-Gate）",
        retryable: true,
      };
    case "stale_book":
      return {
        evaluation,
        reason: "盘口超过 5 秒或时钟不同步，暂停下单（EV-Gate）",
        retryable: false,
      };
    case "below_min_size":
      return {
        evaluation,
        reason: "按卖盘均价折算不足市场最低份数（EV-Gate）",
        retryable: false,
      };
    case "unknown_fee":
      return {
        evaluation,
        reason: "未能核验当前场次费率，暂停下单（EV-Gate）",
        retryable: false,
      };
    case "market_mismatch":
      return {
        evaluation,
        reason: "盘口场次与信号不一致，暂停下单（EV-Gate）",
        retryable: false,
      };
    default:
      return {
        evaluation,
        reason: "EV-Gate 核验未通过（" + evaluation.reason + "）",
        retryable: false,
      };
  }
}

export function checkEvGate(
  round: Opening | Round | null | undefined,
  mode: Mode,
  book: LiveMarket,
  now: number,
  stakeUsd: number,
  limit: number,
  options: { evGate?: EvGate; gtd?: boolean } = {},
): OrderbookEvaluation | null {
  const checked = evGateError(
    round,
    mode,
    book,
    now,
    stakeUsd,
    limit,
    options,
  );
  if (checked.reason) {
    if (checked.retryable) throw new OrderCondition(checked.reason);
    throw Error(checked.reason);
  }
  return checked.evaluation;
}
export function gtdSize(
  m: LiveMarket,
  limit: number,
  principalCents: number,
  shareUnits?: number,
) {
  const tick = Math.round(Number(m.tick) * 10000);
  if (
    !validStake(principalCents) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit >= 10000 ||
    ![1, 10, 100, 1000].includes(tick) ||
    limit < tick
  )
    throw Error("请检查本金、限价和最小报价单位");
  const cap = Math.floor(limit / tick) * tick;
  if (shareUnits !== undefined) {
    if (
      !validShareUnits(shareUnits) ||
      sharePrincipal(shareUnits, limit) !== principalCents
    )
      throw Error("固定份额与预留本金不一致");
    if (shareUnits * cap < 1_000_000)
      throw Error("本档份额按实际挂单价计算不足 1 美元");
  }
  // Only dollar sizing converts a budget back into shares.
  const shares =
    (shareUnits ?? Math.floor((principalCents * 10000) / cap)) / 100;
  if (!Number.isFinite(m.minSize) || m.minSize <= 0 || shares < m.minSize)
    throw Error(
      shareUnits === undefined
        ? "本档本金按限价折算后不足市场最低挂单份数"
        : "本档份额不足市场最低挂单份数",
    );
  return { price: cap / 10000, shares };
}
export function planOrder(
  m: LiveMarket,
  now: number,
  side: Direction,
  l: Limits & { late?: LateEntry; gtd?: true },
  principalCents?: number,
  shareUnits?: number,
) {
  const error = badLimits(l) || validateBook(m, now);
  if (error) throw Error(error);
  if (side !== 1 && side !== -1) throw Error("交易方向无效");
  if (shareUnits !== undefined && l.gtd !== true)
    throw Error("固定份额仅适用于限价挂单");
  if (principalCents !== undefined && autoCost(principalCents, m) !== l.cost)
    throw Error("本档本金或手续费已变化，请重新核对金额");
  const b = side === 1 ? m.up : m.down;
  const step = Math.round(Number(m.tick) * 10000);
  // Round the user limit down, never silently allow a higher price.
  const limit = Math.floor(l.limit / step) * step;
  if (!limit || limit >= 10000) throw Error("最高买价低于本场最小报价单位");
  const price = limit / 10000;
  if (l.gtd !== undefined) {
    if (
      l.gtd !== true ||
      l.late !== undefined ||
      principalCents === undefined ||
      ![now, m.now].every((n) => n >= m.t + 2 && n < m.t + openingEnd)
    )
      throw Error("限价挂单须在开局第 2 秒起至第 55 秒前提交");
    const { shares } = gtdSize(m, l.limit, principalCents, shareUnits);
    return {
      price,
      shares,
      amount:
        shareUnits === undefined
          ? principalCents / 100
          : (shareUnits * limit) / 1_000_000,
      assetId: b.assetId,
      conditionId: m.conditionId,
      version: m.version,
      negRisk: m.negRisk,
      estimate: shares,
    };
  }
  if (!b.asks.length) throw new OrderCondition("当前卖盘为空");
  if (l.late !== undefined) {
    if (principalCents === undefined || !validLateEntry(l.late, l.limit))
      throw Error("延长时段设置无效");
    // A fast price move or a check spanning second 55 must be evaluated on
    // the selected side again, right through the final pre-dispatch guard.
    const elapsed = Math.max(now, m.now) - m.t;
    if (elapsed >= l.late.until) throw Error("已过延长下单时段");
    if (elapsed >= openingEnd && !(b.asks[0].price >= l.late.min / 10000))
      throw new OrderCondition(
        "最低卖价 " +
          Math.round(b.asks[0].price * 10000) / 100 +
          "¢ 低于延长时段下限 " +
          l.late.min / 100 +
          "¢",
      );
  }
  if (b.asks[0].price > price)
    throw new OrderCondition(
      "最低卖价 " +
        Math.round(b.asks[0].price * 10000) / 100 +
        "¢ 超过买价上限 " +
        limit / 100 +
        "¢",
    );
  // For exponent 1, taker fee <= notional * rate. Keep one extra cent for rounding.
  const amountCents =
    principalCents ?? Math.floor((l.cost - 1) / (1 + m.fee!.rate));
  const amount = amountCents / 100;
  const shares = Math.floor((amountCents * 100 * 1e6) / limit) / 1e6;
  if (amountCents < 100 || shares < m.minSize)
    throw Error("金额不足以覆盖最低成交额、最小份数和费用");
  let remaining = amount,
    estimate = 0;
  for (const level of b.asks) {
    if (level.price > price || remaining <= 1e-8) break;
    const spend = Math.min(remaining, level.price * level.size);
    estimate += spend / level.price;
    remaining -= spend;
  }
  if (remaining > 1e-8)
    throw new OrderCondition("限价内卖盘深度不足，跳过本次交易");
  return {
    price,
    shares,
    amount,
    assetId: b.assetId,
    conditionId: m.conditionId,
    version: m.version,
    negRisk: m.negRisk,
    estimate,
  };
}
export function checkIntent(i: OrderIntent, m: LiveMarket, now: number) {
  if (
    i.gtd !== undefined &&
    (i.gtd !== true || !i.automated || i.late !== undefined)
  )
    throw Error("限价挂单仅适用于已确认的后台任务");
  if (
    i.late !== undefined &&
    (i.automated !== true || !validLateEntry(i.late, i.limit))
  )
    throw Error("延长时段仅适用于已确认的自动任务");
  if (i.evGate !== undefined && !validEvGate(i.evGate))
    throw Error("EV-Gate 净期望门槛设置无效");
  const until = i.late?.until ?? openingEnd;
  if (
    i.t !== m.t ||
    [now, m.now].some(
      (clock) =>
        !Number.isFinite(clock) || clock - i.t < 2 || clock - i.t >= until,
    )
  )
    throw Error("场次或交易时间窗口已变化");
  let principalCents: number | undefined;
  let shareUnits: number | undefined;
  if (i.automated === true) {
    const { account, revision, step, stakes } = i;
    const sizing = stakes && {
      stakes,
      limit: i.limit,
      gtd: i.gtd,
      shareSteps: i.shareSteps,
    };
    if (
      i.requireAI !== false ||
      (i.cycleAfterEight !== undefined && i.cycleAfterEight !== true) ||
      typeof account !== "string" ||
      !/^[0-9a-f]{64}$/.test(account) ||
      typeof revision !== "string" ||
      (revision !== "" &&
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
          revision,
        )) ||
      typeof step !== "number" ||
      !Number.isSafeInteger(step) ||
      step < 1 ||
      step > 8 ||
      !sizing ||
      badSizing(sizing, i.daily)
    )
      throw Error("自动交易账户、档位或下单设置无效");
    principalCents = principalFor(sizing, step);
    shareUnits = i.shareSteps?.[step - 1];
  } else if (
    i.automated !== false ||
    i.account !== undefined ||
    i.revision !== undefined ||
    i.step !== undefined ||
    i.cycleAfterEight !== undefined ||
    i.stakes !== undefined ||
    i.shareSteps !== undefined
  ) {
    throw Error("交易模式或档位参数不匹配");
  }
  const next = planOrder(m, now, i.side, i, principalCents, shareUnits);
  for (const k of [
    "price",
    "shares",
    "amount",
    "assetId",
    "conditionId",
    "version",
    "negRisk",
  ] as const) {
    if (next[k] !== i[k]) throw Error("场次、费用或限价发生变化，已停止提交");
  }
}

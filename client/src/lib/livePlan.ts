import {
  autoCost,
  badLimits,
  badSizing,
  cents,
  gtdSize,
  principalFor,
  resolveEvGate,
  sameEvGate,
  samePreOpenPlan,
  validateBook,
  type Ledger,
  type Sequence,
} from "../../../shared/live-order";
import type { LiveMarket } from "../../../shared/live-market";
import type { LocalPlan } from "../../../shared/background";

export const draftKey = "pulse5.auto.stakes.v1";
export const shareDraftKey = "pulse5.auto.shares.v1";

// Multiply hundredths, then check that even tier 8 round-trips through the
// same parser as a hand-entered value. Never truncate or cap the last tier.
export function tripleShares(first: string): string[] | undefined {
  const start = cents(first);
  if (!start) return;
  const last = start * 3 ** 7;
  if (cents(String(last / 100)) !== last) return;
  return Array.from({ length: 8 }, (_, i) => String((start * 3 ** i) / 100));
}

export function readDraft(key = draftKey) {
  try {
    const fields = JSON.parse(localStorage.getItem(key) ?? "null");
    if (
      Array.isArray(fields) &&
      fields.length === 8 &&
      fields.every((x) => typeof x === "string" && x.length <= 10)
    )
      return fields as string[];
  } catch {}
  return Array<string>(8).fill("");
}

type Sizing = Pick<LocalPlan, "stakes" | "shareSteps">;
export function sameSizing(a: Sizing, b: Sizing) {
  return (
    JSON.stringify(a.stakes) === JSON.stringify(b.stakes) &&
    JSON.stringify(a.shareSteps) === JSON.stringify(b.shareSteps)
  );
}

export function samePreOpen(a: LocalPlan["preOpen"], b: LocalPlan["preOpen"]) {
  return a && b ? samePreOpenPlan(a, b) : a === b;
}

// Compare effective settings, including options not exposed by the editor.
// Older saved plans omit default flags and the default EV threshold.
export function samePlan(a: LocalPlan, b: LocalPlan) {
  const gateA = resolveEvGate(a.evGate),
    gateB = resolveEvGate(b.evGate);
  return (
    sameSizing(a, b) &&
    a.mode === b.mode &&
    a.source === b.source &&
    a.daily === b.daily &&
    a.total === b.total &&
    a.limit === b.limit &&
    !!a.gtd === !!b.gtd &&
    !!a.hybrid === !!b.hybrid &&
    samePreOpen(a.preOpen, b.preOpen) &&
    !!a.earlyCompare === !!b.earlyCompare &&
    a.late?.min === b.late?.min &&
    a.late?.until === b.late?.until &&
    sameEvGate(gateA, gateB)
  );
}

export async function walletTag(address: string) {
  const data = new TextEncoder().encode(
    "pulse5/auto/v1/" + address.toLowerCase(),
  );
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
export function sequenceNote(sequence?: Sequence) {
  if (!sequence) return "连接钱包后核对当前档位";
  if (sequence.status === "locked")
    return "旧版记录已连续错 8 笔，档位已锁定。请核对后手动重置。";
  if (sequence.status === "settling")
    return (
      "第 " +
      sequence.step +
      " 笔" +
      (sequence.assumed ? "回执未确认，按已成交计算，" : "") +
      "等待官方结算后自动继续。"
    );
  return "";
}

// A new five-minute book can briefly disappear at rollover. Wait for it without
// clearing the user's session. Only a verified next step can allocate a budget.
export function budgetFor(
  fields: string[],
  day: string,
  cap: string,
  manual: string,
  automated: boolean,
  log: Ledger | undefined,
  book: LiveMarket | undefined,
  now: number,
  balance?: number,
  continuousTotal?: string,
  fixedShares = false,
) {
  const steps = fields.map(cents),
    daily = cents(day),
    limit = cents(cap);
  const shareSteps = automated && fixedShares ? steps : undefined;
  const stakes = shareSteps ? [] : steps;
  const sizing = {
    stakes,
    limit,
    ...(shareSteps ? { shareSteps, gtd: true as const } : {}),
  };
  const continuous = automated && continuousTotal !== undefined;
  const total =
    continuous && continuousTotal.trim() !== ""
      ? cents(continuousTotal)
      : undefined;
  const sequence = log?.sequence;
  const next =
    automated && sequence?.status === "ready" ? sequence.step : undefined;
  const wait = automated ? sequenceNote(sequence) : "";
  const quote = validateBook(book, now);
  let error = automated ? badSizing(sizing, daily) : "";
  if (!error && total !== undefined && badSizing(sizing, total))
    error = shareSteps
      ? "累计上限需覆盖每档按最高买价计算的本金，留空则不设累计上限"
      : "累计上限需覆盖每档本金，最多两位小数，留空则不设累计上限";
  const shareCaps =
    shareSteps && !error
      ? shareSteps.map((_, i) => principalFor(sizing, i + 1))
      : undefined;
  const principal = next ? (shareCaps ?? stakes)[next - 1] : undefined;
  if (shareSteps && shareCaps && !quote && book) {
    for (const [i, units] of shareSteps.entries()) {
      try {
        gtdSize(book, limit, shareCaps[i], units);
      } catch (e) {
        error =
          "第 " +
          (i + 1) +
          " 笔 · " +
          (e instanceof Error ? e.message : "份数不符合本场要求");
        break;
      }
    }
  }
  let cost = automated ? 0 : cents(manual);
  if (automated && !error && !wait && !quote && book && principal) {
    cost = autoCost(principal, book);
    if (cost > daily) error = "当前档位本金加费用预留超过每日上限";
    else if (total !== undefined && cost > total)
      error = "累计上限不足以覆盖本笔本金与费用预留";
  }
  const limits = { cost, limit, daily };
  if (!error && (!automated || cost)) error = badLimits(limits);
  if (!error && !(limit > 0 && limit < 10000))
    error = "每份最高买价须大于 0 且低于 100 美分";
  if (!error && log && cost) {
    if (!continuous && log.today + cost > daily)
      error = "今日可用额度不足，不能提交本笔";
    else if (
      balance !== undefined &&
      (!Number.isFinite(balance) || balance < 0)
    )
      error = "暂时无法核验账户余额";
    else if (balance !== undefined && balance < cost / 100)
      error = "账户余额不足以覆盖本金与费用预留";
  }
  const dailyWait = !!(
    continuous &&
    log &&
    cost &&
    !error &&
    log.today + cost > daily
  );
  return {
    stakes,
    shareSteps,
    shareCaps,
    limits,
    principal,
    next,
    wait,
    quote,
    error,
    total,
    dailyWait,
  };
}

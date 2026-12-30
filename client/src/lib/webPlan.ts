import { modes } from "../../../shared/pulse";
import { reviewLabel } from "../../../shared/api";
import { badStakes } from "../../../shared/live-order";
import type { LocalPlan } from "../../../shared/background";

// A tab can remember a pending plan. It cannot restore a grant or sign an order.
export type WebPlan = Omit<LocalPlan, "total"> & {
  account: string;
  owner: string;
  country: string;
};
const key = "pulse5.web.pending.v20";

export function planKey(p: WebPlan) {
  return JSON.stringify([
    p.stakes,
    null,
    p.daily,
    p.limit,
    p.mode,
    p.source,
    null,
    true,
    false,
    p.account,
  ]);
}
export function rememberPlan(plan: WebPlan | null) {
  try {
    // A VPS-only share ladder must never reopen here as an amount-based FOK.
    if (!plan || plan.shareSteps !== undefined) {
      sessionStorage.removeItem(key);
      return !plan;
    } else {
      const { account, owner, country, mode, source, stakes, daily, limit } =
        plan;
      sessionStorage.setItem(
        key,
        JSON.stringify({
          account,
          owner,
          country,
          mode,
          source,
          stakes,
          daily,
          limit,
        }),
      );
    }
    return true;
  } catch {
    return false;
  }
}
export function readPlan(): WebPlan | null {
  try {
    const p = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (
      !p ||
      p.shareSteps !== undefined ||
      typeof p.account !== "string" ||
      !/^[a-f0-9]{64}$/.test(p.account) ||
      typeof p.owner !== "string" ||
      !/^0x[0-9a-f]{40}$/i.test(p.owner) ||
      typeof p.country !== "string" ||
      !/^[A-Z]{2}$/.test(p.country) ||
      !modes.includes(p.mode) ||
      typeof p.source !== "string" ||
      !(p.source === "auto" || Object.hasOwn(reviewLabel, p.source)) ||
      !Number.isSafeInteger(p.limit) ||
      p.limit <= 0 ||
      p.limit >= 10000 ||
      badStakes(p.stakes, p.daily)
    )
      return null;
    const { account, owner, country, mode, source, stakes, daily, limit } = p;
    return { account, owner, country, mode, source, stakes, daily, limit };
  } catch {
    return null;
  }
}

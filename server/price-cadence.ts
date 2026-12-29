import type { LocalPlan } from "../shared/background";
import { openingEnd } from "../shared/entry-window";

// This only schedules the next read. Prices, depth and time windows are
// always revalidated by planOrder with an authoritative book.
export function priceCadence(
  plan: Pick<LocalPlan, "limit" | "late">,
  elapsed: number,
  ask?: number,
) {
  if (!ask || !Number.isFinite(ask) || ask <= 0 || ask >= 1) return 2500;
  const price = Math.round(ask * 10000);
  const floor = elapsed >= openingEnd && plan.late ? plan.late.min : 0;
  const gap = Math.max(price - plan.limit, floor - price);
  return gap >= 2000 ? 3000 : gap >= 1000 ? 2000 : gap >= 500 ? 1000 : 500;
}

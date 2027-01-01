import { OrderSide, OrderType, type SecureClient } from "@polymarket/client";
import { fetchMarketInfo } from "@polymarket/client/actions";
import { latestEntryEnd, openingEnd } from "../../../shared/entry-window";
import { MAX_PREOPEN_LEAD_SEC } from "../../../shared/engine";
import type { GtdCheck, GtdReport } from "../../../shared/gtd";

const hash = /^0x[0-9a-f]{64}$/i;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const micro = 1_000_000n;
class ConflictingEvidence extends Error {}
function requireEvidence(ok: unknown): asserts ok {
  if (!ok) throw new ConflictingEvidence();
}
function micros(value: number) {
  const n = Math.round(value * 1e6);
  requireEvidence(n > 0 && Number.isSafeInteger(n) && n / 1e6 === value);
  return BigInt(n);
}
function decimal(value: string) {
  const m = /^(\d{1,16})(?:\.(\d{1,6})0*)?$/.exec(value);
  requireEvidence(m);
  return BigInt(m[1]) * micro + BigInt((m[2] ?? "").padEnd(6, "0"));
}

// Order details are authoritative for the outstanding quantity, but not
// final settlement. A missing order or trade response can never prove a zero.
export async function readGtd(
  client: SecureClient,
  wallet: string,
  expected: GtdCheck,
): Promise<GtdReport> {
  try {
    const { orderId, conditionId, assetId, t, claimed, side, shares, price } =
      expected;
    requireEvidence(
      hash.test(orderId) &&
        hash.test(conditionId) &&
        /^[1-9]\d{0,77}$/.test(assetId) &&
        BigInt(assetId) < 1n << 256n &&
        Number.isSafeInteger(t) &&
        t > 0 &&
        t % 300 === 0 &&
        Number.isSafeInteger(claimed) &&
        claimed >= (expected.preOpen ? t - MAX_PREOPEN_LEAD_SEC : t + 2) &&
        claimed < (expected.preOpen ? t : t + openingEnd) &&
        (side === 1 || side === -1) &&
        price < 1 &&
        /^0x[0-9a-f]{40}$/i.test(wallet) &&
        same(client.account.wallet, wallet) &&
        client.credentials.key,
    );
    const quantity = micros(shares),
      cap = micros(price);
    const read = {
      retries: 0,
      timeout: 5000,
      signal: AbortSignal.timeout(8000),
    };
    const order = await client.fetchOrder({ orderId }, read);
    const outcome = side === 1 ? "Up" : "Down";
    const created = Date.parse(order.createdAt) / 1000;
    const matched = decimal(order.sizeMatched);
    requireEvidence(
      same(order.id, orderId) &&
        same(order.conditionId, conditionId) &&
        same(order.makerAddress, wallet) &&
        order.owner === client.credentials.key &&
        order.orderType === OrderType.GTD &&
        order.side === OrderSide.BUY &&
        order.assetId === assetId &&
        order.outcome === outcome &&
        created >= claimed - 5 &&
        created < t + 65 &&
        order.expiresAt &&
        Date.parse(order.expiresAt) === (t + latestEntryEnd + 60) * 1000 &&
        decimal(order.price) === cap &&
        decimal(order.originalSize) === quantity &&
        matched <= quantity,
    );
    const { tokens } = await fetchMarketInfo(client, { conditionId }, read);
    requireEvidence(
      tokens.length === 2 &&
        tokens[0].assetId !== tokens[1].assetId &&
        tokens.some((token) => token.outcome === "Up") &&
        tokens.some((token) => token.outcome === "Down") &&
        tokens.find((token) => token.outcome === outcome)?.assetId === assetId,
    );
    const status = order.status.toUpperCase().replace(/^ORDER_STATUS_/, "");
    const live = status === "LIVE";
    const removed = [
      "CANCELED",
      "CANCELLED",
      "CANCELED_MARKET_RESOLVED",
      "EXPIRED",
      "INVALID",
    ].includes(status);
    const terminal = removed || (status === "MATCHED" && matched > 0n);
    // associateTrades is optional/deprecated. Check any listed references,
    // never infer a non-fill from an absent list or an empty list alone.
    const linked = new Set(order.associateTrades);
    const seen = new Set<string>();
    let pages = 0,
      finished = false,
      unresolved = false;
    let reported = 0n,
      confirmed = 0n,
      paid = 0n;
    // A complementary match can have a different top-level asset and side.
    // Restrict by condition, then identify the exact maker leg or taker order.
    for await (const page of client.listAccountTrades(
      { market: conditionId },
      read,
    )) {
      requireEvidence(
        !page.limitReached && ++pages <= 3 && !(pages === 3 && page.hasMore),
      );
      finished = !page.hasMore;
      for (const trade of page.items) {
        const taker = same(trade.takerOrderId, orderId);
        const legs = trade.makerOrders.filter((leg) =>
          same(leg.orderId, orderId),
        );
        if (!taker && !legs.length) {
          requireEvidence(!linked.has(trade.id));
          continue;
        }
        requireEvidence(
          trade.id &&
            !seen.has(trade.id) &&
            same(trade.conditionId, conditionId) &&
            (taker
              ? trade.traderSide === "TAKER" && !legs.length
              : trade.traderSide === "MAKER" && legs.length === 1),
        );
        const execution = taker ? trade : legs[0];
        const units = decimal(taker ? trade.size : legs[0].matchedAmount);
        const amount = decimal(execution.price);
        requireEvidence(
          execution.owner === order.owner &&
            same(execution.makerAddress, wallet) &&
            execution.assetId === assetId &&
            execution.outcome === outcome &&
            execution.side === OrderSide.BUY &&
            units > 0n &&
            units <= decimal(trade.size) &&
            amount > 0n &&
            amount <= cap &&
            (taker || amount === cap),
        );
        seen.add(trade.id);
        reported += units;
        requireEvidence(reported <= quantity);
        if (trade.status === "TRADE_STATUS_CONFIRMED") {
          confirmed += units;
          paid += units * amount;
        } else if (trade.status !== "TRADE_STATUS_FAILED") unresolved = true;
      }
    }
    requireEvidence(pages > 0 && finished);
    // A fill can arrive between the order and trade GETs. Keep the reservation
    // until both snapshots agree, including any failed or unconfirmed fills.
    const complete =
      !unresolved &&
      reported === matched &&
      order.associateTrades.every((id) => seen.has(id));
    return {
      state: !complete
        ? "pending"
        : terminal
          ? "closed"
          : live
            ? "live"
            : "pending",
      filled: Number(confirmed) / 1e6,
      paid: Number(paid) / 1e12,
    };
  } catch (error) {
    return {
      state: error instanceof ConflictingEvidence ? "review" : "unavailable",
      filled: 0,
      paid: 0,
    };
  }
}

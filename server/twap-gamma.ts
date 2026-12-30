import { official } from "./feed";

export type BoundaryPair = {
  condition: string;
  nextCondition: string;
  start?: string;
  end?: string;
  final?: string;
  winner?: 1 | -1;
};

export class BoundaryConflict extends Error {
  override name = "BoundaryConflict";
}

const source = "https://data.chain.link/streams/btc-usd-twap-60s-streams";
type Row = Record<string, unknown>;
function check(ok: unknown): asserts ok {
  if (!ok) throw new BoundaryConflict("Gamma 场次或边界价格校验不通过");
}
function row(input: unknown): Row {
  check(input && typeof input === "object" && !Array.isArray(input));
  return input as Row;
}
function matches(input: unknown, t: number) {
  return (
    typeof input === "string" &&
    input.replace(/(?:\.0+)?(?:Z|\+00:00)$/, ".000Z") ===
      new Date(t * 1000).toISOString()
  );
}

// Read the original number token, never a decimal reconstructed from a double.
// Node 24 supplies the source even when the nearest JS number loses precision.
function preservePrice(
  key: string,
  value: unknown,
  context?: { source?: string },
) {
  if (
    (key === "priceToBeat" || key === "finalPrice") &&
    typeof value === "number"
  ) {
    check(context?.source);
    return context.source;
  }
  return value;
}

function price(rows: Row[], key: "priceToBeat" | "finalPrice") {
  let raw: string | undefined;
  for (const item of rows) {
    const value = item[key];
    if (value == null || value === "") continue;
    check(
      typeof value === "string" &&
        /^(?:0|[1-9]\d{0,11})(?:\.\d{1,36})?$/.test(value) &&
        /[1-9]/.test(value),
    );
    check(raw === undefined || fixed(raw) === fixed(value));
    raw ??= value;
  }
  return raw;
}
function fixed(value: string) {
  const [whole, fraction = ""] = value.split(".");
  return whole.padStart(12, "0") + fraction.padEnd(36, "0");
}

function identify(event: Row, t: number) {
  const slug = `btc-updown-5m-${t}`;
  check(
    event.slug === slug &&
      matches(event.startTime, t) &&
      matches(event.endDate, t + 300) &&
      (event.resolutionSource == null || event.resolutionSource === source) &&
      Array.isArray(event.markets) &&
      event.markets.length === 1,
  );
  const market = row(event.markets[0]);
  const rules = row(market.cryptoMarketConfig);
  const id = market.conditionId;
  check(
    market.slug === slug &&
      matches(market.eventStartTime, t) &&
      matches(market.endDate, t + 300) &&
      market.resolutionSource === source &&
      rules.asset === "btc" &&
      rules.duration === "5m" &&
      rules.twapEnabled === true &&
      rules.twapLookbackSeconds === 60 &&
      typeof id === "string" &&
      /^0x[\da-f]{64}$/i.test(id) &&
      !/^0x0+$/i.test(id),
  );
  let labels = market.outcomes;
  if (typeof labels === "string") {
    try {
      labels = JSON.parse(labels);
    } catch {
      throw new BoundaryConflict("Gamma 方向格式异常");
    }
  }
  check(
    Array.isArray(labels) &&
      labels.length === 2 &&
      labels.includes("Up") &&
      labels.includes("Down"),
  );
  const rows = [
    row(event.eventMetadata ?? {}),
    row(market.eventMetadata ?? {}),
    event,
    market,
  ];
  return {
    condition: id.toLowerCase(),
    start: price(rows, "priceToBeat"),
    final: price(rows, "finalPrice"),
  };
}

async function boundedText(response: Response, signal: AbortSignal) {
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new Error("Gamma 场次数据暂不可用");
  }
  const reader = response.body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0,
    text = "";
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > 512_000) throw new Error("Gamma 场次响应过大");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

/** A separate public read for observation only. Never feed estimates to the ledger. */
export async function readBoundaries(
  t: number,
  signal: AbortSignal,
): Promise<BoundaryPair> {
  signal.throwIfAborted();
  if (!Number.isSafeInteger(t) || t < 0 || t % 300 || t > 253_402_300_000 - 600)
    throw new RangeError("Invalid five-minute boundary");
  const url = new URL("https://gamma-api.polymarket.com/events/keyset");
  const slugs = [t, t + 300].map((time) => `btc-updown-5m-${time}`);
  for (const slug of slugs) url.searchParams.append("slug", slug);
  // Reserve a third slot so duplicate rows cannot be hidden by pagination.
  url.searchParams.set("limit", "3");
  // Gamma caches event queries for up to five minutes, even at rollover.
  // Keep both events in scope while sharing one freshness bucket per 5 s.
  const cutoff = Math.max(
    (t + 600) * 1000,
    Math.floor(Date.now() / 5000) * 5000 + 305_000,
  );
  url.searchParams.set("end_date_max", new Date(cutoff).toISOString());
  const stop = AbortSignal.any([signal, AbortSignal.timeout(6000)]);
  const response = await fetch(url, {
    signal: stop,
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    headers: { Accept: "application/json", "Cache-Control": "no-cache" },
  });
  const body = await boundedText(response, stop);
  const page = row(JSON.parse(body, preservePrice));
  const data = page.events;
  check(Array.isArray(data) && !page.next_cursor);
  const events = new Map<string, Row>();
  for (const item of data) {
    const event = row(item);
    const slug = event.slug;
    check(
      typeof slug === "string" && slugs.includes(slug) && !events.has(slug),
    );
    events.set(slug, event);
  }
  const prior = events.get(slugs[0]),
    next = events.get(slugs[1]);
  if (!prior || !next) throw new Error("等待相邻场次数据");
  const { condition, start, final } = identify(prior, t);
  const { condition: nextCondition, start: end } = identify(next, t + 300);
  check(condition !== nextCondition);
  const winner = official(prior, t, condition)?.side;
  if (winner && start && final)
    check((fixed(final) >= fixed(start) ? 1 : -1) === winner);
  // Keep the previous final and the next opening separate. A discrepancy
  // must remain visible even when the official winner has already arrived.
  return { condition, nextCondition, start, end, final, winner };
}

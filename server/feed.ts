import type { Bar, Official, Quote } from "../shared/pulse";

const COINBASE = "https://api.exchange.coinbase.com/products/BTC-USD";
const GAMMA = "https://gamma-api.polymarket.com/events";
const DAY = 86_400;
const MINUTE_CHUNK = 240; // Inclusive upstream endpoints still remain below 300 candles.
const OFFICIAL_CHUNK = 50;
const REQUEST_TIMEOUT = 7_000;
const GATE_PAIR = "BTC_USDT";
const REFERENCE = {
  kraken: {
    bars: "https://api.kraken.com/0/public/OHLC?pair=XBTUSD&interval=1",
    trades: "https://api.kraken.com/0/public/Trades?pair=XBTUSD&count=5",
  },
  bitstamp: {
    bars: "https://www.bitstamp.net/api/v2/ohlc/btcusd/?step=60&limit=240",
    trades: "https://www.bitstamp.net/api/v2/transactions/btcusd/?time=minute",
  },
  gate: {
    bars: `https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=${GATE_PAIR}&interval=1m&limit=240`,
    trades: `https://api.gateio.ws/api/v4/spot/trades?currency_pair=${GATE_PAIR}&limit=5`,
  },
} as const;
type ReferenceVenue = keyof typeof REFERENCE;
type FeedSource = "coinbase" | "gamma" | ReferenceVenue;
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

// Global per-source start spacing also bounds concurrent calls made by the monitor.
const gates: Record<FeedSource, number> = {
  coinbase: 0,
  gamma: 0,
  kraken: 0,
  bitstamp: 0,
  gate: 0,
};
async function pace(source: FeedSource, deadline: number) {
  const now = Date.now();
  const at = Math.max(now, gates[source]);
  if (at >= deadline) throw new Error("Feed deadline exceeded");
  gates[source] = at + (source === "gamma" ? 270 : 180);
  if (at > now) await sleep(at - now);
}

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`Public feed HTTP ${status}`);
  }
}

async function json(
  url: URL,
  source: FeedSource,
  deadline: number,
  cancel?: AbortSignal,
): Promise<unknown> {
  cancel?.throwIfAborted();
  await pace(source, deadline);
  cancel?.throwIfAborted();
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("Feed deadline exceeded");
  const timeout = AbortSignal.timeout(Math.min(REQUEST_TIMEOUT, remaining));
  const response = await fetch(url, {
    signal: cancel ? AbortSignal.any([timeout, cancel]) : timeout,
    redirect: "error",
    credentials: "omit",
    headers: {
      Accept: "application/json",
      "User-Agent": "Pulse5/1.0 (BTC market research dashboard)",
    },
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new HttpError(response.status);
  }
  // Limit decompressed response size as well as time; no secrets or custom URLs are accepted.
  const limit = source === "gamma" ? 3_000_000 : 200_000;
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Empty public feed response");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("Public feed response too large");
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function numeric(value: unknown): number | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !value.trim()) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
function positive(value: unknown): number | null {
  const n = numeric(value);
  return n !== null && n > 0 ? n : null;
}
function unix(value: number) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 253_402_300_000;
}

// Each request owns its own grid. Once a timestamp conflicts it stays excluded.
class MinuteBars {
  private bars = new Map<number, Bar>();
  private conflicts = new Set<number>();

  add(row: unknown[], start: number, end: number) {
    const values = row.map(numeric);
    if (values.some((v) => v === null)) return;
    const [t, o, h, l, c, v] = values as number[];
    if (
      !unix(t) ||
      t % 60 !== 0 ||
      t < start ||
      t >= end ||
      Math.min(l, h, o, c) <= 0 ||
      v < 0 ||
      l > Math.min(o, c) ||
      h < Math.max(o, c) ||
      l > h
    )
      return;
    const previous = this.bars.get(t);
    if (
      previous &&
      (previous.o !== o ||
        previous.h !== h ||
        previous.l !== l ||
        previous.c !== c ||
        previous.v !== v)
    ) {
      this.conflicts.add(t);
      this.bars.delete(t);
    } else if (!this.conflicts.has(t)) this.bars.set(t, { t, o, h, l, c, v });
  }

  sorted() {
    return [...this.bars.values()].sort((a, b) => a.t - b.t);
  }
}
async function workers<T>(
  items: T[],
  count: number,
  work: (item: T) => Promise<void>,
) {
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(count, items.length) }, async () => {
      while (cursor < items.length) await work(items[cursor++]);
    }),
  );
}

/** Actual Coinbase minute-open timestamps in [start,end), including a forming minute if published.
 * Missing minutes stay missing. Any failed chunk rejects instead of pretending a transport outage is a market gap.
 */
export async function fetchBars(
  start: number,
  end: number,
  format: "unix" | "iso" | "recent" | "advanced" | "closed" = "unix",
  stopAt = Infinity,
  cancel?: AbortSignal,
): Promise<Bar[]> {
  if (!unix(start) || !unix(end) || end < start || end - start > 3 * DAY)
    throw new RangeError(
      "Bars require Unix seconds, start <= end and a span of at most three days",
    );
  if (start === end) return [];
  if (format === "recent" && end - start > MINUTE_CHUNK * 60)
    throw new RangeError("Recent range too long");
  const parts: Array<[number, number]> = [];
  const stop = Math.ceil(end / 60) * 60;
  for (let lo = Math.floor(start / 60) * 60; lo < stop; lo += MINUTE_CHUNK * 60)
    parts.push([lo, Math.min(stop, lo + MINUTE_CHUNK * 60)]);
  const bars = new MinuteBars();
  const deadline = Math.min(stopAt, Date.now() + 45_000);
  await workers(parts, 3, async ([lo, hi]) => {
    const advanced = format === "advanced";
    const url = new URL(
      advanced
        ? "https://api.coinbase.com/api/v3/brokerage/market/products/BTC-USD/candles"
        : `${COINBASE}/candles`,
    );
    url.searchParams.set("granularity", advanced ? "ONE_MINUTE" : "60");
    if (format !== "recent") {
      const stamp = (n: number) =>
        format === "iso" ? new Date(n * 1000).toISOString() : String(n);
      url.searchParams.set("start", stamp(lo));
      const until =
        format === "closed" || advanced
          ? Math.min(hi, Math.floor(Date.now() / 1000))
          : hi;
      url.searchParams.set("end", stamp(until));
    }
    const data = await json(url, "coinbase", deadline, cancel);
    const items = record(data)?.candles;
    const rows =
      advanced && Array.isArray(items)
        ? items.map((item) => {
            const c = record(item);
            return c
              ? [c.start, c.low, c.high, c.open, c.close, c.volume]
              : null;
          })
        : data;
    if (!Array.isArray(rows))
      throw new Error("Invalid Coinbase candles response");
    for (const row of rows) {
      if (!Array.isArray(row) || row.length !== 6) continue;
      const [t, l, h, o, c, v] = row;
      bars.add([t, o, h, l, c, v], Math.max(start, lo), Math.min(end, hi));
    }
  });
  return bars.sorted();
}

/** Trade timestamp from Coinbase, not local receipt time, and the ticker's last executed price. */
export async function fetchQuote(): Promise<Quote> {
  const row = record(
    await json(new URL(`${COINBASE}/ticker`), "coinbase", Date.now() + 9_000),
  );
  const price = positive(row?.price);
  const milliseconds =
    typeof row?.time === "string" ? Date.parse(row.time) : NaN;
  const t = Math.floor(milliseconds / 1000);
  if (price === null || !Number.isFinite(milliseconds) || !unix(t))
    throw new Error("Invalid Coinbase ticker");
  return { t, price };
}

async function referenceRows(
  venue: ReferenceVenue,
  kind: "bars" | "trades",
  stopAt = Infinity,
  cancel?: AbortSignal,
): Promise<unknown[]> {
  if (typeof venue !== "string" || !Object.hasOwn(REFERENCE, venue))
    throw new RangeError("Unknown reference venue");
  const url = new URL(REFERENCE[venue][kind]);
  const payload = await json(
    url,
    venue,
    Math.min(stopAt, Date.now() + 6_500),
    cancel,
  );
  let rows: unknown;
  if (venue === "kraken") {
    const body = record(payload);
    if (Array.isArray(body?.error) && !body.error.length)
      rows = record(body.result)?.XXBTZUSD;
  } else if (venue === "bitstamp" && kind === "bars") {
    const data = record(record(payload)?.data);
    if (data?.pair === "BTC/USD") rows = data.ohlc;
  } else {
    rows = payload;
  }
  if (!Array.isArray(rows))
    throw new Error(`Invalid ${venue} ${kind} response`);
  return rows;
}

/** Keep the forming minute for charts. Only the exchange can supply missing minutes. */
export async function fetchReferenceBars(
  venue: ReferenceVenue,
  stopAt = Infinity,
  cancel?: AbortSignal,
): Promise<Bar[]> {
  const rows = await referenceRows(venue, "bars", stopAt, cancel);
  const bars = new MinuteBars();
  const end = Math.floor(Date.now() / 60_000) * 60 + 60;
  const start = end - (venue === "kraken" ? 720 : 240) * 60;
  for (const row of rows) {
    if (venue === "kraken") {
      if (!Array.isArray(row) || row.length !== 8) continue;
      const [t, o, h, l, c, , v] = row;
      bars.add([t, o, h, l, c, v], start, end);
    } else if (venue === "gate") {
      if (!Array.isArray(row) || row.length !== 8) continue;
      // Gate returns quote turnover before prices and the BTC volume last.
      const [t, , c, h, l, o, v, closed] = row;
      if (closed !== (numeric(t) === end - 60 ? "false" : "true")) continue;
      bars.add([t, o, h, l, c, v], start, end);
    } else {
      const candle = record(row);
      if (!candle) continue;
      const { timestamp, open, high, low, close, volume } = candle;
      bars.add([timestamp, open, high, low, close, volume], start, end);
    }
  }
  return bars.sorted();
}

/** Compare fractional exchange times before truncating and break ties by trade ID. */
export async function fetchReferenceQuote(
  venue: ReferenceVenue,
): Promise<Quote> {
  const rows = await referenceRows(venue, "trades");
  const now = Date.now() / 1000;
  const trades = new Map<number, Quote>();
  let latest: (Quote & { id: number }) | null = null;
  for (const row of rows) {
    let id, t, price;
    if (venue === "kraken") {
      if (!Array.isArray(row) || row.length !== 7) continue;
      id = positive(row[6]);
      t = positive(row[2]);
      price = positive(row[0]);
    } else if (venue === "gate") {
      const trade = record(row);
      if (trade?.currency_pair !== GATE_PAIR) continue;
      const ms = positive(trade.create_time_ms);
      if (ms === null || Math.floor(ms / 1000) !== positive(trade.create_time))
        continue;
      id = positive(trade.id);
      t = ms / 1000;
      price = positive(trade.price);
    } else {
      const trade = record(row);
      if (!trade || (trade.pair != null && trade.pair !== "BTC/USD")) continue;
      id = positive(trade.tid);
      t = positive(trade.date);
      price = positive(trade.price);
      if (!Number.isInteger(t)) continue;
    }
    if (
      id === null ||
      !Number.isSafeInteger(id) ||
      t === null ||
      t > now ||
      !unix(Math.floor(t)) ||
      price === null
    )
      continue;
    const prior = trades.get(id);
    if (prior && (prior.t !== t || prior.price !== price))
      throw new Error(`Conflicting ${venue} trade ID`);
    trades.set(id, { t, price });
    if (!latest || t > latest.t || (t === latest.t && id > latest.id))
      latest = { t, price, id };
  }
  if (!latest) throw new Error(`Invalid ${venue} trades`);
  return { t: Math.floor(latest.t), price: latest.price };
}

function array(value: unknown): unknown[] | null {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return Array.isArray(value) ? value : null;
}
function isTime(value: unknown, t: number) {
  return typeof value === "string" && Date.parse(value) === t * 1000;
}

export function official(
  event: Record<string, unknown>,
  t: number,
  expected?: string,
): Official | null {
  const slug = `btc-updown-5m-${t}`;
  const matching =
    array(event.markets)
      ?.map(record)
      .filter((m) => m?.slug === slug) ?? [];
  if (event.closed !== true || matching.length !== 1) return null;
  const market = matching[0]!;
  if (
    expected !== undefined &&
    (!/^0x[a-f0-9]{64}$/i.test(expected) ||
      typeof market.conditionId !== "string" ||
      market.conditionId.toLowerCase() !== expected.toLowerCase())
  )
    return null;
  if (
    market.closed !== true ||
    !isTime(event.startTime, t) ||
    !isTime(market.eventStartTime, t) ||
    !isTime(market.endDate, t + 300) ||
    (event.endDate != null && !isTime(event.endDate, t + 300))
  )
    return null;
  const statuses = [market.resolutionStatus, market.umaResolutionStatus].filter(
    (s) => s != null && s !== "",
  );
  if (!statuses.includes("resolved") || statuses.some((s) => s !== "resolved"))
    return null;
  const outcomes = array(market.outcomes);
  const prices = array(market.outcomePrices)?.map(numeric);
  if (
    !outcomes ||
    !prices ||
    outcomes.length !== 2 ||
    prices.length !== 2 ||
    !outcomes.includes("Up") ||
    !outcomes.includes("Down") ||
    prices.filter((p) => p === 1).length !== 1 ||
    prices.filter((p) => p === 0).length !== 1
  )
    return null;
  const side = outcomes[prices.indexOf(1)] === "Up" ? 1 : -1;
  // If metadata appears in multiple places, every supplied value must agree.
  const sources = [
    record(event.eventMetadata),
    record(market.eventMetadata),
    event,
    market,
  ];
  const values: Array<number | null> = [];
  for (const key of ["priceToBeat", "finalPrice"]) {
    const supplied = sources
      .map((s) => s?.[key])
      .filter((v) => v != null && v !== "");
    const parsed = supplied.map(positive);
    if (parsed.some((v) => v === null) || new Set(parsed).size > 1) return null;
    values.push(parsed[0] ?? null);
  }
  const [start, end] = values;
  if (start !== null && end !== null && (end >= start ? 1 : -1) !== side)
    return null;
  return { side, start, end };
}

/** Only explicit, closed and time-matched Gamma resolutions. Missing entries mean unsettled/unavailable.
 * Repeated slug parameters are supported by Gamma; batches never fetch unrelated event pages.
 * A bounded second batch checks omitted slugs, without a 100-request single-event fan-out.
 */
export async function fetchOfficial(
  times: number[],
  expectedConditions?: ReadonlyMap<number, string>,
): Promise<Map<number, Official>> {
  if (times.some((t) => !unix(t) || t % 300 !== 0))
    throw new RangeError("Official times must be five-minute Unix seconds");
  const unique = [...new Set(times)].sort((a, b) => a - b);
  if (unique.length > 200)
    throw new RangeError("At most 200 distinct official slots per call");
  const result = new Map<number, Official>();
  if (!unique.length) return result;
  const parts: number[][] = [];
  for (let i = 0; i < unique.length; i += OFFICIAL_CHUNK)
    parts.push(unique.slice(i, i + OFFICIAL_CHUNK));
  const deadline = Date.now() + (expectedConditions ? 7500 : 15_000);
  let stopped = false;
  async function batch(part: number[], retry: boolean): Promise<void> {
    if (stopped || Date.now() >= deadline) return;
    const url = new URL(GAMMA);
    for (const t of part) url.searchParams.append("slug", `btc-updown-5m-${t}`);
    url.searchParams.set("limit", String(part.length));
    // A cached "active" response can outlive the entire next opening. For
    // settlement checks only, scope the query to the latest 5 s boundary.
    // The exact event, condition and resolution checks below still apply.
    if (
      expectedConditions &&
      part.every((t) => (t + 300) * 1000 <= Date.now())
    ) {
      const cutoff = Math.floor(Date.now() / 5000) * 5000 + 5000;
      url.searchParams.set("end_date_max", new Date(cutoff).toISOString());
    }
    try {
      const data = await json(url, "gamma", deadline);
      if (!Array.isArray(data)) return;
      const expected = new Map(part.map((t) => [`btc-updown-5m-${t}`, t]));
      const grouped = new Map<number, Record<string, unknown>[]>();
      for (const raw of data) {
        const event = record(raw);
        const t =
          typeof event?.slug === "string"
            ? expected.get(event.slug)
            : undefined;
        if (t === undefined || !event) continue;
        const group = grouped.get(t) ?? [];
        group.push(event);
        grouped.set(t, group);
      }
      for (const [t, events] of grouped) {
        // Duplicate upstream slugs are ambiguous, even when one of them looks resolved.
        if (events.length !== 1) continue;
        const expected = expectedConditions?.get(t);
        if (expectedConditions && !expected) continue;
        const value = official(events[0], t, expected);
        if (value) result.set(t, value);
      }
      const missing = part.filter((t) => !grouped.has(t));
      if (retry && missing.length) await batch(missing, false);
    } catch (error) {
      if (error instanceof HttpError && error.status === 429) stopped = true;
      // Timeout/transient failure leaves these slots absent; never infer a winner from a quote.
    }
  }
  await workers(parts, 2, (part) => batch(part, true));
  return new Map([...result].sort(([a], [b]) => a - b));
}

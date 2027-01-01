import { latestEntryEnd } from "../shared/entry-window";
import { MAX_PREOPEN_LEAD_SEC } from "../shared/engine";
import type { LiveBook, LiveLevel, LiveMarket } from "../shared/live-market";

const GAMMA = "https://gamma-api.polymarket.com/events?slug=";
const BOOK = "https://clob.polymarket.com/book?token_id=";
const INVALID = "市场或盘口数据不完整，已暂停实盘";
const STALE = "盘口已过期或时间不一致，请刷新";
const TICKS = ["0.1", "0.01", "0.001", "0.0001"] as const;
type RecordValue = Record<string, unknown>;

export class MarketError extends Error {
  override name = "MarketError";
  constructor(
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}
function ensure(ok: unknown, message = INVALID): asserts ok {
  if (!ok) throw new MarketError(message);
}
function record(x: unknown) {
  ensure(x && typeof x === "object" && !Array.isArray(x));
  return x as RecordValue;
}
function pair(x: unknown): unknown[] {
  if (typeof x === "string") {
    try {
      x = JSON.parse(x);
    } catch {
      throw new MarketError("Gamma 场次的合约标识或方向格式异常");
    }
  }
  ensure(Array.isArray(x) && x.length === 2 && x[0] !== x[1]);
  return x;
}
function decimal(x: unknown) {
  ensure(
    typeof x === "number" || (typeof x === "string" && /^\d+(\.\d+)?$/.test(x)),
  );
  const n = Number(x);
  ensure(Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER);
  return n;
}
function asset(x: unknown) {
  ensure(
    typeof x === "string" &&
      /^[1-9]\d{0,77}$/.test(x) &&
      BigInt(x) < 2n ** 256n,
  );
  return x;
}
function matches(x: unknown, time: number) {
  return typeof x === "string" && Date.parse(x) === time * 1000;
}
function schedule(m: RecordValue): LiveMarket["fee"] {
  if (m.feesEnabled === false) return { rate: 0, exponent: 1, takerOnly: true };
  if (m.feeSchedule == null) return null;
  const f = record(m.feeSchedule);
  const rate = decimal(f.rate),
    exponent = decimal(f.exponent);
  ensure(rate <= 1 && exponent <= 10 && typeof f.takerOnly === "boolean");
  return { rate, exponent, takerOnly: f.takerOnly };
}

// The outcome label and the trading identifier at the SAME array index are a pair.
// Gamma may supply both fields. Only market.version selects the trading protocol.
function identify(data: unknown, slug: string, t: number) {
  ensure(
    Array.isArray(data) && data.length === 1,
    "未找到唯一的 BTC 五分钟场次",
  );
  const e = record(data[0]);
  ensure(Array.isArray(e.markets) && e.markets.length === 1);
  const m = record(e.markets[0]);
  ensure(
    e.slug === slug &&
      m.slug === slug &&
      matches(e.startTime, t) &&
      matches(m.eventStartTime, t) &&
      matches(m.endDate, t + 300) &&
      matches(e.endDate, t + 300),
    "场次时间不匹配，暂停实盘",
  );
  {
    const rules = record(m.cryptoMarketConfig);
    ensure(
      m.resolutionSource ===
        "https://data.chain.link/streams/btc-usd-twap-60s-streams" &&
        rules.asset === "btc" &&
        rules.duration === "5m" &&
        rules.twapEnabled === true &&
        rules.twapLookbackSeconds === 60,
      "BTC 五分钟事件结算规则有变，请在 Polymarket 核对",
    );
  }
  ensure(
    [e, m].every(
      (x) =>
        x.active === true &&
        x.closed === false &&
        x.archived !== true &&
        x.tradingEligible !== false &&
        x.pendingDeployment !== true &&
        x.deploying !== true,
    ) &&
      m.enableOrderBook === true &&
      m.acceptingOrders === true &&
      e.enableOrderBook !== false &&
      (!m.resolutionStatus || m.resolutionStatus === "active") &&
      !m.umaResolutionStatus,
    "本场暂不接受交易",
  );
  ensure(
    typeof m.negRisk === "boolean" &&
      (e.negRisk == null || e.negRisk === m.negRisk),
  );
  const conditionId = m.conditionId;
  ensure(
    typeof conditionId === "string" &&
      /^0x[0-9a-f]{64}$/i.test(conditionId) &&
      !/^0x0+$/i.test(conditionId),
  );
  const version = m.version ?? "v1";
  ensure(
    (version === "v1" || version === "v2") &&
      (e.version == null || e.version === version),
    "不支持此市场协议",
  );
  const outcomes = pair(m.outcomes);
  ensure(outcomes.includes("Up") && outcomes.includes("Down"));
  const ids = pair(version === "v2" ? m.positionIds : m.clobTokenIds).map(
    asset,
  );
  const minSize = decimal(m.orderMinSize);
  ensure(minSize > 0);
  return {
    conditionId,
    version,
    minSize,
    negRisk: m.negRisk,
    fee: schedule(m),
    upId: ids[outcomes.indexOf("Up")],
    downId: ids[outcomes.indexOf("Down")],
  } as const;
}

export function readDepth(data: unknown, highest: boolean): LiveLevel[] {
  ensure(Array.isArray(data) && data.length <= 10_000);
  const seen = new Set<number>();
  const levels = data.map((raw) => {
    const row = record(raw);
    const price = decimal(row.price),
      size = decimal(row.size);
    ensure(price > 0 && price < 1 && size > 0 && !seen.has(price));
    seen.add(price);
    return { price, size };
  });
  levels.sort((a, b) => (highest ? b.price - a.price : a.price - b.price));
  return levels;
}

function readBook(
  data: unknown,
  assetId: string,
  m: ReturnType<typeof identify>,
) {
  const b = record(data);
  ensure(
    b.asset_id === assetId &&
      typeof b.market === "string" &&
      b.market.toLowerCase() === m.conditionId.toLowerCase() &&
      (b.version == null || b.version === m.version) &&
      b.neg_risk === m.negRisk &&
      decimal(b.min_order_size) === m.minSize,
    "盘口和当前场次不匹配",
  );
  const tick = TICKS.find((v) => v === String(b.tick_size));
  ensure(tick, "不支持盘口报价精度");
  const stamp = decimal(b.timestamp);
  ensure(Number.isSafeInteger(stamp), STALE);
  const timestamp = stamp > 1e12 ? stamp / 1000 : stamp;
  const bids = readDepth(b.bids, true),
    asks = readDepth(b.asks, false);
  ensure(
    !bids.length || !asks.length || bids[0].price < asks[0].price,
    "盘口买卖价冲突",
  );
  const book: LiveBook = { assetId, timestamp, bids, asks };
  return { tick, book };
}

// Only public Polymarket reads. Never expose response bodies, arbitrary error
// text, request headers, the caller's network address or local filesystem paths.
function networkFailure(name: string, e: unknown, expired: boolean) {
  const err = e as { name?: string; cause?: { code?: string }; code?: string };
  const code = err?.cause?.code || err?.code || "";
  if (
    expired ||
    err?.name === "TimeoutError" ||
    err?.name === "AbortError" ||
    /TIMEOUT|TIMEDOUT/.test(code)
  )
    return new MarketError(name + "连接超时，请检查网络", true);
  if (code === "ENOTFOUND" || code === "EAI_AGAIN")
    return new MarketError(name + "域名解析失败（DNS），请检查本机网络", true);
  if (
    /CERT|TLS|SSL|ISSUER|SELF_SIGNED|UNABLE_TO_VERIFY_LEAF_SIGNATURE/.test(code)
  )
    return new MarketError(
      name + "证书验证失败（TLS），请检查系统时间和受信任证书",
    );
  if (
    code === "ECONNREFUSED" ||
    code === "EHOSTUNREACH" ||
    code === "ENETUNREACH"
  )
    return new MarketError(name + "连接失败，请检查网络和防火墙", true);
  if (code === "ECONNRESET" || code === "UND_ERR_SOCKET")
    return new MarketError(name + "连接中断，请重试", true);
  return new MarketError(
    "读取 Polymarket 行情失败（" + name + "网络异常）",
    true,
  );
}
// A no-longer-needed speculative request must not generate a retry or
// expose its caller-provided abort reason. Provider timeouts still retry.
function checkReading(stop?: AbortSignal) {
  if (stop?.aborted) throw new DOMException("盘口请求已取消", "AbortError");
}
async function get(
  url: string,
  name: string,
  deadline: number,
  ids?: string[],
  stop?: AbortSignal,
): Promise<unknown> {
  checkReading(stop);
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new MarketError(name + "请求超时", true);
  const timeout = AbortSignal.timeout(Math.min(6000, remaining));
  const signal = stop ? AbortSignal.any([stop, timeout]) : timeout;
  try {
    const response = await fetch(url, {
      method: ids ? "POST" : "GET",
      credentials: "omit",
      redirect: "error",
      signal,
      headers: {
        Accept: "application/json",
        "Cache-Control": "no-cache",
        ...(ids ? { "Content-Type": "application/json" } : {}),
      },
      ...(ids
        ? { body: JSON.stringify(ids.map((token_id) => ({ token_id }))) }
        : {}),
    });
    if (!response.ok) {
      // Preserve status even when the upstream is slow to close its stream.
      void response.body?.cancel().catch(() => {});
      const status = response.status;
      const reason =
        status === 429
          ? "请求频率过高，请稍后刷新"
          : [401, 403, 451].includes(status)
            ? "访问被拒绝，请核对平台权限"
            : status === 404
              ? "未找到当前市场或盘口"
              : "公开行情暂不可用";
      throw new MarketError(
        name + reason + "（HTTP " + status + "）",
        status === 408 || status >= 500,
      );
    }
    const reader = response.body?.getReader();
    if (!reader) throw new MarketError(name + "未返回数据", true);
    const cancel = () => void reader.cancel().catch(() => {});
    signal.addEventListener("abort", cancel, { once: true });
    const decoder = new TextDecoder();
    let count = 0,
      text = "";
    try {
      for (;;) {
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        if (done) break;
        count += value.byteLength;
        ensure(count <= 1_500_000, name + "响应过大，已停止读取");
        text += decoder.decode(value, { stream: true });
      }
    } finally {
      signal.removeEventListener("abort", cancel);
      cancel();
      reader.releaseLock();
    }
    if (/^\s*</.test(text))
      throw new MarketError(
        name + "返回网页，未收到公开行情数据，请检查访问权限",
      );
    try {
      return JSON.parse(text + decoder.decode());
    } catch {
      throw new MarketError(name + "返回的数据格式异常，未获得有效 JSON", true);
    }
  } catch (e) {
    checkReading(stop);
    if (e instanceof MarketError) throw e;
    throw networkFailure(name, e, signal.aborted);
  }
}

type EventInfo = ReturnType<typeof identify>;
type Identifiers = Pick<EventInfo, "conditionId" | "upId" | "downId">;

// Wait for all transient failures before selecting a fallback. Denials, rate
// limits, cancellations and invalid event data reject the whole group at once.
async function attempt<T>(request: Promise<T>) {
  try {
    return { value: await request } as const;
  } catch (error) {
    if (!(error instanceof MarketError && error.retryable)) throw error;
    return { error } as const;
  }
}

async function requestBooks(
  ids: Identifiers,
  deadline: number,
  stop?: AbortSignal,
) {
  const tokens = [ids.upId, ids.downId].map(asset);
  ensure(tokens[0] !== tokens[1]);
  return Promise.all(
    tokens.map((id, i) =>
      attempt(
        get(
          BOOK + id,
          i === 0 ? "CLOB 上涨盘口" : "CLOB 下跌盘口",
          deadline,
          undefined,
          stop,
        ),
      ),
    ),
  );
}
type RawBooks = Awaited<ReturnType<typeof requestBooks>>;

// Reuse ONLY validated public event metadata in the display poll for up to
// ten seconds. All order checks fetch the event again. Books are never cached.
let displayEvent: { t: number; at: number; info: EventInfo } | undefined;
async function marketSources(
  slug: string,
  t: number,
  deadline: number,
  display: boolean,
  stop?: AbortSignal,
  hint?: Identifiers,
): Promise<{ info: EventInfo; books?: RawBooks }> {
  if (
    display &&
    displayEvent?.t === t &&
    Date.now() >= displayEvent.at &&
    Date.now() - displayEvent.at < 10000
  )
    return { info: displayEvent.info };
  const [event, books] = await Promise.all([
    attempt(
      get(GAMMA + slug, "Gamma 场次", deadline, undefined, stop).then((data) =>
        identify(data, slug, t),
      ),
    ),
    hint ? requestBooks(hint, deadline, stop) : undefined,
  ]);
  checkReading(stop);
  const info =
    event.value ??
    identify(
      [
        await get(
          "https://gamma-api.polymarket.com/events/slug/" + slug,
          "Gamma 场次详情",
          deadline,
          undefined,
          stop,
        ),
      ],
      slug,
      t,
    );
  if (display) displayEvent = { t, at: Date.now(), info };
  // A Gamma retry or changed contract/direction discards BOTH responses.
  // Read both new books only after verifying the complete current event.
  if (
    event.value &&
    hint &&
    hint.conditionId.toLowerCase() === info.conditionId.toLowerCase() &&
    hint.upId === info.upId &&
    hint.downId === info.downId
  )
    return { info, books };
  return { info };
}

// A warmup may discover the next slot's public subscription identifiers.
// No prices, eligibility checks, or order metadata are inherited from it.
export async function subscriptionIds(t: number, stop: AbortSignal) {
  ensure(
    Number.isSafeInteger(t) && t >= 1e9 && t < 1e10 && t % 300 === 0,
    STALE,
  );
  const {
    info: { conditionId, upId, downId },
  } = await marketSources(
    "btc-updown-5m-" + t,
    t,
    Date.now() + 5000,
    false,
    stop,
  );
  return { conditionId, upId, downId };
}

function checkBooks(
  up: ReturnType<typeof readBook>,
  down: ReturnType<typeof readBook>,
  t: number,
  now: number,
  started: number,
  allowPreOpen = false,
) {
  ensure(up.tick === down.tick, "两侧报价精度不一致，请刷新");
  const elapsed = (Date.now() - started) / 1000;
  const received = now + (started % 1000) / 1000 + elapsed;
  if (elapsed > 15) throw new MarketError(STALE, true);
  ensure(elapsed >= 0 && received < t + 300, STALE);
  const a = up.book.timestamp,
    b = down.book.timestamp;
  ensure(
    a <= received + 2 && b <= received + 2,
    "CLOB 盘口时间超前，请开启本机自动校时",
  );
  if (
    (!allowPreOpen && (a < t || b < t)) ||
    received - a > 5 ||
    received - b > 5 ||
    Math.abs(a - b) > 2
  )
    throw new MarketError(STALE, true);
  return {
    now: Math.floor(received),
    tick: up.tick,
    up: up.book,
    down: down.book,
  };
}

async function currentBooks(
  m: EventInfo,
  t: number,
  now: number,
  started: number,
  deadline: number,
  stop?: AbortSignal,
  prepared?: RawBooks,
  allowPreOpen = false,
) {
  const ids = [m.upId, m.downId];
  try {
    const results = prepared ?? (await requestBooks(m, deadline, stop));
    checkReading(stop);
    // Parse every successful side against fresh Gamma terms before deciding
    // to retry. A mismatched side must outrank a transient peer failure.
    const [up, down] = results.map(
      (result, i) => result.error ?? readBook(result.value, ids[i], m),
    );
    if (up instanceof MarketError) throw up;
    if (down instanceof MarketError) throw down;
    return checkBooks(up, down, t, now, started, allowPreOpen);
  } catch (e) {
    checkReading(stop);
    if (!(e instanceof MarketError && e.retryable) || Date.now() >= deadline)
      throw e;
    // The batch endpoint is a public order-book read. It may return the two
    // sides in reverse order, so match by asset and validate each condition.
    const batch = await get(
      "https://clob.polymarket.com/books",
      "CLOB 双边盘口",
      deadline,
      ids,
      stop,
    );
    ensure(Array.isArray(batch) && batch.length === 2, "CLOB 双边盘口不完整");
    const [up, down] = ids.map((id) =>
      readBook(
        batch.find((row) => row?.asset_id === id),
        id,
        m,
      ),
    );
    return checkBooks(up, down, t, now, started, allowPreOpen);
  }
}
export async function loadLiveMarket(
  now: number,
  display = false,
  stop?: AbortSignal,
  hint?: Identifiers & { t: number },
  targetT?: number,
): Promise<LiveMarket> {
  checkReading(stop);
  ensure(Number.isSafeInteger(now) && now >= 1e9 && now < 1e10, STALE);
  const started = Date.now(),
    deadline = started + 15000,
    currentSlot = Math.floor(now / 300) * 300;
  let t = currentSlot;
  let allowPreOpen = false;
  if (targetT !== undefined) {
    ensure(
      Number.isSafeInteger(targetT) && targetT > 0 && targetT % 300 === 0,
      STALE,
    );
    if (
      targetT === currentSlot + 300 &&
      targetT - now > 0 &&
      targetT - now <= MAX_PREOPEN_LEAD_SEC + 2
    ) {
      t = targetT;
      allowPreOpen = true;
    } else {
      ensure(targetT === currentSlot, STALE);
      t = targetT;
    }
  }
  const slug = "btc-updown-5m-" + t;
  const preLead = MAX_PREOPEN_LEAD_SEC + 2;
  const parallel =
    !display &&
    hint?.t === t &&
    (allowPreOpen
      ? now >= t - preLead &&
        now < t &&
        started >= (t - preLead) * 1000 &&
        started < t * 1000
      : now >= t + 2 &&
        now < t + latestEntryEnd &&
        started >= (t + 2) * 1000 &&
        started < (t + latestEntryEnd) * 1000);
  // A rejected leg cancels only siblings of this read, never the stream,
  // the caller's signal, or a separate read for the same slot.
  const group = new AbortController();
  const signal = stop ? AbortSignal.any([group.signal, stop]) : group.signal;
  try {
    const { info: m, books: prepared } = await marketSources(
      slug,
      t,
      deadline,
      display,
      signal,
      parallel ? hint : undefined,
    );
    const books = await currentBooks(
      m,
      t,
      now,
      started,
      deadline,
      signal,
      prepared,
      allowPreOpen,
    );
    checkReading(stop);
    return {
      t,
      closesAt: t + 300,
      slug,
      conditionId: m.conditionId,
      version: m.version,
      minSize: m.minSize,
      negRisk: m.negRisk,
      fee: m.fee,
      ...books,
    };
  } catch (error) {
    group.abort();
    throw error;
  }
}

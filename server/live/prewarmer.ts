import type { MarketFee, MarketSnapshot, OrderLevel } from "../../shared/pulse";
import type { PrewarmSnapshot } from "../../shared/live-v3";
import type { BookCache, SlotTokenMeta } from "./book-cache";

const GAMMA_EVENT_URL = "https://gamma-api.polymarket.com/events?slug=";
const CLOB_BOOK_URL = "https://clob.polymarket.com/book?token_id=";
const CLOB_TIME_URL = "https://clob.polymarket.com/time";
const BINANCE_TIME_URL = "https://data-api.binance.vision/api/v3/time";
const COINBASE_TIME_URL = "https://api.exchange.coinbase.com/time";
const GEOBLOCK_URL = "https://polymarket.com/api/geoblock";

const OFFICIAL_RESOLUTION_SOURCE =
  "https://data.chain.link/streams/btc-usd-twap-60s-streams";
const VALID_TICKS = [0.1, 0.01, 0.001, 0.0001];

type Timer = ReturnType<typeof setTimeout>;
type Rec = Record<string, unknown>;

export type PrewarmedSlotContext = {
  meta: SlotTokenMeta;
  slug: string;
  acceptingOrders: boolean;
  warmedAtMs: number;
  warmedInMs: number;
};

export type WarmAccountState = {
  checkedAtMs: number | null;
  balanceUsd: number | null;
  allowanceOk: boolean;
  closeOnly: boolean | null;
  validUntil: number | null;
  error: string | null;
};

export type WarmRegionState = {
  checkedAtMs: number | null;
  country: string | null;
  blocked: boolean | null;
  allowed: boolean;
  error: string | null;
};

export type WarmClockState = {
  checkedAtMs: number | null;
  synced: boolean;
  driftMs: number | null;
  rttMs: number | null;
  source: "binance" | "clob" | "coinbase" | null;
};

export type AccountRefresher = () => Promise<{
  balanceUsd: number;
  allowanceOk: boolean;
  closeOnly: boolean;
  validUntil: number | null;
}>;

export type PrewarmerOptions = {
  maxClockDriftMs?: number;
  expectedCountry?: string | null;
  nowMs?: () => number;
  fetchImpl?: typeof fetch;
  onSlotMetaWarmed?: (meta: SlotTokenMeta) => void;
};

function asRec(x: unknown): Rec | null {
  return x && typeof x === "object" && !Array.isArray(x) ? (x as Rec) : null;
}

function asPair(x: unknown): unknown[] | null {
  let val = x;
  if (typeof val === "string") {
    try {
      val = JSON.parse(val);
    } catch {
      return null;
    }
  }
  return Array.isArray(val) && val.length === 2 && val[0] !== val[1] ? val : null;
}

function asDecimal(x: unknown): number | null {
  if (typeof x !== "number" && (typeof x !== "string" || !/^\d+(\.\d+)?$/.test(x)))
    return null;
  const n = Number(x);
  return Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER ? n : null;
}

function asTokenId(x: unknown): string | null {
  if (typeof x !== "string" || !/^[1-9]\d{0,77}$/.test(x)) return null;
  try {
    return BigInt(x) < 2n ** 256n ? x : null;
  } catch {
    return null;
  }
}

function matchesIsoSec(x: unknown, sec: number): boolean {
  return typeof x === "string" && Date.parse(x) === sec * 1000;
}

export function parseOfficialGammaSlot(
  raw: unknown,
  slotT: number,
): SlotTokenMeta | null {
  const slug = `btc-updown-5m-${slotT}`;
  if (!Array.isArray(raw) || raw.length !== 1) return null;
  const e = asRec(raw[0]);
  if (!e || !Array.isArray(e.markets) || e.markets.length !== 1) return null;
  const m = asRec(e.markets[0]);
  if (!m) return null;

  if (
    e.slug !== slug ||
    m.slug !== slug ||
    !matchesIsoSec(e.startTime, slotT) ||
    !matchesIsoSec(m.eventStartTime, slotT) ||
    !matchesIsoSec(e.endDate, slotT + 300) ||
    !matchesIsoSec(m.endDate, slotT + 300)
  ) {
    return null;
  }

  const rules = asRec(m.cryptoMarketConfig);
  if (
    !rules ||
    m.resolutionSource !== OFFICIAL_RESOLUTION_SOURCE ||
    rules.asset !== "btc" ||
    rules.duration !== "5m" ||
    rules.twapEnabled !== true ||
    rules.twapLookbackSeconds !== 60
  ) {
    return null;
  }

  if (
    ![e, m].every(
      (x) =>
        x.active === true &&
        x.closed === false &&
        x.archived !== true &&
        x.tradingEligible !== false &&
        x.pendingDeployment !== true &&
        x.deploying !== true,
    ) ||
    m.enableOrderBook !== true ||
    m.acceptingOrders !== true ||
    e.enableOrderBook === false
  ) {
    return null;
  }

  if (typeof m.negRisk !== "boolean") return null;
  const conditionId = m.conditionId;
  if (
    typeof conditionId !== "string" ||
    !/^0x[0-9a-f]{64}$/i.test(conditionId) ||
    /^0x0+$/i.test(conditionId)
  ) {
    return null;
  }

  const version = (m.version ?? "v1") as string;
  if (version !== "v1" && version !== "v2") return null;

  const outcomes = asPair(m.outcomes);
  if (!outcomes || !outcomes.includes("Up") || !outcomes.includes("Down"))
    return null;
  const idsRaw = asPair(version === "v2" ? m.positionIds : m.clobTokenIds);
  if (!idsRaw) return null;
  const id0 = asTokenId(idsRaw[0]);
  const id1 = asTokenId(idsRaw[1]);
  if (!id0 || !id1 || id0 === id1) return null;

  const upTokenId = outcomes[0] === "Up" ? id0 : id1;
  const downTokenId = outcomes[0] === "Down" ? id0 : id1;

  const minOrderSize = asDecimal(m.orderMinSize);
  if (minOrderSize === null || !(minOrderSize > 0)) return null;

  let fee: MarketFee;
  if (m.feesEnabled === false) {
    fee = { rate: 0, exponent: 1, takerOnly: true };
  } else {
    const f = asRec(m.feeSchedule);
    if (!f) return null;
    const rate = asDecimal(f.rate);
    const exponent = asDecimal(f.exponent);
    if (
      rate === null ||
      exponent === null ||
      rate > 1 ||
      exponent > 10 ||
      typeof f.takerOnly !== "boolean"
    ) {
      return null;
    }
    fee = { rate, exponent, takerOnly: f.takerOnly };
  }

  const rawTick = asDecimal(m.orderPriceMinTickSize ?? 0.01);
  const tickSize =
    rawTick !== null && VALID_TICKS.includes(rawTick) ? rawTick : 0.01;

  return {
    slotT,
    conditionId,
    upTokenId,
    downTokenId,
    version,
    tickSize,
    minOrderSize,
    negRisk: m.negRisk,
    fee,
  };
}

function parseBookLevels(raw: unknown, descending: boolean): OrderLevel[] {
  if (!Array.isArray(raw)) return [];
  const out: OrderLevel[] = [];
  for (const item of raw) {
    const r = asRec(item);
    const p = asDecimal(r?.price);
    const sz = asDecimal(r?.size);
    if (p !== null && p > 0 && p < 1 && sz !== null && sz > 0) {
      out.push({ price: p, size: sz });
    }
  }
  out.sort((a, b) => (descending ? b.price - a.price : a.price - b.price));
  return out;
}

/**
 * Lightweight standalone public market reader for read-only `/api/live/market` display.
 */
export async function fetchPublicMarketSnapshot(
  slotT: number,
  fetchFn: typeof fetch = globalThis.fetch,
): Promise<(MarketSnapshot & { conditionId: string; slug: string; upAssetId: string; downAssetId: string }) | null> {
  const slug = `btc-updown-5m-${slotT}`;
  const gRes = await fetchFn(GAMMA_EVENT_URL + slug, {
    cache: "no-store",
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(5000),
    headers: { Accept: "application/json" },
  });
  if (!gRes.ok) return null;
  const meta = parseOfficialGammaSlot(await gRes.json(), slotT);
  if (!meta) return null;
  const [upRaw, downRaw] = await Promise.all(
    [meta.upTokenId, meta.downTokenId].map(async (id) => {
      const r = await fetchFn(CLOB_BOOK_URL + id, {
        cache: "no-store",
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.timeout(5000),
        headers: { Accept: "application/json" },
      });
      return r.ok ? ((await r.json()) as Rec) : null;
    }),
  );
  if (!upRaw || !downRaw) return null;
  const tickNum = asDecimal(upRaw.tick_size) ?? meta.tickSize;
  const nowSec = Math.floor(Date.now() / 1000);
  const parseTs = (v: unknown) => {
    const n = asDecimal(v);
    return n ? (n > 1e12 ? n / 1000 : n) : nowSec;
  };
  return {
    t: slotT,
    now: nowSec,
    slug,
    conditionId: meta.conditionId,
    upAssetId: meta.upTokenId,
    downAssetId: meta.downTokenId,
    tick: VALID_TICKS.includes(tickNum) ? tickNum : 0.01,
    minSize: meta.minOrderSize,
    fee: meta.fee,
    up: {
      timestamp: parseTs(upRaw.timestamp),
      bids: parseBookLevels(upRaw.bids, true),
      asks: parseBookLevels(upRaw.asks, false),
    },
    down: {
      timestamp: parseTs(downRaw.timestamp),
      bids: parseBookLevels(downRaw.bids, true),
      asks: parseBookLevels(downRaw.asks, false),
    },
  };
}

/**
 * Off-Critical-Path Warm Plane (`SlotPrewarmer`):
 * Moves ALL slow verifications (Gamma metadata, token IDs, feeSchedule, tickSize,
 * initial L2 book seed, CLOB Market WS subscription, geoblock region check,
 * wallet balance/allowance/closed-only check, NTP clock sync, and HTTP Keep-Alive
 * socket warming) 30–180s BEFORE the slot boundary so the Hot Path makes ZERO REST calls!
 */
export class SlotPrewarmer {
  private readonly slots = new Map<number, PrewarmedSlotContext>();
  private readonly inflight = new Set<number>();
  private maxClockDriftMs: number;
  private readonly nowMs: () => number;
  private readonly fetchFn: typeof fetch;
  private readonly onSlotMetaWarmed?: (meta: SlotTokenMeta) => void;

  private expectedCountry: string | null;
  private accountRefresher: AccountRefresher | null = null;
  private running = false;
  private slotTimer?: Timer;
  private healthTimer?: Timer;
  private keepAliveTimer?: Timer;
  private lastKeepAliveOkMs = 0;

  private accountState: WarmAccountState = {
    checkedAtMs: null,
    balanceUsd: null,
    allowanceOk: false,
    closeOnly: null,
    validUntil: null,
    error: null,
  };

  private regionState: WarmRegionState = {
    checkedAtMs: null,
    country: null,
    blocked: null,
    allowed: false,
    error: null,
  };

  private clockState: WarmClockState = {
    checkedAtMs: null,
    synced: false,
    driftMs: null,
    rttMs: null,
    source: null,
  };

  constructor(
    private readonly bookCache: BookCache,
    options: PrewarmerOptions = {},
  ) {
    this.maxClockDriftMs = options.maxClockDriftMs ?? 100;
    this.expectedCountry = options.expectedCountry ?? null;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.fetchFn = options.fetchImpl ?? globalThis.fetch;
    this.onSlotMetaWarmed = options.onSlotMetaWarmed;
  }

  setMaxClockDriftMs(ms: number): void {
    if (!Number.isFinite(ms)) return;
    this.maxClockDriftMs = Math.round(Math.min(500, Math.max(30, ms)));
    if (this.clockState.driftMs !== null) {
      this.clockState = {
        ...this.clockState,
        synced: Math.abs(this.clockState.driftMs) < this.maxClockDriftMs,
      };
    }
  }

  setAccountRefresher(
    refresher: AccountRefresher | null,
    expectedCountry?: string | null,
  ): void {
    this.accountRefresher = refresher;
    if (expectedCountry !== undefined) this.expectedCountry = expectedCountry;
    if (!refresher) {
      this.accountState = {
        checkedAtMs: null,
        balanceUsd: null,
        allowanceOk: false,
        closeOnly: null,
        validUntil: null,
        error: null,
      };
    } else if (this.running) {
      void this.refreshAccount();
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.warmUpcomingSlots();
    void this.refreshHealthAndClock();
    void this.pingKeepAlive();

    this.slotTimer = setInterval(() => void this.warmUpcomingSlots(), 5000);
    this.slotTimer.unref?.();

    this.healthTimer = setInterval(
      () => void this.refreshHealthAndClock(),
      25_000,
    );
    this.healthTimer.unref?.();

    this.keepAliveTimer = setInterval(() => void this.pingKeepAlive(), 15_000);
    this.keepAliveTimer.unref?.();
  }

  stop(): void {
    this.running = false;
    clearInterval(this.slotTimer);
    clearInterval(this.healthTimer);
    clearInterval(this.keepAliveTimer);
    this.slotTimer = undefined;
    this.healthTimer = undefined;
    this.keepAliveTimer = undefined;
  }

  /** Inject prewarmed context directly (used in deterministic tests & benchmarks). */
  seedSlotContext(ctx: PrewarmedSlotContext): void {
    this.slots.set(ctx.meta.slotT, ctx);
    this.bookCache.ensureSlot(ctx.meta);
    this.onSlotMetaWarmed?.(ctx.meta);
  }

  seedWarmHealth(patch: {
    account?: Partial<WarmAccountState>;
    region?: Partial<WarmRegionState>;
    clock?: Partial<WarmClockState>;
    keepAliveWarm?: boolean;
  }): void {
    if (patch.account)
      this.accountState = { ...this.accountState, ...patch.account };
    if (patch.region)
      this.regionState = { ...this.regionState, ...patch.region };
    if (patch.clock) this.clockState = { ...this.clockState, ...patch.clock };
    if (patch.keepAliveWarm) this.lastKeepAliveOkMs = this.nowMs();
  }

  getSlotContext(slotT: number): PrewarmedSlotContext | null {
    return this.slots.get(slotT) ?? null;
  }

  getWarmHealth() {
    return {
      account: { ...this.accountState },
      region: { ...this.regionState },
      clock: { ...this.clockState },
      keepAliveWarm: this.nowMs() - this.lastKeepAliveOkMs <= 45_000,
    };
  }

  /**
   * Warm current slot (for LowStreak-20D +60s shield & active makers) AND next slot (up to 180s ahead).
   */
  async warmUpcomingSlots(): Promise<void> {
    const nowSec = Math.floor(this.nowMs() / 1000);
    const curSlot = Math.floor(nowSec / 300) * 300;
    const nextSlot = curSlot + 300;
    const secToNext = nextSlot - nowSec;

    // Evict expired slot contexts (>1 slot old).
    for (const k of this.slots.keys()) {
      if (k < curSlot - 300) this.slots.delete(k);
    }

    const targets: number[] = [];
    if (!this.slots.has(curSlot)) targets.push(curSlot);
    if (secToNext <= 210 && !this.slots.has(nextSlot)) targets.push(nextSlot);
    await Promise.all(targets.map((t) => this.warmSlot(t)));
  }

  async warmSlot(slotT: number): Promise<PrewarmedSlotContext | null> {
    const existing = this.slots.get(slotT);
    if (existing) return existing;
    if (this.inflight.has(slotT) || typeof this.fetchFn !== "function")
      return null;
    this.inflight.add(slotT);
    const t0 = performance.now();
    try {
      const slug = `btc-updown-5m-${slotT}`;
      const res = await this.fetchFn(GAMMA_EVENT_URL + slug, {
        cache: "no-store",
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.timeout(4500),
        headers: { Accept: "application/json" },
      });
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        return null;
      }
      const meta = parseOfficialGammaSlot(await res.json(), slotT);
      if (!meta) return null;

      // Subscribe CLOB Market WS immediately so incremental L2 frames stream in well ahead of open.
      this.bookCache.ensureSlot(meta);

      // Seed initial L2 snapshot & verify exact tick_size in parallel (still off-path!).
      await Promise.all(
        [meta.upTokenId, meta.downTokenId].map(async (tokenId) => {
          try {
            const bRes = await this.fetchFn(CLOB_BOOK_URL + tokenId, {
              cache: "no-store",
              redirect: "error",
              credentials: "omit",
              signal: AbortSignal.timeout(3500),
              headers: { Accept: "application/json" },
            });
            if (!bRes.ok) {
              void bRes.body?.cancel().catch(() => {});
              return;
            }
            const raw = asRec(await bRes.json());
            if (!raw) return;
            const tick = asDecimal(raw.tick_size);
            if (tick !== null && VALID_TICKS.includes(tick)) {
              meta.tickSize = tick;
            }
            const ts = asDecimal(raw.timestamp);
            this.bookCache.seedBookSnapshot(
              slotT,
              tokenId,
              parseBookLevels(raw.bids, true),
              parseBookLevels(raw.asks, false),
              ts ? (ts > 1e12 ? ts / 1000 : ts) : undefined,
            );
          } catch {
            // WS snapshot will still populate BookCache.
          }
        }),
      );

      const ctx: PrewarmedSlotContext = {
        meta,
        slug,
        acceptingOrders: true,
        warmedAtMs: this.nowMs(),
        warmedInMs: Math.round(performance.now() - t0),
      };
      this.slots.set(slotT, ctx);
      this.onSlotMetaWarmed?.(meta);
      return ctx;
    } catch {
      return null;
    } finally {
      this.inflight.delete(slotT);
    }
  }

  async refreshHealthAndClock(): Promise<void> {
    await Promise.allSettled([
      this.refreshClock(),
      this.refreshRegion(),
      this.refreshAccount(),
    ]);
  }

  async refreshClock(): Promise<WarmClockState> {
    if (typeof this.fetchFn !== "function") return this.clockState;
    const probes: Array<{
      source: "binance" | "clob" | "coinbase";
      url: string;
      parse: (d: unknown) => number | null;
    }> = [
      {
        source: "binance",
        url: BINANCE_TIME_URL,
        parse: (d) => {
          const r = asRec(d);
          return typeof r?.serverTime === "number" ? r.serverTime : null;
        },
      },
      {
        source: "clob",
        url: CLOB_TIME_URL,
        parse: (d) => {
          const n = asDecimal(d);
          return n ? (n > 1e12 ? n : n * 1000) : null;
        },
      },
      {
        source: "coinbase",
        url: COINBASE_TIME_URL,
        parse: (d) => {
          const r = asRec(d);
          return typeof r?.epoch === "number" ? r.epoch * 1000 : null;
        },
      },
    ];
    for (const p of probes) {
      const t0 = this.nowMs();
      const m0 = performance.now();
      try {
        const res = await this.fetchFn(p.url, {
          cache: "no-store",
          redirect: "error",
          credentials: "omit",
          signal: AbortSignal.timeout(2500),
          headers: { Accept: "application/json" },
        });
        if (!res.ok) {
          void res.body?.cancel().catch(() => {});
          continue;
        }
        const data = await res.json();
        const t1 = this.nowMs();
        const rtt = performance.now() - m0;
        const serverMs = p.parse(data);
        if (serverMs === null || rtt < 0 || rtt > 1500) continue;
        const drift = serverMs - (t0 + t1) / 2;
        this.clockState = {
          checkedAtMs: t1,
          synced: Math.abs(drift) < this.maxClockDriftMs,
          driftMs: Math.round(drift),
          rttMs: Math.round(rtt),
          source: p.source,
        };
        if (p.source === "clob") this.lastKeepAliveOkMs = t1;
        return this.clockState;
      } catch {
        continue;
      }
    }
    this.clockState = {
      ...this.clockState,
      synced: false,
      checkedAtMs: this.nowMs(),
    };
    return this.clockState;
  }

  async refreshRegion(): Promise<WarmRegionState> {
    if (typeof this.fetchFn !== "function") return this.regionState;
    try {
      const res = await this.fetchFn(GEOBLOCK_URL, {
        cache: "no-store",
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.timeout(4500),
        headers: { Accept: "application/json" },
      });
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        this.regionState = {
          ...this.regionState,
          checkedAtMs: this.nowMs(),
          allowed: false,
          error: `geoblock_http_${res.status}`,
        };
        return this.regionState;
      }
      const data = asRec(await res.json());
      const country =
        typeof data?.country === "string"
          ? data.country.trim().toUpperCase()
          : null;
      const blocked = typeof data?.blocked === "boolean" ? data.blocked : null;
      const countryMatch =
        !this.expectedCountry || country === this.expectedCountry;
      const allowed =
        !!country &&
        /^[A-Z]{2}$/.test(country) &&
        blocked !== null &&
        (!blocked || country === "JP") &&
        countryMatch;
      this.regionState = {
        checkedAtMs: this.nowMs(),
        country,
        blocked,
        allowed,
        error: allowed
          ? null
          : !countryMatch
            ? `country_changed_${country}`
            : `region_blocked_${country}`,
      };
      return this.regionState;
    } catch {
      this.regionState = {
        ...this.regionState,
        checkedAtMs: this.nowMs(),
        error: "geoblock_network_error",
      };
      return this.regionState;
    }
  }

  async refreshAccount(): Promise<WarmAccountState> {
    if (!this.accountRefresher) return this.accountState;
    try {
      const fresh = await this.accountRefresher();
      this.accountState = {
        checkedAtMs: this.nowMs(),
        balanceUsd: fresh.balanceUsd,
        allowanceOk: fresh.allowanceOk,
        closeOnly: fresh.closeOnly,
        validUntil: fresh.validUntil,
        error: null,
      };
    } catch (e) {
      this.accountState = {
        ...this.accountState,
        checkedAtMs: this.nowMs(),
        error: e instanceof Error ? e.message : "account_refresh_failed",
      };
    }
    return this.accountState;
  }

  async pingKeepAlive(): Promise<void> {
    if (typeof this.fetchFn !== "function") return;
    try {
      const res = await this.fetchFn(CLOB_TIME_URL, {
        cache: "no-store",
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.timeout(2500),
        headers: { Connection: "keep-alive" },
      });
      await res.body?.cancel().catch(() => {});
      if (res.ok) this.lastKeepAliveOkMs = this.nowMs();
    } catch {
      // Non-fatal; retried on next 15s pulse.
    }
  }

  snapshotForSlot(
    slotT: number,
    executionMode: "paper" | "live",
    maxBookAgeMs: number,
  ): PrewarmSnapshot {
    const now = this.nowMs();
    const ctx = this.slots.get(slotT) ?? null;
    const book = this.bookCache.getMarketSnapshot(slotT, now);
    const keepAliveWarm = now - this.lastKeepAliveOkMs <= 45_000;
    const issues: string[] = [];
    if (!ctx) issues.push("市场元数据预热中");
    if (!book) issues.push("CLOB WS 盘口尚未就绪");
    else if (book.ageMs > maxBookAgeMs)
      issues.push(`盘口陈旧 (${book.ageMs}ms > ${maxBookAgeMs}ms)`);
    if (!this.clockState.synced) issues.push("时钟尚未同步或漂移超限");
    if (executionMode === "live") {
      if (!this.regionState.allowed)
        issues.push(this.regionState.error ?? "地区核验未通过");
      if (
        this.accountState.checkedAtMs === null ||
        now - this.accountState.checkedAtMs > 90_000
      )
        issues.push("账户状态缓存过期");
      else if (this.accountState.closeOnly !== false)
        issues.push("账户仅允许平仓或未确认权限");
      else if (!this.accountState.allowanceOk)
        issues.push("USDC/Exchange 授权额度不足");
    }

    return {
      slotT,
      slotEndT: slotT + 300,
      ready: issues.length === 0,
      conditionId: ctx?.meta.conditionId ?? null,
      upTokenId: ctx?.meta.upTokenId ?? null,
      downTokenId: ctx?.meta.downTokenId ?? null,
      version: ctx?.meta.version ?? null,
      tickSize: ctx?.meta.tickSize ?? null,
      minOrderSize: ctx?.meta.minOrderSize ?? null,
      negRisk: ctx?.meta.negRisk ?? null,
      feeRate: ctx?.meta.fee.rate ?? null,
      feeExponent: ctx?.meta.fee.exponent ?? null,
      acceptingOrders: ctx?.acceptingOrders ?? false,
      bookConnected: this.bookCache.isConnected(slotT),
      bookReady: !!book && book.ageMs <= maxBookAgeMs,
      bookAgeMs: book ? Math.round(book.ageMs) : null,
      up: book?.upSide ?? null,
      down: book?.downSide ?? null,
      accountCheckedAgeMs:
        this.accountState.checkedAtMs !== null
          ? Math.max(0, Math.round(now - this.accountState.checkedAtMs))
          : null,
      balanceUsd: this.accountState.balanceUsd,
      allowanceOk: this.accountState.allowanceOk,
      closeOnly: this.accountState.closeOnly,
      country: this.regionState.country,
      clockSynced: this.clockState.synced,
      clockDriftMs: this.clockState.driftMs,
      clockRttMs: this.clockState.rttMs,
      keepAliveWarm,
      warmedInMs: ctx?.warmedInMs ?? null,
      issues,
    };
  }
}

import type {
  MarketFee,
  MarketSnapshot,
  OrderLevel,
} from "../../shared/pulse";
import type { BookSideSnapshot } from "../../shared/live-v3";

const CLOB_MARKET_WS_URL =
  "wss://ws-subscriptions-clob.polymarket.com/ws/market";

type Timer = ReturnType<typeof setTimeout>;
type BookChangeListener = (slotT: number) => void;

export type SlotTokenMeta = {
  slotT: number;
  conditionId: string;
  upTokenId: string;
  downTokenId: string;
  version: "v1" | "v2";
  tickSize: number;
  minOrderSize: number;
  negRisk: boolean;
  fee: MarketFee;
};

type LocalSideBook = {
  assetId: string;
  bids: Map<number, number>;
  asks: Map<number, number>;
  updatedAtMs: number;
  exchangeTsSec: number;
  epoch?: string;
  seq?: number;
};

type SlotSubscription = {
  meta: SlotTokenMeta;
  up: LocalSideBook;
  down: LocalSideBook;
  ws?: WebSocket;
  connected: boolean;
  seeded: boolean;
  heartbeatTimer?: Timer;
  retryTimer?: Timer;
  failures: number;
  pongReceived: boolean;
  lastFrameAtMs: number;
};

export type SweepEstimate = {
  fillable: boolean;
  bestAsk: number | null;
  vwapAsk: number | null;
  worstAsk: number | null;
  filledShares: number;
  filledUsd: number;
  depthUsdWithinCap: number;
};

function parsePositive(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseNonNegative(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function sortedLevels(map: Map<number, number>, descending: boolean): OrderLevel[] {
  const out: OrderLevel[] = [];
  for (const [price, size] of map) {
    if (price > 0 && price < 1 && size > 0) out.push({ price, size });
  }
  out.sort((a, b) => (descending ? b.price - a.price : a.price - b.price));
  return out;
}

export function estimateSweepFromAsks(
  asks: readonly OrderLevel[],
  targetUsd: number,
  maxPrice: number,
): SweepEstimate {
  if (!asks.length || !(targetUsd > 0)) {
    return {
      fillable: false,
      bestAsk: asks[0]?.price ?? null,
      vwapAsk: null,
      worstAsk: null,
      filledShares: 0,
      filledUsd: 0,
      depthUsdWithinCap: 0,
    };
  }
  let depthWithin = 0;
  let remainingUsd = targetUsd;
  let filledShares = 0;
  let filledUsd = 0;
  let worstAsk: number | null = null;
  for (const lv of asks) {
    if (lv.price > maxPrice + 1e-9) break;
    const lvUsd = lv.price * lv.size;
    depthWithin += lvUsd;
    if (remainingUsd > 1e-9) {
      const takeUsd = Math.min(remainingUsd, lvUsd);
      filledShares += takeUsd / lv.price;
      filledUsd += takeUsd;
      remainingUsd -= takeUsd;
      worstAsk = lv.price;
    }
  }
  const fillable = remainingUsd <= 1e-6 && filledShares > 0;
  return {
    fillable,
    bestAsk: asks[0].price,
    vwapAsk: filledShares > 0 ? filledUsd / filledShares : null,
    worstAsk,
    filledShares,
    filledUsd,
    depthUsdWithinCap: depthWithin,
  };
}

/**
 * Full Incremental Polymarket CLOB L2 Orderbook Cache:
 * - Pre-subscribes to upcoming slot's Up & Down tokens 60–180s BEFORE open.
 * - Maintains complete bids & asks price->size maps in memory.
 * - Supports O(1) hot-path reads with ZERO network I/O.
 */
export class BookCache {
  private readonly subs = new Map<number, SlotSubscription>();
  private readonly listeners = new Set<BookChangeListener>();
  private readonly nowMs: () => number;
  private readonly WsCtor: typeof WebSocket | undefined;
  private closed = false;

  constructor(options?: { nowMs?: () => number; webSocketCtor?: typeof WebSocket }) {
    this.nowMs = options?.nowMs ?? (() => Date.now());
    this.WsCtor = options?.webSocketCtor ?? globalThis.WebSocket;
  }

  onChange(listener: BookChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  ensureSlot(meta: SlotTokenMeta): void {
    if (this.closed) return;
    const existing = this.subs.get(meta.slotT);
    if (
      existing &&
      existing.meta.conditionId === meta.conditionId &&
      existing.meta.upTokenId === meta.upTokenId &&
      existing.meta.downTokenId === meta.downTokenId
    ) {
      existing.meta = meta;
      return;
    }
    if (existing) this.evictSlot(meta.slotT);

    const sub: SlotSubscription = {
      meta,
      up: {
        assetId: meta.upTokenId,
        bids: new Map(),
        asks: new Map(),
        updatedAtMs: 0,
        exchangeTsSec: 0,
      },
      down: {
        assetId: meta.downTokenId,
        bids: new Map(),
        asks: new Map(),
        updatedAtMs: 0,
        exchangeTsSec: 0,
      },
      connected: false,
      seeded: false,
      failures: 0,
      pongReceived: true,
      lastFrameAtMs: 0,
    };
    this.subs.set(meta.slotT, sub);
    this.connect(sub);
    this.evictExpired();
  }

  /** Off-path initial snapshot seeding (e.g. from SlotPrewarmer REST warm-up or unit tests). */
  seedBookSnapshot(
    slotT: number,
    assetId: string,
    bids: readonly OrderLevel[],
    asks: readonly OrderLevel[],
    exchangeTsSec?: number,
  ): void {
    const sub = this.subs.get(slotT);
    if (!sub) return;
    const side =
      assetId === sub.up.assetId
        ? sub.up
        : assetId === sub.down.assetId
          ? sub.down
          : null;
    if (!side) return;
    side.bids.clear();
    side.asks.clear();
    for (const lv of bids) {
      if (lv.price > 0 && lv.price < 1 && lv.size > 0)
        side.bids.set(lv.price, lv.size);
    }
    for (const lv of asks) {
      if (lv.price > 0 && lv.price < 1 && lv.size > 0)
        side.asks.set(lv.price, lv.size);
    }
    const now = this.nowMs();
    side.updatedAtMs = now;
    side.exchangeTsSec = exchangeTsSec ?? Math.floor(now / 1000);
    if (sub.up.updatedAtMs > 0 && sub.down.updatedAtMs > 0) {
      sub.seeded = true;
    }
    this.notify(slotT);
  }

  /** Apply a raw CLOB WS message (public for deterministic tests). */
  applyWsPayload(slotT: number, raw: string): boolean {
    const sub = this.subs.get(slotT);
    if (!sub || raw.length > 1_500_000) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }
    const frames = Array.isArray(parsed) ? parsed : [parsed];
    if (!frames.length || frames.length > 10_000) return false;

    const now = this.nowMs();
    let updated = false;
    for (const item of frames) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const frame = item as Record<string, unknown>;
      const type = frame.event_type;
      if (type === "last_trade_price" || type === "tick_size_change") continue;
      if (
        typeof frame.market === "string" &&
        frame.market.toLowerCase() !== sub.meta.conditionId.toLowerCase()
      ) {
        continue;
      }
      const rawTs = parsePositive(frame.timestamp);
      const exTsSec = rawTs ? (rawTs > 1e12 ? rawTs / 1000 : rawTs) : now / 1000;

      if (type === "book") {
        const assetId = frame.asset_id;
        const side =
          assetId === sub.up.assetId
            ? sub.up
            : assetId === sub.down.assetId
              ? sub.down
              : null;
        if (!side) continue;
        const bidsRaw = Array.isArray(frame.bids) ? frame.bids : [];
        const asksRaw = Array.isArray(frame.asks) ? frame.asks : [];
        const nextBids = new Map<number, number>();
        const nextAsks = new Map<number, number>();
        for (const r of bidsRaw) {
          const rec = r as Record<string, unknown>;
          const p = parsePositive(rec?.price),
            sz = parsePositive(rec?.size);
          if (p && p < 1 && sz) nextBids.set(p, sz);
        }
        for (const r of asksRaw) {
          const rec = r as Record<string, unknown>;
          const p = parsePositive(rec?.price),
            sz = parsePositive(rec?.size);
          if (p && p < 1 && sz) nextAsks.set(p, sz);
        }
        side.bids = nextBids;
        side.asks = nextAsks;
        side.updatedAtMs = now;
        side.exchangeTsSec = exTsSec;
        if (typeof frame.epoch === "string") side.epoch = frame.epoch;
        const seq = parseNonNegative(frame.seq);
        if (seq !== null) side.seq = seq;
        updated = true;
      } else if (type === "price_change" && Array.isArray(frame.price_changes)) {
        for (const rawChange of frame.price_changes) {
          const ch = rawChange as Record<string, unknown>;
          const side =
            ch?.asset_id === sub.up.assetId
              ? sub.up
              : ch?.asset_id === sub.down.assetId
                ? sub.down
                : null;
          if (!side) continue;
          const p = parsePositive(ch.price);
          const sz = parseNonNegative(ch.size);
          if (!p || p >= 1 || sz === null) continue;
          const targetMap =
            ch.side === "SELL"
              ? side.asks
              : ch.side === "BUY"
                ? side.bids
                : null;
          if (!targetMap) continue;
          if (sz === 0) targetMap.delete(p);
          else targetMap.set(p, sz);
          // Validate reported best_ask integrity when provided.
          if (ch.best_ask != null && ch.side === "SELL") {
            const rep = parsePositive(ch.best_ask);
            if (rep !== null && rep < 1 && side.asks.size > 0) {
              const minAsk = Math.min(...side.asks.keys());
              if (Math.abs(minAsk - rep) > 1e-6) {
                // Prune any phantom level strictly below exchange-reported best_ask.
                for (const key of side.asks.keys()) {
                  if (key < rep - 1e-6) side.asks.delete(key);
                }
              }
            }
          }
          side.updatedAtMs = now;
          side.exchangeTsSec = exTsSec;
          updated = true;
        }
      }
    }

    if (updated) {
      sub.lastFrameAtMs = now;
      if (sub.up.updatedAtMs > 0 && sub.down.updatedAtMs > 0) {
        sub.seeded = true;
      }
      this.notify(slotT);
    }
    return updated;
  }

  /**
   * Pure in-memory (<0.05ms) L2 snapshot for Hot Path execution & AdvancePredictor.
   */
  getMarketSnapshot(
    slotT: number,
    nowMs = this.nowMs(),
  ): {
    market: MarketSnapshot;
    ageMs: number;
    connected: boolean;
    upSide: BookSideSnapshot;
    downSide: BookSideSnapshot;
  } | null {
    const sub = this.subs.get(slotT);
    if (!sub || !sub.seeded) return null;
    const upBids = sortedLevels(sub.up.bids, true);
    const upAsks = sortedLevels(sub.up.asks, false);
    const downBids = sortedLevels(sub.down.bids, true);
    const downAsks = sortedLevels(sub.down.asks, false);

    // Guard against crossed book.
    if (
      (upBids.length && upAsks.length && upBids[0].price >= upAsks[0].price) ||
      (downBids.length &&
        downAsks.length &&
        downBids[0].price >= downAsks[0].price)
    ) {
      return null;
    }

    const oldestUpdatedMs = Math.min(sub.up.updatedAtMs, sub.down.updatedAtMs);
    const ageMs = Math.max(0, nowMs - oldestUpdatedMs);
    const nowSec = nowMs / 1000;

    const top3Depth = (asks: OrderLevel[]) =>
      asks.slice(0, 3).reduce((acc, lv) => acc + lv.price * lv.size, 0);

    const upSide: BookSideSnapshot = {
      assetId: sub.up.assetId,
      bestBid: upBids[0]?.price ?? null,
      bestAsk: upAsks[0]?.price ?? null,
      top3AskDepthUsd: Number(top3Depth(upAsks).toFixed(2)),
      bids: upBids.slice(0, 6),
      asks: upAsks.slice(0, 6),
      updatedAtMs: sub.up.updatedAtMs,
    };
    const downSide: BookSideSnapshot = {
      assetId: sub.down.assetId,
      bestBid: downBids[0]?.price ?? null,
      bestAsk: downAsks[0]?.price ?? null,
      top3AskDepthUsd: Number(top3Depth(downAsks).toFixed(2)),
      bids: downBids.slice(0, 6),
      asks: downAsks.slice(0, 6),
      updatedAtMs: sub.down.updatedAtMs,
    };

    const market: MarketSnapshot = {
      t: sub.meta.slotT,
      now: nowSec,
      tick: sub.meta.tickSize,
      minSize: sub.meta.minOrderSize,
      fee: sub.meta.fee,
      up: {
        timestamp: sub.up.updatedAtMs / 1000,
        bids: upBids,
        asks: upAsks,
      },
      down: {
        timestamp: sub.down.updatedAtMs / 1000,
        bids: downBids,
        asks: downAsks,
      },
    };

    return {
      market,
      ageMs,
      connected: sub.connected,
      upSide,
      downSide,
    };
  }

  isConnected(slotT: number): boolean {
    return this.subs.get(slotT)?.connected ?? false;
  }

  evictExpired(): void {
    const curSlot = Math.floor(this.nowMs() / 300_000) * 300;
    for (const slotT of this.subs.keys()) {
      if (slotT < curSlot - 300 || slotT > curSlot + 600) {
        this.evictSlot(slotT);
      }
    }
  }

  evictSlot(slotT: number): void {
    const sub = this.subs.get(slotT);
    if (!sub) return;
    this.subs.delete(slotT);
    this.closeSocket(sub);
  }

  close(): void {
    this.closed = true;
    for (const slotT of [...this.subs.keys()]) {
      this.evictSlot(slotT);
    }
    this.listeners.clear();
  }

  private notify(slotT: number): void {
    for (const fn of this.listeners) {
      try {
        fn(slotT);
      } catch {
        // Never allow listener errors to disrupt book updates.
      }
    }
  }

  private closeSocket(sub: SlotSubscription): void {
    clearInterval(sub.heartbeatTimer);
    clearTimeout(sub.retryTimer);
    sub.heartbeatTimer = undefined;
    sub.retryTimer = undefined;
    sub.connected = false;
    const ws = sub.ws;
    sub.ws = undefined;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
  }

  private scheduleReconnect(sub: SlotSubscription, floorMs = 0): void {
    this.closeSocket(sub);
    if (this.closed || this.subs.get(sub.meta.slotT) !== sub) return;
    if (this.nowMs() / 1000 >= sub.meta.slotT + 300) {
      this.evictSlot(sub.meta.slotT);
      return;
    }
    const delay = Math.max(
      floorMs,
      Math.min(10_000, 600 * 2 ** Math.min(sub.failures++, 4)) +
        Math.floor(Math.random() * 200),
    );
    sub.retryTimer = setTimeout(() => this.connect(sub), delay);
    sub.retryTimer.unref?.();
  }

  private connect(sub: SlotSubscription): void {
    if (
      this.closed ||
      this.subs.get(sub.meta.slotT) !== sub ||
      typeof this.WsCtor === "undefined"
    )
      return;
    let ws: WebSocket;
    try {
      ws = sub.ws = new this.WsCtor(CLOB_MARKET_WS_URL);
    } catch {
      this.scheduleReconnect(sub);
      return;
    }

    ws.onopen = () => {
      if (sub.ws !== ws) return;
      sub.connected = true;
      sub.failures = 0;
      sub.pongReceived = true;
      sub.lastFrameAtMs = this.nowMs();
      try {
        ws.send(
          JSON.stringify({
            type: "market",
            assets_ids: [sub.meta.upTokenId, sub.meta.downTokenId],
          }),
        );
      } catch {
        this.scheduleReconnect(sub);
        return;
      }
      sub.heartbeatTimer = setInterval(() => {
        if (sub.ws !== ws) return;
        if (!sub.pongReceived) {
          this.scheduleReconnect(sub);
          return;
        }
        sub.pongReceived = false;
        try {
          ws.send("PING");
        } catch {
          this.scheduleReconnect(sub);
        }
      }, 10_000);
      sub.heartbeatTimer.unref?.();
    };

    ws.onmessage = ({ data }) => {
      if (sub.ws !== ws || typeof data !== "string") return;
      if (data === "PONG") {
        sub.pongReceived = true;
        return;
      }
      sub.pongReceived = true;
      this.applyWsPayload(sub.meta.slotT, data);
    };

    ws.onerror = () => {
      if (sub.ws === ws) this.scheduleReconnect(sub);
    };
    ws.onclose = (ev) => {
      if (sub.ws === ws) {
        this.scheduleReconnect(sub, [1008, 1013].includes(ev.code) ? 15_000 : 0);
      }
    };
  }
}

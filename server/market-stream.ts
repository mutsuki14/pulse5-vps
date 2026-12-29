import {
  loadLiveMarket,
  readDepth,
  subscriptionIds,
  MarketError,
} from "./live-market";
import { slot } from "../shared/pulse";
import { latestEntryEnd } from "../shared/entry-window";

const url = "wss://ws-subscriptions-clob.polymarket.com/ws/market";
type Ids = Awaited<ReturnType<typeof subscriptionIds>>;
type Change = (
  t: number,
  up: number | undefined,
  down: number | undefined,
) => void;
type Timer = ReturnType<typeof setTimeout>;
type Frame = Record<string, unknown>;
type Side = {
  at: number;
  asks: Set<number>;
  epoch?: string;
  seq?: number;
};
const now = () => Date.now() / 1000;

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid market stream");
}
function decimal(value: unknown) {
  check(
    typeof value === "number" ||
      (typeof value === "string" && /^\d+(\.\d+)?$/.test(value)),
  );
  const n = Number(value);
  check(Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER);
  return n;
}

// Sequence numbers, when supplied, are per asset, not per connection. During
// the rollout snapshots may omit them. A gap forces a new pair of snapshots.
function advance(side: Side, row: Frame, at: number, snapshot = false) {
  check(at >= side.at);
  side.at = at;
  if (row.epoch == null && row.seq == null) {
    check(snapshot || side.seq === undefined);
    if (snapshot) {
      side.epoch = undefined;
      side.seq = undefined;
    }
    return;
  }
  const seq = decimal(row.seq);
  check(
    Number.isSafeInteger(seq) &&
      typeof row.epoch === "string" &&
      row.epoch.length > 0,
  );
  if (side.seq !== undefined && !snapshot)
    check(side.epoch === row.epoch && seq === side.seq + 1);
  if (snapshot && side.epoch === row.epoch && side.seq !== undefined)
    check(seq >= side.seq);
  side.epoch = row.epoch;
  side.seq = seq;
}

function best(side: Side) {
  return side.asks.size ? Math.min(...side.asks) : undefined;
}

// Keep just the occupied ask levels needed to wake a price/depth check.
// Only loadLiveMarket can produce an executable, fully validated quote.
function apply(sides: Map<string, Side>, ids: Ids, frame: Frame) {
  const type = frame.event_type;
  if (type === "last_trade_price") return false;
  check(
    (type === "book" || type === "price_change") &&
      typeof frame.market === "string" &&
      frame.market.toLowerCase() === ids.conditionId.toLowerCase(),
  );
  const stamp = decimal(frame.timestamp);
  const at = stamp / 1000;
  check(Number.isSafeInteger(stamp) && at > 1e9 && at <= now() + 2);
  if (type === "book") {
    const id = frame.asset_id;
    check(id === ids.upId || id === ids.downId);
    const asks = readDepth(frame.asks, false),
      bids = readDepth(frame.bids, true);
    check(!asks.length || !bids.length || bids[0].price < asks[0].price);
    const side = sides.get(id) ?? { at: 0, asks: new Set<number>() };
    advance(side, frame, at, true);
    side.asks = new Set(asks.map((level) => level.price));
    sides.set(id, side);
    return true;
  }
  const changes = frame.price_changes;
  check(Array.isArray(changes) && changes.length && changes.length <= 10000);
  // Legacy updates can lack sequence numbers. The publisher's final best
  // ask per asset still reveals missed level changes, including removals.
  const reported = new Map<Side, number>();
  let changed = false;
  for (const row of changes) {
    const side = sides.get(row.asset_id);
    check(side && (row.side === "SELL" || row.side === "BUY"));
    advance(side, row, at);
    const price = decimal(row.price),
      size = decimal(row.size);
    check(price > 0 && price < 1);
    if (row.best_ask != null) reported.set(side, decimal(row.best_ask));
    if (row.side === "SELL") {
      if (size === 0) side.asks.delete(price);
      else side.asks.add(price);
      check(side.asks.size <= 10000);
      changed = true;
    }
  }
  for (const [side, ask] of reported) {
    const computed = best(side);
    check(computed == null ? ask === 1 || ask === 0 : ask === computed);
  }
  return changed;
}

function subscribe(t: number, ids: Ids, onChange?: Change) {
  const sides = new Map<string, Side>();
  let socket: WebSocket | undefined;
  let timeout: Timer | undefined,
    heartbeat: Timer | undefined,
    reconnect: Timer | undefined;
  let stopped = false,
    failures = 0,
    lastPair: number | undefined;
  function fresh() {
    const up = sides.get(ids.upId),
      down = sides.get(ids.downId);
    const n = now(),
      min = Math.min(up?.at ?? 0, down?.at ?? 0);
    return (
      !!up &&
      !!down &&
      n < t + 300 &&
      (n < t || min >= t) &&
      min >= n - 5 &&
      Math.max(up.at, down.at) <= n + 2 &&
      Math.abs(up.at - down.at) <= 2
    );
  }
  function reset() {
    clearTimeout(timeout);
    clearInterval(heartbeat);
    clearTimeout(reconnect);
    sides.clear();
    const old = socket;
    socket = undefined;
    if (old) {
      old.onmessage = old.onopen = old.onclose = old.onerror = null;
      try {
        old.close();
      } catch {
        /* Already disconnected. */
      }
    }
  }
  function retry(floor = 0) {
    reset();
    if (stopped || now() >= t + 300) return;
    const delay = Math.max(
      floor,
      Math.min(15000, 750 * 2 ** Math.min(failures++, 5)),
    );
    reconnect = setTimeout(connect, delay);
    reconnect.unref?.();
  }
  function connect() {
    if (stopped || now() >= t + 300) return;
    let ws: WebSocket;
    try {
      ws = socket = new WebSocket(url);
    } catch {
      retry();
      return;
    }
    const lost = (floor = 0) => {
      if (socket === ws) retry(floor);
    };
    timeout = setTimeout(lost, 6000);
    timeout.unref?.();
    ws.onclose = (event) => lost([1008, 1013].includes(event.code) ? 30000 : 0);
    ws.onerror = () => lost();
    ws.onopen = () => {
      if (socket !== ws) return;
      clearTimeout(timeout);
      let pong = true,
        seen = Date.now();
      try {
        ws.send(
          JSON.stringify({
            type: "market",
            assets_ids: [ids.upId, ids.downId],
          }),
        );
      } catch {
        lost();
        return;
      }
      heartbeat = setInterval(() => {
        if (socket !== ws) return;
        if (!pong || (Date.now() - seen >= 15000 && !fresh())) return lost();
        pong = false;
        try {
          ws.send("PING");
        } catch {
          lost();
        }
      }, 10000);
      heartbeat.unref?.();
      ws.onmessage = ({ data }) => {
        if (socket !== ws) return;
        if (data === "PONG") {
          pong = true;
          return;
        }
        let changed = false;
        try {
          check(typeof data === "string" && data.length <= 1_500_000);
          const parsed = JSON.parse(data);
          const frames = Array.isArray(parsed) ? parsed : [parsed];
          check(frames.length && frames.length <= 10000);
          for (const frame of frames)
            changed = apply(sides, ids, frame) || changed;
        } catch {
          lost();
          return;
        }
        if (!fresh()) return;
        failures = 0;
        seen = Date.now();
        lastPair = Math.floor(now());
        if (changed && now() >= t + 2 && now() < t + latestEntryEnd) {
          try {
            onChange?.(
              t,
              best(sides.get(ids.upId)!),
              best(sides.get(ids.downId)!),
            );
          } catch {
            // A wake-up is optional. Leave the regular polling timer intact.
          }
        }
      };
    };
  }
  connect();
  return {
    ids,
    status: () => ({
      t,
      connected: socket?.readyState === 1,
      fresh: fresh(),
      at: lastPair,
    }),
    close() {
      stopped = true;
      reset();
    },
  };
}

// One public subscription per slot. Never copy a quote between slots, never
// subscribe with a wallet credential, and never wait for warmup on an order.
export function createMarketStream(onChange?: Change) {
  type Entry = {
    expiry: Timer;
    attempted: number;
    channel?: ReturnType<typeof subscribe>;
    pending?: { controller: AbortController; task: Promise<void> };
  };
  const entries = new Map<number, Entry>();
  let closed = false;

  function forget(t: number) {
    const entry = entries.get(t);
    if (!entry) return;
    entries.delete(t);
    clearTimeout(entry.expiry);
    entry.pending?.controller.abort();
    entry.channel?.close();
  }

  function track(t: number) {
    const current = slot(now());
    if (
      closed ||
      (t !== current && t !== current + 300) ||
      typeof WebSocket === "undefined"
    )
      return;
    // A clock change must not accumulate inactive subscriptions.
    for (const key of entries.keys())
      if (key !== current && key !== current + 300) forget(key);
    let entry = entries.get(t);
    if (!entry) {
      const expiry = setTimeout(() => forget(t), (t + 300) * 1000 - Date.now());
      expiry.unref?.();
      entry = { expiry, attempted: 0 };
      entries.set(t, entry);
    }
    return entry;
  }

  function ensureStream(t: number, entry: Entry, ids: Ids) {
    if (entry !== entries.get(t) || now() >= t + 300) return;
    const prior = entry.channel?.ids;
    if (
      prior &&
      prior.conditionId === ids.conditionId &&
      prior.upId === ids.upId &&
      prior.downId === ids.downId
    )
      return;
    entry.channel?.close();
    entry.channel = subscribe(t, ids, onChange);
    entry.attempted = Date.now();
  }

  async function warm(t: number) {
    const entry = track(t);
    if (!entry) return;
    if (entry.pending) return entry.pending.task;
    if (entry.channel?.status().fresh || Date.now() - entry.attempted < 15000)
      return;
    entry.attempted = Date.now();
    const controller = new AbortController();
    const task = subscriptionIds(t, controller.signal)
      .then((ids) => {
        if (!controller.signal.aborted) ensureStream(t, entry, ids);
      })
      .catch((error) => {
        if (!controller.signal.aborted) throw error;
      })
      .finally(() => {
        if (entry.pending?.controller === controller) entry.pending = undefined;
      });
    entry.pending = { controller, task };
    return task;
  }

  async function book(at: number) {
    if (closed) throw new MarketError("行情订阅已关闭");
    // The regular full HTTP validation supersedes any warmup in flight.
    entries.get(slot(at))?.pending?.controller.abort();
    const market = await loadLiveMarket(at);
    const entry = track(market.t);
    if (entry) {
      entry.pending?.controller.abort();
      ensureStream(market.t, entry, {
        conditionId: market.conditionId,
        upId: market.up.assetId,
        downId: market.down.assetId,
      });
    }
    return market;
  }

  function status(): {
    connected: boolean;
    fresh: boolean;
    t?: number;
    at?: number;
  } {
    const t = slot(now());
    const channel = entries.get(t)?.channel ?? entries.get(t + 300)?.channel;
    return (
      channel?.status() ?? {
        connected: false,
        fresh: false,
      }
    );
  }

  function close() {
    closed = true;
    for (const t of entries.keys()) forget(t);
  }
  return { warm, book, status, close };
}

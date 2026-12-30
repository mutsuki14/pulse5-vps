// Raw PolyBolt protocol, distinct from the SDK's normalized prices.crypto.twap.
// https://docs.polymarket.com/api-reference/live-data/overview
const endpoint = "wss://ws-live-v2.polymarket.com/ws";
const channel = "price.crypto.twap";
const provider = "chainlink";
const symbol = "btcusd";

type Auth = { apiKey: string; secret: string; passphrase: string };
type Point = { timestamp: number; full_accuracy_value: string };
type State = "waiting" | "active" | "error";

async function notify(callback: () => void) {
  try {
    await callback();
  } catch {
    // Never expose provider errors, credentials or a failed observer.
  }
}

// The optional observer cannot sign, submit, settle or choose a stake. Only
// send the four explicitly configured fields, never a wallet/session object.
export function createTwapStream(
  key: string,
  onPoint: (timeSeconds: number, price: string) => void,
  { apiKey, secret, passphrase }: Auth,
  onState?: (state: State) => void,
) {
  let socket: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let backoff = 1000;
  let state: State | undefined;

  function report(next: State) {
    if (stopped || next === state) return;
    state = next;
    if (onState) void notify(() => onState(next));
  }

  function schedule(fn: () => void, ms: number) {
    clearTimeout(timer);
    timer = setTimeout(fn, ms);
    timer.unref?.();
  }

  function disconnect() {
    clearTimeout(timer);
    const ws = socket;
    socket = undefined;
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    try {
      ws.close();
    } catch {
      // The connection may have already closed.
    }
  }

  function close() {
    stopped = true;
    disconnect();
  }

  function retry(code?: number) {
    disconnect();
    report("error");
    if (stopped) return;
    if (code === 4001 || code === 4008 || code === 1008) return close();
    const delay = Math.random() * (code === 4003 ? 10000 : backoff);
    backoff = Math.min(30000, backoff * 2);
    schedule(connect, Math.max(250, delay));
  }

  function connect() {
    report("waiting");
    if (stopped) return;
    let ws: WebSocket;
    try {
      ws = socket = new WebSocket(endpoint);
    } catch {
      return retry();
    }
    let stage: "auth" | "subscribe" | "data" = "auth";
    let seq: number | undefined;
    const lost = () => {
      if (ws === socket) retry();
    };
    schedule(lost, 10000);
    ws.onerror = lost;
    ws.onclose = (event) => {
      if (ws === socket) retry(event.code);
    };
    ws.onopen = () => {
      if (ws !== socket) return;
      try {
        ws.send(
          JSON.stringify({
            op: "auth",
            rid: "a1",
            auth: { apiKey, secret, passphrase },
            chainlink_api_key: key,
          }),
        );
      } catch {
        lost();
      }
    };
    ws.onmessage = ({ data }) => {
      if (ws !== socket) return;
      try {
        if (typeof data !== "string" || data.length > 65536) return lost();
        const frame = JSON.parse(data);
        if (frame.op === "error") {
          if (frame.code === "auth_unavailable") return lost();
          report("error");
          return close(); // Invalid credentials, pin or subscription. No retry storm.
        }
        if (stage === "auth") {
          if (frame.op !== "authed" || frame.rid !== "a1") return lost();
          stage = "subscribe";
          ws.send(
            JSON.stringify({
              op: "subscribe",
              rid: "s1",
              subscriptions: [
                { channel, filter: { symbol, provider, window_seconds: 60 } },
              ],
            }),
          );
          return;
        }
        if (stage === "subscribe") {
          if (
            frame.op !== "subscribed" ||
            frame.rid !== "s1" ||
            frame.channel !== channel ||
            frame.provider !== provider
          )
            return lost();
          stage = "data";
          return;
        }
        const p = frame.payload;
        const snapshot = frame.snapshot === true;
        if (
          frame.v !== 1 ||
          frame.channel !== channel ||
          p.symbol !== symbol ||
          p.source !== provider ||
          p.window_seconds !== 60 ||
          frame.dropped ||
          !Number.isSafeInteger(frame.seq) ||
          frame.seq < 0 ||
          (seq === undefined ? !snapshot : snapshot || frame.seq !== seq + 1)
        )
          return lost();
        const points: Point[] = snapshot ? p.data : [p];
        if (!Array.isArray(points) || points.length > 256) return lost();
        const now = Date.now();
        for (const { timestamp, full_accuracy_value: value } of points) {
          if (
            !Number.isSafeInteger(timestamp) ||
            timestamp > now + 2000 ||
            typeof value !== "string" ||
            !/^[1-9]\d{0,11}(?:\.\d{1,36})?$/.test(value)
          )
            return lost();
        }
        seq = frame.seq;
        // WebSocket control pings are handled by Node. A socket answering
        // pings without publishing fresh prices must still be replaced.
        if (
          points.some(
            ({ timestamp }) => timestamp >= now - 10000 && timestamp <= now,
          )
        ) {
          if (!snapshot) backoff = 1000;
          schedule(lost, 15000);
          report("active");
        }
        for (const { timestamp, full_accuracy_value: value } of points) {
          if (ws !== socket) return;
          // Do not round timestamps, use envelope time or substitute a
          // neighbouring tick. A fresh snapshot can recover a missed boundary.
          if (timestamp % 300000 || timestamp < now - 120000 || timestamp > now)
            continue;
          void notify(() => onPoint(timestamp / 1000, value));
        }
      } catch {
        lost();
      }
    };
  }

  if (
    typeof WebSocket !== "undefined" &&
    [key, apiKey, secret, passphrase].every(
      (s) => typeof s === "string" && /^[!-~]{1,1024}$/.test(s),
    )
  )
    connect();
  else report("error");
  return { close };
}

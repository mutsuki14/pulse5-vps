import type { SecureClient } from "@polymarket/client";

export type UserStreamState =
  "connecting" | "connected" | "retrying" | "unavailable";
export type WatchUser = (
  onOrder: (orderId: string) => void,
  onState: (state: UserStreamState) => void,
) => () => void;

function subscribe(client: SecureClient) {
  return client.subscribe([{ topic: "user" }]);
}
function isOrderId(id: unknown): id is string {
  return typeof id === "string" && /^0x[0-9a-fA-F]{64}$/.test(id);
}
type Stream = Awaited<ReturnType<typeof subscribe>>;

// Never forward raw authenticated payloads, client errors or credentials.
async function notify<T>(callback: (value: T) => void, value: T) {
  try {
    await callback(value);
  } catch {
    // A failing observer must not break subscription cleanup or reconnects.
  }
}

async function close(stream: Stream) {
  try {
    await stream.close();
  } catch {
    // Best effort. The SDK releases the subscriber before closing its socket.
  }
}

/** Optional wake-ups for HTTP verification. No event can certify a fill. */
export function makeUserWatcher(
  current: () => SecureClient | undefined,
  lifetime: AbortSignal,
): WatchUser {
  let active = false;
  return (onOrder, onState) => {
    const client = current();
    if (
      active ||
      lifetime.aborted ||
      typeof WebSocket === "undefined" ||
      !client?.credentials?.key ||
      typeof client.subscribe !== "function"
    ) {
      void notify(onState, "unavailable");
      return () => {};
    }
    active = true;
    let stopped = false;
    let handle: Stream | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let backoff = 2000;

    function stop() {
      if (stopped) return;
      stopped = true;
      lifetime.removeEventListener("abort", stop);
      clearTimeout(retry);
      if (handle) {
        void close(handle);
        handle = undefined;
      }
      active = false;
    }

    async function connect(client: SecureClient) {
      if (stopped) return;
      void notify(onState, "connecting");
      if (stopped) return;
      try {
        const stream = await subscribe(client);
        if (stopped) return await close(stream);
        handle = stream;
        // SDK v0.24 keeps the same handle alive across socket reconnects.
        // "connected" reports an active subscription, not an exchange ACK.
        void notify(onState, "connected");
        const opened = Date.now();
        const key = client.credentials.key;
        const wallet = client.account.wallet.toLowerCase();
        for await (const event of stream) {
          if (stopped) return;
          if (event.topic !== "user" || event.payload.owner !== key) continue;
          if (event.type === "trade" && event.payload.traderSide === "MAKER") {
            // One trade can include several makers. Only wake this account's
            // BUY leg, never the counterparty's taker ID or another maker.
            const seen = new Set<string>();
            for (const leg of event.payload.makerOrders ?? []) {
              if (
                leg.owner !== key ||
                leg.side !== "BUY" ||
                (leg.makerAddress != null &&
                  leg.makerAddress.toLowerCase() !== wallet) ||
                !isOrderId(leg.orderId) ||
                seen.has(leg.orderId.toLowerCase())
              )
                continue;
              seen.add(leg.orderId.toLowerCase());
              void notify(onOrder, leg.orderId);
              if (stopped) return;
            }
            continue;
          }
          const maker = event.payload.makerAddress;
          if (maker != null && maker.toLowerCase() !== wallet) continue;
          let id: string;
          if (event.type === "order") {
            const { orderOwner } = event.payload;
            if (orderOwner != null && orderOwner !== key) continue;
            id = event.payload.id;
          } else if (event.type === "trade") {
            const { traderSide, tradeOwner, takerOrderId } = event.payload;
            if (
              traderSide !== "TAKER" ||
              (tradeOwner != null && tradeOwner !== key)
            )
              continue;
            id = takerOrderId;
          } else continue;
          if (isOrderId(id)) void notify(onOrder, id);
        }
        if (Date.now() - opened >= 30000) backoff = 2000;
      } catch {
        // Polling remains independent even when the SDK fails to subscribe.
      } finally {
        if (handle) {
          const previous = handle;
          handle = undefined;
          await close(previous);
        }
      }
      if (stopped) return;
      // Only restart a rejected or ended iterator, never a quiet one.
      retry = setTimeout(() => void connect(client), backoff);
      retry.unref?.();
      backoff = Math.min(60000, backoff * 2);
      void notify(onState, "retrying");
    }

    lifetime.addEventListener("abort", stop, { once: true });
    void connect(client);
    return stop;
  };
}

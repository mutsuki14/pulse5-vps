import { describe, expect, it } from "vitest";
import type { Bar } from "../../shared/pulse";
import { SignalHub } from "./signal-hub";

const baseSlotT = 1_800_000_000;

function makeBars(endExclusiveT: number, count: number, startPx = 50_000): Bar[] {
  const bars: Bar[] = [];
  let px = startPx;
  for (let i = 0; i < count; i++) {
    const t = endExclusiveT - (count - i) * 60;
    const o = px;
    const c = o + ((i % 2 === 0 ? 1 : -1) * 4);
    bars.push({ t, o, h: Math.max(o, c) + 2, l: Math.min(o, c) - 2, c, v: 12 });
    px = c;
  }
  return bars;
}

describe("SignalHub multi-source resilience & failover", () => {
  it("fails over cleanly: Coinbase -> Kraken -> basis-calibrated Binance 1s without losing seconds", () => {
    let now = (baseSlotT - 65) * 1000;
    const hub = new SignalHub({ nowMs: () => now, enableBitstamp: false });

    // Seed 65s of multi-source ticks with +14bp USDT premium on Binance.
    for (let sec = baseSlotT - 65; sec < baseSlotT - 20; sec++) {
      now = sec * 1000 + 200;
      const usd = 50_000 + (sec - (baseSlotT - 65)) * 1.5;
      hub.ingestTick("coinbase", usd, now);
      hub.ingestTick("kraken", usd + 0.1, now);
      hub.ingestTick("binance_1s", usd * 1.0014, sec * 1000);
    }

    expect(hub.snapshot().activeSource).toBe("coinbase");
    expect(hub.snapshot().basisBp).toBeGreaterThan(12);
    expect(hub.snapshot().basisBp).toBeLessThan(16);

    // Phase 2: Coinbase goes silent for 10 seconds -> Kraken immediately takes over.
    for (let sec = baseSlotT - 20; sec < baseSlotT - 10; sec++) {
      now = sec * 1000 + 200;
      const usd = 50_000 + (sec - (baseSlotT - 65)) * 1.5;
      hub.ingestTick("kraken", usd, now);
      hub.ingestTick("binance_1s", usd * 1.0014, sec * 1000);
    }
    expect(hub.snapshot().activeSource).toBe("kraken");

    // Phase 3: Kraken ALSO goes silent -> basis-calibrated Binance 1s takes over seamlessly!
    for (let sec = baseSlotT - 10; sec < baseSlotT - 2; sec++) {
      now = sec * 1000 + 200;
      const usd = 50_000 + (sec - (baseSlotT - 65)) * 1.5;
      hub.ingestTick("binance_1s", usd * 1.0014, sec * 1000);
    }
    const snap = hub.snapshot();
    expect(snap.usable).toBe(true);
    expect(snap.activeSource).toBe("binance_1s");

    const expectedUsd = 50_000 + (baseSlotT - 3 - (baseSlotT - 65)) * 1.5;
    const latest = hub.latestSpot();
    expect(latest).not.toBeNull();
    // Calibrated Binance price matches true USD spot within <1bp!
    expect(Math.abs(((latest!.price - expectedUsd) / expectedUsd) * 10000)).toBeLessThan(1.0);

    const secBars = hub.buildSecBars(baseSlotT, -2);
    expect(secBars.ok).toBe(true);
    if (secBars.ok) {
      expect(secBars.secBars.length).toBe(58);
      expect(secBars.sourceUsed).toBe("binance_1s");
    }
  });

  it("stitches micro-gaps <= 3s and fails closed on gaps > 3s", () => {
    let now = (baseSlotT - 60) * 1000;
    const hub = new SignalHub({ nowMs: () => now, maxGapSec: 3 });

    for (let sec = baseSlotT - 60; sec < baseSlotT - 2; sec++) {
      now = sec * 1000 + 100;
      // Leave a 2-second micro-gap at -30..-29.
      if (sec === baseSlotT - 30 || sec === baseSlotT - 29) continue;
      hub.ingestTick("coinbase", 50_000 + (sec - (baseSlotT - 60)), now);
    }
    const okRes = hub.buildSecBars(baseSlotT, -2);
    expect(okRes.ok).toBe(true);

    // Now test a 5-second gap -> must fail closed.
    const hub2 = new SignalHub({ nowMs: () => now, maxGapSec: 3 });
    for (let sec = baseSlotT - 60; sec < baseSlotT - 2; sec++) {
      now = sec * 1000 + 100;
      if (sec >= baseSlotT - 30 && sec <= baseSlotT - 26) continue;
      hub2.ingestTick("coinbase", 50_000, now);
    }
    const badRes = hub2.buildSecBars(baseSlotT, -2);
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) expect(badRes.reason).toBe("sec_bar_gap_exceeded");
  });

  it("trips cross-exchange divergence circuit breaker when primary diverges > 15bp from Binance", () => {
    let now = (baseSlotT - 60) * 1000;
    const hub = new SignalHub({
      nowMs: () => now,
      maxCrossReturnDiffBp: 15,
    });
    for (let sec = baseSlotT - 60; sec < baseSlotT - 2; sec++) {
      now = sec * 1000 + 100;
      const bnUsd = 50_000;
      // Coinbase spuriously jumps +35bp while Binance stays flat.
      const cbUsd = sec > baseSlotT - 10 ? 50_175 : 50_000;
      hub.ingestTick("coinbase", cbUsd, now);
      hub.ingestTick("binance_1s", bnUsd * 1.0012, sec * 1000);
    }
    const res = hub.buildSecBars(baseSlotT, -2);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toMatch(/^cross_exchange_divergence_/);
  });

  it("kills half-open zombie WebSocket connections on silent stall watchdog", () => {
    let now = 1_800_000_000_000;
    const created: FakeWs[] = [];
    class FakeWs {
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      closed = false;
      constructor(public url: string) {
        created.push(this);
        queueMicrotask(() => this.onopen?.());
      }
      send() {}
      close() {
        this.closed = true;
      }
    }

    const hub = new SignalHub({
      nowMs: () => now,
      enableBitstamp: false,
      webSocketCtor: FakeWs as unknown as typeof WebSocket,
      fetchImpl: (async () => new Response("[]", { status: 503 })) as unknown as typeof fetch,
    });
    hub.start();
    // Simulate sockets opened at t=0.
    for (const ws of created) ws.onopen?.();
    // Advance clock 10 seconds with zero frames -> watchdog kills zombie coinbase & binance_1s sockets!
    now += 10_000;
    hub.runWatchdog();

    const snap = hub.snapshot();
    const cb = snap.sources.find((s) => s.id === "coinbase")!;
    const bn = snap.sources.find((s) => s.id === "binance_1s")!;
    expect(cb.zombieKills).toBe(1);
    expect(bn.zombieKills).toBe(1);
    expect(cb.reconnects).toBe(1);
    hub.stop();
  });

  it("rolls up completed 1m bars from 1s buckets and falls back across 3 REST tiers", async () => {
    let now = (baseSlotT - 5) * 1000;
    const calls: string[] = [];
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("coinbase")) return new Response("rate limit", { status: 429 });
      if (url.includes("binance")) {
        const rows = makeBars(baseSlotT - 60, 65, 50_000).map((b) => [
          b.t * 1000,
          String(b.o),
          String(b.h),
          String(b.l),
          String(b.c),
          String(b.v),
        ]);
        return Response.json(rows);
      }
      return new Response("[]", { status: 500 });
    };

    const hub = new SignalHub({ nowMs: () => now, fetchImpl: fetchMock });
    const ok = await hub.refreshContextBars();
    expect(ok).toBe(true);
    expect(calls.some((u) => u.includes("coinbase"))).toBe(true);
    expect(calls.some((u) => u.includes("binance"))).toBe(true);
    expect(hub.snapshot().contextSource).toBe("binance_calibrated");

    // Now roll up the final minute [baseSlotT-60, baseSlotT) purely from 1s ticks.
    for (let sec = baseSlotT - 60; sec < baseSlotT; sec++) {
      now = sec * 1000 + 300;
      hub.ingestTick("coinbase", 50_050 + (sec - (baseSlotT - 60)) * 0.5, now);
    }
    now = (baseSlotT + 1) * 1000;
    const bars61 = hub.getOpening61Bars(baseSlotT);
    expect(bars61).not.toBeNull();
    expect(bars61!.length).toBe(61);
    expect(bars61![60].t).toBe(baseSlotT - 60);
  });
});

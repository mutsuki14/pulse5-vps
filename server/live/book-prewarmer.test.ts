import { describe, expect, it } from "vitest";
import { BookCache, estimateSweepFromAsks } from "./book-cache";
import { parseOfficialGammaSlot, SlotPrewarmer } from "./prewarmer";

const slotT = 1_800_000_300;
const cid = "0x" + "ab".repeat(32);

function makeGammaPayload(t: number, overrides: Record<string, unknown> = {}) {
  const startIso = new Date(t * 1000).toISOString();
  const endIso = new Date((t + 300) * 1000).toISOString();
  return [
    {
      slug: `btc-updown-5m-${t}`,
      active: true,
      closed: false,
      startTime: startIso,
      endDate: endIso,
      markets: [
        {
          slug: `btc-updown-5m-${t}`,
          active: true,
          closed: false,
          enableOrderBook: true,
          acceptingOrders: true,
          conditionId: cid,
          eventStartTime: startIso,
          endDate: endIso,
          version: "v2",
          negRisk: false,
          orderMinSize: 5,
          orderPriceMinTickSize: 0.01,
          positionIds: ["11111", "22222"],
          outcomes: ["Up", "Down"],
          resolutionSource:
            "https://data.chain.link/streams/btc-usd-twap-60s-streams",
          cryptoMarketConfig: {
            asset: "btc",
            duration: "5m",
            twapEnabled: true,
            twapLookbackSeconds: 60,
          },
          feeSchedule: { rate: 0.05, exponent: 1, takerOnly: true },
          ...overrides,
        },
      ],
    },
  ];
}

describe("BookCache & SlotPrewarmer (Warm Plane)", () => {
  it("validates official Chainlink 60s-TWAP Gamma rules and rejects altered/spoofed metadata", () => {
    const valid = parseOfficialGammaSlot(makeGammaPayload(slotT), slotT);
    expect(valid).not.toBeNull();
    expect(valid!.upTokenId).toBe("11111");
    expect(valid!.downTokenId).toBe("22222");
    expect(valid!.fee.rate).toBe(0.05);

    // Altered oracle source must fail closed.
    expect(
      parseOfficialGammaSlot(
        makeGammaPayload(slotT, { resolutionSource: "https://evil.example" }),
        slotT,
      ),
    ).toBeNull();

    // Non-accepting market must fail closed.
    expect(
      parseOfficialGammaSlot(
        makeGammaPayload(slotT, { acceptingOrders: false }),
        slotT,
      ),
    ).toBeNull();

    // Wrong slot timestamp must fail closed.
    expect(parseOfficialGammaSlot(makeGammaPayload(slotT), slotT + 300)).toBeNull();
  });

  it("maintains full incremental L2 book deltas, prunes phantom levels, and computes exact sweep VWAP", () => {
    let now = (slotT - 10) * 1000;
    const cache = new BookCache({
      nowMs: () => now,
      webSocketCtor: undefined,
    });
    const meta = parseOfficialGammaSlot(makeGammaPayload(slotT), slotT)!;
    cache.ensureSlot(meta);

    cache.applyWsPayload(
      slotT,
      JSON.stringify([
        {
          event_type: "book",
          market: cid,
          asset_id: "11111",
          timestamp: now,
          bids: [{ price: "0.60", size: "100" }],
          asks: [
            { price: "0.62", size: "50" },
            { price: "0.64", size: "100" },
          ],
        },
        {
          event_type: "book",
          market: cid,
          asset_id: "22222",
          timestamp: now,
          bids: [{ price: "0.36", size: "100" }],
          asks: [{ price: "0.39", size: "100" }],
        },
      ]),
    );

    // Apply incremental price_change removing 0.62 and adding 0.63.
    now += 250;
    cache.applyWsPayload(
      slotT,
      JSON.stringify({
        event_type: "price_change",
        market: cid,
        timestamp: now,
        price_changes: [
          { asset_id: "11111", side: "SELL", price: "0.62", size: "0", best_ask: "0.63" },
          { asset_id: "11111", side: "SELL", price: "0.63", size: "40", best_ask: "0.63" },
        ],
      }),
    );

    const snap = cache.getMarketSnapshot(slotT, now + 100);
    expect(snap).not.toBeNull();
    expect(snap!.upSide.bestAsk).toBe(0.63);
    expect(snap!.ageMs).toBe(350);

    // Sweep $50 across 40 shares @ 0.63 ($25.20) + remainder @ 0.64 ($24.80 -> 38.75 shares).
    const sweep = estimateSweepFromAsks(snap!.market.up.asks, 50, 0.7);
    expect(sweep.fillable).toBe(true);
    expect(sweep.bestAsk).toBe(0.63);
    expect(sweep.worstAsk).toBe(0.64);
    expect(sweep.vwapAsk).toBeCloseTo(50 / (40 + 24.8 / 0.64), 6);
  });

  it("pre-warms slot metadata, initial book, clock sync, region & keep-alive strictly off-path", async () => {
    const now = (slotT - 90) * 1000;
    const cache = new BookCache({ nowMs: () => now, webSocketCtor: undefined });
    const fetchedUrls: string[] = [];

    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.includes("gamma-api.polymarket.com")) {
        return Response.json(makeGammaPayload(slotT));
      }
      if (url.includes("/book?token_id=")) {
        const id = new URL(url).searchParams.get("token_id");
        return Response.json({
          market: cid,
          asset_id: id,
          timestamp: now,
          tick_size: "0.01",
          bids: [{ price: "0.58", size: "120" }],
          asks: [{ price: "0.60", size: "200" }],
        });
      }
      if (url.includes("/api/v3/time")) return Response.json({ serverTime: now + 18 });
      if (url.includes("/api/geoblock")) return Response.json({ country: "NZ", blocked: false });
      if (url.includes("clob.polymarket.com/time")) return Response.json(Math.floor(now / 1000));
      return new Response("not found", { status: 404 });
    };

    const prewarmer = new SlotPrewarmer(cache, {
      nowMs: () => now,
      fetchImpl: fetchMock,
    });
    const ctx = await prewarmer.warmSlot(slotT);
    expect(ctx).not.toBeNull();
    await prewarmer.refreshHealthAndClock();
    await prewarmer.pingKeepAlive();

    const snap = prewarmer.snapshotForSlot(slotT, "paper", 1500);
    expect(snap.ready).toBe(true);
    expect(snap.clockSynced).toBe(true);
    expect(Math.abs(snap.clockDriftMs!)).toBeLessThan(100);
    expect(snap.keepAliveWarm).toBe(true);
    expect(snap.up?.bestAsk).toBe(0.6);
    expect(fetchedUrls.length).toBeGreaterThanOrEqual(5);
  });
});

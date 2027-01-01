import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openDatabase } from "../scripts/sqlite.mjs";
import type { LiveWallet } from "../client/src/lib/liveWallet";
import type { LocalPlan, LocalStart, LocalState } from "../shared/background";
import type { LiveMarket } from "../shared/live-market";
import { slot, type Bar, type Round } from "../shared/pulse";
import { defaultPreOpenPlan } from "../shared/live-order";
import { createPreOpenFeed } from "./preopen-feed";
import { MarketError } from "./live-market";
import { createBackground } from "./background";
import type { D1 } from "./db";
import { fetchOfficial } from "./feed";
import { region, RegionError } from "../client/src/lib/liveDesk";
import { NetworkPause } from "../client/src/lib/liveNetwork";
import {
  InvalidSession,
  UnknownExecution,
  WalletRateLimit,
} from "../client/src/lib/liveWallet";
import { walletTag } from "../client/src/lib/livePlan";

vi.mock("./feed", () => ({ fetchOfficial: vi.fn() }));
vi.mock("./session-wallet", () => ({ createLocalSigner: vi.fn() }));
vi.mock("./background-signals", () => ({ backgroundSignal: vi.fn() }));
vi.mock("../client/src/lib/liveWallet", () => ({
  UnknownExecution: class UnknownExecution extends Error {},
  WalletRateLimit: class WalletRateLimit extends Error {},
  InvalidSession: class InvalidSession extends Error {},
}));

const first = Date.UTC(2026, 11, 27, 15, 55) / 1000; // 23:55 UTC+8
const begin = first - 8;
const day = 86_400;
const owner = "0x" + "1".repeat(40);
const wallet = "0x" + "2".repeat(40);
const address = ("0x" + "3".repeat(40)) as Awaited<
  ReturnType<typeof import("./session-wallet").createLocalSigner>
>["address"];
const validUntil = begin + 180 * day;
const preparation = { op: "prepare", owner, wallet, country: "CA" } as const;
const plan = (): LocalPlan => ({
  source: "gate",
  mode: "strict",
  limit: 5000,
  stakes: [500, 400, 425, 480, 350, 510, 490, 500],
  daily: 5000,
});
const official = vi.mocked(fetchOfficial);
let db: D1 & { close(): void };
beforeEach(() => {
  vi.useFakeTimers({ now: begin * 1000 });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw Error("unexpected network request");
    }),
  );
  official.mockReset().mockResolvedValue(new Map());
  db = openDatabase() as unknown as typeof db;
});
afterEach(() => {
  const calls = vi.mocked(fetch).mock.calls.length;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  db.close();
  expect(calls).toEqual(0);
});
function quote(now: number): LiveMarket {
  const t = slot(now);
  const side = (assetId: string) => ({
    assetId,
    timestamp: now,
    asks: [{ price: 0.5, size: 100 }],
    bids: [],
  });
  return {
    t,
    now,
    closesAt: t + 300,
    slug: "btc-updown-5m-" + t,
    conditionId: "0x" + t.toString(16).padStart(64, "0"),
    tick: "0.01",
    version: "v2",
    negRisk: false,
    minSize: 5,
    fee: { rate: 0.05, exponent: 1, takerOnly: true },
    up: side("111"),
    down: side("222"),
  };
}
function signal(t = first) {
  return {
    venue: "gate" as const,
    round: {
      t,
      source: "live",
      picks: { strict: { side: 1 }, base: { side: -1 } },
      ai: { status: "conflict" },
    } as unknown as Round,
  };
}
async function orders() {
  return (
    await db
      .prepare(
        "SELECT t,status,step,side,cost,winner,assumed_winner,order_id FROM pulse_live_orders ORDER BY t",
      )
      .all<{ t: number }>()
  ).results;
}
const advance = (s: number) => vi.advanceTimersByTimeAsync(s * 1000);
function fixture(
  country: string = preparation.country,
  runtime?: import("./background").BackgroundRuntime,
  extra: Parameters<typeof createBackground>[1] = {},
) {
  const sent = vi.fn<() => ReturnType<LiveWallet["buy"]>>(async () => ({
    status: "matched" as const,
    orderId: "receipt",
  }));
  const buy = vi.fn<LiveWallet["buy"]>(async (_order, guard) => {
    await guard();
    await guard();
    return sent();
  });
  const client = {
    wallet,
    owner,
    validUntil,
    sessionAddress: address,
    closeOnly: false as boolean | undefined,
    refresh: vi.fn(async () => {}),
    balance: 500,
    buy,
  };
  const signer = {
    address,
    connect: vi.fn(async (_until: number) => client as unknown as LiveWallet),
    close: vi.fn(),
  };
  const io = {
    makeSigner: vi.fn(async () => signer),
    country: vi.fn(async () => country),
    signal: vi.fn<typeof import("./background-signals").backgroundSignal>(
      async (_db, _source, _mode, at) => signal(slot(at)),
    ),
    book: vi.fn(async (now: number) => quote(now)),
  };
  const engine = createBackground(db, { ...io, ...extra }, runtime);
  const { handle } = engine;
  const status = async (): Promise<LocalState> =>
    (await handle({ op: "status" })).json();
  async function prepare(
    overrides: Partial<LocalPlan> = {},
  ): Promise<LocalStart> {
    const reply = await handle({ ...preparation, country });
    expect(reply.status).toBe(200);
    return {
      ...(await reply.json()),
      op: "start",
      plan: { ...plan(), ...overrides },
      validUntil,
      confirmed: true,
      continuous: true,
      cycleAfterEight: true,
      step: 1,
      revision: "",
    };
  }
  async function start(overrides: Partial<LocalPlan> = {}) {
    const input = await prepare(overrides);
    const result = await handle(input);
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({
      phase: "running",
      first,
      started: begin,
      end: validUntil,
      pending: false,
    });
    return input;
  }
  return {
    engine,
    handle,
    status,
    start,
    prepare,
    sent,
    client,
    buy,
    signer,
    io,
  };
}
it("cancels only the matching prepared signer, never a started task", async () => {
  const f = fixture();
  const ticket = await f.prepare();
  const cancel = { op: "cancelPreparation", session: address } as const;
  expect((await f.handle({ ...cancel, session: wallet })).status).toBe(409);
  expect((await f.status()).phase).toBe("prepared");
  expect(f.signer.close).not.toHaveBeenCalled();
  expect(await (await f.handle(cancel)).json()).toMatchObject({
    phase: "stopped",
  });
  expect(f.signer.close).toHaveBeenCalledOnce();
  expect((await f.handle(ticket)).status).toBe(409);
  await f.start();
  expect((await f.handle(cancel)).status).toBe(409);
  expect((await f.status()).phase).toBe("running");
  expect(f.signer.close).toHaveBeenCalledOnce();
  f.engine.stop();
});
it("only a confirmed, fresh, single-use ticket from the preparing tab can start the controller", async () => {
  const f = fixture();
  const command = await f.prepare();
  expect((await f.handle(preparation)).status).toBe(409);
  const visible = JSON.stringify(await f.status());
  expect(visible).not.toContain(command.token);
  expect(visible).not.toContain(wallet);
  for (const patch of [
    { confirmed: false },
    { continuous: false },
    { continuous: undefined },
    { cycleAfterEight: false },
    { cycleAfterEight: undefined },
    ...[0, -1, 499, 500.1, null, 1_000_000_001, "500"].map((total) => ({
      plan: { ...plan(), total },
    })),
    { token: "invalid" },
    { address: wallet },
    { validUntil: first + 12 },
    { plan: { ...plan(), stakes: [500] } },
    { plan: { ...plan(), source: "secret" } },
  ])
    expect(
      (await f.handle({ ...command, ...patch } as LocalStart)).status,
    ).toBe(409);
  expect(f.signer.connect).not.toHaveBeenCalled();
  const pair = await Promise.all([f.handle(command), f.handle(command)]);
  expect(pair.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(f.signer.connect).toHaveBeenCalledExactlyOnceWith(validUntil);
  expect((await f.handle(command)).status).toBe(409);
  f.engine.stop();
  expect((await f.handle(command)).status).toBe(409);
});

it("trades without heartbeat, locks the authorized plan, waits for official resolution and uses the next chosen amount", async () => {
  const f = fixture();
  const input = await f.start();
  input.plan.stakes[0] = 999;
  input.plan.mode = "base";
  await advance(9);
  expect(f.buy).not.toHaveBeenCalled();
  await advance(300);
  expect(f.sent).toHaveBeenCalledTimes(1);
  expect(f.buy.mock.calls[0][0]).toMatchObject({
    assetId: "111",
    automated: true,
    amount: 5,
    maxSpend: 5.26,
    maxPrice: 0.5,
  });
  expect(await orders()).toMatchObject([
    { t: first, status: "matched", cost: 526, step: 1, side: 1, winner: null },
  ]);
  await advance(300);
  expect(f.sent).toHaveBeenCalledTimes(1);
  expect(official).toHaveBeenCalled();
  official.mockResolvedValue(
    new Map([[first, { side: -1, start: null, end: null }]]),
  );
  await advance(12);
  expect(f.sent).toHaveBeenCalledTimes(2);
  expect(f.buy.mock.calls[1][0].amount).toEqual(4);
  expect(await orders()).toMatchObject([
    { winner: -1 },
    { t: first + 600, status: "matched", cost: 421, step: 2 },
  ]);
  expect(await f.status()).toMatchObject({
    phase: "running",
    spent: 947,
    today: 421,
    pending: false,
  });
});

it("keeps an optional cumulative cap even when the local daily budget rolls over at UTC+8 midnight", async () => {
  const f = fixture();
  await f.start({ daily: 900, total: 900 });
  official.mockResolvedValue(
    new Map([[first, { side: -1, start: null, end: null }]]),
  );
  await advance(330);
  expect(await f.status()).toMatchObject({
    phase: "stopped",
    spent: 526,
    today: 0,
  });
  expect(f.sent).toHaveBeenCalledTimes(1);
  expect(f.signer.close).toHaveBeenCalledTimes(1);
  expect(await orders()).toHaveLength(1);
});

it("continues through two full days without a browser, then stops on demand", async () => {
  const f = fixture();
  official.mockImplementation(
    async ([t]) => new Map([[t, { side: 1, start: null, end: null }]]),
  );
  await f.start({ daily: 200_000 });
  await advance(2 * day + 30);
  expect(f.engine.active).toBe(true);
  const rows = await orders();
  const slots = (2 * day) / 300 + 1;
  expect(rows.map(({ t }) => t)).toEqual(
    Array.from({ length: slots }, (_, i) => first + i * 300),
  );
  expect(f.sent).toHaveBeenCalledTimes(slots);
  expect(await f.status()).toMatchObject({
    phase: "running",
    spent: slots * 526,
    end: validUntil,
  });
  f.engine.stop();
  await advance(310);
  expect(f.engine.active).toBe(false);
  expect(await f.status()).toMatchObject({
    phase: "stopped",
    spent: slots * 526,
  });
  expect(f.signer.close).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
}, 15000);

it("does not truncate a long platform authorization to a 32-bit timer", async () => {
  const f = fixture();
  const gate = Promise.withResolvers<LiveMarket>();
  f.io.book.mockReturnValueOnce(gate.promise);
  await f.start();
  await advance(26 * day);
  expect(await f.status()).toMatchObject({ phase: "running", end: validUntil });
  expect(f.signer.close).not.toHaveBeenCalled();
  await advance(154 * day);
  expect(await f.status()).toMatchObject({
    phase: "running",
    waiting: "authorization",
  });
  expect(f.signer.close).toHaveBeenCalledOnce();
  gate.resolve(quote(first + 5));
  await advance(400);
  expect(f.sent).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("uses the actual platform expiry, including an authorization shorter than a day", async () => {
  const f = fixture();
  const command = await f.prepare();
  command.validUntil = begin + 120;
  f.client.validUntil = command.validUntil;
  const reply = await f.handle(command);
  expect(reply.status).toBe(200);
  expect((await reply.json()).end).toBe(begin + 120);
  await advance(119);
  expect(f.engine.active).toBe(true);
  expect(f.sent).toHaveBeenCalledOnce();
  await advance(1);
  expect(f.engine.active).toBe(true);
  expect(await f.status()).toMatchObject({
    phase: "running",
    waiting: "authorization",
    spent: 526,
  });
  expect((await f.status()).message).toContain("授权已到期");
  expect(f.signer.close).toHaveBeenCalledOnce();
});

it("pauses on insufficient daily budget without rechecking every opening and resumes at the correct step", async () => {
  const f = fixture();
  official.mockImplementation(
    async ([t]) => new Map([[t, { side: -1, start: null, end: null }]]),
  );
  await f.start({ daily: 825 });
  await advance(630);
  const next = first + 300 + day;
  expect(await f.status()).toMatchObject({
    phase: "running",
    step: 3,
    resumeAt: next,
    spent: 947,
    today: 421,
  });
  expect(f.sent).toHaveBeenCalledTimes(2);
  const scans = f.io.signal.mock.calls.length;
  const reads = f.io.book.mock.calls.length;
  await advance(next - begin - 630 - 1);
  expect(f.io.signal).toHaveBeenCalledTimes(scans);
  expect(f.io.book).toHaveBeenCalledTimes(reads);
  const before = await f.status();
  expect(before.resumeAt).toBe(next);
  await advance(10);
  const after = await f.status();
  expect(after.resumeAt).toBeUndefined();
  expect(after).toMatchObject({ phase: "running", spent: 1395, today: 448 });
  expect(f.sent).toHaveBeenCalledTimes(3);
  expect((await orders()).at(-1)).toMatchObject({
    step: 3,
    t: next,
    cost: 448,
  });
  f.engine.stop();
});

it("allows starting while today's allowance is already exhausted and waits for midnight", async () => {
  await db
    .prepare(
      "INSERT INTO pulse_live_orders(id,owner,t,side,price,shares,cost,daily,venue,mode,condition_id,status,claimed) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .bind(
      crypto.randomUUID(),
      "pulse5-selfhost-owner",
      first - 300,
      1,
      0.5,
      8,
      500,
      900,
      "gate",
      "strict",
      "0x" + "d".repeat(64),
      "matched",
      first - 297,
    )
    .run();
  const f = fixture();
  await f.start({ daily: 900 });
  expect(await f.status()).toMatchObject({
    phase: "running",
    resumeAt: first + 300,
    today: 500,
    spent: 0,
  });
  await advance(307);
  expect(f.io.signal).not.toHaveBeenCalled();
  await advance(10);
  expect(await f.status()).toMatchObject({
    phase: "running",
    spent: 526,
    today: 526,
  });
  expect(f.sent).toHaveBeenCalledOnce();
  f.engine.stop();
});

it("reports a permanent per-day fee shortfall and rejects the order", async () => {
  const f = fixture();
  await f.start({ daily: 525 });
  await advance(12);
  const result = await f.status();
  expect(result.phase).toBe("stopped");
  expect(result.message).toContain("$5.26");
  expect(result.message).toContain("$5.25");
  expect(f.sent).not.toHaveBeenCalled();
});

it("stops when a fully executed order consumes exactly the configured cumulative budget", async () => {
  const f = fixture();
  await f.start({ total: 526 });
  await advance(12);
  expect(await f.status()).toMatchObject({ phase: "stopped", spent: 526 });
  expect(f.sent).toHaveBeenCalledOnce();
});

it("skips unavailable books, hides raw exceptions and uses only the fresh opening on recovery", async () => {
  const f = fixture();
  const stale = quote(first + 3);
  stale.up.timestamp -= 15;
  f.io.book
    .mockRejectedValueOnce(new Error("private details"))
    .mockResolvedValueOnce(stale)
    .mockResolvedValueOnce({ ...quote(first + 9), fee: null });
  await f.start();
  await advance(11);
  const unavailable = await f.status();
  expect(unavailable.phase).toBe("running");
  expect(unavailable.message).not.toContain("private details");
  await advance(8);
  expect(f.sent).not.toHaveBeenCalled();
  expect((await f.status()).message).toContain("费率");
  await advance(11);
  expect(f.sent).toHaveBeenCalledOnce();
  expect(await orders()).toHaveLength(1);
  f.engine.stop();
});

it("recovers from a public quote failure before the atomic budget claim", async () => {
  const f = fixture();
  const error = new MarketError("CLOB 上游服务暂时不可用", true);
  f.io.book
    .mockResolvedValueOnce(quote(first + 3))
    .mockRejectedValueOnce(error);
  await f.start();
  await advance(11);
  expect(await orders()).toHaveLength(0);
  expect((await f.status()).message).toContain("CLOB 上游");
  await advance(20);
  expect(f.sent).toHaveBeenCalledOnce();
  expect(await orders()).toHaveLength(1);
  f.engine.stop();
});

it("after a quote fails during signing, resumes only after persisting an abort, never retrying that slot", async () => {
  const f = fixture();
  f.io.book
    .mockResolvedValueOnce(quote(first + 3))
    .mockResolvedValueOnce(quote(first + 3))
    .mockRejectedValueOnce(Error("private payload"));
  f.buy.mockImplementationOnce(async (_req, guard) => {
    try {
      await guard();
    } catch {
      throw Error("wallet sanitized");
    }
    return f.sent();
  });
  await f.start();
  await advance(70);
  expect(f.sent).not.toHaveBeenCalled();
  expect(await orders()).toMatchObject([
    { t: first, status: "aborted", cost: 526 },
  ]);
  const state = await f.status();
  expect(state.phase).toBe("running");
  expect(state.message).toContain("本场未发送");
  expect(state.message).not.toContain("private payload");
  await advance(250);
  expect(f.sent).toHaveBeenCalledOnce();
  expect(await orders()).toMatchObject([
    { t: first, status: "aborted" },
    { t: first + 300, status: "matched", step: 1 },
  ]);
  expect((await f.status()).spent).toBe(1052);
  f.engine.stop();
});

it("a missing quote cannot turn an unknown execution into an aborted attempt", async () => {
  const f = fixture();
  f.io.book
    .mockResolvedValueOnce(quote(first + 3))
    .mockResolvedValueOnce(quote(first + 3))
    .mockRejectedValueOnce(Error("network"));
  f.buy.mockImplementationOnce(async (_req, guard) => {
    try {
      await guard();
    } catch {
      throw new UnknownExecution();
    }
    return f.sent();
  });
  await f.start();
  await advance(640);
  expect(await f.status()).toMatchObject({ phase: "running", spent: 526 });
  expect(official).toHaveBeenCalled();
  expect(await orders()).toMatchObject([{ t: first, status: "unknown" }]);
  expect(f.sent).not.toHaveBeenCalled();
  f.engine.stop();
});

it.each(["matched", "submitted"] as const)(
  "cycles after the eighth official loss with %s receipts and keeps the original budget",
  async (status) => {
    const f = fixture();
    f.sent.mockResolvedValue({ status });
    official.mockImplementation(
      async ([t]) => new Map([[t, { side: -1, start: null, end: null }]]),
    );
    await f.start();
    await advance(2500);
    expect(f.buy.mock.calls.map(([req]) => req.amount)).toEqual(
      [...plan().stakes, plan().stakes[0]].map((x) => x / 100),
    );
    expect((await f.status()).phase).toBe("running");
    expect(await orders()).toHaveLength(9);
    expect((await f.status()).spent).toBe(
      (await db
        .prepare("SELECT SUM(cost) AS spent FROM pulse_live_orders")
        .first<{ spent: number }>())!.spent,
    );
    f.engine.stop();
  },
);

it("waits for a backward clock to recover before considering a fresh opening", async () => {
  const f = fixture();
  await f.start();
  vi.setSystemTime((begin - 600) * 1000);
  await advance(20);
  expect(await f.status()).toMatchObject({
    phase: "running",
    waiting: "permission",
  });
  expect(f.io.signal).not.toHaveBeenCalled();
  expect(f.sent).not.toHaveBeenCalled();
  vi.setSystemTime((first + 301) * 1000);
  await advance(30);
  expect(f.sent).toHaveBeenCalledOnce();
  expect((await f.status()).waiting).toBeUndefined();
  expect(await orders()).toMatchObject([{ t: first + 300 }]);
  f.engine.stop();
});

it("a manual stop interrupts a pending quote without claiming a slot or scheduling a retry", async () => {
  const f = fixture(),
    gate = Promise.withResolvers<LiveMarket>();
  f.io.book.mockReturnValueOnce(gate.promise);
  await f.start();
  await advance(12);
  expect((await f.status()).pending).toBe(true);
  f.engine.stop();
  expect(f.signer.close).toHaveBeenCalledTimes(1);
  expect((await f.handle(preparation)).status).toBe(409);
  gate.resolve(quote(first + 4));
  await advance(400);
  expect(f.buy).not.toHaveBeenCalled();
  expect(await orders()).toHaveLength(0);
  expect(await f.status()).toMatchObject({
    phase: "stopped",
    pending: false,
    spent: 0,
  });
  expect(vi.getTimerCount()).toBe(0);
});

it("emergency stop after reservation prevents dispatch and records an abort", async () => {
  const f = fixture(),
    gate = Promise.withResolvers<void>();
  f.buy.mockImplementationOnce(async (_intent, guard) => {
    await gate.promise;
    await guard();
    return f.sent();
  });
  await f.start();
  await advance(12);
  expect(await orders()).toMatchObject([{ status: "reserved" }]);
  await f.handle({ op: "stop" });
  gate.resolve();
  await vi.dynamicImportSettled();
  await advance(400);
  expect(f.sent).not.toHaveBeenCalled();
  expect(await orders()).toMatchObject([{ status: "aborted" }]);
  expect(await f.status()).toMatchObject({
    phase: "stopped",
    spent: 526,
    pending: false,
  });
});

it.each(["unknown", "submitted", "reserved"] as const)(
  "counts %s once and progresses after the official result without resubmission",
  async (status) => {
    const f = fixture();
    if (status === "unknown")
      f.sent.mockRejectedValueOnce(new UnknownExecution());
    else if (status === "submitted")
      f.sent.mockResolvedValueOnce({ status, orderId: "submitted-order" });
    else {
      // Dispatch succeeded, but the receipt write did not commit. The
      // confirmed reservation and slot claim must still be honored.
      await db
        .prepare(
          `CREATE TRIGGER lose_receipt BEFORE UPDATE OF status
        ON pulse_live_orders WHEN OLD.t=${first} AND NEW.status='matched'
        BEGIN SELECT RAISE(FAIL,'temporary storage outage'); END`,
        )
        .run();
    }
    await f.start();
    await advance(12);
    await vi.dynamicImportSettled();
    expect(await f.status()).toMatchObject({
      phase: "running",
      spent: 526,
      today: 526,
      lastOrder: first,
      message: expect.stringContaining("按已成交计算"),
    });
    expect(f.sent).toHaveBeenCalledOnce();
    expect(await orders()).toMatchObject([
      {
        t: first,
        status,
        step: 1,
        cost: 526,
        order_id: status === "submitted" ? "submitted-order" : null,
      },
    ]);
    await advance(320);
    expect(official).toHaveBeenCalledWith(
      [first],
      new Map([[first, quote(first).conditionId]]),
    );
    expect(f.sent).toHaveBeenCalledOnce();
    expect(await f.status()).toMatchObject({
      phase: "running",
      spent: 526,
      today: 0,
    });
    expect((await f.status()).step).toBeUndefined();
    official.mockResolvedValue(
      new Map([[first, { side: -1, start: null, end: null }]]),
    );
    await advance(12);
    expect(await orders()).toMatchObject([
      {
        t: first,
        status,
        step: 1,
        cost: 526,
        winner: null,
        assumed_winner: -1,
      },
      { t: first + 300, status: "matched", step: 2, cost: 421 },
    ]);
    expect(f.buy.mock.calls.map(([req]) => req.amount)).toEqual([5, 4]);
    expect(await f.status()).toMatchObject({
      phase: "running",
      spent: 947,
      today: 421,
    });
    expect(f.signer.close).not.toHaveBeenCalled();
    f.engine.stop();
  },
);

it("uses an official win to return to the first stake after an unconfirmed second trade", async () => {
  const f = fixture();
  f.sent
    .mockResolvedValueOnce({ status: "matched" })
    .mockRejectedValueOnce(new UnknownExecution());
  official.mockImplementation(
    async ([t]) =>
      new Map([[t, { side: t === first ? -1 : 1, start: null, end: null }]]),
  );
  await f.start();
  await advance(630);
  expect(await f.status()).toMatchObject({
    phase: "running",
    spent: 1473,
    today: 947,
  });
  expect(await orders()).toMatchObject([
    { t: first, status: "matched", step: 1 },
    {
      t: first + 300,
      status: "unknown",
      step: 2,
      winner: null,
      assumed_winner: 1,
    },
    { t: first + 600, status: "matched", step: 1 },
  ]);
  expect(f.buy.mock.calls.map(([req]) => req.amount)).toEqual([5, 4, 5]);
  f.engine.stop();
});

it("uses the latest expired pre-upgrade reservation after explicit restart, without another claim for its slot", async () => {
  const old = first - 600,
    revision = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO pulse_live_orders
    (id,owner,t,side,price,shares,cost,daily,venue,mode,condition_id,status,claimed,account,step)
    VALUES (?,'pulse5-selfhost-owner',?,1,0.5,10,526,5000,'gate','strict',?,'reserved',?,?,1)`,
    )
    .bind(
      revision,
      old,
      quote(old).conditionId,
      old + 3,
      await walletTag(wallet),
    )
    .run();
  const fresh = fixture();
  expect(fresh.engine.active).toBe(false);
  official.mockResolvedValue(
    new Map([[old, { side: -1, start: null, end: null }]]),
  );
  const command = await fresh.prepare();
  const reply = await fresh.handle({ ...command, step: 2, revision });
  expect(reply.status).toBe(200);
  await advance(12);
  expect(fresh.sent).toHaveBeenCalledOnce();
  expect(await orders()).toMatchObject([
    { t: old, status: "reserved", step: 1 },
    { t: first, status: "matched", step: 2, cost: 421 },
  ]);
  expect(await fresh.status()).toMatchObject({
    phase: "running",
    spent: 421,
    today: 947,
  });
  fresh.engine.stop();
});

it("stops on the cumulative limit even with an unconfirmed receipt", async () => {
  const f = fixture();
  f.sent.mockRejectedValueOnce(new UnknownExecution());
  await f.start({ total: 526 });
  await advance(620);
  expect(f.sent).toHaveBeenCalledOnce();
  expect(await f.status()).toMatchObject({
    phase: "stopped",
    spent: 526,
    message: expect.stringMatching(/按已成交计算.*累计上限/),
  });
  expect(await orders()).toMatchObject([{ status: "unknown", cost: 526 }]);
});

it("an unknown receipt cannot undo a manual stop while dispatch is pending", async () => {
  const f = fixture(),
    gate = Promise.withResolvers<Awaited<ReturnType<LiveWallet["buy"]>>>();
  f.sent.mockReturnValueOnce(gate.promise);
  await f.start();
  await advance(12);
  expect(f.sent).toHaveBeenCalledOnce();
  f.engine.stop();
  gate.reject(new UnknownExecution());
  await vi.dynamicImportSettled();
  await advance(640);
  expect(await f.status()).toMatchObject({
    phase: "stopped",
    pending: false,
    spent: 526,
  });
  expect(f.sent).toHaveBeenCalledOnce();
  expect(await orders()).toMatchObject([{ status: "unknown", step: 1 }]);
  expect(vi.getTimerCount()).toBe(0);
});

it("does not treat an explicit rejection as an assumed fill", async () => {
  const f = fixture();
  f.sent.mockResolvedValueOnce({ status: "rejected" });
  await f.start();
  await advance(70);
  expect(f.sent).toHaveBeenCalledOnce();
  expect(await f.status()).toMatchObject({
    phase: "running",
    spent: 526,
    message: expect.stringContaining("已拒绝"),
  });
  expect(await orders()).toMatchObject([{ status: "rejected", step: 1 }]);
  expect(official).not.toHaveBeenCalled();
  await advance(250);
  expect(await orders()).toMatchObject([
    { status: "rejected", step: 1 },
    { t: first + 300, status: "matched", step: 1 },
  ]);
  expect(f.sent).toHaveBeenCalledTimes(2);
  f.engine.stop();
});

it.each([false, true])(
  "uses JP CLOB permissions when the website flag is %s and waits on API restriction",
  async (blocked) => {
    const offlineGuard = fetch;
    const mockGeo = vi.fn(async (input: string | URL | Request) => {
      if (input !== "https://polymarket.com/api/geoblock")
        throw Error("non-geoblock call");
      return Response.json({ country: "JP", blocked, closeOnly: false });
    });
    vi.stubGlobal("fetch", mockGeo);
    const f = fixture("JP");
    f.io.country.mockImplementation(region);
    try {
      await f.start();
      await advance(15);
      expect(f.sent).toHaveBeenCalledOnce();
      expect(f.buy.mock.calls[0][0]).toMatchObject({
        assetId: "111",
        automated: true,
        amount: 5,
      });
      expect(mockGeo.mock.calls.length).toBeGreaterThanOrEqual(5);
      f.client.closeOnly = true;
      official.mockResolvedValue(
        new Map([[first, { side: 1, start: null, end: null }]]),
      );
      await advance(310);
      expect(await f.status()).toMatchObject({
        phase: "running",
        waiting: "permission",
        message: expect.stringMatching(/只允许平仓/),
      });
      expect(f.sent).toHaveBeenCalledOnce();
      expect(await orders()).toHaveLength(1);
      f.client.closeOnly = false;
      await advance(310);
      expect(f.sent).toHaveBeenCalledTimes(2);
      expect((await f.status()).waiting).toBeUndefined();
      f.engine.stop();
      expect(
        mockGeo.mock.calls.every(
          ([url]) => url === "https://polymarket.com/api/geoblock",
        ),
      ).toBe(true);
    } finally {
      vi.stubGlobal("fetch", offlineGuard);
    }
  },
);

it("only forwards trusted region diagnostics and never displays invalid country codes", async () => {
  const f = fixture();
  const error = "Polymarket 地区查询超时，尚未确认交易资格";
  f.io.country.mockRejectedValueOnce(new RegionError(error));
  expect(await (await f.handle(preparation)).json()).toEqual({ error });
  f.io.country.mockRejectedValueOnce(
    Object.assign(Error("private data"), { name: "RegionError" }),
  );
  expect((await (await f.handle(preparation)).json()).error).not.toContain(
    "private data",
  );
  for (const country of ["JP\nprivate data", "ca", "XX", "ZZ", "T1"]) {
    const invalidClient = await f.handle({ ...preparation, country });
    expect(invalidClient.status).toBe(409);
    expect((await invalidClient.json()).error).toBe("请核对钱包和地区");
    f.io.country.mockResolvedValueOnce(country);
    const invalidServer = await f.handle(preparation);
    expect(invalidServer.status).toBe(409);
    expect((await invalidServer.json()).error).toBe("后台地区无效");
  }
  expect(f.io.makeSigner).not.toHaveBeenCalled();
});

it("desktop rejects region mismatch when preparing, starting or submitting", async () => {
  const f = fixture();
  f.io.country.mockResolvedValueOnce("JP");
  const denied = await f.handle(preparation);
  expect(denied.status).toBe(409);
  expect((await denied.json()).error).toMatch(/浏览器 CA.+执行后台 JP/);
  expect(f.io.makeSigner).not.toHaveBeenCalled();
  const command = await f.prepare();
  expect(await f.status()).not.toHaveProperty("executionCountry");
  f.io.country.mockResolvedValueOnce("JP");
  expect((await f.handle(command)).status).toBe(409);
  expect(f.signer.connect).not.toHaveBeenCalled();
  await f.start();
  f.io.country.mockResolvedValue("JP");
  await advance(45);
  expect(f.client.buy).not.toHaveBeenCalled();
  expect(await orders()).toHaveLength(0);
  expect(await f.status()).toMatchObject({
    phase: "running",
    waiting: "permission",
  });
  f.io.country.mockResolvedValue("CA");
  await advance(275);
  expect(await orders()).toMatchObject([{ t: first + 300, status: "matched" }]);
  f.engine.stop();
});

it("a simultaneous public quote outage cannot mask a delayed region denial", async () => {
  const f = fixture();
  await f.start();
  const check = Promise.withResolvers<string>();
  f.io.country.mockReturnValueOnce(check.promise);
  f.io.book
    .mockResolvedValueOnce(quote(first + 3))
    .mockRejectedValueOnce(new MarketError("Gamma 场次连接超时", true));
  await advance(11);
  // The public read has failed. Wait for the outstanding eligibility
  // check before deciding whether a retry is safe.
  expect((await f.status()).pending).toBe(true);
  expect(f.sent).not.toHaveBeenCalled();
  expect(await orders()).toHaveLength(0);
  check.resolve("JP");
  await advance(10);
  const waiting = await f.status();
  expect(waiting).toMatchObject({ phase: "running", waiting: "permission" });
  expect(waiting.message).toMatch(/浏览器 CA.+执行后台 JP/);
  expect(await orders()).toHaveLength(0);
  expect(f.sent).not.toHaveBeenCalled();
});

it("does not hammer a rate-limited book and never echoes a forged error", async () => {
  const f = fixture();
  f.io.book
    .mockRejectedValueOnce(
      Object.assign(new Error("secret diagnostic"), { name: "MarketError" }),
    )
    .mockRejectedValueOnce(new MarketError("CLOB 请求频率过高（HTTP 429）"));
  await f.start();
  await advance(11);
  expect((await f.status()).message).not.toContain("secret");
  await advance(60);
  expect((await f.status()).message).toContain("429");
  expect(f.io.book).toHaveBeenCalledTimes(2);
  expect(f.sent).not.toHaveBeenCalled();
  await advance(250);
  expect(f.sent).toHaveBeenCalledOnce();
  expect(await orders()).toMatchObject([{ t: first + 300, status: "matched" }]);
  f.engine.stop();
});

it("a disconnected wallet skips the current opening and recovers without replay", async () => {
  const f = fixture();
  await f.start();
  f.client.refresh.mockRejectedValueOnce(Error("private details"));
  await advance(70);
  const state = await f.status();
  expect(state).toMatchObject({ phase: "running", waiting: "network" });
  expect(state.message).not.toContain("private details");
  expect(f.sent).not.toHaveBeenCalled();
  expect(await orders()).toHaveLength(0);
  await advance(250);
  expect(f.sent).toHaveBeenCalledOnce();
  expect((await f.status()).waiting).toBeUndefined();
  expect(await orders()).toMatchObject([{ t: first + 300, status: "matched" }]);
  f.engine.stop();
});

it("skips stale, off-source, unavailable and abstaining openings", async () => {
  const f = fixture();
  const other = { ...signal(), venue: "kraken" as const };
  const abstain = signal();
  abstain.round.picks.strict.side = 0;
  f.io.signal
    .mockRejectedValueOnce(Error("offline"))
    .mockResolvedValueOnce(other)
    .mockResolvedValueOnce(signal(first - 300))
    .mockResolvedValueOnce(abstain)
    .mockResolvedValue(null);
  await f.start();
  await advance(65);
  expect(f.io.book).not.toHaveBeenCalled();
  expect(f.sent).not.toHaveBeenCalled();
  expect(f.engine.active).toBe(true);
  f.engine.stop();
});

it("expires unconfirmed grants and aborts a pending start", async () => {
  const f = fixture();
  const cmd = await f.prepare();
  await advance(901);
  expect((await f.handle(cmd)).status).toBe(409);
  const newCmd = await f.prepare();
  const gate = Promise.withResolvers<LiveWallet>();
  f.signer.connect.mockReturnValueOnce(gate.promise);
  const pending = f.handle(newCmd);
  await advance(1);
  expect((await f.status()).phase).toBe("starting");
  f.engine.stop();
  gate.resolve(f.client as unknown as LiveWallet);
  expect((await pending).status).toBe(409);
  await advance(400);
  expect((await f.status()).phase).toBe("stopped");
  expect(f.sent).not.toHaveBeenCalled();
});

it.each([true, undefined])(
  "blocks JP startup when CLOB closed-only is %s",
  async (closeOnly) => {
    const f = fixture("JP");
    f.client.closeOnly = closeOnly;
    const input = await f.prepare();
    expect((await f.handle(input)).status).toBe(409);
    expect(f.sent).not.toHaveBeenCalled();
    expect(await orders()).toHaveLength(0);
  },
);

it("releases an expired signer and requires the original account, region, plan and authorization to carry on", async () => {
  const f = fixture();
  const command = await f.prepare({ total: 947 });
  expect((await f.handle({ ...command, validUntil: begin + 120 })).status).toBe(
    200,
  );
  await advance(350);
  expect(f.signer.close).toHaveBeenCalledOnce();
  expect(f.sent).toHaveBeenCalledOnce();
  const waiting = {
    phase: "running",
    waiting: "authorization",
    plan: command.plan,
    spent: 526,
    started: begin,
  };
  expect(await f.status()).toMatchObject(waiting);
  const renew = { ...preparation, renew: true } as const;
  for (const input of [
    preparation,
    { ...renew, country: "JP" },
    { ...renew, owner: address },
    { ...renew, wallet: address },
  ]) {
    expect((await f.handle(input)).status).toBe(409);
  }
  expect(f.io.makeSigner).toHaveBeenCalledOnce();
  f.io.country.mockResolvedValueOnce("JP");
  expect((await f.handle(renew)).status).toBe(409);
  expect(await f.status()).toMatchObject(waiting);
  const ticket = await f.handle(renew);
  expect(ticket.status).toBe(200);
  expect(f.engine.active).toBe(true);
  expect(await f.status()).toMatchObject({ ...waiting, phase: "prepared" });
  expect((await f.handle(command)).status).toBe(409);
  const row = await db
    .prepare("SELECT id FROM pulse_live_orders")
    .first<{ id: string }>();
  official.mockResolvedValue(
    new Map([[first, { side: -1, start: null, end: null }]]),
  );
  const restart = {
    ...command,
    ...(await ticket.json()),
    step: 2,
    revision: row!.id,
  };
  expect((await f.handle({ ...restart, plan: plan() })).status).toBe(409);
  expect(
    (await f.handle({ ...restart, plan: { ...command.plan, mode: "base" } }))
      .status,
  ).toBe(409);
  expect((await f.handle(restart)).status).toBe(200);
  const resumed = await f.status();
  expect(resumed).toMatchObject({
    phase: "running",
    spent: 526,
    started: begin,
    first: first + 600,
  });
  expect(resumed.waiting).toBeUndefined();
  await advance(280);
  expect(await orders()).toMatchObject([
    { t: first, step: 1 },
    { t: first + 600, step: 2 },
  ]);
  expect(await f.status()).toMatchObject({ phase: "stopped", spent: 947 });
  expect(f.signer.close).toHaveBeenCalledTimes(2);
});

it("drops a revoked session immediately and preserves the running plan across renewal timeouts", async () => {
  const f = fixture();
  await f.start();
  f.client.refresh.mockImplementationOnce(async () => {
    f.client.validUntil = 0;
    throw Error("sensitive upstream response");
  });
  await advance(80);
  const waiting = {
    phase: "running",
    waiting: "authorization",
    plan: plan(),
    spent: 0,
  };
  expect(await f.status()).toMatchObject(waiting);
  expect(f.signer.close).toHaveBeenCalledOnce();
  expect(f.buy).not.toHaveBeenCalled();
  expect(await orders()).toHaveLength(0);
  const renew = { ...preparation, renew: true } as const;
  expect((await f.handle(renew)).status).toBe(200);
  await advance(901);
  expect(await f.status()).toMatchObject(waiting);
  expect(f.signer.close).toHaveBeenCalledTimes(2);
  const pending = Promise.withResolvers<string>();
  f.io.country.mockReturnValueOnce(pending.promise);
  const result = f.handle(renew);
  expect((await f.status()).phase).toBe("preparing");
  f.engine.stop();
  pending.resolve("CA");
  expect((await result).status).toBe(409);
  expect(f.engine.active).toBe(false);
  expect((await f.status()).phase).toBe("stopped");
  expect((await f.handle(renew)).status).toBe(409);
  expect(vi.getTimerCount()).toBe(0);
});

it("counts a lost reservation response against total and never resends that opening", async () => {
  const f = fixture();
  await f.start({ total: 947 });
  f.client.refresh.mockImplementationOnce(async () => {
    // The next read is the reservation response, after the SQLite commit.
    vi.spyOn(Response.prototype, "json").mockRejectedValueOnce(
      Error("lost response"),
    );
  });
  try {
    await advance(80);
    expect(await f.status()).toMatchObject({
      phase: "running",
      waiting: "network",
      spent: 526,
      message: expect.stringContaining("预留结果未确认"),
    });
    expect(await orders()).toMatchObject([
      { t: first, status: "reserved", cost: 526 },
    ]);
    expect(f.buy).not.toHaveBeenCalled();
    official.mockResolvedValue(
      new Map([[first, { side: -1, start: null, end: null }]]),
    );
    await advance(250);
    expect(await orders()).toMatchObject([
      { t: first, status: "reserved" },
      { t: first + 300, status: "matched", step: 2, cost: 421 },
    ]);
    expect(await f.status()).toMatchObject({ phase: "stopped", spent: 947 });
    expect(f.sent).toHaveBeenCalledOnce();
  } finally {
    vi.restoreAllMocks();
  }
});

it("keeps missing balance data distinct from a verified shortage", async () => {
  const f = fixture();
  await f.start();
  f.client.balance = NaN;
  await advance(75);
  expect(await f.status()).toMatchObject({
    phase: "running",
    waiting: "network",
    spent: 0,
  });
  expect(f.signer.close).not.toHaveBeenCalled();
  f.client.balance = 1;
  await advance(245);
  expect(await f.status()).toMatchObject({
    phase: "stopped",
    spent: 0,
    message: expect.stringContaining("余额不足"),
  });
  expect(f.signer.close).toHaveBeenCalledOnce();
  expect(f.buy).not.toHaveBeenCalled();
  expect(await orders()).toHaveLength(0);
});

it("holds a late region denial through a wallet error and never re-sends a reserved slot", async () => {
  const f = fixture();
  await f.start();
  f.io.country.mockResolvedValueOnce("CA").mockResolvedValueOnce("JP");
  f.buy.mockImplementationOnce(async (_order, guard) => {
    try {
      await guard();
    } catch {
      throw Error("wallet-specific response");
    }
    return f.sent();
  });
  await advance(75);
  expect(f.sent).not.toHaveBeenCalled();
  expect(await f.status()).toMatchObject({
    phase: "running",
    waiting: "permission",
    spent: 526,
    message: expect.stringMatching(/浏览器 CA.+执行后台 JP/),
  });
  expect(await orders()).toMatchObject([{ t: first, status: "aborted" }]);
  await advance(250);
  expect(f.sent).toHaveBeenCalledOnce();
  expect(await orders()).toMatchObject([
    { t: first, status: "aborted" },
    { t: first + 300, step: 1, status: "matched" },
  ]);
  f.engine.stop();
});

it("cannot dispatch if the signing identity changes between the counter check and the final guard", async () => {
  const f = fixture();
  await f.start();
  f.buy.mockImplementationOnce(async (_order, guard) => {
    f.client.owner = wallet;
    await guard();
    return f.sent();
  });
  await advance(350);
  expect(f.sent).not.toHaveBeenCalled();
  expect(await orders()).toMatchObject([{ t: first, status: "aborted" }]);
  expect(await f.status()).toMatchObject({
    phase: "running",
    waiting: "authorization",
    spent: 526,
  });
  expect(f.signer.close).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  f.engine.stop();
});

it("skips a definitively declined reservation without inventing a funding shortfall", async () => {
  const f = fixture();
  await db
    .prepare(
      `CREATE TRIGGER decline_hold BEFORE INSERT ON pulse_live_orders
     WHEN NEW.t=${first} BEGIN SELECT RAISE(IGNORE); END`,
    )
    .run();
  await f.start({ total: 526 });
  await advance(70);
  expect(f.sent).not.toHaveBeenCalled();
  expect(await orders()).toHaveLength(0);
  expect(await f.status()).toMatchObject({
    phase: "running",
    spent: 0,
    message: expect.stringContaining("未获预留"),
  });
  await advance(255);
  expect(await orders()).toMatchObject([
    { t: first + 300, status: "matched", step: 1 },
  ]);
  expect(f.sent).toHaveBeenCalledOnce();
  expect(await f.status()).toMatchObject({ phase: "stopped", spent: 526 });
});

function runtimeFixture(allowSigner = true) {
  let data: Record<string, unknown> | null = null;
  return {
    allowSigner,
    load: () => structuredClone(data),
    save: vi.fn((record: object | null) => {
      data = structuredClone(record) as Record<string, unknown> | null;
    }),
    notify: vi.fn(),
  };
}
// WebCrypto's digest runs on the native thread pool, outside fake timers.
async function flushRecovery() {
  for (let i = 0; i < 3; i++) await walletTag(wallet);
  await advance(0);
}
async function restartable(runtime = runtimeFixture()) {
  const f = fixture("CA", runtime);
  await f.start();
  f.engine.shutdown();
  return runtime;
}
// Browser authorization in CH, with a separately verified VPS egress in NZ.
// The persisted execution identity must follow the server across restarts.
it("uses the VPS country across a cross-country start, recovery and automated submission", async () => {
  const store = runtimeFixture();
  const initial = fixture("CH", store);
  initial.io.country.mockResolvedValue("NZ");
  await initial.start();
  expect((await initial.status()).executionCountry).toBe("NZ");
  expect(store.load()?.country).toBe("NZ");
  initial.engine.shutdown();

  const restored = fixture("CH", store);
  await advance(1);
  expect(await restored.status()).toMatchObject({
    phase: "running",
    waiting: "permission",
    executionCountry: "NZ",
  });
  expect(restored.io.makeSigner).not.toHaveBeenCalled();
  restored.io.country.mockResolvedValue("NZ");
  await advance(2);
  await flushRecovery();
  expect((await restored.status()).waiting).toBeUndefined();
  await advance(15);
  expect(restored.sent).toHaveBeenCalledOnce();
  expect(await orders()).toMatchObject([{ t: first, status: "matched" }]);
  expect(store.load()).toMatchObject({
    country: "NZ",
    spent: 526,
    lastOrder: first,
  });
  restored.engine.stop();
  expect(await restored.status()).not.toHaveProperty("executionCountry");
});

it("renews from another browser country only for the original wallet and VPS egress", async () => {
  const store = runtimeFixture(false);
  const initial = fixture("CH", store);
  initial.io.country.mockResolvedValue("NZ");
  const command = await initial.start();
  initial.engine.shutdown();
  const restored = fixture("CA", store);
  const renew = { ...preparation, renew: true } as const;
  expect(await restored.status()).toMatchObject({
    waiting: "authorization",
    executionCountry: "NZ",
  });
  // A matching browser country cannot stand in for the original VPS country.
  expect((await restored.handle(renew)).status).toBe(409);
  restored.io.country.mockResolvedValue("NZ");
  expect((await restored.handle({ ...renew, owner: address })).status).toBe(
    409,
  );
  expect(restored.io.makeSigner).not.toHaveBeenCalled();
  const ticket = await restored.handle(renew);
  expect(ticket.status).toBe(200);
  expect(
    (await restored.handle({ ...command, ...(await ticket.json()) })).status,
  ).toBe(200);
  expect(store.load()?.country).toBe("NZ");
  expect(store.load()?.sessionKey).toBeUndefined();
  await advance(15);
  expect(restored.sent).toHaveBeenCalledOnce();
  restored.engine.stop();
});

it("never lets an eligible browser authorize a denied, invalid, or changed VPS network", async () => {
  const store = runtimeFixture();
  const f = fixture("CH", store);
  const input = { ...preparation, country: "CH" };
  f.io.country.mockRejectedValueOnce(new RegionError("地区权限受限"));
  expect((await f.handle(input)).status).toBe(409);
  f.io.country.mockResolvedValueOnce("ZZ");
  expect((await f.handle(input)).status).toBe(409);
  expect(f.io.makeSigner).not.toHaveBeenCalled();
  f.io.country.mockResolvedValueOnce("NZ");
  const command = await f.prepare();
  expect(await f.status()).toMatchObject({
    phase: "prepared",
    executionCountry: "NZ",
  });
  // The VPS changed to the browser's country between prepare and start.
  expect((await f.handle(command)).status).toBe(409);
  expect(f.signer.connect).not.toHaveBeenCalled();
  expect(store.load()).toBeNull();
  f.engine.stop();
});

it.each(["changed VPS country", "platform denial", "close only"])(
  "keeps a cross-country VPS task armed without trading on %s",
  async (why) => {
    const store = runtimeFixture();
    const f = fixture("CH", store);
    f.io.country.mockResolvedValue("NZ");
    await f.start();
    if (why === "changed VPS country") f.io.country.mockResolvedValue("CH");
    else if (why === "platform denial")
      f.io.country.mockRejectedValue(new RegionError("地区权限受限"));
    else f.client.closeOnly = true;
    await advance(45);
    expect(f.sent).not.toHaveBeenCalled();
    expect(await orders()).toHaveLength(0);
    expect(await f.status()).toMatchObject({
      phase: "running",
      waiting: "permission",
      executionCountry: "NZ",
    });
    expect(store.load()).toMatchObject({ country: "NZ", spent: 0 });
    f.io.country.mockResolvedValue("NZ");
    f.client.closeOnly = false;
    await advance(275);
    expect(await orders()).toMatchObject([
      { t: first + 300, status: "matched" },
    ]);
    f.engine.stop();
  },
);

it("rechecks the pinned VPS country after reservation and never resends that slot", async () => {
  const store = runtimeFixture();
  const f = fixture("CH", store);
  f.io.country.mockResolvedValue("NZ");
  await f.start();
  f.io.country.mockResolvedValueOnce("NZ").mockResolvedValueOnce("CH");
  await advance(75);
  expect(f.sent).not.toHaveBeenCalled();
  expect(await f.status()).toMatchObject({
    phase: "running",
    waiting: "permission",
    executionCountry: "NZ",
    spent: 526,
  });
  expect(await orders()).toMatchObject([{ t: first, status: "aborted" }]);
  await advance(250);
  expect(f.sent).toHaveBeenCalledOnce();
  expect(await orders()).toMatchObject([
    { t: first, status: "aborted" },
    { t: first + 300, step: 1, status: "matched" },
  ]);
  f.engine.stop();
});

it("records only a confirmed grant, never exposes the session key, and clears it on an explicit stop", async () => {
  const store = runtimeFixture();
  const f = fixture("CA", store);
  const input = await f.prepare();
  expect(store.save).not.toHaveBeenCalled();
  expect((await f.handle(input)).status).toBe(200);
  const record = store.load()!;
  expect(record).toMatchObject({
    version: 1,
    started: begin,
    spent: 0,
    plan: plan(),
    end: validUntil,
    sessionKey: expect.stringMatching(/^0x[0-9a-f]{64}$/),
  });
  expect(JSON.stringify(record)).not.toContain(input.token);
  expect(JSON.stringify(await f.status())).not.toContain(record.sessionKey);
  const receipt = await f.handle({ op: "stop" });
  expect(receipt.status).toBe(200);
  expect(store.load()).toBeNull();
  expect(JSON.stringify(store.notify.mock.calls)).not.toContain(
    record.sessionKey,
  );
  expect(store.notify).toHaveBeenCalledWith("service", "自动执行已停止");
  expect(fixture("CA", store).engine.active).toBe(false);
});
it("restarts with the same grant and cumulative spend, skips the interrupted slot and follows the settled ledger", async () => {
  const store = runtimeFixture();
  const f = fixture("CA", store);
  await f.start({ total: 947 });
  await advance(14);
  expect(f.sent).toHaveBeenCalledOnce();
  const record = store.load()!;
  expect(record).toMatchObject({ spent: 526, lastOrder: first });
  f.engine.shutdown();
  expect(f.signer.close).toHaveBeenCalledOnce();
  expect(store.load()).toEqual(record);
  const after = fixture("CA", store);
  expect(after.engine.active).toBe(true);
  await advance(3);
  await flushRecovery();
  expect(after.io.makeSigner).toHaveBeenCalledWith(
    owner,
    wallet,
    record.sessionKey,
  );
  expect(await after.status()).toMatchObject({
    phase: "running",
    first: first + 300,
    spent: 526,
    started: begin,
  });
  expect(after.sent).not.toHaveBeenCalled();
  expect(await orders()).toHaveLength(1);
  official.mockResolvedValue(
    new Map([[first, { side: -1, start: null, end: null }]]),
  );
  await advance(310);
  expect(await orders()).toMatchObject([
    { t: first, status: "matched", step: 1, cost: 526 },
    { t: first + 300, status: "matched", step: 2, cost: 421 },
  ]);
  expect(await after.status()).toMatchObject({ phase: "stopped", spent: 947 });
  expect(store.load()).toBeNull();
  expect(store.notify).toHaveBeenCalledWith("trade", "上笔未命中，已更新档位");
  expect(store.notify).toHaveBeenCalledWith(
    "alert",
    "可用资金或额度不足，任务已停止",
  );
  for (const secret of [record.sessionKey, wallet, address, owner]) {
    expect(JSON.stringify(store.notify.mock.calls)).not.toContain(secret);
  }
});
it.each([true, false])(
  "a restart in plan-only mode never reconnects or retains a signer, even if previously enabled (%s)",
  async (initial) => {
    const store = await restartable(runtimeFixture(initial));
    expect(!!store.load()?.sessionKey).toBe(initial);
    store.allowSigner = false;
    const f = fixture("CA", store);
    await advance(400);
    expect(await f.status()).toMatchObject({
      phase: "running",
      waiting: "authorization",
      started: begin,
      plan: plan(),
    });
    expect(store.load()?.sessionKey).toBeUndefined();
    expect(f.io.country).not.toHaveBeenCalled();
    expect(f.io.makeSigner).not.toHaveBeenCalled();
    expect(
      (await f.handle({ ...preparation, renew: true, wallet: owner })).status,
    ).toBe(409);
    const response = await f.handle({ ...preparation, renew: true });
    expect(response.status).toBe(200);
    f.engine.stop();
    expect(store.load()).toBeNull();
  },
);
it("retries network outages and wrong regions during recovery without replay and without leaking upstream errors", async () => {
  const store = await restartable();
  const f = fixture("CA", store);
  f.io.country
    .mockRejectedValueOnce(Error("external secret"))
    .mockResolvedValueOnce("JP");
  f.signer.connect.mockRejectedValueOnce(Error("external secret"));
  await advance(1);
  expect(await f.status()).toMatchObject({
    phase: "running",
    waiting: "network",
  });
  expect((await f.handle({ ...preparation, renew: true })).status).toBe(409);
  await advance(2);
  expect(await f.status()).toMatchObject({
    phase: "running",
    waiting: "permission",
  });
  expect(f.io.makeSigner).not.toHaveBeenCalled();
  await advance(6);
  await flushRecovery();
  expect(await f.status()).toMatchObject({
    phase: "running",
    waiting: "network",
  });
  await advance(20);
  await flushRecovery();
  expect(await f.status()).toMatchObject({
    phase: "running",
    first: first + 300,
  });
  expect((await f.status()).waiting).toBeUndefined();
  expect(f.sent).not.toHaveBeenCalled();
  expect(store.notify).toHaveBeenCalledWith("service", "后台已恢复原任务");
  expect(JSON.stringify(store.notify.mock.calls)).not.toContain(
    "external secret",
  );
  await advance(300);
  expect(f.sent).toHaveBeenCalledOnce();
  f.engine.stop();
});
it.each(["expired", "revoked", "address mismatch", "owner mismatch"])(
  "recovery of a %s grant requires explicit reauthorization",
  async (why) => {
    const store = await restartable();
    if (why === "expired") vi.setSystemTime(validUntil * 1000);
    const f = fixture("CA", store);
    if (why === "revoked")
      f.signer.connect.mockRejectedValueOnce(new InvalidSession("external"));
    if (why === "address mismatch") f.signer.address = owner as typeof address;
    if (why === "owner mismatch") f.client.owner = wallet;
    await advance(100);
    await flushRecovery();
    expect(await f.status()).toMatchObject({
      phase: "running",
      waiting: "authorization",
      plan: plan(),
    });
    expect(f.sent).not.toHaveBeenCalled();
    expect(store.load()?.sessionKey).toBeUndefined();
    if (why === "expired") expect(f.io.makeSigner).not.toHaveBeenCalled();
    if (why === "address mismatch")
      expect(f.signer.connect).not.toHaveBeenCalled();
    f.engine.stop();
  },
);
it("does not resume when stopped while the first recovery check is awaiting its response", async () => {
  const store = await restartable();
  const f = fixture("CA", store);
  const gate = Promise.withResolvers<string>();
  f.io.country.mockReturnValueOnce(gate.promise);
  await advance(1);
  expect(f.io.country).toHaveBeenCalledOnce();
  f.engine.stop();
  gate.resolve("CA");
  await advance(460);
  expect(store.load()).toBeNull();
  expect(f.io.makeSigner).not.toHaveBeenCalled();
  expect(f.sent).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
it("never dispatches before the cumulative charge is durable and survives notification failures", async () => {
  const store = runtimeFixture();
  store.notify.mockImplementation(() => {
    throw Error("delivery failed");
  });
  const f = fixture("CA", store);
  await f.start({ total: 526 });
  store.save.mockImplementationOnce(() => {
    throw Error("storage secret");
  });
  await advance(70);
  expect(f.buy).not.toHaveBeenCalled();
  expect(await orders()).toEqual([]);
  expect((await f.status()).message).not.toContain("storage secret");
  expect(store.load()?.spent).toBe(0);
  await advance(260);
  expect(f.sent).toHaveBeenCalledOnce();
  expect(await f.status()).toMatchObject({ phase: "stopped", spent: 526 });
  expect(store.load()).toBeNull();
});
it("holds the charge across a hard crash during a reservation and skips the old slot", async () => {
  const store = runtimeFixture();
  const f = fixture("CA", store);
  const pending = Promise.withResolvers<{
    status: "matched";
    orderId: string;
  }>();
  f.sent.mockReturnValueOnce(pending.promise);
  await f.start({ total: 947 });
  await advance(20);
  expect(f.sent).toHaveBeenCalledOnce();
  expect(store.load()).toMatchObject({ spent: 526, lastOrder: first });
  expect(await orders()).toMatchObject([{ t: first, status: "reserved" }]);
  f.engine.shutdown();
  const next = fixture("CA", store);
  await advance(100);
  expect(next.sent).not.toHaveBeenCalled();
  expect(await next.status()).toMatchObject({ spent: 526, phase: "running" });
  pending.resolve({ status: "matched", orderId: "old" });
  await advance(5);
  expect(store.load()?.spent).toBe(526);
  next.engine.stop();
});
it("retries a failed deletion and reports an unconfirmed stop until storage is writable", async () => {
  const store = runtimeFixture();
  const f = fixture("CA", store);
  await f.start();
  store.save.mockImplementationOnce(() => {
    throw Error("read-only");
  });
  expect((await f.handle({ op: "stop" })).status).toBe(409);
  expect((await f.handle(preparation)).status).toBe(409);
  await advance(6);
  expect(store.load()).toBeNull();
  expect(f.sent).not.toHaveBeenCalled();
});
it.each([
  { version: 0 },
  { spent: -10 },
  { country: "ZZ" },
  { owner: wallet },
  { sessionKey: "private" },
  { plan: { ...plan(), source: "bad" } },
])("refuses a malformed recovery record %j", async (patch) => {
  const store = await restartable();
  store.save({ ...store.load(), ...patch });
  expect(() => fixture("CA", store)).toThrow("任务恢复记录无效");
});

it.each(["wallet", "country"] as const)(
  "retries only transient %s preflight reads before a reservation",
  async (stage) => {
    const runtime = runtimeFixture();
    const f = fixture("CA", runtime);
    await f.start();
    const read = stage === "wallet" ? f.client.refresh : f.io.country;
    read.mockRejectedValueOnce(new NetworkPause("private response"));
    await advance(11);
    const waiting = await f.status();
    expect(waiting).toMatchObject({
      waiting: "network",
      spent: 0,
      openings: [{ t: first, status: "checking", checks: 1 }],
    });
    expect(waiting.nextCheck).toBeLessThanOrEqual(first + 5);
    expect(JSON.stringify(waiting)).not.toContain("private response");
    expect(runtime.notify).toHaveBeenCalledWith(
      "alert",
      stage === "wallet"
        ? "账户核验暂不可用，等待恢复"
        : "地区查询暂不可用，等待恢复",
    );
    expect(await orders()).toHaveLength(0);
    await advance(60);
    expect(f.sent).toHaveBeenCalledOnce();
    expect(await orders()).toMatchObject([{ t: first, status: "matched" }]);
    expect((await f.status()).openings).toMatchObject([
      { checks: 2, status: "attempted" },
    ]);
    expect((await f.status()).waiting).toBeUndefined();
    f.engine.stop();
  },
);

function coinbaseDown() {
  const round = signal().round;
  round.picks.normal = { side: -1, prior: 0, need: 0 };
  return { venue: "coinbase" as const, round };
}

it("keeps the original Coinbase enhanced 60 cent cap through a brief change at recheck", async () => {
  const f = fixture();
  f.io.signal.mockResolvedValue(coinbaseDown());
  const higher = quote(first + 2);
  higher.down.asks[0].price = 0.61;
  f.io.book
    .mockResolvedValueOnce(quote(first + 2))
    .mockResolvedValueOnce(higher);
  await f.start({ source: "coinbase", mode: "normal", limit: 6000 });
  await advance(11);
  const state = await f.status();
  expect(state.openings).toMatchObject([
    {
      t: first,
      status: "checking",
      mode: "normal",
      venue: "coinbase",
      side: -1,
      reason: expect.stringMatching(/61¢.*60¢/),
    },
  ]);
  expect(state.waiting).toBeUndefined();
  expect(await orders()).toHaveLength(0);
  await advance(60);
  expect(f.sent).toHaveBeenCalledOnce();
  expect(f.buy.mock.calls[0][0]).toMatchObject({
    assetId: "222",
    maxPrice: 0.6,
  });
  expect(await orders()).toMatchObject([
    { t: first, step: 1, status: "matched", side: -1 },
  ]);
  f.engine.stop();
});

it("persists an opening skip across restart, separately from the grant and ledger", async () => {
  let rows: unknown;
  const store = {
    ...runtimeFixture(),
    history: {
      load: () => rows,
      save: vi.fn((data: unknown) => {
        rows = structuredClone(data);
      }),
    },
  };
  const f = fixture("CA", store);
  f.io.signal.mockResolvedValue(coinbaseDown());
  f.io.book.mockImplementation(async (now) => {
    const book = quote(now);
    book.down.asks[0].price = 0.61;
    return book;
  });
  await f.start({ source: "coinbase", mode: "normal", limit: 6000 });
  await advance(75);
  f.engine.stop();
  expect(store.history.save).toHaveBeenCalledOnce();
  expect(f.buy).not.toHaveBeenCalled();
  expect(await orders()).toHaveLength(0);
  expect(store.load()).toBeNull();
  const restart = fixture("CA", store);
  const state = await restart.status();
  expect(state.openings).toMatchObject([
    {
      t: first,
      status: "skipped",
      side: -1,
      reason: expect.stringMatching(/61¢.*60¢/),
    },
  ]);
  expect(state.openings![0].at).toBeLessThan(first + 55);
  expect(JSON.stringify(rows)).not.toMatch(
    /0x|stakes|address|token|wallet|owner|orderId|session/i,
  );
  expect(state.phase).toBe("idle");
});

it("clears a real feed outage on abstention, with no unrelated order or late alert", async () => {
  const store = runtimeFixture();
  const f = fixture("CA", store);
  f.io.signal
    .mockRejectedValueOnce(Error("sensitive request"))
    .mockImplementation(async (_db, _s, _m, _n, report) => {
      report?.("abstain", "gate");
      return null;
    });
  await f.start();
  await advance(11);
  expect((await f.status()).waiting).toBe("network");
  await advance(65);
  const state = await f.status();
  expect(state.waiting).toBeUndefined();
  expect(state.openings).toMatchObject([
    {
      status: "skipped",
      checks: 2,
      reason: expect.stringContaining("策略观望"),
    },
  ]);
  expect(JSON.stringify(state)).not.toContain("sensitive");
  expect(store.notify).toHaveBeenCalledWith("service", "交易核验已恢复");
  expect(f.io.book).not.toHaveBeenCalled();
  expect(f.sent).not.toHaveBeenCalled();
  f.engine.stop();
});

it("probes only the failed public read after cutoff and never buys during recovery", async () => {
  const store = runtimeFixture();
  const f = fixture("CA", store);
  f.io.book.mockImplementation(async (now) => {
    if (now < first + 60) throw new MarketError("盘口已过期", true);
    return quote(now);
  });
  await f.start();
  await advance(68);
  const state = await f.status();
  expect(state.openings).toMatchObject([
    { t: first, status: "skipped", reason: "盘口已过期" },
  ]);
  expect(state.waiting).toBe("network");
  const count = f.io.signal.mock.calls.length;
  const checked = f.client.refresh.mock.calls.length;
  await advance(65);
  expect(f.io.signal).toHaveBeenCalledTimes(count);
  expect(f.client.refresh).toHaveBeenCalledTimes(checked);
  expect((await f.status()).waiting).toBeUndefined();
  expect(store.notify).toHaveBeenCalledWith("service", "交易核验已恢复");
  expect(f.sent).not.toHaveBeenCalled();
  expect(await orders()).toHaveLength(0);
  f.engine.stop();
});

it("after two hours of outages checks the next opening at +2 and settles exactly once", async () => {
  const f = fixture();
  const target = first + 24 * 300;
  f.io.signal.mockImplementation(async (_db, _src, _mode, at) => {
    if (at < target) throw Error("offline");
    return signal(slot(at));
  });
  await f.start();
  await advance(target - begin + 1);
  expect(f.sent).not.toHaveBeenCalled();
  const attempts = f.io.signal.mock.calls.map((call) => call[3]);
  for (let t = first; t < target; t += 300) {
    const reads = attempts.filter((at) => slot(at) === t);
    expect(reads[0]).toBe(t + 2);
    expect(reads.length).toBeGreaterThanOrEqual(10);
    expect(reads.at(-1)!).toBeLessThan(t + 55);
  }
  await advance(3);
  expect(f.sent).toHaveBeenCalledOnce();
  expect(await orders()).toMatchObject([{ t: target, status: "matched" }]);
  expect((await f.status()).waiting).toBeUndefined();
  f.engine.stop();
});

it.each(["country", "wallet"] as const)(
  "does not retry a %s rate limit even during a simultaneous quote outage",
  async (stage) => {
    const f = fixture();
    await f.start();
    f.io.book
      .mockResolvedValueOnce(quote(first + 2))
      .mockRejectedValueOnce(new MarketError("报价延迟", true));
    if (stage === "country")
      f.io.country.mockRejectedValueOnce(new NetworkPause("sensitive", true));
    else f.client.refresh.mockRejectedValueOnce(new WalletRateLimit());
    await advance(245);
    expect((await f.status()).openings).toMatchObject([
      {
        t: first,
        checks: 1,
        status: "skipped",
        reason: expect.stringContaining("429"),
      },
    ]);
    expect(f.sent).not.toHaveBeenCalled();
    expect(f.io.book).toHaveBeenCalledTimes(2);
    await advance(80);
    expect(await orders()).toMatchObject([
      { t: first + 300, status: "matched" },
    ]);
    f.engine.stop();
  },
);

it("never places an order after a delayed preflight crossed +55", async () => {
  const f = fixture();
  await f.start();
  f.client.refresh.mockImplementationOnce(async () => {
    await new Promise((resolve) => setTimeout(resolve, 53000));
  });
  await advance(71);
  expect(await orders()).toHaveLength(0);
  expect(f.buy).not.toHaveBeenCalled();
  expect((await f.status()).openings).toMatchObject([
    { status: "skipped", reason: expect.stringContaining("55 秒") },
  ]);
  f.engine.stop();
});

it("reports a stuck read to the VPS watchdog without starting a second trader", async () => {
  const f = fixture();
  const pending = Promise.withResolvers<LiveMarket>();
  f.io.book.mockReturnValueOnce(pending.promise);
  await f.start();
  await advance(185);
  expect(f.engine.healthy).toBe(true);
  await advance(6);
  expect(f.engine.healthy).toBe(false);
  expect(f.io.book).toHaveBeenCalledOnce();
  expect(f.sent).not.toHaveBeenCalled();
  f.engine.stop();
  pending.resolve(quote(first + 3));
  await advance(30);
  expect(f.engine.healthy).toBe(true);
  expect(await orders()).toHaveLength(0);
});

it("an unavailable history does not block trading and long healthy waits do not trip the watchdog", async () => {
  const fail = () => {
    throw Error("bad history");
  };
  const f = fixture("CA", {
    ...runtimeFixture(),
    history: { load: fail, save: fail },
  });
  await f.start();
  await advance(8 * 3600);
  expect(f.engine.healthy).toBe(true);
  expect(f.sent).toHaveBeenCalledOnce();
  const state = await f.status();
  expect(state.openings).toHaveLength(72);
  expect(state.openings![0]).toMatchObject({
    status: "skipped",
    reason: expect.stringContaining("官方结果"),
  });
  expect(state.openings!.at(-1)!.t).toBe(first + 24 * 300);
  expect(state.waiting).toBeUndefined();
  f.engine.stop();
});

it.each(["country", "wallet"] as const)(
  "discards a quote that aged during a slow %s read before reserving",
  async (stage) => {
    const f = fixture();
    await f.start();
    const slow = () =>
      new Promise<void>((resolve) => setTimeout(resolve, 5000));
    if (stage === "country")
      f.io.country.mockImplementationOnce(async () => {
        await slow();
        return "CA";
      });
    else f.client.refresh.mockImplementationOnce(slow);
    await advance(16);
    expect((await f.status()).openings).toMatchObject([
      { status: "checking", reason: expect.stringContaining("盘口已过期") },
    ]);
    expect(await orders()).toHaveLength(0);
    await advance(20);
    expect((await f.status()).openings).toMatchObject([
      { checks: 2, status: "attempted" },
    ]);
    expect(f.sent).toHaveBeenCalledOnce();
    expect(await orders()).toHaveLength(1);
    f.engine.stop();
  },
);
it("does not announce recovery on a rate limit and checks again after the next abstention", async () => {
  const store = runtimeFixture();
  const f = fixture("CA", store);
  await f.start();
  f.client.refresh
    .mockRejectedValueOnce(new NetworkPause())
    .mockRejectedValueOnce(new WalletRateLimit());
  await advance(70);
  expect(store.notify).not.toHaveBeenCalledWith("service", "交易核验已恢复");
  expect((await f.status()).waiting).toBe("network");
  f.io.signal.mockImplementation(async (_db, _src, _m, _n, report) => {
    report?.("abstain", "gate");
    return null;
  });
  await advance(320);
  expect(store.notify).toHaveBeenCalledWith("service", "交易核验已恢复");
  expect((await f.status()).waiting).toBeUndefined();
  expect(await orders()).toHaveLength(0);
  f.engine.stop();
});
it("does not clear a post-reservation region outage with a ledger read", async () => {
  const store = runtimeFixture();
  const f = fixture("CA", store);
  await f.start();
  f.io.country
    .mockResolvedValueOnce("CA")
    .mockRejectedValue(new NetworkPause());
  await advance(100);
  expect(store.notify).toHaveBeenCalledWith(
    "alert",
    "地区查询暂不可用，等待恢复",
  );
  expect(store.notify).not.toHaveBeenCalledWith("service", "交易核验已恢复");
  expect(await orders()).toMatchObject([{ t: first, status: "aborted" }]);
  expect((await f.status()).openings).toMatchObject([
    { status: "attempted", reason: expect.stringContaining("未发送") },
  ]);
  f.io.country.mockResolvedValue("CA");
  await advance(60);
  expect(store.notify).toHaveBeenCalledWith("service", "交易核验已恢复");
  expect(f.buy).toHaveBeenCalledOnce();
  expect(f.sent).not.toHaveBeenCalled();
  f.engine.stop();
});

const hold = { op: "pause", session: address } as const;
const go = (state: LocalState) =>
  ({
    op: "resume",
    session: address,
    pausedAt: state.pausedAt!,
    confirmed: true,
  }) as const;
const reconfigure = (state: LocalState, plan: LocalPlan) =>
  ({ ...go(state), op: "reconfigure", plan }) as const;
function reviewPaused(state: LocalState, matched: boolean) {
  const { t, revision } = state.planHold!.review!;
  return { ...go(state), op: "reviewPaused", t, revision, matched } as const;
}
it("keeps a paused plan awaiting the original account after canceling renewal", async () => {
  const store = runtimeFixture();
  const f = fixture("CA", store);
  await f.start({ total: 1500 });
  const paused = await (await f.handle(hold)).json();
  f.client.refresh.mockRejectedValueOnce(new InvalidSession());
  expect((await f.handle(go(paused))).status).toBe(409);
  const renew = { ...preparation, renew: true } as const;
  expect((await f.handle(renew)).status).toBe(200);
  const cancel = await f.handle({ op: "cancelPreparation", session: address });
  expect(await cancel.json()).toMatchObject({
    phase: "running",
    waiting: "authorization",
    paused: true,
    pausedAt: paused.pausedAt,
    plan: paused.plan,
    started: begin,
  });
  expect(store.load()).toMatchObject({
    plan: paused.plan,
    pausedAt: paused.pausedAt,
  });
  expect(store.load()?.pausedKey).toBeUndefined();
  expect((await f.handle({ ...renew, wallet: address })).status).toBe(409);
  expect((await f.handle(renew)).status).toBe(200);
  f.engine.stop();
});
it("rejects reconfiguration on a desktop controller", async () => {
  const f = fixture();
  await f.start();
  const paused = await (await f.handle(hold)).json();
  expect(paused.supportsReconfigure).toBeUndefined();
  expect((await f.handle(reconfigure(paused, plan()))).status).toBe(409);
  expect((await f.status()).paused).toBe(true);
  f.engine.stop();
});
it("retains a paused grant across reboot, preserves the step and never catches up", async () => {
  const store = runtimeFixture();
  const f = fixture("CA", store);
  await f.start();
  await advance(14);
  expect((await f.handle({ ...hold, session: owner })).status).toBe(409);
  const paused = await (await f.handle(hold)).json();
  expect(paused).toMatchObject({
    paused: true,
    spent: 526,
    balance: 500,
    pausedAt: first + 6,
  });
  const key = store.load()!.pausedKey;
  expect(key).toMatch(/^0x[0-9a-f]{64}$/i);
  expect(store.load()!.sessionKey).toBeUndefined();
  expect(JSON.stringify(paused)).not.toContain(key);
  f.engine.shutdown();
  official.mockResolvedValue(
    new Map([[first, { side: -1, start: null, end: null }]]),
  );
  const g = fixture("CA", store);
  await advance(1);
  await flushRecovery();
  g.client.balance = 111;
  await advance(660);
  const saved = await g.status();
  expect(saved).toMatchObject({
    paused: true,
    step: 2,
    balance: 111,
    spent: 526,
    pausedAt: paused.pausedAt,
  });
  expect(g.io.signal).not.toHaveBeenCalled();
  expect(g.sent).not.toHaveBeenCalled();
  expect(
    (await g.handle({ ...go(saved), confirmed: false } as any)).status,
  ).toBe(409);
  expect((await g.handle({ ...go(saved), pausedAt: 1 })).status).toBe(409);
  g.io.country.mockResolvedValueOnce("CH");
  expect((await g.handle(go(saved))).status).toBe(409);
  expect((await g.status()).paused).toBe(true);
  g.client.balance = 0;
  expect((await g.handle(go(saved))).status).toBe(409);
  g.client.balance = 500;
  expect((await g.handle(go(saved))).status).toBe(200);
  expect(store.load()?.sessionKey).toBe(key);
  expect(store.load()?.pausedKey).toBeUndefined();
  await advance(240);
  expect(g.sent).toHaveBeenCalledOnce();
  expect(await orders()).toMatchObject([
    { t: first, step: 1 },
    { t: first + 900, step: 2 },
  ]);
  expect((await g.status()).spent).toBe(947);
  g.engine.stop();
  expect(store.load()).toBeNull();
});

it("stops a read before reserve and rejects a previous resume after a second pause", async () => {
  const f = fixture();
  await f.start();
  const wait = Promise.withResolvers<LiveMarket>();
  f.io.book.mockReturnValueOnce(wait.promise);
  await advance(11);
  await f.handle(hold);
  const paused = await f.status();
  expect(paused.paused).toBe(true);
  expect((await f.handle(go(paused))).status).toBe(409);
  wait.resolve(quote(first + 3));
  await advance(1);
  expect((await f.handle(go(paused))).status).toBe(200);
  await f.handle(hold);
  expect((await f.handle(go(paused))).status).toBe(409);
  await advance(605);
  expect(f.sent).not.toHaveBeenCalled();
  expect(await orders()).toHaveLength(0);
  f.engine.stop();
});
it("never sends after pausing a reserved order, leaving a durable single claim", async () => {
  const store = runtimeFixture();
  const f = fixture("CA", store);
  const wait = Promise.withResolvers<void>();
  f.buy.mockImplementationOnce(async (_req, guard) => {
    await wait.promise;
    await guard();
    return f.sent();
  });
  await f.start();
  await advance(11);
  expect(await orders()).toMatchObject([{ t: first, status: "reserved" }]);
  await f.handle(hold);
  wait.resolve();
  await advance(120);
  expect(await f.status()).toMatchObject({ paused: true, spent: 526 });
  expect(store.load()?.pausedAt).toBeTruthy();
  expect(f.sent).not.toHaveBeenCalled();
  expect(await orders()).toMatchObject([{ t: first, status: "aborted" }]);
  f.engine.stop();
});
it("a stop while resume is checking cannot write back the paused credential", async () => {
  const store = runtimeFixture(),
    f = fixture("CA", store);
  await f.start();
  await f.handle(hold);
  const wait = Promise.withResolvers<string>();
  f.io.country.mockReturnValueOnce(wait.promise);
  const request = f.handle(go(await f.status()));
  f.engine.stop();
  wait.resolve("CA");
  expect((await request).status).toBe(409);
  await advance(360);
  expect(f.sent).not.toHaveBeenCalled();
  expect(store.load()).toBeNull();
});
it("invalidates a run if persisting the pause fails", async () => {
  const store = runtimeFixture(),
    f = fixture("CA", store);
  await f.start();
  store.save.mockImplementationOnce(() => {
    throw Error("disk");
  });
  expect((await f.handle(hold)).status).toBe(409);
  expect(store.load()).toBeNull();
  await advance(610);
  expect(f.sent).not.toHaveBeenCalled();
  expect((await f.status()).phase).toBe("stopped");
});
it("warms the next slot at -60 without reusing a balance or submitting before +2", async () => {
  const store = { ...runtimeFixture(), prewarm: true };
  const warm = vi.fn(async (_t: number) => {}),
    prime = vi.fn(async () => {});
  const book = vi.fn(async (now: number) => quote(now));
  let wake: (t: number, up?: number, down?: number) => void = () => {};
  const close = vi.fn();
  const f = fixture("CA", store, {
    prime,
    stream: (callback) => {
      wake = callback!;
      return {
        warm,
        book,
        status: () => ({
          connected: true,
          fresh: true,
          t: first,
          at: first + 2,
        }),
        close,
      };
    },
  });
  await f.start();
  await f.handle(hold);
  await advance(9);
  expect((await f.handle(go(await f.status()))).status).toBe(200);
  await advance(238);
  expect(prime).not.toHaveBeenCalled();
  await advance(2);
  expect(prime).toHaveBeenCalledExactlyOnceWith(db, "gate", first + 300);
  expect(warm).toHaveBeenCalledWith(first + 300);
  expect((await f.status()).warmAt).toBe(first + 240);
  expect(f.io.signal).not.toHaveBeenCalled();
  expect(book).not.toHaveBeenCalled();
  const count = f.client.refresh.mock.calls.length;
  const high = quote(first + 302);
  high.up.asks[0].price = 0.65;
  book.mockResolvedValueOnce(high);
  await advance(61.2);
  expect(book).toHaveBeenCalledOnce();
  expect(f.sent).not.toHaveBeenCalled();
  wake(first + 300, 0.5, 0.5);
  // The next price leaves the band before the queued check becomes due.
  await advance(0.1);
  expect(book).toHaveBeenCalledOnce();
  wake(first, 0.49, 0.5);
  wake(first + 300, 0.51, 0.45);
  await advance(0.7);
  expect(book).toHaveBeenCalledOnce();
  wake(first + 300, 0.49, 0.51);
  await advance(0.3);
  expect(f.sent).toHaveBeenCalledOnce();
  expect(f.client.refresh.mock.calls.length).toBeGreaterThan(count);
  expect(book.mock.calls.length).toBeGreaterThan(3);
  expect(await orders()).toMatchObject([{ status: "matched", t: first + 300 }]);
  f.engine.stop();
  expect(close).toHaveBeenCalledOnce();
});
it("checks an ambiguous receipt after 5/15/30/60 seconds, also while paused, without replay", async () => {
  const store = runtimeFixture();
  const at: number[] = [];
  const reconcile = vi.fn(async () => {
    at.push(Date.now());
    return "pending" as const;
  });
  const f = fixture("CA", store, { reconcile });
  f.sent.mockResolvedValue({ status: "submitted", orderId: "pending-order" });
  await f.start();
  await advance(12);
  await f.handle(hold);
  await advance(65);
  expect(at.map((t) => t - at[0])).toEqual([0, 10000, 25000, 55000]);
  expect(at[0]).toBe(first * 1000 + 7100);
  expect(reconcile.mock.calls[0].at(-1)).toBe("pending-order");
  expect(f.sent).toHaveBeenCalledOnce();
  expect((await f.status()).reconciliation).toContain("证据不足");
  expect(store.notify).toHaveBeenCalledWith(
    "alert",
    "订单仍需人工核对，请检查成交与档位",
  );
  f.engine.stop();
});
it("recovers outstanding read-only reconciliation after restart and stops on a definite result", async () => {
  const store = runtimeFixture();
  const f = fixture("CA", store);
  f.sent.mockResolvedValue({ status: "submitted", orderId: "pending-order" });
  await f.start();
  await advance(11);
  f.engine.shutdown();
  const reconcile = vi.fn(async () => "matched" as const);
  const g = fixture("CA", store, { reconcile });
  await advance(1);
  await flushRecovery();
  await advance(80);
  expect(reconcile).toHaveBeenCalledOnce();
  expect((await g.status()).reconciliation).toContain("已核实成交");
  expect(g.sent).not.toHaveBeenCalled();
  g.engine.stop();
});
it.each(["outage", "limit", "abstain", "recovered"] as const)(
  "reports only technical opening misses, once: %s",
  async (kind) => {
    const store = runtimeFixture(),
      f = fixture("CA", store);
    if (kind === "abstain") f.io.signal.mockResolvedValue(null);
    else if (kind === "limit")
      f.io.book.mockImplementation(async (now) => {
        const b = quote(now);
        b.up.asks = [];
        return b;
      });
    else if (kind === "recovered")
      f.io.book.mockRejectedValueOnce(new MarketError("连接失败", true));
    else f.io.book.mockRejectedValue(new MarketError("连接失败", true));
    await f.start();
    await advance(210);
    expect(
      store.notify.mock.calls.filter(
        ([, text]) => text === "本场有信号，技术核验未通过，请查看开局诊断",
      ),
    ).toHaveLength(kind === "outage" ? 1 : 0);
    f.engine.stop();
  },
);

it("cancelled reconciliation is not displayed as busy after a stop or cap", async () => {
  const f = fixture();
  f.sent.mockResolvedValue({ status: "submitted", orderId: "pending-order" });
  await f.start({ total: 526 });
  await advance(30);
  expect(await f.status()).toMatchObject({
    phase: "stopped",
    reconciliation: expect.stringContaining("自动对账已停止"),
  });
  expect(f.sent).toHaveBeenCalledOnce();
});
it("releases a revoked signer during pause while keeping the pause durable", async () => {
  const store = runtimeFixture();
  const f = fixture("CA", store);
  await f.start();
  await f.handle(hold);
  f.client.refresh.mockRejectedValueOnce(new InvalidSession());
  await advance(70);
  expect(await f.status()).toMatchObject({
    paused: true,
    waiting: "authorization",
  });
  expect(store.load()!.pausedKey).toBeUndefined();
  expect(store.load()!.sessionKey).toBeUndefined();
  expect(store.load()!.pausedAt).toBeTruthy();
  f.engine.stop();
});
it("can start shortly before the opening and proceeds over HTTP even if the stream is unavailable", async () => {
  const warm = vi.fn(async () => {
    throw Error("offline");
  });
  const book = vi.fn(async (now: number) => quote(now));
  const prime = vi.fn(async () => {
    throw Error("offline");
  });
  const f = fixture(
    "CA",
    { ...runtimeFixture(), prewarm: true },
    {
      prime,
      stream: () => ({
        warm,
        book,
        status: () => ({ connected: false, fresh: false }),
        close() {},
      }),
    },
  );
  await f.start();
  await advance(1);
  expect(warm).toHaveBeenCalledWith(first);
  expect(book).not.toHaveBeenCalled();
  await advance(12);
  expect(f.io.signal.mock.calls[0][3]).toEqual(first + 2);
  expect(f.sent).toHaveBeenCalledOnce();
  expect(book).toHaveBeenCalled();
  f.engine.stop();
});

// All times below are seconds from the same frozen five-minute opening.
// A valid quote on the opposite side must never make this direction eligible.
const extended = () => ({ limit: 6000, late: { min: 5000, until: 180 } });
function ask(now: number, price: number) {
  const book = quote(now);
  book.up.asks[0].price = price;
  return book;
}
it.each([
  [54, 0.49, true],
  [55, 0.49, false],
  [55, 0.5, true],
  [120, 0.6, true],
  [120, 0.61, false],
  [179, 0.55, true],
  [180, 0.55, false],
] as const)(
  "checks an in-flight book at +%i with ask %f, eligible = %s",
  async (elapsed, price, accepted) => {
    const f = fixture();
    const pending = Promise.withResolvers<LiveMarket>();
    f.io.book.mockImplementation(async (now) =>
      now < first + elapsed - 5 ? ask(now, 0.61) : pending.promise,
    );
    await f.start(extended());
    await advance(first - begin + elapsed);
    expect((await f.status()).pending).toBe(true);
    f.io.book.mockImplementation(async (now) => ask(now, price));
    pending.resolve(ask(first + elapsed, price));
    await advance(0.2);
    expect(f.sent).toHaveBeenCalledTimes(Number(accepted));
    expect(await orders()).toHaveLength(Number(accepted));
    if (accepted) {
      const receipt = await db
        .prepare("SELECT claimed FROM pulse_live_orders WHERE t=?")
        .bind(first)
        .first<{ claimed: number }>();
      expect(receipt?.claimed).toBe(first + elapsed);
      expect(f.buy.mock.calls[0][0]).toMatchObject({
        amount: 5,
        maxPrice: 0.6,
        assetId: "111",
      });
    }
    f.engine.stop();
  },
);

it("waits through two minute boundaries for the chosen side's ask and depth, then claims exactly once", async () => {
  const f = fixture();
  f.io.book.mockImplementation(async (now) => {
    const age = now - first;
    const book = quote(now);
    book.down.asks[0].price = age < 55 ? 0.61 : age < 90 ? 0.49 : 0.56;
    if (age >= 90 && age < 125) book.down.asks[0].size = 1;
    return book;
  });
  await f.start({ ...extended(), mode: "base" });
  await advance(first - begin + 124);
  expect((await f.status()).openings).toMatchObject([
    { t: first, side: -1, status: "checking" },
  ]);
  expect(await orders()).toHaveLength(0);
  expect(f.sent).not.toHaveBeenCalled();
  await advance(120);
  expect(f.sent).toHaveBeenCalledOnce();
  expect(f.buy.mock.calls[0][0]).toMatchObject({
    assetId: "222",
    maxPrice: 0.6,
    amount: 5,
  });
  expect(await orders()).toMatchObject([
    { t: first, side: -1, status: "matched", cost: 526, step: 1 },
  ]);
  f.engine.stop();
});

it.each([
  ["legacy", undefined],
  ["shorter window", { min: 5000, until: 90 }],
  ["narrower price band", { min: 5700, until: 180 }],
] as const)(
  "respects the %s setting even when the standard 50–60 cent extension would buy",
  async (_name, late) => {
    const f = fixture();
    f.io.book.mockImplementation(async (now) =>
      ask(now, now < first + 100 ? 0.61 : 0.56),
    );
    await f.start({ limit: 6000, late });
    await advance(first - begin + 200);
    expect(f.sent).not.toHaveBeenCalled();
    expect(await orders()).toHaveLength(0);
    const last = f.io.signal.mock.calls.at(-1)![3] - first;
    expect(last).toBeLessThan(late?.until ?? 55);
    expect(last).toBeGreaterThan((late?.until ?? 55) - 10);
    f.engine.stop();
  },
);

it("enforces the new floor if an eligible 49¢ read crosses +55 during account verification", async () => {
  const f = fixture();
  const gate = Promise.withResolvers<LiveMarket>();
  f.io.book.mockImplementation(async (now) =>
    now < first + 50 ? ask(now, 0.61) : gate.promise,
  );
  await f.start(extended());
  const account = Promise.withResolvers<void>();
  f.client.refresh.mockReturnValueOnce(account.promise);
  await advance(first - begin + 54);
  f.io.book.mockImplementation(async (now) => ask(now, 0.49));
  gate.resolve(ask(first + 54, 0.49));
  await advance(1);
  expect(f.client.refresh).toHaveBeenCalledTimes(2);
  account.resolve();
  await advance(30);
  expect(await orders()).toHaveLength(0);
  expect(f.sent).not.toHaveBeenCalled();
  f.io.book.mockImplementation(async (now) => ask(now, 0.5));
  await advance(20);
  expect(f.sent).toHaveBeenCalledOnce();
  f.engine.stop();
});

it.each([0.49, 0.61])(
  "aborts a reserved late order if the final guard sees %f and never retries it",
  async (price) => {
    const f = fixture();
    f.io.book.mockImplementation(async (now) =>
      ask(now, now < first + 65 ? 0.61 : 0.56),
    );
    f.buy.mockImplementationOnce(async (_order, guard) => {
      await guard();
      f.io.book.mockImplementationOnce(async (now) => ask(now, price));
      await guard();
      return f.sent();
    });
    await f.start(extended());
    await advance(first - begin + 205);
    expect(f.buy).toHaveBeenCalledOnce();
    expect(f.sent).not.toHaveBeenCalled();
    expect(await orders()).toMatchObject([
      { t: first, status: "aborted", cost: 526 },
    ]);
    expect(await f.status()).toMatchObject({ phase: "running", spent: 526 });
    f.engine.stop();
  },
);

it("blocks final dispatch at +180 even if an in-band quote was already reserved", async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  f.io.book.mockImplementation(async (now) =>
    ask(now, now < first + 160 ? 0.61 : 0.53),
  );
  f.buy.mockImplementationOnce(async (_order, guard) => {
    await gate.promise;
    await guard();
    return f.sent();
  });
  await f.start(extended());
  await advance(first - begin + 180);
  expect(await orders()).toMatchObject([{ t: first, status: "reserved" }]);
  gate.resolve();
  await advance(17);
  expect(f.sent).not.toHaveBeenCalled();
  expect(await orders()).toMatchObject([{ t: first, status: "aborted" }]);
  f.engine.stop();
});

it("cannot substitute a different side when the original live signal reappears as its opposite after +55", async () => {
  const f = fixture();
  f.io.signal.mockImplementation(async (_db, _source, _mode, now) => {
    const s = signal(slot(now));
    if (now >= first + 55) s.round.picks.strict.side = -1;
    return s;
  });
  f.io.book.mockImplementation(async (now) => ask(now, 0.61));
  await f.start(extended());
  await advance(first - begin + 210);
  expect(f.sent).not.toHaveBeenCalled();
  expect(await orders()).toHaveLength(0);
  f.engine.stop();
});

it("preserves the loss sequence and applies the daily cap to late entries across midnight", async () => {
  const f = fixture();
  official.mockImplementation(
    async ([t]) => new Map([[t, { side: -1, start: null, end: null }]]),
  );
  f.io.book.mockImplementation(async (now) =>
    ask(now, now - slot(now) < 80 ? 0.61 : 0.5),
  );
  await f.start({ ...extended(), daily: 825 });
  await advance(first - begin + 800);
  expect(await f.status()).toMatchObject({
    phase: "running",
    step: 3,
    resumeAt: first + 300 + day,
    spent: 947,
    today: 421,
  });
  expect(f.sent).toHaveBeenCalledTimes(2);
  expect(await orders()).toMatchObject([
    { t: first, cost: 526 },
    { t: first + 300, cost: 421 },
  ]);
  f.engine.stop();
});

it("rejects malformed extensions at start and on resume without consuming the ticket or changing the saved plan", async () => {
  const f = fixture();
  const cmd = await f.prepare({ limit: 6000 });
  const invalid = [
    { min: 6001, until: 180 },
    { min: 4900.5, until: 180 },
    { min: -1, until: 180 },
    { min: 5000, until: 55 },
    { min: 5000, until: 181 },
    { min: 5000, until: 150.5 },
  ];
  for (const late of invalid) {
    expect(
      (await f.handle({ ...cmd, plan: { ...cmd.plan, late } })).status,
    ).toBe(409);
  }
  expect(f.signer.connect).not.toHaveBeenCalled();
  expect((await f.handle(cmd)).status).toBe(200);
  await f.handle(hold);
  const resume = go(await f.status());
  for (const late of invalid) {
    expect((await f.handle({ ...resume, late })).status).toBe(409);
  }
  expect((await f.status()).plan?.late).toBeUndefined();
  expect((await f.status()).paused).toBe(true);
  f.engine.stop();
});

it("lets a paused legacy run opt in, retaining the confirmed settings across reboot and an unchanged resume", async () => {
  const store = runtimeFixture();
  const f = fixture("CA", store);
  await f.start({ limit: 6000 });
  await f.handle(hold);
  const resume = go(await f.status());
  const late = extended().late;
  expect((await f.handle({ ...resume, pausedAt: 1, late })).status).toBe(409);
  expect((await f.status()).plan?.late).toBeUndefined();
  expect((await f.handle({ ...resume, late })).status).toBe(200);
  late.min = 100;
  expect((await f.status()).plan).toEqual({ ...plan(), ...extended() });
  expect(store.load()).toMatchObject({ plan: extended() });
  await f.handle(hold);
  f.engine.shutdown();
  const g = fixture("CA", store);
  await advance(1);
  await flushRecovery();
  expect(await g.status()).toMatchObject({ paused: true, plan: extended() });
  expect((await g.handle(go(await g.status()))).status).toBe(200);
  expect((await g.status()).plan).toEqual({ ...plan(), ...extended() });
  await g.handle(hold);
  expect((await g.handle({ ...go(await g.status()), late: null })).status).toBe(
    200,
  );
  expect((await g.status()).plan?.late).toBeUndefined();
  expect(store.load()?.plan).toEqual({ ...plan(), limit: 6000 });
  expect(g.signer.connect).toHaveBeenCalledOnce();
  g.engine.stop();
});

it("uses late in-band stream wakes only to recheck the selected side over HTTP", async () => {
  let wake: (t: number, up?: number, down?: number) => void = () => {};
  let available = false;
  const book = vi.fn(async (now: number) =>
    ask(now, now < first + 55 ? 0.71 : available ? 0.55 : 0.39),
  );
  const f = fixture(
    "CA",
    { ...runtimeFixture(), prewarm: true },
    {
      prime: async () => {},
      stream: (callback) => {
        wake = callback!;
        return {
          warm: async () => {},
          book,
          status: () => ({ connected: true, fresh: true, t: first }),
          close() {},
        };
      },
    },
  );
  await f.start(extended());
  await advance(first - begin + 75);
  // Align with the 2s polling tick. In-range events can wake it earlier.
  await vi.advanceTimersToNextTimerAsync();
  await advance(1.1);
  const reads = book.mock.calls.length;
  wake(first, 0.49, 0.55);
  wake(first, 0.61, 0.55);
  await advance(0.1);
  expect(book).toHaveBeenCalledTimes(reads);
  wake(first, 0.5, 0.49);
  await advance(0.1);
  expect(book).toHaveBeenCalledTimes(reads + 1);
  expect(f.sent).not.toHaveBeenCalled();
  available = true;
  await advance(1.1);
  wake(first, 0.6, 0.4);
  await advance(0.1);
  expect(f.sent).toHaveBeenCalledOnce();
  f.engine.stop();
});

// Simulate power loss immediately after the encrypted precharge or the
// conditional SQLite commit. Recovery must not reach the dispatcher.
async function interruptedHold(
  committed: boolean,
  total = 526,
  allowSigner = true,
) {
  const store = runtimeFixture(allowSigner);
  const f = fixture("CA", store);
  await f.start({ total });
  const save = store.save.getMockImplementation()!;
  if (committed) store.save.mockImplementationOnce(save);
  store.save.mockImplementationOnce((record) => {
    if (!committed) save(record);
    f.engine.shutdown();
    throw Error("power loss");
  });
  await advance(20);
  expect(f.buy).not.toHaveBeenCalled();
  expect(store.load()).toMatchObject({
    spent: 526,
    lastOrder: first,
    pendingReservation: { before: 0, cost: 526, t: first, step: 1 },
  });
  expect(await orders()).toHaveLength(committed ? 1 : 0);
  return store;
}

it("corrects only an orphan precharge before applying the total cap", async () => {
  const store = await interruptedHold(false);
  const f = fixture("CA", store);
  await flushRecovery();
  await flushRecovery();
  expect(store.load()?.pendingReservation).toBeUndefined();
  expect(store.load()?.lastOrder).toBeUndefined();
  expect(await f.status()).toMatchObject({
    phase: "running",
    spent: 0,
    first: first + 300,
    reservationWarning: expect.stringContaining("还原累计额度"),
  });
  expect(store.notify).toHaveBeenCalledWith(
    "alert",
    "预留进度与账本不一致，请核对累计额度",
  );
  await advance(200);
  expect(f.buy).not.toHaveBeenCalled();
  await advance(100);
  expect(f.sent).toHaveBeenCalledOnce();
  expect(await orders()).toMatchObject([{ t: first + 300, cost: 526 }]);
  expect((await f.status()).phase).toBe("stopped");
});

it("keeps a committed hold even if its acknowledgement was never checkpointed", async () => {
  const store = await interruptedHold(true);
  const f = fixture("CA", store);
  await flushRecovery();
  await advance(360);
  expect(await f.status()).toMatchObject({
    phase: "stopped",
    spent: 526,
    lastOrder: first,
  });
  expect((await f.status()).reservationWarning).toBeUndefined();
  expect(store.load()).toBeNull();
  expect(f.io.makeSigner).not.toHaveBeenCalled();
  expect(f.sent).not.toHaveBeenCalled();
  expect(await orders()).toMatchObject([{ t: first, status: "reserved" }]);
});

it("keeps the charge and review warning on a replacement database across reboots", async () => {
  const store = await interruptedHold(false, 947, false);
  await db.prepare("DELETE FROM pulse_state WHERE id=-1701").run();
  const f = fixture("CA", store);
  await flushRecovery();
  expect(await f.status()).toMatchObject({
    waiting: "authorization",
    spent: 526,
    reservationWarning: expect.stringContaining("核对累计额度"),
  });
  expect(store.load()?.reservationReview).toBe("review");
  expect(f.io.makeSigner).not.toHaveBeenCalled();
  f.engine.shutdown();
  const again = fixture("CA", store);
  await flushRecovery();
  expect(await again.status()).toMatchObject({
    spent: 526,
    reservationWarning: expect.stringContaining("核对累计额度"),
  });
  again.engine.stop();
});

it("never refunds a conflicting account's row in the same owner slot", async () => {
  const store = await interruptedHold(true);
  await db
    .prepare("UPDATE pulse_live_orders SET account=? WHERE t=?")
    .bind("e".repeat(64), first)
    .run();
  const f = fixture("CA", store);
  await flushRecovery();
  expect(await f.status()).toMatchObject({
    phase: "stopped",
    spent: 526,
    reservationWarning: expect.stringContaining("核对累计额度"),
  });
  expect(f.io.makeSigner).not.toHaveBeenCalled();
  expect(f.sent).not.toHaveBeenCalled();
});

it("waits for a durable correction before accepting renewal without a saved key", async () => {
  const store = await interruptedHold(false, 526, false);
  store.save.mockImplementationOnce(() => {
    throw Error("unavailable");
  });
  const f = fixture("CA", store);
  await flushRecovery();
  expect(await f.status()).toMatchObject({ spent: 526, waiting: "network" });
  expect(store.load()?.pendingReservation).toBeDefined();
  expect((await f.handle({ ...preparation, renew: true })).status).toBe(409);
  await advance(3);
  await flushRecovery();
  expect(await f.status()).toMatchObject({
    waiting: "authorization",
    spent: 0,
  });
  expect(store.load()?.pendingReservation).toBeUndefined();
  expect(store.load()?.sessionKey).toBeUndefined();
  expect(f.sent).not.toHaveBeenCalled();
  f.engine.stop();
});

it("manual stop cancels the pending read without resurrecting the grant", async () => {
  const store = await interruptedHold(false);
  const f = fixture("CA", store);
  f.engine.stop();
  await flushRecovery();
  await advance(400);
  expect(store.load()).toBeNull();
  expect(f.io.makeSigner).not.toHaveBeenCalled();
  expect(f.sent).not.toHaveBeenCalled();
  expect((await f.status()).phase).toBe("stopped");
});

it("rejects a malformed pending marker before interpreting the budget", async () => {
  const store = await interruptedHold(false);
  const data = store.load()!;
  store.save({
    ...data,
    pendingReservation: { ...(data.pendingReservation as object), cost: 1 },
  });
  expect(() => fixture("CA", store)).toThrow("任务恢复记录无效");
});

it("rolls back only the interrupted second hold across UTC+8 midnight", async () => {
  const store = runtimeFixture();
  const f = fixture("CA", store);
  await f.start({ total: 947 });
  await advance(20);
  expect(f.sent).toHaveBeenCalledOnce();
  official.mockResolvedValue(
    new Map([[first, { side: -1, start: null, end: null }]]),
  );
  const save = store.save.getMockImplementation()!;
  store.save.mockImplementationOnce((record) => {
    save(record);
    f.engine.shutdown();
    throw Error("power loss");
  });
  await advance(300);
  expect(store.load()).toMatchObject({
    spent: 947,
    pendingReservation: { before: 526, previous: first, step: 2, cost: 421 },
  });
  const resumed = fixture("CA", store);
  await flushRecovery();
  await flushRecovery();
  expect(await resumed.status()).toMatchObject({
    spent: 526,
    today: 0,
    lastOrder: first,
    first: first + 600,
  });
  expect(store.load()?.pendingReservation).toBeUndefined();
  await advance(300);
  expect(resumed.sent).toHaveBeenCalledOnce();
  expect(await orders()).toMatchObject([
    { t: first, step: 1 },
    { t: first + 600, step: 2, cost: 421 },
  ]);
  expect(await resumed.status()).toMatchObject({
    phase: "stopped",
    spent: 947,
  });
});

it("preserves a pause while correcting a pending marker without exposing it", async () => {
  const store = await interruptedHold(false);
  const data = store.load()!;
  store.save({
    ...data,
    sessionKey: undefined,
    pausedAt: first + 3,
    pausedKey: data.sessionKey,
  });
  const f = fixture("CA", store);
  await flushRecovery();
  await flushRecovery();
  await advance(350);
  const status = await f.status();
  expect(status).toMatchObject({ paused: true, spent: 0, phase: "running" });
  expect(JSON.stringify(status)).not.toContain("pendingReservation");
  expect(store.load()?.sessionKey).toBeUndefined();
  expect(store.load()?.pausedKey).toBe(data.sessionKey);
  expect(store.load()?.pendingReservation).toBeUndefined();
  expect(f.sent).not.toHaveBeenCalled();
  f.engine.stop();
});

it("never retries a lost reservation reply and preserves a confirmed charge on reboot", async () => {
  const store = runtimeFixture();
  const f = fixture("CA", store);
  await f.start({ total: 947 });
  f.client.refresh.mockImplementationOnce(async () => {
    vi.spyOn(Response.prototype, "json").mockRejectedValueOnce(
      Error("ack lost"),
    );
  });
  try {
    await advance(80);
    expect(f.buy).not.toHaveBeenCalled();
    expect(store.load()?.spent).toBe(526);
    expect(store.load()?.pendingReservation).toBeUndefined();
    f.engine.shutdown();
    const resumed = fixture("CA", store);
    await flushRecovery();
    expect((await resumed.status()).spent).toBe(526);
    await advance(100);
    expect(await orders()).toMatchObject([{ t: first, status: "reserved" }]);
    expect(resumed.sent).not.toHaveBeenCalled();
    resumed.engine.stop();
  } finally {
    vi.restoreAllMocks();
  }
});

it("rolls back a 503 before INSERT only with intact evidence and never retries that slot", async () => {
  const store = runtimeFixture();
  const f = fixture("CA", store);
  await db
    .prepare(
      `CREATE TRIGGER abort_hold BEFORE INSERT ON pulse_live_orders
       WHEN NEW.t=${first} BEGIN SELECT RAISE(ABORT,'simulated'); END`,
    )
    .run();
  await f.start({ total: 526 });
  await advance(80);
  expect(f.sent).not.toHaveBeenCalled();
  expect(store.load()?.spent).toBe(0);
  expect(store.load()?.pendingReservation).toBeUndefined();
  expect((await f.status()).reservationWarning).toContain("还原累计额度");
  await advance(250);
  expect(f.sent).toHaveBeenCalledOnce();
  expect(await orders()).toMatchObject([{ t: first + 300 }]);
});

it("does not consume budget if the entry window closes during the precharge", async () => {
  const store = runtimeFixture();
  const f = fixture("CA", store);
  await f.start({ total: 526 });
  const save = store.save.getMockImplementation()!;
  store.save.mockImplementationOnce((record) => {
    save(record);
    vi.setSystemTime((first + 55) * 1000);
  });
  await advance(80);
  expect(f.sent).not.toHaveBeenCalled();
  expect(await orders()).toEqual([]);
  expect(store.load()?.pendingReservation).toBeUndefined();
  expect(await f.status()).toMatchObject({ phase: "running", spent: 0 });
  f.engine.stop();
});

it.each(["busy", "cooldown"] as const)(
  "coalesces %s price changes into one HTTP recheck before the normal polling interval",
  async (phase) => {
    let wake: (t: number, up?: number, down?: number) => void = () => {};
    const pending = Promise.withResolvers<LiveMarket>();
    const book = vi
      .fn(async (now: number) => ask(now, 0.53))
      .mockReturnValueOnce(pending.promise);
    const f = fixture(
      "CA",
      { ...runtimeFixture(), prewarm: true },
      {
        prime: async () => {},
        stream: (cb) => {
          wake = cb!;
          return {
            warm: async () => {},
            book,
            status: () => ({ connected: true, fresh: true, t: first }),
            close() {},
          };
        },
      },
    );
    await f.start(extended());
    await advance(first - begin + 2.2);
    expect(book).toHaveBeenCalledOnce();
    if (phase === "cooldown") {
      pending.resolve(ask(first + 2, 0.72));
      await advance(0.1);
    }
    for (let i = 0; i < 30; i++) wake(first, 0.51 + (i % 5) / 100, 0.43);
    if (phase === "busy") pending.resolve(ask(first + 2, 0.73));
    await advance(0.1);
    expect(book).toHaveBeenCalledOnce();
    await advance(0.25);
    expect(f.sent).toHaveBeenCalledOnce();
    expect((await f.status()).openings?.[0]).toMatchObject({
      checks: 2,
      technical: false,
      status: "attempted",
    });
    for (let i = 0; i < 30; i++) wake(first, 0.51, 0.49);
    await advance(180);
    expect(f.sent).toHaveBeenCalledOnce();
    expect(await orders()).toHaveLength(1);
    f.engine.stop();
  },
);

it("discards a queued wake when a pending HTTP read outlives the price window", async () => {
  let wake: (t: number, up?: number, down?: number) => void = () => {};
  const pending = Promise.withResolvers<LiveMarket>();
  const book = vi
    .fn(async (now: number) => quote(now))
    .mockReturnValueOnce(pending.promise);
  const f = fixture(
    "CA",
    { ...runtimeFixture(), prewarm: true },
    {
      prime: async () => {},
      stream: (cb) => {
        wake = cb!;
        return {
          warm: async () => {},
          book,
          status: () => ({ connected: true, fresh: true, t: first }),
          close() {},
        };
      },
    },
  );
  await f.start();
  await advance(first - begin + 54.9);
  wake(first, 0.45, 0.55);
  await advance(0.2);
  pending.resolve(quote(first + 55));
  await advance(10);
  expect(book).toHaveBeenCalledOnce();
  expect(f.sent).not.toHaveBeenCalled();
  expect((await f.status()).openings?.[0]?.technical).toBe(true);
  f.engine.stop();
});

it("tracks concurrent account and country failures independently and never submits on recovery", async () => {
  const store = runtimeFixture();
  const f = fixture("CA", store);
  await f.start();
  f.io.country.mockRejectedValue(new NetworkPause("secret1"));
  f.client.refresh.mockRejectedValue(new NetworkPause("secret2"));
  await advance(first - begin + 60);
  const state = await f.status();
  expect(
    state.health
      ?.filter((item) => item.status === "error")
      .map((i) => i.key)
      .sort(),
  ).toEqual(["country", "wallet"]);
  expect(state.openings?.[0]?.technical).toBe(true);
  expect(JSON.stringify(state)).not.toMatch(/secret1|secret2/);
  const signals = f.io.signal.mock.calls.length;
  f.io.country.mockResolvedValue("CA");
  await advance(61);
  const partial = await f.status();
  expect(partial.waiting).toBe("network");
  expect(partial.health?.find((i) => i.key === "country")?.status).toBe("ok");
  expect(partial.health?.find((i) => i.key === "wallet")?.status).toBe("error");
  expect(store.notify).not.toHaveBeenCalledWith("service", "交易核验已恢复");
  f.client.refresh.mockResolvedValue(undefined);
  await advance(62);
  expect((await f.status()).waiting).toBeUndefined();
  expect(store.notify).toHaveBeenCalledWith("service", "交易核验已恢复");
  expect(f.io.signal).toHaveBeenCalledTimes(signals);
  expect(f.sent).not.toHaveBeenCalled();
  f.engine.stop();
});

it("pings the failed feed without creating a late signal, reservation or order", async () => {
  const ticker = vi.fn(async () => true);
  const f = fixture("CA", runtimeFixture(), { ticker });
  f.io.signal.mockRejectedValue(Error("offline"));
  await f.start();
  await advance(first - begin + 60);
  const signals = f.io.signal.mock.calls.length;
  expect((await f.status()).waiting).toBe("network");
  await advance(65);
  expect(ticker).toHaveBeenCalledExactlyOnceWith("gate");
  expect((await f.status()).waiting).toBeUndefined();
  expect(f.io.signal).toHaveBeenCalledTimes(signals);
  expect(await orders()).toHaveLength(0);
  f.engine.stop();
});

it.each([true, false])(
  "serializes an isolated status snapshot immediately without an extra deep copy (compact=%s)",
  async (compact) => {
    const f = fixture();
    const pending = Promise.withResolvers<LiveMarket>();
    f.io.book.mockReturnValueOnce(pending.promise);
    await f.start();
    await advance(first - begin + 3);
    const clone = vi.fn(structuredClone);
    vi.stubGlobal("structuredClone", clone);
    const response = await f.handle({ op: "status", compact });
    expect(clone).not.toHaveBeenCalled();

    // Let the live opening finish before the original body is consumed.
    pending.resolve(quote(first + 3));
    await advance(4);
    const initial: LocalState = await response.json();
    expect(initial.pending).toBe(true);
    expect(initial.openings![0].status).toBe("checking");
    expect(initial.openings![0].timeline?.at(-1)?.text).not.toBe("已撮合");
    initial.plan!.stakes[0] = 999;
    initial.openings![0].reason = "mutated";
    const latest = await f.status();
    expect(latest.plan!.stakes[0]).toBe(500);
    expect(latest.openings![0]).toMatchObject({
      status: "attempted",
      reason: "已撮合",
    });
    f.engine.stop();
  },
);

it("persists observation times, original price band and dispatch but no secrets; compact poll reads details on demand", async () => {
  let rows: unknown;
  const runtime = {
    ...runtimeFixture(),
    history: {
      load: () => rows,
      save: (data: unknown) => {
        rows = structuredClone(data);
      },
    },
  };
  const f = fixture("CA", runtime);
  f.buy.mockImplementationOnce(async (_order, guard, dispatch) => {
    await guard();
    dispatch?.();
    return f.sent();
  });
  await f.start();
  await advance(first - begin + 7);
  const state = await f.status();
  const entry = state.openings![0];
  expect(entry).toMatchObject({
    technical: false,
    maxDepth: 50,
    reason: "已撮合",
  });
  expect(entry.firstInRange).toBeGreaterThanOrEqual(first + 2);
  expect(entry.lastInRange).toBeGreaterThanOrEqual(entry.firstInRange!);
  expect(entry.sentAt).toBeGreaterThanOrEqual(entry.claimedAt!);
  expect(entry.timeline?.at(-1)?.text).toBe("已撮合");
  expect(JSON.stringify(rows)).not.toMatch(
    /0x|token|wallet|owner|orderId|receipt|session/i,
  );
  expect(state.health?.find((i) => i.key === "storage")?.status).toBe("ok");
  const compact = await (
    await f.handle({ op: "status", compact: true })
  ).json();
  expect(compact.openings[0].timeline).toBeUndefined();
  expect(compact.openings[0].timelineCount).toBe(entry.timeline!.length);
  expect(await (await f.handle({ op: "timeline", t: first })).json()).toEqual({
    t: first,
    timeline: entry.timeline,
  });
  expect((await f.handle({ op: "timeline", t: first + 300 })).status).toBe(409);
  expect(
    await (await f.handle({ op: "statistics", days: 1 })).json(),
  ).toMatchObject({ total: { matched: 1, pending: 1 } });
  expect((await f.handle({ op: "statistics", days: 365 as 7 })).status).toBe(
    409,
  );
  f.engine.stop();
  const next = fixture("CA", runtime);
  expect((await next.status()).openings?.[0]).toEqual(entry);
  next.engine.stop();
});

// Reproduce the observed 643 ms signal and 697 ms order-book latency on a
// deterministic clock. No SDK/exchange requests are made by this fixture.
function timingFixture() {
  const runtime = { ...runtimeFixture(), prewarm: true };
  const sample = vi.fn(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    return {
      venue: "gate" as const,
      side: -1 as -1 | 1 | 0,
      at: Date.now() / 1000,
    };
  });
  const prepare = vi.fn(async () => {});
  const close = vi.fn();
  const early = vi.fn(() => ({ prepare, sample, close }));
  const book = vi.fn(async (now: number, _stop?: AbortSignal) => quote(now));
  let observe: (t: number, up?: number, down?: number) => void = () => {};
  const f = fixture("CA", runtime, {
    early,
    prime: async () => {},
    stream: (_change, onObserve) => {
      observe = onObserve!;
      return {
        book,
        warm: async () => {},
        status: () => ({ connected: true, fresh: true, t: first }),
        close() {},
      };
    },
  });
  return {
    ...f,
    early,
    sample,
    earlyPrepare: prepare,
    close,
    book,
    runtime,
    observe: (up: number, down: number, t = first) => observe(t, up, down),
  };
}

it("replays the 74-cent opening with parallel reads, captures the early cross, never sends and preserves price as the cutoff reason", async () => {
  const f = timingFixture();
  const start = first - 20;
  vi.setSystemTime(start * 1000);
  f.sample.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    return { venue: "gate", side: 1, at: Date.now() / 1000 };
  });
  f.io.signal.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 643));
    return signal();
  });
  f.book.mockImplementation(async (now) => {
    await new Promise<void>((resolve) => setTimeout(resolve, 697));
    return ask(now, 0.74);
  });
  const input = await f.prepare({ ...extended(), earlyCompare: true });
  input.validUntil = start + 179 * day;
  f.client.validUntil = input.validUntil;
  expect((await f.handle(input)).status).toBe(200);
  await advance(9.9);
  expect(f.earlyPrepare).not.toHaveBeenCalled();
  await advance(0.1);
  expect(f.earlyPrepare).toHaveBeenCalledOnce();
  expect(f.sample).not.toHaveBeenCalled();
  f.observe(0.21, 0.77);
  await advance(10);
  expect(f.sample).toHaveBeenCalledOnce();
  f.observe(0.53, 0.47);
  await advance(0.5);
  f.observe(0.57, 0.43);
  await advance(0.5);
  f.observe(0.59, 0.41);
  await advance(0.99);
  expect(f.io.signal).not.toHaveBeenCalled();
  expect(f.book).not.toHaveBeenCalled();
  expect(f.sent).not.toHaveBeenCalled();
  expect(await orders()).toEqual([]);
  await advance(0.01);
  f.observe(0.72, 0.28);
  expect(f.io.signal).toHaveBeenCalledOnce();
  expect(f.book).toHaveBeenCalledOnce();
  await advance(0.4);
  f.observe(0.73, 0.27);
  await advance(0.3);
  const initial = (await f.status()).openings![0];
  expect(initial.speed).toMatchObject({
    compare: true,
    limit: 6000,
    early: { at: first + 0.3, side: 1, price: { up: 0.53 } },
    standard: { at: first + 2.643, side: 1, price: { up: 0.73 } },
    firstCheck: { at: first + 2.697, up: 0.74 },
    minAsk: 0.74,
    wsInRangeAt: first,
  });
  expect(initial.speed?.samples.map((p) => p.offset)).toEqual([0, 0.5, 1, 2]);
  expect(initial.speed?.enoughAt).toBeUndefined();
  expect(initial.maxDepth).toBe(0);
  await advance(179);
  expect(f.sent).not.toHaveBeenCalled();
  expect((await f.status()).openings![0]).toMatchObject({
    technical: false,
    status: "skipped",
  });
  f.engine.stop();
});

it.each(["price", "depth", "gap"] as const)(
  "classifies a polling reply at +180 without hiding a real outage: %s",
  async (type) => {
    const f = timingFixture();
    const late = Promise.withResolvers<LiveMarket>();
    f.book.mockImplementation(async (now) => {
      if (now >= first + (type === "gap" ? 135 : 177)) return late.promise;
      const q = ask(now, type === "depth" ? 0.55 : 0.74);
      if (type === "depth") q.up.asks[0].size = 0.1;
      return q;
    });
    await f.start(extended());
    await advance(first - begin + 180);
    expect((await f.status()).pending).toBe(true);
    late.resolve(ask(first + 180, 0.55));
    await advance(1);
    const row = (await f.status()).openings![0];
    expect(row.technical).toBe(type === "gap");
    expect(row.reason).toMatch(
      type === "price"
        ? /未观察到符合价格/
        : type === "depth"
          ? /深度不足/
          : /已过 180/,
    );
    expect(row.timeline?.some((i) => i.text.includes("已过 180"))).toBe(true);
    expect(
      f.runtime.notify.mock.calls.filter(([, text]) =>
        text.includes("技术核验未通过"),
      ),
    ).toHaveLength(type === "gap" ? 1 : 0);
    expect(await orders()).toEqual([]);
    f.engine.stop();
  },
);

it("does not let an opposite early signal affect the asset, amount, step or dispatch of a standard order", async () => {
  const f = timingFixture();
  f.buy.mockImplementationOnce(async (_req, guard, send) => {
    await guard();
    send?.();
    return f.sent();
  });
  f.book.mockImplementation(async (now) => ask(now, 0.56));
  await f.start({ ...extended(), earlyCompare: true });
  await advance(first - begin + 0.1);
  f.observe(0.75, 0.25);
  await advance(1.8);
  expect(f.sample).toHaveBeenCalledOnce();
  expect(f.sent).not.toHaveBeenCalled();
  expect(await orders()).toHaveLength(0);
  await advance(1);
  expect(f.buy).toHaveBeenCalledOnce();
  expect(f.buy.mock.calls[0][0]).toMatchObject({
    amount: 5,
    assetId: "111",
    maxPrice: 0.6,
  });
  expect(await orders()).toMatchObject([
    { t: first, side: 1, step: 1, status: "matched" },
  ]);
  const row = (await f.status()).openings![0];
  expect(row.speed).toMatchObject({
    early: { side: -1 },
    standard: { side: 1 },
    dispatch: { up: 0.56 },
  });
  expect(row.speed?.enoughAt).toBeGreaterThanOrEqual(first + 2);
  expect(row.sentAt).toBeGreaterThanOrEqual(row.speed!.dispatch!.at);
  const compact = await (
    await f.handle({ op: "status", compact: true })
  ).json();
  expect(compact.openings[0].speed.samples).toEqual([]);
  expect(compact.openings[0].speed.early.side).toBe(-1);
  expect(compact.openings[0].speed.firstCheck).toBeUndefined();
  const details = await (await f.handle({ op: "timeline", t: first })).json();
  expect(details.speed).toEqual(row.speed);
  f.engine.stop();
});

it("cancels an unused HTTP read on abstention, never waits for it, and ignores late experimental data", async () => {
  const f = timingFixture();
  const late = Promise.withResolvers<Awaited<ReturnType<typeof f.sample>>>();
  f.sample.mockImplementationOnce(() => late.promise);
  let aborted = false;
  f.book.mockImplementationOnce(
    (_now, cancel) =>
      new Promise((_resolve, reject) => {
        cancel?.addEventListener("abort", () => {
          aborted = true;
          reject(Error("unused"));
        });
      }),
  );
  f.io.signal.mockImplementationOnce(
    async (_db, _source, _mode, _now, report) => {
      report?.("abstain", "gate");
      return null;
    },
  );
  await f.start({ earlyCompare: true });
  await advance(first - begin + 2.1);
  expect(f.close).toHaveBeenCalledOnce();
  expect(aborted).toBe(true);
  late.resolve({ at: first + 1, venue: "gate", side: -1 });
  await advance(1);
  const state = await f.status();
  expect(state.openings![0].speed?.early).toBeUndefined();
  expect(state.openings![0].speed?.standard?.side).toBe(0);
  expect(state.pending).toBe(false);
  expect(state.waiting).toBeUndefined();
  expect(state.health?.find((h) => h.key === "book")?.status).toBe("idle");
  expect(f.buy).not.toHaveBeenCalled();
  f.engine.stop();
});

it("rechecks a stale speculative book after a slow signal, without claiming on the former cheaper price", async () => {
  const f = timingFixture();
  f.io.signal.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 1100));
    return signal();
  });
  f.book
    .mockImplementationOnce(async (now) => ask(now, 0.51))
    .mockImplementation(async (now) => ask(now, 0.79));
  await f.start(extended());
  await advance(first - begin + 3.3);
  expect(f.early).not.toHaveBeenCalled();
  expect(f.book).toHaveBeenCalledTimes(2);
  expect((await f.status()).openings![0].speed).toMatchObject({
    compare: false,
    firstCheck: { up: 0.79 },
  });
  expect(await orders()).toHaveLength(0);
  f.engine.stop();
});

it.each(["pause", "stop", "shutdown"] as const)(
  "cancels a running comparison on %s and rejects its late answer",
  async (action) => {
    const f = timingFixture();
    const pending =
      Promise.withResolvers<Awaited<ReturnType<typeof f.sample>>>();
    f.sample.mockImplementationOnce(() => pending.promise);
    await f.start({ earlyCompare: true });
    await advance(first - begin + 0.2);
    expect(f.sample).toHaveBeenCalledOnce();
    if (action === "pause") await f.handle(hold);
    else if (action === "shutdown") f.engine.shutdown();
    else f.engine.stop();
    expect(f.close).toHaveBeenCalledOnce();
    pending.resolve({ at: first + 0.2, venue: "gate", side: -1 });
    await advance(10);
    expect(f.buy).not.toHaveBeenCalled();
    expect(f.io.signal).not.toHaveBeenCalled();
    expect(await orders()).toHaveLength(0);
    f.engine.stop();
  },
);

it("saves optional comparison only on confirmation and preserves the live window on pause and resume", async () => {
  const f = timingFixture();
  await f.start(extended());
  expect(f.runtime.load()?.plan).not.toHaveProperty("earlyCompare");
  const paused = await (await f.handle(hold)).json();
  expect(
    (await f.handle({ ...go(paused), earlyCompare: 1 as unknown as true }))
      .status,
  ).toBe(409);
  expect((await f.handle({ ...go(paused), earlyCompare: true })).status).toBe(
    200,
  );
  expect(f.runtime.load()?.plan).toMatchObject({
    ...extended(),
    earlyCompare: true,
  });
  f.engine.shutdown();
  const g = fixture("CA", f.runtime, { prime: async () => {}, early: f.early });
  await flushRecovery();
  expect((await g.status()).plan?.earlyCompare).toBe(true);
  await advance(1);
  // The scheduled restore starts a native WebCrypto operation outside fake timers.
  await flushRecovery();
  const held = await (await g.handle(hold)).json();
  expect(held).toMatchObject({ paused: true });
  const resumed = await g.handle({ ...go(held), earlyCompare: false });
  expect(await resumed.json()).toMatchObject({
    phase: "running",
    plan: extended(),
  });
  expect(f.runtime.load()?.plan).toEqual({ ...plan(), ...extended() });
  g.engine.stop();
});

it("never uses the initial HTTP book as the final price guard, even on the faster path", async () => {
  const f = timingFixture();
  f.book
    .mockImplementationOnce(async (now) => ask(now, 0.52))
    .mockImplementation(async (now) => ask(now, 0.74));
  await f.start(extended());
  await advance(first - begin + 4);
  const row = (await f.status()).openings![0];
  expect(row.reason).toMatch(/74¢/);
  expect(row.speed?.firstCheck?.up).toBe(0.52);
  expect(row.speed?.dispatch).toBeUndefined();
  expect(f.sent).not.toHaveBeenCalled();
  expect(await orders()).toEqual([]);
  f.engine.stop();
});

it("aborts a speculative book when stopped while a live signal is pending", async () => {
  const f = timingFixture();
  const pending = Promise.withResolvers<ReturnType<typeof signal>>();
  f.io.signal.mockImplementationOnce(() => pending.promise);
  const cancel = vi.fn();
  f.book.mockImplementationOnce(
    (_at, stop) =>
      new Promise((_resolve, reject) => {
        stop?.addEventListener("abort", () => {
          cancel();
          reject(Error("cancelled"));
        });
      }),
  );
  await f.start();
  await advance(first - begin + 2.05);
  expect(f.book).toHaveBeenCalledOnce();
  f.engine.stop();
  expect(cancel).toHaveBeenCalledOnce();
  pending.resolve(signal());
  await advance(3);
  expect(f.sent).not.toHaveBeenCalled();
  expect(await orders()).toEqual([]);
});

it("does not enable early mode through a desktop or malformed plan", async () => {
  for (const [runtime, flag] of [
    [undefined, true],
    [{ ...runtimeFixture(), prewarm: true }, "live"],
  ] as const) {
    const f = fixture("CA", runtime);
    const input = await f.prepare({ earlyCompare: flag as true });
    expect((await f.handle(input)).status).toBe(409);
    expect(f.sent).not.toHaveBeenCalled();
    f.engine.stop();
  }
});

it("paces only public books near the cap and always rechecks strategy before reserving", async () => {
  let price = 0.81;
  const times: number[] = [];
  const f = fixture(
    "CA",
    { ...runtimeFixture(), prewarm: true },
    {
      prime: async () => {},
      book: async (now) => {
        times.push(Date.now() - first * 1000);
        return ask(now, price);
      },
    },
  );
  await f.start(extended());
  await advance(first - begin + 2.1);
  for (const [next, delay] of [
    [0.71, 3000],
    [0.65, 2000],
    [0.62, 1000],
    [0.61, 500],
  ]) {
    expect((await f.status()).pricePollMs).toBe(delay);
    price = next;
    await advance(delay / 1000);
  }
  expect(times).toEqual([2000, 5000, 7000, 8000, 8500]);
  const signals = f.io.signal.mock.calls.length;
  await advance(0.5);
  expect(f.io.signal).toHaveBeenCalledTimes(signals);
  price = 0.59;
  f.io.signal.mockResolvedValueOnce(null);
  await advance(0.5);
  expect(f.io.signal).toHaveBeenCalledTimes(signals + 1);
  expect(f.sent).not.toHaveBeenCalled();
  expect(await orders()).toHaveLength(0);
  f.engine.stop();
});
it("an accelerated book read cannot overrun a rate limit or replay a slot", async () => {
  const f = fixture(
    "CA",
    { ...runtimeFixture(), prewarm: true },
    { prime: async () => {} },
  );
  f.io.book
    .mockResolvedValueOnce(ask(first + 2, 0.61))
    .mockRejectedValueOnce(new MarketError("CLOB 请求频率过高（HTTP 429）"));
  await f.start(extended());
  await advance(first - begin + 180);
  expect(f.io.book).toHaveBeenCalledTimes(2);
  expect(f.sent).not.toHaveBeenCalled();
  expect((await f.status()).pricePollMs).toBeUndefined();
  f.engine.stop();
});
it("slow quotes restore a conservative interval until a new healthy read", async () => {
  const pending = Promise.withResolvers<LiveMarket>();
  const f = fixture(
    "CA",
    { ...runtimeFixture(), prewarm: true },
    { prime: async () => {} },
  );
  f.io.book
    .mockReturnValueOnce(pending.promise)
    .mockImplementation(async (now) => ask(now, 0.61));
  await f.start(extended());
  await advance(first - begin + 3.5);
  pending.resolve(ask(first + 3, 0.61));
  await advance(0.1);
  expect((await f.status()).pricePollMs).toBe(2500);
  await advance(2.3);
  expect(f.io.book).toHaveBeenCalledOnce();
  await advance(0.2);
  expect((await f.status()).pricePollMs).toBe(500);
  f.engine.stop();
});
const orderHash = "0x" + "ab".repeat(32);
function mockUser(f: ReturnType<typeof fixture>) {
  let emit: (id: string) => void = () => {};
  const stop = vi.fn();
  const watchUser: NonNullable<LiveWallet["watchUser"]> = (onOrder, state) => {
    emit = onOrder;
    state("connected");
    return stop;
  };
  Object.assign(f.client, { watchUser });
  return { event: (id: string) => emit(id), stop };
}
it.each(["early", "paused", "no-id"] as const)(
  "verified account hints are read-only and order-specific (%s)",
  async (kind) => {
    const reconcile = vi.fn(async () => "matched" as const);
    const f = fixture(
      "CA",
      { ...runtimeFixture(), prewarm: true },
      { prime: async () => {}, reconcile },
    );
    const ws = mockUser(f);
    f.buy.mockImplementationOnce(async (_req, guard, dispatch) => {
      await guard();
      dispatch?.();
      if (kind !== "paused") ws.event(orderHash);
      expect(reconcile).not.toHaveBeenCalled();
      return f.sent();
    });
    f.sent.mockResolvedValueOnce({
      status: "submitted",
      orderId: kind === "no-id" ? undefined : orderHash,
    });
    await f.start();
    await advance(first - begin + 2.1);
    expect(f.sent).toHaveBeenCalledOnce();
    if (kind === "paused") {
      await f.handle(hold);
      ws.event("0x" + "cd".repeat(32));
      await advance(0.2);
      expect(reconcile).not.toHaveBeenCalled();
    }
    for (let i = 0; i < 40; i++) ws.event(orderHash.toUpperCase());
    await advance(0.1);
    const status = await f.status();
    expect(status.userStream?.status).toBe("connected");
    expect(JSON.stringify(status)).not.toContain(orderHash);
    if (kind === "no-id") {
      expect(reconcile).not.toHaveBeenCalled();
      expect(status.reconciliation).toContain("正在核对");
    } else {
      expect(reconcile).toHaveBeenCalledOnce();
      expect(reconcile.mock.calls[0].at(-1)).toBe(orderHash);
      expect(status.reconciliation).toContain("已核实成交");
      expect(status.userStream?.checkedAt).toBe(first + 2);
    }
    f.engine.stop();
    ws.event(orderHash);
    await advance(61);
    expect(reconcile).toHaveBeenCalledTimes(kind === "no-id" ? 0 : 1);
    expect(ws.stop).toHaveBeenCalledOnce();
    expect(await orders()).toHaveLength(1);
  },
);
it("rejoins a persisted pending ID after restart and keeps HTTP polling if a subscription drops", async () => {
  const store = { ...runtimeFixture(), prewarm: true };
  const f = fixture("CA", store, { prime: async () => {} });
  f.sent.mockResolvedValueOnce({ status: "submitted", orderId: orderHash });
  await f.start();
  await advance(first - begin + 2.1);
  f.engine.shutdown();
  const reconcile = vi.fn(async () => "pending" as const);
  const g = fixture("CA", store, { prime: async () => {}, reconcile });
  const ws = mockUser(g);
  await advance(1);
  await flushRecovery();
  ws.event(orderHash);
  await advance(0.1);
  expect(reconcile).toHaveBeenCalledOnce();
  expect(reconcile.mock.calls[0].at(-1)).toBe(orderHash);
  await advance(61);
  expect(reconcile).toHaveBeenCalledTimes(5);
  expect(g.sent).not.toHaveBeenCalled();
  g.engine.stop();
});

it("samples the VPS clock away from the opening without changing the dispatch time", async () => {
  const f = fixture(
    "CA",
    { ...runtimeFixture(), prewarm: true, clock: true },
    { prime: async () => {} },
  );
  const http = vi.mocked(fetch);
  http.mockImplementation(async () =>
    Response.json(Math.floor(Date.now() / 1000) + 60),
  );
  try {
    await f.start();
    await advance(first - begin + 1.99);
    expect(f.sent).not.toHaveBeenCalled();
    await advance(0.11);
    expect(f.sent).toHaveBeenCalledOnce();
    expect(http).not.toHaveBeenCalled();
    await advance(9);
    expect(http).toHaveBeenCalledOnce();
    expect(http.mock.calls[0][0]).toBe("https://clob.polymarket.com/time");
    const state = await f.status();
    expect(state.health?.find((i) => i.key === "clock")).toMatchObject({
      status: "error",
      clock: {
        offsetMs: 60500,
        scheduling: { slot: first, delayMs: 0, count: 1 },
      },
    });
    expect(state.phase).toBe("running");
    expect(state.waiting).toBeUndefined();
    f.engine.stop();
    await advance(120);
    expect(http).toHaveBeenCalledOnce();
  } finally {
    f.engine.stop();
    http.mockClear();
  }
});

// A simulated authenticated exchange, no network or signing keys. Use the
// real SQLite budget checks, restart records, execution guards and GTD timers.
function gtdFixture(store = { ...runtimeFixture(), prewarm: true }) {
  const read = vi.fn<NonNullable<LiveWallet["readGtd"]>>(async () => ({
    state: "live",
    filled: 0,
    paid: 0,
  }));
  const cancel = vi.fn<NonNullable<LiveWallet["cancelGtd"]>>(async () => {});
  const f = fixture("CA", store, { prime: async () => {} });
  const stream = mockUser(f);
  Object.assign(f.client, { readGtd: read, cancelGtd: cancel });
  f.io.book.mockImplementation(async (now) => ask(now, 0.74));
  f.sent.mockResolvedValue({ status: "submitted", orderId: orderHash });
  f.buy.mockImplementation(async (req, guard, dispatch) => {
    await guard();
    await req.gtd?.beforePost(orderHash);
    await guard();
    dispatch?.();
    return f.sent();
  });
  return { ...f, store, read, cancel, stream };
}
async function firstGtd(
  f: ReturnType<typeof gtdFixture>,
  other: Partial<LocalPlan> = {},
) {
  await f.start({ limit: 6000, gtd: true, ...other });
  await advance(first - begin + 2.1);
  await flushRecovery();
  await advance(0.1);
}
const closedGtd = { state: "closed" as const, filled: 0, paid: 0 };
function fixedGtd() {
  return {
    ...plan(),
    gtd: true as const,
    limit: 6099,
    stakes: [],
    shareSteps: [702, 800, 600, 600, 600, 600, 600, 600],
  };
}
it("changes a paused VPS task to fixed shares without a new grant and restores the confirmed sizes", async () => {
  const f = gtdFixture();
  await f.start();
  const paused = await (await f.handle(hold)).json();
  expect(paused.supportsReconfigure).toBe(true);
  const key = f.store.load()!.pausedKey;
  const command = reconfigure(paused, fixedGtd());
  expect((await f.handle(command)).status).toBe(200);
  command.plan.shareSteps![0] = 999;
  expect(await f.status()).toMatchObject({
    phase: "running",
    session: address,
    plan: fixedGtd(),
    first,
    started: begin,
    end: validUntil,
  });
  expect(f.store.load()).toMatchObject({ gtdKey: key, plan: fixedGtd() });
  expect(f.store.load()?.pausedKey).toBeUndefined();
  expect(f.signer.connect).toHaveBeenCalledOnce();
  expect(f.io.makeSigner).toHaveBeenCalledOnce();
  expect((await f.handle(command)).status).toBe(409);
  expect(f.buy).not.toHaveBeenCalled();
  f.engine.shutdown();
  const g = gtdFixture(f.store);
  await advance(1);
  await flushRecovery();
  await advance(first - begin + 3);
  await flushRecovery();
  expect(g.buy.mock.calls[0]?.[0].gtd?.shares).toBe(7.02);
  g.engine.stop();
});
it("leaves the grant paused on stale, invalid, unfunded or unpersisted plan changes", async () => {
  const f = gtdFixture();
  const original = { ...plan(), total: 2000 };
  await f.start(original);
  const paused = await (await f.handle(hold)).json();
  const saved = f.store.load();
  const next = { ...fixedGtd(), total: original.total };
  const change = reconfigure(paused, next);
  for (const invalid of [
    { ...change, pausedAt: 1 },
    { ...change, session: wallet },
    { ...change, confirmed: false as unknown as true },
    reconfigure(paused, { ...next, daily: 5100 }),
    reconfigure(paused, { ...next, total: 1000 }),
    reconfigure(paused, fixedGtd()),
    reconfigure(paused, { ...next, gtd: undefined }),
    reconfigure(paused, { ...next, shareSteps: [702] }),
    reconfigure(paused, { ...next, stakes: plan().stakes }),
  ])
    expect((await f.handle(invalid)).status).toBe(409);
  f.io.country.mockResolvedValueOnce("JP");
  expect((await f.handle(change)).status).toBe(409);
  f.client.balance = 4.28;
  expect((await f.handle(change)).status).toBe(409);
  f.client.balance = 500;
  f.store.save.mockImplementationOnce(() => {
    throw Error("disk");
  });
  expect((await f.handle(change)).status).toBe(409);
  expect(f.store.load()).toEqual(saved);
  expect(await f.status()).toMatchObject({ paused: true, plan: original });
  const check = Promise.withResolvers<string>();
  f.io.country.mockReturnValueOnce(check.promise);
  const pending = f.handle(change);
  f.engine.stop();
  check.resolve("CA");
  expect((await pending).status).toBe(409);
  expect(f.store.load()).toBeNull();
  expect(f.buy).not.toHaveBeenCalled();
});
it("keeps a canceled zero-fill charge against the daily cap after reconfiguring", async () => {
  const f = gtdFixture();
  f.read.mockResolvedValue(closedGtd);
  await firstGtd(f, { daily: 600 });
  const paused = await (await f.handle(hold)).json();
  const next = { ...fixedGtd(), daily: 600 };
  const reply = await f.handle(reconfigure(paused, next));
  expect(await reply.json()).toMatchObject({
    plan: next,
    today: 526,
    spent: 526,
    step: 1,
    lastOrder: first,
    first: first + 300,
    resumeAt: first + 300,
  });
  f.engine.stop();
});
it("reports a confirmed fill waiting for settlement on the first paused snapshot", async () => {
  const f = fixture("CA", { ...runtimeFixture(), prewarm: true });
  await f.start();
  await advance(12);
  expect(await orders()).toMatchObject([{ status: "matched", t: first }]);
  const paused = await (await f.handle(hold)).json();
  expect(paused.planHold).toMatchObject({ reason: "settlement", t: first });
  expect(paused.planHold.review).toBeUndefined();
  f.engine.stop();
});
it("allows a paused run to confirm its account's last expired FOK before the new run submits anything", async () => {
  const previous = fixture();
  previous.sent.mockRejectedValue(new UnknownExecution());
  await previous.start();
  await advance(12);
  previous.engine.stop();
  const row = await db
    .prepare("SELECT id FROM pulse_live_orders")
    .first<{ id: string }>();
  await advance(340);
  official.mockResolvedValue(new Map([[first, { side: -1 } as never]]));
  const f = fixture("CA", { ...runtimeFixture(), prewarm: true });
  const start = { ...(await f.prepare()), revision: row!.id, step: 2 };
  expect((await f.handle(start)).status).toBe(200);
  const paused = await (await f.handle(hold)).json();
  expect(paused.lastOrder).toBeUndefined();
  expect(paused.planHold?.review).toMatchObject({
    t: first,
    revision: row!.id,
  });
  const result = await f.handle(reviewPaused(paused, true));
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({
    paused: true,
    step: 2,
    spent: 0,
  });
  expect((await f.status()).planHold).toBeUndefined();
  expect(await orders()).toMatchObject([
    { status: "matched", t: first, winner: -1, assumed_winner: null },
  ]);
  expect(f.sent).not.toHaveBeenCalled();
  f.engine.stop();
});
it("retains evidence of a partial fill outside the owner's 30 visible rows", async () => {
  const previous = gtdFixture();
  previous.read.mockResolvedValue({ state: "live", filled: 2, paid: 1.2 });
  await firstGtd(previous);
  await previous.handle(hold);
  await advance(340);
  const revision = (await previous.status()).planHold!.review!.revision;
  previous.engine.stop();
  for (let i = 1; i <= 30; i++) {
    const t = first + i * 300;
    await db
      .prepare(
        `INSERT INTO pulse_live_orders
      (id,owner,t,side,price,shares,cost,daily,venue,mode,condition_id,status,claimed,account,step)
      SELECT ?,owner,?,side,price,shares,100,daily,venue,mode,?,'rejected',?,?,step
      FROM pulse_live_orders WHERE id=?`,
      )
      .bind(
        crypto.randomUUID(),
        t,
        quote(t).conditionId,
        t + 2,
        "b".repeat(64),
        revision,
      )
      .run();
  }
  await advance(30 * 300);
  official.mockResolvedValue(new Map([[first, { side: -1 } as never]]));
  const f = gtdFixture();
  const start = { ...(await f.prepare()), revision, step: 2 };
  expect((await f.handle(start)).status).toBe(200);
  const paused = await (await f.handle(hold)).json();
  expect(paused.planHold?.review).toMatchObject({
    t: first,
    revision,
    filled: true,
  });
  expect((await f.handle(reviewPaused(paused, false))).status).toBe(409);
  expect((await f.handle(reviewPaused(paused, true))).status).toBe(200);
  expect(await f.status()).toMatchObject({
    paused: true,
    step: 2,
    today: 3000,
    spent: 0,
  });
  expect(f.sent).not.toHaveBeenCalled();
  f.engine.stop();
});
it("keeps a settled assumption blocked until a single confirmed paused review, retaining the original charge", async () => {
  const f = gtdFixture();
  f.read.mockRejectedValue(new Error("unavailable"));
  f.sent.mockRejectedValue(new UnknownExecution());
  await firstGtd(f);
  const paused = await (await f.handle(hold)).json();
  official.mockResolvedValue(new Map([[first, { side: -1 } as never]]));
  await advance(340); // include at least one paused ledger poll after settlement
  const state = await f.status();
  expect(state).toMatchObject({
    paused: true,
    pending: false,
    step: 2,
    resting: { state: "review" },
    planHold: {
      reason: "review",
      review: {
        t: first,
        side: 1,
        filled: false,
        revision: expect.any(String),
      },
    },
  });
  const change = reconfigure(paused, fixedGtd());
  expect((await f.handle(change)).status).toBe(409);
  expect(f.store.load()).toMatchObject({
    plan: paused.plan,
    pausedAt: paused.pausedAt,
  });
  const review = reviewPaused(state, false);
  for (const patch of [
    { confirmed: false },
    { session: wallet },
    { pausedAt: paused.pausedAt - 1 },
    { revision: crypto.randomUUID() },
    { t: first - 300 },
    { matched: "false" },
  ]) {
    const invalid = { ...review, ...patch } as typeof review;
    expect((await f.handle(invalid)).status).toBe(409);
  }
  expect(await orders()).toMatchObject([
    { t: first, status: "unknown", assumed_winner: -1 },
  ]);
  const replies = await Promise.all([f.handle(review), f.handle(review)]);
  expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
  const retained = {
    pausedAt: paused.pausedAt,
    plan: paused.plan,
    spent: 526,
    lastOrder: first,
  };
  expect(f.store.load()).toMatchObject(retained);
  const after = await f.status();
  expect(after).toMatchObject({ ...retained, paused: true, step: 1, today: 0 });
  expect(after.planHold).toBeUndefined();
  expect(await orders()).toMatchObject([
    { t: first, status: "aborted", cost: 526, assumed_winner: null },
  ]);
  expect((await f.handle({ ...review, matched: true })).status).toBe(409);
  expect(await (await f.handle(change)).json()).toMatchObject({
    plan: fixedGtd(),
    first: first + 600,
    step: 1,
    spent: 526,
  });
  expect(f.signer.connect).toHaveBeenCalledOnce();
  expect(f.sent).toHaveBeenCalledOnce();
  f.engine.stop();
});
it("prevents denying a partial GTD fill and still waits for the official result after confirming it", async () => {
  const f = gtdFixture();
  f.read.mockResolvedValue({ state: "live", filled: 2, paid: 1.2 });
  await firstGtd(f);
  await f.handle(hold);
  await advance(340);
  const paused = await f.status();
  expect(paused.planHold).toMatchObject({
    reason: "review",
    review: { t: first, side: 1, filled: true },
  });
  expect((await f.handle(reviewPaused(paused, false))).status).toBe(409);
  const reply = await f.handle(reviewPaused(paused, true));
  expect(reply.status).toBe(200);
  expect(await reply.json()).toMatchObject({
    paused: true,
    spent: 526,
    lastOrder: first,
    planHold: { reason: "settlement" },
  });
  const change = reconfigure(paused, fixedGtd());
  expect((await f.handle(change)).status).toBe(409);
  expect(await orders()).toMatchObject([
    { status: "matched", t: first, winner: null },
  ]);
  official.mockResolvedValue(new Map([[first, { side: -1 } as never]]));
  await advance(31);
  expect((await f.status()).planHold).toBeUndefined();
  expect(await (await f.handle(change)).json()).toMatchObject({
    plan: fixedGtd(),
    step: 2,
    spent: 526,
    first: first + 600,
  });
  expect(f.sent).toHaveBeenCalledOnce();
  f.engine.stop();
});
it("refuses a paused correction before expiry, during a receipt check or after a newer attempt", async () => {
  const check = Promise.withResolvers<"review">();
  const f = fixture(
    "CA",
    { ...runtimeFixture(), prewarm: true },
    {
      reconcile: () => check.promise,
    },
  );
  f.sent.mockResolvedValue({ status: "submitted", orderId: "pending-order" });
  await f.start();
  await advance(12);
  await f.handle(hold);
  const row = await db
    .prepare("SELECT id FROM pulse_live_orders")
    .first<{ id: string }>();
  const command = {
    ...go(await f.status()),
    op: "reviewPaused",
    t: first,
    revision: row!.id,
    matched: false,
  } as const;
  expect((await f.handle(command)).status).toBe(409);
  await advance(340);
  expect((await f.status()).planHold?.reason).toBe("receipt");
  expect((await f.handle(command)).status).toBe(409);
  check.resolve("review");
  await advance(0); // The watcher should refresh the hold before the next poll.
  expect(reviewPaused(await f.status(), false)).toEqual(command);
  // A second writer advances the account after the confirmation was opened.
  await db
    .prepare(
      `INSERT INTO pulse_live_orders
     (id,owner,t,side,price,shares,cost,daily,venue,mode,condition_id,status,claimed,account,step)
     SELECT ?,owner,t+300,side,price,shares,cost,daily,venue,mode,?,'reserved',claimed+300,account,step
     FROM pulse_live_orders WHERE id=?`,
    )
    .bind(crypto.randomUUID(), quote(first + 300).conditionId, row!.id)
    .run();
  expect((await f.handle(command)).status).toBe(409);
  expect(await orders()).toMatchObject([
    { t: first, status: "submitted" },
    { t: first + 300, status: "reserved" },
  ]);
  expect((await f.status()).paused).toBe(true);
  expect(f.sent).toHaveBeenCalledOnce();
  f.engine.stop();
});
it("requires cancellation and official settlement before resizing, retaining the slot, step and spent budget", async () => {
  const f = gtdFixture();
  const total = 1000;
  await firstGtd(f, { total });
  const paused = await (await f.handle(hold)).json();
  const next = { ...plan(), total, mode: "base" as const };
  const change = reconfigure(paused, next);
  expect(paused.planHold).toMatchObject({ reason: "cancel", t: first });
  expect((await f.handle(change)).status).toBe(409);
  f.read.mockResolvedValue({ state: "closed", filled: 2, paid: 1.2 });
  await advance(4);
  expect(await f.status()).toMatchObject({
    resting: { state: "closed" },
    planHold: { reason: "settlement", t: first },
  });
  const settling = await f.handle(change);
  expect(settling.status).toBe(409);
  expect((await settling.json()).error).toContain("结算");
  official.mockResolvedValue(new Map([[first, { side: -1 } as never]]));
  await advance(300);
  // The new step-2 principal alone would exceed the remaining 474 cents.
  expect(
    (
      await f.handle(
        reconfigure(paused, { ...next, stakes: Array(8).fill(500) }),
      )
    ).status,
  ).toBe(409);
  expect((await f.status()).paused).toBe(true);
  const reply = await f.handle(change);
  expect(await reply.json()).toMatchObject({
    plan: next,
    started: begin,
    end: validUntil,
    spent: 526,
    today: 0,
    lastOrder: first,
    step: 2,
    first: first + 600,
  });
  expect(f.store.load()?.gtdKey).toBeUndefined();
  expect(f.store.load()?.sessionKey).toBeTruthy();
  expect(f.signer.connect).toHaveBeenCalledOnce();
  expect(f.sent).toHaveBeenCalledOnce();
  f.engine.stop();
});
it("keeps the fixed GTD shares at a lower tick, counts depth in shares and reserves the configured USD ceiling", async () => {
  const f = gtdFixture();
  f.io.book.mockImplementation(async (now) => {
    const book = ask(now, 0.5);
    book.up.asks[0].size = 7.02;
    return book;
  });
  f.read.mockResolvedValue({ state: "closed", filled: 3, paid: 1.5 });
  const command = await f.start(fixedGtd());
  command.plan.shareSteps![0] = 999;
  await advance(first - begin + 3);
  await flushRecovery();
  // 7.02 × 60.99¢ rounds up to 429¢, plus 22¢ of fees and the 1¢ buffer.
  expect(f.buy.mock.calls[0]?.[0]).toMatchObject({
    maxPrice: 0.6,
    amount: 4.212,
    maxSpend: 4.52,
    gtd: { fixedShares: true, shares: 7.02, t: first },
  });
  expect(await f.status()).toMatchObject({
    supportsFixedShares: true,
    plan: fixedGtd(),
    spent: 452,
    resting: { state: "closed", shares: 7.02, filled: 3, paid: 1.5 },
    openings: [{ speed: { enoughAt: expect.any(Number) } }],
  });
  expect(await orders()).toMatchObject([
    { cost: 452, step: 1, status: "matched" },
  ]);
  official.mockResolvedValue(new Map([[first, { side: -1 } as never]]));
  await advance(301);
  await flushRecovery();
  expect(f.buy.mock.calls[1]?.[0]).toMatchObject({
    maxSpend: 5.14,
    gtd: { shares: 8, t: first + 300 },
  });
  f.engine.stop();
});

it("rejects mixed sizing, non-GTD shares and a cap below one tier before connecting", async () => {
  const f = gtdFixture();
  const cmd = await f.prepare(fixedGtd());
  for (const change of [
    { gtd: undefined },
    { stakes: plan().stakes },
    { shareSteps: [702] },
    { daily: 487 },
    { total: 487 },
  ]) {
    expect(
      (await f.handle({ ...cmd, plan: { ...cmd.plan, ...change } })).status,
    ).toBe(409);
  }
  expect(f.signer.connect).not.toHaveBeenCalled();
  f.client.balance = 4.28;
  expect((await f.handle(cmd)).status).toBe(409);
  expect(f.buy).not.toHaveBeenCalled();
  f.engine.stop();
});

it.each(["daily", "total"])(
  "applies the %s USD cap to the entire fixed-share reserve before signing",
  async (cap) => {
    const f = gtdFixture();
    await firstGtd(f, {
      ...fixedGtd(),
      shareSteps: Array(8).fill(702),
      [cap]: 451,
    });
    expect((await f.status()).phase).toBe("stopped");
    expect(await orders()).toEqual([]);
    expect(f.buy).not.toHaveBeenCalled();
  },
);

it("restores a paused share plan without switching to a principal order", async () => {
  const f = gtdFixture();
  await f.start(fixedGtd());
  await f.handle(hold);
  f.engine.shutdown();
  const g = gtdFixture(f.store);
  await advance(1);
  await flushRecovery();
  const paused = await g.status();
  expect(paused).toMatchObject({ paused: true, plan: fixedGtd() });
  const resume = { ...go(paused), shareSteps: fixedGtd().shareSteps };
  // A stale browser which can only display dollar amounts cannot resume.
  expect((await g.handle(go(paused))).status).toBe(409);
  expect(
    (await g.handle({ ...resume, shareSteps: Array(8).fill(702) })).status,
  ).toBe(409);
  expect((await g.handle({ ...resume, gtd: false })).status).toBe(409);
  expect((await g.handle({ ...resume, late: extended().late })).status).toBe(
    409,
  );
  expect((await g.handle(resume)).status).toBe(200);
  await advance(first - begin + 3);
  await flushRecovery();
  expect(g.buy.mock.calls[0]?.[0].gtd?.shares).toBe(7.02);
  g.engine.stop();
});

it("reconciles an interrupted fixed-share reservation by USD cost and restores the exact outstanding size", async () => {
  const f = gtdFixture();
  await firstGtd(f, fixedGtd());
  const precharge = f.store.save.mock.calls.find(
    ([record]) => record && "pendingReservation" in record,
  )?.[0];
  expect(precharge).toMatchObject({ pendingReservation: { cost: 452 } });
  f.engine.shutdown();
  f.store.save(precharge!);
  const g = gtdFixture(f.store);
  await flushRecovery();
  await flushRecovery();
  await advance(1);
  expect(g.store.load()?.pendingReservation).toBeUndefined();
  expect(await g.status()).toMatchObject({
    spent: 452,
    resting: { shares: 7.02, price: 0.6 },
  });
  expect(g.buy).not.toHaveBeenCalled();
  g.engine.stop();
});

it("submits one 60 cent GTD above market with no eligible depth and records confirmed partial fills", async () => {
  const f = gtdFixture();
  f.read.mockResolvedValueOnce({ state: "live", filled: 2, paid: 1.2 });
  await firstGtd(f);
  expect(f.sent).toHaveBeenCalledOnce();
  expect(f.buy.mock.calls[0][0]).toMatchObject({
    maxPrice: 0.6,
    amount: 5,
    maxSpend: 5.26,
    gtd: { shares: 8.33, t: first },
  });
  expect(f.read.mock.calls[0][0]).toMatchObject({
    t: first,
    side: 1,
    price: 0.6,
    assetId: "111",
    shares: 8.33,
    orderId: orderHash,
  });
  expect(await f.status()).toMatchObject({
    supportsGtd: true,
    resting: { state: "live", filled: 2, paid: 1.2, until: first + 180 },
  });
  expect(f.store.load()?.gtdKey).toBeTruthy();
  expect(f.store.load()?.sessionKey).toBeUndefined();
  f.read.mockResolvedValue({ state: "closed", filled: 4.5, paid: 2.68 });
  f.stream.event("0x" + "cd".repeat(32));
  await advance(1.1);
  expect(f.read).toHaveBeenCalledOnce();
  f.stream.event(orderHash);
  await advance(0.1);
  expect((await f.status()).resting).toMatchObject({
    state: "closed",
    filled: 4.5,
    paid: 2.68,
  });
  const ledger = await import("./live-ledger");
  const statuses = await (
    await ledger.liveLedger(
      db,
      "pulse5-selfhost-owner",
      { op: "list", account: await walletTag(wallet) },
      first + 4,
    )
  ).json();
  expect(statuses).toMatchObject({
    today: 526,
    rows: [
      {
        status: "matched",
        resting: { state: "closed", filled: 4.5, paid: 2.68 },
      },
    ],
  });
  official.mockResolvedValue(new Map([[first, { side: -1 } as never]]));
  const next = await (
    await ledger.liveLedger(
      db,
      "pulse5-selfhost-owner",
      { op: "list", account: await walletTag(wallet) },
      first + 301,
    )
  ).json();
  expect(next.sequence.step).toBe(2);
  await advance(180);
  expect(f.cancel).not.toHaveBeenCalled();
  expect(f.sent).toHaveBeenCalledOnce();
  f.engine.stop();
});
it("keeps only the authorized final stake live through +180, cancels and verifies zero without a step or budget refund", async () => {
  const f = gtdFixture();
  f.cancel.mockImplementation(async () => {
    f.read.mockResolvedValue(closedGtd);
  });
  await firstGtd(f, { total: 526 });
  await advance(177.7);
  expect(f.cancel).not.toHaveBeenCalled();
  expect((await f.status()).phase).toBe("running");
  await advance(2);
  expect(f.cancel).toHaveBeenCalledExactlyOnceWith(orderHash);
  expect(f.sent).toHaveBeenCalledOnce();
  expect(await f.status()).toMatchObject({
    phase: "stopped",
    spent: 526,
    resting: { state: "closed", filled: 0 },
  });
  const log = await (
    await (
      await import("./live-ledger")
    ).liveLedger(
      db,
      "pulse5-selfhost-owner",
      { op: "list", account: await walletTag(wallet) },
      first + 302,
    )
  ).json();
  expect(log).toMatchObject({
    today: 0,
    rows: [{ status: "rejected", resting: { filled: 0, state: "closed" } }],
    sequence: { step: 1, status: "ready" },
  });
});
it.each(["stop", "pause"] as const)(
  "requests cancellation on %s and reconciles the racing partial fill",
  async (op) => {
    const f = gtdFixture();
    await firstGtd(f);
    f.read.mockResolvedValue({ state: "closed", filled: 1.5, paid: 0.9 });
    expect((await f.handle(op === "stop" ? { op } : hold)).status).toBe(200);
    expect(f.cancel).toHaveBeenCalledExactlyOnceWith(orderHash);
    await advance(2);
    expect(await orders()).toMatchObject([{ status: "matched", t: first }]);
    expect((await f.status()).resting).toMatchObject({
      state: "closed",
      filled: 1.5,
      paid: 0.9,
    });
    if (op === "stop") expect(f.signer.close).toHaveBeenCalledOnce();
    else {
      expect(f.signer.close).not.toHaveBeenCalled();
      expect((await f.status()).paused).toBe(true);
      f.engine.stop();
    }
    expect(f.sent).toHaveBeenCalledOnce();
  },
);
it("can stop while the GTD request is in flight and cancel only its actual acknowledgement", async () => {
  const f = gtdFixture();
  const pending =
    Promise.withResolvers<Awaited<ReturnType<LiveWallet["buy"]>>>();
  f.sent.mockReturnValueOnce(pending.promise);
  await firstGtd(f);
  expect(f.sent).toHaveBeenCalledOnce();
  f.engine.stop();
  expect(f.store.load()).toBeNull();
  expect(f.cancel).not.toHaveBeenCalled();
  f.read.mockResolvedValue(closedGtd);
  pending.resolve({ status: "submitted", orderId: orderHash });
  await advance(2);
  expect(f.cancel).toHaveBeenCalledExactlyOnceWith(orderHash);
  expect(f.signer.close).toHaveBeenCalledOnce();
  expect((await f.status()).phase).toBe("stopped");
  expect(await orders()).toMatchObject([{ status: "rejected" }]);
});
it.each(["paused", "live", "lost", "crashed"] as const)(
  "rejoins GTD %s after restart, never resends or sizes from a candidate alone",
  async (kind) => {
    const f = gtdFixture();
    if (kind === "lost") f.sent.mockRejectedValueOnce(new UnknownExecution());
    if (kind === "crashed")
      f.sent.mockImplementationOnce(() => new Promise(() => {}));
    await firstGtd(f);
    if (kind === "paused") await f.handle(hold);
    f.engine.shutdown();
    const g = gtdFixture(f.store);
    g.read.mockResolvedValueOnce({ state: "unavailable", filled: 0, paid: 0 });
    await advance(1);
    await flushRecovery();
    await flushRecovery();
    await advance(0.2);
    expect(g.read.mock.calls[0]?.[0]).toMatchObject({
      orderId: orderHash,
      price: 0.6,
      shares: 8.33,
    });
    expect(g.cancel).not.toHaveBeenCalled();
    expect((await orders())[0]).not.toMatchObject({ status: "matched" });
    g.cancel.mockImplementation(async () => {
      g.read.mockResolvedValue(closedGtd);
    });
    await advance(10);
    if (kind !== "paused") {
      expect(g.cancel).not.toHaveBeenCalled();
      await g.handle(hold);
      await advance(3);
    }
    expect(g.cancel).toHaveBeenCalledExactlyOnceWith(orderHash);
    expect(await orders()).toMatchObject([{ t: first, status: "rejected" }]);
    expect(g.buy).not.toHaveBeenCalled();
    expect(g.sent).not.toHaveBeenCalled();
    g.engine.stop();
  },
);
it("does not infer missing GTD fills or retry a submission when the exchange is down", async () => {
  const f = gtdFixture();
  f.read.mockRejectedValue(new Error("private upstream"));
  f.sent.mockRejectedValue(new UnknownExecution());
  await firstGtd(f);
  await advance(294);
  expect(f.sent).toHaveBeenCalledOnce();
  expect(f.cancel).not.toHaveBeenCalled();
  expect(await orders()).toMatchObject([{ status: "unknown" }]);
  expect((await f.status()).resting?.state).toBe("review");
  expect(JSON.stringify(await f.status())).not.toMatch(
    /private upstream|0xababab/,
  );
  f.engine.stop();
});
it("rejects GTD on desktop, in conflict with an extended window, and without a cancellable wallet", async () => {
  for (const local of [true, false]) {
    const f = fixture(
      "CA",
      local ? undefined : { ...runtimeFixture(), prewarm: true },
    );
    const input = await f.prepare({ limit: 6000, gtd: true });
    expect((await f.handle(input)).status).toBe(409);
    f.engine.stop();
  }
  const g = gtdFixture();
  const input = await g.prepare({ ...extended(), gtd: true });
  expect((await g.handle(input)).status).toBe(409);
  g.engine.stop();
});
it("requires explicit choice on resume, and never submits GTD at +55 or later", async () => {
  const f = gtdFixture();
  await f.start(extended());
  const paused = await (await f.handle(hold)).json();
  expect((await f.handle({ ...go(paused), gtd: true })).status).toBe(409);
  expect(
    (await f.handle({ ...go(paused), gtd: true, late: null })).status,
  ).toBe(200);
  expect((await f.status()).plan?.gtd).toBe(true);
  f.io.signal.mockImplementation(async (_db, _source, _mode, at) =>
    at < first + 55 ? null : signal(first),
  );
  await advance(first - begin + 190);
  expect(f.buy).not.toHaveBeenCalled();
  f.engine.stop();
});

it("drains a lost GTD acknowledgement even if the stop request arrived before a 20s POST timeout", async () => {
  const f = gtdFixture();
  const timeout =
    Promise.withResolvers<Awaited<ReturnType<LiveWallet["buy"]>>>();
  f.sent.mockReturnValueOnce(timeout.promise);
  await firstGtd(f);
  f.engine.stop();
  await advance(20.1);
  expect(f.signer.close).not.toHaveBeenCalled();
  f.cancel.mockImplementation(async () => {
    f.read.mockResolvedValue(closedGtd);
  });
  timeout.reject(new UnknownExecution());
  await advance(3);
  expect(f.read.mock.invocationCallOrder[0]).toBeLessThan(
    f.cancel.mock.invocationCallOrder[0],
  );
  expect(f.cancel).toHaveBeenCalledExactlyOnceWith(orderHash);
  expect(f.signer.close).toHaveBeenCalledOnce();
  expect(f.sent).toHaveBeenCalledOnce();
  expect(await orders()).toMatchObject([
    { status: "rejected", order_id: orderHash },
  ]);
});
it("does not reserve a GTD with a grant too short for reconciliation", async () => {
  const f = gtdFixture();
  const input = await f.prepare({ gtd: true });
  expect((await f.handle({ ...input, validUntil: first + 285 })).status).toBe(
    409,
  );
  expect(await orders()).toHaveLength(0);
  f.engine.stop();
});
it("distinguishes an unsigned GTD reservation at restart from a lost response", async () => {
  const f = gtdFixture();
  f.buy.mockImplementationOnce(() => new Promise(() => {}));
  await firstGtd(f);
  expect(await orders()).toMatchObject([{ status: "reserved" }]);
  expect(f.sent).not.toHaveBeenCalled();
  f.engine.shutdown();
  const g = gtdFixture(f.store);
  await advance(1);
  await flushRecovery();
  await advance(4);
  expect(await orders()).toMatchObject([{ status: "aborted" }]);
  expect((await g.status()).step).toBe(1);
  expect((await g.status()).spent).toBe(526);
  expect(g.read).not.toHaveBeenCalled();
  expect(g.sent).not.toHaveBeenCalled();
  g.engine.stop();
});
it("does not trust a separate order ID on stop until account HTTP confirms the exact order", async () => {
  const f = gtdFixture();
  f.sent.mockResolvedValueOnce({
    status: "submitted",
    orderId: "0x" + "cd".repeat(32),
  });
  f.read.mockResolvedValue({ state: "review", filled: 0, paid: 0 });
  await firstGtd(f);
  f.engine.stop();
  await advance(66);
  expect(f.cancel).not.toHaveBeenCalled();
  expect(f.signer.close).toHaveBeenCalledOnce();
  expect(await orders()).toMatchObject([{ status: "submitted" }]);
  expect((await f.status()).resting?.state).toBe("review");
});
it("a negative cancellation response or a 404 never implies zero fills", async () => {
  const f = gtdFixture();
  await firstGtd(f);
  f.read.mockResolvedValue({ state: "unavailable", filled: 0, paid: 0 });
  f.cancel.mockRejectedValue(new Error("cancel HTTP 404"));
  await f.handle(hold);
  await advance(32);
  expect(await orders()).toMatchObject([{ status: "submitted" }]);
  expect((await f.status()).resting?.state).toBe("review");
  expect(f.sent).toHaveBeenCalledOnce();
  f.engine.shutdown();
});

it("notifies the observer of an official result before a parallel signal read completes", async () => {
  const verified = vi.fn();
  const f = fixture("CA", {
    ...runtimeFixture(),
    boundary: { verified, snapshot: vi.fn() },
  });
  await f.start();
  await advance(20);
  expect(f.sent).toHaveBeenCalledOnce();
  const pending = Promise.withResolvers<ReturnType<typeof signal>>();
  f.io.signal.mockReturnValueOnce(pending.promise);
  official.mockResolvedValue(
    new Map([[first, { side: -1, start: null, end: null }]]),
  );
  await advance(293);
  expect((await f.status()).pending).toBe(true);
  expect(await orders()).toMatchObject([{ t: first, winner: -1 }]);
  expect(verified).toHaveBeenCalledExactlyOnceWith(first, -1);
  expect(f.sent).toHaveBeenCalledOnce();
  pending.resolve(signal(first + 300));
  await advance(1);
  expect(await orders()).toMatchObject([
    { t: first, winner: -1 },
    { t: first + 300, step: 2 },
  ]);
  f.engine.stop();
});

it("never releases a stake or dispatches on an early simulated win, even when diagnostics fail", async () => {
  const verified = vi.fn(() => {
    throw Error("diagnostics failed");
  });
  const snapshot = vi.fn(() => ({
    total: 1,
    compared: 0,
    agreed: 0,
    conflicts: 0,
    missed: 0,
    stream: "off" as const,
    rows: [{ t: first, predicted: 1 as const }],
  }));
  const f = fixture("CA", {
    ...runtimeFixture(),
    boundary: { verified, snapshot },
  });
  await f.start();
  await advance(322);
  expect(f.sent).toHaveBeenCalledOnce();
  expect(await orders()).toMatchObject([{ t: first, winner: null, step: 1 }]);
  expect((await f.status()).boundary?.rows[0].predicted).toBe(1);
  expect(verified).not.toHaveBeenCalled();
  official.mockResolvedValue(
    new Map([[first, { side: -1, start: null, end: null }]]),
  );
  await advance(12);
  expect(verified).toHaveBeenCalledWith(first, -1);
  expect(await orders()).toMatchObject([
    { t: first, winner: -1 },
    { t: first + 300, step: 2 },
  ]);
  snapshot.mockImplementation(() => {
    throw Error("bad diagnostic");
  });
  expect((await f.status()).phase).toBe("running");
  f.engine.stop();
});

it("enforces default 2¢ EV-Gate on v2.0 base rounds, retries when ask improves, and aborts on pre-reserve EV jump", async () => {
  const v2BaseSignal = (tSlot = first, prob = 0.64) => ({
    venue: "gate" as const,
    round: {
      t: tSlot,
      version: "2.0.0" as const,
      prob,
      score: prob,
      source: "live" as const,
      picks: {
        base: { side: 1 as const, prior: 0, need: 0.618, veto: null },
        normal: { side: 0 as const, prior: 0, need: 0.672, veto: "low_prob" },
        strict: { side: 0 as const, prior: 0, need: 0.714, veto: "low_prob" },
      },
      ai: null,
    } as unknown as Round,
  });
  const bookAt = (nowSec: number, price: number): LiveMarket => {
    const m = quote(nowSec);
    m.up.asks = [{ price, size: 100 }];
    m.down.asks = [{ price: 1 - price, size: 100 }];
    return m;
  };
  let askPrice = 0.62; // prob 0.64 vs 0.62 + fee 0.01178 = 0.63178 => edge +0.82¢ < 2¢ (skip!)
  const bookMock = vi.fn(async (nowSec: number) => bookAt(nowSec, askPrice));
  const f = fixture("CA", runtimeFixture(), {
    signal: vi.fn(async (_db, _src, _mode, nowSec) =>
      v2BaseSignal(slot(nowSec), 0.64),
    ),
    book: bookMock,
  });
  await f.start({ mode: "base", limit: 7000 });
  await advance(14);
  expect(f.sent).not.toHaveBeenCalled();
  expect(await orders()).toHaveLength(0);
  expect((await f.status()).message).toContain("EV-Gate");

  // Book improves to 0.56 (edge ~ +6.77¢ >= 2¢) inside the same opening window => executes cleanly!
  askPrice = 0.56;
  await advance(10);
  expect(f.sent).toHaveBeenCalledOnce();
  expect(await orders()).toMatchObject([
    { t: first, status: "matched", side: 1, step: 1 },
  ]);

  // Next slot: first read looks good (0.56), but pre-reserve latestBook jumps to 0.63 => aborts BEFORE reserving!
  let nextSlotReads = 0;
  bookMock.mockImplementation(async (nowSec) => {
    if (slot(nowSec) === first + 300) {
      nextSlotReads++;
      return bookAt(nowSec, nextSlotReads === 1 ? 0.56 : 0.63);
    }
    return bookAt(nowSec, 0.56);
  });
  official.mockResolvedValue(
    new Map([[first, { side: 1, start: null, end: null }]]),
  );
  await advance(300);
  expect(f.sent).toHaveBeenCalledOnce();
  expect(await orders()).toHaveLength(1);
  expect((await f.status()).message).toContain("EV-Gate");
  f.engine.stop();
});

it("rechecks net edge inside the final FOK guard even when the price still fits the cap", async () => {
  const f = fixture();
  const current = signal();
  current.round.version = "2.0.0";
  current.round.prob = 0.72;
  f.io.signal.mockResolvedValue(current);
  f.io.book.mockImplementation(async (now) => ask(now, 0.56));
  f.buy.mockImplementationOnce(async (_order, guard) => {
    await guard();
    // Still below 75¢, but 72¢ - 69¢ - 1.0695¢ no longer clears 2¢.
    f.io.book.mockImplementationOnce(async (now) => ask(now, 0.69));
    await guard();
    return f.sent();
  });
  await f.start({ mode: "strict", limit: 7500 });
  await advance(28);
  expect(f.buy).toHaveBeenCalledOnce();
  expect(f.sent).not.toHaveBeenCalled();
  expect(await orders()).toMatchObject([
    { t: first, status: "aborted", cost: 526 },
  ]);
  const state = await f.status();
  expect(state).toMatchObject({ phase: "running", spent: 526 });
  expect(state.message).toContain("EV-Gate");
  f.engine.stop();
});

it("persists custom evGate settings across pause, resume and checkpoint recovery", async () => {
  const store = runtimeFixture();
  const f = fixture("CA", store);
  const original = await f.start({
    mode: "base",
    limit: 7000,
    evGate: { enabled: true, minNetEv: 400 },
  });
  expect((await f.status()).plan?.evGate).toEqual({
    enabled: true,
    minNetEv: 400,
  });
  expect(store.load()?.plan.evGate).toEqual({ enabled: true, minNetEv: 400 });
  const pauseRes = await f.handle({
    op: "pause",
    session: (await f.status()).session!,
  });
  expect(pauseRes.status).toBe(200);
  const paused = (await pauseRes.json()) as LocalState;
  const resumeRes = await f.handle({
    op: "resume",
    session: paused.session!,
    pausedAt: paused.pausedAt!,
    confirmed: true,
    late: extended().late,
    evGate: { enabled: true, minNetEv: 300 },
  });
  expect(resumeRes.status).toBe(200);
  const resumed = (await resumeRes.json()) as LocalState;
  expect(resumed.plan?.evGate).toEqual({ enabled: true, minNetEv: 300 });
  expect(store.load()?.plan.evGate).toEqual({ enabled: true, minNetEv: 300 });
  // Adding a late window after a custom EV gate cannot change plan identity.
  const pausedAgain = await (await f.handle(hold)).json();
  f.client.refresh.mockRejectedValueOnce(new InvalidSession());
  expect((await f.handle(go(pausedAgain))).status).toBe(409);
  const ticket = await f.handle({ ...preparation, renew: true });
  expect(ticket.status).toBe(200);
  const renew = { ...original, ...(await ticket.json()), plan: resumed.plan };
  expect(
    (await f.handle({ ...renew, plan: { ...resumed.plan, evGate: undefined } }))
      .status,
  ).toBe(409);
  expect((await f.handle(renew)).status).toBe(200);
  expect(f.sent).not.toHaveBeenCalled();
  f.engine.stop();
});

function hybridFixture(prior = 0) {
  const f = gtdFixture();
  const makeV2Signal = (slotT: number, prob: number, prior = 0) => ({
    venue: "coinbase" as const,
    round: {
      t: slotT,
      version: "2.2.0" as const,
      anchor: 50_000,
      z: 0.42,
      zHyb: 0.41,
      zPhys: 0.4,
      scaleHyb: 12,
      oppWickRatio: 0.05,
      flips15: 0.35,
      slow: 10,
      correction: 0,
      prob,
      score: prob,
      features: Array(10).fill(0),
      picks: {
        base: { side: 1 as const, prior, need: 0.6 },
        normal: { side: 1 as const, prior, need: 0.66 },
        strict: { side: 1 as const, prior, need: 0.708 },
      },
      open: 50_010,
      review: null,
      proxy: null,
      end: null,
      official: null,
      ai: null,
      source: "live" as const,
    },
  });
  const bookAt = (
    nowSec: number,
    bid: number,
    askPrice: number,
  ): LiveMarket => {
    const m = quote(nowSec);
    m.up.bids = [{ price: bid, size: 100 }];
    m.up.asks = [{ price: askPrice, size: 100 }];
    m.down.bids = [{ price: +(1 - askPrice).toFixed(2), size: 100 }];
    m.down.asks = [{ price: +(1 - bid).toFixed(2), size: 100 }];
    return m;
  };
  const market = { bid: 0.72, ask: 0.74 };
  f.io.signal.mockImplementation(async (_db, _src, _mode, nowSec) =>
    makeV2Signal(slot(nowSec), 0.75, prior),
  );
  f.io.book.mockImplementation(async (nowSec) =>
    bookAt(nowSec, market.bid, market.ask),
  );

  return { ...f, market };
}
const hybrid = {
  source: "coinbase",
  mode: "base",
  limit: 7600,
  hybrid: true,
} as const;

it("routes Hybrid orders with a 45s passive lifetime, isolated hybridKey and FOK priority", async () => {
  const f = hybridFixture();
  await f.start(hybrid);
  expect((await f.status()).supportsHybrid).toBe(true);
  expect(f.store.load()?.hybridKey).toBeTruthy();
  expect(f.store.load()?.sessionKey).toBeUndefined();
  expect(f.store.load()?.gtdKey).toBeUndefined();

  // Slot 1: FOK edge at 0.74 ask is -0.85¢ < -0.5¢, passive -2¢ Maker at 0.72 (0% fee, +0.15¢) passes => routes to GTD with ~45s TTL!
  await advance(first - begin + 3);
  await flushRecovery();
  expect(f.buy).toHaveBeenCalledOnce();
  const req1 = f.buy.mock.calls[0]?.[0];
  expect(req1?.maxPrice).toBe(0.72);
  expect(req1?.gtd?.postOnly).toBe(true);
  const resting = (await f.status()).resting;
  expect(resting).toBeTruthy();
  expect(resting!.until).toBeLessThanOrEqual(first + 55);
  expect(resting!.until).toBeGreaterThanOrEqual(first + 45);

  // Verify short 45s TTL actively triggers cancelGtd before closing GTD order cleanly (zero fill -> step stays 1)
  f.read.mockResolvedValueOnce({ state: "live", filled: 0, paid: 0 });
  await advance(48);
  await flushRecovery();
  expect(f.cancel).toHaveBeenCalled();
  f.read.mockResolvedValue({ state: "closed", filled: 0, paid: 0 });
  await advance(6);
  await flushRecovery();

  // Slot 2: FOK ask drops to 0.68 -> Bayes45 edge positive => routes directly to FOK (no gtd)!
  f.market.bid = 0.66;
  f.market.ask = 0.68;
  f.sent.mockResolvedValueOnce({ status: "matched", orderId: orderHash });
  await advance(255);
  await flushRecovery();
  expect(f.buy).toHaveBeenCalledTimes(2);
  const req2 = f.buy.mock.calls[1]?.[0];
  expect(req2?.gtd).toBeUndefined();
  expect(req2?.maxPrice).toBe(0.76);
  f.engine.stop();
});

it("does not fall back to a passive order after two misses", async () => {
  const f = hybridFixture(2);
  await f.start(hybrid);
  await advance(first - begin + 20);
  await flushRecovery();
  expect(f.io.book).toHaveBeenCalled();
  expect(f.buy).not.toHaveBeenCalled();
  expect(await orders()).toEqual([]);
  expect((await f.status()).spent).toBe(0);
  f.engine.stop();
});

it("preserves an in-flight Maker cancellation deadline across restart without resending", async () => {
  const f = hybridFixture();
  expect(db.configureHybrid?.(false)).toBe(false);
  await f.start(hybrid);
  expect(db.configureHybrid?.(false)).toBe(true);
  await advance(first - begin + 4);
  await flushRecovery();
  const before = await f.status();
  const until = before.resting!.until;
  expect(until - first).toBeGreaterThanOrEqual(47);
  expect(until - first).toBeLessThanOrEqual(49);
  await advance(18);
  f.engine.shutdown();
  const resumed = gtdFixture(f.store);
  await advance(1);
  await flushRecovery();
  await flushRecovery();
  await advance(0.2);
  expect(await resumed.status()).toMatchObject({
    phase: "running",
    plan: hybrid,
    spent: before.spent,
    resting: { until, price: 0.72 },
  });
  resumed.cancel.mockImplementation(async () => {
    resumed.read.mockResolvedValue(closedGtd);
  });
  await advance(until - Date.now() / 1000 - 1);
  expect(resumed.cancel).not.toHaveBeenCalled();
  await advance(4);
  expect(resumed.cancel).toHaveBeenCalledExactlyOnceWith(orderHash);
  expect(resumed.buy).not.toHaveBeenCalled();
  expect(await orders()).toMatchObject([
    { t: first, status: "rejected", step: 1 },
  ]);
  resumed.engine.stop();
});

it("keeps a paused Maker task isolated and preserves its actual partial fill during review", async () => {
  const f = hybridFixture();
  f.read.mockResolvedValue({ state: "live", filled: 2, paid: 1.44 });
  await f.start(hybrid);
  await advance(first - begin + 4);
  await flushRecovery();
  const paused = await (await f.handle(hold)).json();
  expect(paused.planHold.reason).toBe("cancel");
  expect(f.store.load()?.hybridKey).toBeTruthy();
  expect(f.store.load()?.sessionKey).toBeUndefined();
  expect(f.store.load()?.pausedKey).toBeUndefined();
  const change = reconfigure(paused, plan());
  expect((await f.handle(change)).status).toBe(409);
  official.mockResolvedValue(new Map([[first, { side: -1 } as never]]));
  await advance(340);
  const state = await f.status();
  expect(state.planHold?.review?.filled).toBe(true);
  expect((await f.handle(reviewPaused(state, false))).status).toBe(409);
  expect((await f.handle(reviewPaused(state, true))).status).toBe(200);
  expect(await f.status()).toMatchObject({
    paused: true,
    step: 2,
    spent: paused.spent,
  });
  expect((await f.handle(change)).status).toBe(200);
  expect(f.store.load()?.hybridKey).toBeUndefined();
  expect(f.store.load()?.sessionKey).toBeTruthy();
  expect(f.sent).toHaveBeenCalledOnce();
  f.engine.stop();
});

it("rejects hybrid plus fixed shares, late entry or plain GTD before authorizing the ledger", async () => {
  const f = hybridFixture();
  const input = await f.prepare(hybrid);
  for (const plan of [
    { ...input.plan, ...fixedGtd(), gtd: undefined },
    { ...input.plan, gtd: true },
    { ...input.plan, late: extended().late },
  ])
    expect((await f.handle({ ...input, plan })).status).toBe(409);
  expect(db.configureHybrid?.(false)).toBe(false);
  expect(f.sent).not.toHaveBeenCalled();
  f.engine.stop();
});

function preOpenFixture(
  options: {
    prior?: number;
    missing?: boolean;
    asks?: number[];
    store?: ReturnType<typeof runtimeFixture> & { prewarm: boolean };
  } = {},
) {
  const store = options.store ?? { ...runtimeFixture(), prewarm: true };
  const preFeed = createPreOpenFeed({
    nowMs: () => Date.now(),
    requireDualFeed: true,
    webSocketCtor: undefined,
  });
  // Disable real network sockets in unit test
  preFeed.start = () => {};
  preFeed.stop = () => {};

  const makePrior60 = (slotT: number): Bar[] => {
    const bars: Bar[] = [];
    let px = 88_000;
    for (let i = 0; i < 60; i++) {
      const step = i % 3 === 0 ? 10 : i % 3 === 1 ? -5 : 8;
      const o = px;
      const c = px + step;
      bars.push({
        t: slotT - (61 - i) * 60,
        o,
        h: Math.max(o, c) + 6,
        l: Math.min(o, c) - 6,
        c,
        v: 20,
      });
      px = c;
    }
    return bars;
  };
  const prior60 = makePrior60(first);
  const startPx = prior60[59].c;
  const pick = { side: 0, prior: options.prior ?? 0, need: 0.6 };
  const prev = options.missing
    ? null
    : ({
        t: first - 300,
        anchor: startPx,
        source: "live",
        end: null,
        proxy: null,
        picks: { base: pick, normal: pick, strict: pick },
      } as Round);
  const read = vi.fn<NonNullable<LiveWallet["readGtd"]>>(async () => ({
    state: "live",
    filled: 0,
    paid: 0,
  }));
  const cancel = vi.fn<NonNullable<LiveWallet["cancelGtd"]>>(async () => {});
  const f = fixture("CA", store, {
    prime: async () => {},
    preOpenFeed: () => preFeed,
    preOpenContext: async (_db, targetT) =>
      targetT === first ? { bars: prior60, prev } : null,
  });
  Object.assign(f.client, { readGtd: read, cancelGtd: cancel });
  f.sent.mockResolvedValue({ status: "submitted", orderId: orderHash });
  f.buy.mockImplementation(async (req, guard, dispatch) => {
    await guard();
    await req.gtd?.beforePost(orderHash);
    await guard();
    dispatch?.();
    return f.sent();
  });
  const asks = options.asks ?? [0.73];
  let index = 0;
  f.io.book.mockImplementation(async (nowSec, _disp, _sig, _hint, targetT) => {
    const slotT = targetT ?? slot(nowSec);
    const m = quote(slotT);
    m.t = slotT;
    m.closesAt = slotT + 300;
    m.slug = "btc-updown-5m-" + slotT;
    m.now = nowSec;
    m.up.timestamp = nowSec;
    m.down.timestamp = nowSec;
    const ask = asks[Math.min(index++, asks.length - 1)];
    const bid = Number((ask - 0.01).toFixed(2));
    m.up.bids = [{ price: bid, size: 300 }];
    m.up.asks = [{ price: ask, size: 300 }];
    m.down.bids = [{ price: Number((1 - ask).toFixed(2)), size: 300 }];
    m.down.asks = [{ price: Number((1 - bid).toFixed(2)), size: 300 }];
    return m;
  });

  const run = async (override: Partial<LocalPlan> = {}) => {
    await f.start({
      source: "coinbase",
      mode: "base",
      limit: 7600,
      hybrid: true,
      preOpen: defaultPreOpenPlan("route3b"),
      ...override,
    });
    await advance(first - begin - 2.5);
    for (let i = 0; i < 58; i++) {
      const tsMs = (first - 60 + i) * 1000 + 100;
      const cbPx = startPx + (34 * (i + 1)) / 58;
      preFeed.ingestCoinbase(cbPx, tsMs);
      preFeed.ingestBinance(cbPx * 1.0012, tsMs);
    }
    preFeed.setClockSample(18, 12, "binance", Date.now());
    await advance(0.6);
    await flushRecovery();
  };
  return { ...f, run, store, read, cancel, preFeed };
}

it("executes Route-3b pre-open PostOnly GTD at t-2s with preOpenKey, SpotCancel, and prevents duplicate V2.2 fallback in the same slot", async () => {
  const f = preOpenFixture();
  const { store, preFeed, cancel } = f;
  await f.run();
  expect((await f.status()).supportsPreOpen).toBe(true);
  expect(store.load()?.preOpenKey).toBeTruthy();
  expect(store.load()?.hybridKey).toBeUndefined();
  expect(store.load()?.sessionKey).toBeUndefined();

  expect(f.buy).toHaveBeenCalledOnce();
  const req = f.buy.mock.calls[0]?.[0];
  expect(req?.preOpen).toBe(true);
  expect(req?.gtd?.postOnly).toBe(true);
  expect(req?.gtd?.preOpen).toBe(true);
  expect(req?.maxPrice).toBe(0.71);
  expect((await f.status()).resting?.until).toBe(first + 20);

  // Spot reverses by -2.5bp -> SpotCancel immediately triggers cancelGtd before t+20s!
  const anchorSpot = preFeed.latestSpot()!.price;
  preFeed.ingestCoinbase(anchorSpot * (1 - 0.00025), Date.now());
  await advance(1);
  await flushRecovery();
  expect(cancel).toHaveBeenCalledWith(orderHash);

  // Advancing past t = first + 3s must NOT place a duplicate V2.2 order on the same slot!
  await advance(5);
  await flushRecovery();
  expect(f.buy).toHaveBeenCalledOnce();
  f.engine.stop();
});

it("fails closed on pre-open clock drift >= 100ms and seamlessly falls back to V2.2_BayesRouter at t+2s", async () => {
  const store = { ...runtimeFixture(), prewarm: true };
  const preFeed = createPreOpenFeed({
    nowMs: () => Date.now(),
    requireDualFeed: false,
    webSocketCtor: undefined,
  });
  preFeed.start = () => {};
  preFeed.stop = () => {};
  // Clock unsynced (drift = 150ms >= 100ms) -> pre-open leg must fail-closed!
  preFeed.setClockSample(150, 15, "binance", (first - 2) * 1000);

  const read = vi.fn<NonNullable<LiveWallet["readGtd"]>>(async () => ({
    state: "closed",
    filled: 0,
    paid: 0,
  }));
  const cancel = vi.fn<NonNullable<LiveWallet["cancelGtd"]>>(async () => {});
  const f = fixture("CA", store, {
    prime: async () => {},
    preOpenFeed: () => preFeed,
    preOpenContext: async () => null,
  });
  Object.assign(f.client, { readGtd: read, cancelGtd: cancel });
  f.sent.mockResolvedValue({ status: "matched", orderId: orderHash });
  f.buy.mockImplementation(async (req, guard, dispatch) => {
    await guard();
    dispatch?.();
    return f.sent();
  });
  f.io.signal.mockImplementation(async (_db, _src, _mode, nowSec) => ({
    venue: "coinbase" as const,
    round: {
      t: slot(nowSec),
      version: "2.4.0" as const,
      anchor: 88_000,
      z: 0.45,
      zHyb: 0.44,
      zPhys: 0.42,
      scaleHyb: 12,
      oppWickRatio: 0.05,
      flips15: 0.3,
      slow: 10,
      correction: 0,
      prob: 0.74,
      score: 0.74,
      features: Array(10).fill(0),
      picks: {
        base: { side: 1 as const, prior: 0, need: 0.6 },
        normal: { side: 1 as const, prior: 0, need: 0.678 },
        strict: { side: 1 as const, prior: 0, need: 0.722 },
      },
      open: 88_015,
      review: null,
      proxy: null,
      end: null,
      official: null,
      ai: null,
      source: "live" as const,
    },
  }));
  f.io.book.mockImplementation(async (nowSec) => {
    const m = quote(nowSec);
    m.up.bids = [{ price: 0.65, size: 200 }];
    m.up.asks = [{ price: 0.67, size: 200 }];
    m.down.bids = [{ price: 0.33, size: 200 }];
    m.down.asks = [{ price: 0.35, size: 200 }];
    return m;
  });

  await f.start({
    source: "coinbase",
    mode: "base",
    limit: 7600,
    hybrid: true,
    preOpen: defaultPreOpenPlan("route3b"),
  });

  // At t = first - 2s: pre-open degrades due to clock drift -> zero orders yet
  await advance(first - begin - 2);
  await flushRecovery();
  expect(f.buy).toHaveBeenCalledTimes(0);

  // At t = first + 3s: V2.2_BayesRouter fallback fires FOK cleanly!
  await advance(5);
  await flushRecovery();
  expect(f.buy).toHaveBeenCalledOnce();
  const req = f.buy.mock.calls[0]?.[0];
  expect(req?.preOpen).toBeUndefined();
  expect(req?.gtd).toBeUndefined();
  f.engine.stop();
});

it("keeps the pre-open 74c sweep cap under a 76c authorization", async () => {
  const f = preOpenFixture({ asks: [0.66] });
  f.sent.mockResolvedValue({ status: "matched", orderId: orderHash });
  await f.run();
  expect(f.sent).toHaveBeenCalledOnce();
  expect(f.buy.mock.calls[0]?.[0]).toMatchObject({
    preOpen: true,
    maxPrice: 0.74,
  });
  expect(await orders()).toMatchObject([{ status: "matched", t: first }]);
  f.engine.stop();
});

it.each([
  ["missing prior", { missing: true }, undefined],
  [
    "unresolved skip after two misses (spot streak)",
    { prior: 2 },
    { ...defaultPreOpenPlan("route3b"), streakSource: "spot" as const },
  ],
  ["FOK to maker before reservation", { asks: [0.66, 0.73] }, undefined],
  ["maker price cut before reservation", { asks: [0.73, 0.72] }, undefined],
] as const)("blocks unsafe pre-open %s", async (_name, opts, preOpenOverride) => {
  const f = preOpenFixture(opts);
  await f.run(preOpenOverride ? { preOpen: preOpenOverride } : {});
  expect(f.buy).not.toHaveBeenCalled();
  expect(await orders()).toEqual([]);
  f.engine.stop();
});

it("V2.4 background fallback enforces FOK-only V2.2-T1 (no fb_gtd) and execPrior anti-streak behind preOpen", async () => {
  const store = { ...runtimeFixture(), prewarm: true };
  const preFeed = createPreOpenFeed({
    nowMs: () => Date.now(),
    requireDualFeed: false,
    webSocketCtor: undefined,
  });
  preFeed.start = () => {};
  preFeed.stop = () => {};
  // Unsynced clock -> forces pre-open degrade so post-open fallback executes
  preFeed.setClockSample(180, 30, "binance", (first - 2) * 1000);
  const read = vi.fn<NonNullable<LiveWallet["readGtd"]>>(async () => ({
    state: "closed",
    filled: 0,
    paid: 0,
  }));
  const cancel = vi.fn<NonNullable<LiveWallet["cancelGtd"]>>(async () => {});
  const f = fixture("CA", store, {
    prime: async () => {},
    preOpenFeed: () => preFeed,
    preOpenContext: async () => null,
  });
  Object.assign(f.client, { readGtd: read, cancelGtd: cancel });
  f.sent.mockResolvedValue({ status: "matched", orderId: orderHash });
  f.buy.mockImplementation(async (req, guard, dispatch) => {
    await guard();
    dispatch?.();
    return f.sent();
  });
  // Marginal EV (< 0c): would have triggered fb_gtd in v2.3 V2.2-T6, MUST skip in v2.4 V2.2-T1 FOK-only!
  f.io.signal.mockImplementation(async (_db, _src, _mode, nowSec) => ({
    venue: "coinbase" as const,
    round: {
      t: slot(nowSec),
      version: "2.4.0" as const,
      anchor: 88_000,
      z: 0.32,
      zHyb: 0.32,
      zPhys: 0.31,
      scaleHyb: 12,
      oppWickRatio: 0.05,
      flips15: 0.3,
      slow: 10,
      correction: 0,
      prob: 0.68,
      score: 0.68,
      features: Array(10).fill(0),
      picks: {
        base: { side: 1 as const, prior: 0, need: 0.6 },
        normal: { side: 1 as const, prior: 0, need: 0.678 },
        strict: { side: 0 as const, prior: 0, need: 0.722 },
      },
      open: 88_010,
      review: null,
      proxy: null,
      end: null,
      official: null,
      ai: null,
      source: "live" as const,
    },
  }));
  f.io.book.mockImplementation(async (nowSec) => {
    const m = quote(nowSec);
    m.up.bids = [{ price: 0.68, size: 200 }];
    m.up.asks = [{ price: 0.69, size: 200 }];
    m.down.bids = [{ price: 0.31, size: 200 }];
    m.down.asks = [{ price: 0.32, size: 200 }];
    return m;
  });

  await f.start({
    source: "coinbase",
    mode: "base",
    limit: 7600,
    hybrid: true,
    preOpen: defaultPreOpenPlan("route3b"),
  });

  await advance(first - begin + 3);
  await flushRecovery();
  expect(f.buy).toHaveBeenCalledTimes(0);
  f.engine.stop();
});

it("V2.4 early20s scans 1Hz across [t-20s, t-1s], fires PostOnly at t-12s on extreme breakout, SpotCancels at t-10s and locks slot silent", async () => {
  const store = { ...runtimeFixture(), prewarm: true };
  const preFeed = createPreOpenFeed({
    nowMs: () => Date.now(),
    requireDualFeed: true,
    webSocketCtor: undefined,
  });
  preFeed.start = () => {};
  preFeed.stop = () => {};

  const target = first + 300;
  const prior60: Bar[] = [];
  let pxInit = 88_000;
  for (let i = 0; i < 60; i++) {
    const step = i % 3 === 0 ? 10 : i % 3 === 1 ? -5 : 8;
    const o = pxInit;
    const c = pxInit + step;
    prior60.push({
      t: target - (61 - i) * 60,
      o,
      h: Math.max(o, c) + 6,
      l: Math.min(o, c) - 6,
      c,
      v: 20,
    });
    pxInit = c;
  }
  const startPx = prior60[59].c;
  const prevPick = { side: 0 as const, prior: 0, need: 0.6 };
  const prevRound = {
    t: target - 300,
    anchor: startPx,
    source: "live",
    end: null,
    proxy: null,
    picks: { base: prevPick, normal: prevPick, strict: prevPick },
  } as Round;

  let canceledOnExchange = false;
  const read = vi.fn<NonNullable<LiveWallet["readGtd"]>>(async () => ({
    state: canceledOnExchange ? "closed" : "live",
    filled: 0,
    paid: 0,
  }));
  const cancel = vi.fn<NonNullable<LiveWallet["cancelGtd"]>>(async () => {
    canceledOnExchange = true;
  });

  const f = fixture("CA", store, {
    prime: async () => {},
    preOpenFeed: () => preFeed,
    preOpenContext: async (_db, targetT) =>
      targetT === target ? { bars: prior60, prev: prevRound } : null,
  });
  f.io.signal.mockImplementation(
    async (_db, _src, _mode, _nowSec, report) => {
      report?.("abstain", "coinbase");
      return null;
    },
  );
  Object.assign(f.client, { readGtd: read, cancelGtd: cancel });
  f.sent.mockResolvedValue({ status: "submitted", orderId: orderHash });
  f.buy.mockImplementation(async (req, guard, dispatch) => {
    await guard();
    await req.gtd?.beforePost(orderHash);
    await guard();
    dispatch?.();
    return f.sent();
  });
  f.io.book.mockImplementation(async (nowSec, _disp, _sig, _hint, targetT) => {
    const slotT = targetT ?? slot(nowSec);
    const m = quote(slotT);
    m.t = slotT;
    m.closesAt = slotT + 300;
    m.slug = "btc-updown-5m-" + slotT;
    m.now = nowSec;
    m.up.timestamp = nowSec;
    m.down.timestamp = nowSec;
    m.up.bids = [{ price: 0.72, size: 300 }];
    m.up.asks = [{ price: 0.73, size: 300 }];
    m.down.bids = [{ price: 0.27, size: 300 }];
    m.down.asks = [{ price: 0.28, size: 300 }];
    return m;
  });

  await f.start({
    source: "coinbase",
    mode: "base",
    limit: 7600,
    hybrid: true,
    preOpen: defaultPreOpenPlan("early20s"),
  });

  await advance(target - begin - 20);
  for (let i = 0; i < 40; i++) {
    const tsMs = (target - 60 + i) * 1000 + 100;
    const cbPx = startPx + (14 * (i + 1)) / 40;
    preFeed.ingestCoinbase(cbPx, tsMs);
    preFeed.ingestBinance(cbPx * 1.0012, tsMs);
  }
  preFeed.setClockSample(12, 10, "binance", (target - 20) * 1000);
  await advance(0.2);
  await flushRecovery();
  expect(f.buy).toHaveBeenCalledTimes(0);

  for (let i = 40; i < 48; i++) {
    const tsMs = (target - 60 + i) * 1000 + 200;
    const cbPx = startPx + 14 + ((i - 39) * 22) / 8;
    preFeed.ingestCoinbase(cbPx, tsMs);
    preFeed.ingestBinance(cbPx * 1.0012, tsMs);
    preFeed.setClockSample(12, 10, "binance", tsMs);
    await advance(1.0);
  }
  await flushRecovery();
  expect(f.buy).toHaveBeenCalledOnce();
  const req = f.buy.mock.calls[0]?.[0];
  expect(req?.preOpen).toBe(true);
  expect(req?.gtd?.postOnly).toBe(true);
  expect(req?.maxPrice).toBe(0.71);

  const anchorSpot = preFeed.latestSpot()!.price;
  preFeed.ingestCoinbase(anchorSpot * (1 - 0.00025), Date.now());
  await advance(2.0);
  await flushRecovery();
  expect(cancel).toHaveBeenCalledWith(orderHash);

  for (let s = 0; s < 14; s++) {
    const px = anchorSpot + 30;
    preFeed.ingestCoinbase(px, Date.now());
    preFeed.ingestBinance(px * 1.0012, Date.now());
    await advance(1.0);
  }
  await flushRecovery();
  expect(f.buy).toHaveBeenCalledOnce();
  f.engine.stop();
});

it("rechecks the pre-open route after reservation and never retries at open", async () => {
  const f = preOpenFixture({ asks: [0.66, 0.66, 0.66, 0.73] });
  await f.run({ limit: 7400 });
  expect(f.buy).toHaveBeenCalledOnce();
  expect(f.sent).not.toHaveBeenCalled();
  expect(await orders()).toMatchObject([{ status: "aborted", t: first }]);
  await advance(8);
  expect(f.buy).toHaveBeenCalledOnce();
  expect(f.sent).not.toHaveBeenCalled();
  f.engine.stop();
});

it("stops a reserved pre-open order if signing crosses T", async () => {
  const f = preOpenFixture();
  f.buy.mockImplementation(async (req, guard, dispatch) => {
    await req.gtd?.beforePost(orderHash);
    await new Promise((r) => setTimeout(r, 2100));
    await guard();
    dispatch?.();
    return f.sent();
  });
  await f.run();
  await advance(6);
  expect(f.buy).toHaveBeenCalledOnce();
  expect(f.sent).not.toHaveBeenCalled();
  expect(await orders()).toMatchObject([{ status: "aborted", t: first }]);
  f.engine.stop();
});

it("cancels a restored pre-open GTD after checking the receipt, without a fresh TTL", async () => {
  const f = preOpenFixture();
  await f.run({ hybrid: undefined });
  expect(f.sent).toHaveBeenCalledOnce();
  const before = await f.status();
  expect(before.resting?.until).toBe(first + 20);
  f.engine.shutdown();
  const resumed = preOpenFixture({ store: f.store });
  await advance(1);
  await flushRecovery();
  await flushRecovery();
  await advance(0.3);
  expect(resumed.read).toHaveBeenCalledWith(
    expect.objectContaining({ preOpen: true, t: first, orderId: orderHash }),
  );
  expect(resumed.cancel).toHaveBeenCalledWith(orderHash);
  expect((await resumed.status()).resting?.until).toBe(first + 20);
  expect(resumed.buy).not.toHaveBeenCalled();
  resumed.engine.stop();
});

it("releases an invalid pre-open grant instead of falling back after the bell", async () => {
  const f = preOpenFixture();
  f.client.refresh.mockImplementation(async () => {
    if (Date.now() >= (first - 2) * 1000) throw new InvalidSession();
  });
  await f.run();
  await advance(6);
  expect((await f.status()).waiting).toBe("authorization");
  expect(f.store.load()?.preOpenKey).toBeUndefined();
  expect(f.buy).not.toHaveBeenCalled();
  expect(await orders()).toEqual([]);
  f.engine.stop();
});

it("does not retry a pre-open permission refusal in the ordinary opening window", async () => {
  const f = preOpenFixture();
  f.io.country.mockImplementation(async () =>
    Date.now() >= (first - 2) * 1000 ? "NZ" : "CA",
  );
  await f.run();
  await advance(6);
  expect((await f.status()).waiting).toBe("permission");
  expect(f.io.signal).not.toHaveBeenCalled();
  expect(f.buy).not.toHaveBeenCalled();
  expect(await orders()).toEqual([]);
  f.engine.stop();
});

it("rejects an old resume tab until pre-open is confirmed or explicitly removed", async () => {
  const f = preOpenFixture();
  const preOpen = defaultPreOpenPlan();
  await f.start({
    source: "coinbase",
    mode: "base",
    limit: 7600,
    hybrid: true,
    preOpen,
  });
  const paused = await (await f.handle(hold)).json();
  const resume = { ...go(paused), hybrid: true };
  expect((await f.handle(resume)).status).toBe(409);
  expect(
    (await f.handle({ ...resume, preOpen: { ...preOpen, leadSec: undefined } }))
      .status,
  ).toBe(409);
  expect(await f.status()).toMatchObject({ paused: true, plan: { preOpen } });
  expect((await f.handle({ ...resume, preOpen })).status).toBe(200);
  expect(f.store.load()?.preOpenKey).toBeTruthy();
  const again = await (await f.handle(hold)).json();
  expect((await f.handle({ ...go(again), preOpen: null })).status).toBe(200);
  expect((await f.status()).plan?.preOpen).toBeUndefined();
  expect(f.store.load()?.preOpenKey).toBeUndefined();
  expect(f.store.load()?.hybridKey).toBeTruthy();
  expect(f.buy).not.toHaveBeenCalled();
  f.engine.stop();
});

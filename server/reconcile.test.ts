import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openDatabase } from "../scripts/sqlite.mjs";
import { walletTag } from "../client/src/lib/livePlan";
import type { LiveWallet } from "../client/src/lib/liveWallet";
import { liveLedger } from "./live-ledger";
import { fetchOfficial } from "./feed";
import { reconcile } from "./reconcile";

vi.mock("./feed", () => ({ fetchOfficial: vi.fn() }));
const wallet = "0x" + "21".repeat(20);
const account = await walletTag(wallet);
const conditionId = "0x" + "ac".repeat(32);
const orderId = "0x" + "f1".repeat(32);
const owner = "private-owner";
const t = 1_800_000_000;
const order = {
  op: "reserve",
  t,
  conditionId,
  side: 1,
  price: 0.53,
  shares: 5.660377,
  cost: 325,
  daily: 1500,
  venue: "coinbase",
  mode: "normal",
  account,
  automated: true,
  step: 1,
  revision: "",
};
let db: ReturnType<typeof openDatabase>;
const verifyReceipt = vi.fn<NonNullable<LiveWallet["verifyReceipt"]>>();
const client = { wallet, verifyReceipt } as unknown as LiveWallet;
const lookup = () => reconcile(db, owner, account, client, t);
const ledger = async (input: object, at = t + 5) =>
  liveLedger(db, owner, input, at);
const list = async (at = t + 55) =>
  (await ledger({ op: "list", account }, at)).json();
async function claim(status = "submitted", id: string | null = orderId) {
  const response = await ledger(order);
  expect(response.ok).toBe(true);
  const row = await response.json();
  if (status !== "reserved")
    expect(
      (
        await ledger(
          { op: "finish", id: row.id, status, orderId: id ?? undefined },
          t + 10,
        )
      ).ok,
    ).toBe(true);
  return row.id;
}
beforeEach(() => {
  db = openDatabase();
  verifyReceipt.mockReset().mockResolvedValue("matched");
  vi.mocked(fetchOfficial).mockReset().mockResolvedValue(new Map());
});
afterEach(() => db.close());

it("only updates the exact pending receipt and preserves the full budget and slot", async () => {
  const id = await claim();
  expect(await lookup()).toBe("matched");
  expect(verifyReceipt).toHaveBeenCalledWith({
    t,
    claimed: t + 5,
    conditionId,
    orderId,
    side: 1,
    price: 0.53,
    shares: 5.660377,
    cost: 325,
  });
  expect(await list()).toMatchObject({
    rows: [{ id, status: "matched", orderId }],
    today: 325,
    sequence: { revision: id, status: "settling", step: 1 },
  });
  expect((await ledger(order)).status).toBe(409);
  expect(await lookup()).toBe("done");
  expect(verifyReceipt).toHaveBeenCalledOnce();
  vi.mocked(fetchOfficial).mockResolvedValue(
    new Map([[t, { side: -1, start: null, end: null }]]),
  );
  expect((await list(t + 301)).sequence).toMatchObject({
    status: "ready",
    step: 2,
    winner: -1,
  });
});

it("a definite non-fill keeps the same step without releasing the budget, reservation, or order ID", async () => {
  const id = await claim("unknown");
  verifyReceipt.mockResolvedValue("unfilled");
  expect(await lookup()).toBe("unfilled");
  expect(await list()).toMatchObject({
    rows: [{ id, status: "rejected", orderId }],
    today: 325,
    sequence: { status: "ready", step: 1 },
  });
  expect((await ledger(order)).status).toBe(409);
  expect(
    (await ledger({ ...order, t: t + 300, step: 2, revision: id }, t + 304))
      .status,
  ).toBe(409);
  expect(
    (await ledger({ ...order, t: t + 300, step: 1, revision: id }, t + 304)).ok,
  ).toBe(true);
  expect((await list(t + 310)).today).toBe(650);
});

it.each(["reserved", "unknown", "submitted"])(
  "never guesses a missing exchange ID on %s",
  async (status) => {
    const id = await claim(status, null);
    expect(await lookup()).toBe("review");
    expect(verifyReceipt).not.toHaveBeenCalled();
    expect(await list(t + 301)).toMatchObject({
      today: 325,
      rows: [{ id, status, assumed: true }],
      sequence: { assumed: true, canReconcile: true },
    });
  },
);

it("does not conflate another owner, account or opening with the unresolved receipt", async () => {
  await claim();
  expect(await reconcile(db, "someone-else", account, client, t)).toBe(
    "review",
  );
  expect(await reconcile(db, owner, "b".repeat(64), client, t)).toBe("review");
  expect(await reconcile(db, owner, account, client, t + 300)).toBe("review");
  expect(verifyReceipt).not.toHaveBeenCalled();
  expect((await list()).rows[0].status).toBe("submitted");
});

it("keeps assumptions and manual correction available after missing, failed or inconsistent GETs", async () => {
  const id = await claim();
  verifyReceipt.mockRejectedValueOnce(Error("private details"));
  expect(await lookup()).toBe("unavailable");
  for (const state of ["pending", "unavailable", "review"] as const) {
    verifyReceipt.mockResolvedValueOnce(state);
    expect(await lookup()).toBe(state);
  }
  expect(await list(t + 301)).toMatchObject({
    rows: [{ id, status: "submitted", assumed: true }],
    sequence: { assumed: true, canReconcile: true },
  });
  expect(
    (await ledger({ op: "reconcile", account, id, matched: false }, t + 310))
      .ok,
  ).toBe(true);
  expect(await lookup()).toBe("done");
  expect((await list(t + 315)).rows[0].status).toBe("aborted");
});

it("does not undo manual reconciliation committed while the network read was pending", async () => {
  const id = await claim();
  verifyReceipt.mockImplementationOnce(async () => {
    expect(
      (await ledger({ op: "reconcile", account, id, matched: false }, t + 310))
        .ok,
    ).toBe(true);
    return "matched";
  });
  expect(await lookup()).toBe("review");
  expect((await list(t + 315)).rows[0].status).toBe("aborted");
});

it("cannot roll back an assumed result after it has driven the next stake", async () => {
  const id = await claim();
  vi.mocked(fetchOfficial).mockResolvedValue(
    new Map([[t, { side: -1, start: null, end: null }]]),
  );
  verifyReceipt.mockImplementationOnce(async () => {
    expect((await list(t + 301)).sequence.step).toBe(2);
    expect(
      (await ledger({ ...order, t: t + 300, step: 2, revision: id }, t + 304))
        .ok,
    ).toBe(true);
    return "unfilled";
  });
  expect(await lookup()).toBe("review");
  expect(await lookup()).toBe("review");
  expect(verifyReceipt).toHaveBeenCalledOnce();
  expect(await list(t + 308)).toMatchObject({
    rows: [
      { step: 2, status: "reserved" },
      { step: 1, status: "submitted", winner: -1 },
    ],
  });
});

it("uses the same in-process exchange ID only after verifying a missing local finish", async () => {
  const id = await claim("reserved");
  verifyReceipt.mockResolvedValueOnce("pending");
  expect(await reconcile(db, owner, account, client, t, orderId)).toBe(
    "pending",
  );
  expect((await list()).rows[0]).toMatchObject({
    id,
    status: "reserved",
    orderId: null,
  });
  expect(await reconcile(db, owner, account, client, t, orderId)).toBe(
    "matched",
  );
  expect((await list()).rows[0]).toMatchObject({
    id,
    status: "matched",
    orderId,
  });
  expect((await ledger({ op: "finish", id, status: "unknown" })).status).toBe(
    409,
  );
  expect(await lookup()).toBe("done");
});

it("refuses conflicting or malformed exchange IDs before any read", async () => {
  expect(await reconcile(db, owner, account, client, t, orderId)).toBe(
    "review",
  );
  await claim();
  expect(
    await reconcile(db, owner, account, client, t, "0x" + "77".repeat(32)),
  ).toBe("review");
  expect(verifyReceipt).not.toHaveBeenCalled();
  expect((await list()).rows[0]).toMatchObject({
    orderId,
    status: "submitted",
  });
});

it("cannot overwrite a concurrent finish with a different exchange ID", async () => {
  const id = await claim("reserved");
  const other = "0x" + "11".repeat(32);
  expect(
    await reconcile(db, owner, account, client, t, "../not-an-order"),
  ).toBe("review");
  expect(verifyReceipt).not.toHaveBeenCalled();
  verifyReceipt.mockImplementationOnce(async () => {
    expect(
      (await ledger({ op: "finish", id, status: "submitted", orderId: other }))
        .ok,
    ).toBe(true);
    return "matched";
  });
  expect(await reconcile(db, owner, account, client, t, orderId)).toBe(
    "review",
  );
  expect((await list()).rows[0]).toMatchObject({
    id,
    status: "submitted",
    orderId: other,
  });
});

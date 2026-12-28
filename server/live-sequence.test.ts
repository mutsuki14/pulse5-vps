import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openDatabase } from "../scripts/sqlite.mjs";
import type { Direction } from "../shared/pulse";
import { fetchOfficial } from "./feed";
import { liveLedger } from "./live-ledger";

vi.mock("./feed", () => ({ fetchOfficial: vi.fn() }));
const official = vi.mocked(fetchOfficial);
const account = "c".repeat(64),
  other = "d".repeat(64);
const conditionId = "0x" + "a".repeat(64);
const t = Date.UTC(2026, 11, 27, 16) / 1000;
let db: ReturnType<typeof openDatabase>;
beforeEach(() => {
  db = openDatabase();
  official.mockReset().mockResolvedValue(new Map());
});
afterEach(() => db.close());
const send = (input: object, now = t + 2, owner = "alice") =>
  liveLedger(db, owner, input, now);
const list = async (now: number, who = account, owner = "alice") =>
  (await send({ op: "list", account: who }, now, owner)).json();
const manual = {
  op: "reserve",
  t,
  side: 1,
  price: 0.43,
  shares: 5,
  cost: 215,
  daily: 10000,
  venue: "gate",
  mode: "normal",
  conditionId,
};
const auto = { ...manual, automated: true, account, step: 1, revision: "" };
const reserve = (
  when: number,
  step: number,
  revision: string,
  patch: object = {},
) => send({ ...auto, t: when, step, revision, ...patch }, when + 2);
async function attempt(when = t, step = 1, revision = "", status = "matched") {
  const response = await reserve(when, step, revision);
  expect(response.status).toBe(200);
  const { id } = await response.json();
  if (status !== "reserved")
    expect((await send({ op: "finish", id, status }, when + 3)).ok).toBe(true);
  return id;
}
function resolve(when: number, side: Direction) {
  official.mockResolvedValue(
    new Map([[when, { side, start: null, end: null }]]),
  );
}

it("isolates automatic progression by owner and account but shares the owner budget and round claim", async () => {
  expect((await list(t)).sequence).toEqual({
    step: 1,
    status: "ready",
    revision: "",
  });
  const id = await attempt(t - 300);
  resolve(t - 300, -1);
  expect((await list(t, other)).sequence.revision).toBe("");
  expect((await list(t, account, "bob")).sequence.revision).toBe("");
  expect(official).not.toHaveBeenCalled();
  const { sequence, rows, today } = await list(t);
  expect(sequence).toMatchObject({
    step: 2,
    status: "ready",
    revision: id,
    winner: -1,
  });
  expect(rows[0]).toMatchObject({ step: 1, winner: -1 });
  expect(JSON.stringify(rows)).not.toContain(account);
  expect(today).toBe(0);
  expect((await send({ ...manual, automated: false })).ok).toBe(true);
  expect((await reserve(t, 2, id)).status).toBe(409);
  const next = await list(t + 300);
  expect(next.sequence).toEqual(sequence);
  expect(next.rows[0]).not.toHaveProperty("step");
  expect(await (await send({ op: "list" })).json()).not.toHaveProperty(
    "sequence",
  );
  expect((await reserve(t + 300, 2, id, { daily: 429 })).status).toBe(409);
  expect(
    (await reserve(t + 300, 1, "", { account: other, daily: 430 })).ok,
  ).toBe(true);
  expect((await list(t + 302)).sequence).toEqual(sequence);
});

it("requires the exact resolved official result, caches it, and resets on a win", async () => {
  const id = await attempt();
  expect((await list(t + 299)).sequence.status).toBe("settling");
  expect(official).not.toHaveBeenCalled();
  official.mockRejectedValueOnce(Error("offline"));
  expect((await list(t + 300)).sequence.status).toBe("settling");
  expect(official).toHaveBeenCalledWith([t], new Map([[t, conditionId]]));
  resolve(t + 300, 1);
  expect((await list(t + 302)).sequence.status).toBe("settling");
  expect((await reserve(t + 300, 2, id)).status).toBe(409);
  resolve(t, -1);
  expect((await list(t + 303)).sequence.step).toBe(2);
  resolve(t, 1);
  expect((await list(t + 304)).sequence.step).toBe(2);
  expect(official).toHaveBeenCalledTimes(3);
  expect((await reserve(t + 300, 1, id)).status).toBe(409);
  expect((await reserve(t + 300, 2, "")).status).toBe(409);
  const second = await attempt(t + 300, 2, id);
  resolve(t + 300, 1);
  expect((await list(t + 600)).sequence).toMatchObject({
    step: 1,
    status: "ready",
    revision: second,
    winner: 1,
  });
});

it.each(["reserved", "submitted", "unknown"])(
  "keeps %s live pending settlement and permits an optional correction after expiry",
  async (status) => {
    const id = await attempt(t, 1, "", status);
    const action = { op: "reconcile", account, id, matched: true };
    expect((await list(t + 299)).sequence.status).toBe("settling");
    expect((await send(action, t + 299)).status).toBe(409);
    expect((await list(t + 300)).sequence).toMatchObject({
      status: "settling",
      assumed: true,
      canReconcile: true,
      revision: id,
      step: 1,
    });
    expect(
      (await send({ op: "finish", id, status: "aborted" }, t + 300)).status,
    ).toBe(409);
    expect((await send(action, t + 300, "bob")).status).toBe(409);
    expect((await send({ ...action, matched: 1 }, t + 300)).status).toBe(400);
    expect((await send({ ...action, account: other }, t + 300)).status).toBe(
      409,
    );
    expect((await reserve(t + 300, 1, id)).status).toBe(409);
    expect(official).toHaveBeenCalledWith([t], new Map([[t, conditionId]]));
    expect((await send(action, t + 300)).ok).toBe(true);
    expect((await send({ ...action, matched: false }, t + 300)).status).toBe(
      409,
    );
    resolve(t, -1);
    expect((await list(t + 300)).sequence).toMatchObject({
      status: "ready",
      step: 2,
    });
  },
);

it("does not advance after failures or an unfilled order and still counts their spend", async () => {
  const rejected = await attempt(t, 1, "", "rejected");
  const aborted = await attempt(t + 300, 1, rejected, "aborted");
  const id = await attempt(t + 600, 1, aborted, "unknown");
  expect(
    (await send({ op: "reconcile", id, account, matched: false }, t + 900)).ok,
  ).toBe(true);
  const ledger = await list(t + 900);
  expect(ledger.today).toBe(645);
  expect(ledger.sequence).toMatchObject({
    step: 1,
    revision: id,
    status: "ready",
  });
  expect((await reserve(t + 900, 1, id, { daily: 859 })).status).toBe(409);
  expect((await reserve(t + 900, 1, aborted)).status).toBe(409);
  expect(official).not.toHaveBeenCalled();
});

it("locks after eight confirmed losses across midnight, reset is explicit and one-time", async () => {
  let revision = "";
  for (let step = 1; step <= 8; step++) {
    const at = t + (step - 5) * 300;
    revision = await attempt(at, step, revision);
    resolve(at, -1);
    const { sequence } = await list(at + 300);
    expect(sequence).toMatchObject({
      step: Math.min(step + 1, 8),
      revision,
      status: step === 8 ? "locked" : "ready",
    });
    if (step < 8)
      expect(
        (await send({ op: "reset", id: revision, account }, at + 300)).status,
      ).toBe(409);
  }
  const now = t + 1200;
  expect((await reserve(now, 1, revision)).status).toBe(409);
  expect((await reserve(now, 8, revision)).status).toBe(409);
  const action = { op: "reset", account, id: revision };
  expect((await send({ ...action, account: other }, now)).status).toBe(409);
  expect((await send(action, now, "bob")).status).toBe(409);
  expect((await send(action, now)).ok).toBe(true);
  expect((await send(action, now)).status).toBe(409);
  expect((await list(now)).sequence).toMatchObject({
    step: 1,
    revision,
    status: "ready",
  });
  expect((await reserve(now, 8, revision)).status).toBe(409);
  expect((await reserve(now, 1, "")).status).toBe(409);
  const tabs = await Promise.all([
    reserve(now, 1, revision),
    reserve(now, 1, revision),
    reserve(now + 300, 1, revision),
  ]);
  expect(tabs.filter((r) => r.ok)).toHaveLength(1);
  expect((await list(now + 302)).today).toBe(1075);
});

it("rejects malformed progression and attempts to mix manual and automatic fields", async () => {
  for (const patch of [
    { account: undefined },
    { account: "0x" + "a".repeat(40) },
    { account: account.toUpperCase() },
    { step: 0 },
    { step: 9 },
    { step: 1.5 },
    { revision: undefined },
    { revision: "bad" },
    { automated: false },
  ]) {
    expect((await send({ ...auto, ...patch })).status).toBe(400);
  }
  expect((await send({ op: "list", account: "" })).status).toBe(400);
  expect((await reserve(t, 2, "")).status).toBe(409);
  expect((await reserve(t, 1, crypto.randomUUID())).status).toBe(409);
  expect((await list(t)).today).toBe(0);
});

it("migrates a populated v4 ledger without treating prior orders as automatic", async () => {
  // Recreate only the in-memory fixture's live table in its pre-upgrade form.
  const apply = async (name: string) => {
    for (const sql of readFileSync("drizzle/" + name + ".sql", "utf8").split(
      "--> statement-breakpoint",
    ))
      await db.prepare(sql.trim()).run();
  };
  await db.prepare("DROP TABLE pulse_live_orders").run();
  await apply("0004_live");
  const id = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO pulse_live_orders(id,owner,t,side,price,shares,cost,daily,venue,mode,condition_id,status,claimed)
    VALUES (?,'alice',?,1,0.43,5,215,430,'gate','normal',?,'matched',?)`,
    )
    .bind(id, t, conditionId, t + 2)
    .run();
  await apply("0005_live_sequence");
  await apply("0006_assumed_fill");
  await apply("0007_live_cycle");
  const { sequence, today, rows } = await list(t + 300);
  expect(sequence).toEqual({ step: 1, status: "ready", revision: "" });
  expect(today).toBe(215);
  expect(rows[0]).toMatchObject({ id, status: "matched" });
  expect(rows[0]).not.toHaveProperty("step");
  expect(official).not.toHaveBeenCalled();
  expect((await reserve(t + 300, 1, "", { daily: 429 })).status).toBe(409);
  expect((await reserve(t + 300, 1, "", { daily: 430 })).ok).toBe(true);
});

it("does not replace a cached result or regress the current revision when one tab resolves late", async () => {
  const id = await attempt();
  const started = Promise.withResolvers<void>();
  const late =
    Promise.withResolvers<Awaited<ReturnType<typeof fetchOfficial>>>();
  official.mockImplementationOnce(() => {
    started.resolve();
    return late.promise;
  });
  const waiting = list(t + 300);
  await started.promise;
  resolve(t, -1);
  expect((await list(t + 301)).sequence.step).toBe(2);
  const second = await attempt(t + 300, 2, id, "reserved");
  late.resolve(new Map([[t, { side: 1, start: null, end: null }]]));
  const { rows, sequence } = await waiting;
  expect(rows[1].winner).toBe(-1);
  expect(sequence).toMatchObject({
    revision: second,
    step: 2,
    status: "settling",
  });
});

it.each(["unknown", "submitted", "reserved"])(
  "settles %s without inventing a confirmed fill or a second charge",
  async (status) => {
    const id = await attempt(t, 1, "", status);
    const pending = await list(t + 299);
    expect(pending.sequence.status).toBe("settling");
    expect(!!pending.sequence.assumed).toBe(status !== "reserved");
    expect(official).not.toHaveBeenCalled();
    expect((await reserve(t + 300, 2, id)).status).toBe(409);
    resolve(t, -1);
    const r = await list(t + 300);
    expect(r.sequence).toMatchObject({
      assumed: true,
      canReconcile: true,
      step: 2,
      status: "ready",
      winner: -1,
    });
    expect(r.rows[0]).toMatchObject({
      id,
      status,
      assumed: true,
      winner: -1,
      step: 1,
    });
    expect(r.today).toBe(215);
    resolve(t, 1);
    expect((await list(t + 301)).sequence).toEqual(r.sequence);
    expect(official).toHaveBeenCalledOnce();
    expect((await reserve(t + 300, 1, id)).status).toBe(409);
    const next = await attempt(t + 300, 2, id, status);
    expect(
      (await send({ op: "reconcile", account, id, matched: false }, t + 340))
        .status,
    ).toBe(409);
    expect((await reserve(t + 300, 2, id)).status).toBe(409);
    resolve(t + 300, 1);
    expect(await list(t + 600)).toMatchObject({
      today: 430,
      sequence: {
        assumed: true,
        step: 1,
        status: "ready",
        revision: next,
        winner: 1,
      },
    });
    const raw = await db
      .prepare(
        "SELECT status, winner, assumed_winner FROM pulse_live_orders WHERE id=?",
      )
      .bind(id)
      .first();
    expect(raw).toMatchObject({ status, winner: null, assumed_winner: -1 });
  },
);
it.each([false, true])(
  "corrects an assumption after settlement, preserving the original reservation, filled=%s",
  async (matched) => {
    const id = await attempt(t, 1, "", "unknown");
    resolve(t, -1);
    expect((await list(t + 300)).sequence.step).toBe(2);
    const req = { op: "reconcile", account, id, matched };
    expect((await send(req, t + 301)).ok).toBe(true);
    expect((await send(req, t + 302)).status).toBe(409);
    const r = await list(t + 303);
    expect(r.today).toBe(215);
    expect(r.sequence.step).toBe(matched ? 2 : 1);
    expect(r.sequence.assumed).toBeUndefined();
    expect(r.rows[0]).toMatchObject({
      status: matched ? "matched" : "aborted",
      winner: matched ? -1 : null,
    });
    expect(official).toHaveBeenCalledOnce();
    expect((await reserve(t + 300, matched ? 1 : 2, id)).status).toBe(409);
  },
);
it("does not undo an owner correction while a delayed settlement is in flight", async () => {
  const id = await attempt(t, 1, "", "submitted");
  const started = Promise.withResolvers<void>();
  const late =
    Promise.withResolvers<Awaited<ReturnType<typeof fetchOfficial>>>();
  official.mockImplementationOnce(() => {
    started.resolve();
    return late.promise;
  });
  const read = list(t + 300);
  await started.promise;
  expect(
    (await send({ op: "reconcile", id, account, matched: false }, t + 301)).ok,
  ).toBe(true);
  late.resolve(new Map([[t, { side: -1, start: null, end: null }]]));
  const data = await read;
  expect(data.sequence).toMatchObject({ step: 1, status: "ready" });
  expect(data.rows[0]).toMatchObject({ status: "aborted", winner: null });
});
it("locks a presumed eighth loss and preserves the receipt through an explicit reset", async () => {
  let revision = "";
  for (let i = 1; i <= 8; i++) {
    const at = t + (i - 1) * 300;
    revision = await attempt(at, i, revision, "unknown");
    resolve(at, -1);
    const seq = (await list(at + 300)).sequence;
    expect(seq.status).toBe(i === 8 ? "locked" : "ready");
  }
  const now = t + 2400;
  const reset = { op: "reset", account, id: revision };
  expect((await reserve(now, 1, revision)).status).toBe(409);
  expect((await send(reset, now)).ok).toBe(true);
  expect((await send(reset, now)).status).toBe(409);
  expect(
    (await send({ ...reset, op: "reconcile", matched: false }, now)).status,
  ).toBe(409);
  const after = await list(now);
  expect(after.sequence).toMatchObject({
    status: "ready",
    step: 1,
    assumed: true,
    canReconcile: false,
  });
  expect(after.rows[0]).toMatchObject({ status: "unknown", winner: -1 });
  expect((await reserve(now, 1, revision)).ok).toBe(true);
});

it.each(["matched", "unknown", "submitted", "reserved"])(
  "a confirmed cycling plan rolls over after eight %s losses without changing spend",
  async (status) => {
    let revision = "";
    for (let step = 1; step <= 8; step++) {
      const at = t + (step - 1) * 300;
      const result = await reserve(at, step, revision, {
        cycleAfterEight: true,
      });
      expect(result.ok).toBe(true);
      revision = (await result.json()).id;
      if (status !== "reserved")
        expect(
          (await send({ op: "finish", id: revision, status }, at + 3)).ok,
        ).toBe(true);
      expect((await list(at + 299)).sequence.status).toBe("settling");
      resolve(at, -1);
      const r = await list(at + 300);
      expect(r.sequence).toMatchObject({
        status: "ready",
        step: step === 8 ? 1 : step + 1,
      });
      expect(!!r.sequence.cycled).toBe(step === 8);
      expect(r.today).toBe(step * 215);
    }
    const next = t + 2400;
    expect(
      (await send({ op: "reset", account, id: revision }, next)).status,
    ).toBe(409);
    expect(
      (await reserve(next, 8, revision, { cycleAfterEight: true })).status,
    ).toBe(409);
    expect(
      (await reserve(next, 1, revision, { cycleAfterEight: true, daily: 1720 }))
        .status,
    ).toBe(409);
    const simultaneous = await Promise.all([
      reserve(next, 1, revision, { cycleAfterEight: true }),
      reserve(next, 1, revision, { cycleAfterEight: true }),
    ]);
    expect(simultaneous.filter((r) => r.ok)).toHaveLength(1);
    expect((await list(next + 5)).today).toBe(9 * 215);
  },
);
it("never treats a manual order or arbitrary string as cycle consent", async () => {
  expect((await send({ ...manual, cycleAfterEight: true })).status).toBe(400);
  expect((await send({ ...auto, cycleAfterEight: "true" })).status).toBe(400);
});

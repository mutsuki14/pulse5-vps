import { afterEach, beforeEach, expect, it } from "vitest";
import { openDatabase } from "../scripts/sqlite.mjs";
import type { OrderRow } from "../shared/live-order";
import { runStats } from "./run-stats";

const base = 1800000000;
const owner = "pulse5-selfhost-owner";
const account = "a".repeat(64);
let db: ReturnType<typeof openDatabase>;
beforeEach(() => {
  db = openDatabase();
  db.configureLateEntry(true);
});
afterEach(() => db.close());

async function add(
  slot: number,
  fields: {
    delay?: number;
    owner?: string;
    account?: string;
    step?: number;
    status?: OrderRow["status"];
    winner?: number;
    assumed?: number;
    side?: number;
    venue?: string;
    manual?: boolean;
  } = {},
) {
  const t = base + slot * 300;
  const user = fields.owner ?? owner;
  return db
    .prepare(
      `INSERT INTO pulse_live_orders
   (id,owner,t,side,price,shares,cost,daily,venue,mode,condition_id,status,claimed,account,step,winner,assumed_winner)
    VALUES (?, ?, ?, ?, 0.6,5,320,5000,?,'strict','test',?,?,?,?,?,?)`,
    )
    .bind(
      user + "-" + slot,
      user,
      t,
      fields.side ?? 1,
      fields.venue ?? "coinbase",
      fields.status ?? "matched",
      t + (fields.delay ?? 2),
      fields.manual ? null : (fields.account ?? account),
      fields.manual ? null : (fields.step ?? 1),
      fields.winner ?? null,
      fields.assumed ?? null,
    )
    .run();
}

it("uses reservation seconds, grouping all early and extended boundaries without exporting identifiers", async () => {
  const delays = [2, 29, 30, 54, 55, 89, 90, 119, 120, 179];
  for (const [i, delay] of delays.entries()) {
    await add(i, {
      delay,
      step: (i % 8) + 1,
      venue: i % 2 ? "gate" : "coinbase",
      winner: i % 2 ? -1 : 1,
    });
  }
  const result = await runStats(db, 1, base + 86400);
  expect(
    result.windows.map(({ from, until, attempts, wins }) => [
      from,
      until,
      attempts,
      wins,
    ]),
  ).toEqual([
    [2, 30, 2, 1],
    [30, 55, 2, 1],
    [55, 90, 2, 1],
    [90, 120, 2, 1],
    [120, 180, 2, 1],
  ]);
  expect(result.steps.map(({ attempts }) => attempts)).toEqual([
    2, 2, 1, 1, 1, 1, 1, 1,
  ]);
  expect(result.venues.find((v) => v.venue === "gate")).toMatchObject({
    attempts: 5,
    matched: 5,
    wins: 0,
  });
  expect(result.venues.find((v) => v.venue === "coinbase")).toMatchObject({
    attempts: 5,
    matched: 5,
    wins: 5,
  });
  expect(result.total).toEqual({
    attempts: 10,
    matched: 10,
    wins: 5,
    settled: 10,
    pending: 0,
    uncertain: 0,
    unfilled: 0,
  });
  expect(JSON.stringify(result)).not.toMatch(
    /account|aaaaaaa|owner|shares|cost|price|amount|condition_id/,
  );
});

it("keeps assumed, pending and unfilled separate from officially settled matched orders", async () => {
  await add(0, { winner: 1, side: -1 });
  await add(1, { status: "unknown", assumed: 1 });
  await add(2, { status: "submitted", assumed: -1 });
  await add(3, { status: "reserved" });
  await add(4, { status: "aborted" });
  await add(5, { status: "rejected" });
  await add(6, {});
  await add(7, { winner: -1, side: -1 });
  await add(8, { manual: true });
  await add(7, { owner: "other", winner: 1 });
  const result = await runStats(db, 1, base + 86400);
  expect(result.total).toEqual({
    attempts: 8,
    matched: 3,
    wins: 1,
    settled: 2,
    pending: 1,
    uncertain: 3,
    unfilled: 2,
  });
  expect(result.longestLoss).toBe(1);
  expect((await runStats(db, 1, base + 86400, "other")).total.wins).toBe(1);
});
it("tracks proven losing runs separately across accounts and breaks on unresolved results", async () => {
  await add(0, { winner: -1 });
  await add(1, { winner: -1, account: "b".repeat(64) });
  await add(2, { status: "aborted" });
  await add(3, { winner: -1 });
  await add(4, { status: "unknown", assumed: -1 });
  await add(5, { winner: -1 });
  await add(6, {});
  await add(7, { winner: -1 });
  expect((await runStats(db, 1, base + 86400)).longestLoss).toBe(2);
});
it.each([1, 7, 30] as const)(
  "stats cover exactly %i days [start,end), independent of slot rounding",
  async (days) => {
    const slots = days * 288;
    await add(-1);
    await add(0, { delay: 55, winner: 1 });
    await add(1);
    await add(slots, { delay: 55, winner: -1 });
    const end = base + days * 86400 + 55;
    const result = await runStats(db, days, end);
    expect(result).toMatchObject({
      days,
      start: base + 55,
      end,
      total: { attempts: 2, wins: 1 },
    });
    expect((await runStats(db, days, end - 1)).total.attempts).toBe(2);
    expect((await runStats(db, days, end + 1)).total).toMatchObject({
      attempts: 2,
      wins: 0,
    });
  },
);
it("rejects unsupported requests and does not treat read failures as an empty day", async () => {
  await expect(runStats(db, 2 as 1, base)).rejects.toThrow("范围");
  await expect(runStats(db, 1, NaN)).rejects.toThrow("范围");
  await db.prepare("DROP TABLE pulse_live_orders").run();
  await expect(runStats(db, 1, base)).rejects.toThrow();
});

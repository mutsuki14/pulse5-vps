import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openDatabase } from "../scripts/sqlite.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "pulse5-late-entry-"));
  const file = join(dir, "ledger.sqlite");
  let db;
  t.after(() => {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return () => {
    db?.close();
    db = openDatabase(file);
    return db;
  };
}

const first = 1_800_000_000;
const manual = { account: null, step: null };
async function claim(db, n, age, fields = {}) {
  const t = first + n * 300;
  const data = {
    id: "claim-" + n + "-" + age,
    owner: "test",
    t,
    side: 1,
    price: 0.6,
    shares: 5,
    cost: 320,
    daily: 2000,
    venue: "gate",
    mode: "strict",
    condition_id: "0x" + "a".repeat(64),
    status: "reserved",
    claimed: t + age,
    account: "b".repeat(64),
    step: 1,
    ...fields,
  };
  const keys = Object.keys(data);
  return db
    .prepare(
      "INSERT INTO pulse_live_orders (" +
        keys.join(",") +
        ") VALUES (" +
        keys.map(() => "?").join(",") +
        ")",
    )
    .bind(...Object.values(data))
    .run();
}

const rows = async (db) =>
  (await db.prepare("SELECT rowid, * FROM pulse_live_orders ORDER BY t").all())
    .results;
const indexes = async (db) =>
  (
    await db
      .prepare(
        `
  SELECT i.name, i."unique" AS is_unique,
         (SELECT group_concat(name, ',' ORDER BY seqno) FROM pragma_index_info(i.name)) AS columns
    FROM pragma_index_list('pulse_live_orders') i ORDER BY i.name
`,
      )
      .all()
  ).results;
const version = async (db) =>
  (await db.prepare("PRAGMA schema_version").first()).schema_version;

test("opening an old ledger never opts in, even after a restart", async (t) => {
  const reopen = fixture(t);
  let db = reopen();
  await claim(db, 0, 54);
  const schema = await version(db);
  for (let i = 0; i < 2; i++) {
    db = reopen();
    assert.equal(await db.configureLateEntry(false), false);
    assert.equal(db.configurePreOpen(false), false);
    assert.equal(await version(db), schema);
    await assert.rejects(claim(db, 1, 55), /CHECK constraint failed/);
    await assert.rejects(claim(db, 1, -2), /CHECK constraint failed/);
    assert.equal((await rows(db)).length, 1);
  }
});

for (const [firstWindow, secondWindow, age] of [
  ["configurePreOpen", "configureLateEntry", -2],
  ["configureLateEntry", "configurePreOpen", 60],
]) {
  test(
    firstWindow +
      " then " +
      secondWindow +
      " retains both windows across restarts",
    async (t) => {
      const reopen = fixture(t);
      let db = reopen();
      await claim(db, 0, 2, manual);
      const keys = await indexes(db);
      assert.equal(db[firstWindow](true), true);
      assert.equal(db[secondWindow](false), false);
      await claim(db, 1, age);
      const before = await rows(db);
      db = reopen();
      assert.equal(db[secondWindow](true), true);
      const schema = await version(db);
      db = reopen();
      for (const option of [firstWindow, secondWindow]) {
        assert.equal(db[option](false), true);
        assert.equal(db[option](true), true);
      }
      assert.equal(await version(db), schema);
      assert.deepEqual(await rows(db), before);
      assert.deepEqual(await indexes(db), keys);
      for (const invalid of [-4, -1.5, 0, 1, 180])
        await assert.rejects(claim(db, 2, invalid), /CHECK constraint failed/);
      await assert.rejects(claim(db, 2, -2, manual), /CHECK constraint failed/);
      await claim(db, 2, -3);
      await assert.rejects(claim(db, 2, 2), /UNIQUE constraint failed/);
      await claim(db, 3, -1);
      await claim(db, 4, 179);
      assert.equal(
        (await db.prepare("PRAGMA integrity_check").first()).integrity_check,
        "ok",
      );
    },
  );
}

test("an explicit upgrade preserves receipts, constraints, indexes and real late claim times", async (t) => {
  const reopen = fixture(t);
  let db = reopen();
  await claim(db, 0, 2, { ...manual, status: "rejected", finished: first + 4 });
  await claim(db, 1, 54, {
    step: 8,
    status: "matched",
    order_id: "0x" + "c".repeat(64),
    finished: first + 356,
    winner: -1,
    reset_at: first + 610,
    cycle_after_eight: 1,
  });
  await claim(db, 2, 7, {
    step: 8,
    status: "unknown",
    assumed_winner: -1,
    assumed_reset_at: first + 901,
  });
  await claim(db, 3, 11);
  const before = await rows(db);
  const keys = await indexes(db);
  assert.equal(await db.configureLateEntry(true), true);
  assert.deepEqual(await rows(db), before);
  assert.deepEqual(await indexes(db), keys);
  await assert.rejects(claim(db, 3, 55), /UNIQUE constraint failed/);
  await assert.rejects(claim(db, 4, 1), /CHECK constraint failed/);
  await assert.rejects(claim(db, 4, 180), /CHECK constraint failed/);
  await assert.rejects(claim(db, 4, 55, manual), /CHECK constraint failed/);
  await assert.rejects(
    claim(db, 4, 55, { step: 9 }),
    /CHECK constraint failed/,
  );
  await assert.rejects(
    claim(db, 4, 55, { cost: 2100 }),
    /CHECK constraint failed/,
  );
  await claim(db, 4, 54, manual);
  await claim(db, 5, 55);
  await claim(db, 6, 179);
  const schema = await version(db);
  db = reopen();
  assert.equal(await db.configureLateEntry(false), true);
  assert.equal(await db.configureLateEntry(true), true);
  assert.equal(await version(db), schema);
  assert.deepEqual(await indexes(db), keys);
  const after = await rows(db);
  assert.deepEqual(after.slice(0, before.length), before);
  assert.deepEqual(
    after.slice(-3).map((r) => r.claimed - r.t),
    [54, 55, 179],
  );
  assert.equal(
    (await db.prepare("PRAGMA integrity_check").first()).integrity_check,
    "ok",
  );
});

for (const [name, sql] of [
  ["index", "CREATE INDEX custom_index ON pulse_live_orders (order_id)"],
  [
    "trigger",
    "CREATE TRIGGER custom_trigger AFTER INSERT ON pulse_live_orders BEGIN SELECT 1; END",
  ],
  [
    "foreign key",
    "CREATE TABLE custom_notes(order_id TEXT REFERENCES pulse_live_orders(id))",
  ],
]) {
  test("refuses to discard a custom " + name + " during upgrade", async (t) => {
    const reopen = fixture(t);
    let db = reopen();
    await claim(db, 0, 53);
    await db.prepare(sql).run();
    const before = await rows(db);
    const schema = await version(db);
    assert.throws(
      () => db.configureLateEntry(true),
      /Unsupported local order schema/,
    );
    assert.throws(
      () => db.configurePreOpen(true),
      /Unsupported local order schema/,
    );
    db = reopen();
    assert.equal(await version(db), schema);
    assert.deepEqual(await rows(db), before);
    await assert.rejects(claim(db, 1, 55), /CHECK constraint failed/);
    await claim(db, 1, 54);
  });
}

test("a full SQLite database rolls back the entire upgrade and allows a later retry", async (t) => {
  const reopen = fixture(t);
  let db = reopen();
  for (let i = 0; i < 64; i++) await claim(db, i, 54);
  const before = await rows(db);
  const schema = await version(db);
  // Let SQLite allocate a table, but not enough pages to copy the full ledger.
  const pages = (await db.prepare("PRAGMA page_count").first()).page_count;
  await db.prepare("PRAGMA max_page_count=" + (pages + 2)).first();
  assert.throws(() => db.configureLateEntry(true), /database or disk is full/);
  assert.deepEqual(await rows(db), before);
  db = reopen();
  assert.equal(await version(db), schema);
  assert.equal(db.configureLateEntry(false), false);
  assert.deepEqual(await rows(db), before);
  assert.equal(db.configureLateEntry(true), true);
  assert.deepEqual(await rows(db), before);
});

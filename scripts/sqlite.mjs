// Local counterpart of the D1 calls used by the Worker. No external DB account.
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";

// Optional, local-only ledger feature. Never change the ledger on install,
// update, boot, opening the panel, or restoring a task. A confirmed start or
// resume can enable it. Older builds can read all columns and continue to
// enforce their own 55 s deadline if the program is rolled back.
function orderSchema(db) {
  return db
    .prepare(
      "SELECT type,name,sql FROM sqlite_schema WHERE tbl_name='pulse_live_orders' ORDER BY name",
    )
    .all();
}
function knownLedger() {
  // Build a reference from the shipped DDL. Don't execute schema text from
  // the live database or silently drop local additions such as triggers.
  const ref = new DatabaseSync(":memory:");
  try {
    for (const name of [
      "0004_live",
      "0005_live_sequence",
      "0006_assumed_fill",
      "0007_live_cycle",
    ])
      ref.exec(readFileSync("drizzle/" + name + ".sql", "utf8"));
    const original = orderSchema(ref);
    const sql = original.find((row) => row.type === "table").sql;
    const check = "claimed-t BETWEEN 2 AND 54";
    if (!sql.includes(check)) throw Error("Unexpected slot constraint");
    // These exact six shapes form a closed set (including legacy v2.3 -3..-1
    // pre-open ledgers so live VPS databases upgrade seamlessly to -20..-1).
    // Adding a window must not revoke an already enabled one, regardless of order.
    const variants = [
      { late: false, preOpen: false },
      { late: true, preOpen: false },
      { late: false, preOpen: "v23" },
      { late: true, preOpen: "v23" },
      { late: false, preOpen: "v24" },
      { late: true, preOpen: "v24" },
    ].map(({ late, preOpen }) => {
      const ranges = [check];
      if (late)
        ranges.push(
          "(account IS NOT NULL AND step IS NOT NULL AND typeof(claimed)='integer' AND claimed-t BETWEEN 55 AND 179)",
        );
      if (preOpen === "v23")
        ranges.push(
          "(account IS NOT NULL AND step IS NOT NULL AND typeof(claimed)='integer' AND claimed-t BETWEEN -3 AND -1)",
        );
      else if (preOpen === "v24")
        ranges.push(
          "(account IS NOT NULL AND step IS NOT NULL AND typeof(claimed)='integer' AND claimed-t BETWEEN -20 AND -1)",
        );
      const ddl = sql.replace(check, "(" + ranges.join(" OR ") + ")");
      const schema =
        !late && !preOpen
          ? original
          : original.map((row) =>
              row.type === "table"
                ? {
                    ...row,
                    sql: ddl.replace(
                      "`pulse_live_orders`",
                      '"pulse_live_orders"',
                    ),
                  }
                : row,
            );
      return { late, preOpen, ddl, schema };
    });
    const columns = ref
      .prepare("PRAGMA table_info(pulse_live_orders)")
      .all()
      .map((row) => row.name);
    return { original, variants, columns };
  } finally {
    ref.close();
  }
}
function configureOrderWindow(db, feature, confirmed) {
  const { original, variants, columns } = knownLedger();
  const current = JSON.stringify(orderSchema(db));
  const from = variants.find((v) => JSON.stringify(v.schema) === current);
  if (feature === "late" && from?.late) return true;
  if (feature === "preOpen") {
    if (from?.preOpen === "v24") return true;
    // Allow read-only recovery of existing v2.3 (-3..-1) pre-open rows on reboot;
    // an explicit confirmed start/resume upgrades seamlessly to v2.4 (-20..-1).
    if (from?.preOpen === "v23" && confirmed !== true) return true;
  }
  if (confirmed !== true) return false;
  if (!from) throw Error("Unsupported local order schema");
  const next = variants.find(
    (v) =>
      v.late === (from.late || feature === "late") &&
      v.preOpen === (feature === "preOpen" ? "v24" : from.preOpen),
  );
  db.exec("BEGIN IMMEDIATE");
  try {
    if (
      JSON.stringify(orderSchema(db)) !== current ||
      db
        .prepare(
          `SELECT 1 FROM sqlite_schema s, pragma_foreign_key_list(s.name) fk
        WHERE s.type='table' AND fk."table"='pulse_live_orders' COLLATE NOCASE LIMIT 1`,
        )
        .get()
    )
      throw Error("Unsupported local order schema");
    const list = ["rowid", ...columns].join(",");
    db.exec(next.ddl.replace("`pulse_live_orders`", '"pulse_extended_orders"'));
    db.exec(
      `INSERT INTO pulse_extended_orders (${list}) SELECT ${list} FROM pulse_live_orders`,
    );
    if (
      db
        .prepare(
          `SELECT rowid,* FROM pulse_live_orders EXCEPT SELECT rowid,* FROM pulse_extended_orders LIMIT 1`,
        )
        .get()
    )
      throw Error("Local ledger copy failed");
    db.exec(
      "DROP TABLE pulse_live_orders; ALTER TABLE pulse_extended_orders RENAME TO pulse_live_orders",
    );
    for (const row of original)
      if (row.type === "index" && row.sql) db.exec(row.sql);
    if (JSON.stringify(orderSchema(db)) !== JSON.stringify(next.schema))
      throw Error("Order constraints or indexes changed");
    db.exec("COMMIT");
    return true;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
export function openDatabase(name = ":memory:") {
  const db = new DatabaseSync(name);
  db.exec("CREATE TABLE IF NOT EXISTS applied(file TEXT PRIMARY KEY)");
  for (const file of readdirSync("drizzle")
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    if (db.prepare("SELECT 1 FROM applied WHERE file=?").get(file)) continue;
    db.exec("BEGIN");
    try {
      db.exec(readFileSync("drizzle/" + file, "utf8"));
      db.prepare("INSERT INTO applied(file) VALUES(?)").run(file);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  function statement(sql, params = []) {
    const query = db.prepare(sql);
    return {
      bind(...values) {
        return statement(sql, values);
      },
      async first() {
        return query.get(...params) ?? null;
      },
      async all() {
        return { results: query.all(...params) };
      },
      execute() {
        return { meta: query.run(...params) };
      },
      async run() {
        return this.execute();
      },
    };
  }
  return {
    prepare: statement,
    // Separate, opt-in local metadata. The core ledger can still be read
    // after a rollback and its slot, budget and time constraints are intact.
    configureGtd(confirmed) {
      if (confirmed === true)
        db.exec(`CREATE TABLE IF NOT EXISTS pulse_gtd(
        claim_id TEXT PRIMARY KEY NOT NULL,
        token TEXT NOT NULL,
        candidate TEXT,
        phase TEXT NOT NULL DEFAULT 'sending' CHECK(phase IN ('sending','live','pending','canceling','review','closed')),
        filled REAL NOT NULL DEFAULT 0 CHECK(filled>=0),
        paid REAL NOT NULL DEFAULT 0 CHECK(paid>=0)
      )`);
      return !!db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='pulse_gtd'",
        )
        .get();
    },
    // Only a confirmed hybrid plan may extend the optional GTD table.
    // Older rows and ordinary GTD orders keep their original deadline.
    configureHybrid(confirmed) {
      const columns = db.prepare("PRAGMA table_info(pulse_gtd)").all();
      const column = columns.find((c) => c.name === "cancel_at");
      if (column) return column.type === "INTEGER" && !column.notnull;
      if (confirmed !== true || !columns.length) return false;
      db.exec(
        "ALTER TABLE pulse_gtd ADD COLUMN cancel_at INTEGER CHECK(cancel_at IS NULL OR (typeof(cancel_at)='integer' AND cancel_at>0))",
      );
      return true;
    },
    configureLateEntry: (confirmed) =>
      configureOrderWindow(db, "late", confirmed),
    configurePreOpen: (confirmed) =>
      configureOrderWindow(db, "preOpen", confirmed),
    async batch(statements) {
      db.exec("BEGIN");
      try {
        const results = statements.map((s) => s.execute());
        db.exec("COMMIT");
        return results;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    close() {
      db.close();
    },
  };
}

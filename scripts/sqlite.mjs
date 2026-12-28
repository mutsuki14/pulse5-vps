// Local counterpart of the D1 calls used by the Worker. No external DB account.
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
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

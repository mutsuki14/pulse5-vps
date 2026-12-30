import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  statSync,
  chmodSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { openVault, streamCredentials } from "./vault.mjs";
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "pulse5-vault-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const key = join(dir, "credential");
  writeFileSync(key, randomBytes(32), { mode: 0o400 });
  return {
    dir,
    key,
    path: join(dir, "execution.enc"),
    vault: openVault(dir, key),
  };
}
test("persists atomic isolated records across restarts and forgets a stopped run", (t) => {
  const { dir, key, vault, path } = fixture(t);
  const run = vault("execution");
  const data = { sessionKey: "mock-session-material", spent: 512 };
  assert.equal(run.load(), null);
  run.save(data);
  const history = vault("openings");
  history.save([{ reason: "mock-history" }]);
  const historyPath = join(dir, "openings.enc");
  assert.equal(readFileSync(historyPath).includes("mock-history"), false);
  assert.deepEqual(openVault(dir, key)("openings").load(), [
    { reason: "mock-history" },
  ]);
  writeFileSync(historyPath, readFileSync(path));
  assert.throws(() => history.load());
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(readFileSync(path).includes(data.sessionKey), false);
  assert.deepEqual(openVault(dir, key)("execution").load(), data);
  writeFileSync(path + ".tmp", "interrupted");
  assert.deepEqual(openVault(dir, key)("execution").load(), data);
  assert.throws(() => run.save({ payload: "a".repeat(70000) }));
  assert.deepEqual(run.load(), data);
  run.save(null);
  assert.equal(openVault(dir, key)("execution").load(), null);
});
test("cannot load corrupt, insecure or misplaced records", (t) => {
  const { dir, key, vault, path } = fixture(t);
  const run = vault("execution");
  run.save({ id: 4 });
  const file = readFileSync(path);
  writeFileSync(join(dir, "pushplus.enc"), file, { mode: 0o600 });
  assert.throws(() => vault("pushplus").load());
  writeFileSync(path, file.subarray(0, 21));
  assert.throws(() => run.load());
  chmodSync(key, 0o644);
  assert.throws(() => openVault(dir, key));
  const symlink = key + "-link";
  symlinkSync(key, symlink);
  assert.throws(() => openVault(dir, symlink));
});

test("keeps all 72 bounded timelines encrypted without raising the signing or notification limits", (t) => {
  const { dir, key, vault } = fixture(t);
  const rows = Array.from({ length: 72 }, () => ({
    timeline: Array.from({ length: 36 }, () => ({
      at: 1797670100.123,
      text: "核".repeat(120),
      ms: 1250,
    })),
  }));
  vault("openings").save(rows);
  assert.deepEqual(openVault(dir, key)("openings").load(), rows);
  for (const kind of ["execution", "pushplus"])
    assert.throws(() => vault(kind).save(rows));
  assert.throws(() => vault("openings").save([...rows, ...rows]));
});

test("the optional stream only accepts a separate private credential file", (t) => {
  const { dir, key, vault } = fixture(t);
  const file = join(dir, "twap.json");
  assert.equal(streamCredentials(dir), undefined);
  const mock = {
    apiKey: "fake",
    secret: "test",
    passphrase: "mock",
    chainlink: "demo",
  };
  writeFileSync(file, JSON.stringify(mock), { mode: 0o600 });
  assert.deepEqual(streamCredentials(dir), mock);
  chmodSync(file, 0o644);
  assert.equal(streamCredentials(dir), null);
  chmodSync(file, 0o600);
  writeFileSync(file, JSON.stringify({ ...mock, sessionKey: "not-allowed" }));
  assert.equal(streamCredentials(dir), null);
  rmSync(file);
  symlinkSync(key, file);
  assert.equal(streamCredentials(dir), null);
  const store = vault("boundary");
  const rows = Array.from({ length: 288 }, (_, t) => ({
    t,
    start: "48000.00000000001",
    end: "48000.00000000002",
    condition: "0x" + "a".repeat(64),
  }));
  store.save(rows);
  assert.deepEqual(openVault(dir, key)("boundary").load(), rows);
  assert.equal(
    readFileSync(join(dir, "boundary.enc")).includes(rows[0].start),
    false,
  );
});

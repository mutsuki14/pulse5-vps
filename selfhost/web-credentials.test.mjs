import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { makeCredentials, createVerifier } from "./web-credentials.mjs";

const cli = fileURLToPath(new URL("./web-credentials.mjs", import.meta.url));
const user = "Demo.user_2-prod";
const secret = "mock fixture pass 🔐";
const ip = "192.0.2.17";
const saved = await makeCredentials(user, secret);

test("isolates random salts and verifies with the exact case and bytes", async () => {
  const other = await makeCredentials(user, secret);
  assert.notEqual(saved.salt, other.salt);
  assert.notEqual(saved.hash, other.hash);
  assert.deepEqual(Object.keys(saved).sort(), ["hash", "salt", "username"]);
  assert(!JSON.stringify(saved).includes(secret));
  const verify = createVerifier(JSON.parse(JSON.stringify(saved)));
  assert.equal(await verify(ip, user.toLowerCase(), secret), "invalid");
  assert.equal(await verify(ip, user, secret + " "), "invalid");
  assert.equal(await verify(ip, user, secret), "ok");
});

test("enforces login field boundaries by code point", async () => {
  for (const name of ["xy", "x".repeat(33), "name ", "abc/123", "", 42, null])
    await assert.rejects(makeCredentials(name, secret));
  for (const bad of [
    null,
    "",
    " ".repeat(16),
    "🔐".repeat(13),
    "a".repeat(129),
    secret + "\n",
    secret + "\x00",
    secret + "\ud800",
    user.toUpperCase(),
  ])
    await assert.rejects(makeCredentials(user, bad));
  await makeCredentials("a-b", "🔐".repeat(14));
  await makeCredentials("a".repeat(32), "🔐".repeat(128));
});

test("misconfigured records fail closed, without using supplied work factors", () => {
  for (const value of [
    null,
    [],
    {},
    { ...saved, username: "&" },
    { ...saved, hash: {} },
    { ...saved, salt: saved.salt.slice(1) },
    { ...saved, hash: "g".repeat(64) },
  ])
    assert.throws(() => createVerifier(value), /凭据无效/);
});

test("limits failures by source and clears successful login history", async (t) => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const verify = createVerifier(saved);
  const fail = () => verify(ip, user, "");
  for (let i = 0; i < 4; i++) assert.equal(await fail(), "invalid");
  assert.equal(await verify(ip, user, secret), "ok");
  for (let i = 0; i < 5; i++) assert.equal(await fail(), "invalid");
  assert.equal(await verify(ip, user, secret), "limited");
  assert.equal(await verify("2001:db8::1", user, secret), "ok");
  now += 599999;
  assert.equal(await fail(), "limited");
  now++;
  assert.equal(await verify(ip, user, secret), "ok");
});

test("bounds global request rate and concurrent derivations", async (t) => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const verify = createVerifier(saved);
  for (let i = 0; i < 30; i++)
    assert.equal(await verify("192.0.2." + i, user, null), "invalid");
  assert.equal(await verify("2001:db8::1", user, secret), "limited");
  now += 60000;
  const a = verify(ip, user, secret);
  const b = verify("2001:db8::2", user, secret);
  assert.equal(await verify("2001:db8::3", user, secret), "limited");
  assert.deepEqual(await Promise.all([a, b]), ["ok", "ok"]);
  assert.equal(await verify("invalid", user, secret), "limited");
});

test("CLI emits a verifier on success and only a fixed error on bad input", async () => {
  const run = (input) =>
    spawnSync(process.execPath, [cli, user], { input, encoding: "utf8" });
  const result = run(secret + "\n");
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  assert(!result.stdout.includes(secret));
  const verify = createVerifier(JSON.parse(result.stdout));
  assert.equal(await verify(ip, user, secret), "ok");
  for (const input of [
    secret + "\nsecond\n",
    "x".repeat(515),
    Buffer.from([255]),
    "short",
  ]) {
    const invalid = run(input);
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, "");
    assert.equal(
      invalid.stderr,
      "无法创建公网凭据，请核对用户名和密码格式。\n",
    );
  }
});

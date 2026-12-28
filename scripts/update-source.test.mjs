import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  checkLatest,
  downloadBundle,
  newer,
  validateTarget,
} from "../linux/update-source.mjs";

const commit = "abcd".repeat(10);
const bundle = Buffer.from("fixture");
const sha256 = createHash("sha256").update(bundle).digest("hex");
const manifest = { format: 1, version: "1.10.0", sha256, notes: "更新说明" };
const target = { commit, version: manifest.version, sha256 };

test("only newer stable numeric versions are eligible", () => {
  assert(newer("1.10.0", "1.9.99"));
  assert(newer("2.0.0", "1.100.1"));
  assert(newer("1.0.10", "1.0.9"));
  assert(!newer("2.0.0", "2.0.0"));
  assert(!newer("1.9.99", "1.10.0"));
  for (const version of [
    null,
    0,
    "1.2",
    "1.2.0-rc",
    "1.02.0",
    "1.2.3\n",
    "v1.2.3",
  ]) {
    assert(!newer(version, "0.0.0"));
    assert(!newer("2.0.0", version));
    assert(!validateTarget({ ...target, version }));
  }
});

test("pins the manifest and verified archive to a single GitHub commit", async (t) => {
  const responses = [commit + "\n", JSON.stringify(manifest), bundle];
  const request = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(responses.shift()),
  );
  const latest = await checkLatest();
  assert.deepEqual(latest, { ...target, notes: manifest.notes });
  assert.deepEqual(
    await downloadBundle({ ...latest, url: "https://example.invalid" }),
    bundle,
  );
  const calls = request.mock.calls.map((c) => c.arguments);
  const raw = `https://raw.githubusercontent.com/mutsuki14/pulse5-vps/${commit}/release/`;
  assert.deepEqual(
    calls.map(([url]) => url),
    [
      "https://api.github.com/repos/mutsuki14/pulse5-vps/commits/main",
      raw + "version.json",
      raw + "pulse5-linux.tar.gz",
    ],
  );
  assert.equal(calls[0][1].headers.accept, "application/vnd.github.sha");
  assert.equal(calls[0][1].signal, calls[1][1].signal);
  for (const [, options] of calls) {
    assert.equal(options.redirect, "error");
    assert.equal(options.credentials, "omit");
    assert(options.signal instanceof AbortSignal);
    assert(!options.headers.authorization);
  }
});

test("rejects invalid targets and never requests an arbitrary path", async (t) => {
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response("../main"),
  );
  for (const value of [
    null,
    [],
    { ...target, commit: "../main" },
    { ...target, commit: commit.toUpperCase() },
    { ...target, sha256: "a" },
    { ...target, sha256: [sha256] },
  ])
    await assert.rejects(downloadBundle(value), { code: "TARGET" });
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(checkLatest(), { code: "METADATA" });
  assert.equal(fetch.mock.callCount(), 1);
});

test("rejects malformed, oversized or incompatible release descriptions", async (t) => {
  let json;
  t.mock.method(
    globalThis,
    "fetch",
    async (url) => new Response(url.endsWith("/main") ? commit : json),
  );
  for (const change of [
    { format: 2 },
    { version: "1.2.3-alpha" },
    { sha256: null },
    { notes: "a".repeat(500) },
    { notes: null },
    { notes: "abc\u202e" },
    { url: "https://example.invalid" },
  ]) {
    json = JSON.stringify({ ...manifest, ...change });
    await assert.rejects(checkLatest(), { code: "METADATA" });
  }
  json = "invalid";
  await assert.rejects(checkLatest(), { code: "METADATA" });
  json = "a".repeat(8193);
  await assert.rejects(checkLatest(), { code: "SIZE" });
});

test("stops on wrong digest, declared size, rate limit, partial response or transport error", async (t) => {
  let response;
  t.mock.method(globalThis, "fetch", async () => {
    if (!response) throw Error("private proxy detail");
    return response;
  });
  for (const [code, options] of [
    ["INTEGRITY", {}],
    ["SIZE", { headers: { "content-length": "9999999999" } }],
    ["LIMIT", { status: 429 }],
    ["NETWORK", { status: 206 }],
    ["NETWORK", { status: 302 }],
  ]) {
    response = new Response("unexpected", options);
    await assert.rejects(downloadBundle(target), { code });
  }
  response = undefined;
  await assert.rejects(checkLatest(), {
    code: "NETWORK",
    message: "无法连接 GitHub，请稍后重试。",
  });
});

test("reads only main from the public Git ref listing when REST quota is exhausted", async (t) => {
  const packet = (s) =>
    (4 + Buffer.byteLength(s)).toString(16).padStart(4, "0") + s;
  const prefix =
    packet("# service=git-upload-pack\n") +
    "0000" +
    packet("a".repeat(40) + " HEAD\0agent=git\n");
  const main = packet(commit + " refs/heads/main\n");
  let listing = prefix + main + "0000";
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.endsWith("/commits/main"))
      return new Response("limit", { status: 403 });
    if (
      url ===
      "https://github.com/mutsuki14/pulse5-vps.git/info/refs?service=git-upload-pack"
    )
      return new Response(listing);
    if (url.endsWith("/" + commit + "/release/version.json"))
      return Response.json(manifest);
    throw Error("unexpected");
  });
  assert.deepEqual(await checkLatest(), { ...target, notes: manifest.notes });
  for (listing of [
    prefix + "0000",
    prefix + main + main,
    main.slice(0, -2),
    "<html>",
    packet(commit + " refs/heads/main-other\n"),
  ])
    await assert.rejects(checkLatest(), { code: "METADATA" });
});

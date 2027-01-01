import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { unpackBundle } from "../linux/update-unpack.mjs";

function temp(t) {
  const root = mkdtempSync(join(tmpdir(), "pulse5-unpack-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function entry(path, value = "x", type = path.endsWith("/") ? "5" : "0") {
  const body = Buffer.from(type === "5" ? "" : value);
  const h = Buffer.alloc(512);
  h.write(path);
  h.write(
    "0000644\0" +
      "0000000\0".repeat(2) +
      body.length.toString(8).padStart(11, "0") +
      "\0" +
      "15303407000\0        " +
      type,
    100,
  );
  h.write("ustar  \0", 257);
  h.write(
    h
      .reduce((n, b) => n + b, 0)
      .toString(8)
      .padStart(6, "0") + "\0 ",
    148,
  );
  return Buffer.concat([
    h,
    body,
    Buffer.alloc((512 - (body.length % 512)) % 512),
  ]);
}
const base = Buffer.concat([
  entry("./"),
  entry("./VERSION", "1.4.0\n"),
  ...[
    "app",
    "background",
    "local",
    "pushplus",
    "sqlite",
    "vault",
    "vps",
    "web-credentials",
    "web-login",
    "web",
    "worker",
  ].map((n) => entry("./" + n + ".mjs")),
  entry("./drizzle/"),
  entry("./drizzle/0000_pulse.sql"),
  entry("./public/"),
  entry("./public/pulse.png"),
  entry("./public/assets/"),
  entry("./public/assets/index-abcd.js"),
]);
const archive = (...extra) =>
  gzipSync(Buffer.concat([base, ...extra, Buffer.alloc(1024)]));
const client = entry("./update-client.mjs");
const good = archive(client);

test("extracts only readable regular files, regardless of installer umask", (t) => {
  const dest = temp(t);
  chmodSync(dest, 0o700);
  const prev = process.umask(0o077);
  try {
    unpackBundle(good, dest, "1.4.0");
  } finally {
    process.umask(prev);
  }
  assert.equal(readFileSync(join(dest, "VERSION"), "utf8"), "1.4.0\n");
  for (const path of ["", "public", "public/assets"])
    assert.equal(statSync(join(dest, path)).mode & 0o777, 0o755);
  assert.equal(
    statSync(join(dest, "public/assets/index-abcd.js")).mode & 0o777,
    0o644,
  );
});

test("rejects unsafe paths, links, special entries and collisions before writing", (t) => {
  const dest = temp(t);
  for (const path of [
    "../alias",
    "/tmp/file",
    "./../x.mjs",
    "./public//x",
    "./public/../vps.mjs",
    "./public/./x",
    "./public/a\\b",
    "./web.mjs",
    "./public/",
    "./public/b\0ignored",
  ]) {
    assert.throws(() =>
      unpackBundle(archive(client, entry(path)), dest, "1.4.0"),
    );
  }
  for (const type of ["1", "2", "3", "4", "6", "L", "S", "x", "g"]) {
    assert.throws(() =>
      unpackBundle(
        archive(client, entry("./other.mjs", "x", type)),
        dest,
        "1.4.0",
      ),
    );
  }
  assert.deepEqual(readdirSync(dest), []);
});

test("rejects corrupt, incomplete, oversized and version-mismatched packages", (t) => {
  const dest = temp(t);
  const bad = Buffer.from(client);
  bad[3] ^= 1;
  for (const input of [
    archive(),
    archive(bad),
    good.subarray(0, -6),
    archive(client, Buffer.alloc(512), client),
    gzipSync(Buffer.concat([base, client])),
    Buffer.alloc(32 * 1024 * 1024 + 1),
  ]) {
    assert.throws(() => unpackBundle(input, dest, "1.4.0"));
  }
  assert.throws(() => unpackBundle(good, dest, "1.4.1"));
  assert.deepEqual(readdirSync(dest), []);
});

test("refuses pre-existing files and symlink destinations", (t) => {
  const dest = temp(t);
  const empty = join(dest, "empty");
  mkdirSync(empty);
  const alias = join(dest, "alias");
  symlinkSync(empty, alias);
  assert.throws(() => unpackBundle(good, alias, "1.4.0"));
  assert.deepEqual(readdirSync(empty), []);
  writeFileSync(join(empty, "VERSION"), "keep");
  assert.throws(() => unpackBundle(good, empty, "1.4.0"));
  assert.equal(readFileSync(join(empty, "VERSION"), "utf8"), "keep");
});

test("committed release/pulse5-linux.tar.gz matches version.json, SHA256SUMS, LF VERSION and unpacks cleanly", (t) => {
  const manifest = JSON.parse(readFileSync("release/version.json", "utf8"));
  const rawVersion = readFileSync("release/VERSION");
  assert.ok(
    rawVersion.equals(Buffer.from(manifest.version + "\n")),
    "release/VERSION must equal '<version>\\n'",
  );
  const bundle = readFileSync("release/pulse5-linux.tar.gz");
  const digest = createHash("sha256").update(bundle).digest("hex");
  assert.equal(digest, manifest.sha256);
  assert.equal(
    readFileSync("release/SHA256SUMS", "utf8").split(/\s+/)[0],
    digest,
  );
  const dest = temp(t);
  unpackBundle(bundle, dest, manifest.version);
  assert.equal(readFileSync(join(dest, "VERSION"), "utf8"), manifest.version + "\n");
});

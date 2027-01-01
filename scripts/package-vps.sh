#!/bin/bash
set -euo pipefail
mkdir -p release
test -s dist/vps/vps.mjs
cmp dist/vps/VERSION release/VERSION

if tar --version 2>/dev/null | grep -q "GNU tar"; then
  LC_ALL=C tar --format=gnu --sort=name --owner=0 --group=0 --numeric-owner --mtime='2026-12-01 00:00Z' -C dist/vps -cf - . | gzip -n -9 > release/pulse5-linux.tar.gz
else
  # Deterministic pure-Node GNU tar writer (used when host lacks GNU tar, e.g. macOS bsdtar).
  node --input-type=module <<'TARJS'
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const root = "dist/vps";
const mtimeOct = Math.floor(Date.parse("2026-12-01T00:00:00Z") / 1000)
  .toString(8)
  .padStart(11, "0");

const entries = [{ rel: "", isDir: true }];
function walk(dirRel) {
  const full = dirRel ? join(root, dirRel) : root;
  const names = readdirSync(full).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of names) {
    const rel = dirRel ? `${dirRel}/${name}` : name;
    const st = statSync(join(root, rel));
    if (st.isDirectory()) {
      entries.push({ rel, isDir: true });
      walk(rel);
    } else if (st.isFile()) {
      entries.push({ rel, isDir: false });
    } else {
      throw Error(`Unsupported file type in dist/vps: ${rel}`);
    }
  }
}
walk("");

const blocks = [];
for (const item of entries) {
  const name = item.isDir ? (item.rel ? `./${item.rel}/` : "./") : `./${item.rel}`;
  const body = item.isDir ? Buffer.alloc(0) : readFileSync(join(root, item.rel));
  const mode = item.isDir ? "0000755" : "0000644";
  const type = item.isDir ? "5" : "0";
  const h = Buffer.alloc(512);
  if (Buffer.byteLength(name, "latin1") >= 100) {
    throw Error(`Path exceeds 99-byte GNU tar header limit: ${name}`);
  }
  h.write(name, 0, "latin1");
  h.write(
    `${mode}\x000000000\x000000000\x00${body.length.toString(8).padStart(11, "0")}\x00${mtimeOct}\x00        ${type}`,
    100,
    "latin1",
  );
  h.write("ustar  \x00", 257, "latin1");
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i];
  h.write(`${sum.toString(8).padStart(6, "0")}\x00 `, 148, "ascii");
  blocks.push(h);
  if (body.length > 0) {
    blocks.push(body);
    const pad = (512 - (body.length % 512)) % 512;
    if (pad > 0) blocks.push(Buffer.alloc(pad));
  }
}
blocks.push(Buffer.alloc(1024));
const gz = gzipSync(Buffer.concat(blocks), { level: 9 });
// Match `gzip -n`: zero mtime bytes (4..7) for reproducible digest.
gz[4] = gz[5] = gz[6] = gz[7] = 0;
writeFileSync("release/pulse5-linux.tar.gz", gz);
TARJS
fi

sha256sum release/pulse5-linux.tar.gz > release/SHA256SUMS

node --input-type=module <<'JS'
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateTarget } from "./linux/update-source.mjs";
import { unpackBundle } from "./linux/update-unpack.mjs";

const rawVersion = readFileSync("release/VERSION");
const version = rawVersion.toString("utf8").trim();
if (!rawVersion.equals(Buffer.from(version + "\n"))) {
  throw Error("release/VERSION must equal exact '<semver>\\n' (LF terminated)");
}
const bundle = readFileSync("release/pulse5-linux.tar.gz");
const computedSha = createHash("sha256").update(bundle).digest("hex");
const sha256 = readFileSync("release/SHA256SUMS", "utf8").split(/\s+/)[0];
if (sha256 !== computedSha) {
  throw Error("release/SHA256SUMS does not match release/pulse5-linux.tar.gz");
}
const notes = readFileSync("release/notes.txt", "utf8").trim();
if (
  !validateTarget({ version, sha256, commit: "0".repeat(40) }) ||
  [...notes].length >= 500
) {
  throw Error("Invalid version metadata");
}
writeFileSync(
  "release/version.json",
  JSON.stringify({ format: 1, version, sha256, notes }, null, 2) + "\n",
);

// Real updater parser self-check: guarantees VPS update-prepare.mjs / unpackBundle()
// will accept this tarball (catches VERSION newline, tar header, required files, etc.).
const verifyDir = mkdtempSync(join(tmpdir(), "pulse5-pkg-verify-"));
try {
  unpackBundle(bundle, verifyDir, version);
  const extractedVersion = readFileSync(join(verifyDir, "VERSION"));
  if (!extractedVersion.equals(Buffer.from(version + "\n"))) {
    throw Error("Extracted VERSION mismatch");
  }
} finally {
  rmSync(verifyDir, { recursive: true, force: true });
}
JS

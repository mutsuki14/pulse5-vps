// The update format is deliberately narrower than general-purpose tar. Parse
// the entire archive before writing, and never apply its ownership or modes.
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";

const required = [
  "app.mjs",
  "background.mjs",
  "local.mjs",
  "pushplus.mjs",
  "sqlite.mjs",
  "update-client.mjs",
  "vault.mjs",
  "vps.mjs",
  "web-credentials.mjs",
  "web-login.mjs",
  "web.mjs",
  "worker.mjs",
  "drizzle/0000_pulse.sql",
  "public/pulse.png",
];
const folders = new Set(["", "drizzle", "licenses", "public", "public/assets"]);
const zero = (bytes) => bytes.every((b) => b === 0);
function check(ok) {
  if (!ok) throw Error("更新包结构或版本无效。");
}

function header(h) {
  // GNU tar --numeric-owner --owner=0 --group=0. No extensions, long
  // names, links, sparse files, devices, non-ASCII, or base-256 sizes.
  const nameEnd = h.indexOf(0);
  check(nameEnd > 0 && nameEnd < 100 && zero(h.subarray(nameEnd, 100)));
  check(
    /^[0-7]{7}\0(?:0{7}\0){2}[0-7]{11}\0[0-7]{11}\0[0-7]{6}\0 [05]$/.test(
      h.toString("latin1", 100, 157),
    ),
  );
  check(
    zero(h.subarray(157, 257)) &&
      h.toString("latin1", 257, 265) === "ustar  \0" &&
      zero(h.subarray(265)),
  );
  let sum = 8 * 32;
  for (let i = 0; i < 512; i++) if (i < 148 || i >= 156) sum += h[i];
  check(sum === parseInt(h.toString("ascii", 148, 154), 8));
  const size = parseInt(h.toString("ascii", 124, 135), 8);
  const directory = h[156] === 53;
  const raw = h.toString("latin1", 0, nameEnd);
  check(raw.startsWith("./") && raw.endsWith("/") === directory);
  const path = raw.slice(2, directory ? -1 : undefined);
  if (directory)
    check(size === 0 && folders.has(path) && (path || raw === "./"));
  else
    check(
      path === ".gitignore" ||
        path === "VERSION" ||
        path === "download-runtime" ||
        /^[A-Za-z0-9_-]+\.mjs$/.test(path) ||
        /^(?:drizzle|licenses|public|public\/assets)\/[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(
          path,
        ),
    );
  return { path, size, directory };
}

export function unpackBundle(buffer, dest, version) {
  check(Buffer.isBuffer(buffer) && buffer.length <= 32 * 1024 * 1024);
  check(typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version));
  check(lstatSync(dest).isDirectory() && !readdirSync(dest).length);
  const data = gunzipSync(buffer, { maxOutputLength: 128 * 1024 * 1024 });
  check(data.length % 512 === 0);
  const files = new Map();
  let pos = 0;
  while (pos < data.length && data[pos] !== 0) {
    check(files.size < 1024);
    const { path, size, directory } = header(data.subarray(pos, pos + 512));
    check(!files.has(path));
    const parent = dirname(path);
    check(
      files.size === 0
        ? path === ""
        : files.get(parent === "." ? "" : parent) === null,
    );
    pos += 512;
    const end = pos + size,
      next = pos + Math.ceil(size / 512) * 512;
    check(next <= data.length && zero(data.subarray(end, next)));
    files.set(path, directory ? null : data.subarray(pos, end));
    pos = next;
  }
  check(data.length >= pos + 1024 && zero(data.subarray(pos)));
  check(files.get("VERSION")?.equals(Buffer.from(version + "\n")));
  for (const name of required) check(files.get(name)?.length);
  check(
    [...files.keys()].some(
      (name) =>
        /^public\/assets\/index-[\w-]+\.js$/.test(name) &&
        files.get(name).length,
    ),
  );

  for (const [path, bytes] of files) {
    const target = join(dest, path);
    if (bytes === null) {
      if (path) mkdirSync(target, { mode: 0o755 });
      chmodSync(target, 0o755);
    } else {
      writeFileSync(target, bytes, { flag: "wx", mode: 0o644, flush: true });
      chmodSync(target, 0o644);
    }
  }
}

// Public management login. Only the administrator CLI creates password records.
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { promisify } from "node:util";
import { isUtf8 } from "node:buffer";

const derive = promisify(scrypt);
// OWASP Password Storage Cheat Sheet, scrypt 32 MiB profile.
// These parameters are fixed in code, never supplied by the credential file.
const cost = { N: 32768, r: 8, p: 3, maxmem: 48 * 1024 * 1024 };
const usernameValid = (value) =>
  typeof value === "string" && /^[A-Za-z0-9_.-]{3,32}$/.test(value);

function passwordValid(value) {
  if (
    typeof value !== "string" ||
    value.length < 14 ||
    value.length > 256 ||
    !value.isWellFormed() ||
    /\p{Cc}/u.test(value) ||
    !value.trim()
  )
    return false;
  const length = Array.from(value).length;
  return length >= 14 && length <= 128;
}

export async function makeCredentials(username, password) {
  if (
    !usernameValid(username) ||
    !passwordValid(password) ||
    password.trim().toLowerCase() === username.toLowerCase()
  )
    throw Error("请检查用户名和密码格式");
  const salt = randomBytes(16);
  const hash = await derive(password, salt, 32, cost);
  return { username, salt: salt.toString("hex"), hash: hash.toString("hex") };
}

const padded = (username) => {
  const bytes = Buffer.alloc(32);
  bytes.write(username, "ascii");
  return bytes;
};

const minute = 60_000;
const maxSources = 512;

// One verifier per gateway. Use the direct TLS peer address, never a header.
export function createVerifier(saved) {
  if (
    !saved ||
    typeof saved !== "object" ||
    Array.isArray(saved) ||
    !usernameValid(saved.username) ||
    typeof saved.salt !== "string" ||
    !/^[a-f0-9]{32}$/.test(saved.salt) ||
    typeof saved.hash !== "string" ||
    !/^[a-f0-9]{64}$/.test(saved.hash)
  )
    throw Error("公网登录凭据无效");
  const name = padded(saved.username);
  const salt = Buffer.from(saved.salt, "hex");
  const hash = Buffer.from(saved.hash, "hex");
  const failures = new Map();
  let attempts = [];
  let active = 0;
  return async function verify(ip, username, password) {
    if (active >= 2 || typeof ip !== "string" || ip.length > 64 || !isIP(ip))
      return "limited";
    const now = performance.now();
    attempts = attempts.filter((t) => now - t < minute);
    if (attempts.length >= 30) return "limited";
    for (const [source, entries] of failures) {
      while (entries.length && now - entries[0] >= 10 * minute) entries.shift();
      if (!entries.length) failures.delete(source);
    }
    const entries = failures.get(ip) ?? [];
    if (entries.length >= 5 || (!entries.length && failures.size >= maxSources))
      return "limited";

    // Charge attempts before any await, including malformed forms. No queued
    // password jobs may build up while another request is being verified.
    attempts.push(now);
    failures.set(ip, entries);
    entries.push(now);
    if (!usernameValid(username) || !passwordValid(password)) return "invalid";

    active++;
    try {
      const candidate = await derive(password, salt, hash.length, cost);
      const sameName = timingSafeEqual(name, padded(username));
      const samePassword = timingSafeEqual(hash, candidate);
      if (!sameName || !samePassword) return "invalid";
      failures.delete(ip);
      return "ok";
    } catch {
      return "limited";
    } finally {
      active--;
    }
  };
}

async function main() {
  // The caller prompts without echo and pipes exactly one line. Credentials
  // must never be passed through argv, environment variables, or a log.
  if (process.argv.length !== 3 || process.stdin.isTTY) throw Error();
  const chunks = [];
  let total = 0;
  for await (const bytes of process.stdin) {
    total += bytes.length;
    if (total > 514) throw Error();
    chunks.push(bytes);
  }
  const raw = Buffer.concat(chunks);
  if (!isUtf8(raw)) throw Error();
  const password = raw.toString("utf8").replace(/\r?\n$/, "");
  raw.fill(0);
  const record = await makeCredentials(process.argv[2], password);
  process.stdout.write(JSON.stringify(record) + "\n");
}
if (import.meta.main)
  main().catch(() => {
    process.stderr.write("无法创建公网凭据，请核对用户名和密码格式。\n");
    process.exitCode = 1;
  });

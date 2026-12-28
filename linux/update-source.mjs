// Resolve main once. Both the manifest and bundle must come from that commit.
import { createHash } from "node:crypto";

const repo = "mutsuki14/pulse5-vps";
const head = `https://api.github.com/repos/${repo}/commits/main`;
const release = (sha) =>
  `https://raw.githubusercontent.com/${repo}/${sha}/release/`;
const versionOK = (v) =>
  typeof v === "string" &&
  /^(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}$/.test(v);
const commitOK = (v) => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);

export function newer(version, current) {
  if (!versionOK(version) || !versionOK(current)) return false;
  const a = version.split(".").map(Number);
  const b = current.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

export function validateTarget(input) {
  return (
    input !== null &&
    typeof input === "object" &&
    !Array.isArray(input) &&
    versionOK(input.version) &&
    commitOK(input.commit) &&
    typeof input.sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(input.sha256)
  );
}

const failure = (code, message) => Object.assign(new Error(message), { code });
const network = () => failure("NETWORK", "无法连接 GitHub，请稍后重试。");
const size = () => failure("SIZE", "GitHub 更新文件超出大小限制。");
const metadata = () => failure("METADATA", "GitHub 版本信息无效。");

async function read(url, max, signal, accept = "application/octet-stream") {
  const res = await fetch(url, {
    signal,
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
    headers: {
      accept,
      "accept-encoding": "identity",
      "user-agent": "Pulse5-VPS",
    },
  }).catch(() => {
    throw network();
  });
  if (
    res.status !== 200 ||
    !res.body ||
    Number(res.headers.get("content-length")) > max
  ) {
    await res.body?.cancel().catch(() => {});
    if (res.status === 429 || res.status === 403)
      throw failure("LIMIT", "GitHub 暂时限制了访问，请稍后重试。");
    if (res.status !== 200 || !res.body) throw network();
    throw size();
  }
  // Enforce the cap even for chunked bodies without Content-Length.
  const data = Buffer.alloc(max);
  let length = 0;
  try {
    for await (const part of res.body) {
      length += part.length;
      if (length > max) break;
      data.set(part, length - part.length);
    }
  } catch {
    throw network();
  }
  if (length > max) throw size();
  return data.subarray(0, length);
}

export async function checkLatest() {
  const signal = AbortSignal.timeout(15_000);
  const id = await read(head, 128, signal, "application/vnd.github.sha");
  const commit = id.toString("utf8").trim();
  if (!commitOK(commit)) throw metadata();
  const bytes = await read(release(commit) + "version.json", 8192, signal);
  let manifest;
  try {
    manifest = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch {
    throw metadata();
  }
  if (
    manifest?.format !== 1 ||
    Object.keys(manifest).sort().join(",") !== "format,notes,sha256,version"
  )
    throw metadata();
  const { version, sha256, notes } = manifest;
  const latest = { version, commit, sha256, notes };
  if (
    !validateTarget(latest) ||
    typeof notes !== "string" ||
    !notes.isWellFormed() ||
    Array.from(notes).length >= 500 ||
    /[\p{Cc}\p{Bidi_Control}]/u.test(notes.replace(/[\n\t]/g, ""))
  )
    throw metadata();
  return latest;
}

// Supply the trusted checkLatest() result, never a web request body.
export async function downloadBundle(latest) {
  if (!validateTarget(latest)) throw failure("TARGET", "更新目标无效。");
  const bytes = await read(
    release(latest.commit) + "pulse5-linux.tar.gz",
    32 * 1024 * 1024,
    AbortSignal.timeout(120_000),
  );
  if (
    !bytes.length ||
    createHash("sha256").update(bytes).digest("hex") !== latest.sha256
  )
    throw failure("INTEGRITY", "更新包 SHA-256 校验失败。");
  return bytes;
}

import type { D1 } from "./db";
import { testDecision } from "./decision";
import { seconds } from "../shared/pulse";

type GeminiEnv = {
  DB: D1;
  PULSE_OWNER_EMAIL?: string;
  PULSE_GEMINI_WRAP_KEY?: string;
  GEMINI_API_KEY?: string;
};
type RecordInfo = { saved: number; verified: number };
const encoder = new TextEncoder();
const headers = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};
function fail(error: string, status = 400) {
  return Response.json({ error }, { status, headers });
}

// These headers are supplied by Sites after sign-in. Service access alone
// cannot configure a key or spend the owner's quota.
export function geminiOwner(req: Request, env: GeminiEnv) {
  const expected = env.PULSE_OWNER_EMAIL?.trim().toLowerCase();
  const id = req.headers.get("oai-authenticated-user-id")?.trim();
  const email = req.headers
    .get("oai-authenticated-user-email")
    ?.trim()
    .toLowerCase();
  return expected && id && email === expected ? id : null;
}
const secret = (env: GeminiEnv) => env.GEMINI_API_KEY?.trim() || "";
function canSave(env: GeminiEnv) {
  return /^[0-9a-f]{64}$/.test(env.PULSE_GEMINI_WRAP_KEY ?? "");
}

async function wrappingKey(env: GeminiEnv) {
  if (!canSave(env)) throw Error("No wrapping key");
  const raw = Uint8Array.from(
    env.PULSE_GEMINI_WRAP_KEY!.match(/../g)!,
    (pair) => parseInt(pair, 16),
  );
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}
function params(iv: Uint8Array<ArrayBuffer>, owner: string) {
  return {
    name: "AES-GCM",
    iv,
    additionalData: encoder.encode("pulse5/gemini/v1/" + owner),
  };
}
async function seal(env: GeminiEnv, owner: string, value: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = await crypto.subtle.encrypt(
    params(iv, owner),
    await wrappingKey(env),
    encoder.encode(value),
  );
  return btoa(String.fromCharCode(...iv, ...new Uint8Array(bytes)));
}
async function storedInfo(env: GeminiEnv, owner: string) {
  return env.DB.prepare(
    "SELECT box IS NOT NULL AS saved,verified FROM pulse_gemini WHERE owner=?",
  )
    .bind(owner)
    .first<RecordInfo>();
}
export async function hasGemini(env: GeminiEnv, owner: string | null) {
  if (!owner) return false;
  return (
    !!secret(env) || (canSave(env) && !!(await storedInfo(env, owner))?.saved)
  );
}
export async function geminiKey(env: GeminiEnv, owner: string) {
  if (secret(env)) return secret(env);
  const row = await env.DB.prepare("SELECT box FROM pulse_gemini WHERE owner=?")
    .bind(owner)
    .first<{ box: string | null }>();
  if (!row?.box) return null;
  const bytes = Uint8Array.from(atob(row.box), (c) => c.charCodeAt(0));
  const plain = await crypto.subtle.decrypt(
    params(bytes.slice(0, 12), owner),
    await wrappingKey(env),
    bytes.slice(12),
  );
  return new TextDecoder().decode(plain);
}
async function status(env: GeminiEnv, owner: string) {
  const row = await storedInfo(env, owner);
  const source = secret(env) ? "env" : row?.saved ? "saved" : "none";
  return Response.json(
    {
      source,
      canSave: !secret(env) && canSave(env),
      verifiedAt: source === "env" && row?.saved ? null : row?.verified || null,
    },
    { headers },
  );
}

export async function manageGemini(req: Request, env: GeminiEnv) {
  const owner = geminiOwner(req, env);
  const url = new URL(req.url);
  if (!owner || url.protocol !== "https:") return fail("forbidden", 403);
  try {
    if (req.method === "GET") return await status(env, owner);
    if (
      req.method !== "POST" ||
      req.headers.get("Origin") !== url.origin ||
      req.headers.get("X-Pulse5") !== "1" ||
      req.headers.get("sec-fetch-site") === "cross-site"
    )
      return fail("forbidden", 403);
    if (
      !/^application\/json(?:\s*;|$)/i.test(
        req.headers.get("content-type") ?? "",
      ) ||
      Number(req.headers.get("content-length")) > 2048
    )
      return fail("invalid");
    const payload = (await req.json().catch(() => null)) as {
      action?: unknown;
      key?: unknown;
    } | null;
    const action = payload?.action;
    if (action === "disconnect") {
      if (secret(env)) return fail("conflict", 409);
      await env.DB.prepare("DELETE FROM pulse_gemini WHERE owner=?")
        .bind(owner)
        .run();
      return await status(env, owner);
    }
    if (action !== "connect" && action !== "test") return fail("invalid");
    if (action === "connect" && secret(env)) return fail("conflict", 409);
    if (action === "connect" && !canSave(env)) return fail("storage", 503);
    const key =
      action === "connect"
        ? typeof payload?.key === "string"
          ? payload.key.trim()
          : ""
        : await geminiKey(env, owner);
    if (!key && action === "test") return fail("missing", 412);
    if (!key || !/^[!-~]{20,512}$/.test(key)) return fail("invalid");
    // A single test request may incur a charge. No automatic retry and never
    // replace a working key on a failed, stale or disconnected attempt.
    const revision = crypto.randomUUID(),
      now = seconds();
    const lease = await env.DB.prepare(
      `INSERT INTO pulse_gemini(owner,attempt,revision)
       VALUES(?,?,?) ON CONFLICT(owner) DO UPDATE SET attempt=excluded.attempt,revision=excluded.revision
       WHERE pulse_gemini.attempt<=?`,
    )
      .bind(owner, now, revision, now - 10)
      .run();
    if (!lease.meta.changes) return fail("slow", 429);
    const result = await testDecision(key);
    if (result !== "ok") return fail(result, 422);
    const update =
      action === "connect"
        ? env.DB.prepare(
            "UPDATE pulse_gemini SET box=?,verified=? WHERE owner=? AND revision=?",
          ).bind(await seal(env, owner, key), seconds(), owner, revision)
        : env.DB.prepare(
            "UPDATE pulse_gemini SET verified=? WHERE owner=? AND revision=?",
          ).bind(seconds(), owner, revision);
    if (!(await update.run()).meta.changes) return fail("conflict", 409);
    return await status(env, owner);
  } catch {
    // No request, key, identity, ciphertext or remote message in the response or logs.
    return fail("storage", 503);
  }
}

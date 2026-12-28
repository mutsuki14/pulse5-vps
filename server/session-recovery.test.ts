// Test key continuity across an actual sealed file without contacting CLOB.
import { expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { generatePrivateKey } from "viem/accounts";
import { createLocalSigner } from "./session-wallet";
import { openVault } from "../selfhost/vault.mjs";

it("reconstructs the same ephemeral signer only from the encrypted server state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pulse-recovery-"));
  const credential = join(dir, "test.key");
  const owner = "0x" + "12".repeat(20),
    wallet = "0x24c199f82d05977f511dd217b22e76184daa12d2";
  const network = vi.fn(() => {
    throw Error("unexpected external network");
  });
  vi.stubGlobal("fetch", network);
  try {
    writeFileSync(credential, randomBytes(32), { mode: 0o600 });
    const sessionKey = generatePrivateKey();
    const original = await createLocalSigner(owner, wallet, sessionKey);
    openVault(dir, credential)("execution").save({ sessionKey });
    original.close();
    expect(readFileSync(join(dir, "execution.enc")).includes(sessionKey)).toBe(
      false,
    );
    const record = openVault(dir, credential)("execution").load();
    const restored = await createLocalSigner(owner, wallet, record.sessionKey);
    expect(restored.address).toBe(original.address);
    expect(JSON.stringify(restored)).not.toContain(sessionKey);
    restored.close();
    const fresh = await createLocalSigner(owner, wallet);
    expect(fresh.address).not.toBe(original.address);
    fresh.close();
    expect(network).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  }
});

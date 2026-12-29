import { afterEach, it, expect, vi } from "vitest";
import {
  changedOwner,
  forgetPair,
  pairKey,
  readPair,
  rememberPair,
} from "./walletMemory";

const owner = "0x" + "a".repeat(40);
const wallet = "0x" + "b".repeat(40);
const pair = { owner, wallet };
function store() {
  const items = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => items.set(k, v),
    removeItem: (k: string) => items.delete(k),
  });
  return items;
}
afterEach(() => vi.unstubAllGlobals());

it("only remembers the public pair and never removes the revocation record", () => {
  const memory = store();
  const recovery = "pulse5.sessionPublic." + wallet;
  memory.set(recovery, "revoke-this-later");
  expect(readPair()).toBeNull();
  const verified = {
    ...pair,
    relayerKey: "secret",
    sessionAddress: "public session",
    validUntil: 123,
    account: "do not persist",
  };
  expect(rememberPair(verified)).toEqual(pair);
  expect(memory.get(pairKey)).toBe(JSON.stringify(pair));
  expect(readPair()).toEqual(pair);
  expect(forgetPair()).toBe(true);
  expect(readPair()).toBeNull();
  expect(memory.get(recovery)).toBe("revoke-this-later");
});

it("checks the bound owner when a saved wallet is reused and permits a deliberate account switch", () => {
  expect(changedOwner(pair, { ...pair, owner: "0x" + "A".repeat(40) })).toBe(
    false,
  );
  expect(changedOwner(pair, { ...pair, owner: "0x" + "c".repeat(40) })).toBe(
    true,
  );
  expect(changedOwner(pair, { ...pair, wallet: "0x" + "c".repeat(40) })).toBe(
    false,
  );
  expect(changedOwner(null, pair)).toBe(false);
});

it("rejects invalid fields, zero addresses, owner-as-wallet, and oversized payloads", () => {
  const memory = store();
  for (const value of [
    "{}",
    "invalid",
    "[]",
    "null",
    JSON.stringify({ ...pair, owner: "0x" + "0".repeat(40) }),
    JSON.stringify({ ...pair, wallet: owner }),
    JSON.stringify({ ...pair, wallet: "0x" + "c".repeat(64) }),
    JSON.stringify({ ...pair, wallet: "0x" + "z".repeat(40) }),
    JSON.stringify({ ...pair, filler: "a".repeat(2048) }),
  ]) {
    memory.set(pairKey, value);
    expect(readPair()).toBeNull();
  }
  expect(rememberPair({ ...pair, owner: "" })).toBeNull();
});

it("survives blocked storage and never claims a disabled save worked", () => {
  const fail = () => {
    throw Error("storage unavailable");
  };
  vi.stubGlobal("localStorage", {
    getItem: fail,
    setItem: fail,
    removeItem: fail,
  });
  expect(readPair()).toBeNull();
  expect(rememberPair(pair)).toBeNull();
  expect(forgetPair()).toBe(false);
});

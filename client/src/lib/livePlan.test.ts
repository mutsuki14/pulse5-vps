import { afterEach, describe, expect, it, vi } from "vitest";
import type { Ledger, Sequence } from "../../../shared/live-order";
import type { LiveMarket } from "../../../shared/live-market";
import { budgetFor, readDraft, walletTag } from "./livePlan";

const t = 1_800_000_000,
  now = t + 12;
const side = { assetId: "1", bids: [], asks: [], timestamp: now };
const book: LiveMarket = {
  t,
  now,
  closesAt: t + 300,
  slug: "btc-updown-5m-" + t,
  conditionId: "0x" + "1".repeat(64),
  version: "v2",
  tick: "0.01",
  minSize: 5,
  negRisk: false,
  fee: { rate: 0.05, exponent: 1, takerOnly: true },
  up: side,
  down: { ...side, assetId: "2" },
};
const amounts = ["7", "5.25", "4", "4", "3.53", "3.6", "3.7", "6"];
const ledger = (
  status: Sequence["status"] = "ready",
  step = 2,
  today = 0,
): Ledger => ({
  rows: [],
  today,
  sequence: { step, status, revision: "" },
});
function testPlan(log?: Ledger, balance?: number, fields = amounts, at = now) {
  return budgetFor(fields, "20", "50", "", true, log, book, at, balance);
}
afterEach(() => vi.unstubAllGlobals());
describe("automatic execution preferences", () => {
  it("does not manufacture stakes or reuse malformed storage", () => {
    for (const raw of [
      null,
      "{",
      "[]",
      JSON.stringify([1, ...amounts.slice(1)]),
    ]) {
      vi.stubGlobal("localStorage", { getItem: () => raw });
      expect(readDraft()).toEqual(Array(8).fill(""));
    }
    vi.stubGlobal("localStorage", { getItem: () => JSON.stringify(amounts) });
    expect(readDraft()).toEqual(amounts);
  });
  it("normalizes case but separates accounts", async () => {
    const a = "0x" + "a".repeat(40);
    const token = await walletTag(a);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(await walletTag(a.toUpperCase())).toBe(token);
    expect(await walletTag(a.replace("a", "b"))).not.toBe(token);
  });
  it("spends each selected principal without imposing an increase", () => {
    for (const [i, principal] of [
      700, 525, 400, 400, 353, 360, 370, 600,
    ].entries()) {
      const p = testPlan(ledger("ready", i + 1));
      expect(p.principal).toBe(principal);
      expect(p.error).toBe("");
      expect(p.limits.cost).toBe(principal + Math.ceil(principal * 0.05) + 1);
    }
  });
  it("accounts for reserved fees in both limits", () => {
    expect(testPlan(ledger(), 5.53).error).toBe("");
    expect(testPlan(ledger(), 5.52).error).toMatch(/余额/);
    expect(testPlan(ledger(), NaN).error).toMatch(/余额/);
    expect(testPlan(ledger("ready", 2, 1448)).error).toMatch(/额度/);
    expect(testPlan(ledger("ready", 2, 1447)).error).toBe("");
  });
  it("does not allocate funds if any slot is missing or invalid", () => {
    for (const x of ["", "0.99", "4.123", "-4", "21"]) {
      const p = testPlan(ledger(), 100, [...amounts.slice(0, 7), x]);
      expect(p.error).toBeTruthy();
      expect(p.limits.cost).toBe(0);
    }
  });
  it("does not anticipate an unknown step, or default to step one", () => {
    for (const log of [
      undefined,
      ledger("settling"),
      {
        ...ledger("settling"),
        sequence: { ...ledger("settling").sequence!, assumed: true },
      },
      ledger("locked", 8),
    ]) {
      const p = testPlan(log);
      expect(p.wait).toBeTruthy();
      expect(p.principal).toBeUndefined();
      expect(p.limits.cost).toBe(0);
    }
  });
  it("waits for a fresh book without resetting a valid strategy", () => {
    const p = testPlan(ledger(), 100, amounts, now + 8);
    expect(p.quote).toBeTruthy();
    expect(p.error).toBe("");
    expect(p.limits.cost).toBe(0);
  });
  it("keeps a manual cap independent of pending auto settlement", () => {
    const p = budgetFor(
      [],
      "20",
      "50",
      "4.1",
      false,
      ledger("settling"),
      book,
      now,
    );
    expect(p.wait).toBe("");
    expect(p.error).toBe("");
    expect(p.limits.cost).toBe(410);
    expect(p.principal).toBeUndefined();
  });
});

it("distinguishes a daily pause from a cumulative limit for the local worker", () => {
  const result = (total?: string) =>
    budgetFor(
      amounts,
      "20",
      "50",
      "",
      true,
      ledger("ready", 2, 1448),
      book,
      now,
      100,
      total,
    );
  expect(result("")).toMatchObject({
    dailyWait: true,
    total: undefined,
    error: "",
  });
  expect(result("80")).toMatchObject({
    dailyWait: true,
    total: 8000,
    error: "",
  });
  for (const value of ["0", "6.99", "88.999"])
    expect(result(value).error).toContain("累计上限");
  expect(result().error).toContain("今日可用额度不足");
});

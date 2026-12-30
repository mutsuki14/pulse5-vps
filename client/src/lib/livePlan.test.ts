import { afterEach, describe, expect, it, vi } from "vitest";
import type { Ledger, Sequence } from "../../../shared/live-order";
import type { LiveMarket } from "../../../shared/live-market";
import {
  budgetFor,
  draftKey,
  readDraft,
  sameSizing,
  shareDraftKey,
  walletTag,
} from "./livePlan";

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
describe("fixed share GTD preferences", () => {
  const quantities = ["10", "10.01", "5", "6", "7", "8", "9", "10"];
  const size = (
    fields = quantities,
    day = "20",
    total = "",
    log = ledger(),
    balance = 100,
    at = now,
  ) =>
    budgetFor(
      fields,
      day,
      "60.25",
      "",
      true,
      log,
      book,
      at,
      balance,
      total,
      true,
    );

  it("keeps saved principal and quantity drafts independent and never reinterprets a missing one", () => {
    const storage = new Map([[draftKey, JSON.stringify(amounts)]]);
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key),
    });
    expect(readDraft(shareDraftKey)).toEqual(Array(8).fill(""));
    storage.set(shareDraftKey, JSON.stringify(quantities));
    expect(readDraft()).toEqual(amounts);
    expect(readDraft(shareDraftKey)).toEqual(quantities);
  });
  it("reserves rounded-up principal at the confirmed ceiling and fees in dollars, preserving exact quantities", () => {
    const budget = size();
    expect(budget).toMatchObject({
      next: 2,
      principal: 604,
      limits: { daily: 2000, cost: 636, limit: 6025 },
      stakes: [],
      shareSteps: [1000, 1001, 500, 600, 700, 800, 900, 1000],
      shareCaps: [603, 604, 302, 362, 422, 482, 543, 603],
      error: "",
    });
    expect(
      sameSizing(budget, {
        stakes: [],
        shareSteps: budget.shareSteps?.slice(),
      }),
    ).toBe(true);
    expect(sameSizing(budget, { stakes: budget.shareSteps! })).toBe(false);
    expect(sameSizing(budget, size(Array(8).fill("10")))).toBe(false);
    expect(size(quantities, "6.35").error).toContain("每日上限");
    expect(size(quantities, "20", "6.35").error).toContain("累计上限");
    expect(size(quantities, "20", "", ledger(), 6.35).error).toContain("余额");
    expect(size(quantities, "20", "", ledger("ready", 2, 1365)).dailyWait).toBe(
      true,
    );
  });
  it("requires all eight quantities to be valid, including the current market minimum, before launch", () => {
    for (const x of ["", "-3", "1", "4.99", "5.001", "35"]) {
      const invalid = size([...quantities.slice(0, 7), x]);
      expect(invalid.error).toBeTruthy();
      expect(invalid.limits.cost).toBe(0);
    }
    expect(size([...quantities.slice(0, 7), "4.99"]).error).toContain(
      "第 8 笔",
    );
    expect(size([...quantities.slice(0, 7), "12"], "20", "7").error).toContain(
      "累计上限",
    );
  });
  it("waits for settlement and a fresh market before allocating funds", () => {
    expect(size(quantities, "20", "", ledger("settling"))).toMatchObject({
      principal: undefined,
      limits: { cost: 0 },
      error: "",
    });
    const stale = size(quantities, "20", "", ledger(), 100, now + 6);
    expect(stale.quote).toBeTruthy();
    expect(stale.limits.cost).toBe(0);
  });
  it("previews each valid principal cap without a wallet but never invents a zero estimate for incomplete inputs", () => {
    const preview = (fields: string[], cap: string) =>
      budgetFor(
        fields,
        "20",
        cap,
        "",
        true,
        undefined,
        book,
        now,
        undefined,
        "",
        true,
      );
    expect(preview(quantities, "60").shareCaps?.slice(0, 2)).toEqual([
      600, 601,
    ]);
    expect(preview(quantities, "60").limits.cost).toBe(0);
    expect(preview(quantities, "").shareCaps).toBeUndefined();
    expect(
      preview(["", ...quantities.slice(1)], "60").shareCaps,
    ).toBeUndefined();
  });
});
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

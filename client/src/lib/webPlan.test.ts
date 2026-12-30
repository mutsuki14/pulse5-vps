import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rememberPlan, readPlan, planKey, type WebPlan } from "./webPlan";
const plan: WebPlan = {
  source: "gate",
  mode: "strict",
  stakes: [100, 200, 300, 400, 500, 600, 700, 800],
  daily: 2000,
  limit: 5250,
  account: "a".repeat(64),
  owner: "0x" + "b".repeat(40),
  country: "JP",
};
let value: string | null;
beforeEach(() => {
  value = null;
  vi.stubGlobal("sessionStorage", {
    setItem: (_key: string, v: string) => {
      value = v;
    },
    removeItem: () => {
      value = null;
    },
    getItem: () => value,
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});
it("restores only plan fields and never grant material, then forgets on stop", () => {
  const run = {
    ...plan,
    session: "secret",
    token: "secret",
    apiKey: "secret",
    end: 9999999,
  };
  expect(rememberPlan(run)).toBe(true);
  expect(value).not.toContain("secret");
  expect(readPlan()).toEqual(plan);
  expect(planKey(readPlan()!)).toBe(planKey(plan));
  expect(rememberPlan(null)).toBe(true);
  expect(readPlan()).toBeNull();
});
it.each([
  { shareSteps: Array(8).fill(1000), gtd: true },
  { stakes: [200] },
  { stakes: Array(8).fill(-1) },
  { daily: 50 },
  { country: "" },
  { owner: null },
  { account: "bad" },
  { mode: "other" },
  { source: "toString" },
  { limit: 10000 },
])("ignores damaged settings %j", (invalid) => {
  value = JSON.stringify({ ...plan, ...invalid });
  expect(readPlan()).toBeNull();
});
it("treats disabled or corrupted tab storage as unavailable", () => {
  value = "{";
  expect(readPlan()).toBeNull();
  vi.stubGlobal("sessionStorage", undefined);
  expect(rememberPlan(plan)).toBe(false);
  expect(readPlan()).toBeNull();
});

it("cannot store a VPS share ladder as an amount-based browser plan", () => {
  expect(rememberPlan(plan)).toBe(true);
  expect(
    rememberPlan({ ...plan, gtd: true, shareSteps: Array(8).fill(1000) }),
  ).toBe(false);
  expect(readPlan()).toBeNull();
});

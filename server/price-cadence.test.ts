import { expect, it } from "vitest";
import { priceCadence } from "./price-cadence";
const plan = { limit: 6000, late: { min: 5000, until: 180 } };
it.each([
  [0.8, 3000],
  [0.7999, 2000],
  [0.7, 2000],
  [0.6999, 1000],
  [0.65, 1000],
  [0.6499, 500],
  [0.6, 500],
  [0.59, 500],
  [NaN, 2500],
  [0, 2500],
  [undefined, 2500],
] as const)("paces checks for a %s ask", (ask, ms) => {
  expect(priceCadence(plan, 2, ask)).toBe(ms);
});
it("moves with the user's limit and applies the floor only in the extended window", () => {
  expect(priceCadence({ limit: 7000 }, 90, 0.8)).toBe(2000);
  expect(priceCadence(plan, 54, 0.3)).toBe(500);
  expect(priceCadence(plan, 55, 0.3)).toBe(3000);
  expect(priceCadence(plan, 179, 0.45)).toBe(1000);
  expect(priceCadence(plan, 179, 0.46)).toBe(500);
});

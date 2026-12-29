// The extension is an explicit part of a confirmed background plan. Prices
// use the same 1/100 cent units as the limit. Both time cutoffs are exclusive.
export const openingEnd = 55;
export const latestEntryEnd = 180;
export type LateEntry = { until: number; min: number };

export function defaultMinimum(limit: number) {
  return Math.max(1, limit - 1000);
}

export function validLateEntry(
  value: unknown,
  limit: number,
): value is LateEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { until, min } = value as LateEntry;
  return (
    Number.isSafeInteger(limit) &&
    limit > 0 &&
    limit < 10000 &&
    Number.isSafeInteger(until) &&
    until > openingEnd &&
    until <= latestEntryEnd &&
    Number.isSafeInteger(min) &&
    min > 0 &&
    min <= limit
  );
}

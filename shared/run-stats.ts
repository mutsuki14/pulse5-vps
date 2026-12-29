import type { ReviewVenue } from "./api";

// Counts use one unique auto reservation per round, including an aborted
// attempt. Only matched orders with an official result enter the hit rate.
export type RunCounts = {
  attempts: number;
  matched: number;
  settled: number;
  wins: number;
  pending: number;
  uncertain: number;
  unfilled: number;
};

export type RunStats = {
  days: 1 | 7 | 30;
  start: number;
  end: number;
  total: RunCounts;
  windows: (RunCounts & { from: number; until: number })[];
  venues: (RunCounts & { venue: ReviewVenue })[];
  steps: (RunCounts & { step: number })[];
  longestLoss: number;
};

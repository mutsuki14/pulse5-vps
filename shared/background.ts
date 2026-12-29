import type { ReviewVenue, Source } from "./api";
import type { Mode } from "./pulse";
import type { LateEntry } from "./entry-window";

export type LocalPlan = {
  source: Source;
  mode: Mode;
  stakes: number[];
  daily: number;
  total?: number; // optional cumulative limit in cents for this continuous run
  limit: number;
  late?: LateEntry;
  gtd?: true;
  earlyCompare?: true;
};
export type LocalTicket = { address: string; token: string };
export type LocalStart = LocalTicket & {
  op: "start";
  confirmed: true;
  continuous: true;
  cycleAfterEight: true;
  plan: LocalPlan;
  validUntil: number;
  step: number;
  revision: string;
};
export type LocalCommand =
  | {
      op: "prepare";
      owner: string;
      wallet: string;
      country: string;
      renew?: true;
    }
  | LocalStart
  | { op: "statistics"; days: 1 | 7 | 30 }
  | { op: "pause"; session: string }
  | {
      op: "resume";
      session: string;
      pausedAt: number;
      confirmed: true;
      late?: LateEntry | null;
      gtd?: boolean;
      earlyCompare?: boolean;
    }
  | { op: "timeline"; t: number }
  | { op: "status"; compact?: boolean }
  | { op: "stop" };
// Prices are dollars per share. Timestamps are local receipt times, seconds.
export type PricePoint = {
  at: number;
  up?: number;
  down?: number;
  offset?: 0 | 0.5 | 1 | 2;
};
export type TimedSignal = {
  at: number;
  side: -1 | 0 | 1;
  venue: ReviewVenue;
  price?: PricePoint;
};
export type OpeningSpeed = {
  compare: boolean;
  early?: TimedSignal;
  standard?: TimedSignal;
  samples: PricePoint[];
  firstCheck?: PricePoint;
  dispatch?: PricePoint;
  wsInRangeAt?: number;
  enoughAt?: number;
  minAsk?: number;
  limit: number;
};
export type OpeningCheck = {
  speed?: OpeningSpeed;
  t: number;
  at: number;
  checks: number;
  source: Source;
  mode: Mode;
  venue?: ReviewVenue;
  side?: 1 | -1;
  status: "checking" | "skipped" | "attempted";
  reason: string;
  timeline?: { at: number; text: string; ms?: number }[];
  timelineCount?: number;
  firstInRange?: number;
  lastInRange?: number;
  maxDepth?: number;
  claimedAt?: number;
  sentAt?: number;
  technical?: boolean;
};
export type ClockMetrics = {
  // Signed server minus VPS estimate. /time is only precise to one second.
  offsetMs?: number;
  uncertaintyMs?: number;
  rttMs?: number;
  wallJumpMs?: number;
  scheduling?: {
    slot: number;
    delayMs: number;
    p95Ms: number;
    count: number;
    sustained: boolean;
  };
};
export type HealthItem = {
  clock?: ClockMetrics;
  key:
    | "signal"
    | "ledger"
    | "book"
    | "country"
    | "wallet"
    | "clock"
    | "stream"
    | "storage"
    | "loop";
  status: "ok" | "error" | "checking" | "idle";
  at?: number;
  ms?: number;
  failures?: number;
  next?: number;
  note?: string;
};
export type LocalState = {
  supportsGtd?: true;
  resting?: import("./gtd").Resting;
  health?: HealthItem[];
  reservationWarning?: string;
  phase: "idle" | "preparing" | "prepared" | "starting" | "running" | "stopped";
  waiting?: "network" | "permission" | "authorization";
  message: string;
  checked: number;
  spent: number;
  pending: boolean;
  paused?: boolean;
  pausedAt?: number;
  balance?: number;
  balanceAt?: number;
  stream?: { connected: boolean; fresh: boolean; at?: number; t?: number };
  warmAt?: number;
  reconciliation?: string;
  userStream?: {
    status: "connecting" | "connected" | "retrying" | "unavailable";
    checkedAt?: number;
  };
  pricePollMs?: number;
  openings?: OpeningCheck[];
  nextCheck?: number;
  session?: string;
  walletLabel?: string;
  executionCountry?: string; // VPS region pinned when preparing the run
  plan?: LocalPlan;
  started?: number;
  first?: number;
  end?: number; // expiry of the platform authorization
  resumeAt?: number; // next UTC+8 midnight when waiting for daily budget
  step?: number;
  today?: number;
  lastOrder?: number;
};

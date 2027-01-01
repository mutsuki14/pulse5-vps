import type { ReviewVenue, Source } from "./api";
import type { Mode } from "./pulse";
import type { LateEntry } from "./entry-window";
import type { EvGate, PreOpenPlan } from "./live-order";

export type LocalPlan = {
  source: Source;
  mode: Mode;
  stakes: number[];
  // Fixed-size GTD uses hundredths of shares and an empty USD ladder.
  // Old servers reject an empty ladder instead of trading the values as USD.
  shareSteps?: number[];
  daily: number;
  total?: number; // optional cumulative limit in cents for this continuous run
  limit: number;
  late?: LateEntry;
  gtd?: true;
  /** Optional Pulse5 v2.2 Hybrid FOK / short-TTL GTD Maker router (mutually exclusive with gtd/late/shareSteps). */
  hybrid?: true;
  /** Optional Pulse5 v2.4 Pre-Open Hybrid Router (Route-3b @ t=-2s / early20s @ t=-20s..-1s / Route-1a @ t=-3s; falls back to V2.2-T1 FOK-only when skipped). */
  preOpen?: PreOpenPlan;
  earlyCompare?: true;
  /** Optional post-fee Bayesian orderbook net-EV gate override. Defaults to enabled at -50 (-0.50¢, Bayes45). */
  evGate?: EvGate;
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
  | { op: "cancelPreparation"; session: string }
  | LocalStart
  | { op: "statistics"; days: 1 | 7 | 30 }
  | { op: "pause"; session: string }
  | {
      op: "reviewPaused";
      session: string;
      pausedAt: number;
      confirmed: true;
      revision: string;
      t: number;
      matched: boolean;
    }
  // Keep separate from resume so an older controller rejects the entire
  // change instead of silently continuing with the old sizes.
  | {
      op: "reconfigure";
      session: string;
      pausedAt: number;
      confirmed: true;
      plan: LocalPlan;
    }
  | {
      op: "resume";
      session: string;
      pausedAt: number;
      confirmed: true;
      late?: LateEntry | null;
      gtd?: boolean;
      hybrid?: boolean;
      preOpen?: PreOpenPlan | null;
      // Echo the authorized ladder so an old amount-only tab cannot resume it.
      shareSteps?: number[];
      earlyCompare?: boolean;
      evGate?: EvGate | null;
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
export type PlanHold = {
  reason: "receipt" | "cancel" | "settlement" | "review" | "ledger" | "locked";
  message: string;
  t?: number;
  review?: { revision: string; t: number; side: 1 | -1; filled: boolean };
};
export type LocalState = {
  boundary?: BoundarySummary;
  supportsGtd?: true;
  supportsHybrid?: true;
  supportsPreOpen?: true;
  supportsFixedShares?: true;
  supportsReconfigure?: true;
  planHold?: PlanHold;
  preOpenFeed?: {
    running: boolean;
    coinbaseConnected: boolean;
    binanceConnected: boolean;
    driftMs: number | null;
    synced: boolean;
    spotUsd: number | null;
    basisBp: number | null;
  };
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

export type BoundaryRow = {
  t: number; // prior round's UTC start in seconds
  side?: 1 | -1; // submitted trade direction, not evidence of a fill
  start?: string;
  end?: string;
  source?: "gamma" | "chainlink";
  predicted?: 1 | -1;
  predictedMs?: number; // receipt offset relative to end of prior round
  official?: 1 | -1;
  officialMs?: number;
  gammaMs?: number; // first observed adjacent opening price
  conflict?: true;
  missed?: true; // no usable early pair before cutoff
  officialFirst?: true;
  unavailable?: true; // transient read failure
};
export type BoundarySummary = {
  rows: BoundaryRow[]; // recent, newest first
  total: number;
  compared: number; // predicted early AND official
  agreed: number;
  conflicts: number;
  missed: number;
  stream: "off" | "waiting" | "active" | "error";
  storageError?: true;
};

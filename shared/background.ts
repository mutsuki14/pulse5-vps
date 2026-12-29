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
    }
  | { op: "timeline"; t: number }
  | { op: "status"; compact?: boolean }
  | { op: "stop" };
export type OpeningCheck = {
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
export type HealthItem = {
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

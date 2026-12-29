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
  | { op: "pause"; session: string }
  | {
      op: "resume";
      session: string;
      pausedAt: number;
      confirmed: true;
      late?: LateEntry | null;
    }
  | { op: "status" | "stop" };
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
};
export type LocalState = {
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

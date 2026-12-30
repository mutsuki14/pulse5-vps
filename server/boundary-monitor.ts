import type { BoundaryRow, BoundarySummary } from "../shared/background";
import { openingEnd } from "../shared/entry-window";
import {
  BoundaryConflict,
  readBoundaries,
  type BoundaryPair,
} from "./twap-gamma";
import { createTwapStream } from "./twap-stream";

type Side = 1 | -1;
type Observation = BoundaryRow & {
  condition?: string;
  nextCondition?: string;
  gammaStart?: string;
  gammaEnd?: string;
  final?: string;
};
type Store = { load(): unknown; save(rows: Observation[]): void };
type Options = {
  store?: Store;
  alert(): void;
  // null = invalid config. Absence is normal and requires no credentials.
  credentials?: {
    chainlink: string;
    apiKey: string;
    secret: string;
    passphrase: string;
  } | null;
  read?: typeof readBoundaries;
  connect?: typeof createTwapStream;
};

const keep = 288;
const windowMs = openingEnd * 1000;
const elapsed = (t: number) => Date.now() - (t + 300) * 1000;
const last = () => Math.floor(Date.now() / 300000) * 300 - 300;
const price = (s: unknown): s is string =>
  typeof s === "string" &&
  /^(?:0|[1-9]\d{0,11})(?:\.\d{1,36})?$/.test(s) &&
  /[1-9]/.test(s);
function exact(value: string) {
  const [whole, fraction = ""] = value.split(".");
  return whole.padStart(12, "0") + fraction.padEnd(36, "0");
}
const direction = (start: string, end: string): Side =>
  exact(end) >= exact(start) ? 1 : -1;
const mismatch = (r: Observation) =>
  !!r.official && !!r.predicted && r.official !== r.predicted;
// Keep a locked prediction intact for review, including across restarts.
// Separate callbacks can share a millisecond or straddle a clock correction.
const noLead = (r: Observation) =>
  r.officialMs !== undefined &&
  r.predictedMs !== undefined &&
  r.officialMs <= r.predictedMs;

const fields = new Set([
  "t",
  "condition",
  "nextCondition",
  "gammaStart",
  "gammaEnd",
  "final",
  "start",
  "end",
  "source",
  "predicted",
  "predictedMs",
  "official",
  "officialMs",
  "gammaMs",
  "conflict",
  "missed",
  "officialFirst",
  "unavailable",
]);
function recover(input: unknown): Observation[] {
  if (input == null) return [];
  if (!Array.isArray(input) || input.length > keep) throw Error();
  let before = Infinity;
  for (const row of input as Observation[]) {
    if (
      !row ||
      Object.keys(row).some((k) => !fields.has(k)) ||
      !Number.isSafeInteger(row.t) ||
      row.t > last() ||
      row.t <= 0 ||
      row.t % 300 ||
      row.t >= before ||
      ![row.start, row.end, row.gammaStart, row.gammaEnd, row.final].every(
        (s) => s === undefined || price(s),
      ) ||
      ![row.condition, row.nextCondition].every(
        (s) =>
          s === undefined ||
          (typeof s === "string" && /^0x[a-f0-9]{64}$/.test(s)),
      ) ||
      ![row.officialMs, row.predictedMs, row.gammaMs].every(
        (n) => n === undefined || (Number.isSafeInteger(n) && n >= 0),
      ) ||
      ![row.predicted, row.official].every(
        (d) => d === undefined || d === 1 || d === -1,
      ) ||
      ![row.officialFirst, row.conflict, row.missed, row.unavailable].every(
        (v) => v === undefined || v === true,
      ) ||
      (!!row.officialFirst && (!row.official || !row.missed)) ||
      (!!row.predicted && !!row.missed) ||
      (row.official !== undefined) !== (row.officialMs !== undefined) ||
      (row.predicted !== undefined) !== (row.predictedMs !== undefined) ||
      (row.source !== undefined &&
        row.source !== "gamma" &&
        row.source !== "chainlink") ||
      (row.predicted &&
        (!row.source ||
          !row.start ||
          !row.end ||
          row.predictedMs! >= windowMs ||
          direction(row.start, row.end) !== row.predicted))
    )
      throw Error();
    before = row.t;
  }
  return input;
}

// Standalone observer. No DB, signer, spend or sequence capability. All IO is
// scheduled independently of the order loop. Never backfill a prediction from
// a final price, from the winning outcome, or after the 55-second cutoff.
export function createBoundaryMonitor(options: Options) {
  const read = options.read ?? readBoundaries;
  let store = options.store;
  let storageError = !store;
  let rows: Observation[] = [];
  try {
    rows = recover(store?.load());
  } catch {
    // An unreadable history may still be recoverable. Never overwrite it
    // with this process's partial in-memory observations, even on shutdown.
    store = undefined;
    storageError = true;
  }
  const points = new Map<number, string | null>();
  let stream: BoundarySummary["stream"] = "off";
  let socket: ReturnType<typeof createTwapStream> | undefined;
  let stopped = false;
  let dirty = false;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abort = new AbortController();
  const pending = new Set<number>();
  const due = new Map<number, number>();
  let retryAt = 0;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    if (!dirty || !store) return;
    try {
      store.save(rows);
      storageError = dirty = false;
    } catch {
      storageError = true;
    }
  }
  function changed() {
    if (!store) return;
    dirty = true;
    // Coalesce, and keep disk writes out of the live ledger callback.
    if (!saveTimer) {
      saveTimer = setTimeout(save, 250);
      saveTimer.unref?.();
    }
  }
  function current() {
    const t = last();
    const first = rows[0];
    if (first && first.t === t) return first;
    if (elapsed(t) >= windowMs || (first && first.t > t)) return;
    const r: Observation = { t };
    rows.unshift(r);
    if (rows.length > keep) due.delete(rows.pop()!.t);
    changed();
    return r;
  }
  function settle(r: Observation, side: Side) {
    const ms = elapsed(r.t);
    if (ms < 0) return;
    if (r.official !== undefined) {
      if (r.official !== side && !r.conflict) {
        r.conflict = true;
        changed();
      }
      return;
    }
    r.official = side;
    r.officialMs = ms;
    if (!r.predicted) {
      r.missed = true;
      if (ms < windowMs && !r.conflict) r.officialFirst = true;
    }
    changed();
    if (r.predictedMs !== undefined && ms < r.predictedMs) r.conflict = true;
    if (!noLead(r) && mismatch(r)) {
      try {
        options.alert();
      } catch {
        /* A disabled or broken notifier cannot affect accounting. */
      }
    }
  }
  function assess(r: Observation) {
    const ms = elapsed(r.t);
    if (ms < 0 || !r.condition || r.conflict) return;
    const a = points.get(r.t),
      b = points.get(r.t + 300);
    const gamma =
      r.gammaStart && r.gammaEnd
        ? direction(r.gammaStart, r.gammaEnd)
        : undefined;
    const chain = a && b ? direction(a, b) : undefined;
    // Gamma can have fewer digits. A mismatch even at Gamma's binary64
    // precision vetoes the sample. Neither direction is computed at this
    // lower precision, and we never mix inputs across providers.
    const streamStart = r.source === "chainlink" ? r.start : a;
    const streamEnd = r.source === "chainlink" ? r.end : b;
    if (
      a === null ||
      b === null ||
      (streamStart &&
        r.gammaStart &&
        Number(streamStart) !== Number(r.gammaStart)) ||
      (streamEnd && r.gammaEnd && Number(streamEnd) !== Number(r.gammaEnd)) ||
      (streamEnd && r.final && Number(streamEnd) !== Number(r.final)) ||
      (r.gammaEnd && r.final && exact(r.gammaEnd) !== exact(r.final)) ||
      (gamma && chain && gamma !== chain) ||
      (r.predicted && (gamma ?? chain) && r.predicted !== (gamma ?? chain))
    ) {
      r.conflict = true;
      changed();
      return;
    }
    if (
      ms >= windowMs ||
      r.predicted ||
      r.official ||
      r.missed ||
      !(gamma || chain)
    )
      return;
    r.predicted = gamma ?? chain;
    r.source = gamma ? "gamma" : "chainlink";
    r.start = gamma ? r.gammaStart : a!;
    r.end = gamma ? r.gammaEnd : b!;
    r.predictedMs = ms;
    changed();
  }
  function observe(r: Observation, data: BoundaryPair) {
    if (elapsed(r.t) < 0) return;
    if (
      (r.condition && r.condition !== data.condition) ||
      (r.nextCondition && r.nextCondition !== data.nextCondition)
    )
      throw new BoundaryConflict();
    if (!r.condition) {
      r.condition = data.condition;
      r.nextCondition = data.nextCondition;
      changed();
    }
    // An official result delivered in the same response wins the race.
    if (data.winner) settle(r, data.winner);
    const take = (key: "gammaStart" | "gammaEnd" | "final", value?: string) => {
      if (!value) return;
      if (!price(value)) throw new BoundaryConflict();
      const prior = r[key];
      if (prior && exact(value) !== exact(prior)) throw new BoundaryConflict();
      if (!prior) {
        r[key] = value;
        if (key === "gammaEnd") r.gammaMs = elapsed(r.t);
        changed();
      }
    };
    take("gammaStart", data.start);
    take("gammaEnd", data.end);
    take("final", data.final);
    assess(r);
  }
  async function check(r: Observation) {
    pending.add(r.t);
    try {
      const data = await read(r.t, abort.signal);
      if (stopped || !rows.includes(r)) return;
      if (r.unavailable) changed();
      delete r.unavailable;
      observe(r, data);
    } catch (e) {
      if (stopped) return;
      if (e instanceof BoundaryConflict) {
        if (!r.conflict) {
          r.conflict = true;
          changed();
        }
      } else r.unavailable = true;
    } finally {
      pending.delete(r.t);
    }
  }
  function tick() {
    if (stopped) return;
    const r = current(),
      now = Date.now();
    const next = (last() + 600) * 1000;
    let wake = next;
    for (const item of rows) {
      if (!item.predicted && !item.missed && elapsed(item.t) >= windowMs) {
        item.missed = true;
        changed();
      }
    }
    if (r) {
      const ms = elapsed(r.t);
      const until = (r.t + 300) * 1000;
      if (ms < windowMs) wake = Math.min(wake, until + windowMs);
      if (!r.official || (!r.gammaEnd && ms < windowMs)) {
        if ((due.get(r.t) ?? 0) <= now && !pending.has(r.t)) {
          due.set(r.t, now + (ms < windowMs ? 5000 : 20000));
          void check(r);
        }
        wake = Math.min(wake, Math.max(now + 1000, due.get(r.t) ?? 0));
      }
    }
    // Slow, fair retries for previous unverified rounds, away from the opening.
    const older = rows.filter((x) => !x.official && x.t < last());
    if (older.length && elapsed(last()) >= 60000 && next - now > 10000) {
      if (retryAt <= now && !pending.size) {
        const item = older.sort(
          (a, b) => (due.get(a.t) ?? 0) - (due.get(b.t) ?? 0),
        )[0];
        retryAt = now + 30000;
        due.set(item.t, retryAt);
        void check(item);
      }
      wake = Math.min(wake, Math.max(now + 1000, retryAt));
    } else if (older.length && elapsed(last()) < 60000)
      wake = Math.min(wake, next - 240000);
    if (dirty && !saveTimer) changed();
    timer = setTimeout(tick, Math.max(1, Math.min(30000, wake - Date.now())));
    timer.unref?.();
  }
  if (options.credentials === null) stream = "error";
  else if (options.credentials) {
    try {
      stream = "waiting";
      socket = (options.connect ?? createTwapStream)(
        options.credentials.chainlink,
        (time, value) => {
          const now = last() + 300;
          if (stopped || time !== now || !price(value)) return;
          for (const k of points.keys()) if (k < now - 300) points.delete(k);
          const prior = points.get(time);
          points.set(
            time,
            prior === undefined || (prior && exact(prior) === exact(value))
              ? value
              : null,
          );
          const r = current();
          if (r) assess(r);
        },
        options.credentials,
        (status) => {
          stream = status;
        },
      );
    } catch {
      stream = "error";
    }
  }
  tick();
  return {
    // One-way veto. If the real ledger observed resolution first, we must
    // not count any later public response as an early prediction.
    verified(t: number, winner: Side) {
      if (
        stopped ||
        !Number.isSafeInteger(t) ||
        t % 300 ||
        t > last() ||
        (winner !== 1 && winner !== -1)
      )
        return;
      const r = t === last() ? current() : rows.find((x) => x.t === t);
      if (r) settle(r, winner);
    },
    snapshot(): BoundarySummary {
      const compared = rows.filter(
        (row) => row.predicted && row.official && !noLead(row),
      );
      return {
        total: rows.length,
        compared: compared.length,
        agreed: compared.filter((row) => !mismatch(row)).length,
        missed: rows.filter((row) => row.missed || noLead(row)).length,
        conflicts: rows.filter((row) => row.conflict).length,
        stream,
        ...(storageError ? { storageError: true as const } : {}),
        rows: rows
          .slice(0, 12)
          .map(
            ({
              condition,
              nextCondition,
              gammaStart,
              gammaEnd,
              final,
              ...row
            }) => ({
              ...row,
              ...(noLead(row)
                ? { missed: true as const, officialFirst: true as const }
                : {}),
              start: row.start ?? gammaStart,
              end: row.end ?? gammaEnd,
            }),
          ),
      };
    },
    close() {
      stopped = true;
      clearTimeout(timer);
      abort.abort();
      socket?.close();
      save();
    },
  };
}

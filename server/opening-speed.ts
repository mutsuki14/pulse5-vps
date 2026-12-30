import { isVenue, type ReviewVenue } from "../shared/api";
import type {
  LocalPlan,
  OpeningSpeed,
  PricePoint,
  TimedSignal,
} from "../shared/background";
import { openingEnd } from "../shared/entry-window";
import type { LiveMarket } from "../shared/live-market";
import type { createEarlySignal } from "./early-signal";

type Sampler = ReturnType<typeof createEarlySignal>;
type Timer = ReturnType<typeof setTimeout>;
const offsets = [0, 0.5, 1, 2] as const;
const price = (n?: number) =>
  typeof n === "number" && n > 0 && n < 1 ? n : undefined;
const clock = () => Date.now() / 1000;
function pair(at: number, up?: number, down?: number): PricePoint {
  return { at, up: price(up), down: price(down) };
}

// Observations have no reference to the signer, order callback or live ledger.
// Never ask the execution path to wait for, or reuse, an experimental signal.
export class OpeningTrace {
  readonly data: OpeningSpeed;
  private recent?: PricePoint;
  private touches: Partial<Record<1 | -1, number>> = {};
  private sampler?: Sampler;
  private timers: Timer[] = [];
  private stopped = false;
  private latestBook?: PricePoint;

  constructor(
    readonly t: number,
    private plan: LocalPlan,
  ) {
    this.data = {
      compare: plan.earlyCompare === true,
      limit: plan.limit,
      samples: [],
    };
  }
  arm(make: () => Sampler, active: () => boolean) {
    if (
      !this.data.compare ||
      this.stopped ||
      this.timers.length ||
      clock() >= this.t
    )
      return;
    const schedule = (offset: number, run: () => void) => {
      const due = (this.t + offset) * 1000;
      const timer = setTimeout(
        () => {
          if (this.stopped) return;
          if (Date.now() < due) {
            schedule(offset, run);
            return;
          }
          try {
            run();
          } catch {
            this.stopSampler();
          }
        },
        Math.max(0, due - Date.now()),
      );
      timer.unref?.();
      this.timers.push(timer);
    };
    schedule(-10, () => {
      if (!active() || clock() >= this.t) return;
      const sampler = (this.sampler = make());
      void sampler.prepare().catch(() => {
        if (this.sampler === sampler) this.stopSampler();
      });
    });
    schedule(0, () => {
      const sampler = this.sampler;
      const at = clock();
      if (!sampler || !active() || at < this.t || at >= this.t + 1.8)
        return this.stopSampler();
      void sampler
        .sample()
        .then((result) => {
          if (
            !result ||
            this.sampler !== sampler ||
            this.stopped ||
            !active() ||
            clock() >= this.t + 2 ||
            result.at < this.t ||
            result.at >= this.t + 2 ||
            result.at > clock()
          )
            return;
          this.data.early = this.signal(result.venue, result.side, result.at);
        })
        .catch(() => {})
        .finally(() => this.stopSampler());
    });
    schedule(1.9, () => this.stopSampler());
  }

  stopSampler() {
    const sampler = this.sampler;
    this.sampler = undefined;
    try {
      sampler?.close();
    } catch {
      /* Isolated, best-effort cancellation. */
    }
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
  }

  close() {
    this.stopped = true;
    this.stopSampler();
  }

  observe(up?: number, down?: number) {
    const at = clock(),
      elapsed = at - this.t;
    if (
      this.stopped ||
      elapsed < 0 ||
      elapsed >= (this.plan.late?.until ?? openingEnd)
    )
      return;
    const p = pair(at, up, down);
    if (!p.up && !p.down) {
      this.recent = undefined;
      return;
    }
    this.recent = p;
    // Store the first real pair in each short interval, never backfill a
    // missing sample with the first later price or a pre-opening quote.
    const offset = offsets.find((x) => elapsed >= x && elapsed < x + 0.5);
    if (
      offset !== undefined &&
      !this.data.samples.some((row) => row.offset === offset)
    )
      this.data.samples.push({ ...p, offset });
    const low =
      this.plan.late && elapsed >= openingEnd ? this.plan.late.min / 10000 : 0;
    for (const side of [1, -1] as const) {
      const ask = side === 1 ? p.up : p.down;
      if (ask && ask >= low && ask <= this.plan.limit / 10000) {
        this.touches[side] ??= at;
        if (side === this.data.standard?.side) this.data.wsInRangeAt ??= at;
      }
    }
  }

  private signal(
    venue: ReviewVenue,
    side: 1 | -1 | 0,
    at: number,
  ): TimedSignal {
    const p = this.recent;
    return {
      at,
      venue,
      side,
      ...(p && p.at <= at && at - p.at <= 0.5 ? { price: p } : {}),
    };
  }
  standard(venue: ReviewVenue, side: 1 | -1 | 0) {
    const at = clock();
    if (
      this.stopped ||
      this.data.standard ||
      at < this.t + 2 ||
      at >= this.t + (this.plan.late?.until ?? openingEnd)
    )
      return;
    this.data.standard = this.signal(venue, side, at);
    if (side) this.data.wsInRangeAt = this.touches[side];
  }

  // Depth is observed in shares for a fixed-size order and in USD otherwise.
  book(book: LiveMarket, side: 1 | -1, targetHundredths: number, at: number) {
    if (
      this.stopped ||
      book.t !== this.t ||
      at < this.t + 2 ||
      at >= this.t + (this.plan.late?.until ?? openingEnd)
    )
      return;
    const p = pair(at, book.up.asks[0]?.price, book.down.asks[0]?.price);
    this.data.firstCheck ??= p;
    this.latestBook = p;
    const ask = side === 1 ? p.up : p.down;
    if (!ask) return;
    this.data.minAsk = Math.min(this.data.minAsk ?? ask, ask);
    const step = Math.round(Number(book.tick) * 10000);
    const cap = (Math.floor(this.plan.limit / step) * step) / 10000;
    const low =
      this.plan.late && Math.max(clock(), at, book.now) >= this.t + openingEnd
        ? this.plan.late.min / 10000
        : 0;
    if (ask < low || ask > cap) return;
    let depth = 0;
    for (const l of (side === 1 ? book.up : book.down).asks) {
      if (l.price > cap) break;
      depth += this.plan.shareSteps ? l.size : l.price * l.size;
      if (depth + 1e-8 >= targetHundredths / 100) {
        this.data.enoughAt ??= at;
        break;
      }
    }
  }

  dispatch() {
    if (!this.stopped && this.latestBook) this.data.dispatch = this.latestBook;
  }
}

// Keep only public, finite observed values from the encrypted history.
// Missing or malformed optional diagnostics never prevent a restart.
export function parseSpeed(
  data: OpeningSpeed | undefined,
  t: number,
): OpeningSpeed | undefined {
  if (
    !data ||
    typeof data.compare !== "boolean" ||
    !Number.isSafeInteger(data.limit) ||
    data.limit <= 0 ||
    data.limit >= 10000 ||
    !Array.isArray(data.samples)
  )
    return;
  const ts = (n: unknown): n is number =>
    typeof n === "number" && n >= t && n < t + 180;
  const point = (p?: PricePoint) =>
    p && ts(p.at) ? pair(p.at, p.up, p.down) : undefined;
  const signal = (
    s: TimedSignal | undefined,
    early: boolean,
  ): TimedSignal | undefined => {
    if (
      !s ||
      !ts(s.at) ||
      s.at < t + 2 !== early ||
      ![1, -1, 0].includes(s.side) ||
      !(s.venue === "coinbase" || isVenue(s.venue))
    )
      return;
    const p = point(s.price);
    return {
      venue: s.venue,
      at: s.at,
      side: s.side,
      ...(p && p.at <= s.at && s.at - p.at <= 0.5 ? { price: p } : {}),
    };
  };
  const result: OpeningSpeed = {
    limit: data.limit,
    compare: data.compare,
    samples: [],
  };
  for (const raw of data.samples.slice(0, 4)) {
    const p = point(raw);
    if (
      p &&
      raw.offset !== undefined &&
      offsets.includes(raw.offset) &&
      p.at >= t + raw.offset &&
      p.at < t + raw.offset + 0.5 &&
      !result.samples.some((v) => v.offset === raw.offset)
    )
      result.samples.push({ ...p, offset: raw.offset });
  }
  if (data.compare) result.early = signal(data.early, true);
  result.standard = signal(data.standard, false);
  result.firstCheck = point(data.firstCheck);
  result.dispatch = point(data.dispatch);
  result.minAsk = price(data.minAsk);
  if (ts(data.enoughAt)) result.enoughAt = data.enoughAt;
  if (ts(data.wsInRangeAt)) result.wsInRangeAt = data.wsInRangeAt;
  return result;
}

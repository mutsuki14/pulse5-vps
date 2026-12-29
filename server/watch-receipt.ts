// Delays are relative to the ambiguous receipt, never to the opening.
// No retry can reserve, sign or send. Keep at most one remote read in flight.
import type { reconcile } from "./reconcile";
type Result = Awaited<ReturnType<typeof reconcile>>;
export function watchReceipt(
  read: () => Promise<Result>,
  report: (result: Result) => void,
) {
  const offsets = [5000, 15000, 30000, 60000];
  const start = performance.now();
  let index = 0,
    closed = false,
    reading = false,
    extra = 0,
    nudged = false,
    readyAt = start,
    timer: ReturnType<typeof setTimeout>;
  function schedule() {
    clearTimeout(timer);
    const due = start + offsets[index];
    const now = performance.now();
    // Merge a hint close to a timed read instead of starting two GET
    // sequences milliseconds apart. A slow GET can also cross a deadline.
    const early = Math.max(now, readyAt);
    const when = nudged && early + 1000 <= due ? early : Math.max(readyAt, due);
    const delay = Math.max(0, Math.ceil(when - now));
    timer = setTimeout(() => void poll(), delay);
    timer.unref?.();
  }
  async function poll() {
    if (closed || reading) return;
    const at = performance.now();
    if (at >= start + offsets[index]) index++;
    else if (nudged && at >= readyAt) extra++;
    else return schedule();
    nudged = false;
    reading = true;
    let result: Result;
    try {
      result = await read();
    } catch {
      result = "unavailable";
    }
    reading = false;
    readyAt = performance.now() + 1000;
    if (closed) return;
    if (result === "pending" || result === "unavailable") {
      if (result === "unavailable") {
        // Never accelerate an unavailable/rate-limited verification endpoint.
        nudged = false;
        extra = 3;
      }
      // Slow responses shouldn't create a burst of catch-up reads.
      while (
        index < offsets.length &&
        performance.now() - start > offsets[index]
      )
        index++;
      if (index < offsets.length) {
        schedule();
        return;
      }
      result = "review";
    }
    closed = true;
    report(result);
  }
  schedule();
  function stop() {
    closed = true;
    clearTimeout(timer);
  }
  // Untrusted scheduling hint only. Bound extra reads and keep the original
  // timed checks anchored to the POST even during a burst of trade updates.
  function wake() {
    if (closed || nudged || extra >= 3 || index >= offsets.length) return false;
    nudged = true;
    if (!reading) schedule();
    return true;
  }
  return Object.assign(stop, { wake });
}

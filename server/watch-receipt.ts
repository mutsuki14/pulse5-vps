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
    timer: ReturnType<typeof setTimeout>;
  function schedule() {
    const delay = Math.max(0, start + offsets[index++] - performance.now());
    timer = setTimeout(() => void poll(), delay);
    timer.unref?.();
  }
  async function poll() {
    if (closed) return;
    let result: Result;
    try {
      result = await read();
    } catch {
      result = "unavailable";
    }
    if (closed) return;
    if (result === "pending" || result === "unavailable") {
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
    report(result);
  }
  schedule();
  return () => {
    closed = true;
    clearTimeout(timer);
  };
}

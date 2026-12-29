import type { ClockMetrics, HealthItem } from "../shared/background";

// These samples never enter the trading clock, deadline or eligibility path.
const endpoint = "https://clob.polymarket.com/time";
const minute = 60_000,
  limit = 3000,
  period = 5 * minute;
type Notify = (kind: "alert" | "service", text: string) => void;
type Timer = ReturnType<typeof setTimeout>;

// One alert per persistent condition. Do not declare a recovery on a
// single lucky reading or treat a missing sample as a healthy clock.
function transitions(notify: Notify, recovery: string) {
  let last = "",
    active = "",
    count = 0;
  return (problem: string) => {
    count = last === problem ? count + 1 : 1;
    last = problem;
    if (active !== problem && count >= (problem ? 3 : 2)) {
      active = problem;
      try {
        void Promise.resolve(
          notify(problem ? "alert" : "service", problem || recovery),
        ).catch(() => {});
      } catch {
        /* Clock observations cannot block the execution loop. */
      }
    }
    return !!active;
  };
}

function backoff(value: string | null) {
  const wait =
    value && /^\d+$/.test(value)
      ? Number(value) * 1000
      : Date.parse(value ?? "") - Date.now();
  return Math.min(24 * 60 * minute, Math.max(period, wait || 0));
}

async function timestamp(response: Response, signal: AbortSignal) {
  const stream = response.body;
  // Never retain arbitrary proxy responses, HTML, or error text.
  if (
    !stream ||
    response.status !== 200 ||
    Number(response.headers.get("age")) > 0 ||
    Number(response.headers.get("content-length")) > 32
  ) {
    void stream?.cancel().catch(() => {});
    throw Error();
  }
  const reader = stream.getReader();
  let size = 0,
    raw = "";
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > 32) {
        cancel();
        throw Error();
      }
      raw += String.fromCharCode(...next.value);
    }
    signal.throwIfAborted();
    // The public endpoint may serialize its integer as a number or a string.
    const match = /^([1-9]\d{9})$|^"([1-9]\d{9})"$/.exec(raw.trim());
    if (!match) throw Error();
    return Number(match[1] ?? match[2]) * 1000;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

type Sample = { wall: number; mono: number };
const mark = (): Sample => ({ wall: Date.now(), mono: performance.now() });
const jump = (a: Sample, b: Sample) =>
  Math.round(b.wall - a.wall - (b.mono - a.mono));

export function createTimeMonitor(notify: Notify) {
  let running = false,
    timer: Timer | undefined,
    active: AbortController | undefined;
  let item: HealthItem, prev: Sample, wake: ClockMetrics["scheduling"];
  let checkClock: ReturnType<typeof transitions>,
    checkWake: ReturnType<typeof transitions>;
  let delays: number[] = [];
  let cooldown = 0;

  function schedule(wait: number) {
    const now = Date.now();
    // Keep clear of the pre-open sample and the start of the live window.
    const phase = (now + wait) % period;
    if (phase < 10_000) wait += 10_000 - phase;
    else if (phase >= period - 10_000) wait += period - phase + 10_000;
    item.next = Math.ceil((now + wait) / 1000);
    timer = setTimeout(() => {
      if (!running) return;
      const now = Date.now() % period;
      if (now < 10_000 || now >= period - 10_000) return schedule(0);
      void sample();
    }, wait);
    timer.unref?.();
  }

  async function sample() {
    const controller = (active = new AbortController());
    const signal = controller.signal;
    const begin = mark();
    cooldown = begin.mono + minute;
    let retry = minute;
    const fail = "VPS 对时连续失败，请检查时间接口";
    const skew = "VPS 时钟持续偏移，请检查系统自动校时";
    let problem = fail,
      note = "未取得有效的 Polymarket 时间，仅监测本机时钟";
    const metrics: ClockMetrics = {};
    const timeout = setTimeout(() => controller.abort(), limit);
    timeout.unref?.();
    item.next = undefined;
    try {
      const stopped = new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(Error()), { once: true }),
      );
      const read = async () => {
        const response = await fetch(endpoint, {
          cache: "no-store",
          redirect: "error",
          credentials: "omit",
          signal,
          headers: {
            "Cache-Control": "no-cache",
            Accept: "application/json, text/plain",
          },
        });
        if (response.status === 429)
          retry = backoff(response.headers.get("retry-after"));
        return timestamp(response, signal);
      };
      const stamp = await Promise.race([read(), stopped]);
      const end = mark();
      const rtt = end.mono - begin.mono;
      if (signal.aborted || rtt < 0 || rtt > limit) throw Error();
      metrics.rttMs = Math.round(rtt);
      // A timestamp S is produced somewhere in the round trip and represents
      // [S,S+1s). Use that whole interval, not S as a millisecond measurement.
      const step = jump(begin, end);
      if (Math.abs(step) > 250) {
        metrics.wallJumpMs = step;
        problem = skew;
        note = "采样期间本机时间跳变，已丢弃本次偏差估计";
      } else {
        metrics.offsetMs = Math.round(
          stamp + 500 - (begin.wall + end.wall) / 2,
        );
        metrics.uncertaintyMs = Math.ceil(500 + (rtt + Math.abs(step)) / 2);
        const abnormal =
          Math.abs(metrics.offsetMs) - metrics.uncertaintyMs >= 1000;
        problem = abnormal ? skew : "";
        note = abnormal
          ? "时间偏差超出估算误差至少 1 秒，请检查系统自动校时"
          : "对时未发现明显偏差";
      }
    } catch {
      // Only pre-approved descriptions leave this process.
    } finally {
      clearTimeout(timeout);
    }
    if (active !== controller || !running) return;
    active = undefined;
    const end = mark(),
      drift = jump(prev, end);
    prev = end;
    if (Math.abs(drift) >= 1000 && metrics.wallJumpMs === undefined) {
      metrics.wallJumpMs = drift;
      problem = skew;
      note = "两次检测之间本机时间发生跳变，请检查系统自动校时";
    }
    const sustained = checkClock(problem);
    item = {
      key: "clock",
      at: end.wall / 1000,
      clock: metrics,
      status: problem || sustained ? "error" : "ok",
      failures: problem ? (item.failures ?? 0) + 1 : 0,
      note: sustained && !problem ? "对时恢复待复查" : note,
    };
    cooldown = end.mono + retry;
    schedule(retry);
  }

  function start() {
    if (running) return;
    running = true;
    prev = mark();
    checkClock = transitions(notify, "VPS 对时检查已恢复");
    checkWake = transitions(notify, "开局调度已恢复");
    wake = undefined;
    delays = [];
    item = {
      key: "clock",
      status: "checking",
      note: "等待首次 Polymarket 对时",
    };
    schedule(Math.max(0, Math.ceil(cooldown - prev.mono)));
  }
  function stop() {
    running = false;
    clearTimeout(timer);
    active?.abort();
    active = undefined;
  }
  function opening(slot: number) {
    if (
      !running ||
      (wake && slot <= wake.slot) ||
      !Number.isSafeInteger(slot) ||
      slot % 300
    )
      return;
    const delayMs = Date.now() - (slot + 2) * 1000;
    if (delayMs < 0 || delayMs >= period) return;
    delays.push(delayMs);
    if (delays.length > 72) delays.shift();
    const sorted = [...delays].sort((a, b) => a - b);
    wake = {
      slot,
      delayMs,
      p95Ms: sorted[Math.ceil(delays.length * 0.95) - 1],
      count: delays.length,
      sustained: checkWake(
        delayMs >= 1000 ? "开局调度持续延迟，请检查 VPS 负载与时钟" : "",
      ),
    };
  }
  function snapshot(): HealthItem | undefined {
    if (!running) return;
    return {
      ...item,
      ...(wake?.sustained ? { status: "error" as const } : {}),
      clock: { ...item.clock, scheduling: wake && { ...wake } },
    };
  }
  return { start, stop, opening, snapshot };
}

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RunHealth } from "./health";
import { createTimeMonitor } from "./time-monitor";

const slot = 1798386900;
const notify = vi.fn();
const request = vi.fn<typeof fetch>();
const current = (difference = 0) =>
  new Response(String(Math.floor(Date.now() / 1000) + difference));
let monitor: ReturnType<typeof createTimeMonitor>;

beforeEach(() => {
  vi.useFakeTimers({ now: (slot + 30) * 1000 });
  notify.mockClear();
  vi.stubGlobal(
    "fetch",
    request.mockReset().mockImplementation(async () => current()),
  );
  monitor = createTimeMonitor(notify);
});
afterEach(() => {
  monitor.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("reserves the opening window, measures RTT and includes both network delay and seconds precision", async () => {
  vi.setSystemTime((slot - 5) * 1000);
  request.mockImplementationOnce(
    () =>
      new Promise((resolve) =>
        setTimeout(
          () => resolve(new Response(JSON.stringify(String(slot + 10)))),
          200,
        ),
      ),
  );
  monitor.start();
  monitor.start();
  await vi.advanceTimersByTimeAsync(14_999);
  expect(request).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(201);
  expect(request).toHaveBeenCalledExactlyOnceWith(
    "https://clob.polymarket.com/time",
    expect.objectContaining({
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    }),
  );
  expect(monitor.snapshot()).toMatchObject({
    status: "ok",
    clock: { offsetMs: 400, uncertaintyMs: 600, rttMs: 200 },
  });
  const health = new RunHealth();
  health.result("clock", false, undefined, "rollback");
  expect(
    health
      .snapshot(
        undefined,
        undefined,
        Infinity,
        false,
        undefined,
        monitor.snapshot(),
      )
      .find((x) => x.key === "clock"),
  ).toMatchObject({
    status: "error",
    note: "rollback",
    clock: { offsetMs: 400 },
  });
});

it("requires three consecutive clear offsets and two good checks, without repeating alerts", async () => {
  request.mockImplementation(async () => current(-3));
  monitor.start();
  await vi.advanceTimersByTimeAsync(119999);
  expect(notify).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60001);
  expect(notify.mock.calls).toEqual([
    ["alert", "VPS 时钟持续偏移，请检查系统自动校时"],
  ]);
  request.mockImplementation(async () => current());
  await vi.advanceTimersByTimeAsync(60000);
  expect(monitor.snapshot()?.status).toBe("error");
  await vi.advanceTimersByTimeAsync(60000);
  expect(monitor.snapshot()?.status).toBe("ok");
  expect(notify.mock.calls[1]).toEqual(["service", "VPS 对时检查已恢复"]);
});

it("rejects oversized, cached and malformed replies and never publishes upstream text", async () => {
  request
    .mockResolvedValueOnce(new Response("private".repeat(16)))
    .mockResolvedValueOnce(
      new Response(String(slot + 90), { headers: { Age: "2" } }),
    )
    .mockResolvedValueOnce(new Response("private"));
  monitor.start();
  await vi.advanceTimersByTimeAsync(120000);
  expect(notify.mock.calls).toEqual([
    ["alert", "VPS 对时连续失败，请检查时间接口"],
  ]);
  expect(monitor.snapshot()?.failures).toBe(3);
  expect(JSON.stringify(monitor.snapshot())).not.toContain("private");
  expect(monitor.snapshot()?.clock?.offsetMs).toBeUndefined();
  await vi.advanceTimersByTimeAsync(120000);
  expect(notify.mock.calls[1]).toEqual(["service", "VPS 对时检查已恢复"]);
});

it("honours Retry-After across stop/start and aborts hung probes", async () => {
  request
    .mockResolvedValueOnce(
      new Response(null, { status: 429, headers: { "Retry-After": "600" } }),
    )
    .mockImplementationOnce(() => new Promise(() => {}));
  monitor.start();
  await vi.advanceTimersByTimeAsync(1);
  monitor.stop();
  monitor.start();
  await vi.advanceTimersByTimeAsync(599998);
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(3001);
  expect(request.mock.calls[1][1]?.signal?.aborted).toBe(true);
  expect(monitor.snapshot()?.status).toBe("error");
  await vi.advanceTimersByTimeAsync(60000);
  expect(monitor.snapshot()?.status).toBe("ok");
});

it("stops in-flight checks and prevents late responses or fast restarts from overwriting new state", async () => {
  let complete!: (response: Response) => void;
  request.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  monitor.start();
  await vi.advanceTimersByTimeAsync(1);
  monitor.stop();
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
  expect(monitor.snapshot()).toBeUndefined();
  monitor.start();
  complete(current(100));
  await vi.advanceTimersByTimeAsync(100);
  expect(request).toHaveBeenCalledTimes(1);
  expect(monitor.snapshot()?.status).toBe("checking");
  monitor.stop();
  await vi.advanceTimersByTimeAsync(60000);
  expect(request).toHaveBeenCalledTimes(1);
});

it("compares monotonic and wall clocks and discards samples spanning a wall clock step", async () => {
  request.mockImplementationOnce(async () => {
    vi.setSystemTime(Date.now() + 2000);
    return current();
  });
  monitor.start();
  await vi.advanceTimersByTimeAsync(1);
  expect(monitor.snapshot()?.clock?.wallJumpMs).toBe(2000);
  expect(monitor.snapshot()?.clock?.offsetMs).toBeUndefined();
  vi.setSystemTime(Date.now() - 5000);
  await vi.advanceTimersByTimeAsync(60000);
  expect(monitor.snapshot()?.clock?.wallJumpMs).toBe(-5000);
});

it("deduplicates openings and reports sustained +2s lag, recovery and rolling P95", () => {
  monitor.start();
  function open(i: number, late: number) {
    const t = slot + 300 * i;
    vi.setSystemTime((t + 2) * 1000 + late);
    monitor.opening(t);
    monitor.opening(t);
  }
  for (let i = 0; i < 4; i++) open(i, 1000);
  expect(monitor.snapshot()?.clock?.scheduling).toMatchObject({
    count: 4,
    sustained: true,
    p95Ms: 1000,
  });
  expect(notify.mock.calls).toEqual([
    ["alert", "开局调度持续延迟，请检查 VPS 负载与时钟"],
  ]);
  for (let i = 4; i < 76; i++) open(i, 0);
  expect(monitor.snapshot()?.clock?.scheduling).toMatchObject({
    count: 72,
    sustained: false,
    p95Ms: 0,
    delayMs: 0,
  });
  expect(notify.mock.calls[1]).toEqual(["service", "开局调度已恢复"]);
});

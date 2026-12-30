import { expect, it, vi } from "vitest";
import {
  calculateBoard,
  prepareArchive,
  type BoardState,
} from "./calculations";
import { modes, type Decision, type Round } from "./pulse";

const t = 1798597200;
const state: BoardState = {
  now: t + 310,
  stored: true,
  feedOk: true,
  fetching: false,
  configured: false,
  canReview: false,
  lastBar: t + 300,
};
function round(at: number, ai?: Decision["status"]): Round {
  const pick = { side: 1, prior: 0, need: 0.23 };
  return {
    t: at,
    source: at < t ? "archive" : "live",
    picks: { strict: pick, normal: pick, base: pick },
    official: { side: -1, start: 101, end: 100 },
    ai: ai ? { status: ai, at: at + 10, confidence: null, latency: 10 } : null,
  } as Round;
}

it("skips only the frozen archive's AI streak and keeps live alarms across refreshes", () => {
  const old = round(t - 8 * 86400);
  const read = vi.fn(() => null);
  Object.defineProperty(old, "ai", { get: read });
  const rows = [old, round(t - 300)];
  const replay = prepareArchive(rows);
  expect(replay.rows).toBe(rows);
  expect(replay.hasAi).toBe(false);
  const live = [round(t, "support")];
  const first = calculateBoard(replay, live, "strict", state);
  expect(first.run).toBe(3);
  expect(first.aiRun).toBe(1);
  live.push(round(t + 300, "support"));
  const next = calculateBoard(replay, live, "strict", state);
  expect(next.aiRun).toBe(2);
  expect(next.alerts.map((a) => a.aiAlarm)).toEqual([false, true]);
  expect(read).toHaveBeenCalledOnce();
  expect(next).toEqual(calculateBoard(rows, live, "strict", state));
});

it("retains archived AI decisions and streaks at the replay boundary, including non-signals", () => {
  const rows = [round(t - 600, "support"), round(t - 300, "uncertain")];
  const replay = prepareArchive(rows);
  expect(prepareArchive([rows[1]]).hasAi).toBe(true);
  const live = [round(t, "support")];
  for (const mode of modes) {
    const board = calculateBoard(replay, live, mode, state);
    expect(board).toEqual(calculateBoard(rows, live, mode, state));
    expect(board.aiRun).toBe(2);
    expect(board.alerts[0].aiAlarm).toBe(true);
  }
});

it("does not cache mutable inputs to calculateBoard", () => {
  const rows = [round(t - 300)];
  expect(calculateBoard(rows, [], "strict", state).aiRun).toBe(0);
  rows[0] = round(t - 300, "support");
  expect(calculateBoard(rows, [], "strict", state).aiRun).toBe(1);
});

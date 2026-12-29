import type { HealthItem, LocalState } from "../shared/background";

type Key = HealthItem["key"];
const keys: Key[] = [
  "signal",
  "ledger",
  "book",
  "country",
  "wallet",
  "clock",
  "stream",
  "storage",
  "loop",
];

// No transport errors, URLs, account identifiers or credentials enter status.
export class RunHealth {
  private entries = new Map<Key, HealthItem>();

  reset() {
    this.entries.clear();
  }

  result(key: Key, ok: boolean, ms?: number, note?: string) {
    this.entries.set(key, {
      key,
      status: ok ? "ok" : "error",
      at: Date.now() / 1000,
      failures: ok ? 0 : (this.entries.get(key)?.failures ?? 0) + 1,
      ms,
      note,
    });
  }

  async read<T>(
    key: Key,
    action: () => Promise<T>,
    ok: (value: T) => boolean = () => true,
  ): Promise<T> {
    const start = performance.now();
    const current: HealthItem = {
      ...this.entries.get(key),
      key,
      status: "checking",
    };
    this.entries.set(key, current);
    let success = false;
    try {
      const value = await action();
      success = ok(value);
      return value;
    } finally {
      if (this.entries.get(key) === current)
        this.result(key, success, Math.round(performance.now() - start));
    }
  }

  snapshot(
    stream: LocalState["stream"],
    next: number | undefined,
    deadline: number,
    busy: boolean,
    probes?: ReadonlyMap<string, number>,
    clock?: HealthItem,
  ): HealthItem[] {
    return keys.map((key): HealthItem => {
      if (key === "loop")
        return {
          key,
          status:
            deadline === Infinity
              ? "idle"
              : performance.now() > deadline
                ? "error"
                : busy
                  ? "checking"
                  : "ok",
          next,
          note:
            deadline === Infinity
              ? "暂无调度任务"
              : performance.now() > deadline
                ? "调度超时"
                : busy
                  ? "本轮核验中"
                  : "已安排下一轮",
        };
      if (key === "stream" && stream)
        return {
          key,
          status: stream.fresh
            ? "ok"
            : stream.t === undefined
              ? "idle"
              : "error",
          at: stream.at,
          note: stream.fresh
            ? "实时价格提醒正常"
            : stream.t === undefined
              ? "等待订阅"
              : "提醒不可用，继续通过 HTTP 核验",
        };
      const value = this.entries.get(key) ?? { key, status: "idle" as const };
      if (key === "clock" && clock) {
        // A remote time check is purely observational. It can never clear
        // the execution path's existing local clock rollback guard.
        if (value.status === "error")
          return { ...clock, status: "error", note: value.note };
        return clock;
      }
      const due = probes?.get(key);
      return Number.isFinite(due) ? { ...value, next: due } : value;
    });
  }
}

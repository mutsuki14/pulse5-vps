import {
  defaultMinimum,
  latestEntryEnd,
  openingEnd,
  validLateEntry,
  type LateEntry,
} from "@shared/entry-window";
import { cents } from "@shared/live-order";

// An untouched minimum follows edits to the ceiling. Once confirmed, a plan
// carries the exact two prices, even if the browser has since been closed.
type Draft = {
  enabled: boolean;
  minimum?: string;
  until: string;
};

export function entryDraft(late?: LateEntry): Draft {
  return {
    enabled: !!late,
    minimum: late && String(late.min / 100),
    until: String(late?.until ?? latestEntryEnd),
  };
}

export function readEntry(draft: Draft, limit: number) {
  const validLimit = limit > 0 && limit < 10000;
  const minimum =
    draft.minimum ?? (validLimit ? String(defaultMinimum(limit) / 100) : "");
  let late: LateEntry | undefined;
  let error = "";
  if (draft.enabled) {
    const candidate = {
      min: cents(minimum),
      until: /^\d{2,3}$/.test(draft.until) ? Number(draft.until) : 0,
    };
    if (!validLimit) error = "请先设置每份最高买价。";
    else if (candidate.until <= openingEnd || candidate.until > latestEntryEnd)
      error = "请填写 56 至 180 的整数秒数。";
    else if (!validLateEntry(candidate, limit))
      error = "触发下限须大于 0 且不高于每份最高买价，最多两位小数。";
    else late = candidate;
  }
  return { minimum, late, error };
}

export function entrySummary(late: LateEntry | undefined, limit: number) {
  return late
    ? "第 55 秒起，最低卖价 " +
        late.min / 100 +
        "–" +
        limit / 100 +
        "¢，第 " +
        late.until +
        " 秒截止"
    : "第 2 秒起，第 55 秒截止";
}

export function EarlyOption({
  checked,
  onChange,
  disabled,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled: boolean;
}) {
  return (
    <div className="pm-entry">
      <label className="pm-check">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
        />
        极速开局模拟（只读）
      </label>
      <p className="pm-meta">
        开局后前 2
        秒尝试计算模拟信号，对比标准信号和两次卖价。模拟不下单、不占额度，也不会自动切换到实盘。
        实盘仍按标准信号从第 2 秒起核验。
      </p>
    </div>
  );
}

export function EntryWindow({
  draft,
  limit,
  onChange,
  disabled,
}: {
  draft: Draft;
  limit: number;
  onChange: (next: Draft) => void;
  disabled: boolean;
}) {
  const { minimum, late, error } = readEntry(draft, limit);
  return (
    <div className="pm-entry">
      <label className="pm-check">
        <input
          type="checkbox"
          checked={draft.enabled}
          disabled={disabled}
          onChange={(e) => onChange({ ...draft, enabled: e.target.checked })}
        />
        延长下单时段
      </label>
      {draft.enabled && (
        <>
          <div className="pm-fields">
            <label className="pm-input">
              触发下限
              <span>
                <input
                  inputMode="decimal"
                  autoComplete="off"
                  disabled={disabled}
                  value={minimum}
                  maxLength={10}
                  onChange={(e) =>
                    onChange({ ...draft, minimum: e.target.value })
                  }
                />
                <small>美分</small>
              </span>
            </label>
            <label className="pm-input">
              开局后截止时间
              <span>
                <input
                  inputMode="numeric"
                  autoComplete="off"
                  disabled={disabled}
                  value={draft.until}
                  maxLength={10}
                  onChange={(e) =>
                    onChange({ ...draft, until: e.target.value })
                  }
                />
                <small>秒</small>
              </span>
            </label>
          </div>
          {error && (
            <p role="alert" className="pm-field-error">
              {error}
            </p>
          )}
          {late && (
            <p className="pm-meta">
              第 55 秒起至第 {late.until} 秒前，开局方向的最低卖价在{" "}
              {late.min / 100}–{limit / 100}
              ¢（含两端）才可提交。下限用于触发，实际成交价可能更低。
            </p>
          )}
          <p className="pm-meta">
            只沿用本场实时开局信号，不改用 60 秒复核。已预留的场次不重复下单。
            首次确认启用时会升级本机订单表，保留历史记录和原有额度。
          </p>
        </>
      )}
      {!draft.enabled && (
        <p className="pm-meta">
          当前第 55 秒截止。开启后可按卖价区间等待至第 180 秒前。
        </p>
      )}
    </div>
  );
}

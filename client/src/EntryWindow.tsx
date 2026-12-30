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

export function readEntry(draft: Draft, limit: number, gtd = false) {
  const validLimit = limit > 0 && limit < 10000;
  const minimum =
    draft.minimum ?? (validLimit ? String(defaultMinimum(limit) / 100) : "");
  let late: LateEntry | undefined;
  let error = "";
  // Keep edits to the original mode in the form but never submit them with GTD.
  if (draft.enabled && !gtd) {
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

export function entrySummary(
  late: LateEntry | undefined,
  limit: number,
  gtd = false,
) {
  if (gtd) return "第 2 秒起至第 55 秒前提交，第 180 秒到期";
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

export function GtdTerms({ fixedShares = false }: { fixedShares?: boolean }) {
  return (
    <>
      <p className="pm-meta">
        开局后第 2 秒起至第 55
        秒前，按不超过最高买价的有效报价提交一次。可立即成交，也可挂在盘口等待，剩余份数设为开局后第
        180 秒到期。没有最低触发价。
      </p>
      <p className="pm-meta">
        {fixedShares
          ? "按本档指定份数挂单，实际支出以成交记录为准。"
          : "按本档本金折算份数，向下取整至 0.01 份。"}
        部分成交按实际成交额记一笔，确认零成交不升档。即使未全部成交，仍占用全额预留。暂停或停止会请求撤销余单，撤单确认前仍可能成交。
      </p>
    </>
  );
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
  gtd = false,
  fixedShares = false,
  onGtdChange,
  supportsGtd = false,
}: {
  draft: Draft;
  limit: number;
  onChange: (next: Draft) => void;
  disabled: boolean;
  gtd?: boolean;
  fixedShares?: boolean;
  supportsGtd?: boolean;
  onGtdChange?: (gtd: boolean) => void;
}) {
  const { minimum, late, error } = readEntry(draft, limit, gtd);
  return (
    <div className="pm-entry">
      {onGtdChange && (supportsGtd || gtd) && (
        <label className="pm-input pm-signal-options">
          下单模式
          <select
            disabled={disabled || fixedShares}
            value={gtd ? "gtd" : "fok"}
            onChange={(e) => onGtdChange(e.target.value === "gtd")}
          >
            <option value="fok">原有模式 · 即时全额成交（FOK）</option>
            <option value="gtd" disabled={!supportsGtd}>
              限价挂单 · 到期失效（GTD）
            </option>
          </select>
        </label>
      )}
      {gtd ? (
        supportsGtd ? (
          <GtdTerms fixedShares={fixedShares} />
        ) : (
          <p className="pm-field-error" role="alert">
            当前后台未确认支持限价挂单，请先检查 VPS 版本。
          </p>
        )
      ) : (
        <>
          <label className="pm-check">
            <input
              type="checkbox"
              checked={draft.enabled}
              disabled={disabled}
              onChange={(e) =>
                onChange({ ...draft, enabled: e.target.checked })
              }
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
                只沿用本场实时开局信号，不改用 60
                秒复核。已预留的场次不重复下单。
                首次确认启用时会升级本机订单表，保留历史记录和原有额度。
              </p>
            </>
          )}
          {!draft.enabled && (
            <p className="pm-meta">
              当前第 55 秒截止。开启后可按卖价区间等待至第 180 秒前。
            </p>
          )}
        </>
      )}
    </div>
  );
}

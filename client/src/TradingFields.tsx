import { reviewLabel, type Source } from "@shared/api";
import { cents } from "@shared/live-order";
import { labels, modes, type Mode } from "@shared/pulse";
import { SharePresets } from "./SharePresets";
import { num } from "./ui";

export function CashInput({
  label,
  unit,
  value,
  onChange,
  disabled,
}: {
  label: string;
  unit: string;
  value: string;
  onChange: (v: string) => void;
  disabled: boolean;
}) {
  return (
    <label className="pm-input">
      {label}
      <span>
        <input
          inputMode="decimal"
          autoComplete="off"
          placeholder="未设置"
          maxLength={10}
          disabled={disabled}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
        <small>{unit}</small>
      </span>
    </label>
  );
}

export function SignalFields({
  source,
  mode,
  setSource,
  setMode,
  disabled,
}: {
  source: Source;
  mode: Mode;
  setSource: (source: Source) => void;
  setMode: (mode: Mode) => void;
  disabled: boolean;
}) {
  return (
    <div className="pm-fields pm-signal-options">
      <label className="pm-input">
        信号来源
        <select
          disabled={disabled}
          value={source}
          onChange={(e) => setSource(e.target.value as Source)}
        >
          <option value="auto">自动选择</option>
          {Object.entries(reviewLabel).map(([v, name]) => (
            <option key={v} value={v}>
              {name} · {v === "gate" ? "USDT" : "USD"}
            </option>
          ))}
        </select>
      </label>
      <label className="pm-input">
        开局信号
        <select
          disabled={disabled}
          value={mode}
          onChange={(e) => setMode(e.target.value as Mode)}
        >
          {modes.map((m) => (
            <option key={m} value={m}>
              {labels[m]}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

export function LadderFields({
  fixedShares,
  setShareSelected,
  supportsFixedShares,
  fields,
  updateFields,
  disabled,
  next,
  shareCaps,
}: {
  fixedShares: boolean;
  setShareSelected: (value: boolean) => void;
  supportsFixedShares: boolean;
  fields: string[];
  updateFields: (fields: string[]) => void;
  disabled: boolean;
  next?: number;
  shareCaps?: number[];
}) {
  return (
    <>
      {(supportsFixedShares || fixedShares) && (
        <div className="pm-tabs" role="group" aria-label="下单单位">
          {["固定本金", "固定份额"].map((label, i) => (
            <button
              key={label}
              type="button"
              aria-pressed={fixedShares === !!i}
              disabled={disabled || (!!i && !supportsFixedShares)}
              onClick={() => setShareSelected(!!i)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {fixedShares && (
        <p className="pm-meta">
          固定份额使用 GTD 限价挂单。按每档指定份数提交，可部分成交。FOK
          买入仅支持按金额下单。
        </p>
      )}
      <div className="pm-flex pm-stakes-head">
        <b>{fixedShares ? "每档份数" : "连错下注金额"}</b>
        {fixedShares && (
          <button
            type="button"
            className="pm-text"
            disabled={disabled || !cents(fields[0])}
            onClick={() => updateFields(Array<string>(8).fill(fields[0]))}
          >
            按首笔填同份数
          </button>
        )}
        <button
          type="button"
          className="pm-text"
          disabled={disabled}
          onClick={() => updateFields(Array<string>(8).fill(""))}
        >
          {fixedShares ? "清空份数" : "清空金额"}
        </button>
      </div>
      {fixedShares && (
        <SharePresets
          fields={fields}
          disabled={disabled || !supportsFixedShares}
          apply={updateFields}
        />
      )}
      <div className="pm-ladder">
        {fields.map((v, i) => (
          <div key={i} className={next === i + 1 ? "current" : ""}>
            <CashInput
              label={"第 " + (i + 1) + " 笔" + (i ? " · 连错 " + i : " · 首笔")}
              value={v}
              unit={fixedShares ? "份" : "USD"}
              disabled={disabled}
              onChange={(text) =>
                updateFields(fields.map((x, j) => (j === i ? text : x)))
              }
            />
            {shareCaps && (
              <small className="pm-share-cap">
                本金 ≤ ${num(shareCaps[i] / 100)}
              </small>
            )}
          </div>
        ))}
      </div>
    </>
  );
}

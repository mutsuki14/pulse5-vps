import { useState } from "react";
import { cents } from "@shared/live-order";
import { readDraft, shareDraftKey, tripleShares } from "./lib/livePlan";

const presetKeys = [1, 2, 3].map((n) => shareDraftKey + ".preset." + n);
function complete(fields: string[]) {
  return (
    fields.length === 8 && fields.every((v) => v.length <= 10 && cents(v) > 0)
  );
}

export function SharePresets({
  fields,
  disabled,
  apply,
}: {
  fields: string[];
  disabled: boolean;
  apply: (fields: string[]) => void;
}) {
  const [slots, setSlots] = useState(() => presetKeys.map(readDraft));
  const [error, setError] = useState(false);
  const canSave = complete(fields);
  const first = fields[0].trim() || "10";
  const ladder = tripleShares(first);
  const applied = ladder?.every((v, i) => cents(v) === cents(fields[i]));

  function save(i: number) {
    if (disabled || !canSave) return;
    if (complete(slots[i]) && !window.confirm(`用当前八档覆盖预设 ${i + 1}？`))
      return;
    try {
      const values = fields.map((v) => v.trim());
      localStorage.setItem(presetKeys[i], JSON.stringify(values));
      setSlots(slots.map((slot, j) => (i === j ? values : slot)));
      setError(false);
    } catch {
      setError(true);
    }
  }

  return (
    <div className="pm-share-presets">
      <div className="pm-triple">
        <div className="pm-flex">
          <b>逐档 ×3</b>
          <button
            type="button"
            className="pm-button alt"
            disabled={disabled || !ladder || applied}
            onClick={() => {
              if (ladder) apply(ladder);
            }}
          >
            {applied ? "已按 3 倍填入" : "按 3 倍填入八档"}
          </button>
        </div>
        <p className="pm-meta">修改第 1 笔可更换起始份数，留空时从 10 份起。</p>
        {ladder ? (
          <p className="pm-triple-preview" aria-label="八档份数预览">
            {ladder.join(" → ")} 份
          </p>
        ) : (
          <p className="pm-field-error" role="alert">
            {cents(first)
              ? "第 8 档超出可填写范围，请降低起始份数后再生成。"
              : "起始份数须大于 0，最多两位小数。"}
          </p>
        )}
      </div>
      <details>
        <summary>自定义八档预设</summary>
        <p className="pm-meta">
          {canSave ? "可保存当前八档" : "请先填全八档有效份数"}
          ，仅存于此浏览器。
        </p>
        {slots.map((values, i) => {
          const saved = complete(values);
          const current =
            saved && values.every((v, j) => cents(v) === cents(fields[j]));
          return (
            <div
              key={i}
              className="pm-share-slot"
              role="group"
              aria-label={`预设 ${i + 1}`}
            >
              <div className="pm-flex">
                <b>预设 {i + 1}</b>
                {saved && (
                  <button
                    type="button"
                    className="pm-text"
                    disabled={disabled || current}
                    onClick={() => apply([...values])}
                  >
                    {current ? "与当前相同" : "填入八档"}
                  </button>
                )}
                <button
                  type="button"
                  className="pm-text"
                  disabled={disabled || !canSave || current}
                  onClick={() => save(i)}
                >
                  {saved ? "覆盖" : "保存当前八档"}
                </button>
              </div>
              {saved && <p className="pm-meta">{values.join(" / ")} 份</p>}
            </div>
          );
        })}
        {error && (
          <p className="pm-field-error" role="alert">
            预设保存失败，请检查浏览器存储权限。
          </p>
        )}
      </details>
    </div>
  );
}

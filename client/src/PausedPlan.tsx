import { useState } from "react";
import type { LocalPlan, LocalState } from "@shared/background";
import { labels } from "@shared/pulse";
import { reviewLabel } from "@shared/api";
import { badLimits, badSizing, cents, principalFor } from "@shared/live-order";
import { CashInput, LadderFields, SignalFields } from "./TradingFields";
import {
  EarlyOption,
  EntryWindow,
  entryDraft,
  entrySummary,
  readEntry,
} from "./EntryWindow";
import { num } from "./ui";

const money = (n: number) => "$" + num(n / 100);
const field = (n: number) => String(n / 100);
const empty = () => Array<string>(8).fill("");

// A paused task may have been created in another browser. Start from the
// confirmed plan, never the workbench drafts or a newly selected preset.
export function PausedPlan({
  state,
  original,
  disabled,
  cancel,
  submit,
}: {
  state: LocalState;
  original: LocalPlan;
  disabled: boolean;
  cancel: () => void;
  submit: (plan: LocalPlan) => void;
}) {
  const [mode, setMode] = useState(original.mode);
  const [source, setSource] = useState(original.source);
  const [fixed, setFixed] = useState(!!original.shareSteps);
  const [shares, setShares] = useState(
    () => original.shareSteps?.map(field) ?? empty(),
  );
  const [stakes, setStakes] = useState(() =>
    original.shareSteps ? empty() : original.stakes.map(field),
  );
  const [cap, setCap] = useState(field(original.limit));
  const [entry, setEntry] = useState(() => entryDraft(original.late));
  const [useGtd, setGtd] = useState(!!original.gtd);
  const [early, setEarly] = useState(!!original.earlyCompare);
  const [review, setReview] = useState(false);
  const gtd = fixed || useGtd;
  const limit = cents(cap);
  const { late, error } = readEntry(entry, limit, gtd);
  const { daily, total } = original;
  const fields = fixed ? shares : stakes;
  const plan: LocalPlan = {
    source,
    mode,
    daily,
    limit,
    stakes: fixed ? [] : stakes.map(cents),
    ...(fixed ? { shareSteps: shares.map(cents) } : {}),
    ...(total !== undefined ? { total } : {}),
    ...(late ? { late } : {}),
    ...(gtd ? { gtd: true } : {}),
    ...(early ? { earlyCompare: true } : {}),
    ...(original.evGate ? { evGate: { ...original.evGate } } : {}),
  };
  const issue =
    (fixed && !state.supportsFixedShares && "请先确认后台支持固定份额") ||
    badSizing(plan, daily) ||
    badLimits({ cost: principalFor(plan, 1), daily, limit }) ||
    (total !== undefined &&
      badSizing(plan, total) &&
      "每档本金不得超过原累计上限") ||
    error;
  const caps =
    !issue && fixed
      ? shares.map((_, i) => principalFor(plan, i + 1))
      : undefined;
  return (
    <div
      className="pm-step-state waiting pm-continue pm-adjust"
      role="group"
      aria-label="调整暂停中的实盘方案"
    >
      <strong>
        {review ? "确认新方案" : "调整方案 · 保留授权"} · {state.walletLabel}
      </strong>
      <p>
        每日上限 {money(daily)}
        {state.today !== undefined && "，今日已用 " + money(state.today)}。
        {total === undefined ? "未设累计上限" : "累计上限 " + money(total)}
        ，本次已用 {money(state.spent)}。更改方案不会重置已用额度或档位。
      </p>
      {review ? (
        <>
          <p>
            {source === "auto" ? "自动选择" : reviewLabel[source]} ·{" "}
            {labels[mode]} · 最高买价 {field(limit)}¢ ·{" "}
            {gtd ? "限价挂单（GTD）" : "即时全额成交（FOK）"}。
            {entrySummary(late, limit, gtd)}。极速开局模拟{early ? "开" : "关"}
            。
          </p>
          <b>{fixed ? "八档固定份额" : "八档固定本金"} · 另计费用</b>
          <div className="pm-ladder pm-confirm-stakes">
            {fields.map((v, i) => (
              <span key={i}>
                第 {i + 1} 笔{" "}
                <b>{fixed ? field(cents(v)) + " 份" : money(cents(v))}</b>
                {caps && <small>本金 ≤ {money(caps[i])}</small>}
              </span>
            ))}
          </div>
          <p>
            确认后将使用真实资金。后台重新核对账户和档位，从下一场开始，不补发暂停期间的订单。
          </p>
        </>
      ) : (
        <>
          <SignalFields
            source={source}
            mode={mode}
            setSource={setSource}
            setMode={setMode}
            disabled={disabled}
          />
          <LadderFields
            fixedShares={fixed}
            setShareSelected={setFixed}
            supportsFixedShares={!!state.supportsFixedShares}
            fields={fields}
            updateFields={fixed ? setShares : setStakes}
            disabled={disabled}
            next={state.step}
            shareCaps={caps}
          />
          <CashInput
            label="每份最高买价"
            unit="¢"
            value={cap}
            onChange={setCap}
            disabled={disabled}
          />
          <EntryWindow
            draft={entry}
            onChange={setEntry}
            limit={limit}
            disabled={disabled}
            gtd={gtd}
            fixedShares={fixed}
            supportsGtd={state.supportsGtd}
            onGtdChange={setGtd}
          />
          <EarlyOption
            checked={early}
            disabled={disabled}
            onChange={setEarly}
          />
        </>
      )}
      {issue && (
        <p role="alert" className="pm-field-error">
          {issue}
        </p>
      )}
      <div className="pm-run-actions">
        <button type="button" className="pm-text" onClick={cancel}>
          取消调整
        </button>
        {review && (
          <button
            type="button"
            className="pm-text"
            disabled={disabled}
            onClick={() => setReview(false)}
          >
            返回修改
          </button>
        )}
        <button
          type="button"
          className="pm-button"
          disabled={disabled || !!issue}
          onClick={() => {
            if (disabled || issue) return;
            if (review) submit(plan);
            else setReview(true);
          }}
        >
          {review ? "确认新方案并继续实盘" : "核对新方案"}
        </button>
      </div>
    </div>
  );
}

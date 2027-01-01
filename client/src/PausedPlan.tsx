import { useState } from "react";
import type { LocalPlan, LocalState, PlanHold } from "@shared/background";
import { labels } from "@shared/pulse";
import { reviewLabel } from "@shared/api";
import {
  badLimits,
  badSizing,
  cents,
  principalFor,
  resolvePreOpenPlan,
  type PreOpenPlan,
} from "@shared/live-order";
import { CashInput, LadderFields, SignalFields } from "./TradingFields";
import {
  EarlyOption,
  EntryWindow,
  HybridTerms,
  PreOpenTerms,
  entryDraft,
  entrySummary,
  readEntry,
} from "./EntryWindow";
import { samePlan } from "./lib/livePlan";
import { dateTime, num, Side } from "./ui";

const money = (n: number) => "$" + num(n / 100);
const field = (n: number) => String(n / 100);
const empty = () => Array<string>(8).fill("");

type Review = NonNullable<PlanHold["review"]>;

// The parent keys this form by pause and order. A different order must
// never inherit the user's choice, even when the session is unchanged.
export function PausedOrderReview({
  order,
  wallet,
  disabled,
  submit,
}: {
  order: Review;
  wallet?: string;
  disabled: boolean;
  submit: (matched: boolean) => void;
}) {
  const [choice, setChoice] = useState<boolean | null>(null);
  const [checked, setChecked] = useState(false);
  return (
    <div role="group" aria-label="核对上笔订单">
      <p>
        {wallet && wallet + " · "}
        {dateTime(order.t)} UTC+8 · <Side value={order.side} />
      </p>
      <p>
        请在{" "}
        <a
          href="https://polymarket.com/portfolio"
          target="_blank"
          rel="noreferrer"
        >
          Polymarket 持仓
        </a>
        核对本场订单和实际成交。部分成交也选「已成交」。
        {order.filled && "已记录部分或全部成交，不能标记未成交。"}
        更新只影响成交记录和档位，不撤单、不退还预留额度，也不会恢复实盘。
      </p>
      {choice === null ? (
        <div className="pm-run-actions">
          <button
            type="button"
            className="pm-button alt"
            disabled={disabled}
            onClick={() => setChoice(true)}
          >
            已成交
          </button>
          <button
            type="button"
            className="pm-button alt"
            disabled={disabled || order.filled}
            onClick={() => setChoice(false)}
          >
            未成交
          </button>
        </div>
      ) : (
        <>
          <p>
            {choice
              ? "标记已成交，按官方结算确定下一档。"
              : "标记未成交，沿用下单前档位。"}
          </p>
          <label className="pm-check">
            <input
              type="checkbox"
              checked={checked}
              disabled={disabled}
              onChange={(e) => setChecked(e.target.checked)}
            />
            {choice ? "已在平台确认成交" : "已在平台确认零成交"}
          </label>
          <div className="pm-run-actions">
            <button
              type="button"
              className="pm-text"
              disabled={disabled}
              onClick={() => {
                setChoice(null);
                setChecked(false);
              }}
            >
              取消核对
            </button>
            <button
              type="button"
              className="pm-button"
              disabled={disabled || !checked || (!choice && order.filled)}
              onClick={() => {
                if (disabled || !checked || (!choice && order.filled)) return;
                setChoice(null);
                setChecked(false);
                submit(choice);
              }}
            >
              确认更新成交记录
            </button>
          </div>
        </>
      )}
    </div>
  );
}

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
  const [useHybrid, setHybrid] = useState(!!original.hybrid);
  const [usePreOpen, setPreOpen] = useState<PreOpenPlan | undefined>(
    original.preOpen ? { ...original.preOpen } : undefined,
  );
  const [early, setEarly] = useState(!!original.earlyCompare);
  const [review, setReview] = useState(false);
  const gtd = fixed || useGtd;
  const preOpen =
    !fixed && !gtd && usePreOpen?.enabled ? usePreOpen : undefined;
  const hybrid = !fixed && !gtd && (useHybrid || !!preOpen);
  const limit = cents(cap);
  const { late, error } = readEntry(entry, limit, gtd, hybrid, preOpen);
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
    ...(hybrid ? { hybrid: true } : {}),
    ...(preOpen ? { preOpen } : {}),
    ...(early ? { earlyCompare: true } : {}),
    ...(original.evGate ? { evGate: { ...original.evGate } } : {}),
  };
  const issue =
    (fixed && !state.supportsFixedShares && "请先确认后台支持固定份额") ||
    (preOpen && !state.supportsPreOpen && "请先确认后台支持盘前策略") ||
    (hybrid &&
      (!state.supportsGtd || !state.supportsHybrid) &&
      "请先确认后台支持智能混合路由") ||
    badSizing(plan, daily) ||
    badLimits({ cost: principalFor(plan, 1), daily, limit }) ||
    (total !== undefined &&
      badSizing(plan, total) &&
      "每档本金不得超过原累计上限") ||
    error;
  const changed = !samePlan(original, plan);
  const held = changed && !!state.planHold;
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
        {review
          ? changed
            ? "确认新方案"
            : "确认原方案"
          : "调整方案 · 保留授权"}{" "}
        · {state.walletLabel}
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
            {preOpen
              ? preOpen.preset === "route1a"
                ? "盘前纯 FOK（Route-1a）+ V2.2-T1 回落"
                : preOpen.preset === "early20s"
                  ? `盘前 ${preOpen.leadSec} 秒早鸟扫描（early20s）+ V2.2-T1 回落`
                  : "盘前混合路由（Route-3b）+ V2.2-T1 回落"
              : hybrid
                ? "智能混合路由（FOK/GTD）"
                : gtd
                  ? "限价挂单（GTD）"
                  : "即时全额成交（FOK）"}
            。{entrySummary(late, limit, gtd, hybrid, original.evGate, preOpen)}
            。极速开局模拟
            {early ? "开" : "关"}。
          </p>
          {preOpen && <PreOpenTerms plan={preOpen} />}
          {hybrid &&
            (!preOpen || resolvePreOpenPlan(preOpen).fallbackHybrid) && (
              <HybridTerms evGate={original.evGate} />
            )}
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
            hybrid={hybrid}
            evGate={original.evGate}
            preOpen={preOpen}
            supportsPreOpen={
              state.supportsGtd && state.supportsHybrid && state.supportsPreOpen
            }
            fixedShares={fixed}
            supportsGtd={state.supportsGtd}
            supportsHybrid={state.supportsGtd && state.supportsHybrid}
            onGtdChange={setGtd}
            onHybridChange={setHybrid}
            onPreOpenChange={setPreOpen}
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
      {held && (
        <p className="pm-meta" role="status">
          本页保留草稿，待上方订单核对完成后再确认新方案。
        </p>
      )}
      {review && !changed && state.planHold && (
        <p className="pm-meta">
          本次未更改方案。继续执行不会确认成交，回执不明时档位暂按已成交计算。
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
          disabled={disabled || !!issue || (review && held)}
          onClick={() => {
            if (disabled || issue || (review && held)) return;
            if (review) submit(plan);
            else setReview(true);
          }}
        >
          {review
            ? changed
              ? "确认新方案并继续实盘"
              : "确认按原方案继续实盘"
            : "核对方案"}
        </button>
      </div>
    </div>
  );
}

import {
  defaultMinimum,
  latestEntryEnd,
  openingEnd,
  validLateEntry,
  type LateEntry,
} from "@shared/entry-window";
import {
  cents,
  resolveEvGate,
  resolvePreOpenPlan,
  type EvGate,
  defaultPreOpenPlan,
  type PreOpenPlan,
} from "@shared/live-order";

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

export function readEntry(
  draft: Draft,
  limit: number,
  gtd = false,
  hybrid = false,
  preOpen?: PreOpenPlan,
) {
  const validLimit = limit > 0 && limit < 10000;
  const minimum =
    draft.minimum ?? (validLimit ? String(defaultMinimum(limit) / 100) : "");
  let late: LateEntry | undefined;
  let error = "";
  // Keep edits to the original mode in the form but never submit them with GTD, Hybrid or PreOpen.
  if (draft.enabled && !gtd && !hybrid && !preOpen?.enabled) {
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
  hybrid = false,
  evGate?: EvGate,
  preOpen?: PreOpenPlan,
) {
  if (preOpen?.enabled) {
    const resolved = resolvePreOpenPlan(preOpen);
    const route =
      resolved.preset === "route1a"
        ? "Route-1a 纯 FOK"
        : resolved.preset === "early20s"
          ? "early20s 盘前早鸟扫描"
          : "Route-3b 混合";
    const fb = resolved.fallbackHybrid
      ? "常规混合路由"
      : `V2.2-T1 纯 FOK（≥${resolved.fallbackMinNetEv / 100}¢）`;
    const srcTag =
      resolved.streakSource === "spot"
        ? "现货防连错"
        : resolved.streakSource === "dual"
          ? "双锁防连错"
          : `执行态防连错（${Math.round(((resolved.execStreakDecaySlots * 5) / 60) * 10) / 10}h 衰减）`;
    return `开盘前 ${resolved.leadSec} 秒${resolved.preset === "early20s" ? "起每秒扫描" : "评估"} ${route}（${srcTag}），盘前未预留时按 ${fb} 核验`;
  }
  if (hybrid) {
    const { makerOffset, makerTtlSec } = resolveEvGate(evGate);
    return `第 2 秒起至第 55 秒前优先 FOK，可回退至被动挂单（卖一价减 ${makerOffset / 100}¢，约 ${makerTtlSec} 秒后请求撤单）`;
  }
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

export function HybridTerms({ evGate }: { evGate?: EvGate }) {
  const gate = resolveEvGate(evGate);
  return (
    <>
      <p className="pm-meta">
        结合现货信号和实时盘口，盘口权重 {gate.bayesianMktWeight / 100}%。
        {gate.enabled
          ? `盘口隐含概率至少 ${gate.minMarketProb / 100}%，模型概率高出盘口不超过 ${gate.maxDivergence / 100} 个百分点。每份 FOK 扣费后净期望须 ≥ ${gate.minNetEv / 100}¢，挂单折减后须 ≥ ${gate.minMakerEv / 100}¢。`
          : "本方案已关闭净期望门槛和盘口偏离保护。"}
      </p>
      <p className="pm-meta">
        FOK 优先。若不满足条件，才考虑按卖一价减 {gate.makerOffset / 100}¢
        挂单，不超过最高买价。
        连错两次起暂停被动挂单。每场最多一单，部分成交也算一次。 约{" "}
        {gate.makerTtlSec} 秒后请求撤销余单，最迟在开局后第 180
        秒发起请求。暂停或停止也会请求撤单，撤单确认前仍可能成交。
      </p>
    </>
  );
}

export function PreOpenTerms({ plan }: { plan: PreOpenPlan }) {
  const resolved = resolvePreOpenPlan(plan);
  const isRoute1a = resolved.preset === "route1a";
  const isEarly20s = resolved.preset === "early20s";
  const srcDesc =
    resolved.streakSource === "spot"
      ? "现货信号防连错（沿用上一场 Coinbase 信号连错状态）"
      : resolved.streakSource === "dual"
        ? `双锁防连错（现货与执行态取严，执行态每 ${Math.round(((resolved.execStreakDecaySlots * 5) / 60) * 10) / 10} 小时衰减 1 级）`
        : `执行态防连错（仅统计实际已成交订单，每 ${Math.round(((resolved.execStreakDecaySlots * 5) / 60) * 10) / 10} 小时自动衰减 1 级，避免未成交高价场次误清零连错保护）`;
  return (
    <>
      <p className="pm-meta pm-caution">
        实验性盘前实盘 ·{" "}
        {isRoute1a
          ? "Route-1a"
          : isEarly20s
            ? `early20s（提前 ${resolved.leadSec} 秒起每秒扫描）`
            : "Route-3b"}{" "}
        在开盘前 {resolved.leadSec} 秒{isEarly20s ? "起" : ""}尝试下单。
        盘前固定使用 Coinbase BTC-USD
        秒线和独立模型，所选行情源和三种模式的常规门槛不适用于盘前。
        可能出现负净期望，无法保证成交或提高胜率。
      </p>
      <p className="pm-meta">
        盘前单笔本金最多 ${resolved.maxNotionalCents / 100}
        ，仍受每份最高买价限制。 盘口隐含概率至少 {resolved.minMarketProb / 100}
        %，模型概率高出盘口不超过 {resolved.maxDivergence / 100} 个百分点。 FOK
        要求卖一不高于 {resolved.fokCap / 100}¢，扫单上限{" "}
        {resolved.fokSweepCap / 100}¢。
        {isRoute1a
          ? "盘前只用 FOK，不设扣费后净期望门槛。"
          : isEarly20s
            ? `[-${resolved.leadSec}s,-3s] 早鸟段启用时间衰减高门槛与 -5pp TWAP 未锁折价，FOK 每份扣费净期望须 ≥ ${resolved.earlyMinFokEdge / 100}¢（t=-2s..-1s 须 ≥ ${resolved.minFokEdge / 100}¢）。提示：[-20s,-15s] 盘口较浅且历史回测易回撤，稳健默认仍推荐 Route-3b（t=-2s）。`
            : `每份 FOK 扣费后净期望须 ≥ ${resolved.minFokEdge / 100}¢。`}
      </p>
      {resolved.enableMaker && (
        <p className="pm-meta">
          FOK
          条件不满足且连错少于两次时，可改用只挂单（PostOnly），报价至少比卖一低{" "}
          {resolved.makerOffset / 100}¢，最高 74¢。 开盘后{" "}
          {resolved.makerCancelAfterOpenSec} 秒请求撤单
          {resolved.spotCancelTenthsBp > 0 &&
            `，现货反向波动达到 ${resolved.spotCancelTenthsBp / 10} 个基点时提前请求撤单`}
          {resolved.postCancelSilent && "，触发撤单后本场保持静默不再重复下单"}
          。确认撤单前仍可能成交。
        </p>
      )}
      <p className="pm-meta">
        当前采用{srcDesc}。盘前未预留时才会在开盘后按
        {resolved.fallbackHybrid
          ? "常规混合路由"
          : `高纯度 V2.2-T1 纯 FOK（Bayes45 每份扣费净期望 ≥ ${resolved.fallbackMinNetEv / 100}¢，停用开盘后被动挂单以压低回撤）`}
        重新核验。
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
        常规开局从第 2 秒起核验。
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
  hybrid = false,
  evGate,
  preOpen,
  fixedShares = false,
  onGtdChange,
  onHybridChange,
  onPreOpenChange,
  supportsGtd = false,
  supportsHybrid = false,
  supportsPreOpen = false,
}: {
  draft: Draft;
  limit: number;
  onChange: (next: Draft) => void;
  disabled: boolean;
  gtd?: boolean;
  hybrid?: boolean;
  evGate?: EvGate;
  preOpen?: PreOpenPlan;
  fixedShares?: boolean;
  supportsGtd?: boolean;
  supportsHybrid?: boolean;
  supportsPreOpen?: boolean;
  onGtdChange?: (gtd: boolean) => void;
  onHybridChange?: (hybrid: boolean) => void;
  onPreOpenChange?: (preOpen: PreOpenPlan | undefined) => void;
}) {
  const { minimum, late, error } = readEntry(
    draft,
    limit,
    gtd,
    hybrid,
    preOpen,
  );
  const modeValue =
    preOpen?.enabled && !fixedShares
      ? preOpen.preset === "route1a"
        ? "preopen1a"
        : preOpen.preset === "early20s"
          ? "preopen20s"
          : "preopen3b"
      : hybrid && !fixedShares
        ? "hybrid"
        : gtd
          ? "gtd"
          : "fok";
  const resolvedPreOpen = preOpen?.enabled
    ? resolvePreOpenPlan(preOpen)
    : undefined;
  return (
    <div className="pm-entry">
      {onGtdChange && (supportsGtd || gtd || hybrid || preOpen?.enabled) && (
        <label className="pm-input pm-signal-options">
          下单模式
          <select
            disabled={disabled || fixedShares}
            name="entryMode"
            value={modeValue}
            onChange={(e) => {
              const next = e.target.value;
              onGtdChange(next === "gtd");
              onHybridChange?.(
                next === "hybrid" ||
                  next === "preopen3b" ||
                  next === "preopen20s" ||
                  next === "preopen1a",
              );
              if (next === "preopen3b")
                onPreOpenChange?.(defaultPreOpenPlan("route3b"));
              else if (next === "preopen20s")
                onPreOpenChange?.(defaultPreOpenPlan("early20s"));
              else if (next === "preopen1a")
                onPreOpenChange?.(defaultPreOpenPlan("route1a"));
              else onPreOpenChange?.(undefined);
            }}
          >
            <option value="fok">原有模式 · 即时全额成交（FOK）</option>
            <option value="gtd" disabled={!supportsGtd}>
              限价挂单 · 到期失效（GTD）
            </option>
            {onHybridChange && (supportsHybrid || hybrid) && (
              <option value="hybrid" disabled={!supportsHybrid || fixedShares}>
                智能混合路由 · FOK + 短时 GTD Maker
              </option>
            )}
            {onPreOpenChange && (supportsPreOpen || preOpen?.enabled) && (
              <>
                <option
                  value="preopen3b"
                  disabled={!supportsPreOpen || fixedShares}
                >
                  盘前混合 · Route-3b（提前 2 秒，推荐 · T1 纯 FOK 回落）
                </option>
                <option
                  value="preopen20s"
                  disabled={!supportsPreOpen || fixedShares}
                >
                  盘前早鸟扫描 · early20s（提前 1–20 秒，实验 · T1 纯 FOK 回落）
                </option>
                <option
                  value="preopen1a"
                  disabled={!supportsPreOpen || fixedShares}
                >
                  盘前纯 FOK · Route-1a（提前 3 秒，实验 · T1 纯 FOK 回落）
                </option>
              </>
            )}
          </select>
        </label>
      )}
      {preOpen?.enabled &&
        preOpen.preset === "early20s" &&
        !fixedShares &&
        onPreOpenChange && (
          <label className="pm-input pm-signal-options">
            盘前提前启动秒数（1–20s）
            <select
              name="preOpenLeadSec"
              disabled={disabled}
              value={String(preOpen.leadSec)}
              onChange={(e) => {
                const leadSec = Number(e.target.value);
                if (
                  Number.isSafeInteger(leadSec) &&
                  leadSec >= 1 &&
                  leadSec <= 20
                ) {
                  onPreOpenChange({ ...preOpen, leadSec });
                }
              }}
            >
              <option value="20">
                提前 20 秒起扫描（t=-20s..-1s · 完整早鸟窗口）
              </option>
              <option value="15">
                提前 15 秒起扫描（t=-15s..-1s · 避开最早期 5s 反转）
              </option>
              <option value="14">
                提前 14 秒起扫描（t=-14s..-1s · 避开 -20..-15s 噪声区）
              </option>
              <option value="10">
                提前 10 秒起扫描（t=-10s..-1s · TWAP 锁 ≥83%）
              </option>
              <option value="5">
                提前 5 秒起扫描（t=-5s..-1s · TWAP 锁 ≥92%）
              </option>
            </select>
          </label>
        )}
      {preOpen?.enabled && !fixedShares && onPreOpenChange && (
        <label className="pm-input pm-signal-options">
          防连错统计口径
          <select
            name="preOpenStreakSource"
            disabled={disabled}
            value={resolvedPreOpen?.streakSource ?? "exec"}
            onChange={(e) => {
              const src = e.target.value as "exec" | "spot" | "dual";
              onPreOpenChange({
                ...preOpen,
                streakSource: src,
                execStreakDecaySlots: src === "dual" ? 12 : 24,
              });
            }}
          >
            <option value="exec">执行态防连错（2h 衰减 · 推荐）</option>
            <option value="spot">现货信号防连错（极低连错档）</option>
            <option value="dual">双锁防连错（现货与执行态取严）</option>
          </select>
        </label>
      )}
      {preOpen?.enabled && !fixedShares ? (
        supportsPreOpen ? (
          <>
            <PreOpenTerms plan={preOpen} />
            {resolvedPreOpen?.fallbackHybrid && (
              <HybridTerms evGate={evGate} />
            )}
          </>
        ) : (
          <p className="pm-field-error" role="alert">
            当前后台未确认支持盘前混合路由，请先检查 VPS 版本。
          </p>
        )
      ) : hybrid && !fixedShares ? (
        supportsHybrid ? (
          <HybridTerms evGate={evGate} />
        ) : (
          <p className="pm-field-error" role="alert">
            当前后台未确认支持智能混合路由，请先检查 VPS 版本。
          </p>
        )
      ) : gtd ? (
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

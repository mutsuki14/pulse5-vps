import { memo } from "react";
import type {
  OpeningCheck,
  OpeningSpeed,
  PricePoint,
  TimedSignal,
} from "@shared/background";
import { reviewLabel } from "@shared/api";
import { num, pct, title } from "./ui";

export function openingOffset(at: number, t: number) {
  const seconds = Math.round((at - t) * 1000) / 1000;
  return (seconds >= 0 ? "+" : "") + seconds + " 秒";
}

function cents(value?: number) {
  return value != null && value > 0 && value <= 1
    ? Math.round(value * 10000) / 100 + "¢"
    : "—";
}

// Only compare the same contract at the two signal times. Never substitute
// a later HTTP observation for a missing WebSocket sample.
function ask(signal: TimedSignal, t: number) {
  const { price, at, side } = signal;
  if (!price || price.at < t || price.at > at || at - price.at > 0.5) return;
  const value = side === 1 ? price.up : price.down;
  if (value != null && value > 0 && value <= 1)
    return Math.round(value * 10000);
}

function comparison(s: OpeningSpeed, t: number) {
  const { early, standard } = s;
  if (!early || !standard) return { issue: "缺少信号" };
  if (early.venue !== standard.venue) return { issue: "来源不同" };
  if (!early.side || !standard.side) return { issue: "含观望" };
  const matches = early.side === standard.side;
  const lead = Math.round((standard.at - early.at) * 1000);
  const before = ask(early, t);
  const after = ask(standard, t);
  return {
    lead,
    matches,
    quotes:
      matches && before != null && after != null
        ? { before, after }
        : undefined,
  };
}

export function compareOpenings(rows: OpeningCheck[]) {
  let count = 0,
    paired = 0,
    matched = 0,
    lead = 0,
    priced = 0,
    change = 0,
    crossed = 0;
  for (const row of rows.slice(0, 72)) {
    const speed = row.speed;
    if (!speed?.compare || row.status === "checking") continue;
    count++;
    const result = comparison(speed, row.t);
    if (result.lead == null) continue;
    paired++;
    lead += result.lead;
    if (result.matches) matched++;
    if (!result.quotes) continue;
    const { before, after } = result.quotes;
    priced++;
    change += after - before;
    if (before <= speed.limit && after > speed.limit) crossed++;
  }
  return { count, paired, matched, lead, priced, change, crossed };
}

export const EarlyComparison = memo(function EarlyComparison({
  rows,
  enabled,
  stale,
}: {
  rows: OpeningCheck[];
  enabled: boolean;
  stale: boolean;
}) {
  const { count, paired, matched, lead, priced, change, crossed } =
    compareOpenings(rows);
  if (!enabled && !count) return null;
  return (
    <details className="pm-compare">
      <summary>
        极速开局模拟 · {count} 场已结束 · {paired} 场可比
        {stale && " · 上次读取"}
      </summary>
      <p className="pm-meta">
        仅对比最近 72 场中开启模拟的记录。模拟结果不改变实盘策略，也不会提交订单。
      </p>
      {count ? (
        <>
          <div className="pm-bg-grid">
            <div>
              <small>方向一致</small>
              <b>{pct(matched, paired)}</b>
              <small>
                {matched} / {paired} 场
              </small>
            </div>
            <div>
              <small>方向反转</small>
              <b>{pct(paired - matched, paired)}</b>
              <small>
                {paired - matched} / {paired} 场
              </small>
            </div>
            <div>
              <small>模拟信号平均提前</small>
              <b>{paired ? num(lead / paired / 1000, 3) + " 秒" : "—"}</b>
            </div>
            <div>
              <small>标准卖价减模拟卖价 · 均值</small>
              <b>
                {priced
                  ? (change > 0 ? "+" : "") + num(change / priced / 100) + "¢"
                  : "—"}
              </b>
              <small>{priced} 场同向且两次都有报价</small>
            </div>
            <div>
              <small>模拟时未超限，标准时已超限</small>
              <b>{priced ? crossed + " / " + priced + " 场" : "—"}</b>
            </div>
          </div>
          <p className="pm-meta">
            方向与时间只比较来源相同、双方都有涨跌方向的场次。
            比价还需方向一致且两个信号都有新鲜卖价。卖价符合上限不代表深度足够或可成交。
            逐场价格见「开局诊断 → 执行时间线」。
          </p>
        </>
      ) : (
        <p className="pm-meta">等待首场模拟结束。</p>
      )}
    </details>
  );
});

function PriceRow({
  label,
  t,
  price,
  signal,
}: {
  label: string;
  t: number;
  price?: PricePoint;
  signal?: TimedSignal;
}) {
  const at = signal?.at ?? price?.at;
  return (
    <tr>
      <th scope="row">
        {label}
        {signal && (
          <small>
            {reviewLabel[signal.venue]} · {title(signal.side)}
          </small>
        )}
      </th>
      <td>{at == null ? "—" : openingOffset(at, t)}</td>
      <td>{cents(price?.up)}</td>
      <td>{cents(price?.down)}</td>
    </tr>
  );
}

export function OpeningPriceTrace({
  speed,
  t,
}: {
  speed: OpeningSpeed;
  t: number;
}) {
  const {
    early,
    standard,
    samples,
    firstCheck,
    dispatch,
    minAsk,
    enoughAt,
    wsInRangeAt,
  } = speed;
  const result = comparison(speed, t);
  const side =
    standard?.side === 1 ? "up" : standard?.side === -1 ? "down" : undefined;
  const opening = side && samples.find((point) => point.offset === 0)?.[side];
  const checked = side && firstCheck?.[side];
  return (
    <div className="pm-speed">
      <div className="pm-flex">
        <b>开局卖价追踪</b>
        <span>买价上限 {speed.limit / 100}¢</span>
      </div>
      {opening != null && checked != null && (
        <p className="pm-meta">
          标准方向 · 开局采样至首次核验 {cents(opening)} → {cents(checked)}
          {opening <= speed.limit / 10000 && checked > speed.limit / 10000 && (
            <span className="pm-caution"> · 核验时已超限</span>
          )}
        </p>
      )}
      {speed.compare && (
        <p className="pm-meta">
          极速开局模拟 ·{" "}
          {result.lead == null ? (
            result.issue + "，不计入对比"
          ) : (
            <>
              {result.matches ? "方向一致" : "方向反转"} · 模拟信号提前{" "}
              {num(result.lead / 1000, 3)} 秒
              {result.quotes &&
                " · 同向卖价 " +
                  result.quotes.before / 100 +
                  "¢ → " +
                  result.quotes.after / 100 +
                  "¢"}
            </>
          )}
        </p>
      )}
      <table aria-label="开局后实测双边最低卖价">
        <thead>
          <tr>
            <th scope="col">采样节点</th>
            <th scope="col">实际时刻</th>
            <th scope="col">看涨</th>
            <th scope="col">看跌</th>
          </tr>
        </thead>
        <tbody>
          {[0, 0.5, 1, 2].map((offset) => (
            <PriceRow
              key={offset}
              label={offset === 0 ? "开局" : "+" + offset + " 秒"}
              t={t}
              price={samples.find((p) => p.offset === offset)}
            />
          ))}
          {speed.compare && (
            <PriceRow
              label="模拟信号"
              t={t}
              signal={early}
              price={early?.price}
            />
          )}
          <PriceRow
            label="标准信号"
            t={t}
            signal={standard}
            price={standard?.price}
          />
          <PriceRow label="首份有效盘口" t={t} price={firstCheck} />
          <PriceRow label="发送前复查" t={t} price={dispatch} />
        </tbody>
      </table>
      <p className="pm-meta">
        {[
          minAsk != null && "标准方向 HTTP 最低卖价 " + cents(minAsk),
          wsInRangeAt != null &&
            "实时盘口首次符合价格 " + openingOffset(wsInRangeAt, t),
          enoughAt != null &&
            "首次满足价格和深度 " + openingOffset(enoughAt, t),
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      <p className="pm-meta">
        采样使用各节点起 0.5 秒内首次收到的实时盘口。信号行显示信号时刻和此前
        0.5 秒内的卖价。核验、复查取 HTTP
        盘口。缺失用「—」表示，报价不代表成交价。
      </p>
    </div>
  );
}

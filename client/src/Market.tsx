import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Bitcoin,
  Maximize2,
  Minimize2,
  CandlestickChart,
  LineChart,
  ArrowUpRight,
  ArrowDownRight,
} from "lucide-react";
import { clock, num, sign, color, local, dateTime } from "./ui";
import { slot, type Bar, type Quote } from "@shared/pulse";
import { quoteCurrency, venueLabel, type Venue } from "@shared/api";

const green = "#23d4ac",
  red = "#ff687e",
  gold = "#efb862",
  blue = "#8b9fff";
function aggregate(rows: Bar[], step: number, q: Quote | null) {
  const all: Bar[] = [];
  for (const bar of rows) {
    const t = Math.floor(bar.t / step) * step;
    const last = all.at(-1);
    if (last?.t === t) {
      last.c = bar.c;
      last.h = Math.max(last.h, bar.h);
      last.l = Math.min(last.l, bar.l);
      last.v += bar.v;
    } else all.push({ ...bar, t });
  }
  const last = all.at(-1);
  if (q && last && q.t >= rows.at(-1)!.t && q.t < last.t + step) {
    last.c = q.price;
    last.h = Math.max(last.h, q.price);
    last.l = Math.min(last.l, q.price);
  }
  return all;
}
function Candles({
  currency,
  bars,
  interval,
  quote,
  open,
  stepLine,
  averages,
  asLine,
}: {
  currency: ReturnType<typeof quoteCurrency>;
  bars: Bar[];
  interval: number;
  quote: Quote | null;
  open: number | null;
  stepLine: boolean;
  averages: boolean;
  asLine: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [dim, resize] = useState([790, 340]);
  const [hover, point] = useState<{ x: number; y: number } | null>(null);
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth,
        h = el.clientHeight;
      if (w > 120 && h > 80)
        resize(prev => (prev[0] === w && prev[1] === h ? prev : [w, h]));
    };
    measure();
    const obs = new ResizeObserver(measure);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);
  const step = interval * 60;
  const values = useMemo(
    () => aggregate(bars, step, quote),
    [bars, step, quote]
  );
  const [w, h] = dim;
  const small = w < 550;
  const left = small ? 2 : 7,
    right = w - (small ? 74 : 85),
    width = Math.max(80, right - left),
    top = 21,
    base = h - 27,
    high = base * 0.76;
  const n = Math.min(
    values.length,
    Math.max(21, Math.floor(width / (small ? 8.8 : 10.8)))
  );
  const endT = values.at(-1)?.t ?? 0;
  const startT = endT - (n - 1) * step;
  const slice = values.filter(b => b.t >= startT);
  if (!slice.length) return <div className="chartblank">暂无可用分钟线</div>;
  const last = slice.at(-1)!;
  const price =
    quote && quote.t >= endT && quote.t - endT < step + 60
      ? quote.price
      : last.c;
  const low = Math.min(...slice.map(a => a.l), open ?? price, price),
    hi = Math.max(...slice.map(a => a.h), open ?? price, price);
  const gap = Math.max(1, hi - low);
  const min = low - 0.08 * gap,
    max = hi + 0.08 * gap;
  const dx = width / (n + 2);
  const x = (t: number) => left + dx * ((t - startT) / step + 0.5);
  const y = (p: number) => high - ((p - min) / (max - min)) * (high - top);
  const maxV = Math.max(0.001, ...slice.map(a => a.v));
  const volH = (base - high) * 0.69;
  const period = small ? 4 : 6;
  const gridStep = Math.max(1, Math.ceil(n / (period * 5)) * 5);
  const active = hover
    ? slice.reduce((a, b) =>
        Math.abs(x(a.t) - hover.x) < Math.abs(x(b.t) - hover.x) ? a : b
      )
    : null;
  const trend = price >= (open ?? last.o) ? green : red;
  const ma = (b: Bar, k: number) => {
    const i = values.length - slice.length + slice.indexOf(b);
    if (i < k - 1 || values[i - k + 1].t !== b.t - (k - 1) * step) return null;
    return values.slice(i + 1 - k, i + 1).reduce((s, b) => s + b.c, 0) / k;
  };
  const path = (k: number) => {
    let p = "",
      prev = 0;
    for (const b of slice) {
      const v = k ? ma(b, k) : b.c;
      if (v !== null) {
        p += `${b.t - prev === step ? "L" : "M"}${x(b.t)} ${y(v)}`;
        prev = b.t;
      }
    }
    return p;
  };
  const pos = active ?? last;
  const prevSlots = bars.filter(
    b => b.t % 300 === 0 && b.t >= startT && b.t < slot(endT)
  );
  return (
    <div
      ref={root}
      className="candlewrap"
      onPointerMove={e => {
        const b = e.currentTarget.getBoundingClientRect();
        const x = e.clientX - b.left;
        point(x > right ? null : { x, y: e.clientY - b.top });
      }}
      onPointerDown={e => {
        const b = e.currentTarget.getBoundingClientRect();
        point({ x: e.clientX - b.left, y: e.clientY - b.top });
      }}
      onPointerLeave={() => point(null)}
      onPointerCancel={() => point(null)}
    >
      <div className="legend mono">
        {active ? (
          <>
            <b>{clock(pos.t)}</b>
            {[
              ["开", pos.o],
              ["高", pos.h],
              ["低", pos.l],
              ["收", pos.c],
            ].map(([k, v]) => (
              <span key={k}>
                {k}{" "}
                <em style={{ color: pos.c >= pos.o ? green : red }}>
                  {num(+v, small ? 0 : 2)}
                </em>
              </span>
            ))}
          </>
        ) : (
          <>
            {averages && (
              <>
                <span style={{ color: gold }}>MA7&nbsp; {num(ma(pos, 7))}</span>
                <span style={{ color: blue }}>
                  MA25&nbsp; {num(ma(pos, 25))}
                </span>
              </>
            )}
            <span>VOL&nbsp; {num(pos.v, 3)}</span>
          </>
        )}
      </div>
      <svg
        width="100%"
        height="100%"
        viewBox={`0 0 ${w} ${h}`}
        role="img"
        aria-label={`BTC/${currency} ${interval} 分钟${asLine ? "走势" : "蜡烛"}图，最近收盘 ${num(last.c)}，最高 ${num(hi)}，最低 ${num(low)}`}
      >
        <defs>
          <clipPath id="plot">
            <rect x="0" y={16} width={Math.max(1, right)} height={base - 16} />
          </clipPath>
          <linearGradient id="area" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={trend} stopOpacity=".2" />
            <stop offset="100%" stopColor={trend} stopOpacity="0" />
          </linearGradient>
        </defs>
        {Array.from({ length: 6 }, (_, i) => {
          const p = min + ((max - min) * i) / 5;
          const yy = y(p);
          return (
            <g key={i}>
              <line x1={left} x2={right} y1={yy} y2={yy} className="gridline" />
              {Math.abs(y(price) - yy) > 15 && (
                <text x={w - 5} y={yy + 4} textAnchor="end">
                  {num(p, gap > 150 ? 0 : 2)}
                </text>
              )}
            </g>
          );
        })}
        {slice
          .filter(b => (b.t / step) % gridStep === 0 && x(b.t) > 17)
          .map(b => (
            <g key={b.t}>
              <line
                x1={x(b.t)}
                y1={top}
                x2={x(b.t)}
                y2={base}
                className="gridline"
              />
              <text x={x(b.t)} y={h - 6} textAnchor="middle">
                {clock(b.t)}
              </text>
            </g>
          ))}
        <g clipPath="url(#plot)">
          {asLine && (
            <>
              <path
                d={`${path(0)} L${x(last.t)} ${high} L${x(slice[0].t)} ${high} Z`}
                fill="url(#area)"
              />
              <path d={path(0)} fill="none" stroke={trend} strokeWidth="2" />
            </>
          )}
          {slice.map(b => {
            const c = b.c >= b.o ? green : red,
              X = x(b.t),
              bh = (volH * b.v) / maxV;
            return (
              <g key={b.t} fill={c}>
                {!asLine && (
                  <>
                    <line
                      x1={X}
                      y1={y(b.h)}
                      x2={X}
                      y2={y(b.l)}
                      stroke={c}
                      strokeWidth="1.05"
                    />
                    <rect
                      x={X - dx * 0.333}
                      width={dx * 0.666}
                      y={Math.min(y(b.o), y(b.c))}
                      height={Math.max(1.5, Math.abs(y(b.o) - y(b.c)))}
                      rx=".65"
                    />
                  </>
                )}
                <rect
                  x={X - dx * 0.34}
                  width={dx * 0.68}
                  y={base - bh}
                  height={Math.max(1, bh)}
                  fillOpacity=".4"
                  rx=".6"
                />
              </g>
            );
          })}
          {averages &&
            [7, 25].map(k => (
              <path
                key={k}
                d={path(k)}
                stroke={k === 7 ? gold : blue}
                strokeWidth="1.25"
                strokeLinejoin="round"
                opacity=".86"
                fill="none"
              />
            ))}
          {stepLine &&
            interval === 1 &&
            prevSlots.map(b => (
              <line
                key={b.t}
                x1={x(b.t) - dx * 0.5}
                x2={x(b.t) + dx * 4.5}
                y1={y(b.o)}
                y2={y(b.o)}
                stroke={gold}
                opacity=".52"
                strokeWidth="1.25"
              />
            ))}
          {open != null && (
            <line
              x1={left}
              x2={right}
              y1={y(open)}
              y2={y(open)}
              stroke={gold}
              opacity=".85"
              strokeDasharray="5 5"
            />
          )}
          <line
            x1={left}
            x2={right}
            y1={y(price)}
            y2={y(price)}
            stroke={trend}
            strokeDasharray="3 4"
          />
          {open != null && (
            <g transform={`translate(${left},${y(open)})`}>
              <rect
                y="-10"
                width={small ? 89 : 109}
                height="20"
                rx="3"
                fill="#382f21"
              />
              <text x="6" y="4" style={{ fill: gold }}>
                开盘 {num(open)}
              </text>
            </g>
          )}
          {asLine && (
            <circle cx={x(last.t)} cy={y(last.c)} r="3.7" fill={trend} />
          )}
        </g>
        <line x1={left} x2={right} y1={base} y2={base} className="gridline" />
        <g transform={`translate(${right},${y(price)})`}>
          <rect
            x="0"
            y="-11"
            width={w - right}
            height="22"
            rx="3"
            fill={trend}
          />
          <text
            x={(w - right) / 2}
            y="4"
            textAnchor="middle"
            style={{ fill: "#061311", fontWeight: 750 }}
          >
            {num(price)}
          </text>
        </g>
        {active && hover && (
          <g>
            <path
              d={`M${x(active.t)} ${top} V${base} M${left} ${hover.y} H${right}`}
              stroke="#97a5b9"
              strokeDasharray="3 3"
            />
            <rect
              x={Math.max(0, x(active.t) - 44)}
              y={base + 2}
              width={91}
              height={25}
              rx={4}
              fill="#314252"
            />
            <text
              x={Math.max(0, x(active.t) - 44) + 45}
              y={h - 8}
              textAnchor="middle"
              style={{ fill: "white" }}
            >
              {dateTime(active.t)}
            </text>
            <text x={w - 5} y={base - 6} textAnchor="end">
              {num(active.v, 3)} BTC
            </text>
          </g>
        )}
      </svg>
    </div>
  );
}
export function Market({
  quote,
  open,
  now,
  stepLine,
  averages,
  venue,
  bars,
  retryChart,
}: {
  quote: Quote | null;
  open: number | null;
  now: number;
  stepLine: boolean;
  averages: boolean;
  venue?: Venue;
  bars: Bar[];
  retryChart?: () => void;
}) {
  const source = venue ? venueLabel[venue] : "Coinbase";
  const currency = quoteCurrency(venue);
  const [interval, set] = local("interval", 1);
  const [line, setLine] = local("line", false);
  const [full, expand] = useState(false);
  useEffect(() => {
    if (!full) return;
    const fn = (e: KeyboardEvent) => {
      if (e.key === "Escape") expand(false);
    };
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", fn);
    return () => {
      window.removeEventListener("keydown", fn);
      document.body.style.overflow = "";
    };
  }, [full]);
  const last = bars.at(-1);
  const stale = last && now - last.t > 130;
  const price = quote?.price ?? last?.c;
  const delta = open != null && price != null ? price - open : null;
  const Arrow = (delta ?? 0) < 0 ? ArrowDownRight : ArrowUpRight;
  return (
    <section className={"surface market" + (full ? " expanded" : "")}>
      <div className="markettop">
        <div className={venue ? "sym referenceSym" : "sym"}>
          <span className="coin">
            <Bitcoin size={23} strokeWidth={2.6} />
          </span>
          <h1>
            BTC<span>/</span>{currency}
          </h1>
          <span className="exchange">{source}</span>
        </div>
        <div className="charttools">
          <div className="switchline">
            {[1, 5, 15].map(n => (
              <button
                key={n}
                className={interval === n ? "chosen" : ""}
                onClick={() => set(n)}
              >
                {n}分
              </button>
            ))}
          </div>
          <i className="divider" />
          <button
            className="icon kind"
            title={line ? "切换为 K 线" : "切换为折线"}
            aria-label="切换图表类型"
            onClick={() => setLine(!line)}
          >
            {line ? <CandlestickChart /> : <LineChart />}
          </button>
          <button
            className="icon"
            aria-label={full ? "退出全屏" : "放大图表"}
            onClick={() => expand(!full)}
          >
            {full ? <Minimize2 /> : <Maximize2 />}
          </button>
        </div>
      </div>
      <div className="pricerow">
        <b className="headline mono">{num(price)}</b>
        {delta != null && open != null && (
          <span className={"priceDiff mono " + color(delta)}>
            <Arrow size={17} />
            {sign(delta)}
            {num(delta)}{" "}
            <span>
              ({sign(delta)}
              {num((delta * 100) / open, 3)}%)
            </span>
          </span>
        )}
        <span className="opening">
          本场开盘 <b className="mono">{num(open)}</b>
        </span>
      </div>
      {stale && (
        <p className="old">历史 K 线 · 截至 {dateTime(last.t)}，暂未更新</p>
      )}
      {bars.length ? (
        <Candles
          currency={currency}
          bars={bars}
          interval={interval}
          quote={stale ? null : quote}
          open={stale ? null : open}
          stepLine={stepLine}
          averages={averages}
          asLine={line}
        />
      ) : (
        <div className="chartblank">
          {venue ? (
            `等待 ${source} 分钟线…`
          ) : retryChart ? (
            <button onClick={retryChart}>行情加载失败，重试</button>
          ) : (
            `正在同步 ${source} 分钟线…`
          )}
        </div>
      )}
      <div className="quoteStamp">
        <span>
          {quote
            ? `${source} · 最新成交 ${clock(quote.t, true)}`
            : `${source} · 等待最新成交`}
        </span>
        <span>{open != null ? `本场开盘 ${num(open)}` : "等待实际开盘价"}</span>
      </div>
    </section>
  );
}

import { memo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { reviewLabel } from "@shared/api";
import type { HealthItem, OpeningCheck } from "@shared/background";
import type { RunCounts, RunStats } from "@shared/run-stats";
import { localCommand } from "./lib/localBackground";
import { clock, dateTime, num, pct } from "./ui";
import { OpeningPriceTrace, openingOffset as offset } from "./OpeningSpeed";

const healthNames = {
  signal: "开局信号",
  ledger: "订单账本",
  book: "盘口查询",
  country: "地区核验",
  wallet: "账户核验",
  clock: "系统时钟",
  stream: "实时盘口",
  storage: "本地存储",
  loop: "执行循环",
};
const statusNames = {
  ok: "正常",
  error: "异常",
  checking: "核验中",
  idle: "待检查",
};

function ClockReadings({ item }: { item: NonNullable<HealthItem["clock"]> }) {
  const { offsetMs, uncertaintyMs, rttMs, wallJumpMs, scheduling } = item;
  const signed = (n: number) => (n > 0 ? "+" : "") + n + " ms";
  return (
    <>
      {offsetMs != null && uncertaintyMs != null && (
        <p className="pm-meta">
          Polymarket 时间减 VPS 时间约 {signed(offsetMs)}（±{uncertaintyMs}{" "}
          ms）。接口仅精确到秒。
        </p>
      )}
      {rttMs != null && <p className="pm-meta">对时往返 {rttMs} ms</p>}
      {wallJumpMs != null && (
        <p className="pm-caution">
          本机时间相对单调时钟跳变 {signed(wallJumpMs)}
        </p>
      )}
      {scheduling && (
        <p className={scheduling.sustained ? "pm-caution" : "pm-meta"}>
          {clock(scheduling.slot, true)} 场 · 首次核验比第 2 秒晚{" "}
          {scheduling.delayMs} ms · 最近 {scheduling.count} 场 P95 为{" "}
          {scheduling.p95Ms} ms
        </p>
      )}
    </>
  );
}

export const SystemHealth = memo(function SystemHealth({
  items,
  stale,
}: {
  items: HealthItem[];
  stale: boolean;
}) {
  const errors = items.filter((i) => i.status === "error");
  const remaining = items.filter((i) => i.status !== "error");
  const healthy = remaining.filter((i) => i.status === "ok").length;
  return (
    <details className="pm-health">
      <summary>
        系统健康中心 ·{" "}
        {stale ? (
          <span className="pm-caution">连接中断，显示上次读取</span>
        ) : errors.length ? (
          <span className="pm-caution">
            {errors.map((i) => healthNames[i.key]).join("、")}异常
          </span>
        ) : items.length ? (
          healthy + " / " + items.length + " 正常"
        ) : (
          "等待检查"
        )}
      </summary>
      <p className="pm-meta">
        最近一次检查 · UTC+8{stale && " · 状态可能已过时"}
      </p>
      <ul className="pm-health-list">
        {[...errors, ...remaining].map((i) => (
          <li key={i.key} data-health={i.status}>
            <div className="pm-flex">
              <b>{healthNames[i.key]}</b>
              <span>{statusNames[i.status]}</span>
            </div>
            <div className="pm-meta">
              {[
                i.at != null && clock(i.at, true),
                i.ms != null && i.ms + " ms",
                !!i.failures && "连续失败 " + i.failures + " 次",
                !stale && !!i.next && "下次 " + clock(i.next, true),
              ]
                .filter(Boolean)
                .join(" · ")}
            </div>
            {i.note && <p>{i.note}</p>}
            {i.clock && <ClockReadings item={i.clock} />}
          </li>
        ))}
      </ul>
    </details>
  );
});

function TimelineEvents({
  t,
  timeline,
}: {
  t: number;
  timeline: NonNullable<OpeningCheck["timeline"]>;
}) {
  return (
    <ol aria-label={dateTime(t) + " 开局后的执行步骤"}>
      {timeline.map((entry, index) => (
        <li key={index}>
          <span>{offset(entry.at, t)}</span>
          <span>
            {entry.text}
            {entry.ms != null && <small> · 耗时 {entry.ms} ms</small>}
          </span>
        </li>
      ))}
    </ol>
  );
}

// Completed openings are immutable. Read the selected one only while expanded.
function TimelineLoader({ t }: { t: number }) {
  const query = useQuery({
    queryKey: ["local-timeline", t],
    queryFn: () => localCommand({ op: "timeline", t }),
    networkMode: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
    gcTime: 0,
  });
  if (query.isFetching)
    return (
      <p className="pm-meta" role="status">
        正在读取本场执行步骤…
      </p>
    );
  if (query.isError || !query.data)
    return (
      <div className="pm-flex">
        <p className="pm-caution" role="status">
          未能读取本场执行步骤。
        </p>
        <button
          type="button"
          className="pm-text"
          onClick={() => void query.refetch()}
        >
          重新读取
        </button>
      </div>
    );
  if (!query.data.timeline.length)
    return <p className="pm-meta">没有可显示的执行步骤。</p>;
  return (
    <>
      {query.data.speed && <OpeningPriceTrace speed={query.data.speed} t={t} />}
      <TimelineEvents t={t} timeline={query.data.timeline} />
    </>
  );
}

export function OpeningTimeline({
  row,
  vps,
}: {
  row: OpeningCheck;
  vps: boolean;
}) {
  const [open, setOpen] = useState(false);
  const {
    timeline,
    firstInRange,
    lastInRange,
    maxDepth,
    claimedAt,
    sentAt,
    t,
  } = row;
  const count = timeline?.length || row.timelineCount;
  const speed = vps ? row.speed : undefined;
  if (
    !speed &&
    !count &&
    [firstInRange, lastInRange, maxDepth, claimedAt, sentAt].every(
      (x) => x == null,
    )
  )
    return null;
  return (
    <details
      className="pm-timeline"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        执行时间线{!!count && " · " + count + " 条"}
        {speed && " · 开局卖价追踪"}
        {firstInRange != null && " · 首次符合价格 " + offset(firstInRange, t)}
        {maxDepth != null && " · 限价内最大深度 $" + num(maxDepth)}
      </summary>
      <p className="pm-meta">
        {[
          lastInRange != null && "最后符合价格 " + offset(lastInRange, t),
          claimedAt != null && "预留 " + offset(claimedAt, t),
          sentAt != null && "发送 " + offset(sentAt, t),
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
      {open && speed && (timeline?.length || !count) && (
        <OpeningPriceTrace speed={speed} t={t} />
      )}
      {open &&
        !!count &&
        (timeline?.length ? (
          <TimelineEvents t={t} timeline={timeline} />
        ) : (
          <TimelineLoader t={t} />
        ))}
    </details>
  );
}

const groups = {
  windows: "下单时段",
  venues: "信号来源",
  steps: "下注档位",
};

function StatRow({ label, counts }: { label: string; counts: RunCounts }) {
  const { attempts, matched, settled, wins } = counts;
  return (
    <tr>
      <th scope="row">{label}</th>
      <td>{attempts}</td>
      <td>
        {pct(matched, attempts)}
        <small>
          {matched} / {attempts}
        </small>
      </td>
      <td>
        {pct(wins, settled)}
        <small>
          {wins} / {settled}
        </small>
      </td>
    </tr>
  );
}

type Group = keyof typeof groups;

export function StatisticsReport({
  data,
  group,
  setGroup,
}: {
  data: RunStats;
  group: Group;
  setGroup: (group: Group) => void;
}) {
  const { total, longestLoss } = data;
  return (
    <>
      <p className="pm-meta">
        {dateTime(data.start)} 至 {dateTime(data.end)} · UTC+8 ·
        此后台所有账户的自动订单，按预留时间统计
      </p>
      {!total.attempts ? (
        <p className="pm-empty">这段时间没有自动订单预留记录。</p>
      ) : (
        <>
          <div className="pm-bg-grid">
            <div>
              <small>预留次数</small>
              <b>{total.attempts}</b>
            </div>
            <div>
              <small>成交率</small>
              <b>{pct(total.matched, total.attempts)}</b>
              <small>已撮合 {total.matched} 次</small>
            </div>
            <div>
              <small>命中率</small>
              <b>{pct(total.wins, total.settled)}</b>
              <small>
                命中 {total.wins} / 已结算 {total.settled}
              </small>
            </div>
            <div>
              <small>单账户最长连错</small>
              <b>{total.settled ? longestLoss + " 次" : "—"}</b>
            </div>
          </div>
          <p className="pm-meta">
            撮合待结算 {total.pending} · 成交待确认 {total.uncertain} · 未成交{" "}
            {total.unfilled}
          </p>
          <div className="pm-tabs" role="group" aria-label="统计分组">
            {(Object.keys(groups) as Group[]).map((key) => (
              <button
                type="button"
                key={key}
                aria-pressed={group === key}
                onClick={() => setGroup(key)}
              >
                {groups[key]}
              </button>
            ))}
          </div>
          <table aria-label={groups[group] + "统计"}>
            <thead>
              <tr>
                <th scope="col">{groups[group]}</th>
                <th scope="col">预留</th>
                <th scope="col">成交率</th>
                <th scope="col">命中率</th>
              </tr>
            </thead>
            <tbody>
              {group === "windows" &&
                data.windows.map((r) => (
                  <StatRow
                    key={r.from}
                    label={r.from + "–" + r.until + " 秒"}
                    counts={r}
                  />
                ))}
              {group === "venues" &&
                data.venues.map((r) => (
                  <StatRow
                    key={r.venue}
                    label={reviewLabel[r.venue]}
                    counts={r}
                  />
                ))}
              {group === "steps" &&
                data.steps.map((r) => (
                  <StatRow
                    key={r.step}
                    label={"第 " + r.step + " 笔"}
                    counts={r}
                  />
                ))}
            </tbody>
          </table>
          <p className="pm-meta">
            {group === "windows" &&
              "时段按预留距开局的秒数划分，含起点、不含终点。"}
            成交率为已撮合次数除以全部预留次数。命中率仅统计已撮合且有官方结果的订单。结果未确认会中断连错计数。
          </p>
        </>
      )}
    </>
  );
}

function StatsLoader() {
  const [days, setDays] = useState<RunStats["days"]>(1);
  const [group, setGroup] = useState<Group>("windows");
  const query = useQuery({
    queryKey: ["local-statistics", days],
    queryFn: () => localCommand({ op: "statistics", days }),
    networkMode: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
    gcTime: 0,
  });
  return (
    <div className="pm-stat-body">
      <div className="pm-flex">
        <div className="pm-tabs" role="group" aria-label="统计范围">
          {([1, 7, 30] as const).map((d) => (
            <button
              key={d}
              type="button"
              aria-pressed={d === days}
              onClick={() => setDays(d)}
            >
              {d === 1 ? "24 小时" : d + " 天"}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="pm-text"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          <RefreshCw aria-hidden />
          刷新统计
        </button>
      </div>
      {query.isFetching ? (
        <p className="pm-meta" role="status">
          正在读取自动订单…
        </p>
      ) : query.isError || !query.data ? (
        <p className="pm-caution" role="status">
          未能读取统计，请稍后刷新。
        </p>
      ) : (
        <StatisticsReport data={query.data} group={group} setGroup={setGroup} />
      )}
    </div>
  );
}

export const ExecutionStatistics = memo(function ExecutionStatistics({
  stale,
}: {
  stale: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="pm-statistics"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>实盘统计 · 下单时段、信号来源与下注档位</summary>
      {open && stale && (
        <p className="pm-caution">连接中断，统计可能已过时。</p>
      )}
      {open && <StatsLoader />}
    </details>
  );
});

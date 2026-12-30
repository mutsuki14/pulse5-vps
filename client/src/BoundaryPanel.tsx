import { memo } from "react";
import type { BoundaryRow, BoundarySummary } from "@shared/background";
import { clock, dateTime, pct, title } from "./ui";

const streams = {
  off: "未启用",
  waiting: "等待数据",
  active: "接收中",
  error: "暂不可用",
};
const sources = { gamma: "相邻场开盘价", chainlink: "Chainlink 60 秒 TWAP" };

const elapsed = (ms: number) => "+" + ms / 1000 + " 秒";

function result(side?: 1 | -1, ms?: number) {
  if (!side) return "—";
  return (side === 1 ? "涨" : "跌") + (ms == null ? "" : " " + elapsed(ms));
}

function status(row: BoundaryRow) {
  if (row.officialFirst) return "官方先到或同时到达";
  if (row.predicted && row.official)
    return row.predicted === row.official ? "一致" : "不一致";
  if (row.missed) return "55 秒内未预判";
  return row.predicted || row.conflict ? "待官方核对" : "等待数据";
}

function Observation({ row }: { row: BoundaryRow }) {
  const { predicted, official, side } = row;
  const mismatch =
    !row.officialFirst && predicted && official && predicted !== official;
  return (
    <li>
      <div className="pm-opening-meta">
        <b>
          {dateTime(row.t)} – {clock(row.t + 300)}
        </b>
        <span className={mismatch ? "pm-caution" : undefined}>
          {status(row)}
        </span>
        {row.conflict && <strong className="pm-caution">数据冲突</strong>}
        {row.unavailable && <span className="pm-caution">读取暂时失败</span>}
        {row.source && (
          <span className="pm-opening-time">{sources[row.source]}</span>
        )}
      </div>
      <div className="pm-opening-meta">
        <span>预判 {result(predicted, row.predictedMs)}</span>
        <span>官方 {result(official, row.officialMs)}</span>
        {row.predictedMs != null &&
          row.officialMs != null &&
          row.officialMs > row.predictedMs && (
            <span className="pm-meta">
              预判提前 {(row.officialMs - row.predictedMs) / 1000} 秒
            </span>
          )}
        {row.gammaMs != null &&
          (row.source !== "gamma" || row.predictedMs !== row.gammaMs) && (
            <span className="pm-meta">下场开盘价 {elapsed(row.gammaMs)}</span>
          )}
        {side && (
          <span className="pm-meta">
            提交方向 {title(side)}
            {predicted &&
              !row.officialFirst &&
              !row.conflict &&
              (predicted === side ? " · 预判命中" : " · 预判未命中")}
          </span>
        )}
      </div>
      {(row.start || row.end) && (
        <p className="pm-boundary-prices pm-meta">
          <span>起价 {row.start ? "$" + row.start : "—"}</span>
          <span>止价 {row.end ? "$" + row.end : "—"}</span>
        </p>
      )}
    </li>
  );
}

export const BoundaryPanel = memo(function BoundaryPanel({
  data,
  stale,
}: {
  data: BoundarySummary;
  stale: boolean;
}) {
  const { compared, agreed, rows } = data;
  // Keep the stop button usable if a stored diagnostics snapshot is incomplete.
  if (
    ![data.total, compared, agreed, data.conflicts, data.missed].every(
      (n) => Number.isSafeInteger(n) && n >= 0 && n <= data.total,
    ) ||
    agreed > compared ||
    !Array.isArray(rows) ||
    !rows.every((r) => Number.isSafeInteger(r?.t) && r.t > 0 && r.t < 1e10)
  )
    return <p className="pm-caution">结算预判记录不完整，请稍后刷新。</p>;
  return (
    <details className="pm-openings pm-boundary">
      <summary>
        结算预判模拟 · 与官方一致率 {pct(agreed, compared)}
        {!!compared && `（${agreed} / ${compared}）`}
        {compared > agreed && (
          <span className="pm-caution"> · {compared - agreed} 场不一致</span>
        )}
        {!!data.conflicts && (
          <span className="pm-caution"> · {data.conflicts} 场数据冲突</span>
        )}
        {data.storageError && <span className="pm-caution"> · 存储异常</span>}
        {stale && " · 上次读取"}
      </summary>
      {stale && <p className="pm-note">连接中断，以下记录可能已过时。</p>}
      {data.storageError && (
        <p className="pm-note">模拟记录可能不完整，请检查 VPS 存储。</p>
      )}
      <p className="pm-meta">
        实盘按官方结果定档。一致率只比较先于官方结果的预判，包含未下单的场次。
      </p>
      <p className="pm-meta">
        最近观察 {data.total} 场 · 未能提前判定 {data.missed} 场 · Chainlink
        直连
        {streams[data.stream]}
      </p>
      {rows.length ? (
        <>
          <p className="pm-meta">
            最近 {rows.length} 场 · UTC+8 · 从每场结束算起，记录 VPS
            首次收到各项结果的用时。提交方向不代表已成交。
          </p>
          <ol
            className="pm-scroll"
            aria-label="结算预判与官方结果，最新场次在前"
            tabIndex={0}
          >
            {rows.map((row) => (
              <Observation key={row.t} row={row} />
            ))}
          </ol>
        </>
      ) : (
        <p className="pm-meta">暂无结算预判记录。</p>
      )}
    </details>
  );
});

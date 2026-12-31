import type { Resting } from "@shared/gtd";
import { clock, dateTime } from "./ui";

const quantity = (value: number) =>
  value.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 10,
  });
function status(order: Resting) {
  const { state, filled, shares } = order;
  switch (state) {
    case "sending":
      return "提交中";
    case "live":
      return filled === 0
        ? "挂单中"
        : filled < shares
          ? "部分成交 · 余单挂单中"
          : "成交待核验";
    case "pending":
      return "核验中";
    case "canceling":
      return "撤单待确认";
    case "review":
      return "状态未确认";
    case "closed":
      return filled === 0
        ? "已结束 · 未成交"
        : filled < shares
          ? "已结束 · 部分成交"
          : "全部成交";
  }
}

export function RestingOrder({
  order,
  compact = false,
  stale = false,
}: {
  order: Resting;
  compact?: boolean;
  stale?: boolean;
}) {
  const label = status(order);
  // Keep the emergency stop usable even with an incomplete status response.
  if (
    !label ||
    ![
      order.t,
      order.until,
      order.price,
      order.filled,
      order.paid,
      order.shares,
    ].every(Number.isFinite) ||
    order.t < 0 ||
    order.t > 1e10 ||
    !Number.isSafeInteger(order.until) ||
    order.until < order.t + 12 ||
    order.until > order.t + 180 ||
    order.price <= 0 ||
    order.price >= 1 ||
    order.shares <= 0 ||
    order.filled < 0 ||
    order.filled > order.shares ||
    order.paid < 0
  ) {
    return (
      <small className="pm-caution">挂单状态异常，请在 Polymarket 核对。</small>
    );
  }
  const progress =
    quantity(order.filled) + " / " + quantity(order.shares) + " 份";
  const amount = "$" + quantity(order.paid);
  if (compact)
    return (
      <>
        <div>限价挂单 · {label}</div>
        <small>
          已确认 {progress} · {amount}
        </small>
      </>
    );
  return (
    <section className="pm-entry pm-resting" aria-label="限价挂单进度">
      <div className="pm-flex">
        <b>
          限价挂单 · {label}
          {stale && "（上次读取）"}
        </b>
        <span className="pm-meta">
          {dateTime(order.t)} 场 ·{" "}
          {order.until < order.t + 180 ? "计划请求撤单" : "设定到期"}{" "}
          {clock(order.until, true)} UTC+8
        </span>
      </div>
      <p>
        限价 {Number((order.price * 100).toFixed(2))}¢ · 已确认成交 {progress} ·
        成交本金 {amount}
      </p>
      {order.state !== "closed" && (
        <p
          className={
            order.state === "review" || stale ? "pm-caution" : "pm-meta"
          }
        >
          {order.state === "review" || stale
            ? "请到 Polymarket 核对挂单与成交，必要时在平台撤销余单。"
            : "暂停或停止会请求撤销剩余份数。撤单确认前仍可能成交。"}
        </p>
      )}
    </section>
  );
}

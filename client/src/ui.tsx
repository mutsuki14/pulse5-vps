import { useEffect, useState, type ReactNode } from "react";
import {
  ArrowDownRight,
  ArrowUpRight,
  ChevronDown,
  Minus,
  X,
} from "lucide-react";
import * as Dialog from "@radix-ui/react-dialog";

import {
  modes,
  labels,
  type Mode,
  type Signal,
  type Round,
  type Decision,
} from "@shared/pulse";
export type { Board } from "@shared/calculations";
export type Modal = "bell" | "settings" | "ai" | "about" | Round | null;
export function signalVersion(r?: Round | null) {
  if (!r) return "V2.3";
  return r.version ? "V" + r.version.split(".").slice(0, 2).join(".") : "旧版 V3.2";
}
export const num = (n: number | null | undefined, d = 2) =>
  n == null
    ? "—"
    : n.toLocaleString("en-US", {
        maximumFractionDigits: d,
        minimumFractionDigits: d,
      });
export const pct = (a: number, b: number) =>
  b ? num((100 * a) / b, 1) + "%" : "—";
export const sign = (n: number) => (n > 0 ? "+" : "");
export const color = (s: number) => (s > 0 ? "up" : s < 0 ? "down" : "neutral");
export const stamp = (t: number) => new Date((t + 28800) * 1000).toISOString();
export const clock = (t: number, secs = false) =>
  stamp(t).slice(11, secs ? 19 : 16);
export const day = (t: number) => stamp(t).slice(0, 10);
export const dateTime = (t: number) => stamp(t).slice(5, 10) + " " + clock(t);
export const range = (t: number) => `${clock(t)} – ${clock(t + 300)}`;
export const timer = (s: number) =>
  [Math.floor(s / 60), s % 60].map(v => String(v).padStart(2, "0")).join(":");
export const title = (s: Signal) => (s > 0 ? "看涨" : s < 0 ? "看跌" : "观望");
export const aiLabel: Record<Decision["status"], string> = {
  support: "共识通过",
  conflict: "方向冲突",
  uncertain: "证据不足",
  highRisk: "风险较高",
  timeout: "复核超时",
  pending: "复核中",
  error: "接口异常",
};
export const sourceLabel = {
  archive: "历史回放",
  backfill: "补录回放",
  live: "开局采集",
};
export function Side({
  value,
  short = false,
}: {
  value?: Signal | null;
  short?: boolean;
}) {
  if (value == null) return <span className="muted">—</span>;
  const Icon = value > 0 ? ArrowUpRight : value < 0 ? ArrowDownRight : Minus;
  return (
    <span className={"side " + color(value)}>
      <Icon size={16} strokeWidth={2.4} />
      {short && value !== 0 ? (value > 0 ? "涨" : "跌") : title(value)}
    </span>
  );
}
export function ModeSelect({
  mode,
  setMode,
}: {
  mode: Mode;
  setMode: (m: Mode) => void;
}) {
  return (
    <label className="mode">
      <span>{labels[mode]}</span>
      <ChevronDown size={15} />
      <select
        aria-label="选择开局模式"
        value={mode}
        onChange={e => setMode(e.target.value as Mode)}
      >
        {modes.map(k => (
          <option key={k} value={k}>
            {labels[k]}
          </option>
        ))}
      </select>
    </label>
  );
}
export function Panel({
  heading,
  close,
  children,
  wide = false,
}: {
  heading: string;
  close: () => void;
  children: ReactNode;
  wide?: boolean;
}) {
  return (
    <Dialog.Root
      open
      onOpenChange={v => {
        if (!v) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="cover" />
        <Dialog.Content
          className={"pop" + (wide ? " wide" : "")}
          aria-describedby={undefined}
        >
          <div className="pophead">
            <Dialog.Title>{heading}</Dialog.Title>
            <Dialog.Close aria-label="关闭" className="icon">
              <X size={19} />
            </Dialog.Close>
          </div>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
export function local<T>(k: string, initial: T): [T, (next: T) => void] {
  const [v, setV] = useState<T>(() => {
    try {
      return (
        JSON.parse(localStorage.getItem("pulse5." + k) ?? "null") ?? initial
      );
    } catch {
      return initial;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem("pulse5." + k, JSON.stringify(v));
    } catch {}
  }, [v, k]);
  return [v, setV];
}
export function Toggle({
  on,
  click,
  label,
  describedBy,
}: {
  describedBy?: string;
  on: boolean;
  click: () => void;
  label: string;
}) {
  return (
    <button
      className={"toggle" + (on ? " on" : "")}
      role="switch"
      aria-label={label}
      aria-checked={on}
      aria-describedby={describedBy}
      onClick={click}
    >
      <i />
    </button>
  );
}

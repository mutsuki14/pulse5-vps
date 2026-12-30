import { Children, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LocalPlan, LocalState } from "@shared/background";
import { BackgroundPanel } from "./BackgroundPanel";
import { PausedPlan } from "./PausedPlan";

const dollars: LocalPlan = {
  source: "gate",
  mode: "normal",
  stakes: Array(8).fill(1234),
  limit: 5000,
  daily: 50000,
  total: 80000,
};
const ladder = [10, 30, 90, 270, 810, 2430, 7290, 21870];
const shares: LocalPlan = {
  ...dollars,
  gtd: true,
  stakes: [],
  shareSteps: ladder.map((size) => size * 100),
  daily: 1_200_000,
  total: 1_800_000,
};
const paused: LocalState = {
  phase: "running",
  session: "test-session",
  paused: true,
  pausedAt: 1800000000,
  pending: false,
  message: "已暂停",
  checked: 1800000010,
  plan: dollars,
  step: 3,
  today: 245,
  spent: 755,
  supportsReconfigure: true,
  supportsGtd: true,
  supportsFixedShares: true,
};

beforeEach(() => {
  vi.stubGlobal("document", {
    querySelector: () => ({ getAttribute: () => "1" }),
  });
  vi.stubGlobal("fetch", vi.fn());
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

it("only offers changes for a verified, paused VPS session with a compatible controller", () => {
  const panel = (patch: Partial<LocalState> = {}, failed = false) =>
    renderToStaticMarkup(
      <BackgroundPanel
        state={{ ...paused, ...patch }}
        failed={failed}
        stop={vi.fn()}
      />,
    );
  expect(panel()).toContain(">调整方案</button>");
  expect(panel({ pending: true })).toContain('disabled="">调整方案</button>');
  for (const view of [
    panel({}, true),
    panel({ paused: false }),
    panel({ pausedAt: undefined }),
    panel({ session: undefined }),
    panel({ plan: undefined }),
    panel({ waiting: "authorization" }),
    panel({ supportsGtd: undefined }),
    panel({ supportsReconfigure: undefined }),
  ]) {
    expect(view).not.toContain(">调整方案</button>");
    expect(view).toContain("停止后台");
  }
  vi.stubGlobal("document", { querySelector: () => null });
  expect(panel()).not.toContain(">调整方案</button>");
});

// Drive the form's own buttons during server rendering. React rerenders after
// each state change, so the confirmation must exist before it can be clicked.
function click(node: ReactNode, label: string): boolean {
  return Children.toArray(node).some((child) => {
    if (
      !isValidElement<{
        children?: ReactNode;
        disabled?: boolean;
        onClick?: () => void;
      }>(child)
    )
      return false;
    if (child.type !== "button" || child.props.children !== label)
      return click(child.props.children, label);
    expect(child.props.disabled).toBeFalsy();
    child.props.onClick!();
    return true;
  });
}

it("drops an open editor if a status refresh fails or identifies another pause", () => {
  function openThenRefresh(patch: Partial<LocalState> = {}, failed = false) {
    let opened = false;
    function Panel() {
      const view = BackgroundPanel({
        state: opened ? { ...paused, ...patch } : paused,
        failed: opened && failed,
        stop: vi.fn(),
      });
      if (!opened) {
        expect(click(view, "调整方案")).toBe(true);
        opened = true;
      }
      return view;
    }
    return renderToStaticMarkup(<Panel />);
  }
  expect(openThenRefresh()).toContain("核对新方案");
  expect(openThenRefresh({ pending: true })).toContain(
    'disabled="">核对新方案</button>',
  );
  for (const changed of [
    openThenRefresh({}, true),
    openThenRefresh({ session: "new-session" }),
    openThenRefresh({ pausedAt: paused.pausedAt! + 1 }),
  ]) {
    expect(changed).not.toContain("核对新方案");
    expect(changed).toContain("停止后台");
  }
});

function form(original: LocalPlan, ...actions: string[]) {
  const submit = vi.fn();
  const cancel = vi.fn();
  function Steps() {
    const editor = PausedPlan({
      state: { ...paused, plan: original },
      original,
      disabled: false,
      submit,
      cancel,
    });
    const action = actions.shift();
    if (action) expect(click(editor, action)).toBe(true);
    return editor;
  }
  const view = renderToStaticMarkup(<Steps />);
  expect(actions).toEqual([]);
  return { view, submit, cancel };
}

it("opens from the paused dollar plan and requires explicit review before resuming", () => {
  vi.stubGlobal("localStorage", {
    getItem: () => JSON.stringify(ladder.map(String)),
  });
  const initial = form(dollars);
  expect(initial.view.match(/value="12\.34"/g)).toHaveLength(8);
  expect(initial.view.match(/<small>USD<\/small>/g)).toHaveLength(8);
  expect(initial.view).not.toMatch(/逐档 ×3|按 3 倍填入|确认新方案并继续实盘/);
  expect(initial.submit).not.toHaveBeenCalled();
  const review = form(dollars, "核对新方案");
  expect(review.view).toContain("八档固定本金");
  expect(review.view).not.toMatch(/逐档 ×3|按 3 倍填入/);
  expect(review.view.match(/<b>\$12\.34<\/b>/g)).toHaveLength(8);
  expect(review.view).toContain("确认新方案并继续实盘");
  expect(review.submit).not.toHaveBeenCalled();
  const back = form(dollars, "核对新方案", "返回修改", "取消调整");
  expect(back.cancel).toHaveBeenCalledOnce();
  expect(back.submit).not.toHaveBeenCalled();
});

it("reviews the eight tripling tiers in shares and submits hundredths only on confirmation", () => {
  const before = form({ ...shares, shareSteps: Array(8).fill(1000) });
  expect(before.view).toContain("按 3 倍填入八档");
  expect(before.view).toContain(ladder.join(" → ") + " 份");
  expect(before.submit).not.toHaveBeenCalled();
  expect(form(shares).view).toContain("已按 3 倍填入");
  const { view, submit } = form(shares, "核对新方案");
  expect(submit).not.toHaveBeenCalled();
  expect(view).toContain("八档固定份额");
  expect(view).toContain("限价挂单（GTD）");
  expect(view.match(/<b>\d+ 份<\/b>/g)).toEqual(
    ladder.map((size) => `<b>${size} 份</b>`),
  );
  expect(view.match(/本金 ≤ \$[\d,.]+/g)).toEqual(
    ["5", "15", "45", "135", "405", "1,215", "3,645", "10,935"].map(
      (amount) => `本金 ≤ $${amount}.00`,
    ),
  );
  for (const label of [
    "每日上限 $12,000.00",
    "今日已用 $2.45",
    "累计上限 $18,000.00",
    "本次已用 $7.55",
  ])
    expect(view).toContain(label);
  const confirmed = form(shares, "核对新方案", "确认新方案并继续实盘");
  expect(confirmed.submit).toHaveBeenCalledExactlyOnceWith(shares);
});

it("blocks review when either USD cap falls one cent short of the final tier", () => {
  for (const [patch, reason] of [
    [{ daily: 1_093_499 }, "不得超过预算上限"],
    [{ total: 1_093_499 }, "不得超过原累计上限"],
  ] as const) {
    const { view, submit } = form({ ...shares, ...patch });
    expect(view).toContain(reason);
    expect(view).toContain('disabled="">核对新方案</button>');
    expect(view).not.toContain("确认新方案并继续实盘");
    expect(submit).not.toHaveBeenCalled();
  }
});

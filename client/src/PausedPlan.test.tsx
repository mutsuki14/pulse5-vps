import { Children, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LocalPlan, LocalState } from "@shared/background";
import { BackgroundPanel } from "./BackgroundPanel";
import { PausedOrderReview, PausedPlan } from "./PausedPlan";
import { CashInput } from "./TradingFields";
import { defaultPreOpenPlan } from "@shared/live-order";
import { samePlan } from "./lib/livePlan";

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
  expect(openThenRefresh()).toContain("核对方案");
  expect(openThenRefresh({ pending: true })).toContain(
    'disabled="">核对方案</button>',
  );
  for (const changed of [
    openThenRefresh({}, true),
    openThenRefresh({ session: "new-session" }),
    openThenRefresh({ pausedAt: paused.pausedAt! + 1 }),
  ]) {
    expect(changed).not.toContain("核对方案");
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
  expect(initial.view).not.toMatch(/逐档 ×3|按 3 倍填入|确认按原方案继续实盘/);
  expect(initial.submit).not.toHaveBeenCalled();
  const review = form(dollars, "核对方案");
  expect(review.view).toContain("八档固定本金");
  expect(review.view).not.toMatch(/逐档 ×3|按 3 倍填入/);
  expect(review.view.match(/<b>\$12\.34<\/b>/g)).toHaveLength(8);
  expect(review.view).toContain("确认按原方案继续实盘");
  expect(review.submit).not.toHaveBeenCalled();
  const back = form(dollars, "核对方案", "返回修改", "取消调整");
  expect(back.cancel).toHaveBeenCalledOnce();
  expect(back.submit).not.toHaveBeenCalled();
});

it("reviews the eight tripling tiers in shares and submits hundredths only on confirmation", () => {
  const before = form({ ...shares, shareSteps: Array(8).fill(1000) });
  expect(before.view).toContain("按 3 倍填入八档");
  expect(before.view).toContain(ladder.join(" → ") + " 份");
  expect(before.submit).not.toHaveBeenCalled();
  expect(form(shares).view).toContain("已按 3 倍填入");
  const { view, submit } = form(shares, "核对方案");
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
  const confirmed = form(shares, "核对方案", "确认按原方案继续实盘");
  expect(confirmed.submit).toHaveBeenCalledExactlyOnceWith(shares);
});

it("blocks review when either USD cap falls one cent short of the final tier", () => {
  for (const [patch, reason] of [
    [{ daily: 1_093_499 }, "不得超过预算上限"],
    [{ total: 1_093_499 }, "不得超过原累计上限"],
  ] as const) {
    const { view, submit } = form({ ...shares, ...patch });
    expect(view).toContain(reason);
    expect(view).toContain('disabled="">核对方案</button>');
    expect(view).not.toContain("确认按原方案继续实盘");
    expect(submit).not.toHaveBeenCalled();
  }
});

const order = {
  t: 1799999700,
  revision: "test-order",
  side: -1 as const,
  filled: false,
};
const hold = {
  reason: "review" as const,
  message: "请核对成交记录。",
  t: order.t,
  review: order,
};

it("offers review only on the current paused task and never suggests zero fills after a partial fill", () => {
  const show = (patch: Partial<LocalState> = {}, failed = false) =>
    renderToStaticMarkup(
      <BackgroundPanel
        state={{ ...paused, planHold: hold, ...patch }}
        failed={failed}
        stop={vi.fn()}
      />,
    );
  const view = show();
  for (const label of [
    "按原方案继续",
    "调整方案",
    hold.message,
    "部分成交",
    "不退还预留额度",
    ">已成交</button>",
    ">未成交</button>",
  ])
    expect(view).toContain(label);
  expect(
    show({ planHold: { ...hold, review: { ...order, filled: true } } }),
  ).toContain('disabled="">未成交</button>');
  expect(show({ pending: true })).toContain('disabled="">已成交</button>');
  for (const other of [
    show({}, true),
    show({ paused: false }),
    show({ pausedAt: undefined }),
    show({ waiting: "authorization" }),
    show({ planHold: { reason: "settlement", message: "等待结算" } }),
  ]) {
    expect(other).not.toContain(">已成交</button>");
    expect(other).toContain("停止后台");
  }
});

function findProps<T>(
  node: ReactNode,
  type: string | ((props: T) => ReactNode),
): T | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<{ children?: ReactNode }>(child)) continue;
    if (child.type === type) return child.props as T;
    const nested = findProps(child.props.children, type);
    if (nested) return nested;
  }
}

it.each([true, false])(
  "requires a separate platform check before confirming a fill (%s)",
  (matched) => {
    const submit = vi.fn();
    const label = matched ? "已成交" : "未成交";
    function review(confirm: boolean) {
      let step = 0;
      function Form() {
        const view = PausedOrderReview({ order, disabled: false, submit });
        const action = step++;
        if (action === 0) expect(click(view, label)).toBe(true);
        if (confirm && action === 1)
          findProps<{
            onChange: (e: { target: { checked: boolean } }) => void;
          }>(view, "input")!.onChange({ target: { checked: true } });
        if (confirm && action === 2)
          expect(click(view, "确认更新成交记录")).toBe(true);
        return view;
      }
      return renderToStaticMarkup(<Form />);
    }
    expect(review(false)).toContain('disabled="">确认更新成交记录</button>');
    expect(submit).not.toHaveBeenCalled();
    review(true);
    expect(submit).toHaveBeenCalledExactlyOnceWith(matched);
  },
);

it("keeps the draft through a hold and only blocks applying a real change", () => {
  const submit = vi.fn();
  function edited(unblocked: boolean) {
    let step = 0;
    function Editor() {
      const action = step++;
      const view = PausedPlan({
        state: {
          ...paused,
          planHold: unblocked && action >= 2 ? undefined : hold,
        },
        original: dollars,
        disabled: false,
        cancel: vi.fn(),
        submit,
      });
      if (action === 0) findProps(view, CashInput)!.onChange("53");
      if (action === 1) expect(click(view, "核对方案")).toBe(true);
      if (action === 2 && unblocked)
        expect(click(view, "确认新方案并继续实盘")).toBe(true);
      return view;
    }
    return renderToStaticMarkup(<Editor />);
  }
  const view = edited(false);
  expect(view).toContain('disabled="">确认新方案并继续实盘</button>');
  expect(view).toContain("保留草稿");
  expect(submit).not.toHaveBeenCalled();
  edited(true);
  expect(submit).toHaveBeenCalledExactlyOnceWith({ ...dollars, limit: 5300 });
});

it("compares all options even when only the effective default is present", () => {
  expect(
    samePlan(dollars, { ...dollars, evGate: { enabled: true, minNetEv: -50 } }),
  ).toBe(true);
  for (const patch of [
    { mode: "strict" },
    { source: "auto" },
    { limit: 4200 },
    { daily: 123 },
    { total: undefined },
    { gtd: true },
    { earlyCompare: true },
    { late: { min: 3100, until: 120 } },
    { evGate: { enabled: false, minNetEv: 200 } },
    { evGate: { enabled: true, minNetEv: 310 } },
    { hybrid: true },
    { evGate: { enabled: true, minNetEv: -50, makerOffset: 300 } },
    { evGate: { enabled: true, minNetEv: -50, makerTtlSec: 35 } },
    { evGate: { enabled: true, minNetEv: -50, minMakerEv: 40 } },
    { evGate: { enabled: true, minNetEv: -50, minMarketProb: 5500 } },
    { evGate: { enabled: true, minNetEv: -50, maxDivergence: 1000 } },
    { evGate: { enabled: true, minNetEv: -50, bayesianMktWeight: 0 } },
    { stakes: Array(8).fill(214) },
    { shareSteps: Array(8).fill(1000) },
  ] as const)
    expect(samePlan(dollars, { ...dollars, ...patch })).toBe(false);
});

it("resumes untouched plans without sending editor defaults and reconfigures only changed plans", async () => {
  const entry = {
    ...dollars,
    late: { min: 4500, until: 120 },
    earlyCompare: true as const,
    evGate: { enabled: false, minNetEv: 320 },
  };
  const preOpenPlan: LocalPlan = {
    ...dollars,
    hybrid: true,
    preOpen: defaultPreOpenPlan("route3b"),
  };
  for (const [original, revised, op] of [
    [entry, entry, "resume"],
    [preOpenPlan, preOpenPlan, "resume"],
    [shares, shares, "resume"],
    [entry, dollars, "reconfigure"],
  ] as const) {
    const mock = vi.mocked(fetch);
    mock.mockResolvedValueOnce(
      Response.json({ ...paused, paused: false, plan: revised }),
    );
    const refresh = vi.fn(async () => {});
    let opened = false;
    let action: (() => void) | undefined;
    function Panel() {
      const view = BackgroundPanel({
        state: {
          ...paused,
          plan: original,
          supportsHybrid: true,
          supportsPreOpen: true,
          planHold: op === "resume" ? hold : undefined,
        },
        failed: false,
        stop: vi.fn(),
        refresh,
      });
      if (!opened) {
        opened = true;
        expect(click(view, "调整方案")).toBe(true);
      } else {
        const editor = findProps(view, PausedPlan)!;
        action = () => editor.submit(revised);
      }
      return view;
    }
    renderToStaticMarkup(<Panel />);
    await action!();
    expect(mock).toHaveBeenCalledOnce();
    expect(JSON.parse(mock.mock.calls[0][1]!.body as string)).toEqual({
      op,
      session: paused.session,
      pausedAt: paused.pausedAt,
      confirmed: true,
      ...(op === "reconfigure"
        ? { plan: revised }
        : original.shareSteps
          ? { shareSteps: original.shareSteps }
          : original.preOpen
            ? { preOpen: original.preOpen }
            : {}),
    });
    expect(refresh).toHaveBeenCalledOnce();
    mock.mockClear();
  }
});

it("sends only the selected paused order, refreshes on conflict and never resumes automatically", async () => {
  const mock = vi.mocked(fetch);
  mock.mockResolvedValueOnce(
    Response.json({ error: "订单已变化" }, { status: 409 }),
  );
  const refresh = vi.fn(async () => {});
  let action: (() => void) | undefined;
  function Panel() {
    const view = BackgroundPanel({
      state: { ...paused, planHold: hold },
      failed: false,
      stop: vi.fn(),
      refresh,
    });
    const form = findProps(view, PausedOrderReview)!;
    action = () => form.submit(false);
    return view;
  }
  renderToStaticMarkup(<Panel />);
  await action!();
  expect(mock).toHaveBeenCalledOnce();
  expect(JSON.parse(mock.mock.calls[0][1]!.body as string)).toEqual({
    op: "reviewPaused",
    session: paused.session,
    pausedAt: paused.pausedAt,
    confirmed: true,
    revision: order.revision,
    t: order.t,
    matched: false,
  });
  expect(refresh).toHaveBeenCalledOnce();
  mock.mockClear();
});

it("offers original-plan confirmation without dropping a held draft", () => {
  const state = { ...paused, planHold: hold };
  const actions = ["调整方案", "按原方案继续", "取消"];
  let phase = 0;
  function Panel() {
    const view = BackgroundPanel({ state, failed: false, stop: vi.fn() });
    const action = actions[phase++];
    if (phase > 1) expect(findProps(view, PausedPlan)).toBeDefined();
    if (action) expect(click(view, action)).toBe(true);
    return view;
  }
  const html = renderToStaticMarkup(<Panel />);
  expect(phase).toBe(4);
  expect(html).toContain("核对方案");
  expect(html).not.toContain("确认继续使用");
});

it("keeps the confirmed hybrid plan and custom gate, and blocks an incompatible controller", () => {
  const original: LocalPlan = {
    ...dollars,
    hybrid: true,
    evGate: {
      enabled: true,
      minNetEv: 50,
      makerOffset: 300,
      makerTtlSec: 35,
      minMakerEv: 25,
    },
  };
  expect(form(original).view).toContain("请先确认后台支持智能混合路由");
  const submit = vi.fn();
  let step = 0;
  function Editor() {
    const view = PausedPlan({
      state: { ...paused, supportsHybrid: true, plan: original },
      original,
      disabled: false,
      cancel: vi.fn(),
      submit,
    });
    if (step++ === 0) expect(click(view, "核对方案")).toBe(true);
    else expect(click(view, "确认按原方案继续实盘")).toBe(true);
    return view;
  }
  const result = renderToStaticMarkup(<Editor />);
  expect(result).toContain("智能混合路由");
  expect(result).toContain("卖一价减 3¢");
  expect(result).toContain("35 秒后请求撤单");
  expect(submit).toHaveBeenCalledExactlyOnceWith(original);
});

it("compares all pre-open settings and restores the exact approved preset on resume", () => {
  const preOpen = {
    ...defaultPreOpenPlan("route3b"),
    makerCancelAfterOpenSec: 30,
  };
  const original: LocalPlan = { ...dollars, hybrid: true, preOpen };
  for (const changed of [
    undefined,
    defaultPreOpenPlan("route1a"),
    defaultPreOpenPlan("early20s"),
    defaultPreOpenPlan("route3b"),
    { ...preOpen, fokSweepCap: 7200 },
    { ...preOpen, minFokEdge: -50 },
    { ...preOpen, enabled: false },
    { ...preOpen, spotCancelTenthsBp: 10 },
    { ...preOpen, streakSource: "spot" as const },
    { ...preOpen, fallbackHybrid: true },
  ])
    expect(samePlan(original, { ...original, preOpen: changed })).toBe(false);
  expect(form(original).view).toContain("请先确认后台支持盘前策略");
  const submit = vi.fn();
  let step = 0;
  function Editor() {
    const view = PausedPlan({
      state: {
        ...paused,
        supportsHybrid: true,
        supportsPreOpen: true,
        plan: original,
      },
      original,
      disabled: false,
      cancel: vi.fn(),
      submit,
    });
    if (step++ === 0) expect(click(view, "核对方案")).toBe(true);
    else expect(click(view, "确认按原方案继续实盘")).toBe(true);
    return view;
  }
  const result = renderToStaticMarkup(<Editor />);
  expect(result).toContain("Route-3b");
  expect(result).toContain("开盘后 30 秒请求撤单");
  expect(submit).toHaveBeenCalledExactlyOnceWith(original);
});

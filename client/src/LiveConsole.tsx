import { useEffect, useRef, useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  AlertOctagon,
  CheckCircle2,
  Clock,
  Pause,
  Play,
  Radio,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  Zap,
} from "lucide-react";
import type {
  BookLeadPreset,
  EightTierStakes,
  EngineSnapshot,
  LadderStep,
  LiveEngineConfig,
  LivePreset,
  LowStreakPreset,
  ProvisionalSettlementMode,
  SignalEngineId,
  TrngBoostLeg,
  TrngBoostMode,
  TrngSignalRecord,
  VolRevPreset,
} from "@shared/live-v3";
import {
  applyBookLeadPresetDefaults,
  applyLowStreakPresetDefaults,
  applyProvisionalModeDefaults,
  applyRoutePresetDefaults,
  applyTrngBoostModeDefaults,
  applyVolRevPresetDefaults,
  defaultLadderState,
  describeConfigChanges,
  isEscalatingStakes,
  validatePriceBands,
  validateStakesUsd,
} from "@shared/live-v3";
import { TRNG_BOOST_PRESETS } from "@shared/tianjin-trng";
import type { StreakSource } from "@shared/pulse";
import {
  engineCommand,
  fetchTrngPreview,
  liveEngineKey,
  onDevice,
  useLiveEngine,
} from "./lib/liveApi";
import { authorizeVpsSession, connectOwnerAddress } from "./lib/okxAuth";
import { discoverWallet } from "./lib/discoverWallet";
import { onVps, useVpsStatus } from "./lib/vps";
import { VpsPanel } from "./VpsPanel";
import { dateTime, num, Side } from "./ui";
import "./live-console.css";

const phaseLabel: Record<EngineSnapshot["phase"], string> = {
  idle: "待命（只读监测）",
  preparing: "准备会话中",
  prepared: "等待 OKX 授权",
  running: "运行中",
  paused: "暂停调整中",
  killed: "紧急停机 (Kill-Switch)",
  stopped: "已停止",
};

function configsEqual(a: LiveEngineConfig, b: LiveEngineConfig): boolean {
  if (
    a.executionMode !== b.executionMode ||
    a.signalEngine !== b.signalEngine ||
    a.lowStreakPreset !== b.lowStreakPreset ||
    a.shieldMaxBuyPrice !== b.shieldMaxBuyPrice ||
    a.volRevPreset !== b.volRevPreset ||
    a.volRevMinBuyPrice !== b.volRevMinBuyPrice ||
    a.volRevMaxBuyPrice !== b.volRevMaxBuyPrice ||
    a.bookLeadPreset !== b.bookLeadPreset ||
    a.bookLeadMinDiff !== b.bookLeadMinDiff ||
    a.bookLeadMinBuyPrice !== b.bookLeadMinBuyPrice ||
    a.bookLeadMaxBuyPrice !== b.bookLeadMaxBuyPrice ||
    a.bookLeadMaxOverround !== b.bookLeadMaxOverround ||
    a.trngMinBuyPrice !== b.trngMinBuyPrice ||
    a.trngMaxBuyPrice !== b.trngMaxBuyPrice ||
    a.trngBoostMode !== b.trngBoostMode ||
    a.trngBoostMaxBuyPrice !== b.trngBoostMaxBuyPrice ||
    a.trngCoincideTilt !== b.trngCoincideTilt ||
    a.preset !== b.preset ||
    a.leadSec !== b.leadSec ||
    a.cycleAfterEight !== b.cycleAfterEight ||
    a.preOpenMaxNotionalUsd !== b.preOpenMaxNotionalUsd ||
    a.maxBuyPrice !== b.maxBuyPrice ||
    a.dailySpendCapUsd !== b.dailySpendCapUsd ||
    a.dailyLossLimitUsd !== b.dailyLossLimitUsd ||
    a.maxOpenExposureUsd !== b.maxOpenExposureUsd ||
    a.maxConsecutiveLosses !== b.maxConsecutiveLosses ||
    a.streakSource !== b.streakSource ||
    a.execStreakDecaySlots !== b.execStreakDecaySlots ||
    a.fokCap !== b.fokCap ||
    a.fokSweepCap !== b.fokSweepCap ||
    a.enableMaker !== b.enableMaker ||
    a.makerOffset !== b.makerOffset ||
    a.makerCancelAfterOpenSec !== b.makerCancelAfterOpenSec ||
    a.spotCancelBp !== b.spotCancelBp ||
    a.minMarketProb !== b.minMarketProb ||
    a.maxModelDivergence !== b.maxModelDivergence ||
    a.maxClockDriftMs !== b.maxClockDriftMs ||
    a.maxBookAgeMs !== b.maxBookAgeMs ||
    a.provisionalSettlementMode !== b.provisionalSettlementMode ||
    a.provisionalGuardBp !== b.provisionalGuardBp
  ) {
    return false;
  }
  if (a.stakesUsd.length !== b.stakesUsd.length) return false;
  for (let i = 0; i < a.stakesUsd.length; i++) {
    if (
      !Number.isFinite(a.stakesUsd[i]) ||
      Math.abs(a.stakesUsd[i] - b.stakesUsd[i]) > 1e-6
    ) {
      return false;
    }
  }
  return true;
}

const engineLabel: Record<SignalEngineId, string> = {
  v24: "V2.4 盘前主力",
  "lowstreak-20d": "LowStreak-20D",
  "volrev-trng": "VolRev-TRNG 反转+天气",
  "booklead-20s": "BookLead20s 优势开局",
  "tianjin-trng": "TianjinTRNG 真随机",
};

const trngBoostModeLabel: Record<TrngBoostMode, string> = {
  "booklead-k1": "优势开局回本(K=1)",
  "booklead-3tier": "三阶神盾(天气→优势→4错60s)",
  "booklead-coincide": "优势×天气同向共振",
  "balanced-boost": "均衡增效",
  "pure-shield": "原味护盾",
  "low-bleed": "低抽水冲正",
  early45: "提前45s纯天气",
  classic: "经典原版",
};

const trngLegLabel: Record<TrngBoostLeg, string> = {
  trng_pure: "纯天气抽签",
  trng_early45: "提前45s均衡吃单",
  trng_tilted: "概率倾斜抽签",
  trng_toxic_flip: "极毒顺势翻转",
  trng_preopen_shield: "2错盘前护盾",
  trng_shield60: "+60s确认护盾",
  trng_booklead_k1_recovery: "1错切61¢优势回本",
  trng_booklead_3tier_recovery: "三阶优势开局回本",
  trng_booklead_coincide: "优势×天气同向共振",
};

const provisionalModeLabel: Record<ProvisionalSettlementMode, string> = {
  local_guarded: "置信边界秒判",
  local_always: "100% 立即秒判",
  official_only: "严格等官方",
};

const fmtCents = (p: number | null | undefined) =>
  p == null ? "—" : `${(p * 100).toFixed(1)}¢`;
const fmtUsd = (v: number | null | undefined) =>
  v == null ? "—" : `$${num(v, 2)}`;
const fmtMs = (v: number | null | undefined) =>
  v == null ? "—" : `${Math.round(v)}ms`;

export default function LiveConsole({ now }: { now: number }) {
  const selfHost = onDevice();
  const vps = onVps();
  const qc = useQueryClient();
  const vpsQuery = useVpsStatus(vps);
  const engineQuery = useLiveEngine(selfHost, true);
  const snap = engineQuery.data;

  const [draft, setDraft] = useState<LiveEngineConfig | null>(null);
  const [tierInputs, setTierInputs] = useState<string[] | null>(null);
  const [hasLocalEdits, setHasLocalEdits] = useState(false);
  const [targetStepDraft, setTargetStepDraft] = useState<LadderStep | null>(
    null,
  );
  const [touchedTiers, setTouchedTiers] = useState<boolean[]>(() =>
    Array.from({ length: 8 }, () => false),
  );
  const [touchedBands, setTouchedBands] = useState<{
    volRev: boolean;
    trng: boolean;
    bookLead: boolean;
  }>({ volRev: false, trng: false, bookLead: false });
  const [submittedConfig, setSubmittedConfig] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [statusNotice, setStatusNotice] = useState("");
  const [depositWallet, setDepositWallet] = useState("");
  const [relayerKey, setRelayerKey] = useState("");
  const [liveConfirmChecked, setLiveConfirmChecked] = useState(false);
  const [trngPreview, setTrngPreview] = useState<TrngSignalRecord | null>(null);
  const [trngPreviewBusy, setTrngPreviewBusy] = useState(false);
  const [activeDialog, setActiveDialog] = useState<
    "kill" | "live-auth" | null
  >(null);

  const killDialogRef = useRef<HTMLDialogElement>(null);
  const liveDialogRef = useRef<HTMLDialogElement>(null);
  const tierInputRefs = useRef<Array<HTMLInputElement | null>>([]);
  const volRevMinRef = useRef<HTMLInputElement>(null);
  const bookLeadMinRef = useRef<HTMLInputElement>(null);
  const trngMinRef = useRef<HTMLInputElement>(null);
  const configSectionRef = useRef<HTMLElement>(null);

  // Keep draft synced with server config ONLY when user has no unsaved local edits
  // (protects Pause & Adjust form inputs from being clobbered by 1s snapshot polling).
  useEffect(() => {
    if (snap && (!draft || !hasLocalEdits)) {
      setDraft(snap.config);
      setTierInputs(snap.config.stakesUsd.map((v) => String(v)));
    }
  }, [snap, draft, hasLocalEdits]);

  useEffect(() => {
    if (activeDialog === "kill") killDialogRef.current?.showModal();
    else if (activeDialog === "live-auth") liveDialogRef.current?.showModal();
  }, [activeDialog]);

  const cfg = draft ?? snap?.config;
  const effectiveTierInputs =
    tierInputs ?? (cfg ? cfg.stakesUsd.map((v) => String(v)) : []);

  async function runCmd(fn: () => Promise<unknown>) {
    setErr("");
    setBusy(true);
    try {
      await fn();
      await qc.invalidateQueries({ queryKey: liveEngineKey });
    } catch (e) {
      setErr(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusy(false);
    }
  }

  function updateDraft(patch: Partial<LiveEngineConfig>) {
    if (!cfg) return;
    setHasLocalEdits(true);
    setStatusNotice("");
    setDraft({ ...cfg, ...patch });
  }

  function updateTierValue(idx: number, raw: string) {
    if (!cfg) return;
    setHasLocalEdits(true);
    setStatusNotice("");
    const nextStrings = [...effectiveTierInputs];
    nextStrings[idx] = raw;
    setTierInputs(nextStrings);
    const parsed = Number(raw);
    const nextStakes = [...cfg.stakesUsd] as EightTierStakes;
    nextStakes[idx] = raw.trim() === "" ? Number.NaN : parsed;
    setDraft({
      ...cfg,
      stakesUsd: nextStakes,
      stakeUsd: Number.isFinite(nextStakes[0]) ? nextStakes[0] : cfg.stakeUsd,
    });
  }

  function applyFlatTiers() {
    if (!cfg) return;
    setHasLocalEdits(true);
    setStatusNotice("");
    const base = Number.isFinite(cfg.stakesUsd[0]) && cfg.stakesUsd[0] >= 1
      ? Number(cfg.stakesUsd[0].toFixed(2))
      : 10;
    const flat = Array.from({ length: 8 }, () => base) as EightTierStakes;
    setTierInputs(flat.map((v) => String(v)));
    setTouchedTiers(Array.from({ length: 8 }, () => false));
    setDraft({ ...cfg, stakesUsd: flat, stakeUsd: base });
  }

  function selectTargetStep(step: LadderStep) {
    setStatusNotice("");
    setTargetStepDraft(step);
  }

  function syncDraftFromSnapshot(updated: EngineSnapshot) {
    setDraft(updated.config);
    setTierInputs(updated.config.stakesUsd.map((v) => String(v)));
    setHasLocalEdits(false);
    setTargetStepDraft(null);
    setSubmittedConfig(false);
    setTouchedTiers(Array.from({ length: 8 }, () => false));
    setTouchedBands({ volRev: false, trng: false, bookLead: false });
  }

  function bookLeadBandError(): string {
    if (!cfg || (!submittedConfig && !touchedBands.bookLead)) return "";
    const diff = cfg.bookLeadMinDiff ?? 0.16;
    const lo = cfg.bookLeadMinBuyPrice ?? 0.58;
    const hi = cfg.bookLeadMaxBuyPrice ?? 0.68;
    const ov = cfg.bookLeadMaxOverround ?? 1.03;
    if (!Number.isFinite(diff) || diff < 0.04 || diff > 0.4) {
      return "最小卖价差须在 0.04–0.40 之间";
    }
    if (!Number.isFinite(lo) || lo < 0.5 || lo > 0.85) {
      return "优势最低买价须在 0.50–0.85 之间";
    }
    if (!Number.isFinite(hi) || hi < 0.54 || hi > 0.9) {
      return "优势最高买价须在 0.54–0.90 之间";
    }
    if (lo >= hi - 1e-6) {
      return "优势最低买价须严格低于最高买价";
    }
    if (!Number.isFinite(ov) || ov < 1.0 || ov > 1.1) {
      return "点差过充上限须在 1.00–1.10 之间";
    }
    return "";
  }

  function volRevBandError(): string {
    if (!cfg || (!submittedConfig && !touchedBands.volRev)) return "";
    const lo = cfg.volRevMinBuyPrice;
    const hi = cfg.volRevMaxBuyPrice;
    if (!Number.isFinite(lo) || lo < 0.05 || lo > 0.8) {
      return "反转最低买价须在 0.05–0.80 之间";
    }
    if (!Number.isFinite(hi) || hi < 0.5 || hi > 0.9) {
      return "反转最高买价须在 0.50–0.90 之间";
    }
    if (lo >= hi - 1e-6) {
      return "反转最低买价须严格低于最高买价";
    }
    return "";
  }

  function trngBandError(): string {
    if (!cfg || (!submittedConfig && !touchedBands.trng)) return "";
    const mode = cfg.trngBoostMode ?? "balanced-boost";
    const usesBoostCap =
      cfg.signalEngine === "tianjin-trng" &&
      (TRNG_BOOST_PRESETS[mode]?.usesBoostMaxBuyPrice ?? false);
    const lo = cfg.trngMinBuyPrice;
    if (mode !== "pure-shield" || cfg.signalEngine !== "tianjin-trng") {
      if (!Number.isFinite(lo) || lo < 0.05 || lo > 0.8) {
        return "天气最低买价须在 0.05–0.80 之间";
      }
    }
    if (usesBoostCap) {
      const hi = cfg.trngBoostMaxBuyPrice ?? 0.72;
      if (!Number.isFinite(hi) || hi < 0.55 || hi > 0.85) {
        return "天气增效最高买价须在 0.55–0.85 之间";
      }
      if (mode !== "pure-shield" && lo >= hi - 1e-6) {
        return "天气最低买价须严格低于增效最高买价";
      }
      return "";
    }
    const hi = cfg.trngMaxBuyPrice;
    if (!Number.isFinite(hi) || hi < 0.5 || hi > 0.85) {
      return "天气最高买价须在 0.50–0.85 之间";
    }
    if (lo >= hi - 1e-6) {
      return "天气最低买价须严格低于最高买价";
    }
    return "";
  }

  function tierError(idx: number): string {
    if (!cfg) return "";
    if (!submittedConfig && !touchedTiers[idx]) return "";
    const raw = effectiveTierInputs[idx]?.trim() ?? "";
    const n = Number(raw);
    if (
      !raw ||
      !Number.isFinite(n) ||
      n < 1 ||
      n > 50000 ||
      Math.abs(n * 100 - Math.round(n * 100)) > 1e-6
    ) {
      return "须为 $1–$50,000（最多两位小数）";
    }
    if (n > cfg.dailySpendCapUsd + 1e-9) {
      return `不得超过单日上限 $${cfg.dailySpendCapUsd}`;
    }
    if (n > cfg.maxOpenExposureUsd + 1e-9) {
      return `不得超过敞口上限 $${cfg.maxOpenExposureUsd}`;
    }
    return "";
  }

  const routePresetLabel: Record<LivePreset, string> = {
    "fast-hybrid": "Route-3b 极速混合",
    early20s: "Early20s 提前20秒早鸟",
    "fast-fak": "Fast-FAK 极速直吃",
  };

  function applyPresetDraft(
    next: LiveEngineConfig,
    label: string,
    clearBands?: Partial<{ volRev: boolean; trng: boolean; bookLead: boolean }>,
  ) {
    setHasLocalEdits(true);
    setErr("");
    if (clearBands) {
      setTouchedBands((prev) => ({
        volRev: clearBands.volRev ? false : prev.volRev,
        trng: clearBands.trng ? false : prev.trng,
        bookLead: clearBands.bookLead ? false : prev.bookLead,
      }));
    }
    setDraft(next);
    setStatusNotice(
      `已切换并恢复「${label}」预设默认参数（八档本金与全局风控不变）`,
    );
  }

  function selectPreset(preset: LivePreset) {
    if (!cfg || snap?.phase === "running") return;
    applyPresetDraft(
      applyRoutePresetDefaults(cfg, preset),
      routePresetLabel[preset],
    );
  }

  function selectLowStreakPreset(preset: LowStreakPreset) {
    if (!cfg || snap?.phase === "running") return;
    applyPresetDraft(applyLowStreakPresetDefaults(cfg, preset), preset);
  }

  function selectVolRevPreset(preset: VolRevPreset) {
    if (!cfg || snap?.phase === "running") return;
    applyPresetDraft(applyVolRevPresetDefaults(cfg, preset), preset, {
      volRev: true,
      trng: preset !== "volrev-pure",
    });
  }

  function selectBookLeadPreset(preset: BookLeadPreset) {
    if (!cfg || snap?.phase === "running") return;
    applyPresetDraft(applyBookLeadPresetDefaults(cfg, preset), preset, {
      bookLead: true,
    });
  }

  function selectTrngBoostMode(mode: TrngBoostMode) {
    if (!cfg || snap?.phase === "running") return;
    applyPresetDraft(
      applyTrngBoostModeDefaults(cfg, mode),
      trngBoostModeLabel[mode],
      {
        trng: true,
        bookLead: TRNG_BOOST_PRESETS[mode]?.bookLeadFusion !== null,
      },
    );
  }

  function selectProvisionalMode(mode: ProvisionalSettlementMode) {
    if (!cfg || snap?.phase === "running") return;
    applyPresetDraft(
      applyProvisionalModeDefaults(cfg, mode),
      provisionalModeLabel[mode],
    );
  }

  function validateDraftOrFocus(): boolean {
    if (!cfg) return false;
    setSubmittedConfig(true);
    const bandErr = validatePriceBands(cfg);
    if (bandErr) {
      setErr(bandErr);
      if (bandErr.includes("VolRev")) {
        volRevMinRef.current?.focus();
      } else if (bandErr.includes("BookLead") || bandErr.includes("同向共振")) {
        bookLeadMinRef.current?.focus();
      } else {
        trngMinRef.current?.focus();
      }
      return false;
    }
    const errMsg = validateStakesUsd(
      cfg.stakesUsd,
      cfg.dailySpendCapUsd,
      cfg.maxOpenExposureUsd,
    );
    if (errMsg) {
      setErr(errMsg);
      for (let i = 0; i < 8; i++) {
        const n = cfg.stakesUsd[i];
        if (
          !Number.isFinite(n) ||
          n < 1 ||
          n > 50000 ||
          Math.abs(n * 100 - Math.round(n * 100)) > 1e-6 ||
          n > cfg.dailySpendCapUsd + 1e-9 ||
          n > cfg.maxOpenExposureUsd + 1e-9
        ) {
          tierInputRefs.current[i]?.focus();
          break;
        }
      }
      return false;
    }
    return true;
  }

  async function handleStartPaper() {
    if (!cfg || !validateDraftOrFocus()) return;
    const currentLadder = snap?.ladder ?? defaultLadderState(cfg);
    const hasStepOverride =
      targetStepDraft !== null &&
      (targetStepDraft !== currentLadder.currentStep ||
        currentLadder.status === "locked" ||
        currentLadder.status === "settling");
    await runCmd(async () => {
      const updated = await engineCommand<EngineSnapshot>({
        op: "start",
        executionMode: "paper",
        config: { ...cfg, executionMode: "paper" },
        ...(hasStepOverride && targetStepDraft !== null
          ? { targetLadderStep: targetStepDraft }
          : {}),
        confirmed: true,
      });
      syncDraftFromSnapshot(updated);
      setStatusNotice("模拟/影子运行已启动");
    });
  }

  async function handleSaveConfig(e?: FormEvent) {
    e?.preventDefault();
    if (!cfg || !validateDraftOrFocus()) return;
    const currentLadder = snap?.ladder ?? defaultLadderState(cfg);
    const hasStepOverride =
      targetStepDraft !== null &&
      (targetStepDraft !== currentLadder.currentStep ||
        currentLadder.status === "locked" ||
        currentLadder.status === "settling");
    await runCmd(async () => {
      const updated = await engineCommand<EngineSnapshot>({
        op: "configure",
        config: cfg,
        ...(hasStepOverride && targetStepDraft !== null
          ? { targetLadderStep: targetStepDraft }
          : {}),
      });
      syncDraftFromSnapshot(updated);
      setStatusNotice(
        updated.phase === "paused"
          ? "已保存修改（引擎保持暂停，可点击「恢复运行」续跑）"
          : "策略、预判与档位参数已保存",
      );
    });
  }

  async function handlePauseForAdjust() {
    setStatusNotice("");
    await runCmd(async () => {
      const updated = await engineCommand<EngineSnapshot>({ op: "pause" });
      syncDraftFromSnapshot(updated);
      setStatusNotice(
        "已进入暂停调整模式（自动交易会话保持在线），调整完成后点击「保存并恢复运行」即可续跑",
      );
    });
    configSectionRef.current?.scrollIntoView({
      behavior: "smooth",
      block: "nearest",
    });
  }

  async function handleApplyAndResume() {
    if (!cfg || !validateDraftOrFocus()) return;
    const currentLadder = snap?.ladder ?? defaultLadderState(cfg);
    const hasStepOverride =
      targetStepDraft !== null &&
      (targetStepDraft !== currentLadder.currentStep ||
        currentLadder.status === "locked" ||
        currentLadder.status === "settling");
    await runCmd(async () => {
      const updated = await engineCommand<EngineSnapshot>({
        op: "apply_and_resume",
        config: cfg,
        ...(hasStepOverride && targetStepDraft !== null
          ? { targetLadderStep: targetStepDraft }
          : {}),
        confirmed: true,
      });
      syncDraftFromSnapshot(updated);
      setStatusNotice("暂停调整已保存并恢复运行（会话未中断）");
    });
  }

  async function handleDiscardEdits(andResume = false) {
    if (!snap) return;
    syncDraftFromSnapshot(snap);
    setErr("");
    if (andResume && snap.phase === "paused" && snap.ladder.status !== "locked") {
      await runCmd(async () => {
        const updated = await engineCommand<EngineSnapshot>({
          op: "resume",
          confirmed: true,
        });
        syncDraftFromSnapshot(updated);
        setStatusNotice("已放弃未保存改动并恢复运行");
      });
    } else {
      setStatusNotice("已还原为当前生效参数");
    }
  }

  async function handleResetLadder() {
    await runCmd(async () => {
      const updated = await engineCommand<EngineSnapshot>({
        op: "reset_ladder",
        confirmed: true,
      });
      syncDraftFromSnapshot(updated);
      setStatusNotice("本金档位已重置回第 1 档");
    });
  }

  async function handleTrngPreview() {
    setErr("");
    setTrngPreviewBusy(true);
    try {
      const sample = await fetchTrngPreview();
      setTrngPreview(sample);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "真随机试算失败");
    } finally {
      setTrngPreviewBusy(false);
    }
  }

  async function handleKillConfirm() {
    killDialogRef.current?.close("kill");
    setActiveDialog(null);
    await runCmd(() =>
      engineCommand({
        op: "kill_switch",
        reason: "用户在 Live Console v3.0 触发一键紧急停机",
      }),
    );
  }

  async function handleAuthorizeAndStartLive() {
    if (!cfg || !liveConfirmChecked) return;
    const currentLadder = snap?.ladder ?? defaultLadderState(cfg);
    const hasStepOverride =
      targetStepDraft !== null &&
      (targetStepDraft !== currentLadder.currentStep ||
        currentLadder.status === "locked" ||
        currentLadder.status === "settling");
    await runCmd(async () => {
      const owner = await connectOwnerAddress();
      const ticket = await engineCommand<{
        address: string;
        token: string;
        country: string;
      }>({
        op: "prepare",
        owner,
        wallet: depositWallet.trim(),
      });
      const auth = await authorizeVpsSession({
        walletAddress: depositWallet.trim(),
        sessionAddress: ticket.address,
        relayerApiKey: relayerKey.trim(),
      });
      const updated = await engineCommand<EngineSnapshot>({
        op: "start",
        executionMode: "live",
        config: { ...cfg, executionMode: "live" },
        ...(hasStepOverride && targetStepDraft !== null
          ? { targetLadderStep: targetStepDraft }
          : {}),
        token: ticket.token,
        validUntil: auth.validUntil,
        confirmed: true,
      });
      syncDraftFromSnapshot(updated);
      setRelayerKey("");
      setLiveConfirmChecked(false);
      liveDialogRef.current?.close("authorized");
      setActiveDialog(null);
      setStatusNotice("实盘会话已授权并启动");
    });
  }

  if (!selfHost) {
    return (
      <section className="v3-card">
        <h2>
          <Zap size={18} />
          Live Engine v3 仅在本地 / Linux VPS 运行
        </h2>
        <p className="pm-meta">
          为确保热路径零阻塞（0 次触发期 REST 核验）、多源 WebSocket 实时行情与
          CLOB L2 盘口长连接稳定运行，实盘引擎完全运行在 VPS / 本机进程内，
          保留 V2.4 盘前主力、LowStreak-20D、VolRev-TRNG、BookLead20s 优势开局与 TianjinTRNG 五套引擎。
        </p>
      </section>
    );
  }

  if (!snap || !cfg) {
    return (
      <section className="v3-card">
        <p>正在连接 Live Engine v3…</p>
        {engineQuery.isError && (
          <p className="down">
            {engineQuery.error instanceof Error
              ? engineQuery.error.message
              : "引擎暂不可用"}
          </p>
        )}
      </section>
    );
  }

  const next = snap.nextSlot;
  const pre = snap.prewarm;
  const ladder = snap.ladder ?? defaultLadderState(cfg);
  const isRunning = snap.phase === "running";
  const isPaused = snap.phase === "paused";
  const isKilled = snap.phase === "killed";
  const validDraftStakes = cfg.stakesUsd.filter((v) => Number.isFinite(v) && v >= 0);
  const tierTotalUsd = validDraftStakes.reduce((a, b) => a + b, 0);
  const escalating = isEscalatingStakes(cfg.stakesUsd);
  const configDirty = !configsEqual(cfg, snap.config);
  const stepDirty =
    targetStepDraft !== null &&
    (targetStepDraft !== ladder.currentStep ||
      ladder.status === "locked" ||
      ladder.status === "settling");
  const isDirty = configDirty || stepDirty;
  const selectedStep: LadderStep = targetStepDraft ?? ladder.currentStep;
  const changeSummary = (() => {
    const diffs = describeConfigChanges(
      snap.config,
      cfg,
      ladder.currentStep,
      stepDirty ? selectedStep : ladder.currentStep,
    );
    if (
      stepDirty &&
      selectedStep === ladder.currentStep &&
      (ladder.status === "locked" || ladder.status === "settling")
    ) {
      diffs.push(`手动指定第${selectedStep}档`);
    }
    return diffs;
  })();
  const canResumeAfterAdjust = ladder.status !== "locked" || stepDirty;
  const canResetLadder =
    !isRunning &&
    ladder.status !== "settling" &&
    (ladder.status === "locked" || ladder.currentStep > 1);
  const ladderBadgeClass =
    ladder.status === "locked"
      ? "err"
      : ladder.status === "settling" || ladder.provisional
        ? "warn"
        : "ok";
  const ladderBadgeText =
    ladder.status === "locked"
      ? ladder.provisional
        ? "本地预判第 8 档暂锁（待官方）"
        : "第 8 档已锁定暂停"
      : ladder.status === "settling"
        ? `第 ${ladder.currentStep}/8 档 · 待官方结算`
        : ladder.provisional
          ? `本地预判第 ${ladder.currentStep}/8 档 · ${fmtUsd(ladder.currentStakeUsd)}（待官方）`
          : ladder.manualOverride
            ? `手动第 ${ladder.currentStep}/8 档 · ${fmtUsd(ladder.currentStakeUsd)}`
            : `当前第 ${ladder.currentStep}/8 档 · ${fmtUsd(ladder.currentStakeUsd)}`;

  return (
    <div className="v3-shell">
      {vps && <VpsPanel query={vpsQuery} now={now} />}

      {/* 1. Top Run Status & Control Bar */}
      <header className="v3-header-bar">
        <div>
          <div className="v3-badges">
            <span className="v3-badge">
              <Zap size={13} />
              Live Engine v{snap.version}
            </span>
            <span className="v3-badge">
              {engineLabel[snap.config.signalEngine ?? "v24"]}
            </span>
            <span
              className={`v3-badge ${snap.executionMode === "live" ? "live" : "paper"}`}
            >
              {snap.executionMode === "live" ? "实盘 LIVE" : "模拟 / 影子 PAPER"}
            </span>
            <span
              className={`v3-badge ${isKilled ? "err" : isRunning ? "ok" : "warn"}`}
            >
              {phaseLabel[snap.phase]}
            </span>
            <span className={`v3-badge ${ladderBadgeClass}`}>
              {ladderBadgeText}
            </span>
            <span
              className={`v3-badge ${snap.latency.zeroRestCompliant ? "ok" : "err"}`}
            >
              {snap.latency.zeroRestCompliant
                ? "热路径 0 阻塞 REST ✓"
                : "检测到异常 REST"}
            </span>
          </div>
          <p style={{ marginTop: 8, color: "var(--sub)", fontSize: 13 }}>
            {snap.message}
          </p>
        </div>

        <div className="v3-actions">
          {canResetLadder && (
            <button
              type="button"
              className="v3-btn"
              disabled={busy}
              onClick={() => void handleResetLadder()}
            >
              <RotateCcw size={14} />
              重置回第 1 档
            </button>
          )}
          {!isRunning && !isPaused && !isKilled && (
            <>
              <button
                type="button"
                className="v3-btn primary"
                disabled={busy || !canResumeAfterAdjust}
                onClick={() => void handleStartPaper()}
              >
                <Play size={14} aria-hidden="true" />
                启动模拟/影子运行
              </button>
              <button
                type="button"
                className="v3-btn"
                disabled={busy || !canResumeAfterAdjust}
                onClick={() => {
                  if (validateDraftOrFocus()) setActiveDialog("live-auth");
                }}
              >
                <ShieldCheck size={14} aria-hidden="true" />
                授权并启动实盘
              </button>
            </>
          )}
          {isRunning && (
            <button
              type="button"
              className="v3-btn primary"
              disabled={busy}
              onClick={() => void handlePauseForAdjust()}
            >
              <Pause size={14} aria-hidden="true" />
              暂停并调整
            </button>
          )}
          {isPaused && (
            <button
              type="button"
              className="v3-btn primary"
              disabled={busy || !canResumeAfterAdjust}
              onClick={() => void handleApplyAndResume()}
            >
              <Play size={14} aria-hidden="true" />
              {isDirty ? "保存并恢复运行" : "恢复运行"}
            </button>
          )}
          {isPaused && isDirty && (
            <button
              type="button"
              className="v3-btn"
              disabled={busy}
              onClick={() => void handleDiscardEdits(true)}
            >
              放弃修改并恢复
            </button>
          )}
          {isKilled && (
            <button
              type="button"
              className="v3-btn"
              disabled={busy}
              onClick={() =>
                void runCmd(() =>
                  engineCommand({ op: "clear_kill_switch", confirmed: true }),
                )
              }
            >
              解除 Kill-Switch
            </button>
          )}
          {(isRunning || isPaused || snap.phase === "prepared") && (
            <button
              type="button"
              className="v3-btn"
              disabled={busy}
              onClick={() => void runCmd(() => engineCommand({ op: "stop" }))}
            >
              <Square size={14} aria-hidden="true" />
              停止并清会话
            </button>
          )}
          <button
            type="button"
            className="v3-btn danger"
            disabled={busy || isKilled}
            onClick={() => setActiveDialog("kill")}
          >
            <AlertOctagon size={14} aria-hidden="true" />
            紧急停机 Kill-Switch
          </button>
        </div>
      </header>

      {statusNotice && (
        <div role="status" aria-live="polite" className="v3-status-banner">
          {statusNotice}
        </div>
      )}

      {err && (
        <div
          role="alert"
          style={{
            padding: "10px 14px",
            borderRadius: 10,
            background: "rgba(255,110,131,0.14)",
            border: "1px solid rgba(255,110,131,0.45)",
            color: "#ffb4bf",
          }}
        >
          {err}
        </div>
      )}

      {/* 2. Hero: Advance Next-Slot Prediction & Pre-Warm Status */}
      <div className="v3-grid-2">
        <section className="v3-card" aria-label="下个时段提前预测">
          <div className="v3-card-head">
            <h2>
              <Clock size={17} />
              下轮提前预测 · {dateTime(next.slotT)} UTC+8
            </h2>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              {next.signalEngine === "lowstreak-20d" &&
                (next.stage === "shield_wait" ||
                  next.stage === "shield_actionable") && (
                  <span className="v3-badge warn">2+ 连错 +60s 确认护盾</span>
                )}
              {next.signalEngine === "tianjin-trng" &&
                (next.stage === "shield_wait" ||
                next.stage === "shield_actionable" ? (
                  <span className="v3-badge warn">
                    {trngBoostModeLabel[next.trng?.boostMode ?? cfg.trngBoostMode]} ·{" "}
                    {next.priorLosses} 连错 +60s 确认护盾
                  </span>
                ) : next.trng ? (
                  <span
                    className={`v3-badge ${
                      next.trng.effectiveLeg === "trng_toxic_flip" ||
                      next.trng.effectiveLeg === "trng_preopen_shield" ||
                      next.trng.effectiveLeg === "trng_booklead_k1_recovery" ||
                      next.trng.effectiveLeg === "trng_booklead_3tier_recovery"
                        ? "warn"
                        : "ok"
                    }`}
                  >
                    {trngBoostModeLabel[next.trng.boostMode ?? cfg.trngBoostMode]}
                    {" · "}
                    {next.trng.effectiveLeg
                      ? trngLegLabel[next.trng.effectiveLeg]
                      : next.trng.verified
                        ? "SHA-512 ✓"
                        : "待验"}
                  </span>
                ) : null)}
              {next.signalEngine === "booklead-20s" && next.bookLead && (
                <span
                  className={`v3-badge ${
                    next.route !== "skip"
                      ? "ok"
                      : next.bookLead.sustainSec > 0
                        ? "warn"
                        : ""
                  }`}
                >
                  {next.bookLead.preset} · 防抖 {next.bookLead.sustainSec}/
                  {next.bookLead.needSustainSec}s
                </span>
              )}
              {next.signalEngine === "volrev-trng" && next.volRev && (
                <span
                  className={`v3-badge ${
                    next.volRev.regime === "reversal" ||
                    next.volRev.regime === "trng"
                      ? "ok"
                      : "warn"
                  }`}
                >
                  {next.volRev.regime === "reversal"
                    ? "大波动衰竭反转"
                    : next.volRev.regime === "trng"
                      ? "小波动→天津天气"
                      : "灰区观望"}
                </span>
              )}
              <span className="v3-hero-countdown">T-{next.secondsToOpen}s</span>
            </div>
          </div>

          <div>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                fontSize: 12,
                color: "var(--sub)",
                marginBottom: 5,
              }}
            >
              <span>
                {next.signalEngine === "tianjin-trng"
                  ? "下轮真随机锁轮 / 优势开局融合窗口进度（0 阻塞 REST）"
                  : next.signalEngine === "booklead-20s"
                    ? "下轮盘前 20s 优势开局整秒防抖扫描进度（0 阻塞 REST）"
                    : next.signalEngine === "volrev-trng"
                      ? "下轮大波动衰竭评估与 60s-TWAP 窗口进度（0 阻塞 REST）"
                      : "60s-TWAP 窗口锁定进度"}
              </span>
              <span className="mono">
                {next.twapLockedSec}/60s ({next.twapLockedPct.toFixed(1)}%)
              </span>
            </div>
            <div className="v3-progress-track">
              <div
                className="v3-progress-fill"
                style={{ width: `${Math.min(100, next.twapLockedPct)}%` }}
              />
            </div>
          </div>

          {next.signalEngine === "tianjin-trng" ? (
            <div className="v3-kpi-row">
              <div className="v3-kpi">
                <small>下轮方向 / 路由</small>
                <strong>
                  <Side value={next.side} /> · {next.route.toUpperCase()}
                </strong>
              </div>
              <div className="v3-kpi">
                <small>生效腿 / 倾斜与买价带</small>
                <strong>
                  {next.trng?.effectiveLeg
                    ? `${trngLegLabel[next.trng.effectiveLeg]}${
                        next.trng.effectiveLeg === "trng_tilted" &&
                        next.trng.tiltedThreshold != null
                          ? ` θ=${(next.trng.tiltedThreshold * 100).toFixed(0)}%`
                          : next.trng.effectiveLeg === "trng_toxic_flip" &&
                              next.trng.toxicOriginalAsk != null
                            ? ` (${(next.trng.toxicOriginalAsk * 100).toFixed(0)}¢)`
                            : next.trng.effectiveLeg === "trng_booklead_coincide" &&
                                next.trng.coincideTilt != null
                              ? ` θ=${Math.round(next.trng.coincideTilt * 100)}%`
                              : ""
                      }${
                        next.bookLead
                          ? ` · 防抖${next.bookLead.sustainSec}/${next.bookLead.needSustainSec}s`
                          : ""
                      }${
                        next.trng.priceBand
                          ? ` · ${Math.round(next.trng.priceBand[0] * 100)}–${Math.round(next.trng.priceBand[1] * 100)}¢`
                          : ""
                      }`
                    : `${trngBoostModeLabel[cfg.trngBoostMode ?? "balanced-boost"]} · 等待锁轮`}
                </strong>
              </div>
              <div className="v3-kpi">
                <small>今日天津预报最高温</small>
                <strong>
                  {next.trng?.tianjinForecastMaxTempC != null
                    ? `${next.trng.tianjinForecastMaxTempC}°C`
                    : snap.trngStatus?.tianjinForecastMaxTempC != null
                      ? `${snap.trngStatus.tianjinForecastMaxTempC}°C`
                      : "预热中"}
                </strong>
              </div>
              <div className="v3-kpi">
                <small>摘要指纹 / 活跃源</small>
                <strong>
                  {next.trng?.digestShort
                    ? `#${next.trng.digestShort.slice(0, 8)} · ${next.trng.activeSourceCount} 源`
                    : `${snap.trngStatus?.activeSourceCount ?? 0} 源在线`}
                </strong>
              </div>
            </div>
          ) : next.signalEngine === "booklead-20s" ? (
            <div className="v3-kpi-row">
              <div className="v3-kpi">
                <small>下轮优势方向 / 路由</small>
                <strong>
                  <Side value={next.side || next.rawSide} /> ·{" "}
                  {next.route.toUpperCase()}
                </strong>
              </div>
              <div className="v3-kpi">
                <small>Up / Down 卖一与价差</small>
                <strong>
                  {next.bookLead
                    ? `${fmtCents(next.bookLead.upAsk)} / ${fmtCents(next.bookLead.downAsk)} (Δ${fmtCents(next.bookLead.askDiff)})`
                    : "—"}
                </strong>
              </div>
              <div className="v3-kpi">
                <small>过充 / 连续整秒防抖</small>
                <strong>
                  {next.bookLead
                    ? `ov ${next.bookLead.overround != null ? next.bookLead.overround.toFixed(3) : "—"} · ${next.bookLead.sustainSec}/${next.bookLead.needSustainSec}s`
                    : "—"}
                </strong>
              </div>
              <div className="v3-kpi">
                <small>现货 60s-TWAP 偏离</small>
                <strong>
                  {next.bookLead?.spotGapBp != null
                    ? `${next.bookLead.spotGapBp >= 0 ? "+" : ""}${next.bookLead.spotGapBp.toFixed(1)}bp (${next.bookLead.spotConfirmed ? "同向✓" : "待确认"})`
                    : next.bookLead?.spotConfirmed
                      ? "纯盘口无需现货 ✓"
                      : "等待行情"}
                </strong>
              </div>
            </div>
          ) : next.signalEngine === "volrev-trng" ? (
            <div className="v3-kpi-row">
              <div className="v3-kpi">
                <small>下轮方向 / 路由</small>
                <strong>
                  <Side value={next.side} /> · {next.route.toUpperCase()}
                </strong>
              </div>
              <div className="v3-kpi">
                <small>单根 / 15m 累计</small>
                <strong>
                  {next.volRev
                    ? `${next.volRev.prevDBp >= 0 ? "+" : ""}${next.volRev.prevDBp.toFixed(1)} / ${next.volRev.net3Bp >= 0 ? "+" : ""}${next.volRev.net3Bp.toFixed(1)}bp`
                    : "—"}
                </strong>
              </div>
              <div className="v3-kpi">
                <small>末 1m 回吐 / 1h σ</small>
                <strong>
                  {next.volRev
                    ? `${next.volRev.alignedHeadBp != null ? `${next.volRev.alignedHeadBp >= 0 ? "+" : ""}${next.volRev.alignedHeadBp.toFixed(1)}bp` : "—"} / ${next.volRev.sig12Bp.toFixed(1)}bp`
                    : "—"}
                </strong>
              </div>
              <div className="v3-kpi">
                <small>
                  {next.volRev?.regime === "trng"
                    ? "天津最高温 / 指纹"
                    : "同向连段 / 买价带"}
                </small>
                <strong>
                  {next.volRev?.regime === "trng" && next.trng
                    ? `${next.trng.tianjinForecastMaxTempC ?? "—"}°C · #${next.trng.digestShort.slice(0, 6)}`
                    : next.volRev
                      ? `${next.volRev.runLen}连(${next.volRev.cumSameBp >= 0 ? "+" : ""}${next.volRev.cumSameBp.toFixed(0)}bp) · ${next.volRev.priceBand ? `${Math.round(next.volRev.priceBand[0] * 100)}–${Math.round(next.volRev.priceBand[1] * 100)}¢` : "观望"}`
                      : "—"}
                </strong>
              </div>
            </div>
          ) : (
            <div className="v3-kpi-row">
              <div className="v3-kpi">
                <small>下轮预测方向</small>
                <strong>
                  <Side value={next.side} />
                </strong>
              </div>
              <div className="v3-kpi">
                <small>校准胜率 / 后验</small>
                <strong>
                  {next.probSpot != null
                    ? `${(next.probSpot * 100).toFixed(1)}%`
                    : "—"}
                  {" / "}
                  {next.probPosterior != null
                    ? `${(next.probPosterior * 100).toFixed(1)}%`
                    : "—"}
                </strong>
              </div>
              <div className="v3-kpi">
                <small>z_pre / 路由</small>
                <strong>
                  {next.zPre != null ? next.zPre.toFixed(2) : "—"} ·{" "}
                  {next.route.toUpperCase()}
                </strong>
              </div>
              <div className="v3-kpi">
                <small>扣费净期望 EV</small>
                <strong
                  style={{
                    color:
                      next.netEvCents != null && next.netEvCents >= 0
                        ? "var(--up)"
                        : "var(--gold)",
                  }}
                >
                  {next.netEvCents != null
                    ? `${next.netEvCents >= 0 ? "+" : ""}${next.netEvCents.toFixed(2)}¢`
                    : "—"}
                </strong>
              </div>
            </div>
          )}

          <p style={{ fontSize: 12, color: "var(--muted)" }}>
            轮次 UTC：{new Date(next.slotT * 1000).toISOString().slice(11, 19)}Z
            → {new Date(next.slotEndT * 1000).toISOString().slice(11, 19)}Z ·{" "}
            {next.veto ? `否决：${next.veto}` : `路由状态：${next.routeReason}`}
            {(next.signalEngine === "tianjin-trng" ||
              (next.signalEngine === "volrev-trng" && next.trng)) &&
              next.trng && (
                <>
                  {" · "}drand #{next.trng.drandRound ?? "—"} · BTC #
                  {next.trng.btcBlockHeight ?? "—"}
                </>
              )}
          </p>
        </section>

        {/* Pre-Warm Plane & In-Memory L2 Orderbook */}
        <section className="v3-card" aria-label="盘前预热与内存盘口">
          <div className="v3-card-head">
            <h2>
              <CheckCircle2 size={17} />
              预热平面 & 内存 L2 盘口（触发期 0 REST）
            </h2>
            <span className={`v3-badge ${pre.ready ? "ok" : "warn"}`}>
              {pre.ready ? "热路径已就绪" : "预热/核验中"}
            </span>
          </div>

          <div className="v3-badges">
            <span className={`v3-badge ${pre.conditionId ? "ok" : "warn"}`}>
              Gamma 规则 {pre.conditionId ? "✓" : "…"}
            </span>
            <span className={`v3-badge ${pre.bookReady ? "ok" : "warn"}`}>
              L2 WS 盘口 {pre.bookReady ? `✓ ${fmtMs(pre.bookAgeMs)}` : "…"}
            </span>
            <span className={`v3-badge ${pre.keepAliveWarm ? "ok" : "warn"}`}>
              Keep-Alive 长连接 {pre.keepAliveWarm ? "✓" : "…"}
            </span>
            <span className={`v3-badge ${pre.clockSynced ? "ok" : "err"}`}>
              时钟漂移 {pre.clockDriftMs != null ? `${pre.clockDriftMs}ms` : "…"}
            </span>
            {snap.executionMode === "live" && (
              <span className={`v3-badge ${pre.allowanceOk ? "ok" : "warn"}`}>
                余额 {fmtUsd(pre.balanceUsd)} · 授权 {pre.allowanceOk ? "✓" : "✗"}
              </span>
            )}
          </div>

          <div className="v3-kpi-row">
            <div className="v3-kpi">
              <small>Up 卖一 / 买一</small>
              <strong style={{ color: "var(--up)" }}>
                {fmtCents(pre.up?.bestAsk)} / {fmtCents(pre.up?.bestBid)}
              </strong>
            </div>
            <div className="v3-kpi">
              <small>Up 前3档深度</small>
              <strong>{fmtUsd(pre.up?.top3AskDepthUsd)}</strong>
            </div>
            <div className="v3-kpi">
              <small>Down 卖一 / 买一</small>
              <strong style={{ color: "var(--red)" }}>
                {fmtCents(pre.down?.bestAsk)} / {fmtCents(pre.down?.bestBid)}
              </strong>
            </div>
            <div className="v3-kpi">
              <small>Down 前3档深度</small>
              <strong>{fmtUsd(pre.down?.top3AskDepthUsd)}</strong>
            </div>
          </div>

          {pre.issues.length > 0 && (
            <p style={{ fontSize: 12, color: "var(--gold)" }}>
              预热待就绪项：{pre.issues.join(" · ")}
            </p>
          )}
        </section>
      </div>

      {/* 3. Multi-Source Signal Hub & Latency Telemetry */}
      <section className="v3-card" aria-label="多源信号稳定性与延迟遥测">
        <div className="v3-card-head">
          <h2>
            <Radio size={17} />
            多源行情高可用矩阵 & 毫秒级热路径遥测
          </h2>
          <div className="v3-badges">
            <span className="v3-badge">
              本地 p50/p95/p99: {fmtMs(snap.latency.localP50Ms)} /{" "}
              {fmtMs(snap.latency.localP95Ms)} / {fmtMs(snap.latency.localP99Ms)}
            </span>
            <span className="v3-badge">
              CLOB RTT p50: {fmtMs(snap.latency.clobRttP50Ms)}
            </span>
            <span className="v3-badge">
              USDT/USD 基差:{" "}
              {snap.signalHub.basisBp != null
                ? `${snap.signalHub.basisBp > 0 ? "+" : ""}${snap.signalHub.basisBp}bp`
                : "—"}
            </span>
          </div>
        </div>

        <div className="v3-feed-grid">
          {snap.signalHub.sources.map((src) => (
            <div
              key={src.id}
              className={`v3-feed-item ${snap.signalHub.activeSource === src.id ? "active" : ""}`}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                }}
              >
                <strong style={{ fontSize: 13 }}>{src.label}</strong>
                <span className={`v3-dot ${src.status}`} />
              </div>
              <div className="mono" style={{ fontSize: 14 }}>
                {src.price != null ? `$${num(src.price, 2)}` : "等待报价"}
              </div>
              <small style={{ color: "var(--muted)" }}>
                龄期 {fmtMs(src.lastTickAgeMs)} · 重连 {src.reconnects} · 杀僵尸{" "}
                {src.zombieKills}
              </small>
            </div>
          ))}
        </div>
      </section>

      {/* 4. Strategy Preset, Eight-Tier Principal Ladder & Hard Risk Limits */}
      <div className="v3-grid-2">
        <section
          ref={configSectionRef}
          className="v3-card"
          aria-labelledby="v3-config-title"
        >
          <form
            aria-labelledby="v3-config-title"
            noValidate
            onSubmit={(e) => void handleSaveConfig(e)}
            style={{ display: "grid", gap: 14 }}
          >
            <div className="v3-card-head">
              <h2 id="v3-config-title">
                <Activity size={17} aria-hidden="true" />
                策略预设、八档本金与硬风控
              </h2>
              <div className="v3-actions">
                {isPaused && (
                  <button
                    type="button"
                    className="v3-btn primary"
                    disabled={busy || !canResumeAfterAdjust}
                    onClick={() => void handleApplyAndResume()}
                  >
                    <Play size={14} aria-hidden="true" />
                    {isDirty ? "保存并恢复运行" : "恢复运行"}
                  </button>
                )}
                <button
                  type="submit"
                  className="v3-btn"
                  disabled={busy || isRunning}
                >
                  {isPaused ? "仅保存（保持暂停）" : "保存参数"}
                </button>
              </div>
            </div>

            {isRunning && (
              <div className="v3-running-hint">
                <span>
                  自动交易运行中 · 点击「暂停并调整」即可不停止会话修改算法、预判、当前档位与全部设置
                </span>
                <button
                  type="button"
                  className="v3-btn v3-btn-sm"
                  disabled={busy}
                  onClick={() => void handlePauseForAdjust()}
                >
                  <SlidersHorizontal size={13} aria-hidden="true" />
                  暂停并调整
                </button>
              </div>
            )}

            {isPaused && (
              <div className="v3-pause-adjust-banner">
                <div className="v3-pause-adjust-head">
                  <strong>
                    <SlidersHorizontal size={15} aria-hidden="true" />{" "}
                    暂停调整模式 · 自动交易会话保持在线
                  </strong>
                  {isDirty && (
                    <span className="v3-badge warn">
                      有 {Math.max(1, changeSummary.length)} 项待生效修改
                    </span>
                  )}
                </div>
                <p>
                  {snap.executionMode === "live"
                    ? "OKX 实盘会话授权与行情长连接保持在线（无需停机或重新签名），已成交单继续由官方 Chainlink 结算对账。"
                    : "模拟会话与行情长连接保持在线，已成交单继续由官方 Chainlink 结算对账。"}
                </p>
                {changeSummary.length > 0 ? (
                  <p className="v3-pause-adjust-diff">
                    待生效变更：{changeSummary.join(" · ")}
                  </p>
                ) : (
                  <p className="v3-pause-adjust-diff">
                    {ladder.status === "locked"
                      ? "当前第 8 档已锁定：在下方选择新的生效档位（如第 1 档）后点击「保存并恢复运行」即可解锁续跑。"
                      : "可直接修改下方算法、连续结算预判、当前档位（1–8 档）、八档本金及全部参数，完成后点击「保存并恢复运行」。"}
                  </p>
                )}
                <div className="v3-actions">
                  <button
                    type="button"
                    className="v3-btn primary v3-btn-sm"
                    disabled={busy || !canResumeAfterAdjust}
                    onClick={() => void handleApplyAndResume()}
                  >
                    <Play size={13} aria-hidden="true" />
                    {isDirty ? "保存并恢复运行" : "恢复运行"}
                  </button>
                  <button
                    type="submit"
                    className="v3-btn v3-btn-sm"
                    disabled={busy}
                  >
                    仅保存（保持暂停）
                  </button>
                  {isDirty && (
                    <button
                      type="button"
                      className="v3-btn v3-btn-sm"
                      disabled={busy}
                      onClick={() => void handleDiscardEdits(true)}
                    >
                      放弃修改并恢复
                    </button>
                  )}
                </div>
              </div>
            )}

            <fieldset className="v3-tier-fieldset">
              <legend>信号引擎选择（5 套零阻塞引擎 · 热路径 0 REST）</legend>
              <div className="v3-radio-grid">
                {(
                  [
                    [
                      "v24",
                      "V2.4 盘前主力（默认）",
                      "1s 运行 60s-TWAP + Guarded EV-Gate · 19天实盘盘口盲测 +4.21%",
                    ],
                    [
                      "lowstreak-20d",
                      "LowStreak-20D（低连错全年 maxR≤4）",
                      "HybridGuard K=2：常规走开局，2 连错自动切 +60s 1 分钟确认护盾",
                    ],
                    [
                      "volrev-trng",
                      "VolRev-TRNG（大波动反转 + 天津天气）",
                      "单根/15m 累计大波动 + 末 1m 回吐押反转（45–70¢），小波动回退均衡天津天气（45–55¢）",
                    ],
                    [
                      "booklead-20s",
                      "BookLead20s（盘前20s优势开局 · 正EV高频）",
                      "盘前 10–20s 跟随 ≥58 vs 42¢ 优势方 + 整秒防抖 + 点差≤1.03（盲测 +2.93%~+4.64%，56–101单/天，八档0爆）",
                    ],
                    [
                      "tianjin-trng",
                      "TianjinTRNG（天津天气真随机 · 8档融合/增效）",
                      "分钟时间 + 天津预报最高温 + drand + BTC块哈希 + OS 256位真随机，支持 3 档优势开局正EV融合与 5 档经典/护盾增效",
                    ],
                  ] as const
                ).map(([id, title, desc]) => {
                  const inputId = `v3-engine-${id}`;
                  const checked = (cfg.signalEngine ?? "v24") === id;
                  return (
                    <label
                      key={id}
                      htmlFor={inputId}
                      className={`v3-radio-card ${checked ? "selected" : ""}`}
                    >
                      <input
                        id={inputId}
                        type="radio"
                        name="signalEngine"
                        value={id}
                        disabled={isRunning}
                        checked={checked}
                        onChange={() => updateDraft({ signalEngine: id })}
                      />
                      <span>
                        <b>{title}</b>
                        <small>{desc}</small>
                      </span>
                    </label>
                  );
                })}
              </div>

              {(cfg.signalEngine ?? "v24") === "lowstreak-20d" && (
                <div className="v3-engine-subpanel">
                  <div className="v3-radio-grid">
                    {(
                      [
                        [
                          "hybrid-quality",
                          "hybrid-quality（推荐）",
                          "日均 27.0 次 · 全年 maxR=4 · 5% 费门控 +9.58%",
                        ],
                        [
                          "hybrid-floor20",
                          "hybrid-floor20（每日保底≥20）",
                          "日均 45.9 次 · 365天最低单日 22 次 · 全年 maxR=4",
                        ],
                        [
                          "hybrid-balanced",
                          "hybrid-balanced（均衡）",
                          "日均 38.1 次 · 99.2% 天 ≥20 · 全年 maxR=4",
                        ],
                      ] as const
                    ).map(([pid, title, desc]) => {
                      const pidInput = `v3-ls-preset-${pid}`;
                      const selected =
                        (cfg.lowStreakPreset ?? "hybrid-quality") === pid;
                      return (
                        <label
                          key={pid}
                          htmlFor={pidInput}
                          className={`v3-radio-card ${selected ? "selected" : ""}`}
                        >
                          <input
                            id={pidInput}
                            type="radio"
                            name="lowStreakPreset"
                            value={pid}
                            disabled={isRunning}
                            checked={selected}
                            onChange={() =>
                              selectLowStreakPreset(pid as LowStreakPreset)
                            }
                            onClick={() => {
                              if (selected) {
                                selectLowStreakPreset(pid as LowStreakPreset);
                              }
                            }}
                          />
                          <span>
                            <b>{title}</b>
                            <small>{desc}</small>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                  <div className="v3-form-grid">
                    <div className="v3-field">
                      <label htmlFor="v3-shield-max-buy">
                        +60s 护盾最高买价 (0.60–0.96)
                      </label>
                      <input
                        id="v3-shield-max-buy"
                        name="shieldMaxBuyPrice"
                        type="number"
                        inputMode="decimal"
                        step={0.01}
                        min={0.6}
                        max={0.96}
                        disabled={isRunning}
                        value={cfg.shieldMaxBuyPrice ?? 0.9}
                        onChange={(e) =>
                          updateDraft({
                            shieldMaxBuyPrice: Number(e.target.value),
                          })
                        }
                      />
                    </div>
                  </div>
                </div>
              )}

              {(cfg.signalEngine ?? "v24") === "volrev-trng" && (() => {
                const vErr = volRevBandError();
                const tErr = trngBandError();
                const showTrngBand = (cfg.volRevPreset ?? "volrev-pro") !== "volrev-pure";
                return (
                  <div className="v3-engine-subpanel">
                    <div className="v3-radio-grid">
                      {(
                        [
                          [
                            "volrev-pro",
                            "volrev-pro（推荐默认 · 三区）",
                            "单根≥15bp/1.5σ 或 15m/同向累计≥25bp 且末1m回吐≤-1.5bp→反转；冲刺灰区观望；小波动→45–55¢ 天气",
                          ],
                          [
                            "volrev-pure",
                            "volrev-pure（严选纯正 EV）",
                            "单根≥18bp/1.6σ 或累计≥28bp 且末1m回吐≤-1.8bp→纯反转（关闭天气分支，真实盘口盲测 +4.43%）",
                          ],
                          [
                            "volrev-allweather",
                            "volrev-allweather（全天候双轨）",
                            "满足大波动衰竭走反转，其余全部走 45–55¢ 均衡天津天气",
                          ],
                        ] as const
                      ).map(([pid, title, desc]) => {
                        const pidInput = `v3-volrev-preset-${pid}`;
                        const selected =
                          (cfg.volRevPreset ?? "volrev-pro") === pid;
                        return (
                          <label
                            key={pid}
                            htmlFor={pidInput}
                            className={`v3-radio-card ${selected ? "selected" : ""}`}
                          >
                            <input
                              id={pidInput}
                              type="radio"
                              name="volRevPreset"
                              value={pid}
                              disabled={isRunning}
                              checked={selected}
                              onChange={() =>
                                selectVolRevPreset(pid as VolRevPreset)
                              }
                              onClick={() => {
                                if (selected) {
                                  selectVolRevPreset(pid as VolRevPreset);
                                }
                              }}
                            />
                            <span>
                              <b>{title}</b>
                              <small>{desc}</small>
                            </span>
                          </label>
                        );
                      })}
                    </div>

                    <div className="v3-form-grid">
                      <div className="v3-field">
                        <label htmlFor="v3-volrev-min-buy">
                          反转最低买价 (0.05–0.80，默认 0.45)
                        </label>
                        <input
                          ref={volRevMinRef}
                          id="v3-volrev-min-buy"
                          name="volRevMinBuyPrice"
                          type="number"
                          inputMode="decimal"
                          step={0.01}
                          min={0.05}
                          max={0.8}
                          disabled={isRunning}
                          className={vErr ? "v3-input-invalid" : undefined}
                          aria-invalid={vErr ? "true" : "false"}
                          aria-describedby={
                            vErr
                              ? "v3-volrev-band-hint v3-volrev-band-err"
                              : "v3-volrev-band-hint"
                          }
                          value={cfg.volRevMinBuyPrice ?? 0.45}
                          onChange={(e) =>
                            updateDraft({
                              volRevMinBuyPrice: Number(e.target.value),
                            })
                          }
                          onBlur={() =>
                            setTouchedBands((prev) => ({
                              ...prev,
                              volRev: true,
                            }))
                          }
                        />
                      </div>
                      <div className="v3-field">
                        <label htmlFor="v3-volrev-max-buy">
                          反转最高买价 (0.50–0.90，默认 0.70)
                        </label>
                        <input
                          id="v3-volrev-max-buy"
                          name="volRevMaxBuyPrice"
                          type="number"
                          inputMode="decimal"
                          step={0.01}
                          min={0.5}
                          max={0.9}
                          disabled={isRunning}
                          className={vErr ? "v3-input-invalid" : undefined}
                          aria-invalid={vErr ? "true" : "false"}
                          aria-describedby={
                            vErr
                              ? "v3-volrev-band-hint v3-volrev-band-err"
                              : "v3-volrev-band-hint"
                          }
                          value={cfg.volRevMaxBuyPrice ?? 0.7}
                          onChange={(e) =>
                            updateDraft({
                              volRevMaxBuyPrice: Number(e.target.value),
                            })
                          }
                          onBlur={() =>
                            setTouchedBands((prev) => ({
                              ...prev,
                              volRev: true,
                            }))
                          }
                        />
                      </div>
                      {showTrngBand && (
                        <>
                          <div className="v3-field">
                            <label htmlFor="v3-volrev-trng-min">
                              天气回退最低买价 (默认 0.45)
                            </label>
                            <input
                              ref={trngMinRef}
                              id="v3-volrev-trng-min"
                              name="trngMinBuyPrice"
                              type="number"
                              inputMode="decimal"
                              step={0.01}
                              min={0.05}
                              max={0.8}
                              disabled={isRunning}
                              className={tErr ? "v3-input-invalid" : undefined}
                              aria-invalid={tErr ? "true" : "false"}
                              aria-describedby={
                                tErr
                                  ? "v3-volrev-trng-hint v3-volrev-trng-err"
                                  : "v3-volrev-trng-hint"
                              }
                              value={cfg.trngMinBuyPrice ?? 0.45}
                              onChange={(e) =>
                                updateDraft({
                                  trngMinBuyPrice: Number(e.target.value),
                                })
                              }
                              onBlur={() =>
                                setTouchedBands((prev) => ({
                                  ...prev,
                                  trng: true,
                                }))
                              }
                            />
                          </div>
                          <div className="v3-field">
                            <label htmlFor="v3-volrev-trng-max">
                              天气回退最高买价 (默认 0.55)
                            </label>
                            <input
                              id="v3-volrev-trng-max"
                              name="trngMaxBuyPrice"
                              type="number"
                              inputMode="decimal"
                              step={0.01}
                              min={0.5}
                              max={0.85}
                              disabled={isRunning}
                              className={tErr ? "v3-input-invalid" : undefined}
                              aria-invalid={tErr ? "true" : "false"}
                              aria-describedby={
                                tErr
                                  ? "v3-volrev-trng-hint v3-volrev-trng-err"
                                  : "v3-volrev-trng-hint"
                              }
                              value={cfg.trngMaxBuyPrice ?? 0.55}
                              onChange={(e) =>
                                updateDraft({
                                  trngMaxBuyPrice: Number(e.target.value),
                                })
                              }
                              onBlur={() =>
                                setTouchedBands((prev) => ({
                                  ...prev,
                                  trng: true,
                                }))
                              }
                            />
                          </div>
                        </>
                      )}
                    </div>

                    <span id="v3-volrev-band-hint" className="v3-field-hint">
                      反转买价带默认 45–70¢（剔除 &lt;45¢ 逆势接飞刀毒单与 &gt;70¢ 高溢价单）；建议配合 t=-2s（fast-hybrid / fast-fak）执行以锁定末 1m 回吐。
                    </span>
                    {vErr && (
                      <div id="v3-volrev-band-err" className="v3-tier-error">
                        <span role="img" aria-label="错误">
                          ⚠
                        </span>{" "}
                        {vErr}
                      </div>
                    )}
                    {showTrngBand && (
                      <>
                        <span
                          id="v3-volrev-trng-hint"
                          className="v3-field-hint"
                        >
                          小波动回退天津天气默认采用 45–55¢ 均衡防逆向偏差带（过滤 &lt;45¢ 逆势低价毒单，实测减亏近 38%）。
                        </span>
                        {tErr && (
                          <div
                            id="v3-volrev-trng-err"
                            className="v3-tier-error"
                          >
                            <span role="img" aria-label="错误">
                              ⚠
                            </span>{" "}
                            {tErr}
                          </div>
                        )}
                        <div className="v3-badges">
                          <span className="v3-badge ok">
                            天津今日预报最高温：
                            {snap.trngStatus?.tianjinForecastMaxTempC != null
                              ? `${snap.trngStatus.tianjinForecastMaxTempC}°C`
                              : "抓取中"}
                            （{snap.trngStatus?.weatherSource ?? "pending"}）
                          </span>
                          <span className="v3-badge">
                            活跃熵源 {snap.trngStatus?.activeSourceCount ?? 0}/7
                          </span>
                          <button
                            type="button"
                            className="v3-btn v3-btn-sm"
                            disabled={trngPreviewBusy}
                            onClick={() => void handleTrngPreview()}
                          >
                            {trngPreviewBusy ? "试算中…" : "试算天气分支"}
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                );
              })()}

              {(cfg.signalEngine ?? "v24") === "booklead-20s" && (() => {
                const blErr = bookLeadBandError();
                const blPreset: BookLeadPreset =
                  cfg.bookLeadPreset ?? "booklead-balanced";
                return (
                  <div className="v3-engine-subpanel">
                    <fieldset className="v3-tier-fieldset">
                      <legend>
                        BookLead20s 优势开局预设（仅开放盲测正 EV 优势方，严禁已证伪的高危劣势方）
                      </legend>
                      <div className="v3-radio-grid">
                        {(
                          [
                            [
                              "booklead-balanced",
                              "booklead-balanced（★推荐默认 · 现货共振）",
                              "t∈[-10s,-1s] · 2s整秒防抖 · ≥58v42 · 现货60s-TWAP同向≥3bp · 盲测 55.8/d · 胜率 65.5% · +4.64% · maxR=5",
                            ],
                            [
                              "booklead-pure",
                              "booklead-pure（零现货纯盘口 · 4/4周全绿）",
                              "t∈[-15s,-1s] · 3s整秒防抖 · ≥58v42 · 0现货依赖断WS照跑 · 盲测 85.5/d · 胜率 63.3% · +2.93% · maxR=7",
                            ],
                            [
                              "booklead-pure-20s",
                              "booklead-pure-20s（完整前20s纯盘口）",
                              "t∈[-20s,-1s] · 2s整秒防抖 · ≥58v42 · 0现货依赖高活跃 · 盲测 100.7/d · 胜率 62.3% · +1.87% · maxR=6",
                            ],
                          ] as const
                        ).map(([pid, title, desc]) => {
                          const pidInput = `v3-bl-preset-${pid}`;
                          const selected = blPreset === pid;
                          return (
                            <label
                              key={pid}
                              htmlFor={pidInput}
                              className={`v3-radio-card ${selected ? "selected" : ""}`}
                            >
                              <input
                                id={pidInput}
                                type="radio"
                                name="bookLeadPreset"
                                value={pid}
                                disabled={isRunning}
                                checked={selected}
                                onChange={() =>
                                  selectBookLeadPreset(pid as BookLeadPreset)
                                }
                                onClick={() => {
                                  if (selected) {
                                    selectBookLeadPreset(pid as BookLeadPreset);
                                  }
                                }}
                              />
                              <span>
                                <b>{title}</b>
                                <small>{desc}</small>
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    </fieldset>

                    <div className="v3-form-grid">
                      <div className="v3-field">
                        <label htmlFor="v3-bl-min-diff">
                          最小卖价差 Δ (0.04–0.40，默认 0.16)
                        </label>
                        <input
                          id="v3-bl-min-diff"
                          name="bookLeadMinDiff"
                          type="number"
                          inputMode="decimal"
                          step={0.01}
                          min={0.04}
                          max={0.4}
                          disabled={isRunning}
                          className={blErr ? "v3-input-invalid" : undefined}
                          aria-invalid={blErr ? "true" : "false"}
                          aria-describedby={
                            blErr
                              ? "v3-bl-band-hint v3-bl-band-err"
                              : "v3-bl-band-hint"
                          }
                          value={cfg.bookLeadMinDiff ?? 0.16}
                          onChange={(e) =>
                            updateDraft({
                              bookLeadMinDiff: Number(e.target.value),
                            })
                          }
                          onBlur={() =>
                            setTouchedBands((prev) => ({
                              ...prev,
                              bookLead: true,
                            }))
                          }
                        />
                      </div>
                      <div className="v3-field">
                        <label htmlFor="v3-bl-min-buy">
                          优势最低买价 (0.50–0.85，默认 0.58)
                        </label>
                        <input
                          ref={bookLeadMinRef}
                          id="v3-bl-min-buy"
                          name="bookLeadMinBuyPrice"
                          type="number"
                          inputMode="decimal"
                          step={0.01}
                          min={0.5}
                          max={0.85}
                          disabled={isRunning}
                          className={blErr ? "v3-input-invalid" : undefined}
                          aria-invalid={blErr ? "true" : "false"}
                          aria-describedby={
                            blErr
                              ? "v3-bl-band-hint v3-bl-band-err"
                              : "v3-bl-band-hint"
                          }
                          value={cfg.bookLeadMinBuyPrice ?? 0.58}
                          onChange={(e) =>
                            updateDraft({
                              bookLeadMinBuyPrice: Number(e.target.value),
                            })
                          }
                          onBlur={() =>
                            setTouchedBands((prev) => ({
                              ...prev,
                              bookLead: true,
                            }))
                          }
                        />
                      </div>
                      <div className="v3-field">
                        <label htmlFor="v3-bl-max-buy">
                          优势最高买价 (0.54–0.90，默认 0.68)
                        </label>
                        <input
                          id="v3-bl-max-buy"
                          name="bookLeadMaxBuyPrice"
                          type="number"
                          inputMode="decimal"
                          step={0.01}
                          min={0.54}
                          max={0.9}
                          disabled={isRunning}
                          className={blErr ? "v3-input-invalid" : undefined}
                          aria-invalid={blErr ? "true" : "false"}
                          aria-describedby={
                            blErr
                              ? "v3-bl-band-hint v3-bl-band-err"
                              : "v3-bl-band-hint"
                          }
                          value={cfg.bookLeadMaxBuyPrice ?? 0.68}
                          onChange={(e) =>
                            updateDraft({
                              bookLeadMaxBuyPrice: Number(e.target.value),
                            })
                          }
                          onBlur={() =>
                            setTouchedBands((prev) => ({
                              ...prev,
                              bookLead: true,
                            }))
                          }
                        />
                      </div>
                      <div className="v3-field">
                        <label htmlFor="v3-bl-max-ov">
                          健康点差上限 up+down (1.00–1.10，默认 1.03)
                        </label>
                        <input
                          id="v3-bl-max-ov"
                          name="bookLeadMaxOverround"
                          type="number"
                          inputMode="decimal"
                          step={0.01}
                          min={1.0}
                          max={1.1}
                          disabled={isRunning}
                          className={blErr ? "v3-input-invalid" : undefined}
                          aria-invalid={blErr ? "true" : "false"}
                          aria-describedby={
                            blErr
                              ? "v3-bl-band-hint v3-bl-band-err"
                              : "v3-bl-band-hint"
                          }
                          value={cfg.bookLeadMaxOverround ?? 1.03}
                          onChange={(e) =>
                            updateDraft({
                              bookLeadMaxOverround: Number(e.target.value),
                            })
                          }
                          onBlur={() =>
                            setTouchedBands((prev) => ({
                              ...prev,
                              bookLead: true,
                            }))
                          }
                        />
                      </div>
                    </div>

                    <span id="v3-bl-band-hint" className="v3-field-hint">
                      触发窗口按所选预设自动生效（10s / 15s / 20s），整秒去重防抖防止单秒高频刷新误计数；纯 FOK/FAK 直吃，实盘建议配等额小单或温和 1.6× 缓坡八档。
                    </span>
                    {blErr && (
                      <div id="v3-bl-band-err" className="v3-tier-error">
                        <span role="img" aria-label="错误">
                          ⚠
                        </span>{" "}
                        {blErr}
                      </div>
                    )}
                  </div>
                );
              })()}

              {(cfg.signalEngine ?? "v24") === "tianjin-trng" && (() => {
                const tErr = trngBandError();
                const blErr = bookLeadBandError();
                const boostMode: TrngBoostMode =
                  cfg.trngBoostMode ?? "balanced-boost";
                const boostRule =
                  TRNG_BOOST_PRESETS[boostMode] ??
                  TRNG_BOOST_PRESETS["balanced-boost"];
                const fusionKind = boostRule.bookLeadFusion;
                const showBoostCap = boostRule.usesBoostMaxBuyPrice;
                const showMinBuy =
                  boostMode !== "pure-shield" && fusionKind !== "coincide";
                const showClassicMax =
                  !showBoostCap && fusionKind !== "coincide";
                const showBookLeadParams = fusionKind !== null;
                const showShieldCap = boostRule.shield60Prior < 99;
                return (
                <div className="v3-engine-subpanel">
                  <fieldset className="v3-tier-fieldset">
                    <legend>
                      ★ 优势开局融合模式（3 档盲测正 EV 胜出 · 严禁平盘互补与 Maker）
                    </legend>
                    <div className="v3-radio-grid">
                      {(
                        [
                          [
                            "booklead-k1",
                            "booklead-k1（★融合推荐 · 0错天气→≥1错61¢优势回本）",
                            "第1档走 early45 原味天气，错1单即切 61¢(65.5%胜率) 优势开局回本 · 88.9/d · 等额+1.08% · 温和1.6× 0爆档",
                          ],
                          [
                            "booklead-3tier",
                            "booklead-3tier（三阶零爆档神盾 · 4错+60s兜底）",
                            "0错天气 → 1–3错 61¢ 优势回本 → 仅极端≥4错切 +60s 护盾 · 83.7/d · maxR=5 · 年爆骤降至 0.22 次/年",
                          ],
                          [
                            "booklead-coincide",
                            "booklead-coincide（优势开局 × 天气同向共振 · 抗滑点最硬）",
                            "先等优势开局达标再由天气抽签门控（默认 75% C3 / 可切 50% C2），反向跳过不吃毒单 · +4.73% (+1¢仍+2.84%)",
                          ],
                        ] as const
                      ).map(([mid, title, desc]) => {
                        const midInput = `v3-trng-boost-${mid}`;
                        const selected = boostMode === mid;
                        return (
                          <label
                            key={mid}
                            htmlFor={midInput}
                            className={`v3-radio-card ${selected ? "selected" : ""}`}
                          >
                            <input
                              id={midInput}
                              type="radio"
                              name="trngBoostMode"
                              value={mid}
                              disabled={isRunning}
                              checked={selected}
                              onChange={() =>
                                selectTrngBoostMode(mid as TrngBoostMode)
                              }
                              onClick={() => {
                                if (selected) {
                                  selectTrngBoostMode(mid as TrngBoostMode);
                                }
                              }}
                            />
                            <span>
                              <b>{title}</b>
                              <small>{desc}</small>
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </fieldset>

                  <fieldset className="v3-tier-fieldset">
                    <legend>
                      经典与护盾增效模式（5 档 · 纯 FOK/FAK 吃单，禁用已证伪的 Maker 挂单）
                    </legend>
                    <div className="v3-radio-grid">
                      {(
                        [
                          [
                            "balanced-boost",
                            "balanced-boost（均衡增效 · 兼容默认）",
                            "中倾 γ=2 + 42¢极毒顺势翻转 + 双阶护盾(2错盘前/3错+60s) · 盘口 135/d · 胜率 58.2% · 全年8档 0 击穿",
                          ],
                          [
                            "pure-shield",
                            "pure-shield（原味护盾 · 80%纯天气）",
                            "零倾斜原味天气 + 42¢极毒翻转 + 双阶护盾(2错盘前/3错+60s) · 盘口 132/d · 胜率 56.5% · 全年8档 0 击穿",
                          ],
                          [
                            "low-bleed",
                            "low-bleed（低抽水冲正 · maxR≤6）",
                            "强倾 γ=3 + 42¢极毒翻转 + 2错直切+60s强护盾 · 盘口 81/d · 胜率 61.0% · 全年 maxR≤6 / 8档 0 击穿",
                          ],
                          [
                            "early45",
                            "early45（提前45s纯天气 · +50%单量）",
                            "零方向干预，开局前 45 秒直接吃 45–55¢ 均衡盘口 Taker · 盘口 185/d · 无偏胜率 50.0%",
                          ],
                          [
                            "classic",
                            "classic（经典原版 · t=-2s均衡带）",
                            "沿用 v3.5.0 原版 t=-leadSec 45–55¢ 均衡防逆向偏差带 · 盘口 123/d · 断现货WS也可独立运行",
                          ],
                        ] as const
                      ).map(([mid, title, desc]) => {
                        const midInput = `v3-trng-boost-${mid}`;
                        const selected = boostMode === mid;
                        return (
                          <label
                            key={mid}
                            htmlFor={midInput}
                            className={`v3-radio-card ${selected ? "selected" : ""}`}
                          >
                            <input
                              id={midInput}
                              type="radio"
                              name="trngBoostMode"
                              value={mid}
                              disabled={isRunning}
                              checked={selected}
                              onChange={() =>
                                selectTrngBoostMode(mid as TrngBoostMode)
                              }
                              onClick={() => {
                                if (selected) {
                                  selectTrngBoostMode(mid as TrngBoostMode);
                                }
                              }}
                            />
                            <span>
                              <b>{title}</b>
                              <small>{desc}</small>
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </fieldset>

                  <div className="v3-badges">
                    <span className="v3-badge ok">
                      天津今日预报最高温：
                      {snap.trngStatus?.tianjinForecastMaxTempC != null
                        ? `${snap.trngStatus.tianjinForecastMaxTempC}°C`
                        : "抓取中"}
                      （{snap.trngStatus?.weatherSource ?? "pending"}）
                    </span>
                    <span className="v3-badge">
                      drand #{snap.trngStatus?.drandRound ?? "—"}
                    </span>
                    <span className="v3-badge">
                      BTC 块高 #{snap.trngStatus?.btcBlockHeight ?? "—"}
                    </span>
                    <span className="v3-badge">
                      活跃熵源 {snap.trngStatus?.activeSourceCount ?? 0}/7
                    </span>
                  </div>

                  <div
                    style={{
                      display: "flex",
                      flexWrap: "wrap",
                      alignItems: "flex-end",
                      gap: 12,
                    }}
                  >
                    {showMinBuy && (
                      <div className="v3-field" style={{ flex: "1 1 150px" }}>
                        <label htmlFor="v3-trng-min-buy">
                          {fusionKind
                            ? "第1档天气最低买价 (默认 0.45)"
                            : "最低买价 (0.05–0.80，默认 0.45)"}
                        </label>
                        <input
                          ref={trngMinRef}
                          id="v3-trng-min-buy"
                          name="trngMinBuyPrice"
                          type="number"
                          inputMode="decimal"
                          step={0.01}
                          min={0.05}
                          max={0.8}
                          disabled={isRunning}
                          className={tErr ? "v3-input-invalid" : undefined}
                          aria-invalid={tErr ? "true" : "false"}
                          aria-describedby={
                            tErr
                              ? "v3-trng-band-hint v3-trng-band-err"
                              : "v3-trng-band-hint"
                          }
                          value={cfg.trngMinBuyPrice ?? 0.45}
                          onChange={(e) =>
                            updateDraft({
                              trngMinBuyPrice: Number(e.target.value),
                            })
                          }
                          onBlur={() =>
                            setTouchedBands((prev) => ({ ...prev, trng: true }))
                          }
                        />
                      </div>
                    )}
                    {showBoostCap ? (
                      <div className="v3-field" style={{ flex: "1 1 160px" }}>
                        <label htmlFor="v3-trng-boost-max-buy">
                          增效最高买价 (0.55–0.85，默认 0.72)
                        </label>
                        <input
                          ref={showMinBuy ? undefined : trngMinRef}
                          id="v3-trng-boost-max-buy"
                          name="trngBoostMaxBuyPrice"
                          type="number"
                          inputMode="decimal"
                          step={0.01}
                          min={0.55}
                          max={0.85}
                          disabled={isRunning}
                          className={tErr ? "v3-input-invalid" : undefined}
                          aria-invalid={tErr ? "true" : "false"}
                          aria-describedby={
                            tErr
                              ? "v3-trng-band-hint v3-trng-band-err"
                              : "v3-trng-band-hint"
                          }
                          value={cfg.trngBoostMaxBuyPrice ?? 0.72}
                          onChange={(e) =>
                            updateDraft({
                              trngBoostMaxBuyPrice: Number(e.target.value),
                            })
                          }
                          onBlur={() =>
                            setTouchedBands((prev) => ({ ...prev, trng: true }))
                          }
                        />
                      </div>
                    ) : showClassicMax ? (
                      <div className="v3-field" style={{ flex: "1 1 160px" }}>
                        <label htmlFor="v3-trng-max-buy">
                          {fusionKind
                            ? "第1档天气最高买价 (默认 0.55)"
                            : "真随机最高买价 (0.50–0.85，默认 0.55)"}
                        </label>
                        <input
                          id="v3-trng-max-buy"
                          name="trngMaxBuyPrice"
                          type="number"
                          inputMode="decimal"
                          step={0.01}
                          min={0.5}
                          max={0.85}
                          disabled={isRunning}
                          className={tErr ? "v3-input-invalid" : undefined}
                          aria-invalid={tErr ? "true" : "false"}
                          aria-describedby={
                            tErr
                              ? "v3-trng-band-hint v3-trng-band-err"
                              : "v3-trng-band-hint"
                          }
                          value={cfg.trngMaxBuyPrice ?? 0.55}
                          onChange={(e) =>
                            updateDraft({
                              trngMaxBuyPrice: Number(e.target.value),
                            })
                          }
                          onBlur={() =>
                            setTouchedBands((prev) => ({ ...prev, trng: true }))
                          }
                        />
                      </div>
                    ) : null}
                    {showBookLeadParams && (
                      <>
                        <div className="v3-field" style={{ flex: "1 1 150px" }}>
                          <label htmlFor="v3-trng-bl-min">
                            优势腿最低买价 (默认 0.58)
                          </label>
                          <input
                            ref={bookLeadMinRef}
                            id="v3-trng-bl-min"
                            name="bookLeadMinBuyPrice"
                            type="number"
                            inputMode="decimal"
                            step={0.01}
                            min={0.5}
                            max={0.85}
                            disabled={isRunning}
                            className={blErr ? "v3-input-invalid" : undefined}
                            aria-invalid={blErr ? "true" : "false"}
                            aria-describedby={
                              blErr
                                ? "v3-trng-band-hint v3-trng-bl-err"
                                : "v3-trng-band-hint"
                            }
                            value={cfg.bookLeadMinBuyPrice ?? 0.58}
                            onChange={(e) =>
                              updateDraft({
                                bookLeadMinBuyPrice: Number(e.target.value),
                              })
                            }
                            onBlur={() =>
                              setTouchedBands((prev) => ({
                                ...prev,
                                bookLead: true,
                              }))
                            }
                          />
                        </div>
                        <div className="v3-field" style={{ flex: "1 1 150px" }}>
                          <label htmlFor="v3-trng-bl-max">
                            优势腿最高买价 (默认 0.68)
                          </label>
                          <input
                            id="v3-trng-bl-max"
                            name="bookLeadMaxBuyPrice"
                            type="number"
                            inputMode="decimal"
                            step={0.01}
                            min={0.54}
                            max={0.9}
                            disabled={isRunning}
                            className={blErr ? "v3-input-invalid" : undefined}
                            aria-invalid={blErr ? "true" : "false"}
                            aria-describedby={
                              blErr
                                ? "v3-trng-band-hint v3-trng-bl-err"
                                : "v3-trng-band-hint"
                            }
                            value={cfg.bookLeadMaxBuyPrice ?? 0.68}
                            onChange={(e) =>
                              updateDraft({
                                bookLeadMaxBuyPrice: Number(e.target.value),
                              })
                            }
                            onBlur={() =>
                              setTouchedBands((prev) => ({
                                ...prev,
                                bookLead: true,
                              }))
                            }
                          />
                        </div>
                      </>
                    )}
                    {fusionKind === "coincide" && (
                      <div className="v3-field" style={{ flex: "1 1 190px" }}>
                        <label htmlFor="v3-trng-coincide-tilt">
                          同向共振概率 θ (0.50–0.90，默认 0.75)
                        </label>
                        <div style={{ display: "flex", gap: 6 }}>
                          <input
                            id="v3-trng-coincide-tilt"
                            name="trngCoincideTilt"
                            type="number"
                            inputMode="decimal"
                            step={0.05}
                            min={0.5}
                            max={0.9}
                            disabled={isRunning}
                            style={{ flex: 1 }}
                            value={cfg.trngCoincideTilt ?? 0.75}
                            onChange={(e) =>
                              updateDraft({
                                trngCoincideTilt: Number(e.target.value),
                              })
                            }
                          />
                          <button
                            type="button"
                            className="v3-btn v3-btn-sm"
                            disabled={isRunning}
                            onClick={() => updateDraft({ trngCoincideTilt: 0.75 })}
                          >
                            75% C3
                          </button>
                          <button
                            type="button"
                            className="v3-btn v3-btn-sm"
                            disabled={isRunning}
                            onClick={() => updateDraft({ trngCoincideTilt: 0.5 })}
                          >
                            50% C2
                          </button>
                        </div>
                      </div>
                    )}
                    {showShieldCap && (
                      <div className="v3-field" style={{ flex: "1 1 160px" }}>
                        <label htmlFor="v3-trng-shield-max-buy">
                          +60s 护盾最高买价 (0.60–0.96，默认 0.90)
                        </label>
                        <input
                          id="v3-trng-shield-max-buy"
                          name="shieldMaxBuyPrice"
                          type="number"
                          inputMode="decimal"
                          step={0.01}
                          min={0.6}
                          max={0.96}
                          disabled={isRunning}
                          value={cfg.shieldMaxBuyPrice ?? 0.9}
                          onChange={(e) =>
                            updateDraft({
                              shieldMaxBuyPrice: Number(e.target.value),
                            })
                          }
                        />
                      </div>
                    )}
                    <button
                      type="button"
                      className="v3-btn"
                      disabled={trngPreviewBusy}
                      onClick={() => void handleTrngPreview()}
                    >
                      {trngPreviewBusy ? "试算中…" : "试算真随机预览（不下单）"}
                    </button>
                  </div>

                  <span id="v3-trng-band-hint" className="v3-field-hint">
                    {fusionKind === "k1"
                      ? "★ B1 优势开局回本融合：第 1 档(0 错)在 t∈[-45s,-1s] 走 45–55¢ 原味天气；错 1 单后第 2–8 档自动切换 58–68¢(均价~61¢) booklead-balanced 正 EV 优势开局回本（需现货同向≥3bp，断行情自动跳过不盲下）。"
                      : fusionKind === "3tier"
                        ? "★ B3 三阶神盾：0 错走提前 45s 天气 → 1–3 错切 58–68¢ 优势开局回本 → 仅极端 ≥4 错切 t+60s 确认护盾兜底（365 天年爆骤降至 0.22 次/年）。"
                        : fusionKind === "coincide"
                          ? "★ C3/C2 同向共振门控：先等 t∈[-10s,-1s] booklead-balanced 优势开局达标，再用本轮锁向天气抽签门控（75% 软倾 C3 或 50% 原味 C2）；反向直接跳过绝不吃劣势毒单。"
                          : boostMode === "early45"
                            ? "提前 45 秒窗口（t∈[-45s,-1s]）自动启用：盘口 95% 落入 45–55¢ 均衡带，纯 FOK/FAK 直吃（严禁已被毒流证伪的 PostOnly Maker）。"
                            : boostMode === "classic"
                              ? "经典原版 t=-leadSec 45¢–55¢ 均衡防逆向偏差带：过滤 <45¢ 逆势廉价毒单与 >55¢ 溢价单，断现货 WS 亦可独立运行。"
                              : `增效护盾模式：抽中侧 <42¢ 自动反手顺势（独立正 ROI），连错达到 ${boostRule.shield60Prior} 错自动切入 t+60s 确认护盾（0 阻塞 REST，2026 全年 8 档 0 击穿）；全模式禁止 Maker。`}
                  </span>
                  {tErr && (
                    <div id="v3-trng-band-err" className="v3-tier-error">
                      <span role="img" aria-label="错误">
                        ⚠
                      </span>{" "}
                      {tErr}
                    </div>
                  )}
                  {blErr && showBookLeadParams && (
                    <div id="v3-trng-bl-err" className="v3-tier-error">
                      <span role="img" aria-label="错误">
                        ⚠
                      </span>{" "}
                      {blErr}
                    </div>
                  )}

                  {trngPreview && (
                    <div role="status" aria-live="polite" className="v3-trng-preview">
                      <b>
                        试算结果：<Side value={trngPreview.side} />
                      </b>
                      {" · "}
                      <span className="mono">{trngPreview.bjtMinute} BJT</span>
                      {" · "}天津最高温{" "}
                      <b className="mono">
                        {trngPreview.tianjinForecastMaxTempC ?? "—"}°C
                      </b>
                      {" · "}
                      <span className="mono">
                        u={trngPreview.uniform.toFixed(6)} · SHA-512 #
                        {trngPreview.audit.digestHex.slice(0, 12)} (
                        {trngPreview.verified ? "验真 ✓" : "异常"})
                      </span>
                    </div>
                  )}
                </div>
                );
              })()}
              <p className="v3-field-hint" style={{ margin: 0 }}>
                提示：点击任意策略/模式预设（含再次点击当前预设）将同步恢复该预设对应的推荐参数，不影响八档本金与全局风控上限。
              </p>
            </fieldset>

            <fieldset className="v3-tier-fieldset">
              <legend>
                盘前执行与路由预设（点击恢复对应提前秒数、买价上限与 FOK/Maker 默认，不影响八档本金与风控）
              </legend>
              <div className="v3-preset-bar">
                {(
                  [
                    [
                      "fast-hybrid",
                      "Route-3b 极速混合（默认）",
                      "t=-2s · ≤70¢ FOK + 70–76¢ PostOnly(2bp SpotCancel)",
                    ],
                    [
                      "early20s",
                      "Early20s 提前20秒早鸟",
                      "t∈[-20s,-1s] 1Hz扫描 · 时间衰减门槛 + -5pp未锁折价",
                    ],
                    [
                      "fast-fak",
                      "Fast-FAK 极速直吃",
                      "t=-3s..-1s · 免排队等待 · ≤76¢ 直接 FAK/FOK 成交优先",
                    ],
                  ] as const
                ).map(([id, title, desc]) => (
                  <button
                    key={id}
                    type="button"
                    disabled={isRunning}
                    aria-pressed={cfg.preset === id}
                    className={`v3-preset ${cfg.preset === id ? "selected" : ""}`}
                    onClick={() => selectPreset(id)}
                  >
                    <b>{title}</b>
                    <small>{desc}</small>
                  </button>
                ))}
              </div>
            </fieldset>

            <fieldset className="v3-tier-fieldset">
              <legend>
                连续轮次结算判定（防漏单 · 仅本地推进档位，真实盈亏始终以官方 Chainlink 为准）
              </legend>
              <div className="v3-radio-grid">
                {(
                  [
                    [
                      "local_guarded",
                      "本地 60s-TWAP 置信边界秒判（默认）",
                      "明朗轮盘前即刻判胜负推进档位防漏单，仅平盘贴线轮等官方；官方回写自动纠偏",
                    ],
                    [
                      "local_always",
                      "本地 60s-TWAP 100% 立即秒判",
                      "彻底 0 漏单：每轮盘前直接按本地 60s-TWAP 推进档位，平盘极少数偏差由官方事后纠偏",
                    ],
                    [
                      "official_only",
                      "严格等待官方 Chainlink 结算",
                      "保守模式：每笔成交必须等待官方 Gamma 结果确认后才推进档位与下下一轮",
                    ],
                  ] as const
                ).map(([mid, title, desc]) => {
                  const midInput = `v3-prov-mode-${mid}`;
                  const selected =
                    (cfg.provisionalSettlementMode ?? "local_guarded") === mid;
                  return (
                    <label
                      key={mid}
                      htmlFor={midInput}
                      className={`v3-radio-card ${selected ? "selected" : ""}`}
                    >
                      <input
                        id={midInput}
                        type="radio"
                        name="provisionalSettlementMode"
                        value={mid}
                        disabled={isRunning}
                        checked={selected}
                        onChange={() =>
                          selectProvisionalMode(
                            mid as ProvisionalSettlementMode,
                          )
                        }
                        onClick={() => {
                          if (selected) {
                            selectProvisionalMode(
                              mid as ProvisionalSettlementMode,
                            );
                          }
                        }}
                      />
                      <span>
                        <b>{title}</b>
                        <small>{desc}</small>
                      </span>
                    </label>
                  );
                })}
              </div>

              {(cfg.provisionalSettlementMode ?? "local_guarded") ===
                "local_guarded" && (
                <div className="v3-engine-subpanel">
                  <div className="v3-form-grid">
                    <div className="v3-field">
                      <label htmlFor="v3-prov-guard-bp">
                        置信边界基础阈值 (0.5–50.0 bp，默认 4.0)
                      </label>
                      <span
                        id="v3-prov-guard-hint"
                        className="v3-field-hint"
                      >
                        实际门槛 = 基础阈值 + 2.5×剩余秒波动；8,398 场盲测 4.0bp 误判率 0.00%
                      </span>
                      <input
                        id="v3-prov-guard-bp"
                        name="provisionalGuardBp"
                        type="number"
                        inputMode="decimal"
                        step={0.5}
                        min={0.5}
                        max={50}
                        disabled={isRunning}
                        aria-describedby="v3-prov-guard-hint"
                        value={cfg.provisionalGuardBp ?? 4.0}
                        onChange={(e) =>
                          updateDraft({
                            provisionalGuardBp: Number(e.target.value),
                          })
                        }
                      />
                    </div>
                  </div>
                </div>
              )}

              {(cfg.provisionalSettlementMode ?? "local_guarded") !==
                "official_only" && (
                <div role="note" className="v3-field-hint">
                  提示：连续两轮下单时上一轮链上资金尚未赎回，请确保「最大未结算敞口上限」与钱包可用余额至少覆盖相邻两档本金之和。
                </div>
              )}
            </fieldset>

            <fieldset className="v3-tier-fieldset">
              <legend>八档本金设置（错一笔进下一档 · 命中回第 1 档 · 默认等额）</legend>

              <div className="v3-tier-head">
                <span style={{ fontSize: 12, color: "var(--sub)" }}>
                  八档合计：<b className="mono">{fmtUsd(tierTotalUsd)}</b> ·
                  状态：{ladder.reason}
                </span>
                <button
                  type="button"
                  className="v3-btn v3-btn-sm"
                  disabled={isRunning}
                  onClick={applyFlatTiers}
                >
                  全部设为第 1 档等额
                </button>
              </div>

              <div className="v3-step-selector">
                <div className="v3-field" style={{ flex: "1 1 220px" }}>
                  <label htmlFor="v3-target-step">
                    当前生效档位（暂停/待命可自由切至第 1–8 档）
                  </label>
                  <span id="v3-target-step-hint" className="v3-field-hint">
                    手动切换后将作为下一笔下单档位，旧未结算单仍独立按官方对账且不会冲刷当前档位
                  </span>
                  <select
                    id="v3-target-step"
                    name="targetLadderStep"
                    disabled={isRunning}
                    aria-describedby="v3-target-step-hint"
                    value={selectedStep}
                    onChange={(e) =>
                      selectTargetStep(Number(e.target.value) as LadderStep)
                    }
                  >
                    {Array.from({ length: 8 }, (_, idx) => {
                      const s = (idx + 1) as LadderStep;
                      const amt = cfg.stakesUsd[idx];
                      const amtStr = Number.isFinite(amt)
                        ? `$${num(amt, 2)}`
                        : "待填写";
                      const tag =
                        s === ladder.currentStep
                          ? ladder.status === "locked"
                            ? "（当前已锁定）"
                            : "（当前生效）"
                          : "";
                      return (
                        <option key={s} value={s}>
                          第 {s} 档 · {amtStr} {tag}
                        </option>
                      );
                    })}
                  </select>
                </div>
                {stepDirty && (
                  <span className="v3-badge warn">
                    保存后生效：第 {selectedStep} 档 (
                    {Number.isFinite(cfg.stakesUsd[selectedStep - 1])
                      ? fmtUsd(cfg.stakesUsd[selectedStep - 1])
                      : "—"}
                    )
                  </span>
                )}
              </div>

              <div className="v3-tier-grid">
                {Array.from({ length: 8 }, (_, idx) => {
                  const stepNum = (idx + 1) as LadderStep;
                  const isActive = ladder.currentStep === stepNum;
                  const isPendingTarget = stepDirty && selectedStep === stepNum;
                  const fieldErr = tierError(idx);
                  const errId = `v3-tier-err-${stepNum}`;
                  const inputId = `v3-tier-${stepNum}`;
                  return (
                    <div
                      key={stepNum}
                      className={`v3-tier-cell ${isPendingTarget ? "pending-target" : isActive ? "current" : ""}`}
                      aria-current={isActive ? "step" : undefined}
                    >
                      <div className="v3-tier-label">
                        <label htmlFor={inputId}>第 {stepNum} 档 (USD)</label>
                        {isPendingTarget ? (
                          <span className="v3-tier-pill pending">将切至此档</span>
                        ) : isActive ? (
                          <span className="v3-tier-pill">当前</span>
                        ) : (
                          !isRunning && (
                            <button
                              type="button"
                              className="v3-tier-pick-btn"
                              disabled={busy}
                              onClick={() => selectTargetStep(stepNum)}
                            >
                              设第{stepNum}档
                            </button>
                          )
                        )}
                      </div>
                      <input
                        ref={(el) => {
                          tierInputRefs.current[idx] = el;
                        }}
                        id={inputId}
                        name={`tier${stepNum}`}
                        type="number"
                        inputMode="decimal"
                        min={1}
                        max={50000}
                        step={0.01}
                        required
                        disabled={isRunning}
                        className={fieldErr ? "v3-input-invalid" : undefined}
                        aria-invalid={fieldErr ? "true" : "false"}
                        aria-describedby={fieldErr ? errId : undefined}
                        value={effectiveTierInputs[idx] ?? ""}
                        onChange={(e) => updateTierValue(idx, e.target.value)}
                        onBlur={() =>
                          setTouchedTiers((prev) =>
                            prev.map((v, i) => (i === idx ? true : v)),
                          )
                        }
                      />
                      {fieldErr && (
                        <div id={errId} className="v3-tier-error">
                          <span role="img" aria-label="错误">
                            ⚠
                          </span>{" "}
                          {fieldErr}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="v3-switch-row">
                <input
                  id="v3-cycle-after-eight"
                  name="cycleAfterEight"
                  type="checkbox"
                  {...({ switch: "" } as Record<string, string>)}
                  disabled={isRunning}
                  checked={cfg.cycleAfterEight}
                  onChange={(e) =>
                    updateDraft({ cycleAfterEight: e.target.checked })
                  }
                />
                <label htmlFor="v3-cycle-after-eight">
                  第 8 档未命中后自动循环回第 1 档（默认关闭：第 8 档未命中将锁定并暂停新单）
                </label>
              </div>

              {escalating && (
                <div role="note" className="v3-risk-warning">
                  ⚠ 风险提示：你已设置递增档位。盲测中本策略曾出现 4–6
                  连错，递增金额会显著放大尾部回撤；若高档位超过盘前浅深度上限（
                  {fmtUsd(cfg.preOpenMaxNotionalUsd)}
                  ），将跳过本轮盘前下单（可按需调高上限）。请务必配合单日亏损硬止损与最大敞口上限使用。
                </div>
              )}
            </fieldset>

            <div className="v3-form-grid">
              <div className="v3-field">
                <label htmlFor="v3-lead-sec">提前下单窗口 (1–20s)</label>
                <input
                  id="v3-lead-sec"
                  name="leadSec"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={20}
                  disabled={isRunning}
                  value={cfg.leadSec}
                  onChange={(e) => updateDraft({ leadSec: Number(e.target.value) })}
                />
              </div>
              <div className="v3-field">
                <label htmlFor="v3-preopen-cap">盘前浅深度上限 (USD)</label>
                <input
                  id="v3-preopen-cap"
                  name="preOpenMaxNotionalUsd"
                  type="number"
                  inputMode="decimal"
                  min={5}
                  max={50000}
                  disabled={isRunning}
                  value={cfg.preOpenMaxNotionalUsd}
                  onChange={(e) =>
                    updateDraft({ preOpenMaxNotionalUsd: Number(e.target.value) })
                  }
                />
              </div>
              <div className="v3-field">
                <label htmlFor="v3-max-buy">最高买价上限 (0.50–0.85)</label>
                <input
                  id="v3-max-buy"
                  name="maxBuyPrice"
                  type="number"
                  inputMode="decimal"
                  step={0.01}
                  min={0.5}
                  max={0.85}
                  disabled={isRunning}
                  value={cfg.maxBuyPrice}
                  onChange={(e) =>
                    updateDraft({ maxBuyPrice: Number(e.target.value) })
                  }
                />
              </div>
              <div className="v3-field">
                <label htmlFor="v3-daily-spend">单日支出上限 (USD)</label>
                <input
                  id="v3-daily-spend"
                  name="dailySpendCapUsd"
                  type="number"
                  inputMode="decimal"
                  min={1}
                  max={50000}
                  disabled={isRunning}
                  value={cfg.dailySpendCapUsd}
                  onChange={(e) =>
                    updateDraft({ dailySpendCapUsd: Number(e.target.value) })
                  }
                />
              </div>
              <div className="v3-field">
                <label htmlFor="v3-max-exposure">最大未结算敞口上限 (USD)</label>
                <input
                  id="v3-max-exposure"
                  name="maxOpenExposureUsd"
                  type="number"
                  inputMode="decimal"
                  min={1}
                  max={50000}
                  disabled={isRunning}
                  value={cfg.maxOpenExposureUsd}
                  onChange={(e) =>
                    updateDraft({ maxOpenExposureUsd: Number(e.target.value) })
                  }
                />
              </div>
              <div className="v3-field">
                <label htmlFor="v3-daily-loss">单日亏损硬止损 (USD)</label>
                <input
                  id="v3-daily-loss"
                  name="dailyLossLimitUsd"
                  type="number"
                  inputMode="decimal"
                  min={5}
                  max={50000}
                  disabled={isRunning}
                  value={cfg.dailyLossLimitUsd}
                  onChange={(e) =>
                    updateDraft({ dailyLossLimitUsd: Number(e.target.value) })
                  }
                />
              </div>
              <div className="v3-field">
                <label htmlFor="v3-max-losses">连错熔断阈值 (0=仅靠第8档锁定)</label>
                <input
                  id="v3-max-losses"
                  name="maxConsecutiveLosses"
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={10}
                  disabled={isRunning}
                  value={cfg.maxConsecutiveLosses}
                  onChange={(e) =>
                    updateDraft({ maxConsecutiveLosses: Number(e.target.value) })
                  }
                />
              </div>
            </div>

            <details className="v3-advanced-details">
              <summary>高级执行、Maker 挂单与连错/时钟参数</summary>
              <div className="v3-advanced-body">
                <div className="v3-form-grid">
                  <div className="v3-field">
                    <label htmlFor="v3-fok-cap">FOK 直吃上限 (0.50–0.85)</label>
                    <input
                      id="v3-fok-cap"
                      name="fokCap"
                      type="number"
                      inputMode="decimal"
                      step={0.01}
                      min={0.5}
                      max={0.85}
                      disabled={isRunning}
                      value={cfg.fokCap}
                      onChange={(e) =>
                        updateDraft({ fokCap: Number(e.target.value) })
                      }
                    />
                  </div>
                  <div className="v3-field">
                    <label htmlFor="v3-fok-sweep">FOK 扫盘上限 (0.50–0.88)</label>
                    <input
                      id="v3-fok-sweep"
                      name="fokSweepCap"
                      type="number"
                      inputMode="decimal"
                      step={0.01}
                      min={0.5}
                      max={0.88}
                      disabled={isRunning}
                      value={cfg.fokSweepCap}
                      onChange={(e) =>
                        updateDraft({ fokSweepCap: Number(e.target.value) })
                      }
                    />
                  </div>
                  <div className="v3-field">
                    <label htmlFor="v3-maker-offset">Maker 挂单让价 (0.01–0.08)</label>
                    <input
                      id="v3-maker-offset"
                      name="makerOffset"
                      type="number"
                      inputMode="decimal"
                      step={0.01}
                      min={0.01}
                      max={0.08}
                      disabled={isRunning}
                      value={cfg.makerOffset}
                      onChange={(e) =>
                        updateDraft({ makerOffset: Number(e.target.value) })
                      }
                    />
                  </div>
                  <div className="v3-field">
                    <label htmlFor="v3-spot-cancel">反向撤单阈值 (0.5–20 bp)</label>
                    <input
                      id="v3-spot-cancel"
                      name="spotCancelBp"
                      type="number"
                      inputMode="decimal"
                      step={0.5}
                      min={0.5}
                      max={20}
                      disabled={isRunning}
                      value={cfg.spotCancelBp}
                      onChange={(e) =>
                        updateDraft({ spotCancelBp: Number(e.target.value) })
                      }
                    />
                  </div>
                  <div className="v3-field">
                    <label htmlFor="v3-maker-cancel-sec">开盘后主动撤单 (5–60s)</label>
                    <input
                      id="v3-maker-cancel-sec"
                      name="makerCancelAfterOpenSec"
                      type="number"
                      inputMode="numeric"
                      min={5}
                      max={60}
                      disabled={isRunning}
                      value={cfg.makerCancelAfterOpenSec}
                      onChange={(e) =>
                        updateDraft({
                          makerCancelAfterOpenSec: Number(e.target.value),
                        })
                      }
                    />
                  </div>
                  <div className="v3-field">
                    <label htmlFor="v3-streak-source">连错统计口径</label>
                    <select
                      id="v3-streak-source"
                      name="streakSource"
                      disabled={isRunning}
                      value={cfg.streakSource}
                      onChange={(e) =>
                        updateDraft({
                          streakSource: e.target.value as StreakSource,
                        })
                      }
                    >
                      <option value="exec">执行态回执（推荐）</option>
                      <option value="spot">现货模型信号</option>
                      <option value="dual">双锁（执行+现货）</option>
                    </select>
                  </div>
                  <div className="v3-field">
                    <label htmlFor="v3-decay-slots">空闲衰减轮数 (0–288)</label>
                    <input
                      id="v3-decay-slots"
                      name="execStreakDecaySlots"
                      type="number"
                      inputMode="numeric"
                      min={0}
                      max={288}
                      disabled={isRunning}
                      value={cfg.execStreakDecaySlots}
                      onChange={(e) =>
                        updateDraft({
                          execStreakDecaySlots: Number(e.target.value),
                        })
                      }
                    />
                  </div>
                  <div className="v3-field">
                    <label htmlFor="v3-book-age">最大盘口龄期 (300–8000ms)</label>
                    <input
                      id="v3-book-age"
                      name="maxBookAgeMs"
                      type="number"
                      inputMode="numeric"
                      step={100}
                      min={300}
                      max={8000}
                      disabled={isRunning}
                      value={cfg.maxBookAgeMs}
                      onChange={(e) =>
                        updateDraft({ maxBookAgeMs: Number(e.target.value) })
                      }
                    />
                  </div>
                  <div className="v3-field">
                    <label htmlFor="v3-clock-drift">最大时钟漂移 (30–500ms)</label>
                    <input
                      id="v3-clock-drift"
                      name="maxClockDriftMs"
                      type="number"
                      inputMode="numeric"
                      step={10}
                      min={30}
                      max={500}
                      disabled={isRunning}
                      value={cfg.maxClockDriftMs}
                      onChange={(e) =>
                        updateDraft({ maxClockDriftMs: Number(e.target.value) })
                      }
                    />
                  </div>
                </div>
                <div className="v3-switch-row">
                  <input
                    id="v3-enable-maker"
                    name="enableMaker"
                    type="checkbox"
                    {...({ switch: "" } as Record<string, string>)}
                    disabled={isRunning}
                    checked={cfg.enableMaker}
                    onChange={(e) =>
                      updateDraft({ enableMaker: e.target.checked })
                    }
                  />
                  <label htmlFor="v3-enable-maker">
                    启用盘前 PostOnly Maker 挂单通道（70–76¢ 且连错 &lt; 2 时生效）
                  </label>
                </div>
              </div>
            </details>
          </form>
        </section>

        <section className="v3-card" aria-label="风控与收益实时统计">
          <div className="v3-card-head">
            <h2>
              <ShieldAlert size={17} />
              风控敞口与实测账本汇总
            </h2>
            <button
              type="button"
              className="v3-btn"
              disabled={busy}
              onClick={() =>
                void runCmd(() => engineCommand({ op: "reconcile" }))
              }
            >
              <RefreshCw size={13} />
              立即对账
            </button>
          </div>

          <div className="v3-kpi-row">
            <div className="v3-kpi">
              <small>今日已支出 / 上限</small>
              <strong>
                {fmtUsd(snap.risk.dailySpentUsd)} / {fmtUsd(cfg.dailySpendCapUsd)}
              </strong>
            </div>
            <div className="v3-kpi">
              <small>今日已实现 PnL</small>
              <strong
                style={{
                  color:
                    snap.risk.dailyRealizedPnlUsd >= 0
                      ? "var(--up)"
                      : "var(--red)",
                }}
              >
                {snap.risk.dailyRealizedPnlUsd >= 0 ? "+" : ""}
                {fmtUsd(snap.risk.dailyRealizedPnlUsd)}
              </strong>
            </div>
            <div className="v3-kpi">
              <small>未结算敞口</small>
              <strong>{fmtUsd(snap.risk.openExposureUsd)}</strong>
            </div>
            <div className="v3-kpi">
              <small>执行态连错 / 熔断</small>
              <strong>
                {snap.risk.execPriorTier} 级 · 连亏 {snap.risk.consecutiveLosses}
              </strong>
            </div>
            <div className="v3-kpi">
              <small>已结算胜率</small>
              <strong>
                {snap.stats.winRatePct != null
                  ? `${snap.stats.winRatePct}% (${snap.stats.wins}/${snap.stats.settledOrders})`
                  : "—"}
              </strong>
            </div>
            <div className="v3-kpi">
              <small>累计手续费</small>
              <strong>{fmtUsd(snap.stats.totalFeesUsd)}</strong>
            </div>
          </div>

          <h3 style={{ fontSize: 13, color: "var(--sub)" }}>最近运行事件</h3>
          <ul className="v3-event-list">
            {snap.events.length === 0 ? (
              <li style={{ color: "var(--muted)" }}>暂无运行事件</li>
            ) : (
              snap.events.slice(0, 12).map((ev) => (
                <li key={ev.id}>
                  <span>{ev.message}</span>
                  <span className="mono" style={{ color: "var(--muted)" }}>
                    {dateTime(Math.floor(ev.atMs / 1000))}
                  </span>
                </li>
              ))
            )}
          </ul>
        </section>
      </div>

      {/* 5. Responsive Order, Fill & Latency Ledger */}
      <section className="v3-card" aria-label="逐轮订单与延迟账本">
        <div
          tabIndex={0}
          role="region"
          aria-labelledby="v3-orders-caption"
          className="v3-table-wrap"
        >
          <table className="v3-table">
            <caption id="v3-orders-caption">
              Live Engine v{snap.version} 订单、回执与毫秒级延迟明细（UTC+8 展示 · UTC 轮次保存）
            </caption>
            <thead>
              <tr>
                <th scope="col">轮次 (UTC+8)</th>
                <th scope="col">模式</th>
                <th scope="col">引擎</th>
                <th scope="col">档位</th>
                <th scope="col">方向</th>
                <th scope="col">通道 / 类型</th>
                <th scope="col">限价 / 成交价</th>
                <th scope="col">金额 / 费用</th>
                <th scope="col">状态</th>
                <th scope="col">本地 / RTT / REST</th>
                <th scope="col">官方结算 PnL</th>
              </tr>
            </thead>
            <tbody>
              {snap.orders.length === 0 ? (
                <tr>
                  <td colSpan={11} style={{ color: "var(--muted)" }}>
                    暂无订单记录（启动模拟或实盘后，每轮决策与毫秒延迟将自动记录）
                  </td>
                </tr>
              ) : (
                snap.orders.map((o) => {
                  const hasProv =
                    o.provisionalWinner === 1 || o.provisionalWinner === -1;
                  const provWon = hasProv && o.provisionalWinner === o.side;
                  const provBpText =
                    o.provisionalDeltaBp != null
                      ? `${o.provisionalDeltaBp >= 0 ? "+" : ""}${o.provisionalDeltaBp.toFixed(1)}bp`
                      : "";
                  return (
                    <tr key={o.id}>
                      <th
                        scope="row"
                        title={`UTC ${new Date(o.slotT * 1000).toISOString()}`}
                      >
                        {dateTime(o.slotT)}
                      </th>
                      <td data-label="模式">
                        {o.mode === "live" ? "实盘" : "模拟"}
                      </td>
                      <td data-label="引擎">
                        {engineLabel[o.signalEngine ?? "v24"]}
                      </td>
                      <td data-label="档位" className="mono">
                        第 {o.step ?? 1} 档
                      </td>
                      <td data-label="方向">
                        <Side value={o.side} />
                      </td>
                      <td data-label="通道">
                        {o.channel} · {o.orderType}
                        {o.postOnly ? " (PO)" : ""}
                      </td>
                      <td data-label="价格" className="mono">
                        {fmtCents(o.limitPrice)} / {fmtCents(o.fillPrice)}
                      </td>
                      <td data-label="金额/费" className="mono">
                        {fmtUsd(o.filledUsd > 0 ? o.filledUsd : o.requestedUsd)}{" "}
                        / {fmtUsd(o.feeUsd)}
                      </td>
                      <td data-label="状态">{o.status}</td>
                      <td data-label="延迟" className="mono">
                        {o.latency.localTotalMs}ms /{" "}
                        {fmtMs(o.latency.clobRttMs)} /{" "}
                        {o.latency.hotPathRestCalls} REST
                      </td>
                      <td data-label="PnL" className="mono">
                        {o.pnlUsd != null ? (
                          <span className="v3-pnl-cell">
                            <span>
                              {o.pnlUsd >= 0 ? "+" : ""}${o.pnlUsd.toFixed(2)}
                            </span>
                            {o.provisionalMismatch && (
                              <span
                                className="v3-pill-warn"
                                title={`本地预判${o.provisionalWinner === 1 ? "上涨" : "下跌"}(${provBpText})与官方不一致，已按官方纠偏`}
                              >
                                预判纠偏
                              </span>
                            )}
                          </span>
                        ) : hasProv ? (
                          <span className="v3-pill-prov">
                            本地预判{provWon ? "命中" : "未命中"}
                            {provBpText ? ` (${provBpText})` : ""} · 待官方
                          </span>
                        ) : (
                          "待结算"
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Native <dialog> 1: Emergency Kill-Switch Confirmation */}
      <dialog
        ref={killDialogRef}
        className="v3-dialog"
        aria-labelledby="v3-kill-title"
        onClose={() => {
          if (killDialogRef.current) killDialogRef.current.returnValue = "";
          setActiveDialog(null);
        }}
      >
        <h1 id="v3-kill-title" style={{ fontSize: 18, marginBottom: 10 }}>
          确认触发紧急停机 (Kill-Switch)？
        </h1>
        <p style={{ color: "var(--sub)", fontSize: 13 }}>
          触发后将立即禁止全部新下单、请求撤销当前活动挂单，并自动执行一次全量仓位与订单对账。已成交仓位不会被自动平仓，解除前不会恢复下单。
        </p>
        <div className="v3-dialog-actions">
          <form method="dialog">
            <button type="submit" value="cancel" className="v3-btn" autoFocus>
              取消
            </button>
          </form>
          <button
            type="button"
            className="v3-btn danger"
            disabled={busy}
            onClick={() => void handleKillConfirm()}
          >
            确认立即停机
          </button>
        </div>
      </dialog>

      {/* Native <dialog> 2: Explicit Live Mode Session Authorization */}
      <dialog
        ref={liveDialogRef}
        className="v3-dialog"
        aria-labelledby="v3-live-auth-title"
        onClose={() => {
          if (liveDialogRef.current) liveDialogRef.current.returnValue = "";
          setActiveDialog(null);
        }}
      >
        <h1 id="v3-live-auth-title" style={{ fontSize: 18, marginBottom: 10 }}>
          授权并启动实盘（Live Mode）
        </h1>
        <p style={{ color: "var(--sub)", fontSize: 13, marginBottom: 14 }}>
          VPS 仅生成本地临时 CLOB 会话密钥，不会接触你的 OKX 私钥或助记词。当前引擎：
          <b>{engineLabel[cfg.signalEngine ?? "v24"]}</b>
          {cfg.signalEngine === "lowstreak-20d"
            ? ` (${cfg.lowStreakPreset} · 护盾≤${(cfg.shieldMaxBuyPrice * 100).toFixed(0)}¢)`
            : cfg.signalEngine === "volrev-trng"
              ? ` (${cfg.volRevPreset} · 反转 ${(cfg.volRevMinBuyPrice * 100).toFixed(0)}–${(cfg.volRevMaxBuyPrice * 100).toFixed(0)}¢${cfg.volRevPreset !== "volrev-pure" ? ` · 天气 ${(cfg.trngMinBuyPrice * 100).toFixed(0)}–${(cfg.trngMaxBuyPrice * 100).toFixed(0)}¢` : ""})`
              : cfg.signalEngine === "booklead-20s"
                ? ` (${cfg.bookLeadPreset} · 差≥${(cfg.bookLeadMinDiff * 100).toFixed(0)}¢ · ${(cfg.bookLeadMinBuyPrice * 100).toFixed(0)}–${(cfg.bookLeadMaxBuyPrice * 100).toFixed(0)}¢)`
                : cfg.signalEngine === "tianjin-trng"
                  ? ` (${trngBoostModeLabel[cfg.trngBoostMode ?? "balanced-boost"]} · 天气 ${(cfg.trngMinBuyPrice * 100).toFixed(0)}–${(cfg.trngMaxBuyPrice * 100).toFixed(0)}¢)`
                  : ""}
          {" · "}执行预设：<b>{cfg.preset}</b> · 连续结算：
          <b>
            {provisionalModeLabel[cfg.provisionalSettlementMode ?? "local_guarded"]}
            {(cfg.provisionalSettlementMode ?? "local_guarded") ===
            "local_guarded"
              ? ` (${cfg.provisionalGuardBp ?? 4.0}bp)`
              : ""}
          </b>{" "}
          · 八档本金{" "}
          <b className="mono">
            [{cfg.stakesUsd.map((v) => `$${v}`).join(" / ")}]
          </b>
          （合计 <b>{fmtUsd(tierTotalUsd)}</b>，第 8 档未命中：
          <b>{cfg.cycleAfterEight ? "循环回第 1 档" : "锁定并暂停"}</b>）·
          单日亏损硬止损 <b>${cfg.dailyLossLimitUsd}</b>。
        </p>

        <div style={{ display: "grid", gap: 10 }}>
          <label className="v3-field">
            <span>Polymarket Deposit Wallet 地址</span>
            <div style={{ display: "flex", gap: 8 }}>
              <input
                style={{ flex: 1 }}
                placeholder="0x…"
                value={depositWallet}
                onChange={(e) => setDepositWallet(e.target.value)}
              />
              <button
                type="button"
                className="v3-btn"
                onClick={() =>
                  void runCmd(async () => {
                    const addr = await discoverWallet();
                    setDepositWallet(addr);
                  })
                }
              >
                OKX 识别
              </button>
            </div>
          </label>

          <label className="v3-field">
            <span>Relayer API Key（仅用于本次会话授权，不发给 VPS）</span>
            <input
              type="password"
              autoComplete="off"
              placeholder="粘贴 Polymarket Relayer API Key"
              value={relayerKey}
              onChange={(e) => setRelayerKey(e.target.value)}
            />
          </label>

          <label
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: 8,
              fontSize: 12,
              color: "var(--sub)",
            }}
          >
            <input
              type="checkbox"
              checked={liveConfirmChecked}
              onChange={(e) => setLiveConfirmChecked(e.target.checked)}
            />
            <span>
              我已核对策略参数、限额与止损条件，确认使用真实资金启动 Live Engine v3。
            </span>
          </label>
        </div>

        <div className="v3-dialog-actions">
          <form method="dialog">
            <button type="submit" value="cancel" className="v3-btn" autoFocus>
              取消
            </button>
          </form>
          <button
            type="button"
            className="v3-btn primary"
            disabled={
              busy ||
              !liveConfirmChecked ||
              !depositWallet.trim() ||
              !relayerKey.trim()
            }
            onClick={() => void handleAuthorizeAndStartLive()}
          >
            前往 OKX 签名并启动实盘
          </button>
        </div>
      </dialog>
    </div>
  );
}

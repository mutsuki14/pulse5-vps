import { randomBytes } from "node:crypto";
import type { Hex } from "viem";
import type { D1 } from "../db";
import type { Official } from "../../shared/pulse";
import {
  DEFAULT_LIVE_CONFIG,
  LIVE_ENGINE_VERSION,
  normalizeLiveConfig,
  validateStakesUsd,
  type EngineCommand,
  type EnginePhase,
  type EngineSnapshot,
  type LiveEngineConfig,
} from "../../shared/live-v3";
import { BookCache } from "./book-cache";
import {
  createEphemeralSession,
  LiveFastClob,
  type FastClobExecutor,
} from "./clob-fast";
import { ExecutionEngine } from "./execution-engine";
import { AdvancePredictor } from "./predictor";
import { SlotPrewarmer } from "./prewarmer";
import {
  resolveProvisionalOverlay,
  type ProvisionalDecision,
} from "./provisional";
import { Reconciler } from "./reconciler";
import { SignalHub } from "./signal-hub";
import { LiveStore, runStatsV3 } from "./store";
import { TrngEntropyPrewarmer } from "./trng-prewarmer";

type VaultRecord = {
  version: 3;
  config: LiveEngineConfig;
  phase: EnginePhase;
  paused: boolean;
  killSwitched: boolean;
  killSwitchReason: string | null;
  owner: string | null;
  wallet: string | null;
  sessionAddress: string | null;
  sessionKey?: Hex;
  validUntil: number | null;
  country: string | null;
  startedAtMs: number | null;
};

export type ControllerRuntime = {
  load?: () => unknown;
  save?: (data: unknown) => void;
  notify?: (kind: "service" | "alert" | "trade", message: string) => void;
  allowSigner?: boolean;
  history?: unknown;
  boundary?: unknown;
  prewarm?: boolean;
  clock?: boolean;
};

export type ControllerOverrides = {
  nowMs?: () => number;
  fetchImpl?: typeof fetch;
  webSocketCtor?: typeof WebSocket;
  fetchOfficialImpl?: (
    slots: number[],
    conditions?: ReadonlyMap<number, string>,
  ) => Promise<Map<number, Official>>;
  connectClob?: (params: {
    owner: `0x${string}`;
    wallet: `0x${string}`;
    keyHex: Hex;
    sessionAddress: string;
    validUntil: number;
  }) => Promise<FastClobExecutor>;
  autoStartFeeds?: boolean;
};

type PreparedTicket = {
  token: string;
  owner: `0x${string}`;
  wallet: `0x${string}`;
  keyHex: Hex;
  sessionAddress: string;
  country: string;
  createdAtMs: number;
};

/**
 * Pulse5 Live Engine v3.0 Controller:
 * Replaces the legacy 4,292-line server/background.ts monolith cleanly.
 * - Starts SignalHub + BookCache + SlotPrewarmer immediately in safe read-only observation mode
 *   so next-slot advance predictions & pre-warm telemetry are ALWAYS live on the console.
 * - Runs Paper/Shadow by default; Live trading requires explicit wallet binding + session grant + confirmation.
 * - Provides 1-second aligned tick + event-driven book-change wakeup for zero-blocking hot-path dispatch.
 */
export class LiveEngineController {
  readonly store: LiveStore;
  readonly signalHub: SignalHub;
  readonly bookCache: BookCache;
  readonly prewarmer: SlotPrewarmer;
  readonly trngPrewarmer: TrngEntropyPrewarmer;
  readonly predictor: AdvancePredictor;
  readonly execution: ExecutionEngine;
  readonly reconciler: Reconciler;

  private readonly nowMs: () => number;
  private readonly runtime?: ControllerRuntime;
  private readonly overrides: ControllerOverrides;

  private config: LiveEngineConfig = { ...DEFAULT_LIVE_CONFIG };
  private phase: EnginePhase = "idle";
  private paused = false;
  private message = "引擎待命（只读监测中，默认模拟盘，不发实盘单）";
  private owner: string | null = null;
  private wallet: string | null = null;
  private sessionAddress: string | null = null;
  private sessionKey: Hex | undefined;
  private validUntil: number | null = null;
  private executionCountry: string | null = null;
  private startedAtMs: number | null = null;
  private clob: FastClobExecutor | null = null;
  private prepared: PreparedTicket | null = null;

  private loopTimer?: ReturnType<typeof setInterval>;
  private unsubBookWake?: () => void;
  private lastTickHeartbeatMs = Date.now();
  private closed = false;
  private readonly persistedProvisional = new Map<string, number>();

  constructor(
    private readonly db: D1,
    overrides: ControllerOverrides = {},
    runtime?: ControllerRuntime,
  ) {
    this.overrides = overrides;
    this.runtime = runtime;
    this.nowMs = overrides.nowMs ?? (() => Date.now());

    this.store = new LiveStore(db);
    this.signalHub = new SignalHub({
      nowMs: this.nowMs,
      fetchImpl: overrides.fetchImpl,
      webSocketCtor: overrides.webSocketCtor,
    });
    this.bookCache = new BookCache({
      nowMs: this.nowMs,
      webSocketCtor: overrides.webSocketCtor,
    });
    this.prewarmer = new SlotPrewarmer(this.bookCache, {
      maxClockDriftMs: this.config.maxClockDriftMs,
      nowMs: this.nowMs,
      fetchImpl: overrides.fetchImpl,
      onSlotMetaWarmed: (meta) => this.clob?.prewarmSlotMeta(meta),
    });
    this.trngPrewarmer = new TrngEntropyPrewarmer({
      nowMs: this.nowMs,
      fetchImpl: overrides.fetchImpl,
      onSlotLocked: (slotT, record) => {
        void this.store
          .saveLockedTrngSlot(slotT, record, this.nowMs())
          .catch(() => {});
      },
    });
    this.predictor = new AdvancePredictor(this.signalHub, this.trngPrewarmer);
    this.reconciler = new Reconciler(this.store, {
      fetchOfficialImpl: overrides.fetchOfficialImpl,
      nowMs: this.nowMs,
      signalHub: this.signalHub,
      onProvisionalMismatch: (info) => {
        this.runtime?.notify?.("alert", info.message);
      },
      onLadderLocked: (ladder) => {
        if (this.phase === "running" && !this.paused) {
          this.paused = true;
          this.phase = "paused";
          this.message = ladder.reason;
          this.persistVault();
          this.runtime?.notify?.("alert", ladder.reason);
          void this.store.recordEvent(
            "warn",
            "ladder_locked",
            ladder.reason,
            ladder.lastSlotT,
            this.nowMs(),
          );
        }
      },
    });
    this.execution = new ExecutionEngine(
      this.store,
      this.signalHub,
      this.bookCache,
      this.prewarmer,
      this.predictor,
      {
        onTrade: (rec) => {
          this.runtime?.notify?.(
            "trade",
            `[${rec.mode === "live" ? "实盘" : "模拟"}·第${rec.step}档] ${rec.side === 1 ? "上涨" : "下跌"} ${rec.orderType} $${rec.requestedUsd} ${rec.status} (${rec.latency.localTotalMs}ms)`,
          );
          void this.reconciler.reconcileOnce({
            mode: this.config.executionMode,
            config: this.config,
            dailyLossLimitUsd: this.config.dailyLossLimitUsd,
            maxConsecutiveLosses: this.config.maxConsecutiveLosses,
            decaySlots: this.config.execStreakDecaySlots,
            clob: this.clob,
          });
        },
        onOrderStateChange: () => {
          void this.reconciler.refreshLadderCache(
            this.config.executionMode,
            this.config,
          );
        },
        onEvent: (level, kind, msg, slotT) => {
          void this.store.recordEvent(level, kind, msg, slotT, this.nowMs());
        },
      },
      { nowMs: this.nowMs },
    );

    this.restoreFromVault();
    if (overrides.autoStartFeeds !== false) {
      this.startBackgroundLoops();
    }
  }

  get active(): boolean {
    return this.phase === "running" || this.phase === "paused";
  }

  get healthy(): boolean {
    if (this.closed) return false;
    return this.nowMs() - this.lastTickHeartbeatMs < 180_000;
  }

  private startBackgroundLoops(): void {
    void this.store
      .init()
      .then(() => this.store.listLockedTrngSlots(16))
      .then((rows) => {
        for (const r of rows) this.trngPrewarmer.hydrateLockedSlot(r);
      })
      .catch(() => {});
    this.signalHub.start();
    this.prewarmer.start();
    this.trngPrewarmer.start();
    this.reconciler.start(() => ({
      mode: this.config.executionMode,
      config: this.config,
      dailyLossLimitUsd: this.config.dailyLossLimitUsd,
      maxConsecutiveLosses: this.config.maxConsecutiveLosses,
      decaySlots: this.config.execStreakDecaySlots,
      clob: this.clob,
    }));

    // 1-second aligned evaluation loop.
    this.loopTimer = setInterval(() => {
      this.lastTickHeartbeatMs = this.nowMs();
      void this.tick();
    }, 500);
    this.loopTimer.unref?.();

    // Reactive L2 book wakeup during pre-open window & LowStreak +60s shield window (zero polling delay!).
    this.unsubBookWake = this.bookCache.onChange((slotT) => {
      if (this.phase !== "running" || this.paused) return;
      const nowSec = Math.floor(this.nowMs() / 1000);
      const curSlotT = Math.floor(nowSec / 300) * 300;
      const nextSlotT = curSlotT + 300;
      if (slotT === nextSlotT && nextSlotT - nowSec <= this.config.leadSec) {
        void this.tick();
      } else if (
        slotT === curSlotT &&
        this.config.signalEngine === "lowstreak-20d" &&
        nowSec - curSlotT >= 60 &&
        nowSec - curSlotT <= 68
      ) {
        void this.tick();
      }
    });
  }

  private resolveEffectiveHotState(nowMs: number, evalSlotT: number) {
    return resolveProvisionalOverlay({
      nowMs,
      evalSlotT,
      config: this.config,
      baseLadder: this.reconciler.getLadderState(),
      baseStreak: this.reconciler.getStreakMeta(),
      baseRisk: this.reconciler.getRiskSummary(),
      pendingAnchor: this.reconciler.getPendingAnchor(),
      recentOutcomes: this.reconciler.getRecentOutcomes(),
      signalHub: this.signalHub,
    });
  }

  private async persistProvisionalDecision(
    prov: ProvisionalDecision | null,
  ): Promise<void> {
    if (!prov) return;
    if (this.persistedProvisional.get(prov.orderId) === prov.winner) return;
    this.persistedProvisional.set(prov.orderId, prov.winner);
    if (this.persistedProvisional.size > 32) {
      const first = this.persistedProvisional.keys().next().value;
      if (first) this.persistedProvisional.delete(first);
    }
    await this.store.updateOrder(prov.orderId, {
      provisionalWinner: prov.winner,
      provisionalDeltaBp: prov.deltaBp,
      updatedAtMs: this.nowMs(),
    });
    const dirText = prov.winner === 1 ? "上涨" : "下跌";
    const bpText = `${prov.deltaBp >= 0 ? "+" : ""}${prov.deltaBp.toFixed(1)}bp`;
    await this.store.recordEvent(
      "info",
      "provisional_advance",
      `本地 60s-TWAP 预判第${prov.step}档${prov.won ? "命中" : "未命中"}（${dirText} ${bpText}，源 ${prov.sourceUsed}，剩 ${prov.remSec}s），已提前放行下轮（待官方 Chainlink 核验）`,
      prov.slotT,
      this.nowMs(),
    );
  }

  async tick(): Promise<void> {
    this.lastTickHeartbeatMs = this.nowMs();
    if (this.closed || this.phase !== "running" || this.paused) return;
    const baseRisk = this.reconciler.getRiskSummary();
    if (baseRisk.killSwitched) return;

    const ownerKey = this.owner ?? "paper-local";
    const nowMs = this.nowMs();
    const nowSec = Math.floor(nowMs / 1000);
    const curSlotT = Math.floor(nowSec / 300) * 300;
    const nextSlotT = curSlotT + 300;

    // Pure in-memory (<0.05ms, 0 REST, 0 DB) provisional 60s-TWAP overlay for consecutive slots.
    const effPre = this.resolveEffectiveHotState(nowMs, nextSlotT);

    const pre = await this.execution.tryExecutePreOpen({
      owner: ownerKey,
      paused: this.paused,
      config: this.config,
      ladder: effPre.ladder,
      risk: effPre.risk,
      streakMeta: effPre.streak,
      clob: this.clob,
    });
    if (pre) {
      await this.persistProvisionalDecision(effPre.provisionalDecision);
      await this.reconciler.refreshLadderCache(
        this.config.executionMode,
        this.config,
      );
      return;
    }

    if (this.config.signalEngine === "lowstreak-20d") {
      const effShield = this.resolveEffectiveHotState(nowMs, curSlotT);
      const shield = await this.execution.tryExecuteLowStreakShield({
        owner: ownerKey,
        paused: this.paused,
        config: this.config,
        ladder: effShield.ladder,
        risk: effShield.risk,
        streakMeta: effShield.streak,
        clob: this.clob,
      });
      if (shield) {
        await this.persistProvisionalDecision(effShield.provisionalDecision);
        await this.reconciler.refreshLadderCache(
          this.config.executionMode,
          this.config,
        );
      }
    }
  }

  private persistVault(clear = false): void {
    if (!this.runtime?.save) return;
    if (clear) {
      this.runtime.save(null);
      return;
    }
    const risk = this.reconciler.getRiskSummary();
    const record: VaultRecord = {
      version: 3,
      config: this.config,
      phase: this.phase,
      paused: this.paused,
      killSwitched: risk.killSwitched,
      killSwitchReason: risk.killSwitchReason,
      owner: this.owner,
      wallet: this.wallet,
      sessionAddress: this.sessionAddress,
      ...(this.runtime.allowSigner !== false && this.sessionKey
        ? { sessionKey: this.sessionKey }
        : {}),
      validUntil: this.validUntil,
      country: this.executionCountry,
      startedAtMs: this.startedAtMs,
    };
    this.runtime.save(record);
  }

  private restoreFromVault(): void {
    const raw = this.runtime?.load?.() as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object") return;
    if (raw.version === 3) {
      const r = raw as unknown as VaultRecord;
      this.config = normalizeLiveConfig(r.config);
      this.owner = r.owner;
      this.wallet = r.wallet;
      this.sessionAddress = r.sessionAddress;
      this.validUntil = r.validUntil;
      this.executionCountry = r.country;
      this.startedAtMs = r.startedAtMs;
      this.paused = Boolean(r.paused);
      if (r.killSwitched) {
        this.reconciler.setKillSwitch(true, r.killSwitchReason);
        this.phase = "killed";
        this.message = r.killSwitchReason ?? "已处于紧急停机状态";
        return;
      }
      if (r.phase === "running" || r.phase === "paused") {
        if (this.config.executionMode === "paper") {
          this.phase = r.paused ? "paused" : "running";
          this.message = r.paused ? "模拟引擎已恢复（暂停中）" : "模拟引擎已自动恢复运行";
        } else if (
          this.runtime?.allowSigner !== false &&
          r.sessionKey &&
          r.owner &&
          r.wallet &&
          r.sessionAddress &&
          r.validUntil &&
          r.validUntil > Math.floor(this.nowMs() / 1000) + 60
        ) {
          this.sessionKey = r.sessionKey;
          this.phase = "paused";
          this.paused = true;
          this.message = "正在异步恢复实盘会话连接…";
          void this.reconnectLiveClob(
            r.owner as `0x${string}`,
            r.wallet as `0x${string}`,
            r.sessionKey,
            r.sessionAddress,
            r.validUntil,
            !r.paused,
          );
        } else {
          this.phase = "paused";
          this.paused = true;
          this.message = "实盘会话已过期或未保存私钥，请重新授权后继续";
        }
      }
    }
    // Non-v3 vault records are cleanly ignored; engine stays safely idle in paper mode.
  }

  private async reconnectLiveClob(
    owner: `0x${string}`,
    wallet: `0x${string}`,
    keyHex: Hex,
    sessionAddress: string,
    validUntil: number,
    resumeRunning: boolean,
  ): Promise<void> {
    try {
      const executor = this.overrides.connectClob
        ? await this.overrides.connectClob({
            owner,
            wallet,
            keyHex,
            sessionAddress,
            validUntil,
          })
        : await LiveFastClob.connect({
            owner,
            wallet,
            signer: (await createEphemeralSession(owner, wallet, keyHex)).signer,
            sessionAddress,
            validUntil,
            fetchImpl: this.overrides.fetchImpl,
          });
      if (this.closed) {
        executor.close();
        return;
      }
      this.clob = executor;
      this.prewarmer.setAccountRefresher(
        () => executor.refreshAccountOffPath(),
        this.executionCountry,
      );
      await this.prewarmer.refreshHealthAndClock();
      this.paused = !resumeRunning;
      this.phase = resumeRunning ? "running" : "paused";
      this.message = resumeRunning
        ? "实盘引擎 v3 已自动恢复运行"
        : "实盘引擎 v3 已恢复（暂停中）";
    } catch {
      this.phase = "paused";
      this.paused = true;
      this.message = "实盘会话恢复失败，请重新授权";
    }
  }

  async getSnapshot(): Promise<EngineSnapshot> {
    const nowMs = this.nowMs();
    const nowSec = Math.floor(nowMs / 1000);
    const nextSlotT = Math.floor(nowSec / 300) * 300 + 300;
    const prewarmSnap = this.prewarmer.snapshotForSlot(
      nextSlotT,
      this.config.executionMode,
      this.config.maxBookAgeMs,
    );
    const bookSnap = this.bookCache.getMarketSnapshot(nextSlotT, nowMs);
    const baseLadder = await this.reconciler.refreshLadderCache(
      this.config.executionMode,
      this.config,
    );
    const eff = resolveProvisionalOverlay({
      nowMs,
      evalSlotT: nextSlotT,
      config: this.config,
      baseLadder,
      baseStreak: this.reconciler.getStreakMeta(),
      baseRisk: this.reconciler.getRiskSummary(),
      pendingAnchor: this.reconciler.getPendingAnchor(),
      recentOutcomes: this.reconciler.getRecentOutcomes(),
      signalHub: this.signalHub,
    });
    const risk = eff.risk;
    const streak = eff.streak;
    const ladder = eff.ladder;
    const { prediction } = this.predictor.evaluateNextSlot(
      nowMs,
      this.config,
      streak,
      bookSnap?.market ?? null,
      prewarmSnap.ready,
      ladder.currentStakeUsd,
    );

    const [orders, events, latency, stats] = await Promise.all([
      this.store.listOrders(this.config.executionMode, 50),
      this.store.listEvents(30),
      this.store.latencySummary(this.config.executionMode),
      this.store.summaryStats(this.config.executionMode, 0),
    ]);

    return {
      version: LIVE_ENGINE_VERSION,
      nowMs,
      phase: this.phase,
      executionMode: this.config.executionMode,
      paused: this.paused,
      message: this.message,
      config: { ...this.config, stakesUsd: [...this.config.stakesUsd] },
      wallet: {
        owner: this.owner,
        wallet: this.wallet,
        sessionAddress: this.sessionAddress,
        validUntil: this.validUntil,
        authorized:
          !!this.clob &&
          !!this.validUntil &&
          this.validUntil > Math.floor(nowMs / 1000) + 60,
      },
      signalHub: this.signalHub.snapshot(),
      trngStatus: this.trngPrewarmer.snapshot(!!this.signalHub.latestSpot()),
      nextSlot: prediction,
      prewarm: prewarmSnap,
      ladder,
      risk,
      latency,
      orders,
      events,
      stats,
    };
  }

  /**
   * HTTP JSON control endpoint (`/api/live/background` & `/api/live/engine`).
   */
  async handle(input: unknown): Promise<Response> {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return Response.json({ error: "无效命令" }, { status: 400 });
    }
    const cmd = input as EngineCommand;

    switch (cmd.op) {
      case "snapshot":
      case "status": {
        const snap = await this.getSnapshot();
        return Response.json({
          ...snap,
          // Compatibility fields for VPS monitoring & home banner.
          executionCountry: this.executionCountry ?? undefined,
          waiting:
            this.config.executionMode === "live" &&
            this.phase === "paused" &&
            !snap.wallet.authorized
              ? "authorization"
              : undefined,
          engineV3: true,
        });
      }

      case "configure": {
        if (this.phase === "running" && !this.paused) {
          return Response.json(
            { error: "请先暂停引擎再修改策略与风控参数" },
            { status: 409 },
          );
        }
        const rawDaily =
          cmd.config?.dailySpendCapUsd ?? this.config.dailySpendCapUsd;
        const rawExposure =
          cmd.config?.maxOpenExposureUsd ?? this.config.maxOpenExposureUsd;
        if (cmd.config?.stakesUsd !== undefined) {
          const stakeErr = validateStakesUsd(
            cmd.config.stakesUsd,
            rawDaily,
            rawExposure,
          );
          if (stakeErr) return Response.json({ error: stakeErr }, { status: 400 });
        }
        const next = normalizeLiveConfig(cmd.config, this.config);
        const finalStakeErr = validateStakesUsd(
          next.stakesUsd,
          next.dailySpendCapUsd,
          next.maxOpenExposureUsd,
        );
        if (finalStakeErr) {
          return Response.json({ error: finalStakeErr }, { status: 400 });
        }
        // Never allow silent flip to live without active authorized session.
        if (
          next.executionMode === "live" &&
          (!this.clob ||
            !this.validUntil ||
            this.validUntil <= Math.floor(this.nowMs() / 1000) + 300)
        ) {
          return Response.json(
            { error: "切换实盘模式前必须完成 OKX 会话授权" },
            { status: 409 },
          );
        }
        this.config = next;
        await this.reconciler.refreshLadderCache(next.executionMode, next);
        this.persistVault();
        await this.store.recordEvent(
          "info",
          "configure",
          `更新配置：${next.executionMode === "live" ? "实盘" : "模拟"} · 引擎 ${next.signalEngine} · ${next.preset} · 连续结算 ${next.provisionalSettlementMode}(${next.provisionalGuardBp}bp) · 八档 [$${next.stakesUsd.join("/$")}] · 第8档${next.cycleAfterEight ? "循环" : "锁定"} · 提前 ${next.leadSec}s`,
          null,
          this.nowMs(),
        );
        return Response.json(await this.getSnapshot());
      }

      case "prepare": {
        if (this.phase === "running") {
          return Response.json(
            { error: "引擎运行中，请先停止再准备新会话" },
            { status: 409 },
          );
        }
        const reg = await this.prewarmer.refreshRegion();
        if (!reg.allowed || !reg.country) {
          return Response.json(
            {
              error: `VPS 出口地区检查未通过（${reg.country ?? "未知"} · ${reg.error ?? "blocked"}）`,
            },
            { status: 409 },
          );
        }
        try {
          const ephem = await createEphemeralSession(cmd.owner, cmd.wallet);
          const token = randomBytes(24).toString("hex");
          this.prepared = {
            token,
            owner: ephem.owner,
            wallet: ephem.wallet,
            keyHex: ephem.keyHex,
            sessionAddress: ephem.sessionAddress,
            country: reg.country,
            createdAtMs: this.nowMs(),
          };
          this.owner = ephem.owner;
          this.wallet = ephem.wallet;
          this.sessionAddress = ephem.sessionAddress;
          this.executionCountry = reg.country;
          this.phase = "prepared";
          this.message = `已生成临时会话地址（地区 ${reg.country}），请在浏览器用 OKX 签名授权后确认启动`;
          return Response.json({
            address: ephem.sessionAddress,
            token,
            country: reg.country,
            owner: ephem.owner,
            wallet: ephem.wallet,
          });
        } catch (e) {
          return Response.json(
            { error: e instanceof Error ? e.message : "会话准备失败" },
            { status: 400 },
          );
        }
      }

      case "start": {
        if (cmd.confirmed !== true) {
          return Response.json(
            { error: "启动交易必须显式确认" },
            { status: 409 },
          );
        }
        if (this.reconciler.getRiskSummary().killSwitched) {
          return Response.json(
            { error: "当前处于紧急停机状态，请先核对仓位并解除 Kill-Switch" },
            { status: 409 },
          );
        }
        const rawDaily =
          cmd.config?.dailySpendCapUsd ?? this.config.dailySpendCapUsd;
        const rawExposure =
          cmd.config?.maxOpenExposureUsd ?? this.config.maxOpenExposureUsd;
        if (cmd.config?.stakesUsd !== undefined) {
          const stakeErr = validateStakesUsd(
            cmd.config.stakesUsd,
            rawDaily,
            rawExposure,
          );
          if (stakeErr) return Response.json({ error: stakeErr }, { status: 400 });
        }
        const nextCfg = normalizeLiveConfig(
          { ...cmd.config, executionMode: cmd.executionMode },
          this.config,
        );
        const finalStakeErr = validateStakesUsd(
          nextCfg.stakesUsd,
          nextCfg.dailySpendCapUsd,
          nextCfg.maxOpenExposureUsd,
        );
        if (finalStakeErr) {
          return Response.json({ error: finalStakeErr }, { status: 400 });
        }
        const preLadder = await this.reconciler.refreshLadderCache(
          nextCfg.executionMode,
          nextCfg,
        );
        if (preLadder.status === "locked") {
          return Response.json(
            {
              error:
                "第 8 档已锁定，请先核对订单并手动重置回第 1 档后再启动",
            },
            { status: 409 },
          );
        }

        if (nextCfg.executionMode === "live") {
          if (
            !this.prepared ||
            !cmd.token ||
            cmd.token !== this.prepared.token ||
            !cmd.validUntil ||
            cmd.validUntil <= Math.floor(this.nowMs() / 1000) + 300
          ) {
            return Response.json(
              { error: "实盘启动缺少有效会话准备凭证或授权有效期" },
              { status: 409 },
            );
          }
          const prep = this.prepared;
          try {
            const executor = this.overrides.connectClob
              ? await this.overrides.connectClob({
                  owner: prep.owner,
                  wallet: prep.wallet,
                  keyHex: prep.keyHex,
                  sessionAddress: prep.sessionAddress,
                  validUntil: cmd.validUntil,
                })
              : await LiveFastClob.connect({
                  owner: prep.owner,
                  wallet: prep.wallet,
                  signer: (
                    await createEphemeralSession(
                      prep.owner,
                      prep.wallet,
                      prep.keyHex,
                    )
                  ).signer,
                  sessionAddress: prep.sessionAddress,
                  validUntil: cmd.validUntil,
                  fetchImpl: this.overrides.fetchImpl,
                });
            this.clob?.close();
            this.clob = executor;
            this.owner = prep.owner;
            this.wallet = prep.wallet;
            this.sessionAddress = prep.sessionAddress;
            this.sessionKey = prep.keyHex;
            this.validUntil = cmd.validUntil;
            this.executionCountry = prep.country;
            this.prepared = null;
            this.prewarmer.setAccountRefresher(
              () => executor.refreshAccountOffPath(),
              prep.country,
            );
            await this.prewarmer.refreshHealthAndClock();
          } catch (e) {
            return Response.json(
              {
                error:
                  e instanceof Error ? e.message : "实盘 CLOB 会话连接核验失败",
              },
              { status: 409 },
            );
          }
        }

        this.config = nextCfg;
        const activeLadder = await this.reconciler.refreshLadderCache(
          nextCfg.executionMode,
          nextCfg,
        );
        this.phase = "running";
        this.paused = false;
        this.startedAtMs = this.nowMs();
        this.message =
          nextCfg.executionMode === "live"
            ? `实盘引擎 v3 运行中（${nextCfg.signalEngine} / ${nextCfg.preset} · 第${activeLadder.currentStep}/8档 $${activeLadder.currentStakeUsd} · 提前 ${nextCfg.leadSec}s）`
            : `模拟/影子引擎 v3 运行中（${nextCfg.signalEngine} / ${nextCfg.preset} · 第${activeLadder.currentStep}/8档 $${activeLadder.currentStakeUsd} · 提前 ${nextCfg.leadSec}s，不发实盘单）`;
        this.persistVault();
        await this.store.recordEvent(
          "info",
          "start",
          this.message,
          null,
          this.nowMs(),
        );
        return Response.json(await this.getSnapshot());
      }

      case "pause": {
        if (this.phase !== "running") {
          return Response.json({ error: "引擎当前未运行" }, { status: 409 });
        }
        this.paused = true;
        this.phase = "paused";
        this.message = "已暂停新下单（正在撤销活动挂单，保留配置与会话）";
        await this.execution.cancelAllActive(this.clob);
        this.persistVault();
        await this.store.recordEvent(
          "warn",
          "pause",
          this.message,
          null,
          this.nowMs(),
        );
        return Response.json(await this.getSnapshot());
      }

      case "resume": {
        if (cmd.confirmed !== true || this.phase !== "paused") {
          return Response.json(
            { error: "仅暂停状态经显式确认后可恢复" },
            { status: 409 },
          );
        }
        if (this.reconciler.getRiskSummary().killSwitched) {
          return Response.json(
            { error: "请先解除 Kill-Switch 紧急停机" },
            { status: 409 },
          );
        }
        if (this.config.executionMode === "live" && !this.clob) {
          return Response.json(
            { error: "实盘会话未连接，请重新授权" },
            { status: 409 },
          );
        }
        const ladderBeforeResume = await this.reconciler.refreshLadderCache(
          this.config.executionMode,
          this.config,
        );
        if (ladderBeforeResume.status === "locked") {
          return Response.json(
            {
              error:
                "第 8 档已锁定，请先核对订单并手动重置回第 1 档后再恢复",
            },
            { status: 409 },
          );
        }
        this.paused = false;
        this.phase = "running";
        this.message = `引擎已恢复运行（当前第 ${ladderBeforeResume.currentStep}/8 档 · $${ladderBeforeResume.currentStakeUsd}）`;
        this.persistVault();
        await this.store.recordEvent(
          "info",
          "resume",
          this.message,
          null,
          this.nowMs(),
        );
        return Response.json(await this.getSnapshot());
      }

      case "kill_switch": {
        const reason = cmd.reason?.trim() || "操作员触发一键紧急停机 (Kill-Switch)";
        this.paused = true;
        this.phase = "killed";
        this.reconciler.setKillSwitch(true, reason);
        this.message = reason;
        await this.execution.cancelAllActive(this.clob);
        await this.reconciler.reconcileOnce({
          mode: this.config.executionMode,
          config: this.config,
          dailyLossLimitUsd: this.config.dailyLossLimitUsd,
          maxConsecutiveLosses: this.config.maxConsecutiveLosses,
          decaySlots: this.config.execStreakDecaySlots,
          clob: this.clob,
        });
        this.persistVault();
        this.runtime?.notify?.("alert", reason);
        await this.store.recordEvent("error", "kill_switch", reason, null, this.nowMs());
        return Response.json(await this.getSnapshot());
      }

      case "clear_kill_switch": {
        if (cmd.confirmed !== true) {
          return Response.json({ error: "解除紧急停机须显式确认" }, { status: 409 });
        }
        this.reconciler.setKillSwitch(false, null);
        this.phase = "paused";
        this.paused = true;
        this.message = "Kill-Switch 已解除，引擎保持暂停，请核对仓位后再恢复";
        this.persistVault();
        await this.store.recordEvent(
          "info",
          "clear_kill_switch",
          this.message,
          null,
          this.nowMs(),
        );
        return Response.json(await this.getSnapshot());
      }

      case "reset_ladder": {
        if (cmd.confirmed !== true) {
          return Response.json({ error: "重置档位须显式确认" }, { status: 409 });
        }
        if (this.phase === "running" && !this.paused) {
          return Response.json(
            { error: "请先暂停引擎后再重置本金档位" },
            { status: 409 },
          );
        }
        const resetRes = await this.store.resetLadder(
          this.config.executionMode,
          this.nowMs(),
        );
        if (!resetRes.ok) {
          return Response.json({ error: resetRes.reason }, { status: 409 });
        }
        const nextLadder = await this.reconciler.refreshLadderCache(
          this.config.executionMode,
          this.config,
        );
        const modeLabel =
          this.config.executionMode === "live" ? "实盘" : "模拟";
        this.message = `[${modeLabel}] 本金档位已手动重置回第 1 档 ($${nextLadder.currentStakeUsd})`;
        await this.store.recordEvent(
          "warn",
          "ladder_reset",
          `${this.message}${resetRes.previousOrderId ? ` · 锚点订单 ${resetRes.previousOrderId}` : ""}`,
          null,
          this.nowMs(),
        );
        return Response.json(await this.getSnapshot());
      }

      case "trng_preview": {
        const preview = await this.trngPrewarmer.generatePreview(
          this.nowMs(),
          this.signalHub.latestSpot(),
        );
        return Response.json(preview);
      }

      case "stop": {
        await this.stop();
        return Response.json(await this.getSnapshot());
      }

      case "reconcile": {
        await this.reconciler.reconcileOnce({
          mode: this.config.executionMode,
          config: this.config,
          dailyLossLimitUsd: this.config.dailyLossLimitUsd,
          maxConsecutiveLosses: this.config.maxConsecutiveLosses,
          decaySlots: this.config.execStreakDecaySlots,
          clob: this.clob,
        });
        return Response.json(await this.getSnapshot());
      }

      case "statistics": {
        if (![1, 7, 30].includes(cmd.days)) {
          return Response.json({ error: "仅支持 1 / 7 / 30 天统计" }, { status: 409 });
        }
        return Response.json(
          await runStatsV3(this.db, cmd.days, Math.floor(this.nowMs() / 1000)),
        );
      }

      default:
        return Response.json({ error: "不支持的操作类型" }, { status: 400 });
    }
  }

  /** Operator Stop: halts new orders, cancels resting makers, clears session & vault. */
  async stop(): Promise<void> {
    this.paused = true;
    this.phase = "stopped";
    this.prepared = null;
    this.executionCountry = null;
    await this.execution.cancelAllActive(this.clob);
    this.clob?.close();
    this.clob = null;
    this.sessionKey = undefined;
    this.sessionAddress = null;
    this.validUntil = null;
    this.prewarmer.setAccountRefresher(null, null);
    this.message = "引擎已停止，会话已清除（只读监测继续在线）";
    this.persistVault(true);
    if (!this.closed) {
      await this.store
        .recordEvent("warn", "stop", this.message, null, this.nowMs())
        .catch(() => {});
    }
  }

  /** Process SIGTERM graceful shutdown: preserves encrypted vault state for reboot recovery. */
  shutdown(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.loopTimer);
    this.loopTimer = undefined;
    this.unsubBookWake?.();
    this.unsubBookWake = undefined;
    if (this.active || this.phase === "killed") {
      this.persistVault(false);
    }
    this.reconciler.stop();
    this.trngPrewarmer.stop();
    this.prewarmer.stop();
    this.signalHub.stop();
    this.bookCache.close();
    this.clob?.close();
    this.clob = null;
  }
}

export function createLiveEngineController(
  db: D1,
  overrides: ControllerOverrides = {},
  runtime?: ControllerRuntime,
) {
  return new LiveEngineController(db, overrides, runtime);
}

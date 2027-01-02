import { afterEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  DEFAULT_LIVE_CONFIG,
  LIVE_ENGINE_VERSION,
  defaultLadderState,
  normalizeLiveConfig,
} from "@shared/live-v3";
import { vpsCommand, vpsQueryKey, recoveryText } from "./lib/vps";
import { engineCommand, liveEngineKey } from "./lib/liveApi";
import LiveConsole from "./LiveConsole";

const server = {
  since: 1800000000,
  recoverSigner: true,
  push: {
    configured: true,
    enabled: true,
    service: true,
    trade: false,
    alert: true,
  },
};
const tag = (vps = true) =>
  vi.stubGlobal("document", {
    querySelector: (key: string) =>
      key.includes("pulse-private") || (vps && key.includes("pulse-vps"))
        ? { getAttribute: () => "1" }
        : null,
  });
afterEach(() => vi.unstubAllGlobals());
it.each([true, false])(
  "identifies Linux separately from desktop and reports the recovery mode %s",
  (recoverSigner) => {
    tag();
    const cache = new QueryClient();
    cache.setQueryData(vpsQueryKey, { ...server, recoverSigner });
    cache.setQueryData(liveEngineKey, {
      version: LIVE_ENGINE_VERSION,
      nowMs: (server.since + 87060) * 1000,
      phase: "running",
      executionMode: "paper",
      paused: false,
      message: "模拟/影子引擎 v3 运行中",
      config: DEFAULT_LIVE_CONFIG,
      wallet: {
        owner: null,
        wallet: null,
        sessionAddress: null,
        validUntil: null,
        authorized: false,
      },
      signalHub: {
        running: true,
        usable: true,
        activeSource: "coinbase",
        spotUsd: 50000,
        basisBp: 12,
        crossReturnDiffBp: 1.5,
        contextBarsReady: true,
        contextLastBarT: server.since + 87000,
        contextSource: "coinbase",
        healthyUsdCount: 2,
        sources: [],
        reason: "活跃主源：Coinbase BTC-USD",
      },
      trngStatus: {
        running: true,
        tianjinForecastMaxTempC: 1.5,
        tianjinTempMinC: -8.2,
        tianjinCurrentTempC: -1.1,
        tianjinHumidityPct: 22,
        weatherSource: "open-meteo",
        weatherForecastDateBjt: "2027-01-01",
        weatherUpdatedAtMs: (server.since + 87000) * 1000,
        drandRound: 35333914,
        drandSource: "drand-quicknet",
        drandUpdatedAtMs: (server.since + 87050) * 1000,
        btcBlockHeight: 982614,
        btcTipSource: "mempool.space",
        btcTipUpdatedAtMs: (server.since + 87040) * 1000,
        activeSourceCount: 7,
        activeSources: ["os-csprng-256bit"],
      },
      nextSlot: {
        signalEngine: "v24",
        slotT: server.since + 87300,
        slotEndT: server.since + 87600,
        nowMs: (server.since + 87060) * 1000,
        secondsToOpen: 240,
        stage: "waiting",
        twapLockedSec: 0,
        twapLockedPct: 0,
        twapKnown: null,
        spotUsd: 50000,
        sourceUsed: "coinbase",
        side: 0,
        rawSide: 0,
        zPre: null,
        probSpot: null,
        probPosterior: null,
        needProb: null,
        priorLosses: 0,
        veto: null,
        route: "skip",
        routeReason: "waiting",
        bestAsk: null,
        vwapAsk: null,
        depthUsd: 0,
        netEvCents: null,
        limitPrice: null,
        prewarmed: true,
        readyToFire: false,
      },
      prewarm: {
        slotT: server.since + 87300,
        slotEndT: server.since + 87600,
        ready: true,
        conditionId: "0x" + "1".repeat(64),
        upTokenId: "11",
        downTokenId: "22",
        version: "v2",
        tickSize: 0.01,
        minOrderSize: 5,
        negRisk: false,
        feeRate: 0.05,
        feeExponent: 1,
        acceptingOrders: true,
        bookConnected: true,
        bookReady: true,
        bookAgeMs: 120,
        up: null,
        down: null,
        accountCheckedAgeMs: null,
        balanceUsd: null,
        allowanceOk: false,
        closeOnly: null,
        country: "NZ",
        clockSynced: true,
        clockDriftMs: 12,
        clockRttMs: 45,
        keepAliveWarm: true,
        warmedInMs: 180,
        issues: [],
      },
      ladder: defaultLadderState(DEFAULT_LIVE_CONFIG),
      risk: {
        dailySpentUsd: 0,
        dailyRealizedPnlUsd: 0,
        openExposureUsd: 0,
        consecutiveLosses: 0,
        execPriorTier: 0,
        lastMissDir: 0,
        dailyLossTripped: false,
        streakBrakeTripped: false,
        killSwitched: false,
        killSwitchReason: null,
      },
      latency: {
        sampleCount: 0,
        localP50Ms: null,
        localP95Ms: null,
        localP99Ms: null,
        clobRttP50Ms: null,
        zeroRestCompliant: true,
      },
      orders: [],
      events: [],
      stats: {
        totalOrders: 0,
        filledOrders: 0,
        settledOrders: 0,
        wins: 0,
        losses: 0,
        winRatePct: null,
        realizedPnlUsd: 0,
        totalFeesUsd: 0,
      },
    });
    const render = () =>
      renderToStaticMarkup(
        <QueryClientProvider client={cache}>
          <LiveConsole now={server.since + 87060} />
        </QueryClientProvider>,
      );
    const html = render();
    for (const phrase of [
      "Live Engine v3.7.1",
      "信号引擎选择",
      "LowStreak-20D",
      "VolRev-TRNG",
      "BookLead20s",
      "TianjinTRNG",
      "点击任意策略/模式预设（含再次点击当前预设）将同步恢复该预设对应的推荐参数",
      "盘前执行与路由预设",
      'aria-pressed="true"',
      "连续轮次结算判定",
      "本地 60s-TWAP 置信边界秒判",
      "当前生效档位",
      "当前第 1/8 档",
      "八档本金设置",
      "热路径 0 阻塞 REST",
      "Linux VPS",
      "1 天 0 小时 11 分钟",
      "PushPlus 通知",
      "已开启",
      "服务与推送",
      "检查更新",
      recoverSigner ? "核验后自动执行" : "等待原账户授权",
    ])
      expect(html).toContain(phrase);
    expect(html).not.toContain("T1纯FOK回落");
    expect(html).not.toContain("V2.2");
    tag(false);
    expect(render()).not.toContain("PushPlus 通知");
    expect(render()).not.toContain("检查更新");
    cache.clear();
  },
);
it("renders Pause & Adjust banner, tier selector and save-and-resume controls while paused", () => {
  tag(true);
  const cache = new QueryClient();
  cache.setQueryData(vpsQueryKey, server);
  const cfg = normalizeLiveConfig({
    executionMode: "live",
    signalEngine: "lowstreak-20d",
    provisionalSettlementMode: "local_guarded",
  });
  cache.setQueryData(liveEngineKey, {
    version: "3.7.1",
    nowMs: 1800000298000,
    phase: "paused",
    executionMode: "live",
    paused: true,
    message: "已进入暂停调整模式",
    config: cfg,
    wallet: {
      owner: "0x" + "1".repeat(40),
      wallet: "0x" + "2".repeat(40),
      sessionAddress: "0x" + "3".repeat(40),
      validUntil: 1800086400,
      authorized: true,
    },
    signalHub: {
      running: true,
      usable: true,
      activeSource: "coinbase",
      spotUsd: 60000,
      basisBp: 10,
      crossReturnDiffBp: 0.4,
      contextBarsReady: true,
      contextLastBarT: 1800000240,
      contextSource: "coinbase",
      healthyUsdCount: 2,
      sources: [],
      reason: "ok",
    },
    trngStatus: {
      running: true,
      activeSourceCount: 6,
      tianjinForecastMaxTempC: 1.5,
      tianjinForecastDateBjt: "2027-01-01",
      weatherSource: "open-meteo",
      weatherAgeSec: 10,
      drandRound: 35334001,
      drandAgeSec: 2,
      btcBlockHeight: 982700,
      btcTipAgeSec: 8,
      lockedSlots: 0,
    },
    nextSlot: {
      signalEngine: "lowstreak-20d",
      slotT: 1800000300,
      slotEndT: 1800000600,
      nowMs: 1800000298000,
      secondsToOpen: 2,
      stage: "preview",
      twapLockedSec: 58,
      twapLockedPct: 96.7,
      twapKnown: 60000,
      spotUsd: 60000,
      sourceUsed: "coinbase",
      side: 0,
      rawSide: 0,
      zPre: null,
      probSpot: null,
      probPosterior: null,
      needProb: null,
      priorLosses: 0,
      veto: null,
      route: "skip",
      routeReason: "waiting",
      bestAsk: null,
      vwapAsk: null,
      depthUsd: 0,
      netEvCents: null,
      limitPrice: null,
      prewarmed: true,
      readyToFire: false,
    },
    prewarm: {
      slotT: 1800000300,
      slotEndT: 1800000600,
      ready: true,
      conditionId: "0x" + "a".repeat(64),
      upTokenId: "1",
      downTokenId: "2",
      version: "v2",
      tickSize: 0.01,
      minOrderSize: 5,
      negRisk: false,
      feeRate: 0.05,
      feeExponent: 1,
      acceptingOrders: true,
      bookConnected: true,
      bookReady: true,
      bookAgeMs: 40,
      up: null,
      down: null,
      accountCheckedAgeMs: 500,
      balanceUsd: 500,
      allowanceOk: true,
      closeOnly: false,
      country: "NZ",
      clockSynced: true,
      clockDriftMs: 5,
      clockRttMs: 12,
      keepAliveWarm: true,
      warmedInMs: 45,
      issues: [],
    },
    ladder: {
      ...defaultLadderState(cfg),
      currentStep: 3,
      currentStakeUsd: 10,
      manualOverride: true,
      reason: "已手动指定第 3 档 · $10.00",
    },
    risk: {
      dailySpentUsd: 0,
      dailyRealizedPnlUsd: 0,
      openExposureUsd: 0,
      consecutiveLosses: 0,
      execPriorTier: 0,
      lastMissDir: 0,
      dailyLossTripped: false,
      streakBrakeTripped: false,
      killSwitched: false,
      killSwitchReason: null,
    },
    latency: {
      sampleCount: 0,
      localP50Ms: null,
      localP95Ms: null,
      localP99Ms: null,
      clobRttP50Ms: null,
      zeroRestCompliant: true,
    },
    orders: [],
    events: [],
    stats: {
      totalOrders: 0,
      filledOrders: 0,
      settledOrders: 0,
      wins: 0,
      losses: 0,
      winRatePct: null,
      realizedPnlUsd: 0,
      totalFeesUsd: 0,
    },
  });
  const html = renderToStaticMarkup(
    <QueryClientProvider client={cache}>
      <LiveConsole now={1800000298} />
    </QueryClientProvider>,
  );
  for (const phrase of [
    "暂停调整中",
    "暂停调整模式 · 自动交易会话保持在线",
    "OKX 实盘会话授权与行情长连接保持在线",
    "恢复运行",
    "仅保存（保持暂停）",
    "当前生效档位",
    "手动第 3/8 档",
    "高级执行、Maker 挂单与连错/时钟参数",
  ]) {
    expect(html).toContain(phrase);
  }
  cache.clear();
});
it("shows the actual storage and restart behavior before acceptance", () => {
  expect(recoveryText(true)).toMatch(/加密保存.*自动继续实盘/);
  expect(recoveryText(false)).toMatch(/内存.*重新授权并确认/);
  expect(recoveryText(undefined)).toMatch(/尚未确认/);
});
it("sends only an authenticated same-origin POST and drops extra response fields", async () => {
  tag();
  const response = vi.fn(async () =>
    Response.json({
      ...server,
      token: "dummy",
      push: { ...server.push, token: "dummy" },
    }),
  );
  vi.stubGlobal("fetch", response);
  const settings = {
    op: "save" as const,
    enabled: true,
    trade: false,
    service: true,
    alert: false,
  };
  await expect(vpsCommand(settings)).resolves.toEqual(server);
  expect(response).toHaveBeenCalledWith(
    "/api/live/vps",
    expect.objectContaining({
      body: JSON.stringify(settings),
      method: "POST",
      cache: "no-store",
      redirect: "error",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-Pulse5": "1" },
    }),
  );
});
it("does not retry tests or leak a failed payload back into the UI", async () => {
  tag();
  const response = vi.fn(async () =>
    Response.json({ error: "dummy" }, { status: 400 }),
  );
  vi.stubGlobal("fetch", response);
  await expect(
    vpsCommand({
      op: "save",
      enabled: true,
      trade: false,
      service: true,
      alert: true,
      token: "dummy",
    }),
  ).rejects.not.toThrow("dummy");
  response.mockImplementation(async () =>
    Response.json({ error: "no" }, { status: 401 }),
  );
  await expect(vpsCommand({ op: "test" })).rejects.toThrow(
    "sudo pulse5 admin-key",
  );
  await expect(engineCommand({ op: "stop" })).rejects.toThrow("no");
  expect(response).toHaveBeenCalledTimes(3);
});
it("refuses to contact the admin endpoint from desktop or hosted pages", async () => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  tag(false);
  await expect(vpsCommand({ op: "status" })).rejects.toThrow("Linux VPS");
  vi.stubGlobal("document", { querySelector: () => null });
  await expect(vpsCommand({ op: "test" })).rejects.toThrow("Linux VPS");
  expect(request).not.toHaveBeenCalled();
});
it("never silently guesses the recovery mode", async () => {
  tag();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ ...server, recoverSigner: "false" })),
  );
  await expect(vpsCommand({ op: "status" })).rejects.toThrow("不完整");
});
it("accepts only a boolean daily opt-in and never caches the persisted digest cursor", async () => {
  tag();
  let daily: unknown = true;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        ...server,
        push: { ...server.push, daily, lastDailyEnd: 1800000000 },
      }),
    ),
  );
  await expect(vpsCommand({ op: "status" })).resolves.toEqual({
    ...server,
    push: { ...server.push, daily: true },
  });
  daily = "yes";
  await expect(vpsCommand({ op: "status" })).rejects.toThrow("不完整");
});
it("renders all 8 TianjinTRNG fusion/boost modes and active boost leg badge when tianjin-trng is selected", () => {
  tag(true);
  const cache = new QueryClient();
  cache.setQueryData(vpsQueryKey, server);
  const cfg = normalizeLiveConfig({
    executionMode: "paper",
    signalEngine: "tianjin-trng",
    trngBoostMode: "balanced-boost",
  });
  cache.setQueryData(liveEngineKey, {
    version: "3.7.1",
    nowMs: 1800000298000,
    phase: "idle",
    executionMode: "paper",
    paused: false,
    message: "引擎待命",
    config: cfg,
    wallet: {
      owner: null,
      wallet: null,
      sessionAddress: null,
      validUntil: null,
      authorized: false,
    },
    signalHub: {
      running: true,
      usable: true,
      activeSource: "coinbase",
      spotUsd: 70000,
      basisBp: 5,
      crossReturnDiffBp: 0.2,
      contextBarsReady: true,
      contextLastBarT: 1800000240,
      contextSource: "coinbase",
      healthyUsdCount: 2,
      sources: [],
      reason: "ok",
    },
    trngStatus: {
      running: true,
      tianjinForecastMaxTempC: 2.5,
      tianjinTempMinC: -4,
      tianjinCurrentTempC: 0,
      tianjinHumidityPct: 35,
      weatherSource: "open-meteo",
      weatherForecastDateBjt: "2027-01-02",
      weatherUpdatedAtMs: 1800000000000,
      drandRound: 35340000,
      drandSource: "drand-quicknet",
      drandUpdatedAtMs: 1800000000000,
      btcBlockHeight: 982700,
      btcTipSource: "mempool.space",
      btcTipUpdatedAtMs: 1800000000000,
      activeSourceCount: 7,
      activeSources: [],
    },
    nextSlot: {
      signalEngine: "tianjin-trng",
      slotT: 1800000300,
      slotEndT: 1800000600,
      nowMs: 1800000298000,
      secondsToOpen: 2,
      stage: "actionable",
      lowStreakLeg: null,
      trng: {
        bjtMinute: "2027-01-02 20:25",
        tianjinForecastMaxTempC: 2.5,
        weatherSource: "open-meteo",
        drandRound: 35340000,
        btcBlockHeight: 982700,
        activeSourceCount: 7,
        digestShort: "a1b2c3d4e5f6",
        digestHex: "a1b2c3d4e5f6".repeat(10),
        verified: true,
        fromSlotLock: true,
        boostMode: "balanced-boost",
        effectiveLeg: "trng_tilted",
        rawTrngSide: -1,
        tiltedThreshold: 0.68,
        open25ProbUp: 0.6,
        flippedFromToxic: false,
        toxicOriginalAsk: null,
        signalFallbackToPure: false,
        priceBand: [0.45, 0.72],
      },
      twapLockedSec: 58,
      twapLockedPct: 96.7,
      twapKnown: 70000,
      spotUsd: 70010,
      sourceUsed: "coinbase",
      side: 1,
      rawSide: -1,
      zPre: null,
      probSpot: 0.6,
      probPosterior: 0.68,
      needProb: null,
      priorLosses: 0,
      veto: null,
      route: "fok",
      routeReason: "trng_tilted_g2 · trng_fok_ready",
      bestAsk: 0.56,
      vwapAsk: 0.56,
      depthUsd: 300,
      netEvCents: null,
      limitPrice: 0.72,
      prewarmed: true,
      readyToFire: true,
    },
    prewarm: {
      slotT: 1800000300,
      slotEndT: 1800000600,
      ready: true,
      conditionId: "0x" + "ab".repeat(32),
      upTokenId: "1",
      downTokenId: "2",
      version: "v2",
      tickSize: 0.01,
      minOrderSize: 5,
      negRisk: false,
      feeRate: 0.05,
      feeExponent: 1,
      acceptingOrders: true,
      bookConnected: true,
      bookReady: true,
      bookAgeMs: 40,
      up: null,
      down: null,
      accountCheckedAgeMs: null,
      balanceUsd: null,
      allowanceOk: false,
      closeOnly: null,
      country: null,
      clockSynced: true,
      clockDriftMs: 3,
      clockRttMs: 12,
      keepAliveWarm: true,
      warmedInMs: 40,
      issues: [],
    },
    ladder: {
      status: "ready",
      currentStep: 1,
      currentStakeUsd: 10,
      lastOrderId: null,
      lastSlotT: null,
      lastStep: null,
      lastOutcome: null,
      reason: "初始就绪 · 第 1 档",
    },
    risk: {
      dailySpentUsd: 0,
      dailyRealizedPnlUsd: 0,
      openExposureUsd: 0,
      consecutiveLosses: 0,
      execPriorTier: 0,
      lastMissDir: 0,
      dailyLossTripped: false,
      streakBrakeTripped: false,
      killSwitched: false,
      killSwitchReason: null,
    },
    latency: {
      sampleCount: 0,
      localP50Ms: null,
      localP95Ms: null,
      localP99Ms: null,
      clobRttP50Ms: null,
      zeroRestCompliant: true,
    },
    orders: [],
    events: [],
    stats: {
      totalOrders: 0,
      filledOrders: 0,
      settledOrders: 0,
      wins: 0,
      losses: 0,
      winRatePct: null,
      realizedPnlUsd: 0,
      totalFeesUsd: 0,
    },
  });
  const html = renderToStaticMarkup(
    <QueryClientProvider client={cache}>
      <LiveConsole now={server.since + 87060} />
    </QueryClientProvider>,
  );
  for (const phrase of [
    "优势开局融合模式",
    "经典与护盾增效模式",
    "booklead-k1",
    "booklead-3tier",
    "booklead-coincide",
    "balanced-boost",
    "pure-shield",
    "low-bleed",
    "early45",
    "classic",
    "均衡增效",
    "概率倾斜抽签",
    "增效最高买价",
    "+60s 护盾最高买价",
  ]) {
    expect(html).toContain(phrase);
  }
  cache.clear();
});

it("renders BookLead20s 3 positive-EV presets, debounce telemetry, and excludes underdog options", () => {
  tag(true);
  const cache = new QueryClient();
  cache.setQueryData(vpsQueryKey, server);
  const cfg = normalizeLiveConfig({
    executionMode: "paper",
    signalEngine: "booklead-20s",
    bookLeadPreset: "booklead-balanced",
  });
  cache.setQueryData(liveEngineKey, {
    version: "3.7.1",
    nowMs: 1800000291000,
    phase: "idle",
    executionMode: "paper",
    paused: false,
    message: "引擎待命",
    config: cfg,
    wallet: {
      owner: null,
      wallet: null,
      sessionAddress: null,
      validUntil: null,
      authorized: false,
    },
    signalHub: {
      running: true,
      usable: true,
      activeSource: "coinbase",
      spotUsd: 70030,
      basisBp: 2,
      crossReturnDiffBp: 0.1,
      contextBarsReady: true,
      contextLastBarT: 1800000240,
      contextSource: "coinbase",
      healthyUsdCount: 2,
      sources: [],
      reason: "ok",
    },
    trngStatus: {
      running: true,
      tianjinForecastMaxTempC: 2.5,
      tianjinTempMinC: -4,
      tianjinCurrentTempC: 0,
      tianjinHumidityPct: 35,
      weatherSource: "open-meteo",
      weatherForecastDateBjt: "2027-01-02",
      weatherUpdatedAtMs: 1800000000000,
      drandRound: 35340000,
      drandSource: "drand-quicknet",
      drandUpdatedAtMs: 1800000000000,
      btcBlockHeight: 982700,
      btcTipSource: "mempool.space",
      btcTipUpdatedAtMs: 1800000000000,
      activeSourceCount: 7,
      activeSources: [],
    },
    nextSlot: {
      signalEngine: "booklead-20s",
      slotT: 1800000300,
      slotEndT: 1800000600,
      nowMs: 1800000291000,
      secondsToOpen: 9,
      stage: "actionable",
      lowStreakLeg: null,
      trng: null,
      volRev: null,
      bookLead: {
        preset: "booklead-balanced",
        upAsk: 0.61,
        downAsk: 0.4,
        askDiff: 0.21,
        overround: 1.01,
        favSide: 1,
        favAsk: 0.61,
        sustainSec: 2,
        needSustainSec: 2,
        spotGapBp: 5.4,
        spotConfirmed: true,
        stageNote: "优势达标 2/2s · 准备直吃",
      },
      twapLockedSec: 51,
      twapLockedPct: 85.0,
      twapKnown: 70000,
      spotUsd: 70038,
      sourceUsed: "coinbase",
      side: 1,
      rawSide: 1,
      zPre: null,
      probSpot: 0.61,
      probPosterior: 0.61,
      needProb: null,
      priorLosses: 0,
      veto: null,
      route: "fok",
      routeReason: "booklead_fav_spot_ok · booklead_fok_ready",
      bestAsk: 0.61,
      vwapAsk: 0.61,
      depthUsd: 260,
      netEvCents: null,
      limitPrice: 0.63,
      prewarmed: true,
      readyToFire: true,
    },
    prewarm: {
      slotT: 1800000300,
      slotEndT: 1800000600,
      ready: true,
      conditionId: "0x" + "cd".repeat(32),
      upTokenId: "1",
      downTokenId: "2",
      version: "v2",
      tickSize: 0.01,
      minOrderSize: 5,
      negRisk: false,
      feeRate: 0.05,
      feeExponent: 1,
      acceptingOrders: true,
      bookConnected: true,
      bookReady: true,
      bookAgeMs: 25,
      up: null,
      down: null,
      accountCheckedAgeMs: null,
      balanceUsd: null,
      allowanceOk: false,
      closeOnly: null,
      country: null,
      clockSynced: true,
      clockDriftMs: 2,
      clockRttMs: 10,
      keepAliveWarm: true,
      warmedInMs: 35,
      issues: [],
    },
    ladder: {
      status: "ready",
      currentStep: 1,
      currentStakeUsd: 10,
      lastOrderId: null,
      lastSlotT: null,
      lastStep: null,
      lastOutcome: null,
      reason: "初始就绪 · 第 1 档",
    },
    risk: {
      dailySpentUsd: 0,
      dailyRealizedPnlUsd: 0,
      openExposureUsd: 0,
      consecutiveLosses: 0,
      execPriorTier: 0,
      lastMissDir: 0,
      dailyLossTripped: false,
      streakBrakeTripped: false,
      killSwitched: false,
      killSwitchReason: null,
    },
    latency: {
      sampleCount: 0,
      localP50Ms: null,
      localP95Ms: null,
      localP99Ms: null,
      clobRttP50Ms: null,
      zeroRestCompliant: true,
    },
    orders: [],
    events: [],
    stats: {
      totalOrders: 0,
      filledOrders: 0,
      settledOrders: 0,
      wins: 0,
      losses: 0,
      winRatePct: null,
      realizedPnlUsd: 0,
      totalFeesUsd: 0,
    },
  });
  const html = renderToStaticMarkup(
    <QueryClientProvider client={cache}>
      <LiveConsole now={server.since + 87060} />
    </QueryClientProvider>,
  );
  for (const phrase of [
    "BookLead20s 优势开局预设",
    "booklead-balanced",
    "booklead-pure",
    "booklead-pure-20s",
    "防抖 2/2s",
    "最小卖价差",
    "健康点差上限",
  ]) {
    expect(html).toContain(phrase);
  }
  expect(html).not.toContain("underdog-pure");
  expect(html).not.toContain("dog_ctrl_user");
  cache.clear();
});

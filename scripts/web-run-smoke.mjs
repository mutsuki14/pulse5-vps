// Offline SSR & interactive contract smoke test for the clean-slate LiveConsole v3.0 UI.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { writeFileSync, unlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
process.chdir(root);

const output = await build({
  absWorkingDir: root,
  stdin: {
    contents: `
      export { default as LiveConsole } from "./client/src/LiveConsole.tsx";
      export { DEFAULT_LIVE_CONFIG, LIVE_ENGINE_VERSION, defaultLadderState } from "./shared/live-v3.ts";
      export { liveEngineKey } from "./client/src/lib/liveApi.ts";
    `,
    resolveDir: root,
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "node24",
  jsx: "automatic",
  external: ["react", "react-dom", "react-dom/server", "@tanstack/react-query", "lucide-react"],
  plugins: [
    {
      name: "ignore-css",
      setup(b) {
        b.onResolve({ filter: /\.css$/ }, ({ path }) => ({ path, namespace: "css" }));
        b.onLoad({ filter: /.*/, namespace: "css" }, () => ({ contents: "" }));
      },
    },
  ],
});

const tmp = new URL("./live-console-smoke-" + process.pid + ".mjs", import.meta.url);
writeFileSync(tmp, output.outputFiles[0].contents);
try {
  const { LiveConsole, DEFAULT_LIVE_CONFIG, LIVE_ENGINE_VERSION, defaultLadderState, liveEngineKey } =
    await import(tmp.href);
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");

  // 1. Hosted mode shows VPS-only architecture notice.
  globalThis.document = { querySelector: () => null };
  const qcHosted = new QueryClient();
  const hostedHtml = renderToStaticMarkup(
    React.createElement(
      QueryClientProvider,
      { client: qcHosted },
      React.createElement(LiveConsole, { now: 1800000280 }),
    ),
  );
  assert.match(hostedHtml, /Live Engine v3 仅在本地 \/ Linux VPS 运行/);

  // 2. Self-host mode renders full next-slot prediction, prewarm badges, feed matrix,
  // responsive accessible table & native <dialog> Kill-Switch + Live Auth modals.
  globalThis.document = {
    querySelector: (sel) => (sel.includes("pulse-private") ? { getAttribute: () => "1" } : null),
  };
  const qc = new QueryClient();
  qc.setQueryData(liveEngineKey, {
    version: LIVE_ENGINE_VERSION,
    nowMs: 1800000298000,
    phase: "running",
    executionMode: "paper",
    paused: false,
    message: "模拟/影子引擎 v3 运行中",
    config: DEFAULT_LIVE_CONFIG,
    wallet: { owner: null, wallet: null, sessionAddress: null, validUntil: null, authorized: false },
    signalHub: {
      running: true,
      usable: true,
      activeSource: "coinbase",
      spotUsd: 50120.5,
      basisBp: 12.4,
      crossReturnDiffBp: 1.1,
      contextBarsReady: true,
      contextLastBarT: 1800000240,
      contextSource: "coinbase",
      healthyUsdCount: 2,
      sources: [
        { id: "coinbase", label: "Coinbase BTC-USD", role: "primary_usd", connected: true, status: "healthy", price: 50120.5, lastTickAgeMs: 42, reconnects: 0, zombieKills: 0, basisBp: null },
        { id: "kraken", label: "Kraken BTC/USD", role: "backup_usd", connected: true, status: "healthy", price: 50121.0, lastTickAgeMs: 110, reconnects: 0, zombieKills: 0, basisBp: null },
        { id: "binance_1s", label: "Binance BTCUSDT 1s", role: "basis_fallback", connected: true, status: "healthy", price: 50182.7, lastTickAgeMs: 85, reconnects: 0, zombieKills: 0, basisBp: 12.4 },
      ],
      reason: "活跃主源：Coinbase BTC-USD",
    },
    trngStatus: {
      running: true,
      tianjinForecastMaxTempC: 0.5,
      tianjinTempMinC: -10.9,
      tianjinCurrentTempC: -2.9,
      tianjinHumidityPct: 13,
      weatherSource: "open-meteo",
      weatherForecastDateBjt: "2027-01-01",
      weatherUpdatedAtMs: 1800000200000,
      drandRound: 35333914,
      drandSource: "drand-quicknet",
      drandUpdatedAtMs: 1800000290000,
      btcBlockHeight: 982614,
      btcTipSource: "mempool.space",
      btcTipUpdatedAtMs: 1800000280000,
      activeSourceCount: 7,
      activeSources: ["os-csprng-256bit"],
    },
    nextSlot: {
      signalEngine: "v24",
      slotT: 1800000300,
      slotEndT: 1800000600,
      nowMs: 1800000298000,
      secondsToOpen: 2,
      stage: "actionable",
      twapLockedSec: 58,
      twapLockedPct: 96.7,
      twapKnown: 50085.2,
      spotUsd: 50120.5,
      sourceUsed: "coinbase",
      side: 1,
      rawSide: 1,
      zPre: 0.62,
      probSpot: 0.724,
      probPosterior: 0.691,
      needProb: 0.64,
      priorLosses: 0,
      veto: null,
      route: "fok",
      routeReason: "preopen_fok_ok",
      bestAsk: 0.65,
      vwapAsk: 0.652,
      depthUsd: 320,
      netEvCents: 2.75,
      limitPrice: 0.7,
      prewarmed: true,
      readyToFire: true,
    },
    prewarm: {
      slotT: 1800000300,
      slotEndT: 1800000600,
      ready: true,
      conditionId: "0x" + "ab".repeat(32),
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
      bookAgeMs: 65,
      up: { assetId: "11", bestBid: 0.64, bestAsk: 0.65, top3AskDepthUsd: 320, bids: [], asks: [], updatedAtMs: 1800000297935 },
      down: { assetId: "22", bestBid: 0.34, bestAsk: 0.36, top3AskDepthUsd: 290, bids: [], asks: [], updatedAtMs: 1800000297935 },
      accountCheckedAgeMs: null,
      balanceUsd: null,
      allowanceOk: false,
      closeOnly: null,
      country: "NZ",
      clockSynced: true,
      clockDriftMs: 8,
      clockRttMs: 24,
      keepAliveWarm: true,
      warmedInMs: 112,
      issues: [],
    },
    ladder: defaultLadderState(DEFAULT_LIVE_CONFIG),
    risk: {
      dailySpentUsd: 25,
      dailyRealizedPnlUsd: 12.4,
      openExposureUsd: 0,
      consecutiveLosses: 0,
      execPriorTier: 0,
      lastMissDir: 0,
      dailyLossTripped: false,
      streakBrakeTripped: false,
      killSwitched: false,
      killSwitchReason: null,
    },
    latency: { sampleCount: 12, localP50Ms: 0.6, localP95Ms: 1.1, localP99Ms: 1.4, clobRttP50Ms: 32, zeroRestCompliant: true },
    orders: [],
    events: [],
    stats: { totalOrders: 1, filledOrders: 1, settledOrders: 1, wins: 1, losses: 0, winRatePct: 100, realizedPnlUsd: 12.4, totalFeesUsd: 0.45 },
  });
  const html = renderToStaticMarkup(
    React.createElement(
      QueryClientProvider,
      { client: qc },
      React.createElement(LiveConsole, { now: 1800000298 }),
    ),
  );
  for (const expected of [
    "Live Engine v3.7.0",
    "连续轮次结算判定",
    "当前生效档位",
    "信号引擎选择",
    "LowStreak-20D",
    "TianjinTRNG",
    "当前第 1/8 档",
    "八档本金设置",
    "第 8 档",
    "v3-cycle-after-eight",
    "<th scope=\"col\">引擎</th>",
    "<th scope=\"col\">档位</th>",
    "热路径 0 阻塞 REST",
    "T-2s",
    "58/60s (96.7%)",
    "Coinbase BTC-USD",
    "Kraken BTC/USD",
    "Binance BTCUSDT 1s",
    "role=\"region\"",
    "aria-labelledby=\"v3-orders-caption\"",
    "<dialog",
    "Kill-Switch",
    "策略预设、八档本金与硬风控",
  ]) {
    assert.ok(html.includes(expected), "Missing UI element: " + expected);
  }
  assert.ok(!html.includes("T1纯FOK回落"), "Removed V2.2-T1 fallback copy must not appear");
  assert.ok(!html.includes("V2.2"), "Removed V2.2 copy must not appear in LiveConsole");
  assert.ok(!html.includes('role="dialog"'), "Native <dialog> must not carry redundant role=dialog");
  assert.ok(!html.includes('aria-modal="true"'), "Native <dialog> must not carry manual aria-modal");
  console.log("Web Console v3 smoke passed: hosted notice + full pre-open prediction + responsive table + native <dialog>");
} finally {
  unlinkSync(tmp);
}

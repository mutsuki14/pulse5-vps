// Linux entry point. The private admin gateway and the automatic trader share
// one process and one SQLite directory lock. No interactive terminal is needed.
import { once } from "node:events";
import { chmodSync, existsSync, lstatSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { createLocalServer, localKey, lockDirectory } from "./local.mjs";
import { openVault, streamCredentials } from "./vault.mjs";
import { createPushPlus } from "./pushplus.mjs";
import { openDatabase } from "./sqlite.mjs";
import {
  createBackground,
  createBoundaryMonitor,
  runStats,
} from "./background.mjs";
import worker from "./worker.mjs";
import { updateCommand } from "./update-client.mjs";

async function start() {
  process.umask(0o077);
  const app = dirname(fileURLToPath(import.meta.url));
  process.chdir(app);
  const root = resolve(process.env.PULSE_DATA_DIR || "/var/lib/pulse5");
  const port = Number(process.env.PULSE_PORT || 8787);
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw Error("Port");
  const allowSigner = process.env.PULSE_RECOVER_SIGNER ?? "1";
  if (!["0", "1"].includes(allowSigner)) throw Error("Mode");
  const recoverSigner = allowSigner === "1";
  const { key } = localKey(root);
  const lock = await lockDirectory(root);
  if (!lock) throw Error("Duplicate instance");
  const dir = join(root, ".pulse");
  const file = join(dir, "local.sqlite");
  if (existsSync(file) && !lstatSync(file).isFile()) throw Error("Database");
  const db = openDatabase(file);
  const vault = openVault(
    dir,
    join(process.env.CREDENTIALS_DIRECTORY || "/etc/pulse5", "recovery.key"),
  );
  const execution = vault("execution");
  // Diagnostics are optional. An unreadable history must not block recovery.
  let history;
  try {
    history = vault("openings");
  } catch {
    console.error("开局诊断暂时仅保留在内存中。");
  }
  const push = createPushPlus(vault("pushplus"));
  const since = Math.floor(Date.now() / 1000);
  async function manage(input, update = false) {
    if (update) return updateCommand(input);
    try {
      const status = await push.command(input);
      return Response.json({ since, recoverSigner, push: status });
    } catch (e) {
      return Response.json({ error: e.message }, { status: 400 });
    }
  }
  let controller;
  const listener = () =>
    createLocalServer(
      worker,
      app,
      db,
      key,
      null,
      () => ({
        get active() {
          return controller?.active ?? true;
        },
        get healthy() {
          return controller?.healthy ?? true;
        },
        stop() {
          controller?.stop();
        },
        handle(input) {
          return (
            controller?.handle(input) ?? new Response(null, { status: 503 })
          );
        },
      }),
      manage,
    );
  const server = listener();
  // Bind before restoring. A port conflict must never start a second trader.
  server.listen({ host: "127.0.0.1", port, exclusive: true });
  await once(server, "listening");
  let bridge;
  if (process.env.RUNTIME_DIRECTORY) {
    // The public gateway uses only this socket, never an unverified TCP
    // listener. A failure here does not prevent local access or recovery.
    const path = join(process.env.RUNTIME_DIRECTORY, "console.sock");
    try {
      if (existsSync(path) && lstatSync(path).isSocket()) unlinkSync(path);
      bridge = listener();
      bridge.listen(path);
      await once(bridge, "listening");
      chmodSync(path, 0o660);
    } catch {
      if (bridge?.listening) bridge.close();
      console.error("公网管理服务连接失败，本机服务继续运行。");
    }
  }
  const stopFile = join(dir, "stop.request");
  const clearStop = () => {
    execution.save(null);
    unlinkSync(stopFile);
  };
  if (existsSync(stopFile)) clearStop();
  let boundary, store;
  try {
    store = vault("boundary");
  } catch {
    /* use memory */
  }
  try {
    boundary = createBoundaryMonitor({
      store,
      credentials: streamCredentials(root),
      alert: () =>
        push.notify("alert", "结算预判与官方结果不一致，实盘仍按官方结果定档"),
    });
  } catch {
    console.error("结算预判模拟暂不可用。");
  }
  controller = createBackground(
    db,
    {},
    {
      load: execution.load,
      history,
      boundary,
      prewarm: true,
      clock: true,
      save(data) {
        if (data !== null && existsSync(stopFile)) throw Error("Stop pending");
        execution.save(data);
      },
      notify: push.notify,
      allowSigner: recoverSigner,
    },
  );
  push.notify("service", "VPS 服务已启动，正在核对后台任务。");
  // Independent of the trading loop. Disabled subscriptions skip the query.
  const digest = () => void push.reportDaily((end) => runStats(db, 1, end));
  const dailyTimer = setInterval(digest, 60_000);
  dailyTimer.unref();
  digest();
  let closing = false,
    watchdog;
  const halt = () => {
    if (closing) return;
    controller.stop();
    if (existsSync(stopFile)) {
      try {
        clearStop();
      } catch {
        console.error("急停记录待核对，请检查数据目录。");
      }
    }
    console.log("已阻止新的自动提交。");
  };
  process.on("SIGUSR2", halt);
  const poll = setInterval(() => {
    if (existsSync(stopFile)) halt();
  }, 1000);
  const shutdown = () => {
    if (closing) return;
    closing = true;
    clearInterval(poll);
    clearInterval(dailyTimer);
    clearInterval(watchdog);
    boundary?.close();
    push.close();
    bridge?.close();
    // Restart is distinct from the operator's Stop action.
    try {
      controller.shutdown();
    } catch {
      console.error("无法保存停机状态，请检查存储。");
      process.exitCode = 1;
    }
    server.close(() => {
      db.close();
      lock.close();
      process.exit(process.exitCode || 0);
    });
    setTimeout(() => process.exit(1), 12000).unref();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  if (process.env.NOTIFY_SOCKET && process.env.WATCHDOG_USEC) {
    // Ping only after serving an actual request and reading the database.
    let checking = false;
    watchdog = setInterval(async () => {
      if (checking || closing) return;
      checking = true;
      try {
        const response = await fetch(
          "http://127.0.0.1:" + port + "/_pulse/health",
          { redirect: "error", signal: AbortSignal.timeout(5000) },
        );
        if (response.ok && (await response.json()).ok === true && !closing)
          execFile(
            "/usr/bin/systemd-notify",
            ["WATCHDOG=1"],
            { timeout: 4000 },
            (e) => {
              if (e) console.error("服务心跳未送达。");
            },
          );
      } catch {
        console.error("本机健康检查未通过。");
      } finally {
        checking = false;
      }
    }, 20000);
  }
  console.log("Pulse5 管理服务已就绪，仅监听 127.0.0.1:" + port + "。");
}
start().catch(() => {
  console.error("Pulse5 启动失败。请核对端口、单实例锁、服务凭据及数据目录。");
  process.exit(1);
});

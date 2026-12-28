// Root-owned service on a private socket, never a web listener. Only a fixed
// set of commands and exact, pre-checked release identities cross the boundary.
import { createServer } from "node:net";
import {
  chmodSync,
  chownSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { newer, validateTarget } from "./update-source.mjs";
const run = promisify(execFile);
const root = "/var/lib/pulse5-update";
const version = () =>
  readFileSync("/opt/pulse5/current/app/VERSION", "utf8").trim();
const socket = "/run/pulse5-update/manager.sock";
const scripts = "/usr/local/lib/pulse5/";
const now = () => Math.floor(Date.now() / 1000);
const failed = {
  40: "GitHub 连接失败，请检查服务器网络后重试。",
  41: "GitHub 暂时限制了访问，请稍后重试。",
  42: "GitHub 的版本已变化，请重新检查后再确认。",
  43: "更新包、文件结构或校验值不匹配，已取消更新。",
  44: "GitHub 版本信息无效或文件过大。",
  45: "新版本涉及数据库结构变更，请查看发布说明并从终端升级。",
  46: "无法切换服务，请在服务器上核对 pulse5 status 和 pulse5 logs。",
  47: "自动回退未完成，请立即核对服务器状态和交易记录。",
  48: "备份未完成，已恢复原服务。请检查磁盘空间。",
  73: "服务器上有另一个安装或配置任务，请稍后重试。",
};

export function createManager({ current, check, apply, save, initial }) {
  let state =
    initial?.current === current()
      ? initial
      : { phase: "idle", current: current() };
  let busy = false,
    lastCheck = -Infinity;
  function change(phase, attrs = {}) {
    state = { ...state, current: current(), phase, updatedAt: now(), ...attrs };
    save(state);
  }
  async function perform(action, target) {
    try {
      if (action === "check") {
        const latest = await check();
        if (!validateTarget(latest) || typeof latest.notes !== "string")
          throw Error();
        change(newer(latest.version, current()) ? "available" : "current", {
          latest,
          checkedAt: now(),
        });
      } else {
        const code = await apply(target, (phase) => change(phase));
        if (code === 0 && current() === target.version)
          change("success", { message: "版本已更新，配置和交易记录已保留。" });
        else if (code === 49)
          change("rolledBack", {
            message: "新版启动检查未通过，已切回原版本。",
          });
        else
          change("failed", {
            message: failed[code] ?? "未能更新，请查看服务器日志。",
          });
      }
    } catch (e) {
      change("failed", {
        message: failed[e.code] ?? "检查或更新未完成，请稍后重试。",
      });
    } finally {
      busy = false;
    }
  }
  return (input) => {
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      !["check", "status", "apply"].includes(input.op) ||
      Object.keys(input).length !== (input.op === "apply" ? 4 : 1)
    )
      return { error: "无效的更新命令。" };
    if (input.op === "status") return state;
    if (busy) return { error: "正在处理上次请求，请稍后查看状态。" };
    const target = state.latest;
    if (input.op === "apply") {
      if (
        state.phase !== "available" ||
        !validateTarget(input) ||
        !validateTarget(target) ||
        !["version", "commit", "sha256"].every((k) => input[k] === target[k]) ||
        !newer(target.version, current()) ||
        now() - state.checkedAt > 1800
      )
        return { error: "请重新检查 GitHub 最新版本后确认更新。" };
    } else {
      if (performance.now() - lastCheck < 10000)
        return { error: "刚刚已检查，请在 10 秒后重试。" };
      lastCheck = performance.now();
      state = {};
    }
    busy = true;
    change(input.op === "check" ? "checking" : "queued", {
      message: undefined,
    });
    setImmediate(() => void perform(input.op, target));
    return state;
  };
}

function launch(args, progress = () => {}) {
  return new Promise((resolve, reject) => {
    const job = spawn("/bin/bash", [scripts + "update-apply.sh", ...args], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    job.on("error", reject);
    let buffer = "";
    job.stdout.setEncoding("utf8");
    job.stdout.on("data", (data) => {
      const lines = (buffer + data).split("\n");
      buffer = lines.pop();
      for (const line of lines)
        if (["downloading", "backup", "switching"].includes(line))
          progress(line);
    });
    job.on("close", (code) => resolve(code));
  });
}

async function start() {
  process.umask(0o077);
  const id = (flag, user) =>
    Number(execFileSync("id", [flag, user], { encoding: "utf8" }).trim());
  const uid = id("-u", "pulse5"),
    low = id("-u", "nobody"),
    group = id("-g", "nobody");
  if (!uid || !low || !group) throw Error("user");
  const file = root + "/state.json";
  const save = (data) => {
    writeFileSync(file + ".tmp", JSON.stringify(data), {
      mode: 0o600,
      flush: true,
    });
    renameSync(file + ".tmp", file);
  };
  let initial;
  try {
    initial = JSON.parse(readFileSync(file, "utf8"));
  } catch {}
  const unfinished = [
    "checking",
    "queued",
    "downloading",
    "backup",
    "switching",
  ].includes(initial?.phase);
  if (existsSync(root + "/transaction") || unfinished) {
    // Wait for any surviving job to relinquish its lock before reconciliation.
    const code = await launch(["recover"]);
    if (code === 73) throw Error("busy");
    const current = version();
    const ok =
      code === 0 &&
      initial?.latest?.version === current &&
      initial?.phase === "switching";
    initial = {
      current,
      updatedAt: now(),
      phase: code === 49 ? "rolledBack" : ok ? "success" : "failed",
      message:
        code === 49
          ? "上次更新中断，已恢复原版本。"
          : ok
            ? "更新已完成。"
            : (failed[code] ?? "上次操作中断，请重新检查。"),
    };
    save(initial);
  }
  const dispatch = createManager({
    current: version,
    initial,
    save,
    async check() {
      const r = await run(
        process.execPath,
        [scripts + "update-transfer.mjs", "check"],
        { uid: low, gid: group, timeout: 25000, maxBuffer: 16384 },
      );
      return JSON.parse(r.stdout);
    },
    apply: (t, report) =>
      launch(["apply", t.version, t.commit, t.sha256], report),
  });
  const server = createServer((conn) => {
    let line = "";
    conn.setTimeout(5000, () => conn.destroy());
    conn.on("error", () => {});
    conn.setEncoding("utf8");
    conn.on("data", (part) => {
      line += part;
      if (line.length > 1024) return conn.destroy();
      if (!line.includes("\n")) return;
      conn.pause();
      try {
        conn.end(JSON.stringify(dispatch(JSON.parse(line))));
      } catch {
        conn.end(JSON.stringify({ error: "更新服务无法处理请求。" }));
      }
    });
  });
  server.maxConnections = 24;
  rmSync(socket, { force: true });
  server.listen(socket, () => {
    chownSync(socket, uid, -1);
    chmodSync(socket, 0o600);
  });
}
if (import.meta.main)
  start().catch(() => {
    console.error("更新服务启动失败，请检查凭据、运行目录及更新锁。");
    process.exitCode = 1;
  });

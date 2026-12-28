// Only the authenticated Linux controller can use the local updater socket.
import { createConnection } from "node:net";
import { readFileSync } from "node:fs";
const current = readFileSync(
  new URL("./VERSION", import.meta.url),
  "utf8",
).trim();

function exchange(input) {
  return new Promise((resolve, reject) => {
    const conn = createConnection("/run/pulse5-update/manager.sock");
    let body = "";
    conn.setEncoding("utf8");
    conn.setTimeout(4000, () => conn.destroy(Error("timeout")));
    conn.on("error", reject);
    conn.once("connect", () => conn.write(JSON.stringify(input) + "\n"));
    conn.on("data", (part) => {
      body += part;
      if (body.length > 8192) conn.destroy(Error("size"));
    });
    conn.once("end", () => {
      try {
        resolve(JSON.parse(body));
      } catch (e) {
        reject(e);
      }
    });
  });
}

export async function updateCommand(input) {
  const apply = input?.op === "apply";
  if (
    !input ||
    !["status", "check", "apply"].includes(input.op) ||
    Object.keys(input).length !== (apply ? 4 : 1) ||
    (apply &&
      !(
        ["version", "commit", "sha256"].every(
          (k) => typeof input[k] === "string",
        ) &&
        /^[0-9a-f]{40}$/.test(input.commit) &&
        /^[0-9a-f]{64}$/.test(input.sha256) &&
        /^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(input.version)
      ))
  ) {
    return Response.json({ error: "更新请求无效。" }, { status: 400 });
  }
  try {
    const result = await exchange(input);
    if (result?.error)
      return Response.json({ error: result.error }, { status: 409 });
    if (!result?.phase) throw Error("empty");
    return Response.json(result);
  } catch {
    return Response.json({
      current,
      phase: "unavailable",
      message: "无法连接本机更新服务，请检查 pulse5-update 状态。",
    });
  }
}

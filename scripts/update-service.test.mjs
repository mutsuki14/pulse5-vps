import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as next } from "node:timers/promises";
import { createManager } from "../linux/update-service.mjs";
const target = {
  version: "1.4.1",
  commit: "1".repeat(40),
  sha256: "2".repeat(64),
};
const action = { op: "apply", ...target };
const release = { ...target, notes: "优化监控" };
const check = { op: "check" },
  status = { op: "status" };
function setup(overrides = {}) {
  let current = "1.4.0";
  const states = [];
  const command = createManager({
    current: () => current,
    check: async () => release,
    apply: async (release, progress) => {
      progress("downloading");
      progress("backup");
      progress("switching");
      current = release.version;
      return 0;
    },
    save: (state) => states.push(state.phase),
    ...overrides,
  });
  return { command, states };
}
test("requires a fresh check and pins the exact displayed release", async () => {
  const { command, states } = setup();
  assert(command(action).error);
  assert(command({ ...check, url: "https://example.com" }).error);
  assert.equal(command(check).phase, "checking");
  assert(command(check).error);
  await next();
  assert.equal(command(status).phase, "available");
  for (const field of ["version", "commit", "sha256"])
    assert(command({ ...action, [field]: "0" }).error);
  assert(command({ ...action, cmd: "date" }).error);
  assert.equal(command(action).phase, "queued");
  assert(command(action).error);
  await next();
  assert.equal(command(status).phase, "success");
  assert.equal(command(status).current, "1.4.1");
  assert(command(action).error);
  assert.deepEqual(states, [
    "checking",
    "available",
    "queued",
    "downloading",
    "backup",
    "switching",
    "success",
  ]);
});
test("rejects stale, same-version and older bundles", async () => {
  for (const version of ["1.3.99", "1.4.0"]) {
    const { command } = setup({ check: async () => ({ ...release, version }) });
    command(check);
    await next();
    assert.equal(command(status).phase, "current");
    assert(command({ ...action, version }).error);
  }
  const { command } = setup({
    initial: {
      current: "1.4.0",
      latest: release,
      checkedAt: 1,
      phase: "available",
    },
  });
  assert(command(action).error);
});
test("errors do not leak command output or launch unconfirmed updates", async () => {
  const { command } = setup({
    check: async () => {
      throw Error("private output");
    },
  });
  command(check);
  await next();
  assert.equal(command(status).phase, "failed");
  assert(!JSON.stringify(command(status)).includes("private output"));
  assert(command(action).error);
});
test("tracks rollback, lock conflict, and failed integrity checks", async () => {
  for (const code of [49, 73, 43, 42, 45, 47, 48]) {
    const { command } = setup({ apply: async () => code });
    command(check);
    await next();
    command(action);
    await next();
    assert.equal(command(status).phase, code === 49 ? "rolledBack" : "failed");
    assert.equal(command(status).current, "1.4.0");
    assert(command(action).error);
  }
});

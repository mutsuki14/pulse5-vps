import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { createPushPlus } from "./pushplus.mjs";

const token = "1".repeat(32);
const config = {
  token,
  enabled: true,
  service: true,
  trade: true,
  alert: true,
};
const boot = "VPS 服务已启动，正在核对后台任务。";
const trade = "自动订单已成交，等待结算";
const alert = "交易数据暂不可用，等待恢复";
const ok = () => Response.json({ code: 200, data: "serial-" + token });
function fixture(t, fetch = ok, initial = config) {
  t.mock.timers.enable({
    apis: ["setTimeout", "Date"],
    now: Date.parse("2026-12-26T12:00:00Z"),
  });
  const calls = [];
  let stored = initial;
  const services = [];
  const open = (overrides = {}) => {
    const service = createPushPlus({
      load: () => stored,
      save: (next) => {
        stored = next;
      },
      fetch: (url, opts) => {
        calls.push({ url, ...opts });
        return fetch(url, opts);
      },
      ...overrides,
    });
    services.push(service);
    return service;
  };
  t.after(() => services.forEach((service) => service.close()));
  async function tick(ms = 0) {
    t.mock.timers.tick(ms);
    await flush();
  }
  return { service: open(), open, calls, tick, stored: () => stored };
}

test("approved pause, resumption, reconciliation and missed opening events reach the selected channel", async (t) => {
  const { service, calls, tick } = fixture(t);
  for (const [kind, text] of [
    ["service", "已暂停新单，保留交易会话"],
    ["service", "已确认继续，从下一场执行"],
    ["service", "后台已恢复，仍暂停新单"],
    ["trade", "对账已确认成交，等待官方结算"],
    ["alert", "本场有信号，技术核验未通过，请查看开局诊断"],
    ["alert", "订单仍需人工核对，请检查成交与档位"],
    ["alert", "对账确认未成交，请核对下一档"],
    ["alert", "结算预判与官方结果不一致，实盘仍按官方结果定档"],
    ["alert", "预留进度与账本不一致，请核对累计额度"],
    ["alert", "VPS 时钟持续偏移，请检查系统自动校时"],
    ["alert", "VPS 对时连续失败，请检查时间接口"],
    ["service", "VPS 对时检查已恢复"],
    ["alert", "开局调度持续延迟，请检查 VPS 负载与时钟"],
    ["service", "开局调度已恢复"],
  ]) {
    service.notify(kind, text);
    await tick(11000);
    assert.ok(JSON.parse(calls.at(-1).body).content.includes(text));
  }
  assert.equal(calls.length, 14);
});

test("setup, unchanged token, categories, disabled test and clear never disclose credentials", async (t) => {
  const { service: s, calls, tick, stored } = fixture(t, ok, null);
  assert.deepEqual(s.status(), {
    configured: false,
    service: true,
    trade: true,
    alert: true,
    enabled: false,
  });
  await assert.rejects(s.command({ op: "test" }), /请先保存/);
  s.notify("service", boot);
  await tick();
  assert.equal(calls.length, 0);
  const state = await s.command({ op: "save", ...config, enabled: false });
  assert.equal(state.configured, true);
  assert.ok(!JSON.stringify(state).includes(token));
  s.notify("trade", trade);
  await tick();
  assert.equal(calls.length, 0);
  const result = await s.command({ op: "test" });
  assert.match(result.lastResult, /已受理/);
  assert.equal(result.lastAt, Date.now() / 1000);
  assert.ok(!JSON.stringify(result).includes(token));
  const req = calls[0],
    body = JSON.parse(req.body);
  assert.equal(req.url, "https://www.pushplus.plus/send");
  assert.equal(req.method, "POST");
  assert.equal(req.redirect, "error");
  assert.equal(req.headers["Content-Type"], "application/json");
  assert.equal(body.token, token);
  assert.equal(body.template, "txt");
  assert.equal(body.channel, "wechat");
  assert.match(body.title, /测试/);
  assert.doesNotMatch(body.content, new RegExp(token));
  await s.command({
    op: "save",
    enabled: true,
    alert: false,
    trade: true,
    service: true,
  });
  assert.equal(stored().token, token);
  s.notify("alert", alert);
  s.notify("other", trade);
  s.notify("trade", trade);
  await tick(10000);
  assert.equal(calls.length, 2);
  assert.match(JSON.parse(calls[1].body).content, /已成交/);
  await s.command({ op: "clear" });
  assert.equal(stored(), null);
  assert.equal(s.status().configured, false);
  s.notify("service", boot);
  await tick(60000);
  assert.equal(calls.length, 2);
});
test("malformed settings, data corruption and disk errors are safe", async (t) => {
  const { service: s, open, stored } = fixture(t);
  for (const input of [
    null,
    [],
    { op: "clearX" },
    ...[
      "",
      "123",
      "0x" + "a".repeat(40),
      "a".repeat(64),
      "含空格 " + token,
      {},
      false,
    ].map((token) => ({ op: "save", ...config, token })),
    { op: "save", ...config, enabled: "yes" },
  ])
    await assert.rejects(s.command(input), (e) => !e.message.includes(token));
  assert.deepEqual(stored(), config);
  const bad = () => {
    throw Error(token);
  };
  const unreadable = open({ load: bad });
  assert.equal(unreadable.status().configured, false);
  assert.match(unreadable.status().lastResult, /无法读取/);
  const unwritable = open({ save: bad });
  await assert.rejects(unwritable.command({ op: "clear" }), /无法保存/);
  assert.equal(unwritable.status().configured, true);
  assert.ok(!JSON.stringify(unreadable.status()).includes(token));
});
test("arbitrary upstream data never leaves the server or appears in the result", async (t) => {
  const {
    service: s,
    calls,
    tick,
  } = fixture(t, () => Response.json({ code: 999, msg: token, data: token }));
  s.notify("alert", "exception " + token);
  s.notify("alert", "different private string");
  await tick();
  const { token: auth, ...out } = JSON.parse(calls[0].body);
  assert.equal(auth, token);
  assert.doesNotMatch(JSON.stringify(out), /exception|111111|private/);
  assert.doesNotMatch(JSON.stringify(s.status()), /111111/);
  assert.match(s.status().lastResult, /未受理/);
  await tick(300000);
  assert.equal(calls.length, 1);
});
test("sends in the background, throttles and coalesces repeated events", async (t) => {
  const { service: s, tick, calls } = fixture(t);
  for (let i = 0; i < 2000; i++) s.notify("alert", alert);
  s.notify("trade", trade);
  assert.equal(calls.length, 0);
  await tick();
  assert.equal(calls.length, 1);
  await tick(9999);
  assert.equal(calls.length, 1);
  await tick(1);
  assert.equal(calls.length, 2);
  s.notify("alert", alert);
  await tick(240000);
  assert.equal(calls.length, 2);
  s.notify("alert", alert);
  await tick();
  assert.equal(calls.length, 3);
});
test("retries temporary failures twice with backoff, then reports acceptance", async (t) => {
  let i = 0;
  const {
    service: s,
    tick,
    calls,
  } = fixture(t, () => {
    if (++i === 1) throw Error(token);
    if (i === 2) return new Response("busy", { status: 503 });
    return ok();
  });
  s.notify("service", boot);
  await tick();
  assert.match(s.status().lastResult, /暂不可用/);
  await tick(10000);
  await tick(19999);
  assert.equal(calls.length, 2);
  await tick(1);
  assert.equal(calls.length, 3);
  assert.match(s.status().lastResult, /已受理/);
  await tick(60000);
  assert.equal(calls.length, 3);
});
test("times out stalled delivery and stops retrying after three attempts", async (t) => {
  const {
    service: s,
    calls,
    tick,
  } = fixture(
    t,
    (_, opts) =>
      new Promise((_, reject) => {
        opts.signal.addEventListener("abort", () => reject(Error(token)));
      }),
  );
  s.notify("trade", trade);
  await tick();
  await tick(8000);
  assert.equal(calls[0].signal.aborted, true);
  assert.match(s.status().lastResult, /暂不可用/);
  for (const ms of [10000, 8000, 20000, 8000, 300000]) await tick(ms);
  assert.equal(calls.length, 3);
});
test("changing settings or closing cancels a pending test and queued messages", async (t) => {
  const {
    service: s,
    tick,
    calls,
  } = fixture(
    t,
    (_, opts) =>
      new Promise((_, reject) => {
        opts.signal.addEventListener("abort", () => reject(Error(token)));
      }),
  );
  const testResult = s.command({ op: "test" });
  await assert.rejects(s.command({ op: "test" }), /稍后/);
  s.notify("alert", alert);
  await s.command({ op: "clear" });
  assert.equal(calls[0].signal.aborted, true);
  await assert.rejects(testResult, /取消/);
  assert.equal(s.status().lastResult, undefined);
  await s.command({ op: "save", ...config });
  s.notify("trade", trade);
  s.close();
  await tick(60000);
  assert.equal(calls.length, 1);
});
test("restart storm dedupe survives restarts, with eventual boot notification", async (t) => {
  const { service: s, tick, open, calls } = fixture(t);
  s.notify("service", boot);
  await tick();
  s.close();
  const b = open();
  b.notify("service", boot);
  await tick(600000);
  assert.equal(calls.length, 1);
  b.notify("service", boot);
  await tick();
  assert.equal(calls.length, 2);
});
test("code 900 suspends requests until next UTC+8 day, even across restart", async (t) => {
  const {
    service: s,
    tick,
    calls,
    open,
  } = fixture(t, () => Response.json({ code: 900, data: token }));
  await assert.rejects(s.command({ op: "test" }), /受限/);
  const b = open();
  await tick(4 * 3600000 - 1);
  await assert.rejects(b.command({ op: "test" }), /受限/);
  assert.equal(calls.length, 1);
  await tick(1);
  await assert.rejects(b.command({ op: "test" }), /受限/);
  assert.equal(calls.length, 2);
});
test("code 903 requires new credentials, never retries invalid tokens", async (t) => {
  const {
    service: s,
    tick,
    calls,
  } = fixture(t, (_, req) =>
    JSON.parse(req.body).token === token
      ? Response.json({ code: 903, msg: token })
      : ok(),
  );
  await assert.rejects(s.command({ op: "test" }), /令牌无效/);
  await tick(120000);
  s.notify("alert", alert);
  await tick();
  assert.equal(calls.length, 1);
  await s.command({ op: "save", ...config, token: "B".repeat(32) });
  await s.command({ op: "test" });
  assert.equal(calls.length, 2);
});

test("a reboot reauthorization alert is not lost behind a boot notice, then is deduplicated across process restarts", async (t) => {
  const { service: s, open, tick, calls } = fixture(t);
  const text = "服务重启后需要原账户重新授权";
  s.notify("service", boot);
  s.notify("alert", text);
  await tick();
  await tick(10000);
  assert.equal(calls.length, 2);
  assert.ok(JSON.parse(calls[1].body).content.includes(text));
  s.close();
  const b = open();
  b.notify("service", boot);
  b.notify("alert", text);
  await tick(10000);
  assert.equal(calls.length, 2);
});
test("a push storage outage never interrupts execution and approved status contains no secrets", async (t) => {
  const { open, tick, calls } = fixture(t);
  const s = open({
    save: () => {
      throw Error(token);
    },
  });
  s.notify("service", boot);
  await tick();
  assert.equal(calls.length, 1);
  const result = await s.command({ op: "status" });
  assert.deepEqual(result, s.status());
  assert.doesNotMatch(JSON.stringify(result), /111111/);
});
test("a stale acknowledgement after token replacement cannot disable the new token", async (t) => {
  let respond;
  const { service: s, tick } = fixture(
    t,
    () =>
      new Promise((resolve) => {
        respond = resolve;
      }),
  );
  const prior = s.command({ op: "test" });
  await s.command({ op: "save", ...config, token: "B".repeat(32) });
  respond(Response.json({ code: 903 }));
  await assert.rejects(prior, /取消/);
  assert.equal(s.status().lastResult, undefined);
  await tick(10000);
  const valid = s.command({ op: "test" });
  respond(ok());
  await valid;
  assert.match(s.status().lastResult, /已受理/);
});

test("only allows fixed read-stage alerts and never forwards extra details", async (t) => {
  const { service, calls, tick } = fixture(t);
  for (const name of [
    "开局行情",
    "交易记录",
    "Polymarket 盘口",
    "地区查询",
    "账户核验",
  ]) {
    const text = name + "暂不可用，等待恢复";
    service.notify("alert", text);
    await tick(11000);
    assert.ok(calls.at(-1)?.body.includes(text));
    assert.ok(!calls.at(-1)?.body.includes("sensitive"));
  }
  assert.equal(calls.length, 5);
  service.notify("alert", "开局行情暂不可用，等待恢复 sensitive");
  await tick(11000);
  assert.ok(!calls.at(-1)?.body.includes("sensitive"));
  assert.ok(calls.at(-1)?.body.includes("请登录工作台核对"));
});

const dayEnd = Date.parse("2026-12-26T16:00:00Z") / 1000;
const toReport = (4 * 60 + 5) * 60_000;
const report = (end) => ({
  end,
  total: {
    attempts: 7,
    matched: 4,
    settled: 3,
    wins: 2,
    pending: 1,
    uncertain: 2,
    unfilled: 1,
    account: "private data",
    amount: 2027,
  },
});

test("daily report is opt-in, uses previous UTC+8 date at 00:05 and deduplicates across restarts", async (t) => {
  const { service, open, calls, tick, stored } = fixture(t);
  let reads = 0;
  function read(end) {
    reads++;
    return report(end);
  }
  await service.reportDaily(read);
  assert.equal(reads, 0);
  await assert.rejects(
    service.command({ op: "save", ...config, daily: "yes" }),
    /推送开关/,
  );
  const state = await service.command({ op: "save", ...config, daily: true });
  assert.equal(state.daily, true);
  await tick(toReport - 1);
  await service.reportDaily(read);
  assert.equal(reads, 0);
  await tick(1);
  await Promise.all([service.reportDaily(read), service.reportDaily(read)]);
  await service.reportDaily(read);
  service.notify("daily", "private data");
  await tick();
  assert.equal(reads, 1);
  assert.equal(calls.length, 1);
  assert.equal(stored().lastDailyEnd, dayEnd * 1000);
  assert.ok(!JSON.stringify(service.status()).includes("lastDailyEnd"));
  const body = JSON.parse(calls[0].body);
  assert.match(body.title, /自动执行日报/);
  assert.match(body.content, /2026-12-26（UTC\+8）/);
  assert.match(
    body.content,
    /预留 7 笔，已撮合 4 笔，未成交 1 笔，回执未明 2 笔/,
  );
  assert.match(body.content, /官方已结算 3 笔，命中 2 笔，待结算 1 笔/);
  assert.doesNotMatch(body.content, /private|2027|1111111/);
  service.close();
  const restarted = open();
  await restarted.command({ op: "save", ...config });
  assert.equal(restarted.status().daily, true);
  await restarted.reportDaily(read);
  await tick(60_000);
  assert.equal(calls.length, 1);
  assert.equal(reads, 1);
  await tick(86400_000);
  await restarted.reportDaily(read);
  await tick();
  assert.equal(reads, 2);
  assert.equal(calls.length, 2);
  assert.match(JSON.parse(calls[1].body).content, /2026-12-27（UTC\+8）/);
});

test("daily summary rejects unexpected counts, retrying after safe reads and a persisted guard", async (t) => {
  const { service, open, calls, tick } = fixture(t);
  await service.command({ op: "save", ...config, daily: true });
  service.close();
  await tick(toReport + 3 * 3600000);
  const broken = open({
    save() {
      throw Error("private error");
    },
  });
  await broken.reportDaily(report);
  await tick();
  assert.equal(calls.length, 0);
  assert.match(broken.status().lastResult, /无法保存/);
  broken.close();
  const restarted = open();
  for (const bad of ["private data", -1, 1.1, 289, undefined, 4]) {
    await restarted.reportDaily((end) => {
      const stats = report(end);
      stats.total.wins = bad;
      return stats;
    });
    await tick();
    assert.equal(calls.length, 0);
    assert.match(restarted.status().lastResult, /日报读取失败/);
  }
  await restarted.reportDaily(() => {
    throw Error("private error");
  });
  assert.doesNotMatch(JSON.stringify(restarted.status()), /private/);
  await restarted.reportDaily(report);
  await tick();
  assert.equal(calls.length, 1);
});

test("changing the token cancels a pending read and does not send old stats to a new recipient", async (t) => {
  const { service, calls, tick } = fixture(t);
  await service.command({ op: "save", ...config, daily: true });
  await tick(toReport);
  let release;
  const pending = service.reportDaily(
    (end) =>
      new Promise((resolve) => {
        release = () => resolve(report(end));
      }),
  );
  await service.command({
    op: "save",
    ...config,
    daily: true,
    token: "b".repeat(32),
  });
  release();
  await pending;
  await service.reportDaily(report);
  await tick();
  assert.equal(calls.length, 0);
  await service.command({ op: "save", ...config, enabled: false, daily: true });
  await tick(86400_000);
  await service.reportDaily(report);
  await tick();
  assert.equal(calls.length, 0);
});

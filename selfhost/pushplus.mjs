// VPS only. A private, bounded notification queue independent of the trading loop.
// Only audited descriptions and bounded daily counts can leave the server.
// Never forward exceptions, HTTP response bodies, account IDs or wallet details.
const labels = {
  service: "服务状态",
  alert: "异常提醒",
  trade: "交易动态",
  daily: "自动执行日报",
  test: "推送测试",
};
const events = {
  service: [
    "VPS 服务已启动，正在核对后台任务。",
    "自动执行已启动",
    "自动执行已停止",
    "已暂停新单，保留交易会话",
    "已确认继续，从下一场执行",
    "后台已恢复，仍暂停新单",
    "后台已恢复原任务",
    "交易核验已恢复",
    "VPS 对时检查已恢复",
    "开局调度已恢复",
    "已跨日，重新核验额度",
  ],
  alert: [
    "VPS 任务状态写入失败。请立即检查磁盘和后台任务。",
    "可用资金或额度不足，任务已停止",
    "今日额度不足，等待次日恢复",
    "授权失效，请使用原账户重新授权",
    "服务重启后需要原账户重新授权",
    "交易权限异常，等待恢复",
    "交易数据暂不可用，等待恢复",
    "开局行情暂不可用，等待恢复",
    "交易记录暂不可用，等待恢复",
    "Polymarket 盘口暂不可用，等待恢复",
    "地区查询暂不可用，等待恢复",
    "账户核验暂不可用，等待恢复",
    "VPS 时钟持续偏移，请检查系统自动校时",
    "VPS 对时连续失败，请检查时间接口",
    "开局调度持续延迟，请检查 VPS 负载与时钟",
    "任务记录保存失败，请检查服务器存储",
    "预留结果未确认，本场不重试",
    "预留进度与账本不一致，请核对累计额度",
    "本场有信号，技术核验未通过，请查看开局诊断",
    "订单仍需人工核对，请检查成交与档位",
    "挂单状态待核对，请检查平台订单和成交",
    "对账确认未成交，请核对下一档",
    "结算预判与官方结果不一致，实盘仍按官方结果定档",
  ],
  trade: [
    "自动订单已成交，等待结算",
    "挂单成交已核实，等待官方结算",
    "挂单已结束，确认零成交",
    "自动订单回执未确认，按已成交计算",
    "自动订单未成交，本场不重试",
    "对账已确认成交，等待官方结算",
    "上笔命中，回到首档",
    "上笔未命中，已更新档位",
  ],
};
const kinds = Object.keys(events);
const flags = ["enabled", ...kinds];
const defaults = { enabled: false, service: true, trade: true, alert: true };
const MINUTE = 60_000;
const SPACING = 10_000;
const DAY = 24 * 60 * MINUTE;
const UTC8 = 8 * 60 * MINUTE;
const midnight = () => Math.floor((Date.now() + UTC8) / DAY) * DAY - UTC8;
const due = (end) => Date.now() >= end + 5 * MINUTE;
function dailyText(stats, end) {
  const { attempts, matched, settled, wins, pending, uncertain, unfilled } =
    stats.total;
  // A UTC+8 day has 288 unique five-minute slots. Rebuild all text locally,
  // never accepting user text or interpolating fields of an upstream response.
  if (
    stats.end !== end / 1000 ||
    ![attempts, matched, settled, wins, pending, uncertain, unfilled].every(
      (count) => Number.isSafeInteger(count) && count >= 0 && count <= 288,
    ) ||
    attempts !== matched + uncertain + unfilled ||
    matched !== settled + pending ||
    wins > settled
  )
    throw Error("日报数据无效");
  const date = new Date(end - DAY + UTC8).toISOString().slice(0, 10);
  return [
    date + "（UTC+8）",
    `预留 ${attempts} 笔，已撮合 ${matched} 笔，未成交 ${unfilled} 笔，回执未明 ${uncertain} 笔。`,
    `已撮合中，官方已结算 ${settled} 笔，命中 ${wins} 笔，待结算 ${pending} 笔。`,
  ].join("\n");
}
// On a failing server both the boot notice and the recovery decision can
// repeat across process boundaries. Track the three separately so a reboot
// still sends the important re-authorization decision after the boot notice.
const restartEvents = [
  events.service[0],
  "后台已恢复原任务",
  "服务重启后需要原账户重新授权",
];
const LIMITED = "PushPlus 请求受限，次日再试";
const INVALID = "PushPlus 令牌无效，请重新保存";
const RETRY = "PushPlus 暂不可用，请稍后重试";
const REFUSED = "PushPlus 未受理，请核对令牌和账户状态";
const ACCEPTED = "PushPlus 已受理，请在微信核对";
const UNSAVED = "无法保存推送配置，请检查服务器存储";
const CANCELED = "推送配置已变化，本次测试已取消";
const time = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  dateStyle: "short",
  timeStyle: "medium",
  hour12: false,
});

function settings(input, previous) {
  const source = Object.hasOwn(input, "token") ? input.token : previous?.token;
  const token = typeof source === "string" ? source.trim() : "";
  if (!/^[A-Za-z0-9_-]{16,63}$/.test(token) || /^0x[0-9a-f]{40}$/i.test(token))
    throw Error("请填写有效的 PushPlus 令牌，请勿提供钱包私钥");
  const config = { token };
  for (const name of flags) {
    if (typeof input[name] !== "boolean")
      throw Error("请核对推送开关和通知类别");
    config[name] = input[name];
  }
  if (input.daily !== undefined && typeof input.daily !== "boolean")
    throw Error("请核对推送开关和通知类别");
  config.daily =
    input.daily ?? (previous?.token === token && previous.daily === true);
  return config;
}

export function createPushPlus({
  load,
  save,
  fetch: request = globalThis.fetch,
}) {
  let config, lastAt, lastResult;
  let mutedUntil = 0,
    lastDailyEnd = 0,
    summarizing = false,
    restartUntil = {},
    nextAt = 0;
  let timer,
    active,
    closed = false;
  const recent = new Map(),
    queue = [];
  function record(message) {
    lastAt = Math.floor(Date.now() / 1000);
    lastResult = message;
  }
  try {
    const stored = load();
    if (stored != null) {
      config = settings(stored);
      if (Number.isSafeInteger(stored.lastDailyEnd))
        lastDailyEnd = stored.lastDailyEnd;
      if (Number.isSafeInteger(stored.mutedUntil))
        mutedUntil = stored.mutedUntil;
      for (const text of restartEvents) {
        const until = stored.restartUntil?.[text];
        if (Number.isSafeInteger(until)) restartUntil[text] = until;
      }
      if (mutedUntil > Date.now())
        record(mutedUntil === Number.MAX_SAFE_INTEGER ? INVALID : LIMITED);
    }
  } catch {
    record("无法读取推送配置，请检查存储或重新设置");
  }
  function status() {
    const { enabled, service, trade, alert } = config ?? defaults;
    return {
      configured: !!config,
      enabled,
      service,
      trade,
      alert,
      ...(config?.daily ? { daily: true } : {}),
      ...(lastResult ? { lastAt, lastResult } : {}),
    };
  }
  function reset() {
    clearTimeout(timer);
    timer = undefined;
    active?.abort();
    active = undefined;
    queue.length = 0;
    recent.clear();
    lastAt = lastResult = undefined;
  }
  function blockMessage() {
    if (mutedUntil > Date.now())
      return mutedUntil === Number.MAX_SAFE_INTEGER ? INVALID : LIMITED;
  }
  // Persist quota/restart guards only when they change. A notification storage
  // problem cannot stop the background process or enter the trading ledger.
  function persistGuard() {
    try {
      save({
        ...config,
        mutedUntil,
        lastDailyEnd,
        restartUntil: { ...restartUntil },
      });
      return true;
    } catch {
      record(UNSAVED);
      return false;
    }
  }
  async function transmit(item) {
    const controller = new AbortController();
    active = controller;
    const timeout = setTimeout(() => controller.abort(), 8000);
    timeout.unref?.();
    controller.signal.addEventListener("abort", () => clearTimeout(timeout), {
      once: true,
    });
    nextAt = Date.now() + SPACING;
    let result;
    try {
      const response = await request("https://www.pushplus.plus/send", {
        method: "POST",
        redirect: "error",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          token: config.token,
          title: "Pulse5 · " + labels[item.kind],
          content: item.text + "\n" + time.format(item.at) + " UTC+8",
          template: "txt",
          channel: "wechat",
        }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        result =
          response.status === 408 ||
          response.status === 429 ||
          response.status >= 500
            ? RETRY
            : REFUSED;
      } else {
        const data = await response.json();
        if (active !== controller) return CANCELED;
        // Acknowledgement only indicates acceptance, not delivery to WeChat.
        switch (data?.code) {
          case 200:
            result = ACCEPTED;
            break;
          case 500:
            result = RETRY;
            break;
          case 900:
            mutedUntil = midnight() + DAY;
            result = LIMITED;
            break;
          case 903:
            mutedUntil = Number.MAX_SAFE_INTEGER;
            result = INVALID;
            break;
          case 905:
            result = "请在 PushPlus 完成实名认证";
            break;
          default:
            result = REFUSED;
        }
      }
    } catch {
      result = RETRY;
    } finally {
      clearTimeout(timeout);
    }
    if (active !== controller) return CANCELED;
    active = undefined;
    record(result);
    if (blockMessage()) {
      queue.length = 0;
      persistGuard();
    }
    return result;
  }

  function schedule() {
    if (closed || timer || active || !queue.length) return;
    timer = setTimeout(
      () => {
        timer = undefined;
        void drain().catch(() => record(RETRY));
      },
      Math.max(0, nextAt - Date.now()),
    );
    timer.unref?.();
  }
  async function drain() {
    if (closed || active || blockMessage()) return;
    const item = queue.shift();
    if (!item) return;
    if (Date.now() - item.at < 5 * MINUTE) {
      if (item.kind === "daily" && item.tries === 0) {
        // Mark before dispatch. An ambiguous network result must not trigger
        // another day's worth of sends on every service restart.
        const previous = lastDailyEnd;
        lastDailyEnd = item.end;
        if (!persistGuard()) {
          lastDailyEnd = previous;
          schedule();
          return;
        }
      }
      if (restartEvents.includes(item.text) && item.tries === 0) {
        restartUntil[item.text] = Date.now() + 10 * MINUTE;
        persistGuard();
      }
      const current = config;
      const result = await transmit(item);
      if (
        !closed &&
        current === config &&
        result === RETRY &&
        item.tries < 2 &&
        queue.length < 10
      ) {
        item.tries++;
        nextAt = Math.max(nextAt, Date.now() + SPACING * item.tries);
        queue.push(item);
      }
    }
    schedule();
  }
  async function reportDaily(read) {
    const end = midnight();
    if (
      closed ||
      !config?.enabled ||
      !config.daily ||
      summarizing ||
      !due(end) ||
      lastDailyEnd >= end ||
      blockMessage() ||
      queue.length >= 10 ||
      queue.some((item) => item.kind === "daily")
    )
      return;
    const current = config;
    summarizing = true;
    try {
      const stats = await read(end / 1000);
      if (
        closed ||
        current !== config ||
        blockMessage() ||
        queue.length >= 10 ||
        end !== midnight()
      )
        return;
      queue.push({
        kind: "daily",
        end,
        text: dailyText(stats, end),
        at: Date.now(),
        tries: 0,
      });
      schedule();
    } catch {
      if (!closed && current === config) record("日报读取失败，稍后重试");
    } finally {
      summarizing = false;
    }
  }
  function notify(kind, text) {
    if (
      closed ||
      !config?.enabled ||
      !kinds.includes(kind) ||
      !config[kind] ||
      blockMessage()
    )
      return;
    if (!events[kind].includes(text))
      text = labels[kind] + "有更新，请登录工作台核对。";
    const at = Date.now();
    if (restartUntil[text] > at) return;
    if (recent.get(text) > at || queue.some((item) => item.text === text))
      return;
    // Trading rounds are five minutes apart. Suppress repeated outage
    // messages for longer, and prioritize orders over routine service events.
    if (queue.length >= 10) {
      const i = queue.findIndex((item) => item.kind === "service");
      if (kind === "service" || i < 0) return;
      queue.splice(i, 1);
    }
    recent.set(text, at + (kind === "trade" ? MINUTE : 4 * MINUTE));
    queue.push({ kind, text, at, tries: 0 });
    schedule();
  }
  async function command(input) {
    if (closed || !input || typeof input !== "object" || Array.isArray(input))
      throw Error("推送请求无效");
    const { op } = input;
    if (op === "status") return status();
    if (op === "test") {
      if (!config) throw Error("请先保存 PushPlus 令牌");
      if (blockMessage()) throw Error(blockMessage());
      if (active || Date.now() < nextAt)
        throw Error("推送正在处理，请稍后再测试");
      clearTimeout(timer);
      timer = undefined;
      const result = await transmit({
        kind: "test",
        text: "Pulse5 测试通知。此操作不会下单。",
        at: Date.now(),
      });
      schedule();
      if (result !== ACCEPTED) throw Error(result);
      return status();
    }
    if (op !== "save" && op !== "clear") throw Error("推送请求无效");
    const next = op === "save" ? settings(input, config) : undefined;
    const same = !!next && next.token === config?.token;
    // New subscribers start on the next scheduled report. Existing subscribers
    // can still receive yesterday's report after a late start or a restart.
    let cursor = same ? lastDailyEnd : 0;
    const end = midnight();
    if (
      next?.enabled &&
      next.daily &&
      !(same && config.enabled && config.daily) &&
      due(end)
    )
      cursor = Math.max(cursor, end);
    try {
      save(
        next
          ? {
              ...next,
              lastDailyEnd: cursor,
              mutedUntil: same ? mutedUntil : 0,
              restartUntil: same ? { ...restartUntil } : {},
            }
          : null,
      );
    } catch {
      throw Error(UNSAVED);
    }
    reset();
    config = next;
    lastDailyEnd = cursor;
    if (!same) {
      mutedUntil = 0;
      restartUntil = {};
    }
    if (blockMessage()) record(blockMessage());
    return status();
  }
  function close() {
    closed = true;
    reset();
    config = undefined;
  }
  return { notify, reportDaily, status, command, close };
}

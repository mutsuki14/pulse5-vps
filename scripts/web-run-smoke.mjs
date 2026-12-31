// Offline-only harness. Run via node scripts/web-run-smoke.mjs.
// Actual Trading.tsx and liveDesk.execute write to the real ledger and migrated
// in-memory SQLite. No UI/browser, external network, secrets, or real signatures.
// Rendering, query updates, source signals, settlement, wallet and time are fakes.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { openDatabase } from "./sqlite.mjs";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../", import.meta.url));
process.chdir(root);
const mods = {
  react:
    "export const {useRef,useEffect,useState,useMemo,useCallback,useLayoutEffect}=globalThis.stubHooks",
  "react/jsx-runtime":
    "export const jsx=(type,props,key)=>({type,props,key}),jsxs=jsx,Fragment='fragment'",
  "@tanstack/react-query":
    "export const useQuery=opt=>globalThis.s.query(opt),useQueryClient=()=>globalThis.s.queryClient",
  "./ui":
    "export const Side='side',Panel='panel',aiLabel={},clock=String,dateTime=String,range=String,num=String,timer=String,signalVersion=r=>r?.version ?? '2.2.0'",
  "lucide-react":
    "export const ArrowUpRight='',ArrowDownRight='',CircleStop='',RefreshCw='',Package='',CloudDownload='',ExternalLink='',SlidersHorizontal='',LockKeyhole='',Wallet='',BookOpen='',Fingerprint='',Radio=''",
  "./BackgroundPanel": "export const BackgroundPanel='background'",
  wallet:
    "export const findOKX=()=>{throw Error('unavailable')}; export const connectOKX=async(...args)=>globalThis.s.connect(...args); export const UnknownExecution=globalThis.UnknownExecution;",
  "./feed":
    "export const fetchOfficial=async(ts,conditions)=>globalThis.s.official(ts,conditions)",
  css: "",
};
globalThis.UnknownExecution = class UnknownExecution extends Error {};
const output = await build({
  absWorkingDir: root,
  stdin: {
    contents:
      'export {default as Trading} from "./client/src/Trading.tsx";export {liveLedger} from "./server/live-ledger.ts";',
    resolveDir: root,
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "node24",
  jsx: "automatic",
  plugins: [
    {
      name: "sandbox",
      setup(b) {
        b.onResolve({ filter: /.*/ }, ({ path }) => {
          const name = /\/liveWallet$/.test(path)
            ? "wallet"
            : path.endsWith(".css")
              ? "css"
              : path;
          if (Object.hasOwn(mods, name))
            return { path: name, namespace: "stub" };
        });
        b.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({
          contents: mods[path],
        }));
      },
    },
  ],
});
let s;
function cell(init) {
  const i = s.idx++;
  if (!(i in s.cells)) s.cells[i] = init();
  return s.cells[i];
}
const same = (a, b) =>
  a?.length === b?.length && a && a.every((value, i) => Object.is(value, b[i]));
function effect(fn, deps) {
  const item = cell(() => ({}));
  if (!same(item.deps, deps)) {
    item.deps = deps;
    s.effects.push(() => {
      item.cleanup?.();
      item.cleanup = fn();
    });
  }
}
function memo(fn, deps) {
  const item = cell(() => ({}));
  if (!same(item.deps, deps)) {
    item.deps = deps;
    item.value = fn();
  }
  return item.value;
}
globalThis.stubHooks = {
  useState(init) {
    const outer = s,
      c = cell(() => ({ value: typeof init === "function" ? init() : init }));
    c.set ??= (next) => {
      let v = typeof next === "function" ? next(c.value) : next;
      if (!Object.is(v, c.value)) {
        outer.dirty = true;
        c.value = v;
      }
    };
    return [c.value, c.set];
  },
  useRef: (v) => cell(() => ({ current: v })),
  useEffect: effect,
  useLayoutEffect: effect,
  useMemo: memo,
  useCallback: (fn, deps) => memo(() => fn, deps),
};
const { writeFileSync, unlinkSync } = await import("node:fs");
const bundle = new URL("./bundle-" + process.pid + ".mjs", import.meta.url);
writeFileSync(bundle, output.outputFiles[0].contents);
const { Trading, liveLedger } = await import(bundle.href).finally(() =>
  unlinkSync(bundle),
);
const base = 1800000000;
const nativeNow = Date.now;
const text = (n) =>
  n == null || typeof n === "boolean"
    ? ""
    : Array.isArray(n)
      ? n.map(text).join("")
      : typeof n === "object"
        ? text(n.props?.children)
        : String(n);
const nodes = (n) =>
  !n || typeof n !== "object"
    ? []
    : Array.isArray(n)
      ? n.flatMap(nodes)
      : [n, ...nodes(n.props?.children)];
const storage = () => {
  const kv = new Map();
  return {
    setItem: (k, v) => kv.set(k, String(v)),
    getItem: (k) => kv.get(k) ?? null,
    removeItem: (k) => kv.delete(k),
    clear: () => kv.clear(),
  };
};
class Test {
  db = openDatabase();
  cells = [];
  queries = new Map();
  events = [];
  orders = [];
  attempts = [];
  mutations = [];
  unknown = [];
  dirty = true;
  now = base + 110;
  country = "JP";
  blocked = true;
  outcome = 1;
  status = "matched";
  balance = 10000;
  mode = "strict";
  venue = "gate";
  source = "gate";
  onLine = true;
  expiry = base + 7 * 86400;
  session = "0x" + "a".repeat(40);
  canReview = true;
  constructor() {
    s = globalThis.s = this;
    globalThis.window = Object.assign(new EventTarget(), {
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    });
    globalThis.document = Object.assign(new EventTarget(), {
      hidden: false,
      visibilityState: "visible",
      querySelector: () => null,
    });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { onLine: true },
    });
    Date.now = () => this.now * 1000;
    globalThis.localStorage = storage();
    globalThis.sessionStorage = storage();
    window.localStorage = localStorage;
    window.sessionStorage = sessionStorage;
    localStorage.setItem(
      "pulse5.auto.stakes.v1",
      JSON.stringify(["5", "8", "9", "10", "11", "12", "13", "14"]),
    );
    globalThis.fetch = (...args) => this.fetch(...args);
  }
  get t() {
    return this.now - (this.now % 300);
  }
  condition(t) {
    return "0x" + t.toString(16).padStart(64, "0");
  }
  book() {
    const side = (assetId) => ({
      assetId,
      timestamp: this.now,
      bids: [],
      asks: [{ price: 0.5, size: 200 }],
    });
    return {
      t: this.t,
      closesAt: this.t + 300,
      slug: "btc-updown-5m-" + this.t,
      now: this.now,
      conditionId: this.condition(this.t),
      version: "v2",
      tick: "0.01",
      minSize: 5,
      negRisk: false,
      fee: { rate: 0.05, exponent: 1, takerOnly: true },
      up: side("11"),
      down: side("22"),
    };
  }
  async official(ts, conditions) {
    return new Map(
      ts
        .filter(
          (t) =>
            this.outcome &&
            this.now >= t + 300 &&
            conditions.get(t) === this.condition(t),
        )
        .map((t) => [t, { side: this.outcome, start: null, end: null }]),
    );
  }
  async fetch(url, opts = {}) {
    if (!navigator.onLine) throw new TypeError("offline");
    if (url === "https://polymarket.com/api/geoblock") {
      this.events.push("geo");
      if (this.geoFail)
        return new Response("", { status: this.geoStatus ?? 503 });
      return Response.json({ country: this.country, blocked: this.blocked });
    }
    if (url.startsWith("/api/live/market")) {
      this.events.push("book");
      if (this.quoteFail)
        return new Response("", { status: this.quoteStatus ?? 503 });
      return Response.json(this.book());
    }
    if (url === "/api/live/ledger") {
      const input = JSON.parse(opts.body);
      this.events.push(input.op);
      if (input.op !== "list") this.mutations.push(input);
      if (input.op === "reserve") {
        this.attempts.push(input);
        if (this.reserveFail === "before") throw Error("reserve lost");
      }
      if (input.op === "finish" && this.finishFail === "before")
        throw Error("finish lost");
      if (input.op === "list" && this.ledgerFail)
        return new Response("", { status: this.ledgerStatus ?? 503 });
      const reply = await liveLedger(this.db, "owner", input, this.now);
      if (input.op === "reserve" && this.reserveFail === "after")
        throw Error("reserve ack lost");
      if (input.op === "finish" && this.finishFail === "after")
        throw Error("finish ack lost");
      return reply;
    }
    this.unknown.push(url);
    throw Error("unexpected transport");
  }
  connect(wallet, disconnect) {
    const t = this;
    t.disconnect = disconnect;
    return (t.wallet = {
      owner: t.owner ?? "0x" + "1".repeat(40),
      wallet,
      sessionAddress: null,
      validUntil: null,
      closeOnly: false,
      balance: this.balance,
      async authorize(secret, save) {
        assert.equal(secret, "fake");
        this.sessionAddress = t.session;
        save?.(t.session);
        this.validUntil = t.expiry;
      },
      async refresh() {
        t.events.push("refresh");
        if (t.pauseRefresh) await t.pauseRefresh.pause();
        if (t.exchangeCloseOnly !== undefined)
          this.closeOnly = t.exchangeCloseOnly;
        t.reads = (t.reads ?? 0) + 1;
        if (!Number.isFinite(t.balance)) throw Error("余额数据异常");
        this.balance = t.balance;
        if (t.walletFailure)
          throw Error("账户核验失败，请检查余额、授权和网络");
        if (this.closeOnly) throw Error("该账户当前只允许平仓");
        t.events.push("refresh-ok");
      },
      async buy(req, guard) {
        await guard();
        if (t.beforeSend) await t.beforeSend.pause();
        await guard();
        t.events.push("buy");
        t.orders.push({ req, at: t.now, t: t.t });
        if (t.afterSend) await t.afterSend.pause();
        if (t.status === "unknown") throw new UnknownExecution();
        return { status: t.status, orderId: "order-" + t.now };
      },
      async revoke() {
        this.sessionAddress = null;
        this.validUntil = null;
      },
      close() {
        t.closed = true;
      },
    });
  }
  query(opt) {
    const k = JSON.stringify(opt.queryKey);
    let q = this.queries.get(k);
    if (!q) {
      q = {
        isError: false,
        error: null,
        status: "pending",
        dataUpdatedAt: 0,
        refetch: async () => {
          if (q.pending) return q.pending;
          q.pending = (async () => {
            try {
              const data = await q.opt.queryFn({});
              Object.assign(q, {
                data,
                isError: false,
                isSuccess: true,
                error: null,
                status: "success",
                dataUpdatedAt: Date.now(),
              });
            } catch (error) {
              Object.assign(q, {
                isError: true,
                error,
                isSuccess: false,
                status: "error",
              });
            } finally {
              q.pending = null;
              this.dirty = true;
            }
            return q;
          })();
          return q.pending;
        },
      };
      this.queries.set(k, q);
    }
    q.opt = opt;
    if (opt.enabled !== false) {
      this.active.add(q);
      if (!q.init) {
        q.init = true;
        void q.refetch();
      }
    }
    return q;
  }
  render() {
    this.effects = [];
    this.active = new Set();
    this.idx = 0;
    this.dirty = false;
    const side = this.side ?? 1,
      round = {
        t: this.t,
        source: "live",
        picks: { strict: { side }, base: { side }, normal: { side } },
      };
    this.tree = Trading({
      foreground: this.foreground ?? true,
      now: this.now,
      board: { current: round, configured: true, canReview: this.canReview },
      mode: this.mode,
      venue: this.venue,
      source: this.source,
      offline: !navigator.onLine || this.offline,
      anyModal: !!this.modal,
      requireAI: false,
      autoReview: false,
      signalUpdatedAt: this.signalAt ?? Date.now(),
      refreshSignal: () => {
        this.refreshed = (this.refreshed || 0) + 1;
        this.dirty = true;
      },
      openModal() {},
      setRequireAI() {},
      setMode: (m) => (this.mode = m),
      setSource: (v) => (this.source = v),
      ...this.extra,
    });
    const expand = (node) =>
      ["LadderFields", "SignalFields", "SharePresets"].includes(node.type?.name)
        ? [node, ...nodes(node.type(node.props)).flatMap(expand)]
        : [node];
    this.nodes = nodes(this.tree).flatMap(expand);
    for (const fn of this.effects) fn();
  }
  async flush() {
    for (let i = 0; i < 65; i++) {
      if (this.dirty) this.render();
      await new Promise((resolve) => setImmediate(resolve));
      if (!this.dirty && !Array.from(this.active).some((x) => x.pending)) {
        await new Promise((resolve) => setImmediate(resolve));
        if (!this.dirty) return;
      }
    }
    throw Error("effect loop");
  }
  async at(offset) {
    this.now = base + offset;
    this.dirty = true;
    this.render();
    await Promise.all([...this.active].map((q) => q.refetch()));
    await this.flush();
  }
  async tick(offset) {
    for (const n of [offset, offset + 1, offset + 3, offset + 6])
      await this.at(n);
  }
  get armed() {
    return this.nodes.some(
      (n) => n.type === "button" && /立即停止/.test(text(n.props.children)),
    );
  }
  detail() {
    return text(this.tree).slice(-470);
  }
  find(type, match) {
    const item = this.nodes.find((n) => n.type === type && match(n.props));
    assert(item, "missing " + type + " " + match + " " + this.detail());
    return item.props;
  }
  async change(el, value) {
    assert(!el.disabled);
    el.onChange({ target: { value, checked: !!value } });
    await this.flush();
  }
  async click(regex) {
    const el = this.find("button", (p) => regex.test(text(p.children)));
    assert(!el.disabled, "disabled " + regex + " " + this.detail());
    await el.onClick();
    await this.flush();
  }
  async cash(label, value) {
    const el = this.nodes.find((n) => n.props.label === label);
    assert(el);
    el.props.onChange(value);
    await this.flush();
  }
  async ack() {
    await this.change(
      this.nodes
        .filter((n) => n.type === "input" && n.props.type === "checkbox")
        .at(-1).props,
      true,
    );
  }
  async setup(daily) {
    await this.flush();
    await this.change(
      this.find("input", (p) => p.placeholder === "0x…"),
      "0x" + "2".repeat(40),
    );
    await this.click(/连接 OKX/);
    await this.change(
      this.find("input", (p) => p.type === "checkbox"),
      true,
    );
    await this.click(/^自动执行$/);
    await this.cash("每日上限", daily ?? "1000");
    await this.cash("每份最高买价", "55");
    await this.click(/授权本页/);
    this.find("input", (p) => p.type === "password").ref.current = {
      value: "fake",
    };
    await this.ack();
    await this.click(/前往 OKX 签名授权/);
    await this.click(/核对并启动/);
    await this.ack();
    await this.click(/^启动.*实盘$/);
    assert(this.armed, this.detail());
  }
  async reload() {
    for (const c of this.cells) c?.cleanup?.();
    this.cells = [];
    this.queries.clear();
    this.wallet = null;
    this.dirty = true;
    await this.flush();
  }
  async reconnect(digit = "2") {
    await this.change(
      this.find("input", (p) => p.placeholder === "0x…"),
      "0x" + digit.repeat(40),
    );
    await this.click(/连接 OKX/);
  }
  async hidden(flag) {
    document.hidden = flag;
    document.visibilityState = flag ? "hidden" : "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    this.dirty = true;
    await this.flush();
  }
  async online(flag) {
    navigator.onLine = flag;
    window.dispatchEvent(new Event(flag ? "online" : "offline"));
    this.dirty = true;
    await this.flush();
  }
  async rows() {
    return (
      await this.db
        .prepare("SELECT t,status,step,cost FROM pulse_live_orders ORDER BY t")
        .all()
    ).results;
  }
  done() {
    for (const c of this.cells) c?.cleanup?.();
    this.db.close();
    Date.now = nativeNow;
    assert.deepEqual(this.unknown, []);
  }
}
const tests = [];
const scenario = (label, run) => tests.push([label, run]);
const test = (label, f, daily) =>
  scenario(label, async (s) => {
    await s.setup(daily);
    await f(s);
  });

function barrier() {
  const b = { entered: false, release: null };
  const wait = new Promise((done) => (b.release = done));
  b.pause = () => {
    b.entered = true;
    return wait;
  };
  return b;
}
test("normal advances and no duplicate", async (s) => {
  s.outcome = -1;
  await s.tick(304);
  await s.tick(604);
  assert.deepEqual(
    s.orders.map((o) => o.req.amount),
    [5, 8],
  );
});
for (const [name, set] of [
  ["hidden", (s, b) => s.hidden(b)],
  ["offline", (s, b) => s.online(!b)],
  ["modal", (s, b) => (s.modal = b)],
  ["permission", (s, b) => (s.canReview = !b)],
  ["region blocked", (s, b) => (s.country = b ? "US" : "JP")],
  [
    "changed country",
    (s, b) => {
      s.country = b ? "SG" : "JP";
      s.blocked = !b;
    },
  ],
  [
    "ledger unauthorized",
    (s, b) => {
      s.ledgerStatus = 401;
      s.ledgerFail = b;
    },
  ],
  [
    "quote unauthorized",
    (s, b) => {
      s.quoteStatus = 401;
      s.quoteFail = b;
    },
  ],
  [
    "region denied",
    (s, b) => {
      s.geoStatus = 403;
      s.geoFail = b;
    },
  ],
  ["settings changed", (s, b) => (s.mode = b ? "normal" : "strict")],
  ["ledger offline", (s, b) => (s.ledgerFail = b)],
  ["quote offline", (s, b) => (s.quoteFail = b)],
  ["geo timeout", (s, b) => (s.geoFail = b)],
  ["only close", (s, b) => (s.wallet.closeOnly = b)],
  ["exchange close only", (s, b) => (s.exchangeCloseOnly = b)],
  ["foreground", (s, b) => (s.foreground = !b)],
  ["wallet timeout", (s, b) => (s.walletFailure = b)],
  ["offline signal", (s, b) => (s.offline = b)],
]) {
  test(name + " then recover", async (s) => {
    await s.at(220);
    await set(s, true);
    await s.tick(240);
    await s.tick(304);
    assert(s.armed, "stopped while interrupted");
    assert.equal(s.orders.length, 0);
    await s.at(370);
    s.events.length = 0;
    await set(s, false);
    await s.tick(380);
    await s.tick(430);
    await s.tick(490);
    await s.tick(590);
    await s.tick(604);
    assert(s.armed);
    assert.deepEqual(
      s.orders.map((x) => x.t - base),
      [600],
    );
    const seq = s.events.slice(0, s.events.indexOf("buy"));
    for (const probe of ["refresh-ok", "geo", "list", "book", "reserve"])
      assert(seq.includes(probe), "missing successful read " + probe);
  });
}
for (const [kind, key, value] of [
  ["reject", "status", "rejected"],
  ["unknown", "status", "unknown"],
  ["submitted", "status", "submitted"],
  ["lost reservation request", "reserveFail", "before"],
  ["lost reservation response", "reserveFail", "after"],
  ["lost receipt request", "finishFail", "before"],
  ["lost receipt response", "finishFail", "after"],
]) {
  test(kind + " skips repeats then continues", async (s) => {
    s[key] = value;
    s.outcome = -1;
    await s.tick(304);
    assert(s.armed, "stopped after " + kind);
    assert.equal(s.attempts.length, 1);
    s[key] = key === "status" ? "matched" : null;
    await s.tick(320);
    await s.tick(380);
    await s.tick(604);
    await s.at(640);
    assert(s.armed);
    assert.equal(s.attempts.length, 2);
    assert.equal(s.orders.filter((o) => o.t === base + 600).length, 1);
    assert.equal(
      s.orders.at(-1).req.amount,
      ["reject", "lost reservation request"].includes(kind) ? 5 : 8,
    );
  });
}
test("stop while waiting is final", async (s) => {
  await s.online(false);
  await s.click(/立即停止/);
  await s.online(true);
  await s.tick(304);
  assert(!s.armed);
  assert.equal(s.orders.length, 0);
});
test("wallet expiry must not place", async (s) => {
  s.wallet.validUntil = base + 190;
  await s.at(245);
  await s.tick(304);
  assert.equal(s.orders.length, 0);
  assert(s.armed, "forgot plan on expiry");
  await s.click(/立即停止/);
  s.wallet.validUntil = s.expiry;
  await s.tick(604);
  assert(!s.armed);
  assert.equal(s.orders.length, 0);
});
test("confirmed low funds must not place", async (s) => {
  s.balance = 0;
  await s.tick(304);
  await s.tick(604);
  assert.equal(s.orders.length, 0);
});
test("eight losses and return to first", async (s) => {
  s.outcome = -1;
  for (let i = 1; i < 10; i++) await s.tick(i * 300 + 4);
  assert.deepEqual(
    s.orders.map((o) => o.req.amount),
    [5, 8, 9, 10, 11, 12, 13, 14, 5],
  );
  assert(s.armed);
});
test("unknown plus late result", async (s) => {
  s.status = "unknown";
  s.outcome = null;
  await s.tick(304);
  await s.tick(604);
  s.outcome = -1;
  await s.at(691);
  await s.tick(904);
  assert(s.armed);
  assert.deepEqual(
    s.orders.map((o) => o.t - base),
    [300, 900],
  );
});
for (const [stage, op] of [
  ["hidden", (s) => s.hidden(true)],
  ["offline", (s) => s.online(false)],
  [
    "foreground",
    (s) => {
      s.foreground = false;
      s.dirty = true;
      return s.flush();
    },
  ],
  [
    "modal",
    (s) => {
      s.modal = true;
      s.dirty = true;
      return s.flush();
    },
  ],
  ["manual stop", (s) => s.click(/立即停止/)],
  [
    "authority changed",
    (s) => {
      s.canReview = false;
      s.dirty = true;
      return s.flush();
    },
  ],
  [
    "expired",
    (s) => {
      s.wallet.validUntil = s.now - 1;
      s.dirty = true;
      return s.flush();
    },
  ],
]) {
  test("interrupt before dispatch: " + stage, async (s) => {
    const gate = (s.beforeSend = barrier());
    await s.at(304);
    assert(gate.entered, "did not reach wallet guard");
    await op(s);
    gate.release();
    await s.flush();
    assert.equal(s.orders.length, 0, "guard failed");
    assert.equal(
      (await s.rows())[0]?.status,
      stage === "offline" ? "reserved" : "aborted",
    );
    assert.equal(s.armed, stage !== "manual stop");
    if (stage === "expired") {
      await s.click(/立即停止/);
      return;
    }
    s.foreground = s.canReview = true;
    s.modal = false;
    await s.hidden(false);
    await s.online(true);
    await s.tick(320);
    await s.tick(380);
    await s.tick(430);
    await s.tick(590);
    await s.tick(604);
    assert.deepEqual(
      s.orders.map((o) => o.t - base),
      stage === "manual stop" ? [] : [600],
    );
  });
}
test("stop while waiting for receipt", async (s) => {
  const gate = (s.afterSend = barrier());
  await s.at(304);
  assert(gate.entered);
  await s.click(/立即停止/);
  gate.release();
  await s.flush();
  await s.tick(320);
  await s.tick(604);
  assert(!s.armed);
  assert.equal(s.orders.length, 1);
  assert.equal((await s.rows())[0]?.status, "matched");
});
test("off-route returns with stale signal", async (s) => {
  s.foreground = false;
  s.signalAt = Date.now();
  await s.tick(304);
  assert(s.armed);
  assert.equal(s.orders.length, 0);
  s.foreground = true;
  await s.tick(380);
  await s.tick(604);
  assert.equal(s.orders.length, 0, "stale signal allowed");
  s.signalAt = null;
  await s.tick(740);
  await s.tick(800);
  await s.tick(904);
  assert.deepEqual(
    s.orders.map((o) => o.t - base),
    [900],
  );
});
test(
  "daily cap resumes at UTC+8 midnight",
  async (s) => {
    const next = 86400 - ((base + 28800) % 86400);
    for (const offset of [304, 604, 904]) await s.tick(offset);
    assert.equal(s.orders.length, 2);
    assert(s.armed, "daily wait lost plan");
    await s.tick(next + 4);
    assert.equal(s.orders.length, 3);
  },
  "15",
);
test("long gap >24h no catch-up", async (s) => {
  await s.online(false);
  await s.tick(87004);
  assert(s.armed);
  assert.equal(s.orders.length, 0);
  await s.online(true);
  await s.at(87069);
  await s.tick(87204);
  await s.tick(87304);
  assert.equal(s.orders.length, 1);
  assert.equal(s.orders.at(-1).t, base + 87300);
});
test("provider disconnect keeps plan awaiting authentication", async (s) => {
  s.wallet.validUntil = null;
  s.disconnect();
  await s.flush();
  await s.tick(304);
  await s.tick(604);
  assert.equal(s.orders.length, 0);
  assert(s.armed);
  await s.click(/立即停止/);
  assert(!s.armed);
});
for (const shouldStop of [true, false]) {
  test(
    "recovery while account refresh pending " +
      (shouldStop ? "manual stop" : "retry"),
    async (s) => {
      await s.online(false);
      await s.tick(240);
      const gate = (s.pauseRefresh = barrier());
      await s.online(true);
      await s.tick(304);
      assert(gate.entered, "account check missing");
      assert.equal(s.attempts.length, 0);
      assert.equal(s.orders.length, 0);
      assert(s.armed);
      if (shouldStop) await s.click(/立即停止/);
      gate.release();
      await s.flush();
      await s.tick(317);
      await s.tick(380);
      await s.tick(604);
      assert.equal(s.armed, !shouldStop);
      assert.equal(
        s.orders.filter((o) => o.t === base + 600).length,
        shouldStop ? 0 : 1,
      );
      if (shouldStop) assert.equal(s.orders.length, 0);
    },
  );
}
test("stale quote and stale signal never unlock", async (s) => {
  await s.online(false);
  await s.tick(240);
  s.signalAt = Date.now() - 60000;
  await s.online(true);
  await s.tick(304);
  assert(s.armed);
  assert.equal(s.orders.length, 0);
  s.signalAt = null;
  s.quoteFail = true;
  await s.tick(376);
  await s.tick(604);
  assert(s.armed);
  assert.equal(s.orders.length, 0);
  s.quoteFail = false;
  await s.tick(676);
  await s.tick(904);
  assert.deepEqual(
    s.orders.map((o) => o.t - base),
    [900],
  );
});
test("temporary unknown read of wallet balance", async (s) => {
  s.balance = NaN;
  await s.tick(304);
  assert.equal(s.orders.length, 0);
  assert(s.armed, "invalid balance killed plan");
  s.balance = 1000;
  await s.tick(380);
  await s.tick(490);
  await s.tick(604);
  assert.deepEqual(
    s.orders.map((o) => o.t - base),
    [600],
  );
});
test("explicit zero balance stops and does not resume after deposit", async (s) => {
  s.balance = 0;
  await s.tick(304);
  assert(!s.armed, "zero funds kept plan alive");
  s.balance = s.wallet.balance = 1000;
  await s.tick(380);
  await s.tick(604);
  assert.equal(s.orders.length, 0);
});
test("pagehide does not discard plan and pageshow rechecks", async (s) => {
  window.dispatchEvent(new Event("pagehide"));
  await s.flush();
  await s.tick(304);
  assert(s.armed);
  assert.equal(s.orders.length, 0);
  window.dispatchEvent(new Event("pageshow"));
  await s.flush();
  await s.tick(380);
  await s.tick(490);
  await s.tick(604);
  assert.deepEqual(
    s.orders.map((o) => o.t - base),
    [600],
  );
});
test("reload never signs; manual stop clears reload plan", async (s) => {
  const raw = sessionStorage.getItem("pulse5.web.pending.v20");
  assert(
    raw && !raw.includes("fake") && !raw.includes(s.session),
    "plan must exclude secret & session",
  );
  await s.reload();
  await s.tick(304);
  assert(s.armed);
  assert.equal(s.orders.length, 0);
  await s.click(/立即停止/);
  await s.reload();
  await s.tick(604);
  assert(!s.armed);
  assert.equal(s.orders.length, 0);
});
for (const identity of ["owner", "deposit wallet"]) {
  test("reload refuses different " + identity, async (s) => {
    await s.reload();
    assert(s.armed);
    s.closed = false;
    if (identity === "owner") s.owner = "0x" + "5".repeat(40);
    await s.reconnect(identity === "owner" ? "2" : "5");
    assert(s.closed, "wrong account should be closed");
    await s.tick(304);
    assert(s.armed);
    assert.equal(s.orders.length, 0);
  });
}
for (const cause of ["reload", "expired"]) {
  test("confirm same identity to resume after " + cause, async (s) => {
    if (cause === "reload") {
      await s.reload();
      await s.reconnect();
      await s.change(
        s.find("input", (p) => p.type === "checkbox"),
        true,
      );
      await s.click(/已在平台核对，清除本机记录/);
      await s.ack();
      await s.click(/^清除本机记录$/);
    } else {
      s.wallet.validUntil = base + 130;
      await s.at(150);
      assert(s.armed);
      await s.click(/撤销会话授权/);
      await s.ack();
      await s.click(/签名撤销/);
    }
    s.session = "0x" + "b".repeat(40);
    await s.click(/授权本页/);
    s.find("input", (p) => p.type === "password").ref.current = {
      value: "fake",
    };
    await s.ack();
    await s.click(/前往 OKX 签名授权/);
    await s.tick(304);
    assert.equal(
      s.orders.length,
      0,
      "fresh grant requires explicit confirmation",
    );
    await s.at(380);
    await s.click(/核对并(恢复|启动)/);
    await s.ack();
    await s.click(/^(确认恢复|恢复|启动).*实盘$/);
    await s.tick(604);
    assert.deepEqual(
      s.orders.map((o) => o.t - base),
      [600],
    );
  });
}

scenario(
  "VPS fixed-share drafts stay separate from dollar stakes",
  async (s) => {
    document.querySelector = (name) =>
      ["meta[name=pulse-private]", "meta[name=pulse-vps]"].includes(name)
        ? { getAttribute: () => "1" }
        : null;
    const fallback = s.fetch.bind(s);
    let supportsFixedShares;
    s.fetch = async (url, opts) => {
      if (opts?.body && JSON.parse(opts.body).op === "status") {
        if (url === "/api/live/background")
          return Response.json({
            phase: "idle",
            supportsGtd: true,
            supportsFixedShares,
          });
        if (url === "/api/live/vps")
          return Response.json({
            since: base,
            recoverSigner: false,
            push: {
              configured: false,
              enabled: false,
              service: false,
              alert: false,
              trade: false,
            },
          });
      }
      return fallback(url, opts);
    };
    const tiers = (unit) =>
      s.nodes
        .filter(
          (n) => /^第 [1-8] 笔/.test(n.props.label) && n.props.unit === unit,
        )
        .map((n) => n.props.value);
    await s.flush();
    await s.click(/^自动执行$/);
    const dollars = tiers("USD");
    assert.equal(dollars.length, 8);
    assert.doesNotMatch(text(s.tree), /固定份额/);
    supportsFixedShares = true;
    await s.at(111);
    await s.click(/^固定份额$/);
    assert.match(text(s.tree), /买入 · GTD/);
    assert.deepEqual(tiers("份"), Array(8).fill(""));
    await s.click(/^按 3 倍填入八档$/);
    assert.deepEqual(tiers("份"), [
      "10",
      "30",
      "90",
      "270",
      "810",
      "2430",
      "7290",
      "21870",
    ]);
    await s.cash("第 1 笔 · 首笔", "10.01");
    await s.click(/^按 3 倍填入八档$/);
    assert.deepEqual(tiers("份"), [
      "10.01",
      "30.03",
      "90.09",
      "270.27",
      "810.81",
      "2432.43",
      "7297.29",
      "21891.87",
    ]);
    await s.click(/^保存当前八档$/);
    await s.cash("第 1 笔 · 首笔", "10.25");
    await s.click(/^按首笔填同份数$/);
    const shares = Array(8).fill("10.25");
    assert.deepEqual(tiers("份"), shares);
    await s.cash("第 2 笔 · 连错 1", "11.5");
    shares[1] = "11.5";
    await s.click(/^固定本金$/);
    assert.deepEqual(tiers("USD"), dollars);
    await s.reload();
    await s.click(/^自动执行$/);
    assert.deepEqual(tiers("USD"), dollars);
    await s.click(/^固定份额$/);
    assert.deepEqual(tiers("份"), shares);
    await s.click(/^填入八档$/);
    assert.deepEqual(tiers("份"), [
      "10.01",
      "30.03",
      "90.09",
      "270.27",
      "810.81",
      "2432.43",
      "7297.29",
      "21891.87",
    ]);
    assert.deepEqual(s.mutations, []);
    assert.deepEqual(s.orders, []);
  },
);

for (const path of ["same tab", "reloaded", "changed record", "failed check"]) {
  scenario("VPS grant replacement after stop: " + path, async (s) => {
    document.querySelector = (name) =>
      ["meta[name=pulse-private]", "meta[name=pulse-vps]"].includes(name)
        ? { getAttribute: () => "1" }
        : null;
    const key = "pulse5.sessionPublic.0x" + "2".repeat(40);
    const old = s.session,
      next = "0x" + "b".repeat(40);
    const requests = [];
    const fallback = s.fetch.bind(s);
    let phase = "stopped";
    s.fetch = async (url, opts) => {
      if (url === "/api/live/vps")
        return Response.json({
          since: base,
          recoverSigner: false,
          push: {
            configured: false,
            enabled: false,
            service: false,
            alert: false,
            trade: false,
          },
        });
      if (url !== "/api/live/background") return fallback(url, opts);
      const cmd = JSON.parse(opts.body);
      assert(!opts.body.includes("fake"));
      if (cmd.op !== "status") requests.push(cmd);
      if (cmd.op === "prepare") {
        phase = "prepared";
        return Response.json({ address: next, token: "once" });
      }
      if (cmd.op === "cancelPreparation") phase = "stopped";
      return Response.json({
        phase,
        session: phase === "prepared" ? next : old,
        supportsReconfigure: true,
      });
    };
    localStorage.setItem(key, old);
    await s.flush();
    await s.reconnect();
    const samePage = path === "same tab";
    if (samePage)
      Object.assign(s.wallet, {
        sessionAddress: old,
        validUntil: s.expiry,
        canReuseRelayer: true,
      });
    let checked = false;
    s.wallet.authorize = async (secret, save, address, replace) => {
      assert.equal(secret, samePage ? "" : "fake");
      assert.equal(address, next);
      assert.equal(replace.previous, old);
      replace.check();
      checked = true;
      if (path === "failed check") throw Error("无法核对旧授权");
      replace.retired();
      assert.equal(localStorage.getItem(key), null);
      replace.check();
      save(address);
      replace.check();
      Object.assign(s.wallet, {
        sessionAddress: address,
        validUntil: s.expiry,
      });
    };
    await s.change(
      s.find("input", (p) => p.type === "checkbox"),
      true,
    );
    await s.click(/^自动执行$/);
    await s.click(/^核对旧会话并重新授权$/);
    assert.match(text(s.tree), new RegExp(old));
    assert.equal(text(s.tree).includes("留空以沿用"), samePage);
    assert(
      s.find("button", (p) => /核对旧授权并前往/.test(text(p.children)))
        .disabled,
    );
    const input = s.find("input", (p) => p.type === "password");
    input.ref.current = { value: samePage ? "" : "fake" };
    await s.ack();
    if (path === "changed record") localStorage.setItem(key, next);
    await s.click(/^核对旧授权并前往 OKX 签名$/);
    assert.equal(input.ref.current.value, "");
    assert.equal(checked, path !== "changed record", s.detail());
    assert.equal(
      localStorage.getItem(key),
      path === "failed check" ? old : next,
    );
    assert.deepEqual(
      requests.map((x) => x.op),
      path === "changed record"
        ? []
        : path === "failed check"
          ? ["prepare", "cancelPreparation"]
          : ["prepare"],
    );
    if (path === "failed check") assert.equal(requests[1].session, next);
    assert.deepEqual(s.orders, []);
    assert.deepEqual(s.mutations, []);
  });
}

let fails = 0;
for (const [name, fn] of tests) {
  const item = new Test();
  try {
    await fn(item);
    const rows = await item.rows();
    assert.equal(rows.length, new Set(rows.map((x) => x.t)).size);
    assert.equal(item.orders.length, new Set(item.orders.map((x) => x.t)).size);
    if (process.env.VERBOSE) console.log("PASS", name);
  } catch (e) {
    console.log(
      "FAIL",
      name,
      e.message?.slice(-420),
      e.stack
        ?.split("\n")
        .filter((line) => line.includes("web-run-smoke.mjs"))
        .slice(0, 2)
        .join(" "),
    );
    if (process.env.VERBOSE)
      console.log(
        item.detail(),
        item.orders.map((x) => x.t - base),
      );
    fails++;
  } finally {
    item.done();
  }
  if (fails === 1 && name.startsWith("normal")) break;
}
console.log("Web automatic execution checks", { fails, total: tests.length });
process.exitCode = Number(fails > 0);

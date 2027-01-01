// Offline SDK integration. Inert signatures, intercepted requests, no live provider.
import { afterEach, test, expect, vi } from "vitest";
import {
  connectOKX,
  InvalidSession,
  UnknownExecution,
  WalletRateLimit,
} from "./liveWallet";
import { NetworkPause } from "./liveNetwork";
import { production } from "@polymarket/client";
import {
  concatHex,
  decodeAbiParameters,
  keccak256,
  sliceHex,
  type Hex,
} from "viem";
import { createLocalSigner } from "../../../server/session-wallet";
const owner = "0x" + "12".repeat(20),
  wallet = "0x24c199f82d05977f511dd217b22e76184daa12d2";
const condition = "0x" + "ab".repeat(32),
  outcome = BigInt("0x" + "ba".repeat(32)).toString();
const req = {
  assetId: outcome,
  amount: 3,
  maxSpend: 3.25,
  maxPrice: 0.53,
  version: "v1" as const,
  negRisk: false,
  automated: false,
};
const token = "11111111-1111-4111-8111-111111111111";
const orderId = "0x" + "ef".repeat(32);
const fill = {
  id: token,
  taker_order_id: orderId,
  market: condition,
  asset_id: outcome,
  side: "BUY",
  trader_side: "TAKER",
  size: "6",
  fee_rate_bps: "700",
  price: "0.5",
  status: "TRADE_STATUS_CONFIRMED",
  match_time: "1730000000",
  last_update: "1730000001",
  outcome: "Up",
  bucket_index: 0,
  owner: token,
  maker_address: wallet,
  maker_orders: [],
  transaction_hash: "0x" + "ae".repeat(32),
};
const exchange = Reflect.get(production, "contracts").standardExchange;
function fixture() {
  const events = new Map<string, () => void>();
  const data = {
    accounts: [owner],
    chain: "0x89",
    deployed: true,
    allowance: "4000000",
    tick: 0.01,
    closed: false,
    posted: [] as Record<string, unknown>[],
    keys: [] as Array<{
      address: string;
      scopes: string[];
      valid_until: number;
    }>,
    relayPaths: [] as string[],
    signatures: [] as string[],
    paths: [] as string[],
    fail: false,
    db: "4000000",
    receipt: {
      success: true,
      orderID: orderId,
      status: "matched",
      errorMsg: "",
      makingAmount: "3",
      takingAmount: "6",
      tradeIDs: [token],
    },
    fillPages: [[{ ...fill }]],
    reads: 0,
  };
  const provider = {
    on: (k: string, f: () => void) => events.set(k, f),
    removeListener: (k: string) => events.delete(k),
    async request({ method, params }: { method: string; params: string[] }) {
      if (["eth_accounts", "eth_requestAccounts"].includes(method))
        return data.accounts;
      if (method === "eth_chainId") return data.chain;
      if (method === "eth_signTypedData_v4") {
        data.signatures.push(JSON.parse(params[1]).primaryType);
        return "0x" + "22".repeat(64) + "1b";
      }
      throw Error("unauthorized provider method");
    },
  };
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { okxwallet: provider }),
  );
  const mock = async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = new Request(input, init),
      path = new URL(r.url).pathname;
    data.paths.push(path);
    if (r.headers.has("RELAYER_API_KEY"))
      data.relayPaths.push(new URL(r.url).origin);
    if (path === "/auth/api-keys") return Response.json({ apiKeys: [token] });
    if (path === "/v1/account/transactions/params")
      return Response.json({ address: owner, nonce: "43" });
    if (path === "/v1/account/transactions/" + token)
      return Response.json({
        state: "STATE_CONFIRMED",
        transaction_id: token,
        transaction_hash: "0x" + "ae".repeat(32),
      });
    if (path === "/v1/user/session-signers")
      return Response.json({ wallet, signers: data.keys });
    if (path === "/v1/session-signers/authorizations") {
      const grant = await r.json();
      data.keys.push({
        address: grant.sessionSignerAddress,
        scopes: grant.scopes,
        valid_until: Number(grant.validUntil),
      });
      return Response.json({ status: "REGISTERED", transactionId: token });
    }
    if (path === "/v1/session-signers/revocations") {
      const revoke = await r.json();
      data.keys = data.keys.filter(
        (k) => k.address !== revoke.sessionSignerAddress,
      );
      return Response.json({ status: "CONFIRMED", transactionId: token });
    }
    if (path === "/deployed") return Response.json({ deployed: data.deployed });
    if (path === "/auth/api-key")
      return Response.json({
        apiKey: token,
        secret: btoa("offline"),
        passphrase: "test",
      });
    if (path === "/auth/ban-status/closed-only")
      return Response.json({ closed_only: data.closed });
    if (path === "/balance-allowance")
      return Response.json({
        balance: data.db,
        allowances: { [exchange]: data.allowance },
      });
    if (path === "/markets-by-token/" + outcome)
      return Response.json({ condition_id: condition });
    if (path === "/clob-markets/" + condition)
      return Response.json({
        mts: data.tick,
        nr: false,
        fd: { r: 0.07, e: 1 },
        t: [{ t: outcome, o: "Up" }],
      });
    if (path === "/order") {
      data.posted.push(await r.json());
      if (data.fail) throw Error("mock sensitive response");
      return Response.json(data.receipt);
    }
    if (
      path === "/data/trades" &&
      r.method === "GET" &&
      new URL(r.url).searchParams.get("asset_id") === outcome
    ) {
      const page =
        data.fillPages[Math.min(data.reads++, data.fillPages.length - 1)];
      if (!page) throw Error("mock private account error");
      return Response.json({
        count: page.length,
        data: page,
        limit: 100,
        next_cursor: "LTE=",
      });
    }
    throw Error("unmocked method");
  };
  vi.stubGlobal("fetch", mock);
  return { data, events };
}
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
test("real SDK codec, mocked OKX and CLOB: sign once, preflight before signature and POST", async () => {
  const { data } = fixture();
  const client = await connectOKX(wallet, vi.fn());
  expect(client.balance).toBe(4);
  const guard = vi.fn(async () => {});
  const outcome = await client.buy(req, guard);
  expect(outcome.status).toBe("matched");
  expect(data.reads).toBe(0);
  expect(guard).toHaveBeenCalledTimes(2);
  expect(data.signatures).toEqual(["ClobAuth", "TypedDataSign"]);
  expect(data.posted).toHaveLength(1);
  expect(data.posted[0]).toMatchObject({
    orderType: "FOK",
    order: { side: "BUY", tokenId: req.assetId, signatureType: 3 },
  });
});
test("refuse unrecognized deposit address or undeployed wallet without deploying", async () => {
  const { data } = fixture();
  await expect(connectOKX("0x" + "34".repeat(20), vi.fn())).rejects.toThrow(
    "不匹配",
  );
  data.deployed = false;
  await expect(connectOKX(wallet, vi.fn())).rejects.toThrow("未找到");
  expect(data.paths).not.toContain("/submit");
});
test("a close-only owner can view and refresh the account, without granting or ordering", async () => {
  const { data } = fixture();
  data.closed = true;
  const client = await connectOKX(wallet, vi.fn());
  expect(client.closeOnly).toBe(true);
  expect(client.balance).toBe(4);
  expect(client.sessionAddress).toBeNull();
  await expect(client.authorize("offline-relay")).rejects.toThrow("平仓");
  await expect(client.buy(req, vi.fn())).rejects.toThrow("平仓");
  await expect(client.buy(autoReq, vi.fn())).rejects.toThrow("平仓");
  data.db = "3000000";
  await client.refresh();
  expect(client.balance).toBe(3);
  expect(client.closeOnly).toBe(true);
  data.closed = false;
  await client.refresh();
  expect(client.closeOnly).toBe(false);
  data.closed = true;
  await expect(client.authorize("offline-relay")).rejects.toThrow("平仓");
  expect(client.closeOnly).toBe(true);
  expect(data.keys).toHaveLength(0);
  expect(data.signatures).toEqual(["ClobAuth"]);
  expect(data.posted).toHaveLength(0);
});

test("close-only hard-stops an active browser session and still permits revocation", async () => {
  const { client, data, buy } = await automatic();
  data.closed = true;
  await expect(client.refresh()).rejects.toThrow("平仓");
  expect(client.closeOnly).toBe(true);
  await expect(buy()).rejects.toThrow("平仓");
  await client.revoke();
  expect(data.keys).toHaveLength(0);
  expect(client.sessionAddress).toBeNull();
  expect(data.posted).toHaveLength(0);
});

test("a close-only account cannot start a local signer", async () => {
  const { data, grant, validUntil } = await externalGrant();
  data.closed = true;
  await expect(grant.connect(validUntil)).rejects.toThrow("平仓");
  expect(data.posted).toHaveLength(0);
  grant.close();
});

test("a restriction observed after signing still blocks dispatch", async () => {
  const { client, data } = await automatic();
  let count = 0;
  await expect(
    client.buy(autoReq, async () => {
      if (++count === 2) {
        data.closed = true;
        await client.refresh().catch(() => {});
      }
    }),
  ).rejects.toThrow();
  expect(count).toBe(2);
  expect(client.closeOnly).toBe(true);
  expect(data.posted).toHaveLength(0);
});

test("closed-only, no session, insufficient allowance and balances cannot post", async () => {
  const { data } = fixture();
  const client = await connectOKX(wallet, vi.fn());
  await expect(
    client.buy({ ...req, automated: true }, vi.fn()),
  ).rejects.toThrow("会话");
  data.closed = true;
  await expect(client.buy(req, vi.fn())).rejects.toThrow("平仓");
  data.closed = false;
  await client.refresh();
  data.allowance = "100";
  await expect(client.buy(req, vi.fn())).rejects.toThrow("额度");
  data.db = "99";
  await expect(client.buy(req, vi.fn())).rejects.toThrow("余额");
  expect(data.signatures).toEqual(["ClobAuth"]);
  expect(data.posted).toHaveLength(0);
});
test("disconnection after signature but before dispatch halts a pending FOK", async () => {
  const { data, events } = fixture();
  const stop = vi.fn();
  const client = await connectOKX(wallet, stop);
  let n = 0;
  await expect(
    client.buy(req, async () => {
      if (++n === 2) events.get("accountsChanged")!();
    }),
  ).rejects.toThrow();
  expect(stop).toHaveBeenCalledOnce();
  expect(data.posted).toHaveLength(0);
  expect(data.signatures).toEqual(["ClobAuth", "TypedDataSign"]);
});
test("an ambiguous network failure is never retried, raw contents stay private", async () => {
  const { data } = fixture();
  data.fail = true;
  const client = await connectOKX(wallet, vi.fn());
  const e = await client.buy(req, vi.fn()).catch((e) => e);
  expect(e).toBeInstanceOf(UnknownExecution);
  expect(e.message).not.toContain("sensitive");
  expect(data.posted).toHaveLength(1);
});
test("CLOB-only session uses its own signer offline and can be revoked", async () => {
  const { data } = fixture();
  const client = await connectOKX(wallet, vi.fn());
  const saved: string[] = [];
  await client.authorize("offline-relay", (addr) => {
    expect(data.keys).toHaveLength(0);
    saved.push(addr);
  });
  expect(saved).toEqual([client.sessionAddress]);
  expect(client.validUntil).toBeGreaterThan(Date.now() / 1000);
  expect(data.keys).toHaveLength(1);
  expect(data.keys[0].scopes).toEqual(["CLOB"]);
  expect(data.keys[0].address).toBe(client.sessionAddress?.toLowerCase());
  expect(data.relayPaths.length).toBeGreaterThan(0);
  expect(new Set(data.relayPaths)).toEqual(
    new Set(["https://relayer-v2.polymarket.com"]),
  );
  const res = await client.buy({ ...req, automated: true }, vi.fn());
  expect(res.status).toEqual("matched");
  expect(data.reads).toBe(1);
  expect(data.posted).toHaveLength(1);
  expect(data.signatures).toEqual(["ClobAuth", "Batch"]);
  await client.revoke();
  expect(data.keys).toHaveLength(0);
  expect(client.validUntil).toBeNull();
  expect(client.sessionAddress).toBeNull();
  await expect(
    client.buy({ ...req, automated: true }, vi.fn()),
  ).rejects.toThrow("会话");
  expect(data.posted).toHaveLength(1);
});

async function automatic() {
  const { data, events } = fixture();
  const client = await connectOKX(wallet, vi.fn());
  await client.authorize("offline-relay");
  return {
    data,
    events,
    client,
    buy: (maxSpend = req.maxSpend) =>
      client.buy({ ...req, automated: true, maxSpend }, vi.fn()),
  };
}

function interrupt(path: string, reply: () => Response | Promise<Response>) {
  const mock = fetch;
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      return new URL(request.url).pathname === path ? reply() : mock(request);
    },
  );
  return () => vi.stubGlobal("fetch", mock);
}

test.each([408, 429, 503])(
  "a temporary read failure (HTTP %i) pauses only browser session checks",
  async (status) => {
    const { client, data, buy } = await automatic();
    const reset = interrupt(
      "/balance-allowance",
      () => new Response("private", { status }),
    );
    const err = await client.refresh().catch((e) => e);
    expect(err).toBeInstanceOf(NetworkPause);
    expect(err.message).not.toContain("private");
    await expect(buy()).rejects.toBeInstanceOf(NetworkPause);
    await expect(client.buy(req, vi.fn())).rejects.toThrow("未提交");
    expect(data.posted).toHaveLength(0);
    reset();
    await client.refresh();
    expect(client.sessionAddress?.toLowerCase()).toBe(data.keys[0].address);
    expect(data.posted).toHaveLength(0);
  },
);

test.each([
  new TypeError("failed to fetch"),
  new DOMException("timeout", "TimeoutError"),
])("a native GET failure (%s) pauses before signing", async (error) => {
  const { data, buy } = await automatic();
  interrupt("/markets-by-token/" + outcome, () => {
    throw error;
  });
  await expect(buy()).rejects.toBeInstanceOf(NetworkPause);
  expect(data.posted).toHaveLength(0);
});

test("an SDK GET deadline on the account read can pause", async () => {
  const { client, data } = await automatic();
  vi.useFakeTimers();
  const pending = vi.fn(() => new Promise<Response>(() => {}));
  interrupt("/balance-allowance", pending);
  const paused = expect(client.refresh()).rejects.toBeInstanceOf(NetworkPause);
  await vi.waitFor(() => expect(pending).toHaveBeenCalledOnce());
  await vi.advanceTimersByTimeAsync(6100);
  await paused;
  expect(data.posted).toHaveLength(0);
});

test.each(["closed", "revoked", "HTTP 403", "allowance", "disconnect"])(
  "a GET outage cannot mask %s",
  async (failure) => {
    const { events, data, client, buy } = await automatic();
    if (failure === "allowance") data.allowance = "1";
    if (failure === "revoked") data.keys = [];
    if (failure === "closed") data.closed = true;
    if (failure === "HTTP 403")
      interrupt(
        "/v1/user/session-signers",
        () => new Response("private", { status: 403 }),
      );
    interrupt(
      failure === "allowance"
        ? "/auth/ban-status/closed-only"
        : "/balance-allowance",
      () => {
        if (failure === "disconnect") events.get("disconnect")!();
        throw new TypeError("private");
      },
    );
    const error = await buy().catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(NetworkPause);
    expect(error.message).not.toContain("private");
    if (failure === "revoked" || failure === "disconnect")
      expect(client.validUntil).toBeNull();
    expect(data.posted).toHaveLength(0);
  },
);

test.each([1, 2])(
  "a read-only guard interruption at check %i stays distinguishable before POST",
  async (at) => {
    const { client, data } = await automatic();
    let check = 0;
    await expect(
      client.buy(autoReq, async () => {
        if (++check === at) throw new NetworkPause();
      }),
    ).rejects.toBeInstanceOf(NetworkPause);
    expect(check).toBe(at);
    expect(data.posted).toHaveLength(0);
  },
);

test("unclassified or spoofed guard exceptions never imply an outage", async () => {
  const { client, data } = await automatic();
  for (const error of [
    new TypeError("private"),
    Object.assign(Error("private"), { name: "NetworkPause" }),
  ]) {
    await expect(
      client.buy(autoReq, async () => {
        throw error;
      }),
    ).rejects.toThrow("未提交");
  }
  expect(data.posted).toHaveLength(0);
});

test("an outage at dispatch is never a resumable read failure", async () => {
  const { buy } = await automatic();
  const post = vi.fn(() => {
    throw new TypeError("failed to fetch");
  });
  interrupt("/order", post);
  await expect(buy()).rejects.toBeInstanceOf(UnknownExecution);
  expect(post).toHaveBeenCalledOnce();
});

test("a post-dispatch confirmation failure preserves the accepted order ID", async () => {
  const { buy, data } = await automatic();
  interrupt("/data/trades", () => new Response("", { status: 503 }));
  expect(await buy()).toEqual({ status: "submitted", orderId });
  expect(data.posted).toHaveLength(1);
});

test("a manual connection with no active trading session still fails closed offline", async () => {
  const { data } = fixture();
  const client = await connectOKX(wallet, vi.fn());
  interrupt("/balance-allowance", () => {
    throw new TypeError("private");
  });
  await expect(client.refresh()).rejects.toThrow("账户核验失败");
  await expect(client.buy(req, vi.fn())).rejects.toThrow("未提交");
  expect(data.posted).toHaveLength(0);
});

test("fee-adjusted automatic principal must match before signature or POST", async () => {
  const { data, buy } = await automatic();
  await expect(buy(3)).rejects.toThrow();
  expect(data.posted).toHaveLength(0);
  expect(data.reads).toBe(0);
});

test("an automatic FOK requires every execution to be confirmed for that order", async () => {
  const { data, buy } = await automatic();
  const first = { ...fill, size: "4" };
  const second = {
    ...fill,
    size: "2.000000",
    id: "22222222-2222-4222-8222-222222222222",
  };
  data.receipt.tradeIDs.push(second.id);
  data.fillPages = [
    [first, { ...second, status: "MINED" }],
    [first, second, { ...fill, id: "unrelated", taker_order_id: "other" }],
  ];
  vi.useFakeTimers();
  const result = buy();
  await vi.waitFor(() => expect(data.reads).toBe(1), { interval: 10 });
  await vi.advanceTimersByTimeAsync(1800);
  expect(await result).toEqual({ status: "matched", orderId });
  expect(data.reads).toBe(2);
  expect(data.posted).toHaveLength(1);
});

test("a queued order can be identified by the taker order ID after placement", async () => {
  const { data, buy } = await automatic();
  Object.assign(data.receipt, {
    status: "delayed",
    makingAmount: "0",
    takingAmount: "0",
    tradeIDs: [],
  });
  data.fillPages.unshift([]);
  vi.useFakeTimers();
  const result = buy();
  await vi.waitFor(() => expect(data.reads).toBe(1), { interval: 10 });
  await vi.advanceTimersByTimeAsync(1800);
  expect(await result).toEqual({ status: "matched", orderId });
  expect(data.reads).toBe(2);
  expect(data.posted).toHaveLength(1);
});

test.each(["failed", "partial", "duplicate", "asset", "order", "read error"])(
  "an unverifiable automatic fill (%s) retains the accepted ID without reposting",
  async (reason) => {
    const { data, buy } = await automatic();
    const row = data.fillPages[0][0];
    if (reason === "failed") {
      row.size = "4";
      data.fillPages[0].push({
        ...fill,
        id: "second",
        size: "2",
        status: "FAILED",
      });
    }
    if (reason === "partial") data.receipt.makingAmount = "2.999999";
    if (reason === "duplicate") data.fillPages[0].push(row);
    if (reason === "asset") row.asset_id = String(BigInt(outcome) + 1n);
    if (reason === "order") row.taker_order_id = "other";
    if (reason === "read error") data.fillPages = [];
    expect(await buy()).toEqual({ status: "submitted", orderId });
    expect(data.posted).toHaveLength(1);
  },
);

test("a missing execution waits at most 25 seconds and never repeats the POST", async () => {
  const { data, buy } = await automatic();
  data.receipt.tradeIDs.push("absent");
  vi.useFakeTimers();
  const result = buy();
  await vi.waitFor(() => expect(data.reads).toBe(1), { interval: 10 });
  await vi.advanceTimersByTimeAsync(1600);
  await vi.waitFor(() => expect(data.reads).toBe(2), { interval: 10 });
  await vi.advanceTimersByTimeAsync(23410);
  expect(await result).toEqual({ status: "submitted", orderId });
  const reads = data.reads;
  expect(reads).toBeGreaterThan(1);
  expect(reads).toBeLessThanOrEqual(17);
  await vi.advanceTimersByTimeAsync(5000);
  expect(data.reads).toBe(reads);
  expect(data.posted).toHaveLength(1);
});

test("disconnect while checking fills stops further reads without losing the ID", async () => {
  const { data, events, buy } = await automatic();
  data.fillPages = [[]];
  vi.useFakeTimers();
  const result = buy();
  await vi.waitFor(() => expect(data.reads).toBe(1), { interval: 10 });
  await vi.advanceTimersByTimeAsync(100);
  events.get("accountsChanged")!();
  expect(await result).toEqual({ status: "submitted", orderId });
  expect(data.reads).toBe(1);
  expect(data.posted).toHaveLength(1);
});

test("recovery revokes only the exact CLOB key for this owner", async () => {
  const { data } = fixture();
  const session = "0x" + "ab".repeat(20);
  data.keys.push({
    address: session,
    scopes: ["ALL"],
    valid_until: Math.floor(Date.now() / 1000) + 1000,
  });
  const client = await connectOKX(wallet, vi.fn());
  await expect(client.revokeStored(session, "offline-relay")).rejects.toThrow(
    "未找到",
  );
  expect(data.signatures).toEqual(["ClobAuth"]);
  data.keys[0].scopes = ["CLOB"];
  await client.revokeStored(session, "offline-relay");
  expect(data.keys).toHaveLength(0);
  expect(data.signatures).toEqual(["ClobAuth", "Batch"]);
});
test("session signer fails closed after external revocation or scope change", async () => {
  const { data } = fixture();
  const client = await connectOKX(wallet, vi.fn());
  await expect(client.authorize("0x" + "ac".repeat(32))).rejects.toThrow(
    "私钥",
  );
  expect(data.relayPaths).toHaveLength(0);
  await client.authorize("offline-relay");
  data.keys[0].scopes = ["ALL"];
  await expect(
    client.buy({ ...req, automated: true }, vi.fn()),
  ).rejects.toThrow("授权");
  expect(client.validUntil).toBeNull();
  expect(data.posted).toHaveLength(0);
  await expect(
    client.buy({ ...req, automated: true }, vi.fn()),
  ).rejects.toThrow("会话");
});
test("wrong network or no consent before dispatch is fail-closed", async () => {
  const { data } = fixture();
  data.chain = "0x1";
  await expect(connectOKX(wallet, vi.fn())).rejects.toThrow("Polygon");
  expect(data.paths).toHaveLength(0);
  data.chain = "0x89";
  const client = await connectOKX(wallet, vi.fn());
  await expect(
    client.buy(req, async () => {
      throw Error("simulated stop");
    }),
  ).rejects.toThrow();
  expect(data.signatures).toEqual(["ClobAuth"]);
  expect(data.posted).toHaveLength(0);
});

test("blocked recovery storage prevents grant dispatch", async () => {
  const { data } = fixture();
  const client = await connectOKX(wallet, vi.fn());
  await expect(
    client.authorize("offline-relay", () => {
      throw Error("storage disabled");
    }),
  ).rejects.toThrow();
  expect(data.keys).toHaveLength(0);
  expect(client.sessionAddress).toBeNull();
  expect(client.validUntil).toBeNull();
  client.close();
});

const autoReq = { ...req, automated: true };
async function externalGrant() {
  const { data, events } = fixture();
  const ownerWallet = await connectOKX(wallet, vi.fn());
  const grant = await createLocalSigner(owner, wallet);
  const recorded = vi.fn();
  await ownerWallet.authorize("offline-relay", recorded, grant.address);
  expect(recorded).toHaveBeenCalledWith(grant.address);
  expect(data.keys).toEqual([
    {
      address: grant.address.toLowerCase(),
      scopes: ["CLOB"],
      valid_until: ownerWallet.validUntil,
    },
  ]);
  expect(ownerWallet.sessionAddress).toBe(grant.address);
  expect(JSON.parse(JSON.stringify(grant))).toEqual({ address: grant.address });
  return {
    data,
    events,
    grant,
    ownerWallet,
    validUntil: ownerWallet.validUntil!,
  };
}

test("owner grants only to the Node public address, Node trades after browser closes", async () => {
  const { data, grant, ownerWallet, validUntil } = await externalGrant();
  await expect(ownerWallet.buy(autoReq, vi.fn())).rejects.toThrow("会话");
  ownerWallet.close();
  vi.stubGlobal("window", undefined);
  const count = data.paths.length,
    relayCount = data.relayPaths.length;
  const upstream = fetch;
  const callers = new Set<string>();
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const caller = request.headers.get("POLY_ADDRESS");
      if (caller) callers.add(caller.toLowerCase());
      expect(request.redirect).toBe("error");
      expect(request.credentials).toBe("omit");
      return upstream(request);
    },
  );
  const client = await grant.connect(validUntil);
  expect(client.validUntil).toBe(validUntil);
  expect(client.sessionAddress).toBe(grant.address);
  expect(client.owner.toLowerCase()).toBe(owner);
  expect(client.wallet.toLowerCase()).toBe(wallet);
  expect(client.balance).toBe(4);
  await expect(client.buy(req, vi.fn())).rejects.toThrow("自动单");
  await expect(client.authorize("fake-relay")).rejects.toThrow();
  await expect(client.revoke()).rejects.toThrow();
  await expect(
    client.revokeStored(grant.address, "fake-relay"),
  ).rejects.toThrow();
  await expect(grant.connect(validUntil)).rejects.toThrow("已使用");
  const guard = vi.fn(async () => {});
  expect(await client.buy(autoReq, guard)).toEqual({
    status: "matched",
    orderId,
  });
  expect(guard).toHaveBeenCalledTimes(2);
  expect(callers).toEqual(new Set([grant.address.toLowerCase()]));
  expect(data.posted).toHaveLength(1);
  expect(data.reads).toBe(1);
  expect(data.signatures).toEqual(["ClobAuth", "Batch"]);
  expect(data.paths.slice(count)).not.toContain("/v1/user/session-signers");
  expect(data.relayPaths.length).toBe(relayCount);
  grant.close();
  expect(client.validUntil).toBeNull();
  await expect(client.buy(autoReq, vi.fn())).rejects.toThrow("断开");
  expect(data.posted).toHaveLength(1);
});

test("owner confirms only a matching active CLOB grant and can revoke it after restart", async () => {
  const { data, ownerWallet, grant } = await externalGrant();
  data.keys[0].scopes = ["ALL"];
  await expect(ownerWallet.refresh()).rejects.toThrow("授权");
  expect(ownerWallet.validUntil).toBeNull();
  data.keys[0].scopes = ["CLOB"];
  grant.close();
  ownerWallet.close();
  const again = await connectOKX(wallet, vi.fn());
  await again.revokeStored(grant.address, "offline-relay");
  expect(data.keys).toHaveLength(0);
  expect(data.posted).toHaveLength(0);
});

test("the granting page can revoke a local session directly", async () => {
  const { data, ownerWallet, grant } = await externalGrant();
  grant.close();
  await ownerWallet.revoke();
  expect(data.keys).toHaveLength(0);
  expect(ownerWallet.sessionAddress).toBeNull();
  expect(ownerWallet.validUntil).toBeNull();
});

const nextSession = "0x" + "45".repeat(20);
const unrelatedSession = "0x" + "67".repeat(20);
test("after a reload one key replaces only the receipt the owner confirmed", async () => {
  const { data, ownerWallet, grant } = await externalGrant();
  ownerWallet.close();
  grant.close();
  data.keys.push({ ...data.keys[0], address: unrelatedSession });
  const client = await connectOKX(wallet, vi.fn());
  const replace = { previous: grant.address, retired: vi.fn(), check: vi.fn() };
  const record = vi.fn();
  const renewal = client.authorize(
    "offline-relay",
    record,
    nextSession,
    replace,
  );
  replace.previous = unrelatedSession;
  await expect(
    client.authorize("offline-relay", record, nextSession, replace),
  ).rejects.toThrow("等待");
  await renewal;
  expect(replace.retired).toHaveBeenCalledTimes(1);
  expect(record).toHaveBeenCalledWith(nextSession);
  expect(data.keys.map((k) => k.address)).toEqual([
    unrelatedSession,
    nextSession,
  ]);
});
test("replace exactly the stopped external grant with the in-memory Relayer client", async () => {
  const { data, ownerWallet, grant } = await externalGrant();
  grant.close();
  const other = { ...data.keys[0], address: unrelatedSession };
  data.keys.push(other);
  expect(ownerWallet.canReuseRelayer).toBe(true);
  let receipt = grant.address;
  let retired = false;
  const replace = {
    previous: receipt,
    check: () => expect(receipt).toBe(retired ? "" : grant.address),
    retired: () => {
      expect(data.keys).toEqual([other]);
      expect(receipt).toBe(grant.address);
      retired = true;
      receipt = "";
    },
  };
  await ownerWallet.authorize(
    "",
    (address) => {
      expect(receipt).toBe("");
      expect(data.keys).toEqual([other]);
      receipt = address;
    },
    nextSession,
    replace,
  );
  expect(receipt).toBe(nextSession);
  expect(ownerWallet.sessionAddress).toBe(nextSession);
  expect(ownerWallet.validUntil).toBeGreaterThan(Date.now() / 1000);
  expect(data.keys).toEqual([
    other,
    {
      address: nextSession,
      scopes: ["CLOB"],
      valid_until: ownerWallet.validUntil,
    },
  ]);
  expect(data.signatures).toEqual(["ClobAuth", "Batch", "Batch", "Batch"]);
  expect(data.posted).toEqual([]);
  expect(ownerWallet.canReuseRelayer).toBe(true);
  ownerWallet.close();
  expect(ownerWallet.canReuseRelayer).toBe(false);
});
test.each([false, true])(
  "already absent grant needs no revocation (reconnected %s)",
  async (reconnect) => {
    const { data, ownerWallet, grant } = await externalGrant();
    grant.close();
    data.keys = [];
    if (reconnect) ownerWallet.close();
    const client = reconnect ? await connectOKX(wallet, vi.fn()) : ownerWallet;
    const retired = vi.fn();
    const record = vi.fn();
    const replace = { previous: grant.address, retired, check: vi.fn() };
    if (reconnect) {
      expect(client.canReuseRelayer).toBe(false);
      await expect(
        client.authorize("", record, nextSession, replace),
      ).rejects.toThrow("Relayer");
      expect(retired).not.toHaveBeenCalled();
    }
    await client.authorize(
      reconnect ? "offline-relay" : "",
      record,
      nextSession,
      replace,
    );
    expect(retired).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(nextSession);
    expect(data.paths).not.toContain("/v1/session-signers/revocations");
    expect(data.keys.map((k) => k.address)).toEqual([nextSession]);
  },
);
test.each([
  "wrong scope",
  "duplicate",
  "collision",
  "wrong old address",
  "same address",
  "browser",
])(
  "a replacement fails before signing if the previous or next address is unsafe: %s",
  async (reason) => {
    const { data, ownerWallet, grant } = await externalGrant();
    grant.close();
    if (reason === "wrong scope") data.keys[0].scopes = ["ALL"];
    if (reason === "duplicate") data.keys.push({ ...data.keys[0] });
    if (reason === "collision")
      data.keys.push({ ...data.keys[0], address: nextSession });
    const next =
      reason === "browser"
        ? undefined
        : reason === "same address"
          ? grant.address
          : nextSession;
    const retired = vi.fn();
    const record = vi.fn();
    await expect(
      ownerWallet.authorize("", record, next, {
        previous:
          reason === "wrong old address" ? unrelatedSession : grant.address,
        retired,
        check: vi.fn(),
      }),
    ).rejects.toThrow();
    expect(data.signatures).toEqual(["ClobAuth", "Batch"]);
    expect(data.paths).not.toContain("/v1/session-signers/revocations");
    expect(ownerWallet.sessionAddress).toBe(grant.address);
    expect(retired).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  },
);
test.each(["revoke", "authorize"])(
  "stale receipt after %s signature prevents its POST",
  async (phase) => {
    const { data, ownerWallet, grant } = await externalGrant();
    grant.close();
    const retired = vi.fn();
    const record = vi.fn();
    await expect(
      ownerWallet.authorize("", record, nextSession, {
        previous: grant.address,
        retired,
        check: () => {
          if (data.signatures.length === (phase === "revoke" ? 3 : 4))
            throw Error("another tab changed the receipt");
        },
      }),
    ).rejects.toThrow();
    expect(retired).toHaveBeenCalledTimes(phase === "revoke" ? 0 : 1);
    expect(record).not.toHaveBeenCalled();
    expect(data.keys.map((k) => k.address)).toEqual(
      phase === "revoke" ? [grant.address.toLowerCase()] : [],
    );
    expect(ownerWallet.validUntil).toBeNull();
  },
);
test("a failed owner recheck after revocation retains the receipt and prevents a new grant", async () => {
  const { data, ownerWallet, grant } = await externalGrant();
  grant.close();
  const upstream = fetch;
  let confirmations = 0;
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (
        data.keys.length === 0 &&
        new URL(request.url).pathname === "/v1/user/session-signers" &&
        ++confirmations > 1
      )
        return new Response(null, { status: 403 });
      return upstream(request);
    },
  );
  const retired = vi.fn();
  const record = vi.fn();
  await expect(
    ownerWallet.authorize("", record, nextSession, {
      previous: grant.address,
      retired,
      check: vi.fn(),
    }),
  ).rejects.toThrow();
  expect(confirmations).toBe(2);
  expect(ownerWallet.sessionAddress).toBe(grant.address);
  expect(retired).not.toHaveBeenCalled();
  expect(record).not.toHaveBeenCalled();
  expect(data.keys).toEqual([]);
});

test("Node validates both supported Deposit Wallet deployments, refuses unrelated wallets and addresses before login", async () => {
  const { data } = fixture();
  const beaconWallet = "0xC9F11F70c330c76864b6cb8F730d9DCA4c4e6531";
  const first = await createLocalSigner(owner, wallet),
    second = await createLocalSigner(owner, beaconWallet);
  expect(first.address).not.toBe(second.address);
  first.close();
  second.close();
  await expect(
    first.connect(Math.floor(Date.now() / 1000) + 5000),
  ).rejects.toThrow("关闭");
  for (const value of [
    owner,
    "0x" + "35".repeat(20),
    "0x" + "00".repeat(20),
    "invalid",
  ]) {
    await expect(createLocalSigner(owner, value)).rejects.toThrow();
  }
  expect(data.paths).toHaveLength(0);
  const w = await connectOKX(wallet, vi.fn());
  for (const value of [owner, wallet, "0x" + "00".repeat(20), "", "invalid"]) {
    await expect(w.authorize("offline-relay", vi.fn(), value)).rejects.toThrow(
      "地址无效",
    );
  }
  expect(data.keys).toHaveLength(0);
});

test("the local session fails closed on expiry, closed-only, insufficient collateral or missing allowance", async () => {
  const { data, grant, ownerWallet, validUntil } = await externalGrant();
  ownerWallet.close();
  const client = await grant.connect(validUntil);
  data.closed = true;
  await expect(client.buy(autoReq, vi.fn())).rejects.toThrow("平仓");
  data.closed = false;
  expect(client.closeOnly).toBe(true);
  await client.refresh();
  expect(client.closeOnly).toBe(false);
  data.allowance = "0";
  await expect(client.buy(autoReq, vi.fn())).rejects.toThrow("额度");
  data.allowance = "4000000";
  data.db = "200";
  await expect(client.buy(autoReq, vi.fn())).rejects.toThrow("余额");
  data.db = "4000000";
  vi.useFakeTimers();
  vi.setSystemTime(validUntil * 1000);
  await expect(client.buy(autoReq, vi.fn())).rejects.toThrow("过期");
  expect(data.posted).toHaveLength(0);
  grant.close();
});

test("invalid or stale grant lifetimes cannot log in as a session", async () => {
  const { data } = fixture();
  const now = Math.floor(Date.now() / 1000);
  for (const value of [0, NaN, now, now + 150.5, now + 181 * 86400]) {
    const grant = await createLocalSigner(owner, wallet);
    await expect(grant.connect(value)).rejects.toThrow("期限");
  }
  expect(data.paths).toHaveLength(0);
});

test("loss of CLOB permission refuses a Node order before signing", async () => {
  const { data, grant, validUntil } = await externalGrant();
  const client = await grant.connect(validUntil);
  const upstream = fetch;
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname === "/balance-allowance")
        return new Response("mock private error", { status: 403 });
      return upstream(request);
    },
  );
  const guard = vi.fn();
  await expect(client.buy(autoReq, guard)).rejects.toThrow("未提交");
  expect(guard).not.toHaveBeenCalled();
  expect(data.posted).toHaveLength(0);
  client.close();
});

test.each([408, 502, 503])(
  "only pre-reservation Node refresh reports retriable HTTP %i",
  async (status) => {
    const { data, grant, validUntil } = await externalGrant();
    const client = await grant.connect(validUntil);
    const outage = vi.fn(() => new Response("private", { status }));
    const reset = interrupt("/balance-allowance", outage);
    await expect(client.refresh()).rejects.toBeInstanceOf(NetworkPause);
    expect(outage).toHaveBeenCalledOnce();
    await expect(client.buy(autoReq, vi.fn())).rejects.toThrow("未提交");
    expect(data.posted).toHaveLength(0);
    reset();
    await client.refresh();
    expect(client.validUntil).toBe(validUntil);
    grant.close();
  },
);

function stalledBody(status = 200) {
  const cancel = vi.fn();
  const reply = vi.fn(
    () =>
      new Response(new ReadableStream({ cancel }), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
  );
  return { cancel, reply };
}

test.each(["deadline", "stop"])(
  "Node %s cancels an account body stalled after successful headers",
  async (reason) => {
    const { data, grant, validUntil } = await externalGrant();
    const client = await grant.connect(validUntil);
    vi.useFakeTimers();
    const { cancel, reply } = stalledBody();
    const reset = interrupt("/balance-allowance", reply);
    const outcome = client.refresh().catch((error) => error);
    await vi.waitFor(() => expect(reply).toHaveBeenCalledOnce());
    if (reason === "stop") grant.close();
    else await vi.advanceTimersByTimeAsync(6100);
    const error = await outcome;
    expect(error).toBeInstanceOf(Error);
    expect(cancel).toHaveBeenCalledOnce();
    expect(reply).toHaveBeenCalledOnce();
    expect(data.posted).toHaveLength(0);
    if (reason === "deadline") {
      expect(error).toBeInstanceOf(NetworkPause);
      reset();
      await client.refresh();
      expect(client.validUntil).toBe(validUntil);
      grant.close();
    } else {
      expect(error).not.toBeInstanceOf(NetworkPause);
      expect(client.validUntil).toBeNull();
    }
  },
);

test.each([401, 403, 429, 451])(
  "Node refuses HTTP %i on headers, even when the body never arrives",
  async (status) => {
    const { data, grant, validUntil } = await externalGrant();
    const client = await grant.connect(validUntil);
    const { reply, cancel } = stalledBody(status);
    interrupt("/balance-allowance", reply);
    const error = await client.refresh().catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(NetworkPause);
    if (status === 429) expect(error).toBeInstanceOf(WalletRateLimit);
    if (status === 401) expect(error).toBeInstanceOf(InvalidSession);
    expect(cancel).toHaveBeenCalledOnce();
    expect(reply).toHaveBeenCalledOnce();
    expect(data.posted).toHaveLength(0);
    grant.close();
  },
);

test("a simultaneous account read failure cannot hide an invalid session before a GTD order", async () => {
  const { data, grant, validUntil } = await externalGrant();
  const client = await grant.connect(validUntil);
  interrupt(
    "/auth/ban-status/closed-only",
    () => new Response(null, { status: 403 }),
  );
  interrupt("/balance-allowance", () => new Response(null, { status: 401 }));
  await expect(client.refresh()).rejects.toBeInstanceOf(InvalidSession);
  expect(client.validUntil).toBeNull();
  expect(data.posted).toHaveLength(0);
  grant.close();
});

test("a temporary GET failure cannot mask a concurrent CLOB refusal on Node", async () => {
  const { data, grant, validUntil } = await externalGrant();
  const client = await grant.connect(validUntil);
  data.closed = true;
  interrupt("/balance-allowance", () => {
    throw new TypeError("private");
  });
  await expect(client.refresh()).rejects.toThrow("只允许平仓");
  expect(data.posted).toHaveLength(0);
  grant.close();
});

test("Node retries a dropped read on the next refresh but treats TLS failure as hard", async () => {
  const { data, grant, validUntil } = await externalGrant();
  const client = await grant.connect(validUntil);
  const failures = vi
    .fn()
    .mockRejectedValueOnce(new TypeError("private"))
    .mockRejectedValueOnce(
      new TypeError("private", { cause: { code: "CERT_HAS_EXPIRED" } }),
    );
  const reset = interrupt("/balance-allowance", failures);
  await expect(client.refresh()).rejects.toBeInstanceOf(NetworkPause);
  const tls = await client.refresh().catch((e) => e);
  expect(tls).toBeInstanceOf(Error);
  expect(tls).not.toBeInstanceOf(NetworkPause);
  expect(tls.message).not.toContain("private");
  expect(failures).toHaveBeenCalledTimes(2);
  reset();
  await client.refresh();
  expect(data.posted).toHaveLength(0);
  grant.close();
});

test("a stalled POST response is unknown and the order is never resent", async () => {
  const { grant, validUntil } = await externalGrant();
  const client = await grant.connect(validUntil);
  vi.useFakeTimers();
  const { cancel, reply } = stalledBody();
  interrupt("/order", reply);
  const outcome = client.buy(autoReq, vi.fn()).catch((error) => error);
  await vi.waitFor(() => expect(reply).toHaveBeenCalledOnce());
  await vi.advanceTimersByTimeAsync(20_100);
  expect(await outcome).toBeInstanceOf(UnknownExecution);
  expect(cancel).toHaveBeenCalledOnce();
  expect(reply).toHaveBeenCalledOnce();
  grant.close();
});

test("stop after dispatch still preserves the acknowledged order ID", async () => {
  const { data, grant, validUntil } = await externalGrant();
  const client = await grant.connect(validUntil);
  const accepted = vi.fn(() => {
    grant.close();
    return Response.json(data.receipt);
  });
  interrupt("/order", accepted);
  await expect(client.buy(autoReq, vi.fn())).resolves.toEqual({
    status: "submitted",
    orderId,
  });
  expect(accepted).toHaveBeenCalledOnce();
  expect(client.validUntil).toBeNull();
});

test("Node stop interrupts an order even after signature, before HTTP POST", async () => {
  const { data, grant, validUntil } = await externalGrant();
  const client = await grant.connect(validUntil);
  let count = 0;
  await expect(
    client.buy(autoReq, async () => {
      if (++count === 2) grant.close();
    }),
  ).rejects.toThrow();
  expect(count).toBe(2);
  expect(data.posted).toHaveLength(0);
  expect(client.validUntil).toBeNull();
});

test("an ambiguous Node order is never re-sent and raises the shared UnknownExecution", async () => {
  const { data, grant, validUntil } = await externalGrant();
  const client = await grant.connect(validUntil);
  data.fail = true;
  await expect(client.buy(autoReq, vi.fn())).rejects.toBeInstanceOf(
    UnknownExecution,
  );
  expect(data.posted).toHaveLength(1);
  grant.close();
});

test("a fully failed set of trade receipts is not presumed filled", async () => {
  const { data, buy } = await automatic();
  data.fillPages[0][0].status = "TRADE_STATUS_FAILED";
  expect(await buy()).toEqual({ status: "rejected", orderId });
  expect(data.posted).toHaveLength(1);
});
test.each([401, 403, 451])(
  "an explicit API refusal (%i) is not an unknown execution",
  async (status) => {
    const { buy } = await automatic();
    const deny = vi.fn(() => Response.json({ error: "denied" }, { status }));
    interrupt("/order", deny);
    await expect(buy()).resolves.toMatchObject({ status: "rejected" });
    expect(deny).toHaveBeenCalledOnce();
  },
);
test.each([401, 403, 503])(
  "Node credential invalidation requires a definitive unauthorized response (%s)",
  async (status) => {
    const { data, grant, validUntil } = await externalGrant();
    const client = await grant.connect(validUntil);
    interrupt("/balance-allowance", () =>
      Response.json({ error: "denied" }, { status }),
    );
    await expect(client.refresh()).rejects.toThrow();
    expect(client.validUntil).toBe(status === 401 ? null : validUntil);
    expect(data.posted).toHaveLength(0);
    grant.close();
  },
);

const receipt = {
  t: 1_800_000_000,
  claimed: 1_800_000_003,
  conditionId: condition,
  orderId,
  side: 1 as const,
  price: 0.53,
  shares: 5.660377,
  cost: 325,
};
async function receiptFixture() {
  const { data, grant, ownerWallet, validUntil } = await externalGrant();
  const client = await grant.connect(validUntil);
  const order = {
    id: orderId,
    created_at: receipt.claimed + 1,
    expiration: "0",
    maker_address: wallet,
    owner: token,
    market: condition,
    asset_id: outcome,
    side: "BUY",
    price: "0.53",
    order_type: "FOK",
    outcome: "Up",
    original_size: "5.660377",
    size_matched: "6",
    status: "MATCHED",
    associate_trades: [] as string[],
  };
  const quotes = {
    mts: 0.01,
    nr: false,
    fd: { r: 0.07, e: 1 },
    t: [
      { t: "111", o: "Down" },
      { t: outcome, o: "Up" },
    ],
  };
  const requests: Request[] = [];
  const get = fetch;
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request);
      const path = new URL(request.url).pathname;
      if (path === "/data/order/" + orderId) return Response.json(order);
      if (path === "/clob-markets/" + condition) return Response.json(quotes);
      return get(request);
    },
  );
  const run = (claimed = receipt.claimed) =>
    client.verifyReceipt!({ ...receipt, claimed });
  const end = () => {
    expect(data.posted).toHaveLength(0);
    expect(
      requests.every(
        (r) => r.method === "GET" && !r.headers.has("RELAYER_API_KEY"),
      ),
    ).toBe(true);
    grant.close();
    ownerWallet.close();
  };
  return { requests, run, end, data, order, quotes, grant, ownerWallet };
}

test("Node verifies a complete FOK fill with only authenticated order and trade reads", async () => {
  const { run, end, requests, grant, ownerWallet } = await receiptFixture();
  expect(await ownerWallet.verifyReceipt!(receipt)).toBe("review");
  expect(requests).toHaveLength(0);
  expect(await run()).toBe("matched");
  expect(requests.map((r) => new URL(r.url).pathname)).toEqual([
    "/data/order/" + orderId,
    "/clob-markets/" + condition,
    "/data/trades",
  ]);
  for (const i of [0, 2]) {
    expect(requests[i].headers.get("POLY_ADDRESS")?.toLowerCase()).toBe(
      grant.address.toLowerCase(),
    );
    expect(requests[i].headers.has("POLY_SIGNATURE")).toBe(true);
  }
  const params = new URL(requests[2].url).searchParams;
  expect(params.get("market")).toBe(condition);
  expect(params.get("asset_id")).toBe(outcome);
  end();
});

test("reconciles a late claim using its real timestamp and rejects claims at +180", async () => {
  const { run, end, order, requests } = await receiptFixture();
  order.created_at = receipt.t + 179;
  expect(await run(receipt.t + 180)).toBe("review");
  expect(requests).toHaveLength(0);
  expect(await run(receipt.t + 179)).toBe("matched");
  expect(await run(receipt.t + 3)).toBe("review");
  end();
});
test("only terminal zero-fill cancellation or entirely failed linked trades count as non-fills", async () => {
  const { run, end, order, data } = await receiptFixture();
  data.fillPages = [[{ ...fill, status: "TRADE_STATUS_FAILED" }]];
  expect(await run()).toBe("unfilled");
  data.fillPages = [[]];
  expect(await run()).toBe("pending");
  order.status = "DELAYED";
  order.size_matched = "0";
  expect(await run()).toBe("pending");
  order.status = "CANCELED";
  expect(await run()).toBe("unfilled");
  data.fillPages = [[{ ...fill }]];
  expect(await run()).toBe("review");
  end();
});

test("cannot promote an order or trade from a different account, contract, asset, intent or incomplete settlement", async () => {
  const { run, end, order, data, quotes } = await receiptFixture();
  const original = { ...order };
  for (const patch of [
    { id: "0x" + "ca".repeat(32) },
    { maker_address: owner },
    { owner: "other" },
    { market: "0x" + "cd".repeat(32) },
    { asset_id: "111" },
    { side: "SELL" },
    { outcome: "Down" },
    { order_type: "GTC" },
    { price: "0.54" },
    { created_at: receipt.t + 300 },
  ]) {
    Object.assign(order, original, patch);
    expect(await run()).toBe("review");
  }
  Object.assign(order, original);
  for (const patch of [
    { maker_address: owner },
    { owner: "other" },
    { market: "0x" + "cd".repeat(32) },
    { asset_id: "111" },
    { side: "SELL" },
    { trader_side: "MAKER" },
    { outcome: "Down" },
    { price: "0.54" },
    { price: "0.49" },
  ]) {
    data.fillPages = [[{ ...fill, ...patch }]];
    expect(await run()).toBe("review");
  }
  data.fillPages = [[{ ...fill }, { ...fill }]];
  expect(await run()).toBe("review");
  data.fillPages = [[{ ...fill, status: "TRADE_STATUS_MINED" }]];
  expect(await run()).toBe("pending");
  data.fillPages = [[{ ...fill, size: "2" }]];
  expect(await run()).toBe("pending");
  data.fillPages = [[{ ...fill }]];
  order.associate_trades = ["missing"];
  expect(await run()).toBe("pending");
  order.associate_trades = [];
  quotes.t.reverse();
  quotes.t[0].o = "Down";
  quotes.t[1].o = "Up";
  expect(await run()).toBe("review");
  end();
});
test("read failures are never non-fill evidence and rate limits stop polling", async () => {
  const { run, end } = await receiptFixture();
  for (const [code, result] of [
    [404, "pending"],
    [503, "unavailable"],
    [401, "review"],
    [429, "review"],
  ] as const) {
    const restore = interrupt(
      "/data/order/" + orderId,
      () => new Response("untrusted", { status: code }),
    );
    expect(await run()).toBe(result);
    restore();
  }
  end();
});

test("only local sessions can watch authenticated IDs, using one SDK stream across reconnects", async () => {
  const { data, grant, ownerWallet, validUntil } = await externalGrant();
  expect(ownerWallet.watchUser).toBeUndefined();
  ownerWallet.close();
  const client = await grant.connect(validUntil);
  const before = data.paths.length;
  const sockets: Socket[] = [];
  class Socket extends EventTarget {
    static OPEN = 1;
    static CLOSED = 3;
    readyState = 0;
    authenticated = false;
    constructor(readonly url: string) {
      super();
      sockets.push(this);
    }
    send(message: string) {
      if (message === "PING") return;
      const frame = JSON.parse(message);
      this.authenticated =
        frame.type === "user" && frame.auth?.apiKey === token;
    }
    open() {
      this.readyState = Socket.OPEN;
      this.dispatchEvent(new Event("open"));
    }
    close() {
      this.readyState = Socket.CLOSED;
      this.dispatchEvent(new Event("close"));
    }
    emit(events: unknown[]) {
      this.dispatchEvent(
        new MessageEvent("message", { data: JSON.stringify(events) }),
      );
    }
  }
  vi.stubGlobal("WebSocket", Socket);
  vi.useFakeTimers();
  const order = {
    event_type: "order",
    type: "UPDATE",
    id: orderId,
    owner: token,
    order_owner: token,
    maker_address: wallet,
    market: condition,
    asset_id: outcome,
    side: "BUY",
    original_size: "6",
    size_matched: "6",
    price: "0.5",
    timestamp: "1730000000000",
  };
  const trade = {
    ...fill,
    id: condition,
    event_type: "trade",
    type: "TRADE",
    trade_owner: token,
    taker_order_id: "0x" + "11".repeat(32),
    timestamp: "1730000000000",
  };
  const onOrder = vi.fn().mockRejectedValueOnce(new Error("observer failed"));
  const onState = vi.fn();
  const stop = client.watchUser!(onOrder, onState);
  await vi.advanceTimersByTimeAsync(0);
  expect(sockets[0].url).toBe(
    "wss://ws-subscriptions-clob.polymarket.com/ws/user",
  );
  sockets[0].open();
  await vi.advanceTimersByTimeAsync(0);
  expect(sockets[0].authenticated).toBe(true);
  expect(onState.mock.calls).toEqual([["connecting"], ["connected"]]);
  sockets[0].emit([
    { ...order, owner: "other" },
    { ...order, order_owner: "other" },
    { ...order, maker_address: owner },
    { ...order, id: orderId + "a" },
    { ...trade, trade_owner: "other" },
    { ...trade, owner: "other" },
    { ...trade, trader_side: "MAKER" },
    { ...trade, taker_order_id: token },
    order,
    trade,
  ]);
  await vi.advanceTimersByTimeAsync(0);
  expect(onOrder.mock.calls).toEqual([[orderId], [trade.taker_order_id]]);
  sockets[0].close();
  await vi.advanceTimersByTimeAsync(1000);
  expect(sockets).toHaveLength(2);
  sockets[1].open();
  await vi.advanceTimersByTimeAsync(0);
  expect(sockets[1].authenticated).toBe(true);
  sockets[1].emit([order]);
  await vi.advanceTimersByTimeAsync(0);
  expect(onOrder).toHaveBeenCalledTimes(3);
  grant.close();
  stop();
  await vi.advanceTimersByTimeAsync(60000);
  expect(sockets[1].readyState).toBe(Socket.CLOSED);
  expect(sockets).toHaveLength(2);
  expect(vi.getTimerCount()).toBe(0);
  expect(data.paths).toHaveLength(before);
  expect(data.posted).toHaveLength(0);
});

async function limitFixture() {
  const t = 1_800_000_000;
  vi.useFakeTimers({ now: (t + 2) * 1000, toFake: ["Date"] });
  const { data, grant, ownerWallet, validUntil } = await externalGrant();
  const client = await grant.connect(validUntil);
  const deletes: Request[] = [];
  let accept = true;
  const original = fetch;
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const r = new Request(input, init);
      if (r.method === "DELETE") {
        deletes.push(r);
        return Response.json(
          accept
            ? { canceled: [data.receipt.orderID], not_canceled: {} }
            : {
                canceled: [],
                not_canceled: {
                  [data.receipt.orderID]: "private upstream text",
                },
              },
        );
      }
      return original(r);
    },
  );
  const beforePost = vi.fn(async (id: string) => {
    expect(data.posted).toHaveLength(0);
    data.receipt.orderID = id;
  });
  const buy = { ...autoReq, gtd: { t, shares: 5.66, beforePost } };
  const stop = () => {
    grant.close();
    ownerWallet.close();
  };
  return {
    data,
    client,
    buy,
    t,
    deletes,
    ownerWallet,
    stop,
    beforePost,
    denyCancel: () => {
      accept = false;
    },
  };
}

test.each(["live", "matched", "delayed"])(
  "a local %s GTD acknowledgement stays pending and only its own ID can be cancelled",
  async (status) => {
    const { client, data, buy, t, beforePost, deletes, stop } =
      await limitFixture();
    data.receipt.status = status;
    const guard = vi.fn(async () => {});
    const dispatch = vi.fn();
    const result = await client.buy(buy, guard, dispatch);
    const orderId = data.receipt.orderID;
    expect(result).toEqual({
      status: "submitted",
      orderId,
    });
    expect(guard).toHaveBeenCalledTimes(2);
    expect(beforePost).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/^0x[0-9a-f]{64}$/),
    );
    expect(guard.mock.invocationCallOrder[0]).toBeLessThan(
      beforePost.mock.invocationCallOrder[0],
    );
    expect(guard.mock.invocationCallOrder[1]).toBeGreaterThan(
      beforePost.mock.invocationCallOrder[0],
    );
    expect(beforePost.mock.invocationCallOrder[0]).toBeLessThan(
      dispatch.mock.invocationCallOrder[0],
    );
    expect(dispatch).toHaveBeenCalledOnce();
    expect(data.reads).toBe(0);
    expect(data.posted).toHaveLength(1);
    expect(data.posted[0]).toMatchObject({
      orderType: "GTD",
      deferExec: false,
      owner: token,
      order: {
        expiration: String(t + 240),
        side: "BUY",
        tokenId: outcome,
        makerAmount: "2999800",
        takerAmount: "5660000",
        signatureType: 3,
      },
    });
    // The SDK embeds its own exchange domain separator and Order hash after
    // the 65-byte signature inside the session envelope. Cross-check against
    // these bytes independently of the typed-data object we hashed.
    const { signature } = data.posted[0].order as { signature: Hex };
    const [, , inner] = decodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes" }],
      signature,
    );
    expect(orderId).toBe(
      keccak256(concatHex(["0x1901", sliceHex(inner, 65, 129)])),
    );
    await expect(client.cancelGtd!("0x" + "cd".repeat(32))).rejects.toThrow();
    await expect(client.cancelGtd!("")).rejects.toThrow();
    expect(deletes).toHaveLength(0);
    await client.cancelGtd!(orderId);
    await expect(client.cancelGtd!(orderId)).rejects.toThrow();
    expect(deletes).toHaveLength(1);
    expect(deletes[0].url).toBe("https://clob.polymarket.com/order");
    expect(await deletes[0].json()).toEqual({ orderID: orderId });
    expect(deletes[0].headers.has("RELAYER_API_KEY")).toBe(false);
    expect(deletes[0].headers.get("POLY_ADDRESS")?.toLowerCase()).toBe(
      client.sessionAddress?.toLowerCase(),
    );
    stop();
  },
);

test.each([
  [0.01, 0.53, 5.65, 2.9945, "2994500", "5650000"],
  [0.0001, 0.5301, 5.65, 2.995065, "2995065", "5650000"],
  [0.01, 0.2, 5, 1, "1000000", "5000000"],
] as const)(
  "fixed-share GTD signs the exact price × size on a %s tick at %s",
  async (tick, maxPrice, shares, amount, makerAmount, takerAmount) => {
    const { client, data, buy, stop, beforePost } = await limitFixture();
    data.tick = tick;
    const result = await client.buy(
      {
        ...buy,
        amount,
        maxPrice,
        gtd: { ...buy.gtd, fixedShares: true, shares },
      },
      vi.fn(),
    );
    expect(result.status).toBe("submitted");
    expect(beforePost).toHaveBeenCalledOnce();
    expect(data.posted).toHaveLength(1);
    expect(data.posted[0]).toMatchObject({
      orderType: "GTD",
      order: { side: "BUY", makerAmount, takerAmount },
    });
    stop();
  },
);

test("fixed-share GTD rejects rounding, invalid units, insufficient budget and unknown modes before signing", async () => {
  const { client, data, buy, ownerWallet, stop, beforePost } =
    await limitFixture();
  const guard = vi.fn();
  const fixed = { ...buy.gtd, fixedShares: true as const };
  await expect(
    ownerWallet.buy({ ...buy, amount: 2.9998, gtd: fixed }, guard),
  ).rejects.toThrow("后台自动挂单");
  for (const change of [
    { amount: 3 },
    { amount: 2.999799 },
    { amount: 2.9998, maxSpend: 2.99 },
    { amount: 2.99927, gtd: { ...fixed, shares: 5.659 } },
    { amount: 0.95, maxPrice: 0.19, gtd: { ...fixed, shares: 5 } },
    { amount: 3, gtd: { ...fixed, fixedShares: false as unknown as true } },
  ]) {
    await expect(
      client.buy({ ...buy, gtd: fixed, ...change }, guard),
    ).rejects.toThrow();
  }
  expect(guard).not.toHaveBeenCalled();
  expect(beforePost).not.toHaveBeenCalled();
  expect(data.posted).toHaveLength(0);
  stop();
});

test("GTD cannot be submitted by an owner or a browser session, or with a different size", async () => {
  const { client, ownerWallet, data, buy, stop, beforePost } =
    await limitFixture();
  expect(ownerWallet.cancelGtd).toBeUndefined();
  expect(ownerWallet.readGtd).toBeUndefined();
  await expect(ownerWallet.buy(buy, vi.fn())).rejects.toThrow("后台自动挂单");
  await expect(
    client.buy({ ...buy, automated: false }, vi.fn()),
  ).rejects.toThrow("自动单");
  for (const shares of [0, NaN, 5.65, 5.661, 5.67, 6]) {
    await expect(
      client.buy({ ...buy, gtd: { ...buy.gtd, shares } }, vi.fn()),
    ).rejects.toThrow();
  }
  expect(data.posted).toHaveLength(0);
  expect(beforePost).not.toHaveBeenCalled();
  stop();
});

test.each([
  "pre-open",
  "cutoff",
  "signature",
  "persist",
  "last-guard",
  "stopped",
  "wrong-slot",
] as const)(
  "GTD %s failure prevents the order reaching the exchange",
  async (stage) => {
    const { client, buy, t, data, stop, beforePost } = await limitFixture();
    const guard = vi.fn(async () => {});
    const expire = () => vi.setSystemTime((t + 55) * 1000);
    if (stage === "pre-open") vi.setSystemTime((t + 1) * 1000);
    if (stage === "cutoff") expire();
    if (stage === "signature")
      guard.mockImplementationOnce(async () => {
        expire();
      });
    if (stage === "persist")
      beforePost.mockRejectedValueOnce(new Error("private persistence error"));
    if (stage === "last-guard")
      guard
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(async () => {
          expire();
        });
    if (stage === "stopped")
      beforePost.mockImplementationOnce(async () => {
        stop();
      });
    if (stage === "wrong-slot") buy.gtd.t++;
    const dispatch = vi.fn();
    await expect(client.buy(buy, guard, dispatch)).rejects.toThrow();
    expect(data.posted).toHaveLength(0);
    expect(dispatch).not.toHaveBeenCalled();
    stop();
  },
);

test("GTD keeps the candidate for an ambiguous POST without authorizing a blind cancel", async () => {
  const { client, buy, beforePost, data, deletes, stop } = await limitFixture();
  data.fail = true;
  await expect(client.buy(buy, vi.fn())).rejects.toThrow(UnknownExecution);
  expect(data.posted).toHaveLength(1);
  expect(beforePost).toHaveBeenCalledOnce();
  const candidate = beforePost.mock.calls[0][0];
  await expect(client.cancelGtd!(candidate)).rejects.toThrow();
  expect(deletes).toHaveLength(0);
  stop();
});
test("GTD never reports a refused cancel as success and never prints the API error", async () => {
  const { client, buy, deletes, denyCancel, stop, data } = await limitFixture();
  await client.buy(buy, vi.fn());
  denyCancel();
  await expect(client.cancelGtd!(data.receipt.orderID)).rejects.toThrow(
    "未确认撤单",
  );
  expect(deletes).toHaveLength(1);
  stop();
});
test("GTD acknowledgement mismatch requires an authenticated read before cancel", async () => {
  const { client, buy, beforePost, deletes, stop, t } = await limitFixture();
  beforePost.mockResolvedValueOnce(undefined);
  const result = await client.buy(buy, vi.fn());
  expect(result.orderId).toBe(orderId);
  expect(beforePost.mock.calls[0][0]).not.toBe(orderId);
  await expect(client.cancelGtd!(orderId)).rejects.toThrow();
  expect(deletes).toHaveLength(0);
  const original = fetch;
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const r = new Request(input, init);
      const path = new URL(r.url).pathname;
      if (path === "/data/order/" + orderId)
        return Response.json({
          id: orderId,
          created_at: t + 2,
          expiration: String(t + 240),
          maker_address: wallet,
          owner: token,
          market: condition,
          asset_id: outcome,
          side: "BUY",
          price: "0.53",
          order_type: "GTD",
          outcome: "Up",
          original_size: "5.66",
          size_matched: "0",
          status: "LIVE",
          associate_trades: [],
        });
      if (path === "/clob-markets/" + condition)
        return Response.json({
          mts: 0.01,
          nr: false,
          fd: { r: 0.07, e: 1 },
          t: [
            { t: "111", o: "Down" },
            { t: outcome, o: "Up" },
          ],
        });
      if (path === "/data/trades")
        return Response.json({
          count: 0,
          data: [],
          limit: 100,
          next_cursor: "LTE=",
        });
      return original(r);
    },
  );
  const check = { ...receipt, claimed: t + 2, assetId: outcome, shares: 5.66 };
  expect((await client.readGtd!({ ...check, shares: 5.65 })).state).toBe(
    "review",
  );
  await expect(client.cancelGtd!(orderId)).rejects.toThrow();
  expect((await client.readGtd!(check)).state).toBe("live");
  await client.cancelGtd!(orderId);
  expect(deletes).toHaveLength(1);
  stop();
});

test.each([true, false])(
  "keeps postOnly=%s on the wire only for passive GTD orders",
  async (passive) => {
    const { client, buy, data, stop } = await limitFixture();
    try {
      await client.buy(
        {
          ...buy,
          gtd: { ...buy.gtd, ...(passive ? { postOnly: true as const } : {}) },
        },
        vi.fn(),
      );
      expect(data.posted).toHaveLength(1);
      expect(data.posted[0].orderType).toBe("GTD");
      expect(data.posted[0].postOnly ?? false).toBe(passive);
    } finally {
      stop();
    }
  },
);

test("V2 GTD transport signs a limit order in exact hundredths of shares even with no public ask", async () => {
  const { client, buy, data, stop } = await limitFixture();
  const market =
    "0x011e7fd6ec513220e76720c34e047b1149000000000000000000000000000000";
  const assetId = String(BigInt(market) + 1n);
  const exchangeV3 = Reflect.get(production, "contracts").exchangeV3;
  const original = fetch;
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const r = new Request(input, init),
        path = new URL(r.url).pathname;
      if (path === "/balance-allowance")
        return Response.json({
          balance: "6000000",
          allowances: { [exchangeV3]: "6000000" },
        });
      if (path === "/markets-by-token/" + assetId)
        return Response.json({ condition_id: market });
      if (path === "/clob-markets/" + market)
        return Response.json({
          mts: 0.01,
          nr: false,
          fd: { r: 0.07, e: 1 },
          t: [
            { t: String(BigInt(market)), o: "Down" },
            { t: assetId, o: "Up" },
          ],
        });
      return original(r);
    },
  );
  const result = await client.buy(
    {
      ...buy,
      assetId,
      amount: 5,
      maxSpend: 5.36,
      maxPrice: 0.6,
      version: "v2",
      gtd: { ...buy.gtd, shares: 8.33 },
    },
    vi.fn(),
  );
  expect(result).toEqual({
    status: "submitted",
    orderId: data.receipt.orderID,
  });
  expect(data.posted[0]).toMatchObject({
    orderType: "GTD",
    order: {
      makerAmount: "4998000",
      takerAmount: "8330000",
      tokenId: assetId,
      side: "BUY",
    },
  });
  expect(data.paths).not.toContain("/book");
  stop();
});

test("GTD final guard rechecks a pause that occurs while the expected order ID is being saved", async () => {
  const { client, buy, beforePost, data, stop } = await limitFixture();
  let paused = false;
  beforePost.mockImplementationOnce(async () => {
    paused = true;
  });
  const dispatch = vi.fn();
  const guard = vi.fn(async () => {
    if (paused) throw new Error("paused");
  });
  await expect(client.buy(buy, guard, dispatch)).rejects.toThrow();
  expect(guard).toHaveBeenCalledTimes(2);
  expect(dispatch).not.toHaveBeenCalled();
  expect(data.posted).toHaveLength(0);
  stop();
});

test.each(["fok", "maker"])(
  "pre-open %s is limited to the approved local wallet before the slot",
  async (route) => {
    const { client, buy, t, data, stop, ownerWallet } = await limitFixture();
    try {
      const order = {
        ...autoReq,
        preOpen: true as const,
        preOpenT: t,
        ...(route === "maker"
          ? {
              gtd: {
                ...buy.gtd,
                preOpen: true as const,
                postOnly: true as const,
              },
            }
          : {}),
      };
      vi.setSystemTime((t - 21) * 1000);
      await expect(client.buy(order, vi.fn())).rejects.toThrow();
      vi.setSystemTime((t - 20) * 1000);
      await expect(ownerWallet.buy(order, vi.fn())).rejects.toThrow();
      vi.setSystemTime((t - 2) * 1000);
      await expect(ownerWallet.buy(order, vi.fn())).rejects.toThrow();
      await expect(
        client.buy({ ...order, preOpenT: t + 1 }, vi.fn()),
      ).rejects.toThrow();
      if (order.gtd) {
        await expect(
          client.buy(
            { ...order, gtd: { ...order.gtd, postOnly: undefined } },
            vi.fn(),
          ),
        ).rejects.toThrow();
        await expect(
          client.buy(
            { ...order, gtd: { ...order.gtd, preOpen: undefined } },
            vi.fn(),
          ),
        ).rejects.toThrow();
      }
      expect(data.posted).toHaveLength(0);
      await client.buy(order, vi.fn());
      expect(data.posted).toHaveLength(1);
      expect(data.posted[0].orderType).toBe(route === "maker" ? "GTD" : "FOK");
      expect(data.posted[0].postOnly ?? false).toBe(route === "maker");
    } finally {
      stop();
    }
  },
);

test.each(["fok", "maker"])(
  "pre-open %s blocks dispatch when the last guard crosses the opening",
  async (route) => {
    const { client, buy, t, data, stop } = await limitFixture();
    try {
      vi.setSystemTime((t - 2) * 1000);
      let calls = 0;
      const guard = vi.fn(async () => {
        if (++calls === 2) vi.setSystemTime(t * 1000);
      });
      const dispatch = vi.fn();
      await expect(
        client.buy(
          {
            ...autoReq,
            preOpen: true,
            preOpenT: t,
            ...(route === "maker"
              ? {
                  gtd: {
                    ...buy.gtd,
                    preOpen: true as const,
                    postOnly: true as const,
                  },
                }
              : {}),
          },
          guard,
          dispatch,
        ),
      ).rejects.toThrow();
      expect(guard).toHaveBeenCalledTimes(2);
      expect(dispatch).not.toHaveBeenCalled();
      expect(data.posted).toHaveLength(0);
    } finally {
      stop();
    }
  },
);

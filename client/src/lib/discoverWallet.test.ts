import { afterEach, expect, it, vi } from "vitest";
import { depositCandidates } from "../../../shared/deposit";
import { discoverWallet } from "./discoverWallet";
const owner = ("0x" + "12".repeat(20)) as `0x${string}`;
const [oldWallet, newWallet] = depositCandidates(owner);
function setup(active: string[], switched = false) {
  const request = vi.fn(async ({ method }: { method: string }) => {
    if (method === "eth_requestAccounts") return [owner];
    if (method === "eth_accounts")
      return switched ? ["0x" + "13".repeat(20)] : [owner];
    if (method === "eth_chainId") return "0x89";
    throw Error("unexpected signature");
  });
  const provider = { request, on: vi.fn(), removeListener: vi.fn() };
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), { okxwallet: provider }),
  );
  const get = vi.fn(async (req: Request) => {
    const url = new URL(req.url);
    expect(req.method).toBe("GET");
    expect(url.pathname).toBe("/deployed");
    expect(req.headers.has("RELAYER_API_KEY")).toBe(false);
    return Response.json({
      deployed: active.some(
        (v) =>
          v.toLowerCase() === url.searchParams.get("address")?.toLowerCase(),
      ),
    });
  });
  vi.stubGlobal("fetch", get);
  return { get, request };
}
afterEach(() => vi.unstubAllGlobals());
it.each([oldWallet, newWallet])(
  "only discovers an existing unique address %s, without signing",
  async (expected) => {
    const { get, request } = setup([expected]);
    await expect(discoverWallet()).resolves.toBe(expected);
    expect(get).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.map(([{ method }]) => method)).toEqual([
      "eth_requestAccounts",
      "eth_chainId",
      "eth_accounts",
      "eth_chainId",
    ]);
  },
);
it("handles unknown, ambiguous or changed accounts without choosing or deploying", async () => {
  for (const active of [[], [oldWallet, newWallet], [oldWallet]]) {
    const { get } = setup(active, active.length === 1);
    await expect(discoverWallet()).rejects.toThrow("唯一");
    expect(get).toHaveBeenCalledTimes(2);
  }
});

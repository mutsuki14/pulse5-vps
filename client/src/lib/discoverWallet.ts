import { createPublicClient, WalletType } from "@polymarket/client";
import { isWalletDeployed } from "@polymarket/client/actions";
import { getAddress, zeroAddress } from "viem";
import { depositCandidates } from "../../../shared/deposit";
import { findOKX } from "./liveWallet";

// Discovery is deliberately separate from createSecureClient: its default
// wallet path may also deploy an account. Only two public GETs are allowed.
export async function discoverWallet(): Promise<string> {
  const provider = findOKX();
  let changed = false;
  const invalidate = () => {
    changed = true;
  };
  const events = ["accountsChanged", "chainChanged", "disconnect"] as const;
  try {
    const [account] = await provider.request({ method: "eth_requestAccounts" });
    const owner = getAddress(account);
    if (
      owner === zeroAddress ||
      BigInt(await provider.request({ method: "eth_chainId" })) !== 137n
    )
      throw Error();
    for (const ev of events) provider.on(ev, invalidate);
    const candidates = depositCandidates(owner);
    const client = createPublicClient({
      fetch: async (input, init) => {
        const req = new Request(input, init);
        const url = new URL(req.url);
        if (
          req.method !== "GET" ||
          url.origin !== "https://relayer-v2.polymarket.com" ||
          url.pathname !== "/deployed" ||
          !candidates.some(
            (c) =>
              c.toLowerCase() ===
              url.searchParams.get("address")?.toLowerCase(),
          )
        )
          throw Error();
        return fetch(req, {
          credentials: "omit",
          redirect: "error",
          cache: "no-store",
          referrerPolicy: "no-referrer",
          signal: AbortSignal.any([req.signal, AbortSignal.timeout(6500)]),
        });
      },
    });
    const deployed = await Promise.all(
      candidates.map((wallet) =>
        isWalletDeployed(
          client,
          { wallet, type: WalletType.DEPOSIT_WALLET },
          { retries: 0, timeout: 6500 },
        ),
      ),
    );
    const [accounts, chain] = await Promise.all([
      provider.request({ method: "eth_accounts" }),
      provider.request({ method: "eth_chainId" }),
    ]);
    if (
      changed ||
      findOKX() !== provider ||
      getAddress(accounts[0]) !== owner ||
      BigInt(chain) !== 137n
    )
      throw Error();
    const found = candidates.filter((_, i) => deployed[i] === true);
    if (found.length !== 1) throw Error();
    return found[0];
  } catch {
    throw Error(
      "未能确认唯一的已部署账户。请检查 OKX 账户和 Polygon 网络，或手动填写 Deposit Wallet 地址。",
    );
  } finally {
    for (const ev of events) provider.removeListener(ev, invalidate);
  }
}

import {
  createSecureClient,
  relayerApiKey,
  SessionKeyKnownScope,
  SignerType,
  WalletType,
} from "@polymarket/client";
import { signerFrom } from "@polymarket/client/viem";
import {
  createWalletClient,
  custom,
  getAddress,
  isAddress,
  zeroAddress,
  type EIP1193Provider,
} from "viem";
import { polygon } from "viem/chains";

type Provider = EIP1193Provider & {
  isOkxWallet?: boolean;
  isOKExWallet?: boolean;
};

const same = (a: unknown, b: string) =>
  typeof a === "string" && a.toLowerCase() === b.toLowerCase();

export function findOKX(): Provider {
  const host = window as Window & {
    okxwallet?: Provider & { ethereum?: Provider };
    ethereum?: Provider;
  };
  const injected = host.okxwallet?.ethereum ?? host.okxwallet;
  let discovered: Provider | undefined;
  const listen = (e: Event) => {
    const detail = (e as CustomEvent).detail;
    if (/^(?:com\.okex\.wallet|com\.okx\.wallet|com\.okx)$/i.test(detail?.info?.rdns)) {
      discovered = detail.provider;
    }
  };
  window.addEventListener("eip6963:announceProvider", listen);
  try {
    window.dispatchEvent(new Event("eip6963:requestProvider"));
  } finally {
    window.removeEventListener("eip6963:announceProvider", listen);
  }
  const okx =
    injected ??
    discovered ??
    (host.ethereum?.isOkxWallet || host.ethereum?.isOKExWallet
      ? host.ethereum
      : undefined);
  if (
    !okx ||
    typeof okx.request !== "function" ||
    typeof okx.on !== "function" ||
    typeof okx.removeListener !== "function"
  ) {
    throw new Error("请在安装 OKX 钱包扩展的浏览器中打开以完成会话授权");
  }
  return okx;
}

export async function connectOwnerAddress(): Promise<`0x${string}`> {
  const provider = findOKX();
  const [account] = await provider.request({ method: "eth_requestAccounts" });
  const chainId = await provider.request({ method: "eth_chainId" });
  if (BigInt(chainId) !== BigInt(polygon.id)) {
    throw new Error("请将 OKX 钱包切换到 Polygon 主网 (137)");
  }
  if (!account || !isAddress(account) || same(account, zeroAddress)) {
    throw new Error("未能读取有效的 OKX 账户地址");
  }
  return getAddress(account);
}

/**
 * Pure browser-side CLOB-only Session Key authorization for VPS Live Engine v3.0.
 * Zero order signing or trading loops ever run inside the browser.
 */
export async function authorizeVpsSession(params: {
  walletAddress: string;
  sessionAddress: string;
  relayerApiKey: string;
}): Promise<{ owner: `0x${string}`; wallet: `0x${string}`; validUntil: number }> {
  const wallet = params.walletAddress.trim();
  const sessionAddr = params.sessionAddress.trim();
  const key = params.relayerApiKey.trim();
  if (!isAddress(wallet) || same(wallet, zeroAddress))
    throw new Error("Deposit Wallet 地址格式无效");
  if (!isAddress(sessionAddr) || same(sessionAddr, zeroAddress))
    throw new Error("VPS 会话地址无效");
  if (
    !/^[!-~]{8,512}$/.test(key) ||
    /^(?:0x)?(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(key)
  ) {
    throw new Error("请核对 Relayer API Key，切勿填写私钥或助记词");
  }

  const provider = findOKX();
  const owner = await connectOwnerAddress();
  const depositWallet = getAddress(wallet);
  if (same(owner, depositWallet)) {
    throw new Error("请填写 Polymarket Deposit Wallet 地址，而非 OKX 登录地址");
  }

  const signer = signerFrom(
    createWalletClient({
      account: owner,
      chain: polygon,
      transport: custom(provider, { retryCount: 0 }),
    }),
  );

  const client = await createSecureClient({
    wallet: depositWallet,
    signer,
    apiKey: relayerApiKey({ address: owner, key }),
  });

  if (
    client.account.walletType !== WalletType.DEPOSIT_WALLET ||
    client.account.signerType !== SignerType.OWNER
  ) {
    throw new Error("OKX 登录账户与该 Polymarket Deposit Wallet 不匹配");
  }

  const { sessionKey } = await client.authorizeSessionKey({
    address: getAddress(sessionAddr),
    scopes: [SessionKeyKnownScope.CLOB],
  });

  if (
    !sessionKey ||
    !same(sessionKey.address, sessionAddr) ||
    !Number.isSafeInteger(sessionKey.validUntil)
  ) {
    throw new Error("未能确认 CLOB 会话授权回执");
  }

  return {
    owner,
    wallet: depositWallet,
    validUntil: sessionKey.validUntil,
  };
}

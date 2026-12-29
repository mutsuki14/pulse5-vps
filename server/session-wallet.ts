/** Node only. A restored session key comes only from the encrypted VPS
 * checkpoint. No browser-provided private key or login credential is accepted. */
import type { Signer } from "@polymarket/client";
import { privateKey } from "@polymarket/client/viem";
import { getAddress, isAddress, zeroAddress, type Hex } from "viem";
import { depositCandidates } from "../shared/deposit";
import { generatePrivateKey } from "viem/accounts";
import { connectSession, type LiveWallet } from "../client/src/lib/liveWallet";

function asAddress(input: string) {
  if (typeof input !== "string" || !isAddress(input) || input === zeroAddress)
    throw Error("钱包地址无效");
  return getAddress(input);
}

export async function createLocalSigner(
  ownerAddress: string,
  walletAddress: string,
  restoredKey?: Hex,
) {
  const owner = asAddress(ownerAddress),
    wallet = asAddress(walletAddress);
  if (!depositCandidates(owner).includes(wallet))
    throw Error("OKX 与 Deposit Wallet 不匹配");
  const controller = new AbortController();
  let pending: Signer | undefined = privateKey(
    restoredKey ?? generatePrivateKey(),
  );
  const address = await pending.getAddress();
  function close() {
    pending = undefined;
    controller.abort();
  }
  async function connect(validUntil: number): Promise<LiveWallet> {
    if (!pending || controller.signal.aborted)
      throw Error("本机会话已使用或关闭");
    const signer = pending;
    pending = undefined;
    try {
      return await connectSession(owner, wallet, {
        kind: "session",
        address,
        signer,
        validUntil,
        stop: controller.signal,
      });
    } catch (e) {
      close();
      throw e;
    }
  }
  return { address, connect, close };
}

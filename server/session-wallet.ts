/** Node only. A restored session key comes only from the encrypted VPS
 * checkpoint. No browser-provided private key or login credential is accepted. */
import { production, type Signer } from "@polymarket/client";
import { privateKey } from "@polymarket/client/viem";
import {
  concatHex,
  encodeAbiParameters,
  getAddress,
  getContractAddress,
  isAddress,
  keccak256,
  padHex,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey } from "viem/accounts";
import { connectSession, type LiveWallet } from "../client/src/lib/liveWallet";

// A random signer and an unrelated wallet also classify as SESSION_KEY in
// the SDK. Independently verify the owner's Deposit Wallet before creating
// a key. CREATE2 init-code literals follow @polymarket/client 0.24.0 wallet.ts,
// MIT (c) 2026 Polymarket, with the 64-byte ABI argument length pre-applied.
function ownsDepositWallet(owner: Address, wallet: Address) {
  const {
    depositWalletFactory: from,
    depositWalletImplementation,
    depositWalletBeacon,
  } = Reflect.get(production, "walletDerivation") as {
    depositWalletFactory: Address;
    depositWalletImplementation: Address;
    depositWalletBeacon: Address;
  };
  const args = encodeAbiParameters(
    [{ type: "address" }, { type: "bytes32" }],
    [from, padHex(owner, { size: 32 })],
  );
  const salt = keccak256(args);
  const matches = (prefix: Hex, implementation: Address, suffix: Hex) =>
    getContractAddress({
      opcode: "CREATE2",
      from,
      salt,
      bytecode: concatHex([prefix, implementation, suffix, args]),
    }) === wallet;
  return (
    matches(
      "0x61007d3d8160233d3973",
      depositWalletImplementation,
      "0x60095155f3363d3d373d3d363d7f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc545af43d6000803e6038573d6000fd5b3d6000f3",
    ) ||
    matches(
      "0x6100923d8160233d3973",
      depositWalletBeacon,
      "0x60195155f3363d3d373d3d363d602036600436635c60da1b60e01b36527fa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50545afa5036515af43d6000803e604d573d6000fd5b3d6000f3",
    )
  );
}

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
  if (!ownsDepositWallet(owner, wallet))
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

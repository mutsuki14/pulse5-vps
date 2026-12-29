import { production } from "@polymarket/client";
import {
  concatHex,
  encodeAbiParameters,
  getContractAddress,
  keccak256,
  padHex,
  type Address,
  type Hex,
} from "viem";
// A random signer and an unrelated wallet also classify as SESSION_KEY in
// the SDK. Independently verify the owner's Deposit Wallet before creating
// a key. CREATE2 init-code literals follow @polymarket/client 0.24.0 wallet.ts,
// MIT (c) 2026 Polymarket, with the 64-byte ABI argument length pre-applied.
export function depositCandidates(owner: Address) {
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
  const derive = (prefix: Hex, implementation: Address, suffix: Hex) =>
    getContractAddress({
      opcode: "CREATE2",
      from,
      salt,
      bytecode: concatHex([prefix, implementation, suffix, args]),
    });
  return [
    derive(
      "0x61007d3d8160233d3973",
      depositWalletImplementation,
      "0x60095155f3363d3d373d3d363d7f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc545af43d6000803e6038573d6000fd5b3d6000f3",
    ),
    derive(
      "0x6100923d8160233d3973",
      depositWalletBeacon,
      "0x60195155f3363d3d373d3d363d602036600436635c60da1b60e01b36527fa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50545afa5036515af43d6000803e604d573d6000fd5b3d6000f3",
    ),
  ] as const;
}

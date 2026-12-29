// A hint for the form, never an authority. Every connection still goes through
// connectOKX, including its chain, deployment, signer and ownership checks.
export type WalletPair = { owner: string; wallet: string };
export const pairKey = "pulse5.walletPair.polygon.v1";

function isAddress(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^0x[0-9a-f]{40}$/i.test(value) &&
    !/^0x0{40}$/i.test(value)
  );
}

function publicPair(value: unknown): WalletPair | null {
  if (!value || typeof value !== "object") return null;
  const { owner, wallet } = value as Partial<WalletPair>;
  if (
    !isAddress(owner) ||
    !isAddress(wallet) ||
    owner.toLowerCase() === wallet.toLowerCase()
  )
    return null;
  return { owner, wallet };
}

export function readPair(): WalletPair | null {
  try {
    const value = localStorage.getItem(pairKey);
    return value && value.length <= 256 ? publicPair(JSON.parse(value)) : null;
  } catch {
    return null;
  }
}

export function rememberPair(pair: WalletPair): WalletPair | null {
  const clean = publicPair(pair);
  if (!clean) return null;
  try {
    const value = JSON.stringify(clean);
    localStorage.setItem(pairKey, value);
    return localStorage.getItem(pairKey) === value ? clean : null;
  } catch {
    return null;
  }
}

// Only erase the convenience hint. The separate public session address is
// still needed for revocation, including after an explicit stop.
export function forgetPair(): boolean {
  try {
    localStorage.removeItem(pairKey);
    return localStorage.getItem(pairKey) === null;
  } catch {
    return false;
  }
}

export function changedOwner(saved: WalletPair | null, verified: WalletPair) {
  return (
    !!saved &&
    saved.wallet.toLowerCase() === verified.wallet.toLowerCase() &&
    saved.owner.toLowerCase() !== verified.owner.toLowerCase()
  );
}

// Management authentication is independent of CLOB and wallet authorization.
// Only pass responses from this application's own HTTP endpoints here.
export function onVps() {
  return (
    typeof document !== "undefined" &&
    !!document.querySelector("meta[name=pulse-private]") &&
    document
      .querySelector("meta[name=pulse-vps]")
      ?.getAttribute?.("content") === "1"
  );
}
export function publicVps() {
  return (
    onVps() && typeof location !== "undefined" && location.protocol === "https:"
  );
}

let expired = false;
const listeners = new Set<() => void>();
export const loginRequired = () => expired;
export function subscribeLogin(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function checkManagementSession(status: number | undefined) {
  if (status !== 401 || expired || !publicVps()) return;
  expired = true;
  for (const listener of listeners) listener();
}

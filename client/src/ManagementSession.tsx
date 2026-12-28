import { type ReactNode, useSyncExternalStore } from "react";
import { loginRequired, subscribeLogin } from "./lib/managementSession";

export function ManagementSession({ children }: { children: ReactNode }) {
  const expired = useSyncExternalStore(
    subscribeLogin,
    loginRequired,
    loginRequired,
  );
  if (!expired) return children;
  // Never reload automatically or replay the request that got the 401.
  const target = ["/", "/live", "/stats", "/history"].includes(
    location.pathname,
  )
    ? location.pathname
    : "/live";
  return (
    <main className="workbench">
      <section className="session-expired surface" role="alert">
        <b>Pulse5 · VPS</b>
        <h1>管理登录已过期</h1>
        <p>
          登录过期不会停止正在运行的后台任务。请重新登录并核对任务状态和订单记录。
        </p>
        <a href={target} className="primary">
          重新登录
        </a>
      </section>
    </main>
  );
}

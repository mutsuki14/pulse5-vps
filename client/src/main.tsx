import { Component, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "sonner";
import { Route, Switch, Link } from "wouter";
import { Deploy } from "./Deploy";
import Home from "./pages/Home";
import { ManagementSession } from "./ManagementSession";
import "./index.css";

class Boundary extends Component<{ children: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <main className="workbench">
        <h1>工作台加载失败</h1>
        <button className="primary" onClick={() => location.reload()}>
          重新加载
        </button>
      </main>
    ) : (
      this.props.children
    );
  }
}
const client = new QueryClient({
  defaultOptions: { queries: { refetchOnReconnect: true, retry: 1 } },
});
createRoot(document.getElementById("root")!).render(
  <Boundary>
    <QueryClientProvider client={client}>
      <ManagementSession>
        <Toaster theme="dark" />
        <Switch>
          <Route path={/^\/(?:live|history|stats)?$/} component={Home} />
          {!document.querySelector("meta[name=pulse-private]") && (
            <Route path="/deploy" component={Deploy} />
          )}
          <Route>
            <main className="workbench">
              <h1>找不到该页面</h1>
              <Link href="/">返回工作台</Link>
            </main>
          </Route>
        </Switch>
      </ManagementSession>
    </QueryClientProvider>
  </Boundary>,
);

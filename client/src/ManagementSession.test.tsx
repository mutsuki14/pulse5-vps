import { afterEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ManagementSession } from "./ManagementSession";
import { localCommand } from "./lib/localBackground";
import { region } from "./lib/liveDesk";
import { vpsCommand } from "./lib/vps";
import { subscribeLogin } from "./lib/managementSession";

afterEach(() => vi.unstubAllGlobals());

it("locks only the public console on a management 401 and offers a safe GET without repeating commands", async () => {
  vi.stubGlobal("document", {
    querySelector: () => ({ getAttribute: () => "1" }),
  });
  const request = vi.fn(async () => new Response("{}", { status: 401 }));
  vi.stubGlobal("fetch", request);
  const expired = vi.fn();
  const unsubscribe = subscribeLogin(expired);
  const render = () =>
    renderToStaticMarkup(
      <ManagementSession>
        <span>private console</span>
      </ManagementSession>,
    );

  vi.stubGlobal("location", { protocol: "http:", pathname: "/live" });
  await expect(vpsCommand({ op: "status" })).rejects.toThrow(
    "sudo pulse5 admin-key",
  );
  expect(expired).not.toHaveBeenCalled();
  expect(render()).toContain("private console");
  vi.stubGlobal("location", { protocol: "https:", pathname: "/live" });
  await expect(region()).rejects.toThrow();
  expect(expired).not.toHaveBeenCalled();
  expect(render()).toContain("private console");
  await expect(localCommand({ op: "stop" })).rejects.toThrow("用户名和密码");
  expect(expired).toHaveBeenCalledOnce();
  const page = render();
  expect(page).toContain("重新登录");
  expect(page).toContain('href="/live"');
  expect(page).not.toMatch(/private console|admin-key|SSH|<form/);
  vi.stubGlobal("location", {
    protocol: "https:",
    pathname: "//unknown.example",
  });
  expect(render()).toContain('href="/live"');
  expect(request).toHaveBeenCalledTimes(3);
  unsubscribe();
});

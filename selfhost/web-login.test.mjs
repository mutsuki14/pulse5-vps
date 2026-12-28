import test from "node:test";
import assert from "node:assert/strict";
import { loginPage } from "./web-login.mjs";

test("public login uses one same-origin POST and native password manager fields", () => {
  const html = loginPage("/live");
  assert.match(html, /<form method="post" action="\/_pulse\/login"/);
  assert.equal((html.match(/<form /g) ?? []).length, 1);
  assert.equal((html.match(/<input /g) ?? []).length, 3);
  assert.match(html, /name="username" type="text" autocomplete="username"/);
  assert.match(
    html,
    /name="password" type="password" autocomplete="current-password" minlength="14" maxlength="256" pattern="\.\{14,128\}"/,
  );
  assert.doesNotMatch(
    html,
    /role="alert"|admin-key|SSH|<script|src=|href=|url\(|\son\w+=|@import/i,
  );
  const pattern = html.match(/pattern="([^"]+)"/)[1];
  const valid = new RegExp("^(?:" + pattern + ")$", "v");
  for (const name of ["adm", "a-1_B.c", "A".repeat(32)])
    assert(valid.test(name));
  for (const name of ["ab", "X".repeat(33), "name space", "x@x"])
    assert(!valid.test(name));
});

test("public login accepts only exact workbench paths and literal error codes", () => {
  for (const next of ["/", "/live", "/stats", "/history"]) {
    assert(loginPage(next).includes('name="next" value="' + next + '"'));
  }
  for (const invalid of [
    undefined,
    null,
    "//unknown",
    "/live?debug",
    "/_pulse/logout",
    "constructor",
    "__proto__",
    '"><script>marker</script>',
    ["/live"],
  ]) {
    const page = loginPage(invalid, invalid);
    assert(page.includes('name="next" value="/"'));
    assert.doesNotMatch(page, /marker|role="alert"/);
  }
  for (const [code, copy] of Object.entries({
    invalid: "用户名或密码有误",
    limited: "登录尝试过多",
    expired: "登录已过期",
    unavailable: "管理服务暂时无法连接",
  })) {
    assert(loginPage("/live", code).includes('<p role="alert">' + copy));
  }
});

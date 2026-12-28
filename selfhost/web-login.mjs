// Only allow fixed return routes and public error messages into this document.
// The gateway never reflects query strings, submitted credentials or upstream text.
const routes = new Set(["/", "/live", "/stats", "/history"]);
const messages = new Map([
  ["invalid", "用户名或密码有误，请重新输入。"],
  ["limited", "登录尝试过多，请稍后再试。"],
  ["expired", "登录已过期，请重新登录。后台任务不会因登录过期而停止。"],
  ["unavailable", "管理服务暂时无法连接，请稍后再试。"],
]);

export function loginPage(next, reason = "") {
  const message = messages.get(reason);
  const target = routes.has(next) ? next : "/";
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="referrer" content="same-origin">
<title>登录工作台 · Pulse5</title>
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;min-height:100dvh;display:grid;place-items:center;padding:clamp(12px,4vw,32px);background:radial-gradient(ellipse at 50% 12%,#0f2929,transparent 62%),#090d13;color:#edf2f9;font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft Yahei",sans-serif}
main{width:min(100%,420px);min-width:0;padding:clamp(22px,6vw,36px);border:1px solid #293847;border-radius:20px;background:#10161f;box-shadow:0 24px 80px #0005}
header,header span,button,footer{display:flex;align-items:center;gap:8px}
header{justify-content:space-between;flex-wrap:wrap}
svg{fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;flex:none}
.brand{font-size:21px;font-weight:720;letter-spacing:-.5px}
.brand svg{color:#30dbb2;stroke-width:2.6}
.secure{font-size:12px;color:#76deca;gap:5px}
h1{margin:30px 0 4px;line-height:1.35;font-size:25px;letter-spacing:.01em}
p{color:#a9b8ca;margin:0;font-size:14px}
p[role=alert]{margin-top:14px;padding:10px 12px;border:1px solid #633844;border-radius:9px;background:#2d1c25;color:#ffabba}
label{display:block;margin:21px 0 7px;font-size:14px;font-weight:550}
input,button{width:100%;border:1px solid #344355;border-radius:10px;background:#090f17;color:inherit;font:inherit;min-height:48px;padding:11px 13px;font-size:16px}
input::placeholder{font-size:14px;color:#8394a9}
input:focus{border-color:#30dbb2;box-shadow:0 0 0 3px #30dbb21c;outline:0}
button{margin-top:26px;justify-content:center;background:#30dbb2;color:#06251e;border-color:transparent;font-weight:700;cursor:pointer}
button:hover{background:#5ce5c4}
button:focus-visible{outline:3px solid #99f3db;outline-offset:4px}
footer{margin-top:23px;padding-top:18px;border-top:1px solid #24303d;color:#9daabd;font-size:13px;align-items:flex-start}
footer svg{margin-top:2px}
@media(max-height:550px){h1,label,button,footer{margin-top:14px}footer{padding-top:12px}}
</style>
</head>
<body>
<main>
<header>
<span class="brand"><svg aria-hidden="true" width="35" height="30" viewBox="0 0 36 28"><path d="M1 15h8l5-12 7 22 5-14 3 4h6"/></svg>Pulse5</span>
<span class="secure"><svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24"><rect x="4" y="10" width="16" height="11" rx="2"/><path d="M7 10V7a5 5 0 0 1 10 0v3M12 14v3"/></svg>HTTPS 加密连接</span>
</header>
<h1>登录工作台</h1>
<p>使用 VPS 管理账号查看行情和自动执行任务。</p>
${message ? '<p role="alert">' + message + "</p>" : ""}
<form method="post" action="/_pulse/login" accept-charset="UTF-8">
<input type="hidden" name="next" value="${target}">
<label for="username">用户名</label>
<input id="username" name="username" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" minlength="3" maxlength="32" pattern="[A-Za-z0-9._\\-]{3,32}" title="3 至 32 个英文字母、数字、点、下划线或短横线" placeholder="输入管理用户名" required>
<label for="password">密码</label>
<input id="password" name="password" type="password" autocomplete="current-password" minlength="14" maxlength="256" pattern=".{14,128}" title="14 至 128 个字符" placeholder="输入管理密码" required>
<button type="submit">登录<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24"><path d="M4 12h16m-7-7 7 7-7 7"/></svg></button>
</form>
<footer><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24"><path d="m12 2 8 3v7q0 6-8 10-8-4-8-10V5z"/><path d="m8.5 12 2.5 2.5 4.5-5"/></svg>请核对网址，切勿在这里输入钱包私钥、助记词或交易密钥。</footer>
</main></body></html>`;
}

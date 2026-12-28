import { checkManagementSession } from "./lib/managementSession";
import { useEffect, useId, useRef, useState } from "react";
import { ExternalLink, KeyRound } from "lucide-react";
import { dateTime } from "./ui";
import "./GeminiSetup.css";

type Connection = {
  source: "none" | "saved" | "env";
  canSave: boolean;
  verifiedAt: number | null;
};
type Action = "load" | "connect" | "test" | "disconnect";

const errors = {
  invalid: "密钥无效，请检查后重新输入。",
  denied: "Google 拒绝访问，请检查项目权限和密钥限制。",
  quota: "Google 配额不足或请求过多，请检查配额后再试。",
  model: "当前项目无法使用该模型，请检查模型访问权限。",
  timeout: "验证超时，请稍后再试。",
  unavailable: "服务暂不可用，请稍后重试。",
  response: "未收到有效的模型结果，请稍后重试。",
  forbidden: "仅站点所有者可以管理连接，请使用所有者账号登录。",
  slow: "操作过于频繁，请稍后再试。",
  storage: "无法读写加密密钥，请检查站点的服务端配置。",
  conflict: "连接状态已变更，请重新读取。",
  missing: "没有可用密钥，请重新读取连接状态。",
};

function connection(data: Partial<Connection>): Connection | null {
  const { source, canSave, verifiedAt } = data;
  if (
    (source !== "none" && source !== "env" && source !== "saved") ||
    typeof canSave !== "boolean" ||
    !(
      verifiedAt === null ||
      (typeof verifiedAt === "number" &&
        Number.isSafeInteger(verifiedAt) &&
        verifiedAt > 0 &&
        verifiedAt < 253402300800)
    )
  )
    return null;
  // Only these three public fields can enter state.
  return { source, canSave, verifiedAt };
}

export function GeminiSetup({
  onChange,
}: {
  onChange: (configured: boolean) => void;
}) {
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  const active = useRef<AbortController | null>(null);
  const notify = useRef(onChange);
  useEffect(() => {
    notify.current = onChange;
  }, [onChange]);
  const [info, setInfo] = useState<Connection | null>(null);
  const [busy, setBusy] = useState<Action | null>("load");
  const [view, setView] = useState<"idle" | "replace" | "confirm">("idle");
  const [error, setError] = useState<keyof typeof errors | null>(null);
  const [notice, setNotice] = useState("");

  async function submit(action: Action) {
    if (active.current) return;
    setError(null);
    setNotice("");
    const controller = new AbortController();
    const options: RequestInit = {
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
      signal: controller.signal,
    };
    if (action !== "load") {
      options.method = "POST";
      options.headers = { "Content-Type": "application/json", "X-Pulse5": "1" };
      if (action === "connect") {
        const input = field.current;
        if (!input) return;
        const key = input.value.trim();
        input.value = "";
        if (!key) {
          setError("invalid");
          return;
        }
        options.body = JSON.stringify({ action, key });
      } else options.body = JSON.stringify({ action });
    }
    active.current = controller;
    setBusy(action);
    try {
      const request = fetch("/api/gemini", options);
      delete options.body;
      const res = await request;
      checkManagementSession(res.status);
      const data = await res.json().catch(() => null);
      if (controller.signal.aborted) return;
      if (!res.ok) {
        const code =
          action === "load" && res.status === 403
            ? "forbidden"
            : typeof data?.error === "string" &&
                Object.hasOwn(errors, data.error)
              ? (data.error as keyof typeof errors)
              : res.status === 403
                ? "forbidden"
                : "unavailable";
        if (code === "forbidden" || code === "conflict" || code === "missing")
          setInfo(null);
        setError(code);
        return;
      }
      const next = data && connection(data);
      if (!next) {
        setError("response");
        return;
      }
      setInfo(next);
      setView("idle");
      notify.current(next.source !== "none");
      if (action !== "load")
        setNotice(
          action === "disconnect"
            ? "已移除本站密钥。"
            : action === "test"
              ? "验证通过。"
              : "验证通过，已加密保存。",
        );
    } catch {
      if (!controller.signal.aborted) setError("unavailable");
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(null);
      }
    }
  }
  useEffect(() => {
    void submit("load");
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, []);

  function show(next: typeof view) {
    setNotice("");
    setError(null);
    setView(next);
  }
  const saved = info?.source === "saved";
  const enabled = info?.source === "env" || saved;
  const form =
    info?.canSave && (info.source === "none" || (saved && view === "replace"));
  return (
    <section
      className="geminiSetup"
      aria-label="管理模型连接"
      aria-busy={!!busy}
    >
      {info && enabled && (
        <div className="geminiSetupRow">
          <span>
            <KeyRound size={15} />
            {saved ? "本站加密保存" : "服务端环境密钥"}
          </span>
          <small>
            {info.verifiedAt
              ? `上次验证 ${dateTime(info.verifiedAt)} UTC+8`
              : "尚未验证"}
          </small>
        </div>
      )}
      {info && !enabled && !info.canSave && (
        <p>站点尚未启用密钥存储，请先完成服务端配置。</p>
      )}
      {form && (
        <form
          autoComplete="off"
          onSubmit={(e) => {
            e.preventDefault();
            void submit("connect");
          }}
        >
          <div className="geminiSetupRow">
            <label htmlFor={id}>
              {saved ? "新 API 密钥" : "Gemini API 密钥"}
            </label>
            <a
              className="officialLink"
              href="https://aistudio.google.com/apikey"
              target="_blank"
              rel="noreferrer"
            >
              获取密钥 <ExternalLink size={14} />
            </a>
          </div>
          <input
            id={id}
            type="password"
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="none"
            ref={field}
            required
            disabled={!!busy}
            placeholder="粘贴 Google AI Studio 密钥"
          />
          <p>
            向 Google
            发送一条不含行情的固定样例，可能计费。验证通过后才在本站服务端加密
            {saved ? "替换" : "保存"}密钥，可随时移除。可在设置中开启自动复核。
          </p>
          <div className="geminiSetupActions">
            {saved && (
              <button
                type="button"
                disabled={!!busy}
                onClick={() => show("idle")}
              >
                取消
              </button>
            )}
            <button className="primary" type="submit" disabled={!!busy}>
              {busy === "connect"
                ? "正在验证…"
                : saved
                  ? "验证并更换"
                  : "验证并连接"}
            </button>
          </div>
        </form>
      )}
      {enabled && view === "idle" && (
        <>
          <p>每次测试向 Google 发送一条不含行情的固定样例，可能计费。</p>
          <div className="geminiSetupActions">
            <button
              type="button"
              disabled={!!busy}
              onClick={() => submit("test")}
            >
              {busy === "test" ? "正在验证…" : "测试连接"}
            </button>
            {saved && info?.canSave && (
              <button
                type="button"
                disabled={!!busy}
                onClick={() => show("replace")}
              >
                更换密钥
              </button>
            )}
            {saved && (
              <button
                type="button"
                disabled={!!busy}
                className="down"
                onClick={() => show("confirm")}
              >
                移除密钥
              </button>
            )}
          </div>
        </>
      )}
      {saved && view === "confirm" && (
        <>
          <p>
            确定移除本站密钥吗？移除后将暂停 AI 复核，历史结果保留。Google
            端的密钥仍有效。
          </p>
          <div className="geminiSetupActions">
            <button
              type="button"
              disabled={!!busy}
              onClick={() => show("idle")}
            >
              取消
            </button>
            <button
              type="button"
              disabled={!!busy}
              className="down"
              onClick={() => submit("disconnect")}
            >
              {busy === "disconnect" ? "移除中…" : "确认移除"}
            </button>
          </div>
        </>
      )}
      {error && (
        <p className="down" role="alert">
          {errors[error]}
        </p>
      )}
      {!info && !busy && error !== "forbidden" && (
        <button
          type="button"
          className="officialLink"
          onClick={() => submit("load")}
        >
          重新读取
        </button>
      )}
      <div role="status" className={notice ? "up" : "muted"}>
        {busy === "load" ? "正在读取连接状态…" : notice}
      </div>
    </section>
  );
}

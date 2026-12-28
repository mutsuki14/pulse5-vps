import { useState } from "react";
import {
  Activity,
  ArrowLeft,
  Check,
  Download,
  Fingerprint,
  Laptop,
  Monitor,
  ShieldCheck,
} from "lucide-react";
import "./deploy.css";

export function Deploy() {
  const [mac, choose] = useState(() => /Macintosh/.test(navigator.userAgent));
  const system = mac ? "Mac" : "Windows",
    zip = "Pulse5-" + system + "-Lite.zip";
  return (
    <div className="install">
      <header>
        <div className="brand">
          <Activity size={30} strokeWidth={2.8} />
          <strong>
            Pulse<span>5</span>
          </strong>
        </div>
        <a href="/">
          <ArrowLeft size={15} />
          返回工作台
        </a>
      </header>
      <main>
        <h1>在电脑上运行 Pulse5</h1>
        <p>工作台和数据库都在自己的电脑上运行。无需服务器或云端账号。</p>
        <section>
          <div className="host-options" role="group" aria-label="操作系统">
            <button aria-pressed={!mac} onClick={() => choose(false)}>
              <Monitor />
              <span>
                <b>Windows</b>
                <small>64 位 Intel、AMD 或 ARM</small>
              </span>
              {!mac && <Check />}
            </button>
            <button aria-pressed={mac} onClick={() => choose(true)}>
              <Laptop />
              <span>
                <b>Mac</b>
                <small>Apple 芯片或 Intel</small>
              </span>
              {mac && <Check />}
            </button>
          </div>
          <ol>
            <li>
              <b>下载并完整解压</b>
              <p>
                放到你有写入权限的本机目录。首次运行会从 nodejs.org
                下载并校验运行文件，无需手动安装 Node.js。
              </p>
            </li>
            <li>
              <b>
                双击 <code>Start-Pulse5.{mac ? "command" : "cmd"}</code>
              </b>
              <p>
                浏览器会自动打开并登录本机工作台。保持终端窗口开启，按 Ctrl+C
                停止。
              </p>
              {mac && (
                <p>
                  也可以在解压目录的终端运行{" "}
                  <code>sh Start-Pulse5.command</code>。
                </p>
              )}
            </li>
            <li>
              <b>检查设置，选择行情来源</b>
              <p>
                保留 BTC 五分钟策略和历史回放。实时行情、Gemini 和 Polymarket
                需联网。实盘默认关闭。本机授权启动后，关闭浏览器后仍可持续运行。请保持电脑联网且不休眠。终端输入
                S 回车停止交易，O 回车重新打开实盘，D 回车诊断行情。
              </p>
            </li>
          </ol>
          <a className="download" href={"/assets/" + zip} download={zip}>
            <Download size={18} />
            下载 {system} 本机版
          </a>
          <span className="zipnote">{zip} · 轻量包</span>
        </section>
        <div className="secure-note">
          <ShieldCheck />
          <p>
            仅监听本机地址
            127.0.0.1。请勿分享运行后的文件夹，里面有本机管理密钥和个人数据。各台电脑的预算独立，请勿同时用同一钱包启动自动交易。
          </p>
        </div>
        <details>
          <summary>
            <Fingerprint size={16} />
            浏览器没有自动登录怎么办？
          </summary>
          <p>
            访问终端显示的本机地址，打开 <code>app/.pulse/local-key.txt</code>
            ，将其中的管理密钥填入本机登录页。
            {mac ? " 在 Finder 按 Command + Shift + . 可显示隐藏目录。" : ""}
            不要在其他网站输入该密钥。
          </p>
        </details>
      </main>
    </div>
  );
}

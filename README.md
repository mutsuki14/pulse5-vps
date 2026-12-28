# Pulse5 · Linux VPS

在自己的 VPS 上运行 BTC 五分钟研究工作台和 Polymarket 自动执行服务。浏览器负责配置、核对账户和授权。确认任务后，VPS 独立获取信号、核验订单、记录额度并等待结算。浏览器和 SSH 连接可以关闭。初次安装时实盘关闭。

沿用原站的行情图、历史回放、风控统计、手动实盘和 Gemini Decision 2。支持 Gate.io BTC/USDT、Coinbase、Kraken、Bitstamp 以及自动来源。自动执行按确认的来源、信号、八档本金和上限工作，不调用 AI。详见[功能与桌面版说明](docs/workbench.md)。

## 1. 安装或升级并开通公网 HTTPS

使用带 systemd 的 Debian 12+ 或 Ubuntu 22.04+，支持 x86_64 和 ARM64。需要管理员权限、可用的外网和准确的系统时间。安装器校验仓库内的 Linux 发行包和 Node.js 24.24.0 官方运行文件，创建独立的 pulse5 系统用户和开机服务。无需 Cloudflare、Docker 或在服务器编译前端。

**日常使用直接打开 HTTPS 地址，无需建立 SSH 隧道。** 首次设置请在 VPS 的控制台执行安装命令。升级会重启后台，已有自动任务按第 3 节的规则恢复。不要在多个节点同时启用同一钱包的任务。

1. 准备一个公网 IPv4，或把专用域名的 A 记录指向这台 VPS。入口直接监听 IPv4，请勿配置指向其他服务的 AAAA 记录或代理。尽量使用独立的管理域名，同一主机名下其他 HTTPS 端口也可能收到浏览器 Cookie。
2. 在云安全组和主机防火墙放行选定的 TCP 端口，默认 `38443`。有固定来源 IP 时可限制管理端口仅允许自己的网络。**不要把 8787 开放到公网。** 安装器不改防火墙。
3. 自动签发证书时，还需允许公网访问 TCP 80，确保该端口空闲并且续期时也可用。若已有受信任的证书，选择手动导入即可，无需为本程序开放 80。

### 已经用 Git 安装

进入原仓库目录后执行以下命令。

```bash
git pull --ff-only && sudo bash install.sh --public
```

### 首次安装或通过 ZIP 升级

从已登录 GitHub 的电脑下载仓库 ZIP，上传至服务器并解压，在含有 `install.sh` 的目录执行以下命令。安装环境会从 nodejs.org 下载，自动证书模式还会下载 Certbot。若已是 root，可以省略 sudo。

```bash
sudo bash install.sh --public
```

已在 VPS 上配置私有仓库只读权限的用户，也可以直接克隆仓库安装。

```bash
git clone --depth 1 git@github.com:mutsuki14/pulse5-vps.git && cd pulse5-vps && sudo bash install.sh --public
```

## 2. 登录管理页

- 按提示输入公网 IPv4 或域名，端口直接回车采用 38443。也可提前指定地址和端口，例如 `sudo bash install.sh --public panel.example.com 38443`。请换成自己的地址。端口取 1024 至 65535 之间的空闲值，排除 8787 和浏览器禁止访问的端口。
- 设置单个管理员账号。用户名为 3 至 32 位英文字母、数字、点、下划线或连字符。密码为 14 至 128 个字符，推荐密码管理器生成独立的随机长密码。终端输入密码时不显示字符，请输入两次。公网登录只保存加盐的 scrypt 哈希。勿通过命令行参数、聊天或仓库提交密码。
- **证书选 1** 可在同意订户协议后通过 Let’s Encrypt 自动申请，域名或 IP 会出现在公开证书记录中。IP 使用短期证书，定时器每天检查 4 次，更新时重启 HTTPS 服务，页面需要重新登录。**选 2** 则输入受信任的完整证书链和匹配的无口令 PEM 私钥的绝对路径。手动模式会复制文件，换证后需再次运行 `sudo pulse5 public` 导入。
- 向导验证通过后打印管理网址。直接在手机或电脑浏览器打开 `https://你的公网IPv4:38443/live` 或 `https://你的域名:38443/live`，按实际端口替换。登录后可收藏地址。**传输加密由 HTTPS 提供**，非标准端口只能减少部分扫描。若浏览器报告证书错误，先检查网址、证书和系统时间，切勿忽略警告后输入密码。
- 公网管理登录最长 1 小时，到期重新登录。每个 IP 在 10 分钟内失败 5 次后会暂时受限，另有全局限速。登录过期、修改密码和关闭公网入口都不会停止后台自动交易。要停止下单请使用管理页停止按钮或 `sudo pulse5 stop`。
- 可选的本机备用入口为 `http://127.0.0.1:8787/live`，仅限 VPS 回环地址，使用本机管理密钥。公网登录页只需用户名和密码。不要在公网输入本机管理密钥。

### 首次登录后的操作

- 在「Linux VPS」面板查看运行状态和会话恢复方式。管理登录自然过期或关闭页面不会停止服务。主动选择「退出登录并停止后台」会清除自动任务。
- 在 PushPlus 设置粘贴自己的推送令牌，勾选服务、异常和交易通知，开启并保存。点击测试并确认，检查微信是否收到。测试不会下单。服务只发送预设事件和时间，消息不含钱包地址、令牌和金额。接口受理不能保证送达。关闭推送或上游超时不影响交易。
- 在浏览器中用原 OKX Wallet 签名连接已部署的 Polymarket Deposit Wallet。浏览器负责授权和手动下单，自动订单由 VPS 直接向 Polymarket 提交，使用 VPS 的公网出口 IP。两端地区可以不同，仍需各自通过地区和账户权限检查。首次使用前确认本人符合当地规定和平台条款。
- 选择「自动执行」，逐项核对信号、八档本金、每日上限、可选累计上限和最高买价。为 CLOB 会话签名授权后，另行确认启动。不要向服务器提供 OKX 私钥、助记词或钱包恢复码。

## 3. 运行、恢复与停止

| 情况 | 默认处理 |
| --- | --- |
| 关闭浏览器或 SSH | 服务继续执行，重新连接可查看状态 |
| 进程退出或系统重启 | systemd 拉起服务。读取加密的当前任务，先核验账户、地区、交易权限、余额、时钟和账本，从后续开局继续 |
| 服务无响应 | 进程每 20 秒通过本机 HTTP 和数据库检查后发送心跳。90 秒没有心跳时由 systemd 终止并重启 |
| 浏览器与 VPS 地区不同 | 分别核验。自动任务绑定准备时 VPS 实测的地区，重启、续签与每次提交均沿用该地区 |
| VPS 自身出口地区改变 | 保留原任务，等待原执行地区恢复并重新核验，不补单 |
| 网络、行情、地区、权限暂不可用 | 保留任务，等待恢复，跳过无效机会，不重放之前的订单 |
| 授权过期、撤销或身份不符 | 不下新单。核对旧会话并用原账户重新授权和确认恢复 |
| 自动订单回执不明 | 仍按已成交计算，等待官方结算。若实际未成交也可能进入更高本金档位 |
| 命中或第 8 档未命中 | 回第 1 档，不清零累计支出 |
| 当日剩余额度不足 | 等待 UTC+8 次日零点后复核，累计额度仍保留 |
| 已核实余额不足、累计额度不足、单笔含费预留超过每日上限或手动停止 | 结束本次任务，不会在重启时自行恢复 |

程序会在向账本提交前先保存本次含费支出。若进程在此时崩溃，有可能多计一次累计预留，运行前后请核对平台实际订单。恢复不会重试已经尝试的场次。

| 在 VPS 上执行 | 用途 |
| --- | --- |
| `sudo pulse5 status` | 查看 systemd 服务状态 |
| `sudo pulse5 health` | 检查 Web 服务与数据库 |
| `sudo pulse5 logs` | 查看最近 80 行日志 |
| `sudo pulse5 public` | 开通或重新配置 HTTPS、端口和账号，支持追加地址与端口 |
| `sudo pulse5 public-status` | 查看管理地址和 HTTPS 服务状态 |
| `sudo pulse5 passwd` | 重设用户名、密码并让现有公网登录失效 |
| `sudo pulse5 public-off` | 关闭公网入口及证书续期，保留配置和后台交易 |
| `sudo journalctl -u pulse5-web -u pulse5-renew -n 60 --no-pager` | 检查公网服务及自动续期日志 |
| `sudo systemctl list-timers pulse5-renew.timer` | 查看下次证书检查时间 |
| `sudo pulse5 admin-key` | 仅查看本机备用入口的管理密钥 |
| `sudo pulse5 stop` | 急停自动任务，管理页仍在线。请确认终端回执 |
| `sudo pulse5 restart` | 重启服务，运行中的任务按恢复规则处理 |
| `sudo systemctl disable --now pulse5` | 停用后台前先执行 public-off 关闭公网入口。若要清除任务，请先执行并确认急停 |

停止只阻止新提交，不撤回已发请求，也不撤销平台授权。停止后请核对平台并单独撤销会话。仅重启服务不会清除自动任务。机器断电、磁盘损坏、上游拒绝访问或外网中断时，无法保证连续成交或推送。

## 4. 数据与更新

- `pulse5-web.service` 独立运行，通过 `/run/pulse5/console.sock` 访问本机后台。公网登录记录、证书和私钥位于 `/etc/pulse5/web/`，托管证书状态位于 `/etc/pulse5/acme/`。不要公开或提交这些目录。首次公网配置失败后，修正端口或证书并执行 `sudo pulse5 public` 即可重试，无需重装后台。
- 已配置公网后，常规升级只运行 `sudo bash install.sh`，保留现有账号、端口和证书。只有需要重设公网配置时才加 `--public`。

- 发行目录为 `/opt/pulse5/releases/`，当前程序为 `/opt/pulse5/current`。从项目目录执行 `git pull --ff-only && sudo bash install.sh` 更新。如果从 ZIP 安装，解压新版后重新运行安装脚本。安装时保留状态和配置，健康检查失败时尝试切回上一版程序。
- SQLite、管理密钥、加密任务与推送设置位于 `/var/lib/pulse5/.pulse/`。服务器加密凭据位于 `/etc/pulse5/recovery.key`，由 systemd 注入。丢失凭据将无法解密。不要把数据库、密钥或该目录提交到仓库，不要用过期的任务文件覆盖当前状态或同时启动两个副本。
- 默认 `PULSE_RECOVER_SIGNER=1`。用户签名并确认启动后，VPS 以 AES-256-GCM 加密保存仅限交易的会话签名密钥。服务端不保存 OKX 钱包私钥或 Relayer API Key。持有服务器管理权限者可能使用会话进行交易，可能损失全部投入。务必保护服务器。
- 若需要每次重启重新授权，先确认任务已停止，将 `/etc/pulse5/service.env` 改为 `PULSE_RECOVER_SIGNER=0`，重启服务并重新启动任务。该模式保留任务和累计使用额，服务重启后等待原账户重新授权。

## 5. 从源码构建

使用 Node 24.24.0、pnpm 10.18.0 和 GNU tar。安装脚本使用仓库中的预构建文件，修改源码后需要重新打包。

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm build
pnpm smoke
pnpm package:vps
pnpm test:vps
```

`pnpm build` 生成工作台、桌面轻量包和 Linux 程序。`pnpm package:vps` 只构建 Linux 版并更新 release 下的压缩包和校验文件。最后一项需要 OpenSSL 和 Unix 套接字支持，使用临时证书、临时数据目录和模拟通知，在 Linux 上启动发行包，验证 HTTPS 登录、访问控制、进程互斥、崩溃恢复和急停。测试不使用真实钱包或令牌。

## 参考

- [Node.js 24.24.0 发布页和校验值](https://nodejs.org/en/blog/release/v24.24.0)
- [systemd 服务凭据](https://systemd.io/CREDENTIALS/)
- [PushPlus 消息接口](https://www.pushplus.plus/doc/guide/api.html)
- [Let’s Encrypt 的 IP 证书和 Certbot 说明](https://letsencrypt.org/2026/03/11/shorter-certs-certbot)
- [OWASP 密码存储指南](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)

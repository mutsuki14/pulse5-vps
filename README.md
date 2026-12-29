# Pulse5 · Linux VPS

在自己的 VPS 上运行 BTC 五分钟研究工作台和 Polymarket 自动执行服务。浏览器负责配置、核对账户和授权。确认任务后，VPS 独立获取信号、核验订单、记录额度并等待结算。浏览器和 SSH 连接可以关闭。初次安装时实盘关闭。

沿用原站的行情图、历史回放、风控统计、手动实盘和 Gemini Decision 2。支持 Gate.io BTC/USDT、Coinbase、Kraken、Bitstamp 以及自动来源。自动执行按确认的来源、信号、八档本金和上限工作，不调用 AI。详见[功能与桌面版说明](docs/workbench.md)。

## 1. 安装或升级并开通公网 HTTPS

支持 x86_64 和 ARM64。VPS 需要持久化系统盘、管理员权限、可用的外网和准确的系统时间。安装器校验仓库内的 Linux 发行包，创建独立的服务账号并配置开机自启。无需 Cloudflare、Docker 或在服务器上编译前端。

| 系统 | 服务管理 | 运行环境 |
| --- | --- | --- |
| Alpine Linux 3.24.x | OpenRC | 通过 apk 安装原生 musl 版 Node.js 24，启动前检查 SQLite 和时区支持 |
| Debian 12+、Ubuntu 22.04+ | systemd | 下载并校验 Node.js 24.24.0 官方运行文件 |

**日常使用直接打开 HTTPS 地址，无需建立 SSH 隧道。** 首次设置请在 VPS 的控制台执行安装命令。升级会重启后台，已有自动任务按第 3 节的规则恢复。不要在多个节点同时启用同一钱包的任务。

1. 准备一个公网 IPv4，或把专用域名的 A 记录指向这台 VPS。入口直接监听 IPv4，请勿配置指向其他服务的 AAAA 记录或代理。尽量使用独立的管理域名，同一主机名下其他 HTTPS 端口也可能收到浏览器 Cookie。
2. 在云安全组和主机防火墙放行选定的 TCP 端口，默认 `38443`。有固定来源 IP 时可限制管理端口仅允许自己的网络。**不要把 8787 开放到公网。** 安装器不改防火墙。
3. 自动签发证书时，还需允许公网访问 TCP 80，确保该端口空闲并且续期时也可用。若已有受信任的证书，选择手动导入即可，无需为本程序开放 80。

### Alpine 3.24 首次安装

以 root 身份在已启动 OpenRC 的 VPS 上运行。自带的 sh 即可启动安装器，脚本会补装 Bash 和运行依赖。公开仓库无需 GitHub 账号或 SSH 密钥。

```sh
apk add --no-cache git ca-certificates && git clone --depth 1 https://github.com/mutsuki14/pulse5-vps.git && cd pulse5-vps && sh install.sh --public
```

自动申请证书会使用 Alpine 3.24 的 `community` 源安装 Certbot。如果 VPS 镜像只开启了 `main`，可在 `/etc/apk/repositories` 中启用同一镜像的 `v3.24/community`，或直接导入已有证书。无需切换到 edge。若首次申请失败，修正端口或软件源后执行 `pulse5 public` 重试。

### Debian 或 Ubuntu 首次安装

在已安装 Git 的服务器上执行以下命令。

```sh
git clone --depth 1 https://github.com/mutsuki14/pulse5-vps.git && cd pulse5-vps && sudo sh install.sh --public
```

### 从 1.3 或更早版本升级，或使用 ZIP

旧版需要在终端安装一次 1.4.0 或更高版本，才能使用[网页更新](#web-update)。在原项目目录执行 `git pull --ff-only && sh install.sh`。使用普通用户时在 `sh` 前加 `sudo`。升级保留现有账户、端口、证书和交易数据，首次开通或重设公网访问才需加 `--public`。

也可以[下载源码 ZIP](https://github.com/mutsuki14/pulse5-vps/archive/refs/heads/main.zip)，上传至 VPS 并解压，进入含有 `install.sh` 的目录。首次安装执行 `sh install.sh --public`，常规更新执行 `sh install.sh`。下文中的 `sudo` 在 root 终端都可以省略。

## 2. 登录管理页

- 按提示输入公网 IPv4 或域名，端口直接回车采用 38443。也可提前指定地址和端口，例如 `sudo sh install.sh --public panel.example.com 38443`。请换成自己的地址。端口取 1024 至 65535 之间的空闲值，排除 8787 和浏览器禁止访问的端口。
- 设置单个管理员账号。用户名为 3 至 32 位英文字母、数字、点、下划线或连字符。密码为 14 至 128 个字符，推荐密码管理器生成独立的随机长密码。终端输入密码时不显示字符，请输入两次。公网登录只保存加盐的 scrypt 哈希。勿通过命令行参数、聊天或仓库提交密码。
- **证书选 1** 可在同意订户协议后通过 Let’s Encrypt 自动申请，域名或 IP 会出现在公开证书记录中。IP 使用短期证书，正常情况下每天检查 4 次，更新时重启 HTTPS 服务，页面需要重新登录。**选 2** 则输入受信任的完整证书链和匹配的无口令 PEM 私钥的绝对路径。手动模式会复制文件，换证后需再次运行 `sudo pulse5 public` 导入。
- 向导验证通过后打印管理网址。直接在手机或电脑浏览器打开 `https://你的公网IPv4:38443/live` 或 `https://你的域名:38443/live`，按实际端口替换。登录后可收藏地址。**传输加密由 HTTPS 提供**，非标准端口只能减少部分扫描。若浏览器报告证书错误，先检查网址、证书和系统时间，切勿忽略警告后输入密码。
- 公网管理登录最长 1 小时，到期重新登录。每个 IP 在 10 分钟内失败 5 次后会暂时受限，另有全局限速。登录过期、修改密码和关闭公网入口都不会停止后台自动交易。要停止下单请使用管理页停止按钮或 `sudo pulse5 stop`。
- 可选的本机备用入口为 `http://127.0.0.1:8787/live`，仅限 VPS 回环地址，使用本机管理密钥。公网登录页只需用户名和密码。不要在公网输入本机管理密钥。

### 首次登录后的操作

- 在「Linux VPS」面板查看运行状态和会话恢复方式。管理登录自然过期或关闭页面不会停止服务。主动选择「退出登录并停止后台」会清除自动任务。
- 在 PushPlus 设置粘贴自己的推送令牌，勾选服务、异常和交易通知，开启并保存。点击测试并确认，检查微信是否收到。测试不会下单。服务只发送预设事件和时间，消息不含钱包地址、令牌和金额。接口受理不能保证送达。关闭推送或上游超时不影响交易。
- 在浏览器中用原 OKX Wallet 签名连接已部署的 Polymarket Deposit Wallet。浏览器负责授权和手动下单，自动订单由 VPS 直接向 Polymarket 提交，使用 VPS 的公网出口 IP。两端地区可以不同，仍需各自通过地区和账户权限检查。首次使用前确认本人符合当地规定和平台条款。
- 选择「自动执行」，逐项核对信号、八档本金、每日上限、可选累计上限和最高买价。为 CLOB 会话签名授权后，另行确认启动。不要向服务器提供 OKX 私钥、助记词或钱包恢复码。

### 再次打开时不用重复填写

1. 首次绑定时，让 OKX 切到 Polygon，选择「用 OKX 识别地址」。只查询已部署的 Deposit Wallet，不会创建钱包或签署订单。找不到唯一地址时，手动填写 Polymarket 显示的 Deposit Wallet 地址。
2. 在私人设备勾选「验证通过后在此浏览器记住账户」。本浏览器只记住核验过的 OKX 和 Deposit Wallet 两个公开地址，换账户仍会重新验证。「忘记配对」不会停止后台或撤销平台授权。
3. 只想关网页时，直接关标签页。重新登录后可在「VPS 自动执行」查看后台账户、余额快照和授权到期时间。想临时休息时选「暂停新单」。已发出的订单仍可能成交，仍需核对。回来时点「继续执行 → 确认继续实盘」，会话有效且核验通过后从下一场开始，沿用原策略、档位和已用额度。

「停止后台」和「退出登录并停止后台」会清除本次后台任务。平台授权须另行撤销。程序不会保存 Relayer API Key。首次授权、停止后新建会话或授权失效后的重新授权，仍需提供凭据并用 OKX 签名。

## 3. 运行、恢复与停止

| 情况 | 默认处理 |
| --- | --- |
| 关闭浏览器或 SSH | 服务继续执行，重新连接可查看状态 |
| 进程退出或系统重启 | OpenRC 或 systemd 拉起服务。读取加密的当前任务，先核验账户、地区、交易权限、余额、时钟和账本。运行中的任务从后续开局继续，暂停中的任务保持暂停 |
| 暂停新单 | 保留原任务，继续只读核对余额与账本。授权过期仍需重新授权，只有确认继续后才可下新单 |
| 服务无响应 | Alpine 由 OpenRC 在启动 90 秒后首次检查本机 HTTP 和数据库，此后每 60 秒检查，未通过则重启。systemd 使用 20 秒心跳和 90 秒超时 |
| 浏览器与 VPS 地区不同 | 分别核验。自动任务绑定准备时 VPS 实测的地区，重启、续签与每次提交均沿用该地区 |
| VPS 自身出口地区改变 | 保留原任务，等待原执行地区恢复并重新核验，不补单 |
| 网络、行情、地区、权限暂不可用 | 保留任务，等待恢复，跳过无效机会，不重放之前的订单 |
| 授权过期、撤销或身份不符 | 不下新单。核对旧会话并用原账户重新授权和确认恢复 |
| 自动订单回执不明 | 启动只读对账。证据不足仍按已成交计算，等待官方结算。若实际未成交也可能进入更高本金档位 |
| 命中或第 8 档未命中 | 回第 1 档，不清零累计支出 |
| 当日剩余额度不足 | 等待 UTC+8 次日零点后复核，累计额度仍保留 |
| 已核实余额不足、累计额度不足、单笔含费预留超过每日上限或手动停止 | 结束本次任务，不会在重启时自行恢复 |

程序会在向账本提交前先保存本次含费支出。若进程在此时崩溃，有可能多计一次累计预留，运行前后请核对平台实际订单。恢复不会重试已经尝试的场次。

### 开局预热和订单对账

- VPS 在开局前 60 秒开始预热行情和下一场盘口，在时间充足时预查地区、账户和账本。预热不产生交易信号。开局后仍独立核验。等待价格或深度时，公开 WebSocket 盘口变化可以提前触发复查。断线会重连，HTTP 轮询继续。下单始终需要新鲜的 HTTP 双边盘口，HTTP 无法核实时跳过。
- 对最新一笔尚未结算、回执不明的自动订单，后台在约第 5、15、30、60 秒尝试只读核对。证据明确时提前结束。只有平台订单号、账户、合约、买入方向等记录匹配才能更新。确认未成交仍保留本场及预算预留。没有平台订单号、记录冲突或核对失败时请人工核对，程序不猜测、不重发。停止任务也会停止后续对账。
- 开启 PushPlus 的「异常」和「交易」通知后，已取得实盘信号但技术核验失败的场次、需要人工核对的回执及对账结果可收到提醒。正常观望、限价不满足、暂停不计作技术漏单。具体场次请在管理页核对。

### 如何查一场有预测却没有下单的原因

在 `/live` 展开「VPS 自动执行 → 开局诊断」，按 UTC+8 查找同一场次。先看后台实际使用的行情源、策略和方向，再看核验轮数、末次距开局的秒数和原因。工作台可单独选择来源和策略。开局前的预参考、迟到的开局、60 秒复核及事后官方结果都不会触发补单。

| 诊断 | 核对方法 |
| --- | --- |
| 策略观望、缺少实时开局或行情过期 | 检查后台任务使用的来源和模式。观望表示策略没有给出交易方向 |
| 上笔官方结果尚未核实 | 仍须核对上笔对应合约的官方结果，才能决定下一档。不会使用代理价格结算 |
| 卖价超过买价上限、限价内深度不足 | 例如最高买价 60¢，最低卖价 61¢ 时不会提交。窗口内重新读取盘口，保持原限价和本金 |
| 盘口、地区、账户或账本读取异常 | 查看该场原因、下一次检查时间及 PushPlus 异常提醒。明确限流或权限拒绝时不在本场反复请求 |
| 已尝试 | 核对「本站提交记录」和 Polymarket 持仓。进入预留流程后即使未发送、预留结果未知或回执丢失，本场都不再尝试 |

从开局第 2 秒到第 55 秒前，预留前的短暂读取故障会在本轮请求结束后等待约 2.5 至 5 秒再核验，实际耗时还取决于上游响应。新场次独立安排首次核验。超出窗口不会下单。可重试的盘口和账户等故障可通过只读检查确认恢复，无需等到下一次成交。后台执行或恢复循环逾期 180 秒仍没有进展时，健康检查报告异常，由现有 OpenRC 或 systemd 监控处理。正常等待结算、授权或次日额度不会触发卡死判定。

1.4.1 起，VPS 在独立的 `.pulse/openings.enc` 加密保存最近 72 场实际核验的结果。无任务、停机或等待次日额度期间不会生成逐场记录。升级前的跳过原因无法回填。诊断不参与额度计算，读写失败时仍保留内存中的记录。PushPlus 只发送预设的故障类别，详细信息留在管理页。

| 在 VPS 上执行 | 用途 |
| --- | --- |
| `sudo pulse5 status` | 查看后台服务状态 |
| `sudo pulse5 health` | 检查 Web 服务与数据库 |
| `sudo pulse5 logs` | 查看最近 80 行相关日志，Alpine 使用系统日志 |
| `sudo pulse5 public` | 开通或重新配置 HTTPS、端口和账号，支持追加地址与端口 |
| `sudo pulse5 public-status` | 查看管理地址和 HTTPS 服务状态 |
| `sudo pulse5 passwd` | 重设用户名、密码并让现有公网登录失效 |
| `sudo pulse5 public-off` | 关闭公网入口及证书续期，保留配置和后台交易 |
| `sudo journalctl -u pulse5-web -u pulse5-renew -n 60 --no-pager` | systemd 专用，检查公网服务及自动续期日志 |
| `sudo systemctl list-timers pulse5-renew.timer` | systemd 专用，查看下次证书检查时间 |
| `sudo pulse5 admin-key` | 仅查看本机备用入口的管理密钥 |
| `sudo pulse5 stop` | 急停自动任务，管理页仍在线。请确认终端回执 |
| `sudo pulse5 restart` | 重启服务，运行中的任务按恢复规则处理 |
| `sudo systemctl disable --now pulse5` | systemd 专用，停用后台前先执行 public-off 关闭公网入口。若要清除任务，请先执行并确认急停 |

### Alpine 服务管理

以 root 运行 `pulse5 status`、`pulse5 health`、`pulse5 logs`、`pulse5 public-status`、`pulse5 passwd` 或 `pulse5 stop`。日志通过 syslog 输出，如果没有日志，请检查 `rc-service syslog status`。Alpine 另外提供以下命令。

| 命令 | 用途 |
| --- | --- |
| `rc-update show default` | 检查开机自启项目 |
| `rc-service pulse5-web status` | 查看公网管理入口 |
| `rc-service pulse5-renew status` | 查看自动证书检查服务。仅自动证书模式启用，启动 1 分钟后检查，此后每 6 小时一次，失败后 1 小时重试 |
| `rc-service pulse5 stop && rc-update del pulse5 default` | 关闭后台服务并取消自启。若要清除任务，先执行 `pulse5 stop` 并确认回执，再用 `pulse5 public-off` 关闭公网入口 |

停止只阻止新提交，不撤回已发请求，也不撤销平台授权。停止后请核对平台并单独撤销会话。仅重启服务不会清除自动任务。机器断电、磁盘损坏、上游拒绝访问或外网中断时，无法保证连续成交或推送。

## 4. 数据与更新

<a id="web-update"></a>
### 从管理页一键更新

1. 登录 `/live`，在「Linux VPS」面板点击「检查更新」。页面显示当前版本、可用版本、更新说明和对应的 GitHub 提交。只有主动点击才检查远程仓库，平时刷新状态只读取本机结果。
2. 发现新版后，选择「一键更新」，核对版本和自动任务的恢复方式，点击「确认更新」。同一时间只处理一个任务。若超过 30 分钟或远端提交已变化，需重新检查并确认。
3. 服务器独立下载并验证发行包，下载期间现有服务继续运行。备份和切换阶段需要短暂停服，可能错过交易机会。此时关闭页面不会取消更新。服务恢复后重新登录查看版本和结果。若未收到回执，请先刷新核对状态，避免重复操作。

**数据保留。** 更新只切换 `/opt/pulse5/current` 指向的程序目录，沿用管理账号、端口、证书、PushPlus 设置、恢复方式、密钥、自动任务账本及 SQLite 交易记录。未保存的网页输入不会保留。任务按第 3 节的原有授权规则恢复。未加密保存签名会话的任务需要重新授权。

**失败处理。** 下载、版本或校验失败时保持原服务。切换前，服务停止写入，更新器把 `/etc/pulse5` 和 `/var/lib/pulse5/.pulse` 备份到仅限 root 的 `/var/lib/pulse5-update/snapshot-*/`，包含 `config.tar`、`data.tar` 及 `checksums`。请为备份预留磁盘空间，切勿公开备份。成功后保留最近一次完整备份。新版主服务或原先启用的 HTTPS 入口未通过启动检查时，更新器尝试切回原程序并重启。不会自动以历史快照覆盖最新订单。看到回退失败提示时，请立即核对 `pulse5 status`、`pulse5 logs` 和平台实际订单。

**版本来源。** 更新器固定读取 [mutsuki14/pulse5-vps](https://github.com/mutsuki14/pulse5-vps) 的 `main`，按 `release/version.json` 中的正式版本号判断是否有新版。普通文档提交不会触发新版本。GitHub API 限流时可通过同一仓库的公开 Git 接口解析提交。检查和下载需要 VPS 能够访问 `api.github.com`、`github.com` 和 `raw.githubusercontent.com`，不需要 GitHub 令牌。更新包与清单锁定同一提交，并验证 SHA-256 和包内版本号。校验依赖对仓库维护者和 GitHub 的信任。

**适用范围。** 网页更新包含预构建的管理页面、交易程序和 HTTPS 网关。它不替换系统级更新器、系统服务或 Node.js，也不执行仓库里的安装脚本。如果新版改变 SQL 迁移文件、系统依赖或服务配置，请按发布说明在终端更新。更新服务 `pulse5-update` 只监听本机 Unix 套接字，无需新增公网端口。使用 `rc-service pulse5-update status`（Alpine）或 `sudo systemctl status pulse5-update`（Debian / Ubuntu）检查运行状态。

### 数据位置与终端维护

- 公网服务 `pulse5-web` 独立运行，通过 `/run/pulse5/console.sock` 访问本机后台。公网登录记录、证书和私钥位于 `/etc/pulse5/web/`，托管证书状态位于 `/etc/pulse5/acme/`。不要公开或提交这些目录。首次公网配置失败后，修正端口或证书并执行 `sudo pulse5 public` 即可重试，无需重装后台。
- 已配置公网后，在终端用新版源码升级时运行 `sudo sh install.sh`，保留现有账号、端口和证书。只有需要重设公网配置时才加 `--public`。

- 发行目录为 `/opt/pulse5/releases/`，当前程序为 `/opt/pulse5/current`。从项目目录执行 `git pull --ff-only && sudo sh install.sh` 更新。如果从 ZIP 安装，解压新版后重新运行安装脚本。安装时保留状态和配置，健康检查失败时尝试切回上一版程序。
- SQLite、管理密钥、加密任务与推送设置位于 `/var/lib/pulse5/.pulse/`。服务器加密凭据位于 `/etc/pulse5/recovery.key`。systemd 通过 LoadCredential 注入，OpenRC 在服务启动时将运行副本分别放入 `/run/pulse5-credentials/` 和 `/run/pulse5-web-credentials/`，仅供对应用户读取。丢失凭据将无法解密。不要把数据库、密钥或该目录提交到仓库，不要用过期的任务文件覆盖当前状态或同时启动两个副本。
- 默认 `PULSE_RECOVER_SIGNER=1`。用户签名并确认启动后，VPS 以 AES-256-GCM 加密保存仅限交易的会话签名密钥。服务端不保存 OKX 钱包私钥或 Relayer API Key。持有服务器管理权限者可能使用会话进行交易，可能损失全部投入。务必保护服务器。
- 若需要每次重启重新授权，先确认任务已停止，将 `/etc/pulse5/service.env` 改为 `PULSE_RECOVER_SIGNER=0`，重启服务并重新启动任务。该模式保留任务和累计使用额，服务重启后等待原账户重新授权。

## 5. 从源码构建

发布新版前递增 `release/VERSION` 中的三段式版本号，更新 `release/notes.txt`（少于 500 个字符），再执行下列构建与测试命令。将 `release/version.json`、`release/SHA256SUMS` 和 `release/pulse5-linux.tar.gz` 随源码在同一提交发布。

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

在支持 Docker 的 Linux 测试机上，从仓库根目录执行 `bash scripts/alpine-smoke.sh`，可在临时的 Alpine 3.24 容器中验证安装、开机服务配置、进程故障恢复、凭据隔离、HTTPS、Unix 套接字、网页升级及故障回退，检查模拟订单和账号配置在切换前后一致。测试不映射宿主机端口，使用临时自签证书，不申请真实证书。

## 参考

- [Alpine 3.24 Node.js 软件包](https://pkgs.alpinelinux.org/packages?name=nodejs&branch=v3.24)
- [Alpine 3.24 Certbot 软件包](https://pkgs.alpinelinux.org/packages?name=certbot&branch=v3.24)
- [OpenRC 进程监督和健康检查](https://github.com/OpenRC/openrc/blob/master/supervise-daemon-guide.md)
- [Node.js 24.24.0 发布页和校验值](https://nodejs.org/en/blog/release/v24.24.0)
- [systemd 服务凭据](https://systemd.io/CREDENTIALS/)
- [PushPlus 消息接口](https://www.pushplus.plus/doc/guide/api.html)
- [Let’s Encrypt 的 IP 证书和 Certbot 说明](https://letsencrypt.org/2026/03/11/shorter-certs-certbot)
- [OWASP 密码存储指南](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)

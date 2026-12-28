# Pulse5 · Linux VPS

在自己的 VPS 上运行 BTC 五分钟研究工作台和 Polymarket 自动执行服务。浏览器负责配置、核对账户和授权。确认任务后，VPS 独立获取信号、核验订单、记录额度并等待结算。浏览器和 SSH 连接可以关闭。初次安装时实盘关闭。

沿用原站的行情图、历史回放、风控统计、手动实盘和 Gemini Decision 2。支持 Gate.io BTC/USDT、Coinbase、Kraken、Bitstamp 以及自动来源。自动执行按确认的来源、信号、八档本金和上限工作，不调用 AI。详见[功能与桌面版说明](docs/workbench.md)。

## 1. 在 VPS 上安装

使用带 systemd 的 Debian 12+ 或 Ubuntu 22.04+，支持 x86_64 和 ARM64。需要管理员权限、可用的外网和准确的系统时间。安装器校验仓库内的 Linux 发行包和 Node.js 24.24.0 官方运行文件，创建独立的 pulse5 系统用户和开机服务。无需 Cloudflare、Docker 或服务器端前端编译工具。

已配置 GitHub SSH 只读访问权限且已安装 git 时，在 VPS 上运行一条命令。

```bash
git clone --depth 1 git@github.com:mutsuki14/pulse5-vps.git && cd pulse5-vps && sudo bash install.sh
```

**私有仓库也可以离线传源码。** 在已登录的电脑打开仓库，选择 Code → Download ZIP，把 ZIP 上传至 VPS，解压后在项目根目录运行 `sudo bash install.sh`。无需把 GitHub 令牌留在 VPS。首次安装仍需从 nodejs.org 下载运行环境。若你已是 root，可以省略 sudo。

安装器会校验 release/SHA256SUMS，并在本机健康检查通过后提示访问方法。不要把已有网站、桌面端或其他节点上的同一钱包任务同时开启。

## 2. 连接管理页

在 VPS 上执行 `sudo pulse5 admin-key` 查看独立的 64 位管理密钥。保管好它，只在自己的管理页填写。

在个人电脑终端运行以下命令，将用户名和地址替换为自己的 SSH 连接信息。浏览器所在电脑的 8787 端口需空闲。

```bash
ssh -NT -o ExitOnForwardFailure=yes -L 127.0.0.1:8787:127.0.0.1:8787 用户名@VPS地址
```

保持隧道开启，访问 [实盘管理页](http://127.0.0.1:8787/live)。管理服务仅绑定 IPv4 回环地址，无需开放 VPS 的 8787 公网端口。请使用上述地址和端口，页面校验 Host 和 Origin。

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
| `sudo pulse5 admin-key` | 查看管理密钥 |
| `sudo pulse5 stop` | 急停自动任务，管理页仍在线。请确认终端回执 |
| `sudo pulse5 restart` | 重启服务，运行中的任务按恢复规则处理 |
| `sudo systemctl disable --now pulse5` | 停止服务并取消开机启动。若要清除任务，请先执行并确认急停 |

停止只阻止新提交，不撤回已发请求，也不撤销平台授权。停止后请核对平台并单独撤销会话。仅重启服务不会清除自动任务。机器断电、磁盘损坏、上游拒绝访问或外网中断时，无法保证连续成交或推送。

## 4. 数据与更新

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

`pnpm build` 生成工作台、桌面轻量包和 Linux 程序。`pnpm package:vps` 只构建 Linux 版并更新 release 下的压缩包和校验文件。最后一项使用临时数据目录和模拟通知，在 Linux 上启动发行包，验证登录、进程互斥、崩溃恢复和急停。测试不使用真实钱包或令牌。

## 参考

- [Node.js 24.24.0 发布页和校验值](https://nodejs.org/en/blog/release/v24.24.0)
- [systemd 服务凭据](https://systemd.io/CREDENTIALS/)
- [PushPlus 消息接口](https://www.pushplus.plus/doc/guide/api.html)

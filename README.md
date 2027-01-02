# Pulse5 · Linux VPS

在自己的 VPS 上运行 BTC 五分钟研究工作台和 Polymarket 自动执行服务（**Live Engine v3.7**）。浏览器负责配置、核对账户和 OKX 会话授权；确认启动后，VPS 在服务端独立预热市场与 L2 盘口、获取多源信号、毫秒级下单并异步对账结算。浏览器和 SSH 连接可以关闭。初次安装时默认处于安全的模拟/影子待命状态。

研究看板保留行情图、历史回放、风控统计和 Gemini Decision 2（支持 Coinbase、Kraken、Bitstamp、Gate.io 及自动来源）。实盘引擎提供五套零阻塞信号引擎（`V2.4` / `LowStreak-20D` / `VolRev-TRNG` / `BookLead20s` / `TianjinTRNG`）、用户自定义八档本金阶梯、可切换的本地 60s-TWAP 连续轮次防漏单预判与**不停机「暂停调整」机制**。详见[功能与工作台说明](docs/workbench.md)。

## 3.7.1 点击预设自动回归默认参数（Live Engine v3.7）

- **点击预设同步复位推荐参数**：在 `/live` 控制台中点击任意策略/模式预设（含 `BookLead20s` 3 档、`TianjinTRNG` 8 档融合/增效、`VolRev-TRNG` 3 档、`LowStreak-20D` 3 档、盘前路由预设 `fast-hybrid`/`early20s`/`fast-fak` 及本地预判模式 `local_guarded`，支持再次点击当前已选预设一键复位）时，自动把该预设管辖的可自定义参数回归为经盲测验证的默认值。
- **全局资金与风控零误改**：切换或复位预设严格保留用户的八档本金、第 8 档循环开关、模拟/实盘模式、当前档位及单日支出/亏损/敞口/连错/时钟/盘口龄期上限，全面兼容不停机「暂停调整」。

## 3.7.0 新增 BookLead20s 优势开局引擎与天津天气融合三档（Live Engine v3.7）

**默认保持 `v24` 信号引擎、八档等额（`$10 × 8`）、安全模拟模式（Paper）与「本地 60s-TWAP 置信边界秒判（`4.0bp`）」。** 3.7.0 新增第 5 套零阻塞正 EV 实盘引擎 **`BookLead20s`（`booklead-20s`）**（仅开放经 19.16 天 Blind OOS 验证的正 EV 优势方 3 档：`booklead-balanced`[默认推荐]、`booklead-pure`、`booklead-pure-20s`，采用整秒去重防抖与健康点差过滤，严禁已证伪的高危劣势方），并在现有 **`TianjinTRNG`** 内新增 3 档经盲测胜出的优势开局融合模式：`booklead-k1`（★ 0 错提前 45s 天气 → ≥1 错切 61¢ 正 EV 优势开局回本）、`booklead-3tier`（0 错天气 → 1–3 错优势开局 → 仅极端 ≥4 错切 `+60s` 护盾兜底）与 `booklead-coincide`（优势开局 × 天气同向共振门控，支持 75% C3 / 50% C2，反向跳过绝不吃毒单），全模式纯 FOK/FAK 吃单（禁用已证伪的平盘互补与 Maker），热路径保持 **0 阻塞 REST**，全面兼容暂停调整、八档本金与本地 60s-TWAP 预判，SQLite `v3.0`–`v3.6` 无损升级。

### 暂停调整机制（不断开自动交易与 OKX 实盘会话）

- **一键暂停进入调整**：运行中点击「暂停并调整」，仅停止触发新单并撤销在途活动挂单；**OKX 实盘会话、四源行情 WS、L2 盘口预热与冷路径官方结算对账保持 100% 在线**，无需停机、无需重新签名。
- **全量参数热调**：暂停调整中可随时修改信号算法（`V2.4` / `LowStreak-20D` / `VolRev-TRNG` / `BookLead20s` / `TianjinTRNG`）、连续结算预判模式与阈值、盘前预设、八档本金、单日限额/敞口/止损/连错与高级执行参数，定时轮询不会冲刷编辑中的草稿。
- **当前 1–8 档自由切换与防冲刷**：支持在设置区或通过 `POST /api/live/ladder/step` 将当前生效档位手动切至第 1–8 档（含第 8 档锁定时直接指定新档位解锁）；锚点持久化于 SQLite `live_v3_meta`（Paper/Live 隔离），旧未结算单仍独立完成官方 Chainlink 盈亏记账且不会冲刷用户新指定的档位。
- **原子「保存并恢复运行」（`apply_and_resume`）**：先全量校验所有风控上限、档位与会话授权，任何不合法均保持暂停且原配置零污染；通过后一次性提交新配置与新档位、立即刷新风控/连错/档位内存缓存（消除 5s 滞后）、写入差异审计日志并无缝恢复运行。

### 连续轮次结算判定（三档可切换 · 双轨不混账）

| 模式 | 标识 | 行为与校准实证（29.16 天 / 8,398 场 1s 实测） |
| --- | --- | --- |
| **置信边界秒判（默认）** | `local_guarded` | 盘前用内存 1s 行情计算本地 60s-TWAP 胜负；当 `|ΔTWAP| ≥ 基础阈值(默认 4.0bp) + 2.5×剩余秒波动` 时立即推进八档与连错计数放行下轮（8,398 场盲测 4.0bp 误判 **0 次 / 100.00% 准确**，即时放行 ~74%；贴线平盘轮保守等官方） |
| **100% 立即秒判** | `local_always` | 只要本地 60s-TWAP 鲜活有效，无论价差大小立即判胜负放行下轮（彻底 0 漏单；盲测 `t=-2s` 准确 **98.77%**，极少数贴线偏差由官方回写纠偏） |
| **严格等官方** | `official_only` | 完全沿用 `v3.2.0` 保守模式，每单必须等待官方 Chainlink 结果确认后再下下一轮 |

- **严格双轨不混账**：本地预判**仅用于**提前推进八档档位与 `V2.4`/`LowStreak-20D` 连错计数，**绝不写入官方 `winner` 或伪造已实现损益**，且绝不对未确认成交（`submitted`/`resting`/`unknown`）的实盘单提前预判。
- **官方加速回写与自动纠偏**：冷路径官方 Chainlink 轮询起查偏移由 `+15s` 缩短至 `+5s`；若官方结果与本地预判不一致，自动标记 `provisional_mismatch`、写审计事件并按官方真实连错重新对齐后续档位（第 8 档官方确认未命中立即锁定暂停，第 8 档预判暂锁但官方实际命中则自动解锁回第 1 档）。
- **连打敞口提醒**：连下相邻两轮时上一轮链上资金尚未赎回，真实未结算敞口 `openExposureUsd` 仍严格按硬上限校核，请确保「最大未结算敞口上限」与钱包可用余额至少覆盖相邻两档本金之和。

### 实盘保留五套零阻塞信号引擎

| 信号引擎 | 标识 | 核心机制与适用场景 |
| --- | --- | --- |
| **V2.4 盘前主力（默认）** | `v24` | 1s 运行 60s-TWAP 物理方差模型 + Guarded EV-Gate，结合 `fast-hybrid` / `early20s` / `fast-fak` 盘前预设在开局前直接下单 |
| **LowStreak-20D 低连错** | `lowstreak-20d` | `HybridGuard K=2`（可选 `hybrid-quality` / `hybrid-floor20` / `hybrid-balanced`）：常规与 1 错（~92%）走盘前；2 连错起冷静期后自动切入内存聚合 `+60s` 首分钟确认护盾（0 阻塞 REST，护盾最高买价默认 `90¢` 可配） |
| **VolRev-TRNG 大波动反转+天气** | `volrev-trng` | 内置 `volrev-pro`（默认三区）/ `volrev-pure`（严选纯正 EV）/ `volrev-allweather`（全天候）：按自适应 `bp` 与 1h 滚动 `σ` 识别单根及 15m/同向累计大波动，并要求末 1m 回吐衰竭确认防接飞刀（反转买价带默认 `45–70¢`）；小波动无缝回退轮次锁向天津天气（默认 `45–55¢` 均衡带） |
| **BookLead20s 优势开局** | `booklead-20s` | 盘前 10–20s 整秒去重防抖跟随高价优势方（默认 `diff≥16¢`、`58–68¢`、`up+down≤1.03`），仅开放 Blind OOS 正 EV 3 档：`booklead-balanced`（默认 `-10s..-1s` 2s 防抖 + 现货 `≥3bp` 同向）、`booklead-pure`（零现货 `-15s..-1s` 3s 防抖，断 WS 可跑）、`booklead-pure-20s`（`-20s..-1s` 2s 防抖），纯 FOK/FAK 直吃，严禁高危劣势方 |
| **TianjinTRNG 真随机** | `tianjin-trng` | 后台异步预热天津预报最高温（Open-Meteo 主 / wttr.in 备，含冷启动重试与跨北京时间零点重刷）、`drand` 与 Bitcoin 最新块哈希，结合分钟级北京时间与 256 位 OS CSPRNG 经 HKDF-SHA512 锁轮输出；内置 **3 档优势开局融合**（`booklead-k1` 0错天气→≥1错61¢优势回本、`booklead-3tier` 4错切+60s兜底、`booklead-coincide` 优势×天气同向共振）与 **5 档经典/护盾增效**（`balanced-boost`、`pure-shield`、`low-bleed`、`early45`、`classic`），全模式纯 FOK/FAK 吃单且禁用 Maker |

### 盘前执行预设与八档本金阶梯

| 预设 | 适用场景 | 触发窗口与路由 |
| --- | --- | --- |
| `fast-hybrid`（默认） | 稳健盘前混合 + 低回撤 | 开盘前 2 秒评估：卖一 ≤ 70¢ 极速 FOK/FAK 直吃；70–76¢ 且连错 `< 2` 原生 `postOnly` −2¢ + 2bp 反向即时 `SpotCancel`（开盘 20s 主动撤余单） |
| `early20s` | 提前 20 秒早鸟捕获 | 开盘前 1–20 秒每秒内存扫描，早鸟段启用时间衰减高门槛与 −5pp TWAP 未锁折价，撤单后本场静默防重 |
| `fast-fak` | 极速优先成交 | 开盘前 1–3 秒满足风控与限价直接 FAK/FOK 扫盘，不做被动排队 |

- **提前获取下轮预测**：本轮 5 分钟结束前 60 秒起逐秒更新下轮预测并直推 `/live` 首屏。
- **零阻塞毫秒级热路径**：Gamma 市场规则/代币/费率/步长、CLOB Market WS 增量内存 L2 盘口、余额/授权/地区、NTP 时钟漂移与 HTTP Keep-Alive 全部在开局前 25–180 秒异步预热，并在传输层拦截 `@polymarket/client` 的隐藏代币查询；触发到发线 **0 次额外 REST**。
- **四源稳态行情**：Coinbase BTC-USD（主）→ Kraken BTC/USD → Bitstamp BTC/USD → 在线基差校准 Binance BTCUSDT 1s 自动热切，配 1s 僵尸连接看门狗、相对收益偏离熔断、960s 1s 内存留存与启动 420s 回补。
- **八档本金阶梯与硬风控**：2×4 八档编辑网格（默认等额 `$10 × 8`，不预设亏损加码），每档强制受单日支出上限与最大未结算敞口上限约束。支持按「置信边界秒判 / 100% 立即秒判 / 严格等官方」推进档位并由官方 Chainlink 结算回写纠偏：命中回第 1 档、未命中进下一档、拒单/零成交档位不变、第 8 档再错默认锁定并自动暂停（可选开启循环回第 1 档，暂停/锁定时可审计重置回第 1 档）；Paper 与 Live 账本档位完全隔离；高档位超过盘前浅深度上限（默认 `$150`）时跳过本轮（可在设置中按需调高上限）。另配单日亏损硬止损、连错熔断、超时先查单绝不盲重发与一键急停（Kill-Switch）。生产 VPS 请确保开启 `chrony` 或 `systemd-timesyncd` 对时（`|drift| ≥ 100ms` 自动门控）。

## 1. 安装或升级并开通公网 HTTPS

支持 x86_64 和 ARM64。VPS 需要持久化系统盘、管理员权限、可用的外网和准确的系统时间。安装器校验仓库内的 Linux 发行包，创建独立的服务账号并配置开机自启。无需 Cloudflare、Docker 或在服务器上编译前端。

| 系统 | 服务管理 | 运行环境 |
| --- | --- | --- |
| Alpine Linux 3.24.x | OpenRC | 通过 apk 安装原生 musl 版 Node.js 24，启动前检查 SQLite 和时区支持 |
| Debian 12+、Ubuntu 22.04+ | systemd | 下载并校验 Node.js 24.24.0 官方运行文件 |

**日常使用直接打开 HTTPS 地址，无需建立 SSH 隧道。** 首次设置请在 VPS 的控制台执行安装命令。升级会重启后台，不要在多个节点同时启用同一钱包的任务。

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

### 终端升级或使用 ZIP

在原项目目录执行 `git pull --ff-only && sh install.sh`（非 root 加 `sudo`）。升级保留现有管理账号、端口、证书和 SQLite 数据，首次开通或重设公网访问才需加 `--public`。也可以[下载源码 ZIP](https://github.com/mutsuki14/pulse5-vps/archive/refs/heads/main.zip) 上传解压后执行 `sh install.sh`。

## 2. 登录管理页与启动实盘

- 按提示输入公网 IPv4 或域名，端口直接回车采用 `38443`（或执行 `sudo sh install.sh --public panel.example.com 38443`）。端口取 1024 至 65535 之间的空闲值，排除 `8787`。
- 设置管理员账号（3–32 位）与强密码（14–128 位），公网登录只保存加盐 scrypt 哈希。勿通过命令行参数、聊天或仓库提交密码。
- **证书选 1** 通过 Let's Encrypt 自动申请并续期；**选 2** 手动导入完整证书链与无口令 PEM 私钥。
- 向导完成后在手机或电脑浏览器打开 `https://你的公网IPv4:38443/live` 或 `https://你的域名:38443/live`。可选本机备用入口为 `http://127.0.0.1:8787/live`（仅限回环地址，使用 `sudo pulse5 admin-key` 查看本机密钥）。
- 公网登录最长 1 小时，到期重登不影响后台运行。要停止下单请使用管理页按钮或 `sudo pulse5 stop`。

### 配置引擎、PushPlus 与 OKX 实盘授权

1. **模拟试运行（默认）**：打开 `/live` 后默认处于安全的模拟/影子模式（Paper）。选择信号引擎（`V2.4 盘前主力` / `LowStreak-20D` / `VolRev-TRNG` / `BookLead20s` / `TianjinTRNG`）、盘前预设、八档本金与硬风控上限，点击保存并启动模拟即可观察真实 L2 盘口下的盘前预测、档位推进与延迟遥测。
2. **PushPlus 通知（可选）**：在「Linux VPS」面板粘贴令牌，按需勾选服务、异常和交易通知并测试。消息不含钱包地址、令牌和金额。
3. **启动实盘（Live）**：先确认自身符合当地法规与 Polymarket 地区合规要求。点击「授权并启动实盘」，使用 OKX Wallet 识别已部署的 Polymarket Deposit Wallet 地址、填写本次授权用的 Relayer API Key（仅留在浏览器内存，不发给 VPS）并完成 OKX 签名，再显式勾选确认启动。VPS 仅持有临时生成的 CLOB 会话密钥，不接触 OKX 私钥或助记词。

## 3. 运行、恢复与停止

| 情况 | 默认处理 |
| --- | --- |
| 关闭浏览器或 SSH | 服务端引擎继续运行，重新登录即可查看实时预测与账本 |
| 进程退出或系统重启 | OpenRC 或 systemd 拉起服务，从 AES-256-GCM 加密存档恢复 v3 任务状态；非 v3 旧存档自动忽略并保持安全模拟待命 |
| 暂停调整 / 急停 | 「暂停并调整」仅停新单并保留 OKX 会话与行情长连接，可直接热调算法、预判、第 1–8 档位与全量参数后一键「保存并恢复运行」；「紧急停机 Kill-Switch」立即停新单、撤销全部在途挂单并触发冷路径对账，须人工核对并显式解除后才可重启 |
| 服务无响应 | Alpine OpenRC 每 60 秒健康检查，systemd 使用 20 秒心跳和 90 秒超时，异常自动拉起 |
| 出口地区、时钟或盘口异常 | 后台异步检测，`|clockDrift| ≥ 100ms`、盘口陈旧（`>1500ms`）或地区受限时热路径纯内存快速拦截，不盲目发单 |
| 订单超时或回执未明 | 冷路径对账器先向 CLOB 查询订单与成交状态，绝不盲目重发；未确认成交前绝不触发本地预判，确认成交后按所选连续结算模式（默认置信边界秒判，可切 100% 秒判或严格等官方）放行下轮并由官方回写纠偏 |
| 命中或第 8 档未命中 | 官方结算命中回到第 1 档；未命中顺延下一档；第 8 档未命中默认锁定暂停等待人工核对/重置（可选开启循环回第 1 档） |
| 触及单日支出/亏损硬上限 | 热路径立即拦截新单，禁止突破设定限额 |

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
| `sudo pulse5 stop` | 急停自动任务并清除加密任务存档，管理页仍在线 |
| `sudo pulse5 restart` | 重启服务，运行中的 v3 任务按恢复规则处理 |
| `sudo systemctl disable --now pulse5` | systemd 专用，停用后台前先执行 `pulse5 stop` 与 `pulse5 public-off` |

### Alpine 服务管理

以 root 运行 `pulse5 status`、`pulse5 health`、`pulse5 logs`、`pulse5 public-status`、`pulse5 passwd` 或 `pulse5 stop`。日志通过 syslog 输出。Alpine 另外提供：

| 命令 | 用途 |
| --- | --- |
| `rc-update show default` | 检查开机自启项目 |
| `rc-service pulse5-web status` | 查看公网管理入口 |
| `rc-service pulse5-renew status` | 查看自动证书检查服务 |
| `rc-service pulse5 stop && rc-update del pulse5 default` | 关闭后台服务并取消自启（先执行 `pulse5 stop` 与 `pulse5 public-off`） |

## 4. 数据与更新

<a id="web-update"></a>
### 从管理页一键更新

1. 登录 `/live`，在「Linux VPS」面板点击「检查更新」。页面显示当前版本、可用版本、更新说明和对应的 GitHub 提交。只有主动点击才检查远程仓库。
2. 发现新版后选择「一键更新」，核对版本后点击「确认更新」。超过 30 分钟或远端提交变化时需重新检查。
3. 服务器独立下载并校验 SHA-256 与包内版本号；切换前备份 `/etc/pulse5` 和 `/var/lib/pulse5/.pulse` 到 `/var/lib/pulse5-update/snapshot-*/`。新版未通过健康检查时自动切回上一版并重启。

**版本来源**：更新器固定读取 [mutsuki14/pulse5-vps](https://github.com/mutsuki14/pulse5-vps) 的 `main` 与 `release/version.json`，无需 GitHub 令牌。

### 数据位置与终端维护

- 公网服务 `pulse5-web` 通过 `/run/pulse5/console.sock` 访问本机后台。公网登录记录、证书和私钥位于 `/etc/pulse5/web/`，托管证书位于 `/etc/pulse5/acme/`。
- 发行目录为 `/opt/pulse5/releases/`，当前程序为 `/opt/pulse5/current`。终端升级执行 `git pull --ff-only && sudo sh install.sh`。
- SQLite、管理密钥、加密任务与推送设置位于 `/var/lib/pulse5/.pulse/`，恢复密钥位于 `/etc/pulse5/recovery.key`。不要公开或提交这些目录。
- 默认 `PULSE_RECOVER_SIGNER=1`，以 AES-256-GCM 加密保存临时交易会话密钥；如需每次重启重新授权，停止任务后将 `/etc/pulse5/service.env` 改为 `PULSE_RECOVER_SIGNER=0` 并重启服务。

## 5. 从源码构建

发布新版前递增 `release/VERSION` 中的三段式版本号，更新 `release/notes.txt`（少于 500 个字符），再执行下列构建与测试命令（macOS 运行 `smoke` / `test:vps` 时加 `TMPDIR=/private/tmp`）：

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm build
pnpm smoke
pnpm package:vps
pnpm test:vps
```

在支持 Docker 的 Linux 测试机上执行 `bash scripts/alpine-smoke.sh`，可在临时 Alpine 3.24 容器中完整验证安装、OpenRC、凭据隔离、HTTPS、网页升级与故障回退。

### 离线性能测试

`pnpm bench` 用内置分钟线模拟 420 次行情刷新并输出汇总校验值，只读本地样本，不访问交易账户。

## 参考

- [Alpine 3.24 Node.js 软件包](https://pkgs.alpinelinux.org/packages?name=nodejs&branch=v3.24)
- [Alpine 3.24 Certbot 软件包](https://pkgs.alpinelinux.org/packages?name=certbot&branch=v3.24)
- [OpenRC 进程监督和健康检查](https://github.com/OpenRC/openrc/blob/master/supervise-daemon-guide.md)
- [Node.js 24.24.0 发布页和校验值](https://nodejs.org/en/blog/release/v24.24.0)
- [systemd 服务凭据](https://systemd.io/CREDENTIALS/)
- [PushPlus 消息接口](https://www.pushplus.plus/doc/guide/api.html)
- [Let’s Encrypt 的 IP 证书和 Certbot 说明](https://letsencrypt.org/2026/03/11/shorter-certs-certbot)
- [OWASP 密码存储指南](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)

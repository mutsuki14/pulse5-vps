# Pulse5 研究工作台与 Live Engine v3.4 说明

Linux VPS 的安装、HTTPS 登录、运维与一键更新请以 [部署指南](../README.md) 为准。

当前源码和 Linux 发行包为 **3.4.1**（`Live Engine v3.4`）：实盘保留 **`V2.4 盘前主力`**、**`LowStreak-20D`** 与 **`TianjinTRNG`** 三套零阻塞信号引擎 + **八档本金阶梯** + 可切换的 **本地 60s-TWAP 实时结算预判与官方 Chainlink 自动纠偏**，并新增**不停机「暂停调整」机制**（不断开 OKX 实盘会话即可热调算法、预判、第 1–8 档位与全部设置并原子保存恢复）；首页研究看板保留实时行情图、135 天历史回放、风控统计与 Gemini Decision 2 复核。实盘引擎默认以模拟/影子模式（Paper）、`v24` 引擎、`local_guarded (4.0bp)` 与八档等额（`$10 × 8`）待命，切换实盘必须单独完成 OKX 会话授权与显式确认。

## Live Engine v3.4 实盘架构（三引擎 + 暂停调整 + 本地 60s-TWAP 防漏单）

实盘仅运行于本地或 Linux VPS 进程内（`/live` 控制台通过接口与服务端引擎交互，不再在浏览器端执行下单循环），围绕四平面彻底解耦：

1. **信号平面（`SignalHub` + `AdvancePredictor` + `TrngEntropyPrewarmer`）**：
   - Coinbase `BTC-USD`（主）→ Kraken `BTC/USD`（备 1）→ Bitstamp `BTC/USD`（备 2）→ 动态基差校准 Binance `BTCUSDT@kline_1s` 四源自动热切，配 1s 僵尸连接看门狗、相对收益偏离熔断、960s 1s 内存留存与启动 420s 回补。
   - 本轮结束前 60 秒起逐秒更新下轮预测并直推 `/live` 首屏，同时支持 `<0.05ms` 本地 60s-TWAP 结算预判。
2. **预热平面（`SlotPrewarmer` + `BookCache`）**：
   - 在开局前 25–180 秒异步预拉官方 Gamma 市场元数据（Chainlink 60s-TWAP 规则、代币、步长、最小份数、费率）、订阅 CLOB Market WS 维护纯内存增量 L2 盘口、后台定时刷新账户余额/授权/地区/NTP 时钟偏移与 HTTP Keep-Alive 长连接池。
3. **极速热路径（`ExecutionEngine` + `LiveFastClob` + `RiskGuard`）**：
   - 触发至 `POST /order` 发线 **0 次额外阻塞 REST**（传输层内存拦截 `@polymarket/client` 隐藏的代币查询），全三引擎均在 `~1ms` 内完成纯内存风控、L2 扫盘、WAL 幂等锁与本地 EIP-712 签名。
4. **冷路径对账与纠偏（`Reconciler` + `LiveStore`）**：
   - 后台异步对账挂单/超时订单（超时先查单绝不盲重发）、自 `slotEndT + 5s` 起轮询官方 Polymarket Gamma Chainlink 结算结果计算权威盈亏，并自动审计/纠偏任何与本地预判不一致的轮次（`provisional_mismatch`）。

### 三套实盘信号引擎

- **`v24`（V2.4 盘前主力，默认）**：1s 运行 60s-TWAP 物理方差模型 + Guarded EV-Gate，支持三套盘前预设：
  * `fast-hybrid`（默认）：`t = −2s` 评估，卖一 ≤ 70¢ 极速 FOK/FAK，70–76¢ 且连错 `< 2` 原生 `postOnly` −2¢ + 2bp 反向即时 `SpotCancel`（开盘后 20s 主动撤余单）；
  * `early20s`：提前 1–20 秒每秒内存扫描，早鸟段启用时间衰减高门槛与 −5pp 未锁 TWAP 折价，撤单后本轮静默防重；
  * `fast-fak`：提前 1–3 秒直接 FAK/FOK 扫盘优先成交。
- **`lowstreak-20d`（LowStreak-20D · HybridGuard K=2）**：支持 `hybrid-quality`（默认，全年盲测 27.0 次/天 · maxR=4）、`hybrid-floor20`（全年每日硬保底 ≥ 20 次 · maxR=4）与 `hybrid-balanced`。常规与 1 错（~92%）走盘前；2 连错起加短冷静期后自动切入 `+60s` 首分钟确认护盾（由内存 1s 行情本地聚合成 1m Bar，0 REST，护盾最高买价默认 `90¢` 可配）。
- **`tianjin-trng`（TianjinTRNG 天津天气多因子真随机）**：后台异步预热今日天津天气预报最高温度（Open-Meteo 主 / wttr.in 备，免费免 Key）、`drand` 随机信标与 Bitcoin 最新块哈希；本轮结束前 60s 融合精确到分钟的北京时间、内存现货微噪与 256 位 OS CSPRNG 经 HKDF-SHA512 锁轮持久化输出（最高买价默认 `55¢` 可配，支持 `GET /api/live/trng/preview` 只读验真预览）。

### 八档本金阶梯与硬风控

- 支持用户自定义第 1–8 档美元本金（默认等额 `$10 × 8`，不预设亏损加码；每档 `$1–$50,000`，最多两位小数，严格不得超过单日支出上限与最大未结算敞口上限）。
- **连续轮次本地 60s-TWAP 预判与官方纠偏（双轨不混账）**：
  * `local_guarded`（默认，基础阈值 `4.0bp` 可调 `0.5–50.0bp`）：热路径内存用 `SignalHub` 1s K 线计算鞅补全 60s-TWAP 与动态剩余秒波动缓冲（`基础阈值 + 2.5×remStd`）；明朗轮立即推进八档与 `V2.4`/`LowStreak-20D` 连错计数放行下轮（8,398 场盲测 4.0bp 误判 0 次，即时放行 ~74%），仅贴线平盘轮保守等官方。
  * `local_always`：只要本地 60s-TWAP 鲜活有效即刻放行（彻底 0 漏单，盲测 `t=-2s` 准确 98.77%）。
  * `official_only`：严格等待官方 Chainlink 结算确认后再下下一轮。
  * 官方 `winner` 与已实现 PnL 永远仅以 Chainlink 为准；未确认成交的 Live 订单绝不提前预判；官方回写若发现偏差自动记录 `provisional_mismatch` 并对齐后续档位（含第 8 档官方确认锁定与预判暂锁自动解锁）。连下相邻两轮需保证「最大未结算敞口上限」覆盖相邻两档本金之和。
- **八档结算推进、手动切档与锁定**：命中回第 1 档，未命中进下一档，拒单/零成交档位不变，部分成交按官方结果结算；第 8 档再错默认**锁定并自动暂停**（可选开启 `cycleAfterEight` 循环回第 1 档）。暂停调整或待命时支持自由切换当前生效档位至第 1–8 档（`POST /api/live/ladder/step` 或原子 `apply_and_resume`，旧未结算单仍独立完成官方对账且不会冲刷手动指定档位；也可通过 `POST /api/live/ladder/reset` 审计重置回第 1 档）。
- **不停机暂停调整（`apply_and_resume`）**：运行中点击「暂停并调整」仅暂停新单并撤销活动挂单，OKX 会话、WS 行情与冷路径对账继续在线；暂停态可热调算法、预判模式/阈值、当前档位、八档本金及全部风控/高级参数，点击「保存并恢复运行」先全量校验再原子生效，立即刷新本地风控/连错/档位缓存（0 滞后）并无缝续跑，校验失败时保持暂停且原配置零污染。
- Paper 与 Live 账本、档位与统计严格隔离；高档位超过盘前浅深度上限（默认 `$150`）时跳过本轮（可在设置中按需调高上限）。
- 另含单日亏损硬止损、连错熔断、NTP 时钟漂移门控（`|drift| < 100ms`）与一键紧急停机（Kill-Switch：停新单 + 撤全部挂单 + 对账）。
- 地区合规检查由服务端独立执行，实盘启动需通过 OKX Wallet 对已部署的 Polymarket Deposit Wallet 进行会话授权；香港投委会等监管提示预测市场可能受地区法规限制，使用前请自行核实法律资格。本站不部署钱包、不保管 OKX 私钥或助记词、不转账、不自动赎回。

## 首页研究看板

打开首页后自动同步 Coinbase BTC-USD 行情（主接口为 Coinbase Exchange，失败时切换 Coinbase Advanced Trade 公开分钟线）。研究看板支持在设置中切换自动、Coinbase、Kraken、Bitstamp 或 Gate.io 来源，仅用于研究参考，与 `/live` 实盘引擎独立运行。

- “实时监测”在每场最后 10 秒显示“下一场预参考”，开局时清除，不写入历史统计。
- “风险统计”中的“135 天回放”只看内置历史归档记录（保留原信号用于离线对比，不重算），“仅开局采集”不包含补录。界面时间为 UTC+8。

## 运行和验证

推荐 Node.js 24、pnpm 10.18.0（macOS 运行 `smoke` / `test:vps` 请加 `TMPDIR=/private/tmp`）：

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm build
pnpm smoke
pnpm package:vps
pnpm test:vps
```

默认本地预览地址为 `http://127.0.0.1:4173/`（`pnpm dev`），数据保存在 `.local/preview.sqlite`。

## Gemini Decision 2（研究复核）

站点所有者可在“设置 → Gemini Decision 2”或 `/?gemini=1` 连接自有 API Key（[Google AI Studio](https://aistudio.google.com/apikey)），仅用于研究看板的手动或自动开局复核，不参与 `/live` 自动实盘执行。详见面板说明。

## Windows 与 Mac 本机版

从 `/deploy` 下载便携包，包含独立本地服务，数据库与密钥保存在 `app/.pulse`。运行 `pnpm build` 和 `pnpm smoke` 可完整验证打包、认证、CSRF、八档推进、零阻塞热路径与停机流程。详见 [桌面指南](../selfhost/guide.md)。

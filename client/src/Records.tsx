import { useState } from "react";
import { Link } from "wouter";
import {
  ChevronLeft,
  ChevronRight,
  ArrowUpRight,
  BookOpen,
  Check,
  X,
  History as IconHistory,
  ExternalLink,
  CircleHelp,
  Clock3,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { market } from "./lib/market";
import { marketPair, quoteCurrency, venueLabel, type Venue } from "@shared/api";
import {
  labels,
  legacyLabels,
  legacyNames,
  v20Names,
  modeRules,
  names,
  levels,
  type Round,
  type Mode,
} from "@shared/pulse";
import {
  verdict,
  signal,
  type Track,
  type Filter,
  type Summary,
  type Basis,
} from "@shared/metrics";
import type { Scope } from "@shared/calculations";
import { type MainProps, Sequence } from "./Forecast";
import {
  Side,
  num,
  pct,
  day,
  range,
  clock,
  aiLabel,
  sourceLabel,
  type Modal,
  ModeSelect,
} from "./ui";

const outcomes = { hit: "命中", miss: "错误", wait: "观望", pending: "待结算" };
const filters = { all: "全部结果", signal: "仅提示", ...outcomes };
const sourceTip =
  "历史回放和补录均依据当时已经收盘的分钟线重建，不代表当时发出过提醒。";
function Table({
  rows,
  mode,
  track = "original",
  openModal,
  recent = false,
}: {
  rows: Round[];
  mode: Mode;
  track?: Track;
  openModal: (m: Modal) => void;
  recent?: boolean;
}) {
  return (
    <div className="tablebox">
      <table>
        <thead>
          <tr>
            <th>
              场次 <small>(UTC+8)</small>
            </th>
            <th>开局</th>
            <th>60 秒复核</th>
            <th className="hideSm">AI 复核</th>
            <th>官方结果</th>
            <th>判定</th>
            <th aria-label="详情" />
          </tr>
        </thead>
        <tbody>
          {rows.map(r => {
            const result = verdict(r, mode, track);
            return (
              <tr key={r.t} onClick={() => openModal(r)}>
                <td>
                  <button
                    className="tabdate mono"
                    aria-label={`打开 ${day(r.t)} ${range(r.t)} 详情`}
                  >
                    <span className="date">
                      {day(r.t).slice(5).replace("-", "/")}
                    </span>
                    <b>
                      {clock(r.t)}
                      <span className="hideSm"> – {clock(r.t + 300)}</span>
                    </b>
                  </button>
                  {!recent && (
                    <small className="source">{sourceLabel[r.source]}</small>
                  )}
                </td>
                <td>
                  <Side value={signal(r, mode, track)} />
                </td>
                <td>
                  <Side value={r.review?.side} />
                </td>
                <td className="hideSm">
                  <span className={r.ai?.status === "support" ? "up" : "muted"}>
                    {r.ai ? aiLabel[r.ai.status] : "—"}
                  </span>
                </td>
                <td>
                  {r.official ? (
                    <Side value={r.official.side} />
                  ) : (
                    <span className="quiet">待结算</span>
                  )}
                </td>
                <td>
                  {result === "wait" ? (
                    <span className="muted">—</span>
                  ) : (
                    <span className={"verdict " + result}>
                      {result === "hit" ? (
                        <Check />
                      ) : result === "miss" ? (
                        <X />
                      ) : (
                        <Clock3 />
                      )}
                      {outcomes[result]}
                    </span>
                  )}
                </td>
                <td className="more">
                  <ChevronRight />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {!rows.length && <div className="empty">暂无符合条件的记录</div>}
    </div>
  );
}
export function Recent({
  mode,
  board: b,
  openModal,
}: Pick<MainProps, "mode" | "board" | "openModal">) {
  const [all, set] = useState(false);
  return (
    <section className="surface recent">
      <div className="sectionHead">
        <h2>
          <IconHistory />
          近期预测
        </h2>
        <div className="switchline">
          <button className={!all ? "chosen" : ""} onClick={() => set(false)}>
            近 10 次提示
          </button>
          <button className={all ? "chosen" : ""} onClick={() => set(true)}>
            近 10 场
          </button>
        </div>
        <Link href="/history" className="moreLink">
          全部记录 <ChevronRight />
        </Link>
      </div>
      {b ? (
        <Table
          rows={all ? b.all : b.records}
          mode={mode}
          openModal={openModal}
          recent
        />
      ) : (
        <div className="empty">正在读取已保存的预测…</div>
      )}
      <div className="tableFoot">
        含历史回放与补录，点击任一场查看来源及官方结算。
      </div>
    </section>
  );
}
export function HistoryView({ mode, setMode, openModal, now }: MainProps) {
  const [page, go] = useState(0);
  const [filter, filterBy] = useState<Filter>("signal");
  const [date, setDate] = useState("");
  const [track, trackBy] = useState<Track>("original");
  const q = market.history.useQuery(
    { mode, track, filter, day: date, page },
    { refetchInterval: 20000, retry: 1 }
  );
  const total = q.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / 20));
  return (
    <div className="secondary">
      <div className="pagehead">
        <h1>预测记录</h1>
        <ModeSelect
          mode={mode}
          setMode={m => {
            go(0);
            setMode(m);
          }}
        />
      </div>
      <section className="surface historypage">
        <div className="filters">
          <div className="switchline">
            <button
              className={track === "original" ? "chosen" : ""}
              onClick={() => {
                trackBy("original");
                go(0);
              }}
            >
              原始信号
            </button>
            <button
              className={track === "ai" ? "chosen" : ""}
              onClick={() => {
                trackBy("ai");
                go(0);
              }}
            >
              AI 筛选
            </button>
          </div>
          <select
            value={filter}
            aria-label="结果筛选"
            onChange={e => {
              filterBy(e.target.value as Filter);
              go(0);
            }}
          >
            {Object.entries(filters).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
          <input
            aria-label="场次日期"
            type="date"
            value={date}
            max={day(now)}
            onChange={e => {
              setDate(e.target.value);
              go(0);
            }}
          />
          <button
            className="reset"
            onClick={() => {
              setDate("");
              filterBy("all");
              trackBy("original");
              go(0);
            }}
          >
            重置筛选
          </button>
        </div>
        {q.data ? (
          <Table
            rows={q.data.items}
            mode={mode}
            track={track}
            openModal={openModal}
          />
        ) : (
          <div className="empty">
            {q.isError ? (
              <button onClick={() => q.refetch()}>读取失败，点击重试</button>
            ) : (
              "正在读取记录…"
            )}
          </div>
        )}
        <div className="pagebar">
          <span>共 {total.toLocaleString("en-US")} 场</span>
          <button
            className="icon"
            aria-label="上一页"
            disabled={!page}
            onClick={() => go(page - 1)}
          >
            <ChevronLeft />
          </button>
          <span className="mono">
            {page + 1} / {pages}
          </span>
          <button
            className="icon"
            aria-label="下一页"
            disabled={page + 1 >= pages}
            onClick={() => go(page + 1)}
          >
            <ChevronRight />
          </button>
        </div>
      </section>
      <div className="fineprint">
        {sourceTip} 判定以 Polymarket 已确认的终局为准。
        {track === "ai"
          ? " AI 筛选仅收录发起过复核的场次，未通过的信号按观望处理。"
          : ""}
      </div>
    </div>
  );
}
const scopes: Record<Scope, string> = {
  day: "近 24 小时",
  week: "近 7 天",
  month: "近 30 天",
  live: "仅开局采集",
  archive: "135 天回放",
  all: "全部记录",
};
function StatsColumn({
  s,
  ai,
  openModal,
}: {
  s: Summary;
  ai?: boolean;
  openModal: (m: Modal) => void;
}) {
  return (
    <section className="surface column">
      <h2>
        {ai ? <Sparkles className="purple" /> : <ShieldCheck />}
        {ai ? "AI 筛选" : "原始信号"}
      </h2>
      <div className="hits">
        <b className="mono">{pct(s.hit, s.n)}</b>
        <span>命中率</span>
      </div>
      <p>
        已结算 {s.n.toLocaleString("en-US")} 次 · 命中 {s.hit} 次 · 错误{" "}
        {s.miss} 次 · 待定 {s.pending} 次
      </p>
      {s.n > 0 ? (
        <>
          <div className="seqtitle">
            近 {s.sequence.length} 次结果{" "}
            <span>
              <i />
              命中
              <i />
              错误
            </span>
          </div>
          <Sequence s={s} />
        </>
      ) : (
        <div className="quietbox">
          {ai ? "暂无已结算的 AI 共识提示。" : "暂无已结算提示。"}
          {ai && (
            <button onClick={() => openModal("ai")}>
              查看 AI 接口 <ArrowUpRight />
            </button>
          )}
        </div>
      )}
      {[
        ["窗口当前连错", `${s.run} 次`],
        ["窗口最大连错", `${s.maximum} 次`],
        ["三连错及以上", `${s.triples} 段`],
        [
          "每千次提示 ≥3 连错",
          s.n ? `${num((1000 * s.triples) / s.n)} 段` : "—",
        ],
        [
          "二错后第三错",
          `${pct(s.afterTwo, s.eligible)} (${s.afterTwo}/${s.eligible})`,
        ],
      ].map(([k, v]) => (
        <div key={k} className="statline">
          <span>{k}</span>
          <b className="mono">{s.n ? v : "—"}</b>
        </div>
      ))}
    </section>
  );
}
export function StatsView({ mode, setMode, openModal }: MainProps) {
  const [scope, setScope] = useState<Scope>("week");
  const [basis, setBasis] = useState<Basis>("official");
  const q = market.stats.useQuery(
    { mode, scope, basis },
    { refetchInterval: 30000, retry: 1 }
  );
  const s = q.data;
  return (
    <div className="secondary">
      <div className="pagehead">
        <h1>风险统计</h1>
        <ModeSelect mode={mode} setMode={setMode} />
      </div>
      <div className="statfilters">
        <div className="switchline">
          {Object.entries(scopes).map(([k, v]) => (
            <button
              key={k}
              className={scope === k ? "chosen" : ""}
              onClick={() => setScope(k as Scope)}
            >
              {v}
            </button>
          ))}
        </div>
        <select
          aria-label="结算口径"
          value={basis}
          onChange={e => setBasis(e.target.value as Basis)}
        >
          <option value="official">官方终局</option>
          <option value="proxy">行情代理</option>
        </select>
      </div>
      {s ? (
        <>
          <div className="twocol">
            <StatsColumn s={s.original} openModal={openModal} />
            <StatsColumn s={s.ai} ai openModal={openModal} />
          </div>
          <p className="fineprint">
            {s.from && s.to
              ? `${day(s.from)} ${clock(s.from)} 至 ${day(s.to)} ${clock(s.to)} 开局 · `
              : ""}
            {s.count} 场，含 {s.archived} 场历史回放和 {s.backfill} 场补录。
            {s.archived > 0 ? "历史回放保留旧版信号，未用 2.4.0 重算。" : ""}
            {basis === "official"
              ? "仅统计官方已结算且有提示的场次。"
              : "代理按开局前及结束前一分钟 OHLC4 比较，不等于官方结算。"}
          </p>
        </>
      ) : (
        <div className="empty">
          {q.isError ? (
            <button onClick={() => q.refetch()}>读取失败，点击重试</button>
          ) : (
            "统计中…"
          )}
        </div>
      )}
      <section className="notes surface">
        <h2>
          <BookOpen />
          如何理解连错
        </h2>
        <p>
          统计只看当前窗口内已结算的开局提示。观望、待定不重置连错；连续错 3、4
          或 5 次都只算一段，直到下一个命中为止。首页的当前连错按全部记录计算。
        </p>
        <p>
          二错后第三错的分母，是连续错两次后又有下一笔已结算提示的次数。AI
          只统计通过并保留的方向，不能与未经过筛选的提示混算。样本少时请同时看笔数。
        </p>
        <button className="moreLink" onClick={() => openModal("about")}>
          了解动态门槛 <CircleHelp />
        </button>
      </section>
    </div>
  );
}
export function Detail({
  r,
  mode,
  venue,
}: {
  r: Round;
  mode: Mode;
  venue?: Venue;
}) {
  const p = r.picks[mode];
  const v = venue ? null : verdict(r, mode);
  return (
    <div className="details">
      <div className="datum">
        {day(r.t)} · {range(r.t)}{" "}
        {venue ? (
          <span className="tag referenceTag">{venueLabel[venue]} 参考</span>
        ) : (
          <span className="tag">{sourceLabel[r.source]}</span>
        )}
      </div>
      <div className="detailgrid">
        <div>
          {r.version ? labels[mode] : `旧版 · ${legacyLabels[mode]}`}
          <Side value={p.side} />
        </div>
        <div>
          60 秒复核
          <Side value={r.review?.side} />
        </div>
        {v === null ? (
          <div>
            采集方式
            <b>{sourceLabel[r.source]}</b>
          </div>
        ) : (
          <div>
            官方判定
            <b className={v === "hit" ? "up" : v === "miss" ? "down" : ""}>
              {outcomes[v]}
            </b>
          </div>
        )}
      </div>
      <div className="statline">
        <span>Gemini Decision 2</span>
        <b>{r.ai ? aiLabel[r.ai.status] : "未复核"}</b>
      </div>
      {r.ai && (
        <div className="statline">
          <span>分类置信度 / 耗时</span>
          <b>
            {r.ai.confidence == null ? "—" : pct(r.ai.confidence, 1)} /{" "}
            {r.ai.latency} ms
          </b>
        </div>
      )}
      <div className="statline">
        <span>{venue ? venueLabel[venue] : "Coinbase"} 开盘（{quoteCurrency(venue)}）</span>
        <b className="mono">{num(r.open)}</b>
      </div>
      {venue ? (
        <>
          <div className="statline">
            <span>开局前一分钟均价（OHLC4）</span>
            <b className="mono">{num(r.anchor)}</b>
          </div>
          <p>
            本场仅用 {venueLabel[venue]} 的 {marketPair(venue)} 行情计算，不计入预测记录和风险统计。
          </p>
        </>
      ) : (
        <>
          <div className="statline">
            <span>代理起止价</span>
            <b className="mono">
              {num(r.anchor)} → {num(r.end)}
            </b>
          </div>
          <div className="statline">
            <span>行情代理结果</span>
            <Side value={r.proxy} />
          </div>
          <div className="statline">
            <span>官方起止价</span>
            <b className="mono">
              {num(r.official?.start)} → {num(r.official?.end)}
            </b>
          </div>
          <div className="statline">
            <span>Polymarket 官方</span>
            {r.official ? (
              <Side value={r.official.side} />
            ) : (
              <span>待结算或未核实</span>
            )}
          </div>
          <a
            className="officialLink"
            href={`https://polymarket.com/event/btc-updown-5m-${r.t}`}
            target="_blank"
            rel="noreferrer"
          >
            查看该场官方记录 <ExternalLink size={15} />
          </a>
        </>
      )}
      <h3>开局依据</h3>
      {r.version ? (
        <p>
          Pulse5 v{r.version}（{r.version === "2.4.0" ? "V2.4_ExecGuard" : r.version === "2.3.0" ? "V2.3_PreOpenHybrid" : r.version === "2.2.0" ? "V2.2_BayesRouter" : r.version === "2.1.0" ? "V2.1_DualApex" : "V2_Apex"}）开局前连错 {p.prior} 次。
          {venue ? "按该来源的代理结果计数。" : "开局时优先用已到达的官方结果，缺失时用代理结果。"}
          |Z|
          = {num(Math.abs(r.z), 4)}
          {typeof r.zHyb === "number"
            ? `，混合波动 |Z_hyb| = ${num(Math.abs(r.zHyb), 4)}`
            : ""}
          {typeof r.zPhys === "number"
            ? `，物理校准 |Z_phys| = ${num(Math.abs(r.zPhys), 4)}`
            : ""}
          ，模型估计命中概率 {pct(r.prob ?? r.score, 1)}，本场要求 ≥ {pct(p.need, 1)}
          {p.veto ? `（拦截原因：${p.veto}）` : ""}。
          {r.review
            ? `首分钟复核的模型概率 ${r.review.prob != null ? pct(r.review.prob, 1) : "—"}（|Z| = ${num(Math.abs(r.review.z), 4)}，要求 ≥ 72.0%）。`
            : ""}
        </p>
      ) : (
        <p>
          旧版开局前代理连错 {p.prior} 次。|Z| = {num(Math.abs(r.z), 4)}，
          {legacyLabels.base}要求 ≥ 0.230。
          {mode !== "base"
            ? `多因子分 ${num(r.score, 4)}，本场要求 ≥ ${num(p.need, 4)}。`
            : ""}
          分数不代表胜率。
          {r.review
            ? `独立复核 |Z| = ${num(Math.abs(r.review.z), 4)}，要求 ≥ 0.550。`
            : ""}
        </p>
      )}
      <details>
        <summary>查看全部 {r.features.length} 项开局特征</summary>
        <div className="factorgrid">
          {r.features.map((f, i) => (
            <div key={i}>
              {(r.features.length === names.length ? names : r.features.length === v20Names.length ? v20Names : legacyNames)[i] ??
                `特征 ${i + 1}`}
              <b className="mono">{num(f, 4)}</b>
            </div>
          ))}
        </div>
      </details>
      {r.source !== "live" && <p>{sourceTip}</p>}
    </div>
  );
}
export function About({ mode }: { mode: Mode }) {
  return (
    <div className="details">
      <p>
        每整 5 分钟重新判断。正式开局只读取当前来源此前 61 根已收盘的
        分钟线，不用本场价格预测开局。首分钟收盘后，新版复核会参考收盘价及其在当分钟高低价区间的位置。采集与网络会有延迟。
      </p>
      <h3>下一场预参考</h3>
      <p>
        倒计时最后 10 秒，按当前来源和模式，用 60
        根已收盘分钟线、最后一根未收盘分钟线和最新成交临时估算。收盘价、成交量或来源变化都可能改变方向。预参考不计入历史和统计，不发通知，也不触发
        AI 复核。
      </p>
      <h3>备用行情如何使用？</h3>
      <p>
        默认使用 Coinbase。Coinbase、Kraken 和 Bitstamp 使用 BTC/USD，Gate.io
        使用 BTC/USDT。图表、最新成交、开局及首分钟复核都使用同一交易所的行情，价格不做换算，代理连错按交易所分别计算。
      </p>
      <p>
        可手动或自动让 Gemini 复核当前来源的开局，所有来源每场合计一次。备用结果不计入预测记录和风险统计，也不触发通知。
      </p>
      <h3>V2.4 常规开局五级门槛 · 模型概率 / |Z|</h3>
      <div className="levelrow">
        <span>连错</span>
        <span>{labels.base}</span>
        <span>{labels.normal}</span>
        <span>{labels.strict}</span>
      </div>
      {[0, 1, 2, 3, 4].map((i) => (
        <div className="levelrow" key={i}>
          <b>{i === 4 ? "≥ 4" : i} 次</b>
          <b className={mode === "base" ? "up" : ""}>
            {pct(levels.base[i], 1)} / {num(modeRules.base.zLevels[i], 2)}
          </b>
          <b className={mode === "normal" ? "up" : ""}>
            {pct(levels.normal[i], 1)} / {num(modeRules.normal.zLevels[i], 2)}
          </b>
          <b className={mode === "strict" ? "up" : ""}>
            {pct(levels.strict[i], 1)} / {num(modeRules.strict.zLevels[i], 2)}
          </b>
        </div>
      ))}
      <p>
        常规开局沿用 V2.2，结合两个模型估计概率，实际命中率会有差异。与上次失误同向时，
        {labels.base}的门槛再提高 0.8 个百分点，{labels.normal}和{labels.strict}再提高 1 个百分点。
        三种模式连错两次及以上都会跳过紧接的一场。方向冲突、|Z| 超过 1.20、反向影线过长或近 15 分钟方向反复变动时观望。
      </p>
      <p>
        实盘默认用 Bayes45 结合现货和盘口。盘口隐含概率低于 54% 或模型概率高出盘口超过
        12 个百分点时跳过。FOK 每份扣费后净期望门槛为 −0.5¢，允许小幅负期望。
        VPS 可选混合路由，优先尝试 FOK。若改用被动挂单，默认报价至少低于卖一 2¢，约 45 秒后请求撤销余单。连错两次及以上时停用这一回退方式。
      </p>
      <p>
        VPS 固定本金任务可手动启用实验性盘前策略（V2.4_ExecGuard）：Route-3b 在开盘前 2 秒尝试 FOK 或被动挂单，Route-1a 在开盘前 3 秒仅尝试 FOK，early20s 支持提前 1–20 秒每秒早鸟扫描（带时间衰减高门槛、−5pp TWAP 未锁折价与撤单静默防重）。盘前默认启用执行态防连错（2 小时空闲衰减，可切现货或双锁口径），未预留时默认回落高纯度 V2.2-T1 纯 FOK（≥ 0¢，不走开盘后被动挂单）。这里的常规开局信号与盘前实盘方向可能不同。
      </p>
      <p>
        信号筛选不会改写已确认的八档计划。失误后，下一档的金额或份数可能增加。
      </p>
      <h3>代理与官方结果为什么不同？</h3>
      <p>
        官方结果以 Polymarket 合约结算为准。代理结果比较场次起止前一分钟各自的开高低收均价。
        Coinbase 在开局时优先使用上一场已到达的官方结果，否则使用代理结果。
        Gate.io、Kraken 和 Bitstamp 使用各自的代理结果。迟到的官方结果不会改写已冻结的开局。
      </p>
      <p>
        错两次的警戒不是停止计数，不能排除更长连错。历史结果仅供研究。实盘须单独授权，预测不保证收益。
      </p>
    </div>
  );
}

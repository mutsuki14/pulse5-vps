import {
  assumesFill,
  badSizing,
  confirmsShareSteps,
  principalFor,
  sameEvGate,
  validEvGate,
  validMakerDeadline,
  type EvGate,
  type OrderRow,
} from "../shared/live-order";
import { isVenue } from "../shared/api";
import {
  openingEnd,
  validLateEntry,
  type LateEntry,
} from "../shared/entry-window";
import { modes, slot } from "../shared/pulse";
import type { D1 } from "./db";
import {
  accountDigest,
  rowId,
  sequenceFor,
  sequenceGuard,
  updateSequence,
} from "./live-sequence";

const terminal = new Set([
  "matched",
  "submitted",
  "rejected",
  "unknown",
  "aborted",
]);
const day = 86400;
const offset = 8 * 3600;
const respond = (data: unknown, status = 200) =>
  Response.json(data, {
    status,
    headers: {
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
const fail = (error: string, status = 400) => respond({ error }, status);
const positive = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;

// Parse the exact tick and share units before comparing against integer cents.
// This avoids rounding a cent up at boundaries such as 0.07 × 10 × 100.
function units(value: unknown, scale: number) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const n = Math.round(value * scale);
  return positive(n) && n / scale === value ? BigInt(n) : null;
}

// The caller authenticates the site owner and checks the request origin.
// This table records attempts, including interrupted ones, not settled P&L.
// Unknown, failed and aborted attempts never restore a slot or its budget.
export async function liveLedger(
  db: D1,
  owner: string,
  input: unknown,
  now: number,
  approved?: {
    limit: number;
    late?: LateEntry;
    gtd?: true;
    hybrid?: true;
    stakes?: number[];
    shareSteps?: number[];
    daily?: number;
    evGate?: EvGate;
  },
): Promise<Response> {
  if (typeof owner !== "string" || !owner.trim())
    return fail("仅站点所有者可操作", 403);
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    !positive(now)
  )
    return fail("无效的请求");
  const request = input as Record<string, unknown>;
  const start = Math.floor((now + offset) / day) * day - offset;

  try {
    const { account } = request;
    if (request.op === "list") {
      if (account !== undefined && !accountDigest(account))
        return fail("自动交易账户标识无效");
      const sequence =
        account === undefined
          ? undefined
          : await sequenceFor(db, owner, account, now);
      // Read totals and the latest rows from one snapshot. The daily total
      // covers all attempts, not just the visible rows.
      const withGtd = db.configureGtd?.(false);
      const withDeadline = withGtd && db.configureHybrid?.(false);
      const select = `SELECT id,t,side,price,shares,cost,status,order_id AS orderId,venue,mode,step,COALESCE(winner,assumed_winner) AS winner,
          ${withGtd ? "g.phase,g.filled,g.paid," : ""}
          ${withDeadline ? "g.cancel_at AS cancelAt," : ""}
          (SELECT COALESCE(SUM(cost),0) FROM pulse_live_orders
            WHERE owner=? AND t>=? AND t<?) AS today
        FROM pulse_live_orders ${withGtd ? "LEFT JOIN pulse_gtd g ON g.claim_id=id" : ""}
        WHERE owner=?`;
      const { results } = await db
        .prepare(select + " ORDER BY t DESC LIMIT 30")
        .bind(owner, start, start + day, owner)
        .all<
          {
            today: number;
            step: number | null;
            winner: number | null;
            phase?: NonNullable<OrderRow["resting"]>["state"];
            filled?: number;
            paid?: number;
            cancelAt?: number | null;
          } & Omit<OrderRow, "step" | "winner">
        >();
      // A previous wallet's orders can fill the entire visible history.
      // Look up only this account's latest unresolved claim, never an ID
      // supplied by the browser. Keep the default display limit unchanged.
      if (
        request.includeReview === true &&
        typeof account === "string" &&
        sequence?.canReconcile &&
        !results.some((r) => r.id === sequence.revision)
      ) {
        const latest = await db
          .prepare(select + " AND account=? AND id=?")
          .bind(owner, start, start + day, owner, account, sequence.revision)
          .first<(typeof results)[number]>();
        if (latest) results.push(latest);
      }
      return respond({
        rows: results.map(
          ({ today, step, winner, phase, filled, paid, cancelAt, ...row }) =>
            step === null
              ? row
              : {
                  ...row,
                  step,
                  winner,
                  ...(phase
                    ? {
                        resting: {
                          t: row.t,
                          price: row.price,
                          shares: row.shares,
                          until: cancelAt ?? row.t + 180,
                          state: ["aborted", "rejected", "matched"].includes(
                            row.status,
                          )
                            ? "closed"
                            : now >= (cancelAt ?? row.t + 180) &&
                                phase !== "canceling"
                              ? "review"
                              : phase,
                          filled,
                          paid,
                        },
                      }
                    : {}),
                  ...((!phase || now >= row.t + 300) &&
                  assumesFill(row.status, row.t, now)
                    ? { assumed: true }
                    : {}),
                },
        ),
        today: results[0]?.today ?? 0,
        sequence,
      });
    }

    if (request.op === "reset" || request.op === "reconcile") {
      const { id, matched } = request;
      if (
        !accountDigest(account) ||
        !rowId(id) ||
        (request.op === "reconcile" && typeof matched !== "boolean")
      )
        return fail("请核对账户和自动交易记录");
      const updated = await updateSequence(
        db,
        owner,
        account,
        id,
        now,
        request.op === "reset" ? "reset" : matched ? "matched" : "aborted",
      );
      return updated
        ? respond({ ok: true })
        : fail("记录已变化或当前操作不可用，请刷新核对", 409);
    }

    if (request.op === "finish") {
      const { id, status, orderId } = request;
      if (
        typeof id !== "string" ||
        !/^[0-9a-f-]{36}$/.test(id) ||
        typeof status !== "string" ||
        !terminal.has(status) ||
        (orderId !== undefined &&
          (typeof orderId !== "string" ||
            !/^[0-9a-zA-Z_-]{1,128}$/.test(orderId)))
      ) {
        return fail("订单回执无效");
      }
      const saved = await db
        .prepare(
          `UPDATE pulse_live_orders SET status=?, order_id=?, finished=?
         WHERE id=? AND owner=? AND status='reserved' AND (account IS NULL OR t+300>?)`,
        )
        .bind(status, orderId ?? null, now, id, owner, now)
        .run();
      return saved.meta.changes === 1
        ? respond({ ok: true })
        : fail("该记录不存在或已确认", 409);
    }

    if (request.op !== "reserve") return fail("无效的操作");
    const { t, side, cost, daily, venue, mode, price, shares, conditionId } =
      request;
    // Only the background controller supplies the trusted plan separately.
    // A posted order cannot widen its own entry window or weaken the EV gate.
    if (request.evGate !== undefined && !validEvGate(request.evGate))
      return fail("EV-Gate 净期望门槛设置无效");
    if (approved?.evGate !== undefined || request.evGate !== undefined) {
      if (
        !approved?.evGate ||
        !validEvGate(request.evGate) ||
        !sameEvGate(request.evGate, approved.evGate)
      )
        return fail("EV-Gate 设置与已确认任务不符", 409);
    }
    const approvedLate = approved?.late;
    if (approvedLate !== undefined || request.late !== undefined) {
      const limit = request.limit;
      if (
        request.automated !== true ||
        request.requireAI !== false ||
        typeof limit !== "number" ||
        limit !== approved?.limit ||
        !validLateEntry(approvedLate, limit) ||
        !validLateEntry(request.late, limit) ||
        request.late.until !== approvedLate.until ||
        request.late.min !== approvedLate.min ||
        typeof price !== "number" ||
        price > limit / 10000 ||
        (positive(t) &&
          now - t >= openingEnd &&
          price < approvedLate.min / 10000)
      )
        return fail("延长下单设置与已确认任务不符", 409);
    }
    if (
      !positive(t) ||
      t !== slot(now) ||
      now - t < 2 ||
      now - t >= (approvedLate?.until ?? openingEnd)
    )
      return fail("当前不在本场允许的提交时段", 409);
    if (
      (side !== 1 && side !== -1) ||
      (venue !== "coinbase" && !isVenue(venue)) ||
      typeof mode !== "string" ||
      !modes.some((m) => m === mode) ||
      typeof conditionId !== "string" ||
      !/^0x[0-9a-fA-F]{64}$/.test(conditionId)
    ) {
      return fail("场次、方向、来源或模式无效");
    }
    const priceUnits = units(price, 10000),
      shareUnits = units(shares, 1000000);
    if (
      typeof price !== "number" ||
      price >= 1 ||
      typeof shares !== "number" ||
      !priceUnits ||
      !shareUnits ||
      !positive(cost) ||
      !positive(daily) ||
      BigInt(cost) * 100000000n < priceUnits * shareUnits
    ) {
      return fail("请核对价格、份额和预算金额");
    }
    if (cost > daily) return fail("单笔金额超过每日预算", 409);

    const { automated, step, revision, stakes, cycleAfterEight } = request;
    const { gtd, hybrid, shareSteps, gtdUntil } = request;
    let cancelAt: number | undefined;
    const fixed =
      shareSteps !== undefined || approved?.shareSteps !== undefined;
    if (hybrid !== undefined || approved?.hybrid !== undefined) {
      if (
        hybrid !== true ||
        approved?.hybrid !== true ||
        approved.gtd !== undefined ||
        approved.late !== undefined ||
        fixed ||
        request.automated !== true ||
        request.requireAI !== false ||
        request.limit !== approved.limit ||
        daily !== approved.daily ||
        !approved.stakes ||
        badSizing({ ...approved, stakes: approved.stakes }, daily) ||
        !Array.isArray(stakes) ||
        stakes.length !== approved.stakes.length ||
        !approved.stakes.every((n, i) => stakes[i] === n) ||
        !positive(step) ||
        step > 8 ||
        request.amount !== approved.stakes[step - 1] / 100 ||
        cost <= approved.stakes[step - 1] ||
        price > approved.limit / 10000
      )
        return fail("混合路由设置与确认的后台任务不符", 409);
    }
    if (hybrid === true && gtd === true) {
      if (
        !db.configureHybrid?.(false) ||
        !validMakerDeadline(gtdUntil, t, now, approved?.evGate)
      )
        return fail("混合路由挂单的撤单时间或存储无效", 409);
      cancelAt = gtdUntil;
    } else if (gtdUntil !== undefined) {
      return fail("仅混合路由的被动挂单可指定撤单时间", 409);
    }
    if (gtd !== undefined || approved?.gtd !== undefined || fixed) {
      const hybridGtd =
        hybrid === true && approved?.hybrid === true && gtd === true;
      if (
        gtd !== true ||
        (approved?.gtd !== true && !hybridGtd) ||
        !db.configureGtd?.(false) ||
        request.automated !== true ||
        request.requireAI !== false ||
        approved?.late !== undefined ||
        request.limit !== approved?.limit ||
        price > approved.limit / 10000 ||
        typeof request.assetId !== "string" ||
        !/^[1-9]\d{0,77}$/.test(request.assetId) ||
        BigInt(request.assetId) >= 1n << 256n ||
        !positive(step) ||
        step > 8 ||
        !approved.stakes
      )
        return fail("限价挂单与确认的后台任务不符", 409);
      const sizing = { ...approved, stakes: approved.stakes };
      if (fixed) {
        // Bind the entire ladder to the separately authorized run. Never
        // infer a share target from the rounded USD reservation.
        if (
          !approved.shareSteps ||
          badSizing(sizing, daily) ||
          daily !== approved.daily ||
          !Array.isArray(stakes) ||
          stakes.length !== 0 ||
          !confirmsShareSteps(approved.shareSteps, shareSteps) ||
          shares !== approved.shareSteps[step - 1] / 100 ||
          priceUnits * shareUnits < 10_000_000_000n ||
          request.amount !==
            (approved.shareSteps[step - 1] * Number(priceUnits)) / 1_000_000
        )
          return fail("固定份额与确认的后台任务不符", 409);
      }
      const principal = principalFor(sizing, step);
      if (
        !positive(principal) ||
        principal >= cost ||
        (!fixed &&
          shares !== Math.floor((principal * 10000) / Number(priceUnits)) / 100)
      )
        return fail("限价挂单与确认的后台任务不符", 409);
    }
    let auto: { account: string; step: number; revision: string } | undefined;
    if (automated === true) {
      if (
        !accountDigest(account) ||
        (cycleAfterEight !== undefined && cycleAfterEight !== true) ||
        !positive(step) ||
        step > 8 ||
        (revision !== "" && !rowId(revision))
      )
        return fail("请核对自动交易账户和档位");
      auto = { account, step, revision };
    } else if (
      (automated !== undefined && automated !== false) ||
      [account, step, revision, stakes, cycleAfterEight].some(
        (v) => v !== undefined,
      )
    ) {
      return fail("订单模式与自动交易设置不符");
    }

    // A single conditional INSERT serializes the daily budget test with the
    // unique owner/round claim. An earlier read must never grant permission.
    const id = crypto.randomUUID();
    const insert = db
      .prepare(
        `INSERT INTO pulse_live_orders
        (id,owner,t,side,price,shares,cost,daily,venue,mode,condition_id,status,claimed,account,step,cycle_after_eight)
       SELECT ?,?,?,?,?,?,?,?,?,?,?,'reserved',?,?,?,?
       WHERE (SELECT COALESCE(SUM(cost),0) FROM pulse_live_orders
                WHERE owner=? AND t>=? AND t<?) <= ?
       ${auto ? sequenceGuard : ""}
       ON CONFLICT(owner,t) DO NOTHING`,
      )
      .bind(
        id,
        owner,
        t,
        side,
        price,
        shares,
        cost,
        daily,
        venue,
        mode,
        conditionId,
        now,
        auto?.account ?? null,
        auto?.step ?? null,
        auto?.step === 8 && cycleAfterEight === true ? 1 : null,
        owner,
        start,
        start + day,
        daily - cost,
        ...(auto
          ? [
              auto.revision,
              t,
              auto.step,
              owner,
              auto.account,
              Number(auto.revision === "" && auto.step === 1),
            ]
          : []),
      );
    // A crash cannot leave a GTD reservation indistinguishable from FOK.
    const reserved = gtd
      ? (
          await db.batch([
            insert,
            db
              .prepare(
                cancelAt === undefined
                  ? "INSERT INTO pulse_gtd(claim_id,token) SELECT id,? FROM pulse_live_orders WHERE id=? AND owner=? AND t=?"
                  : "INSERT INTO pulse_gtd(claim_id,token,cancel_at) SELECT id,?,? FROM pulse_live_orders WHERE id=? AND owner=? AND t=?",
              )
              .bind(
                request.assetId as string,
                ...(cancelAt === undefined ? [] : [cancelAt]),
                id,
                owner,
                t,
              ),
          ])
        )[0]
      : await insert.run();
    if (reserved.meta.changes === 1) return respond({ ok: true, id });
    if (auto)
      return fail(
        "自动交易进度已变化、本场已提交或今日预算不足，请刷新核对",
        409,
      );
    return fail("本场已有提交记录，或今日剩余预算不足", 409);
  } catch {
    return fail("实盘记录暂不可用，请先核对记录，勿重复提交", 503);
  }
}

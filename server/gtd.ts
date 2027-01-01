import type { GtdCheck, GtdReport, Resting } from "../shared/gtd";
import { gtdReviewEnd } from "../shared/gtd";
import type { LiveWallet } from "../client/src/lib/liveWallet";
import { walletTag } from "../client/src/lib/livePlan";
import { rowId, accountDigest } from "./live-sequence";
import type { D1 } from "./db";
import { isUncertainReceipt, type OrderRow } from "../shared/live-order";
import { MAX_PREOPEN_LEAD_SEC, shouldSpotCancel } from "../shared/engine";

const hash = (id: unknown): id is string =>
  typeof id === "string" && /^0x[a-f0-9]{64}$/i.test(id);
const seconds = () => Math.floor(Date.now() / 1000);
type Claim = Omit<GtdCheck, "orderId"> & {
  id: string;
  orderId: string | null;
  candidate: string | null;
  cancelAt: number | null;
  status: OrderRow["status"];
  phase: Resting["state"];
  filled: number;
  paid: number;
};
type Timer = ReturnType<typeof setTimeout>;
type Connection = Pick<LiveWallet, "wallet" | "readGtd" | "cancelGtd">;

// The local GTD transport must durably set candidate before it may issue
// the POST. Only during an exclusive restart, the absence of that marker on
// an untouched GTD claim proves it never reached the network boundary.
export async function recoverUnsignedGtd(
  db: D1,
  owner: string,
  account: string,
  t: number,
) {
  if (!db.configureGtd?.(false) || !accountDigest(account)) return;
  await db
    .prepare(
      `UPDATE pulse_live_orders SET status='aborted',finished=?,assumed_winner=NULL
    WHERE owner=? AND account=? AND t=? AND status='reserved' AND order_id IS NULL
    AND winner IS NULL AND reset_at IS NULL AND assumed_reset_at IS NULL
    AND EXISTS (SELECT 1 FROM pulse_gtd WHERE claim_id=pulse_live_orders.id
      AND candidate IS NULL AND phase='sending' AND filled=0 AND paid=0)
    AND NOT EXISTS (SELECT 1 FROM pulse_live_orders WHERE owner=? AND account=? AND t>?)`,
    )
    .bind(seconds(), owner, account, t, owner, account, t)
    .run();
}

export type SpotCancelGuard = {
  anchorSpot: number;
  thresholdBp: number;
  subscribe(listener: (price: number) => void): () => void;
  onTrigger?: (price: number) => void;
};

// A candidate is durable before the network boundary. It is never sufficient
// evidence of acceptance, non-execution or permission to cancel.
export async function openGtd(
  db: D1,
  owner: string,
  account: string,
  client: Connection,
  t: number,
  publish: (snapshot: Resting) => void,
  signing?: { id: string; candidate: string },
  untilSec?: number,
  spotCancel?: SpotCancelGuard,
) {
  if (
    !accountDigest(account) ||
    (await walletTag(client.wallet)) !== account ||
    !client.readGtd ||
    !client.cancelGtd ||
    !db.configureGtd?.(false)
  )
    throw Error("挂单账户或存储未就绪");
  const stored = await db
    .prepare(
      `SELECT o.id,o.t,o.claimed,o.side,o.condition_id AS conditionId,
    o.order_id AS orderId,o.status,o.price,o.shares,g.token AS assetId,g.candidate,g.phase,g.filled,g.paid,
    ${db.configureHybrid?.(false) ? "g.cancel_at" : "NULL"} AS cancelAt
    FROM pulse_live_orders o JOIN pulse_gtd g ON o.id=g.claim_id
    WHERE o.owner=? AND o.account=? AND o.t=?`,
    )
    .bind(owner, account, t)
    .first<Claim>();
  if (!stored) throw Error("找不到限价挂单");
  const row = stored;
  const preOpen = row.claimed < t && !!db.configurePreOpen?.(false);
  if (
    !rowId(row.id) ||
    !isUncertainReceipt(row.status) ||
    row.t !== t ||
    !Number.isSafeInteger(t) ||
    t % 300 ||
    !hash(row.conditionId) ||
    !/^[1-9]\d{0,77}$/.test(row.assetId) ||
    row.claimed < (preOpen ? t - MAX_PREOPEN_LEAD_SEC : t + 2) ||
    row.claimed >= t + 55 ||
    ![1, -1].includes(row.side) ||
    !(row.price > 0 && row.price < 1 && row.shares > 0) ||
    row.phase === "closed" ||
    row.filled < 0 ||
    row.filled > row.shares ||
    row.paid < 0
  )
    throw Error("限价挂单与账本不一致");
  const { id, claimed, side, conditionId, assetId, price, shares } = row;
  // The passive deadline is fixed at reservation. A restart must never
  // renew the TTL or silently replace it with the regular GTD deadline.
  const until = row.cancelAt ?? t + 180;
  if (
    !Number.isSafeInteger(until) ||
    until < t + 12 ||
    until > t + 180 ||
    until <= claimed ||
    (signing && (untilSec ?? null) !== row.cancelAt) ||
    (signing && seconds() >= until)
  )
    throw Error("挂单撤单时间与账本不一致或已到期");
  if (signing) {
    if (
      id !== signing.id ||
      row.status !== "reserved" ||
      !hash(signing.candidate) ||
      row.candidate !== null ||
      row.orderId !== null
    )
      throw Error("挂单预留已变化");
    const written = await db
      .prepare(
        `UPDATE pulse_gtd SET candidate=? WHERE claim_id=? AND candidate IS NULL
      AND EXISTS(SELECT 1 FROM pulse_live_orders WHERE id=? AND owner=? AND account=? AND t=? AND status='reserved')`,
      )
      .bind(signing.candidate, id, id, owner, account, t)
      .run();
    if (written.meta.changes !== 1) throw Error("未能记录挂单标识");
    row.candidate = signing.candidate;
  }
  let expectedId = row.orderId ?? row.candidate;
  let snapshot: Resting = {
    t,
    price,
    shares,
    until,
    filled: row.filled,
    paid: row.paid,
    state: row.phase,
  };
  // A restart cannot reconstruct intervening spot moves. Verify the
  // candidate with the venue, then cancel any remaining pre-open size.
  let cancelRequested = row.phase === "canceling" || (preOpen && !signing),
    verified = false,
    cancelled = false;
  let finished = false,
    active = !signing,
    reading = false,
    queued = false;
  let pollTimer: Timer | undefined,
    deadline: Timer | undefined,
    closing: Timer | undefined;
  let lastRead = -Infinity,
    retryAfter = 0,
    failures = 0,
    lastCancel = -Infinity;
  let onClose: (() => void) | undefined;
  let stopSpotWatch: (() => void) | undefined;
  if (spotCancel && spotCancel.anchorSpot > 0 && spotCancel.thresholdBp > 0) {
    stopSpotWatch = spotCancel.subscribe((spotPrice) => {
      if (finished || cancelRequested) return;
      if (
        shouldSpotCancel(
          side,
          spotCancel.anchorSpot,
          spotPrice,
          spotCancel.thresholdBp,
        )
      ) {
        try {
          spotCancel.onTrigger?.(spotPrice);
        } catch {
          /* observer failure never blocks cancel */
        }
        cancel();
      }
    });
  }
  function emit(state: Resting["state"], report?: GtdReport) {
    if (finished) return;
    snapshot = {
      ...snapshot,
      state,
      ...(report ? { filled: report.filled, paid: report.paid } : {}),
    };
    publish({ ...snapshot });
  }
  function close() {
    if (finished) return;
    finished = true;
    clearTimeout(pollTimer);
    clearTimeout(deadline);
    clearTimeout(closing);
    try {
      stopSpotWatch?.();
    } catch {
      /* ignore cleanup error */
    }
    stopSpotWatch = undefined;
    onClose?.();
  }
  function done(state: "closed" | "review", report?: GtdReport) {
    if (state === "review" && !finished) mark("review");
    emit(state, report);
    close();
  }
  // Save the cancellation intent even when the network is unavailable.
  // A missing acknowledgement never changes the execution result or budget.
  function mark(phase: "canceling" | "review") {
    try {
      void db
        .prepare(
          `UPDATE pulse_gtd SET phase=? WHERE claim_id=? AND token=?
        AND phase<>'closed' AND EXISTS(SELECT 1 FROM pulse_live_orders
        WHERE id=? AND owner=? AND account=? AND status IN ('reserved','submitted','unknown'))`,
        )
        .bind(phase, id, assetId, id, owner, account)
        .run()
        .catch(() => {});
    } catch {
      /* Never block a cancellation on local storage. */
    }
  }
  async function save(
    state: Resting["state"],
    orderId: string,
    report: GtdReport,
  ) {
    const guard = `id=? AND owner=? AND account=? AND t=? AND condition_id=? AND side=? AND price=? AND shares=?
      AND (order_id IS NULL OR order_id=?) AND status IN ('reserved','submitted','unknown')
      AND winner IS NULL AND reset_at IS NULL AND assumed_reset_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM pulse_live_orders WHERE owner=? AND account=? AND t>?)`;
    const values = [
      id,
      owner,
      account,
      t,
      conditionId,
      side,
      price,
      shares,
      orderId,
      owner,
      account,
      t,
    ];
    const meta = db
      .prepare(
        `UPDATE pulse_gtd SET phase=?,filled=?,paid=?
        WHERE claim_id=? AND token=? AND candidate IS ? AND phase<>'closed' AND filled<=? AND paid<=?
        AND EXISTS(SELECT 1 FROM pulse_live_orders WHERE ${guard})`,
      )
      .bind(
        state,
        report.filled,
        report.paid,
        id,
        assetId,
        row.candidate,
        report.filled,
        report.paid,
        ...values,
      );
    if (state !== "closed") {
      if ((await meta.run()).meta.changes !== 1) throw Error();
      return;
    }
    // A verified partial fill is one trade, including when its remainder
    // expired. A verified zero leaves the step unchanged. Neither frees a slot
    // or credits a budget. Both records are written in the same transaction.
    const update = db
      .prepare(
        `UPDATE pulse_live_orders SET status=?,order_id=?,finished=?,
      winner=CASE WHEN ?>0 THEN assumed_winner ELSE NULL END,assumed_winner=NULL
      WHERE ${guard} AND changes()=1 AND EXISTS(SELECT 1 FROM pulse_gtd
      WHERE claim_id=? AND token=? AND phase='closed' AND filled=? AND paid=?)`,
      )
      .bind(
        report.filled > 0 ? "matched" : "rejected",
        orderId,
        seconds(),
        report.filled,
        ...values,
        id,
        assetId,
        report.filled,
        report.paid,
      );
    const writes = await db.batch([meta, update]);
    if (writes.some((w) => w.meta.changes !== 1)) throw Error();
  }
  function schedule(delay: number) {
    if (finished || !active) return;
    clearTimeout(pollTimer);
    pollTimer = setTimeout(
      () => void poll(),
      Math.max(
        0,
        delay,
        Math.ceil(retryAfter - performance.now()),
        Math.ceil(lastRead + 1000 - performance.now()),
      ),
    );
    pollTimer.unref?.();
  }
  function wake(id?: string) {
    if (
      finished ||
      !active ||
      (id && id.toLowerCase() !== expectedId?.toLowerCase())
    )
      return false;
    if (reading) queued = true;
    else schedule(0);
    return true;
  }
  let cancelJob: Promise<void> | undefined;
  function requestCancel() {
    if (
      finished ||
      !active ||
      !cancelRequested ||
      !verified ||
      cancelled ||
      cancelJob ||
      !hash(expectedId) ||
      performance.now() - lastCancel < 3000
    )
      return;
    const orderId = expectedId;
    lastCancel = performance.now();
    cancelJob = (async () => {
      try {
        await client.cancelGtd!(orderId);
        // Even an explicit success only removes the remainder. Re-read fills.
        cancelled = true;
      } catch {
        /* A race with a fill can also reject cancellation. */
      }
    })().finally(() => {
      cancelJob = undefined;
      wake();
    });
  }
  function cancel() {
    if (finished) return;
    cancelRequested = true;
    mark("canceling");
    emit("canceling");
    requestCancel();
    wake();
  }
  async function poll() {
    if (finished || !active || reading) return;
    if (!hash(expectedId)) return done("review");
    const orderId = expectedId;
    lastRead = performance.now();
    reading = true;
    queued = false;
    try {
      const result = await client.readGtd!({
        orderId,
        t,
        claimed,
        conditionId,
        assetId,
        side,
        price,
        shares,
        ...(preOpen ? { preOpen: true as const } : {}),
      });
      if (finished) return;
      if (
        !["live", "pending", "closed"].includes(result.state) ||
        !Number.isFinite(result.filled) ||
        !Number.isFinite(result.paid) ||
        result.filled < snapshot.filled ||
        result.paid < snapshot.paid ||
        result.filled > shares ||
        result.paid > result.filled * price + 1e-8 ||
        (result.filled === 0) !== (result.paid === 0)
      )
        throw Error();
      verified = true;
      failures = 0;
      if (result.state === "closed") {
        await save("closed", orderId, result);
        return done("closed", result);
      }
      if (seconds() >= until) cancelRequested = true;
      requestCancel();
      const state = cancelRequested
        ? "canceling"
        : result.state === "live"
          ? "live"
          : "pending";
      if (
        state !== row.phase ||
        result.filled !== row.filled ||
        result.paid !== row.paid
      ) {
        await save(state, orderId, result);
        Object.assign(row, {
          phase: state,
          filled: result.filled,
          paid: result.paid,
        });
      }
      if (!finished) emit(cancelRequested ? "canceling" : state, result);
    } catch {
      if (finished) return;
      failures++;
      retryAfter =
        performance.now() +
        Math.min(15000, 2000 * 2 ** Math.min(3, failures - 1));
      emit(
        failures >= 3 ? "review" : cancelRequested ? "canceling" : "pending",
      );
    } finally {
      reading = false;
      if (!finished) {
        if (seconds() >= t + gtdReviewEnd) done("review");
        else schedule(queued ? 0 : cancelRequested ? 2000 : 5000);
      }
    }
  }
  function arm() {
    if (finished) return;
    if (seconds() >= until || cancelRequested) cancel();
    else {
      deadline = setTimeout(cancel, until * 1000 - Date.now());
      deadline.unref?.();
    }
    wake();
  }
  return {
    get cancelRequested() {
      return cancelRequested;
    },
    get done() {
      return finished;
    },
    get t() {
      return t;
    },
    wake,
    close,
    cancel,
    restore(paused: boolean) {
      if (!active || finished) return;
      cancelRequested ||= paused;
      emit(cancelRequested ? "canceling" : "pending");
      arm();
    },
    response(status: OrderRow["status"], orderId?: string) {
      if (finished || active) return;
      if (status === "aborted" || status === "rejected") return done("closed");
      if (hash(orderId)) {
        expectedId = orderId;
        verified = row.candidate?.toLowerCase() === orderId.toLowerCase();
      }
      active = true;
      emit(cancelRequested ? "canceling" : "pending");
      arm();
    },
    // Revoke the ability to submit immediately in the controller. Allow the
    // scoped client to finish cancelling an in-flight acknowledgement only.
    stop(dispose: () => void) {
      if (finished) return dispose();
      onClose = dispose;
      // A POST can itself take up to 20s. A lost reply needs an authenticated
      // lookup, then a scoped DELETE and a separate confirmation.
      closing = setTimeout(() => done("review"), 65000);
      closing.unref?.();
      cancel();
    },
  };
}

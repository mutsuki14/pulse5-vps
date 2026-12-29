import type { D1 } from "./db";
import { slot, type Bar, type Round } from "../shared/pulse";
import { derive } from "./derive";
import { fetchBars, fetchOfficial } from "./feed";

const MAX_LOOKBACK = 48 * 3600;
const CHART_BARS = 920;
const ROWS_PER_STATEMENT = 40; // Two parameters per row, below D1's 100-parameter limit.

function changes(results: { meta: { changes: number } }[]) {
  return results.reduce((n, item) => n + item.meta.changes, 0);
}

async function persist(
  db: D1,
  previous: Round[],
  added: Round[],
  changed: Round[],
): Promise<number> {
  const statements = [];
  for (let i = 0; i < added.length; i += ROWS_PER_STATEMENT) {
    const group = added.slice(i, i + ROWS_PER_STATEMENT);
    statements.push(
      db
        .prepare(
          `INSERT INTO pulse_rounds(t,body) VALUES ${group.map(() => "(?,?)").join(",")}
         ON CONFLICT(t) DO NOTHING`,
        )
        .bind(...group.flatMap((r) => [r.t, JSON.stringify(r)])),
    );
  }
  const inserts = statements.length;
  const byTime = new Map(previous.map((r) => [r.t, r]));
  // Only fill empty fields. A concurrent AI decision or settlement may already
  // have changed the stored body since the read, so never replace that body.
  for (const r of changed) {
    const old = byTime.get(r.t)!;
    const patch: Partial<Round> = {};
    if (old.open == null && r.open != null) patch.open = r.open;
    if (!old.review && r.review) patch.review = r.review;
    if (!old.proxy && r.proxy && r.end != null) {
      patch.proxy = r.proxy;
      patch.end = r.end;
    }
    const fields = Object.keys(patch);
    if (!fields.length) continue;
    const guard = fields
      .map((key) => `json_extract(body,'$.${key}') IS NULL`)
      .join(" AND ");
    statements.push(
      db
        .prepare(
          `UPDATE pulse_rounds SET changed=unixepoch(), body=json_patch(body,?) WHERE t=? AND ${guard}`,
        )
        .bind(JSON.stringify(patch), r.t),
    );
  }
  if (!statements.length) return 0;
  // All opening inserts and reviews in this cycle commit together.
  const result = await db.batch(statements);
  return changes(result.slice(0, inserts));
}

// This only updates dashboard history. Real orders use sequenceFor() and its
// separate condition-ID check, never this cache.
export async function settleHistory(db: D1, now: number, archiveEnd: number) {
  const { results } = await db
    .prepare(
      `SELECT t FROM pulse_rounds
     WHERE t>=? AND t<=? AND json_extract(body,'$.official') IS NULL
     ORDER BY t DESC LIMIT 85`,
    )
    .bind(archiveEnd, now - 305)
    .all<{ t: number }>();
  if (!results.length) return 0;
  const times = results.map(({ t }: { t: number }) => t);
  // Never use a local proxy as an official result, even during an outage.
  const official = await fetchOfficial(times);
  const resolved = [...official.entries()];
  if (!resolved.length) return 0;
  const statements = [];
  for (let i = 0; i < resolved.length; i += ROWS_PER_STATEMENT) {
    const group = resolved.slice(i, i + ROWS_PER_STATEMENT);
    statements.push(
      db
        .prepare(
          `WITH incoming(ts,payload) AS (VALUES ${group.map(() => "(?,?)").join(",")})
         UPDATE pulse_rounds SET changed=unixepoch(), body = json_set(body, '$.official',
            json((SELECT payload FROM incoming WHERE ts=pulse_rounds.t)))
         WHERE t IN (SELECT ts FROM incoming) AND json_extract(body,'$.official') IS NULL`,
        )
        .bind(...group.flatMap(([t, value]) => [t, JSON.stringify(value)])),
    );
  }
  return changes(await db.batch(statements));
}

/** The caller acquires the D1 lease and persists the returned chart snapshot.
 * A source outage never substitutes cached prices for new or missing bars.
 * D1 failures propagate so the caller can report that persistence is offline.
 */
export async function collect(
  db: D1,
  lastArchive: Round,
  now: number,
  priorBars: Bar[],
  stopAt?: number,
): Promise<{ bars: Bar[]; feedOk: boolean; added: number }> {
  const minute = Math.floor(now / 60) * 60;
  const current = slot(now);
  const archiveEnd = lastArchive.t + 300;
  const latest = await db
    .prepare(
      "SELECT t FROM pulse_rounds WHERE t>=? AND t<=? ORDER BY t DESC LIMIT 1",
    )
    .bind(archiveEnd, current)
    .first<{ t: number }>();
  const from = Math.max(
    archiveEnd,
    current - MAX_LOOKBACK,
    Math.min(latest?.t ?? archiveEnd, current - 600),
  );
  const opening = now - current < 55;
  // A stale display chart alone shouldn't trigger a 920-minute download at
  // the open. Keep the full range needed to reconstruct the strategy's prior.
  const stale = (priorBars.at(-1)?.t ?? 0) < minute - 600;
  const start = Math.min(
    from - 61 * 60,
    minute - (stale && !opening ? CHART_BARS : 85) * 60,
  );
  const load = async (format: "closed" | "advanced" | "recent") => {
    try {
      const data = await fetchBars(
        format === "recent" ? Math.max(start, minute - 239 * 60) : start,
        minute + 60,
        format,
        stopAt,
      );
      if ((data.at(-1)?.t ?? 0) < minute - 60)
        console.warn("Stale candles", format, data.length, data.at(-1)?.t ?? 0);
      return data;
    } catch (error) {
      console.warn(
        "Candle request failed",
        format,
        error instanceof Error ? error.message.slice(0, 100) : "unknown",
      );
      return [] as Bar[];
    }
  };
  // Prefer the exchange's shared recent response for short refreshes. An
  // older cached response cannot be used to generate a fresh opening.
  const shortWindow = minute - start <= 239 * 60;
  const formats = shortWindow
    ? (["recent", "closed", "advanced"] as const)
    : (["closed", "advanced", "recent"] as const);
  const needOpening = opening && now >= current + 2 && latest?.t !== current;
  let update: Bar[] = [];
  for (const format of formats) {
    const candidate = await load(format);
    if ((candidate.at(-1)?.t ?? 0) < minute - 60) continue;
    if (candidate.length > update.length) update = candidate;
    if (candidate.length < 61) continue;
    // A fresh forming bar can mask a missing closed minute. Try another
    // Coinbase format before waiting a full refresh cycle or switching venue.
    if (needOpening) {
      const closed = candidate.filter((bar) => bar.t < current).slice(-61);
      if (
        closed.length !== 61 ||
        !closed.every((bar, i) => bar.t === current - (61 - i) * 60)
      )
        continue;
    }
    update = candidate;
    break;
  }
  const feedOk = (update.at(-1)?.t ?? 0) >= minute - 60;
  let bars = priorBars;
  let added = 0;
  if (feedOk) {
    // Cache is for display only. Derivation uses the newly validated range,
    // including all 61 completed bars required for the first candidate slot.
    const head = priorBars.filter(
      (b) => b.t >= minute - CHART_BARS * 60 && b.t < update[0].t,
    );
    bars = head.concat(update).slice(-CHART_BARS);
    if (from <= current) {
      const { results } = await db
        .prepare("SELECT body FROM pulse_rounds WHERE t>=? AND t<=? ORDER BY t")
        .bind(Math.max(archiveEnd, from - 300), current)
        .all<{ body: string }>();
      const previous: Round[] = results.map(({ body }: { body: string }) =>
        JSON.parse(body),
      );
      if (from === archiveEnd) previous.unshift(lastArchive);
      const delta = derive(update, previous, now, from);
      added = await persist(db, previous, delta.added, delta.changed);
    }
  }
  return { bars, feedOk, added };
}

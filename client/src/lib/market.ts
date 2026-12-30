import { checkManagementSession } from "./managementSession";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseQueryOptions,
  type UseMutationOptions,
} from "@tanstack/react-query";
import type { Bar, Quote, Round, Decision, Mode } from "@shared/pulse";
import {
  calculateBoard,
  calculateStats,
  prepareArchive,
  type Scope,
  type BoardState,
} from "@shared/calculations";
import { listRows, type Filter, type Track, type Basis } from "@shared/metrics";
import type { Reference, ReviewVenue, StatePage, Venue } from "@shared/api";

declare const __REPLAY__: string;
async function request<T>(url: string, payload?: unknown): Promise<T> {
  const result = await fetch(url, {
    method: payload === undefined ? "GET" : "POST",
    credentials: "same-origin",
    cache: "no-store",
    // Do not strand the live signal poll on a half-open connection.
    ...(url === "/api/review" ? {} : { signal: AbortSignal.timeout(20000) }),
    ...(payload === undefined
      ? {}
      : {
          headers: { "Content-Type": "application/json", "X-Pulse5": "1" },
          body: JSON.stringify(payload),
        }),
  });
  checkManagementSession(result.status);
  if (!result.ok) throw Error("请求失败 " + result.status);
  return result.json();
}
let replay: Promise<ReturnType<typeof prepareArchive>> | undefined;
function archive() {
  if (!replay)
    replay = (async () => {
      const result = await fetch(__REPLAY__, { credentials: "same-origin" });
      checkManagementSession(result.status);
      if (!result.ok || !result.body) throw Error("无法获取历史数据");
      const bytes = await result.arrayBuffer();
      const rows: Round[] = await (
        new Uint8Array(bytes)[0] === 31
          ? new Response(
              new Blob([bytes])
                .stream()
                .pipeThrough(new DecompressionStream("gzip")),
            )
          : new Response(bytes)
      ).json();
      if (rows.length !== 38843 || rows.at(-1)?.source !== "archive")
        throw Error("归档不完整");
      return prepareArchive(rows);
    })().catch((err) => {
      replay = undefined;
      throw err;
    });
  return replay;
}
let cursor = 0;
const live = new Map<number, Round>();
let latest: Round[] = [];
let lastState: BoardState | undefined;
async function update() {
  let after = 0;
  let state: BoardState | undefined;
  let changed = false;
  const pending: Round[] = [];
  do {
    const { rows, more, ...snapshot } = await request<StatePage>(
      "/api/state?since=" + cursor + "&after=" + after,
      {},
    );
    state ??= snapshot;
    pending.push(...rows);
    if (!more) break;
    const next = rows.at(-1)?.t;
    if (!next || next <= after) throw Error("记录游标无效");
    after = next;
  } while (true);
  for (const item of pending) {
    live.set(item.t, item);
    changed = true;
  }
  if (changed) latest = Array.from(live.values()).sort((a, b) => a.t - b.t);
  cursor = state.now;
  lastState = state;
  return state;
}
let active: Promise<BoardState> | undefined;
let checked = 0;
async function snapshot() {
  if (!active) {
    if (lastState && Date.now() - checked < 650) return lastState;
    active = update()
      .then((data) => {
        checked = Date.now();
        return data;
      })
      .catch(() => {
        checked = Date.now();
        return (lastState = {
          now: Math.floor(Date.now() / 1000),
          feedOk: false,
          stored: false,
          configured: false,
          canReview: false,
          fetching: false,
          lastBar: 0,
        });
      })
      .finally(() => {
        active = undefined;
      });
  }
  return active;
}
type History = {
  mode: Mode;
  track: Track;
  filter: Filter;
  day: string;
  page: number;
};
function query<I, T>(key: string, loader: (input: I) => Promise<T>) {
  return {
    useQuery(
      input: I,
      options: Omit<
        UseQueryOptions<T, Error, T, readonly unknown[]>,
        "queryKey" | "queryFn"
      >,
    ) {
      return useQuery<T>({
        ...options,
        queryKey: [key, input],
        queryFn: () => loader(input),
        structuralSharing: false,
      });
    },
  };
}
export const market = {
  ticker: query("ticker", (_: undefined) =>
    request<{ quote: Quote | null; now: number }>("/api/ticker"),
  ),
  reference: query("reference", (venue: Venue | "auto") =>
    request<Reference>("/api/reference?venue=" + venue, {}),
  ),
  chart: query("chart", (_: undefined) =>
    request<{ bars: Bar[] }>("/api/chart"),
  ),
  board: query("board", async (mode: Mode) => {
    const [data, state] = await Promise.all([archive(), snapshot()]);
    return calculateBoard(data, latest, mode, state);
  }),
  history: query("history", async (p: History) => {
    const [{ rows, hasAi }] = await Promise.all([archive(), snapshot()]);
    return listRows(
      p.track === "ai" && !hasAi ? latest : rows.concat(latest),
      p.mode,
      p.track,
      p.filter,
      p.day,
      p.page * 20,
      20,
    );
  }),
  stats: query(
    "stats",
    async (p: { mode: Mode; scope: Scope; basis: Basis }) => {
      const [{ rows }, state] = await Promise.all([archive(), snapshot()]);
      return calculateStats(rows, latest, state.now, p.mode, p.scope, p.basis);
    },
  ),
  reviewAI: {
    useMutation(
      options: UseMutationOptions<
        Decision,
        Error,
        { mode: Mode; t: number; venue: ReviewVenue }
      >,
    ) {
      return useMutation({
        ...options,
        mutationFn: async (payload) => {
          try {
            return await request<Decision>("/api/review", payload);
          } finally {
            checked = 0;
          }
        },
      });
    },
  },
  useUtils() {
    const client = useQueryClient();
    const resource = (key: string) => ({
      invalidate: () => {
        if (key === "board") checked = 0;
        return client.invalidateQueries({ queryKey: [key] });
      },
    });
    return {
      board: resource("board"),
      reference: resource("reference"),
      history: resource("history"),
      chart: resource("chart"),
      stats: resource("stats"),
    };
  },
};

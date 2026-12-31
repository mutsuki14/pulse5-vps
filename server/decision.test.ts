import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Opening } from "../shared/pulse";
import { configured, decide, testDecision } from "./decision";

const opening = (): Opening => ({
  t: 1_800_000_000,
  anchor: 100_000,
  z: 0.9,
  slow: 0.4,
  correction: 0.1,
  score: 0.8,
  features: Array.from({ length: 12 }, (_, i) => i / 10),
  picks: {
    strict: { side: 0, prior: 0.9, need: 1.1 },
    normal: { side: 1, prior: 0.9, need: 0.6 },
    base: { side: 1, prior: 0.9, need: 0.2 },
  },
});
const answer = (choice = "support", confidence = 0.9, risk = 0.05) => ({
  answers: {
    direction: {
      type: "choice",
      choice,
      confidence,
      probabilities: Object.fromEntries(
        ["support", "conflict", "uncertain"].map((key) => [
          key,
          key === choice ? confidence : (1 - confidence) / 2,
        ]),
      ),
    },
    high_risk: {
      type: "noul",
      noul: risk,
      confidence: Math.max(risk, 1 - risk),
    },
  },
});
const fetchMock = vi.fn<typeof fetch>();
function respond(data: unknown, ok = true) {
  fetchMock.mockResolvedValue({
    ok,
    json: vi.fn().mockResolvedValue(data),
  } as unknown as Response);
}

beforeEach(() => {
  vi.stubEnv("GEMINI_API_KEY", "mock-test-key-not-a-secret");
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Google Decisions API one-shot server adapter", () => {
  it.each(["", "   "])(
    "is unconfigured without a nonempty key and never sends a request",
    async (key) => {
      vi.stubEnv("GEMINI_API_KEY", key);
      expect(configured()).toBe(false);
      expect(await decide(opening())).toMatchObject({
        status: "error",
        confidence: null,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("uses the exact official REST contract, one request and two isolated typed questions", async () => {
    respond(answer());
    expect(configured()).toBe(true);
    const result = await decide(opening());
    expect(result).toMatchObject({ status: "support", confidence: 0.9 });
    expect(Object.keys(result).sort()).toEqual([
      "at",
      "confidence",
      "latency",
      "status",
    ]);
    expect(result.at).toBeGreaterThan(0);
    expect(result.latency).toBeGreaterThanOrEqual(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/decisions",
    );
    expect(options).toMatchObject({
      method: "POST",
      redirect: "error",
      credentials: "omit",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": "mock-test-key-not-a-secret",
      },
    });
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(options?.body as string);
    expect(Object.keys(body).sort()).toEqual(["input", "model", "questions"]);
    expect(body.model).toBe("gemini-decision-2");
    expect(typeof body.input).toBe("string");
    expect(JSON.parse(body.input)).toEqual({
      direction: 1,
      z: 0.9,
      slow: 0.4,
      correction: 0.1,
      score: 0.8,
      features: opening().features,
    });
    expect(Object.keys(body.questions).sort()).toEqual([
      "direction",
      "high_risk",
    ]);
    expect(body.questions.direction.type).toBe("choice");
    expect(Object.keys(body.questions.direction.criteria).sort()).toEqual([
      "conflict",
      "support",
      "uncertain",
    ]);
    expect(body.questions.high_risk.type).toBe("noul");
    expect(options?.body).not.toContain("mock-test-key-not-a-secret");
    expect(JSON.stringify(result)).not.toContain("mock-test-key-not-a-secret");
  });

  it("never sends timestamps, modes, picks, results, review or any future/unknown data", async () => {
    respond(answer());
    const round = Object.assign(opening(), {
      mode: "strict",
      review: { z: -99, side: -1 },
      proxy: -1,
      end: 99,
      official: { side: -1, start: 1, end: 2 },
      open: 42,
      ai: { secret: "private" },
      future: "future-sentinel",
      source: "archive",
      settlement: "settlement-sentinel",
      toJSON: () => ({ stolen: "toJSON-sentinel" }),
    });
    await decide(round);
    const body = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
    expect(Object.keys(JSON.parse(body.input)).sort()).toEqual(
      ["direction", "z", "slow", "correction", "score", "features"].sort(),
    );
    for (const forbidden of [
      "t",
      "anchor",
      "mode",
      "picks",
      "review",
      "proxy",
      "end",
      "official",
      "open",
      "ai",
      "future",
      "source",
      "settlement",
      "toJSON",
      "stolen",
    ]) {
      expect(JSON.parse(body.input)).not.toHaveProperty(forbidden);
    }
    const firstInput = body.input;
    const changed = opening();
    changed.t = 42;
    changed.picks.strict.side = -1;
    changed.picks.normal.side = 0;
    await decide(changed);
    expect(JSON.parse(fetchMock.mock.calls[1][1]?.body as string).input).toBe(
      firstInput,
    );
  });

  it("copies numeric features rather than honoring an attached toJSON hook", async () => {
    respond(answer());
    const round = opening();
    Object.assign(round.features, { toJSON: () => ({ future: "leak" }) });
    await decide(round);
    const sent = JSON.parse(
      JSON.parse(fetchMock.mock.calls[0][1]?.body as string).input,
    );
    expect(sent.features).toEqual(opening().features);
  });

  it("supports v2.0.0 nine-feature openings with accurate v2 feature specification", async () => {
    respond(answer());
    const v2Opening: Opening = {
      ...opening(),
      version: "2.0.0",
      prob: 0.74,
      score: 0.74,
      features: Array.from({ length: 9 }, (_, i) => i / 10),
    };
    const result = await decide(v2Opening);
    expect(result).toMatchObject({ status: "support", confidence: 0.9 });
    const body = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
    expect(JSON.parse(body.input).features).toHaveLength(9);
    expect(body.questions.direction.instructions).toContain(
      "hybrid GK+CC TWAP Z",
    );
  });

  it.each(["2.1.0", "2.2.0", "2.3.0"] as const)(
    "supports %s ten-feature dual-head openings with the current feature specification",
    async (version) => {
      respond(answer());
      const dualOpening: Opening = {
        ...opening(),
        version,
        prob: 0.72,
        score: 0.72,
        features: Array.from({ length: 10 }, (_, i) => i / 10),
      };
      const result = await decide(dualOpening);
      expect(result).toMatchObject({ status: "support", confidence: 0.9 });
      const body = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
      expect(JSON.parse(body.input).features).toHaveLength(10);
      expect(body.questions.direction.instructions).toContain(
        "physics volatility-floor Z",
      );
    },
  );

  it("derives original downward direction from z, without following a conflicting reverse signal", async () => {
    respond(answer("conflict"));
    const round = opening();
    round.z = -0.9;
    const result = await decide(round);
    expect(result.status).toBe("conflict");
    expect(
      JSON.parse(JSON.parse(fetchMock.mock.calls[0][1]?.body as string).input)
        .direction,
    ).toBe(-1);
    expect(result).not.toHaveProperty("side");
  });

  it.each([
    ["uncertain", 0.95, 0.01, "uncertain"],
    ["support", 0.69, 0.01, "uncertain"],
    ["support", 0.99, 0.2, "highRisk"],
    ["support", 0.99, 0.5, "highRisk"],
    ["support", 0.99, 1, "highRisk"],
    ["conflict", 0.99, 0.01, "conflict"],
    ["support", 1, 0, "support"],
    ["support", 0.7, 0.004, "support"],
  ])(
    "funds gate: %s confidence=%s risk=%s => %s",
    async (choice, confidence, risk, status) => {
      respond(answer(choice as string, confidence as number, risk as number));
      expect(await decide(opening())).toMatchObject({ status, confidence });
    },
  );

  it("preserves a real classification probability without pretending it is a win rate", async () => {
    const data = answer("support", 0.997, 0.004);
    respond(data);
    expect((await decide(opening())).confidence).toBe(0.997);
    delete (data.answers.direction as Partial<typeof data.answers.direction>)
      .confidence;
    respond(data);
    expect(await decide(opening())).toMatchObject({
      status: "support",
      confidence: 0.997,
    });
  });

  it("returns null and uncertain if Google supplies no direction probability", async () => {
    respond({
      answers: {
        direction: { type: "choice", choice: "support" },
        high_risk: { type: "noul", noul: 0.01 },
      },
    });
    expect(await decide(opening())).toMatchObject({
      status: "uncertain",
      confidence: null,
    });
  });

  it.each([
    null,
    {},
    { error: { message: "upstream-secret" } },
    { refusal: "blocked" },
    { promptFeedback: { blockReason: "SAFETY" }, ...answer() },
    { answers: { direction: { type: "choice", choice: "refused" } } },
    { answers: { ...answer().answers, high_risk: { type: "noul" } } },
    {
      answers: { ...answer().answers, high_risk: { type: "noul", noul: -0.1 } },
    },
    {
      answers: { ...answer().answers, high_risk: { type: "noul", noul: NaN } },
    },
    {
      answers: {
        ...answer().answers,
        high_risk: { type: "noul", noul: 0.01, confidence: 0.1 },
      },
    },
    {
      answers: {
        ...answer().answers,
        direction: { type: "choice", choice: "support", confidence: 1.1 },
      },
    },
    {
      answers: {
        ...answer().answers,
        direction: { type: "choice", choice: "support", confidence: "0.99" },
      },
    },
    {
      answers: {
        ...answer().answers,
        direction: {
          type: "choice",
          choice: "support",
          confidence: 0.99,
          probabilities: { support: 0.99, conflict: 0.99, uncertain: 0.99 },
        },
      },
    },
    {
      answers: {
        ...answer().answers,
        direction: {
          type: "choice",
          choice: "support",
          confidence: 0.99,
          probabilities: { support: 0.1, conflict: 0.8, uncertain: 0.1 },
        },
      },
    },
    {
      answers: {
        ...answer().answers,
        direction: { ...answer().answers.direction, refusal: "blocked" },
      },
    },
  ])("malformed/refused upstream data fails closed: %#", async (data) => {
    respond(data);
    const result = await decide(opening());
    expect(result.status).toBe("error");
    expect(JSON.stringify(result)).not.toMatch(
      /upstream-secret|blocked|SAFETY/,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not pass tied choices", async () => {
    respond({
      answers: {
        ...answer().answers,
        direction: {
          type: "choice",
          choice: "support",
          confidence: 0.5,
          probabilities: { support: 0.5, conflict: 0.5, uncertain: 0 },
        },
      },
    });
    expect(await decide(opening())).toMatchObject({
      status: "uncertain",
      confidence: 0.5,
    });
  });

  it.each([
    { z: NaN },
    { z: Infinity },
    { slow: Infinity },
    { correction: NaN },
    { score: "0.8" },
    { features: [] },
    { features: Array(12).fill(NaN) },
    { features: Array(13).fill(1) },
    { features: Array(12).fill("1") },
    { features: new Array(12) },
  ])("invalid opening is rejected locally: %#", async (patch) => {
    const result = await decide(Object.assign(opening(), patch) as Opening);
    expect(result).toMatchObject({ status: "error", confidence: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("zero z provides no original direction and cannot pass", async () => {
    expect(await decide({ ...opening(), z: 0 })).toMatchObject({
      status: "uncertain",
      confidence: null,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("HTTP failures do not read or expose the response body or retry", async () => {
    const json = vi.fn().mockRejectedValue(new Error("upstream-private"));
    fetchMock.mockResolvedValue({ ok: false, json } as unknown as Response);
    expect(await decide(opening())).toMatchObject({
      status: "error",
      confidence: null,
    });
    expect(json).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["network", "json"])(
    "%s failure is sanitized and never retried",
    async (failure) => {
      const error = new Error("mock-test-key-not-a-secret upstream-private");
      if (failure === "network") fetchMock.mockRejectedValue(error);
      else
        fetchMock.mockResolvedValue({
          ok: true,
          json: vi.fn().mockRejectedValue(error),
        } as unknown as Response);
      const result = await decide(opening());
      expect(result).toMatchObject({ status: "error", confidence: null });
      expect(JSON.stringify(result)).not.toMatch(
        /mock-test-key|upstream-private/,
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["transport", "body"])(
    "four-second timeout bounds %s even if abort is ignored",
    async (stage) => {
      vi.useFakeTimers();
      const never = new Promise<never>(() => {});
      if (stage === "transport") fetchMock.mockReturnValue(never);
      else
        fetchMock.mockResolvedValue({
          ok: true,
          json: () => never,
        } as unknown as Response);
      const promise = decide(opening());
      await vi.advanceTimersByTimeAsync(3999);
      expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await promise).toMatchObject({
        status: "timeout",
        confidence: null,
        latency: 4000,
      });
      expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("cleans the timeout after success", async () => {
    vi.useFakeTimers();
    respond(answer());
    expect((await decide(opening())).status).toBe("support");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(false);
  });
});

describe("owner-initiated Decision 2 connection check", () => {
  const result = () => ({
    answers: {
      color: {
        type: "choice",
        choice: "blue",
        probabilities: { blue: 0.8, red: 0.2 },
        confidence: 0.8,
      },
      circle: { type: "noul", noul: 0.95, confidence: 0.95 },
    },
  });
  it("uses one fixed non-market input and never falls back to the environment key", async () => {
    for (const key of ["", "   ", "bad key", "malformed\nheader"])
      expect(await testDecision(key)).toBe("invalid");
    expect(fetchMock).not.toHaveBeenCalled();
    respond(result());
    expect(await testDecision("  test-key  ")).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/decisions",
    );
    expect(options).toMatchObject({
      method: "POST",
      credentials: "omit",
      redirect: "error",
      headers: { "x-goog-api-key": "test-key" },
    });
    const body = JSON.parse(options?.body as string);
    expect(Object.keys(body).sort()).toEqual(["input", "model", "questions"]);
    expect(body.model).toBe("gemini-decision-2");
    expect(body.input).toBe("A blue circle.");
    expect(Object.keys(body.questions).sort()).toEqual(["circle", "color"]);
    expect(body.questions).toMatchObject({
      circle: { type: "noul" },
      color: { type: "choice" },
    });
    expect(options?.body).not.toMatch(
      /test-key|BTC|features|opening|direction|high_risk/i,
    );
  });
  it("accepts any consistent choices without evaluating a trading signal", async () => {
    const sample = result();
    Object.assign(sample.answers.color, {
      choice: "red",
      probabilities: { blue: 0.2, red: 0.8 },
    });
    Object.assign(sample.answers.circle, { noul: 0.05 });
    respond(sample);
    expect(await testDecision("mock")).toBe("ok");
  });
  it.each([
    [400, "invalid"],
    [401, "invalid"],
    [403, "denied"],
    [404, "model"],
    [429, "quota"],
    [500, "unavailable"],
    [503, "unavailable"],
    [504, "timeout"],
  ] as const)(
    "maps HTTP %i to %s without retry or exposing the body",
    async (status, reason) => {
      const json = vi.fn().mockResolvedValue({ error: "private" });
      fetchMock.mockResolvedValue({
        ok: false,
        status,
        json,
      } as unknown as Response);
      expect(await testDecision("mock")).toBe(reason);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(json).not.toHaveBeenCalled();
    },
  );
  it.each([
    null,
    {},
    { error: "private", ...result() },
    { answers: { color: result().answers.color } },
    { answers: { ...result().answers, circle: { type: "noul", noul: 1.5 } } },
    {
      answers: {
        ...result().answers,
        circle: { type: "noul", noul: 0.9, confidence: 0.4 },
      },
    },
    {
      answers: {
        ...result().answers,
        color: { ...result().answers.color, choice: "red" },
      },
    },
    {
      answers: {
        ...result().answers,
        color: { ...result().answers.color, confidence: 0.4 },
      },
    },
    {
      answers: {
        ...result().answers,
        color: {
          ...result().answers.color,
          probabilities: { blue: 0.8, red: 0.6 },
        },
      },
    },
    {
      answers: {
        ...result().answers,
        color: { ...result().answers.color, probabilities: undefined },
      },
    },
  ])("fails closed on malformed answers %#", async (data) => {
    respond(data);
    expect(await testDecision("mock")).toBe("response");
  });
  it("sanitizes network and JSON errors", async () => {
    fetchMock.mockRejectedValueOnce(Error("private"));
    expect(await testDecision("mock")).toBe("unavailable");
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => {
        throw Error("private");
      },
    } as unknown as Response);
    expect(await testDecision("mock")).toBe("response");
  });
  it("aborts slow response parsing after eight seconds", async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => new Promise(() => {}),
    } as unknown as Response);
    const pending = testDecision("mock");
    await vi.advanceTimersByTimeAsync(8000);
    expect(await pending).toBe("timeout");
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

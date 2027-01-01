import type { Decision, Opening } from "../shared/pulse";

const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/decisions";
const MODEL = "gemini-decision-2";
const TIMEOUT_MS = 4_000;
const TEST_TIMEOUT_MS = 8_000;
// Conservative routing gates, NOT a trading win-rate estimate or calibrated strategy.
const MIN_SUPPORT = 0.7;
const MAX_RISK = 0.2;

export function configured(): boolean {
  return Boolean(process.env.GEMINI_API_KEY?.trim());
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function probability(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
  );
}
function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export type DecisionCheck =
  | "ok"
  | "invalid"
  | "denied"
  | "quota"
  | "model"
  | "timeout"
  | "unavailable"
  | "response";

type Result =
  | { status: "ok"; data: unknown }
  | { status: "http"; code: number }
  | { status: "timeout" | "unavailable" | "response" };

function httpFailure(status: number): Exclude<DecisionCheck, "ok"> {
  switch (status) {
    case 400:
    case 401:
      return "invalid";
    case 403:
      return "denied";
    case 404:
      return "model";
    case 408:
    case 504:
      return "timeout";
    case 429:
      return "quota";
    default:
      return "unavailable";
  }
}

// Both calls are single-use. Bound transport and parsing even if abort is ignored.
async function requestDecision(
  key: string,
  body: string,
  timeoutMs: number
): Promise<Result> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  const timeout = new Promise<Result>(resolve => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ status: "timeout" });
    }, timeoutMs);
  });
  const request = async (): Promise<Result> => {
    const response = await fetch(ENDPOINT, {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": key,
      },
      body,
      signal: controller.signal,
    });
    if (!response.ok) return { status: "http", code: response.status };
    try {
      return { status: "ok", data: await response.json() };
    } catch {
      return { status: "response" };
    }
  };
  try {
    return await Promise.race([request(), timeout]);
  } catch {
    return { status: controller.signal.aborted ? "timeout" : "unavailable" };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function answersOf(data: unknown) {
  return record(data) &&
    !data.error &&
    !data.refusal &&
    !data.promptFeedback &&
    record(data.answers)
    ? data.answers
    : null;
}

function validNoul(answer: unknown): answer is { noul: number } {
  return (
    record(answer) &&
    answer.type === "noul" &&
    !answer.refusal &&
    !answer.error &&
    probability(answer.noul) &&
    (answer.confidence === undefined ||
      (probability(answer.confidence) &&
        Math.abs(answer.confidence - Math.max(answer.noul, 1 - answer.noul)) <=
          0.001))
  );
}

/** Explicit connection check. No market, user, or saved round data is accepted. */
export async function testDecision(apiKey: string): Promise<DecisionCheck> {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!key || /[^!-~]/.test(key)) return "invalid";
  const result = await requestDecision(
    key,
    JSON.stringify({
      model: MODEL,
      input: "A blue circle.",
      questions: {
        color: {
          type: "choice",
          instructions: "What color is the shape?",
          criteria: { blue: "Blue.", red: "Red." },
        },
        circle: { type: "noul", instructions: "Is the shape a circle?" },
      },
    }),
    TEST_TIMEOUT_MS
  );
  if (result.status === "http") return httpFailure(result.code);
  if (result.status !== "ok") return result.status;
  const answers = answersOf(result.data);
  const color = answers?.color;
  if (
    !validNoul(answers?.circle) ||
    !record(color) ||
    color.type !== "choice" ||
    color.error ||
    color.refusal ||
    (color.choice !== "blue" && color.choice !== "red")
  )
    return "response";
  const p = color.probabilities;
  if (
    !record(p) ||
    Object.keys(p).length !== 2 ||
    !probability(p.red) ||
    !probability(p.blue) ||
    Math.abs(p.red + p.blue - 1) > 0.001 ||
    p[color.choice] !== Math.max(p.red, p.blue) ||
    (color.confidence !== undefined &&
      (!probability(color.confidence) ||
        Math.abs(color.confidence - Math.max(p.red, p.blue)) > 0.001))
  )
    return "response";
  return "ok";
}

function evaluate(data: unknown): Pick<Decision, "status" | "confidence"> {
  const fail = { status: "error", confidence: null } as const;
  const answers = answersOf(data);
  if (!answers) return fail;
  const direction = answers.direction;
  const risk = answers.high_risk;
  if (
    !record(direction) ||
    direction.type !== "choice" ||
    direction.refusal ||
    direction.error
  )
    return fail;
  if (
    typeof direction.choice !== "string" ||
    !["support", "conflict", "uncertain"].includes(direction.choice)
  )
    return fail;

  // Preserve Google's actual winning-option probability (never invent a percentage).
  let confidence: number | null = null;
  if (direction.confidence !== undefined) {
    if (!probability(direction.confidence)) return fail;
    confidence = direction.confidence;
  }
  if (direction.probabilities !== undefined) {
    const p = direction.probabilities;
    if (
      !record(p) ||
      Object.keys(p).length !== 3 ||
      !probability(p.support) ||
      !probability(p.conflict) ||
      !probability(p.uncertain)
    )
      return fail;
    const chosen = p[String(direction.choice)] as number;
    if (
      Math.abs(p.support + p.conflict + p.uncertain - 1) > 0.001 ||
      chosen < Math.max(p.support, p.conflict, p.uncertain) ||
      (confidence !== null && Math.abs(confidence - chosen) > 0.001)
    )
      return fail;
    confidence = chosen;
    // An exact tie is not evidence to pass, even if the API breaks it alphabetically.
    if (Object.values(p).filter(value => value === chosen).length > 1) {
      return { status: "uncertain", confidence };
    }
  }
  if (!validNoul(risk)) return { status: "error", confidence };
  // Independent veto: uncertain risk is never treated as acceptable risk.
  if (risk.noul >= MAX_RISK) return { status: "highRisk", confidence };
  if (direction.choice === "conflict")
    return { status: "conflict", confidence };
  if (
    direction.choice === "uncertain" ||
    confidence === null ||
    confidence < MIN_SUPPORT
  ) {
    return { status: "uncertain", confidence };
  }
  return { status: "support", confidence };
}

/** Caller owns owner authorization, explicit one-shot intent, locking and deduplication. */
export async function decide(
  round: Opening,
  apiKey?: string
): Promise<Decision> {
  const started = Date.now();
  const finish = (
    status: Decision["status"],
    confidence: number | null = null
  ): Decision => ({
    status,
    confidence,
    at: Math.floor(Date.now() / 1000),
    latency: Math.max(0, Date.now() - started),
  });
  try {
    const key = (
      apiKey ??
      (typeof process !== "undefined" ? process.env.GEMINI_API_KEY : undefined)
    )?.trim();
    if (!key) return finish("error");
    // Only frozen opening numbers. Do not spread/serialize round, picks, timestamps,
    // prices, modes, review, settlement, result, source or any unknown attached fields.
    // Supports v2.4.0 / v2.3.0 / v2.2.0 / v2.1.0 (10 features), v2.0.0 (9 features) and legacy v1.12.0 (12 features).
    const featureCount = Array.isArray(round?.features)
      ? round.features.length
      : -1;
    if (
      !round ||
      !finite(round.z) ||
      !finite(round.slow) ||
      !finite(round.correction) ||
      !finite(round.score) ||
      (featureCount !== 10 && featureCount !== 9 && featureCount !== 12)
    ) {
      return finish("error");
    }
    const features: number[] = [];
    for (let i = 0; i < featureCount; i++) {
      const value = round.features[i];
      if (!finite(value)) return finish("error");
      features.push(value);
    }
    if (round.z === 0) return finish("uncertain");
    const featureSpec =
      featureCount === 10
        ? "hybrid GK+CC TWAP Z, physics volatility-floor Z, midpoint TWAP offset (HL2), aligned candle body, opposing rejection wick ratio, 15m sign-flip choppiness, log relative volume, 15m breakout shock, moving-average difference, one-hour momentum"
        : featureCount === 9
          ? "absolute Z (CC), hybrid GK+CC TWAP Z, log start deviation (bp), aligned candle body, opposing rejection wick ratio, log fast/ATR14 cleanliness, log relative volume, moving-average difference, one-hour momentum"
          : "absolute Z, start deviation (bp), aligned candle body, close location, log relative volume, fast/slow volatility ratio, directional RSI, moving-average difference, Bollinger position, five-minute momentum, relative ATR, one-hour momentum";
    const input = JSON.stringify({
      direction: round.z > 0 ? 1 : -1,
      z: round.z,
      slow: round.slow,
      correction: round.correction,
      score: round.score,
      features,
    });
    const body = JSON.stringify({
      model: MODEL,
      input,
      questions: {
        direction: {
          type: "choice",
          instructions:
            "Review only the supplied frozen BTC five-minute opening numbers. direction is the original upward (1) or downward (-1) direction from the sign of z. Evaluate directional evidence, not future outcomes or a win rate. features in order: " +
            featureSpec +
            ". Do not infer missing facts. Select uncertain if evidence is insufficient.",
          criteria: {
            support:
              "The opening features clearly support the original direction.",
            conflict:
              "The opening features contradict the original direction; never recommend switching direction.",
            uncertain:
              "Evidence is weak, mixed, ambiguous or insufficient to support the original direction.",
          },
        },
        high_risk: {
          type: "noul",
          instructions:
            "Independently assess whether the supplied opening features indicate elevated risk or insufficient evidence to consider risk acceptable. Do not assume any later prices or outcomes. This is a risk check, not a probability of profit.",
          criteria: {
            true_description:
              "Elevated volatility, contradictory or unstable features, outliers, or insufficient evidence that risk is acceptable.",
            false_description:
              "The supplied features provide clear evidence that risk is acceptable without elevated-risk signals.",
          },
        },
      },
    });
    const result = await requestDecision(key, body, TIMEOUT_MS);
    if (result.status !== "ok")
      return finish(result.status === "timeout" ? "timeout" : "error");
    const decision = evaluate(result.data);
    return finish(decision.status, decision.confidence);
  } catch {
    return finish("error");
  }
}

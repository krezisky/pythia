/**
 * Decision-model client: typed questions in, probabilities out.
 *
 * Speaks the System One protocol (`POST <baseUrl>/systemone`), used by
 * TypeSafe's Jev and by OpenRouter's `typesafe/jev-*` models. Public types use
 * `bool`, like pi's classifier API; `bool` maps to the wire-level `noul` type.
 */

export type ClassifierQuestion =
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] }
  | { type: "bool"; instructions: string; criteria: { true: string; false: string } };

export type ClassifierAnswer =
  | { type: "choice"; choice: string; probabilities: Record<string, number>; confidence: number }
  | { type: "score"; score: number; confidence: number }
  | { type: "bool"; probability: number };

export interface ClassifierOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface ClassifyOptions extends ClassifierOptions {
  state: Record<string, unknown> | string;
  questions: Record<string, ClassifierQuestion>;
}

export interface ClassifyResult {
  /** Answers keyed by question id, in the same shape as the questions asked. */
  answers: Record<string, ClassifierAnswer>;
  usage?: { inputTokens: number; outputTokens: number };
}

const REQUEST_TIMEOUT_MS = 60_000;
const MAX_RETRIES = 2;
const RETRYABLE_STATUS = new Set([408, 409, 429, 500, 502, 503, 504]);

/** Calls a System One classification endpoint, with retries and strict response parsing. */
export async function classify(opts: ClassifyOptions): Promise<ClassifyResult> {
  const url = `${opts.baseUrl.replace(/\/+$/, "")}/systemone`;
  const body = JSON.stringify({
    model: opts.model,
    state: opts.state,
    questions: wireQuestions(opts.questions),
  });

  let lastError: unknown;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      await sleep(1000 * 2 ** (attempt - 1));
    }

    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${opts.apiKey}`,
        },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      lastError = error;
      continue; // network error or timeout: retry
    }

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      lastError = new Error(
        `Classifier request failed with HTTP ${response.status}: ${truncate(text, 2000)}`,
      );
      if (RETRYABLE_STATUS.has(response.status)) continue;
      throw lastError;
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      lastError = new Error(
        `Classifier returned invalid JSON: ${errorMessage(error)}`,
      );
      continue;
    }
    return parseResult(payload, opts.questions);
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** Maps public `bool` questions to the wire-level `noul` type. */
function wireQuestions(
  questions: Record<string, ClassifierQuestion>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(questions).map(([id, question]) => [
      id,
      question.type === "bool" ? { ...question, type: "noul" } : question,
    ]),
  );
}

function parseResult(
  payload: unknown,
  questions: Record<string, ClassifierQuestion>,
): ClassifyResult {
  if (!isRecord(payload)) {
    throw new Error("Classifier returned an unexpected response");
  }
  if (payload.error !== undefined) {
    const message =
      isRecord(payload.error) && typeof payload.error.message === "string"
        ? payload.error.message
        : JSON.stringify(payload.error);
    throw new Error(`Classifier error: ${message}`);
  }

  const rawAnswers = payload.answers;
  if (!isRecord(rawAnswers)) {
    throw new Error("Classifier response has no answers");
  }

  const answers: Record<string, ClassifierAnswer> = {};
  for (const [id, question] of Object.entries(questions)) {
    answers[id] = parseAnswer(rawAnswers[id], id, question);
  }

  const result: ClassifyResult = { answers };
  const usage = parseUsage(payload.usage);
  if (usage) result.usage = usage;
  return result;
}

function parseAnswer(
  raw: unknown,
  id: string,
  question: ClassifierQuestion,
): ClassifierAnswer {
  if (!isRecord(raw)) {
    throw new Error(`Classifier returned no answer for "${id}"`);
  }

  if (question.type === "choice") {
    if (raw.type !== "choice" || typeof raw.choice !== "string") {
      throw new Error(`Classifier did not return a choice answer for "${id}"`);
    }
    if (!Object.hasOwn(question.criteria, raw.choice)) {
      throw new Error(`Classifier returned unknown choice "${raw.choice}" for "${id}"`);
    }
    if (!isRecord(raw.probabilities)) {
      throw new Error(`Classifier returned invalid probabilities for "${id}"`);
    }
    const probabilities: Record<string, number> = {};
    for (const option of Object.keys(question.criteria)) {
      probabilities[option] = requiredProbability(
        raw.probabilities[option],
        `probability for "${id}".${option}`,
      );
    }
    return {
      type: "choice",
      choice: raw.choice,
      probabilities,
      confidence: requiredProbability(raw.confidence, `confidence for "${id}"`),
    };
  }

  if (question.type === "score") {
    if (raw.type !== "score") {
      throw new Error(`Classifier did not return a score answer for "${id}"`);
    }
    const score = requiredNumber(raw.score, `score for "${id}"`);
    const maxScore = question.criteria.length - 1;
    if (score < 0 || score > maxScore) {
      throw new Error(`Classifier returned out-of-range score for "${id}": ${score}`);
    }
    return {
      type: "score",
      score,
      confidence: requiredProbability(raw.confidence, `confidence for "${id}"`),
    };
  }

  if (raw.type !== "noul") {
    throw new Error(`Classifier did not return a bool (noul) answer for "${id}"`);
  }
  return {
    type: "bool",
    probability: requiredProbability(raw.noul, `probability for "${id}"`),
  };
}

function parseUsage(value: unknown): ClassifyResult["usage"] {
  if (!isRecord(value)) return undefined;
  if (typeof value.input_tokens !== "number" && typeof value.output_tokens !== "number") {
    return undefined;
  }
  return {
    inputTokens: typeof value.input_tokens === "number" ? value.input_tokens : 0,
    outputTokens: typeof value.output_tokens === "number" ? value.output_tokens : 0,
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function requiredNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Classifier returned an invalid ${field}`);
  }
  return value;
}

function requiredProbability(value: unknown, field: string): number {
  const number = requiredNumber(value, field);
  if (number < 0 || number > 1) {
    throw new Error(`Classifier returned out-of-range ${field}: ${number}`);
  }
  return number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface AssistantMessage {
  role: "assistant";
  content: string | null;
  tool_calls?: ToolCall[];
  usage?: Usage;
}

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | AssistantMessage
  | { role: "tool"; tool_call_id: string; content: string };

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: ChatMessage[];
  /** Omitted from the request when absent or empty (e.g. summarization calls). */
  tools?: ToolDefinition[];
  /** Called with each text delta as it streams in. */
  onTextDelta?: (delta: string) => void;
}

export interface ChatResult {
  message: AssistantMessage;
  finishReason: string;
}

interface ToolCallAccumulator {
  id?: string;
  name: string;
  arguments: string;
}

interface CompletionChunk {
  error?: { message?: string };
  usage?: unknown;
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
}

const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_RETRIES = 2;
const RETRYABLE_STATUS = new Set([408, 409, 429, 500, 502, 503, 504]);
const CONTEXT_OVERFLOW_PATTERN =
  /context[ _-]?(?:length|window)|maximum context|too many tokens|prompt is too long|input is too long|exceeds the (?:model'?s )?context|reduce the length of the (?:messages|prompt)/i;

/** An error reported by the provider itself; retrying the same request won't help. */
class NonRetryableError extends Error { }

/**
 * Providers that rejected `stream_options.include_usage`, keyed by base URL.
 * They are retried once without it and remembered for the rest of the process.
 */
const streamUsageRejected = new Set<string>();

/** True when a provider error means the prompt did not fit the model's context window. */
export function isContextOverflowError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return CONTEXT_OVERFLOW_PATTERN.test(message);
}

function requestBody(opts: ChatOptions, includeStreamUsage: boolean): string {
  const payload: Record<string, unknown> = {
    model: opts.model,
    messages: opts.messages,
    stream: true,
  };
  if (includeStreamUsage) {
    payload.stream_options = { include_usage: true };
  }
  if (opts.tools && opts.tools.length > 0) {
    payload.tools = opts.tools;
    payload.tool_choice = "auto";
  }
  return JSON.stringify(payload);
}

/** Parses OpenAI-style usage (snake_case) into the normalized shape. */
function parseUsage(value: unknown): Usage | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const number = (candidate: unknown): number | undefined =>
    typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0
      ? candidate
      : undefined;
  const promptTokens = number(raw.prompt_tokens) ?? 0;
  const completionTokens = number(raw.completion_tokens) ?? 0;
  const totalTokens = number(raw.total_tokens) ?? promptTokens + completionTokens;
  if (totalTokens <= 0) return undefined;
  return { promptTokens, completionTokens, totalTokens };
}

/** Calls an OpenAI-compatible /chat/completions endpoint with streaming and retries. */
export async function chat(opts: ChatOptions): Promise<ChatResult> {
  const url = `${opts.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const includeStreamUsage = () => !streamUsageRejected.has(opts.baseUrl);
  let body = requestBody(opts, includeStreamUsage());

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
      if (
        response.status === 400 &&
        includeStreamUsage() &&
        /stream_options|include_usage/i.test(text)
      ) {
        // Provider does not support streaming usage: retry without it, without
        // counting the failed request as a retry attempt.
        streamUsageRejected.add(opts.baseUrl);
        body = requestBody(opts, false);
        attempt--;
        continue;
      }
      lastError = new Error(
        `LLM request failed with HTTP ${response.status}: ${truncate(text, 2000)}`,
      );
      if (RETRYABLE_STATUS.has(response.status)) continue;
      throw lastError;
    }

    let emitted = false;
    try {
      return await readCompletion(response, (delta) => {
        emitted = true;
        opts.onTextDelta?.(delta);
      });
    } catch (error) {
      lastError = error;
      // Retrying after text was already shown would duplicate output.
      if (error instanceof NonRetryableError || emitted || attempt >= MAX_RETRIES) {
        throw error;
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function readCompletion(
  response: Response,
  onTextDelta: (delta: string) => void,
): Promise<ChatResult> {
  const contentType = response.headers.get("content-type") ?? "";
  // Some proxies ignore stream:true and answer with a plain JSON completion.
  if (!contentType.includes("text/event-stream")) {
    return await readJsonCompletion(response, onTextDelta);
  }
  if (!response.body) {
    throw new Error("LLM response has no body");
  }
  return await readEventStream(response.body, onTextDelta);
}

async function readJsonCompletion(
  response: Response,
  onTextDelta: (delta: string) => void,
): Promise<ChatResult> {
  const data = (await response.json()) as {
    error?: { message?: string };
    usage?: unknown;
    choices?: Array<{
      finish_reason?: string;
      message?: { content?: string | null; tool_calls?: ToolCall[] };
    }>;
  };

  if (data.error) {
    throw new NonRetryableError(
      `LLM error: ${data.error.message ?? JSON.stringify(data.error)}`,
    );
  }

  // We never ask for n > 1, so the first choice is the whole completion.
  const choice = data.choices?.[0];
  if (!choice?.message) {
    throw new Error(`LLM returned no choices: ${truncate(JSON.stringify(data), 2000)}`);
  }

  const content = choice.message.content ?? null;
  if (content) onTextDelta(content);

  return {
    message: buildAssistantMessage(
      content,
      choice.message.tool_calls ?? [],
      parseUsage(data.usage),
    ),
    finishReason: choice.finish_reason ?? "unknown",
  };
}

interface StreamState {
  content: string;
  finishReason: string | null;
  usage?: Usage;
  /** Tool calls still being assembled from stream deltas, keyed by stream index. */
  partialCalls: Map<number, ToolCallAccumulator>;
}

/**
 * Yields the data payload of each SSE event from a chat-completions stream.
 * Stops cleanly on early exit, cancelling the underlying response body.
 */
async function* sseDataEvents(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  let dataLines: string[] = [];

  for await (const line of sseLines(body)) {
    if (line === "") {
      // blank line terminates an SSE event
      const payload = dataLines.join("\n").trim();
      dataLines = [];
      if (payload !== "") yield payload;
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^ /, ""));
    }
    // ":" comments and other SSE fields (event:, id:, retry:) are ignored.
  }

  const trailing = dataLines.join("\n").trim(); // event with no trailing blank line
  if (trailing !== "") yield trailing;
}

/** Splits a response body into lines, handling chunks that cut mid-line. */
async function* sseLines(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  const stripCr = (line: string) =>
    line.endsWith("\r") ? line.slice(0, -1) : line;

  for await (const bytes of body) {
    buffer += decoder.decode(bytes, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      yield stripCr(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
    }
  }
  buffer += decoder.decode();
  if (buffer.length > 0) yield stripCr(buffer);
}

/** Applies one completion chunk to `state` and returns its text delta, if any. */
function applyChunk(state: StreamState, payload: string): string | null {
  let chunk: CompletionChunk;
  try {
    chunk = JSON.parse(payload) as CompletionChunk;
  } catch {
    throw new Error(`Invalid stream chunk: ${truncate(payload, 200)}`);
  }
  if (chunk.error) {
    throw new NonRetryableError(
      `LLM stream error: ${chunk.error.message ?? JSON.stringify(chunk.error)}`,
    );
  }

  const usage = parseUsage(chunk.usage);
  if (usage) state.usage = usage;

  // We never ask for n > 1, so the first choice is the whole completion.
  const choice = chunk.choices?.[0];
  if (!choice) return null;

  const delta = choice.delta;
  if (delta?.content) {
    state.content += delta.content;
  }

  if (delta?.tool_calls) {
    for (const part of delta.tool_calls) {
      const index = part.index ?? 0;
      let acc = state.partialCalls.get(index);
      if (!acc) {
        acc = { name: "", arguments: "" };
        state.partialCalls.set(index, acc);
      }
      if (part.id) acc.id = part.id;
      if (part.function?.name) acc.name += part.function.name;
      if (part.function?.arguments) acc.arguments += part.function.arguments;
    }
  }

  if (choice.finish_reason) {
    state.finishReason = choice.finish_reason;
  }

  return delta?.content || null;
}

async function readEventStream(
  body: ReadableStream<Uint8Array>,
  onTextDelta: (delta: string) => void,
): Promise<ChatResult> {
  const state: StreamState = {
    content: "",
    finishReason: null,
    partialCalls: new Map(),
  };

  for await (const payload of sseDataEvents(body)) {
    if (payload === "[DONE]") break;
    const delta = applyChunk(state, payload);
    if (delta !== null) onTextDelta(delta);
  }

  return {
    message: buildAssistantMessage(
      state.content,
      assembleToolCalls(state.partialCalls),
      state.usage,
    ),
    finishReason: state.finishReason ?? "unknown",
  };
}

function assembleToolCalls(
  partialCalls: Map<number, ToolCallAccumulator>,
): ToolCall[] {
  return [...partialCalls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, acc]) => ({
      id: acc.id || `call_${index}`,
      type: "function" as const,
      function: { name: acc.name, arguments: acc.arguments },
    }));
}

function buildAssistantMessage(
  content: string | null,
  toolCalls: ToolCall[],
  usage?: Usage,
): AssistantMessage {
  const message: AssistantMessage = {
    role: "assistant",
    content: content !== null && content.length > 0 ? content : null,
  };
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls;
  }
  if (usage) {
    message.usage = usage;
  }
  return message;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

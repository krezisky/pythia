export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface AssistantMessage {
  role: "assistant";
  content: string | null;
  tool_calls?: ToolCall[];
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
  tools: ToolDefinition[];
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

/** An error reported by the provider itself; retrying the same request won't help. */
class NonRetryableError extends Error { }

/** Calls an OpenAI-compatible /chat/completions endpoint with streaming and retries. */
export async function chat(opts: ChatOptions): Promise<ChatResult> {
  const url = `${opts.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const body = JSON.stringify({
    model: opts.model,
    messages: opts.messages,
    tools: opts.tools,
    tool_choice: "auto",
    stream: true,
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
    message: buildAssistantMessage(content, choice.message.tool_calls ?? []),
    finishReason: choice.finish_reason ?? "unknown",
  };
}

interface StreamState {
  content: string;
  finishReason: string | null;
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
): AssistantMessage {
  const message: AssistantMessage = {
    role: "assistant",
    content: content !== null && content.length > 0 ? content : null,
  };
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls;
  }
  return message;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

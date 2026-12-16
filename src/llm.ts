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
}

export interface ChatResult {
  message: AssistantMessage;
  finishReason: string;
}

const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_RETRIES = 2;
const RETRYABLE_STATUS = new Set([408, 409, 429, 500, 502, 503, 504]);

/** Calls an OpenAI-compatible /chat/completions endpoint with retries. */
export async function chat(opts: ChatOptions): Promise<ChatResult> {
  const url = `${opts.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const body = JSON.stringify({
    model: opts.model,
    messages: opts.messages,
    tools: opts.tools,
    tool_choice: "auto",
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

    const data = (await response.json()) as {
      choices?: Array<{
        finish_reason?: string;
        message?: {
          content?: string | null;
          tool_calls?: ToolCall[];
        };
      }>;
    };

    const choice = data.choices?.[0];
    if (!choice?.message) {
      throw new Error(`LLM returned no choices: ${truncate(JSON.stringify(data), 2000)}`);
    }

    const message: AssistantMessage = {
      role: "assistant",
      content: choice.message.content ?? null,
    };
    if (choice.message.tool_calls?.length) {
      message.tool_calls = choice.message.tool_calls;
    }

    return { message, finishReason: choice.finish_reason ?? "unknown" };
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

import { chat, type ChatMessage } from "./llm";
import { executeTool, toolDefinitions } from "./tools";

export interface AgentOptions {
  cwd: string;
  model: string;
  baseUrl: string;
  apiKey: string;
  maxSteps?: number;
  onEvent?: (event: AgentEvent) => void;
}

export type AgentEvent =
  | { type: "step"; step: number; maxSteps: number }
  | { type: "text_delta"; delta: string }
  | { type: "text_end"; text: string }
  | { type: "tool_start"; id: string; name: string; args: string }
  | { type: "tool_end"; id: string; name: string; ok: boolean; output: string };

export interface AgentResult {
  text: string;
  steps: number;
  messages: ChatMessage[];
}

const DEFAULT_MAX_STEPS = 20;

export async function runAgent(prompt: string, opts: AgentOptions): Promise<AgentResult> {
  const maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;
  const emit = opts.onEvent ?? (() => {});

  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt(opts.cwd) },
    { role: "user", content: prompt },
  ];

  for (let step = 1; step <= maxSteps; step++) {
    emit({ type: "step", step, maxSteps });

    const { message, finishReason } = await chat({
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
      model: opts.model,
      messages,
      tools: toolDefinitions,
      onTextDelta: (delta) => emit({ type: "text_delta", delta }),
    });
    messages.push(message);

    const text = message.content?.trim() ?? "";
    if (text.length > 0) {
      emit({ type: "text_end", text });
    }

    const toolCalls = message.tool_calls ?? [];
    if (toolCalls.length === 0) {
      if (text.length === 0 && finishReason === "length") {
        throw new Error("The model hit its output limit before producing an answer.");
      }
      return { text, steps: step, messages };
    }

    for (const call of toolCalls) {
      emit({
        type: "tool_start",
        id: call.id,
        name: call.function.name,
        args: call.function.arguments,
      });

      const outcome = await executeTool(call.function.name, call.function.arguments, {
        cwd: opts.cwd,
      });

      emit({
        type: "tool_end",
        id: call.id,
        name: call.function.name,
        ok: !outcome.isError,
        output: outcome.content,
      });

      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: outcome.content,
      });
    }
  }

  throw new Error(`Reached the maximum of ${maxSteps} steps without a final answer.`);
}

function systemPrompt(cwd: string): string {
  return [
    `You are a coding agent working in the directory: ${cwd}`,
    "",
    "You have four tools:",
    "- read: read a text file (optionally an offset/limit line range)",
    "- write: create or overwrite a file",
    "- edit: replace an exact, unique snippet in a file",
    "- bash: run a shell command in the working directory",
    "",
    "Guidelines:",
    "- Inspect files with read before editing them.",
    "- File paths are relative to the working directory.",
    "- Prefer small, focused changes over rewriting whole files.",
    "- After a tool call, use its output to decide the next step.",
    "- When the task is complete, reply with a brief summary and do not call any tools.",
  ].join("\n");
}

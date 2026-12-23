import { readFileSync } from "node:fs";
import path from "node:path";
import type { ClassifierOptions } from "./classifier";
import { guardCommand, type GuardDecision, type GuardVerdict } from "./guard";
import { chat, type ChatMessage } from "./llm";
import { executeTool, toolDefinitions } from "./tools";

export interface SessionOptions {
  cwd: string;
  model: string;
  baseUrl: string;
  apiKey: string;
  maxSteps?: number;
  /** When set, every bash call is checked by this decision model before it runs. */
  classifier?: ClassifierOptions;
}

export type AgentEvent =
  | { type: "step"; step: number; maxSteps: number }
  | { type: "text_delta"; delta: string }
  | { type: "text_end"; text: string }
  | { type: "tool_start"; id: string; name: string; args: string }
  | { type: "tool_end"; id: string; name: string; ok: boolean; output: string }
  | { type: "classifier"; purpose: string; model: string; verdict: GuardVerdict; reason: string; ms: number };

export interface ConfirmRequest {
  /** The exact command that would run. */
  command: string;
  /** The guard's verdict (`confirm`) with the classifier's reason and probabilities. */
  decision: GuardDecision;
}

export interface SendOptions {
  onEvent?: (event: AgentEvent) => void;
  /** Asked when the guard wants the user to approve a bash command; absent means refuse. */
  confirm?: (request: ConfirmRequest) => Promise<boolean>;
}

export interface TurnResult {
  text: string;
  steps: number;
}

const DEFAULT_MAX_STEPS = 20;

/**
 * One conversation with the model. Owns the transcript (system prompt first,
 * then completed turns) and runs a turn at a time: chat, execute tool calls,
 * repeat until the model answers with text.
 *
 * A turn that fails is rolled back, so the transcript only ever contains
 * completed turns and `send()` can simply be called again.
 */
export class Session {
  readonly #options: SessionOptions;
  readonly #maxSteps: number;
  #messages: ChatMessage[];

  constructor(options: SessionOptions) {
    this.#options = options;
    this.#maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
    this.#messages = [{ role: "system", content: systemPrompt(options.cwd) }];
  }

  /**
   * Restores a session from prior turns (without a system prompt). The system
   * prompt is rebuilt from `options.cwd` so restored sessions always use the
   * current tool descriptions and working directory.
   */
  static from(turns: readonly ChatMessage[], options: SessionOptions): Session {
    if (turns.some((message) => message.role === "system")) {
      throw new Error("Session.from() turns must not include a system message");
    }
    const session = new Session(options);
    session.#messages = [session.#messages[0]!, ...turns];
    return session;
  }

  /** Snapshot of the transcript so far: system prompt followed by completed turns. */
  get messages(): readonly ChatMessage[] {
    return this.#messages;
  }

  /** Completed turns only, i.e. the transcript without its leading system prompt. */
  get turns(): readonly ChatMessage[] {
    return this.#messages.slice(1);
  }

  async send(prompt: string, { onEvent, confirm }: SendOptions = {}): Promise<TurnResult> {
    const emit = onEvent ?? (() => {});
    // Built on a copy so a failing turn discards its partial transcript.
    const messages: ChatMessage[] = [...this.#messages, { role: "user", content: prompt }];

    for (let step = 1; step <= this.#maxSteps; step++) {
      emit({ type: "step", step, maxSteps: this.#maxSteps });

      const { message, finishReason } = await chat({
        baseUrl: this.#options.baseUrl,
        apiKey: this.#options.apiKey,
        model: this.#options.model,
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
        this.#messages = messages;
        return { text, steps: step };
      }

      for (const call of toolCalls) {
        emit({
          type: "tool_start",
          id: call.id,
          name: call.function.name,
          args: call.function.arguments,
        });

        // A refused bash call is fed back as a tool error so the model can recover.
        if (call.function.name === "bash" && this.#options.classifier) {
          const command = extractBashCommand(call.function.arguments);
          if (command !== undefined) {
            const startedAt = Date.now();
            const decision = await guardCommand(command, this.#options.classifier);
            emit({
              type: "classifier",
              purpose: "bash-risk",
              model: this.#options.classifier.model,
              verdict: decision.verdict,
              reason: decision.reason,
              ms: Date.now() - startedAt,
            });

            let refusal: string | undefined;
            if (decision.verdict === "confirm" && confirm) {
              if (!(await askForConfirmation(confirm, { command, decision }))) {
                refusal = `Error: user declined to run this command (${decision.reason}). The command was not run; do not retry it unchanged.`;
              }
            } else if (decision.verdict !== "allow") {
              refusal = `Error: bash command blocked (${decision.reason}). The command was not run.`;
            }

            if (refusal !== undefined) {
              emit({ type: "tool_end", id: call.id, name: "bash", ok: false, output: refusal });
              messages.push({ role: "tool", tool_call_id: call.id, content: refusal });
              continue;
            }
          }
        }

        const outcome = await executeTool(call.function.name, call.function.arguments, {
          cwd: this.#options.cwd,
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

    throw new Error(`Reached the maximum of ${this.#maxSteps} steps without a final answer.`);
  }
}

/** Runs the confirm callback; an error counts as declined. */
async function askForConfirmation(
  confirm: (request: ConfirmRequest) => Promise<boolean>,
  request: ConfirmRequest,
): Promise<boolean> {
  try {
    return (await confirm(request)) === true;
  } catch {
    return false;
  }
}

/** The bash command from a tool call's arguments, or undefined if the args are malformed. */
function extractBashCommand(rawArgs: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(rawArgs);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const command = (parsed as Record<string, unknown>).command;
      if (typeof command === "string" && command.length > 0) return command;
    }
  } catch {
    // executeTool reports invalid JSON to the model; there is no command to check.
  }
  return undefined;
}

const PROJECT_INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md"] as const;
const MAX_PROJECT_INSTRUCTIONS_CHARS = 20_000;

interface ProjectInstructions {
  file: string;
  content: string;
}

/**
 * Reads the first existing project instruction file in `cwd` (AGENTS.md, then
 * CLAUDE.md). Missing or unreadable files are ignored, and oversized files are
 * truncated so they cannot crowd out the conversation.
 */
function loadProjectInstructions(cwd: string): ProjectInstructions | undefined {
  for (const file of PROJECT_INSTRUCTION_FILES) {
    let content: string;
    try {
      content = readFileSync(path.join(cwd, file), "utf8").trim();
    } catch {
      continue;
    }
    if (content.length === 0) continue;
    if (content.length > MAX_PROJECT_INSTRUCTIONS_CHARS) {
      const omitted = content.length - MAX_PROJECT_INSTRUCTIONS_CHARS;
      content = `${content.slice(0, MAX_PROJECT_INSTRUCTIONS_CHARS)}\n...[${omitted} chars truncated]`;
    }
    return { file, content };
  }
  return undefined;
}

function systemPrompt(cwd: string): string {
  const lines = [
    `You are a coding agent working in the directory: ${cwd}`,
    "",
    "You have seven tools:",
    "- read: read a text file (optionally an offset/limit line range)",
    "- write: create or overwrite a file",
    "- edit: replace an exact, unique snippet in a file",
    "- bash: run a shell command in the working directory",
    "- grep: search file contents for a pattern",
    "- find: find files matching a glob pattern",
    "- ls: list a directory",
    "",
    "Guidelines:",
    "- Inspect files with read before editing them.",
    "- Prefer find, grep, and ls over bash for searching and listing files.",
    "- File paths are relative to the working directory.",
    "- Prefer small, focused changes over rewriting whole files.",
    "- After a tool call, use its output to decide the next step.",
    "- If a tool call is refused by a safety check, do not retry it unchanged; explain the refusal or choose a safer approach.",
    "- When the task is complete, reply with a brief summary and do not call any tools.",
  ];

  const instructions = loadProjectInstructions(cwd);
  if (instructions) {
    lines.push(
      "",
      `Project instructions (from ${instructions.file}):`,
      instructions.content,
    );
  }

  return lines.join("\n");
}

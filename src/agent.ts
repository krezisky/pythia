import { readFileSync } from "node:fs";
import path from "node:path";
import type { ClassifierOptions } from "./classifier";
import {
  DEFAULT_KEEP_RECENT_TOKENS,
  DEFAULT_RESERVE_TOKENS,
  measureContext,
  planCompaction,
  SUMMARY_PREFIX,
  SUMMARY_SYSTEM_PROMPT,
  summarizerInput,
} from "./context";
import { guardCommand, type GuardDecision, type GuardVerdict } from "./guard";
import { chat, isContextOverflowError, type AssistantMessage, type ChatMessage } from "./llm";
import { DEFAULT_CONTEXT_WINDOW } from "./model-info";
import { executeTool, toolDefinitions } from "./tools";

export interface SessionOptions {
  cwd: string;
  model: string;
  baseUrl: string;
  apiKey: string;
  maxSteps?: number;
  /** Model context window in tokens (use resolveModelInfo to derive it from the model id). */
  contextWindow?: number;
  /** Free context tokens kept below the window before auto-compaction triggers. */
  reserveTokens?: number;
  /** Recent tokens kept verbatim when compacting. */
  keepRecentTokens?: number;
  /** When set, every bash call is checked by this decision model before it runs. */
  classifier?: ClassifierOptions;
}

export type AgentEvent =
  | { type: "step"; step: number; maxSteps: number }
  | { type: "text_delta"; delta: string }
  | { type: "text_end"; text: string }
  | { type: "tool_start"; id: string; name: string; args: string }
  | { type: "tool_end"; id: string; name: string; ok: boolean; output: string }
  | { type: "compaction"; tokensBefore: number; tokensAfter: number; automatic: boolean }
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
  /** True when auto-compaction replaced the prior transcript during this turn. */
  compacted: boolean;
}

export interface CompactionResult {
  /** The assistant summary message that now holds the earlier conversation. */
  summary: string;
  tokensBefore: number;
  tokensAfter: number;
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
  readonly #contextWindow: number;
  readonly #reserveTokens: number;
  readonly #keepRecentTokens: number;
  #messages: ChatMessage[];

  constructor(options: SessionOptions) {
    this.#options = options;
    this.#maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
    this.#contextWindow = options.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
    this.#reserveTokens = options.reserveTokens ?? DEFAULT_RESERVE_TOKENS;
    this.#keepRecentTokens = options.keepRecentTokens ?? DEFAULT_KEEP_RECENT_TOKENS;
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

  /**
   * Summarizes older completed turns into one assistant message, keeping the
   * most recent turns when they fit within the keep-recent budget. Returns null
   * when there is nothing to compact. A failed summarization leaves the session
   * untouched.
   */
  async compact({
    onEvent,
  }: { onEvent?: (event: AgentEvent) => void } = {}): Promise<CompactionResult | null> {
    if (this.turns.length === 0) return null;
    const plan = planCompaction(this.turns, this.#keepRecentTokens);
    if (!plan) return null;
    const tokensBefore = this.#measureTokens(this.#messages);
    const summary = await this.#summarize(plan.toSummarize);
    const compacted: ChatMessage[] = [this.#messages[0]!, summary, ...plan.kept];
    this.#messages = compacted;
    const tokensAfter = this.#measureTokens(compacted);
    const emit = onEvent ?? (() => {});
    emit({
      type: "compaction",
      tokensBefore,
      tokensAfter,
      automatic: false,
    });
    return { summary: summary.content ?? "", tokensBefore, tokensAfter };
  }

  async send(prompt: string, { onEvent, confirm }: SendOptions = {}): Promise<TurnResult> {
    const emit = onEvent ?? (() => {});
    const userMessage: ChatMessage = { role: "user", content: prompt };
    // Built on a copy so a failing turn discards its partial transcript.
    let messages: ChatMessage[] = [...this.#messages, userMessage];
    let currentTurnStart = messages.length - 1;
    let compacted = false;
    let recoveryAttempted = false;

    const measure = (target: readonly ChatMessage[]) =>
      measureContext(target, toolDefinitions).tokens;

    /** Compacts completed turns, leaving the in-flight turn (if any) intact. */
    const compactCompleted = async (keepRecentTokens: number): Promise<boolean> => {
      const completed = messages.slice(1, currentTurnStart);
      if (completed.length === 0) return false;
      const plan = planCompaction(completed, keepRecentTokens);
      if (!plan) return false;
      const tokensBefore = measure(messages);
      const summary = await this.#summarize(plan.toSummarize);
      const inFlight = messages.slice(currentTurnStart);
      messages = [messages[0]!, summary, ...plan.kept, ...inFlight];
      currentTurnStart = 2 + plan.kept.length;
      compacted = true;
      emit({
        type: "compaction",
        tokensBefore,
        tokensAfter: measure(messages),
        automatic: true,
      });
      return true;
    };

    /** Compacts if the transcript is over budget. */
    const manageContext = async (keepRecentTokens: number): Promise<void> => {
      if (measure(messages) > this.#contextWindow - this.#reserveTokens) {
        await compactCompleted(keepRecentTokens);
      }
    };

    await manageContext(this.#keepRecentTokens);

    for (let step = 1; step <= this.#maxSteps; step++) {
      emit({ type: "step", step, maxSteps: this.#maxSteps });

      if (step > 1) {
        await manageContext(this.#keepRecentTokens);
      }

      let response: { message: AssistantMessage; finishReason: string } | undefined;
      while (!response) {
        try {
          const candidate = await chat({
            baseUrl: this.#options.baseUrl,
            apiKey: this.#options.apiKey,
            model: this.#options.model,
            messages,
            tools: toolDefinitions,
            onTextDelta: (delta) => emit({ type: "text_delta", delta }),
          });
          const candidateText = candidate.message.content?.trim() ?? "";
          const candidateCalls = candidate.message.tool_calls ?? [];
          if (
            candidateCalls.length === 0 &&
            candidateText.length === 0 &&
            candidate.finishReason === "length"
          ) {
            if (!recoveryAttempted) {
              recoveryAttempted = true;
              if (await compactCompleted(0)) continue;
            }
            throw new Error("The model hit its output limit before producing an answer.");
          }
          response = candidate;
        } catch (error) {
          if (!recoveryAttempted && isContextOverflowError(error)) {
            recoveryAttempted = true;
            if (await compactCompleted(0)) continue;
          }
          throw error;
        }
      }

      const { message } = response;
      const text = message.content?.trim() ?? "";
      const toolCalls = message.tool_calls ?? [];
      messages.push(message);
      if (text.length > 0) {
        emit({ type: "text_end", text });
      }

      if (toolCalls.length === 0) {
        this.#messages = messages;
        return { text, steps: step, compacted };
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

  #measureTokens(messages: readonly ChatMessage[]): number {
    return measureContext(messages, toolDefinitions).tokens;
  }

  /** Asks the chat model to summarize `messages` into one assistant message. */
  async #summarize(messages: readonly ChatMessage[]): Promise<AssistantMessage> {
    const request: ChatMessage[] = [
      { role: "system", content: SUMMARY_SYSTEM_PROMPT },
      ...summarizerInput(messages),
      { role: "user", content: "Write or update the summary of the conversation so far." },
    ];
    const { message } = await chat({
      baseUrl: this.#options.baseUrl,
      apiKey: this.#options.apiKey,
      model: this.#options.model,
      messages: request,
    });
    const text = message.content?.trim() ?? "";
    if (text.length === 0) {
      throw new Error("Context compaction failed: the model returned an empty summary.");
    }
    return { role: "assistant", content: `${SUMMARY_PREFIX}${text}` };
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

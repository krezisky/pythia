import type { ChatMessage, ToolDefinition } from "./llm";

/** Free context tokens kept below the model window before auto-compaction triggers. */
export const DEFAULT_RESERVE_TOKENS = 16_384;

/** Recent tokens kept unsummarized when compacting. */
export const DEFAULT_KEEP_RECENT_TOKENS = 20_000;

/** Cap for tool outputs when building the transcript sent to the summarizer. */
export const MAX_SUMMARY_TOOL_OUTPUT_CHARS = 4_000;

/** Prefix placed on the assistant message that replaces a compacted transcript. */
export const SUMMARY_PREFIX = "Summary of the conversation so far:\n\n";

export const SUMMARY_SYSTEM_PROMPT = [
  "You are compacting a coding agent's conversation to free context space.",
  "Write a concise summary of the conversation so far that preserves:",
  "- the user's goal and constraints,",
  "- decisions made and why,",
  "- files read or changed (with paths) and commands run (with important results),",
  "- any unfinished work, open questions, or next steps.",
  "If the conversation begins with an earlier summary, preserve its important",
  "details and merge in new progress instead of dropping them.",
  "Do not call tools or ask questions. Reply with the summary text only.",
].join("\n");

const CHARS_PER_TOKEN = 4;
const MESSAGE_OVERHEAD_TOKENS = 4;

export interface ContextMeasurement {
  tokens: number;
  /** "usage" when derived from provider token usage, "estimate" when chars/4 only. */
  source: "usage" | "estimate";
}

/**
 * Rough token estimate for a list of messages: characters / 4 plus a fixed
 * per-message overhead (and tool-call ids, names, and argument text). Tool
 * definitions are counted once when supplied. Meant for budget checks, not billing.
 */
function estimateTokens(
  messages: readonly ChatMessage[],
  tools?: readonly ToolDefinition[],
): number {
  let chars = 0;
  for (const message of messages) {
    if (typeof message.content === "string") chars += message.content.length;
    if (message.role === "assistant" && message.tool_calls) {
      for (const call of message.tool_calls) {
        chars += call.id.length + call.function.name.length + call.function.arguments.length;
      }
    }
  }
  if (tools && tools.length > 0) {
    chars += JSON.stringify(tools).length;
  }
  return Math.ceil(chars / CHARS_PER_TOKEN) + messages.length * MESSAGE_OVERHEAD_TOKENS;
}

/**
 * Measures context size the way the provider will see it. Uses the last
 * assistant message's real usage (prompt + completion) plus estimates for any
 * messages after it; falls back to estimating every message when no usable
 * usage is present (fresh or resumed sessions, right after compaction).
 */
export function measureContext(
  messages: readonly ChatMessage[],
  tools?: readonly ToolDefinition[],
): ContextMeasurement {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === "assistant" && message.usage) {
      const { promptTokens, completionTokens, totalTokens } = message.usage;
      const usageTokens = totalTokens > 0 ? totalTokens : promptTokens + completionTokens;
      if (usageTokens > 0) {
        return {
          tokens: usageTokens + estimateTokens(messages.slice(i + 1)),
          source: "usage",
        };
      }
    }
  }
  return { tokens: estimateTokens(messages, tools), source: "estimate" };
}

function isCompactionSummary(message: ChatMessage): boolean {
  return (
    message.role === "assistant" &&
    typeof message.content === "string" &&
    message.content.startsWith(SUMMARY_PREFIX)
  );
}

export interface CompactionPlan {
  /** Older turns handed to the summarizer. */
  toSummarize: ChatMessage[];
  /** Recent complete turns kept verbatim after the new summary. */
  kept: ChatMessage[];
}

/**
 * Splits completed turns into a prefix to summarize and recent turns to keep.
 * Cuts only at user-message boundaries so assistant tool calls always stay with
 * their tool results. `keepRecentTokens <= 0` summarizes everything (used for
 * aggressive overflow recovery). Returns null when there is nothing to compact.
 */
export function planCompaction(
  turns: readonly ChatMessage[],
  keepRecentTokens: number,
): CompactionPlan | null {
  if (turns.length === 0) return null;
  if (turns.length === 1 && isCompactionSummary(turns[0]!)) return null;

  if (keepRecentTokens <= 0) {
    return { toSummarize: [...turns], kept: [] };
  }

  const userStarts: number[] = [];
  for (let i = 0; i < turns.length; i++) {
    if (turns[i]?.role === "user") userStarts.push(i);
  }
  if (userStarts.length === 0) {
    return { toSummarize: [...turns], kept: [] };
  }

  let accumulated = 0;
  let cutIndex: number | null = null;
  for (let i = userStarts.length - 1; i >= 0; i--) {
    const start = userStarts[i]!;
    const end = i + 1 < userStarts.length ? userStarts[i + 1]! : turns.length;
    accumulated += estimateTokens(turns.slice(start, end));
    if (accumulated >= keepRecentTokens) {
      cutIndex = start;
      break;
    }
  }

  if (cutIndex !== null && cutIndex > 0) {
    const toSummarize = turns.slice(0, cutIndex);
    const onlyPreviousSummary =
      toSummarize.length === 1 && isCompactionSummary(toSummarize[0]!);
    if (!onlyPreviousSummary) {
      return { toSummarize, kept: turns.slice(cutIndex) };
    }
  }

  // The transcript fits within the recent budget, or only a lone earlier
  // summary precedes the kept turns: summarize everything into one summary.
  return { toSummarize: [...turns], kept: [] };
}

/**
 * The transcript as input to the summarizer: every tool output is capped so a
 * transcript full of large outputs still fits in the summarization request.
 */
export function summarizerInput(turns: readonly ChatMessage[]): ChatMessage[] {
  return turns.map((message) => {
    if (message.role !== "tool") return message;
    if (message.content.length <= MAX_SUMMARY_TOOL_OUTPUT_CHARS) return message;
    const omitted = message.content.length - MAX_SUMMARY_TOOL_OUTPUT_CHARS;
    return {
      ...message,
      content: `${message.content.slice(0, MAX_SUMMARY_TOOL_OUTPUT_CHARS)}\n...[old tool output truncated: ${omitted} chars omitted]`,
    };
  });
}

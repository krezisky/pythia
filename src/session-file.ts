import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ChatMessage, ToolCall, Usage } from "./llm";

const SESSION_FILE_VERSION = 1;

interface SessionHeader {
  type: "session";
  version: number;
  cwd: string;
  createdAt: string;
}

interface LoadedSessionFile {
  cwd: string;
  /** Completed turns only: no system prompt, no partial trailing turn. */
  turns: ChatMessage[];
}

export interface OpenSessionFileOptions {
  /** Working directory requested for this run. */
  cwd: string;
  /** Reject a session file whose stored cwd differs instead of using the stored one. */
  cwdExplicit?: boolean;
}

/**
 * Append-only JSONL transcript for one session. Owns the file header and the
 * count of already-persisted turns, so callers only hand it the current turns
 * after a successful turn and it appends the difference.
 */
export class SessionFile {
  readonly #path: string;
  readonly #cwd: string;
  #headerWritten: boolean;
  #persistedTurns: number;

  private constructor(path: string, cwd: string, headerWritten: boolean, persistedTurns: number) {
    this.#path = path;
    this.#cwd = cwd;
    this.#headerWritten = headerWritten;
    this.#persistedTurns = persistedTurns;
  }

  /**
   * Opens an existing session file (restoring its completed turns) or prepares
   * a new one. A new file is only created on disk by the first `save()`.
   */
  static async open(
    filePath: string,
    options: OpenSessionFileOptions,
  ): Promise<{ file: SessionFile; cwd: string; turns: ChatMessage[] }> {
    const loaded = await readSessionFile(filePath);
    if (!loaded) {
      return {
        file: new SessionFile(filePath, options.cwd, false, 0),
        cwd: options.cwd,
        turns: [],
      };
    }

    if (options.cwdExplicit && options.cwd !== loaded.cwd) {
      throw new Error(
        `Session was created in ${loaded.cwd}; pass --cwd ${loaded.cwd} or choose another --session file.`,
      );
    }

    return {
      file: new SessionFile(filePath, loaded.cwd, true, loaded.turns.length),
      cwd: loaded.cwd,
      turns: loaded.turns,
    };
  }

  /** Working directory the session was created in. */
  get cwd(): string {
    return this.#cwd;
  }

  /**
   * Appends turns not yet on disk. Call only after a turn succeeds. When
   * `compacted` is set, `turns` replaced the prior transcript and must start
   * with the assistant summary message: a compaction record is appended (so
   * replaying the log drops everything before it), followed by the rest of
   * `turns`.
   */
  async save(
    turns: readonly ChatMessage[],
    { compacted = false }: { compacted?: boolean } = {},
  ): Promise<void> {
    let records: string;
    if (compacted) {
      const summary = turns[0];
      if (summary?.role !== "assistant" || typeof summary.content !== "string") {
        throw new Error("A compacted save must start with an assistant summary message");
      }
      records =
        `${JSON.stringify({ type: "compaction", summary: summary.content })}\n` +
        formatMessageRecords(turns.slice(1));
    } else {
      const added = turns.slice(this.#persistedTurns);
      if (added.length === 0) return;
      records = formatMessageRecords(added);
    }

    // Format first so an invalid turn (e.g. a system message) is rejected
    // before anything touches the file.
    if (!this.#headerWritten) {
      await mkdir(path.dirname(this.#path), { recursive: true });
      await writeFile(this.#path, formatSessionHeader(this.#cwd), "utf8");
      this.#headerWritten = true;
    }
    await appendFile(this.#path, records, "utf8");
    this.#persistedTurns = turns.length;
  }
}

/** Reads and validates a session file. Returns null if the file does not exist or is empty. */
async function readSessionFile(filePath: string): Promise<LoadedSessionFile | null> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (text.trim().length === 0) return null;
  return parseSessionFile(text);
}

/**
 * Parses a session file written by `formatSessionHeader` / `formatMessageRecords`.
 *
 * The file is an append-only log: a header line followed by typed entry lines.
 * A truncated final line (crash mid-append) is ignored, and a trailing partial
 * turn (records after the last completed assistant answer) is dropped. Unknown
 * entry types are ignored so newer files stay readable.
 */
function parseSessionFile(text: string): LoadedSessionFile {
  const lines = text.split("\n");
  let header: SessionHeader | undefined;
  let messages: ChatMessage[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) continue;

    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      // Treat an unparsable line as a truncated final line from an interrupted append.
      break;
    }

    if (!header) {
      if (
        !isObject(entry) ||
        entry.type !== "session" ||
        typeof entry.version !== "number" ||
        typeof entry.cwd !== "string" ||
        typeof entry.createdAt !== "string"
      ) {
        throw new Error("Invalid session file: missing session header");
      }
      if (entry.version !== SESSION_FILE_VERSION) {
        throw new Error(
          `Unsupported session file version: ${entry.version} (expected ${SESSION_FILE_VERSION})`,
        );
      }
      header = {
        type: "session",
        version: entry.version,
        cwd: entry.cwd,
        createdAt: entry.createdAt,
      };
      continue;
    }

    if (!isObject(entry) || typeof entry.type !== "string") {
      throw new Error("Invalid entry in session file");
    }
    if (entry.type === "message") {
      messages.push(parseMessage(entry));
    } else if (entry.type === "compaction") {
      // A compaction record supersedes everything before it.
      messages = [parseCompaction(entry)];
    }
    // Other entry types (usage, ...) are ignored for now.
  }

  if (!header) {
    throw new Error("Invalid session file: missing session header");
  }

  // A turn is only committed to memory once the model gives a final answer, so
  // anything after the last such answer is a partial turn from an interrupted run.
  let lastComplete = -1;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (message && isCompleteTurn(message)) lastComplete = i;
  }
  const turns = lastComplete === -1 ? [] : messages.slice(0, lastComplete + 1);

  return { cwd: header.cwd, turns };
}

function parseCompaction(value: unknown): ChatMessage {
  if (!isObject(value) || typeof value.summary !== "string") {
    throw new Error("Invalid compaction entry in session file");
  }
  return { role: "assistant", content: value.summary };
}

function parseMessage(value: unknown): ChatMessage {
  if (!isObject(value)) throw new Error("Invalid message entry in session file");
  const { role } = value;

  if (role === "system") {
    throw new Error("Session file must not contain a system message");
  }

  if (role === "user") {
    if (typeof value.content !== "string") throw new Error("Invalid user message in session file");
    return { role: "user", content: value.content };
  }

  if (role === "assistant") {
    const content = value.content;
    if (content !== null && typeof content !== "string") {
      throw new Error("Invalid assistant message in session file");
    }
    if (value.tool_calls !== undefined && !Array.isArray(value.tool_calls)) {
      throw new Error("Invalid tool calls in session file");
    }
    const toolCalls = value.tool_calls?.map(parseToolCall);
    const usage = value.usage === undefined ? undefined : parseUsage(value.usage);
    return {
      role: "assistant",
      content,
      ...(toolCalls === undefined ? {} : { tool_calls: toolCalls }),
      ...(usage === undefined ? {} : { usage }),
    };
  }

  if (role === "tool") {
    if (typeof value.tool_call_id !== "string" || typeof value.content !== "string") {
      throw new Error("Invalid tool message in session file");
    }
    return { role: "tool", tool_call_id: value.tool_call_id, content: value.content };
  }

  throw new Error("Invalid message role in session file");
}

function parseUsage(value: unknown): Usage {
  if (!isObject(value)) throw new Error("Invalid usage in session file");
  const { promptTokens, completionTokens, totalTokens } = value;
  const isCount = (candidate: unknown): candidate is number =>
    typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0;
  if (!isCount(promptTokens) || !isCount(completionTokens) || !isCount(totalTokens)) {
    throw new Error("Invalid usage in session file");
  }
  return { promptTokens, completionTokens, totalTokens };
}

function parseToolCall(value: unknown): ToolCall {
  if (!isObject(value)) throw new Error("Invalid tool call in session file");
  const { id, type, function: fn } = value;
  if (typeof id !== "string" || type !== "function" || !isObject(fn)) {
    throw new Error("Invalid tool call in session file");
  }
  const { name, arguments: args } = fn;
  if (typeof name !== "string" || typeof args !== "string") {
    throw new Error("Invalid tool call in session file");
  }
  return { id, type: "function", function: { name, arguments: args } };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isCompleteTurn = (message: ChatMessage): boolean =>
  message.role === "assistant" && (message.tool_calls?.length ?? 0) === 0;

function formatMessageRecords(messages: readonly ChatMessage[]): string {
  return messages
    .map((message) => {
      if (message.role === "system") {
        throw new Error("Refusing to persist a system message to a session file");
      }
      return `${JSON.stringify({ type: "message", ...message })}\n`;
    })
    .join("");
}

function formatSessionHeader(cwd: string, createdAt = new Date().toISOString()): string {
  const header: SessionHeader = {
    type: "session",
    version: SESSION_FILE_VERSION,
    cwd,
    createdAt,
  };
  return `${JSON.stringify(header)}\n`;
}

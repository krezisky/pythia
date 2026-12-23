import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ToolDefinition } from "./llm";
import {
  capOutputLines,
  DEFAULT_FIND_LIMIT,
  DEFAULT_GREP_LIMIT,
  OUTPUT_LIMIT_NOTICE,
  searchFind,
  searchGrep,
  type SearchOutput,
} from "./search";

export interface ToolContext {
  cwd: string;
}

export interface ToolOutcome {
  content: string;
  isError: boolean;
}

const MAX_READ_LINES = 2000;
const MAX_READ_CHARS = 50_000;
const MAX_BASH_OUTPUT = 30_000;
const DEFAULT_BASH_TIMEOUT_MS = 30_000;
const MAX_BASH_TIMEOUT_MS = 120_000;
const DEFAULT_LS_LIMIT = 500;

export const toolDefinitions: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "read",
      description:
        "Read a text file. Returns the file with line numbers. Use offset and limit to read a slice of large files.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path to the file, relative to the working directory." },
          offset: { type: "integer", description: "1-based line number to start reading from." },
          limit: { type: "integer", description: "Maximum number of lines to read." },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write",
      description: "Create or overwrite a file with the given content. Parent directories are created automatically.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path to the file, relative to the working directory." },
          content: { type: "string", description: "Full content to write." },
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit",
      description:
        "Replace an exact, unique snippet of text in a file. oldText must match the file contents exactly and occur only once.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path to the file, relative to the working directory." },
          oldText: { type: "string", description: "Exact existing text to replace." },
          newText: { type: "string", description: "Replacement text." },
        },
        required: ["path", "oldText", "newText"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "bash",
      description:
        "Run a shell command with bash in the working directory. Returns combined stdout/stderr, exit code, and errors on timeout.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to run." },
          timeout: {
            type: "integer",
            description: `Timeout in milliseconds (default ${DEFAULT_BASH_TIMEOUT_MS}, max ${MAX_BASH_TIMEOUT_MS}).`,
          },
        },
        required: ["command"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "grep",
      description:
        "Search file contents for a pattern using ripgrep. Returns matching lines with file paths and line numbers. Respects .gitignore inside git repositories. Output is capped at 100 matches or 50KB.",
      parameters: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            description: "Search pattern (regex, or a literal string when literal is true).",
          },
          path: {
            type: "string",
            description: "Directory or file to search, relative to the working directory.",
          },
          glob: {
            type: "string",
            description:
              "Filter files by glob pattern relative to the search directory, e.g. 'src/**/*.ts'. Without '/', e.g. '*.ts', matches file names at any depth.",
          },
          ignoreCase: { type: "boolean", description: "Case-insensitive search (default false)." },
          literal: {
            type: "boolean",
            description: "Treat pattern as a literal string instead of a regex (default false).",
          },
          context: {
            type: "integer",
            description: "Number of lines to show before and after each match (default 0).",
          },
          limit: {
            type: "integer",
            description: `Maximum number of matches to return (default ${DEFAULT_GREP_LIMIT}).`,
          },
        },
        required: ["pattern"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "find",
      description:
        "Search for files by glob pattern using fd. Returns matching paths relative to the working directory. Respects .gitignore. Output is capped at 1000 results or 50KB.",
      parameters: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            description:
              "Glob pattern relative to the search directory, e.g. 'src/**/*.ts'. Without '/', e.g. '*.ts', matches file names at any depth.",
          },
          path: {
            type: "string",
            description: "Directory to search in, relative to the working directory.",
          },
          limit: {
            type: "integer",
            description: `Maximum number of results to return (default ${DEFAULT_FIND_LIMIT}).`,
          },
        },
        required: ["pattern"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ls",
      description:
        "List directory contents. Entries are sorted alphabetically, with a '/' suffix for directories. Includes dotfiles. Output is capped at 500 entries or 50KB.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Directory to list, relative to the working directory.",
          },
          limit: {
            type: "integer",
            description: `Maximum number of entries to return (default ${DEFAULT_LS_LIMIT}).`,
          },
        },
        required: [],
        additionalProperties: false,
      },
    },
  },
];

export async function executeTool(
  name: string,
  rawArgs: string,
  ctx: ToolContext,
): Promise<ToolOutcome> {
  let args: Record<string, unknown>;
  try {
    const parsed: unknown = rawArgs.trim() === "" ? {} : JSON.parse(rawArgs);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("arguments must be a JSON object");
    }
    args = parsed as Record<string, unknown>;
  } catch (error) {
    return { content: `Error: invalid JSON arguments: ${errorMessage(error)}`, isError: true };
  }

  try {
    switch (name) {
      case "read":
        return { content: await runRead(args, ctx), isError: false };
      case "write":
        return { content: await runWrite(args, ctx), isError: false };
      case "edit":
        return { content: await runEdit(args, ctx), isError: false };
      case "bash":
        return await runBash(args, ctx);
      case "grep":
        return { content: await runGrep(args, ctx), isError: false };
      case "find":
        return { content: await runFind(args, ctx), isError: false };
      case "ls":
        return { content: await runLs(args, ctx), isError: false };
      default:
        return { content: `Error: unknown tool "${name}"`, isError: true };
    }
  } catch (error) {
    return { content: `Error: ${errorMessage(error)}`, isError: true };
  }
}

async function runRead(args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
  const target = resolvePath(ctx.cwd, requireString(args, "path"));
  const offset = optionalPositiveInt(args, "offset");
  const limit = optionalPositiveInt(args, "limit");

  const display = displayPath(ctx.cwd, target);
  const info = await statOrThrow(target, display);
  if (info.isDirectory()) {
    throw new Error(`${display} is a directory`);
  }

  const buffer = await readFile(target);
  const sample = buffer.subarray(0, 8000);
  if (sample.includes(0)) {
    throw new Error(`${display} looks like a binary file`);
  }

  const content = buffer.toString("utf8");
  if (content.length === 0) return "[empty file]";

  const lines = content.split(/\r?\n/);
  // A trailing newline is a line terminator, not an extra empty line.
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();

  const start = Math.min(offset ?? 1, lines.length);
  const maxLines = Math.min(limit ?? MAX_READ_LINES, MAX_READ_LINES);

  const selected: string[] = [];
  let usedChars = 0;
  let end = start - 1;
  for (let i = start - 1; i < lines.length && selected.length < maxLines; i++) {
    const line = lines[i] ?? "";
    const cost = line.length + 8; // room for the line-number prefix
    if (selected.length > 0 && usedChars + cost > MAX_READ_CHARS) break;
    selected.push(`${String(i + 1).padStart(String(lines.length).length)}| ${line}`);
    usedChars += cost;
    end = i + 1;
  }

  let output = selected.join("\n");
  if (end < lines.length) {
    output += `\n\n[truncated: showing lines ${start}-${end} of ${lines.length}. Use offset to read further.]`;
  }
  return output;
}

async function runWrite(args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
  const target = resolvePath(ctx.cwd, requireString(args, "path"));
  const content = requireString(args, "content", true);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content, "utf8");
  const bytes = Buffer.byteLength(content, "utf8");
  return `Wrote ${bytes} bytes to ${displayPath(ctx.cwd, target)}`;
}

async function runEdit(args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
  const target = resolvePath(ctx.cwd, requireString(args, "path"));
  const oldText = requireString(args, "oldText");
  const newText = requireString(args, "newText", true);
  if (oldText.length === 0) {
    throw new Error("oldText must not be empty");
  }

  const display = displayPath(ctx.cwd, target);
  const content = await readTextFile(target, display);
  const first = content.indexOf(oldText);
  if (first === -1) {
    throw new Error(`oldText was not found in ${display}`);
  }
  if (content.lastIndexOf(oldText) !== first) {
    const occurrences = content.split(oldText).length - 1;
    throw new Error(
      `oldText occurs ${occurrences} times in ${display}; add surrounding context so it is unique`,
    );
  }

  if (oldText === newText) {
    return `No change: oldText and newText are identical in ${display}`;
  }

  const updated = content.slice(0, first) + newText + content.slice(first + oldText.length);
  await writeFile(target, updated, "utf8");
  return `Edited ${display}: replaced ${oldText.length} chars with ${newText.length} chars`;
}

async function runBash(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const command = requireString(args, "command");
  const timeout = Math.min(
    optionalPositiveInt(args, "timeout") ?? DEFAULT_BASH_TIMEOUT_MS,
    MAX_BASH_TIMEOUT_MS,
  );

  return await new Promise((resolve) => {
    execFile(
      "bash",
      ["-c", command],
      {
        cwd: ctx.cwd,
        timeout,
        maxBuffer: 10 * 1024 * 1024,
        env: process.env,
      },
      (error, stdout, stderr) => {
        const parts: string[] = [];
        if (stdout) parts.push(stdout.replace(/\s+$/, ""));
        if (stderr) parts.push(`[stderr]\n${stderr.replace(/\s+$/, "")}`);
        if (error) {
          const err = error as NodeJS.ErrnoException & {
            killed?: boolean;
            signal?: string | null;
            code?: number | string;
          };
          if (err.killed) {
            parts.push(`[command timed out after ${timeout}ms]`);
          } else if (typeof err.code === "number") {
            parts.push(`[exit code: ${err.code}]`);
          } else {
            parts.push(`[failed: ${err.message}]`);
          }
        }

        const raw = parts.join("\n") || "(no output)";
        const ok = !error;
        resolve({
          content: truncateMiddle(raw, MAX_BASH_OUTPUT),
          isError: !ok,
        });
      },
    );
  });
}

async function runGrep(args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
  const pattern = requireString(args, "pattern");
  const target = resolvePath(ctx.cwd, optionalString(args, "path") ?? ".");
  const display = displayPath(ctx.cwd, target);
  const info = await statPathOrThrow(target, display);

  const result = await searchGrep({
    cwd: ctx.cwd,
    target,
    targetIsDirectory: info.isDirectory(),
    pattern,
    glob: optionalString(args, "glob"),
    ignoreCase: optionalBoolean(args, "ignoreCase"),
    literal: optionalBoolean(args, "literal"),
    context: optionalNonNegativeInt(args, "context") ?? 0,
    limit: optionalPositiveInt(args, "limit") ?? DEFAULT_GREP_LIMIT,
  });
  return formatSearchOutput(result);
}

async function runFind(args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
  const pattern = requireString(args, "pattern");
  const directory = resolvePath(ctx.cwd, optionalString(args, "path") ?? ".");
  const display = displayPath(ctx.cwd, directory);
  const info = await statPathOrThrow(directory, display);
  if (!info.isDirectory()) {
    throw new Error(`not a directory: ${display}`);
  }

  const result = await searchFind({
    cwd: ctx.cwd,
    directory,
    pattern,
    limit: optionalPositiveInt(args, "limit") ?? DEFAULT_FIND_LIMIT,
  });
  return formatSearchOutput(result);
}

async function runLs(args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
  const target = resolvePath(ctx.cwd, optionalString(args, "path") ?? ".");
  const display = displayPath(ctx.cwd, target);
  const info = await statPathOrThrow(target, display);
  if (!info.isDirectory()) {
    throw new Error(`not a directory: ${display}`);
  }
  const limit = optionalPositiveInt(args, "limit") ?? DEFAULT_LS_LIMIT;

  const entries = await readdir(target, { withFileTypes: true });
  entries.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));

  const lines: string[] = [];
  let limitReached = false;
  for (const entry of entries) {
    if (lines.length >= limit) {
      limitReached = true;
      break;
    }
    let isDirectory = entry.isDirectory();
    if (!isDirectory && entry.isSymbolicLink()) {
      try {
        isDirectory = (await stat(path.join(target, entry.name))).isDirectory();
      } catch {
        continue;
      }
    }
    lines.push(isDirectory ? `${entry.name}/` : entry.name);
  }

  if (lines.length === 0) {
    return "(empty directory)";
  }

  const { content, truncated } = capOutputLines(lines);
  const notices: string[] = [];
  if (limitReached) {
    notices.push(`${limit} entries limit reached. Use limit=${limit * 2} for more`);
  }
  if (truncated) notices.push(OUTPUT_LIMIT_NOTICE);
  return formatSearchOutput({ text: content, notices });
}

function formatSearchOutput(result: SearchOutput): string {
  return result.notices.length > 0
    ? `${result.text}\n\n[${result.notices.join(". ")}]`
    : result.text;
}

async function statPathOrThrow(abs: string, display: string) {
  try {
    return await stat(abs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`path not found: ${display}`);
    }
    throw error;
  }
}

async function statOrThrow(abs: string, display: string) {
  try {
    return await stat(abs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`file not found: ${display}`);
    }
    throw error;
  }
}

async function readTextFile(abs: string, display: string): Promise<string> {
  const info = await statOrThrow(abs, display);
  if (info.isDirectory()) {
    throw new Error(`${display} is a directory`);
  }
  return await readFile(abs, "utf8");
}

function resolvePath(cwd: string, input: string): string {
  if (input.length === 0) throw new Error("path must not be empty");
  const abs = path.resolve(cwd, input);
  const rel = path.relative(cwd, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`path "${input}" is outside the working directory (${cwd})`);
  }
  return abs;
}

function displayPath(cwd: string, abs: string): string {
  return path.relative(cwd, abs) || ".";
}

function requireString(
  args: Record<string, unknown>,
  key: string,
  allowEmpty = false,
): string {
  const value = args[key];
  if (typeof value !== "string") {
    throw new Error(`"${key}" must be a string`);
  }
  if (!allowEmpty && value.length === 0) {
    throw new Error(`"${key}" must not be empty`);
  }
  return value;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new Error(`"${key}" must be a string`);
  }
  if (value.length === 0) {
    throw new Error(`"${key}" must not be empty`);
  }
  return value;
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean {
  const value = args[key];
  if (value === undefined || value === null) return false;
  if (typeof value !== "boolean") {
    throw new Error(`"${key}" must be a boolean`);
  }
  return value;
}

function optionalPositiveInt(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`"${key}" must be a positive integer`);
  }
  return value;
}

function optionalNonNegativeInt(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`"${key}" must be a non-negative integer`);
  }
  return value;
}

function truncateMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const omitted = text.length - max;
  const marker = `\n...[${omitted} chars truncated]...\n`;
  const keep = max - marker.length;
  const head = Math.ceil(keep / 2);
  return text.slice(0, head) + marker + text.slice(text.length - (keep - head));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

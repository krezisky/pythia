import { accessSync, constants, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";

export const DEFAULT_GREP_LIMIT = 100;
export const DEFAULT_FIND_LIMIT = 1000;
export const MAX_GREP_LINE_LENGTH = 500;
export const MAX_SEARCH_OUTPUT_BYTES = 50_000;
export const OUTPUT_LIMIT_NOTICE = "50KB output limit reached";

export interface SearchOutput {
  text: string;
  notices: string[];
}

export interface GrepRequest {
  cwd: string;
  /** Absolute path to the file or directory being searched. */
  target: string;
  targetIsDirectory: boolean;
  pattern: string;
  glob?: string;
  ignoreCase?: boolean;
  literal?: boolean;
  context?: number;
  limit?: number;
}

export interface FindRequest {
  cwd: string;
  /** Absolute path of the directory to search. */
  directory: string;
  pattern: string;
  limit?: number;
}

interface RgText {
  text?: string;
  bytes?: string;
}

interface RgEvent {
  type?: string;
  data?: {
    path?: RgText;
    lines?: RgText;
    line_number?: number;
  };
}

export interface GrepCollector {
  accept(line: string): "stop" | void;
  result(): SearchOutput;
}

export interface FindCollector {
  accept(line: string): "stop" | void;
  result(): SearchOutput;
}

interface BinaryRunOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  label: string;
  okExitCodes: readonly number[];
  onLine: (line: string) => "stop" | void;
}

function findBinary(names: readonly string[]): string | undefined {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = path.join(dir, name);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Keep looking.
      }
    }
  }
  return undefined;
}

function displayPath(cwd: string, absolutePath: string): string {
  const rel = path.relative(cwd, absolutePath);
  if (rel === "") return ".";
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join("/");
  }
  return absolutePath;
}

function decodeRgText(data: RgText | undefined): string {
  if (typeof data?.text === "string") return data.text;
  if (typeof data?.bytes === "string") return Buffer.from(data.bytes, "base64").toString("utf8");
  return "";
}

function truncateLine(line: string, maxChars = MAX_GREP_LINE_LENGTH): { text: string; truncated: boolean } {
  if (line.length <= maxChars) return { text: line, truncated: false };
  return { text: `${line.slice(0, maxChars)}... [truncated]`, truncated: true };
}

/** Keep complete lines from the head until the byte cap is reached. */
export function capOutputLines(lines: readonly string[]): { content: string; truncated: boolean } {
  if (lines.length === 0) return { content: "", truncated: false };
  let usedBytes = 0;
  const kept: string[] = [];
  for (const line of lines) {
    const size = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
    if (usedBytes + size > MAX_SEARCH_OUTPUT_BYTES) {
      if (kept.length === 0) {
        return {
          content: Buffer.from(line, "utf8").subarray(0, MAX_SEARCH_OUTPUT_BYTES).toString("utf8"),
          truncated: true,
        };
      }
      return { content: kept.join("\n"), truncated: true };
    }
    kept.push(line);
    usedBytes += size;
  }
  return { content: kept.join("\n"), truncated: false };
}

/**
 * Spawn a binary and feed its stdout lines to `onLine` until it exits or
 * `onLine` returns "stop" (which kills the child). Resolves on an accepted
 * exit code and rejects on spawn errors or unexpected exit codes.
 */
async function runBinaryLines(options: BinaryRunOptions): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const rl = createInterface({ input: child.stdout });

    let stderr = "";
    let settled = false;
    let stopped = false;
    let done = false;

    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      rl.close();
      fn();
    };

    const stop = () => {
      stopped = true;
      done = true;
      if (!child.killed) child.kill();
    };

    rl.on("line", (line) => {
      if (done) return;
      if (options.onLine(line) === "stop") stop();
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error: Error) => {
      settle(() => reject(new Error(`Failed to run ${options.label}: ${error.message}`)));
    });
    child.on("close", (code) => {
      settle(() => {
        const failed = code !== null && !options.okExitCodes.includes(code);
        if (failed || (code === null && !stopped)) {
          const detail =
            stderr.trim() ||
            (code === null
              ? `${options.label} terminated without an exit code`
              : `${options.label} exited with code ${code}`);
          reject(new Error(detail));
          return;
        }
        resolve();
      });
    });
  });
}

export function createGrepCollector(options: {
  cwd: string;
  runCwd: string;
  limit: number;
  context: number;
}): GrepCollector {
  const { cwd, runCwd, limit, context } = options;
  let matchCount = 0;
  let limitHit = false;
  let limitReached = false;
  let trailingContextEnd = 0;
  let lastFile: string | undefined;
  let linesTruncated = false;
  const outputLines: string[] = [];

  const pushLine = (absolutePath: string, lineNumber: number, rawLine: string, isMatch: boolean) => {
    lastFile = absolutePath;
    const rel = displayPath(cwd, absolutePath);
    const sanitized = rawLine.replace(/\r?\n$/, "");
    const { text, truncated } = truncateLine(sanitized);
    if (truncated) linesTruncated = true;
    outputLines.push(isMatch ? `${rel}:${lineNumber}: ${text}` : `${rel}-${lineNumber}- ${text}`);
  };

  return {
    accept(line) {
      if (!line.trim()) return;
      let event: RgEvent;
      try {
        event = JSON.parse(line) as RgEvent;
      } catch {
        return;
      }
      const isMatch = event.type === "match";
      if (!isMatch && event.type !== "context") return;
      const rawPath = decodeRgText(event.data?.path);
      const lineNumber = event.data?.line_number;
      if (!rawPath || typeof lineNumber !== "number") return;

      const absolutePath = path.resolve(runCwd, rawPath);
      const lineText = decodeRgText(event.data?.lines);

      if (!limitHit) {
        pushLine(absolutePath, lineNumber, lineText, isMatch);
        if (!isMatch) return;
        matchCount++;
        if (matchCount >= limit) {
          limitHit = true;
          trailingContextEnd = lineNumber + context;
        }
        return;
      }

      // After the last allowed match, keep only its trailing context window.
      // A later match proves results were cut off; if it lands inside the
      // window show it as context, then stop once the window is exhausted.
      const inWindow = absolutePath === lastFile && lineNumber <= trailingContextEnd;
      if (inWindow) pushLine(absolutePath, lineNumber, lineText, false);
      if (isMatch) limitReached = true;
      if (limitReached && !(inWindow && lineNumber < trailingContextEnd)) return "stop";
    },

    result() {
      if (matchCount === 0) return { text: "No matches found", notices: [] };
      const { content, truncated } = capOutputLines(outputLines);
      const notices: string[] = [];
      if (limitReached) {
        notices.push(`${limit} matches limit reached. Use limit=${limit * 2} for more, or refine pattern`);
      }
      if (truncated) notices.push(OUTPUT_LIMIT_NOTICE);
      if (linesTruncated) {
        notices.push(
          `Some lines truncated to ${MAX_GREP_LINE_LENGTH} chars. Use read tool to see full lines`,
        );
      }
      return { text: content, notices };
    },
  };
}

export async function searchGrep(request: GrepRequest): Promise<SearchOutput> {
  const rg = findBinary(["rg"]);
  if (!rg) {
    throw new Error(
      "ripgrep (rg) is not installed or not on PATH; install ripgrep to use the grep tool",
    );
  }

  const limit = request.limit ?? DEFAULT_GREP_LIMIT;
  const context = request.context ?? 0;
  const args = ["--no-config", "--json", "--line-number", "--color=never", "--hidden"];
  if (request.ignoreCase) args.push("--ignore-case");
  if (request.literal) args.push("--fixed-strings");
  if (request.glob) args.push("--glob", request.glob.replace(/^(!?)(?:\.\/)+/, "$1"));
  if (context > 0) args.push("--context", String(context));
  args.push("--", request.pattern, request.targetIsDirectory ? "." : request.target);

  const runCwd = request.targetIsDirectory ? request.target : request.cwd;
  const collector = createGrepCollector({ cwd: request.cwd, runCwd, limit, context });

  await runBinaryLines({
    command: rg,
    args,
    cwd: runCwd,
    label: "ripgrep",
    okExitCodes: [0, 1],
    onLine: (line) => collector.accept(line),
  });
  return collector.result();
}

function isInsideGitRepo(start: string): boolean {
  let current = start;
  for (;;) {
    if (existsSync(path.join(current, ".git"))) return true;
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

export function createFindCollector(options: {
  cwd: string;
  directory: string;
  limit: number;
}): FindCollector {
  const { cwd, directory, limit } = options;
  let limitReached = false;
  const results: string[] = [];

  return {
    accept(raw) {
      const line = raw.replace(/\r$/, "").trim();
      if (!line) return;
      if (results.length >= limit) {
        limitReached = true;
        return "stop";
      }
      const absolutePath = path.isAbsolute(line) ? line : path.resolve(directory, line);
      results.push(displayPath(cwd, absolutePath));
    },

    result() {
      if (results.length === 0) return { text: "No files found matching pattern", notices: [] };
      const { content, truncated } = capOutputLines([...results].sort());
      const notices: string[] = [];
      if (limitReached) {
        notices.push(`${limit} results limit reached. Use limit=${limit * 2} for more, or refine pattern`);
      }
      if (truncated) notices.push(OUTPUT_LIMIT_NOTICE);
      return { text: content, notices };
    },
  };
}

export async function searchFind(request: FindRequest): Promise<SearchOutput> {
  const fd = findBinary(["fd", "fdfind"]);
  if (!fd) {
    throw new Error("fd is not installed or not on PATH; install fd to use the find tool");
  }

  const limit = request.limit ?? DEFAULT_FIND_LIMIT;
  let pattern = request.pattern.replace(/^(?:\.\/)+/, "");
  const isPathPattern = pattern.includes("/");
  const ignoreCase = pattern === pattern.toLowerCase();
  const isRelativePathPattern = isPathPattern && !path.isAbsolute(pattern);

  const args = ["--color=never", "--hidden"];
  if (!isInsideGitRepo(request.directory)) args.push("--no-require-git");
  args.push("--glob", "--max-results", String(limit + 1));
  if (isPathPattern) args.push("--full-path");
  if (isRelativePathPattern) {
    const root = request.directory.replace(/\/+$/, "").replace(/[\\*?[\]{}]/g, "\\$&");
    pattern = `${root}/${pattern}`;
    if (ignoreCase) args.push("--ignore-case");
  }
  args.push("--", pattern, request.directory);

  const collector = createFindCollector({ cwd: request.cwd, directory: request.directory, limit });
  await runBinaryLines({
    command: fd,
    args,
    cwd: request.cwd,
    label: "fd",
    okExitCodes: [0],
    onLine: (line) => collector.accept(line),
  });
  return collector.result();
}

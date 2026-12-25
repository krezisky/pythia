import { readFileSync } from "node:fs";
import path from "node:path";
import { Session, type ConfirmRequest } from "./agent";
import type { ClassifierOptions } from "./classifier";
import { DEFAULT_KEEP_RECENT_TOKENS, DEFAULT_RESERVE_TOKENS } from "./context";
import { resolveModelInfo } from "./model-info";
import { SessionFile } from "./session-file";
import { createTerminal, type Terminal } from "./terminal";

const DEFAULT_MODEL = "openai/gpt-4o-mini";
const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_MAX_STEPS = 20;

interface CliOptions {
  prompt: string;
  cwd: string;
  cwdExplicit: boolean;
  sessionFile: string | null;
  model: string;
  baseUrl: string;
  maxSteps: number;
  contextWindow: number | null;
  reserveTokens: number;
  keepRecentTokens: number;
  classifierModel: string;
  help: boolean;
}

function positiveInt(name: string, raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function nonNegativeInt(name: string, raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return value;
}

function envInt(
  name: string,
  parse: (name: string, raw: string) => number,
): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return undefined;
  return parse(name, raw.trim());
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    prompt: "",
    cwd: process.cwd(),
    cwdExplicit: false,
    sessionFile: null,
    model: process.env.AGENT_MODEL || process.env.PI_MODEL || DEFAULT_MODEL,
    baseUrl: process.env.AGENT_BASE_URL || process.env.OPENROUTER_BASE_URL || DEFAULT_BASE_URL,
    maxSteps: DEFAULT_MAX_STEPS,
    contextWindow: envInt("AGENT_CONTEXT_WINDOW", positiveInt) ?? null,
    reserveTokens: envInt("AGENT_RESERVE_TOKENS", nonNegativeInt) ?? DEFAULT_RESERVE_TOKENS,
    keepRecentTokens:
      envInt("AGENT_KEEP_RECENT_TOKENS", nonNegativeInt) ?? DEFAULT_KEEP_RECENT_TOKENS,
    classifierModel: process.env.AGENT_CLASSIFIER_MODEL || "",
    help: false,
  };
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`missing value for ${arg}`);
      return value;
    };
    switch (arg) {
      case "-h":
      case "--help":
        options.help = true;
        break;
      case "-C":
      case "--cwd":
        options.cwd = path.resolve(next());
        options.cwdExplicit = true;
        break;
      case "--session":
        options.sessionFile = path.resolve(next());
        break;
      case "-m":
      case "--model":
        options.model = next();
        break;
      case "--base-url":
        options.baseUrl = next();
        break;
      case "--max-steps": {
        const value = Number(next());
        if (!Number.isInteger(value) || value < 1) {
          throw new Error("--max-steps must be a positive integer");
        }
        options.maxSteps = value;
        break;
      }
      case "--context-window":
        options.contextWindow = positiveInt("--context-window", next());
        break;
      case "--reserve-tokens":
        options.reserveTokens = nonNegativeInt("--reserve-tokens", next());
        break;
      case "--keep-recent-tokens":
        options.keepRecentTokens = nonNegativeInt("--keep-recent-tokens", next());
        break;
      case "--classifier-model":
        options.classifierModel = next();
        break;
      case "--":
        positional.push(...argv.slice(i + 1));
        i = argv.length;
        break;
      default:
        if (arg.startsWith("-") && arg !== "-") {
          throw new Error(`unknown option: ${arg}`);
        }
        positional.push(arg);
    }
  }

  options.prompt = positional.join(" ").trim();
  if (!options.prompt && !options.help && !process.stdin.isTTY) {
    options.prompt = readFileSync(0, "utf8").trim();
  }
  return options;
}

function usage(): string {
  return [
    "Usage: npm start -- [options] <prompt>",
    "       npm start -- [options]              (interactive chat when stdin is a TTY)",
    "",
    "The prompt can also be piped via stdin.",
    "",
    "In interactive mode each line is a new turn in the same conversation; /exit (or Ctrl-D) quits",
    "and /compact summarizes the transcript to free context space.",
    "",
    "Options:",
    "  -C, --cwd <dir>        Working directory for tools (default: current directory)",
    "      --session <file>   Persist/restore the transcript as a JSONL session file",
    "  -m, --model <id>       Model id (env: AGENT_MODEL, PI_MODEL)",
    "      --base-url <url>   OpenAI-compatible API base URL (env: AGENT_BASE_URL, OPENROUTER_BASE_URL)",
    "      --max-steps <n>    Maximum agent loop iterations (default: 20)",
    "      --context-window <n>  Context window override in tokens (env: AGENT_CONTEXT_WINDOW)",
    "      --reserve-tokens <n>  Free context tokens before auto-compaction (default: 16384)",
    "      --keep-recent-tokens <n>  Recent tokens kept unsummarized (default: 20000)",
    "      --classifier-model <id>  Decision model for the bash risk guard (env: AGENT_CLASSIFIER_MODEL)",
    "  -h, --help             Show this help",
    "",
    "Environment:",
    "  AGENT_API_KEY / OPENROUTER_API_KEY   API key (required)",
    "  AGENT_CONTEXT_WINDOW                 Context window override in tokens",
    "  AGENT_RESERVE_TOKENS                 Free context tokens before auto-compaction",
    "  AGENT_KEEP_RECENT_TOKENS             Recent tokens kept when compacting",
    "  AGENT_CLASSIFIER_MODEL               Enables the bash risk guard with this decision model",
    "  AGENT_CLASSIFIER_BASE_URL            Classifier base URL (default: chat base URL)",
    "  AGENT_CLASSIFIER_API_KEY             Classifier API key (default: chat API key)",
  ].join("\n");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface OpenedSession {
  session: Session;
  log: SessionFile | null;
}

async function openSession(
  options: CliOptions,
  apiKey: string,
  classifier?: ClassifierOptions,
): Promise<OpenedSession> {
  const buildOptions = (cwd: string) => ({
    cwd,
    model: options.model,
    baseUrl: options.baseUrl,
    apiKey,
    maxSteps: options.maxSteps,
    contextWindow: resolveModelInfo(options.model, {
      contextWindow: options.contextWindow ?? undefined,
    }).contextWindow,
    reserveTokens: options.reserveTokens,
    keepRecentTokens: options.keepRecentTokens,
    classifier,
  });

  if (!options.sessionFile) {
    return { session: new Session(buildOptions(options.cwd)), log: null };
  }

  const { file, cwd, turns } = await SessionFile.open(options.sessionFile, {
    cwd: options.cwd,
    cwdExplicit: options.cwdExplicit,
  });
  return { session: Session.from(turns, buildOptions(cwd)), log: file };
}

async function runOnce(
  options: CliOptions,
  apiKey: string,
  terminal: Terminal,
  classifier?: ClassifierOptions,
): Promise<void> {
  const { session, log } = await openSession(options, apiKey, classifier);
  const result = await session.send(options.prompt, {
    onEvent: (event) => terminal.logEvent(event),
  });
  await log?.save(session.turns, { compacted: result.compacted });
  if (!result.text) {
    terminal.notice("(agent finished without a final text answer)");
  }
}

async function runChat(
  options: CliOptions,
  apiKey: string,
  terminal: Terminal,
  classifier?: ClassifierOptions,
): Promise<void> {
  const confirm = (request: ConfirmRequest): Promise<boolean> =>
    terminal.confirm(`Run this command? ${request.command}  [y/N] `);

  const { session, log } = await openSession(options, apiKey, classifier);

  terminal.notice("Chat mode — /exit, /compact, or Ctrl-D to quit.\n");

  while (true) {
    const line = await terminal.ask(terminal.dim("› "));
    if (line === null) break;

    const input = line.trim();
    if (input === "/exit" || input === "/quit") break;

    if (input === "/compact") {
      try {
        const compacted = await session.compact({
          onEvent: (event) => terminal.logEvent(event),
        });
        if (compacted === null) {
          terminal.notice("Nothing to compact.");
        } else {
          await log?.save(session.turns, { compacted: true });
        }
      } catch (error) {
        terminal.error(errorMessage(error));
      }
      continue;
    }

    if (input.length > 0) {
      try {
        const result = await session.send(input, {
          onEvent: (event) => terminal.logEvent(event),
          confirm,
        });
        await log?.save(session.turns, { compacted: result.compacted });
        if (!result.text) terminal.notice("(no final text answer)");
      } catch (error) {
        // A failed turn (API error, max-steps cutoff) is reported and dropped:
        // the session rolled it back, so the next turn starts from the last good state.
        terminal.error(errorMessage(error));
      }
    }
  }

  terminal.close();
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage());
    return;
  }
  const interactive = !options.prompt && process.stdin.isTTY;
  if (!options.prompt && !interactive) {
    console.error(usage());
    process.exitCode = 1;
    return;
  }

  const apiKey = process.env.AGENT_API_KEY || process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new Error("No API key found. Set AGENT_API_KEY or OPENROUTER_API_KEY.");
  }

  const classifier: ClassifierOptions | undefined = options.classifierModel
    ? {
        model: options.classifierModel,
        baseUrl: process.env.AGENT_CLASSIFIER_BASE_URL || options.baseUrl,
        apiKey: process.env.AGENT_CLASSIFIER_API_KEY || apiKey,
      }
    : undefined;

  const terminal = createTerminal();
  if (interactive) {
    await runChat(options, apiKey, terminal, classifier);
    return;
  }
  await runOnce(options, apiKey, terminal, classifier);
}

main().catch((error: unknown) => {
  console.error(`\nError: ${errorMessage(error)}`);
  process.exitCode = 1;
});

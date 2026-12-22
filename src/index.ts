import { readFileSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { Session, type AgentEvent } from "./agent";
import type { ClassifierOptions } from "./classifier";
import { SessionFile } from "./session-file";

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
  classifierModel: string;
  help: boolean;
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
    "In interactive mode each line is a new turn in the same conversation; /exit (or Ctrl-D) quits.",
    "",
    "Options:",
    "  -C, --cwd <dir>        Working directory for tools (default: current directory)",
    "      --session <file>   Persist/restore the transcript as a JSONL session file",
    "  -m, --model <id>       Model id (env: AGENT_MODEL, PI_MODEL)",
    "      --base-url <url>   OpenAI-compatible API base URL (env: AGENT_BASE_URL, OPENROUTER_BASE_URL)",
    "      --max-steps <n>    Maximum agent loop iterations (default: 20)",
    "      --classifier-model <id>  Decision model for the bash risk guard (env: AGENT_CLASSIFIER_MODEL)",
    "  -h, --help             Show this help",
    "",
    "Environment:",
    "  AGENT_API_KEY / OPENROUTER_API_KEY   API key (required)",
    "  AGENT_CLASSIFIER_MODEL               Enables the bash risk guard with this decision model",
    "  AGENT_CLASSIFIER_BASE_URL            Classifier base URL (default: chat base URL)",
    "  AGENT_CLASSIFIER_API_KEY             Classifier API key (default: chat API key)",
  ].join("\n");
}

const dim = (text: string) => (process.stderr.isTTY ? `\x1b[2m${text}\x1b[0m` : text);
const bold = (text: string) => (process.stderr.isTTY ? `\x1b[1m${text}\x1b[0m` : text);

function createEventLogger(): (event: AgentEvent) => void {
  let atLineStart = true;
  return (event) => {
    switch (event.type) {
      case "step":
        console.error(dim(`\n[step ${event.step}/${event.maxSteps}]`));
        break;
      case "text_delta":
        // Assistant text streams straight to stdout as it arrives.
        process.stdout.write(event.delta);
        atLineStart = event.delta.endsWith("\n");
        break;
      case "text_end":
        if (!atLineStart) process.stdout.write("\n");
        atLineStart = true;
        break;
      case "tool_start": {
        const args = event.args.length > 300 ? `${event.args.slice(0, 300)}…` : event.args;
        console.error(`${bold(`→ ${event.name}`)} ${dim(args)}`);
        break;
      }
      case "tool_end": {
        const lines = event.output.split("\n");
        const preview = lines.slice(0, 12).join("\n");
        const more = lines.length > 12 ? `\n… (${lines.length - 12} more lines)` : "";
        const status = event.ok ? "ok" : "error";
        console.error(dim(`← ${event.name} [${status}]`));
        console.error(
          dim(preview.length > 800 ? `${preview.slice(0, 800)}…` : preview) + more,
        );
        break;
      }
      case "classifier": {
        const verdict = event.allow ? "allow" : "block";
        console.error(dim(`⚖ ${event.purpose} [${verdict}] ${event.reason} (${event.ms}ms)`));
        break;
      }
    }
  };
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
  classifier?: ClassifierOptions,
): Promise<void> {
  const { session, log } = await openSession(options, apiKey, classifier);
  const result = await session.send(options.prompt, { onEvent: createEventLogger() });
  await log?.save(session.turns);
  if (!result.text) {
    console.error("(agent finished without a final text answer)");
  }
}

async function runChat(
  options: CliOptions,
  apiKey: string,
  classifier?: ClassifierOptions,
): Promise<void> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
    terminal: true,
  });
  rl.setPrompt(dim("› "));
  rl.on("SIGINT", () => rl.close());

  const { session, log } = await openSession(options, apiKey, classifier);

  console.error(dim("Chat mode — /exit or Ctrl-D to quit.\n"));
  rl.prompt();

  for await (const line of rl) {
    const prompt = line.trim();
    if (prompt === "/exit" || prompt === "/quit") break;

    if (prompt.length > 0) {
      try {
        const result = await session.send(prompt, { onEvent: createEventLogger() });
        await log?.save(session.turns);
        if (!result.text) console.error(dim("(no final text answer)"));
      } catch (error) {
        // A failed turn (API error, max-steps cutoff) is reported and dropped:
        // the session rolled it back, so the next turn starts from the last good state.
        console.error(`\nError: ${errorMessage(error)}`);
      }
    }

    rl.prompt();
  }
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

  if (interactive) {
    await runChat(options, apiKey, classifier);
    return;
  }
  await runOnce(options, apiKey, classifier);
}

main().catch((error: unknown) => {
  console.error(`\nError: ${errorMessage(error)}`);
  process.exitCode = 1;
});

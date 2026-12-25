import readline from "node:readline";
import type { AgentEvent } from "./agent";

export interface TerminalOptions {
  input?: NodeJS.ReadableStream;
  /** Assistant text stream (stdout). */
  output?: NodeJS.WritableStream;
  /** Progress, prompts and errors (stderr). */
  errorOutput?: NodeJS.WritableStream;
  /** Override TTY detection for readline terminal mode and ANSI styling. */
  tty?: boolean;
}

export interface Terminal {
  /** Renders one agent event: text to stdout, progress to stderr. */
  logEvent(event: AgentEvent): void;
  /** Shows `query` and resolves the typed line, or null once the prompt is closed. */
  ask(query: string): Promise<string | null>;
  /** Shows a y/N question; true only for y/yes (null or anything else is false). */
  confirm(query: string): Promise<boolean>;
  dim(text: string): string;
  /** Writes a dim informational line to stderr. */
  notice(text: string): void;
  /** Writes an error line to stderr. */
  error(message: string): void;
  close(): void;
}

/**
 * The CLI's terminal layer: styling, agent event rendering, and line prompts.
 * Everything that touches stdin/stdout/stderr goes through here.
 *
 * Readline is created on the first question, so one-shot runs never open it.
 * A pending question never settles when readline closes, so closing resolves
 * open questions as null. Only one question is open at a time.
 */
export function createTerminal(options: TerminalOptions = {}): Terminal {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errorOutput = options.errorOutput ?? process.stderr;

  const styleTty = options.tty ?? Boolean((errorOutput as { isTTY?: boolean }).isTTY);
  const inputTty = options.tty ?? Boolean((input as { isTTY?: boolean }).isTTY);
  const dim = (text: string) => (styleTty ? `\x1b[2m${text}\x1b[0m` : text);
  const bold = (text: string) => (styleTty ? `\x1b[1m${text}\x1b[0m` : text);

  let rl: readline.Interface | undefined;
  let closed = false;
  let pending: ((line: string | null) => void) | undefined;

  const settlePending = () => {
    const resolve = pending;
    pending = undefined;
    resolve?.(null);
  };

  const close = () => {
    if (closed) return;
    closed = true;
    rl?.close();
    settlePending();
  };

  const ensureReadline = (): readline.Interface => {
    if (!rl) {
      rl = readline.createInterface({
        input,
        output: errorOutput,
        terminal: inputTty,
      });
      // Ctrl+D or end of input closes readline; an open question resolves as null.
      rl.on("close", () => {
        closed = true;
        settlePending();
      });
      rl.on("SIGINT", () => close());
    }
    return rl;
  };

  const ask = (query: string): Promise<string | null> => {
    if (closed) return Promise.resolve(null);
    const iface = ensureReadline();
    return new Promise((resolve) => {
      pending = resolve;
      iface.question(query, (answer) => {
        pending = undefined;
        resolve(answer);
      });
    });
  };

  let atLineStart = true;

  return {
    logEvent(event) {
      switch (event.type) {
        case "step":
          errorOutput.write(`${dim(`\n[step ${event.step}/${event.maxSteps}]`)}\n`);
          break;
        case "text_delta":
          output.write(event.delta);
          atLineStart = event.delta.endsWith("\n");
          break;
        case "text_end":
          if (!atLineStart) output.write("\n");
          atLineStart = true;
          break;
        case "tool_start": {
          const args = event.args.length > 300 ? `${event.args.slice(0, 300)}…` : event.args;
          errorOutput.write(`${bold(`→ ${event.name}`)} ${dim(args)}\n`);
          break;
        }
        case "tool_end": {
          const lines = event.output.split("\n");
          const preview = lines.slice(0, 12).join("\n");
          const more = lines.length > 12 ? `\n… (${lines.length - 12} more lines)` : "";
          const status = event.ok ? "ok" : "error";
          errorOutput.write(`${dim(`← ${event.name} [${status}]`)}\n`);
          const shown = preview.length > 800 ? `${preview.slice(0, 800)}…` : preview;
          errorOutput.write(`${dim(shown)}${more}\n`);
          break;
        }
        case "compaction":
          errorOutput.write(
            `${dim(`⟳ context ${event.automatic ? "auto-" : ""}compacted: ${event.tokensBefore} → ${event.tokensAfter} tokens`)}\n`,
          );
          break;
        case "classifier":
          errorOutput.write(
            `${dim(`⚖ ${event.purpose} [${event.verdict}] ${event.reason} (${event.ms}ms)`)}\n`,
          );
          break;
      }
    },
    ask,
    async confirm(query) {
      const answer = await ask(query);
      return answer !== null && /^y(es)?$/i.test(answer.trim());
    },
    dim,
    notice(text) {
      errorOutput.write(`${dim(text)}\n`);
    },
    error(message) {
      errorOutput.write(`\nError: ${message}\n`);
    },
    close,
  };
}

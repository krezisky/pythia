import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { createTerminal } from "../src/terminal";

function testTerminal() {
  const input = new PassThrough();
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  let stdoutText = "";
  let stderrText = "";
  output.on("data", (chunk: Buffer) => (stdoutText += chunk.toString("utf8")));
  errorOutput.on("data", (chunk: Buffer) => (stderrText += chunk.toString("utf8")));
  const terminal = createTerminal({ input, output, errorOutput, tty: false });
  return {
    terminal,
    input,
    stdoutText: () => stdoutText,
    stderrText: () => stderrText,
  };
}

describe("terminal prompts", () => {
  it("resolves sequential questions with the typed lines", async () => {
    const { terminal, input, stderrText } = testTerminal();

    const first = terminal.ask("name? ");
    input.write("ada\n");
    assert.equal(await first, "ada");

    const second = terminal.ask("again? ");
    input.write("grace\n");
    assert.equal(await second, "grace");
    assert.match(stderrText(), /name\? /);
    assert.match(stderrText(), /again\? /);

    terminal.close();
  });

  it("confirm accepts only y or yes", async () => {
    const { terminal, input } = testTerminal();
    const cases: Array<[string, boolean]> = [
      ["y", true],
      ["Y", true],
      ["yes", true],
      [" YES ", true],
      ["n", false],
      ["", false],
      ["maybe", false],
    ];

    for (const [answer, expected] of cases) {
      const question = terminal.confirm("run? ");
      input.write(`${answer}\n`);
      assert.equal(await question, expected, `answer ${JSON.stringify(answer)}`);
    }

    terminal.close();
  });

  it("resolves an open question as null when the input ends", async () => {
    const { terminal, input } = testTerminal();

    const question = terminal.ask("? ");
    input.end();
    assert.equal(await question, null);

    terminal.close();
  });

  it("resolves an open ask as null when the terminal is closed", async () => {
    const { terminal } = testTerminal();

    const question = terminal.ask("? ");
    terminal.close();
    assert.equal(await question, null);
  });

  it("treats a confirmation interrupted by close as declined", async () => {
    const { terminal } = testTerminal();

    const question = terminal.confirm("run? ");
    terminal.close();
    assert.equal(await question, false);
  });

  it("returns null and false for questions asked after close", async () => {
    const { terminal } = testTerminal();
    terminal.close();

    assert.equal(await terminal.ask("? "), null);
    assert.equal(await terminal.confirm("run? "), false);
  });
});

describe("terminal output", () => {
  it("renders assistant text to stdout and progress to stderr", () => {
    const { terminal, stdoutText, stderrText } = testTerminal();

    terminal.logEvent({ type: "step", step: 1, maxSteps: 20 });
    terminal.logEvent({ type: "text_delta", delta: "Hel" });
    terminal.logEvent({ type: "text_delta", delta: "lo" });
    terminal.logEvent({ type: "text_end", text: "Hello" });
    terminal.logEvent({
      type: "tool_start",
      id: "c1",
      name: "read",
      args: '{"path":"a.txt"}',
    });
    terminal.logEvent({ type: "tool_end", id: "c1", name: "read", ok: true, output: "a\nb" });
    terminal.logEvent({
      type: "classifier",
      purpose: "bash-risk",
      model: "typesafe/jev-1.14",
      verdict: "confirm",
      reason: "P(safe)=0.40, top=risky",
      ms: 12,
    });

    assert.equal(stdoutText(), "Hello\n");
    const err = stderrText();
    assert.match(err, /\[step 1\/20\]/);
    assert.match(err, /→ read \{"path":"a\.txt"\}/);
    assert.match(err, /← read \[ok\]/);
    assert.match(err, /a\nb/);
    assert.match(err, /⚖ bash-risk \[confirm\] P\(safe\)=0\.40, top=risky \(12ms\)/);
  });

  it("renders compaction notices to stderr", () => {
    const { terminal, stderrText } = testTerminal();

    terminal.logEvent({ type: "compaction", tokensBefore: 12000, tokensAfter: 300, automatic: true });
    terminal.logEvent({ type: "compaction", tokensBefore: 9000, tokensAfter: 250, automatic: false });

    const err = stderrText();
    assert.match(err, /context auto-compacted: 12000 → 300 tokens/);
    assert.match(err, /context compacted: 9000 → 250 tokens/);
  });

  it("writes notice and error lines to stderr", () => {
    const { terminal, stderrText } = testTerminal();

    terminal.notice("hello");
    terminal.error("boom");

    assert.equal(stderrText(), "hello\n\nError: boom\n");
  });

  it("leaves styling plain when not on a terminal", () => {
    const { terminal } = testTerminal();
    assert.equal(terminal.dim("x"), "x");
  });
});

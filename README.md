# pythia

A tiny coding agent loop in TypeScript with seven tools: `read`, `write`, `edit`, `bash`,
`grep`, `find`, `ls`.
It talks to any OpenAI-compatible chat-completions API (OpenRouter by default).

## Setup

```sh
npm install
export OPENROUTER_API_KEY=sk-or-...        # or AGENT_API_KEY
```

## Usage

```sh
npm start -- "create a hello.ts that prints hi, then run it"
npm start -- --cwd ../some-project "fix the failing test"
echo "summarize this repo" | npm start

# interactive chat (no prompt, stdin is a TTY)
npm start --
```

Options: `--model`, `--base-url`, `--max-steps`, `--cwd`, `--session`, `--classifier-model`, `--help`.
Defaults: model `openai/gpt-4o-mini`, base URL `https://openrouter.ai/api/v1`.

## Interactive mode

Running with no prompt on a TTY starts a chat loop: each line is a new turn in the
same conversation, so the model sees the earlier turns (including tool calls and
their results). `/exit` or `/quit` (or Ctrl-D) leaves the loop.

- The transcript lives in memory only unless `--session <file>` is given.
- The step budget (`--max-steps`) resets on every turn.
- A turn that fails (API error, max-steps cutoff) is reported and rolled back:
  the conversation continues from the last successful turn.
- Ctrl+C closes the prompt but does not yet cancel a turn that is in flight. A
  confirmation prompt that is open when Ctrl+C (or Ctrl-D) arrives counts as
  declining that command.

## Sessions

`--session <file>` persists the transcript to a JSONL file and restores it on the
next run with the same file:

- Line 1 is a header (`type`, `version`, `cwd`, `createdAt`). Each following line is
  one transcript message (`{"type":"message", ...}`). The system prompt is never
  stored; it is rebuilt from the session's `cwd` and the current tool definitions.
- Completed turns are appended after each successful `send()`; a failed turn
  leaves the file unchanged.
- On load, an unparsable final line (interrupted append) is ignored, and any
  trailing partial turn after the last final assistant answer is dropped. Unknown
  entry types are skipped for forward compatibility.
- The session's stored `cwd` is used for tools and the system prompt. Passing a
  different `--cwd` explicitly is an error.
- A missing or empty file starts a new session. `--session` works in both one-shot
  and interactive modes.

## Project instructions

If the working directory contains `AGENTS.md`, its contents are appended to the system
prompt as project instructions (falling back to `CLAUDE.md` when `AGENTS.md` is absent).
The file is trimmed and capped at 20,000 characters; missing or empty files are ignored.
Because the system prompt is rebuilt from the session's `cwd`, edits to the file take
effect on the next run.

## Search tools

Three read-only tools let the model search without shelling out through `bash`:

- `grep` — search file contents. Requires ripgrep (`rg`) on `PATH`. Parameters:
  `pattern`, `path?` (directory or file), `glob?` (file filter relative to the search
  directory), `ignoreCase?`, `literal?`, `context?` (lines before/after a match), and
  `limit?` (default 100 matches). Output is `path:line: text` for matches and
  `path-line- text` for context lines. Runs `rg --no-config --json --hidden`; respects
  `.gitignore` inside git repositories and skips binary files. Matching lines are
  truncated at 500 chars.
- `find` — find files by glob. Requires `fd` (or `fdfind`) on `PATH`. Parameters:
  `pattern`, `path?`, and `limit?` (default 1000 results). Patterns without `/` match
  file names at any depth (`*.ts`); patterns with `/` are anchored at the search
  directory (`src/*.ts`). Output paths are relative to the working directory. Respects
  `.gitignore` in and outside git repositories.
- `ls` — list a directory. Parameters: `path?` and `limit?` (default 500 entries).
  Entries are sorted case-insensitively, directories get a `/` suffix, and dotfiles
  are included. An empty directory returns `(empty directory)`.

All three are confined to the working directory like the other file tools. They are
read-only, so they do not go through the bash risk guard. Output is capped at 50KB, and
when a limit or cap is hit the result ends with an actionable notice (for example
`[100 matches limit reached. Use limit=200 for more, or refine pattern]`). If `rg`/`fd`
is missing, that tool call returns an error telling the model so; other tools still
work.

## Bash risk guard (decision model)

When `--classifier-model <id>` (or `AGENT_CLASSIFIER_MODEL`) is set, every `bash`
call is judged by a decision model (TypeSafe's Jev, or another model speaking the
System One protocol) before it runs:

```sh
# OpenRouter serves Jev on the same base URL and key as the chat model
export AGENT_CLASSIFIER_MODEL=typesafe/jev-1.14
npm start -- "delete the build artifacts and rerun the tests"

# or TypeSafe directly
AGENT_CLASSIFIER_MODEL=jev-latest \
AGENT_CLASSIFIER_BASE_URL=https://api.typesafe.ai/v1 \
AGENT_CLASSIFIER_API_KEY=... \
npm start -- "..."
```

The harness asks one fixed `choice` question — `safe` / `risky` / `destructive` —
and uses `P(safe) >= ALLOW_SAFE` (0.95, in `src/guard.ts`) as the threshold for
running the command unattended. The threshold is on the probability of the option
the code acts on, not on the answer's `confidence`. The question, its criteria,
and the threshold live in code; the main model does not write the question or
call the classifier itself.

- **Allow** (`P(safe) >= 0.95`): the command runs without asking.
- **Confirm** (below 0.95, classifier answered): in interactive chat the harness
  shows the full command and asks `Run this command? <command>  [y/N]`; only
  `y`/`yes` approves. With no one to ask (one-shot, piped stdin) the command is
  refused.
- **Declined or refused**: the command is not executed; the refusal is returned
  to the model as a tool error so the turn continues and the model can choose
  another approach. It is stored as a normal tool message, so the transcript and
  session files are unchanged.
- **Block** (classifier unavailable or invalid answer): the guard fails closed
  and refuses the command without prompting.
- Decisions are logged to stderr as `⚖ bash-risk [allow|confirm|block] P(safe)=… (ms)`.
- The client speaks `POST <baseUrl>/systemone`. Public question types are
  `choice`, `score`, and `bool`; `bool` is sent to the wire as `noul`.
- Off by default: behavior is unchanged without `AGENT_CLASSIFIER_MODEL`.

## Tests

```sh
npm test
npm run typecheck
```

Environment variables:

| Variable | Purpose |
| --- | --- |
| `AGENT_API_KEY` / `OPENROUTER_API_KEY` | API key (required) |
| `AGENT_MODEL` (falls back to `PI_MODEL`) | Model id |
| `AGENT_BASE_URL` (falls back to `OPENROUTER_BASE_URL`) | API base URL |
| `AGENT_CLASSIFIER_MODEL` | Enables the bash risk guard with this decision model id |
| `AGENT_CLASSIFIER_BASE_URL` | Classifier API base URL (default: chat base URL) |
| `AGENT_CLASSIFIER_API_KEY` | Classifier API key (default: chat API key) |

Assistant text streams to stdout as it arrives; progress (steps, tool calls, tool output)
is printed to stderr. Requests set `stream: true` and parse SSE; a plain JSON response from a
non-streaming proxy is also accepted.

## Layout

- `src/index.ts` — CLI argument parsing, one-shot run, and interactive chat loop
- `src/agent.ts` — `Session`: owns the transcript (system prompt + completed turns) and runs a turn (chat → guard bash → run tool calls → repeat until a text answer)
- `src/session-file.ts` — JSONL session file format, validation, and incremental append
- `src/llm.ts` — streaming OpenAI-compatible chat-completions client (SSE parsing, tool-call delta assembly, retries)
- `src/classifier.ts` — System One decision-model client (`choice`/`score`/`bool` questions, strict parsing, retries)
- `src/guard.ts` — bash risk guard: fixed question, `ALLOW_SAFE` threshold, fail-closed policy
- `src/terminal.ts` — terminal UI: event logger, styling, and readline prompts (`ask`, `confirm`); closes resolve open questions
- `src/tools.ts` — `read`, `write`, `edit`, `bash`, `ls` implementations, JSON schemas, and dispatch
- `src/search.ts` — `grep`/`find` engines: `rg`/`fd` invocation, output parsing, limits
- `test/tools.test.ts` — tool tests (run with `npm test`)
- `test/search.test.ts` — `grep`/`find` engine tests against stub `rg`/`fd` binaries
- `test/stub-bin.ts` — stub executable helper for `grep`/`find` tests
- `test/llm.test.ts` — streaming client tests against a local HTTP server
- `test/classifier.test.ts` — decision-model client tests (wire mapping, parsing, retries)
- `test/guard.test.ts` — bash risk guard threshold and fail-closed tests
- `test/terminal.test.ts` — event rendering, prompts, confirmation parsing, and close handling
- `test/agent.test.ts` — `Session` transcript, independence, rollback, and bash guard tests
- `test/session-file.test.ts` — JSONL session format, validation, and recovery tests

File tools are restricted to the working directory. `bash` runs via `bash -lc` with a
30s default timeout (120s max) and truncated output. `grep` and `find` need `rg` and
`fd` on `PATH`; `ls` uses Node's `fs` module.

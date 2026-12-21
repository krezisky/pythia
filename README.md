# pythia

A tiny coding agent loop in TypeScript with four tools: `read`, `write`, `edit`, `bash`.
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

Options: `--model`, `--base-url`, `--max-steps`, `--cwd`, `--help`.
Defaults: model `openai/gpt-4o-mini`, base URL `https://openrouter.ai/api/v1`.

## Interactive mode

Running with no prompt on a TTY starts a chat loop: each line is a new turn in the
same conversation, so the model sees the earlier turns (including tool calls and
their results). `/exit` or `/quit` (or Ctrl-D) leaves the loop.

- The transcript lives in memory only — nothing is persisted between runs.
- The step budget (`--max-steps`) resets on every turn.
- A turn that fails (API error, max-steps cutoff) is reported and rolled back:
  the conversation continues from the last successful turn.
- Ctrl+C closes the prompt but does not yet cancel a turn that is in flight.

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

Assistant text streams to stdout as it arrives; progress (steps, tool calls, tool output)
is printed to stderr. Requests set `stream: true` and parse SSE; a plain JSON response from a
non-streaming proxy is also accepted.

## Layout

- `src/index.ts` — CLI argument parsing, one-shot run, interactive chat loop, and logging
- `src/agent.ts` — `Session`: owns the transcript (system prompt + completed turns) and runs a turn (chat → run tool calls → repeat until a text answer)
- `src/llm.ts` — streaming OpenAI-compatible chat-completions client (SSE parsing, tool-call delta assembly, retries)
- `src/tools.ts` — `read`, `write`, `edit`, `bash` implementations and JSON schemas
- `test/tools.test.ts` — tool tests (run with `npm test`)
- `test/llm.test.ts` — streaming client tests against a local HTTP server
- `test/agent.test.ts` — `Session` transcript, independence, and per-turn rollback tests

File tools are restricted to the working directory. `bash` runs via `bash -lc` with a
30s default timeout (120s max) and truncated output.

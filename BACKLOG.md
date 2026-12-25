# Backlog

Captured 2026-12-23 from a review of the current agent (4 tools, streaming chat,
interactive mode, JSONL sessions, Jev bash guard). Roughly ordered by leverage.

## Highest leverage

- **Undo / checkpoints** — snapshot files (or git stash/worktree) before
  `write`/`edit`; expose `/undo`.

## Safety & correctness

- **API key leaks into bash** — `runBash()` in `src/tools.ts` passes
  `env: process.env`, so commands can read `OPENROUTER_API_KEY`. Scrub secrets.
- **Guard only covers `bash`** — `write`/`edit` run unconditionally and can clobber
  files. Confirm overwrites of existing files; consider routing destructive edits
  through the decision model.
- **Fail-closed blocks are silent in interactive mode** — on classifier error the
  guard refuses without offering a confirm prompt even in a TTY. Fall back to
  confirm when a human is present.
- **Ctrl+C doesn't cancel an in-flight turn** (README notes it). Plumb an
  `AbortController` through `llm.ts` → `agent.ts` → `execFile` in `tools.ts`.
- **"Always allow" for confirmations** — persist a small allowlist per
  session/project so the same command pattern isn't re-approved every turn.

## UX

- **Slash commands** — currently `/exit`, `/quit`, `/compact`. Add `/help`, `/clear`,
  `/model <id>`, `/undo`, `/cost`.
- **`--continue` / session picker** — resume latest session for a cwd without
  remembering the `--session` path.
- **Token & cost accounting** — usage is parsed onto assistant messages; still need
  per-turn and session totals and cost display.
- **Plan/todo tool** — visible checklist for multi-step tasks.

## Plumbing / housekeeping

- **Parallel tool calls** — independent reads run sequentially in `agent.ts`; batch.
- **Hooks / MCP / custom tools** — a `registerTool` seam instead of hard-coded tools.
- **CI** — no workflow runs `npm test` / `npm run typecheck` yet; `demo/` is
  untracked.
- **Packaging** — no `bin` entry; depends on `tsx` to run.

## Suggested first slice

scrub env secrets + abort-on-Ctrl+C. Small, independent, each fixes a concrete paper
cut.

## Done

- **Context management** — provider usage parsing plus estimates, model
  context-window catalog and flags/env, keep-recent auto-compaction,
  overflow/length recovery, `/compact`, and persisted usage/compaction records in
  session files.
- **Read-only search tools** — native `grep` (ripgrep), `find` (`fd`), and `ls` tools:
  read-only, confined to `cwd`, output capped with limit notices, missing binaries
  reported as tool errors.
- **Repo context in system prompt** — `AGENTS.md`/`CLAUDE.md` loaded into the system
  prompt by `src/agent.ts` (capped at 20,000 chars).

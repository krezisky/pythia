# pythia

A small TypeScript coding agent: CLI, `Session` loop, four tools, JSONL sessions, and a
decision-model guard on `bash`. `README.md` is the behavior spec; it also lists the module
layout. This file covers conventions that the code and config do not state.

## Working agreements

- Use Node built-ins only; the project has zero runtime dependencies.
- `npm test` and `npm run typecheck` must pass before a change is done.
- Tests are behavior tests, one file per module under `test/<module>.test.ts`, using
  `node:test` and local HTTP server stubs. Add or update a test with every feature and fix.
- Update `README.md` in the same change whenever observable behavior, CLI flags, env vars,
  or the session file format changes.
- `BACKLOG.md` holds unimplemented ideas. Move an item to Done when implemented.

## Invariants

- **Turn rollback**: `Session.send()` works on a copy of the transcript. A failed turn
  (API error, max-steps cutoff, output limit) leaves the session untouched and reusable.
- **System prompt is rebuilt, never persisted**: session files store only the header and
  completed turns. `Session.from()` rebuilds the prompt from `cwd`, the current tool
  definitions, and `AGENTS.md` / `CLAUDE.md`.
- **Guard fails closed**: `src/guard.ts` alone owns the question, criteria, and
  `ALLOW_SAFE` threshold; the main model never writes the question or calls the classifier.
  A refused command is fed back to the model as a tool error so the turn continues.
- **Tools stay in the working directory**: file tools resolve paths through `resolvePath`
  and reject anything outside `cwd`.
- **Confirmations need a human**: only interactive chat can prompt for a `confirm` verdict;
  one-shot and piped runs refuse it.

# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

`lark-channel-bridge` (package name) bridges **Feishu/Lark messenger** with **local CLI coding agents** (`claude` / `codex`). A Lark bot forwards chat messages to a local agent subprocess and streams the agent's output back into a live Lark card. Ships as a global CLI (`lark-channel-bridge`) plus an optional local web console.

TypeScript, ESM-only (`"type": "module"`), Node >= 20.12, pnpm. The README (`README.md` / `README.zh.md`) is the authoritative user-facing reference — read it for feature/CLI/behavior details.

## Commands

```bash
pnpm build          # vite-build web console FIRST, then tsup-bundles to dist/ (order matters — see build gotcha)
pnpm build:web      # vite build web/ → src/ui/generated/index.html (single-file, inlined as a string)
pnpm dev            # tsup --watch (rebuilds on src changes)
pnpm typecheck      # tsc --noEmit
pnpm test           # vitest run (runs pretest → build:web automatically)
pnpm test:unit      # vitest run tests/unit
pnpm test:integration
pnpm test:process   # spawns REAL claude/codex binaries — skip if CLIs absent
pnpm ci:local       # git diff --check && test && typecheck && build
```

Run a single test file or case: `pnpm vitest run tests/unit/card/run-state-schema.test.ts` or `pnpm vitest run -t "exact test name"`.

### Build / module gotchas

- **`src/ui/server.ts` does `import consoleHtml from './generated/index.html'`.** Both `tsup.config.ts` and `vitest.config.ts` register a `.html` → text loader so that import returns the file's contents as a string. The `generated/` dir is a build artifact from `build:web` (it is why `pnpm test` has a `pretest` hook that builds web first). Don't change those configs' html handling or expect `generated/index.html` to exist in a fresh checkout.
- `verbatimModuleSyntax` + `isolatedModules` + `strict` + `noUncheckedIndexedAccess` are on — use `import type` for type-only imports; index into arrays with guards.
- `@/*` path alias → `src/*` (defined in `tsconfig.json`).
- **Import-extension convention differs by directory:** `src/**` imports are extensionless (`'../bot/channel'`); `tests/**` use explicit `.js` on relative imports (`'../../src/agent/types.js'`). Match the surrounding file.

## Architecture

Two planes: a **control plane** that hosts profiles in memory, and the **data plane** that handles one message → one agent run.

### Control plane

- `runtime/supervisor.ts` — the `Supervisor` is the single control-plane Node process. It hosts **every profile's** bridge in one process and never calls `process.exit` (the CLI entry `src/cli/index.ts` owns process lifecycle). The web console drives it (start/stop/restart/configure each profile in-process).
- Each online profile is a `ManagedProfile` (inside supervisor.ts): owns its profile/app **locks**, **registry** entry, stores (sessions/catalog/workspaces), the `BridgeChannel`, and a `Controls` object. `bringUp()` acquires sequentially so a failed lock still rolls back held locks.
- `runtime/locks.ts`, `runtime/registry.ts` — file locks (`proper-lockfile`) + `~/.lark-channel/registry/processes.json` for cross-process coordination; app-id is deduped so two profiles can't bind the same Lark app.
- `config/app-paths.ts` — `resolveAppPaths()` derives **every** on-disk path for a profile under `~/.lark-channel/` (override root with `LARK_CHANNEL_HOME`). All state is per-profile: sessions, workspaces, secrets, `lark-cli/` dir, media, logs, locks.

### Data plane (one message → one agent run)

The flow, in order:

1. `bot/channel.ts` `startChannel()` — connects the Lark WebSocket (`@larksuite/channel`), receives `NormalizedMessage`s. `intakeMessage()` runs the **access gate** (`policy/access.ts`) then enqueues via `bot/pending-queue.ts` + `bot/active-runs.ts` (batching quick messages; queuing during a run; `/new`/`/cd`/`/stop` interrupt the active run).
2. `bot/run-flow.ts` `startRunFlow()` — a **pure orchestrator** (no I/O except stores): resolve working dir (`policy/workspace.ts`) → `evaluateRunPolicy()` (`policy/run-policy.ts`, computes permission mode + attachment decisions + policy fingerprint) → session/resume lookup (`session/store.ts` `SessionStore`, `session/catalog.ts` `SessionCatalog`) → `executor.submit()`. Returns `{ok, execution, policy, cwdRealpath, resumeFrom}` or a structured reject.
3. `runtime/run-executor.ts` `RunExecutor.submit()` — reserves the scope, acquires a `ProcessPool` slot, calls `agent.prepareRun?.()` then `agent.run()`, and wraps the event stream in `EventFanout` (buffered, multi-subscriber) + `observeRunEvents` (run logging).
4. `agent/*` — the **adapter boundary**. `AgentAdapter` interface in `agent/types.ts`; `ClaudeAdapter` (spawns `claude`, parses **stream-json** in `agent/claude/stream-json.ts`) and `CodexAdapter` (spawns `codex`, parses **jsonl** in `agent/codex/jsonl.ts`). Both normalize the CLI's output into one `AgentEvent` union (`system | text | final_text | thinking | tool_use | tool_result | usage | done | error`). This union is the spine of the whole pipeline — everything downstream consumes `AgentEvent`, never raw CLI output.
5. `card/run-state.ts` `reduce(events) → RunState` — a **pure reducer** over the event stream; `card/run-renderer.ts` renders the Lark card, `card/text-renderer.ts` the plain-text reply. COT process messages live in `bot/cot.ts`.

### Scope, sessions, resume

`scopeId` keys each chat / topic / doc-comment thread to its own session. `SessionCatalog` is agent-aware: a run resumes prior history only when `agentId` + `cwdRealpath` + `policyFingerprint` all match. Codex resumes by `threadId`, Claude by `sessionId`.

### Config

- `config/schema.ts` = root `AppConfig` (`accounts` + `profiles` map); `config/profile-schema.ts` = per-profile `ProfileConfig`. Many getters (`getMaxConcurrentRuns`, `getCotMessages`, etc.) centralize precedence — prefer them over reading raw fields.
- Secrets are encrypted per-profile in `secrets.enc` (`config/keystore.ts`); legacy `sandbox` field auto-migrates to `permissions.defaultAccess` / `permissions.maxAccess` (`full` / `workspace` / `read-only` → Claude permission mode + Codex sandbox, mapped in `config/permissions.ts`).

### Access control

`policy/access.ts` — **private by default**: empty allow-lists mean *nobody*, not everyone. Three lists: `allowedUsers` (DMs), `allowedChats` (groups), `admins`. The **app owner/creator** (`policy/owner.ts`, resolved dynamically from Lark and auto-refreshed) bypasses everything and can never be locked out.

## Architectural invariants (enforced by tests — break these and CI fails)

`tests/static/contracts.test.ts` asserts:
- Files under `src/bot/**`, `src/card/**`, and `src/commands/index.ts` must **not** import `agent/codex` internals — shared bot/card/commands code stays agent-agnostic; put Codex-specific logic in the adapter.
- `src/config/schema.ts` must **not** reintroduce legacy open-access semantics (e.g. `Empty = allow everyone`).
- The state stores `src/session/store.ts`, `src/workspace/store.ts`, `src/card/callback-store.ts` must persist via `writeFileAtomic` with `mode: 0o600` and never call plain `writeFile`.

`tests/unit/docs/readme-contract.test.ts` asserts `README.md` + `README.zh.md` document maintained runtime surfaces, and that CLI help (`src/cli/index.ts`), the help card (`src/card/templates.ts`), and the config card (`src/card/config-card.ts`) stay aligned. **When you add/rename a slash command, CLI flag, or config surface, update both READMEs in the same change** or these tests fail.

## Web console

`web/` = React 19 + Vite + Tailwind v4 single-page app. Built (`build:web`) to `src/ui/generated/index.html` (one file, inlined). `ui/server.ts` serves it, binds `127.0.0.1`, mints a random per-process token gating every `/api/*` call, and rejects non-localhost / cross-origin requests. `ui/api.ts`, `ui/fleet.ts`, `ui/onboard.ts`, `ui/qr-register.ts` back the HTTP API; the QR wizard (`bot/wizard.ts`) mirrors onboarding in the terminal. Launch with `run --web-ui` or the `ui` command.

## Testing conventions

- `tests/unit/**` pure, fast; `tests/integration/**` wire up the real flow with fakes; `tests/process/**` spawn real `claude`/`codex` (CI runs on macOS+Ubuntu+Windows).
- Fakes in `tests/helpers/`: `fake-agent.ts` (`FakeAgent`/`FakeRun` emit canned `AgentEvent`s), `fake-channel.ts` (mock `LarkChannel`), `tmp-profile.ts` (`createTmpProfile()` real temp dirs + a fake `.git` workspace). Use these to drive `startChannel`/`run-flow` without real CLIs.
- Snapshot test: `tests/unit/card/__snapshots__/run-renderer.snapshot.test.ts.snap` — update with `vitest run -u` only on intended rendering changes.

## Project conventions (from global instructions)

- Git commit messages in **Chinese**; respect `.gitignore` (don't commit ignored files).
- Classes and methods get comments on their definition and parameters.
- User-visible strings (CLI errors, command replies, card text) are written in **Chinese**; code comments mix English + Chinese.

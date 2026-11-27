# Repository Guidelines

## Project Overview

`TapdBugFixAgent` (`tapd-bugfix-agent`) is a TypeScript/Node.js automation orchestrator and Express web dashboard that pulls assigned bugs from TAPD and executes a strict multi-stage repair workflow (**admission → read-only investigation → minimal implementation → machine verification → independent read-only review**) using headless **OMP** (`omp --print --mode json`) subprocesses.

Hard safety invariants:
- **Never** `p4 submit`, **never** `git push`, **never** mutate TAPD bug status (comments only).
- All Perforce edits stay in a local pending changelist (`【b<shortId>】<title>`); optional Git additional directories stop at a local fix branch commit.
- Never write agent configs or test directories into target repositories.

## Architecture & Data Flow

Two-layer orchestration (`ORCHESTRATION_MAX_DEPTH = 2`): **Orchestrator** (`src/worker.ts`) owns the state machine, VCS, verification, and audit trail; **OMP subprocesses** (`src/agent.ts`) execute single bounded stages with explicit roles (`investigation`, `implementation`, `review`, `recovery`, optional `coordinator`).

```text
TAPD (MCP / REST)
  └─> Worker.processBug() [src/worker.ts]
        ├─ 1. Admission [src/admission.ts, src/quality.ts] → needs_info | manual_only
        ├─ 2. P4/Git Preflight [src/p4.ts, src/git.ts] → clean check / branch / .p4ignore
        ├─ 3. Read-Only Investigation [OmpAgent role=investigation]
        │     ├─ Tools: read, grep, find, lsp (+ optional read-only scout via task, read-only MCP)
        │     ├─ Output: FINAL_RESULT JSON → repair_contract + planned_files (<root>:<rel>)
        │     └─ Recovery / supplementary / scope amendment reuse same --session-dir via --resume
        ├─ 4. Freeze Behavior Suites [src/behaviorChecks.ts, behavior-suites/*.mjs]
        ├─ 5. Implementation [OmpAgent role=implementation, workspace-write]
        │     ├─ Pre-opens project: planned_files via p4 edit; tracks writes via WriteProgressGuard
        │     └─ Budget recovery & reviewer correction resume implementation session
        ├─ 6. Verification Gate [src/verify.ts]
        │     ├─ planned_files whitelist + split prod/test diff limits (max_diff_lines / max_test_diff_lines)
        │     └─ Sequential verify_cmds + frozen behavior_checks
        ├─ 7. Independent Review [OmpAgent role=review, --no-session, read-only]
        │     └─ Rejections trigger controlled scope_amendment + role=recovery correction loop
        └─ 8. Delivery [src/descgen.ts, src/p4.ts, src/git.ts, src/tapd.ts]
              └─ Pending CL + local Git commit + TAPD comment + append-only SQLite audit
```

## Key Directories

- `src/` — Core orchestrator, OMP adapter, VCS clients, verification, audit, and CLI.
- `src/ompExtensions/` — Runtime OMP extensions loaded via `--extension`:
  - `scopedSearch.ts` — 30s-bounded `rg`-backed `grep`/`find`, TS AST tools (`lookup_symbol`, `find_references`, `find_related_implementations`), bash search timeout clamp (`loadMode: "essential"`).
  - `mcpProxy.ts` — Dynamic MCP tool bridge (`<server>_<tool>`, `loadMode: "essential"`, `executionMode: "sequential"`).
  - `mediaUrl.ts` — Hooks `before_provider_request` to inject TAPD image/video URLs.
- `src/web/` — Express API (`app.ts`) and single-page SSE dashboard (`static/index.html`, copied to `dist/web/static/` on build).
- `prompts/` — Runtime prompt add-ons copied to `dist/prompts/` on build (deleting a file disables injection):
  - `domain-map.md` — High-frequency UI/module/table disambiguation clues injected into investigation prompts.
  - `defensive-patterns.md` — 15-point repair checklist injected into implementation prompts.
- `tests/` — Vitest unit/integration suites (`*.test.ts`), shared fixtures (`contractFixture.ts`), and compiled-`dist/` sandbox probe scripts (`*.probe.mjs`).
- `behavior-suites/` — Target-repo `.mjs` pre/post behavioral regression checks (not run directly by Vitest).
- `docs/` — Testing setup (`testing-configuration.md`) and accuracy/audit specs (`accuracy-implementation.md`).

## Development Commands

```bash
# Build TypeScript + copy src/web/static and prompts into dist/
npm run build

# Run full Vitest suite / watch / single file / pattern
npm test
npm run test:watch
npx vitest run tests/core.test.ts
npx vitest run tests/quality.test.ts -t "assessPatchScope"

# Run compiled-dist probe scripts (require npm run build first)
node tests/investigationContract.probe.mjs
node tests/scopeAmendmentChain.probe.mjs
node tests/coordinatorAndModels.probe.mjs

# Run CLI in dev (tsx) or production (dist)
npm run dev -- list
npm run dev -- mcp-tools
npm run dev -- run --once
npm run dev -- serve
npm start -- serve
npm run dev -- eval --dataset <dataset.json> [--result name=path.jsonl]
```

## Code Conventions & Common Patterns

- **ESM + Strict TypeScript**: `"type": "module"`, `module: "NodeNext"`, `strict: true`, `noImplicitOverride: true`. Always use `.js` extensions on relative TS imports (`import { StateStore } from "./state.js"`) and `node:` prefix for Node built-ins (`node:fs`, `node:path`).
- **Naming & Language**: `camelCase` functions/vars, `PascalCase` classes/types, `UPPER_SNAKE_CASE` constants, `snake_case` persisted config/DB/JSON contract keys. User-facing logs, error messages, and prompts are in Chinese.
- **Rooted Path Format**: `planned_files` and `changed_files` must use `<root-alias>:<relative-path>` (e.g., `project:Source/A.cpp`, `engine:Engine/Source/Foo.cpp`). Reject absolute paths, drive letters, wildcards, and `..` (`isSafeRelativePath`).
- **Structured Output & Honesty**:
  - Stages terminate with `FINAL_RESULT:` + JSON object (`extractFinalJson`); `coordinator` uses strict JSON only (`parseCoordinatorJson`) and soft-degrades to `null` on failure.
  - Runtime/environment limits (e.g., cannot boot UE) go into top-level `verification_limitations`, never `blocked_reasons` or `open_questions`.
  - Only the 4 explicit workspace/permission statements in `WORKSPACE_SAFETY_BLOCK_GUIDANCE` (`src/repairWorkflow.ts`) map to `blocked_workspace`; keep prompt wording and `isWorkspaceSafetyReason` regexes in sync.
- **Error Hierarchy & Control Flow**:
  - `AgentRuntimeError` → `AgentCancelledError`, `AgentInfrastructureError`, `ProviderUnavailableError` (`transient | quota | auth`), `AgentInvestigationLimitError`, `AgentTimeoutError` (last two carry `partialOutput`, `wroteFile`, `sessionId`).
  - `AgentCancelledError` / `P4CancelledError` must **never** be swallowed.
  - `ProviderUnavailableError` triggers global persistent cooldown without consuming bug retries or setting `blocked_workspace`.
- **Process & Windows Hygiene**:
  - Cooperative cancellation via `CancelEvent` polled every 200ms; terminate child process trees on Windows with `taskkill /F /T /PID <pid>` before `proc.kill()` to avoid leaked P4 locks.
  - Windows `omp` spawns pass multiline prompts via `@<tmp>/prompt.md` and use `stdio: ["ignore", "pipe", "pipe"]` so non-TTY stdin hits EOF immediately.
  - OMP `--no-tools` cannot be combined with `--extension`, `--tools` must never contain `ls` (OMP uses `read` for directories), and `--no-lsp` requires excluding `lsp` from `--tools`.
  - Read-only `scout` subagents are enforced via a temporary `--config` overlay setting `task.disabledAgents: ["task", "sonic", "reviewer", "security-reviewer"]`, `task.maxRecursionDepth: 1`, and `async.enabled: false`.
- **SQLite & Audit (`src/state.ts`, `src/attemptAudit.ts`)**:
  - TAPD `bug_id` values exceed `Number.MAX_SAFE_INTEGER` — keep as `string` everywhere; `better-sqlite3` uses `defaultSafeIntegers(true)`.
  - Strict `SCHEMA_VERSION = 3` read-only probe runs before writable open (no automatic legacy DB migration). Wrap multi-statement writes in `db.transaction(...)`; `repair_attempt_events` is append-only and stores `prompt_hash` (never raw prompts).
- **Dependency Injection**: `Worker(config, store)` and `createApp(config, store, worker)` accept injected `Config` and `StateStore`; `ensureOmpModels(omp, modelsPath, cfg)` accepts a custom `modelsPath` for tests.

## Important Files

| Path | Role |
|---|---|
| `src/index.ts` | CLI entry point (`list`, `run`, `serve`, `mcp-tools`, `eval`). |
| `src/worker.ts` | Main orchestration state machine, session reuse, P4/Git lifecycle, cooldowns. |
| `src/agent.ts` | `OmpAgent` runner, JSONL event parser, `ensureOmpModels()` (`~/.omp/agent/models.yml`), guards. |
| `src/config.ts` | Layered config loader (`config.yaml` → `.env` → `overrides.yaml`), legacy key rejection. |
| `src/agentRoles.ts` | Role model/timeout resolution (`investigation`, `implementation`, `review`, `recovery`, `coordinator`). |
| `src/repairWorkflow.ts` | Stage prompts (loads `prompts/domain-map.md` & `prompts/defensive-patterns.md`) and `parseInvestigation`. |
| `src/verify.ts` | P4 default-CL check, `verify_cmds` runner, `assessPlannedScope`, split prod/test `assessPatchScope`. |
| `src/state.ts` & `src/attemptAudit.ts` | SQLite v3 state store (`tapd_agent_v3.db`) and immutable attempt/candidate/feedback audit. |
| `src/p4.ts` & `src/git.ts` | Perforce client (`forkForCleanup()`, `.p4ignore`) and Git additional-dir branch/commit manager. |
| `src/review.ts` & `src/scopeAmendment.ts` | Independent reviewer protocol and bounded whitelist expansion. |
| `src/mcpServers.ts` & `src/chromeDaemonProxy.ts` | Generic MCP config/probing and persistent Chrome DevTools daemon proxy. |
| `src/web/app.ts` & `src/web/static/index.html` | Express REST/SSE dashboard and live settings modal. |
| `config.example.yaml` & `.env.example` | Canonical config and env templates (`config.yaml`, `.env`, `overrides.yaml` are gitignored). |

## Runtime/Tooling Preferences

- **Runtime**: Node.js `>=22.19.0`, `npm` package manager (lockfile: `package-lock.json`), `tsx` for dev, `tsc` for builds.
- **External CLIs**: `omp` (global oh-my-pi CLI on `PATH`), `p4`, `git` (for `additional_dirs`), optional Python (for `unreal_mcp`/`prefab_mcp2`).
- **Config Layering**: `defaults` < `config.yaml` < `.env` / `process.env` < `overrides.yaml` (Web UI). Before each `omp` spawn, `ensureOmpModels()` merges `omp.provider` into `~/.omp/agent/models.yml` (`auth: "apiKey"`, raw env var name without `$` prefix — default `OMP_API_KEY`, falling back to `PI_API_KEY`).
- **Rejected Legacy Keys**: `config.yaml` fails fast on `pi`, `omp.model`, `mode`, `llm_review`, `poll_interval_min`, `quality.investigation_enabled`, `workspaces[*].comment_status`, and `repos[*].test_cmd`. Legacy `review.model` is ignored with a migration warning pointing to `agents.roles.review.model`.

## Testing & QA

- **Framework**: Vitest (`tests/*.test.ts`, 17 files). Always run `npm run build` before running `tests/*.probe.mjs` or `npm start` (and whenever `prompts/*.md` or `src/web/static/*` change).
- **Strict Isolation**: Never invoke real `omp`, LLM gateways, P4, or TAPD in unit tests.
  - Wrap any `OmpAgent.run()` test with `writeFakeOmp` + `withFakeOmpOnPath` (`omp.cmd` on Windows, `omp` on POSIX) — otherwise a locally installed `omp.exe` will be spawned and time out.
  - Use `new StateStore(":memory:")` or close file-backed SQLite handles in `finally` before `fs.rmSync(..., { recursive: true, force: true })` to prevent Windows `EBUSY` errors.
  - Mock external boundaries with `vi.spyOn(OmpAgent.prototype, "run")`, `vi.spyOn(P4Client.prototype, ...)`, and `vi.mock("@modelcontextprotocol/sdk/client/index.js", ...)`.
- **Behavior Suites (`behavior-suites/*.mjs`)**: Must statically export `export const files = ['rel/path.ts']` (string literals only, no relative imports, `<= 100KB`) and `export default async ({ test, assert, loadMembers }) => ...` with unique test IDs of kind `'reproduction'` or `'regression'`.
- **Expected Verification**: After code changes, run `npm run build && npm test` (or targeted `npx vitest run tests/<file>.test.ts` for isolated edits) plus `node tests/investigationContract.probe.mjs` and `node tests/scopeAmendmentChain.probe.mjs` when modifying worker/contract/scope orchestration.

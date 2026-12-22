# Agent guide

Pi extension. Visible session = orchestrator; background workers run through `pi --mode rpc --no-session`. Keep user dialogue in the orchestrator. Worker state stays compact: summary, relay questions, status, usage, `<final_answer>`. Never persist raw transcripts, activity events, deltas, or tool dumps.

## Commands

```bash
npm install
npm run typecheck       # tsc --noEmit
npm test                # tsx --test root and nested test files
npm run check           # typecheck + tests
npm run build           # compile JS + declarations and copy package assets to dist/
npm run build:publish   # same publish build, invoked by prepack
npm run smoke:runtime   # tsx scripts/smoke/runtime-worker.ts
npm run smoke:team      # tsx scripts/smoke/team-flow.ts
```

Single test: `npx tsx --test tests/runtime/worker-manager.test.ts`; avoid `npm test -- <path>` because the script already has globs. Local load: `pi -e ./extensions/index.ts` through `jiti`. Node `>=22.19.0`. Strict TS, ESM, `node:test` + `node:assert/strict`; no jest/vitest/bun. The npm package ships native ESM JavaScript plus `.d.ts` declarations. `prepack` runs `npm run build:publish`; `prepublishOnly` runs `npm run check`.

## Project map

| Path | Purpose |
|---|---|
| `extensions/index.ts` | local-development shim and source package entrypoint |
| `extensions/pi-agent-team/index.ts` | tools, commands, lifecycle/session handlers, widget/overlay wiring |
| `dist/` | ignored generated npm output: compiled JS, declarations, prompts, and profiles |
| `src/control-plane/team-manager.ts` | coordination boundary; commands/tools go here, not to `WorkerManager` |
| `src/control-plane/task-registry.ts`, `persistence.ts` | registry, persisted state, retained pruned usage |
| `src/runtime/` | RPC launch/process, JSONL events, `WorkerManager`, final-answer extraction, buffers |
| `src/ui/` | overlay, widget, dashboard text, copy payloads, terminal sanitizing, width-safe formatting |
| `src/commands/`, `src/comms/`, `src/prompts/`, `src/profiles/`, `src/project-config/`, `src/safety/` | focused subsystems |
| `docs/README.md`, `docs/setup.md`, `docs/troubleshooting.md` | user/agent doc index, install/local setup, quick troubleshooting |
| `docs/architecture.md`, `docs/operations.md`, `docs/profiles.md`, `docs/prompting.md` | deep refs |

`profiles/*.md` and `prompts/agents/*.md` are parity-tested; rename/update together. For installed consumers, both the package export and `pi.extensions` target `./dist/extensions/index.js`; the package export exposes declarations at `./dist/extensions/index.d.ts`. `scripts/build-publish.mjs` rebuilds ignored `dist/` and copies `prompts/` and `profiles/` into it. Do not commit generated output.

## Operator surface

Commands: `/team`, `/team-steer`, `/team-stop`, `/team-copy`, `/team-result`, `/team-enable`, `/team-init`.
Tools: `delegate_task`, `agent_status`, `agent_result`, `agent_message`, `ping_agents`, `wait_for_agents`, `agent_cancel`.

`/team` refreshes worker state on open. Press `?` for available actions.

- **Workers and Inspect:** Enter replies to a live question if present. Otherwise it opens or toggles details. `d` inspects without replying. `/team reply` selects a pending question across workers. `m` and `s` don't resolve decisions.
- **Workers:** Align wide columns and stack narrow tasks. **Inspect:** Start with details collapsed. Copies always keep the retained tail.
- **Console:** Start in Activity with auto-follow. `↑`/`↓` select rows, Enter toggles details and errors stay expanded. `f`/`G` resumes following. `r` toggles Raw here and refreshes elsewhere.
- **Activity rows:** Use bold, colored tool names, muted summaries, right-aligned status and duration, and Pi's `selectedBg` for selection. Stop running indicators on terminal status or close.
- **Cost:** Pin totals and switch tables to labelled blocks on narrow screens.

Do not re-add without discussion: `/team-status`, `/agents`, `/ping-agents`, `/team-on`, `/team-off`, `/team-cost`, `/team-prune`, `/team-disable`, `/agent-cancel`, `/agent-close`, `/agent-steer`, `/agent-followup`, `/agent-result`.

## Load-bearing invariants

- Status set: terminal `idle | completed | aborted | error | exited`; non-terminal `starting | running | waiting_followup`. Keep normalizer, `isTerminalWorkerStatus`, UI glyphs, broadcasts, and `wait_for_agents` aligned.
- Starting guard: keep `starting` when `worker_state.status === "starting" && !state.isStreaming`.
- Settlement boundary: `agent_end` is a loop boundary only. It may update output/summary but must remain `running`; only `agent_settled` may produce successful `idle`. Its `aborted: true` flag wins over assistant output and produces `aborted`.
- Keep `awaitingSettlement` internal to `WorkerRuntimeRecord`, non-persisted, and absent from `WorkerRuntimeState` and public status/result unions. While set, `get_state` with `isStreaming: false` must not bypass the guard, including compaction, retry, queued-follow-up, and continuation sequences.
- Terminal precedence: abort, error, prompt rejection, and process exit clear the settlement guard and beat late `agent_settled`. Ignore duplicate settlement/idle events after the first valid transition so waits, results, UI, and toasts observe one completion.
- Prompt rejection: `promptWorker` marks `running`; rejection marks `error`, emits state, rethrows.
- `idle` is terminal for waits but can accept a fresh prompt if still attached. `waiting_followup` can also wake. `completed`, `aborted`, `error` and `exited` reject messages.
- Worker tools use exact names; reject patterns, additive selectors, commas, and whitespace. Exclude unlisted MCP tools. `--no-extensions` disables built-ins too; required built-ins go in explicit worker extensions.
- Tool Activity keeps finite non-negative Pi `durationMs` in memory; display it ahead of arrival-time estimates and include it in copies.
- A fresh RPC prompt with disposition `handled` fails promptly; it must not await a nonexistent settlement.
- Delivery union: `"steer" | "follow_up" | "prompt"`. Idle/waiting `/team-steer`, even `--queue`, upgrades to `prompt`; overlay steer/message must not pre-block idle/waiting.
- Prefer `wait_for_agents` over polling. With the session inbox, unseen decisions (`relay_raised`) take priority over `all_terminal`, even if raised before waiting. A timeout, cancelled wait (`aborted`) or empty registry (`no_workers`) is not completion. An explicit unknown ID is an error.
- Until settlement, keep a running worker out of terminal results, completion notifications and reuse. After `all_terminal`, check each result and any pending decisions. Settlement alone doesn't establish success, approval or reuse eligibility.
- The orchestrator handles routine choices. Only questions escalated to the user trigger decision warnings. Esc or unavailable UI leaves the question open. Don't repeat a deferred prompt or treat silence as consent.
- Match replies by worker and exact `relayId`. Acknowledge only successful delivery. Don't resend after a refresh warning. Record the actor, not the answer, in Activity. Never persist decision answers or widen permissions via a reply.
- Keep all relay-placeholder guards: `PLACEHOLDER_RELAY_VALUES`, relay-toast guard, worker prompt wording.
- `buildWorkerSummaryFromText` aliases are intentional: `read_files`/`changed_files` and `files_read`/`files_changed`.
- Close/cancel/prune: cancel non-terminal streams/processes; close idle/waiting RPC handles and maps exit to `exited`; prune removes terminal registry entries, disposes handles, folds usage into `prunedWorkerUsageTotals` once. No auto-prune.
- Reuse requires an attached, non-isolated `idle` or `waiting_followup` worker with no pending decisions and the same launch-affecting settings (`profile`, `model`, tools, cwd, prompt path, extension mode, thinking level, skills, trust/extensions). Refresh stats first; reject `contextPercent >= 80` or `contextRemainingTokens <= 32768`.
- Restore/reload: restored live workers become `exited`; never reattach old RPC processes. `session_start` sets `reloading = true`; tools and `/team-enable` call `ensureNotReloading()`.
- Broadcasts swallow per-worker errors and return per-worker results.

## Activity, transcripts, UI

- `record.textBuffer` is a retained assistant-text tail, capped at 4,000 lines/256 KiB. Transcript reads add `[transcript truncated: ...]` when older text dropped.
- Assistant chunks are memory-only, capped at 4,096 chunks/256 KiB. Keep at least one chunk on eviction. Reuse resets chunks, activity, final answer, summary, relays, `nextIndex`.
- Only assistant-role `message_end` updates assistant text, relays, final answers, and message usage; tool results belong to their tool Activity, never duplicate assistant rows.
- Final-answer text must not render as process Thinking. The private runtime stream marker carry/open flag spans deltas and flushes, resets on assistant-message boundary/reuse, and stays out of public state/persistence. Runtime extracts/dedupes final summaries; overlay fallback `synthesizeActivity` handles split final-answer markers across chunks, including char-by-char streams. Raw mode keeps original chunks.
- Copy payload order: task/summary/relays/usage/final answer/retained latest assistant-text tail/`## Activity`/`## Console timeline (Raw)`. Use retained-transcript helper so truncation notices survive display caps.
- Use pi-tui `visibleWidth`/`truncateToWidth`, not `.length`/`.slice`. `sanitizeText` preserves `\x1b` for trusted colors; `sanitizeTerminalText` strips hostile worker controls, including CR.
- Overlay row budget: `TEAM_DASHBOARD_OVERLAY_OPTIONS.maxHeight = "90%"` must match `OVERLAY_HEIGHT_PCT = 0.9`; update `tests/ui/overlay.test.ts` if changed.
- Console viewport reserves one header row: `renderConsoleBody` uses `rows - 1` for `maxTop` and slice.
- Widget spinner starts only while animated workers exist, stops on terminal/session shutdown, and `.unref()`s.
- `/team` `[n]ew` checks solo mode at modal-open and submit; always delegates fresh, never reuses selected worker.
- Overlay `dispose()` is idempotent and unsubscribes chunk/activity listeners on `q`/`esc`/host close.
- Active ping is bounded per worker. Timeout returns latest registry snapshot, persists a warning, and must not spawn duplicate stuck refreshes. Clear `activeRefreshes` on settle, prune, dispose.

## Config and launch

- Config precedence is file presence. Ignore project config until trusted. The nearest trusted project `.pi/agent/agents-team.json` replaces global `~/.pi/agent/agents-team.json`, even if invalid. Active invalid config disables delegation; non-winning fatal parse is diagnostic-only.
- Freshness toasts inspect only `LoadedTeamProjectConfig.activeConfigFreshness`: project-local, then global, then none. Dedup key = active scope + `scaffoldVersion` or `unknown`, stored via `Symbol.for("pi-agents-team.scaffoldFreshnessToasts")` on `globalThis`.
- `schemaVersion` and `scaffoldVersion`: `src/project-config/versions.ts`. Schema = parsing contract; scaffold = active-config freshness. Lifecycle, Pi compatibility, thinking `max`, and cost pass-through work do not by themselves change `TEAM_STATE_VERSION`, `TEAM_PROJECT_SCHEMA_VERSION`, or `TEAM_SCAFFOLD_VERSION`.
- Worker Pi preflight: source the host from Pi's exported `VERSION`; require a parseable worker version `>=1.1.0` before RPC spawn. Cache/coalesce by resolved command plus CLI entrypoint prefix. Old, missing, failed, or malformed probes are fatal; supported host/worker mismatches warn once per session and remain non-fatal. Do not require exact patch equality or add an upper bound.
- Bad `roles.<name>.thinkingLevel`: drop field, warn, keep role. Launch cascade: explicit request -> role default -> live `pi.getThinkingLevel()` -> `medium`; `max` is accepted but model-dependent, and the existing clamp toast fires if effective differs. Do not change built-in defaults merely to support `max`.
- Path scope is a launch check and prompt convention, not an OS sandbox. Explicit task roots expand `~` and `~/…`; use `./~` for a literal directory. Configured role roots resolve from the project root or global config directory without tilde expansion.
- User prompt strings are length-capped, sanitized, fenced, and wrapped in `<!-- BEGIN available-profiles -->` sentinels.
- Config writes use `src/util/backup.ts#atomicWriteFileSync`; `/team-enable` shallow-merges roles, `enabled`, `workerAccess`, `display`.
- Team profile names come from active config. Pi skills are separate `delegate_task.skills`; never bake installed skill names into prompts/examples/default roles.
- Cost totals are agents-only: exclude orchestrator cost, include retained `prunedWorkerUsageTotals`, honor `display.cost`. Treat Pi RPC `cost` as authoritative and pass fractional/tier-derived values through unchanged; never recompute cost from token counters or local pricing tables, and retain pruned cost exactly once.
- Routing mode is `TeamManager` state. `/team-enable on|off` without flags is session-only; `--local`, `--global`, deprecated `--persist local|global` persist it. Do not put routing mode in `PersistedTeamState`.

## Tests and docs

- Run `npm run check` before claiming code correctness. For doc-only edits, at least run `git diff --check`; run full check when behavior/tests changed.
- Target tests: runtime `tests/runtime/*`; control/comms `tests/control-plane/*`, `tests/comms/*`; config `tests/project-config/*`; commands `tests/commands/*`; UI/copy/widget `tests/ui/*`; prompts/profiles/package `tests/prompts/*`, `tests/profiles/*`, `tests/package-manifest.test.ts`.
- Command registration: `tests/control-plane/extension-wiring.test.ts`.
- Docs: operator-facing changes require `README.md` + `docs/operations.md`; runtime state usually `docs/architecture.md`; config changes `docs/profiles.md` + loader/extension tests; worker contracts `docs/prompting.md` and/or `prompts/*`.
- Version bumps update `package.json` and `package-lock.json` together, usually `npm version <patch|minor|major> --no-git-tag-version` unless a tag is requested.

## Avoid

Persisting raw outputs; bypassing `TeamManager`; treating toasts as conversation; auto-pruning; adding orchestrator tokens to `Σ`; leaving shims/unused exports/constants/`_var`; adding emojis unless asked; stripping ESC from trusted styling; pre-blocking idle/waiting overlay messages; documenting internal tolerance, such as relaxed final-answer tag variants, as public contract unless intended.

## Before sensitive changes

- Status/toasts/runtime: read `src/runtime/worker-manager.ts`, `src/runtime/event-normalizer.ts`, `src/control-plane/team-manager.ts`, `docs/architecture.md`, tests. For settlement changes run `npx tsx --test tests/runtime/event-normalizer.test.ts tests/runtime/worker-manager.test.ts tests/control-plane/team-manager.test.ts tests/control-plane/extension-wiring.test.ts tests/integration/team-flow.test.ts` plus `npm run typecheck`.
- Reload lifecycle: `/reload` tears down old runtime, disables jiti cache, re-runs factories, emits `session_start reason=reload`; clean external resources on `session_shutdown`.
- Pi version/launch: read `src/runtime/pi-version.ts`, `src/runtime/worker-process.ts`, `src/runtime/worker-manager.ts`, and extension mismatch wiring. Run `npx tsx --test tests/runtime/pi-version.test.ts tests/runtime/worker-process.test.ts tests/control-plane/extension-wiring.test.ts` plus `npm run typecheck`; preserve injectable probes, cache/concurrency coverage, Windows spawn selection, and worker-minimal args.
- Config/scaffold: read `src/project-config/loader.ts`, `src/project-config/versions.ts`, `docs/profiles.md`, freshness tests. Thinking `max` changes must also run `tests/types/thinking-level-drift.test.ts`, `tests/runtime/worker-process.test.ts`, `tests/control-plane/team-manager.test.ts`, and `tests/control-plane/toasts.test.ts` without changing built-in role defaults or version constants.
- Cost accounting: read `WorkerManager.refreshStats`, `src/usage.ts`, registry prune retention, and display formatting. Run `tests/runtime/worker-manager.test.ts`, `tests/control-plane/team-manager.test.ts`, `tests/control-plane/usage.test.ts`, and `tests/ui/usage-format.test.ts`; assert Pi-reported pass-through, worker-only aggregation, prune-once, no recomputation, and `display.cost` behavior.
- UI: read `src/ui/theme.ts`, `src/ui/overlay.ts`, `src/ui/status-widget.ts`, overlay/widget tests, pi-tui width rules.
- New command/tool: first check whether `/team` or existing tools cover it; update wiring tests/docs if added.

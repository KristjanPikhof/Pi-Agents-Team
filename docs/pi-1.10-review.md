# Pi 1.1.0 → 1.10.0: compatibility and team workflow review

Reviewed 2026-12-13 against `pi-agents-team` `2026.10.11` (`6285b63`). This is an analysis and release proposal, not a record of shipped changes. The [previous compatibility review](pi-compatibility.md) covers the upgrade **to** 1.1.0.

**Recommendation:** target Pi 1.10.0 for development, keep a reproducible 1.1.0 compatibility test, and fix session recovery before releasing. Then make the main product improvement a short, verifiable path from a request to an independently reviewed change. A worker finishing is not proof the task succeeded.

## What actually runs

| Surface | Evidence |
|---|---|
| Development | [Manifest](../package.json) and [lockfile](../package-lock.json): `@earendil-works/pi-ai`, `pi-coding-agent` and `pi-tui` pinned to 1.1.0. Local CLI reported 1.1.0. |
| Host and workers | Coding-agent/TUI peers and the [worker preflight](../src/runtime/pi-version.ts) accept `>=1.1.0`. Workers normally run `pi` from PATH, or a configured `rpc.command`. The PATH CLI here reported **1.10.0**. A dev dependency bump alone does not update either executable. |
| Upstream | [npm registry](https://registry.npmjs.org/@earendil-works%2fpi-coding-agent): 1.1.0 published October 7; `latest` 1.10.0 published December 11. Thirteen releases in between, counting 1.10.0. Node `>=22.19.0` and TypeBox `1.3.27` still match. |

### Compatibility experiments

Node 26.13.1, npm 11.20.0. Dependency and fixture variations were tested in disposable copies. The compatibility tests did not cover live provider-backed delegation or Windows execution. Disk failures were simulated.

| Experiment | Observed result |
|---|---|
| Unmodified checkout, `npm run check` | Typecheck passed; **590/591** tests passed. After warming the npm cache, the offline packed consumer failed to import `MCP_TYPESCRIPT_PREAMBLE`. |
| Same baseline, **only** the consumer fixture aligned to the full 1.1.0 package family | **591/591 passed**, including offline package installation, native import and RPC command registration. |
| Build from the original lockfile, install the resulting tarball into a 1.10.0 consumer | **Passed**: native import and all seven expected commands via offline RPC `get_commands`. This tests loading, not a complete delegation. |
| Update the three development pins to 1.10.0 in isolation | `npm run typecheck` and `npm run build` fail with TS4104. `npm test` separately: **587/591 passed**. Failures: old pin assertion, prepack hitting the same TS error, and two partial-write recovery tests. |
| `npm audit --omit=dev` on the original lockfile | **One critical direct dependency**: `cross-spawn@7.0.6`, with three Windows advisories. This is separate from the Pi API changes. |

**Why the old package test fails:** [Pi 1.1.0](https://registry.npmjs.org/@earendil-works%2fpi-coding-agent/1.1.0) uses caret ranges for sibling packages. A new consumer with only coding-agent and TUI pinned to 1.1.0 resolved `pi-codemode` and other siblings to 1.10.0. Even importing Pi **without this extension** then failed, although `pi --version` succeeded. The aligned fixture also pinned `chord`, `pi-agent-core`, `pi-ai`, `pi-codemode`, `pi-mcp` and `pi-telemetry` to 1.1.0. [Pi 1.10.0](https://registry.npmjs.org/@earendil-works%2fpi-coding-agent/1.10.0) pins its own siblings exactly. Fix the test fixture, not the public extension dependency tree.

## What changed upstream

The [tagged changelog](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/CHANGELOG.md) is the source for this selection. The table covers every published release in the interval, not every provider or model update.

| Pi | Change that matters here | Response |
|---|---|---|
| 1.2.0 | `before_agent_start` includes extension-triggered custom turns; startup counts as busy. | Test both turn types. The current handler uses `systemPrompt`, not the user-only `prompt`; no crash was found. |
| 1.3.0 | Active tools restored on resume; overlay completion closes the correct overlay. | Keep explicit tool selection. Test `/team` alongside another dialog. |
| 1.4.0 | Concurrent dialogs stack; codemode queues work. | Inherit the fixes. Codemode worker limits do not limit Pi RPC agents. |
| 1.5.0 | JSON Schema validation via `pi-schema`; [failed session appends roll back in memory](https://github.com/earendil-works/pi/issues/11460); extension update notices. | Fix recovery, test coerced/invalid tool arguments, and ship a short changelog in the npm artifact. No wholesale TypeBox rewrite needed. |
| 1.5.1 | Eligible idle caches may stay warm for up to 30 minutes. RPC cleanup and idle shutdown improved. | Reconcile costs after settlement; allow orderly shutdown. |
| 1.5.2 | Recovery for missing session working directories. | Test host resume. No worker-session migration for `--no-session`. |
| 1.6.0 | TUI render rows are readonly and may be cached; more startup events and RPC diagnostics. | Fix the overlay build. Handle warnings separately from fatal errors. |
| 1.6.1 | Windows RPC termination and incomplete-line parsing fixes. | Test the real process tree on Windows; retain bounded escalation. |
| 1.7.0 | Invalid model configuration reaches RPC diagnostics; resumed tool restrictions improved. | Surface actionable startup problems without dumping stderr. |
| 1.8.0 | `pi.appendUsage()`, idle-prompt race fix, Windows spawn updates, changed `SessionManager.open` directory semantics. | Treat native cost reporting as optional. Check worker launch and session reopen explicitly. |
| 1.9.0 | `getAllTools()` exposes output schemas; codemode lookups and MCP exposure changed. | Test indirect calls as well as advertised names. Do not broaden worker access. |
| 1.9.1 | Model section in system prompt, more complete export accounting, fixes to MCP teardown. | Preserve Pi's prompt and its usage totals; no local pricing table. |
| 1.10.0 | Pending namespaces replace codemode's `reachesTools` discovery; model switches update extension prompts; faster rendering; new thinking constraints. | Test late MCP registration and model switching. Keep explicit extensions and effective-thinking checks. No need to register a namespace for the seven existing tools. |

The [RPC contract](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/rpc.md) still distinguishes `agent_end` from `agent_settled`. Keep the retry, compaction, cancellation, late-event and handled-input guards. Do not replace settlement with a non-streaming state check.

## Release 1: make the upgrade safe

1. **Repair the append-failure path first.** [The extension](../extensions/pi-agent-team/index.ts#L838) uses an advanced leaf to recognize a failed append. New Pi can restore the leaf and index before rethrowing while a partial file tail remains. Two [fault-injection tests](../tests/control-plane/extension-wiring.test.ts#L581) left 651 bytes instead of 640. Check the captured file boundary independently of leaf movement. Distinguish no write, verified partial write, complete matching record, and ambiguous change. Never blindly truncate unrelated bytes. Block further compact writes and warn when integrity is unclear. Test both rollback models, reopen, reload and branch changes. Assert durable history, not that newer Pi retains a phantom entry.
2. **Fix the build and make version drift visible.** [DashboardLoader.render](../src/ui/overlay.ts#L1855) promises mutable rows but returns the child's readonly rows. Infer the child return type or copy where mutation is required. Move the three dev pins and lockfile together; separate dev-version assertions from minimum support. Run aligned minimum/latest packed consumers and mixed host/worker launch tests in CI. Keep the existing floor unless a required feature or failing matrix justifies changing it. Recommend current Pi to operators.
3. **Raise the direct `cross-spawn` lower bound to 7.1.2 and refresh the lock.** Test both the [probe](../src/runtime/pi-version.ts#L330) and [worker spawn](../src/runtime/worker-process.ts#L13) on Windows. The plugin's `^7.0.6` allows patched installs but does not require one. Review [GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m), [GHSA-m6qr-m48x-3xhh](https://github.com/advisories/GHSA-m6qr-m48x-3xhh) and [GHSA-w3gc-668g-rf8f](https://github.com/advisories/GHSA-w3gc-668g-rf8f). A plugin update cannot patch an old host's private dependencies.
4. **Protect worker shutdown and diagnostics.** [Worker disposal](../src/runtime/worker-process.ts#L193) currently escalates after 250 ms on POSIX and forces tree termination on Windows. On normal close, start with stdin EOF and a bounded grace period, then keep platform-specific forced cleanup. Cap and sanitize stderr. Surface extension warnings; explicitly cancel unsupported interactive RPC requests rather than hanging or auto-approving them.

## Release 2: fix silent supervision failures

These behaviors were reproduced with local mocks or in-memory probes. They are plugin issues, not attributed to the Pi upgrade.

| Failure | Acceptance test for the fix |
|---|---|
| [Waking an idle worker](../src/runtime/worker-manager.ts#L715) can return a previous approval alongside a new blocker when the new reply lacks a final block. | Scope answer extraction and deduplication to the new run. Missing means missing; identical valid answers on separate runs still work. Do not reset on retries or queued continuations. |
| [Waits compare question counts](../src/control-plane/team-manager.ts#L778). Replacing A with B can leave the orchestrator asleep; [ID prefixes](../src/comms/summary.ts#L101) can collide. | A new task-scoped question revision wakes the wait once, even at equal count. Include choices and assumption; acknowledge only after delivery. |
| [A failed broadcast](../src/commands/team-steer.ts#L54) can say “Steered”. `all` intentionally wakes idle workers. | Show delivered, failed, uncertain and skipped targets separately. Add a running-only option that rechecks status before sending. Keep `all` semantics. |
| [Opening the dashboard after restore](../src/control-plane/team-manager.ts#L547) can overwrite a saved finding with a refresh warning. | Keep diagnostics separate from the last substantive summary. Refresh twice: risks, next step and usage survive. Label it “saved summary only”. |
| [Solo mode](../src/prompts/contracts.ts#L146) says both “do not call delegate_task” and “delegate investigation”. | Emit a short solo instruction and retain inspection controls. With no workers, the default prompt bundle measured 10,768 bytes in solo vs 12,216 in team mode, excluding tool definitions. Measure token savings rather than inferring them from bytes. |

**Account for costs that arrive late.** An attached `--no-session` worker still has an in-memory session. [Eligible idle cache warming](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/settings.md) can generate usage after settlement. Assistant-only totals can also miss tool or summary costs. Request bounded, coalesced `get_session_stats` after settlement, on a usage-entry signal and before voluntary disposal. [Replace cumulative totals](../src/runtime/worker-manager.ts#L1546), never add snapshots. Reject stale replies across reuse, retain pruned cost once, and keep the team total workers-only. Do not let a stats timeout invalidate an answer. This is a source-derived risk, not a measured overcharge.

For operators who want no idle warming, Pi's global `cacheWarming: "streaming"` affects the host too. Later, consider opt-in [native subagent reporting](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/docs/extensions.md#piappendusagerecord) on 1.8+. Only forward uniquely attributable new usage records. A cumulative dollar amount cannot reconstruct provider/model attribution.

## Release 3: a fix-and-verify workflow in `/team`

[pi-subagents](https://www.npmjs.com/package/pi-subagents/v/0.90.0) documents workflow chains and review loops, [pi-messenger](https://www.npmjs.com/package/pi-messenger/v/0.15.2) documents reservations and parallel waves, and [pi-agent-teams](https://www.npmjs.com/package/pi-agent-teams/v/0.4.2) documents task dependencies, worktrees and quality gates. These are documented capabilities, not performance comparisons. Compete on how easily an operator can tell **what changed, what was checked, and what still needs a decision**.

1. **Brief:** extend [New task](../src/ui/overlay.ts#L1295) with a configured role, explicit writable roots, acceptance criteria and required checks. Today it cannot supply the scope required by the built-in fixer. Keep new launches fresh and enforce solo mode on open and submit.
2. **Coordinate:** through `TeamManager`, warn about equal or nested roots owned by launching or active writers, including reuse. Let the operator narrow the scope, queue the work or explicitly accept the overlap. Allow parallel readers. Ownership is coordination, not filesystem isolation.
3. **Verify:** hand the goal, affected diff, checks and open questions to a fresh reviewer. Tie the verdict to the reviewed revision; invalidate it if affected content changes. Permit one targeted repair and recheck, then stop with remaining blockers. No infinite retries or automatic merges.
4. **Decide:** show one compact result in `/team` and `agent_result`. Distinguish observed check outcomes from worker claims. Keep acceptance separate from worker lifecycle and detailed evidence in memory only.

Example outcome, not a new command or worker status:

```text
Task: Fix session recovery                    Needs decision
Changed: 2 files       Review: 1 blocker on current diff
Typecheck: passed (observed)   Windows: not run
Recovery: passed (worker reported)   Repair rounds: 1/1
Next: run Windows fixture before accepting
```

**How to judge improvement:** compare today's plugin and the proposed flow on the same fixtures, models and starting revisions: a simple fix, two disjoint edits, conflicting edits, a second relay, a failed check and a resumed session. Track median time and Pi-reported worker cost per accepted change, manual interventions, and missed blockers. Require zero stale approvals, missed replacement questions, false-success broadcasts or duplicate charges in deterministic tests. Do not claim a speedup until measured.

Defer general task scheduling, worker-to-worker chat and automatic worktrees until those tests show where coordination still costs time. Keep one visible orchestrator, compact persistence, explicit pruning and the current role defaults.

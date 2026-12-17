# Pi compatibility review

Use [Pi `1.10.0`](https://github.com/earendil-works/pi/blob/v1.10.0/packages/coding-agent/CHANGELOG.md) for development. The minimum host and worker version is `1.1.0`. You need Node `>=22.19.0`. Both test fixtures use TypeBox `1.3.27`.

**Native Windows has known test failures.** See the [platform results](#offline-interoperability-checks) before relying on worktrees or worker cleanup.

| Pi version | Support and evidence |
|---|---|
| Below `1.1.0` | Unsupported host; worker preflight rejects old, missing or malformed versions before RPC launch. |
| `1.1.0` | Minimum host and worker. Offline consumer with exact siblings including `chord` imports the native ESM tarball and registers seven commands. |
| `1.10.0` | Development pins for `pi-ai`, `pi-coding-agent` and `pi-tui`. Same installed-package checks with `pi-schema` instead of `chord`, plus source typecheck, tests and build. |
| Other supported versions | No upper bound or exact match requirement. Different supported host and worker versions warn once per session. Not every pairing has been exercised. |

Both fixtures run their installed CLI and check `get_commands` against `dist/extensions/index.js`, not the source shim. They don't call a paid model.

On Windows the extension uses `cross-spawn` `^7.1.2` to check versions and launch workers. The minimum Pi host can still include `7.0.6`. Upgrade Pi itself rather than overriding its dependencies.

## Offline interoperability checks

### 2026.12.17 platform results

| GitHub Actions runner | Node 22.19.0 | Node 24.x |
|---|---|---|
| Ubuntu | Passed | Passed |
| Native Windows | 31 tests failed | 31 tests failed |

The [release notes run](https://github.com/KristjanPikhof/Pi-Agents-Team/actions/runs/50094722128) and [baseline before the worker changes](https://github.com/KristjanPikhof/Pi-Agents-Team/actions/runs/50022827856) reported the same failing test names on each Windows job. Failures include Git worktree isolation, loading the packaged extension and shutting down worker processes. The results don't establish the cause. See [how to reproduce the checks](../CONTRIBUTING.md#compatibility-runner-no-push-required).

### Earlier macOS results

Candidate `81bff25932413e94a3a9b1a78c6000ba7b5ff602` passed `npm run check:matrix` on macOS 27.2.1 (Darwin arm64), Node `22.19.0`, npm `10.9.4`. All 814 tests passed, including both offline tarball imports. The build passed and `npm audit --omit=dev` reported zero vulnerabilities.

| Pi host | Worker `1.1.0` | Worker `1.10.0` |
|---|---|---|
| `1.1.0` | Passed, no version warning | Passed, one mismatch warning per session |
| `1.10.0` | Passed, one mismatch warning per session | Passed, no version warning |

The POSIX tests preserved paths containing spaces during probing and launch. Disposal terminated the worker, child and grandchild. A separate offline Pi `1.10.0` terminal check exercised `/team` at 112 and 224 columns without submitting a task. These results do not replace the [live smoke checks](operations.md#authorized-live-smoke-checks).

### Run the focused checks

After [installing both fixtures](../CONTRIBUTING.md#local-setup), keep their `node_modules` directories and run `npx tsx --test tests/integration/*.test.ts tests/runtime/worker-process.test.ts tests/control-plane/extension-wiring.test.ts`. Each fixture’s RPC host launches both worker versions through `WorkerManager` in temporary directories. The checks cover preflight, one warning per mismatched session, state, session statistics, local model selection, exact and empty tool lists, late MCP registration, nested tool visibility and shutdown by RPC EOF. They use no model prompts or real credentials. User and custom turn hooks and argument coercion are exercised separately in extension wiring tests.

## Install and recover

1. Check `pi --version` and run the configured worker command with its CLI prefix and `--version` instead of RPC flags. Update both if necessary. Prefer the target release.
2. Install the published package with `pi install npm:pi-agents-team` (add `-l` for project scope). On Pi 1.10.0, refresh installed extensions with `pi update --extensions`. Restart Pi and open `/team` interactively.
3. If commands are missing, check `pi list`, project trust and package activation. Retry installation after restoring registry access. For a regression, reinstall a known-good published version with `pi install npm:pi-agents-team@<version>` in the same scope, then restart. For failed worker probes, fix `PATH` or `rpc.command` and retry.
4. Restoring a session recovers compact summaries, not live processes. Relaunch detached workers. For oversized legacy sessions, start a new session and preserve the original for offline recovery. See [operations](operations.md#manage-persisted-session-growth).

## Historical review through Pi 1.1.0

The review covers all 13 published releases after 0.85.1 through 1.1.0, including 0.86.x and 0.87.x, which were absent from the supplied changelog excerpt. Sources: Pi's [release history](https://github.com/earendil-works/pi/releases), [1.1.0 changelog](https://github.com/earendil-works/pi/blob/v1.1.0/packages/coding-agent/CHANGELOG.md), and the installed 1.1.0 SDK declarations and RPC/CLI implementation.

### Changes applied

| Pi change | Extension response |
|---|---|
| 1.1.0 adds `agent_settled.aborted` | Cancellation wins over successful assistant output. A run cancelled before its first response becomes `aborted`, wakes waits, and cannot be reused. Duplicate and late settlement guards remain. |
| 1.1.0 adds tool `durationMs` | Keep the recorded duration in memory-only Activity. Console uses it instead of event arrival time; copies include milliseconds. Missing durations retain the display fallback. |
| 0.99.0 adds RPC input dispositions | A fresh prompt returning `handled` fails with a diagnostic instead of waiting forever for a run that never started. Handled input during a running task keeps the existing settlement guard. |
| 1.0.4 preserves MCP tools with `--tools` | Exclude `mcp__*` when the worker selects no server tool names, and exclude each unlisted MCP resource tool. Explicitly selected server/resource tools remain available. Empty lists still use `--no-tools`. |
| 1.0.4 adds patterns; 1.1.0 adds CLI `+name`/`-name` selectors | Worker role and override lists require exact names. Reject selectors and embedded separators so they cannot expand a declared tool set or bypass the edit/write scope check. |
| SDK and shared TypeBox versions changed | The original migration pinned Pi 1.1.0 and TypeBox 1.3.27 and raised the runtime minimum to 1.1.0. Host-provided modules remain peers. |

### Existing behavior checked

| Pi changes | Decision |
|---|---|
| 0.86.0 changes provider transcript context and JSON-compatible tool values; 0.87.0 adds context edits and actionable boundaries | Compile against the new types. The extension does not implement provider streams, rewrite agent history, exhaustively switch on session entries, or use the removed `shouldStopAfterTurn` API. Keep completion at notification-only `agent_settled`. |
| 0.86.0 fixes RPC steer/follow-up input hooks; 0.87.0 defers runs requested by settled handlers | Keep the existing RPC delivery and settlement guards. Do not treat `agent_end` or non-streaming `get_state` as completion. |
| 0.99.0 adds MCP/codemode/tool exposure and changes `--no-extensions` | Keep worker launches minimal. Roles can explicitly load `builtin:mcp`, `builtin:codemode`, or `builtin:llama.cpp` through `access.extensions`. Do not enable them in every worker. |
| 0.99.0 introduces the system theme; 1.0.0 defaults to fullscreen; 1.1.0 adds renderer `outputPad` | Keep Pi theme callbacks, terminal-width helpers, and the custom `/team` overlay. The extension has no custom tool-result renderer that needs `outputPad`. |
| 0.99.0 through 1.1.0 fix nested-tool, fast-mode, cache, and prompt-tier costs | Continue using Pi-reported session cost unchanged, including fractional values. Totals remain workers-only and retain pruned usage once. Do not add a local price table. |
| New chat models and thinking mappings | Use Pi's current model catalog and existing thinking-level cascade/clamp notification. Keep role defaults. Image and classifier catalogs are separate from worker chat models. |
| Provider retries, compaction, MCP shutdown, and OAuth fixes | Use Pi's fixes through the upgraded worker runtime. Existing diagnostics remain observational until settlement. |
| 1.1.0 adds OSC 7501 program status | Let Pi report the visible session's status. Worker RPC state remains the authority for the team dashboard; do not add terminal escape parsing. |

### Operator migration from pre-1.1.0

Upgrade both the host and any custom `rpc.command` to Pi `>=1.1.0`, then restart Pi. The extension still permits newer worker versions and warns once per session when host and worker versions differ.

Rename Azure provider references from `azure-openai-responses` to `azure` in Pi auth, models, settings, and role model IDs. Replace worker tool patterns or additive selectors with exact names. Explicitly load required Pi built-ins in `access.extensions`; MCP tools also need exact names in `access.tools`.

Team state, project schema, scaffold versions, and built-in role defaults stay unchanged because this release does not change their formats. See [operations](operations.md), [role configuration](profiles.md), and [runtime architecture](architecture.md) for the current behavior and validation commands.

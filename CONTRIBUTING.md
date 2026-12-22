# Contributing

Start with [local setup](#local-setup). Before changing how workers start, stop or answer questions, read the [worker lifecycle rules](CLAUDE.md#load-bearing-invariants).

## Local setup

Use Node `>=22.19.0`. Development validation uses exactly Pi `1.11.0`. The supported host and worker minimum is Pi `1.1.0`. npm and `package-lock.json` are the only supported dependency and lock workflow; do not add or regenerate a Bun lock.

```bash
git clone git@github.com:KristjanPikhof/Pi-Agents-Team.git
cd Pi-Agents-Team
npm ci
npm install --prefix tests/fixtures/target-consumer --ignore-scripts --no-package-lock --no-save --no-audit --no-fund
npm install --prefix tests/fixtures/minimum-consumer --ignore-scripts --no-package-lock --no-save --no-audit --no-fund
npm run check            # typecheck + all tests, must be green before you push
```

On clean CI and locally, run both fixture installs online with the same npm cache used by the tests. `npm ci` alone does not fetch both Pi families. After clearing the cache or changing pins, remove each fixture’s `node_modules` and repeat both installs. Keep both fixture `node_modules` directories for the [mixed RPC tests](docs/pi-compatibility.md#offline-interoperability-checks). The package tests separately copy only each fixture manifest, install the packed extension with `--offline`, and run that consumer’s own Pi CLI. Exact sibling pins prevent mixing Pi releases through caret ranges.

Run the source shim against your working copy without going through `pi install`:

```bash
pi -e ./extensions/index.ts
```

This checks the local-development path. Pi loads `extensions/index.ts` through `jiti`; it does not check the compiled or published package entrypoint. To exercise the TUI overlay, start Pi interactively and enter `/team`. Do not use `-p "/team"` as an overlay check: `-p` submits a prompt and does not exercise interactive overlay input or rendering.

Validate the compiled and published paths separately:

```bash
npm run build
pi -e ./dist/extensions/index.js
npx tsx --test tests/package-manifest.test.ts tests/package-publish.test.ts
```

Installed consumers use the compiled npm package. The focused package tests check the `dist/` manifest contract, pack the package, install it offline, and import it from a clean consumer. Direct Git package installs are not supported because `dist/` is ignored and Pi's Git install flow does not build it.

## Compatibility runner (no push required)

`.github/workflows/pi-compatibility.yml` runs `npm run check:matrix` on Ubuntu and native Windows with Node `22.19.0` and `24.x`. Run it in a clean, disposable checkout: it runs `npm ci`, reinstalls both fixture dependency trees, runs `npm run check --offline` once (including package imports and all four RPC pairs), builds, then audits production dependencies. Registry access is required for bootstrap and audit. No Pi login, model credentials, GitHub token or paid provider is needed. Use a Windows account that can create file symlinks (Developer Mode or equivalent) for the existing self-extension tests.

To test a local commit on another machine without publishing a branch, run these commands on the source machine and transfer the archive plus the printed commit ID and SHA-256 through an approved channel:

```bash
git rev-parse HEAD
git archive --format=zip -o ../pi-matrix.zip HEAD
shasum -a 256 ../pi-matrix.zip
```

On **native Windows**, install Node `22.19.0`, npm and Git. From PowerShell in a clean directory containing the archive, compare the hash with the sender’s before extracting, then run:

```powershell
Get-FileHash .\pi-matrix.zip -Algorithm SHA256
Expand-Archive .\pi-matrix.zip -DestinationPath '.\Pi matrix'
Set-Location '.\Pi matrix'
$env:npm_config_cache = Join-Path $env:TEMP ('pi-cache-' + [guid]::NewGuid())
npm.cmd run check:matrix *> ..\windows-matrix.log
$code = $LASTEXITCODE
Get-Content ..\windows-matrix.log
if ($code -ne 0) { throw "Matrix failed: $code" }
```

**Known Windows failures:** The [2026.12.17 matrix](docs/pi-compatibility.md#offline-interoperability-checks) passed on Ubuntu. Both native Windows jobs failed 31 tests each. Compare the failing test names, not just the total. WSL doesn't exercise the native Windows code paths.

To compare platforms, run `npm run check:matrix` on the same commit. In your report, include:

- Commit SHA, OS, Node and npm versions, exit status and test totals.
- Both offline package imports, the four host/worker combinations and the command with spaces in its path.
- Cleanup results for the worker, child and grandchild, plus build and audit results. Note any steps that didn't run.

Redact local paths before sharing logs.

### Offline interactive check

Use simulated RPC to test decisions and the dashboard without starting a paid worker:

```bash
npx tsx --test tests/integration/decisions.test.ts tests/integration/dashboard-task.test.ts tests/ui/overlay.test.ts
```

These tests cover questions arriving before a wait, direct replies, deferred prompts and scoped edits. To inspect the real interface separately:

1. In an isolated environment without credentials, launch `./node_modules/.bin/pi --offline --no-session --no-approve --no-extensions -e ./extensions/index.ts`.
2. Open `/team`, visit tabs `1` through `4`, return to `1` and press `n`. Press Esc, then `q`. **Don't submit a task.** Offline mode alone doesn't prevent provider charges.
3. Repeat at a second terminal width. Record widths and outcomes, not raw terminal output.

## Commands

```bash
npm run typecheck        # tsc --noEmit
npm test                 # tsx --test root and nested tests (node:test runner, node:assert/strict)
npm run check            # typecheck + test, one shot
npm run build            # compile the publishable package into dist/
npm run build:publish    # same publish build, used by prepack
npx tsx --test tests/integration/smoke-proof.test.ts  # offline smoke assertions
```

`npm run smoke:runtime` and `npm run smoke:team` are billable, not development prerequisites. Follow the [authorized POSIX procedure](docs/operations.md#authorized-live-smoke-checks) only after provider, model and spend approval.

Run a single test file with `tsx --test tests/runtime/worker-manager.test.ts`.

Run dependency changes with npm and commit the resulting `package-lock.json`. Do not use Bun or another package manager to resolve this repository.

Both build commands run `scripts/build-publish.mjs`. The script clears `dist/`, compiles source files to native ESM JavaScript plus `.d.ts` declarations, and copies `prompts/` and `profiles/` into the output. `npm pack` and `npm publish` run `prepack`, which calls `npm run build:publish`; publishing also runs `prepublishOnly` (`npm run check`). Keep `dist/` ignored because it is generated for packaging, not maintained as source.

## Test discipline

Unit tests lean on `MockWorkerTransport` / `MockWorkerHandle` in `tests/runtime/test-helpers.ts` instead of spawning real `pi` processes. Use `setState(patch)` to drive `isStreaming` from outside; `autoCompletePrompt: false` lets tests emit the exit event manually via `completePrompt()`. When you change the transport shape, check which tests rely on `autoCompletePrompt`, `promptText`, and `setState`. Those are the only seams for testing runtime behavior without a real Pi process.

### Matched offline simulation (POSIX)

From a checkout with the baseline Git object and dependencies installed, run in Bash:

```bash
(
  set -eo pipefail
  d=$(mktemp -d ./baseline.XXXXXX)
  trap 'rm -rf "$d"' EXIT
  git archive 6285b63485f1c536e1b30eea42b23eb8e20d7c91 | tar -x -C "$d"
  for f in tests/integration/candidate.test.ts tests/control-plane/worktree-fixture.ts tests/runtime/test-helpers.ts; do cp "$f" "$d/$f"; done
  npx tsx --test "$d/tests/integration/candidate.test.ts" tests/integration/candidate.test.ts
)
```

Both managers use the same installed dependencies and scripted RPC transport. The fixture writes once per launch, counts repeat writes, checks two distinct settled file outcomes (not reviewer approvals), and counts one intervention for each conflict deferral, timeout inspection or decision reply. A missed decision means no correct replacement wake within 200 ms. Elapsed time includes that artificial timeout; mock cost is a fixed 0.01 per session, not Pi billing. Do not infer speed or savings. `npx tsx --test tests/integration/*.test.ts` separately exercises candidate-only review, recovery, worktree and handoff behavior.

## Before opening a PR

Run `npm run check`. Keep the documentation and tests for each change in the same commit.

| If you changed… | Update… |
|---|---|
| Commands, dashboard keys, tool parameters or delivery | [README](README.md) and [operations](docs/operations.md) |
| Role selection, permissions, paths or config errors | [Profiles](docs/profiles.md) and relevant project-config, control-plane or prompt tests |
| Worker responsibilities, waits or final answers | [Orchestrator instructions](prompts/orchestrator.md), [worker instructions](prompts/agents/) and [prompting guide](docs/prompting.md) as applicable |
| Registered slash commands | Command lists in `tests/control-plane/extension-wiring.test.ts` and `tests/package-publish.test.ts` |
| Profile names | `profiles/*.md`, `prompts/agents/*.md` and `src/profiles/default-profiles.ts` |

## Package layout

```text
extensions/index.ts                 # local-development shim and source package entrypoint
extensions/pi-agent-team/index.ts   # source implementation entrypoint, registration, and UI wiring
dist/extensions/index.js            # generated npm/Pi entrypoint (native ESM)
dist/**/*.d.ts                      # generated TypeScript declarations
src/runtime/                         # worker process, RPC client, event normalizer, worker manager
src/control-plane/                   # team manager, task registry, persistence snapshots
src/comms/                           # steer/follow-up routing, passive ping, summary parser, relay extractor
src/profiles/                        # packaged profile specs + loader
src/safety/                          # launch policy and path-scope validation
src/ui/                              # status widget, dashboard text, interactive overlay
src/commands/                        # operator slash commands
src/util/                            # clipboard, Levenshtein, shared helpers
prompts/                             # orchestrator and per-role worker contracts
profiles/                            # markdown profile definitions
tests/                               # unit + integration coverage (node:test)
scripts/smoke/                       # runtime-worker and team-flow smokes
```

## Conventions

- Strict TypeScript, ESM (`"type": "module"`).
- Tests use `node:test` and `node:assert/strict`, not jest/vitest/bun.
- TypeBox (`typebox`) defines tool parameter schemas. Keep schemas and the params shape passed to `TeamManager` in sync.
- Don't add emojis to files unless asked. The widget uses braille spinner and ASCII glyphs on purpose.
- Don't leave backward-compat shims when you remove something. Git history is the record.

## Anti-patterns

[`CLAUDE.md`](CLAUDE.md) has the full list. A few worth repeating here:

- Don't persist transcripts or raw events. `WorkerManager` buffers them in memory on purpose.
- Don't bypass `TeamManager` from commands. Commands are thin wrappers; the control plane is the only place that touches the registry and the runtime.
- Don't treat notifications as chat. Only user escalations trigger a question toast. The orchestrator receives a separate, bounded wake-up for unattended decisions.
- Don't auto-prune terminal workers. Pruning is operator-initiated from the `/team` overlay with `p`.
- Don't add orchestrator token usage to the widget's `Σ` row. Pi's footer already shows it.

## Reporting issues

File bugs and feature requests at [github.com/KristjanPikhof/pi-agents-team/issues](https://github.com/KristjanPikhof/pi-agents-team/issues). A good report includes the session reason (`startup` / `reload` / `resume` / `fork` / `new`), the worker profile, and the last line of the relevant toast or widget text.

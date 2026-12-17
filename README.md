# Pi Agents Team

Pi main session acts as the coordinator, while background RPC workers execute the tasks. The orchestrator does not view complete transcripts from the workers, receiving only concise summaries and one `<final_answer>` block per worker. Meanwhile, the user can monitor cost, tokens, active workers, readable Activity, Raw diagnostics, and the retained/latest assistant-text tail.

<p align="center">
  <img width="auto" height="900" alt="pi-agents-team" src="https://github.com/user-attachments/assets/5dd744c3-3fef-4c9c-9e1a-29443f0570bb" />

</p>

- **Repo:** [`git@github.com:KristjanPikhof/pi-agents-team.git`](https://github.com/KristjanPikhof/Pi-Agents-Team)
- **Updates:** See the [changelog](CHANGELOG.md) and [Pi compatibility matrix](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/pi-compatibility.md) for upgrade and recovery steps.
- **Requires:** Pi ([`@earendil-works/pi-coding-agent`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)) `>=1.1.0` (tested with `1.10.0`), Node `>=22.19.0`, and Git. npm and `package-lock.json` are the authoritative dependency workflow for this repository.

Workers keep running through Pi retries and compaction. When Pi settles, the team reports unresolved provider failures, aborts, and output-limit stops instead of treating them as successful idle workers. Cancelling a worker clears its queued messages before aborting it.

## Install

Install the published package from npm:

```bash
pi install npm:pi-agents-team
```

`pi install` persists the package source in your Pi settings, so future sessions load it automatically. For project-local package activation, run:

```bash
pi install -l npm:pi-agents-team
```

Use `pi config -l` only to enable or disable local packages or override local resources. Package activation is separate from `<project>/.pi/agent/agents-team.json`, which configures team roles after the package is active.

To try the extension for one run without writing settings, launch Pi with `-e` instead:

```bash
pi -e npm:pi-agents-team
```

The npm package ships native ESM JavaScript and TypeScript declarations. Its package export and Pi extension entry both resolve to `dist/extensions/index.js`; the packaged prompts and profiles also live under `dist/`. Direct Git package installs are not supported because `dist/` is ignored in the repository and Pi's Git install flow does not build it.

## Start a task

Open `/team`, press `n` and type a goal, for example `Explain how login works` or `Update README.md to document setup`. **New task** opens inside the dashboard. The **Agent** row shows who will run and whether they can edit files. Tab to it and use ←/→ to change agents.

Press **Enter** to preview, check the paths and press **`y`** to launch. Use `p` to change paths. If the team can't suggest a path, it asks for one instead of giving access to the whole project. Esc returns to the draft, then to your previous dashboard view.

**Quick** runs one agent. For an edit with independent review, Tab to **Mode** and press Space to choose **Verified**. The reviewer sees changed text, including deletions, and can request one repair and recheck. Verified is a review process, not a guarantee of success.

**Git isolation** is off by default. Turn it on with Tab and Space to work in a separate checkout. Check the base and destination, then press uppercase `I` to create it and launch. Nothing merges automatically. Checks, reviewer selection and other settings are under **Advanced**. [Walk through a task](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/operations.md#complete-a-scoped-task).

## See what's happening

Open `/team` and use **↑↓** to choose a task. Questions and problems come first. The preview shows the selected agent’s update and recent tools in plain language, such as **Reading a file** (`read`). On a narrow terminal the preview moves below the tasks.

- **Enter** replies directly to a pending decision. Otherwise it opens details and results. **d** shows details without replying. **3** opens Console with tool inputs and output. It remembers whether you last viewed Activity or Raw.
- **4** shows the cost breakdown. The selected agent’s cost is part of the team total, not an extra charge. Pi’s estimate isn’t a provider bill.
- **n** starts a task. **?** shows more shortcuts. **q** closes the dashboard without stopping the team.
- **p** removes all idle and stopped agents. If this could discard pending questions, reviews or required checks, read the warning and press **P** to confirm or Esc to go back.

## Who answers worker questions?

**Awaiting orchestrator** means the orchestrator handles the decision using the existing brief. **Awaiting you** means it needs permission or a choice only you can make. Pick an option, type a reply, or press Esc to leave the question open. Normal chat goes through the orchestrator. You don't need to copy IDs.

To answer directly, use **`/team reply`** or press **Enter** on a question in `/team`. Choose the question if there are several, then type a reply or select an offered answer with **↑↓**. **Enter** sends it. **m** and **s** still send ordinary messages without resolving a decision. A reply doesn't change write permissions.

In interactive team mode, unattended questions can start a billable orchestrator turn, including for tasks launched from `/team`. The extension groups questions and limits these wake-ups to three per user turn. `/team-enable off` disables automatic wake-ups without stopping existing workers.

## Run a local checkout

Use the TypeScript entrypoint when developing from source:

```bash
git clone git@github.com:KristjanPikhof/pi-agents-team.git
cd pi-agents-team
npm install
pi -e ./extensions/index.ts
```

Pi loads this local-development shim through `jiti`, so a build is not required before each run. This checks the source path only; it does not validate the compiled or published package entrypoint. Validate those paths separately:

```bash
npm run build
npx tsx --test tests/package-manifest.test.ts tests/package-publish.test.ts
```

[Prime both npm fixture caches](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/CONTRIBUTING.md#local-setup) before running package tests. They pack from clean source, install offline, and check the compiled extension’s seven commands with Pi `1.1.0` and `1.10.0`.

The [live smoke checks](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/operations.md#authorized-live-smoke-checks) are separate, billable POSIX checks. They require explicit approval, a spend limit, an absolute Pi 1.10.0 CLI path and a provider/model ID. Each marker must come from the approved provider/model before the loop ends and match the result at settlement. `npm run check` uses an offline stand-in instead.

Review, plans, model rules, worktrees, templates, budget alerts and native usage reporting are opt-in. The [offline matrix](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/CONTRIBUTING.md#compatibility-runner-no-push-required) covers both Pi endpoints on POSIX. Native Windows execution remains unverified.

## Operator commands

Slash commands available once the extension is loaded. The orchestrator's own tool surface (`delegate_task`, `wait_for_agents`, `agent_result`, etc.) is documented in [prompting](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/prompting.md); you don't invoke those directly. See [operations](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/operations.md) for dashboard keys, copy output, steer semantics, and troubleshooting.

| Command | What it does |
|---|---|
| `/team [worker-id\|worktrees]` | Use `worktrees` for explicit cleanup. Open the live dashboard. Tabs cover Workers, Inspect, Console, and Cost; `/team <worker-id>` opens Inspect for that worker in TUI sessions. RPC/non-TUI sessions print a summary dashboard instead. |
| `/team-steer <id\|all> [--running-only] [--queue] <message>` | Use `all --running-only` to skip idle workers. Broadcast receipts identify delivered, failed, uncertain and skipped targets; a lost acknowledgement or timeout is uncertain. Check current status before retrying by ID, never by broadcast: an idle wake can still be accepted or rejected after timeout. Running workers receive `steer` by default; `--queue` sends the message after the current turn. Idle or waiting workers are woken with a fresh prompt. |
| `/team-stop <id\|all>` | Stop one worker or all live and reusable workers. Running/starting workers are canceled, idle/waiting workers and their descendants get up to 1.25 seconds for orderly shutdown (Windows requires successful job setup first), and already stopped workers are skipped. |
| `/team-copy <id>` | Copy task, summary, final answer, retained assistant tail, Activity, and Raw diagnostics to the clipboard. |
| `/team-result <id> [--retry]` | Show the result and review receipt. Without a final block it can show retained assistant text. Use `--retry` only for an offered standalone reviewer retry. |
| `/team-enable on\|off [--local\|--global]` | Toggle routing between **team** and **solo**. Solo omits team instructions and the role catalog but keeps controls for existing workers. Without a flag the change is session-only; `--local` or `--global` persists `routingMode` to that config scope. |
| `/team-init [global\|local] [--force]` | Scaffold `agents-team.json` with built-in roles, schema/scaffold markers, default routing, and worker access defaults. Existing files require `--force`, which backs up the previous file first. |

In TUI sessions that support editor autocomplete, type `@` to complete tracked workers (`@w1`) and `$` to complete configured roles (`$reviewer`) while writing prompts or command arguments.

### Dependency plans (TUI, opt in)

Optional [workflow templates](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/profiles.md#workflow-templates) live alongside roles in the winning trusted configuration. They are data, never startup actions. In a trusted `/team` → `l` draft, Ctrl+T cycles templates. Edit inputs, press Enter to preview, then `b` to edit goals. Confirm review with `v` if requested and launch with `y` or `i` then `I` for isolation. Keep inputs free of secrets. [Seven-step example](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/profiles.md#example-reviewed-parser-change)

Open `/team`, press `l` (lowercase L), paste a [JSON plan](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/operations.md#run-a-dependency-plan), then Enter to preview and `y` to confirm. `delegate_task` with `plan: true` opens the same local editor seeded with one brief. Never send the graph as a tool argument. Plans run 1–16 fresh steps, up to four at once. Success requires one canonical `<final_answer>` with a substantive headline and `deliverable: ready` from the original ordinary prompt, or a current independent approval. Waking a settled worker cannot complete its old dependency or preserve its retry. Reopen `l` for owners, blockers, cancellation and eligible retries. Cancelling a reviewed step holds its slot until the active writer, reviewer or repair worker finishes cleanup. Plans are session-only and never replayed.

Optional [model routing](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/profiles.md#task-class-model-routing) previews explicit, role, task-class or live host selection before dispatch. It verifies the selected model before waking a worker, including broadcasts, and never switches providers to rescue an unavailable route.

Set `"workerBudgetUsd": 2.5` in `agents-team.json` for a one-time advisory warning at $2.50 of worker spending. It never stops work. `/team` → **Cost** separates attributable task and workflow costs from shared sessions. [Cost reporting](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/operations.md#see-aggregate-token-usage-and-cost)

For isolated review, open `/team` → `l`, preview a one-step or multi-step plan, press `i`, then confirm with uppercase `I`. All steps share the detached checkout, not the original. Prerequisites: a trusted, clean Git repository root with a committed HEAD and no gitlinks or hidden index flags, permission for paths outside the project, and explicit confirmation. See [worktree safeguards](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/operations.md#worktree-safeguards).

Inspect shows location and base. Use `/team worktrees` for explicit cleanup after manual integration, verification and pruning. Cleanup refuses gitlinks, active or retained workers and overlapping scopes, including aliases. Cancellation, reload and prune never remove a checkout. After reload use `git worktree list --porcelain` to rediscover it; ownership is not restored.

## Session persistence and recovery

Pi Agents Team writes compact worker transitions to Pi's append-only JSONL session. It persists bounded worker/profile identity, terminal status and timestamps, compact summaries, and Pi-reported usage. Task metadata, prompts, paths, relays, final answers, transcripts, stream deltas, activity/tool output, process IDs, raw runtime errors, and lifecycle guards stay out of the persisted payload.

Runtime churn and timestamp-only refreshes add no records. A terminal transition or substantive terminal summary/usage revision writes a v2 `worker_terminal` record; prune writes `worker_pruned`. Each compact record is at most 16 KiB of serialized UTF-8, with Unicode-safe trimming. Reload replays the active branch only, deduplicates records by ID, ignores malformed or future entries, and reads legacy v1 state through the compact allowlist. Restored live or reusable workers become `exited` because their RPC processes are not attached, while saved summaries and authoritative usage remain available.

Worker totals update in the background after settlement and when Pi reports new usage, including tool results, compaction and idle cache warming. Results are ready at settlement even if Cost is still catching up. The orchestrator is excluded. Close, prune and reload request one last worker total. **Best effort** means the final amount could not be confirmed, for example when a worker needs SIGTERM to shut down. Pi’s global `cacheWarming` setting can cause idle workers to incur charges; the team does not change it.

Restored workers are detached snapshots. Inspect and result views distinguish saved summaries from unavailable verbatim answers. Refresh warnings do not replace saved findings or usage.

**If compact persistence is disabled:** Stop Pi and check the session JSONL offline. Reopen a verified session or start a new one. `/reload` alone cannot clear a session integrity block.

**Storage warning:** Pi session JSONL is append-only. Reload, prune, tree navigation, and fork do not physically shrink the session file. At 10,000 recognized compact records or 64 MiB of compact payloads on the active branch, the extension warns once and recommends a genuinely new session. To reclaim disk space, start a new session or perform an offline migration while Pi is stopped. This release does not repair existing multi-gigabyte legacy sessions, which may be unsafe to resume. See [operations](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/operations.md#manage-persisted-session-growth) for the recovery procedure and measurement details.

## How it works (in a nutshell)

The orchestrator may answer trivial, already-known or tiny bounded asks directly; substantial investigation, review, mapping, tests, and multi-file work goes to background workers. 

For delegated work, the orchestrator **picks a role** from the loaded config (seven [built-ins](https://github.com/KristjanPikhof/Pi-Agents-Team/tree/main/prompts/agents) by default: explorer, fixer, reviewer, librarian, observer, oracle, designer) and calls `delegate_task`. The runtime spawns `pi --mode rpc --no-session` and feeds the worker its role prompt plus a task prompt that requires the final reply to wrap the deliverable in a `<final_answer>…</final_answer>` block. If `delegate_task.skills` names installed Pi skills, worker skill discovery is enabled and the worker is told to load and apply those requested skill names from its available skill context.

Roles can also declare `access.extensions` when a worker needs a custom provider/model extension. The default `worker-minimal` launch disables ambient extension discovery with `--no-extensions`, then passes each explicit source with Pi `--extension`/`-e`, so a model such as `myAnthropic/claude-opus-4-7` can be made available without loading the full orchestrator into the worker.

Dashboard tasks always start fresh. Edit paths are instructions, not a filesystem sandbox. On conflict, narrow the paths, defer or explicitly approve the overlap. While launching, Esc or `q` closes the dashboard without cancelling the request.

A brief can include `acceptanceCriteria` and `requiredChecks` as lists of strings. Workers report checks. For independent review of a fresh scoped writer, select Verified or confirm `delegate_task.reviewerProfile` in the TUI. The reviewer receives bounded before/after text for changed files, including deleted content. Do not opt in for confidential material that cannot be shared with the reviewer. Review requires one canonical implementation block and a complete list of changed files matching the scoped worktree since launch. Only a trusted interactive operator can supply and confirm local check commands. Opt-in allows one scoped repair on blocking findings, then a fresh recheck of all affected files. A repair must change scoped content, not just repository metadata. Further blockers need a decision. Without review, checks stay report-only.

Read the review receipt in Inspect (`r` refreshes), `/team-result <id>` or `agent_result`. Only an accepted, current revision is ready for handoff. If repair stalls, the separately labelled last review describes the blocked revision, not the repair. Even a declined check’s receipt becomes stale when the workspace changes. If offered, `/team-result <original-id> --retry` launches one replacement reviewer, never another repair. Team tools return task IDs rather than copying live briefs into Pi result metadata. For writable tasks supply `pathScopeRoots` and `pathScopeAllowWrite: true`.

`delegate_task` shows a launch title such as `Launching fixer agent` (or `Reusing fixer agent (w1)` for warm reuse), then returns one compact receipt line such as `w1 · Build seam (t1)`.

The chat preview puts questions and failures before active workers, with up to eight worker rows. Finished workers appear only as a count, so they cannot hide running agents. Routine rows show the task and elapsed time once; questions and failures add a short detail. `/team` keeps the full registry. Both views use the Pi theme's accent for work in progress, warning for questions, error for recovery, and dim text for finished workers. When every worker has finished successfully, the preview shows `All agents finished` and a `/team-result <id>` shortcut. Agent usage totals remain below the preview when cost display is enabled.

To include attributable worker charges in Pi’s own session totals, set `"nativeUsage": true` in `agents-team.json` and `/reload` (off by default, Pi 1.8+). Coverage is partial. An uncertain write pauses native reporting for that session across `/reload` and branch changes. Team `Σ` still counts only agents; **do not add it to Pi’s combined total**. See [cost reporting](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/operations.md#see-aggregate-token-usage-and-cost).

The seven team tools request Pi's preferred strict JSON-schema sampling, so supporting providers produce schema-valid arguments while other models keep the normal tool-calling fallback. Worker launches inherit Pi's current effective thinking level unless the tool or role overrides it.

Startup warnings and extension notifications appear in Console, not in worker answers. Headless workers cancel extension dialogs rather than approving them. Launch errors omit private worker output. If Pi cannot read the cancellation during startup, the team stops the worker after one second.

Worker RPC events get normalized into compact in-memory state: status, last tool, last summary, pending relay questions, token usage, known context budget, and a bounded Activity stream. Pi compaction and branch-summary retry events appear as informational Activity rows without changing worker lifecycle state. `agent_end` marks the end of a model loop but is not completion; a worker becomes successfully idle and result-ready only when Pi emits `agent_settled`. Unanswered decisions block reuse. Cancelled settlements stay `aborted`, including cancellation before the first assistant response. Tool Activity and copies keep Pi's recorded execution duration when available. Console opens in Activity with auto-follow on. Each row starts with a colored, bold tool name and a muted command/path/search summary. Status and duration line up on the right, running tools animate, and the selected row has a theme-colored background. Tool results stay in their tool’s details instead of appearing again as assistant messages. Select a row with `↑` / `↓` and press `enter` to hide or show its output; errors stay expanded. Manual navigation pauses following; `f` or `G` resumes it. Long output keeps an explicit hidden-line count such as `… +14 lines hidden`. The footer shows common shortcuts; `?` reveals more actions for the current selection. Workers lists tasks beside or above the selected agent’s preview. Inspect puts questions, summaries, and results ahead of long instructions; `d` shows or hides full task and assistant-text details. Cost keeps the agent total visible while scrolling and switches to labelled usage blocks when a table will not fit. Raw remains available for debugging. In Console, `r` toggles Activity and Raw; outside Console, `r` refreshes worker state. Tool status and git-style `+` / `-` output use the active Pi theme roles while keeping plain-text markers for copies. Worker-controlled terminal text is sanitized before render/copy surfaces. Inspect summarizes the same source under `Recent activity`. Copy payloads put `## Activity` before `## Console timeline (Raw)` and show a retained assistant-text tail with an explicit truncation note when line or byte caps are hit. Raw transcripts/events are not persisted or used as a synthesis fallback.

Subagent reuse is context-aware: same-scope idle workers are normally reusable below 50% context, fresh workers are preferred above 70%, and reuse is rejected at or above 80% context or at/below 32768 remaining tokens. The orchestrator waits with `wait_for_agents` (no orchestrator polling, wakes early on new relay questions; workers can still incur charges), answers each decision with `agent_message` using its `workerId`, `relayId` and explicit `message`, waits again, reads each worker's `agent_result`, and synthesizes one user-facing answer. A changed decision wakes the wait even when the question count stays the same; duplicate updates do not. The worker sees the matching question and its options as quoted context, separate from the answer. Only one reply per decision can be in flight. If a reply is accepted but the status refresh fails, do not resend it. Waits remain active through intermediate `agent_end` events and finish successfully only after `agent_settled`. `wait_for_agents` returns human-readable outcomes such as `Wait: all agents finished`, `Wait: relay question raised`, `Wait: timeout`, `Wait: aborted`, or `Wait: no agents` with a `Next:` instruction. `agent_result` is the authoritative worker deliverable: a compact title/task/relay/summary wrapper plus the verbatim `<final_answer>` block, or an explicit missing-block message when no final answer was extracted. Waking an idle worker starts a fresh result: its previous answer cannot stand in for a missing block. Worker transcripts are not persisted or used as a fallback synthesis source.

Writers reserve their declared roots before launch, reuse or idle wake. On case-insensitive volumes, case variants of new filenames also overlap. Overlapping writers must narrow their roots, wait for settlement, or [explicitly approve the reported overlap](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/operations.md#write-ownership). Cancellation and uncertain RPC failures keep roots reserved through writer shutdown. Readers can run in parallel. This is coordination within one team, not a sandbox.

Optional config lives at `~/.pi/agent/agents-team.json` (global) and/or `<project>/.pi/agent/agents-team.json` (nearest ancestor of cwd). Project-local config is ignored until Pi reports that the current project is trusted; global config and built-ins still work. Once trusted, the project file fully replaces global; nothing merges across layers. Role names are free-form, so you can **rename the seven defaults**, **drop the ones you don't need** or **add your own**. Top-level controls include `enabled: false` (dormant mode) and `workerAccess.allowPathsOutsideProject: false` (restrict delegated worker path scopes to the project root/current cwd; prompt-file containment remains unchanged). Scope containment checks follow symlinks even for files not yet created under an existing directory. Use `/team-init` to scaffold a config file and `/team-enable on|off` to toggle routing without editing JSON.

Path-shaped role prompts must resolve to regular files; otherwise the active config is invalid and delegation stays disabled. Prose-shaped prompt strings remain available for intentional inline prompts.

Tip: `/team-init local` writes the packaged role defaults (`explorer`/`observer`: `low`, `oracle`/`reviewer`: `high`, `designer`/`fixer`/`librarian`: `medium`) rather than your current live Pi thinking level. `max` is available as an explicit opt-in when the selected Pi model/provider supports it; Pi may clamp it to a lower effective level. Existing defaults, schema/scaffold versions, and config files do not change or regenerate automatically. Delete a role's `thinkingLevel` when you want that role to inherit through the launch cascade instead. Do not write `"thinkingLevel": "default"` or `""`; both are invalid and get dropped with a warning.

Config freshness warnings are based on the active config layer only: project-local wins by file presence, otherwise global. A stale or missing active `scaffoldVersion` produces a soft boot warning and the file keeps loading; refresh explicitly with `/team-init <local|global> --force` (backs up first).

## Documentation

| File | Covers |
|---|---|
| [Architecture](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/architecture.md) | Layering, runtime flow, state contract, animation layer. |
| [Operations](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/operations.md) | Install, dashboard keys, copy flow, steer semantics, troubleshooting. |
| [Profiles](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/profiles.md) | Default roles, how to create your own, prompt resolution, project vs global config, version bumps, launch-time safety. |
| [Prompting](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/prompting.md) | Orchestrator + worker prompt contracts, the `<final_answer>` rules. |
| [Contributing](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/CONTRIBUTING.md) | Local dev setup, tests, smoke scripts, package layout. |
| [Claude notes](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/CLAUDE.md) | Load-bearing invariants and anti-patterns. Read before touching state transitions. |

## License

[MIT](LICENSE). Copyright © 2026 Kristjan Pikhof.

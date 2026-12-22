# Operations guide

See the [docs index](./README.md) for a task-by-task map, [Setup](./setup.md) for install and local checkout instructions, and [Troubleshooting](./troubleshooting.md) for quick symptom lookup.

## Quick start

You need Node `>=22.19.0` and Git. Development validation uses exactly Pi `1.11.0`. The supported host and worker minimum is Pi `1.1.0`.

1. Run `pi install npm:pi-agents-team` in your terminal, then start a new Pi session.
2. Open `/team` and press `n`. Type a goal, such as `Explain how login works without changing any files`.
3. Press Enter to preview the agent and its permissions. Press `y` to launch or Esc to go back. Running agents can incur provider charges.
4. Return to `/team` to check progress. Press `d` for details or Enter to answer a pending question.

| I want to… | Go to |
|---|---|
| Choose which files an agent can edit | [Complete a scoped task](#complete-a-scoped-task) |
| Answer a question or leave it for later | [Answer a decision](#answer-a-decision) |
| Understand a review or retry | [Review and check approval](#review-and-check-approval) |
| Check results and costs | [Worker results](#inspect-a-workers-result) · [Usage and cost](#see-aggregate-token-usage-and-cost) |
| Run the extension from source | [Local verification commands](#local-verification-commands) |
| Fix a problem | [Troubleshooting](#troubleshooting) |

**Large-session warning:** Older multi-gigabyte sessions may be unsafe to resume. Start a new session or [migrate the log offline](#manage-persisted-session-growth) while Pi is stopped.

## Pi 1.11.0 upgrade

Install with `pi install npm:pi-agents-team`. On Pi 1.10+, use `pi update --extensions` to refresh configured packages. Check `pi list`, restart Pi and open `/team`. See the [compatibility matrix and recovery steps](pi-compatibility.md) if commands are missing or worker probes fail.

- Upgrade the host and any custom worker command to Pi `>=1.1.0`, then restart Pi.
- Pi now defaults to fullscreen. `/team` uses the same overlay; select `tuiMode: "regular"` in Pi settings if you want terminal scrollback.
- Worker tool lists use exact names. Replace wildcard and `+name`/`-name` entries with explicit tool names. Unlisted MCP tools stay excluded.
- `worker-minimal` disables Pi's built-in extensions too. Add required built-ins such as `builtin:llama.cpp` to `access.extensions` when a role needs them.
- Azure users must rename `azure-openai-responses` to `azure` in Pi auth, model/settings files, and role model references, or log in again.

Console tool durations use Pi's recorded execution time when supplied. Copy payloads include that time in milliseconds. Cancellation reported by `agent_settled.aborted` ends the worker as `aborted`, even before output; partial output remains inspectable. A fresh prompt intercepted by a worker input extension fails with a diagnostic instead of waiting indefinitely for an agent run.

## Manage persisted session growth

Pi Agents Team stores compact v2 `worker_terminal` revisions and `worker_pruned` transitions in Pi's append-only JSONL session. Routine running-state churn and timestamp-only refreshes do not write. Terminal status, substantive terminal summary or usage revisions, and prune transitions do write. Each compact record is capped at 16 KiB of serialized UTF-8; trimming keeps Unicode code points intact.

Prune controls the dashboard, not the physical file. Reload, prune, tree navigation, and fork do not remove JSONL entries or reclaim disk space. If you need to reclaim space:

1. Prefer starting a genuinely new Pi session.
2. If the old history must be retained, stop Pi and use an offline migration that writes a new session file. Keep a backup and do not edit the active JSONL in place.
3. Do not resume an existing multi-gigabyte legacy session expecting this extension to compact or repair it.

Persisted sessions warn inclusively when the active branch reaches either 10,000 recognized compact records or 64 MiB of recognized compact payload bytes. The byte count covers JSON payloads only. It excludes Pi's JSONL framing, legacy v1 entries, malformed or future-version entries, inactive branches, other entry types, and the total session file size. A warning is deduplicated while the branch stays above a threshold and rearms after measurement drops below both thresholds, such as after switching to a smaller branch. Ephemeral sessions suppress this physical-growth warning.

Writes follow `prepare → synchronous append → commit`. Append failures keep the failed record and untouched suffix for retry, while the latest observed terminal summary and usage remain available for a later prune. Each flush is limited to two batches: the retained suffix, then one batch derived from the latest state. Shutdown disposes workers while the persistence listener is still attached, then performs a final bounded flush. If data is still unsaved, look for this warning:

```text
Pi Agents Team: a compact persistence append still failed during final retry; the uncommitted transition could not be saved before teardown.
```

If Pi reports **compact persistence is disabled**, stop Pi and back up the JSONL before inspecting it offline. A failed append can leave Pi's index out of sync even when the extension removed a verified partial record. Unidentified bytes are left untouched. Reopen only a verified file with complete JSON lines and valid parent links, or start a new session. `/reload` reuses the blocked manager. Unsaved transitions may be lost.

Tree navigation retries pending data on the origin branch before moving. Cancelled or aborted navigation leaves that data retryable there. Once navigation is confirmed, unresolved old-branch records are discarded rather than written to the new branch, and the extension warns that they were isolated.

Restore replays recognized records from the active branch only. Compact records are deduplicated by record ID; malformed and future-version entries are ignored. Legacy v1 snapshots remain readable, but only their compact allowlisted fields are recovered. Restored live or reusable workers are marked `exited` because no RPC process is attached; their compact summary and authoritative usage remain.

## Complete a scoped task

Open `/team` → `n`, type a goal and press **Enter**. Try `Explain how login works` for a read-only task, or `Update README.md with a setup example` for an edit. Check the agent, model, directory and allowed edits. Press `p` to change paths, `e` to edit the draft, or `y` to approve and launch. On small screens, scroll with ↓ to see all permissions before confirming. Previewing does not start an agent.

- **Quick** (default) runs one fresh agent. Checks are worker reports, not independently observed results.
- **Verified** is for edits in Git. Tab to Mode and press Space. A separate reviewer receives before/after text, including deletions. You authorize at most one scoped repair and a fresh recheck. Review can still stop or report blockers. See [review and check approval](#review-and-check-approval).
- **Git isolation** (default off) works with either mode. Tab to it and press Space. Use repository-relative instructions. Ignored files and empty folders in the source are not copied; choose tracked paths or new paths instead. Check the source, base and new checkout, then press uppercase `I` instead of `y`. An isolated task uses one plan slot; monitor it with `l`. No automatic merge or cleanup. See [worktree safeguards](#worktree-safeguards). Required checks in isolation need Verified.

The suggestion uses configured roles, not the selected worker. Clear edit requests such as `Fix` or `Update` suggest a writer; questions and ambiguous requests default to read-only. Check the choice, especially for goals in other languages. In the session directory the preview looks for explicit existing paths (`src/login.ts`, `src/`) or a unique filename match for a simple request like `Fix the login bug`. The search is local and bounded. If unsure, it asks for a file or folder. It never grants the whole project by default. Paths are instructions, not a sandbox.

### Rehearse a scoped edit

For an offline rehearsal without provider credentials, run `npx tsx --test tests/integration/dashboard-task.test.ts tests/integration/dashboard-composer.test.ts` from a prepared source checkout. These tests use simulated RPC and disposable Git checkouts. To follow the steps interactively, use an authorized session: confirming launch sends a model request.

1. In a disposable checkout with a tracked text file `a`, open `/team`, press `n`, type `Fix a` and press Enter. Supply `a` when asked what the agent can edit. Optionally Tab to Advanced, press Space and enter Criterion `a contains fixed` and Check `read a`.
2. Leave Quick selected for an ordinary task. Press Enter, inspect the directory, paths and current owners, then `y` once. If rejected, narrow or defer.
3. Use `1` for Workers, `2` for Inspect, `3` for Console (`r` switches Activity/Raw), `4` for Cost if enabled. A loop ending is not completion. Wait for settled idle, check unresolved questions, read `/team-result <id>` and independently inspect `git diff -- a` and `git status --short`. Stop on missing output, unexpected paths or incorrect content. Close with `c` when finished; read any receipts before pruning with `p`.
4. For independent acceptance instead, choose a reviewer **before** preview and follow [the review procedure](#review-and-check-approval). If an observed check fails, review stops even if the worker claimed success. Correct the problem and start a fresh reviewed task; `--retry` cannot bypass the check.

## Preview a worker model

Enable [task-class routing](profiles.md#task-class-model-routing) to see the model and reason before `delegate_task` launches. Request `taskClass: "inspect"` on the tool or in an individual plan brief. The task composer inherits the role or host. Plan previews include reviewer models; independent reviewers use their own role or the host, repairs repeat the writer's selection. Recheck a changed preview before confirming. A changed inherited model after approval blocks pending routed launches. Reopen the plan with the intended model rather than relying on fallback. No automatic provider retry or global setting change occurs.

## Worktree safeguards

Isolation requires a trusted session at the physical Git root, a clean index and working tree (including untracked files), and permission for outside-project paths. Gitlinks (including uninitialized submodules), assume-unchanged and skip-worktree entries are unsupported even when `git status` looks clean. Preview and confirmation both check the index. A preview pins HEAD, repository identity and a fresh location in the system temporary directory. Confirmation rechecks them before creating a detached checkout under an exclusively created parent. A collision, symlink substitution or failed checkout stops launch. Inspect partial results with `git worktree list`; only an empty parent known to belong to the failed attempt may be removed automatically. Worktrees share Git metadata and are not a sandbox.

From `/team` → `l`, preview a plan (one step is fine), then press `i`. Inspect the base, destination, scopes and roles. Uppercase `I` confirms creation **and** authorizes all steps to share that one checkout. Use `e` to return to editing. Ordinary `y` on the normal preview still launches in the session checkout. The graph cannot mix workspaces. Source-relative and absolute in-repository roots map to their counterparts without broadening the role; symlink roots, Git metadata and outside roots are refused. Keep instructions repository-relative. Workers launch with `--no-approve`; they do not inherit source project trust. Check approval is separate: verify the exact isolated cwd and argv each time. Do not reuse isolated workers.

Set `reviewerProfile` on the writer for fresh independent review, optional repair and recheck there. Only confirmed same-workspace successors can consume this plan’s acceptance. Nothing transfers into another plan or checkout. Before starting dependent work elsewhere, manually integrate and verify the resulting revision there.

### Preserve, integrate and clean up

1. In Inspect, note the **Location** and **Base**. `/team worktrees` lists live session locations even after pruning. Esc keeps everything. Cancellation, shutdown, pruning and reload do not delete worktrees. These are temporary directories: protect valuable work before OS cleanup.
2. From the source repository, use `git worktree list --porcelain` to rediscover checkouts, including after reload. Match the exact path and HEAD. Inspect `git -C "<checkout>" status --ignored`, `git -C "<checkout>" diff <base>` and the commit history. Preserve untracked and ignored files separately. Before leaving detached HEAD, save the work on a uniquely named branch and commit the intended changes there. Never move an existing branch to recover work.
3. Review, integrate manually in the intended source branch and run checks there. Confirm the isolated commits are reachable from its HEAD. Switch the clean linked checkout back to detached HEAD at its saved commit if necessary. Squashed or cherry-picked equivalents do not establish ancestry; inspect those manually.
4. Finish or cancel outstanding plan steps. Read receipts before `/team` → `p` (prunes terminal workers). In a trusted TUI use `/team worktrees`, select the location, verify the source and base, then explicitly confirm removal. The manager refuses active plans, retained workers, overlapping scopes or write reservations, unowned or replaced directories, locked operations, gitlinks, dirty, ignored or hidden files and unintegrated HEAD or reflog commits. The confirmed plan reserves the whole checkout: standalone workers and other plans cannot enter via a descendant directory, symlink alias or overlapping scope. Cleanup checks both worker launch directories and current tasks. It never forces removal, merges or deletes branches. After reload it cannot reclaim ownership: inspect manually and only after preserving and verifying the work use normal non-forced `git worktree remove "<checkout>"` from the source repository.

## Run a dependency plan

Define reusable [workflow templates](profiles.md#workflow-templates) in the active `agents-team.json` and reload. Invalid definitions disable delegation; correct the file rather than regenerating it. Template check names are requests for evidence, not commands or consent.

In a positively trusted TUI session open `/team` → `l` (then `n` if monitoring a plan). Ctrl+T cycles configured templates and the blank editor, **replacing the draft**. This option is absent from tool-seeded drafts. Edit the JSON input values and press Enter. Scroll through the expanded steps, scopes, routes, dependencies, checks and workspace. `b` edits the goals by step ID, `e` returns to inputs and discards goal overrides. Neither can change roles or opt-ins. Press Enter to revalidate. Esc cancels without launching.

For templates requesting review, `v` allows sharing changes (including deletions), one scoped repair and recheck per reviewed step. This does not start work. Then `y` launches in the session checkout or `i` previews isolation and uppercase `I` creates and launches. A `worktree` template requires `i` then `I`; `y` cannot substitute. Edits and changed previews clear approvals. Trust, team mode, model and scope are checked again on submission. Local check commands still require separate approval. See the [seven-step example](profiles.md#example-reviewed-parser-change).

In `/team` press `l` (lowercase L), then `n` if an earlier plan is showing. Paste JSON locally; a bracketed paste replaces the whole draft (32,768 characters max). Replace the example roles with configured ones. When explicitly requested, `delegate_task` with `plan: true` and ordinary title, goal, profileName and expectedOutput opens this editor seeded with one step. Do not send the graph through chat or tool arguments: Pi records those independently.

```json
{"parallelism":2,"steps":[
  {"id":"map","needs":[],"brief":{"title":"Map tests","goal":"Identify coverage gaps","profileName":"explorer","expectedOutput":"Gaps by module"}},
  {"id":"audit","needs":["map"],"brief":{"title":"Audit tests","goal":"Inspect failure cases","profileName":"reviewer","expectedOutput":"Prioritized findings"}}
]}
```

Enter previews roles, scopes, prerequisites and owners. Scroll with arrows, `e` edits, Esc discards, `y` authorizes the plan. Changed ownership requires another look. IDs start with an ASCII letter, then letters, digits, `_` or `-` (32 characters total). Give each of 1–16 steps a unique ID and an explicit `needs` array. Use parallelism 1–4. Declaration order breaks ties; active write owners defer overlaps. No override, reuse or per-step cwd. Steps get their own brief, not earlier workers’ permissions or output. Refer to shared artifacts in the goals when needed.

For writers add `"pathScope":{"roots":["src"],"allowWrite":true,"allowReadOutsideRoots":false}`. Ordinary `deliverable: ready` plus a substantive headline is a worker claim, not proof. For independent acceptance add `reviewerProfile` and optionally `requiredChecks` to a scoped writer. Confirmation authorizes sharing scoped before/after text including deletions, one repair and a fresh recheck. Checks still require separate operator approval. A review chain holds one slot. Changes to reviewed content, reuse, pruning, open relays or failed settlement can block handoff. Inspect each result before relying on it.

An ordinary step needs exactly one `<final_answer>…</final_answer>` block with no surrounding prose. Waking the worker with a new prompt invalidates the original step and its retry, even if its task ID stays the same. Stopping scheduling while a prompt is being acknowledged does not release a live writer. Cancelling a reviewed step targets its active worker, which may be the implementation, reviewer, repair or recheck. The slot stays occupied while that worker shuts down, even though the row already shows cancellation. If cancellation reports an RPC error but confirms process termination, the cancelled step stays blocked and independent work can use its slot.

Reopen `l` to see slot usage, owners and reasons. Select with arrows, `x` cancels a step, `r` retries a missing/invalid ordinary deliverable once on a fresh worker. Confirm either with `y`; Esc backs out. Retry can repeat side effects: inspect the previous work first. Cancelled steps never restart. Accepted predecessors are not rerun. Cancel unreachable steps to finish a blocked plan before starting another. Plan reviews cannot use standalone `--retry`. Solo, orchestrator abort, cancel-all and session teardown stop scheduling; already dispatched work may still need `/team-stop`. No graph survives restore. Inspect workers normally with `agent_status`, `wait_for_agents` and `agent_result`; waits cover their targeted workers, not future steps.

## Inspect the team

```text
/team
/team <worker-id>
```

In TUI sessions with Pi's autocomplete provider API, the editor also understands natural team references:

| Trigger | Suggests | Example |
|---|---|---|
| `@` | tracked workers by id, role, status, or task title | `@w1` |
| `$` | configured worker roles | `$reviewer` |

Suggestions appear at the start of a token after whitespace. File completion is suppressed inside those `@` / `$` tokens so paths and team references do not fight each other.

- `/team` opens the interactive dashboard overlay in TUI mode, or prints a compact refreshed dashboard summary in RPC/non-TUI mode. Treat it as the full live worker registry: running, queued, idle/reusable, recent terminal, error, and retained-cost state are all reachable there rather than through separate status commands.
- Press `1` for Workers, `2` for Inspect, `3` for Console or `4` for Cost. Tab and Shift+Tab cycle through views. In Workers, select a task and press `d` for details. Enter opens a reply if a live question is pending.
- `/team <worker-id>` skips the roster and opens the overlay on that worker's Inspect tab in TUI mode (tab completion suggests live worker ids). RPC/non-TUI mode stays summary-only; use `/team-result <worker-id>` for the authoritative final deliverable.

Opening the overlay triggers an active RPC refresh so token counts and streaming status are current. Press `r` outside the Console tab to re-ping. In Console, `r` toggles between the default Activity view and the Raw/debug view. Refreshing does not extend the chat preview's five-minute retention for terminal failure rows. The full registry remains available in `/team` until you prune it.

While the initial refresh is in flight, the overlay shows a compact loading spinner. If a worker refresh times out, `/team` shows the latest registry snapshot instead of hanging and marks the worker with an active-ping timeout warning. The overlay is theme-aware and uses the Pi host's active `Theme` for colors, borders, and status accents.

The chat preview shows one heading with status counts, followed by up to eight worker rows. Questions come first, then failures, then work in progress. Finished workers stay in the counts and never take a row from an active worker. Overflow names what is hidden, for example `+ 3 active · /team to view`. Each routine row shows its task once, with elapsed time aligned on the right; narrow terminals put the task on a second line. Only questions and failures add a detail line. Elapsed time uses the current task start on reused workers and stops at the last event for terminal workers.

Both the preview and `/team` use the active Pi theme: accent for work in progress, warning for questions, error for recovery, and dim text for finished workers. Status labels and glyphs remain visible alongside color. A green `All agents finished` appears only when every tracked worker is done and no question or failure remains. Idle workers without a result stay labelled idle. The preview links to `/team-result <id>` when results are available and no worker rows remain. Agent-only `Σ` usage stays below the preview when cost display is enabled, including retained usage after pruning.

The bottom line shows `Working...` during orchestrator, worker or decision activity, otherwise `Idle`, with rotating tips. A request for your input takes priority, even in solo mode: `Awaiting you · Reply in chat or /team reply`.

### Answer a decision

**Awaiting orchestrator** means the orchestrator handles the choice, even for dashboard tasks. **Awaiting you** means it needs permission or clarification. Only escalated questions trigger a decision warning toast. A worker’s assumption is never approval.

- **In chat:** name the worker and give your answer. The orchestrator matches it to a live question and forwards it. If the match is unclear, it asks for clarification.
- **Directly:** run exactly `/team reply` (no ID or answer after it). With a UI, pick a question across workers if prompted, then choose an option or **Write a reply**. Without a UI, use chat. Esc or **Answer in chat instead** sends nothing.
- **In `/team`:** select a worker in Workers or Inspect, press Enter, pick its question if needed, then type or select an answer and press Enter. Esc cancels; `d` inspects without replying. **Saved decision** is not live.

Only an accepted, targeted reply clears that question. Ordinary `/team-steer`, `s`, `m` and `agent_message` without `relayId` do not. Check Activity for who answered. If delivery succeeded but refresh failed, inspect status; do not resend.

In team mode, unseen questions not yet escalated to you can start up to three billable supervision turns between user prompts when the TUI is idle with no queued messages. The grouped notice names worker IDs, not question text; it neither answers nor consumes questions. Solo mode, abort, reload and shutdown suppress automatic starts. At the limit, use chat or `/team reply`.

### Dashboard keys

Inside the `/team` overlay:

| Key | Action |
|---|---|
| `1` / `2` / `3` / `4` | Jump to Workers / Inspect / Console / Cost |
| `tab` / `shift+tab` | Cycle tabs |
| `↑` / `↓` (or `j` / `k`) | Select workers or Activity rows; scroll Inspect, Raw Console, or Cost. Manual navigation pauses follow in Inspect / Console |
| `enter` | Workers and Inspect: [answer a live decision](#answer-a-decision), otherwise open or toggle details. Console Activity: toggle selected row details. |
| `d` | Open Inspect or toggle full details without replying. |
| `PgUp` / `PgDn`, `b` / `space`, `ctrl+u` / `ctrl+d` | Page up / page down. The plain-key aliases are Mac-friendly when Page keys are unavailable |
| `g` / `G` | Top / bottom. In Inspect / Console, `G` also enables follow at the tail |
| `f` | Toggle follow mode in Inspect / Console |
| `s` | Steer the selected worker — opens an inline single-line input |
| `m` | Send a message to the selected worker (auto-routes by status) |
| `n` | [Start a fresh task](#complete-a-scoped-task) from a goal. Solo blocks both opening and submitting. Reuse is orchestrator-only via `delegate_task.reuseWorkerId`. |
| `l` | Edit or monitor a dependency plan, including templates and isolation |
| `c` | Close (idle / waiting_followup only) — disposes the RPC handle |
| `x` | Cancel — aborts and shuts down a running worker |
| `p` | Remove all idle and stopped agents. If a warning appears, `P` confirms and Esc cancels. |
| `r` | Re-ping workers outside Console; inside Console, toggle Activity / Raw |
| `y` | Copy the selected worker's task, summary, final answer, Activity, and Raw console diagnostics to the clipboard |
| `?` | Show/hide extra shortcuts for the current view and selection |
| `q` / `esc` | Close overlay (`esc` also cancels a modal) |

### Review and check approval

**Choose Verified only if you can share the changes.** The reviewer receives the before-and-after text and file modes, including deletions, but not the writer's transcript.

1. **Choose a reviewer.** Start a fresh edit in Git with explicit paths. Check the suggested role under **Advanced** or confirm the exact `delegate_task.reviewerProfile` in the TUI. The role needs `read` and no extensions. Review uses only the configured tools from `read`, `grep`, `find` and `ls`.
2. **Approve checks separately.** In a trusted TUI, verify the working directory or the team's own isolated checkout. Enter a JSON array containing the absolute executable path and its arguments, then confirm. Never paste an untrusted command. Skipping or failing a required check stops review.
3. **Wait for the verdict.** Idle means a worker stopped running, not that the reviewer accepted the changes. Verified allows one fresh writer to address blockers within the original physical roots, followed by a fresh review. Approve any check commands again. A second block needs your decision.
4. **Read the current receipt.** Press `r` in Inspect after edits. `/team-result <id>` and `agent_result` recheck evidence when you read it. After a repair, use the implementation ID shown for that revision. The selected worker's final answer always belongs to that worker.

The receipt separates worker-reported checks from observed results. It also shows worker IDs, revision fingerprint, paths, verdict, blockers, repairs, worker costs and next steps. **Pending** means wait. Stopped, incomplete, blocked and stale reviews do not count as acceptance. **Last reviewed evidence** describes the earlier revision until the recheck succeeds. Don't use it to approve a repair. Changed files also make failed or declined check evidence stale. Refreshing usage doesn't affect retry eligibility.

**Why review can stop:**

- Pi must be able to identify the Git revision and capture the scoped files before launch. Each snapshot can hold 8 MiB of text. Encoded evidence across both rounds must fit 64 KiB. Missing, oversized, binary or non-UTF-8 content and changed symlinks stop review rather than sending incomplete evidence.
- The writer must settle with one final block and list each changed path once, including additions and deletions. A no-op, changed root target, extra or missing path, or multiple blocks stops review before check approval. A repair must change scoped content and report all affected paths from both rounds. Unrelated edits or a new commit alone don't count.
- Cancelling the request (even during acknowledgement), switching to solo, shutting down or failing a prerequisite stops progression. Switching back or answering a question doesn't reset the one-repair limit.

If a reviewer failed or returned an invalid verdict, use `/team-result <original-id> --retry` only when offered. This spends one additional reviewer launch for the workflow, requires current successful implementation evidence, and never repeats checks or a repair. A first valid block can still use the original repair allowance. Cancellation, unanswered relays, failed checks and exhausted repairs are not retryable this way. Receipts are live only; read them before pruning or reloading.

### Edit a task before launch

Press `n` to open **New task** inside the dashboard. The **Agent** row shows the suggested role and its edit access as you type. Tab or ↑/↓ moves between fields. On Agent, use ←/→ or Space to change the selection. Space also changes other options or opens **Advanced** for reviewer (Verified), path, criterion, check, context and working directory. Ctrl+R cycles roles. Ctrl+V cycles eligible reviewers, then returns to Quick. Ctrl+N adds a line to a list. Leave an entry empty to omit it. Manual paths take priority over suggestions. Just viewing a suggestion with `p` does not pin it when you change the goal. Writers need at least one path; changing directory requires manual paths. Isolation uses the session directory only.

Enter previews the task. Quoted paths display spaces as `\u0020` so they stay visible across line breaks. Use ↑/↓ to scroll, `p` to edit paths, `e` or Esc to edit the draft and Esc in the editor to discard. If the model or edit destination changes, preview again. While launching, Esc or `q` closes the dashboard without cancelling the request. Check `/team` before retrying. Rejections keep the draft while the dashboard stays open. Cancelling the draft restores the previous dashboard view. A successful ordinary launch selects the new task in Workers. For an isolated task, use `l` to check progress. On overlap, `n` returns to paths to narrow, `d` defers for a manual retry (no scheduled launch), and `o` then `y` explicitly approves that overlap. New owners require a new decision.

### Read the dashboard

**Workers** puts questions and problems above work in progress and finished tasks. Each task shows its title and elapsed time, then the agent, role and status. Time stops at the last observed event when the agent stops. `[reuse]` marks idle or waiting sessions that may be reusable, subject to the normal launch and context checks. Isolated sessions cannot be reused for another task. `>` and a highlighted background mark your selection. Page keys move by the number of agents visible. If there are no tasks, press `n` to start one. In solo mode, close the panel and run `/team-enable on` first.

Use **↑↓** to see a question, error, update or result beside the list, or below it in a narrow terminal. **Recent tools** shows up to three actions, newest update first. For example, `▶ Reading a file` means `read` is running; `✓ Read a file` means that tool finished successfully, not that the whole task passed. `✗` marks a failed tool. Use **3** to see the command, path or output in Console. The shortcut reads **Raw console** if you left it in Raw mode. **d** opens Inspect, including the full text of questions. Neither action approves anything.

**Team cost** includes all agents, even those cleared from the list. The amount beside `w1`, for example, is that agent’s session cost, which may cover more than one task. It is already part of the team total. `est.` flags incomplete accounting. These are Pi’s usage figures, not a provider bill. Press **4** for the breakdown. Turning off `display.cost` hides both figures and the Cost tab.

All tabs use your Pi theme. The footer shows common actions; `?` adds navigation and shortcuts for the current selection. A transient `» …` line shows action or refresh feedback.

Inspect starts with the task title and worker settings, then questions or errors, summary, and final answer. Recent activity and labelled usage follow. Full instructions (including requested acceptance criteria and checks), read/changed-file lists, and retained assistant text start collapsed; press `d` to expand or collapse them without opening a reply. This avoids scrolling through a long delegation prompt to find the result. Details reset when selecting another worker. `f` and `G` still support following expanded assistant text. Inspect reads the retained transcript only while details are expanded; copies always include it.

Worker text is sanitized before display or copy. Report formatting preserves headings, tables, lists, code indentation, and stack traces while wrapping to the available width. All tabs keep their footer and frame within the terminal row budget; their scroll ranges update when the terminal resizes.

Console opens in Activity with auto-follow on. Each row puts the tool name in bold and color, followed by a muted summary. Status (`[running]`, `[ok]`, `[error]`, or `[info]`) and duration line up on the right. Read/list tools use the theme’s blue syntax role, searches use its purple syntax role, shell commands use amber, and edits use the accent. Custom themes control the actual colors. Successful status is green; errors are red. Running tools show an animated indicator. File tools show a path, searches show a pattern, and shell tools show the command. Select a row with `↑` / `↓` to read its output. Press `enter` to hide or show details; errors stay expanded even when another row is selected. Long output shows a hidden-line count such as `… +14 lines hidden`.

Manual navigation pauses following so new output does not move you away from the row you are reading. Press `f` or `G` to resume following the latest activity. `g` selects the first row; page keys scroll through expanded output. Selected rows use a `>` marker and the theme’s selection background. A blank line separates activities. Tool output stays in expandable details and is never repeated as an assistant message; empty assistant messages add no row. Tool names, errors, and diff-style output use the active Pi theme; `+` / `-` / `±` markers also survive plain text copies.

Process notes include compaction and retries without marking the worker complete. Streamed final-answer bodies stay out of Thinking rows, including markers split across chunks and reports spanning many flushes. The completed report produces one final-answer entry; unfinished report text remains available in Raw and expanded Inspect details. Final-answer rows show the headline, with parsed `Headline`, `Risks`, and `Next` fields in their details. The full final answer remains in Inspect, `/team-result`, and copies. Press `r` to switch to Raw diagnostics, which retain timestamped assistant chunks and console events; press it again to return to Activity. These streams are bounded in memory, isolated per worker, and never persisted or used as a synthesis fallback.

Example Activity output (tool names are bold in the TUI):

```text
Activity · [follow]
  read  src/ui/overlay.ts       [ok]     12ms

  bash  npm run typecheck      [ok]     1.3s

> bash  npm test               [error]  2.8s
    Expected 2 rows, received 3.
    … +14 lines hidden
```

Example Inspect `Recent activity` output:

```text
Recent activity
• Ran grep "buildConsoleLines" src/ui/overlay.ts
• Ran npm run typecheck
• Thinking: comparing overlay width behavior
• Final answer produced
```

Inspect and Console both show a compact follow/paused header: `[follow]  scroll start-end / total` or `[paused]  scroll start-end / total`. Press `f` to toggle tail-following, `G` to jump to the tail and follow, or scroll/page/top-jump to pause. Cost pins the `Σ Agent total`, worker/turn counts, and token totals above the scrolling worker rows. Wide panels align Turns, Input, Output, optional Cache read / Cache write, and Cost columns. Narrow panels use labelled blocks so amounts remain readable. Pruned workers have a separate retained row, and the total includes that usage once. The orchestrator is excluded. Cost uses Pi’s reported amounts unchanged; the view does not calculate prices from tokens.

## Inspect a worker's result

```text
/team-result <worker-id>
```

Prints the command result surface for a worker: a plain-text worker title, optional task/status/error, pending relay questions, and `Result:` followed by the verbatim contents of the worker's `<final_answer>` block. `/team-result` may include latest assistant text only when no final answer exists; `agent_result` remains the transcript-free synthesis surface and may additionally include scan-friendly summary sections such as `Headline`, `Read files`, `Changed files`, `Risks`, and `Next` when available.

Normal result shape:

```text
fixer (w1)
Task: Render result

Result:
headline: renderer improved
verification: npm test passed
```

Pending relays are shown before the result:

```text
fixer (w1)
Task: Decide scope
Status: waiting_followup (Waiting for follow-up)

Pending relay questions:
- [high] Retry with smaller scope?
  relayId: w1:t1:1:2
  choices: Yes, No
  assumption: Wait for approval
  Awaiting user input. Do not infer consent or repeat the dialog.

Result:
No final answer block extracted yet.
```

With model routing enabled, direct and broadcast wakes first check the worker's current provider and model against its original launch selection. A mismatch or failed check sends no prompt and produces a failed broadcast receipt. Delegate fresh if a different model is intended. Messages steering or queuing an active run do not start a new prompt.

An idle or waiting worker starts a new result on wake, even within the same task. Earlier answers remain in retained history, not in the current result. Queued continuations before settlement stay in the same run.

Before settlement, `agent_result` returns `ready: false`, not a deliverable. After settlement, if the block is missing, ask a reachable worker to wrap its answer in `<final_answer>…</final_answer>` or delegate fresh. Never substitute retained text or a saved summary.

## Clean up finished workers

Press `p` inside the `/team` overlay to prune every terminal worker (`idle`, `completed`, `aborted`, `error`, `exited`) from the dashboard. If any target has a pending question, review step or required checks, a warning appears. Press uppercase `P` to remove the listed agents or Esc to go back. If the list changes, press Esc and `p` to review the new targets. Save any answers or receipts you need first: removal discards pending questions and review records and may stop an active review. Prune removes the worker rows/details and task registry entries, but folds each removed worker's token/cost usage into retained aggregate totals first. It also appends a compact prune transition. It does not delete earlier JSONL records or shrink the session file. Use it after a cancelled batch when you want to remove old rows while preserving team statistics. Running agents are not themselves prune targets.

To clear every worker row: `/team-stop all` to stop every live worker, then `p` in the overlay to remove the terminal rows. Team token/cost totals survive on purpose. Each pruned worker's usage is folded into a retained aggregate so the Cost tab and footer `Σ` keep matching what the team actually spent; the Cost tab also prints a `retained/pruned` note so the aggregate is not confused with the visible per-worker rows. No command zeroes the retained totals; start a genuinely new Pi session for a fresh ledger. Reopening the same history restores retained totals.

## See aggregate token usage and cost

**Optional budget warning.** Set `"workerBudgetUsd": 2.5` at the top level of the winning `agents-team.json` and `/reload`. Omit it to switch off. The UI warns once when the unrounded worker total reaches or exceeds this positive, finite USD amount, including late updates and retained pruned costs. A restored total already over budget does not trigger a new warning. This is not a hard cap. No worker is cancelled, rerouted or pruned.

The Cost tab shows the selected worker's task cost and, for plans or independent review, the workflow subtotal so far. These are parts of the existing total, not extra charges. A fresh worker starts at zero. Reused or awakened sessions are shared; missing, zero, restored or best-effort amounts are labelled unavailable rather than guessed. Workflow subtotals exclude these and previously pruned members. The session total still includes their reported usage. `display.cost: false` hides amounts from team UI, budget notifications, generated clipboard usage and tool details. It does not erase the accounting journal or redact free-form worker output.

**Optional Pi reporting.** Set top-level `"nativeUsage": true` in the active `agents-team.json` and `/reload`. It defaults to off. `display.cost: false` also disables new reports. On Pi 1.8+ hosts with `appendUsage`, Pi’s footer and `/session` combine host usage with eligible worker records. Never add team `Σ` to that total: the same worker charges can appear in both. The startup notice explains partial coverage or warns when unsupported. Older hosts keep team accounting unchanged.

Only new, individually identified assistant responses with a concrete response model and model-attributed usage entries qualify. Missing fields, tool and summary usage, and cumulative snapshots can leave gaps. Reporting stops at 4,096 unique records per manager. If a write may have reached disk before failing, reporting pauses for that session for the rest of the Pi process, even across `/reload` and branch changes. After 256 such sessions the process pauses all native reporting. Team accounting continues. Pi stores the provider, model, usage and an opaque deduplication note outside the conversation. Disabling reporting does not remove earlier entries; reload, navigation and pruning never backfill them.

Assistant messages give a running estimate. After settlement, on usage entries and when a tool result or compaction reports usage, the team requests cumulative Pi statistics in the background. This includes charges for tools, summaries and idle cache warming when Pi reports them. The snapshot replaces the estimate; it is not an extra charge. A slow or failed read leaves the previous observation visible without delaying the answer. Refresh `/team` to try again.

Close, prune and session shutdown (including reload) request a final snapshot from each attached worker. If a worker exits unexpectedly, needs a termination signal after ignoring EOF, is still running at shutdown or misses the deadline, **best effort** marks the last observed total in Cost and the footer. That flag survives pruning and reload. Reusing a worker continues the same cumulative session, not a second bill.

Pi 1.10’s global `cacheWarming` setting defaults to `"idle"`. Eligible caches can stay warm for up to 30 minutes between runs, so a settled worker may still incur charges. `"streaming"` limits warming to active runs and `"off"` disables it. The team does not change these settings. Close an idle worker if you no longer need its session.

Open `/team` and press `4` (or cycle to the **Cost** tab) to see one row per currently tracked worker (turns, input/output tokens, cost) plus a `Σ` aggregate row. Worker cost is the value Pi reports through RPC, including Pi's model/provider tier and long-context pricing. Pi Agents Team does not recompute cost from token counters; it retains, sums, and formats Pi-reported worker values. The `Σ` row includes active workers and retained usage from workers that were later pruned; when retained usage exists, the Cost tab adds a concise `retained/pruned` note so the aggregate is not confused with the visible per-worker rows. The orchestrator's own token usage stays in Pi's footer bar (`↑ input ↓ output $cost`), so the Cost tab focuses on the agent team.

Large token counts are abbreviated to keep the overlay and footer readable: `k` means thousands (1,000), and `m` means millions (1,000,000). For example, `in=143.5k` is about 143,500 input tokens and `out=1.3m` is about 1,300,000 output tokens.

When Pi reports cache tokens, non-zero cache counters appear as `cache=r<read>/w<write>` in the Cost tab, copy payloads, and the footer `Σ` line when it fits. In the footer, enough horizontal space adds `hit=<percent>` after the cache counters, for example `cache=r16.6m/w0 hit=98.0%`. This is the cumulative team cache hit rate, computed as `cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens)`. Narrow footers drop `hit=` before dropping the cache field. Workers with no cache activity omit the cache field so narrow displays stay clean.

The footer widget also shows a compact `Σ turns=… in=… out=… cost=$…` line as soon as any active or retained-pruned worker usage is non-zero, so you don't have to open the overlay for the running total. If all workers have been pruned but retained usage exists, the widget can still show the aggregate `Σ` line without per-worker rows.

To hide the `Σ` row, retained-pruned usage note, and Cost tab, set `display.cost: false` in your `agents-team.json`:

```json
{
  "schemaVersion": 4,
  "display": {
    "cost": false
  }
}
```

Defaults to `true` when the field is absent.

## Copy a worker's output to the clipboard

```text
/team-copy <worker-id>
```

Copies a single Markdown blob containing the worker's task, compact summary, pending relays, usage, final answer, latest assistant text, `## Activity`, and `## Console timeline (Raw)`. `## Activity` appears before the Raw section so pasted logs are readable first while still carrying timestamped diagnostics for support. The latest assistant text is sanitized and capped to the retained tail (4,000 lines and 256 KiB); if older content is omitted, the section starts with `[transcript truncated: showing retained tail; omitted …]`. If no activity was captured, the payload says `(no activity captured)`; if Raw diagnostics exist, they stay under `## Console timeline (Raw)`. Inside the `/team` overlay, `y` does the same for the currently focused worker.

Clipboard providers are picked by platform: `pbcopy` on macOS, `clip.exe` on Windows, and `wl-copy` / `xclip` / `xsel` on Linux (first one that works wins). If none are installed, the command prints the failure reason.

## Steer or queue follow-up work

```text
/team-steer <worker-id> narrow to src/runtime only
/team-steer all remember: the user cares about power, not just perf
/team-steer <worker-id> --queue after that, summarize the remaining risks
/team-steer all --queue when you finish, include a risks section
/team-steer all --running-only --queue finish the current check first
```

`/team-steer` routes by current worker status:

- **Running:** steer now (`Steered w1 (fixer:running)`) or use `--queue` for the next turn (`Queued follow-up for w1 (fixer:running)`).
- **Idle / waiting_followup:** start a fresh prompt even with `--queue`. The receipt shows the refreshed status, for example `Prompted w1 (fixer:running)`. Isolated plan workers cannot be woken for another task.
- **Exited / aborted / error / completed:** direct messages fail; broadcasts skip these workers.

`all` includes idle and waiting workers even with `--queue`. Add `--running-only` to select workers running both at the start of the broadcast and immediately before their send. Each receipt names the worker. **Delivered** means Pi accepted the message, not that the work finished. **Skipped** means nothing was sent. For **Failed**, check the worker and retry only that ID if appropriate. Each recipient has five seconds for delivery and status refresh together before the broadcast moves on. **Uncertain** means the acknowledgement was lost, malformed or timed out, or status refresh failed after acceptance. A timeout does not cancel the worker. A timed-out idle wake keeps its **Uncertain** receipt even if a late rejection or handled input later changes the worker status to **error**. Inspect first; never repeat an accepted message or retry the whole broadcast.

The orchestrator's `agent_message` tool takes `delivery: "auto" | "steer" | "follow_up"` and follows the same rules. Its tool result names the user-visible action: `Steering running agent fixer (w1).`, `Queued follow-up for fixer (w1).`, `Waking idle agent fixer (w1).`, or `Resuming agent fixer (w1).`

Overlay `s` (steer) and `m` (auto) follow the same rules. To [answer a decision](#answer-a-decision), use Enter instead.

## Worker recovery and cancellation

Check Console for startup stderr and extension notifications. They do not indicate completion or fail a responsive worker. Public launch errors omit stderr, command arguments and raw RPC failures because Pi can save tool errors. Check the worker configuration and extensions if the initial `get_state` fails or takes more than 15 seconds. Worker extensions cannot ask for interactive approval: select, confirm, input and editor requests are cancelled. If Pi is blocked in `session_start` and cannot read that response, the team starts forced cleanup after one second. Use an extension that supports noninteractive operation.

Activity shows provider retries and compaction, including compaction between a
tool result and the next response. These workers remain `running` until Pi
settles. Keep using `wait_for_agents`; a quiet recovery interval does not mean
the worker is stuck.

At settlement, an unresolved provider failure or output-limit stop becomes
`error`, and an aborted response becomes `aborted`. Partial output remains
available for diagnosis. Check the status before treating the result as complete.
A successful retry clears the earlier response failure and settles to `idle`.
A compaction failure is diagnostic and does not by itself fail work that continues.

Cancellation clears queued steering and follow-up messages before sending
`abort`. It rejects further messages as soon as cancellation starts. Queue
clearing and abort share a deadline; a failed or stalled request triggers bounded
process cleanup. The console records discarded message counts only.

Role tool lists override Pi's `defaultTools`: an empty `access.tools` list disables
all tools, and a nonempty list selects exactly those tools. See
[role configuration](profiles.md) for an opt-in PowerShell example.

## Stop a worker

```text
/team-stop <worker-id>
/team-stop all
```

Stops one worker or all live and reusable workers, including idle sessions. The command automatically picks the right verb:

- **Running / starting** workers: cancels — aborts the RPC session and shuts down the process. State is marked `exited`; a compact summary and authoritative usage can survive, but the final answer is live-session-only.
- **Idle / waiting_followup** workers: closes — disposes the RPC session and flips status to `exited`. Closing stdin gives Pi up to 1.25 seconds to release resources, including MCP servers, before process-tree termination. An early wrapper exit does not shorten the grace for its descendants. On Windows, allow up to 2.5 seconds first for Windows PowerShell to contain the process tree in a job. If unavailable, the team terminates the live tree before closing stdin. Cancellation skips setup and grace.
- **Already-terminal** workers (`completed`/`aborted`/`error`/`exited`): refused with a note. Open `/team` and press `p` to remove them from the dashboard.

`all` takes a snapshot of stoppable workers and prints a per-worker summary. Per-worker failures don't abort the broadcast. Cancel pending plan steps separately and recheck the roster for later launches.

## Reuse an idle worker

When the next task is the same role, same scope, and same launch settings as an idle worker, the orchestrator can pass that worker's id as `delegate_task.reuseWorkerId` instead of spawning a fresh process. Reuse re-prompts the existing RPC session, allocates a fresh `taskId`, and resets per-task state (summary, `<final_answer>`, last tool, relay questions). The result: warm role context survives, spawn cost is skipped.

Check `agent_status` first. `reusable: true` identifies an attached `idle` or `waiting_followup` candidate with **no pending decisions**. Answer outstanding questions first or delegate fresh. The flag is not approval: isolated workers cannot be reused, and launch, ownership and context checks still apply. Look for `ctx=<percent>/<window> rem=<tokens>` in worker lists when Pi reports context.

Context policy: reuse same-scope work normally below 50% context, cautiously from 50-70%, and prefer a fresh worker above 70%. Reuse is rejected at or above 80% context or when remaining context is at most 32768 tokens. Unknown context does not hard-reject reuse, but the orchestrator prompt tells agents to prefer fresh workers for long, exploratory, or multi-lane work. Do not stack more lanes onto a saturated worker; fan out independent lanes as fresh workers.

Match the original profile, model, tools, cwd, prompt path, extension mode and extensions, thinking level, skills enablement, trust and RPC command/arguments. If settings differ, align the request or omit `reuseWorkerId` to launch fresh.

## Toggle routing without reload

`/team-enable on` and `/team-enable off` flip orchestrator behavior live. No `/reload` needed. With no persistence flag, the change is session-only and resets on `/reload` or restart; pass `--local` or `--global` when you want the choice to stick.

```text
/team-enable off                       # solo for this session only
/team-enable off --local               # persist to ./.pi/agent/agents-team.json
/team-enable on                        # back to team for this session only
/team-enable on --global               # persist to ~/.pi/agent/agents-team.json
/team-enable off --persist local       # deprecated alias for --local
```

What changes in **solo** mode:

- Fresh task submission and automatic plan progression stop. Switching back does not resume a stopped plan.
- `delegate_task` rejects with `Team routing off. Run /team-enable on to delegate.`. On the next turn the extension appends only a short direct-work instruction and existing-worker controls, not the team contract or profile catalog. Invalid config still carries a delegation-disabled warning.
- Automatic supervision stops, but pending questions stay visible and `/team reply` still works. Without questions the widget collapses to `Pi Agents Team — solo` or hides if no workers are tracked.
- `agent_status`, `agent_result`, `agent_message`, `ping_agents`, `wait_for_agents`, and `agent_cancel` stay live so workers spawned earlier can still be inspected, steered, or shut down.

Persistence is explicit:

- No flag: update only the live in-memory routing mode and print a session-only reset reminder.
- `--local`: write `routingMode` to `<cwd>/.pi/agent/agents-team.json`.
- `--global`: write `routingMode` to `~/.pi/agent/agents-team.json` (or `PI_AGENT_TEAM_GLOBAL_CONFIG_PATH`). If a project-local config exists, the command warns that the local file shadows the global value in this project.
- `--persist local|global`: deprecated alias retained for compatibility; docs and completions prefer `--local` / `--global`.

Use explicit persistence when you want the next session to boot with the same routing mode. A persisted global default applies only in projects that do not have their own local `agents-team.json`.

Write semantics: atomic (`<file>.tmp.<pid>.<ts>` then `renameSync`), shallow-merged into the existing JSON so other fields survive. A schema-mismatched but parseable file is patched anyway with a warning toast; an unparseable file errors out without touching the in-memory toggle.

When a fresh session boots, the initial `routingMode` falls out of the same config:

| Config state | Initial routingMode |
|---|---|
| `enabled: false` or invalid (delegation off) | `solo` |
| `enabled: true`, no persisted `routingMode` | `team` |
| `enabled: true`, persisted `routingMode: "solo"` | `solo` |
| `enabled: true`, persisted `routingMode: "team"` | `team` |

`/team-enable on` errors with an "enable first" hint when `enabled: false`. Edit `agents-team.json` to set `enabled: true`, then `/reload`; routing toggles only mean something when delegation itself is on.

## Delegation notes

The orchestrator-facing tool is `delegate_task`. In normal use you do not type the tool call yourself: ask the orchestrator for the work and it decides when to delegate. On Pi versions that expose scoped models, the `model` field description includes a bounded list of the current session's model references. These are suggestions, not an allowlist: an empty scope means unrestricted, and role-specific configuration or worker extensions may provide additional worker-only models.

The orchestrator may answer directly for trivial, already-known, or tiny bounded checks. It should delegate investigation, review, mapping, tests, and multi-file work to background workers.

### Write ownership

- **Launch scope roots:** `~` and `~/…` expand to the current home directory. Use `./~` for a literal `~` directory. `~user` is unsupported.
- **Configured role `pathScope.roots`:** the loader does not expand `~`. Relative paths, including literal `~/…`, resolve from the project root for local config or the config file’s directory for global config. Use an absolute path for a specific home directory.

Role, project and overlap checks still apply. No reply changes a worker's authorized roots.

A writer reserves its roots before launch, reuse or an idle wake. Equal or nested roots conflict, including aliases through symlinks and differently cased new filenames on case-insensitive volumes. `src` and `src2` are separate. Readers and running workers' steer or queued messages continue normally. Ownership lasts through intermediate `agent_end` events. Cancellation or an uncertain RPC failure keeps roots reserved until the writer stops; a pending shutdown cannot be overridden. A broadcast deadline alone does not stop the worker.

A conflict names worker/task owners and roots. Narrow `pathScopeRoots` or wait for the owner to finish. Only if the overlap is explicitly approved, retry `delegate_task` or the targeted `agent_message` with `writeScopeOverride` set to the exact token from the error. A new owner or different physical roots require a new decision, including symlinks retargeted before prompting. Broadcasts and dashboard actions never override automatically. This cannot expand role or project permissions and does not sandbox processes or coordinate separate Pi sessions.

Optional `acceptanceCriteria` and `requiredChecks` are string lists for the worker, not automatic commands. Keep the brief within 32,768 characters and each list within 128 items. Blank roots are rejected rather than expanded to the working directory. Team tool result metadata uses `worker.taskId` instead of `worker.currentTask` and retains only `task.taskId` for a returned task. Pi can still record tool arguments, visible titles and worker output; do not include secrets.

If a profile can write files (today, only `fixer`), provide an explicit writable path scope (`pathScopeRoots` and `pathScopeAllowWrite: true`). Launch policy rejects write-capable tasks without one.

Workers launched inside the trusted project root inherit the orchestrator's current Project Trust decision as an explicit Pi CLI override: trusted projects launch with `--approve`, untrusted projects launch with `--no-approve`, and unrelated worker cwd values receive no override. Reuse treats this as a launch setting; a worker spawned with one trust mode cannot be reused for a task that would require the other.

By default, delegated path scopes may include `/tmp`, sibling repos, or other absolute paths. If you need to restrict delegated worker scopes to the discovered project root / current cwd, opt out via `agents-team.json`:

```json
"workerAccess": {
  "allowPathsOutsideProject": false
}
```

Containment checks resolve symlinks in existing parent directories even for new files. A narrower scope cannot use a link to escape a role root. That setting only restricts delegated worker path-scope containment. The main orchestrator session and worker prompt-file containment are unchanged; prompt files must remain inside the project/current cwd.

After delegation or a wake, the [orchestrator](../prompts/orchestrator.md) calls `wait_for_agents` for the target IDs (omit for all tracked workers). Do not poll, sleep in bash or duplicate the investigation. `agent_end` ends a loop, not the run. Successful idle requires `agent_settled`. Toasts are UI hints, not results.

### Orchestrator tool output examples

Operators normally see these through model narration, logs, or `/team-result`; they are included here so runbooks can match the real tool text.

Fresh delegation uses the tool-call title for the action (`Launching fixer agent`) and keeps the receipt to one compact worker/task line:

```text
w1 · Build seam (t1)
```

When the orchestrator intentionally reuses an idle same-scope worker, the tool-call title can include the known worker id (`Reusing fixer agent (w1)`), and the receipt stays the same shape:

```text
w1 · Follow-up fix (t2)
```

Read `details.reason` and follow `Next:`. Workers and cache warming may still incur charges.

| Reason | Next step |
|---|---|
| `relay_raised` | [Handle unseen decisions](#mid-flight-relay-handling). Wait again for resumed work, not for a deferred user decision. |
| `all_terminal` | Read `agent_result` once per worker. Check failures and pending decisions before synthesizing. Settled does not mean successful or approved. |
| `timeout` | Wait again or inspect status. The default is five minutes; workers are not cancelled. |
| `aborted` | The wait was cancelled. Inspect status or cancel unwanted workers. |
| `no_workers` | Tool wrapper only: `Wait: no agents` means no targets are tracked. Delegate first. An unknown or removed target is an error; check `agent_status`. |

Terminal for waiting: `idle`, `completed`, `aborted`, `error`, `exited`. Not terminal: `starting`, `running`, `waiting_followup`.

```text
Wait: all agents finished
Status: 2 agent(s) finished or stopped
Next: read results for w1, w2.

Workers:
- w1 (fixer) · Completed · Done task
- w2 (reviewer) · Idle
```

```text
Wait: relay question raised
Status: 1 relay question(s) need reply

Pending relay questions:
1. fixer (w1) [high]
   question: Retry with smaller scope?
   choices: Yes, No
   assumption: Wait for approval
   reply: send answer to w1 with relayId=w1:t1:1:2
Next: answer relay(s), then wait for w1.

Workers:
- w1 (fixer) · Running · Question task · 1 relay
```

```text
Wait: agents settled with pending decisions
Next: resolve outstanding decisions before treating work as finished. Do not re-prompt a deferred user.
- w1 (fixer) · Idle · Question task · 1 relay

Pending relay questions:
- [high] Retry with smaller scope?
  relayId: w1:t1:1:2
  choices: Yes, No
  assumption: Wait for approval
  Awaiting user input. Do not infer consent or repeat the dialog.
```

Both settled examples return `all_terminal`. For the actual deliverable, [inspect the worker’s result](#inspect-a-workers-result).

## Mid-flight relay handling

By default `wait_for_agents` surfaces unseen live decisions **before** checking for `all_terminal`, even if raised before the wait. The inbox remembers IDs across waits. Replacements with new IDs can wake it; duplicates and questions already awaiting the user do not. `wakeOnRelay: false` skips early decision returns, not the questions themselves.

1. Check `details.newRelays` or `agent_status`. Match the worker, exact `relayId`, question, choices and assumption. For routine choices, send an explicit `agent_message`, for example `{"workerId":"w1","relayId":"w1:t1:1:2","message":"Yes, limit the retry to the original file."}`. The worker receives the question details as quoted context, separate from the answer.
2. Only for missing authority or ambiguous intent, add `askUser: true` and explain why in `message`. Do not include a scope override. The selected or typed answer goes directly to the worker. If `agent_message` returns `details.deferred: true`, nothing was sent. Leave it pending, continue independent work and ask in chat. Do not reopen the dialog or loop on waits for that decision.
3. After delivery, wait again. Stale or concurrent replies are rejected; recheck `agent_status` in case someone already answered. Failed delivery, including a steer or follow-up intercepted instead of queued, leaves the decision pending. A `refreshWarning` after acceptance means status is stale; do not resend.

## Troubleshooting

### `agents-team.json` changes do not apply to a running session

Expected. Project role config is discovered once on session start, then treated as session-frozen runtime state. Reload/restart the Pi session after editing `agents-team.json` or any project prompt file it references.

### Project-local config is ignored in an untrusted project

Pi Agents Team does not read `<project>/.pi/agent/agents-team.json` until `ctx.isProjectTrusted()` says the project is trusted. This prevents an untrusted repo from changing worker roles, prompt paths, tool access, or path scopes before the operator approves it.

What you see:

- The session uses global config or built-in roles instead of the local file.
- Delegation still works if global/built-in config is otherwise active.
- After trusting the project, reload/restart the Pi session so the local config is read and frozen for the session.

### A worker is rejected before RPC launch

Before the first launch for a Pi command, the extension runs that command with `--version`. Pi versions older than `1.1.0`, missing version output, and unparseable version output are fatal because the worker RPC contract cannot be verified. Fix the selected Pi command or upgrade it, then delegate again.

A parseable worker version at or above `1.1.0` is supported even when it differs from the host Pi version. The extension emits one non-fatal mismatch warning per session and continues; exact patch equality is not required.

### Delegation is disabled because `agents-team.json` is invalid

Expected when the winning role config hits a hard error. Project-local files win by presence once the project is trusted: a local file that exists but is invalid does not fall back to global roles, because that could silently broaden a repo-specific role set. The extension warns on session start, adds a prompt note telling the orchestrator delegation is disabled, and rejects `delegate_task` until the file is fixed.

Common causes (hard errors):

- The JSON isn't parseable (syntax error).
- A path-shaped prompt string is missing or resolves to something other than a regular file.
- A prompt path escapes the project root.
- A `pathScope` root escapes the project root while `workerAccess.allowPathsOutsideProject` is explicitly `false`.
- A role declares `access.extensionMode: "inherit"` (recursion guard).
- A role combines `access.extensionMode: "disable"` with `access.extensions`.
- A role declares `access.extensions` that would load `pi-agents-team` itself.

Soft warnings don't disable delegation (the config keeps working):

- `schemaVersion` doesn't match the current schema. The active layer falls back to built-ins and you get a toast pointing at `/team-init --force`. See [`profiles.md`](profiles.md) "Version bumps."
- The active config's `scaffoldVersion` is stale, or a current-schema active config is missing `scaffoldVersion`. This is a freshness nudge only: the active file keeps loading. Run `/team-init <local|global> --force` for the active scope when you want to refresh the scaffold; the previous file is backed up first.
- A role has an invalid `thinkingLevel`. The extension drops only that field, keeps the rest of the role, and emits a toast such as `invalid thinkingLevel ... field dropped`. Fix the value to one of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, then reload.

See [`profiles.md`](profiles.md) for the full role shape and prompt-resolution rules.

### A worker says thinking was clamped

Expected when a role requests a thinking level that the selected model does not support. Pi starts the worker anyway and reports the effective level through RPC; the extension shows a toast such as `requested thinkingLevel high; Pi clamped to low`.

To fix it, either set that role's `thinkingLevel` to a supported value or pick a model family that supports the requested level. `xhigh` and the opt-in `max` level are model/provider-dependent.

### A worker fails immediately with an API-key error

The worker inherits your Pi auth setup. Fix the missing provider key first, then relaunch.

### Windows worker launch fails with `spawn pi ENOENT`

Current builds use `cross-spawn` for worker processes on Windows, so `pi --mode rpc --no-session` should resolve through the same command lookup behavior operators expect from a shell. If you still see `spawn pi ENOENT`, first confirm the Pi CLI is on `PATH` for the process that launched the orchestrator:

```bash
pi --version
```

Then restart the terminal or host app, reload Pi, and try delegation again. If the CLI command works in a separate shell but workers still fail, capture the worker error from `/team-result <id>` or `/team-copy <id>` and include the Windows shell/host app, Node version, and extension version; that is a launch bug rather than a role-config problem.

### A custom provider model is unavailable

Expected when the worker model is set to something like `myAnthropic/claude-opus-4-7` but the worker did not load the extension that registers `myAnthropic`. Provider/model extensions must run before Pi resolves the worker model, so put the provider source in that role's `access.extensions` and keep `access.extensionMode: "worker-minimal"`:

```json
"oracle": {
  "model": "myAnthropic/claude-opus-4-7",
  "access": {
    "extensionMode": "worker-minimal",
    "extensions": ["./extensions/myAnthropic-provider.ts"]
  }
}
```

The provider extension should call `pi.registerProvider("myAnthropic", ...)` during extension load. Worker-minimal still passes `--no-extensions`, then adds one Pi `--extension`/`-e` source for each `access.extensions` entry. Do not switch to `inherit`, and do not list `pi-agents-team` itself; both are blocked to prevent recursive orchestrators.

### A worker is restored after reload but not actually running

Expected. Restored workers that had a live or reusable status are marked `exited` so the operator sees their saved result without being misled about process liveness. Their compact summary and authoritative usage are retained. Inspect, `/team-result` and `agent_result` label a detached snapshot's saved summary separately from the unavailable verbatim answer. Refreshing does not reconnect the worker. A bounded `refreshWarning` appears separately from findings and any original error. When no summary exists, active ping returns a diagnostic fallback without saving it as a finding. The prior task, relay, final answer, transcript, process ID, and raw runtime error are not restored.

On a warm session start (`reload`, `resume`, `fork`, `new`), a one-line warning toast announces how many workers were flipped and the session-start reason. Example: `Workers exited — 3 workers restored from resume; relaunch if needed.` Cold `startup` shows the compact info toast `Team ready — orchestrator mode`. The runtime adds a reason-specific live error (`session resumed…`, `session forked…`) for the detached worker; that error is not part of the persisted payload.

### `/team-steer` "seems queued but nothing happens"

Check the [delivery receipt](#steer-or-queue-follow-up-work) and refresh `/team`. `Queued follow-up` waits behind the current turn; `Prompted` starts a new one. Neither acknowledges a pending decision. Inspect uncertain deliveries before retrying.

### A write-capable worker is rejected

Launch policy is doing its job. `fixer` requires an explicit writable `pathScope`. Either provide one on the delegated task or switch to a read-only profile like `explorer`, `reviewer`, or `oracle`.

### Routing toggle fails with "enable first"

`/team-enable on` requires `enabled: true` in `agents-team.json`. If delegation is turned off, edit the file manually to set `enabled: true` and run `/reload`. Routing toggles only take effect when delegation itself is on.

### `agent_result` returns an empty `<final_answer>`

Check status and pending decisions before retrying. `ready: false` means the result is not yet available. For a settled worker, follow the [missing result steps](#inspect-a-workers-result).

### "Worker complete" toast fired, but the worker is still running

Refresh `/team` and check the current task. Batched terminal notifications skip workers that are no longer terminal or still have pending decisions when the batch is sent. A later wake or reuse can start another run. Check `agent_status` and wait for the current run rather than relying on a toast.

## Authorized live smoke checks

These POSIX source checks send billable requests. First run `npx tsx --test tests/integration/smoke-proof.test.ts` offline. Obtain explicit approval for the exact provider/model and total spend limit. Use a provider-side cap, an already authenticated account and a direct model with more than 32,768 tokens remaining and less than 80% context used after the first team turn. The worker budget warning does not enforce a cap. Do not put credentials in the command, model ID or logs.

```bash
export PI_AGENT_TEAM_SMOKE_PI_COMMAND="$PWD/node_modules/.bin/pi"
export PI_AGENT_TEAM_SMOKE_MODEL='provider/model-id' # replace with approved public ID
"$PI_AGENT_TEAM_SMOKE_PI_COMMAND" --version  # require 1.11.0
npm run smoke:runtime
# Stop on failure. Check remaining spend before continuing.
npm run smoke:team
```

Expect one RPC worker per script. Runtime requests one marker; team requests two different markers on the same worker, with two `all_terminal` waits. Every turn must deliver the current marker in the approved provider/model’s own assistant message before `agent_end` (still running). The same answer must be present at the single idle `agent_settled` and at result retrieval. A later message cannot supply missing evidence. This strict fixture rejects retries with multiple loop ends. The selected ID does not prove a router’s underlying billing model. Cleanup probes both the PID and its detached POSIX process group, not descendants that deliberately leave the group. A cleanup diagnostic alone is not success: require exit zero and the final success line. Record only revision, CLI version/path hash, public model ID, outcomes and approved billing metadata. On failure check local configuration, process cleanup and actual charges before considering another authorized run. Never paste prompts, responses, raw logs or authentication data.

## Local verification commands

Use the [compatibility runner](../CONTRIBUTING.md#compatibility-runner-no-push-required) for the POSIX matrix: both offline package consumers and all four host/worker combinations of 1.1.0 and 1.11.0. Bootstrap and dependency audit require registry access.

**Known Windows failures:** [CI run 50094722128](https://github.com/KristjanPikhof/Pi-Agents-Team/actions/runs/50094722128) passed on Ubuntu. On Windows, Node `22.19.0` and `24.x` each failed 31 tests, including worktrees, package loading and process cleanup.

Check the source shim during development:

```bash
pi -e ./extensions/index.ts
```

Check the compiled Pi entrypoint:

```bash
npm run build
pi -e ./dist/extensions/index.js
```

[Prime both fixture caches](../CONTRIBUTING.md#local-setup) first. Check the published package contract by packing, installing offline, and importing in clean Pi `1.1.0` and `1.11.0` consumers:

```bash
npx tsx --test tests/package-manifest.test.ts tests/package-publish.test.ts
```

For a manual TUI overlay check, start either Pi entrypoint interactively and enter `/team` after Pi opens. Do not use `-p "/team"` as evidence for overlay behavior: `-p` submits a prompt and does not exercise interactive overlay input or rendering.

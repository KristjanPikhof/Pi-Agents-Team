# Pi Agents Team architecture

## Dependency graph preflight

`TeamManager.validatePlan` checks the entire in-memory graph (1–16 logical steps, parallelism 1–4) before allocating any worker. IDs are unique, case-sensitive ASCII names; `needs` names direct predecessors. Removing ready waves in declaration order rejects missing dependencies and cycles independently of runtime IDs. Each fresh brief declares its own profile, expected output and permissions, never a reuse or conflict override. Preflight applies launch policy and checks review eligibility even for downstream nodes; it neither reserves paths nor authorizes future launches.

`WorkflowRun` owns one ephemeral graph per manager. Status transitions, reservation releases and review completion coalesce into a microtask. Slots are consumed synchronously, including startup and the full review/repair chain. Conflicts defer without override. At dispatch and before prompting, all ancestors must still have the same valid live run or accepted review. Reuse, prune and stale revisions invalidate handoff. Failures are sticky; independent branches continue. Solo, caller abort, cancel-all, restore and disposal stop scheduling permanently. The registry tracks launched tasks normally, not the graph or its credentials.

Before publishing `running`, the runtime pins the ordinary plan prompt generation privately. Only that generation can supply canonical evidence or remain eligible for retry, even when a listener wakes the same task synchronously at settlement. Cancellation of the prompt acknowledgement observer does not relinquish a running writer. A step cancellation releases capacity after process cleanup succeeds, including fallback cleanup after a failed abort RPC. `WorkflowRun` marks the slot cancelled before stopping the review chain. The plan explicitly awaits the active child rather than relying on a detached abort listener. Direct worker cancellation holds the same slot. A cleanup callback wakes the scheduler even if the original RPC error propagates to the operator.

## TL;DR

One visible Pi session stays the orchestrator. All bounded work moves into RPC-backed background workers spawned via `pi --mode rpc`. The orchestrator never mirrors worker transcripts into its own context: it reads compact runtime state plus a verbatim `<final_answer>` block per worker and synthesizes from that.

## Why this exists

A single long Pi session runs into context pressure fast. This package moves bounded tasks into separate worker sessions while preserving one coherent orchestrator thread and one user-facing voice.

## Core contract

Three opinionated choices:

1. **One user-facing agent.** The main session is always the orchestrator.
2. **Background workers only.** Workers talk to the orchestrator, not to the user.
3. **Compact state over transcripts.** Live runtime state holds summaries, relay questions, status, usage, and a `<final_answer>` block per worker. Persistence keeps only a smaller allowlist of terminal identity, summary, and usage fields. The orchestrator does not mirror full worker conversations back into the main context.

With `modelRouting` enabled, `selectModel` supplies the preview and launch policy. The manager compares inherited selections with the live host at dispatch and before prompting, including delayed plan and review work. Initial RPC state and bounded preflight reads for reuse and idle/waiting wakes must match the selected provider and ID. Preflight does not publish status. The runtime checks worker identity, task and prompt generation again after awaiting verification, so competing wakes cannot both consume the same idle observation. A failed preflight precedes delivery; it is not an uncertain prompt acknowledgement. This allows worker-only extensions without treating the host catalogue as an allowlist. Routing decisions stay out of compact state.

Tool and dashboard launches share session guards, trust, model and thinking defaults. `TeamManager` validates a bounded `TaskBrief` before launch or reuse. Criteria and required checks remain in live task data, not compact team records. Pi persists `toolResult.details` separately: all seven tools project `worker.currentTask` to `worker.taskId` and any result `task` to its ID only, without modifying live workers.

## Write scope comparisons

`TaskRegistry` compares proposed writable roots with transient worker/task owners. It checks both absolute names under the effective cwd and physical paths through the deepest existing ancestor, so a not-yet-created file under a symlink can conflict. Equal roots and ancestors in either direction overlap; siblings such as `src` and `src2` do not. For missing names differing only in case, the conflict check compares existing case variants on the volume by device and inode without creating probe files. This never relaxes authorization. Readers supply no write roots. This coordination check grants no permissions and provides no filesystem sandbox.

`TeamManager` reserves synchronously before spawning, refreshing reuse stats or waking an idle worker. It checks authorization, physical root identity and each root’s type (file, folder, new or other) again at the prompt boundary, so replacing an approved file with a folder during startup stops the prompt. Reservations and conflict tokens are process-local, never persisted. A stats update for the prior idle task cannot release a pending reuse. Overlap approvals bind the peer generation and its physical roots; the prompt checkpoint rejects any newly conflicting or retargeted peer. A definite prompt rejection or settlement releases ownership. A timed-out broadcast receipt does not release a still-running wake. Cancellation reserves through queue clearing, abort and process cleanup, regardless of interim status. An unknown transport outcome forces bounded writer shutdown; a failed teardown keeps the reservation until confirmed exit.

## Runtime topology

```text
User
  ↓
Main Pi session (orchestrator)
  ↓
Package entrypoint (dist/extensions/index.js for npm; extensions/index.ts for local development)
  │   └─ delegates to the matching compiled/source internal implementation entrypoint
  ├─ Control plane
  │   ├─ TeamManager            (coordinates delegation, snapshots, waits)
  │   ├─ TaskRegistry           (active workers + task metadata)
  │   └─ Persistence journal    (compact append-only transition records)
  ├─ Runtime layer
  │   ├─ WorkerProcess          (spawns pi --mode rpc --no-session)
  │   ├─ RpcClient              (jsonl-lf transport)
  │   ├─ Event normalizer       (RPC events → NormalizedWorkerEvent)
  │   └─ WorkerManager          (applies events to WorkerRuntimeState)
  ├─ Profiles + safety
  │   ├─ Profile loader         (reads markdown frontmatter in profiles/)
  │   ├─ Launch policy          (resolves model/tools/thinking/extension mode)
  │   └─ Path-scope checks      (required for scoped-write profiles)
  ├─ Comms layer
  │   ├─ Summary parser         (compact headline + files + risks)
  │   ├─ Relay queue            (extracts relay_question + assumption)
  │   ├─ Agent messaging        (routes steer vs follow_up)
  │   └─ Ping helpers           (passive snapshot text)
  └─ Operator UI
      ├─ Footer status          (buildTeamStatusLine)
      ├─ Widget                 (buildTeamWidgetLines)
      ├─ Dashboard overlay      (Workers/Inspect/Console/Cost tab bar with action bar + inline modal)
      ├─ Natural autocomplete   (@worker and $role suggestions when Pi exposes the provider API)
      ├─ Terminal-status toasts (debounced batch per wake)
      └─ Slash commands         (/team, /team-steer, /team-stop, /team-copy, /team-result, /team-enable, /team-init)
```

## Worktree ownership

`control-plane/workflow-template.ts` expands only named fields of a cloned, validated graph. The loader checks defaults against winning profiles; inputs never select roles, commands or workspace permissions. No graph enters the persistence journal. The local plan panel keeps input and goal edits separate from the definition. `TeamManager.previewTemplate` expands again on confirmation under live trust and model selection. Edits or changed previews discard review and isolation approvals. Only the resulting ordinary plan reaches `startPlan` and the existing scheduler.

`control-plane/worktree.ts` separates read-only preview from explicit creation. Ownership is a live capability tied to directory identities, the linked Git administrative directory and the original common repository. A path or Git listing alone never supplies ownership. No capability is serialized.

`TeamManager` matches the confirmation to a fresh plan preview, maps normalized request and profile roots into one linked checkout, and reruns launch policy there. A single isolated task from the goal editor uses a one-step plan. Its preview rejects ignored source-only edit paths and pins edit path types for comparison in the mapped checkout before dispatch. The scheduler has one cwd for the entire graph, including review children. Thus no credential crosses workspaces. Before prompts, recheck ownership and physical scope. RPC uses `--no-approve`; a local check still requires separate operator confirmation for that owned cwd.

Pruning removes workers, not ownership handles. Restore and disposal forget handles without touching Git. `/team worktrees` uses live metadata only and rechecks session trust, plan activity, worker retention, directory identity, Git backlink, cleanliness and commit reachability before a non-forced Git removal. Exclusion uses lexical or physical containment, including descendants and scope aliases. Pending tasks, retained workers, launch snapshots and original plus current write reservations block overlapping creation or removal. Index checks reject gitlinks and hidden entries even when porcelain status is empty. Inspection never grants ownership.

## Delegation flow

```text
delegate_task (tool)
  → TeamManager.delegateTask
      → resolveProfile
      → applyLaunchPolicy      (extensionMode + path scope + tools)
      → registerTask           (TaskRegistry)
      → WorkerManager.launchWorker
          → spawnWorkerProcess (pi --mode rpc)
          → RpcClient wires onEvent/onError
          → refreshState       (initial RPC state)
      → WorkerManager.promptWorker (status → "running")
  ← returns { worker, task }
```

When `delegate_task.reuseWorkerId` is set, the path forks before launchWorker:

```text
delegate_task (tool, with reuseWorkerId)
  → TeamManager.delegateTask
      → reuseWorkerForTask
          → registry.getWorker     (must exist)
          → status check           (idle | waiting_followup; reject otherwise)
          → profile match          (same profileName)
          → applyLaunchPolicy      (compute would-be plan)
          → launch-snapshot diff   (model, tools, cwd, systemPromptPath,
                                    extensionMode, workerExtensions,
                                    thinkingLevel, allowSkills, projectTrust)
          → refreshStats           (pull current context budget)
          → context budget guard   (reject >=80% or <=32768 remaining tokens)
          → registerTask           (fresh taskId)
          → WorkerManager.reuseWorker
              → reset per-task state (textBuffer, finalAnswer, lastTool,
                                       relayQuestions, lastSummary, error)
              → promptWorker        (existing RPC client, status → "running")
  ← returns { worker, task }
```

Reuse re-prompts an idle/waiting_followup worker over its live RPC client. Process-launch flags (model, tools, cwd, prompt path, extension mode, explicit worker extension sources, skill discovery, and project-trust override) are baked at spawn and can't change between tasks. `WorkerManager` snapshots them at launch and `reuseWorkerForTask` rejects mismatches with a per-field error, so the orchestrator either aligns the request or drops `reuseWorkerId` and spawns fresh. Cross-profile reuse is rejected for the same reason: different role means different prompt path.

After launch-setting checks, reuse refreshes worker stats and rejects saturated context before registering the new task or sending the prompt. The hard guard rejects `contextPercent >= 80` or `contextRemainingTokens <= 32768`, with an error that includes known budget values and says to delegate fresh. Unknown/null context does not hard-reject; the orchestrator prompt instead biases long, exploratory, or multi-lane work toward fresh workers. There is intentionally no auto-compact fallback.

While the worker runs, RPC events flow through the event normalizer into `applyNormalizedEvent`, which mutates the worker's `WorkerRuntimeState` (status, textBuffer, lastToolName, usage, requested/effective thinking levels, lastSummary, pendingRelayQuestions, finalAnswer) and emits a snapshot. Pi's compaction, provider retry, and `summarization_retry_*` events are observational: the manager appends bounded Activity and Raw entries while settlement is pending, but does not change status, summaries, usage, or the internal settlement guard. A retry loop finishing does not imply success. `agent_settled` is normalized to `worker_settled`; `aborted: true` selects `aborted`, otherwise the latest assistant outcome selects `idle`, `error`, or `aborted`. It keeps that outcome only in the runtime record and resets it for a fresh prompt or reuse. Output-limit stops become `error` with an incomplete-result diagnostic. A later successful assistant response clears an earlier failure. `TeamManager` upserts the snapshot into the registry and re-emits `state_change`, which drives both persistence and UI listeners.

## Key decisions

### Installed packages use compiled output

The supported installed distribution is the npm package. Its package export and Pi extension entry both target `dist/extensions/index.js`, with declarations at `dist/extensions/index.d.ts`. The publish build also copies `prompts/` and `profiles/` under `dist/`, preserving the runtime-relative asset layout.

Local development takes a separate path: `pi -e ./extensions/index.ts` loads the source shim through `jiti`. `npm run build` and `npm run build:publish` both regenerate `dist/`; `prepack` invokes `build:publish` before npm creates the package. Generated `dist/` remains ignored because it is a packaging artifact, which is also why direct Git package installation is unsupported.

### Pi RPC is the worker transport

The process handle retains an 8 KiB stderr tail in memory and sanitizes it before use. Startup stderr is diagnostic, not protocol: successful startup records a Console excerpt; failed launch reports a classified error without subprocess text or nested causes, since Pi can persist thrown messages as tool results. Neither stderr nor extension notifications feed assistant text, summaries or the compact journal. `notify` produces a bounded diagnostic. Other fire-and-forget UI updates need no reply. For `select`, `confirm`, `input` and `editor`, the client writes a matching-ID `extension_ui_response` with `cancelled: true` directly, without registering an RPC acknowledgement or retaining dialog contents. Pi 1.10 binds extensions before attaching its stdin reader. The initial `get_state` deadline is the earlier of 15 seconds from RPC startup or one second after the first dialog cancellation. Later requests cannot extend it. Expiry removes the pending worker and forces bounded teardown without waiting for EOF grace.

Workers run through `pi --mode rpc --no-session`. That gives us prompt, steer, follow-up, queue clearing, abort, state, and stats commands without inventing another agent protocol. Transport is line-delimited JSON (`jsonl-lf`).

### Cancellation ordering

WorkerManager marks cancellation before any asynchronous RPC operation, so late
settlement cannot report success and concurrent prompt/steer/follow-up calls are
rejected. `clear_queue` runs before `abort` under one abort signal and deadline.
If either command fails or stalls, bounded process disposal remains the fallback.
Late RPC responses cannot continue the cancelled sequence. Queue contents are
not copied into runtime diagnostics; only their counts are retained.

### Worker launch has a cached Pi version gate

`WorkerManager.launchWorker` probes the selected worker command with `--version` before creating the RPC process. The host version comes from Pi's exported `VERSION`; workers must report a parseable Pi version at or above `1.1.0`. An old version, missing command, failed probe, or unparseable output rejects the launch before `pi --mode rpc` starts, with guidance to update the selected command or `rpc.command`.

The probe and RPC launch use the same spawn selector: Node on POSIX and the extension’s direct `cross-spawn` dependency (`^7.1.2`) on Windows. The executable and argument array stay separate. Only the probe replaces the RPC suffix with `--version`. Pi `1.1.0` can retain its own older `cross-spawn`; the extension does not override host dependencies.

The probe keeps a promise cache keyed by the resolved command and any CLI entrypoint prefix. Concurrent first launches share that promise, and later launches reuse the result rather than spawning another version check. This applies to the default and custom worker commands, so injected test launchers must also inject a probe and never fall through to a machine-global `pi`.

Exact host/worker patch equality is not required. A supported worker version that differs from the host emits one non-fatal warning per extension session; an exact match emits none. This is a minimum-version gate, not an upper-bound policy.
Repository development dependencies and validation use exactly Pi `1.10.0`. The supported host and worker minimum is Pi `1.1.0`.

Broadcasts use a per-recipient deadline across delivery and refresh. Expiry drops the pending steer, follow-up or refresh request, not the worker run. For an idle wake, the receipt times out independently of the prompt RPC. The runtime keeps at most one late wake observer per worker, scoped to the prompt generation. A late rejection or handled input ends that generation in error because Pi will not send a settlement. Acceptance still requires `agent_settled` for successful idle. Response, settlement, terminal failure, abort or reuse retires the observer. EOF flushes a final unterminated record before rejecting outstanding RPCs. An initial `get_state` acknowledgement alone cannot commit launch: a transport failure or process exit observed before commit still rejects launch and forces bounded teardown. Stream failure or malformed protocol responses also reject pending calls and block new requests while late diagnostics can still arrive. Blank lines, non-object startup chatter and stale response IDs do not consume acknowledgements. Intentional shutdown retains its normal exit status.

Worker prompts read Pi's RPC input disposition. If a fresh prompt returns `handled`, no model run started, so the runtime records an actionable error and rejects the prompt. It does not wait for a settlement that will never arrive. A handled input during an existing run leaves that run's settlement guard intact.

A prompt outside an outstanding settlement starts a fresh answer generation. It clears answer eligibility, stream markers and summary deduplication before publishing running state. Prior prompt text shares the bounded in-memory transcript budget but cannot feed current summaries or Activity answer discovery. Queued prompts and retry loops retain the current generation.

Final-answer stream markers are tracked across text deltas with a bounded carry and an open-block flag on the private runtime record. Body chunks inside an unfinished report do not become Thinking Activity, even after read-side flushes or transcript-tail eviction. Closing the block emits the deduplicated final summary. Raw chunks remain unchanged. The tracker resets at assistant-message boundaries and reuse; it is never persisted or included in public worker state.

Only `message_end` events with `role: "assistant"` update assistant text, summaries, relays, final answers, and message usage. Tool-result and user messages cannot populate those fields. Tool results are already captured by `tool_execution_end` and appear in the matching tool’s details, without a duplicate assistant row.

Tool completion passes Pi's finite, non-negative `durationMs` into memory-only Activity. Console prefers that duration to event arrival timestamps; copies include it. Neither durations nor Activity are persisted.

Team tools define ordinary optional TypeBox arguments and request Pi's preferred strict JSON-schema sampling. Pi converts the provider schema and normalizes optional null arguments before validation; the extension does not maintain its own nullable-argument adapter. Pi uses provider-side schema enforcement when the selected model supports it and falls back to ordinary tool calling otherwise. Worker thinking inheritance reads the effective `ctx.thinkingLevel` supplied by current Pi releases before consulting legacy getter APIs.

### Workers launch with reduced discovery

The default launch mode is `worker-minimal`. `spawnWorkerProcess` passes
`--no-extensions` to disable ambient and built-in extensions, then adds one
`--extension` argument for each role-level `access.extensions` source. That
keeps workers from accidentally booting the full orchestrator package again
while still allowing explicitly listed provider/model extensions, including
extensions that call `pi.registerProvider`, to load for that worker.

`preventRecursiveOrchestrator: true` in the safety config hard-rejects any
attempt to launch with `extensionMode: "inherit"`. The loader and launch policy
also reject extension sources that would self-load `pi-agents-team`, including
the package name and this package's extension entrypoints, to prevent recursive
orchestrator workers.

Worker-minimal mode also disables Pi skill discovery unless the delegated task
sets `skills`. When requested skills are present, `TeamManager` passes
`allowSkills` to the worker process so Pi loads available skill context and the
worker can apply the requested installed skill names.

With Project Trust, `delegate_task` passes the orchestrator's current
trust decision into `TeamManager` along with the active project root. If the
worker launch cwd is inside that root, `spawnWorkerProcess` adds `--approve` for
trusted projects or `--no-approve` for untrusted projects. Launches outside the
trusted root receive no override. If a host unexpectedly provides no trust
decision, no trust flag is passed. Because the trust override is a
process-launch setting, reuse rejects a worker whose stored launch snapshot
differs on `projectTrust`.

### Project role config is trust-gated, discovered once, then frozen

At extension factory time the package intentionally calls `loadActiveTeamConfig` with `projectConfigTrusted: false`. That gives tool schemas and defaults a safe built-in/global baseline without reading repo-controlled project config before Pi has made a Project Trust decision.

On `session_start`, the extension calls `ctx.isProjectTrusted()`. If the project is trusted, `loadActiveTeamConfig({ cwd, projectConfigTrusted: true })` may read the nearest ancestor `.pi/agent/agents-team.json`; if untrusted, project-local config is skipped and global/built-in config is used. The package requires Pi `>=1.1.0`. The Project Trust compatibility guard still treats a missing trust API as trusted so unexpected host shapes fail open rather than crashing. When Pi exposes `ctx.scopedModels`, the current canonical model references are added to the `delegate_task.model` description as bounded, advisory suggestions. An empty or absent list remains unrestricted, and role configuration or worker extensions may still expose worker-only models; the scope is never converted into validation. When a project file is loaded, prompt paths and scope roots resolve relative to the config file's project root, then the merged config is handed to `TeamManager`. That merged config is the active runtime authority for the session.

The runtime does **not** hot-reload `agents-team.json` mid-session. This avoids a class of bugs where active workers were launched under one role definition and later supervision/tooling reads a different one. If the WINNING config layer is invalid, the extension keeps packaged defaults available for display but marks delegation disabled until the next fixed session start. A fatal parse on a NON-WINNING layer (e.g. a typo in `~/.pi/agent/agents-team.json` while a valid trusted project-local config exists) is diagnostic-only — project wins by file presence, and the broken global surfaces as a warning rather than disabling delegation.

Boot freshness warnings read `LoadedTeamProjectConfig.activeConfigFreshness`, so only the active layer participates: project-local wins by presence, otherwise global, otherwise none. A stale `scaffoldVersion` or a missing active `scaffoldVersion` on a current-schema file is a soft freshness warning; schema mismatch and fatal parse remain separate warning/error paths. Stale non-winning layers do not toast by default. Freshness toasts are de-duped per process by active scope plus the active version value, or `unknown` when the active file omits `scaffoldVersion`.

Config writes (`/team-init`, `/team-enable`) are atomic: they stage to `<path>.tmp.<pid>.<ts>` and `renameSync` into place. Backups use `copyFileSync` with `COPYFILE_EXCL` so the original file stays in place until the new write succeeds and concurrent runs can't clobber each other's backups. A crash mid-write leaves the original file intact. Directories get mode `0o700` and files get mode `0o600` (noop on Windows).

`safety.projectRoot` always has a value at launch time: the project config's root when a project-scope config exists, else `options.cwd`. Delegated worker path scopes may point outside that root by default, so global-only and no-config setups can accept operator-supplied roots such as `/tmp` or sibling repos. If the winning `agents-team.json` sets `workerAccess.allowPathsOutsideProject: false`, the launch-policy containment guard restricts delegated worker path scopes to the project root/current cwd. The visible orchestrator session and worker prompt files are unchanged: prompt-file containment always applies. When containment is enforced, path checks use `realpathSync.native` so symlink escapes are caught at both load and delegate time. **`pathScope` is a prompt convention, not an OS sandbox** — Pi's `bash` tool can still execute arbitrary shell commands in the worker's cwd regardless of the declared scope. See CLAUDE.md "Path scope is a prompt convention, not an OS sandbox" for the full framing.

### Write-capable profiles need path scope

The `fixer` profile is intentionally stricter than the read-heavy roles. If `writePolicy` is `scoped-write`, `ensureWriteScope` requires explicit writable roots; launch policy throws without them. Read-only profiles use `normalizePathScope`, which permits broad inspection without write capability.

### Session restore is honest

Persisted state survives reloads via custom-typed session entries, but live worker processes do not get silently reattached. `markRestoredWorkersExited` changes restored live or reusable statuses (`running`, `starting`, `idle`, `waiting_followup`) to `exited` and retains the saved compact summary and usage. Already-terminal statuses remain terminal. The session-start handler reads Pi's `SessionStartEvent.reason` (`startup`/`reload`/`new`/`resume`/`fork`) to create a live reason string and, when `reason !== "startup"` and at least one worker changed, emits one warning toast. The reason string is runtime-only and is not written back as a raw persisted error. Registry-only workers are marked `detached`; an active ping keeps one bounded `refreshWarning` separate from the error and summary. Neither field enters the compact journal. If no summary exists, the diagnostic headline is synthesized only for the ping response.

### Wait, don't poll: mid-flight relay wake

`wait_for_agents` subscribes to `state_change` events on `TeamManager`. `TeamManager.waitForTerminal` resolves the four event-driven reasons (`all_terminal`, `relay_raised`, `timeout`, `aborted`), and the tool wrapper adds `no_workers` before subscribing when no targets are tracked. `details.reason` keeps that canonical machine value; the formatted text uses human-readable labels:

- `all_terminal`: every target reached a done/stopped status (`idle`, `completed`, `aborted`, `error`, `exited`). The formatted result starts with `Wait: all agents finished`, reports how many agents finished or stopped, and says to read results for the worker ids.
- `relay_raised`: a live target has an unseen decision, even if it settled before the first wait. The response carries a `newRelays` list, and the formatted result starts with `Wait: relay question raised`, lists the profile, worker, question, urgency, choices, assumption and exact `relayId` for a targeted `agent_message` reply, and says to wait again after answering. Opt out with `wakeOnRelay: false`.
- `timeout`: default 5 min. The formatted result starts with `Wait: timeout` and recommends waiting again or inspecting status.
- `aborted`: external abort signal. The formatted result starts with `Wait: aborted` and recommends inspecting status or cancelling unwanted agents.
- `no_workers`: no tracked workers matched the wait request. The formatted result starts with `Wait: no agents` and tells the orchestrator to delegate first.

The extension passes a per-manager `DecisionInbox` to the wait. It tracks surfaced and notified decision IDs separately, forgetting removed IDs. Standalone manager waits without an inbox watch changes against the initial snapshot. Unknown or removed targets fail promptly rather than running to timeout. Idle TUI handoffs coalesce via `setImmediate`, recheck current manager, navigation, mode, idle state and queued input, and send a hidden custom message containing worker IDs only. Up to three automatic starts are allowed before another user turn. They are disabled after abort, on detach and outside interactive team mode.

`agent_message.askUser` marks a specific live revision `awaitingUser` and offers the operator a choice or custom reply. Cancel or missing UI leaves the revision pending. Ordinary chat is interpreted by the orchestrator, not intercepted by a text matcher. `/team reply` and the overlay send through the same manager. Only the actor and revision, not the reply text, enter the in-memory decision receipt. Pending decisions block reuse, not settlement.

Each wait snapshots pending relay references. The runtime compares the full question, assumption, choices and urgency within the current task and prompt generation. A new decision set supersedes the last one; unchanged decisions retain their references and an ordinary update does not clear pending questions. A replacement wakes even at the same count. Duplicate-only replays, including an answered subset, do not replace the decision set. The control plane quotes the matched decision metadata as JSON separately from the answer, reserves a reference before sending and releases it on success or failure. Only a successful targeted delivery acknowledges its matching revision. A `handled` queue disposition is not delivery; a subsequent status refresh failure is a warning, not a reason to retry an accepted reply. These references and deduplication records stay in memory. This is what lets the orchestrator juggle multiple in-flight workers: answer, go back to sleep, answer, go back to sleep, until `all_terminal`. The orchestrator does not poll between wakes. Active workers and cache warming can still generate billable usage.

### Verification evidence

`WorkerManager.getVerificationRun` reads only a successfully settled, canonical assistant answer (up to 65,536 characters). Each run has a private identity. It returns fresh reports and at most 128 distinct required labels (1,024 characters each), initially `not-run`. Invalid input disables verification, not ordinary result handling. Reports and observations are separate from persisted summaries. Launch and reuse isolate the task declaration from returned results. The gate checks the original ordered requirements against both the live run and private evidence.

Pi Bash can return `structuredContent.exit_code` and `isError` on nonzero exit, but tool results can be replaced by extensions and don't attest to the checked revision. `observeLocalCheck` instead needs a trusted host callback supplying explicitly operator-approved absolute executable and arguments for that requirement. Never derive argv from worker text or brief labels. It spawns without a shell, ignores output, and observes only process completion. Declining does not run anything. On POSIX, cancellation and the five-minute timeout kill the check's dedicated process group. Only approve trusted checks that do not detach their own descendants. On Windows only the direct child is killed. There is no automatic check runner or new operator command.

`ReviewFlow` belongs to the original worker in `TeamManager`. It waits for successful settlement and checks the implementation fingerprint before dispatch and again before prompting a separate restricted reviewer. `ReviewScope` pins each physical root and the launch workspace, keeping bounded file hashes and up to 8 MiB of scoped file images per revision traversal. Only complete single-read images from the descriptor used to hash the file qualify. Review-only launch hooks inject escaped before/after JSON directly into the RPC prompt, never into task data or the compact journal. Cumulative proof is capped at 64 KiB. Snapshots are released when the workflow stops or finishes without a remaining retry. Only opted-in runs require exactly one canonical final block. A preflight validates scoped changes and the report against the same revision before requesting check consent. The caller signal remains linked through prompt acknowledgement and subsequent steps. Review steps suppress summary persistence; the coordinator and its evidence are memory-only. No new worker status or change to per-worker waits. A single continuation consumes the repair allowance before launch, rechecks both evidence records and physical roots before prompting, and never forwards an overlap override. A second round requires a nonempty worktree delta against the blocked scoped snapshot. The reported file set must equal the union of both rounds’ deltas, including deletions and reverted paths. No event handler or retry owns a second repair budget. `TeamManager.reviewReceipt` revalidates both records on handoff. Inspect caches a labelled snapshot until refresh or re-entry. `retryReview` reserves a single replacement reviewer synchronously, using only the failed step’s request and the same evidence. It does not re-prompt a writer. Only a terminal transition, not a usage update repeating that status, can signal a new workflow failure. While a repair lacks a valid recheck, the coordinator retains a separate historical summary of the blocking review, not its credentials. Informational freshness checks include incomplete observations; only `currentVerification` authorizes a transition.

For opted-in work, call `await team.verifyWorker(workerId, taskId, approve?, signal?)` on successful settlement. The callback receives the task/run, absolute cwd and required label, and returns an approved argv array or `undefined`. Without approval, required checks stay `not-run`. The returned snapshot is informational. Use `team.currentVerification(snapshot)` immediately before review, acceptance **and** handoff, and consume only its fresh return value. `undefined` blocks the transition. All declared checks must pass; an empty list means no checks were required, not that any ran. This is a revision gate, not a reviewer verdict. Rechecking replaces the prior reference. The live registry holds one private record per worker outside snapshots, invalidated on mismatch, wake, reuse, removal or restore.

Fresh worker registration pins the physical cwd, repository and Git directory (including linked worktree pointers) by path and filesystem identity. Reuse cannot repin the process. Missing launch identity or an alias retargeted to a different workspace blocks verification before approval. Ordinary launches do not run Git for this pin.

The first explicit capture, each pre-spawn/post-check comparison and each gate hash Git HEAD, repository/worktree and cwd identity, index entries, raw tracked files (including deletions), and all scoped entries including ignored files and internal link targets. A local-only Git batch read verifies the HEAD commit, reachable trees and blobs for that revision, and all staged blobs by recomputing object IDs. Replacement objects, lazy fetching and transport protocols are disabled. Missing or corrupt objects and object batches over 64 MiB block verification. Nothing relies on worker-supplied paths. This synchronous scan requires an absolute cwd, explicit roots inside it, and a committed Git workspace. Use narrow roots: unreadable or escaping links, conflicts, submodules, unsupported names, depth over 128, over 50,000 entries, 32 MiB per file, 256 MiB total or over 8 MiB per Git listing fail closed. Only digests and compact evidence are retained, never patches. Comparisons are point-in-time, not filesystem locks: avoid concurrent writers; transient changes restored between samples are not detectable.

### The `<final_answer>` contract

Every delegated task prompt (`buildWorkerTaskPrompt`) requires the worker's final assistant message to wrap its deliverable in a single `<final_answer>…</final_answer>` block. `extractFinalAnswer` pulls the contents into `WorkerRuntimeState.finalAnswer`; `agent_result` returns it verbatim alongside the compact summary header.

Why: gives the orchestrator a single, predictable deliverable; keeps compact state honest; makes `agent_result` the authoritative synthesis surface without needing to ship raw transcripts.

### Settlement is the successful idle boundary

Pi's `agent_end` event ends one agent loop. It does not mean the RPC session is idle: compaction, retries, queued follow-ups, or continuation turns can still run. The event normalizer therefore records `agent_end` as `worker_agent_end` for output/summary handling without changing liveness. Only `agent_settled` normalizes to `worker_settled`. A successful settlement creates an `idle` transition; `aborted: true` creates an `aborted` transition even without an assistant message.

```text
prompt accepted
  → running + awaitingSettlement=true
  → agent_end                 (loop boundary; remain running)
  → get_state isStreaming=false / compaction / retry / continuation
                                (remain running)
  → agent_settled             (awaitingSettlement=false; idle)
```

`awaitingSettlement` is an internal `WorkerRuntimeRecord` guard. It is deliberately absent from `WorkerRuntimeState`, public status/result unions, persistence snapshots, and project config. While the guard is set, a `get_state` refresh with `isStreaming: false` remains `running`; refresh cannot bypass settlement and expose early completion.

Terminal failures take precedence over successful settlement. Abort, fatal RPC/transport error, prompt rejection, and process exit clear the guard and set `aborted`, `error`, or `exited`; a late `agent_settled` cannot overwrite those statuses. Pi's `extension_error` is different: it normalizes to the diagnostic-only `worker_extension_error`, records the error for inspection, and leaves the settlement guard and live RPC session intact. A later valid `agent_settled` can therefore complete that run successfully. The first valid settlement clears the guard and emits the selected terminal status. Duplicate `agent_settled` events and other idle events received without an active guard are ignored, so one prompt cycle produces at most one successful completion transition.

This timing carries through the control plane. Between `agent_end` and `agent_settled`, `wait_for_agents` cannot return `all_terminal`, `agent_result` is not terminal-ready, completion notifications do not fire, and `reuseWorkerId` is rejected because the worker is still `running`. After settlement, waits can resolve `all_terminal`, the result is ready, one completion notification can fire, and the live idle RPC session becomes eligible for same-settings reuse. Relay wake behavior is independent and remains available while the worker runs.

### The starting → idle race (and why `worker_state` guards it)

The initial `refreshState` fires before `promptWorker` is called, so the RPC session reports `isStreaming: false`. Naively that maps to `idle`, which is terminal and would trigger a "worker finished" toast before the worker has done anything. `applyNormalizedEvent`'s `worker_state` branch keeps a `starting` worker as `starting` while `isStreaming` is false. `flushTerminalNotifications` re-checks each queued entry's current status before firing the batched toast so any race that slips past is dropped.

### Close vs cancel vs prune

Three verbs with different intents. Don't conflate them.

| Verb | Target status | What it does | Final status |
|---|---|---|---|
| `/team-stop` (cancel path) | non-terminal (`starting`, `running`) | Aborts the active stream and SIGTERMs the worker process. | `exited` (or `aborted` if the abort raced) |
| `/team-stop` (close path) | reusable (`idle`, `waiting_followup`) | Disposes the live RPC handle, sets the `closing` flag so `worker_exit` lands as `exited` not `aborted`. | `exited` |
| overlay `[p]` prune | terminal (`idle`, `completed`, `aborted`, `error`, `exited`) | Calls `WorkerManager.removeWorker` (which closes any leftover live handle for `idle`/`waiting_followup` entries), unsubscribes RPC listeners, folds the worker's usage into `prunedWorkerUsageTotals`, then drops the registry entry. | (entry removed) |

Voluntary close and session disposal end stdin and allow 1,250 ms for Pi cleanup. Explicit cancellation and failed launches skip this grace period. POSIX process groups then receive TERM and, after 250 ms, KILL if needed, including survivors of an exited wrapper. An early POSIX wrapper exit does not shorten the group's remaining grace. Windows first gives a local Windows PowerShell helper 2,500 ms to assign the live root and existing descendants to a Job Object. It pins handles, checks the root against its recorded spawn time and validates child creation against parent and snapshot times. A fresh process snapshot after each growing pass catches grandchildren created before their parent joined the job. Ownership requires a stable pass within the same setup deadline. Ambiguous identities or exits during discovery release the helper without terminating its job. Only after ownership succeeds does it send EOF; after grace it allows 500 ms for job termination, even if the wrapper already exited. Setup failure or forced cancellation uses `taskkill /T /F` on the live root (500 ms, then direct fallback), never a saved orphan PID. Including a final 500 ms exit wait, POSIX and Windows disposal budgets are 2,000 and 5,250 ms respectively; manager deadlines add 250 ms. Repeated disposal shares one promise.

`closing` is a per-record flag on `WorkerRuntimeRecord`. `closeWorker` sets it before disposing the handle so the natural `worker_exit` event fired by the dispose can map to `exited` instead of the default `signal === "SIGTERM" ? "aborted" : "exited"` branch. Without the flag, an explicit close would arrive as a fake abort.

`pruneTerminalWorkers` reserves attached terminal workers together and awaits their disposal. Close, prune, cancellation after abort, and manager shutdown share a per-worker cleanup promise. Before handle disposal, a final cumulative read and at most one trailing read share a 250 ms budget. This also covers reload while the old session’s persistence listener remains attached. Branch changes detach the old listener first to prevent cross-branch writes. An exited wrapper skips stats, not handle disposal: POSIX descendants still receive the original EOF grace and bounded process-group cleanup. Any signal exit, including SIGTERM after ignored EOF, makes the final observation uncertain. Unconfirmed final usage carries an optional `bestEffort` boolean through the compact journal, retained aggregate and cost displays. Prune awaits bounded cleanup. POSIX process-group checks cannot account for descendants that detach into a different session. Usage retention happens in the registry removal path, so each removed worker is counted once and a later no-op prune cannot double-count it.

### Placeholder relays are filtered at parse time

Workers occasionally emit `relay_question: none` (or `n/a`, `-`, `null`, etc.) instead of omitting the field when they have nothing to ask. `extractRelayQuestions` (`src/comms/summary.ts`) normalizes the value and returns an empty array for any known placeholder. The extension's relay-toast listener has a second-line guard: it refuses to notify when the question string is empty or whitespace-only. Workers are told in `buildWorkerTaskPrompt` to omit the field entirely. Both guards exist because models drift.

## Compact runtime state

`WorkerRuntimeState` (see `src/types.ts`) is the canonical view of a worker:

- identity: `workerId`, `profileName`, `sessionMode`
- lifecycle: `status`, `startedAt`, `lastEventAt`, `error`
- work: `currentTask`, `lastToolName`
- thinking: `requestedThinkingLevel`, `effectiveThinkingLevel`
- output: `lastSummary` (headline + readFiles + changedFiles + risks + nextRecommendation), `finalAnswer`, bounded in-memory Activity events for Console/Inspect/copy rendering
- supervision: `pendingRelayQuestions`
- accounting: `usage` (turns, input/output tokens, cache, costUsd, bestEffort, contextTokens, contextWindow, contextPercent, contextRemainingTokens)

`WorkerSummary` has hard caps from `config.summaries` (`maxHeadlineLength: 160`, `maxChangedFiles: 8`, `maxRelayQuestions: 3`, `maxItemsPerWorker: 3`). Transcripts stay in memory on `WorkerManager`. `record.textBuffer` holds the retained assistant-text tail, capped at 4,000 lines and 256 KiB; transcript reads add a `[transcript truncated: ...]` note when older text was dropped. The dashboard also keeps a bounded console ring (`CONSOLE_BUFFER_LIMIT`), a bounded Activity ring (`ACTIVITY_BUFFER_LIMIT`) exposed via `getWorkerActivity(workerId)` / `onActivityEvent(listener)`, and a per-worker assistant-chunk ring (`ASSISTANT_BUFFER_CHUNK_CAP = 4096`, `ASSISTANT_BUFFER_BYTE_CAP = 256 KB`) exposed via `getAssistantTail(workerId, fromIndex?)` / `onAssistantChunk(listener)`. Reuse resets the chunk buffer, activity ring, pending tool activity map, and `nextIndex`. Nothing here is persisted.

`requestedThinkingLevel` is the launch-policy output sent to Pi. `effectiveThinkingLevel` is read back from RPC `get_state.thinkingLevel` and can differ when Pi clamps unsupported model-family levels. `WorkerManager` emits a `thinking_clamped` normalized event for that mismatch so the extension can notify once per worker/requested/effective tuple.

The internal `awaitingSettlement` guard is not part of this canonical view. Adding it to `WorkerRuntimeState` would turn an event-ordering implementation detail into public and persisted state, so settlement logic must keep it on `WorkerRuntimeRecord` only.

Valid settlement, usage-bearing `entry_appended` events, `message_end` with `toolResult` usage and `compaction_end.result.usage` schedule a bounded background `get_session_stats` read. A burst shares one read, with a trailing read for new signals during flight. Runtime-only revisions invalidate replies overtaken by newer reads, assistant usage, prompt changes or exit. A usage update notifies registry listeners without changing settlement, summary or activity recency. Reuse still requires its own context check.

A separate, optional runtime listener receives only complete Pi usage from assistant `message_end` (provider, response ID and concrete `responseModel` required) or `entry_appended` usage entries (worker session ID, entry ID, provider and model required). Tool, summary, loop and stats signals cannot supply records. The manager reserves at most 4,096 hashed identities across retries, reuse and pruning; saturation stops forwarding instead of evicting identities. No event bodies or identifiers enter team state.

With `nativeUsage` and cost visibility enabled, the extension subscribes through `TeamManager` only on supported hosts. Before synchronous `appendUsage` it checks the live manager, host session and navigation guard. Pi counts all session entries, so the duplicate check covers sibling branches as well as host assistant response IDs. The opaque `worker:` note identifies the charge across reloads. Pi can roll back its in-memory index even if an append reached disk. On an uncertain append, a process-stable set of hashed host session IDs blocks native reporting across factory reloads, replacement managers and branch changes. At 256 blocked sessions the process stops native reporting rather than evicting any hash. No stats, restore or persistence path replays charges. Native entries never feed team totals.

Usage cost is also an ownership boundary. Pi's RPC message usage and `get_session_stats().cost` are authoritative, including fractional tier-derived or long-context costs. The team retains, sums, prunes once, and formats worker-reported `costUsd`; it does not infer price from token counters, model metadata, or provider tiers, and it excludes orchestrator cost.

## Compact persistence journal

Persistence v2 records transitions instead of full state snapshots:

| Record | Written when | Durable effect |
|---|---|---|
| `worker_terminal` | A worker becomes terminal, or its terminal compact summary or authoritative usage changes substantively | Upserts the latest compact worker revision during replay |
| `worker_pruned` | A terminal worker is removed from the registry | Removes the worker and adds its latest observed usage to retained/pruned totals |

Running-state churn, tool/activity changes, stream updates, and timestamp-only refreshes produce no record. A prune keeps the latest observation even when an earlier terminal append is pending, so retained usage does not fall back to stale data. The journal may write a later `worker_terminal` revision when summary or usage changes after settlement.

The persisted worker allowlist is deliberately small:

- bounded `workerId` and `profileName`
- status, start time, last-event time, and compact summary timestamps
- compact summary headline, read files, changed files, risks, and next recommendation
- Pi-reported usage, including token, cache, context, turn, and cost values when available

The payload excludes task metadata and prompts, cwd, context hints, expected output, path scope, relays, `<final_answer>`, transcripts, stream deltas, tool and Activity output, process IDs, raw runtime errors, and lifecycle guards such as `awaitingSettlement` and `closing`. These fields remain live-session concerns. Each complete compact record is at most 16 KiB when serialized as UTF-8 JSON. Fitting removes bounded summary tails and trims text only at Unicode code-point boundaries.

### Replay and compatibility

Restore reads custom entries from Pi's active branch, not all session entries. It replays recognized v2 records in branch order and deduplicates repeated records by `recordId`. A `worker_terminal` upserts its worker; a `worker_pruned` removes that worker and adds usage once. Malformed records, unknown kinds, and future versions are inert and do not reset a valid replay prefix.

Legacy v1 full snapshots remain readable for recovery. The compatibility reader sanitizes them through the compact allowlist, discarding task registry data, relays, final answers, transcripts, process/runtime details, and raw errors. New writes use v2 transition records only.

### Append durability and branch ownership

The write boundary is `prepare → synchronous appendEntry → commit`. `prepare` retains an ordered pending batch. A successful append is committed immediately; if an append in the middle fails, the committed prefix stays committed and only the failed record plus untouched suffix are retried. New observations can replace a pending terminal revision with newer summary or usage data. A flush handles at most two batches: one retained suffix and one batch derived from the latest state.

A rejected navigation guard never enters append recovery. For a thrown persisted append, the extension checks the original manager, parent or exact attempted child, file identity, saved boundary bytes and bounded byte delta. Pi 1.1 can retain a phantom child; Pi 1.10 can roll back its index before throwing. Only an exact custom-entry prefix through the record ID is eligible for truncation on the pinned descriptor. A clean no-write with unchanged leaf remains retryable. A matching complete line is committed once; a missing in-memory child still blocks further writes. If the original boundary is intact and the entire appended delta lacks the attempted child's ID in any valid JSON line, the extension moves that child’s active leaf back to its parent even when the delta is unrelated. This keeps ordinary host messages attached to durable history without deleting uncertain bytes. Partial repairs, phantom entries and uncertain changes disable compact writes for that manager. No newly created file is removed.

Shutdown keeps the state listener attached while `TeamManager.dispose()` publishes final `exited` transitions. It then performs the final bounded flush, detaches the listener, and warns explicitly if an uncommitted transition is still unsaved.

Tree navigation gives pending data one bounded retry before the tree changes, with every append guarded to the origin branch. Cancelled or aborted navigation emits no confirmed tree event, so pending data remains retryable on that branch. Confirmed navigation discards any unresolved old-branch suffix, warns once, and restores the new active branch. Old records are never cross-written to the new branch. A process-wide weak set keys the integrity block by manager, not leaf: cancellation, confirmed navigation and a new extension factory on `/reload` cannot release it. Reopening from verified JSONL builds a fresh manager and journal from the durable branch, not from the old manager's private index.

### Growth telemetry

Growth measurement counts recognized v2 compact records on the active branch. It warns inclusively at 10,000 records or 64 MiB of serialized compact payload bytes. Bytes exclude Pi's framing, legacy and malformed entries, inactive branches, other entry types, and total session file size. The warning stays deduplicated while above threshold, rearms below both thresholds, and is suppressed for ephemeral sessions.

This is a lightweight growth guarantee, not file compaction. Pi JSONL sessions are append-only, so reload, prune, tree navigation, and fork do not physically shrink them. Reclamation requires a genuinely new session or an offline migration. Existing multi-gigabyte legacy sessions are not repaired by this release and may be unsafe to resume. See [`operations.md`](operations.md#manage-persisted-session-growth) for operator recovery steps.

## Routing mode

`TeamManager.routingMode` is `"team"` or `"solo"`. It gates `delegate_task`, replaces the full team contract, catalog and runtime notes with a short solo directive and existing-worker controls, and collapses the widget to a single `Pi Agents Team — solo` line when workers are tracked (or hides the widget entirely when none are). The bottom status line shows solo routing explicitly (`Orchestrator · Solo · Working...` / `Orchestrator · Solo · Idle`) and otherwise reports `Orchestrator · Working...` or `Orchestrator · Idle`, followed by a rotating app tip such as `Tip: Use /team to view workers`. `Working...` is set while the visible orchestrator turn is active, and also while worker/relay activity keeps the team surface active. `setRoutingMode` emits `state_change` so the extension's listener re-renders without reload.

The initial mode is derived once per `session_start` from the loaded config:

| Loaded config | Initial mode |
|---|---|
| `enabled: false` or invalid (delegation off) | `solo` |
| `enabled: true`, no persisted `routingMode` | `team` |
| `enabled: true`, persisted `routingMode` | that value |

`/team-enable on|off` flips the in-memory mode immediately. With no persistence flag, the change is session-only and resets on `/reload` or restart. `--local` and `--global` explicitly persist `routingMode` to the project or global `agents-team.json`; legacy `--persist local|global` is accepted as a deprecated alias. Writes go through `atomicWriteFileSync` and shallow-merge into the existing JSON, so roles, `enabled`, and `workerAccess` survive the patch. When writing global while a project-local config file exists, the command warns that the local file shadows the global routing mode in this project. The loader pulls any persisted value into `LoadedTeamProjectConfig.persistedRoutingMode` on the next `session_start`.

Routing toggles run through `ensureNotReloading()` like the orchestrator tools, so a toggle fired during the `session_start` config swap fails fast instead of mutating a soon-to-be-disposed `TeamManager`.

Routing only narrows behavior. It does not stop live workers; `agent_status`, `agent_result`, `agent_message`, `ping_agents`, `wait_for_agents`, and `agent_cancel` stay callable in solo so workers spawned earlier can still be inspected, steered, or cancelled.

## Operator surface

Slash commands are supervision controls, not alternate chat channels:

- `/team`, `/team <worker-id>` and `/team worktrees` (explicit owned checkout cleanup)
- `/team-enable on|off` (session-only by default; `--local` / `--global` to persist)
- `/team-steer <id|all> [--running-only] [--queue] <message>`: `all --running-only` rechecks eligibility before each RPC. Per-target receipts distinguish skipped targets, explicit rejections, accepted sends and uncertain transport or refresh outcomes.
- `/team-stop <id|all>`
- `/team-copy <id>`, `/team-result <id> [--retry]` (one eligible standalone reviewer retry)
- `/team-init [global|local] [--force]`

These are seven commands. Compose (`n`), plan (`l`), close (`c`), cancel (`x`) and prune (`p`) are dashboard actions. Opening `/team` requests fresh RPC state. Outside Console, `r` refreshes; inside Console it switches Activity/Raw.

Internal worker prompts are packaged for runtime use only: `prompts/orchestrator.md` and `prompts/agents/*.md` remain internal runtime inputs and are not registered as user slash templates.

### Widget layout rules

`buildTeamWidgetLines` (`src/ui/status-widget.ts`):

- **Hidden when empty.** Returns `[]` if no workers are tracked and no retained-pruned usage exists; the extension then clears the widget via `setWidget(key, undefined)`. Retained usage can still render the compact `Σ` line after worker rows are pruned. Non-zero cache counters render as `cache=r…/w…` only when the line still fits; zero-cache workers omit the field. When there is enough room, the footer `Σ` line appends `hit=<percent>` for the cumulative team cache hit rate. The extension title bar still shows "Pi Agents Team (mode)" via `titleTemplate`.
- **Single column with bounded preview.** Up to eight workers appear, prioritizing decisions and recovery over routine active work. Finished workers contribute to counts instead of occupying rows. This never prunes the registry.
- **Elapsed display.** Active rows display elapsed time from the current task's `createdAt` when present, falling back to worker `startedAt`. This keeps reused workers from showing worker age as task age without changing reuse or lifecycle semantics.
- **Full registry handoff.** The compact widget filters old/overflow rows for display only and always points to `/team`; the `/team` overlay is the full live registry for inspecting currently tracked workers.
- **Width enforcement.** Every returned line passes through `truncateToWidth(line, width)`, defaulting to `HEADER_WIDTH=100` for non-factory callers and using the live TUI widget width for terminal rendering. Both widget and overlay use pi-tui's `visibleWidth` / `truncateToWidth`, not raw `.length` / `.slice`, because braille spinner glyphs, emoji, and combining chars miscount under code-unit length and previously crashed pi-tui's render validator.

### Overlay layout rules

`openTeamDashboardOverlay` (`src/ui/overlay.ts`):

- **Top tab bar.** `Workers / Inspect / Console / Cost` with `1`–`4` hotkeys and `tab` / `shift+tab` cycling. The bar appends a `solo` badge when `teamManager.routingMode === "solo"`.
- **Footer actions.** Navigation hints and common actions appear in the footer. `?` expands shortcuts for the current view and agent status; existing hotkeys still work while hidden. In Console, `r` toggles Activity / Raw; elsewhere it refreshes. Worker actions call `TeamManager`. `s` and `m` open an inline input; `enter` submits, `esc` cancels. `n` opens a local draft with a scrollable preview. Both reuse the dashboard frame and row budget, replacing the tabs with the return view while the editor owns input. The preview reads copies of live reservations from `TeamManager`; only a typed write conflict can offer an override, confirmed separately and revalidated on retry.
- **Cleanup warning.** `p` still routes through `TeamManager.pruneTerminalWorkers`. For terminal agents with pending questions, review steps or required checks, the overlay first shows the consequences and requires uppercase `P` after rendering the complete warning. Esc cancels. The overlay pins worker/task IDs when the warning opens and rechecks them on redraw and confirmation. A changed set requires a new warning.
- **Right-side panel.** Pi limits the 80% width (68-column minimum) to the available terminal. At 80 inner cells, `Workers` shows the selected agent’s preview beside the task list. Below that it stacks the preview underneath, prioritizing the selection on very short terminals. Only the list scrolls. Inspect and Console use the full panel.
- **Live ping on open** and on `r` outside Console. The overlay issues `teamManager.pingWorkers({ mode: "active" })` so token counts and streaming status are current. In Console, `r` is reserved for Activity / Raw toggling.
- **Direct focus.** In TUI mode, `/team <worker-id>` opens the overlay already on the Inspect tab for that worker. RPC/non-TUI mode stays summary-only; use `/team-result <worker-id>` for the authoritative final deliverable. Tab completion on the `/team` argument pulls live worker ids.
- **Inspect/Console follow.** Console subscribes to `onAssistantChunk` and `onActivityEvent`, reads the selected worker’s retained streams on render, and defaults to Activity with follow enabled. `[follow]` / `[paused]` and scroll position show the current mode. Activity selection uses stable event IDs; `↑` / `↓` select rows and pause follow, `enter` toggles selected details, and page keys scroll output. Errors always expand. `f` toggles follow, `G` follows the latest row, and `g` selects the first row and pauses. Inspect and Raw keep ordinary scrolling. Selection, expanded details, follow, viewport offsets, and help state belong only to the overlay and are never persisted. Inspect details start collapsed and reset on worker selection; the retained transcript is fetched only when details are expanded. Copy payloads always fetch the retained transcript independently. Selecting another worker resets Console selection and follow.
- **Reuse hint.** Idle / waiting_followup workers render `[reuse]` in the roster unless isolated, detached, or awaiting attention. The `n` editor always delegates a fresh worker (never silently reuses the selected one); reuse is intentionally exposed only via `delegate_task.reuseWorkerId` from the orchestrator side.
- **Copy.** `y` (or `/team-copy <worker-id>`) copies a markdown payload (task, summary, relays, usage, final answer, retained/latest assistant-text tail, `## Activity`, then `## Console timeline (Raw)`) via pbcopy / clip.exe / wl-copy / xclip / xsel. Latest assistant text is sanitized and formatted through the retained-transcript helper, which keeps the tail within 4,000 lines and 256 KiB and prepends a `[transcript truncated: …]` note when content was omitted.

### Overlay text formatting rules

Inspect and Console share the local text wrapping helpers in `src/ui/overlay.ts` (`sanitizeText`, `classifyTextLine`, `wrapTextLine`, `wrapLines`, and `enforceWidth`). The helpers are intentionally UI-local because they depend on `@earendil-works/pi-tui` ANSI-aware `visibleWidth` / `truncateToWidth` semantics and the overlay's row budget.

Key invariants:

- **Content/event split.** Inspect uses plain section headings for Status, Recent activity, Task, Needs operator, Summary, Final answer, and Latest assistant text. Activity uses spaced rows with a colored, bold tool name, muted input summary, and aligned status/duration columns. Core tool categories use Pi syntax/accent/warning theme roles, successes use success, errors use error, and the selected header uses `selectedBg`. A memory-only, unref’d timer animates running tools while Activity is visible; it stops when no running tool remains, the worker settles, the tab changes, or the overlay is disposed. Selected and failed rows show indented output and explicit elision (`… +N lines hidden`). Core file tools summarize paths; search tools summarize patterns; Raw retains original argument diagnostics. Git-style output keeps its text markers and theme colors. Final-answer details use the shared Headline, Risks, and Next parser; Inspect/result/copy retain the verbatim block.
- **Shared layout.** `team-overview.ts` aligns task titles with elapsed time and roles with status. Selection covers both rows; page sizes count visible tasks. The preview caches at most three tool descriptions for the selected worker, invalidated on activity, selection, task or status changes. `recent-tools.ts` projects names, status and durations without commands, arguments, or tool output. Overview costs use the existing worker aggregate and the selected session’s own usage, never an inferred task subtotal. Cost chooses aligned columns only when their measured widths fit, otherwise renders labelled blocks. Totals and table headings remain fixed while usage rows scroll. Workers and Cost request renders for activity changes from any worker; Inspect and Console isolate updates to the selected worker. No extra polling is introduced.
- **Readable report shapes.** The formatter preserves recognizable Markdown-like headings, tables, table separators, list markers, horizontal rules, indented/code-like lines, and stack-trace-like lines. Continuation lines use a small prefix (or preserved indentation for code) rather than collapsing the body into single-line ellipses.
- **ANSI-width safety.** All wrapping and frame padding use terminal visible width, not JavaScript string length. Worker-controlled text is sanitized before render or copy surfaces: OSC/DCS/CSI/ESC sequences and non-printable controls are stripped, tabs are normalized to spaces, and only Pi-owned theme styling is added afterward for `pi-tui` to measure correctly.
- **Row-budget safety.** The overlay returns exactly `floor(terminal.rows * 0.9)` rows to match `TEAM_DASHBOARD_OVERLAY_OPTIONS.maxHeight`. Body content is sliced within the frame; on tiny terminals where fixed chrome alone exceeds the budget, the final framed output is clamped while preserving the top/bottom border rows.
- **Compact chrome.** The tab/help/action rows and follow header must fit laptop-width panels without ellipsizing the navigation hints that operators need (`space`/`b`, `g`/`G`, and `f`).

## Notifications

Task attribution tracks only the first task ID per live worker and a shared in-memory group for plan or review members. Reuse and wake invalidate exclusive attribution. Pruning marks a group partial and drops the owner; restore clears all owners. The budget listener reads the same active-plus-retained aggregate as the widget, never sums successive snapshots, and never includes native host charges.

Extension listeners issue these notifications:

- **Worker budget.** An optional positive USD threshold latches once per session on a state change, including late usage. Replay seeds the latch silently. Hidden costs disable the listener's warning path.

- **Terminal transitions.** When one or more workers flip to a terminal status, the listener batches them through a 400 ms debounce and emits one toast (`✓ N workers finished: w1, w2…`). The batch is filtered against current status at flush time to avoid spurious "finished" messages from transient state.
- **New relay questions.** The listener emits a warning toast with a truncated preview for each newly observed relay reference with a non-empty question. Placeholder and whitespace-only questions are suppressed.
- **Thinking clamp.** When `WorkerManager` emits `thinking_clamped`, the event listener emits one warning toast for the worker/requested/effective tuple. This surfaces Pi's silent model-family clamp without changing worker liveness.

All are UI-only. The orchestrator prompt explicitly instructs the model to ignore them, because `wait_for_agents` already surfaces terminal transitions and relay wakes as a tool result.

### Spinner animation

A 120 ms `setInterval` animates the widget while `hasAnimatedWorkers(state)` is true (any worker in `starting`/`running`/`waiting_followup`). The tick re-applies the widget at the next frame. It starts on state change, stops when the last non-terminal worker finishes, stops on `session_shutdown`, and calls `.unref()` so it never blocks process exit.

A separate 15 s managed `setInterval` rotates the bottom status-line tip while the team UI is active. It is unref'd, restarts cleanly on session reload, and stops when there is no UI, the team UI is inactive, or `session_shutdown` runs.

## What to read next

- [`operations.md`](operations.md) for install, smoke, steer, troubleshoot
- [`profiles.md`](profiles.md) for profile policy and write-scope rules
- [`prompting.md`](prompting.md) for orchestrator and worker prompt contracts

# Pi Agents Team

Give Pi a task in chat. Your main session (the **orchestrator**) assigns work to background agents, handles routine questions and brings their results back to you. It receives summaries and final answers rather than full worker transcripts. Open `/team` to see what each agent is doing, answer a question directly or check costs.

[Start a task](#start-a-task) · [Answer a question](#who-answers-worker-questions) · [Commands](#operator-commands) · [Changelog](CHANGELOG.md)

## Install

You need [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) `>=1.1.0` (tested with `1.10.0`), Node `>=22.19.0` and Git.

```bash
pi install npm:pi-agents-team
```

Start a new Pi session and enter `/team`. No configuration file is required.

- **Just this project:** `pi install -l npm:pi-agents-team`. Use `pi config -l` to manage local package activation. The project's `agents-team.json` controls roles, not installation.
- **Try it once:** `pi -e npm:pi-agents-team` runs without saving the package in your settings.
- **Develop from source:** [run a local checkout](#run-a-local-checkout). Direct Git installs don't build the required `dist/` files.

**Windows:** The [2026.12.17 compatibility checks](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/pi-compatibility.md#offline-interoperability-checks) passed on Ubuntu but failed on native Windows. Known failures include Git worktrees, package loading and worker shutdown.

## Start a task

In chat, try: **“Find where login is handled and explain how the tests cover it. Don't edit any files.”** Pi can answer small questions itself. For larger tasks it can split the work among agents.

To choose the agent and review its permissions yourself:

1. Open `/team`, press **n** and type a goal, such as `Update README.md to document setup`.
2. Press **Tab** to reach **Agent**. Use **←/→** to change the selection. **Quick** runs one agent. For an independent review of an edit, go to **Mode** and press **Space** to choose **Verified**.
3. Press **Enter** to preview. Check the directory and every editable path. Press **p** to change paths or **Esc** to go back.
4. Press **y** to launch. To work in a separate checkout, enable **Git isolation** with Tab and Space before previewing. Check the base commit and destination and press uppercase **I** instead of **y**. You'll need to merge the changes yourself.

Tasks you start in the dashboard always use a fresh agent. [Walk through a scoped edit](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/operations.md#complete-a-scoped-task).

## Who answers worker questions?

| What you see | What to do |
|---|---|
| **Awaiting orchestrator** | Keep working. Pi handles routine decisions within the original instructions, even for tasks you started in `/team`. |
| **Awaiting you** | Pi needs permission or a choice only you can make. Pick an option, write a reply or press Esc to decide later. |

**Reply through chat** when you want Pi to interpret your answer. For example, “Use the existing test folder and leave the other files alone.” If several questions are open, say which task you mean. You don't need a decision ID.

**Reply directly** when you know what to tell the agent:

- Run `/team reply`. Pick a question if prompted, then choose an answer or **Write a reply**. **Answer in chat instead** leaves it open.
- In `/team`, select the agent and press **Enter**. Choose the question if there are several. Type a reply or use **↑↓** to select an offered answer, then press **Enter** to send. **Esc** cancels without sending.

Only a targeted reply resolves the question. **m** and **s** send ordinary instructions. A reply can't expand an agent's write permissions. If you see a refresh warning after delivery, check **Activity** before doing anything else. Don't resend an accepted answer.

**Automatic wake-ups can cost money.** In an interactive team session, new questions can wake an idle orchestrator up to three times between user prompts. Pi groups questions that arrive together. Use `/team-enable off` to stop automatic wake-ups without stopping existing workers. You can still answer directly.

## See what's happening

Open `/team` and use **↑↓** to choose a task. Questions and errors come first. The chat preview shows up to eight agents; the dashboard lists them all.

| View | What to look for |
|---|---|
| **1 · Workers** | Task, elapsed time, latest update and recent tools. Press **Enter** to reply to a live question or open details if there isn't one. |
| **2 · Inspect** | Questions, results, review status and recent activity. Press **d** to see details without replying. |
| **3 · Console** | Select an Activity row and press **Enter** to toggle tool output. Errors stay expanded. Press **f** or **G** to resume following, **r** to switch between Activity and Raw. |
| **4 · Cost** | Pi's estimated worker usage. The selected agent's cost is already included in the total. |

Outside Console, **r** refreshes worker state. Press **?** for shortcuts or **q** to close the dashboard without stopping the team. **p** removes all idle and stopped agents. If this could discard questions, reviews or checks, read the warning before confirming with **P**.

<p align="center">
  <img width="auto" height="900" alt="Pi Agents Team dashboard" src="https://github.com/user-attachments/assets/5dd744c3-3fef-4c9c-9e1a-29443f0570bb" />
</p>

## Operator commands

| Command | What it does |
|---|---|
| `/team [worker-id\|reply\|worktrees]` | Open the dashboard, inspect one worker, answer a question or manage isolated checkouts. Outside the TUI, `/team` and `/team <id>` print a summary. |
| `/team-steer <id\|all> [--running-only] [--queue] <message>` | Guide a running worker now or use `--queue` for its next turn. Idle and waiting workers wake even with `--queue`. Use `all --running-only` to avoid waking them. |
| `/team-stop <id\|all>` | Cancel running workers or close idle sessions. Already stopped workers are skipped. |
| `/team-copy <id>` | Copy the task, summary, final answer, retained assistant text, Activity and Raw diagnostics. Review the contents before sharing. |
| `/team-result <id> [--retry]` | Show the result and review receipt. Use `--retry` only when the receipt offers a replacement reviewer. |
| `/team-enable on\|off [--local\|--global]` | Switch between team and solo mode. Without a flag the change lasts for this session. Solo keeps controls for existing workers. |
| `/team-init [global\|local] [--force]` | Create a configuration with the built-in roles. `--force` backs up an existing file before replacing it. |

Type `@` for worker IDs or `$` for roles in editors that support autocomplete. If a broadcast reports an uncertain delivery, check the individual worker before retrying. Don't repeat the broadcast.

## Editing and reviewing files

**Choose the narrowest paths that cover the task.** For example, use `src/login` instead of the entire project. In a task's editable paths, `~/docs` means the `docs` folder in your home directory. A bare `~` means your entire home directory. In `agents-team.json`, role paths follow [different rules](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/profiles.md#how-paths-resolve).

Write scopes are launch checks and instructions, **not a filesystem sandbox**. If two writers need the same files, narrow the paths, wait for the other writer or explicitly approve that overlap. [How write ownership works](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/operations.md#write-ownership).

**Verified** shares before-and-after text, including deletions, with an independent reviewer. Don't choose it for material you can't share. You approve each local check command separately. The reviewer can request one repair within the original scope, followed by a fresh review. Without review, checks are the worker's own reports.

Check the receipt in **Inspect** or `/team-result <id>`. Only an accepted review of the current changes counts. If a repair stalls, the previous review describes the earlier revision. An offered `--retry` launches one replacement reviewer, not another repair.

### Dependency plans (TUI, opt in)

1. Open `/team` and press **l** (lowercase L). Paste a [JSON plan](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/operations.md#run-a-dependency-plan) or use **Ctrl+T** to cycle through [configured templates](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/profiles.md#workflow-templates). Keep secrets out of the inputs.
2. Press **Enter** to preview. Use **b** to edit goals and **v** to confirm review if requested.
3. Press **y** to start, or **i** then **I** for isolation. Return to **l** to see blockers, cancel work or retry an eligible step.

A plan runs 1–16 steps, up to four at once. Each step uses a fresh agent. A dependent step waits for a valid deliverable or an accepted review. Waking a finished agent doesn't complete its old step. Plans don't resume after reload.

For isolation, start from a trusted, clean Git repository root with a commit, no gitlinks or hidden index flags, and permission to work outside the project. All steps share one separate checkout. Integrate and verify the changes yourself, then prune the finished workers before using `/team worktrees`. Cancellation, pruning and reload leave the checkout on disk. After reload, use `git worktree list --porcelain` to find it. [Worktree safeguards](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/operations.md#worktree-safeguards).

## Configuration and costs

Run `/team-init local` and edit `.pi/agent/agents-team.json`. Save your results before running `/reload` because it disconnects live workers. A trusted project's nearest config replaces the global `~/.pi/agent/agents-team.json` file in full. Until you trust the project, Pi uses the global file or the built-in roles.

| Goal | Setting or action |
|---|---|
| Change who can do what | [Edit roles and tools](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/profiles.md). A nonempty `roles` map replaces the defaults. |
| Keep delegated paths inside the project | Set `workerAccess.allowPathsOutsideProject` to `false`. Prompt files must stay inside their allowed root regardless. |
| Choose a worker model | Set a role's model or configure [task-class rules](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/profiles.md#task-class-model-routing). A missing requested route doesn't silently switch providers. |
| Inherit Pi's thinking level | Remove the role's `thinkingLevel` field. `"default"` and `""` are invalid. Pi can limit the requested level to what the model supports. |
| Get a spending warning | Set `"workerBudgetUsd": 2.5` for a one-time warning at $2.50. It doesn't stop work. |
| Include eligible worker usage in Pi's totals | Set `"nativeUsage": true` with cost display enabled (Pi 1.8+). Coverage is partial. Don't add the team total to Pi's combined total. |

Team **Σ** excludes the orchestrator and includes pruned workers. Usage can arrive after a result, and Pi's `cacheWarming` setting can incur charges while workers are idle. **Best effort** means Pi couldn't confirm a final total. [Cost reporting](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/operations.md#see-aggregate-token-usage-and-cost).

## Session persistence and recovery

**Before `/reload`, save any results you need and finish pending decisions.** Reload disconnects workers. You can inspect saved summaries and usage, but you can't resume those processes, answer their old questions or recover their full answers from the team's saved state.

The extension saves compact status, summary and usage records on the active Pi session branch. It leaves out task instructions, questions, final answers, transcripts, tool output and Activity. `/team-copy` includes more live information than the saved summary.

Pi's session log is append-only. Pruning agents doesn't shrink the file. At 10,000 compact records or 64 MiB of compact data on the active branch, Pi warns you to start a new session. If Pi disables persistence, stop Pi and back up the log before inspecting it offline. `/reload` alone won't fix it. Older multi-gigabyte sessions may be unsafe to resume. Start a new session instead. [Recovery and storage instructions](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/operations.md#manage-persisted-session-growth).

## How it works (in a nutshell)

These are tools Pi uses internally. You don't need to type them in chat.

1. **Delegate.** `delegate_task` starts a worker with `pi --mode rpc --no-session`. The worker gets a role, a brief and any explicitly requested skills. By default it loads only explicitly configured extensions.
2. **Wait.** `wait_for_agents` reports unseen decisions, including questions that arrived before the wait began. It doesn't repeat a question you've deferred. A timeout or cancelled wait doesn't mean the task finished.
3. **Decide.** The orchestrator uses `agent_message` with the worker ID, exact `relayId` and answer. If only you can decide, `askUser: true` opens a prompt. Dismissing it leaves the decision pending. The orchestrator can continue other work.
4. **Read the result.** `agent_end` ends a model loop. Pi may still retry or compact. After `agent_settled`, `agent_result` returns the worker's `<final_answer>` or explains what's missing. Even `all_terminal` can mean a worker stopped with an open question. The orchestrator checks these before reporting success.

A worker with an unanswered question can't be reused. For compatible work, the orchestrator normally reuses sessions below 50% context and prefers a fresh worker above 70%. Reuse is blocked at 80% or higher, or with 32,768 tokens or fewer remaining. [Waits and reuse](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/operations.md#reuse-an-idle-worker).

## Run a local checkout

```bash
git clone git@github.com:KristjanPikhof/Pi-Agents-Team.git
cd Pi-Agents-Team
npm ci
pi -e ./extensions/index.ts
```

Pi loads the TypeScript source through `jiti`. This checks the source path only; it does not validate the compiled or published package entrypoint. The npm package uses `dist/extensions/index.js` and includes TypeScript declarations, prompts and profiles.

[Install both test fixtures](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/CONTRIBUTING.md#local-setup) before checking the packaged extension:

```bash
npm run build
npx tsx --test tests/package-manifest.test.ts tests/package-publish.test.ts
```

The package tests install offline and check all seven commands with Pi `1.1.0` and `1.10.0`. [Live smoke checks](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/operations.md#authorized-live-smoke-checks) use a paid provider and require explicit approval and a spending limit. `npm run check` uses an offline stand-in.

## Documentation

| Guide | What it covers |
|---|---|
| [Operations](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/operations.md) | Dashboard keys, examples and troubleshooting |
| [Profiles](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/profiles.md) | Roles, permissions, prompts and project settings |
| [Prompting](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/prompting.md) | How agents ask questions and report results |
| [Architecture](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/architecture.md) | Runtime, worker lifecycle and saved state |
| [Pi compatibility](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/pi-compatibility.md) | Supported versions, test results and recovery |
| [Contributing](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/CONTRIBUTING.md) | Local setup, tests and packaging |
| [Contributor rules](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/CLAUDE.md) | Checks to preserve when changing worker behavior |

## License

[MIT](LICENSE). Copyright © 2026 Kristjan Pikhof.

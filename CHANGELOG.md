# Pi Agents Team changelog

## 2026.12.17

### Starting a task

Open `/team`, press `n` and describe the job. Press Enter to preview the suggested agent and the files it can edit.

- **Quick** runs one agent. This is the default.
- **Verified** adds an independent reviewer for edits. You approve each local check separately. If the reviewer finds a problem, the team can make one round of fixes and check again.
- If two agents need to edit the same files, you can narrow the file list, wait or explicitly approve the overlap.

### Answering agent questions

- **Awaiting orchestrator** means the orchestrator handles the decision, including for tasks you start from `/team`. **Awaiting you** means it needs your permission or a choice only you can make.
- Reply in chat through the orchestrator, or use `/team reply` to answer an agent directly. In `/team`, press Enter on a pending question to reply, `d` to inspect it or Esc to leave it open.

### Dashboard and plans

- `/team` lists questions and errors first. Select a task to see what the agent did most recently.
- Press `p` to remove idle and stopped agents. If you could lose pending questions, reviews or required checks, press `P` to confirm or Esc to cancel.
- Press `l` (lowercase L) to plan tasks that depend on each other or start from a template. You can also configure which model handles each type of task.
- Git isolation keeps edits in a separate worktree. It works for single tasks and plans. You decide what to merge. Verify your changes before removing the worktree with `/team worktrees`.

### Costs

- In interactive team mode, unanswered questions can wake the idle orchestrator up to three times between user prompts. These turns can incur charges. Use `/team-enable off` to disable automatic wake-ups without stopping existing agents.
- The team total updates when agents finish and before you remove them. Idle agents can still incur cache warming charges.
- Budget alerts warn you but don't stop spending.
- Optional reporting sends some agent costs to Pi. Adding the team total to Pi's total would count those charges twice.

### Fixes

- The orchestrator now sees questions raised before it started waiting. Agents with unanswered questions can't be reused for another task.
- Worker scope paths starting with `~/` now resolve from your home directory. A bare `~` means your entire home directory. Use `./~` for a folder literally named `~`. Existing permission checks still apply.
- Reused agents keep answers separate for each task. If an agent replaces a pending question, the orchestrator now sees the new one right away.
- Broadcasts distinguish **Failed** from **Uncertain**. If delivery is uncertain, check the agent before resending.
- The dashboard can reuse rows that Pi has already drawn. It labels saved summaries separately from live results.

### Upgrading Pi

We test against Pi 1.10.0. The minimum version for both the host and agents is still 1.1.0.

- Check `pi --version` and any custom `rpc.command`. Restart Pi and open `/team`. Saved summaries return, but agents don't restart automatically.
- On Windows, the extension now uses a patched `cross-spawn` to check versions and start agents. Update Pi itself to get the same fix for the host.

Offline tests ran on POSIX. Native Windows remains unverified. [Live smoke tests](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/operations.md#authorized-live-smoke-checks) are separate and can cost money.

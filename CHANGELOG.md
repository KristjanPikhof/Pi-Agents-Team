# Pi Agents Team changelog

## Unreleased

### Starting a task

Open `/team`, press `n` and describe the job. Press Enter to preview the suggested agent and the files it can edit.

- **Quick** runs one agent. This is the default.
- **Verified** adds an independent reviewer for edits. You approve each local check separately. The reviewer can request one round of fixes and a fresh review.
- If two agents need to edit the same files, you can narrow the file list, wait or explicitly approve the overlap.

### Dashboard and plans

- `/team` lists questions and errors first. Select a task to see what the agent did most recently.
- Press `p` to remove idle and stopped agents. If you could lose pending questions, reviews or required checks, press `P` to confirm or Esc to cancel.
- Press `l` (lowercase L) to plan tasks that depend on each other. You can reuse templates and set rules for which model handles each type of task.
- Run a task or plan in a separate Git worktree to keep edits out of your checkout. Nothing merges automatically. Merge and verify the changes yourself before removing the worktree with `/team worktrees`.

### Costs

- The team total updates when agents finish and before you remove them. Idle agents can still incur cache warming charges.
- Budget alerts warn you but don't stop spending.
- If you turn on cost reporting to Pi, its total includes some agent charges. Don't add the team total to it or you'll count those charges twice.

### Fixes

- Reusing an agent no longer mixes answers from different tasks. A changed question now wakes the waiting orchestrator.
- Broadcasts distinguish **Failed** from **Uncertain**. If delivery is uncertain, check the agent before resending.
- The dashboard now handles cached rows correctly and distinguishes saved summaries from live results.

### Upgrading Pi

Pi 1.10.0 is the development target. The host and all agents still support Pi 1.1.0 or later.

- Check `pi --version` and any custom `rpc.command`. Restart Pi and open `/team`. Saved summaries return, but you'll need to restart any agents you still need.
- Windows version checks and launches now use a patched `cross-spawn`. Update Pi itself to get the host dependency fixes too.

Offline tests ran on POSIX. Native Windows remains unverified. [Live smoke tests](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/operations.md#authorized-live-smoke-checks) are separate and can cost money.

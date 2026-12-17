# Pi Agents Team changelog

## Unreleased

- Target Pi 1.10.0 while keeping Pi 1.1.0 as the host and worker minimum. The dashboard now respects Pi’s cached render rows.
- Require patched `cross-spawn` for Windows worker probes and launches. Upgrade Pi itself to update the host’s dependencies too.
- Keep reused answers separate, wake on replacement decisions and distinguish uncertain broadcasts from failed deliveries. Restore compact summaries without presenting them as live results.
- Refresh worker totals after settlement and before cleanup. Idle cache warming can cost money. Optional native reporting is partial; never add worker totals to Pi’s combined total. Budget alerts do not cap spending.
- Compose scoped tasks with `/team` → `n`. Overlapping writers must narrow, defer or receive explicit approval. Opt into revision-bound review, separately approved local checks and at most one repair and recheck.
- Preview dependency plans and optional templates with `/team` → `l`. Model rules and isolated Git worktrees are opt-in. Integrate and verify manually before explicit cleanup via `/team worktrees`.
- Separate offline POSIX validation from billable smoke checks. Native Windows remains unverified. See the [operator guide](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/docs/operations.md).
- After updating, check `pi --version` and any custom `rpc.command`, restart Pi, and open `/team`. Restored workers are not reattached; relaunch them if needed.

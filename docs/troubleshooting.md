# Troubleshooting

Quick lookup for common issues. For full operational workflows, see [Operations](./operations.md) and [Pi compatibility](./pi-compatibility.md).

## Quick diagnosis

| Symptom | Likely cause | Fix |
|---|---|---|
| `/team` command not found | Extension not installed, disabled locally, or Pi not restarted | Run `pi list`, check `pi config -l`, restart Pi. See [Setup](./setup.md#install). |
| Worker rejected before launch | Worker Pi CLI is `<1.1.0`, missing, or unparseable `--version` | Run `pi --version` (or configured `rpc.command --version`) and upgrade to `>=1.1.0`. |
| Edits to `agents-team.json` don't apply | Config is read once on session start | Run `/reload` or start a new session after editing config or prompt files. |
| Project `.pi/agent/agents-team.json` is ignored | Project is not trusted yet | Trust the project in Pi, then run `/reload`. |
| Delegation disabled on startup | Active `agents-team.json` has a hard validation error | Fix the JSON, missing/escaped prompt path, invalid `extensionMode`, or blocked self-extension, then `/reload`. |
| Workers show `exited` after `/reload` or `/resume` | Reload/resume disconnects live RPC worker processes | Expected. Read saved summaries/usage and relaunch fresh workers if needed. |
| Write-capable worker rejected | Missing explicit writable `pathScope` (e.g. `fixer`) | Provide narrow editable paths or use a read-only role (`explorer`, `reviewer`, `oracle`). |
| `/team-enable on` fails with "enable first" | `enabled: false` in `agents-team.json` | Set `"enabled": true` in `agents-team.json` and run `/reload`. |
| `/team-steer` didn't resolve a question | Ordinary steer/message does not answer live decisions | Use chat, `/team reply`, or `Enter` in `/team` (or `agent_message` with exact `relayId`). |
| `agent_result` has no `<final_answer>` | Worker hasn't settled (`ready: false`) or omitted the block | Wait for settlement; if settled without a block, ask a live worker to wrap its answer in `<final_answer>…</final_answer>` or delegate fresh. |
| Thinking level clamped toast | Selected model doesn't support requested `thinkingLevel` | Pick a supported level or compatible model; `xhigh`/`max` are model-dependent. |
| Custom provider model unavailable | Worker didn't load the provider registration extension | Add the provider extension to the role's `access.extensions` with `extensionMode: "worker-minimal"`. |
| Compact persistence warning or disabled | Active branch hit 10,000 compact records / 64 MiB, or append failed | Start a new Pi session; if disabled, stop Pi and back up the JSONL first. See [Session persistence](#session-persistence-and-reload). |
| Windows worktree / load / shutdown failures | Known native Windows compatibility gaps | See [2026.12.17 Windows results](./pi-compatibility.md#offline-interoperability-checks) and `spawn pi ENOENT` below. |

## Config and launch errors

- **Project-local config wins by presence:** Once a project is trusted, an invalid `.pi/agent/agents-team.json` disables delegation rather than silently falling back to global roles.
- **Hard errors (disable delegation):** invalid JSON; missing or non-file prompt path; prompt path escaping the project root; `pathScope` escaping the project root when `workerAccess.allowPathsOutsideProject` is `false`; `access.extensionMode: "inherit"`; combining `extensionMode: "disable"` with `access.extensions`; loading `pi-agents-team` inside `access.extensions`.
- **Soft warnings (keep working):**
  - Mismatched `schemaVersion` falls back to built-in roles; run `/team-init <local|global> --force` (backs up the previous file first). See [Version bumps](./profiles.md#version-bumps).
  - Stale or missing `scaffoldVersion` shows a freshness nudge only; active roles keep loading.
  - Invalid `roles.<name>.thinkingLevel` drops only that field and keeps the role. Valid values: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` (omit the field to inherit Pi's current level).
- **Custom provider models:** Put the provider extension in `access.extensions` under `access.extensionMode: "worker-minimal"` so it runs before Pi resolves the worker model. Do not switch to `inherit` or list `pi-agents-team`.
- **Worker API-key errors:** Workers inherit your Pi auth setup. Fix the provider credentials in Pi, then relaunch.
- **Windows `spawn pi ENOENT`:** Confirm `pi --version` works in the shell/host that launches Pi, then restart the host app and reload Pi.

## Session persistence and `/reload`

- **Before `/reload`, save any results you need and finish pending decisions.** Reload disconnects live RPC workers. Restored live workers become `exited`: you keep compact summaries and authoritative usage, but cannot resume those processes, answer old questions, or recover full `<final_answer>` text from saved state. Use `/team-copy <id>` before reloading if you need full live output.
- **Append-only session growth:** Pi's JSONL session log is append-only; pruning workers from `/team` does not shrink the file. Pi warns when the active branch reaches **10,000** compact records or **64 MiB** of compact payload data. Start a new Pi session to reset growth.
- **If compact persistence is disabled:** Stop Pi and back up the JSONL file before inspecting it offline. `/reload` alone will not re-enable persistence, and older multi-gigabyte legacy sessions may be unsafe to resume. See [Manage persisted session growth](./operations.md#manage-persisted-session-growth) for full recovery rules.

## Runtime, steering, and results

- **Refresh warning after replying to a question:** Check **Activity** in `/team` before doing anything else. Do not resend an accepted answer.
- **Duplicate or stale "Worker complete" toast:** Refresh `/team` (`r`) and inspect `agent_status`. A later wake or reuse can start a new turn.
- **Steering seems queued with no immediate effect:** Check the delivery receipt (`Queued follow-up` waits for the current turn; `Prompted` starts a new turn on idle/waiting workers). Inspect uncertain broadcast deliveries per worker before retrying.

See [Operations troubleshooting](./operations.md#troubleshooting) for the complete reference notes on each edge case.

## Reporting issues

File bugs at [github.com/KristjanPikhof/pi-agents-team/issues](https://github.com/KristjanPikhof/pi-agents-team/issues) with:
- Session reason (`startup` / `reload` / `resume` / `fork` / `new`)
- Pi version (`pi --version`), Node version, and OS
- Worker profile and the last line of the relevant toast or widget text

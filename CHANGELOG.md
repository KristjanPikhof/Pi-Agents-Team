# Pi Agents Team changelog

## Unreleased

- Target Pi 1.10.0 while keeping Pi 1.1.0 as the host and worker minimum. The dashboard now respects Pi’s cached render rows.
- Require patched `cross-spawn` for Windows worker probes and launches. Upgrade Pi itself to update the host’s dependencies too.
- After updating, check `pi --version` and any custom `rpc.command`, restart Pi, and open `/team`. Restored workers are not reattached; relaunch them if needed.

# Setup

For a first run, [try your first task](../README.md#try-your-first-task). This guide covers install options, `settings.json` setup, Pi upgrades, and running from a local checkout. See [Pi compatibility](./pi-compatibility.md) for tested versions and platform notes.

## Requirements

- **OS:** macOS or Linux. Native Windows currently has [known test failures](./pi-compatibility.md#offline-interoperability-checks) (Git worktrees, package loading, and worker shutdown).
- **Node.js:** `>=22.19.0`
- **Pi:** `>=1.1.0` (tested with `1.11.0`)
- **Git:** required for Verified review and Git worktree isolation

Run `pi --version` and `node --version` to verify your environment.

## Install

Install globally, then start a new Pi session:

```bash
pi install npm:pi-agents-team
```

No configuration file is required.

| Task | Command |
|---|---|
| Global install | `pi install npm:pi-agents-team` |
| Project-local install | `pi install -l npm:pi-agents-team` |
| Manage local package activation | `pi config -l` |
| One-off run without saving settings | `pi -e npm:pi-agents-team` |
| Check installation | `pi list` |
| Update extensions (Pi 1.10+) | `pi update --extensions` |
| Remove global install | `pi uninstall npm:pi-agents-team` |

Add `-l` to `pi uninstall` to remove a project-local install. The project's `.pi/agent/agents-team.json` controls roles and team settings, not package installation.

## Configure with `settings.json`

Instead of `pi install`, you can list the package directly in Pi's settings.

Global settings (`~/.pi/agent/settings.json`):

```json
{
	"packages": ["npm:pi-agents-team"]
}
```

Project settings (`.pi/settings.json`):

```json
{
	"packages": ["npm:pi-agents-team"]
}
```

## Create a role config (optional)

Built-in roles work out of the box. To customize roles, models, budgets, or path rules, run:

```text
/team-init local
```

Edit `.pi/agent/agents-team.json`, trust the project, and run `/reload`. A trusted project's nearest config replaces `~/.pi/agent/agents-team.json` in full. See [Roles and config](./profiles.md) for all options.

## Upgrade to Pi 1.11.0

- Upgrade both the Pi host and any custom worker `rpc.command` to Pi `>=1.1.0`, then restart Pi.
- On Pi 1.10+, run `pi update --extensions`, check `pi list`, restart Pi, and open `/team`.
- Worker tool lists require exact names (no wildcards or `+name`/`-name` selectors); unlisted MCP tools stay excluded.
- `worker-minimal` disables Pi's built-in extensions too; list required built-ins such as `builtin:llama.cpp` explicitly in `access.extensions`.
- Azure users must rename `azure-openai-responses` to `azure` in Pi auth, model/settings files, and role model IDs.

See [Pi compatibility](./pi-compatibility.md#install-and-recover) for rollback and recovery steps.

## Run a local checkout

Direct Git installs don't build the required `dist/` files. Clone the repository to develop from source:

```bash
git clone git@github.com:KristjanPikhof/Pi-Agents-Team.git
cd Pi-Agents-Team
npm ci
pi -e ./extensions/index.ts
```

Pi loads the TypeScript source through `jiti`. This checks the source path only; it does not validate the compiled or published package entrypoint. The npm package uses `dist/extensions/index.js` and includes TypeScript declarations, prompts, profiles, and docs.

To validate the compiled and published package paths, [install both test fixtures](https://github.com/KristjanPikhof/Pi-Agents-Team/blob/main/CONTRIBUTING.md#local-setup) and run:

```bash
npm run build
npx tsx --test tests/package-manifest.test.ts tests/package-publish.test.ts
```

The package tests install offline and verify all seven commands with Pi `1.1.0` and `1.11.0`. `npm run check` runs typecheck and all unit/integration tests with an offline stand-in. [Live smoke checks](./operations.md#authorized-live-smoke-checks) use a paid provider and require explicit approval and a spend limit.

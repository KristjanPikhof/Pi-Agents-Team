# Pi-Agents-Team

**Pi-Agents-Team** turns one [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) session into a multi-agent team. Your main session (the **orchestrator**) delegates work to background agents, handles routine questions, and brings you the results without making you read everyone's homework.

## Try your first task

You need macOS or Linux (Windows has [known gaps](./docs/pi-compatibility.md#offline-interoperability-checks)), Node.js `>=22.19.0`, Git, and Pi `>=1.1.0` (tested with `1.11.0`). Install the package and start a new Pi session:

```bash
pi install npm:pi-agents-team
pi
```

No configuration file is required. In chat, try a read-only task:

```text
Find where login is handled and explain how the tests cover it. Don't edit any files.
```


Ask **Pi-Agents-Team** what 2 + 2 is and it'll tell you. Ask it to build a calculator and suddenly you've got two librarians researching Windows XP.

For bigger tasks, Pi-Agents-Team delegates work to background agents. Open `/team` to watch them work, inspect their activity, or press **n** to micromanage them yourself by choosing an agent and which files it can edit.

If `/team` doesn't load or an agent calls in sick, check [troubleshooting](./docs/troubleshooting.md).

<p align="center">
  <img height="900" alt="Pi-Agents-Team /team dashboard" src="https://github.com/user-attachments/assets/a4c2d68a-e075-4be2-a381-cb1e26a7f6db" />
</p>

**P.S.** In case you were wondering whether we really needed three AI agents to build a Windows XP calculator… probably not. But here's [Rusty Calculator](https://github.com/KristjanPikhof/Rusty-Calculator).

## Working with the team

- **Questions:** Pi answers routine worker questions (**Awaiting orchestrator**). Only **Awaiting you** needs your input — reply in chat, run `/team reply`, or select the worker in `/team` and press **Enter**.
- **Scopes and safety:** Write paths are launch checks and instructions, not a filesystem sandbox. Use **Verified** mode for an independent diff review, or **Git isolation** for a separate checkout. Save results before `/reload`, which disconnects live workers. Automatic wake-ups for worker questions can incur model charges; run `/team-enable off` to pause them without stopping existing workers.

| Command | What it does |
|---|---|
| `/team [worker-id\|reply\|worktrees]` | Open the dashboard, inspect one worker, answer a question, or manage isolated checkouts. |
| `/team-steer <id\|all> [--running-only] [--queue] <message>` | Guide a running worker now, queue for its next turn, or wake an idle worker. |
| `/team-stop <id\|all>` | Cancel running workers or close idle sessions. |
| `/team-copy <id>` | Copy task, summary, final answer, retained text, Activity, and Raw diagnostics. |
| `/team-result <id> [--retry]` | Show the result and review receipt (`--retry` when a replacement reviewer is offered). |
| `/team-enable on\|off [--local\|--global]` | Switch between team and solo mode (session-only without a flag). |
| `/team-init [global\|local] [--force]` | Create a starter `agents-team.json` with the built-in roles. |

## What to read next

| I want to… | Guide |
|---|---|
| Install per project, use `settings.json`, upgrade Pi, or run from source | [Setup](./docs/setup.md) |
| Run scoped edits, Verified reviews, Git worktrees, or dependency plans | [Operations](./docs/operations.md#complete-a-scoped-task) |
| Learn `/team` views, shortcuts, steering, reuse rules, and costs | [Dashboard keys](./docs/operations.md#dashboard-keys) · [Usage and cost](./docs/operations.md#see-aggregate-token-usage-and-cost) |
| Customize roles, tools, models, budgets, or workflow templates | [Roles and config](./docs/profiles.md) |
| Fix config errors, `/reload` disconnects, session growth, or probe failures | [Troubleshooting](./docs/troubleshooting.md) |
| Browse all guides (including architecture, prompts, and compatibility) | [Docs index](./docs/README.md) · [Changelog](./CHANGELOG.md) |

## License

MIT. See [LICENSE](./LICENSE).

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openTeamDashboardOverlay } from "../ui/overlay.js";
import { buildTeamDashboardText } from "../ui/dashboard.js";
import { sanitizeTerminalText } from "../ui/theme.js";
import { formatCommandWarning } from "../ui/display-grammar.js";
import type { DelegateTaskRequest, TeamManager } from "../control-plane/team-manager.js";
import { formatUnknownWorker, suggestTargets } from "../util/suggest.js";

export interface CommandRegistrationContext {
	teamManager: TeamManager;
	launchDefaults?(ctx: ExtensionContext): Pick<DelegateTaskRequest, "projectTrusted" | "projectTrustRoot" | "orchestratorModel" | "orchestratorThinkingLevel">;
	emitText: (ctx: ExtensionContext, text: string) => void;
}

export function registerTeamCommand(pi: ExtensionAPI, dependencies: CommandRegistrationContext): void {
	pi.registerCommand("team", {
		description: "Open the Pi Agents Team dashboard: /team, /team <worker-id> or /team worktrees",
		getArgumentCompletions: (prefix) => {
			if (/\s/.test(prefix)) return [];
			return dependencies.teamManager
				.listWorkers()
				.filter((worker) => worker.workerId.startsWith(prefix))
				.map((worker) => ({
					value: worker.workerId,
					label: worker.workerId,
					description: `${worker.profileName} · ${worker.status}${worker.currentTask?.title ? ` · ${worker.currentTask.title}` : ""}`,
				}));
		},
		handler: async (args, ctx) => {
			const input = args.trim();
			const manager = dependencies.teamManager;
			const launchDefaults = () => {
				if (manager !== dependencies.teamManager) throw new Error("Session changed. Reopen /team.");
				return dependencies.launchDefaults?.(ctx) ?? {};
			};
			const emitDashboardText = async () => {
				await dependencies.teamManager.pingWorkers({ mode: "active" }).catch(() => {});
				dependencies.emitText(ctx, buildTeamDashboardText(dependencies.teamManager.snapshot(), {
					displayCost: dependencies.teamManager.displayCost,
				}));
			};
			if (!input) {
				if (ctx.mode === "tui") await openTeamDashboardOverlay(ctx, manager, { launchDefaults });
				else await emitDashboardText();
				return;
			}
			if (input === "worktrees") {
				const trees = manager.listWorktrees();
				const recovery = "Rediscover with git worktree list --porcelain. Inspect changes, save detached commits on a branch, then integrate and verify manually.";
				if (!ctx.hasUI || ctx.mode !== "tui") { dependencies.emitText(ctx, recovery); return; }
				if (!trees.length) { ctx.ui.notify(`No live ownership. ${recovery}`, "info"); return; }
				const choices = trees.map(({ cwd, base }, i) => `${i + 1}. ${sanitizeTerminalText(cwd)} · base ${base}`);
				const choice = await ctx.ui.select(`Owned worktrees · inspect cleanup (Esc preserves all). ${recovery}`, choices);
				const tree = choice && trees[choices.indexOf(choice)];
				if (!tree) return;
				if (!await ctx.ui.confirm("Remove this clean, integrated worktree?", `${choice}\nSource: ${sanitizeTerminalText(tree.source)}\n${recovery}`)) return;
				try {
					manager.removeWorktree(tree.cwd, { cwd: ctx.cwd, ...launchDefaults() }, true);
					ctx.ui.notify("Worktree removed.", "info");
				} catch (error) {
					ctx.ui.notify(sanitizeTerminalText(String(error)), "warning");
				}
				return;
			}
			const workerId = dependencies.teamManager.resolveWorkerId(input);
			if (!workerId) {
				const candidates = dependencies.teamManager.listWorkers().map((worker) => worker.workerId);
				const warning = formatCommandWarning(formatUnknownWorker(input, suggestTargets(input, candidates)));
				if (ctx.mode === "tui") ctx.ui.notify(warning, "warning");
				else dependencies.emitText(ctx, warning);
				return;
			}
			if (ctx.mode === "tui") await openTeamDashboardOverlay(ctx, manager, { initialWorkerId: workerId, launchDefaults });
			else await emitDashboardText();
		},
	});
}

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openTeamDashboardOverlay } from "../ui/overlay.js";
import { pendingDecisions } from "../control-plane/decision-inbox.js";
import { promptForDecision } from "../ui/decision-prompt.js";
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
		description: "Open the team dashboard: /team, /team <worker-id>, /team reply or /team worktrees",
		getArgumentCompletions: (prefix) => {
			if (/\s/.test(prefix)) return [];
			const workers = dependencies.teamManager.listWorkers();
			const items = workers
				.filter((worker) => worker.workerId.startsWith(prefix))
				.map((worker) => ({
					value: worker.workerId,
					label: worker.workerId,
					description: `${worker.profileName} · ${worker.status}${worker.currentTask?.title ? ` · ${worker.currentTask.title}` : ""}`,
				}));
			if ("reply".startsWith(prefix) && pendingDecisions(workers).length) {
				items.unshift({ value: "reply", label: "reply", description: "Answer a pending decision directly" });
			}
			return items;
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
			if (input === "reply") {
				const questions = pendingDecisions(manager.listWorkers());
				if (!questions.length) return dependencies.emitText(ctx, "No live decisions pending.");
				if (!ctx.hasUI) return dependencies.emitText(ctx, "Reply in chat or open /team in interactive mode.");
				const labels = questions.map((q, i) => `${i + 1}. ${q.workerId}: ${sanitizeTerminalText(q.question)}`);
				const target = questions.length === 1 ? questions[0] : questions[labels.indexOf(await ctx.ui.select("Reply to which question?", labels) ?? "")];
				if (!target) return;
				const answer = await promptForDecision(ctx, target, "");
				if (!answer) return;
				if (manager !== dependencies.teamManager) throw new Error("Session changed. No reply sent.");
				const result = await manager.messageWorker(target.workerId, answer, "auto", target.relayId, undefined, undefined, "user");
				ctx.ui.notify(result.refreshWarning ?? `Reply sent to ${target.workerId}.`, result.refreshWarning ? "warning" : "info");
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

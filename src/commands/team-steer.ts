import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { RpcOutcomeUnknownError } from "../runtime/rpc-client.js";
import { sanitizeTerminalText } from "../ui/theme.js";
import type { AgentMessageResult, BroadcastReceipt } from "../control-plane/team-manager.js";
import { formatCommandWarning } from "../ui/display-grammar.js";
import { formatUnknownWorker, suggestTargets } from "../util/suggest.js";
import type { CommandRegistrationContext } from "./team.js";

const USAGE = "Usage: /team-steer <worker-id|all> [--running-only] [--queue] <message>";

interface ParsedArgs {
	runningOnly?: boolean;
	target?: string;
	message?: string;
	queue: boolean;
	error?: string;
}

function parseSteerArgs(raw: string): ParsedArgs {
	if (!raw.trim()) {
		return { queue: false, error: USAGE };
	}
	// Walk the raw string consuming whitespace + leading "--queue"/target tokens;
	// the remainder is the message body verbatim (preserves embedded whitespace).
	let pos = 0;
	let target: string | undefined;
	let queue = false;
	let runningOnly = false;
	const skipSpaces = () => {
		while (pos < raw.length && /\s/.test(raw[pos]!)) pos += 1;
	};
	while (pos < raw.length) {
		skipSpaces();
		if (pos >= raw.length) break;
		const start = pos;
		while (pos < raw.length && !/\s/.test(raw[pos]!)) pos += 1;
		const token = raw.slice(start, pos);
		if (token === "--running-only") {
			runningOnly = true;
			continue;
		}
		if (token === "--queue") {
			queue = true;
			continue;
		}
		if (!target) {
			target = token;
			continue;
		}
		// First non-flag, non-target token marks the start of the message body.
		pos = start;
		break;
	}
	if (!target) return { queue, error: USAGE };
	if (runningOnly && target.toLowerCase() !== "all") return { queue, error: "--running-only requires the all target." };
	const message = raw.slice(pos).trim();
	if (!message) {
		return { target, queue, error: USAGE };
	}
	return { target, message, queue, ...(runningOnly ? { runningOnly } : {}) };
}

function describeDelivery(result: AgentMessageResult): string {
	if (result.refreshWarning) return `Uncertain ${result.worker.workerId}: ${result.refreshWarning}`;
	const verb =
		result.delivery === "steer"
			? "Steered"
			: result.delivery === "prompt"
				? "Prompted"
				: "Queued follow-up for";
	return `${verb} ${result.worker.workerId} (${result.worker.profileName}:${result.worker.status})`;
}

function formatBroadcast(results: BroadcastReceipt[], queue: boolean): string {
	if (!results.length) return "Broadcast: no tracked workers.";
	const lines = results.map(result => {
		const id = result.worker.workerId;
		if (!("reason" in result)) return `- ${result.outcome === "delivered" ? "Delivered: " : ""}${describeDelivery(result)}`;
		const reason = truncateToWidth(sanitizeTerminalText(result.reason).replace(/\s+/g, " "), 240);
		if (result.outcome === "skipped") return `- Skipped ${id}: ${reason}`;
		if (result.outcome === "uncertain") return `- Uncertain ${id}: ${reason}. Check before retrying; do not rebroadcast.`;
		return `- Failed ${id}: ${reason}. Check status before retrying /team-steer ${id}${queue ? " --queue" : ""} <message>.`;
	});
	return ["Broadcast receipts:", ...lines].join("\n");
}

export function registerTeamSteerCommand(pi: ExtensionAPI, dependencies: CommandRegistrationContext): void {
	pi.registerCommand("team-steer", {
		description: `${USAGE}. Use all --running-only to avoid waking idle workers. --queue queues for running workers but otherwise still wakes idle/waiting workers.`,
		getArgumentCompletions: (prefix) => {
			if (/\s/.test(prefix)) return [];
			const completions = [] as { value: string; label: string; description: string }[];
			if ("all".startsWith(prefix)) {
				completions.push({
					value: "all",
					label: "all",
					description: "broadcast to every deliverable worker",
				});
			}
			if ("--running-only".startsWith(prefix)) {
				completions.push({ value: "--running-only", label: "--running-only", description: "with all, skip non-running workers" });
			}
			if ("--queue".startsWith(prefix)) {
				completions.push({
					value: "--queue",
					label: "--queue",
					description: "force follow_up delivery for streaming workers",
				});
			}
			for (const worker of dependencies.teamManager.listWorkers()) {
				if (!worker.workerId.startsWith(prefix)) continue;
				completions.push({
					value: worker.workerId,
					label: worker.workerId,
					description: `${worker.profileName} · ${worker.status}${worker.currentTask?.title ? ` · ${worker.currentTask.title}` : ""}`,
				});
			}
			return completions;
		},
		handler: async (args, ctx) => {
			const parsed = parseSteerArgs(args);
			if (parsed.error || !parsed.target || !parsed.message) {
				ctx.ui.notify(formatCommandWarning(parsed.error ?? USAGE), "warning");
				return;
			}
			const delivery = parsed.queue ? "follow_up" : "auto";

			if (parsed.target.toLowerCase() === "all") {
				const results = await dependencies.teamManager.messageAllWorkers(parsed.message, delivery, parsed.runningOnly);
				dependencies.emitText(ctx, formatBroadcast(results, parsed.queue));
				return;
			}

			const workerId = dependencies.teamManager.resolveWorkerId(parsed.target);
			if (!workerId) {
				const candidates = ["all", ...dependencies.teamManager.listWorkers().map((worker) => worker.workerId)];
				ctx.ui.notify(formatCommandWarning(formatUnknownWorker(parsed.target, suggestTargets(parsed.target, candidates))), "warning");
				return;
			}
			try {
				const result = await dependencies.teamManager.messageWorker(workerId, parsed.message, delivery);
				dependencies.emitText(ctx, describeDelivery(result));
			} catch (error) {
				const outcome = error instanceof RpcOutcomeUnknownError ? "Uncertain" : "Failed";
				ctx.ui.notify(formatCommandWarning(`${outcome} ${workerId}: ${sanitizeTerminalText(error instanceof Error ? error.message : String(error))}`), "warning");
			}
		},
	});
}

export const _testing = { parseSteerArgs };

import type { WorkerActivityEvent } from "../runtime/worker-manager.js";
import type { WorkerStatus } from "../types.js";
import { sanitizeTerminalText } from "./theme.js";

type RecentTool = {
	name: string;
	description: string;
	status: WorkerActivityEvent["status"];
	durationMs?: number;
};

function describe(name: string, status: RecentTool["status"]): string {
	if (status === "info") return "Tool activity";
	const running = status === "started";
	const failed = status === "error";
	switch (name) {
		case "read": return failed ? "Could not read a file" : running ? "Reading a file" : "Read a file";
		case "grep": return failed ? "Could not search file contents" : running ? "Searching file contents" : "Searched file contents";
		case "find": return failed ? "Could not search for files" : running ? "Looking for files" : "Looked for files";
		case "ls": return failed ? "Could not list files" : running ? "Listing files" : "Listed files";
		case "edit": return failed ? "Could not edit a file" : running ? "Editing a file" : "Edited a file";
		case "write": return failed ? "Could not write a file" : running ? "Writing a file" : "Wrote a file";
		case "bash":
		case "shell": return failed ? "Command failed" : running ? "Running a command" : "Ran a command";
		default: return failed ? "Tool reported an error" : running ? "Using a tool" : "Used a tool";
	}
}

function duration(event: WorkerActivityEvent): number | undefined {
	if (event.status !== "completed" && event.status !== "error") return undefined;
	const { durationMs, ts, updatedAt } = event;
	if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 0) return durationMs;
	// A finish without a retained start has identical timestamps.
	const elapsed = updatedAt - ts;
	return ts >= 0 && Number.isFinite(elapsed) && elapsed > 0 ? elapsed : undefined;
}

export function recentTools(events: readonly WorkerActivityEvent[], workerStatus: WorkerStatus): RecentTool[] {
	// Finishes update existing rows in place. Prefer later rows on timestamp ties.
	return events
		.filter(event => event.actionKind === "tool" || event.actionKind === "command")
		.reverse()
		.sort((a, b) => b.updatedAt - a.updatedAt)
		.slice(0, 3)
		.map(event => {
			const name = sanitizeTerminalText(event.toolName ?? "")
				.replace(/\p{Cf}/gu, "").replace(/\s+/gu, " ").trim() || "tool";
			const status = event.status === "started" && workerStatus !== "running" ? "info" : event.status;
			const durationMs = duration(event);
			return { name, description: describe(name, status), status, ...(durationMs === undefined ? {} : { durationMs }) };
		});
}

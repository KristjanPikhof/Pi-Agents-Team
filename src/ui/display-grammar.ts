import { truncateToWidth } from "@earendil-works/pi-tui";
import { compareWorkerIds, type PersistedTeamState, type RelayQuestion, type WorkerRuntimeState, type WorkerStatus } from "../types.js";
import { sanitizeTerminalText, stripAnsi, type ThemedPalette } from "./theme.js";

export type WorkerAttentionPriority = "needs_reply" | "needs_recovery" | "in_progress" | "completed_or_idle";

export interface WorkerAttentionDisplay {
	key: WorkerAttentionPriority;
	rank: number;
	label: string;
	primaryAction: string;
}

export interface WorkerStatusDisplay {
	status: WorkerStatus;
	label: string;
	glyph: string;
	primaryAction: string;
}

const STATUS_DISPLAY: Record<WorkerStatus, Omit<WorkerStatusDisplay, "status">> = {
	created: { label: "Created", glyph: "·", primaryAction: "Wait for startup" },
	starting: { label: "Starting", glyph: "◌", primaryAction: "Wait for startup" },
	running: { label: "Running", glyph: "▶", primaryAction: "Monitor progress" },
	waiting_followup: { label: "Waiting for follow-up", glyph: "▸", primaryAction: "Send follow-up" },
	idle: { label: "Idle", glyph: "○", primaryAction: "Reuse or close" },
	completed: { label: "Completed", glyph: "✓", primaryAction: "Review result" },
	aborted: { label: "Aborted", glyph: "✗", primaryAction: "Delegate fresh" },
	error: { label: "Error", glyph: "✗", primaryAction: "Recover or delegate fresh" },
	exited: { label: "Exited", glyph: "✗", primaryAction: "Delegate fresh" },
};

const ATTENTION_DISPLAY: Record<WorkerAttentionPriority, Omit<WorkerAttentionDisplay, "key">> = {
	needs_reply: { rank: 0, label: "Decisions", primaryAction: "Awaiting orchestrator" },
	needs_recovery: { rank: 1, label: "Needs recovery", primaryAction: "Recover or delegate fresh" },
	in_progress: { rank: 2, label: "Working", primaryAction: "Monitor progress" },
	completed_or_idle: { rank: 3, label: "Done", primaryAction: "Review, reuse, or close" },
};

export const WORKER_ATTENTION_ORDER: readonly WorkerAttentionPriority[] = [
	"needs_reply",
	"needs_recovery",
	"in_progress",
	"completed_or_idle",
];

export function formatWorkerDisplayId(workerId: string): string {
	return `(${workerId})`;
}

export function formatProfileLabel(profileName: string): string {
	return profileName.trim() || "worker";
}

export function formatWorkerIdList(workerIds: readonly string[]): string {
	return workerIds.map((workerId) => workerId.trim()).filter(Boolean).sort(compareWorkerIds).join(", ");
}

export function formatWorkerIdListSuffix(workerIds: readonly string[]): string {
	const ids = formatWorkerIdList(workerIds);
	return ids ? ` (${ids})` : "";
}

export type AgentToolName = "delegate_task" | "agent_result" | "wait_for_agents" | "agent_message" | "agent_status" | "ping_agents" | "agent_cancel";

export interface AgentToolTitleArgs {
	profileName?: string;
	workerId?: string;
	workerIds?: readonly string[];
	reuseWorkerId?: string;
}

export function buildAgentToolCallTitle(toolName: AgentToolName, args: AgentToolTitleArgs = {}): string {
	switch (toolName) {
		case "delegate_task":
			return args.reuseWorkerId
				? `Reusing ${formatProfileLabel(args.profileName ?? "")} agent ${formatWorkerDisplayId(args.reuseWorkerId)}`
				: `Launching ${formatProfileLabel(args.profileName ?? "")} agent`;
		case "agent_result":
			return `Reading agent result${formatWorkerIdListSuffix(args.workerId ? [args.workerId] : [])}`;
		case "wait_for_agents":
			return `Waiting for agents${formatWorkerIdListSuffix(args.workerIds ?? [])}`;
		case "agent_message":
			return `Messaging agent${formatWorkerIdListSuffix(args.workerId ? [args.workerId] : [])}`;
		case "agent_status":
			return args.workerId ? `Checking agent status${formatWorkerIdListSuffix([args.workerId])}` : "Checking agent status";
		case "ping_agents":
			return `Pinging agents${formatWorkerIdListSuffix(args.workerIds ?? [])}`;
		case "agent_cancel":
			return `Cancelling agent${formatWorkerIdListSuffix(args.workerId ? [args.workerId] : [])}`;
	}
}

export function formatWorkerLabel(worker: Pick<WorkerRuntimeState, "workerId" | "profileName">): string {
	return `${formatProfileLabel(worker.profileName)} ${formatWorkerDisplayId(worker.workerId)}`;
}

export function formatWorkerToolLabel(worker: Pick<WorkerRuntimeState, "workerId" | "profileName">): string {
	return `${worker.workerId} (${formatProfileLabel(worker.profileName)})`;
}

export const RELAY_REPLY_HINT = "Reply in chat or /team";

export function relayOwnerLabel(relay: RelayQuestion): string {
	return relay.awaitingUser === true ? "Awaiting you" : ATTENTION_DISPLAY.needs_reply.primaryAction;
}

export function prioritizedRelays(worker: Pick<WorkerRuntimeState, "pendingRelayQuestions">): RelayQuestion[] {
	return worker.pendingRelayQuestions.slice().sort((a, b) => Number(b.awaitingUser === true) - Number(a.awaitingUser === true));
}

type StatusWorker = Pick<WorkerRuntimeState, "status" | "finalAnswer"> & Partial<Pick<WorkerRuntimeState, "pendingRelayQuestions">>;

export function formatWorkerStatusLabel(worker: StatusWorker | WorkerStatus): string {
	const status = typeof worker === "string" ? worker : worker.status;
	if (typeof worker !== "string" && status === "idle" && worker.finalAnswer && !worker.pendingRelayQuestions?.length) return "Done (idle)";
	return STATUS_DISPLAY[status].label;
}

export function getWorkerStatusDisplay(status: WorkerStatus): WorkerStatusDisplay {
	return { status, ...STATUS_DISPLAY[status] };
}

export function getWorkerStatusGlyph(worker: StatusWorker): string {
	if (worker.status === "idle" && worker.pendingRelayQuestions?.length) return "?";
	if (worker.status === "idle" && worker.finalAnswer) return "✓";
	return STATUS_DISPLAY[worker.status].glyph;
}

export function getWorkerAttentionPriority(worker: Pick<WorkerRuntimeState, "status" | "error" | "pendingRelayQuestions">): WorkerAttentionPriority {
	if (worker.pendingRelayQuestions.length > 0) return "needs_reply";
	if (worker.error || worker.status === "error" || worker.status === "aborted" || worker.status === "exited") return "needs_recovery";
	if (worker.status === "created" || worker.status === "running" || worker.status === "starting" || worker.status === "waiting_followup") return "in_progress";
	return "completed_or_idle";
}

export function getWorkerAttentionDisplay(priority: WorkerAttentionPriority): WorkerAttentionDisplay {
	return { key: priority, ...ATTENTION_DISPLAY[priority] };
}

export function getWorkerAttentionColor(priority: WorkerAttentionPriority, palette: ThemedPalette): (text: string) => string {
	switch (priority) {
		case "needs_reply":
			return palette.warning;
		case "needs_recovery":
			return palette.danger;
		case "in_progress":
			return palette.accent;
		case "completed_or_idle":
			return palette.dim;
	}
}

export function areAllWorkersFinished(state: PersistedTeamState): boolean {
	const workers = Object.values(state.activeWorkers);
	return state.relayQueue.length === 0 && workers.length > 0 && workers.every((worker) =>
		getWorkerAttentionPriority(worker) === "completed_or_idle" && (worker.status === "completed" || Boolean(worker.finalAnswer)),
	);
}

export function getWorkerPrimaryAction(worker: Pick<WorkerRuntimeState, "status" | "error" | "finalAnswer" | "pendingRelayQuestions">): string {
	if (worker.pendingRelayQuestions.some(q => q.awaitingUser === true)) return RELAY_REPLY_HINT;
	if (worker.pendingRelayQuestions.length > 0) return ATTENTION_DISPLAY.needs_reply.primaryAction;
	if (worker.error) return ATTENTION_DISPLAY.needs_recovery.primaryAction;
	if (worker.status === "idle" && worker.finalAnswer) return "Review result";
	return STATUS_DISPLAY[worker.status].primaryAction;
}

export function buildWorkerActionHint(worker: Pick<WorkerRuntimeState, "status" | "error" | "finalAnswer" | "pendingRelayQuestions">): string {
	const attention = getWorkerAttentionDisplay(getWorkerAttentionPriority(worker));
	return `${attention.label}: ${getWorkerPrimaryAction(worker)}`;
}

export function formatWorkerStartedToast(worker: Pick<WorkerRuntimeState, "workerId" | "profileName">): string {
	return `${worker.workerId} (${formatProfileLabel(worker.profileName)}) started`;
}

export function formatWorkersStartedToast(workers: readonly Pick<WorkerRuntimeState, "workerId">[]): string {
	return `${workers.length} workers started: ${formatWorkerIdList(workers.map((worker) => worker.workerId))}`;
}

export function formatTerminalStatusAction(status: WorkerStatus): "complete" | "cancelled" | "failed" | "exited" {
	if (status === "aborted") return "cancelled";
	if (status === "error") return "failed";
	if (status === "exited") return "exited";
	return "complete";
}

export function formatWorkerTerminalToast(worker: Pick<WorkerRuntimeState, "workerId" | "profileName" | "status">): string {
	return `${worker.workerId} (${formatProfileLabel(worker.profileName)}) ${formatTerminalStatusAction(worker.status)}`;
}

export function formatWorkersTerminalToast(workers: readonly Pick<WorkerRuntimeState, "workerId" | "status">[]): string {
	const items = workers
		.slice()
		.sort((left, right) => compareWorkerIds(left.workerId, right.workerId))
		.map((worker) => `${worker.workerId} ${formatTerminalStatusAction(worker.status)}`);
	return `${workers.length} workers done: ${items.join(", ")}`;
}

export function formatRelayToast(worker: Pick<WorkerRuntimeState, "workerId" | "profileName">, question: string): string {
	const clean = (value: string) => sanitizeTerminalText(value).replace(/\s+/g, " ").trim();
	const identity = `${clean(worker.workerId)} (${formatProfileLabel(clean(worker.profileName))})`;
	const preview = stripAnsi(truncateToWidth(clean(question), 120, "…"));
	return `Awaiting you · ${identity}: ${preview} · ${RELAY_REPLY_HINT}`;
}

export function formatCommandWarning(message: string): string {
	return `Warning — ${message}`;
}

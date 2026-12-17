import { truncateToWidth, visibleWidth as measureVisibleWidth } from "@earendil-works/pi-tui";
import type { TeamManager } from "../control-plane/team-manager.js";
import { sanitizeTerminalText } from "./theme.js";
import type { DelegatedTaskInput, WaitRelay, WorkerRuntimeState, WorkerStatus } from "../types.js";
import { formatProfileLabel, formatWorkerDisplayId, formatWorkerIdList, formatWorkerLabel, formatWorkerStatusLabel, formatWorkerToolLabel } from "./display-grammar.js";
import { formatContextBudget } from "./usage-format.js";

export const TOOL_SECTION_LABELS = {
	worker: "Worker",
	profile: "Profile",
	status: "Status",
	task: "Task",
	goal: "Goal",
	cwd: "CWD",
	pathScope: "Path scope",
	lifecycle: "Lifecycle",
	wait: "Wait",
	relayQuestions: "Pending relay questions",
	summary: "Headline",
	readFiles: "Read files",
	changedFiles: "Changed files",
	risks: "Risks",
	nextAction: "Next",
	usage: "Usage",
	context: "Context",
	error: "Error",
	warning: "Warning",
	finalAnswerNote: "Result note",
	finalAnswer: "Result",
	latestAssistantText: "Latest assistant text",
} as const;

const FINAL_ANSWER_MISSING_MESSAGE = "No final answer block extracted yet.";
const FINAL_ANSWER_NOT_READY_MESSAGE = "Final result is not ready. Wait for terminal settlement with wait_for_agents, then call agent_result again.";
const ANSI_PATTERN = /(?:\x1B\][\s\S]*?(?:\x07|\x1B\\)|\x1BP[\s\S]*?\x1B\\|\x1B[\^_][\s\S]*?\x1B\\|\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]))/g;
const DEFAULT_TRUNCATE_WIDTH = 120;
const SUMMARY_ITEM_LIMIT = 5;

export const TOOL_SECTION_ORDER = [
	TOOL_SECTION_LABELS.lifecycle,
	TOOL_SECTION_LABELS.status,
	TOOL_SECTION_LABELS.relayQuestions,
	TOOL_SECTION_LABELS.summary,
	TOOL_SECTION_LABELS.readFiles,
	TOOL_SECTION_LABELS.changedFiles,
	TOOL_SECTION_LABELS.risks,
	TOOL_SECTION_LABELS.nextAction,
	TOOL_SECTION_LABELS.finalAnswerNote,
	TOOL_SECTION_LABELS.finalAnswer,
] as const;

export const WORKER_STATUS_SCAN_ORDER: readonly WorkerStatus[] = [
	"error",
	"aborted",
	"exited",
	"waiting_followup",
	"running",
	"starting",
	"created",
	"completed",
	"idle",
];

export const FINAL_ANSWER_METADATA_LABELS = {
	headline: TOOL_SECTION_LABELS.summary,
	filesRead: TOOL_SECTION_LABELS.readFiles,
	filesChanged: TOOL_SECTION_LABELS.changedFiles,
	risks: TOOL_SECTION_LABELS.risks,
	nextRecommendation: TOOL_SECTION_LABELS.nextAction,
	relayQuestions: TOOL_SECTION_LABELS.relayQuestions,
	resultNote: TOOL_SECTION_LABELS.finalAnswerNote,
	result: TOOL_SECTION_LABELS.finalAnswer,
} as const;

export interface ScanFriendlyTextOptions {
	maxWidth?: number;
	placeholder?: string;
}

export interface ScanSectionInput {
	label: string;
	value?: string | number | boolean | null;
	items?: readonly (string | number | boolean | null | undefined)[];
	maxWidth?: number;
	empty?: string;
}

export interface WaitForAgentsFormatInput {
	reason: "all_terminal" | "timeout" | "aborted" | "relay_raised" | "no_workers";
	workers: WorkerRuntimeState[];
	newRelays?: WaitRelay[];
}

type Receipt = ReturnType<TeamManager["reviewReceipt"]>;

export function formatReviewReceipt(receipt: Receipt): string[] {
	if (!receipt) return [];
	const prior = receipt.lastReviewed;
	const list = (items: string[]) => items.length ? items.map(item => JSON.stringify(item)).join(", ") : "none";
	return [
		`Verification: ${receipt.state} · ${receipt.ids.join(" → ")} · repairs ${receipt.repairs}/1`,
		`Next: ${receipt.next}`,
		`Revision (${receipt.implementation ?? "pending"}): ${receipt.revision ?? "unavailable"}`,
		...(receipt.state === "stale" ? [`Stale evidence: ${receipt.evidenceRevision}`] : []),
		`Affected files (reported): ${list(receipt.files)}`,
		`Observed checks: ${list(receipt.observed)}`,
		`Reported checks: ${list(receipt.reported)}`,
		`Reviewer ${JSON.stringify(receipt.reviewer)}: ${receipt.verdict ?? "no valid verdict"}${receipt.reason ? ` · ${JSON.stringify(receipt.reason)}` : ""}`,
		`Blockers: ${receipt.verdict || receipt.blockers.length ? list(receipt.blockers) : "unassessed"}`,
		...(prior ? [
			"Last reviewed evidence (before repair; not current)",
			`Prior revision (${prior.implementation}): ${prior.revision}`,
			`Prior files: ${list(prior.files)}`,
			`Prior observed checks: ${list(prior.observed)}`,
			`Prior reported checks: ${list(prior.reported)}`,
			`Prior verdict (${prior.reviewer}): ${prior.decision} · ${JSON.stringify(prior.reason)}`,
			`Prior blockers: ${list(prior.blockers)}`,
		] : []),
		`Cost coverage: ${receipt.cost === undefined ? "hidden" : receipt.partial && !receipt.cost ? "unavailable" : `workers only · ${receipt.partial ? "partial (shared/unavailable excluded)" : "RPC reported"} · $${receipt.cost.toFixed(4)}`}`,
	].map(line => sanitizeTerminalText(line).replace(/[\u2028-\u202e\u2066-\u2069]/g, " "));
}

export interface FormatWorkerDetailOptions {
	receipt?: Receipt;
	transcript?: string;
	compactUsage?: boolean;
	includeProfileLine?: boolean;
}

export function visibleWidth(text: string): number {
	return measureVisibleWidth(text);
}

export function truncateScanValue(value: string, options: ScanFriendlyTextOptions = {}): string {
	const maxWidth = options.maxWidth ?? DEFAULT_TRUNCATE_WIDTH;
	const placeholder = options.placeholder ?? "";
	const normalized = value.replace(/\s+/g, " ").trim() || placeholder;
	const plain = normalized.replace(ANSI_PATTERN, "");
	if (maxWidth <= 0 || measureVisibleWidth(plain) <= maxWidth) return plain;
	return truncateToWidth(plain, maxWidth, "…").replace(ANSI_PATTERN, "").trimEnd();
}

export function formatScanSection(section: ScanSectionInput): string | undefined {
	const maxWidth = section.maxWidth ?? DEFAULT_TRUNCATE_WIDTH;
	const values = section.items
		? section.items.map((item) => truncateScanValue(String(item ?? ""), { maxWidth })).filter(Boolean)
		: [truncateScanValue(String(section.value ?? ""), { maxWidth, placeholder: section.empty })].filter(Boolean);
	if (values.length === 0) return undefined;
	if (section.items) return [`${section.label}:`, ...values.map((value) => `- ${value}`)].join("\n");
	return `${section.label}: ${values[0]}`;
}

export function truncateList(items: readonly string[], max: number): string {
	if (items.length <= max) return items.join(", ");
	return `${items.slice(0, max).join(", ")}… (+${items.length - max} more)`;
}

function formatWorkerResultTitle(worker: Pick<WorkerRuntimeState, "workerId" | "profileName">): string {
	return `${formatProfileLabel(worker.profileName)} ${formatWorkerDisplayId(worker.workerId)}`;
}

function shouldShowWorkerResultStatus(worker: WorkerRuntimeState): boolean {
	return !(Boolean(worker.finalAnswer) && (worker.status === "completed" || worker.status === "idle"));
}

function appendWorkerResultHeader(lines: string[], worker: WorkerRuntimeState): void {
	lines.push(formatWorkerResultTitle(worker));
	if (worker.currentTask?.title) lines.push(`${TOOL_SECTION_LABELS.task}: ${worker.currentTask.title}`);
	if (shouldShowWorkerResultStatus(worker)) lines.push(`${TOOL_SECTION_LABELS.status}: ${worker.status} (${formatWorkerStatusLabel(worker)})`);
	if (worker.error) lines.push(`${TOOL_SECTION_LABELS.error}: ${worker.error}`);
	appendSnapshotDiagnostics(lines, worker);
}

function appendSnapshotDiagnostics(lines: string[], worker: WorkerRuntimeState): void {
	if (worker.detached) lines.push("Detached snapshot: no live worker control.");
	if (worker.refreshWarning) lines.push(`Warning: ${sanitizeTerminalText(worker.refreshWarning)}`);
}

function appendWorkerCompactHeader(lines: string[], worker: WorkerRuntimeState): void {
	lines.push(formatWorkerResultTitle(worker));
	if (worker.currentTask?.title) lines.push(`${TOOL_SECTION_LABELS.task}: ${worker.currentTask.title}`);
	lines.push(`${TOOL_SECTION_LABELS.status}: ${worker.status} (${formatWorkerStatusLabel(worker)})`);
	if (worker.error) lines.push(`${TOOL_SECTION_LABELS.error}: ${worker.error}`);
	appendSnapshotDiagnostics(lines, worker);
}

function coerceSummaryItems(items: unknown): string[] {
	return Array.isArray(items) ? items.map((item) => String(item)).filter(Boolean) : [];
}

function compactSummaryItems(items: unknown): string[] {
	const normalized = coerceSummaryItems(items);
	const visible = normalized.slice(0, SUMMARY_ITEM_LIMIT);
	if (normalized.length > SUMMARY_ITEM_LIMIT) return [...visible, `+${normalized.length - SUMMARY_ITEM_LIMIT} more`];
	return [...visible];
}

function appendWorkerSummary(lines: string[], worker: WorkerRuntimeState): void {
	const summary = worker.lastSummary;
	if (!summary) return;
	const sections = [
		formatScanSection({ label: worker.detached ? "Saved summary" : TOOL_SECTION_LABELS.summary, value: summary.headline }),
		formatScanSection({ label: TOOL_SECTION_LABELS.readFiles, items: compactSummaryItems(summary.readFiles) }),
		formatScanSection({ label: TOOL_SECTION_LABELS.changedFiles, items: compactSummaryItems(summary.changedFiles) }),
		formatScanSection({ label: TOOL_SECTION_LABELS.risks, items: compactSummaryItems(summary.risks) }),
		formatScanSection({ label: TOOL_SECTION_LABELS.nextAction, value: summary.nextRecommendation }),
	].filter((section): section is string => Boolean(section));
	if (sections.length > 0) lines.push("", ...sections);
}

function appendRelayQuestions(lines: string[], worker: WorkerRuntimeState): void {
	if (worker.pendingRelayQuestions.length === 0) return;
	lines.push("", `${TOOL_SECTION_LABELS.relayQuestions}:`);
	for (const relay of worker.pendingRelayQuestions) {
		lines.push(`- [${relay.urgency}] ${sanitizeTerminalText(relay.question)}`);
		lines.push(`  relayId: ${relay.relayId}`);
		if (relay.choices?.length) lines.push(`  choices: ${relay.choices.map(sanitizeTerminalText).join(", ")}`);
		lines.push(`  assumption: ${sanitizeTerminalText(relay.assumption)}`);
		if (relay.awaitingUser) lines.push("  Awaiting user input. Do not infer consent or repeat the dialog.");
	}
}

function appendFinalAnswer(lines: string[], worker: WorkerRuntimeState, options: { includeResultNotes?: boolean } = {}): void {
	const finalAnswer = worker.finalAnswer?.trim();
	if (!finalAnswer) {
		if (worker.detached) {
			lines.push("", `${TOOL_SECTION_LABELS.finalAnswer}:`, "Verbatim final answer unavailable: full answers are live-session-only.");
			return;
		}
		if (options.includeResultNotes) lines.push("", `${TOOL_SECTION_LABELS.finalAnswerNote}: ${FINAL_ANSWER_MISSING_MESSAGE}`);
		lines.push("", `${TOOL_SECTION_LABELS.finalAnswer}:`, FINAL_ANSWER_MISSING_MESSAGE);
		return;
	}
	if (options.includeResultNotes && visibleWidth(finalAnswer) < 20) lines.push("", `${TOOL_SECTION_LABELS.finalAnswerNote}: final answer is very short; verify it is complete.`);
	lines.push("", `${TOOL_SECTION_LABELS.finalAnswer}:`, finalAnswer);
}

export function formatWorkerListItem(worker: WorkerRuntimeState): string {
	const parts = [formatWorkerToolLabel(worker), formatWorkerStatusLabel(worker)];
	if (worker.currentTask?.title) parts.push(worker.currentTask.title);
	const contextBudget = formatContextBudget(worker.usage);
	if (contextBudget) parts.push(contextBudget);
	if (worker.detached) parts.push("Detached snapshot");
	if (worker.refreshWarning) parts.push(sanitizeTerminalText(worker.refreshWarning));
	if (worker.pendingRelayQuestions.length > 0) parts.push(`${worker.pendingRelayQuestions.length} relay${worker.pendingRelayQuestions.length === 1 ? "" : "s"}`);
	return parts.join(" · ");
}

export function formatWorkers(workers: readonly WorkerRuntimeState[]): string {
	if (workers.length === 0) return "No active or persisted workers.";
	const lines: string[] = [];
	for (const worker of workers) {
		lines.push(`- ${formatWorkerListItem(worker)}`);
		appendRelayQuestions(lines, worker);
	}
	return lines.join("\n");
}

export interface DelegateTaskFormatInput {
	worker: Pick<WorkerRuntimeState, "workerId" | "profileName" | "status" | "currentTask">;
	task?: DelegatedTaskInput;
	reuseWorkerId?: string;
	warnings?: readonly string[];
}

export function formatDelegateTaskResult(result: DelegateTaskFormatInput): string {
	const task = result.task ?? result.worker.currentTask;
	const title = task?.title ?? "delegated task";
	const taskLabel = task?.taskId ? `${title} (${task.taskId})` : title;
	const lines = [`${result.worker.workerId} · ${taskLabel}`];
	const warnings = result.warnings ?? [];
	if (warnings.length > 0) lines.push(formatScanSection({ label: TOOL_SECTION_LABELS.warning, items: warnings }) ?? "");
	return lines.filter(Boolean).join("\n");
}

export interface AgentMessageFormatInput {
	worker: Pick<WorkerRuntimeState, "workerId" | "profileName" | "status">;
	delivery: "steer" | "follow_up" | "prompt";
	previousStatus?: WorkerStatus;
	refreshWarning?: string;
}

export function formatAgentMessageResult(result: AgentMessageFormatInput): string {
	const action = formatMessageAction(result);
	return result.refreshWarning ? `${action}\nWarning: ${result.refreshWarning}` : action;
}

function formatMessageAction(result: AgentMessageFormatInput): string {
	const previousStatus = result.previousStatus ?? result.worker.status;
	const label = formatWorkerLabel(result.worker);
	if (result.delivery === "steer") return `Steering running agent ${label}.`;
	if (result.delivery === "follow_up") return `Queued follow-up for ${label}.`;
	if (previousStatus === "idle") return `Waking idle agent ${label}.`;
	if (previousStatus === "waiting_followup") return `Resuming agent ${label}.`;
	return `Sent prompt to ${label}.`;
}

function formatWaitWorkerIds(workers: readonly WorkerRuntimeState[]): string {
	return formatWorkerIdList(workers.map((worker) => worker.workerId));
}

function formatWaitReason(reason: WaitForAgentsFormatInput["reason"]): string {
	if (reason === "all_terminal") return "all agents finished";
	if (reason === "relay_raised") return "relay question raised";
	if (reason === "no_workers") return "no agents";
	return reason;
}

function appendWaitWorkers(lines: string[], workers: readonly WorkerRuntimeState[]): void {
	lines.push("", "Workers:", ...workers.map(worker => `- ${formatWorkerListItem(worker)}`));
}

function appendWaitRelayGuidance(lines: string[], result: WaitForAgentsFormatInput): void {
	const relays = result.newRelays ?? [];
	if (relays.length === 0) return;
	lines.push("", `${TOOL_SECTION_LABELS.relayQuestions}:`);
	for (const [index, relay] of relays.entries()) {
		lines.push(`${index + 1}. ${formatProfileLabel(relay.profileName)} ${formatWorkerDisplayId(relay.workerId)} [${relay.urgency}]`);
		lines.push(`   question: ${sanitizeTerminalText(relay.question)}`);
		if (relay.choices?.length) lines.push(`   choices: ${relay.choices.map(sanitizeTerminalText).join(", ")}`);
		lines.push(`   assumption: ${sanitizeTerminalText(relay.assumption)}`);
		lines.push(`   reply: send answer to ${relay.workerId} with relayId=${relay.relayId}`);
	}
}

export function formatWaitForAgentsResult(result: WaitForAgentsFormatInput): string {
	if (result.reason === "no_workers") {
		return [
			`${TOOL_SECTION_LABELS.wait}: ${formatWaitReason(result.reason)}`,
			`${TOOL_SECTION_LABELS.status}: no agents tracked`,
			`${TOOL_SECTION_LABELS.nextAction}: delegate a task first.`,
		].join("\n");
	}

	const lines: string[] = [`${TOOL_SECTION_LABELS.wait}: ${formatWaitReason(result.reason)}`];
	if (result.reason === "all_terminal" && result.workers.some(worker => worker.pendingRelayQuestions.length)) {
		return `Wait: agents settled with pending decisions\nNext: resolve outstanding decisions before treating work as finished. Do not re-prompt a deferred user.\n${formatWorkers(result.workers)}`;
	} else if (result.reason === "all_terminal") {
		lines.push(
			`${TOOL_SECTION_LABELS.status}: ${result.workers.length} agent(s) finished or stopped`,
			`${TOOL_SECTION_LABELS.nextAction}: read results for ${formatWaitWorkerIds(result.workers)}.`,
		);
	} else if (result.reason === "relay_raised") {
		const count = result.newRelays?.length ?? 0;
		lines.push(`${TOOL_SECTION_LABELS.status}: ${count} relay question(s) need reply`);
		appendWaitRelayGuidance(lines, result);
		lines.push(`${TOOL_SECTION_LABELS.nextAction}: answer relay(s), then wait for ${formatWaitWorkerIds(result.workers)}.`);
	} else if (result.reason === "timeout") {
		lines.push(
			`${TOOL_SECTION_LABELS.status}: still waiting for active agent(s)`,
			`${TOOL_SECTION_LABELS.nextAction}: wait again for ${formatWaitWorkerIds(result.workers)} or inspect status.`,
		);
	} else {
		lines.push(
			`${TOOL_SECTION_LABELS.status}: wait cancelled before all agents finished`,
			`${TOOL_SECTION_LABELS.nextAction}: inspect status or cancel unwanted agents.`,
		);
	}
	appendWaitWorkers(lines, result.workers);
	return lines.join("\n");
}

export function formatAgentResultNotReady(worker: WorkerRuntimeState): string {
	return [
		formatWorkerResultTitle(worker),
		`${TOOL_SECTION_LABELS.status}: ${worker.status} (${formatWorkerStatusLabel(worker)})`,
		`${TOOL_SECTION_LABELS.finalAnswerNote}: ${FINAL_ANSWER_NOT_READY_MESSAGE}`,
	].join("\n");
}

export function formatWorkerCompact(worker: WorkerRuntimeState, receipt?: Receipt): string {
	const lines: string[] = [];
	appendWorkerCompactHeader(lines, worker);
	lines.push(...formatReviewReceipt(receipt));
	appendRelayQuestions(lines, worker);
	appendWorkerSummary(lines, worker);
	appendFinalAnswer(lines, worker, { includeResultNotes: true });
	return lines.join("\n");
}

export function formatWorkerDetail(worker: WorkerRuntimeState, options: FormatWorkerDetailOptions = {}): string {
	const lines: string[] = [];
	appendWorkerResultHeader(lines, worker);
	lines.push(...formatReviewReceipt(options.receipt));
	appendRelayQuestions(lines, worker);
	if (worker.detached) appendWorkerSummary(lines, worker);
	appendFinalAnswer(lines, worker);

	if (!worker.finalAnswer?.trim() && options.transcript && options.transcript.trim()) {
		lines.push("", `${TOOL_SECTION_LABELS.latestAssistantText}:`, options.transcript.trim());
	}

	return lines.join("\n");
}

import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { PersistedTeamState, WorkerRuntimeState } from "../types.js";
import { buildRosterSections } from "./dashboard.js";
import { getWorkerAttentionColor, getWorkerAttentionPriority, prioritizedRelays, relayOwnerLabel } from "./display-grammar.js";
import type { recentTools } from "./recent-tools.js";
import { FRAME, sanitizeTerminalText, type ThemedPalette } from "./theme.js";

type Tools = ReturnType<typeof recentTools>;

export function singleLine(text: string): string {
	return sanitizeTerminalText(text).replace(/\p{Cf}/gu, "").replace(/\s+/gu, " ").trim();
}

/** Reserve the right edge before truncating a task, role or description. */
export function withTrailing(left: string, right: string, width: number): string {
	const room = width - visibleWidth(right);
	if (!right || room < 6) return truncateToWidth(left, width, "…", true);
	return truncateToWidth(left, room - 1, "…", true) + " " + right;
}

export function reportedCost(usage: { costUsd: number; bestEffort?: boolean }): string {
	return `${usage.bestEffort ? "est. " : ""}$${usage.costUsd.toFixed(4)}`;
}

export function formatDuration(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const seconds = ms / 1000;
	return `${seconds < 10 ? seconds.toFixed(1) : seconds.toFixed(0)}s`;
}

function elapsed(worker: WorkerRuntimeState, now: number): string {
	const live = ["created", "starting", "running", "waiting_followup"].includes(worker.status);
	const end = live && !worker.detached ? now : worker.lastEventAt;
	const seconds = Math.max(0, Math.floor((end - (worker.currentTask?.createdAt ?? worker.startedAt)) / 1000));
	if (seconds < 60) return `${seconds}s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
	return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`;
}

export function canReply(worker: WorkerRuntimeState): boolean {
	return !worker.detached && ["running", "idle", "waiting_followup", "starting"].includes(worker.status)
		&& worker.pendingRelayQuestions.some(q => q.relayId?.trim());
}

export function decisionStatus(worker: WorkerRuntimeState): string {
	if (!canReply(worker)) return "Saved decision";
	return relayOwnerLabel(prioritizedRelays(worker)[0]!);
}

function stateLabel(worker: WorkerRuntimeState, isolated: boolean): string {
	if (worker.detached) return "Saved only";
	if (worker.pendingRelayQuestions.length) return decisionStatus(worker);
	if (worker.error && worker.status !== "error" && worker.status !== "aborted" && worker.status !== "exited") return "Needs attention";
	switch (worker.status) {
		case "created": return "Queued";
		case "starting": return "Starting";
		case "running": return "Running";
		case "waiting_followup": return isolated ? "Waiting" : "Waiting [reuse]";
		case "idle": return (worker.finalAnswer ? "Done" : "Idle") + (isolated ? "" : " [reuse]");
		case "completed": return "Done";
		case "error": return "Failed";
		case "aborted": return "Cancelled";
		case "exited": return "Stopped";
	}
}

function toolLine(tool: Tools[number], width: number, palette: ThemedPalette): string {
	const mark = tool.status === "started" ? palette.accent("▶") : tool.status === "error" ? palette.danger("✗")
		: tool.status === "completed" ? palette.success("✓") : palette.muted("·");
	const label = tool.status === "error" ? palette.danger(tool.description) : tool.description;
	const duration = tool.durationMs === undefined ? "" : `  ${formatDuration(tool.durationMs)}`;
	const name = truncateToWidth(tool.name, Math.max(5, Math.floor(width / 3)), "…");
	const tail = visibleWidth(tool.description + name + duration) + 3 <= width ? name + duration : name;
	return withTrailing(`${mark} ${label}`, palette.muted(tail), width);
}

function focusRows(worker: WorkerRuntimeState, tools: Tools, width: number, rows: number, showCost: boolean, palette: ThemedPalette): string[] {
	const result: string[] = [];
	const question = prioritizedRelays(worker)[0];
	const group = getWorkerAttentionPriority(worker);
	const problem = worker.error || worker.refreshWarning;
	const summary = singleLine(worker.lastSummary?.headline ?? "");
	const hasTools = tools.length > 0 || !!worker.lastToolName;
	let heading = "Latest update";
	let note = summary === singleLine(worker.currentTask?.title ?? "") ? "" : summary;
	if (worker.detached) {
		heading = "Saved session";
		note ||= "This agent is no longer connected.";
	} else if (question) {
		heading = decisionStatus(worker);
		note = singleLine(question.question);
	} else if (problem || group === "needs_recovery") {
		heading = "Needs attention";
		note = problem ? singleLine(problem) : "Open details to check what happened.";
	} else if (worker.finalAnswer && group === "completed_or_idle") {
		heading = "Result";
		note ||= "Press Enter to read the answer.";
	} else if (!note && hasTools) heading = "Recent tools";
	else if (!note) note = worker.status === "running" ? "Waiting for the first update…" : "No updates yet.";
	const color = question ? palette.warningBold : problem ? palette.dangerBold : palette.bold;
	const id = truncateToWidth(singleLine(worker.workerId), 8, "…");
	const amount = reportedCost(worker.usage);
	const cost = [`${id} cost ${amount}`, `${id} ${amount}`, amount].find(label => visibleWidth(heading + " " + label) <= width);
	result.push(withTrailing(color(heading), showCost && cost ? palette.muted(cost) : "", width));
	if (note) {
		const wrapped = wrapTextWithAnsi(note, width);
		const limit = Math.min(rows >= 12 ? 4 : 2, Math.max(1, rows - (hasTools ? 3 : 1)));
		if (wrapped.length > limit) wrapped[limit - 1] = truncateToWidth(wrapped[limit - 1]!, width - 1, "") + "…";
		result.push(...wrapped.slice(0, limit));
	}
	if (question && canReply(worker) && rows > result.length + (hasTools ? 2 : 0)) {
		result.push(palette.muted(worker.pendingRelayQuestions.length > 1 ? "Enter  Choose decision" : "Enter  Reply directly"));
	}
	if (hasTools) {
		if (note && result.length + tools.length + 2 <= rows) result.push("");
		if (note && result.length + 2 <= rows) result.push(palette.bold("Recent tools"));
		for (const tool of tools) result.push(toolLine(tool, width, palette));
		if (!tools.length && worker.lastToolName) result.push(palette.muted(`Last tool: ${singleLine(worker.lastToolName)}`));
	}
	return result.slice(0, rows).map(line => truncateToWidth(line, width, "…"));
}

interface OverviewOptions {
	state: PersistedTeamState;
	isolated: ReadonlySet<string>;
	worker: WorkerRuntimeState;
	tools: Tools;
	width: number;
	rows: number;
	top: number;
	displayCost: boolean;
	palette: ThemedPalette;
}

/** One selection and one scroll window. Only the roster scrolls, never its preview. */
export function teamOverview({ state, isolated, worker, tools, width, rows, top, displayCost, palette }: OverviewOptions) {
	const split = width >= 80;
	const detailWidth = split ? Math.min(60, Math.floor(width * 0.46)) : width;
	const listWidth = split ? width - detailWidth - 3 : width;
	const detailBudget = split ? rows : Math.min(9, Math.floor((rows - 1) / 2));
	const details = detailBudget >= 2 ? focusRows(worker, tools, detailWidth, detailBudget, displayCost, palette) : [];
	const available = rows - (!split && details.length ? details.length + 1 : 0);
	const lines: string[] = [];
	const starts: number[] = [];
	let selected = 0;
	const now = Date.now();
	for (const section of buildRosterSections(state)) {
		if (!section.workers.length) continue;
		const color = getWorkerAttentionColor(section.key, palette);
		const label = section.key === "needs_recovery" ? "Needs attention" : section.label;
		if (lines.length && available >= 10) lines.push("");
		lines.push(palette.bold(color(`${label} (${section.workers.length})`)));
		for (const agent of section.workers) {
			const active = agent.workerId === worker.workerId;
			if (active) selected = lines.length;
			starts.push(lines.length);
			const title = singleLine(agent.currentTask?.title ?? "") || singleLine(agent.lastSummary?.headline ?? "") || "No assigned task";
			const task = active ? palette.bold(title) : section.key === "completed_or_idle" ? palette.dim(title) : title;
			const primary = withTrailing(`${active ? palette.accentBold("> ") : "  "}${task}`, palette.muted(elapsed(agent, now)), listWidth);
			const id = color(singleLine(agent.workerId));
			const status = color(stateLabel(agent, isolated.has(agent.currentTask?.cwd ?? "")));
			const clamp = agent.requestedThinkingLevel !== agent.effectiveThinkingLevel ? palette.warning(listWidth >= 40 ? " (clamped)" : "!") : "";
			const meta = withTrailing(`  ${id} ${palette.muted(singleLine(agent.profileName))}`, status + clamp, listWidth);
			lines.push(active ? palette.selected(primary) : primary, active ? palette.selected(meta) : meta);
		}
	}
	const showPosition = lines.length > available && available >= 4;
	const visible = available - Number(showPosition);
	const maxTop = Math.max(0, lines.length - visible);
	top = Math.max(0, Math.min(top, selected, maxTop));
	if (selected + 2 > top + visible) top = Math.min(selected, selected + 2 - visible);
	// Avoid an orphaned agent name above the first title after a scroll.
	if (starts.includes(top - 1)) top++;
	if (lines[top] === "") top++;
	const list = lines.slice(top, top + visible);
	const pageSize = Math.max(1, starts.filter(start => start >= top && start < top + visible).length);
	if (showPosition) list.push(palette.muted(`${starts.indexOf(selected) + 1} of ${starts.length} agents`));
	if (!split) {
		if (details.length) list.push(palette.dim(FRAME.horizontal.repeat(width)), ...details);
		return { lines: list, top, pageSize };
	}
	const divider = palette.dim(` ${FRAME.vertical} `);
	const paired = Array.from({ length: Math.max(list.length, details.length) }, (_, index) =>
		truncateToWidth(list[index] ?? "", listWidth, "…", true) + divider + (details[index] ?? ""));
	return { lines: paired, top, pageSize };
}

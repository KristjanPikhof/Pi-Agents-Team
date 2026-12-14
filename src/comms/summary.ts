import { createHash } from "node:crypto";
import { DEFAULT_TEAM_CONFIG } from "../config.js";
import type { RelayQuestion, VerificationRun, WorkerRuntimeState, WorkerSummary } from "../types.js";

function trimLine(line: string): string {
	return line.replace(/^[-*]\s*/, "").trim();
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function labelPattern(label: string): string {
	return escapeRegExp(label).replace(/[ _-]+/g, "[ _-]+");
}

function findScalar(text: string, label: string): string | undefined {
	const pattern = new RegExp(`^${labelPattern(label)}:[ \\t]*(.+)$`, "im");
	const match = text.match(pattern);
	return match?.[1]?.trim();
}

function isSectionHeaderLine(line: string): boolean {
	return /^[a-z][a-z0-9 _-]*:\s*/i.test(line.trim()) && !/^[-*]\s*/.test(line.trim());
}

function findList(text: string, label: string): string[] {
	const lines = text.split("\n");
	const values: string[] = [];
	let collecting = false;

	for (const rawLine of lines) {
		const line = rawLine.trimEnd();
		if (!collecting) {
			if (new RegExp(`^${labelPattern(label)}:\\s*$`, "i").test(line)) {
				collecting = true;
			}
			continue;
		}

		if (!line.trim()) break;
		if (isSectionHeaderLine(line)) break;
		values.push(trimLine(line));
	}

	return values.filter(Boolean);
}

function findAnyList(text: string, labels: string[]): string[] {
	for (const label of labels) {
		const values = findList(text, label);
		if (values.length > 0) return values;
	}
	return [];
}

export function buildVerificationRun(worker: WorkerRuntimeState, runId: string): VerificationRun | undefined {
	const { currentTask, finalAnswer } = worker;
	if (!currentTask || !finalAnswer?.trim() || finalAnswer.length > 65536 || worker.status !== "idle") return undefined;
	const required = currentTask.requiredChecks ?? [];
	if (required.length > 128 || new Set(required).size !== required.length
		|| required.some(check => !check.trim() || check.length > 1024)) return undefined;
	const section = (...labels: string[]) => {
		const list = findAnyList(finalAnswer, labels);
		const scalar = labels.map(label => findScalar(finalAnswer, label)).find(Boolean);
		return list.length ? list : scalar ? [scalar] : [];
	};
	return {
		workerId: worker.workerId, taskId: currentTask.taskId, runId,
		checks: required.map(check => ({ required: check, status: "not-run" })),
		reported: {
			changedFiles: section("changed_files", "files_changed"),
			verification: section("verification"),
			findings: section("confirmed_findings", "findings"),
			nextAction: findScalar(finalAnswer, "next_recommendation") ?? findScalar(finalAnswer, "next"),
		},
	};
}

function fallbackHeadline(text: string, worker: WorkerRuntimeState): string {
	const compact = text.replace(/\s+/g, " ").trim();
	if (!compact) {
		return worker.currentTask?.title ?? `${worker.profileName}:${worker.status}`;
	}
	return compact.length <= 160 ? compact : `${compact.slice(0, 159)}…`;
}

const PLACEHOLDER_RELAY_VALUES = new Set([
	"",
	"none",
	"no",
	"nope",
	"n/a",
	"na",
	"not needed",
	"not applicable",
	"no question",
	"no questions",
	"no relay",
	"no relay needed",
	"no relay_question",
	"-",
	"—",
	"null",
	"undefined",
]);

function isPlaceholderRelay(value: string): boolean {
	const normalized = value.trim().toLowerCase().replace(/[.!?]+$/, "");
	return PLACEHOLDER_RELAY_VALUES.has(normalized);
}

export function extractRelayQuestions(text: string, worker: WorkerRuntimeState): RelayQuestion[] {
	const taskId = worker.currentTask?.taskId ?? worker.workerId;
	const questions = new Map<string, RelayQuestion>();
	for (const block of text.split(/^relay[ _-]+question:/im).slice(1)) {
		if (questions.size >= DEFAULT_TEAM_CONFIG.summaries.maxRelayQuestions) break;
		const body = block.split(/<\/final_answer>/i, 1)[0]!;
		const question = body.split(/\r?\n/, 1)[0]!.trim();
		if (isPlaceholderRelay(question)) continue;
		const assumption = findScalar(body, "assumption") || "No assumption supplied by the worker; orchestrator should decide the next step.";
		const choices = findList(body, "choices");
		const level = findScalar(body, "urgency")?.toLowerCase();
		const urgency = level === "low" || level === "high" ? level : "medium";
		const identity = JSON.stringify([worker.workerId, taskId, question, assumption, choices, urgency]);
		const relayId = createHash("sha256").update(identity).digest("base64url");
		questions.set(relayId, {
			relayId, workerId: worker.workerId, taskId, question, assumption, urgency,
			choices: choices.length ? choices : undefined, createdAt: Date.now(),
		});
	}
	return [...questions.values()];
}

export function buildWorkerSummaryFromText(text: string, worker: WorkerRuntimeState): WorkerSummary {
	const headline = findScalar(text, "headline") ?? findScalar(text, "summary") ?? fallbackHeadline(text, worker);
	const readFiles = findAnyList(text, ["read_files", "files_read", "read files"]);
	const changedFiles = findAnyList(text, ["changed_files", "files_changed", "changed files"]);
	const risks = findList(text, "risks");
	const nextRecommendation = findScalar(text, "next_recommendation") ?? findScalar(text, "next recommendation") ?? findScalar(text, "next");
	const relayQuestions = extractRelayQuestions(text, worker);

	return {
		workerId: worker.workerId,
		taskId: worker.currentTask?.taskId ?? worker.workerId,
		headline,
		status: worker.status,
		currentToolName: worker.lastToolName,
		readFiles,
		changedFiles,
		risks,
		nextRecommendation,
		relayQuestionCount: relayQuestions.length,
		updatedAt: Date.now(),
	};
}

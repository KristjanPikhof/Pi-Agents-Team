import { createHash } from "node:crypto";
import type { Usage } from "@earendil-works/pi-ai";
import type { RpcEvent, RpcSessionState } from "./rpc-client.js";
import { sanitizeTerminalText } from "../ui/theme.js";
import type { ThinkingLevel } from "../types.js";

export interface WorkerStartedEvent {
	type: "worker_started";
	timestamp: number;
}

export interface WorkerRunningEvent {
	type: "worker_running";
	timestamp: number;
}

export interface WorkerTextDeltaEvent {
	type: "worker_text_delta";
	delta: string;
	timestamp: number;
}

export interface WorkerMessageEvent {
	type: "worker_message";
	message: Record<string, unknown>;
	timestamp: number;
}

export interface WorkerToolStartedEvent {
	type: "worker_tool_started";
	toolCallId: string;
	toolName: string;
	args: Record<string, unknown>;
	timestamp: number;
}

export interface WorkerToolFinishedEvent {
	type: "worker_tool_finished";
	toolCallId: string;
	toolName: string;
	result: Record<string, unknown>;
	isError: boolean;
	durationMs?: number;
	timestamp: number;
}

export interface WorkerQueueUpdatedEvent {
	type: "worker_queue_updated";
	steering: string[];
	followUp: string[];
	timestamp: number;
}

export interface WorkerAgentEndEvent {
	type: "worker_agent_end";
	messages?: unknown[];
	timestamp: number;
}

export interface WorkerSummarizationRetryScheduledEvent {
	type: "worker_summarization_retry_scheduled";
	attempt?: number;
	maxAttempts?: number;
	delayMs?: number;
	errorMessage?: string;
	timestamp: number;
}

export interface WorkerSummarizationRetryAttemptStartedEvent {
	type: "worker_summarization_retry_attempt_started";
	source?: "compaction" | "branchSummary";
	reason?: "manual" | "threshold" | "overflow";
	timestamp: number;
}

export interface WorkerSummarizationRetryFinishedEvent {
	type: "worker_summarization_retry_finished";
	timestamp: number;
}

export interface WorkerCompactionEvent {
	type: "worker_compaction_started" | "worker_compaction_finished";
	reason?: "manual" | "threshold" | "overflow";
	aborted: boolean;
	willRetry: boolean;
	errorMessage?: string;
	timestamp: number;
}

export interface WorkerRetryEvent {
	type: "worker_retry_started" | "worker_retry_finished";
	attempt?: number;
	maxAttempts?: number;
	delayMs?: number;
	success: boolean;
	errorMessage?: string;
	timestamp: number;
}

export interface WorkerSettledEvent {
	type: "worker_settled";
	aborted: boolean;
	timestamp: number;
}

export interface WorkerErrorEvent {
	type: "worker_error";
	outcomeUnknown?: boolean;
	error: string;
	timestamp: number;
}

export interface WorkerExtensionErrorEvent {
	type: "worker_extension_error";
	error: string;
	timestamp: number;
}

export interface WorkerStateEvent {
	type: "worker_state";
	state: RpcSessionState;
	timestamp: number;
}

export interface WorkerThinkingClampedEvent {
	type: "thinking_clamped";
	workerId: string;
	profileName: string;
	modelLabel: string;
	requested: ThinkingLevel;
	effective: ThinkingLevel;
	timestamp: number;
}

export interface WorkerExitEvent {
	type: "worker_exit";
	code: number | null;
	signal: NodeJS.Signals | null;
	stderr?: string;
	error?: string;
	timestamp: number;
}

export type NormalizedWorkerEvent =
	| WorkerStartedEvent
	| WorkerRunningEvent
	| WorkerTextDeltaEvent
	| WorkerMessageEvent
	| WorkerToolStartedEvent
	| WorkerToolFinishedEvent
	| WorkerQueueUpdatedEvent
	| WorkerAgentEndEvent
	| WorkerSummarizationRetryScheduledEvent
	| WorkerSummarizationRetryAttemptStartedEvent
	| WorkerSummarizationRetryFinishedEvent
	| WorkerCompactionEvent
	| WorkerRetryEvent
	| WorkerSettledEvent
	| { type: "worker_usage_entry" | "worker_usage_updated"; timestamp: number }
	| WorkerErrorEvent
	| { type: "worker_diagnostic"; message: string; timestamp: number }
	| WorkerExtensionErrorEvent
	| WorkerStateEvent
	| WorkerThinkingClampedEvent
	| WorkerExitEvent;

function now(): number {
	return Date.now();
}

function asRecord(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function asStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string");
}

function asFiniteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export interface WorkerCharge {
	identity: string;
	provider: string;
	model: string;
	usage: Usage;
}

function identifier(value: unknown): value is string {
	return typeof value === "string" && value.length <= 512 && !/[\s\p{Cc}\p{Cf}]/u.test(value)
		&& !/^(?:unknown|undefined|null|n\/a|default|pending|-)$/i.test(value) && value.length > 0;
}

function completeUsage(value: unknown): Usage | undefined {
	const raw = asRecord(value);
	const cost = asRecord(raw.cost);
	const counters = ["input", "output", "cacheRead", "cacheWrite"] as const;
	const optional = ["cacheWrite1h", "reasoning", "imageOutput"] as const;
	const tokens: Record<string, number> = {};
	const prices: Record<string, number> = {};
	for (const key of [...counters, "totalTokens", ...optional]) {
		const count = raw[key];
		if (count === undefined && optional.some(name => name === key)) continue;
		if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return;
		tokens[key] = count;
	}
	for (const key of [...counters, "total"]) {
		const amount = asFiniteNumber(cost[key]);
		if (amount === undefined || amount < 0) return;
		prices[key] = amount;
	}
	if (cost.totalFromProvider !== undefined && typeof cost.totalFromProvider !== "boolean") return;
	// Never forward arbitrary provider fields or derive total from its components.
	return { ...tokens, cost: { ...prices, ...(cost.totalFromProvider !== undefined && { totalFromProvider: cost.totalFromProvider }) } } as Usage;
}

export function responseIdentity(provider: string, id: string): string {
	return createHash("sha256").update(JSON.stringify(["response", provider, id])).digest("hex");
}

// Only these two authoritative event shapes carry an unambiguous model and ID.
// A message's requested model may be a router, not the model that responded.
export function extractWorkerCharge(event: RpcEvent, sessionId: string): WorkerCharge | undefined {
	const assistant = event.type === "message_end";
	if (!assistant && event.type !== "entry_appended") return;
	const source = asRecord(assistant ? event.message : event.entry);
	if (assistant ? source.role !== "assistant" || source.stopReason === "pending"
		: source.type !== "usage" || !identifier(sessionId) || !identifier(source.kind)) return;
	const { provider } = source;
	const model = assistant ? source.responseModel : source.model;
	const id = assistant ? source.responseId : source.id;
	if (!identifier(provider) || !identifier(model) || !identifier(id)) return;
	const usage = completeUsage(source.usage);
	if (!usage) return;
	const identity = assistant ? responseIdentity(provider, id)
		: createHash("sha256").update(JSON.stringify(["entry", sessionId, id])).digest("hex");
	return { identity, provider, model, usage };
}

export function normalizeRpcEvent(event: RpcEvent): NormalizedWorkerEvent[] {
	switch (event.type) {
		case "agent_start":
			return [
				{ type: "worker_started", timestamp: now() },
				{ type: "worker_running", timestamp: now() },
			];
		case "message_update": {
			const assistantMessageEvent = asRecord(event.assistantMessageEvent);
			if (assistantMessageEvent.type !== "text_delta") return [];
			const delta = assistantMessageEvent.delta;
			return typeof delta === "string" ? [{ type: "worker_text_delta", delta, timestamp: now() }] : [];
		}
		case "entry_appended": {
			const entry = asRecord(event.entry);
			const message = asRecord(entry.message);
			const charged = entry.type === "usage"
				|| ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage)
				|| (entry.type === "message" && message.role === "toolResult" && message.usage);
			return charged ? [{ type: "worker_usage_entry", timestamp: now() }] : [];
		}
		case "message_end": {
			const message = asRecord(event.message);
			if (message.role === "toolResult" && message.usage) return [{ type: "worker_usage_entry", timestamp: now() }];
			return Object.keys(message).length > 0 ? [{ type: "worker_message", message, timestamp: now() }] : [];
		}
		case "tool_execution_start":
			return [
				{
					type: "worker_tool_started",
					toolCallId: typeof event.toolCallId === "string" ? event.toolCallId : "",
					toolName: typeof event.toolName === "string" ? event.toolName : "",
					args: asRecord(event.args),
					timestamp: now(),
				},
			];
		case "tool_execution_end":
			return [
				{
					type: "worker_tool_finished",
					toolCallId: typeof event.toolCallId === "string" ? event.toolCallId : "",
					toolName: typeof event.toolName === "string" ? event.toolName : "",
					result: asRecord(event.result),
					isError: event.isError === true,
					durationMs: typeof event.durationMs === "number" && Number.isFinite(event.durationMs) && event.durationMs >= 0
						? event.durationMs : undefined,
					timestamp: now(),
				},
			];
		case "queue_update":
			return [
				{
					type: "worker_queue_updated",
					steering: asStringArray(event.steering),
					followUp: asStringArray(event.followUp),
					timestamp: now(),
				},
			];
		case "agent_end":
			return [{ type: "worker_agent_end", messages: Array.isArray(event.messages) ? event.messages : undefined, timestamp: now() }];
		case "compaction_start":
		case "compaction_end": {
			const events: NormalizedWorkerEvent[] = [{
				type: event.type === "compaction_start" ? "worker_compaction_started" : "worker_compaction_finished",
				reason: event.reason === "manual" || event.reason === "threshold" || event.reason === "overflow" ? event.reason : undefined,
				aborted: event.aborted === true,
				willRetry: event.willRetry === true,
				errorMessage: typeof event.errorMessage === "string" ? event.errorMessage : undefined,
				timestamp: now(),
			}];
			// Usage is independent of the lifecycle diagnostic, even for idle manual compaction.
			if (event.type === "compaction_end" && asRecord(event.result).usage) {
				events.push({ type: "worker_usage_entry", timestamp: now() });
			}
			return events;
		}
		case "auto_retry_start":
		case "auto_retry_end": {
			const error = event.type === "auto_retry_start" ? event.errorMessage : event.finalError;
			return [{
				type: event.type === "auto_retry_start" ? "worker_retry_started" : "worker_retry_finished",
				attempt: asFiniteNumber(event.attempt),
				maxAttempts: asFiniteNumber(event.maxAttempts),
				delayMs: asFiniteNumber(event.delayMs),
				success: event.success === true,
				errorMessage: typeof error === "string" ? error : undefined,
				timestamp: now(),
			}];
		}
		case "summarization_retry_scheduled":
			return [{
				type: "worker_summarization_retry_scheduled",
				attempt: asFiniteNumber(event.attempt),
				maxAttempts: asFiniteNumber(event.maxAttempts),
				delayMs: asFiniteNumber(event.delayMs),
				errorMessage: typeof event.errorMessage === "string" ? event.errorMessage : undefined,
				timestamp: now(),
			}];
		case "summarization_retry_attempt_start": {
			const source = event.source === "compaction" || event.source === "branchSummary" ? event.source : undefined;
			const reason = source === "compaction"
				&& (event.reason === "manual" || event.reason === "threshold" || event.reason === "overflow")
				? event.reason
				: undefined;
			return [{
				type: "worker_summarization_retry_attempt_started",
				source,
				reason,
				timestamp: now(),
			}];
		}
		case "summarization_retry_finished":
			return [{ type: "worker_summarization_retry_finished", timestamp: now() }];
		case "agent_settled":
			return [{ type: "worker_settled", aborted: event.aborted === true, timestamp: now() }];
		case "extension_dialog_cancelled":
			return [{ type: "worker_diagnostic", message: "Cancelled unsupported worker extension dialog", timestamp: now() }];
		case "extension_ui_request": {
			if (event.method !== "notify" || typeof event.message !== "string") return [];
			const level = event.notifyType === "warning" || event.notifyType === "error" ? event.notifyType : "info";
			const text = sanitizeTerminalText(event.message.slice(0, 1024)).replace(/\s+/g, " ").trim().slice(0, 400);
			return [{ type: "worker_diagnostic", message: `Extension ${level}: ${text}`, timestamp: now() }];
		}
		case "extension_error":
			return [
				{
					type: "worker_extension_error",
					error: typeof event.error === "string" ? sanitizeTerminalText(event.error.slice(0, 1024)).slice(0, 400) : "Unknown extension error",
					timestamp: now(),
				},
			];
		default:
			return [];
	}
}

export function createWorkerStateEvent(state: RpcSessionState): WorkerStateEvent {
	return {
		type: "worker_state",
		state,
		timestamp: now(),
	};
}

export function createThinkingClampedEvent(options: {
	workerId: string;
	profileName: string;
	modelLabel: string;
	requested: ThinkingLevel;
	effective: ThinkingLevel;
}): WorkerThinkingClampedEvent {
	return {
		type: "thinking_clamped",
		workerId: options.workerId,
		profileName: options.profileName,
		modelLabel: options.modelLabel,
		requested: options.requested,
		effective: options.effective,
		timestamp: now(),
	};
}

export function createWorkerExitEvent(
	code: number | null,
	signal: NodeJS.Signals | null,
	stderr?: string,
	error?: string,
): WorkerExitEvent {
	return {
		type: "worker_exit",
		code,
		signal,
		stderr,
		error,
		timestamp: now(),
	};
}

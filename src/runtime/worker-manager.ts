import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createDeferred } from "./deferred.js";
import {
	createThinkingClampedEvent,
	createWorkerExitEvent,
	createWorkerStateEvent,
	extractWorkerCharge,
	type WorkerCharge,
	normalizeRpcEvent,
	type NormalizedWorkerEvent,
} from "./event-normalizer.js";
import { RpcClient, RpcOutcomeUnknownError, type RpcSessionState, type RpcSessionStats } from "./rpc-client.js";
import {
	HOST_PI_VERSION,
	MINIMUM_WORKER_PI_VERSION,
	probeWorkerPiVersion,
	type PiVersionProbeResult,
	type ProbeWorkerPiVersion,
} from "./pi-version.js";
import {
	spawnWorkerProcess,
	WORKER_PROCESS_DISPOSE_MAX_MS,
	type SpawnWorkerProcess,
	type WorkerProcessHandle,
	type WorkerProcessOptions,
} from "./worker-process.js";
import { buildVerificationRun, buildWorkerSummaryFromText, extractRelayQuestions } from "../comms/summary.js";
import { extractFinalAnswer, finalSummaryKey, parseFinalAnswerSummaryFields } from "./final-answer.js";
export { extractFinalAnswer } from "./final-answer.js";
import { THINKING_LEVELS } from "../types.js";
import type {
	DelegatedTaskInput,
	ThinkingLevel,
	WorkerExtensionMode,
	WorkerProjectTrustOverride,
	WorkerRuntimeState,
	WorkerStatus,
	WorkerSummary,
	WorkerUsageStats,
} from "../types.js";

const REUSABLE_STATUSES: ReadonlySet<WorkerStatus> = new Set<WorkerStatus>(["idle", "waiting_followup"]);
const UNREACHABLE_TERMINAL_STATUSES: ReadonlySet<WorkerStatus> = new Set<WorkerStatus>([
	"completed",
	"aborted",
	"error",
	"exited",
]);

export function rejectPendingDecisionReuse(worker: WorkerRuntimeState): void {
	if (worker.pendingRelayQuestions.length) {
		throw new Error(`Cannot reuse worker ${worker.workerId}: answer pending decisions first or delegate fresh.`);
	}
}

export interface LaunchWorkerOptions {
	workerId: string;
	profileName: string;
	task: DelegatedTaskInput;
	cwd: string;
	model?: string;
	verifyModel?: boolean;
	thinkingLevel?: ThinkingLevel;
	tools?: string[];
	workerExtensions?: string[];
	systemPromptPath?: string;
	extensionMode?: WorkerExtensionMode;
	projectTrust?: WorkerProjectTrustOverride;
	allowSkills?: boolean;
	command?: string;
	baseArgs?: string[];
	extraArgs?: string[];
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
}

export interface ManagedWorkerRecord {
	workerId: string;
	client: RpcClient;
	handle: WorkerProcessHandle;
	state: WorkerRuntimeState;
}

export interface WorkerPiVersionMismatchEvent {
	type: "pi_version_mismatch";
	hostVersion: string;
	workerVersion: string;
	command: string;
	message: string;
}

export interface WorkerConsoleEvent {
	ts: number;
	kind:
		| "status"
		| "tool_start"
		| "tool_end"
		| "assistant_text"
		| "assistant_message"
		| "queue"
		| "error"
		| "exit";
	text: string;
}

export type WorkerActivityKind = "status" | "command" | "tool" | "process" | "final_summary" | "queue" | "error" | "exit";
export type WorkerActivityStatus = "started" | "completed" | "error" | "info";

export interface WorkerActivityEvent {
	id: string;
	ts: number;
	updatedAt: number;
	actionKind: WorkerActivityKind;
	status: WorkerActivityStatus;
	label: string;
	summary?: string;
	toolName?: string;
	command?: string;
	outputSnippet?: string;
	hiddenLineCount?: number;
	sourceEvent: NormalizedWorkerEvent["type"] | "worker_text_flush" | "relay_answered";
	toolCallId?: string;
	durationMs?: number;
	finalSummaryFields?: {
		headline?: string;
		risks?: string[];
		nextRecommendation?: string;
	};
}

export interface AssistantChunk {
	index: number;
	ts: number;
	text: string;
}

const CONSOLE_BUFFER_LIMIT = 500;
const ACTIVITY_BUFFER_LIMIT = 500;
const TOOL_OUTPUT_ACTIVITY_LINE_LIMIT = 6;
const TOOL_OUTPUT_ACTIVITY_CHAR_LIMIT = 800;
const ASSISTANT_TEXT_BATCH_MS = 400;
// Cap is on the number of buffered text-delta chunks, NOT rendered lines —
// a single chunk may contain newlines. Memory is bounded by the byte cap;
// the chunk cap exists to keep the array from growing unboundedly when each
// chunk is small. Either limit shifts the oldest chunk out.
const ASSISTANT_BUFFER_CHUNK_CAP = 4096;
const ASSISTANT_BUFFER_BYTE_CAP = 256 * 1024;
const ASSISTANT_TRANSCRIPT_BYTE_CAP = 256 * 1024;
const ASSISTANT_TRANSCRIPT_LINE_CAP = 4000;

export interface WorkerLaunchSnapshot {
	cwd: string;
	command?: string;
	baseArgs?: string[];
	model?: string;
	thinkingLevel?: ThinkingLevel;
	tools?: string[];
	workerExtensions?: string[];
	systemPromptPath?: string;
	extensionMode?: WorkerExtensionMode;
	projectTrust?: WorkerProjectTrustOverride;
	allowSkills: boolean;
}

export interface WorkerManagerLifecycleOptions {
	abortTimeoutMs?: number;
	statsTimeoutMs?: number;
	handleDisposeTimeoutMs?: number;
}

interface PendingWorkerLaunch {
	cancelled: boolean;
	handle?: WorkerProcessHandle;
	promise?: Promise<ManagedWorkerRecord>;
	disposePromise?: Promise<void>;
	abortController: AbortController;
}

const DEFAULT_ABORT_TIMEOUT_MS = 1_000;
const INITIAL_STATE_TIMEOUT_MS = 15_000;
const STARTUP_DIALOG_TIMEOUT_MS = 1_000;
export const DEFAULT_HANDLE_DISPOSE_TIMEOUT_MS = WORKER_PROCESS_DISPOSE_MAX_MS + 250;

function launchAbortError(workerId: string): Error {
	const error = new Error(`Worker launch aborted for ${workerId}`);
	error.name = "AbortError";
	return error;
}

function throwIfLaunchAborted(workerId: string, signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw launchAbortError(workerId);
}

async function waitForAbort<T>(
	promise: Promise<T>,
	signal: AbortSignal | undefined,
	createAbortError: () => Error,
): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) throw createAbortError();
	const { promise: aborted, reject } = createDeferred<never>();
	const onAbort = () => reject(createAbortError());
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([promise, aborted]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

interface WorkerRuntimeRecord extends ManagedWorkerRecord {
	// Only textBuffer is eligible for current summaries and answer discovery.
	priorPromptText: string;
	promptGeneration: number;
	planPromptGeneration?: number;
	verification?: { id: string; answer: string };
	usageRevision: number;
	usageDirty?: boolean;
	refreshingUsage?: boolean;
	relayRevision: number;
	relayReferences: Map<string, string>;
	textBuffer: string;
	console: WorkerConsoleEvent[];
	activity: WorkerActivityEvent[];
	pendingToolActivityByCallId: Map<string, string>;
	pendingTextDelta: string;
	pendingTextFlushAt: number;
	finalAnswerStreamOpen: boolean;
	finalAnswerMarkerCarry: string;
	unsubscribers: Array<() => void>;
	closing: boolean;
	cleanup?: Promise<void>;
	exited?: boolean;
	finalUsageRevision?: number;
	awaitingSettlement: boolean;
	lateWake?: AbortController;
	assistantFailure?: { status: "error" | "aborted"; message: string };
	launchSnapshot: WorkerLaunchSnapshot;
	requestedThinkingLevel: ThinkingLevel;
	thinkingClamped: boolean;
	assistantChunks: AssistantChunk[];
	assistantChunkBytes: number;
	assistantNextIndex: number;
	activityNextIndex: number;
	finalSummaryKeys: Set<string>;
	textBufferTruncated: boolean;
	textBufferDroppedBytes: number;
	textBufferDroppedLines: number;
}

function trackFinalAnswerStream(record: WorkerRuntimeRecord, delta: string): void {
	const text = record.finalAnswerMarkerCarry + delta;
	for (const match of text.matchAll(/<\/?final[_\s-]?answer>/gi)) record.finalAnswerStreamOpen = !match[0].startsWith("</");
	const tags = ["<final_answer>", "<final-answer>", "<final answer>", "<finalanswer>", "</final_answer>", "</final-answer>", "</final answer>", "</finalanswer>"];
	const lower = text.toLowerCase().replace(/\s/g, " ");
	record.finalAnswerMarkerCarry = "";
	for (let length = Math.min(15, text.length); length > 0; length -= 1) {
		const tail = lower.slice(-length);
		if (tags.some((tag) => tag.length > length && tag.startsWith(tail))) {
			record.finalAnswerMarkerCarry = text.slice(-length);
			break;
		}
	}
}

function emptyUsage(): WorkerUsageStats {
	return {
		turns: 0,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		costUsd: 0,
	};
}

function trimSummary(text: string, maxLength = 160): string {
	const normalized = text.replace(/\s+/g, " ").trim();
	if (normalized.length <= maxLength) return normalized;
	return `${normalized.slice(0, maxLength - 1)}…`;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function snippet(value: unknown, maxLength = 200): string {
	if (value === undefined || value === null) return "";
	let text: string;
	if (typeof value === "string") {
		text = value;
	} else {
		try {
			text = JSON.stringify(value);
		} catch {
			text = String(value);
		}
	}
	return trimSummary(text, maxLength);
}

function extractResultText(result: Record<string, unknown>): string {
	const content = result?.content;
	if (Array.isArray(content)) {
		const pieces = content
			.filter((part): part is { type: string; text?: string } => typeof part === "object" && part !== null)
			.filter((part) => part.type === "text" && typeof part.text === "string")
			.map((part) => part.text as string);
		if (pieces.length > 0) return pieces.join("\n");
	}
	return snippet(result);
}

function extractCommand(args: Record<string, unknown>): string | undefined {
	const direct = args.command;
	if (typeof direct === "string" && direct.trim()) return direct.trim();
	const cmd = args.cmd;
	if (typeof cmd === "string" && cmd.trim()) return cmd.trim();
	return undefined;
}

function summarizeToolArgs(toolName: string, args: Record<string, unknown>): string {
	const path = typeof args.path === "string" ? args.path : "";
	if (toolName === "read" || toolName === "write" || toolName === "edit" || toolName === "ls") {
		return path ? trimSummary(path, 220) : snippet(args, 220);
	}
	if ((toolName === "grep" || toolName === "find") && typeof args.pattern === "string") {
		return trimSummary(`${JSON.stringify(args.pattern)}${path ? ` in ${path}` : ""}`, 220);
	}
	return snippet(args, 220);
}

function buildOutputSnippet(text: string): { snippet: string; hiddenLineCount: number } {
	const normalized = text.replace(/\r/g, "").trim();
	if (!normalized) return { snippet: "", hiddenLineCount: 0 };
	const lines = normalized.split("\n");
	const visibleLines = lines.slice(0, TOOL_OUTPUT_ACTIVITY_LINE_LIMIT);
	let output = visibleLines.join("\n");
	let hiddenLineCount = Math.max(0, lines.length - visibleLines.length);
	if (Buffer.byteLength(output, "utf8") > TOOL_OUTPUT_ACTIVITY_CHAR_LIMIT) {
		output = trimSummary(output, TOOL_OUTPUT_ACTIVITY_CHAR_LIMIT);
		if (hiddenLineCount === 0 && lines.length > 1) hiddenLineCount = lines.length - 1;
	}
	return { snippet: output, hiddenLineCount };
}

function extractAssistantText(message: Record<string, unknown>): string {
	const content = Array.isArray(message.content) ? message.content : [];
	return content
		.filter((part): part is { type: string; text?: string } => typeof part === "object" && part !== null)
		.filter((part) => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n")
		.trim();
}

function buildFinalSummary(finalAnswer: string): { summary: string; fields: WorkerActivityEvent["finalSummaryFields"] } {
	const fields = parseFinalAnswerSummaryFields(finalAnswer);
	const pieces = [fields?.headline, fields?.risks?.[0] ? `Risk: ${fields.risks[0]}` : undefined, fields?.nextRecommendation ? `Next: ${fields.nextRecommendation}` : undefined]
		.filter((value): value is string => Boolean(value));
	return { summary: trimSummary(pieces.length > 0 ? pieces.join(" · ") : finalAnswer, 360), fields };
}

function trimTranscriptTail(text: string): { text: string; droppedText: string } {
	let trimmed = text;
	const lines = trimmed.split("\n");
	if (lines.length > ASSISTANT_TRANSCRIPT_LINE_CAP) {
		trimmed = lines.slice(-ASSISTANT_TRANSCRIPT_LINE_CAP).join("\n");
	}
	let start = 0;
	while (Buffer.byteLength(trimmed.slice(start), "utf8") > ASSISTANT_TRANSCRIPT_BYTE_CAP) {
		start += Math.max(1, Math.ceil((Buffer.byteLength(trimmed.slice(start), "utf8") - ASSISTANT_TRANSCRIPT_BYTE_CAP) / 4));
	}
	if (start > 0) trimmed = trimmed.slice(start);
	const droppedLength = Math.max(0, text.length - trimmed.length);
	return { text: trimmed, droppedText: droppedLength > 0 ? text.slice(0, droppedLength) : "" };
}

function transcriptTruncationNote(record: WorkerRuntimeRecord): string | undefined {
	if (!record.textBufferTruncated) return undefined;
	const parts = [
		record.textBufferDroppedBytes > 0 ? `${record.textBufferDroppedBytes.toLocaleString()} bytes` : undefined,
		record.textBufferDroppedLines > 0 ? `${record.textBufferDroppedLines.toLocaleString()} lines` : undefined,
	].filter((part): part is string => Boolean(part));
	return `[transcript truncated: showing retained tail; omitted ${parts.join(" / ") || "earlier assistant text"}]`;
}

function appendTranscriptText(record: WorkerRuntimeRecord, text: string): void {
	const combined = record.priorPromptText + record.textBuffer + text;
	const trimmed = trimTranscriptTail(combined);
	if (trimmed.droppedText) {
		record.textBufferTruncated = true;
		record.textBufferDroppedBytes += Buffer.byteLength(trimmed.droppedText, "utf8");
		record.textBufferDroppedLines += Math.max(0, trimmed.droppedText.split("\n").length - 1);
	}
	record.priorPromptText = record.priorPromptText.slice(trimmed.droppedText.length);
	record.textBuffer = trimmed.text.slice(record.priorPromptText.length);
}

function setTranscriptText(record: WorkerRuntimeRecord, text: string): void {
	record.textBuffer = "";
	if (!record.priorPromptText) {
		record.textBufferTruncated = false;
		record.textBufferDroppedBytes = 0;
		record.textBufferDroppedLines = 0;
	}
	appendTranscriptText(record, text);
}

function buildSummary(state: WorkerRuntimeState, text: string): WorkerSummary {
	const summary = buildWorkerSummaryFromText(text || state.currentTask?.title || `${state.profileName}:${state.status}`, state);
	return {
		...summary,
		headline: trimSummary(summary.headline),
		relayQuestionCount: state.pendingRelayQuestions.length,
	};
}

function createInitialState(options: LaunchWorkerOptions): WorkerRuntimeState {
	const requestedThinkingLevel = options.thinkingLevel ?? "medium";
	return {
		workerId: options.workerId,
		profileName: options.profileName,
		sessionMode: "worker",
		status: "starting",
		requestedThinkingLevel,
		effectiveThinkingLevel: requestedThinkingLevel,
		startedAt: Date.now(),
		lastEventAt: Date.now(),
		currentTask: structuredClone(options.task),
		pendingRelayQuestions: [],
		usage: emptyUsage(),
	};
}

function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

class WorkerModelMismatch extends Error {}

function verifySelectedModel(state: RpcSessionState, expected?: string) {
	const model = state.model as { provider?: unknown; id?: unknown } | null;
	if (typeof model?.provider !== "string" || typeof model.id !== "string" || `${model.provider}/${model.id}` !== expected) {
		throw new WorkerModelMismatch("Worker did not resolve the selected model. Check the provider and worker extensions.");
	}
}

function deriveStatusFromSessionState(state: RpcSessionState): WorkerStatus {
	return state.isStreaming ? "running" : "idle";
}

function createWorkerProcessOptions(options: LaunchWorkerOptions): WorkerProcessOptions {
	return {
		cwd: options.cwd,
		command: options.command,
		baseArgs: options.baseArgs,
		model: options.model,
		thinkingLevel: options.thinkingLevel,
		tools: options.tools,
		workerExtensions: options.workerExtensions,
		systemPromptPath: options.systemPromptPath,
		extensionMode: options.extensionMode,
		projectTrust: options.projectTrust,
		allowSkills: options.allowSkills,
		extraArgs: options.extraArgs,
		env: options.env,
	};
}

export class WorkerManager {
	private readonly workers = new Map<string, WorkerRuntimeRecord>();
	private readonly pendingLaunches = new Map<string, PendingWorkerLaunch>();
	private readonly emitter = new EventEmitter();
	private readonly chargeIds = new Set<string>();

	onWorkerCharge(listener: (charge: WorkerCharge) => void): () => void {
		this.emitter.on("worker_charge", listener);
		return () => this.emitter.off("worker_charge", listener);
	}
	private readonly probeVersion: ProbeWorkerPiVersion;
	private readonly abortTimeoutMs: number;
	private readonly statsTimeoutMs: number;
	private readonly handleDisposeTimeoutMs: number;
	private disposed = false;
	private disposePromise?: Promise<void>;

	constructor(
		private readonly spawnProcess: SpawnWorkerProcess = spawnWorkerProcess,
		probeVersion?: ProbeWorkerPiVersion,
		lifecycle: WorkerManagerLifecycleOptions = {},
	) {
		// Tests and embedders that inject a fake process launcher must not
		// accidentally execute the developer's machine-global `pi` binary.
		this.probeVersion = probeVersion ?? (spawnProcess === spawnWorkerProcess
			? probeWorkerPiVersion
			: async (options) => ({
				command: options.command ?? "pi",
				versionArgs: ["--version"],
				hostVersion: HOST_PI_VERSION,
				minimumVersion: HOST_PI_VERSION,
				workerVersion: HOST_PI_VERSION,
				supported: true,
				mismatch: false,
			}));
		this.abortTimeoutMs = lifecycle.abortTimeoutMs ?? DEFAULT_ABORT_TIMEOUT_MS;
		this.statsTimeoutMs = lifecycle.statsTimeoutMs ?? 1_000;
		this.handleDisposeTimeoutMs = lifecycle.handleDisposeTimeoutMs ?? DEFAULT_HANDLE_DISPOSE_TIMEOUT_MS;
	}

	onEvent(listener: (worker: ManagedWorkerRecord, event: NormalizedWorkerEvent) => void): () => void {
		this.emitter.on("event", listener);
		return () => this.emitter.off("event", listener);
	}

	onPiVersionMismatch(listener: (event: WorkerPiVersionMismatchEvent) => void): () => void {
		this.emitter.on("pi_version_mismatch", listener);
		return () => this.emitter.off("pi_version_mismatch", listener);
	}

	launchWorker(options: LaunchWorkerOptions): Promise<ManagedWorkerRecord> {
		try {
			throwIfLaunchAborted(options.workerId, options.signal);
		} catch (error) {
			return Promise.reject(error);
		}
		if (this.disposed) {
			return Promise.reject(new Error("WorkerManager is disposed; cannot launch workers"));
		}
		if (this.workers.has(options.workerId) || this.pendingLaunches.has(options.workerId)) {
			return Promise.reject(new Error(`Worker already exists: ${options.workerId}`));
		}

		// Reserve the id synchronously, before version preflight yields, so two
		// same-id callers cannot both reach spawn.
		const pending: PendingWorkerLaunch = { cancelled: false, abortController: new AbortController() };
		this.pendingLaunches.set(options.workerId, pending);
		const promise = this.launchReservedWorker(options, pending).finally(() => {
			if (this.pendingLaunches.get(options.workerId) === pending) {
				this.pendingLaunches.delete(options.workerId);
			}
		});
		pending.promise = promise;
		return promise;
	}

	private async launchReservedWorker(
		options: LaunchWorkerOptions,
		pending: PendingWorkerLaunch,
	): Promise<ManagedWorkerRecord> {
		const launchSignal = options.signal
			? AbortSignal.any([options.signal, pending.abortController.signal])
			: pending.abortController.signal;
		let version: PiVersionProbeResult;
		try {
			version = await waitForAbort(this.probeVersion({
				command: options.command,
				baseArgs: options.baseArgs,
				cwd: options.cwd,
				env: options.env,
			}), launchSignal, () => launchAbortError(options.workerId));
		} catch {
			throwIfLaunchAborted(options.workerId, launchSignal);
			throw new Error("Worker launch failed: Pi version probe failed. Check rpc.command.");
		}
		if (pending.cancelled || this.disposed) {
			throw new Error(`Worker launch cancelled for ${options.workerId}: WorkerManager is disposed`);
		}
		this.assertSupportedWorkerVersion(version, options.workerId);
		if (version.mismatch && version.workerVersion) {
			this.emitter.emit("pi_version_mismatch", {
				type: "pi_version_mismatch",
				hostVersion: version.hostVersion,
				workerVersion: version.workerVersion,
				command: version.command,
				message: `Pi Agents Team: host Pi ${version.hostVersion} is launching worker Pi ${version.workerVersion} via ${version.command}; the supported version mismatch is non-fatal.`,
			} satisfies WorkerPiVersionMismatchEvent);
		}
		throwIfLaunchAborted(options.workerId, launchSignal);
		let handle: WorkerProcessHandle;
		try {
			handle = this.spawnProcess(createWorkerProcessOptions(options));
		} catch {
			throw new Error("Worker launch failed: cannot start Pi. Check rpc.command and the working directory.");
		}
		pending.handle = handle;
		const client = new RpcClient(handle.transport);
		const requestedThinkingLevel = options.thinkingLevel ?? "medium";
		const record: WorkerRuntimeRecord = {
			workerId: options.workerId,
			client,
			handle,
			state: createInitialState(options),
			priorPromptText: "",
			promptGeneration: 0,
			usageRevision: 0,
			relayRevision: 0,
			relayReferences: new Map(),
			textBuffer: "",
			console: [],
			activity: [],
			pendingToolActivityByCallId: new Map(),
			pendingTextDelta: "",
			pendingTextFlushAt: 0,
			finalAnswerStreamOpen: false,
			finalAnswerMarkerCarry: "",
			unsubscribers: [],
			closing: false,
			awaitingSettlement: false,
			requestedThinkingLevel,
			thinkingClamped: false,
			assistantChunks: [],
			assistantChunkBytes: 0,
			assistantNextIndex: 0,
			activityNextIndex: 0,
			finalSummaryKeys: new Set(),
			textBufferTruncated: false,
			textBufferDroppedBytes: 0,
			textBufferDroppedLines: 0,
			launchSnapshot: {
				cwd: options.cwd,
				command: options.command,
				baseArgs: options.baseArgs ? [...options.baseArgs] : undefined,
				model: options.model,
				thinkingLevel: options.thinkingLevel,
				tools: options.tools ? [...options.tools] : undefined,
				workerExtensions: options.workerExtensions ? [...options.workerExtensions] : undefined,
				systemPromptPath: options.systemPromptPath,
				extensionMode: options.extensionMode,
				projectTrust: options.projectTrust,
				allowSkills: options.allowSkills === true,
			},
		};
		this.workers.set(options.workerId, record);

		let launchCommitted = false;
		let sessionId = "";
		let lostBeforeCommit = false;
		const watchdog = new AbortController();
		const initialSignal = AbortSignal.any([launchSignal, watchdog.signal]);
		const startupTimer = setTimeout(() => watchdog.abort(), INITIAL_STATE_TIMEOUT_MS);
		let dialogTimer: NodeJS.Timeout | undefined;
		record.unsubscribers.push(
			client.onEvent((event) => {
				// Pi may await session_start before attaching its stdin reader. Sending
				// cancellation cannot unblock that case; repeated dialogs must not reset the clock.
				if (!launchCommitted && !dialogTimer && event.type === "extension_dialog_cancelled") {
					dialogTimer = setTimeout(() => watchdog.abort(), STARTUP_DIALOG_TIMEOUT_MS);
				}
				// Reserve before dispatch, including on uncertain writes. Never evict
				// identities: saturation drops new reports rather than replaying old ones.
				if (launchCommitted && !this.disposed && !record.exited && this.emitter.listenerCount("worker_charge")
					&& this.chargeIds.size < 4096) {
					const charge = extractWorkerCharge(event, sessionId);
					if (charge && !this.chargeIds.has(charge.identity)) {
						this.chargeIds.add(charge.identity);
						this.emitter.emit("worker_charge", charge);
					}
				}
				for (const normalizedEvent of normalizeRpcEvent(event)) {
					this.applyNormalizedEvent(record, normalizedEvent);
				}
			}),
		);
		record.unsubscribers.push(
			client.onError((error) => {
				if (!launchCommitted) {
					// The initial ACK can already be resolved when the same read fails.
					lostBeforeCommit = true;
					return;
				}
				if (record.closing || UNREACHABLE_TERMINAL_STATUSES.has(record.state.status)) return;
				const normalizedEvent: NormalizedWorkerEvent = {
					type: "worker_error",
					outcomeUnknown: error instanceof RpcOutcomeUnknownError,
					error: error.message,
					timestamp: Date.now(),
				};
				this.applyNormalizedEvent(record, normalizedEvent);
			}),
		);

		const exitPromise = handle.waitForExit().then((exitInfo) => {
			if (launchCommitted && this.workers.get(record.workerId) === record) {
				const event = createWorkerExitEvent(exitInfo.code, exitInfo.signal, handle.stderrBuffer, exitInfo.error?.message);
				this.applyNormalizedEvent(record, event);
			} else {
				lostBeforeCommit = true;
			}
			return exitInfo;
		});

		try {
			const state = await waitForAbort(Promise.race([
				this.refreshState(options.workerId),
				exitPromise.then((exitInfo) => {
					throw exitInfo.error ?? new Error("Worker exited before launch completed");
				}),
			]), initialSignal, () => launchAbortError(options.workerId));
			throwIfLaunchAborted(options.workerId, initialSignal);
			if (lostBeforeCommit) throw new Error("Worker transport lost before launch completed");
			if (options.verifyModel) verifySelectedModel(state, options.model);
			sessionId = state.sessionId;
			launchCommitted = true;
			const diagnostic = handle.stderrBuffer.trim();
			if (diagnostic) {
				this.applyNormalizedEvent(record, {
					type: "worker_diagnostic", message: `Startup stderr: ${diagnostic.slice(-400)}`, timestamp: Date.now(),
				});
			}
			this.detectThinkingClamp(record, state);
			return this.snapshot(options.workerId)!;
		} catch (error) {
			// Pi persists thrown tool messages. Never include worker-controlled errors,
			// command arguments, stderr, or nested causes in a public launch failure.
			let reason = "Pi did not complete get_state. Check worker configuration and extensions.";
			if (error instanceof WorkerModelMismatch) reason = error.message;
			else if (launchSignal.aborted) reason = "Launch aborted.";
			else if (watchdog.signal.aborted) reason = dialogTimer
				? "Startup stalled after cancelling an extension dialog. Disable interactive worker extensions."
				: "Initial get_state timed out. Check worker configuration and extensions.";
			else if (error instanceof Error && error.message.includes("ENOENT")) reason = "spawn ENOENT. Check rpc.command and the working directory.";
			for (const off of record.unsubscribers) off();
			record.client.dispose("Worker launch failed");
			this.workers.delete(options.workerId);
			try {
				await this.disposePendingHandleBounded(pending, `launch cleanup for ${options.workerId}`);
			} catch {
				reason += " Process cleanup also failed.";
			}
			throw new Error(`Worker launch failed for ${options.workerId}: ${reason}`);
		} finally {
			clearTimeout(startupTimer);
			clearTimeout(dialogTimer);
		}
	}

	hasWorker(workerId: string): boolean {
		return this.workers.has(workerId);
	}

	getLaunchSnapshot(workerId: string): WorkerLaunchSnapshot | undefined {
		const record = this.workers.get(workerId);
		return record ? {
			...record.launchSnapshot,
			baseArgs: record.launchSnapshot.baseArgs ? [...record.launchSnapshot.baseArgs] : undefined,
			tools: record.launchSnapshot.tools ? [...record.launchSnapshot.tools] : undefined,
			workerExtensions: record.launchSnapshot.workerExtensions ? [...record.launchSnapshot.workerExtensions] : undefined,
		} : undefined;
	}

	async removeWorker(workerId: string): Promise<void> {
		const record = this.workers.get(workerId);
		if (!record) return;
		try {
			await this.finishWorker(record);
		} catch {
			// A failed process cleanup must not prevent retention of observed charges.
		}
		if (this.workers.get(workerId) !== record) return;
		for (const off of record.unsubscribers) off();
		record.client.dispose("Worker removed");
		this.workers.delete(workerId);
	}

	prepareWorkerReuse(workerId: string, task: DelegatedTaskInput): ManagedWorkerRecord {
		const record = this.requireWorker(workerId);
		if (record.closing || !REUSABLE_STATUSES.has(record.state.status)) {
			throw new Error(
				`Worker ${workerId} cannot be reused (status=${record.state.status}). Only idle and waiting_followup workers retain a live RPC session.`,
			);
		}
		rejectPendingDecisionReuse(record.state);
		record.usageRevision++;
		record.verification = undefined;
		record.state.currentTask = structuredClone(task);
		record.state.finalAnswer = undefined;
		record.state.lastToolName = undefined;
		record.state.pendingRelayQuestions = [];
		record.state.lastSummary = undefined;
		record.state.error = undefined;
		record.priorPromptText = "";
		record.textBuffer = "";
		record.pendingTextDelta = "";
		record.pendingTextFlushAt = 0;
		record.finalAnswerStreamOpen = false;
		record.finalAnswerMarkerCarry = "";
		record.activity = [];
		record.pendingToolActivityByCallId = new Map();
		record.assistantChunks = [];
		record.assistantChunkBytes = 0;
		record.assistantNextIndex = 0;
		record.activityNextIndex = 0;
		record.finalSummaryKeys = new Set();
		record.textBufferTruncated = false;
		record.textBufferDroppedBytes = 0;
		record.textBufferDroppedLines = 0;
		this.endSettlement(record);
		record.assistantFailure = undefined;
		// Reuse keeps the same RPC session and launch-time model/thinking flags,
		// so the post-launch clamp comparison remains valid for the reused task.
		return this.snapshot(workerId)!;
	}

	async reuseWorker(workerId: string, message: string, task: DelegatedTaskInput): Promise<void> {
		this.prepareWorkerReuse(workerId, task);
		await this.promptWorker(workerId, message);
	}

	async closeWorker(workerId: string, reason = "Worker closed by operator."): Promise<void> {
		const record = this.requireWorker(workerId);
		if (!REUSABLE_STATUSES.has(record.state.status)) {
			throw new Error(
				`Worker ${workerId} cannot be closed (status=${record.state.status}). Only idle and waiting_followup workers can be closed; running workers need /team-stop.`,
			);
		}
		record.state.error = reason;
		await this.finishWorker(record);
	}

	private endSettlement(record: WorkerRuntimeRecord): void {
		record.awaitingSettlement = false;
		// Retire only the local acknowledgement observer, never the Pi run.
		record.lateWake?.abort();
		record.lateWake = undefined;
	}

	isPlanPromptCurrent(workerId: string): boolean {
		const record = this.workers.get(workerId);
		return !!record && !record.closing && record.planPromptGeneration === record.promptGeneration;
	}

	async promptWorker(workerId: string, message: string, signal?: AbortSignal, planPrompt = false, relayId?: string): Promise<void> {
		if (signal?.aborted) throw signal.reason;
		const record = this.requireMessageableWorker(workerId);
		if (relayId !== undefined) this.requirePendingRelay(record, relayId);
		const wasAwaitingSettlement = record.awaitingSettlement;
		if (!wasAwaitingSettlement) {
			this.flushPendingText(record);
			if (record.textBuffer) appendTranscriptText(record, "\n");
			record.priorPromptText += record.textBuffer;
			record.textBuffer = "";
			record.state.finalAnswer = undefined;
			record.finalSummaryKeys.clear();
			record.verification = undefined;
			record.promptGeneration++;
			// Bind before emitting running: settlement listeners can wake this task again before the scheduler runs.
			if (planPrompt) record.planPromptGeneration = record.promptGeneration;
			record.usageRevision++;
			// Targeted wakes continue the decision set, including already answered siblings.
			if (relayId === undefined) record.relayReferences.clear();
			record.finalAnswerStreamOpen = false;
			record.finalAnswerMarkerCarry = "";
			record.assistantFailure = undefined;
		}
		record.awaitingSettlement = true;
		record.state.status = "running";
		record.state.lastEventAt = Date.now();
		record.state.lastSummary = buildSummary(record.state, record.textBuffer);
		this.emitter.emit("event", this.snapshot(workerId), { type: "worker_running", timestamp: record.state.lastEventAt });
		if (!signal || wasAwaitingSettlement) return this.sendPrompt(record, message, wasAwaitingSettlement, signal);

		// Bound the broadcast receipt, not the fresh prompt's lifecycle. Pi sends
		// no settlement for handled or rejected input, so keep its ID observable.
		const observer = new AbortController();
		const generation = record.promptGeneration;
		const outcome = this.sendPrompt(record, message, false, observer.signal).finally(() => {
			if (record.lateWake === observer) record.lateWake = undefined;
		});
		return waitForAbort(outcome, signal, () => {
			if (record.awaitingSettlement && record.promptGeneration === generation) record.lateWake = observer;
			else observer.abort();
			return signal.reason;
		});
	}

	private async sendPrompt(record: WorkerRuntimeRecord, message: string, wasAwaitingSettlement: boolean, signal?: AbortSignal): Promise<void> {
		const { workerId, promptGeneration } = record;
		try {
			const disposition = await record.client.prompt(message, { signal });
			if (disposition === "handled" && !wasAwaitingSettlement) {
				throw new Error("Worker prompt was handled by a Pi input extension; no agent run started. Check the worker extensions and delegate again.");
			}
		} catch (error) {
			if (signal?.aborted || !record.awaitingSettlement || record.promptGeneration !== promptGeneration
				|| record.closing || this.workers.get(workerId) !== record) throw error;
			const timestamp = Date.now();
			const errorMessage = error instanceof Error ? error.message : String(error);
			this.endSettlement(record);
			record.state.status = "error";
			record.state.error = errorMessage;
			record.state.lastEventAt = timestamp;
			record.state.lastSummary = buildSummary(record.state, errorMessage);
			this.flushPendingText(record);
			this.appendConsole(record, { ts: timestamp, kind: "error", text: errorMessage });
			this.emitter.emit("event", this.snapshot(workerId), {
				type: "worker_error",
				outcomeUnknown: error instanceof RpcOutcomeUnknownError,
				error: errorMessage,
				timestamp,
			});
			throw error;
		}
	}

	private updateRelays(record: WorkerRuntimeRecord, text: string): void {
		const questions = extractRelayQuestions(text, record.state);
		// Only a genuinely new decision can supersede the current set. A replay
		// may contain just one already-answered member of a larger batch.
		if (questions.every(question => record.relayReferences.has(question.relayId))) return;
		const references = new Map<string, string>();
		const pending = new Map(record.state.pendingRelayQuestions.map(q => [q.relayId, q]));
		record.state.pendingRelayQuestions = questions.flatMap(question => {
			const key = question.relayId;
			const previous = record.relayReferences.get(key);
			if (previous) {
				references.set(key, previous);
				const existing = pending.get(previous);
				return existing ? [existing] : []; // Already answered in this revision.
			}
			const relayId = `${record.workerId}:${question.taskId}:${record.promptGeneration}:${++record.relayRevision}`;
			references.set(key, relayId);
			return [{ ...question, relayId }];
		});
		record.relayReferences = references;
	}

	private requirePendingRelay(record: WorkerRuntimeRecord, relayId: string) {
		const relay = record.state.pendingRelayQuestions.find(q => q.relayId === relayId);
		if (!relay) throw new Error(`Unknown or stale relay for ${record.workerId}.`);
		return relay;
	}

	requestUserDecision(workerId: string, relayId: string): WorkerRuntimeState {
		const record = this.requireMessageableWorker(workerId);
		this.requirePendingRelay(record, relayId).awaitingUser = true;
		return this.snapshot(workerId)!.state;
	}

	acknowledgeRelay(workerId: string, relayId: string, answeredBy: "orchestrator" | "user"): WorkerRuntimeState {
		const record = this.requireWorker(workerId);
		const { state } = record;
		state.pendingRelayQuestions = state.pendingRelayQuestions.filter(q => q.relayId !== relayId);
		if (state.lastSummary) state.lastSummary.relayQuestionCount = state.pendingRelayQuestions.length;
		const ts = Date.now();
		this.appendActivity(record, {
			id: this.nextActivityId(record, "relay_answered", ts), ts, updatedAt: ts,
			actionKind: "status", status: "info", sourceEvent: "relay_answered",
			label: "Decision", summary: `Answered by ${answeredBy} · ${relayId}`,
		});
		return this.snapshot(workerId)!.state;
	}

	async steerWorker(workerId: string, message: string, signal?: AbortSignal): Promise<void> {
		const record = this.requireMessageableWorker(workerId);
		if (await record.client.steer(message, signal) === "handled") {
			throw new Error("A Pi input handler handled the steer; it was not queued for the worker.");
		}
	}

	async followUpWorker(workerId: string, message: string, signal?: AbortSignal): Promise<void> {
		const record = this.requireMessageableWorker(workerId);
		if (await record.client.followUp(message, signal) === "handled") {
			throw new Error("A Pi input handler handled the follow-up; it was not queued for the worker.");
		}
	}

	private requireMessageableWorker(workerId: string): WorkerRuntimeRecord {
		const record = this.requireWorker(workerId);
		if (record.closing || UNREACHABLE_TERMINAL_STATUSES.has(record.state.status)) {
			throw new Error(`Worker ${workerId} cannot receive messages (status=${record.state.status}). Delegate a fresh worker.`);
		}
		return record;
	}

	async abortWorker(workerId: string): Promise<void> {
		const record = this.requireWorker(workerId);
		const timestamp = Date.now();
		// Pi emits agent_settled before the abort RPC response. Establish terminal
		// precedence first so that event cannot expose a transient successful idle.
		this.endSettlement(record);
		record.state.status = "aborted";
		record.state.lastEventAt = timestamp;
		record.state.lastSummary = buildSummary(record.state, record.textBuffer || "Aborted");
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), this.abortTimeoutMs);
		try {
			const signal = controller.signal;
			const cleared = await record.client.clearQueue(signal);
			this.appendConsole(record, {
				ts: Date.now(), kind: "queue",
				text: `Cancelled queued messages: steering=${cleared.steering.length} followUp=${cleared.followUp.length}`,
			});
			await record.client.abort(signal);
		} catch (error) {
			const abortMessage = error instanceof Error ? error.message : String(error);
			let shutdownError: unknown;
			try {
				// TeamManager cannot reach its follow-up shutdown when abort rejects
				// or hangs. Bounded disposal prevents either failure from stranding
				// the cancellation call forever.
				record.closing = true;
				record.cleanup ??= this.disposeHandleBounded(record.handle, `abort cleanup for ${workerId}`, "SIGTERM");
				await record.cleanup;
			} catch (errorDuringShutdown) {
				shutdownError = errorDuringShutdown;
			}
			let shutdownMessage: string | undefined;
			if (shutdownError instanceof Error) shutdownMessage = shutdownError.message;
			else if (shutdownError !== undefined) shutdownMessage = String(shutdownError);
			const detail = shutdownMessage
				? `Abort RPC failed: ${abortMessage}; process shutdown also failed: ${shutdownMessage}`
				: `Abort RPC failed: ${abortMessage}; worker process was terminated`;
			const failedAt = Date.now();
			this.endSettlement(record);
			record.state.status = shutdownMessage ? "error" : "aborted";
			record.state.error = detail;
			record.state.lastEventAt = failedAt;
			record.state.lastSummary = buildSummary(record.state, detail);
			this.appendConsole(record, { ts: failedAt, kind: "error", text: detail });
			this.appendActivity(record, {
				id: this.nextActivityId(record, "worker_error", failedAt),
				ts: failedAt,
				updatedAt: failedAt,
				actionKind: "error",
				status: "error",
				label: "Abort failed",
				summary: trimSummary(detail, 260),
				sourceEvent: "worker_error",
			});
			this.emitter.emit("event", this.snapshot(workerId), {
				type: "worker_error",
				error: detail,
				timestamp: failedAt,
			} satisfies NormalizedWorkerEvent);
			throw new Error(detail, { cause: error });
		} finally {
			clearTimeout(timeout);
		}
	}

	async verifyReuseModel(workerId: string, signal?: AbortSignal) {
		const record = this.requireMessageableWorker(workerId);
		const { promptGeneration, launchSnapshot } = record;
		const taskId = record.state.currentTask?.taskId;
		const deadline = new AbortController();
		const timer = setTimeout(() => deadline.abort(), this.statsTimeoutMs);
		let state: RpcSessionState;
		try {
			// A preflight is not a status refresh: don't publish a stale idle observation.
			state = await record.client.getState(signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal);
		} catch {
			// Even when a broadcast deadline expired, delivery has definitely not started.
			throw new Error("Could not verify the worker model. No prompt was sent.");
		} finally {
			clearTimeout(timer);
		}
		verifySelectedModel(state, launchSnapshot.model);
		// Recheck synchronously at the point of use, after other pending reads or wakes.
		return (relayId?: string) => {
			if (signal?.aborted || state.isStreaming !== false || this.workers.get(workerId) !== record
				|| record.closing || record.awaitingSettlement || !REUSABLE_STATUSES.has(record.state.status)
				|| record.promptGeneration !== promptGeneration || record.state.currentTask?.taskId !== taskId) {
				throw new Error("Worker changed during model verification. No prompt was sent.");
			}
			if (relayId !== undefined) this.requirePendingRelay(record, relayId);
		};
	}

	async refreshState(workerId: string, signal?: AbortSignal): Promise<RpcSessionState> {
		const record = this.requireWorker(workerId);
		const state = await record.client.getState(signal);
		if (this.workers.get(workerId) !== record || record.closing) throw new Error(`Worker ${workerId} is closing`);
		this.applyNormalizedEvent(record, createWorkerStateEvent(state));
		return state;
	}

	private scheduleUsageRefresh(record: WorkerRuntimeRecord): void {
		record.usageRevision++;
		record.usageDirty = true;
		if (record.refreshingUsage || record.closing) return;
		record.refreshingUsage = true;
		// Collapse a burst, but preserve signals received during the RPC for a trailing read.
		queueMicrotask(async () => {
			while (record.usageDirty && !record.closing && this.workers.get(record.workerId) === record) {
				try {
					await this.refreshStats(record.workerId, AbortSignal.timeout(this.statsTimeoutMs));
				} catch {
					// Keep the last observation. Stats must never delay or fail a result.
				}
			}
			record.refreshingUsage = false;
		});
	}

	async refreshStats(workerId: string, signal?: AbortSignal): Promise<RpcSessionStats> {
		const record = this.requireWorker(workerId);
		if (record.closing) throw new Error(`Worker ${workerId} is closing`);
		return this.readStats(record, signal);
	}

	private async readStats(record: WorkerRuntimeRecord, signal?: AbortSignal): Promise<RpcSessionStats> {
		const { workerId } = record;
		record.usageDirty = false;
		const revision = ++record.usageRevision;
		let stats: RpcSessionStats;
		try {
			stats = await record.client.getSessionStats(signal);
		} catch (error) {
			if (!signal?.aborted) throw error;
			const abortError = new Error(`Worker reuse aborted for ${workerId}`, { cause: error });
			abortError.name = "AbortError";
			throw abortError;
		}
		if (signal?.aborted || record.usageRevision !== revision || this.workers.get(workerId) !== record) {
			throw new Error(`Stale usage snapshot for ${workerId}`);
		}
		record.state.usage = this.updateUsage(record.state.usage, stats);
		if (record.closing && stats.cost !== undefined && !record.awaitingSettlement) record.finalUsageRevision = revision;
		this.publishUsage(record);
		return stats;
	}

	private publishUsage(record: WorkerRuntimeRecord): void {
		this.emitter.emit("event", this.snapshot(record.workerId), { type: "worker_usage_updated", timestamp: Date.now() });
	}

	getVerificationRun(workerId: string) {
		const record = this.workers.get(workerId);
		if (!record?.verification || record.awaitingSettlement || record.closing) return undefined;
		if (record.verification.answer !== record.state.finalAnswer) return undefined;
		return buildVerificationRun(record.state, record.verification.id);
	}

	getWorker(workerId: string): ManagedWorkerRecord | undefined {
		return this.snapshot(workerId);
	}

	getWorkerTranscript(workerId: string): string | undefined {
		const record = this.workers.get(workerId);
		if (!record) return undefined;
		const note = transcriptTruncationNote(record);
		const retained = record.priorPromptText + record.textBuffer;
		return note ? `${note}\n${retained}` : retained;
	}

	getWorkerConsole(workerId: string): WorkerConsoleEvent[] | undefined {
		const record = this.workers.get(workerId);
		if (!record) return undefined;
		return record.console.slice();
	}

	getWorkerActivity(workerId: string): WorkerActivityEvent[] | undefined {
		const record = this.workers.get(workerId);
		if (!record) return undefined;
		this.discoverFinalAnswer(record, "worker_text_flush", Date.now());
		return structuredClone(record.activity);
	}

	getAssistantTail(workerId: string, fromIndex?: number): AssistantChunk[] {
		const record = this.workers.get(workerId);
		if (!record) return [];
		if (fromIndex === undefined) return record.assistantChunks.slice();
		return record.assistantChunks.filter((chunk) => chunk.index >= fromIndex);
	}

	onAssistantChunk(listener: (workerId: string, chunk: AssistantChunk) => void): () => void {
		this.emitter.on("assistant_chunk", listener);
		return () => this.emitter.off("assistant_chunk", listener);
	}

	onActivityEvent(listener: (workerId: string, event: WorkerActivityEvent) => void): () => void {
		this.emitter.on("activity_event", listener);
		return () => this.emitter.off("activity_event", listener);
	}

	private appendAssistantChunk(record: WorkerRuntimeRecord, ts: number, text: string): void {
		if (!text) return;
		const chunk: AssistantChunk = { index: record.assistantNextIndex, ts, text };
		record.assistantNextIndex += 1;
		record.assistantChunks.push(chunk);
		record.assistantChunkBytes += Buffer.byteLength(text, "utf8");
		// Keep at least one chunk even if it overshoots the byte cap; otherwise a
		// single oversized delta would self-evict and leave the live tail empty.
		while (
			record.assistantChunks.length > 1
			&& (record.assistantChunks.length > ASSISTANT_BUFFER_CHUNK_CAP
				|| record.assistantChunkBytes > ASSISTANT_BUFFER_BYTE_CAP)
		) {
			const dropped = record.assistantChunks.shift();
			if (!dropped) break;
			record.assistantChunkBytes -= Buffer.byteLength(dropped.text, "utf8");
		}
		this.emitter.emit("assistant_chunk", record.workerId, chunk);
	}

	private appendConsole(record: WorkerRuntimeRecord, event: WorkerConsoleEvent): void {
		record.console.push(event);
		if (record.console.length > CONSOLE_BUFFER_LIMIT) {
			record.console.splice(0, record.console.length - CONSOLE_BUFFER_LIMIT);
		}
	}

	private appendActivity(record: WorkerRuntimeRecord, event: WorkerActivityEvent): void {
		record.activity.push(event);
		if (record.activity.length > ACTIVITY_BUFFER_LIMIT) {
			const pruned = record.activity.splice(0, record.activity.length - ACTIVITY_BUFFER_LIMIT);
			const prunedIds = new Set(pruned.map((item) => item.id));
			for (const [callId, activityId] of record.pendingToolActivityByCallId.entries()) {
				if (prunedIds.has(activityId)) record.pendingToolActivityByCallId.delete(callId);
			}
		}
		this.emitter.emit("activity_event", record.workerId, structuredClone(event));
	}

	private updateActivity(record: WorkerRuntimeRecord, activityId: string, patch: Partial<WorkerActivityEvent>): boolean {
		const activity = record.activity.find((item) => item.id === activityId);
		if (!activity) return false;
		Object.assign(activity, patch);
		this.emitter.emit("activity_event", record.workerId, structuredClone(activity));
		return true;
	}

	private nextActivityId(record: WorkerRuntimeRecord, sourceEvent: WorkerActivityEvent["sourceEvent"], timestamp: number): string {
		const index = record.activityNextIndex;
		record.activityNextIndex += 1;
		return `${record.workerId}:${sourceEvent}:${timestamp}:${index}`;
	}

	private appendFinalSummaryActivity(
		record: WorkerRuntimeRecord,
		sourceEvent: WorkerActivityEvent["sourceEvent"],
		ts: number,
		finalAnswer: string,
	): void {
		const key = finalSummaryKey(finalAnswer);
		if (record.finalSummaryKeys.has(key)) return;
		record.finalSummaryKeys.add(key);
		record.state.finalAnswer = finalAnswer;
		const finalSummary = buildFinalSummary(finalAnswer);
		this.appendActivity(record, {
			id: this.nextActivityId(record, sourceEvent, ts),
			ts,
			updatedAt: ts,
			actionKind: "final_summary",
			status: "completed",
			label: "Final answer",
			summary: finalSummary.summary,
			sourceEvent,
			finalSummaryFields: finalSummary.fields,
		});
	}

	private discoverFinalAnswer(record: WorkerRuntimeRecord, sourceEvent: WorkerActivityEvent["sourceEvent"], ts: number): string | undefined {
		const finalAnswer = extractFinalAnswer(record.pendingTextDelta) ?? extractFinalAnswer(record.textBuffer);
		if (!finalAnswer) return undefined;
		this.appendFinalSummaryActivity(record, sourceEvent, ts, finalAnswer);
		return finalAnswer;
	}

	private flushPendingText(record: WorkerRuntimeRecord): void {
		if (!record.pendingTextDelta) return;
		const ts = record.pendingTextFlushAt || Date.now();
		const pendingText = record.pendingTextDelta;
		const text = trimSummary(pendingText, 400);
		this.appendConsole(record, {
			ts,
			kind: "assistant_text",
			text,
		});
		const finalAnswer = this.discoverFinalAnswer(record, "worker_text_flush", ts);
		if (!finalAnswer && !record.finalAnswerStreamOpen && !record.finalAnswerMarkerCarry && !/<final[_\s-]?answer\b|<\/final[_\s-]?answer>/i.test(pendingText)) {
			this.appendActivity(record, {
				id: this.nextActivityId(record, "worker_text_flush", ts),
				ts,
				updatedAt: ts,
				actionKind: "process",
				status: "info",
				label: "Thinking",
				summary: trimSummary(text, 260),
				sourceEvent: "worker_text_flush",
			});
		}
		record.pendingTextDelta = "";
		record.pendingTextFlushAt = 0;
	}

	listWorkers(): ManagedWorkerRecord[] {
		return Array.from(this.workers.keys())
			.map((workerId) => this.snapshot(workerId))
			.filter((worker): worker is ManagedWorkerRecord => worker !== undefined);
	}

	async shutdownWorker(workerId: string, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
		await this.finishWorker(this.requireWorker(workerId), signal);
	}

	private finishWorker(record: WorkerRuntimeRecord, signal?: NodeJS.Signals): Promise<void> {
		// Wrapper exit ends RPC, not ownership of the worker process group.
		record.closing = true;
		return record.cleanup ??= this.reconcileAndDispose(record, signal);
	}

	private async reconcileAndDispose(record: WorkerRuntimeRecord, signal?: NodeJS.Signals): Promise<void> {
		// Supersede any pre-close snapshot. A late usage entry gets one trailing
		// read under the same deadline, never a new timeout per signal.
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), Math.min(250, this.statsTimeoutMs));
		try {
			for (let attempt = 0; attempt < 2 && !record.exited && !controller.signal.aborted; attempt++) {
				try {
					await this.readStats(record, controller.signal);
				} catch {
					// A missing final observation is marked below, not a cleanup failure.
				}
				if (!record.usageDirty) break;
			}
		} finally {
			clearTimeout(timer);
		}
		try {
			if (!record.exited && record.finalUsageRevision !== record.usageRevision) {
				record.state.usage.bestEffort = true;
				this.publishUsage(record);
			}
		} finally {
			await this.disposeHandleBounded(record.handle, `worker cleanup for ${record.workerId}`, signal);
		}
	}

	dispose(): Promise<void> {
		if (!this.disposePromise) {
			this.disposed = true;
			this.disposePromise = this.disposeAll();
		}
		return this.disposePromise;
	}

	private async disposeAll(): Promise<void> {
		const pending = Array.from(this.pendingLaunches.values());
		for (const launch of pending) {
			launch.cancelled = true;
			launch.abortController.abort();
		}
		const pendingHandles = new Set(
			pending.flatMap((launch) => launch.handle ? [launch.handle] : []),
		);
		for (const record of this.workers.values()) record.closing = true;

		const cleanupAttempts: Promise<void>[] = pending.map((launch) =>
			this.disposePendingHandleBounded(launch, "pending launch cleanup"));
		for (const record of this.workers.values()) {
			if (pendingHandles.has(record.handle)) continue;
			cleanupAttempts.push(this.finishWorker(record));
		}
		const launchSettlements = pending.flatMap((launch) => launch.promise ? [launch.promise] : []);
		const results = await Promise.allSettled([...cleanupAttempts, ...launchSettlements]);
		const cleanupFailures = results
			.slice(0, cleanupAttempts.length)
			.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
		if (cleanupFailures.length > 0) {
			throw new AggregateError(cleanupFailures, `WorkerManager disposal failed for ${cleanupFailures.length} cleanup attempt(s)`);
		}
	}

	private disposePendingHandleBounded(pending: PendingWorkerLaunch, label: string): Promise<void> {
		if (!pending.disposePromise) {
			pending.disposePromise = pending.handle
				? this.disposeHandleBounded(pending.handle, label, "SIGTERM")
				: Promise.resolve();
		}
		return pending.disposePromise;
	}

	private async disposeHandleBounded(
		handle: WorkerProcessHandle,
		label: string,
		signal?: NodeJS.Signals,
	): Promise<void> {
		await this.withDeadline(handle.dispose(signal), this.handleDisposeTimeoutMs, label);
	}

	private async withDeadline<T>(operation: Promise<T>, timeoutMs: number, label: string): Promise<T> {
		const { promise: timeout, reject } = createDeferred<never>();
		const timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
		try {
			return await Promise.race([operation, timeout]);
		} finally {
			clearTimeout(timer);
		}
	}

	private applyNormalizedEvent(record: WorkerRuntimeRecord, event: NormalizedWorkerEvent): void {
		if (
			UNREACHABLE_TERMINAL_STATUSES.has(record.state.status)
			&& (
				event.type === "worker_started"
				|| event.type === "worker_running"
				|| event.type === "worker_queue_updated"
			)
		) {
			return;
		}
		if (
			UNREACHABLE_TERMINAL_STATUSES.has(record.state.status)
			&& record.state.status !== "aborted"
			&& (
				event.type === "worker_text_delta"
				|| event.type === "worker_message"
				|| event.type === "worker_tool_started"
				|| event.type === "worker_tool_finished"
				|| event.type === "worker_agent_end"
			)
		) {
			return;
		}
		if (
			event.type === "worker_settled"
			&& (!record.awaitingSettlement || UNREACHABLE_TERMINAL_STATUSES.has(record.state.status))
		) {
			return;
		}
		if (
			(
				event.type === "worker_summarization_retry_scheduled"
				|| event.type === "worker_summarization_retry_attempt_started"
				|| event.type === "worker_summarization_retry_finished"
				|| event.type === "worker_compaction_started"
				|| event.type === "worker_compaction_finished"
				|| event.type === "worker_retry_started"
				|| event.type === "worker_retry_finished"
			)
			&& (!record.awaitingSettlement || UNREACHABLE_TERMINAL_STATUSES.has(record.state.status))
		) {
			return;
		}

		if (event.type === "worker_usage_entry") {
			this.scheduleUsageRefresh(record);
			return;
		}
		if (event.type !== "worker_state") {
			record.state.lastEventAt = event.timestamp;
		}

		switch (event.type) {
			case "worker_started":
			case "worker_running":
				if (UNREACHABLE_TERMINAL_STATUSES.has(record.state.status)) break;
				record.usageRevision++;
				record.verification = undefined;
				record.awaitingSettlement = true;
				record.state.status = "running";
				this.flushPendingText(record);
				this.appendConsole(record, { ts: event.timestamp, kind: "status", text: "running" });
				this.appendActivity(record, {
					id: this.nextActivityId(record, event.type, event.timestamp),
					ts: event.timestamp,
					updatedAt: event.timestamp,
					actionKind: "status",
					status: "info",
					label: "Worker running",
					summary: "running",
					sourceEvent: event.type,
				});
				break;
			case "worker_text_delta":
				trackFinalAnswerStream(record, event.delta);
				appendTranscriptText(record, event.delta);
				if (!UNREACHABLE_TERMINAL_STATUSES.has(record.state.status)) record.state.status = "running";
				record.state.lastSummary = buildSummary(record.state, record.textBuffer);
				record.pendingTextDelta += event.delta;
				record.pendingTextFlushAt = record.pendingTextFlushAt || event.timestamp;
				if (event.timestamp - record.pendingTextFlushAt >= ASSISTANT_TEXT_BATCH_MS || record.pendingTextDelta.length > 320) {
					this.flushPendingText(record);
				}
				this.appendAssistantChunk(record, event.timestamp, event.delta);
				break;
			case "worker_message": {
				if (event.message.role !== "assistant") break;
				this.flushPendingText(record);
				record.finalAnswerStreamOpen = false;
				record.finalAnswerMarkerCarry = "";
				const reason = event.message.stopReason;
				record.assistantFailure = undefined;
				if (reason === "error" || reason === "aborted" || reason === "length") {
					const fallback = reason === "length"
						? "Worker output reached the model limit; the result is incomplete."
						: `Worker response ${reason === "aborted" ? "was aborted" : "failed"}.`;
					record.assistantFailure = {
						status: reason === "aborted" ? "aborted" : "error",
						message: typeof event.message.errorMessage === "string" && event.message.errorMessage.trim()
							? trimSummary(event.message.errorMessage, 600) : fallback,
					};
				}
				record.verification = undefined;
				const assistantText = extractAssistantText(event.message);
				if (assistantText) {
					const finalAnswer = extractFinalAnswer(assistantText);
					const requireCanonical = record.state.currentTask?.reviewStep || record.planPromptGeneration === record.promptGeneration;
					const canonicalResult = !requireCanonical || (assistantText.trim().startsWith("<final_answer>")
						&& assistantText.trim().endsWith("</final_answer>") && assistantText.match(/<\/?final[_\s-]?answer>/gi)?.length === 2);
					if (record.awaitingSettlement && canonicalResult && finalAnswer && finalAnswer.length <= 65536 && !record.assistantFailure && reason !== "toolUse") {
						record.verification = { id: randomUUID(), answer: finalAnswer };
					}
					setTranscriptText(record, finalAnswer ?? assistantText);
					if (!UNREACHABLE_TERMINAL_STATUSES.has(record.state.status)) {
						this.updateRelays(record, assistantText);
					}
					record.state.lastSummary = buildSummary(record.state, assistantText);
					this.appendConsole(record, {
						ts: event.timestamp,
						kind: "assistant_message",
						text: trimSummary(finalAnswer ?? assistantText, 600),
					});
					if (finalAnswer) {
						this.appendFinalSummaryActivity(record, event.type, event.timestamp, finalAnswer);
					} else {
						this.appendActivity(record, {
							id: this.nextActivityId(record, event.type, event.timestamp),
							ts: event.timestamp,
							updatedAt: event.timestamp,
							actionKind: "process",
							status: "info",
							label: "Assistant message",
							summary: trimSummary(assistantText, 260),
							sourceEvent: event.type,
						});
					}
				}
				const messageUsage = event.message.usage as Record<string, unknown> | undefined;
				if (messageUsage) {
					record.usageRevision++;
					if (record.closing) record.usageDirty = true;
					record.state.usage.inputTokens += Number(messageUsage.input ?? 0);
					record.state.usage.outputTokens += Number(messageUsage.output ?? 0);
					record.state.usage.cacheReadTokens += Number(messageUsage.cacheRead ?? 0);
					record.state.usage.cacheWriteTokens += Number(messageUsage.cacheWrite ?? 0);
					record.state.usage.contextTokens = Number(messageUsage.totalTokens ?? 0) || undefined;
					const cost = messageUsage.cost as Record<string, unknown> | undefined;
					record.state.usage.costUsd += Number(cost?.total ?? 0);
					record.state.usage.turns += 1;
				}
				break;
			}
			case "worker_tool_started": {
				if (!UNREACHABLE_TERMINAL_STATUSES.has(record.state.status)) record.state.status = "running";
				record.state.lastToolName = event.toolName;
				record.state.lastSummary = buildSummary(record.state, record.textBuffer);
				this.flushPendingText(record);
				this.appendConsole(record, {
					ts: event.timestamp,
					kind: "tool_start",
					text: `${event.toolName} ${snippet(event.args, 180)}`.trim(),
				});
				const command = extractCommand(event.args);
				const isCommand = event.toolName === "bash" || event.toolName === "shell" || command !== undefined;
				const activityId = this.nextActivityId(record, event.type, event.timestamp);
				if (event.toolCallId) record.pendingToolActivityByCallId.set(event.toolCallId, activityId);
				this.appendActivity(record, {
					id: activityId,
					ts: event.timestamp,
					updatedAt: event.timestamp,
					actionKind: isCommand ? "command" : "tool",
					status: "started",
					label: isCommand ? `Ran ${command ?? event.toolName}` : `Used ${event.toolName || "tool"}`,
					summary: command ? trimSummary(command, 220) : summarizeToolArgs(event.toolName, event.args),
					toolName: event.toolName,
					...(command ? { command } : {}),
					sourceEvent: event.type,
					toolCallId: event.toolCallId || undefined,
				});
				break;
			}
			case "worker_tool_finished": {
				record.state.lastToolName = event.toolName;
				record.state.lastSummary = buildSummary(record.state, record.textBuffer);
				this.appendConsole(record, {
					ts: event.timestamp,
					kind: "tool_end",
					text: `${event.toolName}${event.isError ? " [error]" : ""} → ${snippet(extractResultText(event.result), 260)}`,
				});
				const resultText = extractResultText(event.result);
				const output = buildOutputSnippet(resultText);
				const pendingId = event.toolCallId ? record.pendingToolActivityByCallId.get(event.toolCallId) : undefined;
				if (pendingId) {
					record.pendingToolActivityByCallId.delete(event.toolCallId);
					const patched = this.updateActivity(record, pendingId, {
						updatedAt: event.timestamp,
						status: event.isError ? "error" : "completed",
						toolName: event.toolName,
						durationMs: event.durationMs,
						...(output.snippet ? { outputSnippet: output.snippet } : {}),
						...(output.hiddenLineCount > 0 ? { hiddenLineCount: output.hiddenLineCount } : {}),
						sourceEvent: event.type,
					});
					if (patched) break;
				}
				{
					this.appendActivity(record, {
						id: this.nextActivityId(record, event.type, event.timestamp),
						ts: event.timestamp,
						updatedAt: event.timestamp,
						actionKind: "tool",
						status: event.isError ? "error" : "completed",
						label: `${event.toolName || "Tool"} finished`,
						toolName: event.toolName,
						durationMs: event.durationMs,
						...(output.snippet ? { outputSnippet: output.snippet } : {}),
						...(output.hiddenLineCount > 0 ? { hiddenLineCount: output.hiddenLineCount } : {}),
						sourceEvent: event.type,
						toolCallId: event.toolCallId || undefined,
					});
				}
				break;
			}
			case "worker_queue_updated":
				record.state.lastSummary = buildSummary(record.state, record.textBuffer);
				if (event.steering.length > 0 || event.followUp.length > 0) {
					this.appendConsole(record, {
						ts: event.timestamp,
						kind: "queue",
						text: `steering=${event.steering.length} followUp=${event.followUp.length}`,
					});
					this.appendActivity(record, {
						id: this.nextActivityId(record, event.type, event.timestamp),
						ts: event.timestamp,
						updatedAt: event.timestamp,
						actionKind: "queue",
						status: "info",
						label: "Messages queued",
						summary: `steering=${event.steering.length} followUp=${event.followUp.length}`,
						sourceEvent: event.type,
					});
				}
				break;
			case "worker_agent_end":
				this.flushPendingText(record);
				record.state.lastSummary = buildSummary(record.state, record.textBuffer);
				break;
			case "worker_compaction_started":
			case "worker_compaction_finished": {
				const started = event.type === "worker_compaction_started";
				let label = started ? "Compaction started" : "Compaction finished";
				if (event.aborted) label = "Compaction aborted";
				else if (event.errorMessage) label = "Compaction failed";
				const summary = [
					event.reason ? `reason=${event.reason}` : undefined,
					event.willRetry ? "Pi will retry" : undefined,
					event.errorMessage ? trimSummary(event.errorMessage, 260) : undefined,
				].filter(Boolean).join("; ");
				this.appendConsole(record, { ts: event.timestamp, kind: "status", text: `${label}: ${summary}` });
				this.appendActivity(record, {
					id: this.nextActivityId(record, event.type, event.timestamp),
					ts: event.timestamp, updatedAt: event.timestamp,
					actionKind: "process", status: event.errorMessage ? "error" : "info",
					label, summary, sourceEvent: event.type,
				});
				break;
			}
			case "worker_retry_started":
			case "worker_retry_finished": {
				const started = event.type === "worker_retry_started";
				const label = started ? "Provider retry scheduled" : "Provider retry finished";
				const summary = [
					event.attempt !== undefined ? `attempt ${event.attempt}${event.maxAttempts !== undefined ? `/${event.maxAttempts}` : ""}` : undefined,
					event.delayMs !== undefined ? `delay ${event.delayMs}ms` : undefined,
					event.errorMessage ? trimSummary(event.errorMessage, 260) : undefined,
					started ? undefined : "awaiting Pi settlement",
				].filter(Boolean).join("; ");
				this.appendConsole(record, { ts: event.timestamp, kind: "status", text: `${label}: ${summary}` });
				this.appendActivity(record, {
					id: this.nextActivityId(record, event.type, event.timestamp),
					ts: event.timestamp, updatedAt: event.timestamp,
					actionKind: "process", status: !started && !event.success ? "error" : "info",
					label, summary, sourceEvent: event.type,
				});
				break;
			}
			case "worker_summarization_retry_scheduled": {
				const details: string[] = [];
				if (event.attempt !== undefined && event.maxAttempts !== undefined) {
					details.push(`attempt ${event.attempt}/${event.maxAttempts}`);
				} else if (event.attempt !== undefined) {
					details.push(`attempt ${event.attempt}`);
				}
				if (event.delayMs !== undefined) details.push(`delay ${event.delayMs}ms`);
				if (event.errorMessage) details.push(trimSummary(event.errorMessage, 160));
				const summary = details.join(" · ") || "awaiting retry";
				this.appendConsole(record, { ts: event.timestamp, kind: "status", text: `summarization retry scheduled: ${summary}` });
				this.appendActivity(record, {
					id: this.nextActivityId(record, event.type, event.timestamp),
					ts: event.timestamp,
					updatedAt: event.timestamp,
					actionKind: "process",
					status: "info",
					label: "Summarization retry scheduled",
					summary,
					sourceEvent: event.type,
				});
				break;
			}
			case "worker_summarization_retry_attempt_started": {
				const label = event.source === "compaction"
					? "Compaction retry started"
					: event.source === "branchSummary"
						? "Branch summary retry started"
						: "Summarization retry started";
				const summary = event.reason ? `reason=${event.reason}` : "retry attempt started";
				this.appendConsole(record, { ts: event.timestamp, kind: "status", text: `${label}: ${summary}` });
				this.appendActivity(record, {
					id: this.nextActivityId(record, event.type, event.timestamp),
					ts: event.timestamp,
					updatedAt: event.timestamp,
					actionKind: "process",
					status: "info",
					label,
					summary,
					sourceEvent: event.type,
				});
				break;
			}
			case "worker_summarization_retry_finished":
				this.appendConsole(record, { ts: event.timestamp, kind: "status", text: "summarization retry loop finished; awaiting Pi settlement" });
				this.appendActivity(record, {
					id: this.nextActivityId(record, event.type, event.timestamp),
					ts: event.timestamp,
					updatedAt: event.timestamp,
					actionKind: "process",
					status: "info",
					label: "Summarization retry finished",
					summary: "retry loop ended; awaiting Pi settlement",
					sourceEvent: event.type,
				});
				break;
			case "worker_settled":
				this.endSettlement(record);
				this.scheduleUsageRefresh(record);
				record.state.status = event.aborted ? "aborted" : record.assistantFailure?.status ?? "idle";
				record.state.error = event.aborted ? "Worker run was aborted." : record.assistantFailure?.message;
				record.state.lastSummary = buildSummary(record.state, record.state.error ?? record.textBuffer);
				this.flushPendingText(record);
				this.appendConsole(record, { ts: event.timestamp, kind: "status", text: record.state.error ?? record.state.status });
				this.appendActivity(record, {
					id: this.nextActivityId(record, event.type, event.timestamp),
					ts: event.timestamp,
					updatedAt: event.timestamp,
					actionKind: "status",
					status: record.state.status === "idle" ? "info" : "error",
					label: `Worker ${record.state.status}`,
					summary: record.state.error ?? record.state.status,
					sourceEvent: event.type,
				});
				break;
			case "worker_diagnostic":
				this.appendConsole(record, { ts: event.timestamp, kind: "status", text: event.message });
				this.appendActivity(record, {
					id: this.nextActivityId(record, event.type, event.timestamp),
					ts: event.timestamp, updatedAt: event.timestamp, actionKind: "status", status: "info",
					label: "Worker diagnostic", summary: trimSummary(event.message, 260), sourceEvent: event.type,
				});
				break;
			case "worker_extension_error":
				// Pi extension errors are diagnostic-only. They must not clear the
				// settlement guard or terminate an otherwise live RPC session. Once a
				// worker is unreachable, its terminal cause and summary are authoritative;
				// keep the late diagnostic visible without replacing either one.
				if (!UNREACHABLE_TERMINAL_STATUSES.has(record.state.status)) {
					record.state.error = event.error;
				}
				this.appendConsole(record, { ts: event.timestamp, kind: "error", text: event.error });
				this.appendActivity(record, {
					id: this.nextActivityId(record, event.type, event.timestamp),
					ts: event.timestamp,
					updatedAt: event.timestamp,
					actionKind: "error",
					status: "error",
					label: "Extension error",
					summary: trimSummary(event.error, 260),
					sourceEvent: event.type,
				});
				break;
			case "worker_error":
				this.endSettlement(record);
				record.state.status = "error";
				record.state.error = event.error;
				record.state.lastSummary = buildSummary(record.state, event.error);
				this.flushPendingText(record);
				this.appendConsole(record, { ts: event.timestamp, kind: "error", text: event.error });
				this.appendActivity(record, {
					id: this.nextActivityId(record, event.type, event.timestamp),
					ts: event.timestamp,
					updatedAt: event.timestamp,
					actionKind: "error",
					status: "error",
					label: "Worker error",
					summary: trimSummary(event.error, 260),
					sourceEvent: event.type,
				});
				break;
			case "worker_state": {
				if (isThinkingLevel(event.state.thinkingLevel)) {
					record.state.effectiveThinkingLevel = event.state.thinkingLevel;
				}
				if (record.state.status === "starting" && !event.state.isStreaming) {
					break;
				}
				if (UNREACHABLE_TERMINAL_STATUSES.has(record.state.status)) {
					break;
				}
				const previousStatus = record.state.status;
				record.state.status = record.awaitingSettlement && !event.state.isStreaming
					? "running"
					: deriveStatusFromSessionState(event.state);
				if (record.state.status !== previousStatus) {
					record.state.lastEventAt = event.timestamp;
				}
				record.state.lastSummary = buildSummary(record.state, record.textBuffer);
				break;
			}
			case "thinking_clamped":
				break;
			case "worker_exit": {
				record.exited = true;
				if (record.finalUsageRevision !== record.usageRevision || event.signal !== null || event.error || event.code) {
					record.state.usage.bestEffort = true;
				}
				record.usageRevision++;
				record.usageDirty = false;
				this.endSettlement(record);
				const preserveTerminalStatus = UNREACHABLE_TERMINAL_STATUSES.has(record.state.status);
				if (!preserveTerminalStatus) {
					if (record.closing) {
						record.state.status = "exited";
					} else if (event.error) {
						record.state.status = "error";
						record.state.error = event.error;
					} else {
						record.state.status = event.signal === "SIGTERM" ? "aborted" : "exited";
						if (event.code && event.code !== 0) {
							record.state.status = "error";
							record.state.error = `Worker exited with code ${event.code}`;
						}
					}
					record.state.lastSummary = buildSummary(record.state, record.textBuffer || "Worker exited");
				}
				this.flushPendingText(record);
				this.appendConsole(record, {
					ts: event.timestamp,
					kind: "exit",
					text: `status=${record.state.status}${event.code !== null ? ` code=${event.code}` : ""}${event.signal ? ` signal=${event.signal}` : ""}`,
				});
				this.appendActivity(record, {
					id: this.nextActivityId(record, event.type, event.timestamp),
					ts: event.timestamp,
					updatedAt: event.timestamp,
					actionKind: "exit",
					status: record.state.status === "error" ? "error" : "completed",
					label: "Worker exited",
					summary: `status=${record.state.status}${event.code !== null ? ` code=${event.code}` : ""}${event.signal ? ` signal=${event.signal}` : ""}`,
					sourceEvent: event.type,
				});
				record.client.dispose(`Worker exited: ${event.code ?? "signal"}`);
				break;
			}
		}

		this.emitter.emit("event", this.snapshot(record.workerId), event);
	}


	private detectThinkingClamp(record: WorkerRuntimeRecord, state: RpcSessionState): void {
		if (!isThinkingLevel(state.thinkingLevel)) return;
		record.state.effectiveThinkingLevel = state.thinkingLevel;
		if (record.requestedThinkingLevel === record.state.effectiveThinkingLevel) return;

		record.thinkingClamped = true;
		this.applyNormalizedEvent(
			record,
			createThinkingClampedEvent({
				workerId: record.workerId,
				profileName: record.state.profileName,
				modelLabel: record.launchSnapshot.model ?? "default",
				requested: record.requestedThinkingLevel,
				effective: record.state.effectiveThinkingLevel,
			}),
		);
	}

	private updateUsage(current: WorkerUsageStats, stats: RpcSessionStats): WorkerUsageStats {
		const tokens = stats.tokens;
		for (const value of [stats.assistantMessages, stats.cost, tokens?.input, tokens?.output, tokens?.cacheRead, tokens?.cacheWrite]) {
			if (value !== undefined && (!Number.isFinite(value) || value < 0)) throw new Error("Invalid Pi usage snapshot");
		}
		const contextUsage = stats.contextUsage;
		const contextTokens = contextUsage ? finiteNumber(contextUsage.tokens) : current.contextTokens;
		const contextWindow = contextUsage ? finiteNumber(contextUsage.contextWindow) : undefined;
		const contextPercent = contextUsage ? finiteNumber(contextUsage.percent) : undefined;
		const contextRemainingTokens = contextUsage
			? contextTokens !== undefined && contextWindow !== undefined
				? Math.max(0, contextWindow - contextTokens)
				: undefined
			: undefined;

		return {
			turns: stats.assistantMessages ?? current.turns,
			inputTokens: tokens?.input ?? current.inputTokens,
			outputTokens: tokens?.output ?? current.outputTokens,
			cacheReadTokens: tokens?.cacheRead ?? current.cacheReadTokens,
			cacheWriteTokens: tokens?.cacheWrite ?? current.cacheWriteTokens,
			costUsd: stats.cost ?? current.costUsd,
			contextTokens,
			contextWindow,
			contextPercent,
			contextRemainingTokens,
		};
	}

	private assertSupportedWorkerVersion(version: PiVersionProbeResult, workerId: string): void {
		if (!version.supported) {
			const detail = `Version check failed. RPC workers require Pi ${MINIMUM_WORKER_PI_VERSION} or newer. Check rpc.command.`;
			throw new Error(`Worker launch failed for ${workerId}: ${detail}`);
		}
	}

	private requireWorker(workerId: string): WorkerRuntimeRecord {
		const worker = this.workers.get(workerId);
		if (!worker) {
			throw new Error(`Unknown worker: ${workerId}`);
		}
		return worker;
	}

	private snapshot(workerId: string): ManagedWorkerRecord | undefined {
		const record = this.workers.get(workerId);
		if (!record) return undefined;
		return {
			workerId: record.workerId,
			client: record.client,
			handle: record.handle,
			state: structuredClone(record.state),
		};
	}
}

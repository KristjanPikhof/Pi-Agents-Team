import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { DEFAULT_HANDLE_DISPOSE_TIMEOUT_MS, WorkerManager } from "../../src/runtime/worker-manager";
import { WORKER_PROCESS_DISPOSE_MAX_MS, type ExitInfo, type WorkerProcessHandle, type WorkerTransport } from "../../src/runtime/worker-process";
import type { PiVersionProbeResult } from "../../src/runtime/pi-version";
import { createDefaultTeamState } from "../../src/config";
import { buildTeamWidgetLines } from "../../src/ui/status-widget";
import { stripAnsi } from "../../src/ui/theme";
import type { WorkerStatus } from "../../src/types";
import { MockWorkerHandle, MockWorkerTransport, waitForMicrotasks } from "./test-helpers";

function setRuntimeStatus(
	manager: WorkerManager,
	workerId: string,
	status: WorkerStatus,
	lastEventAt: number,
): void {
	const record = (manager as unknown as {
		workers: Map<string, { state: { status: WorkerStatus; lastEventAt: number; error?: string } }>;
	}).workers.get(workerId);
	assert.ok(record, `expected runtime record for ${workerId}`);
	record.state.status = status;
	record.state.lastEventAt = lastEventAt;
	if (status === "error") record.state.error = "stale failure";
}

function taskInput(taskId: string, title: string, profileName = "reviewer") {
	return {
		taskId,
		title,
		goal: title,
		requestedBy: "orchestrator" as const,
		profileName,
		cwd: process.cwd(),
		contextHints: [],
		createdAt: Date.now(),
	};
}

async function launchRuntimeTestWorker(workerId: string, transport: MockWorkerTransport): Promise<WorkerManager> {
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));
	await manager.launchWorker({
		workerId,
		profileName: "reviewer",
		task: taskInput(`task-${workerId}`, `Lifecycle ${workerId}`),
		cwd: process.cwd(),
		tools: ["read"],
		extensionMode: "worker-minimal",
	});
	return manager;
}

test("verification requires settled canonical output and ignores tool and prose success claims", async () => {
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));
	const task = { ...taskInput("t", "verify"), requiredChecks: ["test", "lint"] };
	await manager.launchWorker({ workerId: "w", profileName: "reviewer", task, cwd: task.cwd, tools: ["read"], extensionMode: "worker-minimal" });
	const evidence = () => manager.getVerificationRun("w");
	try {
		await manager.promptWorker("w", "go");
		transport.writeEvent({ type: "tool_execution_end", toolName: "bash", isError: false, result: { structuredContent: { exit_code: 0 } } });
		transport.completePrompt("<final_answer>files_changed:\n- a\nverification:\n- test passed\nconfirmed_findings:\n- P1\nnext: retry</final_answer>");
		await waitForMicrotasks();
		assert.equal(evidence(), undefined);
		transport.writeEvent({ type: "agent_settled" });
		await waitForMicrotasks();
		const run = evidence()!;
		assert.deepEqual(run.reported, { changedFiles: ["a"], verification: ["test passed"], findings: ["P1"], nextAction: "retry" });
		assert.deepEqual(run.checks, task.requiredChecks.map(required => ({ required, status: "not-run" })));
		assert.equal(evidence()?.runId, run.runId);
		assert.ok(!JSON.stringify(manager.getWorker("w")).includes(run.runId));
		for (const answer of ["no block", `<final_answer>${"x".repeat(65537)}</final_answer>`]) {
			await manager.promptWorker("w", "retry");
			transport.completePrompt(answer);
			transport.writeEvent({ type: "agent_settled" });
			await waitForMicrotasks();
			assert.equal(evidence(), undefined);
		}
	} finally {
		await manager.dispose();
	}
});

test("cancelled settlement beats successful output and does not emit idle", async () => {
	for (const withOutput of [false, true]) {
		const transport = new MockWorkerTransport({ autoCompletePrompt: false });
		const manager = await launchRuntimeTestWorker("cancelled", transport);
		const statuses: string[] = [];
		manager.onEvent((worker) => statuses.push(worker.state.status));
		try {
			await manager.promptWorker("cancelled", "Work");
			if (withOutput) transport.completePrompt("<final_answer>Partial result</final_answer>");
			transport.writeEvent({ type: "agent_settled", aborted: true });
			transport.writeEvent({ type: "agent_settled", aborted: false });
			await waitForMicrotasks();
			assert.equal(manager.getWorker("cancelled")?.state.status, "aborted");
			assert.equal(manager.getVerificationRun("cancelled"), undefined);
			assert.match(manager.getWorker("cancelled")?.state.error ?? "", /aborted/);
			assert.ok(!statuses.includes("idle"));
			assert.throws(() => manager.prepareWorkerReuse("cancelled", taskInput("retry", "Retry")), /cannot be reused/);
		} finally {
			await manager.dispose();
		}
	}
});

test("handled prompts fail promptly instead of waiting for a run that never starts", async () => {
	const transport = new MockWorkerTransport({ promptDisposition: "handled" });
	const manager = await launchRuntimeTestWorker("handled", transport);
	try {
		await assert.rejects(manager.promptWorker("handled", "Work"), /handled by a Pi input extension/);
		await manager.refreshState("handled");
		assert.equal(manager.getWorker("handled")?.state.status, "error");
	} finally {
		await manager.dispose();
	}
});

test("tool activity keeps Pi's execution duration for paired and unpaired results", async () => {
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const manager = await launchRuntimeTestWorker("duration", transport);
	try {
		await manager.promptWorker("duration", "Work");
		transport.writeEvent({ type: "tool_execution_start", toolCallId: "paired", toolName: "bash", args: { command: "pwd" } });
		for (const toolCallId of ["paired", "unpaired"]) {
			transport.writeEvent({ type: "tool_execution_end", toolCallId, toolName: "bash", result: {}, durationMs: 1250 });
		}
		await waitForMicrotasks();
		const activity = manager.getWorkerActivity("duration")?.filter((event) => event.sourceEvent === "worker_tool_finished");
		assert.deepEqual(activity?.map((event) => event.durationMs), [1250, 1250]);
	} finally {
		await manager.dispose();
	}
});

class FailingLaunchTransport extends EventEmitter implements WorkerTransport {
	readonly stdin = new Writable({
		write(_chunk, _encoding, callback) {
			callback(new Error("spawn ENOENT"));
		},
	});
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
	readonly pid = undefined;

	constructor() {
		super();
		this.stdin.on("error", () => {
			// Expected for this launch-failure test double.
		});
	}

	kill(): boolean {
		queueMicrotask(() => this.emit("exit", null, null));
		return false;
	}
}

class FailingLaunchHandle implements WorkerProcessHandle {
	readonly transport = new FailingLaunchTransport();
	readonly pid = undefined;
	readonly stderrBuffer = "spawn ENOENT";
	private readonly spawnError = new Error("spawn ENOENT");
	private readonly exitPromise: Promise<ExitInfo> = Promise.resolve({
		code: null,
		signal: null,
		error: this.spawnError,
	});

	waitForExit(): Promise<ExitInfo> {
		return this.exitPromise;
	}

	kill(): boolean {
		return this.transport.kill();
	}

	dispose(): Promise<ExitInfo> {
		this.kill();
		return this.exitPromise;
	}
}

class InstrumentedWorkerHandle implements WorkerProcessHandle {
	private readonly inner: MockWorkerHandle;
	disposeCalls = 0;

	constructor(
		readonly transport: MockWorkerTransport,
		private readonly disposeMode: "resolve" | "reject" | "hang" = "resolve",
	) {
		this.inner = new MockWorkerHandle(transport);
	}

	get pid(): number | undefined {
		return this.inner.pid;
	}

	get stderrBuffer(): string {
		return this.inner.stderrBuffer;
	}

	waitForExit(): Promise<ExitInfo> {
		return this.inner.waitForExit();
	}

	kill(signal?: NodeJS.Signals): boolean {
		return this.inner.kill(signal);
	}

	dispose(signal?: NodeJS.Signals): Promise<ExitInfo> {
		this.disposeCalls += 1;
		if (this.disposeMode === "reject") return Promise.reject(new Error("simulated disposal failure"));
		if (this.disposeMode === "hang") return Promise.withResolvers<ExitInfo>().promise;
		return this.inner.dispose(signal);
	}
}

test("WorkerManager launches a worker, prompts it, and tracks compact state", async () => {
	const transports: MockWorkerTransport[] = [];
	const manager = new WorkerManager((options) => {
		const transport = new MockWorkerTransport({
			initialState: { sessionId: `worker-${transports.length + 1}` },
		});
		transports.push(transport);
		return new MockWorkerHandle(transport);
	});

	const worker = await manager.launchWorker({
		workerId: "worker-1",
		profileName: "fixer",
		task: {
			taskId: "task-1",
			title: "Implement runtime",
			goal: "Build the RPC runtime layer",
			requestedBy: "orchestrator",
			profileName: "fixer",
			cwd: process.cwd(),
			contextHints: [],
			createdAt: Date.now(),
		},
		cwd: process.cwd(),
		tools: ["read", "bash"],
		extensionMode: "worker-minimal",
	});

	assert.equal(worker.state.status, "starting");

	await manager.promptWorker("worker-1", "build the runtime layer");
	await waitForMicrotasks();
	await waitForMicrotasks();
	transports[0]?.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();

	const updatedWorker = manager.getWorker("worker-1");
	assert.ok(updatedWorker);
	assert.equal(updatedWorker.state.status, "idle");
	assert.match(updatedWorker.state.lastSummary?.headline ?? "", /Completed build the runtime layer/);
	assert.equal(updatedWorker.state.usage.turns, 1);
	assert.equal(updatedWorker.state.usage.contextTokens, 15);
	assert.equal(updatedWorker.state.usage.contextWindow, 200000);
	assert.equal(updatedWorker.state.usage.contextPercent, 0.01);
	assert.equal(updatedWorker.state.usage.contextRemainingTokens, 199985);

	await manager.steerWorker("worker-1", "focus on transport");
	assert.equal(transports[0]?.commands.at(-1)?.type, "steer");

	await manager.followUpWorker("worker-1", "summarize risks next");
	assert.equal(transports[0]?.commands.at(-1)?.type, "follow_up");

	await manager.refreshStats("worker-1");
	const withStats = manager.getWorker("worker-1");
	assert.equal(withStats?.state.usage.inputTokens, 10);
	assert.equal(withStats?.state.usage.costUsd, 0.01);
	assert.equal(withStats?.state.usage.contextTokens, 15);
	assert.equal(withStats?.state.usage.contextWindow, 200000);
	assert.equal(withStats?.state.usage.contextPercent, 0.01);
	assert.equal(withStats?.state.usage.contextRemainingTokens, 199985);

	await manager.abortWorker("worker-1");
	const abortedWorker = manager.getWorker("worker-1");
	assert.equal(abortedWorker?.state.status, "aborted");
});

test("agent_end, compaction, retries, queued continuations, and refresh stay running until one settlement", async () => {
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const manager = await launchRuntimeTestWorker("worker-settlement", transport);
	const events: string[] = [];
	manager.onEvent((_worker, event) => events.push(event.type));

	await manager.promptWorker("worker-settlement", "finish after retries");
	await waitForMicrotasks();
	transport.completePrompt("<final_answer>headline: output ready</final_answer>");
	await waitForMicrotasks();
	assert.equal(manager.getWorker("worker-settlement")?.state.status, "running");
	assert.match(manager.getWorker("worker-settlement")?.state.finalAnswer ?? "", /output ready/);
	assert.ok(events.includes("worker_agent_end"));
	assert.equal(events.filter((type) => type === "worker_settled").length, 0);

	transport.setState({ isStreaming: false, isCompacting: true });
	await manager.refreshState("worker-settlement");
	assert.equal(manager.getWorker("worker-settlement")?.state.status, "running");
	assert.equal((manager.getWorker("worker-settlement")?.state as Record<string, unknown>).awaitingSettlement, undefined);
	transport.setState({ isCompacting: false });

	transport.writeEvent({
		type: "summarization_retry_scheduled",
		attempt: 1,
		maxAttempts: 3,
		delayMs: 2_000,
		errorMessage: "terminated",
	});
	transport.writeEvent({
		type: "summarization_retry_attempt_start",
		source: "compaction",
		reason: "threshold",
	});
	transport.writeEvent({ type: "summarization_retry_finished" });
	await waitForMicrotasks();
	assert.equal(manager.getWorker("worker-settlement")?.state.status, "running");
	const retryActivity = (manager.getWorkerActivity("worker-settlement") ?? [])
		.filter((event) => event.sourceEvent.startsWith("worker_summarization_retry"));
	assert.deepEqual(retryActivity.map((event) => ({
		actionKind: event.actionKind,
		status: event.status,
		label: event.label,
		summary: event.summary,
	})), [
		{
			actionKind: "process",
			status: "info",
			label: "Summarization retry scheduled",
			summary: "attempt 1/3 · delay 2000ms · terminated",
		},
		{
			actionKind: "process",
			status: "info",
			label: "Compaction retry started",
			summary: "reason=threshold",
		},
		{
			actionKind: "process",
			status: "info",
			label: "Summarization retry finished",
			summary: "retry loop ended; awaiting Pi settlement",
		},
	]);
	assert.ok((manager.getWorkerConsole("worker-settlement") ?? [])
		.some((event) => event.kind === "status" && event.text.includes("summarization retry scheduled")));

	transport.writeEvent({ type: "agent_start" });
	transport.writeEvent({ type: "agent_end", messages: [] });
	transport.writeEvent({ type: "queue_update", steering: [], followUp: ["continue"] });
	transport.writeEvent({ type: "agent_start" });
	transport.writeEvent({ type: "agent_end", messages: [] });
	await waitForMicrotasks();
	assert.equal(manager.getWorker("worker-settlement")?.state.status, "running");

	transport.writeEvent({ type: "agent_settled" });
	transport.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();
	assert.equal(manager.getWorker("worker-settlement")?.state.status, "idle");
	assert.equal(events.filter((type) => type === "worker_settled").length, 1);
	const activityCountAfterSettlement = manager.getWorkerActivity("worker-settlement")?.length;
	transport.writeEvent({ type: "summarization_retry_finished" });
	await waitForMicrotasks();
	assert.equal(manager.getWorkerActivity("worker-settlement")?.length, activityCountAfterSettlement);
});

test("abort, RPC parse error, exit, and prompt rejection take precedence over late settlement", async () => {
	let abortTransport!: MockWorkerTransport;
	abortTransport = new MockWorkerTransport({
		autoCompletePrompt: false,
		onCommand(command) {
			// Pi 1.1.0 emits settlement before acknowledging the abort RPC.
			if (command.type === "abort") abortTransport.writeEvent({ type: "agent_settled" });
		},
	});
	const abortManager = await launchRuntimeTestWorker("worker-late-abort", abortTransport);
	const abortEvents: string[] = [];
	abortManager.onEvent((_worker, event) => abortEvents.push(event.type));
	await abortManager.promptWorker("worker-late-abort", "abort me");
	await abortManager.abortWorker("worker-late-abort");
	await waitForMicrotasks();
	assert.equal(abortManager.getWorker("worker-late-abort")?.state.status, "aborted");
	assert.equal(abortEvents.filter((type) => type === "worker_settled").length, 0);

	const errorTransport = new MockWorkerTransport({ autoCompletePrompt: false });
	const errorManager = await launchRuntimeTestWorker("worker-late-error", errorTransport);
	const errorEvents: string[] = [];
	errorManager.onEvent((_worker, event) => errorEvents.push(event.type));
	await errorManager.promptWorker("worker-late-error", "error me");
	await waitForMicrotasks();
	errorTransport.stdout.write("{not valid RPC JSON}\n");
	await waitForMicrotasks();
	assert.equal(errorManager.getWorker("worker-late-error")?.state.status, "error");
	assert.match(errorManager.getWorker("worker-late-error")?.state.error ?? "", /Failed to parse RPC line/);
	assert.ok(errorEvents.includes("worker_error"));
	errorTransport.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();
	assert.equal(errorManager.getWorker("worker-late-error")?.state.status, "error");
	assert.equal(errorEvents.filter((type) => type === "worker_settled").length, 0);

	const exitTransport = new MockWorkerTransport({ autoCompletePrompt: false });
	const exitManager = await launchRuntimeTestWorker("worker-late-exit", exitTransport);
	const exitEvents: string[] = [];
	exitManager.onEvent((_worker, event) => exitEvents.push(event.type));
	await exitManager.promptWorker("worker-late-exit", "exit me");
	exitTransport.emit("exit", 0, null);
	await waitForMicrotasks();
	exitTransport.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();
	assert.equal(exitManager.getWorker("worker-late-exit")?.state.status, "exited");
	assert.equal(exitEvents.filter((type) => type === "worker_settled").length, 0);

	const rejectTransport = new MockWorkerTransport({ rejectPrompt: "rejected" });
	const rejectManager = await launchRuntimeTestWorker("worker-late-reject", rejectTransport);
	const rejectEvents: string[] = [];
	rejectManager.onEvent((_worker, event) => rejectEvents.push(event.type));
	await assert.rejects(rejectManager.promptWorker("worker-late-reject", "reject me"), /rejected/);
	rejectTransport.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();
	assert.equal(rejectManager.getWorker("worker-late-reject")?.state.status, "error");
	assert.equal(rejectEvents.filter((type) => type === "worker_settled").length, 0);
});

test("abort ingests data and authoritative usage emitted before acknowledgement without resurrecting lifecycle", async () => {
	let transport!: MockWorkerTransport;
	transport = new MockWorkerTransport({
		autoCompletePrompt: false,
		onCommand(command) {
			if (command.type !== "abort") return;
			transport.writeEvent({ type: "agent_settled" });
			transport.writeEvent({
				type: "message_update",
				assistantMessageEvent: { type: "text_delta", delta: "late abort text" },
			});
			transport.writeEvent({
				type: "tool_execution_end",
				toolCallId: "abort-tool",
				toolName: "read",
				result: { content: [{ type: "text", text: "late tool output" }] },
				isError: false,
			});
			transport.writeEvent({
				type: "message_end",
				message: {
					role: "assistant",
					content: [{
						type: "text",
						text: "<final_answer>\nheadline: abort data retained\nrelay_question: should this aborted worker restart?\nassumption: no\n</final_answer>",
					}],
					usage: {
						input: 31,
						output: 17,
						cacheRead: 11,
						cacheWrite: 5,
						totalTokens: 64,
						cost: { total: 0.123456789 },
					},
				},
			});
			transport.writeEvent({ type: "agent_end", messages: [] });
		},
	});
	const manager = await launchRuntimeTestWorker("worker-abort-data", transport);
	await manager.promptWorker("worker-abort-data", "retain abort race output");
	await waitForMicrotasks();
	transport.writeEvent({
		type: "tool_execution_start",
		toolCallId: "abort-tool",
		toolName: "read",
		args: { path: "runtime.log" },
	});
	await waitForMicrotasks();

	const observedStatuses: WorkerStatus[] = [];
	const observedRelayCounts: number[] = [];
	manager.onEvent((worker) => {
		observedStatuses.push(worker.state.status);
		observedRelayCounts.push(worker.state.pendingRelayQuestions.length);
	});
	await manager.abortWorker("worker-abort-data");
	await waitForMicrotasks();

	const state = manager.getWorker("worker-abort-data")?.state;
	assert.equal(state?.status, "aborted");
	assert.ok(observedStatuses.length > 0);
	assert.ok(observedStatuses.every((status) => status === "aborted"), `late events resurrected status: ${observedStatuses.join(", ")}`);
	assert.ok(observedRelayCounts.every((count) => count === 0), `late abort message raised relays: ${observedRelayCounts.join(", ")}`);
	assert.deepEqual(state?.pendingRelayQuestions, []);
	assert.match(state?.finalAnswer ?? "", /abort data retained/);
	assert.match(state?.finalAnswer ?? "", /should this aborted worker restart/);
	assert.equal(state?.usage.inputTokens, 31);
	assert.equal(state?.usage.outputTokens, 17);
	assert.equal(state?.usage.cacheReadTokens, 11);
	assert.equal(state?.usage.cacheWriteTokens, 5);
	assert.equal(state?.usage.contextTokens, 64);
	assert.equal(state?.usage.costUsd, 0.123456789);
	assert.ok(manager.getWorkerActivity("worker-abort-data")?.some((event) => event.outputSnippet === "late tool output"));
});

test("cancelled refreshStats removes the underlying pending RPC request", async () => {
	const transport = new MockWorkerTransport({ hangCommands: ["get_session_stats"] });
	const manager = await launchRuntimeTestWorker("worker-cancelled-stats", transport);
	const runtime = manager as unknown as {
		workers: Map<string, { client: { pending: Map<string, unknown> } }>;
	};
	const pending = runtime.workers.get("worker-cancelled-stats")?.client.pending;
	assert.ok(pending);

	for (let index = 0; index < 20; index += 1) {
		const controller = new AbortController();
		const refresh = manager.refreshStats("worker-cancelled-stats", controller.signal);
		assert.equal(pending.size, 1);
		controller.abort();
		await assert.rejects(refresh, /aborted/i);
		assert.equal(pending.size, 0, `refresh ${index + 1} leaked a pending RPC deferred`);
	}
});

test("extension errors remain diagnostic until agent settlement transitions the worker to idle", async () => {
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const manager = await launchRuntimeTestWorker("worker-extension-diagnostic", transport);
	await manager.promptWorker("worker-extension-diagnostic", "report extension diagnostics");
	await waitForMicrotasks();

	const lifecycle: Array<{ type: string; status: WorkerStatus; error?: string }> = [];
	manager.onEvent((worker, event) => {
		lifecycle.push({ type: event.type, status: worker.state.status, error: worker.state.error });
	});

	transport.writeEvent({ type: "extension_error", error: "provider extension warning" });
	await waitForMicrotasks();

	const diagnostic = manager.getWorker("worker-extension-diagnostic")?.state;
	assert.equal(diagnostic?.status, "running");
	assert.equal(diagnostic?.error, "provider extension warning");
	assert.deepEqual(lifecycle, [
		{ type: "worker_extension_error", status: "running", error: "provider extension warning" },
	]);

	transport.completePrompt("<final_answer>headline: extension diagnostics handled</final_answer>");
	await waitForMicrotasks();
	assert.equal(manager.getWorker("worker-extension-diagnostic")?.state.error, "provider extension warning");

	transport.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();

	const settled = manager.getWorker("worker-extension-diagnostic")?.state;
	assert.equal(settled?.status, "idle");
	assert.equal(settled?.error, undefined);
	assert.match(settled?.finalAnswer ?? "", /extension diagnostics handled/);
	assert.deepEqual(lifecycle.map((entry) => entry.type), [
		"worker_extension_error",
		"worker_message",
		"worker_agent_end",
		"worker_settled",
		"worker_usage_updated",
	]);
	assert.equal(lifecycle.filter((entry) => entry.type === "worker_settled").length, 1);
	assert.equal(lifecycle.at(-1)?.error, undefined);
});

test("late extension diagnostics preserve authoritative worker error, abort, and exit causes", async () => {
	const assertPreservedWithDiagnostic = (
		manager: WorkerManager,
		workerId: string,
		before: NonNullable<ReturnType<WorkerManager["getWorker"]>>["state"],
		diagnostic: string,
	) => {
		const after = manager.getWorker(workerId)?.state;
		assert.equal(after?.status, before.status);
		assert.equal(after?.error, before.error);
		assert.deepEqual(after?.lastSummary, before.lastSummary);
		assert.ok(
			manager.getWorkerConsole(workerId)?.some((event) => event.kind === "error" && event.text === diagnostic),
			"late extension diagnostic should remain visible in raw console output",
		);
		assert.ok(
			manager.getWorkerActivity(workerId)?.some((event) => (
				event.sourceEvent === "worker_extension_error"
				&& event.label === "Extension error"
				&& event.summary === diagnostic
			)),
			"late extension diagnostic should remain visible in activity output",
		);
	};

	const errorTransport = new MockWorkerTransport({ autoCompletePrompt: false });
	const errorManager = await launchRuntimeTestWorker("worker-extension-after-error", errorTransport);
	await errorManager.promptWorker("worker-extension-after-error", "fail before extension diagnostic");
	await waitForMicrotasks();
	errorTransport.stdout.write("{not valid RPC JSON}\n");
	await waitForMicrotasks();
	const errorBefore = errorManager.getWorker("worker-extension-after-error")?.state;
	assert.ok(errorBefore);
	assert.equal(errorBefore.status, "error");
	errorTransport.writeEvent({ type: "extension_error", error: "late diagnostic after worker error" });
	await waitForMicrotasks();
	assertPreservedWithDiagnostic(errorManager, "worker-extension-after-error", errorBefore, "late diagnostic after worker error");

	const abortTransport = new MockWorkerTransport({ autoCompletePrompt: false });
	const abortManager = await launchRuntimeTestWorker("worker-extension-after-abort", abortTransport);
	await abortManager.promptWorker("worker-extension-after-abort", "abort before extension diagnostic");
	await waitForMicrotasks();
	await abortManager.abortWorker("worker-extension-after-abort");
	const abortBefore = abortManager.getWorker("worker-extension-after-abort")?.state;
	assert.ok(abortBefore);
	assert.equal(abortBefore.status, "aborted");
	abortTransport.writeEvent({ type: "extension_error", error: "late diagnostic after abort" });
	await waitForMicrotasks();
	assertPreservedWithDiagnostic(abortManager, "worker-extension-after-abort", abortBefore, "late diagnostic after abort");

	const exitTransport = new MockWorkerTransport({ autoCompletePrompt: false });
	const exitManager = await launchRuntimeTestWorker("worker-extension-after-exit", exitTransport);
	await exitManager.promptWorker("worker-extension-after-exit", "exit before extension diagnostic");
	await waitForMicrotasks();
	exitTransport.emit("exit", 0, null);
	await waitForMicrotasks();
	const exitBefore = exitManager.getWorker("worker-extension-after-exit")?.state;
	assert.ok(exitBefore);
	assert.equal(exitBefore.status, "exited");
	assert.equal(exitBefore.error, undefined);
	const runtime = exitManager as unknown as {
		workers: Map<string, unknown>;
		applyNormalizedEvent(record: unknown, event: { type: "worker_extension_error"; error: string; timestamp: number }): void;
	};
	const exitRecord = runtime.workers.get("worker-extension-after-exit");
	assert.ok(exitRecord);
	runtime.applyNormalizedEvent(exitRecord, {
		type: "worker_extension_error",
		error: "late diagnostic after process exit",
		timestamp: Date.now(),
	});
	assertPreservedWithDiagnostic(exitManager, "worker-extension-after-exit", exitBefore, "late diagnostic after process exit");
});

test("direct or extension agent_start arms settlement before a non-streaming state refresh", async () => {
	for (const priorStatus of ["starting", "idle"] as const) {
		const transport = new MockWorkerTransport({ autoCompletePrompt: false });
		const workerId = `worker-direct-start-${priorStatus}`;
		const manager = await launchRuntimeTestWorker(workerId, transport);
		const events: string[] = [];
		manager.onEvent((_worker, event) => events.push(event.type));

		if (priorStatus === "idle") {
			await manager.promptWorker(workerId, "establish a settled reusable session");
			transport.writeEvent({ type: "agent_settled" });
			await waitForMicrotasks();
			assert.equal(manager.getWorker(workerId)?.state.status, "idle");
		}

		transport.setState({ isStreaming: false, isCompacting: false });
		transport.writeEvent({ type: "agent_start" });
		await waitForMicrotasks();
		assert.equal(manager.getWorker(workerId)?.state.status, "running");
		await manager.refreshState(workerId);
		assert.equal(manager.getWorker(workerId)?.state.status, "running");
		assert.equal(events.filter((type) => type === "worker_settled").length, priorStatus === "idle" ? 1 : 0);

		transport.writeEvent({ type: "agent_settled" });
		await waitForMicrotasks();
		assert.equal(manager.getWorker(workerId)?.state.status, "idle");
		assert.equal(events.filter((type) => type === "worker_settled").length, priorStatus === "idle" ? 2 : 1);
		await manager.dispose();
	}
});

test("launchWorker rejects controlled spawn failures and removes the broken worker", async () => {
	const manager = new WorkerManager(() => new FailingLaunchHandle());

	await assert.rejects(
		manager.launchWorker({
			workerId: "worker-spawn-fail",
			profileName: "fixer",
			task: taskInput("task-spawn-fail", "Spawn fail", "fixer"),
			cwd: process.cwd(),
			command: "missing-pi-command",
		}),
		/Worker launch failed for worker-spawn-fail: spawn ENOENT/,
	);
	assert.equal(manager.hasWorker("worker-spawn-fail"), false);
});

test("refreshStats does not advance worker activity recency", async () => {
	const originalDateNow = Date.now;
	let now = 1_000;
	Date.now = () => now;
	try {
		const transport = new MockWorkerTransport();
		const manager = new WorkerManager(() => new MockWorkerHandle(transport));

		await manager.launchWorker({
			workerId: "worker-recency",
			profileName: "reviewer",
			task: taskInput("task-recency", "Recency check"),
			cwd: process.cwd(),
			tools: ["read"],
			extensionMode: "worker-minimal",
		});
		await manager.promptWorker("worker-recency", "finish quietly");
		await waitForMicrotasks();
		await waitForMicrotasks();
		transport.writeEvent({ type: "agent_settled" });
		await waitForMicrotasks();

		const before = manager.getWorker("worker-recency")?.state;
		assert.equal(before?.status, "idle");
		assert.equal(before?.lastEventAt, 1_000);

		now += 10 * 60 * 1_000;
		await manager.refreshStats("worker-recency");
		const after = manager.getWorker("worker-recency")?.state;
		assert.equal(after?.usage.inputTokens, 10);
		assert.equal(after?.lastEventAt, before?.lastEventAt);
	} finally {
		Date.now = originalDateNow;
	}
});

test("refreshState preserves stale unreachable terminal statuses without advancing recency", async () => {
	const originalDateNow = Date.now;
	let now = 1_000;
	Date.now = () => now;
	try {
		const transports = new Map<string, MockWorkerTransport>();
		const manager = new WorkerManager(() => {
			const transport = new MockWorkerTransport({ initialState: { isStreaming: true } });
			transports.set(`worker-terminal-${transports.size + 1}`, transport);
			return new MockWorkerHandle(transport);
		});
		const terminalStatuses: WorkerStatus[] = ["error", "aborted", "exited"];

		for (const [index, status] of terminalStatuses.entries()) {
			const workerId = `worker-terminal-${index + 1}`;
			await manager.launchWorker({
				workerId,
				profileName: "reviewer",
				task: taskInput(`task-terminal-${index + 1}`, `Terminal ${status}`),
				cwd: process.cwd(),
				tools: ["read"],
				extensionMode: "worker-minimal",
			});
			setRuntimeStatus(manager, workerId, status, now);
		}

		now += 10 * 60 * 1_000;
		for (const [index, status] of terminalStatuses.entries()) {
			const workerId = `worker-terminal-${index + 1}`;
			await manager.refreshState(workerId);
			const after = manager.getWorker(workerId)?.state;
			assert.equal(after?.status, status);
			assert.equal(after?.lastEventAt, 1_000);
		}

		const teamState = createDefaultTeamState();
		for (const worker of manager.listWorkers()) {
			teamState.activeWorkers[worker.workerId] = worker.state;
		}
		const plainLines = buildTeamWidgetLines(teamState, { now }).map(stripAnsi);
		assert.ok(
			!plainLines.some((line) => terminalStatuses.some((status) => line.includes(`Terminal ${status}`))),
			`stale terminal workers should remain hidden; got:\n${plainLines.join("\n")}`,
		);
		assert.ok(!plainLines.some((line) => line.includes("(worker-terminal-")), "stale failure rows must remain hidden");
		assert.ok(plainLines.some((line) => line.includes("3 need recovery")), `expected retained failure counts; got:\n${plainLines.join("\n")}`);
	} finally {
		Date.now = originalDateNow;
	}
});

test("refreshState advances recency only on live worker_state status changes", async () => {
	const originalDateNow = Date.now;
	let now = 1_000;
	Date.now = () => now;
	try {
		const transport = new MockWorkerTransport();
		const manager = new WorkerManager(() => new MockWorkerHandle(transport));

		await manager.launchWorker({
			workerId: "worker-state-recency",
			profileName: "reviewer",
			task: taskInput("task-state-recency", "State recency"),
			cwd: process.cwd(),
			tools: ["read"],
			extensionMode: "worker-minimal",
		});
		await manager.promptWorker("worker-state-recency", "finish quietly");
		await waitForMicrotasks();
		await waitForMicrotasks();
		transport.writeEvent({ type: "agent_settled" });
		await waitForMicrotasks();

		const afterComplete = manager.getWorker("worker-state-recency")?.state;
		assert.equal(afterComplete?.status, "idle");
		assert.equal(afterComplete?.lastEventAt, 1_000);

		now = 2_000;
		transport.setState({ isStreaming: true });
		await manager.refreshState("worker-state-recency");
		const afterRunning = manager.getWorker("worker-state-recency")?.state;
		assert.equal(afterRunning?.status, "running");
		assert.equal(afterRunning?.lastEventAt, 2_000);

		now = 3_000;
		transport.setState({ isStreaming: false });
		await manager.refreshState("worker-state-recency");
		const afterIdle = manager.getWorker("worker-state-recency")?.state;
		assert.equal(afterIdle?.status, "idle");
		assert.equal(afterIdle?.lastEventAt, 3_000);

		now = 4_000;
		await manager.refreshState("worker-state-recency");
		const afterSameStatus = manager.getWorker("worker-state-recency")?.state;
		assert.equal(afterSameStatus?.status, "idle");
		assert.equal(afterSameStatus?.lastEventAt, 3_000);
	} finally {
		Date.now = originalDateNow;
	}
});

test("a timed out settlement read retains the answer and allows later warming costs", async () => {
	const options = { hangCommands: ["get_session_stats"], sessionStats: { cost: 0.04234567 } };
	const transport = new MockWorkerTransport(options);
	const manager = new WorkerManager(() => new MockWorkerHandle(transport), undefined, { statsTimeoutMs: 10 });
	await manager.launchWorker({ workerId: "slow", profileName: "reviewer", task: taskInput("a", "slow"), cwd: process.cwd() });
	await manager.promptWorker("slow", "<final_answer>ready</final_answer>");
	transport.writeEvent({ type: "agent_settled" });
	await new Promise(resolve => setTimeout(resolve, 30));
	assert.equal(manager.getWorker("slow")?.state.usage.costUsd, 0.01);
	assert.match(manager.getWorker("slow")?.state.finalAnswer ?? "", /ready/);
	options.hangCommands.length = 0;
	transport.writeEvent({ type: "entry_appended", entry: { type: "usage", kind: "cache_warm" } });
	await waitForMicrotasks();
	assert.equal(manager.getWorker("slow")?.state.usage.costUsd, options.sessionStats.cost);
	await manager.dispose();
});

test("attributable charges survive retries and reuse without replay from mixed signals or stats", async () => {
	const transport = new MockWorkerTransport();
	const manager = await launchRuntimeTestWorker("charges", transport);
	const charges: string[] = [];
	manager.onWorkerCharge(charge => charges.push(charge.model));
	const usage = { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.000123456789 } };
	const message = { role: "assistant", provider: "p", responseModel: "real", responseId: "r1", usage, stopReason: "error" };
	const entry = { type: "usage", id: "e", provider: "p", model: "warm", kind: "cache_warm", usage };
	try {
		await manager.promptWorker("charges", "first");
		transport.writeEvent({ type: "message_end", message });
		transport.writeEvent({ type: "auto_retry_start", attempt: 1 });
		transport.writeEvent({ type: "message_end", message: { ...message, responseId: "r2", stopReason: "stop" } });
		transport.writeEvent({ type: "entry_appended", entry });
		transport.writeEvent({ type: "agent_settled" });
		await waitForMicrotasks();
		await manager.reuseWorker("charges", "second", taskInput("next", "second"));
		transport.writeEvent({ type: "entry_appended", entry });
		transport.writeEvent({ type: "message_end", message });
		transport.writeEvent({ type: "agent_end", messages: [message] });
		transport.writeEvent({ type: "compaction_end", result: { usage } });
		await waitForMicrotasks();
		await manager.refreshStats("charges");
		assert.deepEqual(charges, ["real", "real", "warm"]);
		assert.equal(manager.getWorker("charges")?.state.usage.costUsd, 0.01);
	} finally { await manager.dispose(); }
});

test("native reporting fails closed at capacity without evicting old charges or stopping team accounting", async () => {
	const transport = new MockWorkerTransport();
	const manager = await launchRuntimeTestWorker("capacity", transport);
	let reports = 0;
	manager.onWorkerCharge(() => reports++);
	const entry = { type: "usage", kind: "cache_warm", provider: "p", model: "m",
		usage: { input: 0, output: 0, cacheRead: 1, cacheWrite: 0, totalTokens: 1,
			cost: { input: 0, output: 0, cacheRead: 0.001, cacheWrite: 0, total: 0.001 } } };
	try {
		for (let i = 0; i <= 4096; i++) transport.writeEvent({ type: "entry_appended", entry: { ...entry, id: String(i) } });
		transport.writeEvent({ type: "entry_appended", entry: { ...entry, id: "0" } });
		await waitForMicrotasks();
		assert.equal(reports, 4096);
		assert.equal(manager.getWorker("capacity")?.state.usage.costUsd, 0.01);
	} finally { await manager.dispose(); }
});

test("late usage during a pending settlement refresh forces a trailing read; reuse invalidates old replies", async () => {
	const transport = new MockWorkerTransport({ hangCommands: ["get_session_stats"] });
	const manager = await launchRuntimeTestWorker("race", transport);
	const requests = () => transport.commands.filter(c => c.type === "get_session_stats");
	const reply = (index: number, cost: number) => transport.writeEvent({
		type: "response", id: requests()[index]!.id, command: "get_session_stats", success: true, data: { cost },
	});
	await manager.promptWorker("race", "first");
	transport.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();
	assert.equal(manager.getWorker("race")?.state.status, "idle");
	assert.equal(requests().length, 1);
	for (let i = 0; i < 10; i++) transport.writeEvent({ type: "entry_appended", entry: { type: "usage", kind: "cache_warm" } });
	assert.equal(requests().length, 1);
	reply(0, 0);
	await waitForMicrotasks();
	assert.equal(manager.getWorker("race")?.state.usage.costUsd, 0.01);
	assert.equal(requests().length, 2);
	reply(1, 0.123456789);
	await waitForMicrotasks();
	assert.equal(manager.getWorker("race")?.state.usage.costUsd, 0.123456789);
	const stale = manager.refreshStats("race");
	await manager.reuseWorker("race", "second", taskInput("next", "second"));
	reply(2, 0);
	await assert.rejects(stale, /stale/i);
	assert.equal(manager.getWorker("race")?.state.usage.costUsd, 0.123456789 + 0.01);
	await manager.dispose();
});

test("refreshStats passes through Pi RPC fractional cost without recomputing it from token counters", async () => {
	const rpcCost = 0.01987654321;
	const transport = new MockWorkerTransport({
		sessionStats: {
			sessionId: "pi-1.1.0-tiered-cost",
			totalMessages: 7,
			tokens: { input: 800_001, output: 12_345, cacheRead: 654_321, cacheWrite: 9_876, total: 1_476_543 },
			cost: rpcCost,
			contextUsage: { tokens: 812_346, contextWindow: 1_000_000, percent: 81.2346 },
		},
	});
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));

	await manager.launchWorker({
		workerId: "worker-tiered-cost",
		profileName: "reviewer",
		task: taskInput("task-tiered-cost", "Tier-derived RPC cost"),
		cwd: process.cwd(),
		tools: ["read"],
		extensionMode: "worker-minimal",
	});
	await manager.refreshStats("worker-tiered-cost");

	const usage = manager.getWorker("worker-tiered-cost")?.state.usage;
	assert.equal(usage?.inputTokens, 800_001);
	assert.equal(usage?.cacheReadTokens, 654_321);
	assert.equal(usage?.outputTokens, 12_345);
	assert.equal(usage?.costUsd, rpcCost, "get_session_stats().cost is authoritative even for tier-triggering counters");
});

test("refreshStats clears nullable context percent and remaining after compaction", async () => {
	let compacted = false;
	const transport = new MockWorkerTransport({
		sessionStats: () => ({
			sessionId: "mock-session",
			totalMessages: 1,
			tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
			cost: 0.01,
			contextUsage: compacted
				? { tokens: null, contextWindow: 200000, percent: null }
				: { tokens: 150000, contextWindow: 200000, percent: 75 },
		}),
	});
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));

	await manager.launchWorker({
		workerId: "worker-context-null",
		profileName: "reviewer",
		task: taskInput("task-context-null", "Context null"),
		cwd: process.cwd(),
		tools: ["read"],
		extensionMode: "worker-minimal",
	});
	await manager.refreshStats("worker-context-null");
	assert.equal(manager.getWorker("worker-context-null")?.state.usage.contextTokens, 150000);
	assert.equal(manager.getWorker("worker-context-null")?.state.usage.contextPercent, 75);
	assert.equal(manager.getWorker("worker-context-null")?.state.usage.contextRemainingTokens, 50000);

	compacted = true;
	await manager.refreshStats("worker-context-null");
	const usage = manager.getWorker("worker-context-null")?.state.usage;
	assert.equal(usage?.contextTokens, undefined);
	assert.equal(usage?.contextWindow, 200000);
	assert.equal(usage?.contextPercent, undefined);
	assert.equal(usage?.contextRemainingTokens, undefined);
});

test("fresh wakes isolate answers without losing history or resetting queued continuations", async () => {
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const manager = await launchRuntimeTestWorker("wake", transport);
	const answer = () => manager.getWorker("wake")?.state.finalAnswer;
	const summaries = () => manager.getWorkerActivity("wake")?.filter(row => row.actionKind === "final_summary");
	const settle = async () => {
		transport.writeEvent({ type: "agent_settled" });
		await waitForMicrotasks();
	};
	await manager.promptWorker("wake", "review");
	transport.writeEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "<final_answer>approved</final_answer>" } });
	await waitForMicrotasks();
	assert.equal(summaries()?.length, 1);
	await manager.promptWorker("wake", "queued continuation");
	assert.equal(answer(), "approved");
	await settle();
	await manager.promptWorker("wake", "recheck");
	assert.equal(answer(), undefined);
	assert.match(manager.getWorkerTranscript("wake")!, /approved/);
	await manager.refreshState("wake");
	assert.doesNotMatch(manager.getWorker("wake")!.state.lastSummary!.headline, /approved/);
	assert.equal(summaries()?.length, 1);
	assert.equal(answer(), undefined);
	transport.completePrompt("Blocked by new findings");
	await settle();
	assert.equal(answer(), undefined);
	await manager.promptWorker("wake", "verify again");
	transport.completePrompt("<final_answer>approved</final_answer>");
	await settle();
	assert.equal(answer(), "approved");
	assert.equal(summaries()?.length, 2);
});

test("extractFinalAnswer pulls content from <final_answer> tag", async () => {
	const { extractFinalAnswer } = await import("../../src/runtime/worker-manager");
	const text = "preamble thinking\n<final_answer>\nheadline: done\nfindings:\n- x\n</final_answer>\ntrailing notes";
	const result = extractFinalAnswer(text);
	assert.ok(result);
	assert.match(result!, /headline: done/);
	assert.match(result!, /findings:/);
	assert.doesNotMatch(result!, /trailing notes/);
	assert.doesNotMatch(result!, /preamble/);
});

test("extractFinalAnswer returns undefined when tag missing", async () => {
	const { extractFinalAnswer } = await import("../../src/runtime/worker-manager");
	assert.equal(extractFinalAnswer("just some text with no tags"), undefined);
	assert.equal(extractFinalAnswer("<final_answer></final_answer>"), undefined);
});

test("worker_state keeps a starting worker as starting when isStreaming is false", async () => {
	const transport = new MockWorkerTransport();
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));

	const worker = await manager.launchWorker({
		workerId: "worker-guard-1",
		profileName: "reviewer",
		task: {
			taskId: "task-guard-1",
			title: "Guard check",
			goal: "Verify the starting-state guard",
			requestedBy: "orchestrator",
			profileName: "reviewer",
			cwd: process.cwd(),
			contextHints: [],
			createdAt: Date.now(),
		},
		cwd: process.cwd(),
		tools: ["read"],
		extensionMode: "worker-minimal",
	});
	assert.equal(worker.state.status, "starting");

	await manager.refreshState("worker-guard-1");
	const after = manager.getWorker("worker-guard-1");
	assert.equal(after?.state.status, "starting");
});

test("launchWorker keeps matching RPC thinking level without clamp event", async () => {
	const transport = new MockWorkerTransport({ initialState: { thinkingLevel: "high" } });
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));
	const events: string[] = [];
	const off = manager.onEvent((_worker, event) => {
		events.push(event.type);
	});

	const worker = await manager.launchWorker({
		workerId: "worker-thinking-match",
		profileName: "reviewer",
		task: taskInput("task-thinking-match", "Thinking match"),
		cwd: process.cwd(),
		thinkingLevel: "high",
		tools: ["read"],
		extensionMode: "worker-minimal",
	});
	off();

	assert.equal(worker.state.requestedThinkingLevel, "high");
	assert.equal(worker.state.effectiveThinkingLevel, "high");
	assert.ok(!events.includes("thinking_clamped"));
});

test("launchWorker emits thinking_clamped when RPC effective thinking level differs", async () => {
	const transport = new MockWorkerTransport({ initialState: { thinkingLevel: "low" } });
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));
	const clampEvents: unknown[] = [];
	const off = manager.onEvent((_worker, event) => {
		if (event.type === "thinking_clamped") clampEvents.push(event);
	});

	const worker = await manager.launchWorker({
		workerId: "worker-thinking-clamped",
		profileName: "fixer",
		task: taskInput("task-thinking-clamped", "Thinking clamp", "fixer"),
		cwd: process.cwd(),
		model: "gpt-test",
		thinkingLevel: "high",
		tools: ["read", "bash"],
		extensionMode: "worker-minimal",
	});
	off();

	assert.equal(worker.state.requestedThinkingLevel, "high");
	assert.equal(worker.state.effectiveThinkingLevel, "low");
	assert.equal(clampEvents.length, 1);
	assert.deepEqual(clampEvents[0], {
		type: "thinking_clamped",
		workerId: "worker-thinking-clamped",
		profileName: "fixer",
		modelLabel: "gpt-test",
		requested: "high",
		effective: "low",
		timestamp: (clampEvents[0] as { timestamp: number }).timestamp,
	});
	assert.equal(typeof (clampEvents[0] as { timestamp: unknown }).timestamp, "number");
});

test("launchWorker ignores unrecognized RPC thinking level and keeps requested value", async () => {
	const transport = new MockWorkerTransport({ initialState: { thinkingLevel: "surprise" } });
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));
	const events: string[] = [];
	const off = manager.onEvent((_worker, event) => {
		events.push(event.type);
	});

	const worker = await manager.launchWorker({
		workerId: "worker-thinking-unknown",
		profileName: "reviewer",
		task: taskInput("task-thinking-unknown", "Unknown thinking"),
		cwd: process.cwd(),
		thinkingLevel: "medium",
		tools: ["read"],
		extensionMode: "worker-minimal",
	});
	off();

	assert.equal(worker.state.requestedThinkingLevel, "medium");
	assert.equal(worker.state.effectiveThinkingLevel, "medium");
	assert.ok(!events.includes("thinking_clamped"));
});

test("reuseWorker does not re-check thinking clamp state", async () => {
	const transport = new MockWorkerTransport({
		initialState: { thinkingLevel: "high" },
		promptText: "<final_answer>headline: done</final_answer>",
	});
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));
	const events: string[] = [];
	const off = manager.onEvent((_worker, event) => {
		events.push(event.type);
	});

	await manager.launchWorker({
		workerId: "worker-thinking-reuse",
		profileName: "reviewer",
		task: taskInput("task-thinking-reuse-1", "First thinking task"),
		cwd: process.cwd(),
		thinkingLevel: "high",
		tools: ["read"],
		extensionMode: "worker-minimal",
	});
	await manager.promptWorker("worker-thinking-reuse", "first");
	await waitForMicrotasks();
	await waitForMicrotasks();
	transport.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();

	transport.setState({ thinkingLevel: "low" });
	await manager.reuseWorker("worker-thinking-reuse", "second", taskInput("task-thinking-reuse-2", "Second thinking task"));
	await waitForMicrotasks();
	await waitForMicrotasks();
	off();

	assert.equal(events.filter((type) => type === "thinking_clamped").length, 0);
	assert.equal(manager.getWorker("worker-thinking-reuse")?.state.effectiveThinkingLevel, "high");
});

test("promptWorker marks rejected prompt acceptance as error", async () => {
	const transport = new MockWorkerTransport({ rejectPrompt: "prompt rejected by rpc" });
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));

	await manager.launchWorker({
		workerId: "worker-reject-1",
		profileName: "reviewer",
		task: {
			taskId: "task-reject-1",
			title: "Prompt rejection",
			goal: "Verify rejected prompt acceptance state",
			requestedBy: "orchestrator",
			profileName: "reviewer",
			cwd: process.cwd(),
			contextHints: [],
			createdAt: Date.now(),
		},
		cwd: process.cwd(),
		tools: ["read"],
		extensionMode: "worker-minimal",
	});

	await assert.rejects(
		() => manager.promptWorker("worker-reject-1", "do the thing"),
		/prompt rejected by rpc/,
	);

	const worker = manager.getWorker("worker-reject-1");
	assert.equal(worker?.state.status, "error");
	assert.match(worker?.state.error ?? "", /prompt rejected by rpc/);
	assert.notEqual(worker?.state.status, "running");
});

test("worker_state transitions a non-starting worker based on isStreaming", async () => {
	const transport = new MockWorkerTransport();
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));

	await manager.launchWorker({
		workerId: "worker-transition-1",
		profileName: "reviewer",
		task: {
			taskId: "task-transition-1",
			title: "Transition check",
			goal: "Verify non-starting workers transition via worker_state",
			requestedBy: "orchestrator",
			profileName: "reviewer",
			cwd: process.cwd(),
			contextHints: [],
			createdAt: Date.now(),
		},
		cwd: process.cwd(),
		tools: ["read"],
		extensionMode: "worker-minimal",
	});

	await manager.promptWorker("worker-transition-1", "do the thing");
	await waitForMicrotasks();
	await waitForMicrotasks();
	transport.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();

	const afterComplete = manager.getWorker("worker-transition-1");
	assert.equal(afterComplete?.state.status, "idle");

	transport.setState({ isStreaming: true });
	await manager.refreshState("worker-transition-1");
	const afterUpgrade = manager.getWorker("worker-transition-1");
	assert.equal(afterUpgrade?.state.status, "running");

	transport.setState({ isStreaming: false });
	await manager.refreshState("worker-transition-1");
	const afterDowngrade = manager.getWorker("worker-transition-1");
	assert.equal(afterDowngrade?.state.status, "idle");
});

test("reuseWorker resets per-task state, sends a fresh prompt, and emits a state event", async () => {
	const transports: MockWorkerTransport[] = [];
	const manager = new WorkerManager(() => {
		const transport = new MockWorkerTransport({
			promptText: "<final_answer>headline: first run</final_answer>",
		});
		transports.push(transport);
		return new MockWorkerHandle(transport);
	});

	await manager.launchWorker({
		workerId: "worker-reuse-1",
		profileName: "reviewer",
		task: {
			taskId: "task-reuse-1",
			title: "First task",
			goal: "Do the first thing",
			requestedBy: "orchestrator",
			profileName: "reviewer",
			cwd: process.cwd(),
			contextHints: [],
			createdAt: Date.now(),
		},
		cwd: process.cwd(),
		tools: ["read"],
		extensionMode: "worker-minimal",
	});

	await manager.promptWorker("worker-reuse-1", "first prompt");
	await waitForMicrotasks();
	await waitForMicrotasks();
	transports[0]?.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();

	const afterFirst = manager.getWorker("worker-reuse-1");
	assert.equal(afterFirst?.state.status, "idle");
	assert.match(afterFirst?.state.finalAnswer ?? "", /first run/);
	const firstCommandCount = transports[0]?.commands.length ?? 0;

	const events: string[] = [];
	const off = manager.onEvent((_worker, event) => {
		events.push(event.type);
	});

	await manager.reuseWorker("worker-reuse-1", "second prompt", {
		taskId: "task-reuse-2",
		title: "Second task",
		goal: "Do the second thing",
		requestedBy: "orchestrator",
		profileName: "reviewer",
		cwd: process.cwd(),
		contextHints: [],
		createdAt: Date.now(),
	});
	await waitForMicrotasks();
	await waitForMicrotasks();
	transports[0]?.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();
	off();

	const afterReuse = manager.getWorker("worker-reuse-1");
	assert.equal(afterReuse?.state.status, "idle");
	assert.doesNotMatch(manager.getWorkerTranscript("worker-reuse-1") ?? "", /transcript truncated/);
	assert.equal(afterReuse?.state.currentTask?.taskId, "task-reuse-2");
	assert.equal(afterReuse?.state.currentTask?.title, "Second task");
	const promptCommands = transports[0]?.commands.filter((cmd) => cmd.type === "prompt") ?? [];
	assert.equal(promptCommands.length, 2);
	assert.equal(promptCommands.at(-1)?.message, "second prompt");
	assert.ok(events.includes("worker_running"));
	assert.ok((transports[0]?.commands.length ?? 0) > firstCommandCount);
});

test("runtime reuse cannot discard an unresolved decision on an idle worker", async t => {
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const manager = await launchRuntimeTestWorker("blocked", transport);
	t.after(() => manager.dispose());
	await manager.promptWorker("blocked", "first");
	transport.completePrompt("relay_question: Proceed?");
	transport.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();
	const before = manager.getWorker("blocked")!.state;
	assert.equal(before.status, "idle");
	await assert.rejects(manager.reuseWorker("blocked", "second", taskInput("next", "Next")), /pending decision/);
	assert.deepEqual(manager.getWorker("blocked")!.state.pendingRelayQuestions, before.pendingRelayQuestions);
	assert.equal(transport.commands.filter(c => c.type === "prompt").length, 1);
});

test("reuseWorker rejects targets that are not idle or waiting_followup", async () => {
	const manager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport({ autoCompletePrompt: false })));
	await manager.launchWorker({
		workerId: "worker-reuse-running",
		profileName: "reviewer",
		task: {
			taskId: "task-reuse-running",
			title: "Stays running",
			goal: "stay running",
			requestedBy: "orchestrator",
			profileName: "reviewer",
			cwd: process.cwd(),
			contextHints: [],
			createdAt: Date.now(),
		},
		cwd: process.cwd(),
		tools: ["read"],
		extensionMode: "worker-minimal",
	});
	await manager.promptWorker("worker-reuse-running", "first");
	await waitForMicrotasks();

	await assert.rejects(
		() => manager.reuseWorker("worker-reuse-running", "second", {
			taskId: "task-reuse-x",
			title: "x",
			goal: "x",
			requestedBy: "orchestrator",
			profileName: "reviewer",
			cwd: process.cwd(),
			contextHints: [],
			createdAt: Date.now(),
		}),
		/cannot be reused/i,
	);
});

test("closeWorker disposes the live RPC and marks the worker exited (not aborted)", async () => {
	const transport = new MockWorkerTransport();
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));

	await manager.launchWorker({
		workerId: "worker-close-1",
		profileName: "reviewer",
		task: {
			taskId: "task-close-1",
			title: "Close test",
			goal: "Verify close",
			requestedBy: "orchestrator",
			profileName: "reviewer",
			cwd: process.cwd(),
			contextHints: [],
			createdAt: Date.now(),
		},
		cwd: process.cwd(),
		tools: ["read"],
		extensionMode: "worker-minimal",
	});
	await manager.promptWorker("worker-close-1", "do work");
	await waitForMicrotasks();
	await waitForMicrotasks();
	transport.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();
	assert.equal(manager.getWorker("worker-close-1")?.state.status, "idle");

	await manager.closeWorker("worker-close-1");
	await waitForMicrotasks();

	const closed = manager.getWorker("worker-close-1");
	assert.equal(closed?.state.status, "exited");
	assert.match(closed?.state.error ?? "", /closed by operator/i);
});

test("dispose exits live workers while preserving aborted and fatal terminal precedence", async () => {
	const idleTransport = new MockWorkerTransport({ autoCompletePrompt: false });
	const fatalTransport = new MockWorkerTransport({ autoCompletePrompt: false });
	const abortTransport = new MockWorkerTransport({ autoCompletePrompt: false });
	const runningTransport = new MockWorkerTransport({ autoCompletePrompt: false });
	const transports = [idleTransport, fatalTransport, abortTransport, runningTransport];
	const manager = new WorkerManager(() => new MockWorkerHandle(transports.shift()!));

	for (const workerId of [
		"worker-dispose-idle",
		"worker-dispose-fatal",
		"worker-dispose-aborted",
		"worker-dispose-running",
	]) {
		await manager.launchWorker({
			workerId,
			profileName: "reviewer",
			task: taskInput(`task-${workerId}`, `Dispose ${workerId}`),
			cwd: process.cwd(),
			tools: ["read"],
			extensionMode: "worker-minimal",
		});
	}

	await manager.promptWorker("worker-dispose-idle", "settle before disposal");
	idleTransport.completePrompt("<final_answer>headline: reusable worker settled</final_answer>");
	idleTransport.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();
	assert.equal(manager.getWorker("worker-dispose-idle")?.state.status, "idle");

	const terminalEvents = new Map<string, string[]>();
	manager.onEvent((worker, event) => {
		const events = terminalEvents.get(worker.workerId) ?? [];
		events.push(event.type);
		terminalEvents.set(worker.workerId, events);
	});
	await manager.promptWorker("worker-dispose-fatal", "fail before disposal");
	fatalTransport.stdout.write("{not valid RPC JSON}\n");
	await waitForMicrotasks();
	const fatalBeforeDispose = manager.getWorker("worker-dispose-fatal")?.state;
	assert.equal(fatalBeforeDispose?.status, "error");
	assert.match(fatalBeforeDispose?.error ?? "", /Failed to parse RPC line/);

	await manager.promptWorker("worker-dispose-aborted", "abort before disposal");
	await manager.abortWorker("worker-dispose-aborted");
	assert.equal(manager.getWorker("worker-dispose-aborted")?.state.status, "aborted");

	await manager.promptWorker("worker-dispose-running", "remain live until disposal");
	assert.equal(manager.getWorker("worker-dispose-running")?.state.status, "running");

	await manager.dispose();
	await waitForMicrotasks();

	assert.equal(manager.getWorker("worker-dispose-idle")?.state.status, "exited");
	assert.equal(manager.getWorker("worker-dispose-running")?.state.status, "exited");
	assert.equal(manager.getWorker("worker-dispose-aborted")?.state.status, "aborted");
	const fatalAfterDispose = manager.getWorker("worker-dispose-fatal")?.state;
	assert.equal(fatalAfterDispose?.status, "error");
	assert.equal(fatalAfterDispose?.error, fatalBeforeDispose?.error);
	for (const workerId of ["worker-dispose-fatal", "worker-dispose-aborted"]) {
		assert.equal(terminalEvents.get(workerId)?.filter((type) => type === "worker_settled").length ?? 0, 0);
	}
});

test("manager disposal deadline has explicit headroom beyond worker process fallback", () => {
	assert.ok(
		DEFAULT_HANDLE_DISPOSE_TIMEOUT_MS > WORKER_PROCESS_DISPOSE_MAX_MS,
		"manager timeout must not race the worker's Windows taskkill plus exit fallback deadline",
	);
});

test("launch cancellation covers pre-reservation, shared-probe, and post-spawn refresh windows", async () => {
	const alreadyAborted = new AbortController();
	alreadyAborted.abort();
	let preflightSpawns = 0;
	const preflightManager = new WorkerManager(() => {
		preflightSpawns += 1;
		return new MockWorkerHandle(new MockWorkerTransport());
	});
	await assert.rejects(
		preflightManager.launchWorker({
			workerId: "worker-aborted-before-reservation",
			profileName: "reviewer",
			task: taskInput("task-aborted-before-reservation", "Already aborted"),
			cwd: process.cwd(),
			signal: alreadyAborted.signal,
		}),
		/aborted/i,
	);
	assert.equal(preflightSpawns, 0);
	await preflightManager.launchWorker({
		workerId: "worker-aborted-before-reservation",
		profileName: "reviewer",
		task: taskInput("task-after-aborted-reservation", "Reservation was released"),
		cwd: process.cwd(),
	});
	await preflightManager.dispose();

	const probeGate = Promise.withResolvers<PiVersionProbeResult>();
	const sharedProbe = () => probeGate.promise;
	const sharedProbeTransports: MockWorkerTransport[] = [];
	const sharedProbeManager = new WorkerManager(() => {
		const transport = new MockWorkerTransport();
		sharedProbeTransports.push(transport);
		return new MockWorkerHandle(transport);
	}, sharedProbe);
	const cancelledProbe = new AbortController();
	const cancelledLaunch = sharedProbeManager.launchWorker({
		workerId: "worker-shared-probe-cancelled",
		profileName: "reviewer",
		task: taskInput("task-shared-probe-cancelled", "Cancel one probe waiter"),
		cwd: process.cwd(),
		signal: cancelledProbe.signal,
	});
	const survivingLaunch = sharedProbeManager.launchWorker({
		workerId: "worker-shared-probe-survives",
		profileName: "reviewer",
		task: taskInput("task-shared-probe-survives", "Keep peer waiter"),
		cwd: process.cwd(),
	});
	cancelledProbe.abort();
	await assert.rejects(cancelledLaunch, /aborted/i);
	probeGate.resolve({
		command: "pi",
		versionArgs: ["--version"],
		hostVersion: "1.1.0",
		minimumVersion: "1.1.0",
		workerVersion: "1.1.0",
		supported: true,
		mismatch: false,
	});
	await survivingLaunch;
	assert.equal(sharedProbeTransports.length, 1, "aborting one shared-probe waiter must not cancel its peer");
	await sharedProbeManager.dispose();

	const refreshTransport = new MockWorkerTransport({ hangCommands: ["get_state"] });
	const refreshHandle = new InstrumentedWorkerHandle(refreshTransport);
	let refreshLaunchCount = 0;
	const refreshManager = new WorkerManager(() => {
		refreshLaunchCount += 1;
		return refreshLaunchCount === 1
			? refreshHandle
			: new MockWorkerHandle(new MockWorkerTransport());
	}, undefined, { handleDisposeTimeoutMs: 50 });
	const pendingRefreshAbort = new AbortController();
	const pendingRefreshLaunch = refreshManager.launchWorker({
		workerId: "worker-pending-refresh",
		profileName: "reviewer",
		task: taskInput("task-pending-refresh", "Abort pending initial refresh"),
		cwd: process.cwd(),
		signal: pendingRefreshAbort.signal,
	});
	await waitForMicrotasks();
	assert.deepEqual(refreshTransport.commands.map((command) => command.type), ["get_state"]);
	pendingRefreshAbort.abort();
	await assert.rejects(pendingRefreshLaunch, /aborted/i);
	assert.equal(refreshHandle.disposeCalls, 1);
	assert.equal(refreshManager.hasWorker("worker-pending-refresh"), false);
	assert.equal(refreshTransport.commands.some((command) => command.type === "prompt"), false);
	await refreshManager.launchWorker({
		workerId: "worker-pending-refresh",
		profileName: "reviewer",
		task: taskInput("task-after-pending-refresh", "Reservation cleanup proof"),
		cwd: process.cwd(),
	});
	await refreshManager.dispose();
});

test("initial get_state has a 15 second deadline and startup dialogs shorten it once", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	for (const dialog of [false, true]) {
		const transport = new MockWorkerTransport({ hangCommands: ["get_state"] });
		const handle = new InstrumentedWorkerHandle(transport);
		const manager = new WorkerManager(() => handle);
		const launch = manager.launchWorker({ workerId: "stalled", profileName: "fixer", cwd: process.cwd(), task: taskInput("startup", "Startup") });
		await new Promise<void>(resolve => setImmediate(resolve));
		assert.equal(transport.commands[0]?.type, "get_state");
		const request = { type: "extension_ui_request", id: "first", method: "confirm" };
		if (dialog) transport.writeEvent(request);
		t.mock.timers.tick(dialog ? 999 : 14_999);
		if (dialog) transport.writeEvent({ ...request, id: "second" });
		await new Promise<void>(resolve => setImmediate(resolve));
		assert.equal(handle.disposeCalls, 0);
		t.mock.timers.tick(1);
		await assert.rejects(launch, dialog ? /Startup stalled/ : /get_state timed out/);
		assert.equal(handle.disposeCalls, 1);
		assert.equal(manager.hasWorker("stalled"), false);
	}
});

test("hung abort and handle disposal settle within configured deadlines", async () => {
	const transport = new MockWorkerTransport({ hangCommands: ["abort"] });
	const handle = new InstrumentedWorkerHandle(transport, "hang");
	const manager = new WorkerManager(() => handle, undefined, {
		abortTimeoutMs: 10,
		handleDisposeTimeoutMs: 10,
	});
	await manager.launchWorker({
		workerId: "worker-hung-abort",
		profileName: "reviewer",
		task: taskInput("task-hung-abort", "Bound cancellation"),
		cwd: process.cwd(),
	});
	const startedAt = Date.now();
	await assert.rejects(manager.abortWorker("worker-hung-abort"), /timed out/i);
	assert.ok(Date.now() - startedAt < 250, "abort and fallback disposal must remain bounded");
	assert.equal(handle.disposeCalls, 1);
	assert.equal(manager.getWorker("worker-hung-abort")?.state.status, "error");
});

test("dispose shares one outcome, cancels pending launches, and aggregates after every worker cleanup", async () => {
	const pendingProbe = Promise.withResolvers<PiVersionProbeResult>();
	const handles = [
		new InstrumentedWorkerHandle(new MockWorkerTransport(), "reject"),
		new InstrumentedWorkerHandle(new MockWorkerTransport(), "resolve"),
	];
	let activeLaunchIndex = 0;
	const manager = new WorkerManager(
		() => handles[activeLaunchIndex++]!,
		(options) => options.command === "pending-pi"
			? pendingProbe.promise
			: Promise.resolve({
				command: options.command ?? "pi",
				versionArgs: ["--version"],
				hostVersion: "1.1.0",
				minimumVersion: "1.1.0",
				workerVersion: "1.1.0",
				supported: true,
				mismatch: false,
			}),
		{ handleDisposeTimeoutMs: 25 },
	);
	for (const workerId of ["worker-dispose-fails", "worker-dispose-succeeds"]) {
		await manager.launchWorker({
			workerId,
			profileName: "reviewer",
			task: taskInput(`task-${workerId}`, `Dispose ${workerId}`),
			cwd: process.cwd(),
		});
	}
	const pendingLaunch = manager.launchWorker({
		workerId: "worker-dispose-pending-probe",
		profileName: "reviewer",
		task: taskInput("task-dispose-pending-probe", "Cancel pending launch"),
		cwd: process.cwd(),
		command: "pending-pi",
	});
	const firstDispose = manager.dispose();
	const secondDispose = manager.dispose();
	assert.equal(firstDispose, secondDispose, "concurrent callers must receive the shared disposal promise");
	await assert.rejects(firstDispose, (error: unknown) => {
		assert.ok(error instanceof AggregateError);
		assert.equal(error.errors.length, 1);
		return true;
	});
	await assert.rejects(pendingLaunch, /aborted|cancelled/i);
	assert.deepEqual(handles.map((handle) => handle.disposeCalls), [1, 1], "a failed cleanup must not skip peers");
	assert.equal(activeLaunchIndex, 2, "the cancelled pending probe must never spawn");
});

test("closeWorker rejects running workers", async () => {
	const manager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport({ autoCompletePrompt: false })));
	await manager.launchWorker({
		workerId: "worker-close-running",
		profileName: "reviewer",
		task: {
			taskId: "task-close-running",
			title: "Running",
			goal: "stay running",
			requestedBy: "orchestrator",
			profileName: "reviewer",
			cwd: process.cwd(),
			contextHints: [],
			createdAt: Date.now(),
		},
		cwd: process.cwd(),
		tools: ["read"],
		extensionMode: "worker-minimal",
	});
	await manager.promptWorker("worker-close-running", "go");
	await waitForMicrotasks();

	await assert.rejects(
		() => manager.closeWorker("worker-close-running"),
		/cannot be closed/i,
	);
});

test("assistant ring buffer records text deltas, emits chunk events, and respects from-index", async () => {
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));

	await manager.launchWorker({
		workerId: "worker-buffer-1",
		profileName: "reviewer",
		task: {
			taskId: "task-buffer-1",
			title: "Buffer test",
			goal: "Verify ring buffer",
			requestedBy: "orchestrator",
			profileName: "reviewer",
			cwd: process.cwd(),
			contextHints: [],
			createdAt: Date.now(),
		},
		cwd: process.cwd(),
		tools: ["read"],
		extensionMode: "worker-minimal",
	});

	const observed: Array<{ workerId: string; index: number; text: string }> = [];
	const off = manager.onAssistantChunk((workerId, chunk) => {
		observed.push({ workerId, index: chunk.index, text: chunk.text });
	});

	await manager.promptWorker("worker-buffer-1", "first");
	await waitForMicrotasks();
	transport.writeEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "alpha " } });
	transport.writeEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "beta " } });
	transport.writeEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "gamma" } });
	await waitForMicrotasks();
	off();

	const all = manager.getAssistantTail("worker-buffer-1");
	assert.ok(all.length >= 4);
	const texts = all.map((chunk) => chunk.text).join("");
	assert.match(texts, /alpha beta gamma/);
	for (let i = 1; i < all.length; i += 1) {
		assert.equal(all[i].index, all[i - 1].index + 1, "expected monotonic indexes");
	}

	const tail = manager.getAssistantTail("worker-buffer-1", all[all.length - 2].index);
	assert.equal(tail.length, 2);
	assert.equal(tail[0].index, all[all.length - 2].index);
	assert.ok(observed.length >= 4);
	assert.equal(observed[0].workerId, "worker-buffer-1");
});

test("assistant ring buffer keeps a single oversized chunk rather than self-evicting", async () => {
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));

	await manager.launchWorker({
		workerId: "worker-buffer-big",
		profileName: "reviewer",
		task: {
			taskId: "task-buffer-big",
			title: "Oversized chunk",
			goal: "Verify single-chunk preservation",
			requestedBy: "orchestrator",
			profileName: "reviewer",
			cwd: process.cwd(),
			contextHints: [],
			createdAt: Date.now(),
		},
		cwd: process.cwd(),
		tools: ["read"],
		extensionMode: "worker-minimal",
	});

	await manager.promptWorker("worker-buffer-big", "go");
	await waitForMicrotasks();
	const huge = "x".repeat(300 * 1024);
	transport.writeEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: huge } });
	await waitForMicrotasks();

	const chunks = manager.getAssistantTail("worker-buffer-big");
	assert.equal(chunks.length, 1, "oversized single chunk must be preserved");
	assert.equal(chunks[0].text.length, huge.length);
});

test("assistant ring buffer accepts a newline-heavy chunk without bypassing the byte cap", async () => {
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));

	await manager.launchWorker({
		workerId: "worker-buffer-newlines",
		profileName: "reviewer",
		task: {
			taskId: "task-buffer-newlines",
			title: "Newline chunk",
			goal: "Verify chunk-cap semantics under newline-heavy delta",
			requestedBy: "orchestrator",
			profileName: "reviewer",
			cwd: process.cwd(),
			contextHints: [],
			createdAt: Date.now(),
		},
		cwd: process.cwd(),
		tools: ["read"],
		extensionMode: "worker-minimal",
	});

	await manager.promptWorker("worker-buffer-newlines", "go");
	await waitForMicrotasks();
	const newlineHeavy = "x\n".repeat(2000) + "tail";
	transport.writeEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: newlineHeavy } });
	await waitForMicrotasks();

	const chunks = manager.getAssistantTail("worker-buffer-newlines");
	const totalBytes = chunks.reduce((sum, chunk) => sum + Buffer.byteLength(chunk.text, "utf8"), 0);
	assert.ok(totalBytes <= 256 * 1024, `byte cap must hold even when one chunk has 2000 newlines, got ${totalBytes}`);
	assert.ok(chunks.some((chunk) => chunk.text.includes("\n")), "chunk should preserve newlines as delivered");
});

test("assistant transcript storage caps retained text and exposes truncation in transcript reads", async () => {
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));

	await manager.launchWorker({
		workerId: "worker-transcript-cap",
		profileName: "reviewer",
		task: taskInput("task-transcript-cap", "Transcript cap"),
		cwd: process.cwd(),
		tools: ["read"],
		extensionMode: "worker-minimal",
	});
	await manager.promptWorker("worker-transcript-cap", "go");
	await waitForMicrotasks();
	const huge = `${"older\n".repeat(30_000)}tail-marker`;
	transport.writeEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: huge } });
	await waitForMicrotasks();

	const transcript = manager.getWorkerTranscript("worker-transcript-cap") ?? "";
	assert.match(transcript, /^\[transcript truncated: showing retained tail; omitted /);
	assert.match(transcript, /tail-marker$/);
	assert.doesNotMatch(transcript, /^older\nolder/);
	assert.ok(Buffer.byteLength(transcript, "utf8") < Buffer.byteLength(huge, "utf8"), "copied transcript should be smaller than full stream");
});

test("assistant ring buffer caps line and byte budget", async () => {
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));

	await manager.launchWorker({
		workerId: "worker-buffer-cap",
		profileName: "reviewer",
		task: {
			taskId: "task-buffer-cap",
			title: "Cap test",
			goal: "Verify cap",
			requestedBy: "orchestrator",
			profileName: "reviewer",
			cwd: process.cwd(),
			contextHints: [],
			createdAt: Date.now(),
		},
		cwd: process.cwd(),
		tools: ["read"],
		extensionMode: "worker-minimal",
	});

	await manager.promptWorker("worker-buffer-cap", "go");
	await waitForMicrotasks();
	const big = "x".repeat(1024);
	for (let i = 0; i < 300; i += 1) {
		transport.writeEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: big } });
	}
	await waitForMicrotasks();

	const chunks = manager.getAssistantTail("worker-buffer-cap");
	const totalBytes = chunks.reduce((sum, chunk) => sum + Buffer.byteLength(chunk.text, "utf8"), 0);
	assert.ok(totalBytes <= 256 * 1024, `expected byte cap respected, got ${totalBytes}`);
	assert.ok(chunks.length <= 4096, `expected chunk cap respected, got ${chunks.length}`);
	const last = chunks[chunks.length - 1];
	assert.ok(last.index >= 299, `expected monotonic indexes preserved across cap, last=${last.index}`);
});

test("tool results trigger cumulative stats without adding assistant Activity, transcripts, relays, or message usage", async () => {
	const transport = new MockWorkerTransport({ autoCompletePrompt: false, sessionStats: { cost: 0.02345 } });
	const manager = await launchRuntimeTestWorker("message-roles", transport);
	try {
		await manager.promptWorker("message-roles", "Inspect a file");
		await waitForMicrotasks();
		const before = manager.getWorker("message-roles")!.state;
		const transcript = manager.getWorkerTranscript("message-roles");
		const count = manager.getWorkerActivity("message-roles")!.length;
		const text = "# File content\n<final_answer>Not an agent result</final_answer>\n<relay_question>Not a question</relay_question>";
		for (const role of ["toolResult", "user", "system"]) {
			transport.writeEvent({ type: "message_end", message: { role, content: [{ type: "text", text }], usage: { input: 9999, output: 9999, cost: { total: 100 } } } });
		}
		await waitForMicrotasks();
		assert.equal(manager.getWorkerActivity("message-roles")!.length, count);
		transport.writeEvent({ type: "tool_execution_start", toolCallId: "read-1", toolName: "read", args: { path: "README.md" } });
		transport.writeEvent({ type: "tool_execution_end", toolCallId: "read-1", toolName: "read", result: { content: [{ type: "text", text }] }, isError: false });
		await waitForMicrotasks();
		const after = manager.getWorker("message-roles")!.state;
		assert.equal(manager.getWorkerTranscript("message-roles"), transcript);
		assert.equal(after.finalAnswer, before.finalAnswer);
		assert.deepEqual(after.pendingRelayQuestions, before.pendingRelayQuestions);
		assert.deepEqual(after.usage, { ...before.usage, costUsd: 0.02345, contextTokens: undefined,
			contextWindow: undefined, contextPercent: undefined, contextRemainingTokens: undefined });
		assert.equal(transport.commands.filter(command => command.type === "get_session_stats").length, 1);
		assert.equal(after.status, "running");
		const activity = manager.getWorkerActivity("message-roles")!;
		assert.equal(activity.filter((event) => event.toolCallId === "read-1").length, 1);
		assert.equal(activity.at(-1)?.toolName, "read");
		assert.match(activity.at(-1)?.outputSnippet ?? "", /# File content/);
		assert.ok(!manager.getWorkerConsole("message-roles")?.some((event) => event.kind === "assistant_message" && event.text.includes("# File content")));
		transport.writeEvent({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "<final_answer>Actual agent result</final_answer>" }] } });
		await waitForMicrotasks();
		assert.equal(manager.getWorker("message-roles")!.state.finalAnswer, "Actual agent result");
	} finally {
		await manager.dispose();
	}
});

test("tool Activity summarizes paths and searches while Raw retains arguments", async () => {
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const manager = await launchRuntimeTestWorker("tool-summary", transport);
	try {
		await manager.promptWorker("tool-summary", "Inspect files");
		const cases = [
			{ name: "read", args: { path: "src/ui/overlay.ts", offset: 12 }, summary: "src/ui/overlay.ts" },
			{ name: "write", args: { path: "notes.md", content: "long content" }, summary: "notes.md" },
			{ name: "edit", args: { path: "notes.md", oldText: "old", newText: "new" }, summary: "notes.md" },
			{ name: "ls", args: { path: "src" }, summary: "src" },
			{ name: "grep", args: { pattern: "renderConsole", path: "src" }, summary: '"renderConsole" in src' },
			{ name: "find", args: { pattern: "*.ts" }, summary: '"*.ts"' },
			{ name: "custom", args: { query: "other input" }, summary: '{"query":"other input"}' },
		];
		for (const [index, entry] of cases.entries()) {
			transport.writeEvent({ type: "tool_execution_start", toolCallId: String(index), toolName: entry.name, args: entry.args });
		}
		await waitForMicrotasks();
		const activity = manager.getWorkerActivity("tool-summary") ?? [];
		for (const [index, entry] of cases.entries()) assert.equal(activity.find((event) => event.toolCallId === String(index))?.summary, entry.summary);
		assert.ok(manager.getWorkerConsole("tool-summary")?.some((event) => event.text.includes('"offset":12')));
	} finally {
		await manager.dispose();
	}
});

test("activity stream pairs tool start and end into bounded command entries while preserving raw console", async () => {
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));

	await manager.launchWorker({
		workerId: "worker-activity-tool",
		profileName: "reviewer",
		task: taskInput("task-activity-tool", "Activity tool"),
		cwd: process.cwd(),
		tools: ["bash"],
		extensionMode: "worker-minimal",
	});
	await manager.promptWorker("worker-activity-tool", "run command");
	await waitForMicrotasks();

	transport.writeEvent({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "npm test" } });
	transport.writeEvent({
		type: "tool_execution_end",
		toolCallId: "call-1",
		toolName: "bash",
		result: { content: [{ type: "text", text: "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight" }] },
		isError: false,
	});
	await waitForMicrotasks();

	const activity = manager.getWorkerActivity("worker-activity-tool") ?? [];
	const command = activity.find((event) => event.toolCallId === "call-1");
	assert.ok(command);
	assert.equal(command.actionKind, "command");
	assert.equal(command.status, "completed");
	assert.equal(command.label, "Ran npm test");
	assert.equal(command.command, "npm test");
	assert.match(command.outputSnippet ?? "", /one\ntwo/);
	assert.doesNotMatch(command.outputSnippet ?? "", /seven/);
	assert.equal(command.hiddenLineCount, 2);
	assert.equal(command.sourceEvent, "worker_tool_finished");

	const consoleEvents = manager.getWorkerConsole("worker-activity-tool") ?? [];
	assert.ok(consoleEvents.some((event) => event.kind === "tool_start" && event.text.includes("npm test")));
	assert.ok(consoleEvents.some((event) => event.kind === "tool_end" && event.text.includes("one")));
});

test("activity stream extracts process and final-answer summaries without adding persisted fields", async () => {
	const finalAnswerBody = [
		"headline: implemented activity lane",
		"risks:",
		"- overlay wiring remains separate",
		"next_recommendation: hand off to UI lane",
	].join("\n");
	const transport = new MockWorkerTransport({
		promptText: `mapping runtime state\n<final_answer>\n${finalAnswerBody}\n</final_answer>`,
	});
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));
	const observed: string[] = [];
	const off = manager.onActivityEvent((workerId, event) => observed.push(`${workerId}:${event.actionKind}:${event.label}`));

	await manager.launchWorker({
		workerId: "worker-activity-final",
		profileName: "reviewer",
		task: taskInput("task-activity-final", "Activity final"),
		cwd: process.cwd(),
		tools: ["read"],
		extensionMode: "worker-minimal",
	});
	await manager.promptWorker("worker-activity-final", "summarize");
	await waitForMicrotasks();
	await waitForMicrotasks();
	manager.getWorkerActivity("worker-activity-final");
	const worker = manager.getWorker("worker-activity-final");
	const activity = manager.getWorkerActivity("worker-activity-final") ?? [];
	const processEntry = activity.find((event) => event.actionKind === "process");
	const finalEntry = activity.find((event) => event.actionKind === "final_summary");
	assert.ok(processEntry);
	assert.match(processEntry.summary ?? "", /Working on:/);
	assert.ok(finalEntry);
	assert.equal(finalEntry.label, "Final answer");
	assert.equal(finalEntry.finalSummaryFields?.headline, "implemented activity lane");
	assert.deepEqual(finalEntry.finalSummaryFields?.risks, ["overlay wiring remains separate"]);
	assert.equal(finalEntry.finalSummaryFields?.nextRecommendation, "hand off to UI lane");
	assert.match(finalEntry.summary ?? "", /implemented activity lane/);
	assert.equal((worker?.state as Record<string, unknown>).activity, undefined);
	assert.ok(observed.some((event) => event.includes("worker-activity-final:final_summary:Final answer")));
	off();
});

test("activity stream classifies streamed final-answer deltas instead of exposing raw tags as Thinking", async () => {
	const finalAnswerBody = [
		"headline: streamed final summary",
		"risks:",
		"- none",
		"next_recommendation: reviewer spot-check",
	].join("\n");
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));

	await manager.launchWorker({
		workerId: "worker-stream-final",
		profileName: "reviewer",
		task: taskInput("task-stream-final", "Stream final"),
		cwd: process.cwd(),
		tools: ["read"],
		extensionMode: "worker-minimal",
	});
	await manager.promptWorker("worker-stream-final", "stream a final answer");
	await waitForMicrotasks();

	transport.writeEvent({
		type: "message_update",
		assistantMessageEvent: {
			type: "text_delta",
			delta: `\n<final_answer>\n${finalAnswerBody}\n</final_answer>\n${".".repeat(260)}`,
		},
	});
	await waitForMicrotasks();

	const activity = manager.getWorkerActivity("worker-stream-final") ?? [];
	const finalEntry = activity.find((event) => event.actionKind === "final_summary");
	assert.ok(finalEntry);
	assert.equal(finalEntry.finalSummaryFields?.headline, "streamed final summary");
	const rawTaggedThinking = activity.find((event) => event.actionKind === "process" && /<\/?final[_\s-]?answer>/i.test(event.summary ?? ""));
	assert.equal(rawTaggedThinking, undefined);
});

test("long final-answer bodies never become Thinking rows across stream flushes", async () => {
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const manager = await launchRuntimeTestWorker("long-report", transport);
	try {
		await manager.promptWorker("long-report", "Write a report");
		await waitForMicrotasks();
		manager.getWorkerActivity("long-report");
		const before = manager.getWorkerActivity("long-report")!.length;
		const send = (delta: string) => transport.writeEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
		for (const char of "<final_answer>") {
			send(char);
			await waitForMicrotasks();
			manager.getWorkerActivity("long-report");
		}
		const headline = "headline: Report complete\n";
		send(headline);
		for (let index = 0; index < 20; index += 1) {
			send(`report section ${index}: ${"verification details ".repeat(30)}\n`);
			await waitForMicrotasks();
			const activity = manager.getWorkerActivity("long-report")!;
			assert.equal(activity.length, before, "report chunks must remain out of Activity while the block is open");
		}
		for (const char of "</final_answer>") {
			send(char);
			await waitForMicrotasks();
			manager.getWorkerActivity("long-report");
		}
		transport.writeEvent({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `<final_answer>${manager.getWorker("long-report")!.state.finalAnswer}</final_answer>` }] } });
		await waitForMicrotasks();
		const final = manager.getWorkerActivity("long-report")!.slice(before);
		assert.equal(final.length, 1);
		assert.equal(final[0]?.actionKind, "final_summary");
		assert.equal(final[0]?.finalSummaryFields?.headline, "Report complete");
		assert.match(manager.getWorker("long-report")!.state.finalAnswer ?? "", /report section 19/);
		assert.ok(manager.getWorkerConsole("long-report")!.some((event) => event.kind === "assistant_text" && event.text.includes("report section")), "Raw must retain streaming diagnostics");
	} finally {
		await manager.dispose();
	}
});

test("activity stream preserves split streamed final-answer blocks across read-side flushes", async () => {
	const finalAnswerBody = [
		"headline: split stream summary",
		"risks:",
		"- flush boundary handled",
		"next_recommendation: merge after review",
	].join("\n");
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));

	await manager.launchWorker({
		workerId: "worker-split-final",
		profileName: "reviewer",
		task: taskInput("task-split-final", "Split final"),
		cwd: process.cwd(),
		tools: ["read"],
		extensionMode: "worker-minimal",
	});
	await manager.promptWorker("worker-split-final", "stream split final answer");
	await waitForMicrotasks();

	manager.getWorkerActivity("worker-split-final");
	transport.writeEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "\n<final_answer>\nheadline: split" } });
	await waitForMicrotasks();
	manager.getWorkerActivity("worker-split-final");
	transport.writeEvent({
		type: "message_update",
		assistantMessageEvent: { type: "text_delta", delta: ` stream summary\n${finalAnswerBody.split("\n").slice(1).join("\n")}\n</final_answer>` },
	});
	await waitForMicrotasks();

	const activity = manager.getWorkerActivity("worker-split-final") ?? [];
	const finalEntries = activity.filter((event) => event.actionKind === "final_summary");
	assert.equal(finalEntries.length, 1);
	assert.equal(finalEntries[0].finalSummaryFields?.headline, "split stream summary");
	assert.equal(finalEntries[0].finalSummaryFields?.nextRecommendation, "merge after review");
	assert.equal(manager.getWorker("worker-split-final")?.state.finalAnswer, finalAnswerBody);
	const rawTaggedThinking = activity.find((event) => event.actionKind === "process" && /<\/?final[_\s-]?answer>/i.test(event.summary ?? ""));
	assert.equal(rawTaggedThinking, undefined);
});

test("activity stream dedupes streamed and canonical final-answer summaries", async () => {
	const finalAnswer = [
		"headline: one canonical summary",
		"risks:",
		"- duplicate suppressed",
		"next_recommendation: ship once",
	].join("\n");
	const finalAnswerText = `<final_answer>\n${finalAnswer}\n</final_answer>`;
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));

	await manager.launchWorker({
		workerId: "worker-dedupe-final",
		profileName: "reviewer",
		task: taskInput("task-dedupe-final", "Dedupe final"),
		cwd: process.cwd(),
		tools: ["read"],
		extensionMode: "worker-minimal",
	});
	await manager.promptWorker("worker-dedupe-final", "stream then end");
	await waitForMicrotasks();

	transport.writeEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: finalAnswerText } });
	await waitForMicrotasks();
	manager.getWorkerActivity("worker-dedupe-final");
	transport.completePrompt(`preamble\n${finalAnswerText}\ntrailing`);
	await waitForMicrotasks();

	const finalEntries = (manager.getWorkerActivity("worker-dedupe-final") ?? []).filter((event) => event.actionKind === "final_summary");
	assert.equal(finalEntries.length, 1);
	assert.equal(finalEntries[0].finalSummaryFields?.headline, "one canonical summary");
});

test("activity getters do not flush token-sized streamed thinking into durable process rows", async () => {
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));

	await manager.launchWorker({
		workerId: "worker-read-stable",
		profileName: "reviewer",
		task: taskInput("task-read-stable", "Read stability"),
		cwd: process.cwd(),
		tools: ["read"],
		extensionMode: "worker-minimal",
	});
	await manager.promptWorker("worker-read-stable", "stream tiny deltas");
	await waitForMicrotasks();
	for (const delta of ["a", "b", "c", "d", "e"]) {
		transport.writeEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
		manager.getWorkerActivity("worker-read-stable");
		manager.getWorkerConsole("worker-read-stable");
	}
	await waitForMicrotasks();

	const activityBeforeBoundary = manager.getWorkerActivity("worker-read-stable") ?? [];
	assert.equal(activityBeforeBoundary.filter((event) => event.actionKind === "process" && event.label === "Thinking").length, 0);
	transport.writeEvent({ type: "tool_execution_start", toolCallId: "boundary", toolName: "read", args: { path: "x.ts" } });
	await waitForMicrotasks();
	const activityAfterBoundary = manager.getWorkerActivity("worker-read-stable") ?? [];
	const thinking = activityAfterBoundary.filter((event) => event.actionKind === "process" && event.label === "Thinking");
	assert.equal(thinking.length, 1);
	assert.match(thinking[0].summary ?? "", /abcde$/);
});

test("activity reads can discover final answers without emitting token-sized thinking", async () => {
	const finalAnswer = [
		"headline: read-side final freshness",
		"risks:",
		"- none",
		"next_recommendation: copy inspect can read it",
	].join("\n");
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));

	await manager.launchWorker({
		workerId: "worker-read-final",
		profileName: "reviewer",
		task: taskInput("task-read-final", "Read final"),
		cwd: process.cwd(),
		tools: ["read"],
		extensionMode: "worker-minimal",
	});
	await manager.promptWorker("worker-read-final", "stream final");
	await waitForMicrotasks();
	transport.writeEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: `<final_answer>\n${finalAnswer}\n</final_answer>` } });
	await waitForMicrotasks();

	const activity = manager.getWorkerActivity("worker-read-final") ?? [];
	const finalEntry = activity.find((event) => event.actionKind === "final_summary");
	assert.ok(finalEntry);
	assert.equal(finalEntry.finalSummaryFields?.headline, "read-side final freshness");
	assert.equal(manager.getWorker("worker-read-final")?.state.finalAnswer, finalAnswer);
	assert.equal(activity.find((event) => event.actionKind === "process" && event.label === "Thinking"), undefined);
});

test("activity cap prunes pending tool mappings and preserves standalone finishes", async () => {
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));

	await manager.launchWorker({
		workerId: "worker-pruned-finish",
		profileName: "reviewer",
		task: taskInput("task-pruned-finish", "Pruned finish"),
		cwd: process.cwd(),
		tools: ["read"],
		extensionMode: "worker-minimal",
	});
	await manager.promptWorker("worker-pruned-finish", "many tools");
	await waitForMicrotasks();
	for (let i = 0; i < 620; i += 1) {
		transport.writeEvent({ type: "tool_execution_start", toolCallId: `pruned-${i}`, toolName: "read", args: { path: `file-${i}.ts` } });
	}
	transport.writeEvent({
		type: "tool_execution_end",
		toolCallId: "pruned-0",
		toolName: "read",
		result: { content: [{ type: "text", text: "old start finished after pruning" }] },
		isError: false,
	});
	await waitForMicrotasks();

	const activity = manager.getWorkerActivity("worker-pruned-finish") ?? [];
	assert.ok(activity.length <= 500);
	const finish = activity.find((event) => event.toolCallId === "pruned-0");
	assert.ok(finish);
	assert.equal(finish.status, "completed");
	assert.equal(finish.outputSnippet, "old start finished after pruning");
	assert.equal(finish.label, "read finished");
});

test("activity stream remains bounded independently from console events", async () => {
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));

	await manager.launchWorker({
		workerId: "worker-activity-cap",
		profileName: "reviewer",
		task: taskInput("task-activity-cap", "Activity cap"),
		cwd: process.cwd(),
		tools: ["read"],
		extensionMode: "worker-minimal",
	});
	await manager.promptWorker("worker-activity-cap", "many events");
	await waitForMicrotasks();
	for (let i = 0; i < 620; i += 1) {
		transport.writeEvent({ type: "tool_execution_start", toolCallId: `call-${i}`, toolName: "read", args: { path: `file-${i}.ts` } });
	}
	await waitForMicrotasks();

	const activity = manager.getWorkerActivity("worker-activity-cap") ?? [];
	const consoleEvents = manager.getWorkerConsole("worker-activity-cap") ?? [];
	assert.ok(activity.length <= 500, `activity buffer should be capped, got ${activity.length}`);
	assert.ok(consoleEvents.length <= 500, `console buffer should be capped, got ${consoleEvents.length}`);
	assert.ok(activity.at(-1)?.summary?.includes("file-619.ts"));
	assert.ok(consoleEvents.at(-1)?.text.includes("file-619.ts"));
});

test("activity stream keeps IDs unique after cap pruning so tool finishes patch the intended row", async () => {
	const originalDateNow = Date.now;
	Date.now = () => 123_456;
	try {
		const transport = new MockWorkerTransport({ autoCompletePrompt: false });
		const manager = new WorkerManager(() => new MockWorkerHandle(transport));

		await manager.launchWorker({
			workerId: "worker-activity-id-cap",
			profileName: "reviewer",
			task: taskInput("task-activity-id-cap", "Activity id cap"),
			cwd: process.cwd(),
			tools: ["read"],
			extensionMode: "worker-minimal",
		});
		await manager.promptWorker("worker-activity-id-cap", "many same-ms events");
		await waitForMicrotasks();
		for (let i = 0; i < 620; i += 1) {
			transport.writeEvent({ type: "tool_execution_start", toolCallId: `same-ms-${i}`, toolName: "read", args: { path: `file-${i}.ts` } });
		}
		transport.writeEvent({
			type: "tool_execution_end",
			toolCallId: "same-ms-619",
			toolName: "read",
			result: { content: [{ type: "text", text: "latest finished" }] },
			isError: false,
		});
		await waitForMicrotasks();

		const activity = manager.getWorkerActivity("worker-activity-id-cap") ?? [];
		const ids = activity.map((event) => event.id);
		assert.equal(new Set(ids).size, ids.length, "retained activity IDs must remain unique after cap pruning");
		const latest = activity.find((event) => event.toolCallId === "same-ms-619");
		assert.ok(latest);
		assert.equal(latest.status, "completed");
		assert.equal(latest.outputSnippet, "latest finished");
		const incorrectlyPatched = activity.find((event) => event.toolCallId !== "same-ms-619" && event.outputSnippet === "latest finished");
		assert.equal(incorrectlyPatched, undefined);
	} finally {
		Date.now = originalDateNow;
	}
});

test("applyNormalizedEvent captures <final_answer> contents on message_end", async () => {
	const finalAnswerBody = "headline: guard regression verified\nfiles:\n- src/runtime/worker-manager.ts";
	const transport = new MockWorkerTransport({
		promptText: `some chatter\n<final_answer>\n${finalAnswerBody}\n</final_answer>\ntrailing`,
	});
	const manager = new WorkerManager(() => new MockWorkerHandle(transport));

	await manager.launchWorker({
		workerId: "worker-final-1",
		profileName: "reviewer",
		task: {
			taskId: "task-final-1",
			title: "Final answer capture",
			goal: "Populate finalAnswer from the message_end event",
			requestedBy: "orchestrator",
			profileName: "reviewer",
			cwd: process.cwd(),
			contextHints: [],
			createdAt: Date.now(),
		},
		cwd: process.cwd(),
		tools: ["read"],
		extensionMode: "worker-minimal",
	});

	await manager.promptWorker("worker-final-1", "deliver the final answer");
	await waitForMicrotasks();
	await waitForMicrotasks();

	const worker = manager.getWorker("worker-final-1");
	assert.ok(worker?.state.finalAnswer);
	assert.match(worker!.state.finalAnswer!, /headline: guard regression verified/);
	assert.match(worker!.state.finalAnswer!, /src\/runtime\/worker-manager\.ts/);
	assert.doesNotMatch(worker!.state.finalAnswer!, /trailing/);
	assert.doesNotMatch(worker!.state.finalAnswer!, /some chatter/);
});

for (const [stopReason, expectedStatus, expectedError] of [
	["error", "error", "Provider quota exhausted"],
	["aborted", "aborted", "Worker response was aborted"],
	["length", "error", "result is incomplete"],
] as const) {
	test(`settlement reports an unrecovered ${stopReason} without losing partial output`, async () => {
		const transport = new MockWorkerTransport({ autoCompletePrompt: false });
		const manager = await launchRuntimeTestWorker("outcome", transport);
		try {
			await manager.promptWorker("outcome", "work");
			transport.writeEvent({ type: "message_end", message: {
				role: "assistant", content: [{ type: "text", text: "Partial result" }], stopReason,
				...(stopReason === "error" ? { errorMessage: expectedError } : {}),
			} });
			transport.writeEvent({ type: "agent_end", messages: [], willRetry: false });
			transport.setState({ isStreaming: false });
			await manager.refreshState("outcome");
			assert.equal(manager.getWorker("outcome")?.state.status, "running");
			transport.writeEvent({ type: "agent_settled" });
			assert.equal(manager.getWorker("outcome")?.state.status, expectedStatus);
			assert.match(manager.getWorker("outcome")?.state.error ?? "", new RegExp(expectedError));
			assert.match(manager.getWorkerTranscript("outcome") ?? "", /Partial result/);
			const activityCount = manager.getWorkerActivity("outcome")?.length;
			transport.writeEvent({ type: "agent_settled" });
			assert.equal(manager.getWorkerActivity("outcome")?.length, activityCount);
			await assert.rejects(manager.promptWorker("outcome", "new work"), /cannot receive messages/);
		} finally { await manager.dispose(); }
	});
}

test("provider retry and compaction diagnostics stay running until a recovered success settles", async () => {
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const manager = await launchRuntimeTestWorker("recovery", transport);
	try {
		await manager.promptWorker("recovery", "work");
		transport.writeEvent({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "transient" } });
		transport.writeEvent({ type: "agent_end", messages: [], willRetry: true });
		for (const event of [
			{ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 50, errorMessage: "transient" },
			{ type: "compaction_start", reason: "threshold" },
			{ type: "compaction_end", reason: "threshold", aborted: false, errorMessage: "summary failed", willRetry: false },
			{ type: "compaction_start", reason: "overflow" },
			{ type: "compaction_end", reason: "overflow", aborted: false, willRetry: true },
			{ type: "auto_retry_end", attempt: 1, success: true },
		]) {
			transport.writeEvent(event);
			assert.equal(manager.getWorker("recovery")?.state.status, "running");
		}
		const labels = manager.getWorkerActivity("recovery")!.map((event) => event.label);
		assert.ok(labels.includes("Compaction failed"));
		assert.ok(labels.includes("Provider retry scheduled"));
		assert.ok(labels.includes("Provider retry finished"));
		transport.writeEvent({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "<final_answer>Recovered</final_answer>" }], stopReason: "stop" } });
		transport.writeEvent({ type: "agent_settled" });
		assert.equal(manager.getWorker("recovery")?.state.status, "idle");
		assert.equal(manager.getWorker("recovery")?.state.error, undefined);
		assert.equal(manager.getWorker("recovery")?.state.finalAnswer, "Recovered");
		const count = manager.getWorkerActivity("recovery")?.length;
		transport.writeEvent({ type: "compaction_start", reason: "threshold" });
		assert.equal(manager.getWorkerActivity("recovery")?.length, count);
	} finally { await manager.dispose(); }
});

test("cancellation clears queued work before abort and rejects concurrent delivery", async () => {
	const transport = new MockWorkerTransport({ autoCompletePrompt: false, hangCommands: ["clear_queue"] });
	const manager = await launchRuntimeTestWorker("cancel-queue", transport);
	try {
		await manager.promptWorker("cancel-queue", "work");
		const cancellation = manager.abortWorker("cancel-queue");
		await assert.rejects(manager.steerWorker("cancel-queue", "late steer"), /cannot receive messages/);
		await assert.rejects(manager.followUpWorker("cancel-queue", "late followup"), /cannot receive messages/);
		await assert.rejects(manager.promptWorker("cancel-queue", "late prompt"), /cannot receive messages/);
		assert.equal(transport.commands.some((command) => command.type === "abort"), false);
		const clear = transport.commands.find((command) => command.type === "clear_queue")!;
		transport.writeEvent({ type: "response", command: "clear_queue", id: clear.id, success: true, data: { steering: ["private queued text"], followUp: ["more private text"] } });
		await cancellation;
		assert.deepEqual(transport.commands.slice(-2).map((command) => command.type), ["clear_queue", "abort"]);
		assert.equal(manager.getWorker("cancel-queue")?.state.status, "aborted");
		assert.doesNotMatch(JSON.stringify(manager.getWorkerConsole("cancel-queue")), /private/);
	} finally { await manager.dispose(); }
});

test("hung queue clearing terminates the process without sending abort", async () => {
	const transport = new MockWorkerTransport({ hangCommands: ["clear_queue"] });
	const handle = new InstrumentedWorkerHandle(transport);
	const manager = new WorkerManager(() => handle, undefined, { abortTimeoutMs: 10 });
	await manager.launchWorker({ workerId: "hung-clear", profileName: "reviewer", task: taskInput("hung-clear", "Cancel"), cwd: process.cwd() });
	try {
		await assert.rejects(manager.abortWorker("hung-clear"), /worker process was terminated/);
		assert.equal(handle.disposeCalls, 1);
		assert.equal(transport.commands.some((command) => command.type === "abort"), false);
		assert.equal(manager.getWorker("hung-clear")?.state.status, "aborted");
	} finally { await manager.dispose(); }
	assert.equal(handle.disposeCalls, 1, "manager shutdown shares abort fallback cleanup");
});

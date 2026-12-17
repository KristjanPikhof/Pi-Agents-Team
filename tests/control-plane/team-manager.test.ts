import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { createDefaultTeamState, DEFAULT_TEAM_CONFIG } from "../../src/config";
import { TeamManager } from "../../src/control-plane/team-manager";
import { TaskRegistry } from "../../src/control-plane/task-registry";
import { WorkerManager } from "../../src/runtime/worker-manager";
import type { WorkerProcessOptions } from "../../src/runtime/worker-process";
import { resolveProfile } from "../../src/profiles/loader";
import { MockWorkerHandle, MockWorkerTransport, waitForMicrotasks } from "../runtime/test-helpers";
import { buildTeamWidgetLines } from "../../src/ui/status-widget";
import type { WorkerRuntimeState } from "../../src/types";

async function settleTransport(transport: MockWorkerTransport | undefined): Promise<void> {
	transport?.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();
	await waitForMicrotasks();
}

function createMockWorkerManager(options?: ConstructorParameters<typeof MockWorkerTransport>[0]) {
	const transports: MockWorkerTransport[] = [];
	const workerManager = new WorkerManager(() => {
		const transport = new MockWorkerTransport(options);
		transports.push(transport);
		return new MockWorkerHandle(transport);
	});
	return { workerManager, transports };
}

const writer = {
	title: "Update", goal: "Edit files", profileName: "fixer", cwd: process.cwd(),
	pathScope: { roots: ["src"], allowWrite: true, allowReadOutsideRoots: false },
};

test("brief validation precedes launch and applies unchanged to reuse", async t => {
	const { workerManager, transports } = createMockWorkerManager({ autoCompletePrompt: false });
	const team = new TeamManager({ workerManager });
	t.after(() => team.dispose());
	await assert.rejects(team.delegateTask({ ...writer, pathScope: undefined }), /explicit writable path scope/);
	await assert.rejects(team.delegateTask({ ...writer, pathScope: { ...writer.pathScope, roots: [""] } }), /nonblank/);
	await assert.rejects(team.delegateTask({ ...writer, requiredChecks: ["x".repeat(32768)] }), /32768/);
	assert.equal(transports.length, 0);
	const brief = { ...writer, acceptanceCriteria: ["ready"], requiredChecks: ["npm test"] };
	const first = await team.delegateTask(brief);
	await settleTransport(transports[0]);
	const second = await team.delegateTask({ ...brief, reuseWorkerId: first.worker.workerId });
	for (const result of [first, second]) {
		assert.deepEqual(result.task?.acceptanceCriteria, ["ready"]);
		assert.deepEqual(result.task?.requiredChecks, ["npm test"]);
	}
});

test("write reservations serialize launch, reuse and idle wake through settlement, not agent_end", async t => {
	const { workerManager, transports } = createMockWorkerManager({ autoCompletePrompt: false });
	const team = new TeamManager({ workerManager });
	t.after(() => team.dispose());
	const first = team.delegateTask(writer);
	await assert.rejects(team.delegateTask(writer), /w1.*t1.*narrow.*defer.*override/i);
	await first;
	assert.equal(transports.length, 1);
	transports[0]!.writeEvent({ type: "agent_end", messages: [] });
	await waitForMicrotasks();
	await assert.rejects(team.delegateTask(writer), /w1.*t1/);
	await settleTransport(transports[0]);
	const reuse = team.delegateTask({ ...writer, reuseWorkerId: "w1" });
	await assert.rejects(team.delegateTask(writer), /w1/);
	await assert.rejects(team.messageWorker("w1", "race"), /reserved|pending/);
	await reuse;
	await settleTransport(transports[0]);
	const other = await team.delegateTask(writer);
	await assert.rejects(team.messageWorker("w1", "wake", "follow_up"), /defer/);
	await assert.rejects(team.delegateTask({ ...writer, reuseWorkerId: "w1" }), /defer/);
	await team.cancelWorker(other.worker.workerId);
	assert.equal((await team.messageWorker("w1", "wake", "follow_up")).delivery, "prompt");
	assert.equal((await team.messageWorker("w1", "queue", "follow_up")).delivery, "follow_up");
	await assert.rejects(team.delegateTask(writer), /w1/);
	await settleTransport(transports[0]);
	await team.delegateTask(writer);
});

test("overlap override binds exact roots and owner generation and never grants write rights", async t => {
	const { workerManager, transports } = createMockWorkerManager({ autoCompletePrompt: false });
	const team = new TeamManager({ workerManager });
	t.after(() => team.dispose());
	await team.delegateTask(writer);
	let writeScopeOverride = "";
	await assert.rejects(team.delegateTask(writer), (error: Error) => {
		writeScopeOverride = /writeScopeOverride=([a-f0-9]+)/.exec(error.message)?.[1] ?? "";
		return !!writeScopeOverride;
	});
	await assert.rejects(team.delegateTask({ ...writer, profileName: "reviewer", writeScopeOverride }), /Read-only/);
	await assert.rejects(team.delegateTask({ ...writer, pathScope: { ...writer.pathScope, roots: ["src/ui"] }, writeScopeOverride }), /defer/);
	await team.delegateTask({ ...writer, writeScopeOverride });
	await assert.rejects(team.delegateTask({ ...writer, writeScopeOverride }), /defer/);
	await settleTransport(transports[0]);
	await settleTransport(transports[1]);
	await team.messageWorker("w1", "wake");
	await assert.rejects(team.delegateTask({ ...writer, writeScopeOverride }), /defer/);
});

test("writer launch failure, failed reuse refresh and exit leave no stale reservations", async t => {
	let fail = true;
	const options = { autoCompletePrompt: false, rejectSessionStats: "" };
	const transport = new MockWorkerTransport(options);
	const workerManager = new WorkerManager(() => {
		if (fail) throw new Error("launch denied");
		return new MockWorkerHandle(transport);
	});
	const team = new TeamManager({ workerManager });
	t.after(() => team.dispose());
	await assert.rejects(team.delegateTask(writer), /Worker launch failed/);
	fail = false;
	const { worker } = await team.delegateTask(writer);
	await settleTransport(transport);
	options.rejectSessionStats = "refresh denied";
	await assert.rejects(team.delegateTask({ ...writer, reuseWorkerId: worker.workerId }), /refresh denied/);
	options.rejectSessionStats = "";
	await team.messageWorker(worker.workerId, "wake");
	transport.kill();
	await waitForMicrotasks();
	fail = true;
	await assert.rejects(team.delegateTask(writer), /Worker launch failed/);
});

test("a targeted wake override keeps ownership through a timed out broadcast receipt", async t => {
	const options = { autoCompletePrompt: false, hangCommands: [] as string[] };
	const { workerManager, transports } = createMockWorkerManager(options);
	const team = new TeamManager({ workerManager, broadcastTimeoutMs: 20 });
	t.after(() => team.dispose());
	await team.delegateTask(writer);
	await settleTransport(transports[0]);
	await team.delegateTask(writer);
	let token = "";
	await assert.rejects(team.messageWorker("w1", "wake"), (error: Error) => {
		token = /writeScopeOverride=([a-f0-9]+)/.exec(error.message)?.[1] ?? "";
		return !!token;
	});
	await assert.rejects(team.delegateTask({ ...writer, writeScopeOverride: token }), /defer/);
	await team.messageWorker("w1", "wake", "auto", undefined, undefined, token);
	await settleTransport(transports[0]);
	await settleTransport(transports[1]);
	options.hangCommands.push("prompt");
	const receipts = await team.messageAllWorkers("wake");
	assert.deepEqual(receipts.map(r => r.outcome).sort(), ["failed", "uncertain"]);
	await assert.rejects(team.delegateTask(writer), /defer/);
});

test("writer cancellation holds ownership across late deltas, abort and delayed teardown", async t => {
	const { workerManager, transports } = createMockWorkerManager({ autoCompletePrompt: false, hangCommands: ["clear_queue"] });
	const team = new TeamManager({ workerManager });
	t.after(() => team.dispose());
	await team.delegateTask(writer);
	const transport = transports[0]!;
	const kill = transport.kill.bind(transport);
	let stopping = false;
	transport.kill = () => stopping = true;
	t.after(() => kill());
	const cancellation = team.cancelWorker("w1");
	const clear = transport.commands.find(c => c.type === "clear_queue")!;
	transport.writeEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "late" } });
	await waitForMicrotasks();
	await assert.rejects(team.delegateTask(writer), /overlaps w1/);
	transport.writeEvent({ type: "response", command: clear.type, id: clear.id, success: true, data: { steering: [], followUp: [] } });
	await waitForMicrotasks();
	assert.equal(stopping, true);
	await assert.rejects(team.delegateTask(writer), /overlaps w1/);
	kill();
	await cancellation;
	await team.delegateTask(writer);
});

for (const action of ["launch", "reuse", "broadcast"] as const) {
	test(`uncertain writer ${action} forces shutdown and holds ownership until teardown`, async t => {
		const options = { autoCompletePrompt: false, hangCommands: [] as string[] };
		const { workerManager, transports } = createMockWorkerManager(options);
		const team = new TeamManager({ workerManager });
		if (action !== "launch") {
			await team.delegateTask(writer);
			await settleTransport(transports[0]);
		}
		options.hangCommands.push("prompt");
		const pending = action === "broadcast" ? team.messageAllWorkers("wake").then(receipts => {
			assert.equal(receipts[0]?.outcome, "uncertain");
		}) : assert.rejects(team.delegateTask({ ...writer, reuseWorkerId: action === "reuse" ? "w1" : undefined }), /Malformed RPC/);
		await waitForMicrotasks();
		const transport = transports[0]!;
		const kill = transport.kill.bind(transport);
		t.after(async () => { kill(); await team.dispose(); });
		let stopping = false;
		transport.kill = () => stopping = true;
		const prompt = transport.commands.filter(c => c.type === "prompt").at(-1)!;
		transport.writeEvent({ type: "agent_start" });
		transport.writeEvent({ type: "response", command: "prompt", id: prompt.id, success: true, data: { disposition: "unknown" } });
		await waitForMicrotasks();
		assert.equal(stopping, true);
		options.hangCommands.length = 0;
		await assert.rejects(team.delegateTask(writer), /overlaps w1/);
		await team.pruneTerminalWorkers();
		await assert.rejects(team.delegateTask(writer), /overlaps w1/);
		kill();
		await pending;
		await waitForMicrotasks();
		await team.delegateTask(writer);
	});
}

test("approved overlap expires when the original writer changes physical targets before prompt", async t => {
	const cwd = mkdtempSync(join(process.cwd(), "tests/writer-"));
	t.after(() => rmSync(cwd, { force: true, recursive: true }));
	mkdirSync(join(cwd, "src"));
	mkdirSync(join(cwd, "docs"));
	const { workerManager } = createMockWorkerManager({ autoCompletePrompt: false });
	const team = new TeamManager({ workerManager });
	t.after(() => team.dispose());
	await team.delegateTask({ ...writer, cwd, pathScope: { ...writer.pathScope, roots: ["src/runtime"] } });
	const request = { ...writer, cwd, pathScope: { ...writer.pathScope, roots: ["src", "docs"] } };
	let token = "";
	await assert.rejects(team.delegateTask(request), (error: Error) => {
		token = /writeScopeOverride=([a-f0-9]+)/.exec(error.message)?.[1] ?? "";
		return !!token;
	});
	team.onBeforePrompt(() => symlinkSync(join(cwd, "docs"), join(cwd, "src/runtime"), "junction"));
	await assert.rejects(team.delegateTask({ ...request, writeScopeOverride: token }), /scope changed for w1/);
});

test("checkpoint rechecks other owners when a missing parent becomes a symlink", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "writer-"));
	t.after(() => rmSync(cwd, { force: true, recursive: true }));
	mkdirSync(join(cwd, "other"));
	const { workerManager } = createMockWorkerManager({ autoCompletePrompt: false });
	const team = new TeamManager({ workerManager });
	t.after(() => team.dispose());
	await team.delegateTask({ ...writer, cwd });
	const request = { ...writer, cwd, pathScope: { ...writer.pathScope, roots: ["other"] } };
	const unsubscribe = team.onBeforePrompt(() => symlinkSync(join(cwd, "other"), join(cwd, "src"), "junction"));
	await assert.rejects(team.delegateTask(request), /scope changed for w1/);
	unsubscribe();
	await assert.rejects(team.delegateTask(request), /overlaps w1/);
});

test("failed writer prompts and checkpoint path changes release ownership", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "writer-"));
	t.after(() => rmSync(cwd, { force: true, recursive: true }));
	mkdirSync(join(cwd, "other"));
	const options = { rejectPrompt: "prompt denied", autoCompletePrompt: false };
	const { workerManager } = createMockWorkerManager(options);
	const team = new TeamManager({ workerManager });
	t.after(() => team.dispose());
	const request = { ...writer, cwd };
	await assert.rejects(team.delegateTask(request), /prompt denied/);
	options.rejectPrompt = "";
	const unsubscribe = team.onBeforePrompt(() => symlinkSync(join(cwd, "other"), join(cwd, "src"), "junction"));
	await assert.rejects(team.delegateTask(request), /scope changed/i);
	unsubscribe();
	await team.delegateTask(request);
});

async function settleWorker(workerManager: WorkerManager, workerId: string): Promise<void> {
	const transport = (workerManager as any).workers.get(workerId)?.handle?.transport as MockWorkerTransport | undefined;
	await settleTransport(transport);
}

function workerSnapshot(workerId: string, status: WorkerRuntimeState["status"], usage: WorkerRuntimeState["usage"]): WorkerRuntimeState {
	return {
		workerId,
		profileName: "reviewer",
		sessionMode: "worker",
		status,
		requestedThinkingLevel: "medium",
		effectiveThinkingLevel: "medium",
		startedAt: 1,
		lastEventAt: 1,
		pendingRelayQuestions: [],
		usage,
	};
}

test("TeamManager delegates, tracks, pings, and cancels workers", async () => {
	const workerManager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport({ promptText: "Completed runtime inspection" })));
	const teamManager = new TeamManager({ workerManager });

	const delegated = await teamManager.delegateTask({
		title: "Inspect runtime",
		goal: "Check the runtime layer for regressions",
		profileName: "reviewer",
		cwd: process.cwd(),
		contextHints: ["Focus on JSONL framing"],
	});

	assert.ok(delegated.task);
	assert.equal(teamManager.listWorkers().length, 1);

	await waitForMicrotasks();
	await waitForMicrotasks();

	const [worker] = teamManager.listWorkers();
	assert.ok(worker);
	assert.match(worker.lastSummary?.headline ?? "", /Completed/);

	const activePing = await teamManager.pingWorkers({ mode: "active" });
	assert.equal(activePing.length, 1);
	assert.equal(activePing[0]?.worker.usage.inputTokens, 10);
	assert.equal(activePing[0]?.worker.usage.contextWindow, 200000);
	assert.equal(activePing[0]?.worker.usage.contextRemainingTokens, 199985);

	const messaged = await teamManager.messageWorker(worker.workerId, "Focus only on abort handling", "steer");
	assert.equal(messaged.worker.workerId, worker.workerId);

	const cancelled = await teamManager.cancelWorker(worker.workerId);
	assert.equal(cancelled.worker.status, "exited");
});

test("TeamManager rolls back worker and task registry when configured rpc command fails to launch", async () => {
	const teamManager = new TeamManager({
		config: {
			...DEFAULT_TEAM_CONFIG,
			rpc: {
				...DEFAULT_TEAM_CONFIG.rpc,
				command: "pi-agent-team-definitely-missing-command-for-test",
			},
		},
	});

	await assert.rejects(
		teamManager.delegateTask({
			title: "Broken launch",
			goal: "Verify failed worker launch cleanup",
			profileName: "reviewer",
			cwd: process.cwd(),
		}),
		/Worker launch failed/,
	);
	await waitForMicrotasks();

	assert.deepEqual(teamManager.listWorkers(), []);
	const snapshot = teamManager.snapshot();
	assert.deepEqual(Object.keys(snapshot.activeWorkers), []);
	assert.deepEqual(Object.keys(snapshot.taskRegistry), []);
});

test("TeamManager passes configured rpc command and args to fresh worker launch", async () => {
	const launches: WorkerProcessOptions[] = [];
	const workerManager = new WorkerManager((options) => {
		launches.push(options);
		return new MockWorkerHandle(new MockWorkerTransport());
	});
	const teamManager = new TeamManager({
		workerManager,
		config: {
			...DEFAULT_TEAM_CONFIG,
			rpc: {
				...DEFAULT_TEAM_CONFIG.rpc,
				command: "node",
				args: ["dist/cli.js", "--mode", "rpc", "--no-session"],
			},
		},
	});

	await teamManager.delegateTask({
		title: "Custom RPC launch",
		goal: "Use configured rpc command",
		profileName: "reviewer",
		cwd: process.cwd(),
		projectTrusted: true,
		projectTrustRoot: process.cwd(),
	});

	assert.equal(launches[0]?.command, "node");
	assert.deepEqual(launches[0]?.baseArgs, ["dist/cli.js", "--mode", "rpc", "--no-session"]);
	assert.equal(launches[0]?.projectTrust, "approve");
});

test("TeamManager passes configured profile extensions to fresh worker launch", async () => {
	const launches: WorkerProcessOptions[] = [];
	const workerManager = new WorkerManager((options) => {
		launches.push(options);
		return new MockWorkerHandle(new MockWorkerTransport());
	});
	const teamManager = new TeamManager({
		workerManager,
		config: {
			...DEFAULT_TEAM_CONFIG,
			profiles: DEFAULT_TEAM_CONFIG.profiles.map((profile) =>
				profile.name === "reviewer"
					? {
						...profile,
						extensions: ["npm:@org/pi-provider", "/tmp/provider.ts"],
					}
					: profile,
			),
		},
	});

	await teamManager.delegateTask({
		title: "Provider extension launch",
		goal: "Use configured provider extensions",
		profileName: "reviewer",
		cwd: process.cwd(),
	});

	assert.deepEqual(launches[0]?.workerExtensions, ["npm:@org/pi-provider", "/tmp/provider.ts"]);
});

test("TeamManager delegates using configured profile overrides instead of packaged defaults", async () => {
	const workerManager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport()));
	const reviewer = resolveProfile("reviewer");
	const teamManager = new TeamManager({
		workerManager,
		config: {
			...DEFAULT_TEAM_CONFIG,
			profiles: DEFAULT_TEAM_CONFIG.profiles.map((profile) =>
				profile.name === "reviewer"
					? {
						...reviewer,
						tools: ["read"],
					}
					: profile,
			),
		},
	});

	await assert.rejects(
		() =>
			teamManager.delegateTask({
				title: "Restricted reviewer",
				goal: "Use configured profile override",
				profileName: "reviewer",
				cwd: process.cwd(),
				tools: ["read", "bash"],
			}),
		/configured tool set/,
	);
});

test("wait, result readiness, terminal notification, and reuse stay blocked until agent_settled", async () => {
	let transport: MockWorkerTransport | undefined;
	const workerManager = new WorkerManager(() => {
		transport = new MockWorkerTransport({
			autoCompletePrompt: false,
			promptText: "<final_answer>headline: settled result</final_answer>",
		});
		return new MockWorkerHandle(transport);
	});
	const teamManager = new TeamManager({ workerManager });
	let terminalTransitions = 0;
	let previousStatus: WorkerRuntimeState["status"] | undefined;
	teamManager.onStateChange((state) => {
		const status = state.activeWorkers.w1?.status;
		if (status && status !== previousStatus && ["idle", "completed", "aborted", "error", "exited"].includes(status)) terminalTransitions += 1;
		previousStatus = status;
	});

	const { worker } = await teamManager.delegateTask({
		title: "Wait test",
		goal: "Exercise the settlement boundary",
		profileName: "reviewer",
		cwd: process.cwd(),
	});

	transport?.completePrompt();
	await waitForMicrotasks();
	await waitForMicrotasks();
	assert.equal(teamManager.getWorkerStatus(worker.workerId)?.status, "running");
	assert.equal(terminalTransitions, 0, "completion notification inputs must remain unavailable after agent_end");
	assert.equal((await teamManager.waitForTerminal([worker.workerId], { timeoutMs: 20 })).reason, "timeout");
	assert.equal(teamManager.getWorkerResult(worker.workerId)?.worker.status, "running");
	await assert.rejects(
		teamManager.delegateTask({
			title: "Too early",
			goal: "reuse must wait for settlement",
			profileName: "reviewer",
			cwd: process.cwd(),
			reuseWorkerId: worker.workerId,
		}),
		/Cannot reuse worker.*running/,
	);

	const pending = teamManager.waitForTerminal([worker.workerId], { timeoutMs: 500 });
	transport?.writeEvent({ type: "agent_start" });
	transport?.writeEvent({ type: "agent_end", messages: [] });
	assert.equal((await teamManager.waitForTerminal([worker.workerId], { timeoutMs: 20 })).reason, "timeout");
	await settleTransport(transport);
	const resolved = await pending;
	assert.equal(resolved.reason, "all_terminal");
	assert.equal(resolved.workers[0]?.status, "idle");
	assert.equal(terminalTransitions, 1, "retry/follow-up event gaps must emit one completion only");

	const reused = await teamManager.delegateTask({
		title: "After settlement",
		goal: "reuse is available now",
		profileName: "reviewer",
		cwd: process.cwd(),
		reuseWorkerId: worker.workerId,
	});
	assert.equal(reused.worker.workerId, worker.workerId);
});

test("settled provider failure wakes waits, exposes the error, and blocks reuse", async () => {
	const { workerManager, transports } = createMockWorkerManager({ autoCompletePrompt: false });
	const teamManager = new TeamManager({ workerManager });
	const request = { title: "Failure", goal: "Fail after retry", profileName: "reviewer", cwd: process.cwd() };
	try {
		const { worker } = await teamManager.delegateTask(request);
		transports[0]!.writeEvent({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "Provider unavailable" } });
		transports[0]!.writeEvent({ type: "agent_end", messages: [] });
		assert.equal((await teamManager.waitForTerminal([worker.workerId], { timeoutMs: 20 })).reason, "timeout");
		const pending = teamManager.waitForTerminal([worker.workerId], { timeoutMs: 500 });
		await settleTransport(transports[0]);
		assert.equal((await pending).reason, "all_terminal");
		const result = teamManager.getWorkerResult(worker.workerId);
		assert.equal(result?.worker.status, "error");
		assert.equal(result?.worker.error, "Provider unavailable");
		await assert.rejects(teamManager.delegateTask({ ...request, reuseWorkerId: worker.workerId }), /Cannot reuse worker.*error/);
	} finally {
		await teamManager.dispose();
	}
});

test("aborted settlement wakes waits and blocks reuse without an assistant response", async () => {
	const { workerManager, transports } = createMockWorkerManager({ autoCompletePrompt: false });
	const manager = new TeamManager({ workerManager });
	const request = { title: "Cancel", goal: "Cancel before output", profileName: "reviewer", cwd: process.cwd() };
	try {
		const { worker } = await manager.delegateTask(request);
		const wait = manager.waitForTerminal([worker.workerId], { timeoutMs: 500 });
		transports[0]!.writeEvent({ type: "agent_settled", aborted: true });
		const result = await wait;
		assert.equal(result.reason, "all_terminal");
		assert.equal(result.workers[0]?.status, "aborted");
		assert.equal(manager.getWorkerResult(worker.workerId)?.worker.status, "aborted");
		await assert.rejects(manager.delegateTask({ ...request, reuseWorkerId: worker.workerId }), /Cannot reuse worker.*aborted/);
	} finally {
		await manager.dispose();
	}
});

test("waitForTerminal wakes early when a running worker raises a new relay", async () => {
	const transports: MockWorkerTransport[] = [];
	const workerManager = new WorkerManager(() => {
		const transport = new MockWorkerTransport({
			autoCompletePrompt: false,
			promptText: "headline: partial\nrelay_question: Should I narrow scope?\nassumption: keep broad.",
		});
		transports.push(transport);
		return new MockWorkerHandle(transport);
	});
	const teamManager = new TeamManager({ workerManager });

	const running = await teamManager.delegateTask({
		title: "Relay wake",
		goal: "stay running until completePrompt",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	const raiser = await teamManager.delegateTask({
		title: "Relay source",
		goal: "emit a relay mid-flight",
		profileName: "reviewer",
		cwd: process.cwd(),
	});

	const pending = teamManager.waitForTerminal(
		[running.worker.workerId, raiser.worker.workerId],
		{ timeoutMs: 1000 },
	);
	transports[1]?.completePrompt();
	const resolved = await pending;

	assert.equal(resolved.reason, "relay_raised");
	assert.ok(resolved.newRelays && resolved.newRelays.length >= 1);
	assert.equal(resolved.newRelays![0]?.workerId, raiser.worker.workerId);
	assert.match(resolved.newRelays![0]?.question ?? "", /narrow scope/);
});

async function openRelayPair() {
	const options: ConstructorParameters<typeof MockWorkerTransport>[0] = { autoCompletePrompt: false };
	const { workerManager, transports } = createMockWorkerManager(options);
	const team = new TeamManager({ workerManager });
	const { worker: { workerId } } = await team.delegateTask({ title: "Decisions", goal: "ask", profileName: "reviewer", cwd: process.cwd() });
	const transport = transports[0]!;
	transport.completePrompt("relay_question: Allow A?\nrelay_question: Allow B?");
	await waitForMicrotasks();
	const pending = () => team.getWorkerStatus(workerId)!.pendingRelayQuestions;
	const [a, b] = pending();
	assert.ok(a && b);
	return { team, workerManager, workerId, transport, options, pending, a, b };
}

for (const delivery of ["steer", "follow_up"] as const) {
	test(`handled ${delivery} keeps the decision pending and releases it for retry`, async () => {
		const { team, workerId, options, pending, a, b } = await openRelayPair();
		options.queueDisposition = "handled";
		await assert.rejects(team.messageWorker(workerId, "no", delivery, b.relayId), /handled/i);
		assert.deepEqual(pending(), [a, b]);
		options.queueDisposition = "queued";
		await team.messageWorker(workerId, "yes", delivery, b.relayId);
		assert.deepEqual(pending(), [a]);
	});
}

test("user decisions reopen, survive sibling replies and replay, and attribute only accepted answers", async t => {
	const { team, workerId, transport, options, pending, a, b } = await openRelayPair();
	t.after(() => team.dispose());
	let notified = false;
	team.onStateChange(state => {
		notified ||= state.relayQueue.some(q => q.relayId === a.relayId && q.awaitingUser);
	});
	const receipts = () => team.getWorkerActivity(workerId)!.filter(event => event.sourceEvent === "relay_answered");
	const first = team.requestUserDecision(workerId, a.relayId);
	assert.ok(notified);
	assert.deepEqual(first, { ...a, awaitingUser: true });
	assert.deepEqual(team.requestUserDecision(workerId, a.relayId), first);
	assert.deepEqual(pending(), [first, b]);
	const second = team.requestUserDecision(workerId, b.relayId);
	options.queueDisposition = "handled";
	await assert.rejects(team.messageWorker(workerId, "private", "steer", b.relayId, undefined, undefined, "user"), /handled/i);
	assert.deepEqual(pending(), [first, second]);
	assert.deepEqual(receipts(), []);
	options.queueDisposition = "queued";
	await settleTransport(transport);
	const reply = team.messageWorker(workerId, "private", "auto", b.relayId, undefined, undefined, "user");
	assert.throws(() => team.requestUserDecision(workerId, b.relayId), /in flight/);
	assert.equal((await reply).delivery, "prompt");
	assert.throws(() => team.requestUserDecision(workerId, b.relayId), /stale/);
	transport.completePrompt("relay_question: Allow A?\nrelay_question: Allow B?");
	await waitForMicrotasks();
	assert.deepEqual(pending(), [first]);
	await team.messageWorker(workerId, "another private answer", "steer", a.relayId);
	assert.deepEqual(pending(), []);
	assert.deepEqual(receipts().map(event => event.summary), [`Answered by user · ${b.relayId}`, `Answered by orchestrator · ${a.relayId}`]);
	assert.doesNotMatch(JSON.stringify([receipts(), team.snapshot()]), /private/);
});

test("routed targeted wake rejects a decision replaced during model preflight", async t => {
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	transport.setState({ model: { provider: "custom", id: "chat" } });
	const workerManager = new WorkerManager(() => new MockWorkerHandle(transport));
	const team = new TeamManager({ workerManager, config: {
		...DEFAULT_TEAM_CONFIG, modelRouting: { enabled: true, rules: { inspect: "custom/chat" } },
	} });
	t.after(() => team.dispose());
	await team.delegateTask({ title: "inspect", goal: "inspect", profileName: "reviewer", cwd: process.cwd(), taskClass: "inspect" });
	transport.completePrompt("relay_question: First?");
	await settleTransport(transport);
	const original = team.getWorkerStatus("w1")!.pendingRelayQuestions[0]!;
	const verify = workerManager.verifyReuseModel.bind(workerManager);
	t.mock.method(workerManager, "verifyReuseModel", async () => {
		const current = await verify("w1");
		transport.completePrompt("relay_question: Replacement?");
		await waitForMicrotasks();
		return current;
	});
	await assert.rejects(team.messageWorker("w1", "yes", "auto", original.relayId), /stale/);
	assert.equal(transport.commands.filter(c => c.type === "prompt").length, 1);
	assert.equal(team.getWorkerStatus("w1")!.pendingRelayQuestions[0]?.question, "Replacement?");
	assert.throws(() => team.requestUserDecision("w1", original.relayId), /stale/);
});

test("reuse refuses pending decisions before stats and when they arrive during refresh", async t => {
	const { workerManager, transports } = createMockWorkerManager({ autoCompletePrompt: false });
	const team = new TeamManager({ workerManager });
	t.after(() => team.dispose());
	const task = { title: "Inspect", goal: "inspect", profileName: "reviewer", cwd: process.cwd() };
	const { worker } = await team.delegateTask(task);
	const transport = transports[0]!;
	await settleTransport(transport);
	const refresh = t.mock.method(workerManager, "refreshStats", async () => {
		transport.completePrompt("relay_question: Proceed?");
		await waitForMicrotasks();
	});
	const reuse = () => team.delegateTask({ ...task, reuseWorkerId: worker.workerId });
	await assert.rejects(reuse(), /pending decision/);
	const question = team.getWorkerStatus(worker.workerId)!.pendingRelayQuestions[0]!;
	team.requestUserDecision(worker.workerId, question.relayId);
	await assert.rejects(reuse(), /pending decision/);
	assert.equal(refresh.mock.callCount(), 1);
	assert.equal(transport.commands.filter(c => c.type === "prompt").length, 1);
	assert.equal(team.getWorkerStatus(worker.workerId)!.currentTask?.taskId, worker.currentTask?.taskId);
	await team.closeWorker(worker.workerId);
	assert.throws(() => team.requestUserDecision(worker.workerId, question.relayId), /exited/);
});

test("duplicate-only relay replays do not replace unrelated pending decisions", async () => {
	const { team, workerId, transport, pending, a, b } = await openRelayPair();
	await team.messageWorker(workerId, "no", "steer", b.relayId);
	const waiting = team.waitForTerminal([workerId], { timeoutMs: 50 });
	transport.completePrompt("relay_question: Allow B?");
	await team.pingWorkers({ mode: "active" });
	assert.deepEqual(pending(), [a]);
	assert.equal((await waiting).reason, "timeout");
});

for (const delivery of ["steer", "follow_up", "prompt"] as const) {
	test(`${delivery} quotes only the matched decision metadata before the explicit answer`, async () => {
		const { team, workerId, transport, pending } = await openRelayPair();
		transport.completePrompt([
			"relay_question: Allow writes?", "assumption: write to staging", "urgency: low", "choices:", "- staging", "- cancel",
			"relay_question: Allow writes?", "assumption: use \"scratch\" only", "urgency: high", "choices:", "- scratch", "- wait",
		].join("\n"));
		await waitForMicrotasks();
		if (delivery === "prompt") await settleTransport(transport);
		const [first, second] = pending();
		assert.ok(first && second);
		assert.notEqual(first.relayId, second.relayId);
		const result = await team.messageWorker(workerId, "Wait for review.", delivery === "prompt" ? "auto" : delivery, second.relayId);
		assert.equal(result.delivery, delivery);
		const wire = transport.commands.findLast(command => command.type === delivery)!.message!;
		const [context, answer] = wire.split("\nAnswer:\n");
		assert.equal(answer, "Wait for review.");
		assert.ok(context?.includes(second.relayId));
		assert.deepEqual(JSON.parse(context.slice(context.indexOf("{"))), {
			question: "Allow writes?", assumption: 'use "scratch" only', urgency: "high", choices: ["scratch", "wait"],
		});
		assert.deepEqual(pending(), [first]);
	});
}

test("conflicting concurrent replies reserve the decision before RPC", async () => {
	const { team, workerId, transport, pending, a, b } = await openRelayPair();
	const [first, second] = await Promise.allSettled([
		team.messageWorker(workerId, "yes", "steer", b.relayId),
		team.messageWorker(workerId, "no", "follow_up", b.relayId),
	]);
	assert.equal(first.status, "fulfilled");
	assert.equal(second.status, "rejected");
	assert.deepEqual(transport.commands.filter(c => c.type === "steer" || c.type === "follow_up").map(c => c.type), ["steer"]);
	assert.deepEqual(pending(), [a]);
});

test("post-ack refresh failure reports successful delivery with a warning", async (t) => {
	const { team, workerManager, workerId, pending, a, b } = await openRelayPair();
	t.mock.method(workerManager, "refreshState", async () => { throw new Error("get_state failed"); });
	const result = await team.messageWorker(workerId, "yes", "steer", b.relayId);
	assert.equal(result.relayId, b.relayId);
	assert.match(result.refreshWarning ?? "", /refresh/i);
	assert.deepEqual(pending(), [a]);
	await assert.rejects(team.messageWorker(workerId, "no", "steer", b.relayId), /stale/i);
});

test("relay revisions wake once and acknowledge only successful targeted replies", async () => {
	const options = { autoCompletePrompt: false, rejectPrompt: "" };
	const transport = new MockWorkerTransport(options);
	const team = new TeamManager({ workerManager: new WorkerManager(() => new MockWorkerHandle(transport)) });
	const { worker: { workerId } } = await team.delegateTask({ title: "Relay", goal: "ask", profileName: "reviewer", cwd: process.cwd() });
	const pending = () => team.getWorkerStatus(workerId)!.pendingRelayQuestions;
	const wait = () => team.waitForTerminal([workerId], { timeoutMs: 100 });
	const ask = async (label: string) => {
		transport.completePrompt(`relay_question: Should I change ${label}?`);
		await waitForMicrotasks();
	};
	await ask("A");
	const first = pending()[0]!;
	const replacement = wait();
	await ask("B");
	assert.equal((await replacement).reason, "relay_raised");
	const second = pending()[0]!;
	assert.notEqual(second.relayId, first.relayId);
	const duplicate = wait();
	await ask("B");
	await team.messageWorker(workerId, "status update");
	assert.deepEqual(pending(), [second]);
	assert.equal((await duplicate).reason, "timeout");
	await assert.rejects(team.messageWorker(workerId, "yes", "auto", first.relayId), /relay/i);
	await team.messageWorker(workerId, "no", "auto", second.relayId);
	await ask("B");
	assert.deepEqual(pending(), []);
	await ask("A");
	assert.notEqual(pending()[0]!.relayId, first.relayId);
	await settleTransport(transport);
	const previous = pending()[0]!;
	await team.messageWorker(workerId, "revisit");
	await ask("A");
	assert.notEqual(pending()[0]!.relayId, previous.relayId);
	await settleTransport(transport);
	const current = pending()[0]!;
	options.rejectPrompt = "delivery rejected";
	await assert.rejects(team.messageWorker(workerId, "yes", "auto", current.relayId), /delivery rejected/);
	assert.deepEqual(pending(), [current]);
});

test("waitForTerminal with wakeOnRelay:false ignores relays and waits for terminal", async () => {
	const transports: MockWorkerTransport[] = [];
	const workerManager = new WorkerManager(() => {
		const transport = new MockWorkerTransport({
			autoCompletePrompt: false,
			promptText: "headline: done\nrelay_question: Should I keep going?\nassumption: yes",
		});
		transports.push(transport);
		return new MockWorkerHandle(transport);
	});
	const teamManager = new TeamManager({ workerManager });

	const { worker } = await teamManager.delegateTask({
		title: "Opt-out wake",
		goal: "verify wakeOnRelay:false still waits for terminal",
		profileName: "reviewer",
		cwd: process.cwd(),
	});

	const pending = teamManager.waitForTerminal([worker.workerId], { timeoutMs: 1000, wakeOnRelay: false });
	transports[0]?.completePrompt();
	await settleTransport(transports[0]);
	const resolved = await pending;
	assert.equal(resolved.reason, "all_terminal");
});

test("waitForTerminal times out while the worker stays running", async () => {
	const workerManager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport({ autoCompletePrompt: false })));
	const teamManager = new TeamManager({ workerManager });

	const { worker } = await teamManager.delegateTask({
		title: "Timeout test",
		goal: "Verify waitForTerminal honors timeoutMs",
		profileName: "reviewer",
		cwd: process.cwd(),
	});

	const resolved = await teamManager.waitForTerminal([worker.workerId], { timeoutMs: 20 });
	assert.equal(resolved.reason, "timeout");
	assert.equal(resolved.workers[0]?.status, "running");
});

test("messageWorker returns the resolved delivery mode for each call", async () => {
	const transports: MockWorkerTransport[] = [];
	const workerManager = new WorkerManager(() => {
		const transport = new MockWorkerTransport({ autoCompletePrompt: false });
		transports.push(transport);
		return new MockWorkerHandle(transport);
	});
	const teamManager = new TeamManager({ workerManager });

	const { worker } = await teamManager.delegateTask({
		title: "Delivery routing",
		goal: "Verify auto delivery routes by current worker status",
		profileName: "reviewer",
		cwd: process.cwd(),
	});

	const whileRunning = await teamManager.messageWorker(worker.workerId, "narrow the scope", "auto");
	assert.equal(whileRunning.delivery, "steer");

	transports[0]?.completePrompt();
	await settleTransport(transports[0]);

	const whileIdle = await teamManager.messageWorker(worker.workerId, "also check tests", "auto");
	assert.equal(whileIdle.delivery, "prompt");
	assert.equal(transports[0]?.commands.at(-2)?.type, "prompt");

	transports[0]?.completePrompt();
	await settleTransport(transports[0]);

	const explicitFollowUpOnIdle = await teamManager.messageWorker(worker.workerId, "one more nudge", "follow_up");
	assert.equal(
		explicitFollowUpOnIdle.delivery,
		"prompt",
		"explicit follow_up targeting an idle worker should still upgrade to prompt so the session wakes",
	);
});

test("routed wakes verify the pinned worker before direct and broadcast prompts without blocking running steer", async t => {
	const model = { provider: "custom", id: "chat" };
	const hung: string[] = [];
	const transports = [new MockWorkerTransport({ hangCommands: hung }), new MockWorkerTransport({ autoCompletePrompt: false })];
	let index = 0;
	const workerManager = new WorkerManager(() => {
		const transport = transports[index++]!;
		transport.setState({ model });
		return new MockWorkerHandle(transport);
	}, undefined, { statsTimeoutMs: 100 });
	const registry = new TaskRegistry();
	const team = new TeamManager({ workerManager, registry, broadcastTimeoutMs: 30,
		config: { ...DEFAULT_TEAM_CONFIG, modelRouting: { enabled: true, rules: { inspect: "custom/chat" } } } });
	t.after(() => team.dispose());
	const brief = { title: "inspect", goal: "inspect", profileName: "reviewer", cwd: process.cwd(), taskClass: "inspect" };
	await team.delegateTask(brief);
	await team.delegateTask(brief);
	await settleTransport(transports[0]);
	const idle = transports[0]!;
	const running = transports[1]!;
	for (const transport of transports) transport.setState({ model: { ...model, provider: "other" } });
	const previous = team.getWorkerStatus("w1")?.finalAnswer;
	await assert.rejects(team.messageWorker("w1", "direct", "follow_up"), /model/i);
	assert.deepEqual((await team.messageAllWorkers("broadcast")).map(r => r.outcome), ["failed", "delivered"]);
	assert.equal(running.commands.filter(c => c.type === "steer").length, 1);
	registry.upsertWorker({ ...team.getWorkerStatus("w1")!, status: "waiting_followup" });
	idle.setState({ model: null });
	await assert.rejects(team.messageWorker("w1", "unresolved"), /model/i);
	hung.push("get_state");
	await assert.rejects(team.messageWorker("w1", "direct timeout"), /no prompt was sent/i);
	assert.deepEqual((await team.messageAllWorkers("timeout")).map(r => r.outcome), ["failed", "delivered"]);
	assert.equal(team.getWorkerStatus("w1")?.finalAnswer, previous);
	assert.equal(idle.commands.filter(c => c.type === "prompt").length, 1);
	hung.length = 0;
	idle.setState({ model });
	const wakes = await Promise.allSettled([team.messageWorker("w1", "first"), team.messageWorker("w1", "second")]);
	assert.equal(wakes.filter(result => result.status === "fulfilled").length, 1);
	assert.equal(idle.commands.filter(c => c.type === "prompt").length, 2);
});

test("messageAllWorkers broadcasts to every deliverable worker", async () => {
	const transports: MockWorkerTransport[] = [];
	const workerManager = new WorkerManager(() => {
		const transport = new MockWorkerTransport({ autoCompletePrompt: false });
		transports.push(transport);
		return new MockWorkerHandle(transport);
	});
	const teamManager = new TeamManager({ workerManager });

	const first = await teamManager.delegateTask({
		title: "Broadcast w1",
		goal: "stay running",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	const second = await teamManager.delegateTask({
		title: "Broadcast w2",
		goal: "complete then idle",
		profileName: "reviewer",
		cwd: process.cwd(),
	});

	transports[1]?.completePrompt();
	await settleTransport(transports[1]);

	const broadcast = await teamManager.messageAllWorkers("remember the spec link", "auto");
	assert.equal(broadcast.length, 2);
	const byId = new Map(broadcast.map((r) => [r.worker.workerId, r]));
	assert.deepEqual(broadcast.map(receipt => receipt.outcome), ["delivered", "delivered"]);
	assert.equal(byId.get(first.worker.workerId)?.delivery, "steer");
	assert.equal(byId.get(second.worker.workerId)?.delivery, "prompt");
});

test("pruneTerminalWorkers removes only terminal workers and leaves live ones alone", async () => {
	const workerManager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport({ autoCompletePrompt: false })));
	const teamManager = new TeamManager({ workerManager });

	const live = await teamManager.delegateTask({
		title: "Still running",
		goal: "stay alive",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	const doomed = await teamManager.delegateTask({
		title: "Will be cancelled",
		goal: "get pruned",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	await teamManager.cancelWorker(doomed.worker.workerId);

	assert.equal(teamManager.listWorkers().length, 2);
	const removed = await teamManager.pruneTerminalWorkers();
	assert.equal(removed.length, 1);
	assert.equal(removed[0]?.workerId, doomed.worker.workerId);
	const remaining = teamManager.listWorkers();
	assert.equal(remaining.length, 1);
	assert.equal(remaining[0]?.workerId, live.worker.workerId);
});

test("cost attribution separates fresh plan charges from shared reuse and unavailable restored history", async () => {
	const { workerManager, transports } = createMockWorkerManager({ sessionStats: { cost: 0.125 } });
	const team = new TeamManager({ workerManager });
	const brief = { title: "inspect", goal: "inspect", expectedOutput: "notes", profileName: "reviewer" };
	team.startPlan({ parallelism: 2, steps: ["a", "b"].map(id => ({ id, needs: [], brief })) }, { cwd: process.cwd() });
	await waitForMicrotasks();
	for (const transport of transports) await settleTransport(transport);
	await workerManager.refreshStats("w1");
	await workerManager.refreshStats("w2");
	assert.deepEqual(team.costAttribution("w1"), { task: 0.125, workflow: 0.25, partial: false });
	await team.delegateTask({ ...brief, cwd: process.cwd(), reuseWorkerId: "w1" });
	await settleTransport(transports[0]);
	await workerManager.refreshStats("w1");
	assert.equal(team.costAttribution("w1")?.task, "shared");
	assert.deepEqual(team.costAttribution("w2"), { task: 0.125, workflow: 0.125, partial: true });
	const restored = new TeamManager();
	restored.restore(team.snapshot());
	assert.equal(restored.costAttribution("w2")?.task, "unavailable");
	assert.equal(team.aggregateUsage().costUsd, 0.25);
	await team.dispose();
	await restored.dispose();
});

test("pruneTerminalWorkers retains terminal worker usage exactly once", async () => {
	const teamManager = new TeamManager();
	const state = createDefaultTeamState();
	state.activeWorkers["w1"] = workerSnapshot("w1", "idle", {
		turns: 2,
		inputTokens: 100,
		outputTokens: 40,
		cacheReadTokens: 10,
		cacheWriteTokens: 5,
		costUsd: 0.01987654321,
	});
	state.activeWorkers["w2"] = workerSnapshot("w2", "running", {
		turns: 3,
		inputTokens: 200,
		outputTokens: 80,
		cacheReadTokens: 20,
		cacheWriteTokens: 10,
		costUsd: 0.00765432109,
	});
	teamManager.restore(state);

	const removed = await teamManager.pruneTerminalWorkers();
	const afterFirstPrune = teamManager.snapshot();
	const afterNoopPrune = await teamManager.pruneTerminalWorkers();
	const afterNoopSnapshot = teamManager.snapshot();
	const aggregate = teamManager.aggregateUsage();

	assert.equal(removed.length, 1);
	assert.equal(removed[0]?.workerId, "w1");
	assert.equal(afterFirstPrune.activeWorkers["w1"], undefined);
	assert.equal(afterFirstPrune.activeWorkers["w2"]?.status, "running");
	assert.equal(afterNoopPrune.length, 0);
	assert.equal(afterNoopSnapshot.prunedWorkerUsageTotals.costUsd, 0.01987654321);
	assert.deepEqual(afterFirstPrune.prunedWorkerUsageTotals, {
		workers: 1,
		turns: 2,
		inputTokens: 100,
		outputTokens: 40,
		cacheReadTokens: 10,
		cacheWriteTokens: 5,
		costUsd: 0.01987654321,
		contextTokens: 0,
	});
	assert.equal(aggregate.workers, 2);
	assert.equal(aggregate.inputTokens, 300);
	assert.equal(aggregate.outputTokens, 120);
	assert.equal(aggregate.costUsd, 0.0275308643);
});

test("aggregateUsage sums worker-reported fractional costs and excludes orchestrator usage", () => {
	const teamManager = new TeamManager();
	const state = createDefaultTeamState() as ReturnType<typeof createDefaultTeamState> & {
		orchestratorUsage?: { costUsd: number; inputTokens: number };
	};
	state.activeWorkers["w1"] = workerSnapshot("w1", "idle", {
		turns: 1,
		inputTokens: 800_001,
		outputTokens: 12_345,
		cacheReadTokens: 654_321,
		cacheWriteTokens: 9_876,
		costUsd: 0.01987654321,
	});
	state.activeWorkers["w2"] = workerSnapshot("w2", "running", {
		turns: 1,
		inputTokens: 1,
		outputTokens: 1,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		costUsd: 0.00765432109,
	});
	state.orchestratorUsage = { costUsd: 99.99, inputTokens: 9_999_999 };
	teamManager.restore(state);

	const aggregate = teamManager.aggregateUsage();
	assert.equal(aggregate.workers, 2);
	assert.equal(aggregate.inputTokens, 800_002);
	assert.equal(aggregate.costUsd, 0.0275308643, "only worker-reported RPC costs belong in team usage");
});

test("aggregateUsage sums token and cost fields across every tracked worker", async () => {
	const transports: MockWorkerTransport[] = [];
	const workerManager = new WorkerManager(() => {
		const transport = new MockWorkerTransport();
		transports.push(transport);
		return new MockWorkerHandle(transport);
	});
	const teamManager = new TeamManager({ workerManager });

	await teamManager.delegateTask({
		title: "Usage aggregation A",
		goal: "produce some tokens",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	await teamManager.delegateTask({
		title: "Usage aggregation B",
		goal: "produce some more tokens",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	await waitForMicrotasks();
	await waitForMicrotasks();

	await teamManager.pingWorkers({ mode: "active" });
	const agg = teamManager.aggregateUsage();
	assert.equal(agg.workers, 2);
	assert.ok(agg.inputTokens >= 20);
	assert.ok(agg.costUsd >= 0.02);
});

test("active ping returns restored exited registry snapshots without requiring WorkerManager records", async () => {
	const teamManager = new TeamManager();
	const state = createDefaultTeamState();
	state.activeWorkers["w1"] = {
		...workerSnapshot("w1", "exited", {
			turns: 0,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			costUsd: 0,
		}),
		error: "Pi Agents Team session restored; relaunch required for live worker control.",
	};
	teamManager.restore(state);

	const results = await teamManager.pingWorkers({ mode: "active" });

	assert.equal(results.length, 1);
	assert.equal(results[0]?.worker.workerId, "w1");
	const snapshot = teamManager.snapshot().activeWorkers.w1;
	assert.equal(results[0]?.worker.status, "exited");
	assert.match(results[0]?.worker.refreshWarning ?? "", /registry snapshot|not attached/i);
	assert.match(results[0]?.worker.lastSummary?.headline ?? "", /registry snapshot|not attached/i);
	assert.match(snapshot?.error ?? "", /session restored/i);
	assert.match(snapshot?.refreshWarning ?? "", /registry snapshot|not attached/i);
	assert.equal(snapshot?.lastSummary, undefined, "fallback diagnostic is not a saved finding");
});

test("active ping refreshes live workers when restored stale workers are registry-only", async () => {
	const workerManager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport({ sessionStats: {
		sessionId: "live-session",
		totalMessages: 4,
		tokens: { input: 111, output: 22, cacheRead: 0, cacheWrite: 0, total: 133 },
		cost: 0.5,
		contextUsage: { tokens: 133, contextWindow: 200000, percent: 0.07 },
	} })));
	const teamManager = new TeamManager({ workerManager });
	const state = createDefaultTeamState();
	state.activeWorkers["w1"] = {
		...workerSnapshot("w1", "exited", {
			turns: 0,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			costUsd: 0,
		}),
		error: "Pi Agents Team session restored; relaunch required for live worker control.",
	};
	teamManager.restore(state);
	const live = await teamManager.delegateTask({
		title: "Live worker",
		goal: "stay refreshable",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	await waitForMicrotasks();
	await waitForMicrotasks();

	const results = await teamManager.pingWorkers({ mode: "active" });
	const stale = results.find((result) => result.worker.workerId === "w1");
	const refreshed = results.find((result) => result.worker.workerId === live.worker.workerId);

	assert.equal(results.length, 2);
	assert.equal(stale?.worker.status, "exited");
	assert.match(stale?.worker.error ?? "", /restored|registry snapshot|not attached/i);
	assert.equal(refreshed?.worker.usage.inputTokens, 111);
	assert.equal(refreshed?.worker.usage.outputTokens, 22);
});

test("active ping times out stuck refreshes, surfaces warning in snapshots, and reuses in-flight refresh", async (t) => {
	const workerManager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport({ autoCompletePrompt: false })));
	const teamManager = new TeamManager({ workerManager, activePingTimeoutMs: 5 });
	const delegated = await teamManager.delegateTask({
		title: "Stuck refresh",
		goal: "simulate a hung RPC refresh",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	const originalSummary = teamManager.getWorkerStatus(delegated.worker.workerId)?.lastSummary;
	let refreshCalls = 0;
	(workerManager as unknown as { refreshState: (workerId: string) => Promise<unknown> }).refreshState = async () => {
		refreshCalls += 1;
		// A real RPC socket keeps Node alive while the unref'd ping deadline runs.
		return new Promise((_, reject) => {
			const deadline = setTimeout(() => reject(new Error("mock RPC deadline exceeded")), 2_000);
			t.after(() => clearTimeout(deadline));
		});
	};

	const first = await teamManager.pingWorkers({ workerIds: [delegated.worker.workerId], mode: "active" });
	const snapshotAfterFirst = teamManager.snapshot().activeWorkers[delegated.worker.workerId];
	const second = await teamManager.pingWorkers({ workerIds: [delegated.worker.workerId], mode: "active" });
	const third = await teamManager.pingWorkers({ workerIds: [delegated.worker.workerId], mode: "active" });
	const snapshotAfterThird = teamManager.snapshot().activeWorkers[delegated.worker.workerId];

	assert.equal(refreshCalls, 1);
	for (const worker of [first[0]?.worker, snapshotAfterFirst, second[0]?.worker, third[0]?.worker, snapshotAfterThird]) {
		assert.match(worker?.refreshWarning ?? "", /timed out/i);
		assert.equal(worker?.error, undefined);
		assert.deepEqual(worker?.lastSummary, originalSummary);
	}
});

test("refresh diagnostics are bounded, preserve the summary and clear on recovery", async (t) => {
	const { workerManager } = createMockWorkerManager({ autoCompletePrompt: false });
	const team = new TeamManager({ workerManager });
	const { worker } = await team.delegateTask({ title: "ping", goal: "run", profileName: "reviewer", cwd: process.cwd() });
	const original = team.getWorkerStatus(worker.workerId)!;
	const refresh = t.mock.method(workerManager, "refreshState", async () => { throw new Error("\r" + "x".repeat(5000)); });
	await team.pingWorkers({ mode: "active" });
	const failed = team.getWorkerStatus(worker.workerId)!;
	assert.ok(failed.refreshWarning && failed.refreshWarning.length <= 320 && !failed.refreshWarning.includes("\r"));
	assert.deepEqual(failed.lastSummary, original.lastSummary);
	assert.equal(failed.error, original.error);
	refresh.mock.restore();
	await team.pingWorkers({ mode: "active" });
	assert.equal(team.getWorkerStatus(worker.workerId)?.refreshWarning, undefined);
});

test("active ping does not make stale terminal workers reappear in the widget", async () => {
	const originalDateNow = Date.now;
	let now = 1_000;
	Date.now = () => now;
	try {
		const { workerManager, transports } = createMockWorkerManager();
		const teamManager = new TeamManager({ workerManager });

		await teamManager.delegateTask({
			title: "Old finished task",
			goal: "finish before the overlay opens",
			profileName: "reviewer",
			cwd: process.cwd(),
		});
		await waitForMicrotasks();
		await settleTransport(transports[0]);

		const beforePing = teamManager.getWorkerStatus("w1");
		assert.equal(beforePing?.status, "idle");
		assert.equal(beforePing?.lastEventAt, 1_000);

		now += 10 * 60 * 1_000;
		await teamManager.pingWorkers({ mode: "active" });

		const afterPing = teamManager.getWorkerStatus("w1");
		assert.equal(afterPing?.lastEventAt, beforePing?.lastEventAt);
		const plainLines = buildTeamWidgetLines(teamManager.snapshot(), { now }).join("\n");
		assert.ok(!plainLines.includes("(w1)"), `stale terminal worker should stay hidden after active ping; got:\n${plainLines}`);
		assert.match(plainLines, /All agents finished.*1 done/);
	} finally {
		Date.now = originalDateNow;
	}
});

test("cancelAllWorkers aborts only non-terminal workers and skips the rest", async () => {
	const workerManager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport({ autoCompletePrompt: false })));
	const teamManager = new TeamManager({ workerManager });

	const alpha = await teamManager.delegateTask({
		title: "Cancel all — alpha",
		goal: "first live worker",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	const beta = await teamManager.delegateTask({
		title: "Cancel all — beta",
		goal: "second live worker",
		profileName: "reviewer",
		cwd: process.cwd(),
	});

	await teamManager.cancelWorker(alpha.worker.workerId);

	const results = await teamManager.cancelAllWorkers();
	assert.equal(results.length, 1);
	assert.equal(results[0]?.worker.workerId, beta.worker.workerId);
	assert.equal(results[0]?.worker.status, "exited");

	const allTerminal = teamManager.listWorkers().every((worker) => ["exited", "aborted", "error", "completed", "idle"].includes(worker.status));
	assert.ok(allTerminal);
});

test("TeamManager resolves launch profiles from the active config instead of packaged profile loader", async () => {
	const captured: { model?: string; systemPromptPath?: string; tools?: string[] }[] = [];
	const workerManager = new WorkerManager((options) => {
		captured.push({ model: options.model, systemPromptPath: options.systemPromptPath, tools: options.tools });
		return new MockWorkerHandle(new MockWorkerTransport());
	});
	const teamManager = new TeamManager({
		config: {
			...DEFAULT_TEAM_CONFIG,
			profiles: DEFAULT_TEAM_CONFIG.profiles.map((profile) =>
				profile.name === "reviewer"
					? {
						...profile,
						model: "project/reviewer-model",
						tools: ["read", "bash"],
						promptPath: "/tmp/project-prompts/reviewer.md",
					}
					: profile),
		},
		workerManager,
	});

	await teamManager.delegateTask({
		title: "Use active config",
		goal: "Verify active session config is authoritative",
		profileName: "reviewer",
		cwd: process.cwd(),
		orchestratorModel: "orchestrator/fallback-model",
	});

	assert.equal(captured[0]?.model, "project/reviewer-model");
	assert.equal(captured[0]?.systemPromptPath, "/tmp/project-prompts/reviewer.md");
	assert.deepEqual(captured[0]?.tools, ["read", "bash"]);
});

test("TeamManager lets explicit systemPromptPath override the active role prompt path", async () => {
	const captured: Array<{ systemPromptPath?: string }> = [];
	const workerManager = new WorkerManager((options) => {
		captured.push({ systemPromptPath: options.systemPromptPath });
		return new MockWorkerHandle(new MockWorkerTransport());
	});
	const teamManager = new TeamManager({
		config: {
			...DEFAULT_TEAM_CONFIG,
			profiles: DEFAULT_TEAM_CONFIG.profiles.map((profile) =>
				profile.name === "reviewer"
					? { ...profile, promptPath: "/tmp/project-prompts/reviewer.md" }
					: profile),
		},
		workerManager,
	});

	await teamManager.delegateTask({
		title: "Explicit prompt path",
		goal: "tool prompt override wins over role prompt path",
		profileName: "reviewer",
		cwd: process.cwd(),
		systemPromptPath: "./custom/reviewer.md",
	});

	assert.equal(captured[0]?.systemPromptPath, join(process.cwd(), "custom", "reviewer.md"));
});

test("opt-in task routes preview precedence, verify worker-only models and reject silent fallback", async () => {
	const transport = new MockWorkerTransport();
	transport.setState({ model: { provider: "custom", id: "chat" } });
	const config = { ...DEFAULT_TEAM_CONFIG, modelRouting: { enabled: true, rules: { inspect: "custom/chat" } },
		profiles: DEFAULT_TEAM_CONFIG.profiles.map(p => p.name === "oracle" ? { ...p, model: "role/chat" } : p) };
	let host = "host/a";
	const team = new TeamManager({ config, liveModel: () => host, workerManager: new WorkerManager(() => new MockWorkerHandle(transport)) });
	const brief = { title: "inspect", goal: "inspect", expectedOutput: "notes", profileName: "reviewer", taskClass: "inspect" };
	const req = { ...brief, cwd: process.cwd(), orchestratorModel: host };
	assert.match(team.previewModels({ ...req, profileName: "oracle", model: "tool/chat" }), /tool\/chat.*explicit/);
	assert.match(team.previewModels({ ...req, profileName: "oracle" }), /role\/chat.*role/);
	assert.match(team.previewModels(req), /custom\/chat.*inspect/);
	assert.throws(() => team.previewModels({ ...req, taskClass: "missing" }), /route/i);
	const plan = { parallelism: 1, steps: [{ id: "a", needs: [], brief: { ...brief, taskClass: undefined } }] };
	assert.match(team.previewPlan(plan, req.cwd, host).rows[0]!.models, /host\/a.*host/);
	host = "host/b";
	assert.match(team.previewPlan(plan, req.cwd, host).rows[0]!.models, /host\/b/);
	await assert.rejects(team.delegateTask({ ...req, taskClass: undefined }), /model changed/i);
	team.startPlan(plan, { cwd: req.cwd, orchestratorModel: host });
	host = "host/c";
	await waitForMicrotasks();
	assert.match(team.planView()!.rows[0]!.reason, /model changed/i);
	assert.equal(transport.commands.length, 0);
	const { worker } = await team.delegateTask(req);
	await settleTransport(transport);
	await assert.rejects(team.delegateTask({ ...req, reuseWorkerId: worker.workerId, taskClass: undefined, orchestratorModel: host }), /model/);
	await team.dispose();
	const fallback = new MockWorkerTransport();
	fallback.setState({ model: { provider: "other", id: "chat" } });
	const wrong = new TeamManager({ config, workerManager: new WorkerManager(() => new MockWorkerHandle(fallback)) });
	await assert.rejects(wrong.delegateTask(req), /model/i);
	assert.ok(!fallback.commands.some(c => c.type === "prompt"));
	await wrong.dispose();
});

test("TeamManager applies model precedence: tool param, role model, orchestrator model, then Pi default", async () => {
	const captures: Array<{ model?: string }> = [];
	const workerManager = new WorkerManager((options) => {
		captures.push({ model: options.model });
		return new MockWorkerHandle(new MockWorkerTransport());
	});
	const teamManager = new TeamManager({
		config: {
			...DEFAULT_TEAM_CONFIG,
			profiles: DEFAULT_TEAM_CONFIG.profiles.map((profile) =>
				profile.name === "oracle" ? { ...profile, model: "role/oracle-model" } : profile),
		},
		workerManager,
	});

	await teamManager.delegateTask({
		title: "Explicit model",
		goal: "tool param wins",
		profileName: "reviewer",
		cwd: process.cwd(),
		model: "tool/override-model",
		orchestratorModel: "orchestrator/fallback-model",
	});
	await teamManager.delegateTask({
		title: "Role model",
		goal: "role model wins over orchestrator model",
		profileName: "oracle",
		cwd: process.cwd(),
		orchestratorModel: "orchestrator/fallback-model",
	});
	await teamManager.delegateTask({
		title: "Orchestrator model",
		goal: "orchestrator model wins when role has none",
		profileName: "reviewer",
		cwd: process.cwd(),
		orchestratorModel: "orchestrator/fallback-model",
	});
	await teamManager.delegateTask({
		title: "Pi default",
		goal: "undefined leaves Pi to choose its default model",
		profileName: "reviewer",
		cwd: process.cwd(),
	});

	assert.equal(captures[0]?.model, "tool/override-model");
	assert.equal(captures[1]?.model, "role/oracle-model");
	assert.equal(captures[2]?.model, "orchestrator/fallback-model");
	assert.equal(captures[3]?.model, undefined);
});

test("TeamManager applies thinking level precedence, including explicit and inherited max", async () => {
	const captures: Array<{ thinkingLevel?: string }> = [];
	const workerManager = new WorkerManager((options) => {
		captures.push({ thinkingLevel: options.thinkingLevel });
		return new MockWorkerHandle(new MockWorkerTransport());
	});
	const teamManager = new TeamManager({
		config: {
			...DEFAULT_TEAM_CONFIG,
			profiles: DEFAULT_TEAM_CONFIG.profiles.map((profile) => {
				if (profile.name === "oracle") return { ...profile, thinkingLevel: "max" };
				if (profile.name === "reviewer") return { ...profile, thinkingLevel: undefined as never };
				return profile;
			}),
		},
		workerManager,
	});

	await teamManager.delegateTask({
		title: "Explicit max thinking",
		goal: "tool max wins",
		profileName: "reviewer",
		cwd: process.cwd(),
		thinkingLevel: "max",
		orchestratorThinkingLevel: "low",
	});
	await teamManager.delegateTask({
		title: "Role max thinking",
		goal: "role max wins over orchestrator thinking",
		profileName: "oracle",
		cwd: process.cwd(),
		orchestratorThinkingLevel: "low",
	});
	await teamManager.delegateTask({
		title: "Inherited max thinking",
		goal: "orchestrator max wins when role has none",
		profileName: "reviewer",
		cwd: process.cwd(),
		orchestratorThinkingLevel: "max",
	});
	await teamManager.delegateTask({
		title: "Explicit non-max thinking",
		goal: "existing non-max tool param still wins",
		profileName: "reviewer",
		cwd: process.cwd(),
		thinkingLevel: "low",
		orchestratorThinkingLevel: "xhigh",
	});
	await teamManager.delegateTask({
		title: "Default thinking",
		goal: "undefined falls back to medium",
		profileName: "reviewer",
		cwd: process.cwd(),
	});

	assert.equal(captures[0]?.thinkingLevel, "max");
	assert.equal(captures[1]?.thinkingLevel, "max");
	assert.equal(captures[2]?.thinkingLevel, "max");
	assert.equal(captures[3]?.thinkingLevel, "low");
	assert.equal(captures[4]?.thinkingLevel, "medium");
});

test("built-in role thinking defaults remain unchanged and max stays opt-in", () => {
	assert.deepEqual(
		DEFAULT_TEAM_CONFIG.profiles.map(({ name, thinkingLevel }) => [name, thinkingLevel]),
		[
			["explorer", "low"],
			["librarian", "medium"],
			["oracle", "high"],
			["designer", "medium"],
			["fixer", "medium"],
			["reviewer", "high"],
			["observer", "low"],
		],
	);
});

test("TeamManager maps same-project trust decisions to worker launch overrides", async () => {
	const captures: Array<{ projectTrust?: string }> = [];
	const workerManager = new WorkerManager((options) => {
		captures.push({ projectTrust: options.projectTrust });
		return new MockWorkerHandle(new MockWorkerTransport());
	});
	const teamManager = new TeamManager({ workerManager });
	const projectRoot = process.cwd();

	await teamManager.delegateTask({
		title: "Trusted worker",
		goal: "same project gets approve",
		profileName: "reviewer",
		cwd: projectRoot,
		projectTrusted: true,
		projectTrustRoot: projectRoot,
	});
	await teamManager.delegateTask({
		title: "Untrusted worker",
		goal: "same project gets no-approve",
		profileName: "reviewer",
		cwd: projectRoot,
		projectTrusted: false,
		projectTrustRoot: projectRoot,
	});
	await teamManager.delegateTask({
		title: "Unknown worker",
		goal: "old Pi gets no trust flag",
		profileName: "reviewer",
		cwd: projectRoot,
	});
	await teamManager.delegateTask({
		title: "Outside project worker",
		goal: "do not approve unrelated cwd",
		profileName: "reviewer",
		cwd: join(projectRoot, "..", "outside-project"),
		projectTrusted: true,
		projectTrustRoot: projectRoot,
	});

	assert.equal(captures[0]?.projectTrust, "approve");
	assert.equal(captures[1]?.projectTrust, "no-approve");
	assert.equal(captures[2]?.projectTrust, undefined);
	assert.equal(captures[3]?.projectTrust, undefined);
});

async function createIdleReusableTeam(sessionStats?: Record<string, unknown> | (() => Record<string, unknown>), rejectSessionStats?: string) {
	const transports: MockWorkerTransport[] = [];
	const workerManager = new WorkerManager(() => {
		const transport = new MockWorkerTransport({ sessionStats, rejectSessionStats });
		transports.push(transport);
		return new MockWorkerHandle(transport);
	});
	const teamManager = new TeamManager({ workerManager });
	const first = await teamManager.delegateTask({
		title: "First",
		goal: "first reusable task",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	await waitForMicrotasks();
	await settleTransport(transports[0]);
	assert.equal(teamManager.getWorkerStatus(first.worker.workerId)?.status, "idle");
	return { teamManager, transports, workerId: first.worker.workerId };
}

test("settlement and idle usage entries replace estimates and notify the registry once per burst", async () => {
	let cost = 0.01987654321;
	const { teamManager, transports, workerId } = await createIdleReusableTeam(() => ({
		cost, tokens: { input: 33, output: 12, cacheRead: 55, cacheWrite: 7 },
	}));
	const transport = transports[0]!;
	const settled = teamManager.getWorkerStatus(workerId)!;
	assert.equal(settled.usage.costUsd, cost);
	assert.equal(settled.usage.cacheReadTokens, 55);
	const observations: number[] = [];
	teamManager.onStateChange(state => observations.push(state.activeWorkers[workerId]!.usage.costUsd));
	transport.writeEvent({ type: "entry_appended", entry: { type: "custom" } });
	transport.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();
	assert.equal(transport.commands.filter(c => c.type === "get_session_stats").length, 1);
	cost = 0.03987654321;
	for (const entry of [{ type: "message", message: { role: "toolResult", usage: {} } },
		{ type: "compaction", usage: {} }, { type: "branch_summary", usage: {} }, { type: "usage", kind: "cache_warm" }]) {
		transport.writeEvent({ type: "entry_appended", entry });
	}
	await waitForMicrotasks();
	assert.deepEqual(observations, [cost]);
	assert.equal(transport.commands.filter(c => c.type === "get_session_stats").length, 2);
	assert.equal(teamManager.aggregateUsage().costUsd, cost);
	assert.equal(teamManager.getWorkerStatus(workerId)?.lastEventAt, settled.lastEventAt);
	assert.deepEqual(teamManager.getWorkerStatus(workerId)?.lastSummary, settled.lastSummary);
	await teamManager.dispose();
});

test("close, concurrent prune and disposal take the last cumulative worker charge once", async () => {
	for (const action of ["close", "prune", "dispose"]) {
		let cost = 0.015;
		const { teamManager, workerId, transports } = await createIdleReusableTeam(() => ({ cost }));
		cost = 0.027654321;
		if (action === "close") await teamManager.closeWorker(workerId);
		if (action === "dispose") await teamManager.dispose();
		if (action !== "prune") assert.equal(teamManager.getWorkerStatus(workerId)?.usage.costUsd, cost);
		const removed = await Promise.all([teamManager.pruneTerminalWorkers(), teamManager.pruneTerminalWorkers()]);
		assert.equal(removed.flat().length, 1);
		assert.equal(teamManager.aggregateUsage().costUsd, cost);
		assert.equal(teamManager.aggregateUsage().workers, 1);
		assert.equal(transports[0]!.commands.filter(c => c.type === "get_session_stats").length, 2);
		await teamManager.dispose();
	}
});

test("pruning a reused worker retries a late warm signal and retains only the final Pi snapshot", async () => {
	const options = { hangCommands: [] as string[], sessionStats: { cost: 0.021234567 } };
	const transport = new MockWorkerTransport(options);
	const team = new TeamManager({ workerManager: new WorkerManager(() => new MockWorkerHandle(transport)) });
	const task = { title: "reuse", goal: "retain usage", profileName: "reviewer", cwd: process.cwd() };
	const { worker } = await team.delegateTask(task);
	await settleTransport(transport);
	await team.delegateTask({ ...task, reuseWorkerId: worker.workerId });
	options.sessionStats.cost = 0.04234567;
	await settleTransport(transport);
	assert.equal(team.aggregateUsage().costUsd, options.sessionStats.cost);
	options.hangCommands.push("get_session_stats");
	const pruning = team.pruneTerminalWorkers();
	const pending = transport.commands.at(-1)!;
	assert.equal(pending.type, "get_session_stats");
	transport.writeEvent({ type: "entry_appended", entry: { type: "usage", kind: "cache_warm" } });
	options.hangCommands.length = 0;
	options.sessionStats.cost = 0.05345678;
	transport.writeEvent({ type: "response", command: pending.type, id: pending.id, success: true, data: { cost: 0.049 } });
	await pruning;
	assert.equal(team.aggregateUsage().costUsd, options.sessionStats.cost);
	assert.equal(team.aggregateUsage().bestEffort, undefined);
	const restored = new TeamManager();
	restored.restore(team.snapshot());
	await restored.pruneTerminalWorkers();
	assert.deepEqual(restored.aggregateUsage(), team.aggregateUsage());
	await team.dispose();
});

for (const pruning of [false, true]) {
	test(pruning ? "idle compaction invalidates final prune read" : "charged toolResult invalidates pending warm read", async () => {
		const options = { hangCommands: [] as string[], sessionStats: { cost: 0.02 } };
		const transport = new MockWorkerTransport(options);
		const team = new TeamManager({ workerManager: new WorkerManager(() => new MockWorkerHandle(transport)) });
		const { worker } = await team.delegateTask({ title: "billing", goal: "late charges", profileName: "reviewer", cwd: process.cwd() });
		await settleTransport(transport);
		const observations: number[] = [];
		team.onStateChange(() => observations.push(team.aggregateUsage().costUsd));
		options.hangCommands.push("get_session_stats");
		const removal = pruning ? team.pruneTerminalWorkers() : undefined;
		if (!pruning) transport.writeEvent({ type: "entry_appended", entry: { type: "usage", kind: "cache_warm" } });
		await waitForMicrotasks();
		const pending = transport.commands.at(-1)!;
		assert.equal(pending.type, "get_session_stats");
		const usage = { input: 20, output: 5, cost: { total: 0.01455 } };
		transport.writeEvent(pruning
			? { type: "compaction_end", reason: "manual", result: { usage, summary: "not a worker result" }, aborted: false, willRetry: false }
			: { type: "message_end", message: { role: "toolResult", toolName: "read", usage, content: [] } });
		options.hangCommands.length = 0;
		options.sessionStats.cost = 0.038;
		transport.writeEvent({ type: "response", command: pending.type, id: pending.id, success: true, data: { cost: 0.02345 } });
		await removal;
		await waitForMicrotasks();
		assert.equal(team.aggregateUsage().costUsd, 0.038);
		assert.ok(!observations.includes(0.02345));
		assert.equal(transport.commands.filter(c => c.type === "get_session_stats").length, 3);
		assert.equal(team.getWorkerStatus(worker.workerId)?.status, pruning ? undefined : "idle");
		await team.dispose();
	});
}

test("forced exit and timed out final reads preserve best-effort charges through prune", async () => {
	for (const forced of [true, false]) {
		const options = { hangCommands: [] as string[], sessionStats: { cost: 0.054321 } };
		const transport = new MockWorkerTransport(options);
		const workerManager = new WorkerManager(() => new MockWorkerHandle(transport), undefined, { statsTimeoutMs: 15 });
		const team = new TeamManager({ workerManager });
		await team.delegateTask({ title: "timeout", goal: "retain", profileName: "reviewer", cwd: process.cwd() });
		await settleTransport(transport);
		options.hangCommands.push("get_session_stats");
		if (forced) transport.kill("SIGKILL");
		await waitForMicrotasks();
		await team.pruneTerminalWorkers();
		assert.equal(team.aggregateUsage().costUsd, 0.054321);
		assert.equal(team.aggregateUsage().bestEffort, true);
		await team.dispose();
	}
});

test("TeamManager emits durable checkpoint state before fresh and reused prompt writes", async () => {
	const order: string[] = [];
	const transports: MockWorkerTransport[] = [];
	const workerManager = new WorkerManager(() => {
		const transport = new MockWorkerTransport({
			onCommand(command) {
				if (command.type === "prompt") order.push("prompt");
			},
		});
		transports.push(transport);
		return new MockWorkerHandle(transport);
	});
	const teamManager = new TeamManager({ workerManager });
	teamManager.onBeforePrompt((state) => {
		const worker = Object.values(state.activeWorkers)[0];
		assert.ok(worker);
		order.push(`checkpoint:${worker.currentTask?.title}`);
	});

	const first = await teamManager.delegateTask({
		title: "Fresh checkpoint",
		goal: "persist before fresh prompt",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	assert.deepEqual(order, ["checkpoint:Fresh checkpoint", "prompt"]);
	await waitForMicrotasks();
	await settleTransport(transports[0]);

	order.length = 0;
	await teamManager.delegateTask({
		title: "Reuse checkpoint",
		goal: "persist before reused prompt",
		profileName: "reviewer",
		cwd: process.cwd(),
		reuseWorkerId: first.worker.workerId,
	});
	assert.deepEqual(order, ["checkpoint:Reuse checkpoint", "prompt"]);
});

test("reuse cancellation skips or interrupts stats without preparing a task or sending a prompt", {
	timeout: 1_000,
}, async () => {
	const alreadyAbortedTeam = await createIdleReusableTeam();
	const alreadyAbortedTransport = alreadyAbortedTeam.transports[0]!;
	const alreadyAborted = new AbortController();
	alreadyAborted.abort();
	await assert.rejects(
		alreadyAbortedTeam.teamManager.delegateTask({
			title: "Never prepared",
			goal: "already-aborted reuse",
			profileName: "reviewer",
			cwd: process.cwd(),
			reuseWorkerId: alreadyAbortedTeam.workerId,
		}, alreadyAborted.signal),
		/abort/i,
	);
	assert.equal(alreadyAbortedTransport.commands.filter((command) => command.type === "get_session_stats").length, 1, "settlement only");
	assert.equal(alreadyAbortedTransport.commands.filter((command) => command.type === "prompt").length, 1);
	assert.equal(alreadyAbortedTeam.teamManager.snapshot().taskRegistry["t2"], undefined);
	assert.equal(alreadyAbortedTeam.teamManager.getWorkerStatus(alreadyAbortedTeam.workerId)?.status, "idle");

	const pendingStatsTransport = new MockWorkerTransport({ hangCommands: ["get_session_stats"] });
	const pendingStatsManager = new WorkerManager(() => new MockWorkerHandle(pendingStatsTransport));
	const pendingStatsTeam = new TeamManager({ workerManager: pendingStatsManager });
	const first = await pendingStatsTeam.delegateTask({
		title: "Reusable seed",
		goal: "settle before cancelled reuse",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	await waitForMicrotasks();
	await settleTransport(pendingStatsTransport);
	const pendingAbort = new AbortController();
	const pendingReuse = pendingStatsTeam.delegateTask({
		title: "Never prepared after pending stats",
		goal: "cancel pending stats",
		profileName: "reviewer",
		cwd: process.cwd(),
		reuseWorkerId: first.worker.workerId,
	}, pendingAbort.signal);
	await waitForMicrotasks();
	assert.equal(pendingStatsTransport.commands.filter((command) => command.type === "get_session_stats").length, 2, "settlement plus mandatory reuse check");
	pendingAbort.abort();
	await assert.rejects(pendingReuse, /reuse aborted/i);
	assert.equal(pendingStatsTransport.commands.filter((command) => command.type === "prompt").length, 1);
	assert.equal(pendingStatsTeam.snapshot().taskRegistry["t2"], undefined);
	assert.equal(pendingStatsTeam.getWorkerStatus(first.worker.workerId)?.currentTask?.title, "Reusable seed");
	assert.equal(pendingStatsTeam.getWorkerStatus(first.worker.workerId)?.status, "idle");
});

test("listener-triggered abort after before-prompt checkpoint sends no fresh or reuse prompt", async () => {
	const freshAbort = new AbortController();
	const freshTransport = new MockWorkerTransport();
	const freshTeam = new TeamManager({
		workerManager: new WorkerManager(() => new MockWorkerHandle(freshTransport)),
	});
	freshTeam.onBeforePrompt(() => freshAbort.abort());
	await assert.rejects(freshTeam.delegateTask({
		title: "Fresh listener abort",
		goal: "abort from checkpoint listener",
		profileName: "reviewer",
		cwd: process.cwd(),
	}, freshAbort.signal), /abort/i);
	assert.equal(freshTransport.commands.some((command) => command.type === "prompt"), false);
	assert.deepEqual(freshTeam.listWorkers(), []);

	const reuseTeamFixture = await createIdleReusableTeam();
	const reuseAbort = new AbortController();
	reuseTeamFixture.teamManager.onBeforePrompt((state) => {
		const worker = state.activeWorkers[reuseTeamFixture.workerId];
		if (worker?.currentTask?.title === "Reuse listener abort") reuseAbort.abort();
	});
	await assert.rejects(reuseTeamFixture.teamManager.delegateTask({
		title: "Reuse listener abort",
		goal: "abort after reuse checkpoint listener",
		profileName: "reviewer",
		cwd: process.cwd(),
		reuseWorkerId: reuseTeamFixture.workerId,
	}, reuseAbort.signal), /abort/i);
	assert.equal(reuseTeamFixture.transports[0]!.commands.filter((command) => command.type === "prompt").length, 1);
	assert.equal(reuseTeamFixture.teamManager.snapshot().taskRegistry["t2"], undefined);
	assert.equal(reuseTeamFixture.teamManager.getWorkerStatus(reuseTeamFixture.workerId)?.status, "exited");
});

test("delegateTask with reuseWorkerId refreshes context and allows reuse below saturation thresholds", async () => {
	const { teamManager, transports, workerId } = await createIdleReusableTeam({
		sessionId: "mock-session",
		totalMessages: 1,
		tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
		cost: 0.01,
		contextUsage: { tokens: 99000, contextWindow: 200000, percent: 49.5 },
	});

	const reused = await teamManager.delegateTask({
		title: "Second",
		goal: "below threshold reuse",
		profileName: "reviewer",
		cwd: process.cwd(),
		reuseWorkerId: workerId,
	});

	assert.equal(reused.worker.workerId, workerId);
	assert.equal(reused.worker.usage.contextPercent, 49.5);
	assert.equal(reused.worker.usage.contextRemainingTokens, 101000);
	assert.deepEqual(transports[0]?.commands.map((command) => command.type).slice(-2), ["get_session_stats", "prompt"]);
});

test("delegateTask with reuseWorkerId rejects saturated context percent before prompting", async () => {
	const { teamManager, transports, workerId } = await createIdleReusableTeam({
		sessionId: "mock-session",
		totalMessages: 1,
		contextUsage: { tokens: 160000, contextWindow: 200000, percent: 80 },
	});

	await assert.rejects(
		() => teamManager.delegateTask({
			title: "Second",
			goal: "saturated percent reuse",
			profileName: "reviewer",
			cwd: process.cwd(),
			reuseWorkerId: workerId,
		}),
		/Cannot reuse worker .*contextPercent=80%.*contextRemainingTokens=40000.*Delegate fresh/,
	);
	assert.equal(transports[0]?.commands.filter((command) => command.type === "prompt").length, 1);
});

test("delegateTask with reuseWorkerId rejects low remaining context before prompting", async () => {
	const { teamManager, transports, workerId } = await createIdleReusableTeam({
		sessionId: "mock-session",
		totalMessages: 1,
		contextUsage: { tokens: 167232, contextWindow: 200000, percent: 70 },
	});

	await assert.rejects(
		() => teamManager.delegateTask({
			title: "Second",
			goal: "low remaining reuse",
			profileName: "reviewer",
			cwd: process.cwd(),
			reuseWorkerId: workerId,
		}),
		/Cannot reuse worker .*contextPercent=70%.*contextRemainingTokens=32768.*Delegate fresh/,
	);
	assert.equal(transports[0]?.commands.filter((command) => command.type === "prompt").length, 1);
});

test("delegateTask with reuseWorkerId allows unknown or nullable context after refresh", async () => {
	const { teamManager, workerId } = await createIdleReusableTeam({
		sessionId: "mock-session",
		totalMessages: 1,
		contextUsage: { tokens: null, contextWindow: 200000, percent: null },
	});

	const reused = await teamManager.delegateTask({
		title: "Second",
		goal: "unknown context reuse",
		profileName: "reviewer",
		cwd: process.cwd(),
		reuseWorkerId: workerId,
	});

	assert.equal(reused.worker.workerId, workerId);
	assert.equal(reused.worker.usage.contextPercent, undefined);
	assert.equal(reused.worker.usage.contextRemainingTokens, undefined);
});

test("delegateTask with reuseWorkerId clears stale context budget when refresh omits contextUsage", async () => {
	let refreshCount = 0;
	const { teamManager, workerId } = await createIdleReusableTeam(() => {
		refreshCount += 1;
		if (refreshCount <= 2) { // settlement and active ping
			return {
				sessionId: "mock-session",
				totalMessages: 1,
				contextUsage: { tokens: 190000, contextWindow: 200000, percent: 95 },
			};
		}
		return {
			sessionId: "mock-session",
			totalMessages: 1,
		};
	});

	await teamManager.pingWorkers({ workerIds: [workerId], mode: "active" });
	assert.equal(teamManager.getWorkerStatus(workerId)?.usage.contextPercent, 95);

	const reused = await teamManager.delegateTask({
		title: "Second",
		goal: "absent context is unknown, not saturated",
		profileName: "reviewer",
		cwd: process.cwd(),
		reuseWorkerId: workerId,
	});

	assert.equal(reused.worker.workerId, workerId);
	assert.equal(reused.worker.usage.contextPercent, undefined);
	assert.equal(reused.worker.usage.contextRemainingTokens, undefined);
});

test("delegateTask with reuseWorkerId propagates stats refresh errors before reuse prompt", async () => {
	const { teamManager, transports, workerId } = await createIdleReusableTeam(undefined, "stats unavailable");

	await assert.rejects(
		() => teamManager.delegateTask({
			title: "Second",
			goal: "refresh fails",
			profileName: "reviewer",
			cwd: process.cwd(),
			reuseWorkerId: workerId,
		}),
		/stats unavailable/,
	);
	assert.equal(transports[0]?.commands.filter((command) => command.type === "prompt").length, 1);
});

test("delegateTask with reuseWorkerId routes to reuse path on idle worker, allocates a fresh taskId, and reuses the same handle", async () => {
	const transports: MockWorkerTransport[] = [];
	const handles: MockWorkerHandle[] = [];
	const workerManager = new WorkerManager(() => {
		const transport = new MockWorkerTransport();
		transports.push(transport);
		const handle = new MockWorkerHandle(transport);
		handles.push(handle);
		return handle;
	});
	const teamManager = new TeamManager({ workerManager });

	const first = await teamManager.delegateTask({
		title: "First",
		goal: "first task",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	await waitForMicrotasks();
	await settleTransport(transports[0]);

	const second = await teamManager.delegateTask({
		title: "Second",
		goal: "second task on the same worker",
		profileName: "reviewer",
		cwd: process.cwd(),
		reuseWorkerId: first.worker.workerId,
	});

	assert.equal(handles.length, 1, "reuse should not spawn a second handle");
	assert.equal(second.worker.workerId, first.worker.workerId);
	assert.notEqual(second.task?.taskId, first.task?.taskId);
	assert.equal(transports[0]?.commands.filter((c) => c.type === "prompt").length, 2);
});

test("delegateTask with reuseWorkerId rejects when inherited orchestrator thinking level differs", async () => {
	const workerManager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport()));
	const teamManager = new TeamManager({
		config: {
			...DEFAULT_TEAM_CONFIG,
			profiles: DEFAULT_TEAM_CONFIG.profiles.map((profile) =>
				profile.name === "reviewer"
					? { ...profile, thinkingLevel: undefined as never }
					: profile),
		},
		workerManager,
	});

	const first = await teamManager.delegateTask({
		title: "First",
		goal: "first task with inherited thinking level",
		profileName: "reviewer",
		cwd: process.cwd(),
		orchestratorThinkingLevel: "low",
	});
	await waitForMicrotasks();
	await settleWorker(workerManager, first.worker.workerId);

	await teamManager.delegateTask({
		title: "Reuse same inherited level",
		goal: "should reuse because launch thinking level is unchanged",
		profileName: "reviewer",
		cwd: process.cwd(),
		orchestratorThinkingLevel: "low",
		reuseWorkerId: first.worker.workerId,
	});
	await settleWorker(workerManager, first.worker.workerId);

	await assert.rejects(
		() =>
			teamManager.delegateTask({
				title: "Reuse changed inherited level",
				goal: "should reject because launch thinking level changes",
				profileName: "reviewer",
				cwd: process.cwd(),
				orchestratorThinkingLevel: "xhigh",
				reuseWorkerId: first.worker.workerId,
			}),
		/launch settings differ.*thinkingLevel/,
	);
});

test("delegateTask with reuseWorkerId rejects unknown / running / exited targets", async () => {
	const workerManager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport({ autoCompletePrompt: false })));
	const teamManager = new TeamManager({ workerManager });

	await assert.rejects(
		() =>
			teamManager.delegateTask({
				title: "Unknown",
				goal: "unknown reuse target",
				profileName: "reviewer",
				cwd: process.cwd(),
				reuseWorkerId: "ghost",
			}),
		/Unknown workerId/,
	);

	const running = await teamManager.delegateTask({
		title: "Running",
		goal: "stays running",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	await assert.rejects(
		() =>
			teamManager.delegateTask({
				title: "Reuse running",
				goal: "should fail",
				profileName: "reviewer",
				cwd: process.cwd(),
				reuseWorkerId: running.worker.workerId,
			}),
		/Cannot reuse worker/,
	);

	await teamManager.cancelWorker(running.worker.workerId);
	await assert.rejects(
		() =>
			teamManager.delegateTask({
				title: "Reuse exited",
				goal: "should fail",
				profileName: "reviewer",
				cwd: process.cwd(),
				reuseWorkerId: running.worker.workerId,
			}),
		/RPC session is already disposed|launch a new one/,
	);
});

test("delegateTask with reuseWorkerId rejects when launch-affecting fields differ (model)", async () => {
	const workerManager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport()));
	const teamManager = new TeamManager({ workerManager });

	const first = await teamManager.delegateTask({
		title: "First",
		goal: "first task with model A",
		profileName: "reviewer",
		cwd: process.cwd(),
		model: "provider/model-a",
	});
	await waitForMicrotasks();
	await settleWorker(workerManager, first.worker.workerId);

	await assert.rejects(
		() =>
			teamManager.delegateTask({
				title: "Reuse with different model",
				goal: "should reject",
				profileName: "reviewer",
				cwd: process.cwd(),
				model: "provider/model-b",
				reuseWorkerId: first.worker.workerId,
			}),
		/launch settings differ.*model/,
	);
});

test("delegateTask with reuseWorkerId rejects when project trust launch override differs", async () => {
	const workerManager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport()));
	const teamManager = new TeamManager({ workerManager });
	const projectRoot = process.cwd();

	const first = await teamManager.delegateTask({
		title: "Trusted first",
		goal: "launch with project trust approve",
		profileName: "reviewer",
		cwd: projectRoot,
		projectTrusted: true,
		projectTrustRoot: projectRoot,
	});
	await waitForMicrotasks();
	await settleWorker(workerManager, first.worker.workerId);

	await assert.rejects(
		() =>
			teamManager.delegateTask({
				title: "Untrusted reuse",
				goal: "should reject because --approve vs --no-approve differs",
				profileName: "reviewer",
				cwd: projectRoot,
				projectTrusted: false,
				projectTrustRoot: projectRoot,
				reuseWorkerId: first.worker.workerId,
			}),
		/launch settings differ.*projectTrust.*approve.*no-approve/,
	);
});

test("delegateTask with reuseWorkerId rejects when rpc command or args differ", async () => {
	const workerManager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport()));
	const config = {
		...DEFAULT_TEAM_CONFIG,
		rpc: {
			...DEFAULT_TEAM_CONFIG.rpc,
			command: "pi-a",
			args: ["--mode", "rpc", "--no-session"],
		},
	};
	const teamManager = new TeamManager({ workerManager, config });

	const first = await teamManager.delegateTask({
		title: "First launch",
		goal: "capture initial rpc settings",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	await waitForMicrotasks();
	await settleWorker(workerManager, first.worker.workerId);

	config.rpc.command = "pi-b";
	config.rpc.args = ["--mode", "rpc", "--no-session", "--custom"];

	await assert.rejects(
		() =>
			teamManager.delegateTask({
				title: "Reuse with changed rpc settings",
				goal: "should reject because process launch args changed",
				profileName: "reviewer",
				cwd: process.cwd(),
				reuseWorkerId: first.worker.workerId,
			}),
		/launch settings differ.*command.*baseArgs/,
	);
});

test("delegateTask with reuseWorkerId rejects when worker extensions differ", async () => {
	const workerManager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport()));
	const config = {
		...DEFAULT_TEAM_CONFIG,
		profiles: DEFAULT_TEAM_CONFIG.profiles.map((profile) =>
			profile.name === "reviewer"
				? {
					...profile,
					extensions: ["npm:@org/provider-a"],
				}
				: profile,
		),
	};
	const teamManager = new TeamManager({ workerManager, config });

	const first = await teamManager.delegateTask({
		title: "First provider launch",
		goal: "capture initial provider extensions",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	await waitForMicrotasks();
	await settleWorker(workerManager, first.worker.workerId);

	const reviewer = config.profiles.find((profile) => profile.name === "reviewer");
	assert.ok(reviewer);
	reviewer.extensions = ["npm:@org/provider-b"];

	await assert.rejects(
		() =>
			teamManager.delegateTask({
				title: "Reuse with changed provider extension",
				goal: "should reject because provider extension set changed",
				profileName: "reviewer",
				cwd: process.cwd(),
				reuseWorkerId: first.worker.workerId,
			}),
		/launch settings differ.*workerExtensions/,
	);
});

test("delegateTask with reuseWorkerId rejects when skills/tools/cwd differ", async () => {
	const workerManager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport()));
	const teamManager = new TeamManager({ workerManager });

	const noSkills = await teamManager.delegateTask({
		title: "No skills",
		goal: "launched without skills",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	await waitForMicrotasks();
	await settleWorker(workerManager, noSkills.worker.workerId);

	await assert.rejects(
		() =>
			teamManager.delegateTask({
				title: "Reuse with skills",
				goal: "should reject — process launched with --no-skills",
				profileName: "reviewer",
				cwd: process.cwd(),
				skills: ["some-skill"],
				reuseWorkerId: noSkills.worker.workerId,
			}),
		/launch settings differ.*skills/,
	);

	await assert.rejects(
		() =>
			teamManager.delegateTask({
				title: "Reuse with cwd",
				goal: "should reject",
				profileName: "reviewer",
				cwd: "/tmp/other-dir",
				reuseWorkerId: noSkills.worker.workerId,
			}),
		/launch settings differ.*cwd/,
	);
});

test("delegateTask with reuseWorkerId rejects cross-profile reuse", async () => {
	const workerManager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport()));
	const teamManager = new TeamManager({ workerManager });

	const reviewer = await teamManager.delegateTask({
		title: "Reviewer first",
		goal: "establish reviewer worker",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	await waitForMicrotasks();
	await settleWorker(workerManager, reviewer.worker.workerId);

	await assert.rejects(
		() =>
			teamManager.delegateTask({
				title: "Wrong profile",
				goal: "try to reuse with different role",
				profileName: "fixer",
				cwd: process.cwd(),
				reuseWorkerId: reviewer.worker.workerId,
			}),
		/profile is reviewer/,
	);
});

test("closeWorker disposes idle worker, marks exited; rejects running workers", async () => {
	const workerManager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport({ autoCompletePrompt: false })));
	const teamManager = new TeamManager({ workerManager });

	const idle = await teamManager.delegateTask({
		title: "Idle",
		goal: "will idle quickly",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	// flip to idle by completing
	const transport = (workerManager as any).workers.get(idle.worker.workerId)?.handle?.transport as MockWorkerTransport;
	transport?.completePrompt();
	await settleTransport(transport);
	assert.equal(teamManager.getWorkerStatus(idle.worker.workerId)?.status, "idle");

	const closed = await teamManager.closeWorker(idle.worker.workerId);
	assert.equal(closed.worker.status, "exited");

	const running = await teamManager.delegateTask({
		title: "Running",
		goal: "stays running",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	await assert.rejects(
		() => teamManager.closeWorker(running.worker.workerId),
		/Cannot close worker/,
	);
});

test("pruneTerminalWorkers disposes the live RPC client of an idle worker before removal", async () => {
	const transports: MockWorkerTransport[] = [];
	const workerManager = new WorkerManager(() => {
		const transport = new MockWorkerTransport();
		transports.push(transport);
		return new MockWorkerHandle(transport);
	});
	const teamManager = new TeamManager({ workerManager });

	const idle = await teamManager.delegateTask({
		title: "Idle for prune",
		goal: "becomes idle then pruned",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	await waitForMicrotasks();
	await settleWorker(workerManager, idle.worker.workerId);
	assert.equal(teamManager.getWorkerStatus(idle.worker.workerId)?.status, "idle");
	assert.ok(workerManager.hasWorker(idle.worker.workerId));

	const removed = await teamManager.pruneTerminalWorkers();
	assert.equal(removed.length, 1);
	assert.equal(removed[0]?.workerId, idle.worker.workerId);
	assert.ok(!workerManager.hasWorker(idle.worker.workerId), "prune must dispose the RPC handle");
	assert.equal(teamManager.listWorkers().length, 0);
});

test("messageWorker rejects messages to terminal workers with a clear error", async () => {
	// cr-expert P2-12: previously, calling messageWorker on an aborted/exited
	// worker would resolve delivery to "prompt", which promptWorker then ran
	// against a disposed RPC client — briefly flipping the dashboard to
	// "running" before throwing a confusing low-level error. Now we reject
	// early with a clear message pointing at re-delegate + prune.
	const workerManager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport()));
	const teamManager = new TeamManager({ workerManager });
	const delegated = await teamManager.delegateTask({
		title: "Short",
		goal: "Short task",
		profileName: "reviewer",
		cwd: process.cwd(),
		contextHints: [],
	});
	await waitForMicrotasks();
	await teamManager.cancelWorker(delegated.worker.workerId);

	await assert.rejects(
		() => teamManager.messageWorker(delegated.worker.workerId, "still there?"),
		/already disposed|cannot receive|Re-delegate/i,
	);
});

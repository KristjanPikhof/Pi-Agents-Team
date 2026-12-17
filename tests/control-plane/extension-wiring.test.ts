import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { convertResponsesTools } from "@earendil-works/pi-ai/api/openai-responses-shared";
import type { Tool } from "@earendil-works/pi-ai";
import extension, { _testing } from "../../extensions/pi-agent-team/index";
import { createDefaultTeamState, DEFAULT_TEAM_CONFIG } from "../../src/config";
import { TeamManager, type AgentResult } from "../../src/control-plane/team-manager";
import { restorePersistedTeamState } from "../../src/control-plane/persistence";
import {
	WorkerManager,
	type LaunchWorkerOptions,
	type ManagedWorkerRecord,
	type WorkerLaunchSnapshot,
} from "../../src/runtime/worker-manager";
import { MockWorkerHandle, MockWorkerTransport } from "../runtime/test-helpers";
import type { RpcSessionStats } from "../../src/runtime/rpc-client";
import type { PersistedTeamState, WorkerRuntimeState } from "../../src/types";

interface RegisteredTool {
	name: string;
	parameters?: JsonSchema;
	constrainedSampling?: unknown;
	prepareArguments?: (args: unknown) => Record<string, unknown>;
	renderCall?: (...args: any[]) => unknown;
	execute?: (...args: any[]) => Promise<any>;
}

interface JsonSchema {
	type?: string | string[];
	properties?: Record<string, JsonSchema>;
	required?: string[];
	additionalProperties?: boolean;
	anyOf?: JsonSchema[];
	items?: JsonSchema;
	description?: string;
	enum?: unknown;
}

interface RegisteredCommand {
	name: string;
}

function makeWidgetState() {
	const state = createDefaultTeamState();
	const now = Date.now();
	state.activeWorkers.w1 = {
		workerId: "w1",
		profileName: "reviewer",
		sessionMode: "worker",
		status: "running",
		startedAt: now,
		lastEventAt: now,
		pendingRelayQuestions: [],
		usage: {
			turns: 1,
			inputTokens: 100,
			outputTokens: 25,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			costUsd: 0.01,
		},
		currentTask: {
			taskId: "task-1",
			title: "Review widget",
			goal: "Render RPC widget lines",
			requestedBy: "orchestrator",
			profileName: "reviewer",
			cwd: process.cwd(),
			contextHints: [],
			createdAt: now,
		},
	};
	return state;
}

function assistantMessage(text: string): Parameters<SessionManager["appendMessage"]>[0] {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function assertStrictFunctionSchema(tool: RegisteredTool): void {
	const converted = convertResponsesTools([tool as Tool])[0];
	assert.ok(converted?.type === "function");
	assert.equal(converted.strict, true);
	const schema = converted.parameters as JsonSchema;
	assert.equal(schema?.type, "object", `${tool.name} parameters must be an object`);
	assert.equal(schema.additionalProperties, false, `${tool.name} must reject undeclared parameters`);
	assert.deepEqual(
		[...(schema.required ?? [])].sort(),
		Object.keys(schema.properties ?? {}).sort(),
		`${tool.name} must require every declared parameter`,
	);
}

test("extension mismatch notifier emits exactly one non-fatal session warning", () => {
	const warnings: string[] = [];
	const notifier = _testing.createPiVersionMismatchNotifier((message) => warnings.push(message));
	const event = {
		type: "pi_version_mismatch" as const,
		hostVersion: "1.1.0",
		workerVersion: "1.2.0",
		command: "custom-pi",
		message: "Pi Agents Team: host Pi 1.1.0 is launching worker Pi 1.2.0 via custom-pi; the supported version mismatch is non-fatal.",
	};
	notifier.notify(event);
	notifier.notify({ ...event, workerVersion: "0.82.0" });
	assert.deepEqual(warnings, [event.message]);
	notifier.reset();
	notifier.notify(event);
	assert.equal(warnings.length, 2, "a new session may warn once again");
});

test("orchestrator thinking inheritance prefers the current Pi context", () => {
	const pi = { getThinkingLevel: () => "low" } as unknown as ExtensionAPI;
	const currentContext = { thinkingLevel: "high", getThinkingLevel: () => "xhigh" } as unknown as ExtensionContext;
	const legacyContext = { getThinkingLevel: () => "xhigh" } as unknown as ExtensionContext;

	assert.equal(_testing.getOrchestratorThinkingLevel(pi, currentContext), "high");
	assert.equal(_testing.getOrchestratorThinkingLevel(pi, legacyContext), "low");
	assert.equal(_testing.getOrchestratorThinkingLevel({} as ExtensionAPI, legacyContext), "xhigh");
});

test("delegate_task model guidance is bounded, deduplicated, and advisory", () => {
	const scopedModels = Array.from({ length: 10 }, (_, index) => ({
		model: { provider: "provider", id: `model-${index}` },
	}));
	scopedModels.splice(1, 0, { model: { provider: "provider", id: "model-0" } });
	const description = _testing.buildDelegateTaskModelDescription(scopedModels);

	assert.match(description, /provider\/model-0/);
	assert.equal(description.match(/provider\/model-0/g)?.length, 1);
	assert.match(description, /provider\/model-7/);
	assert.doesNotMatch(description, /provider\/model-8/);
	assert.match(description, /\(\+2 more\)/);
	assert.match(description, /list is advisory/);
	assert.doesNotMatch(_testing.buildDelegateTaskModelDescription([]), /current Pi scope/);
	assert.doesNotMatch(_testing.buildDelegateTaskModelDescription(undefined), /current Pi scope/);
});

test("session_start refreshes scoped model guidance without enforcing an enum", async () => {
	type Handler = (event: unknown, ctx: ExtensionContext) => Promise<unknown> | unknown;
	const handlers = new Map<string, Handler>();
	const tools: RegisteredTool[] = [];
	extension({
		registerTool(tool: RegisteredTool) { tools.push(tool); },
		registerCommand() {},
		on(event: string, handler: Handler) { handlers.set(event, handler); },
		appendEntry() {},
		sendMessage() {},
	} as unknown as ExtensionAPI);
	const sessionManager = SessionManager.inMemory(process.cwd());
	const ctx = {
		cwd: process.cwd(),
		hasUI: false,
		sessionManager,
		scopedModels: [
			{ model: { provider: "openai", id: "gpt-5" } },
			{ model: { provider: "anthropic", id: "claude-sonnet" } },
		],
	} as unknown as ExtensionContext;
	await handlers.get("session_start")?.({ reason: "startup" }, ctx);

	// Custom turns have no prompt field. Preserve the current model's system prompt on both paths.
	const beforeStart = handlers.get("before_agent_start")!;
	for (const turn of [
		{ messageType: "user", prompt: "review", systemPrompt: "model: first" },
		{ messageType: "custom", message: { role: "custom", customType: "fixture", content: "continue", display: false }, systemPrompt: "model: second" },
	]) {
		const result = await beforeStart({ type: "before_agent_start", ...turn }, ctx) as { systemPrompt: string };
		assert.ok(result.systemPrompt.startsWith(turn.systemPrompt));
		if (turn.messageType === "custom") assert.doesNotMatch(result.systemPrompt, /model: first/);
		await handlers.get("agent_settled")?.({}, ctx);
	}

	const modelSchema = tools.find((tool) => tool.name === "delegate_task")?.parameters?.properties?.model;
	assert.match(modelSchema?.description ?? "", /openai\/gpt-5/);
	assert.match(modelSchema?.description ?? "", /anthropic\/claude-sonnet/);
	assert.match(modelSchema?.description ?? "", /role-specific config and worker extensions/);
	assert.equal(modelSchema?.enum, undefined);

	(ctx as unknown as { scopedModels?: unknown }).scopedModels = [];
	await handlers.get("session_start")?.({ reason: "reload" }, ctx);
	assert.doesNotMatch(modelSchema?.description ?? "", /openai\/gpt-5/);
	assert.match(modelSchema?.description ?? "", /Defaults to the orchestrator's current model/);
	await handlers.get("session_shutdown")?.({}, ctx);
});

test("extension registers control-plane tools and operator commands", () => {
	const tools: RegisteredTool[] = [];
	const commands: RegisteredCommand[] = [];
	const events: string[] = [];

	extension({
		registerTool(tool: RegisteredTool) {
			tools.push(tool);
		},
		registerCommand(name: string) {
			commands.push({ name });
		},
		on(event: string) {
			events.push(event);
		},
		appendEntry() {},
		sendMessage() {},
	} as any);

	assert.deepEqual(
		tools.map((tool) => tool.name).sort(),
		["agent_cancel", "agent_message", "agent_result", "agent_status", "delegate_task", "ping_agents", "wait_for_agents"],
	);
	assert.deepEqual(
		commands.map((command) => command.name).sort(),
		["team", "team-copy", "team-enable", "team-init", "team-result", "team-steer", "team-stop"],
	);
	assert.ok(!commands.some((command) => command.name === "team-status"));
	assert.ok(!commands.some((command) => command.name === "agents"));
	assert.ok(!commands.some((command) => command.name === "ping-agents"));
	assert.ok(!commands.some((command) => command.name === "agent-result"));
	assert.ok(!commands.some((command) => command.name === "agent-cancel"));
	assert.ok(!commands.some((command) => command.name === "agent-close"));
	assert.ok(!commands.some((command) => command.name === "agent-steer"));
	assert.ok(!commands.some((command) => command.name === "agent-followup"));
	assert.ok(!commands.some((command) => command.name === "team-cost"));
	assert.ok(!commands.some((command) => command.name === "team-prune"));
	assert.ok(!commands.some((command) => command.name === "team-on"));
	assert.ok(!commands.some((command) => command.name === "team-off"));
	assert.ok(!commands.some((command) => command.name === "team-disable"));
	assert.ok(tools.every((tool) => typeof tool.renderCall === "function"));
	assert.deepEqual(
		tools.map((tool) => tool.constrainedSampling),
		tools.map(() => ({ type: "json_schema", strict: "prefer" })),
	);
	for (const tool of tools) assertStrictFunctionSchema(tool);

	const optionalParameters: Record<string, string[]> = {
		delegate_task: ["plan", "cwd", "reviewerProfile", "acceptanceCriteria", "requiredChecks", "contextHints", "expectedOutput", "pathScopeRoots", "pathScopeAllowWrite", "skills", "model", "reuseWorkerId", "writeScopeOverride"],
		agent_status: ["workerId"],
		agent_message: ["delivery", "relayId", "askUser", "writeScopeOverride"],
		ping_agents: ["workerIds", "mode"],
		wait_for_agents: ["workerIds", "timeoutMs", "wakeOnRelay"],
	};
	function validate(name: string, args: Record<string, unknown>): Record<string, unknown> {
		const tool = tools.find((candidate) => candidate.name === name)!;
		return validateToolArguments(tool as Tool, { type: "toolCall", id: "schema-test", name, arguments: args });
	}
	for (const [toolName, parameterNames] of Object.entries(optionalParameters)) {
		const tool = tools.find((candidate) => candidate.name === toolName)!;
		assert.equal(tool.prepareArguments, undefined, "Pi owns optional-null normalization");
		const required = toolName === "delegate_task" ? { title: "Review", goal: "Review code", profileName: "reviewer" }
			: toolName === "agent_message" ? { workerId: "w1", message: "Focus on tests" } : {};
		assert.deepEqual(validate(toolName, required), required);
		assert.deepEqual(validate(toolName, { ...required, ...Object.fromEntries(parameterNames.map((key) => [key, null])) }), required);
		for (const key of parameterNames) assert.ok(!tool.parameters?.required?.includes(key));
	}
	assert.deepEqual(validate("wait_for_agents", { workerIds: "w1", timeoutMs: "150", wakeOnRelay: "false" }),
		{ workerIds: ["w1"], timeoutMs: 150, wakeOnRelay: false });
	assert.throws(() => validate("wait_for_agents", { timeoutMs: "not a number" }), /Validation failed/);
	assert.deepEqual(validate("wait_for_agents", { workerIds: [], timeoutMs: 0, wakeOnRelay: false }),
		{ workerIds: [], timeoutMs: 0, wakeOnRelay: false });
	assert.deepEqual(validate("delegate_task", { title: "Read", goal: "Check", profileName: "custom-role", contextHints: ["Keep scope"], skills: [], pathScopeAllowWrite: false }),
		{ title: "Read", goal: "Check", profileName: "custom-role", contextHints: ["Keep scope"], skills: [], pathScopeAllowWrite: false });
	assert.throws(() => validate("ping_agents", { mode: "wrong" }), /Validation failed/);
	assert.throws(() => validate("agent_message", { workerId: "w1", message: "test", delivery: "wrong" }), /Validation failed/);
	assert.throws(() => validate("delegate_task", { title: "x", goal: "x" }), /Validation failed/);
	assert.ok(events.includes("session_start"));
	assert.ok(events.includes("agent_start"));
	assert.ok(events.includes("agent_end"));
	assert.ok(events.includes("agent_settled"));
	assert.ok(events.includes("before_agent_start"));
});

test("wait and agent_message surface and answer the second decision without approving the first", async (t) => {
	const tools: RegisteredTool[] = [];
	extension({ registerTool(tool: RegisteredTool) { tools.push(tool); }, registerCommand() {}, on() {}, appendEntry() {}, sendMessage() {} } as any);
	const wait = tools.find(tool => tool.name === "wait_for_agents")!.execute!;
	const reply = tools.find(tool => tool.name === "agent_message")!.execute!;
	assert.equal((await wait("empty", {})).details.reason, "no_workers");
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const team = new TeamManager({ workerManager: new WorkerManager(() => new MockWorkerHandle(transport)) });
	await team.delegateTask({ title: "Decisions", goal: "ask", profileName: "reviewer", cwd: process.cwd() });
	t.mock.method(TeamManager.prototype, "waitForTerminal", team.waitForTerminal.bind(team));
	t.mock.method(TeamManager.prototype, "messageWorker", team.messageWorker.bind(team));
	const waiting = wait("wait", { workerIds: ["w1"], timeoutMs: 500 });
	transport.completePrompt("relay_question: Allow writes?\nassumption: yes\nrelay_question: Select branch?\nurgency: high\nassumption: main\nchoices:\n- main\n- dev");
	const result = await waiting;
	assert.equal(result.details.reason, "relay_raised");
	const [first, second] = result.details.newRelays;
	assert.deepEqual(second.choices, ["main", "dev"]);
	assert.equal(second.assumption, "main");
	assert.equal(second.urgency, "high");
	assert.ok(result.content[0].text.includes(second.relayId));
	assert.equal(transport.commands.some(command => command.type === "steer"), false);
	const sent = await reply("reply", { workerId: "w1", relayId: second.relayId, message: "Use dev" });
	assert.equal(sent.details.relayId, second.relayId);
	assert.deepEqual(sent.details.worker.pendingRelayQuestions.map((q: { relayId: string }) => q.relayId), [first.relayId]);
	assert.match(transport.commands.find(command => command.type === "steer")!.message!, /Select branch\?[\s\S]*Use dev/);
});

test("Pi toolResult history never copies live briefs from any team tool", async t => {
	const session = SessionManager.inMemory(process.cwd());
	const tools: RegisteredTool[] = [];
	extension({ registerTool(tool: RegisteredTool) { tools.push(tool); }, registerCommand() {}, on() {}, appendEntry() {}, sendMessage() {} } as any);
	const task = {
		taskId: "t1", title: "Public title", goal: "private-goal", profileName: "reviewer", requestedBy: "operator" as const,
		cwd: "private-cwd", contextHints: ["private-context"], requiredChecks: ["private-check"], acceptanceCriteria: ["private-criterion"],
		expectedOutput: "private-output", skills: ["private-skill"], createdAt: 1,
		pathScope: { roots: ["private-root"], allowWrite: false, allowReadOutsideRoots: false },
	};
	const worker = { ...makeWidgetState().activeWorkers.w1!, status: "idle" as const, currentTask: task };
	const result = { worker, task };
	const manager = TeamManager.prototype;
	t.mock.method(manager, "delegateTask", async () => result);
	t.mock.method(manager, "getWorkerStatus", () => worker);
	t.mock.method(manager, "getWorkerResult", () => result);
	t.mock.method(manager, "pingWorkers", async () => [result]);
	t.mock.method(manager, "messageWorker", async () => ({ ...result, previousStatus: "idle", delivery: "prompt" }));
	t.mock.method(manager, "waitForTerminal", async () => ({ reason: "all_terminal", workers: [worker] }));
	t.mock.method(manager, "cancelWorker", async () => result);
	for (const tool of tools) {
		const { details, content } = await tool.execute!(tool.name, { workerId: "w1", workerIds: ["w1"], message: "continue" }, undefined, undefined, { cwd: process.cwd() });
		assert.match(JSON.stringify(details), /w1/, tool.name);
		session.appendMessage({ role: "toolResult", toolName: tool.name, toolCallId: tool.name, details, content, timestamp: Date.now(), isError: false });
		assert.doesNotMatch(JSON.stringify(session.getBranch()), /private-/, tool.name);
	}
	assert.equal(worker.currentTask.requiredChecks[0], "private-check");
});

test("delegate_task plan opens local confirmation, rejects RPC and returns no draft data", async t => {
	const tools: RegisteredTool[] = [];
	const handlers = new Map<string, (...args: any[]) => Promise<void>>();
	extension({ registerTool(tool: RegisteredTool) { tools.push(tool); }, registerCommand() {},
		on(name: string, handler: (...args: any[]) => Promise<void>) { handlers.set(name, handler); }, appendEntry() {}, sendMessage() {} } as any);
	const delegate = tools.find(tool => tool.name === "delegate_task")!;
	const args = { plan: true, title: "Inspect", goal: "Inspect", profileName: "reviewer", expectedOutput: "Summary" };
	const start = t.mock.method(TeamManager.prototype, "startPlan", () => { });
	const stop = t.mock.method(TeamManager.prototype, "stopPlan", () => { });
	await assert.rejects(() => delegate.execute!("call", args, undefined, undefined, { hasUI: true, mode: "rpc" }), /interactive/);
	for (const confirm of [false, true]) {
		const ctx = { cwd: process.cwd(), hasUI: true, mode: "tui", ui: { custom: async (factory: (...args: any[]) => any) => {
			let closed = false;
			const component = factory({ terminal: { rows: 35, columns: 110 }, requestRender() {} }, undefined, {}, () => { closed = true; });
			try {
				await new Promise(resolve => setImmediate(resolve));
				assert.match(component.render(110).join("\n"), /New plan/);
				const plan = { parallelism: 2, steps: [{ id: "localOnly", needs: [], brief: { title: "Inspect", goal: "private-goal", profileName: "reviewer", expectedOutput: "Summary" } }] };
				component.handleInput(`\x1b[200~${JSON.stringify(plan)}\x1b[201~`);
				component.handleInput("\r");
				assert.match(component.render(110).join("\n"), /localOnly/);
				assert.equal(start.mock.callCount(), 0);
				component.handleInput(confirm ? "y" : "\x1b");
				assert.ok(closed);
			} finally { component.dispose(); }
		} } };
		const result = await delegate.execute!("call", args, undefined, undefined, ctx);
		assert.deepEqual(result.details, { started: confirm });
		assert.doesNotMatch(JSON.stringify(result), /private-goal|localOnly/);
	}
	assert.equal(start.mock.callCount(), 1);
	await handlers.get("agent_settled")!({ aborted: true }, { hasUI: false });
	assert.equal(stop.mock.callCount(), 1);
});

test("tool review requires a TUI confirmation and result receipts stay out of details", async t => {
	const tools: RegisteredTool[] = [];
	extension({ registerTool(tool: RegisteredTool) { tools.push(tool); }, registerCommand() {}, on() {}, appendEntry() {}, sendMessage() {} } as any);
	const delegate = tools.find(tool => tool.name === "delegate_task")!;
	const worker = { ...makeWidgetState().activeWorkers.w1!, status: "idle", finalAnswer: "answer" };
	const launch = t.mock.method(TeamManager.prototype, "delegateTask", async () => ({ worker }));
	const confirm = t.mock.fn(async () => false);
	for (const mode of ["rpc", "tui"]) {
		await assert.rejects(() => delegate.execute!("call", { reviewerProfile: "audit" }, undefined, undefined, { hasUI: true, mode, ui: { confirm } }), /interactive approval/);
	}
	assert.equal(confirm.mock.callCount(), 1);
	assert.equal(launch.mock.callCount(), 0);
	t.mock.method(TeamManager.prototype, "getWorkerResult", () => ({ worker }));
	t.mock.method(TeamManager.prototype, "reviewReceipt", () => ({ state: "blocked", ids: ["w1"], reviewer: "audit", repairs: 1,
		files: ["a"], reported: [], observed: [], blockers: ["missing coverage"], next: "Decide" }));
	const result = await tools.find(tool => tool.name === "agent_result")!.execute!("call", { workerId: "w1" });
	assert.match(result.content[0].text, /Verification: blocked[\s\S]*missing coverage[\s\S]*Result:\nanswer$/);
	assert.doesNotMatch(JSON.stringify(result.details), /missing coverage/);
});

test("agent_result hides provisional final answers until terminal settlement", async () => {
	const tools: RegisteredTool[] = [];
	extension({
		registerTool(tool: RegisteredTool) {
			tools.push(tool);
		},
		registerCommand() {},
		on() {},
		appendEntry() {},
		sendMessage() {},
	} as any);

	const resultTool = tools.find((tool) => tool.name === "agent_result");
	assert.ok(resultTool?.execute);
	const worker: WorkerRuntimeState = {
		workerId: "w1",
		profileName: "fixer",
		sessionMode: "worker",
		status: "running",
		startedAt: 1,
		lastEventAt: 2,
		pendingRelayQuestions: [],
		usage: { turns: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
		finalAnswer: "headline: provisional answer",
	};
	const agentResult: AgentResult = { worker };
	const originalResolveWorkerId = TeamManager.prototype.resolveWorkerId;
	const originalGetWorkerResult = TeamManager.prototype.getWorkerResult;
	try {
		TeamManager.prototype.resolveWorkerId = () => "w1";
		TeamManager.prototype.getWorkerResult = () => agentResult;

		const beforeSettlement = await resultTool.execute("call-1", { workerId: "w1" });
		assert.match(beforeSettlement.content[0].text, /Final result is not ready/);
		assert.match(beforeSettlement.content[0].text, /wait_for_agents/);
		assert.doesNotMatch(beforeSettlement.content[0].text, /provisional answer/);
		assert.deepEqual(beforeSettlement.details, { workerId: "w1", status: "running", ready: false });
		assert.equal("worker" in beforeSettlement.details, false);
		assert.equal("finalAnswer" in beforeSettlement.details, false);

		worker.status = "completed";
		const afterSettlement = await resultTool.execute("call-2", { workerId: "w1" });
		assert.match(afterSettlement.content[0].text, /Result:\nheadline: provisional answer/);
		assert.deepEqual(afterSettlement.details, agentResult);
	} finally {
		TeamManager.prototype.resolveWorkerId = originalResolveWorkerId;
		TeamManager.prototype.getWorkerResult = originalGetWorkerResult;
	}
});

test("agent_result preserves terminal failure result behavior", async () => {
	const tools: RegisteredTool[] = [];
	extension({
		registerTool(tool: RegisteredTool) {
			tools.push(tool);
		},
		registerCommand() {},
		on() {},
		appendEntry() {},
		sendMessage() {},
	} as any);
	const resultTool = tools.find((tool) => tool.name === "agent_result");
	assert.ok(resultTool?.execute);
	const originalGetWorkerResult = TeamManager.prototype.getWorkerResult;
	try {
		for (const status of ["error", "aborted", "exited"] as const) {
			const terminalResult: AgentResult = {
				worker: {
					workerId: "w1",
					profileName: "fixer",
					sessionMode: "worker",
					status,
					startedAt: 1,
					lastEventAt: 2,
					pendingRelayQuestions: [],
					usage: { turns: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
					error: "terminal failure",
				},
			};
			TeamManager.prototype.getWorkerResult = () => terminalResult;
			const output = await resultTool.execute("call", { workerId: "w1" });
			assert.match(output.content[0].text, new RegExp(`Status: ${status}`));
			assert.deepEqual(output.details, terminalResult);
		}
	} finally {
		TeamManager.prototype.getWorkerResult = originalGetWorkerResult;
	}
});

test("persistence growth warning uses inclusive thresholds, deduplicates, and rearms below threshold", () => {
	const warnings: string[] = [];
	const monitor = _testing.createPersistenceGrowthMonitor((message) => warnings.push(message));
	monitor.replace({ recordCount: _testing.PERSISTENCE_RECORD_WARNING_THRESHOLD - 1, payloadBytes: 0 });
	assert.deepEqual(warnings, []);
	monitor.recordAppended(1);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0]!, /append-only/);
	assert.match(warnings[0]!, /new session/);
	assert.match(warnings[0]!, /Reload, prune, and branch navigation do not shrink/);
	assert.match(warnings[0]!, /not the total session file size/);
	monitor.replace({ recordCount: _testing.PERSISTENCE_RECORD_WARNING_THRESHOLD + 50, payloadBytes: 0 });
	monitor.recordAppended(1);
	assert.equal(warnings.length, 1, "reload above threshold remains latched");
	monitor.replace({ recordCount: 0, payloadBytes: _testing.PERSISTENCE_BYTE_WARNING_THRESHOLD - 1 });
	monitor.recordAppended(1);
	assert.equal(warnings.length, 2, "below-threshold branch rearms the byte warning");
	assert.deepEqual(monitor.snapshot(), {
		recordCount: 1,
		payloadBytes: _testing.PERSISTENCE_BYTE_WARNING_THRESHOLD,
	});
});

test("extension counts persistence growth only after synchronous append succeeds", async () => {
	const handlers = new Map<string, (...args: any[]) => Promise<unknown> | unknown>();
	const listeners: Array<(state: ReturnType<typeof createDefaultTeamState>) => void> = [];
	const writes: unknown[] = [];
	const warnings: string[] = [];
	let failNextAppend = true;
	const seedRecord = {
		version: 2,
		kind: "worker_terminal",
		recordId: "seed",
		worker: {
			workerId: "w1", profileName: "fixer", status: "completed",
			startedAt: 1, lastEventAt: 2,
			usage: { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
		},
	};
	const branch = Array.from({ length: _testing.PERSISTENCE_RECORD_WARNING_THRESHOLD - 1 }, () => ({
		type: "custom", customType: DEFAULT_TEAM_CONFIG.persistence.stateCustomType, data: seedRecord,
	}));
	const originalOnStateChange = TeamManager.prototype.onStateChange;
	try {
		TeamManager.prototype.onStateChange = function (listener: (state: any) => void) {
			listeners.push(listener);
			return () => {};
		};
		extension({
			registerTool() {},
			registerCommand() {},
			on(event: string, handler: (...args: any[]) => Promise<unknown> | unknown) { handlers.set(event, handler); },
			appendEntry(_type: string, data: unknown) {
				if (failNextAppend) {
					failNextAppend = false;
					throw new Error("simulated append failure");
				}
				writes.push(data);
			},
			sendMessage() {},
		} as any);
		const ctx = {
			cwd: process.cwd(), hasUI: true,
			ui: {
				notify(message: string, level: string) { if (level === "warning" && message.includes("append-only")) warnings.push(message); },
				setStatus() {}, setWidget() {}, setTitle() {}, addAutocompleteProvider() {},
			},
			sessionManager: { getBranch: () => branch, getEntries: () => branch },
		} as any;
		await handlers.get("session_start")?.({ reason: "startup" }, ctx);
		assert.deepEqual(warnings, [], "9,999 active-branch records are below threshold");

		const state = createDefaultTeamState();
		state.activeWorkers.w1 = {
			workerId: "w1", profileName: "fixer", sessionMode: "worker", status: "completed",
			requestedThinkingLevel: "off", effectiveThinkingLevel: "off",
			startedAt: 1, lastEventAt: 2, pendingRelayQuestions: [],
			usage: { ...seedRecord.worker.usage, inputTokens: 1 },
		};
		const listener = listeners.at(-1);
		assert.ok(listener);
		assert.doesNotThrow(() => listener(state), "live append failure stays outside the state/RPC callback");
		assert.deepEqual(warnings, [], "failed append is not counted toward threshold");
		listener(state);
		assert.equal(writes.length, 1, "failed transition is retried and then committed");
		assert.equal(warnings.length, 1, "successful 10,000th append triggers warning");
		listener(state);
		assert.equal(writes.length, 1, "committed transition is not duplicated");
		assert.equal(warnings.length, 1, "warning remains deduplicated");
	} finally {
		TeamManager.prototype.onStateChange = originalOnStateChange;
	}
});

test("leaf-advance append failure is resolved once and later durable state gets a fresh record", async () => {
	type Handler = (event: unknown, ctx: ExtensionContext) => Promise<unknown> | unknown;
	const handlers = new Map<string, Handler>();
	const listeners: Array<(state: PersistedTeamState) => void> = [];
	const warnings: string[] = [];
	const sessionManager = SessionManager.inMemory(process.cwd());
	sessionManager.appendCustomEntry("anchor", {});
	let appendCalls = 0;
	const originalOnStateChange = TeamManager.prototype.onStateChange;
	try {
		TeamManager.prototype.onStateChange = function (listener: (state: PersistedTeamState) => void) {
			listeners.push(listener);
			return () => {};
		};
		extension({
			registerTool() {},
			registerCommand() {},
			on(event: string, handler: Handler) {
				handlers.set(event, handler);
			},
			appendEntry(type: string, data: unknown) {
				appendCalls += 1;
				sessionManager.appendCustomEntry(type, data);
				if (appendCalls === 1) throw new Error("append reported failure after leaf advance");
			},
			sendMessage() {},
		} as unknown as ExtensionAPI);
		const ctx = {
			cwd: process.cwd(),
			hasUI: true,
			ui: {
				notify(message: string, level: string) {
					if (level === "warning") warnings.push(message);
				},
				setStatus() {},
				setWidget() {},
				setTitle() {},
				addAutocompleteProvider() {},
			},
			sessionManager,
		} as unknown as ExtensionContext;
		await handlers.get("session_start")?.({ reason: "startup" }, ctx);

		const state = createDefaultTeamState();
		state.activeWorkers.w1 = { ...makeWidgetState().activeWorkers.w1!, status: "completed" };
		const listener = listeners.at(-1)!;
		assert.doesNotThrow(() => listener(state));
		const leafAfterAmbiguousAppend = sessionManager.getLeafId();
		assert.ok(leafAfterAmbiguousAppend);
		assert.equal(appendCalls, 1);
		assert.equal(warnings.filter((message) => message.includes("advanced the session leaf")).length, 1);

		listener(state);
		assert.equal(appendCalls, 1, "the exact ambiguous record is committed instead of retried beneath itself");
		state.activeWorkers.w1.usage.inputTokens += 1;
		listener(state);
		assert.equal(appendCalls, 2, "a later durable revision remains eligible for a fresh append");
		const records = sessionManager.getBranch()
			.filter((item) => item.type === "custom" && item.customType === DEFAULT_TEAM_CONFIG.persistence.stateCustomType);
		assert.deepEqual(records.map((item) => {
			const data = item.data;
			return data && typeof data === "object" && "kind" in data ? data.kind : undefined;
		}), ["worker_terminal", "worker_terminal"]);
	} finally {
		TeamManager.prototype.onStateChange = originalOnStateChange;
	}
});

// Use a disposable writer for the rolled-back model: the host manager sees
// neither a new leaf nor an indexed entry, independently of the installed SDK.
for (const model of ["indexed", "rolled back"] as const) {
	for (const fault of ["partial", "complete", "no write", "foreign", "unrelated valid line", "extra line", "changed boundary", "replaced", "short prefix", "wrong payload", "moved branch", "rewritten prefix", "partial metadata"] as const) {
		test(`failed persisted append (${model}): ${fault}`, async (t) => {
			const dir = mkdtempSync(join(tmpdir(), "pi-team-boundary-"));
			const manager = SessionManager.create(process.cwd(), dir);
			const anchor = manager.appendMessage(assistantMessage("anchor"));
			const path = manager.getSessionFile()!;
			const original = readFileSync(path);
			const writer = model === "indexed" ? manager : SessionManager.open(path, dir);
			let expected = original;
			const persist = writer._persist.bind(writer);
			writer._persist = (entry) => {
				writer._persist = persist;
				const line = JSON.stringify(entry) + "\n";
				const prefix = line.slice(0, line.indexOf(',"id":') - 3);
				switch (fault) {
					case "no write": return;
					case "partial": appendFileSync(path, prefix); return;
					case "partial metadata": appendFileSync(path, line.slice(0, -6)); return;
					case "moved branch": appendFileSync(path, prefix); manager.resetLeaf(); break;
					case "rewritten prefix": writeFileSync(path, original.toString().replace("anchor", "edited") + prefix); break;
					case "complete": appendFileSync(path, line); break;
					case "foreign": appendFileSync(path, '{"partial":'); break;
					case "unrelated valid line": SessionManager.open(path, dir).appendCustomEntry("other", {}); break;
					case "extra line": appendFileSync(path, '{}\n' + line); break;
					case "changed boundary": writeFileSync(path, original.toString().replace("anchor", "edited")); break;
					case "replaced": renameSync(path, path + ".old"); writeFileSync(path, original); appendFileSync(path, prefix); break;
					case "short prefix": appendFileSync(path, line.slice(0, 20)); break;
					case "wrong payload": appendFileSync(path, line.replace('"completed"', '"different"')); break;
				}
				expected = readFileSync(path);
			};
			let observe!: (state: PersistedTeamState) => void;
			t.mock.method(TeamManager.prototype, "onStateChange", (listener: typeof observe) => {
				observe = listener;
				return () => {};
			});
			let attempts = 0;
			let start!: (event: unknown, ctx: ExtensionContext) => Promise<void>;
			const warnings: string[] = [];
			extension({
				registerCommand() {}, registerTool() {}, sendMessage() {},
				on(event: string, handler: typeof start) { if (event === "session_start") start = handler; },
				appendEntry(type: string, data: unknown) {
					attempts++;
					if (attempts === 1) {
						writer.appendCustomEntry(type, data);
						throw new Error("injected failure");
					}
					manager.appendCustomEntry(type, data);
				},
			} as unknown as ExtensionAPI);
			const ctx = {
				cwd: process.cwd(), sessionManager: manager, hasUI: true,
				ui: { notify(message: string) { warnings.push(message); }, setStatus() {}, setWidget() {}, setTitle() {}, addAutocompleteProvider() {} },
			} as unknown as ExtensionContext;
			await start({ reason: "startup" }, ctx);
			const state = makeWidgetState();
			state.activeWorkers.w1!.status = "completed";
			observe(state);
			assert.deepEqual(readFileSync(path), expected);
			if (fault === "partial" || fault === "no write") assert.equal(manager.getLeafId(), anchor);
			const retry = fault === "no write" && model === "rolled back";
			const accepted = fault === "complete" && model === "indexed";
			assert.equal(warnings.some((m) => m.includes("compact persistence is disabled")), !retry && !accepted);
			observe(state);
			assert.equal(attempts, retry ? 2 : 1);
			if (!retry) assert.deepEqual(readFileSync(path), expected);
			if (fault === "moved branch") assert.equal(manager.getLeafId(), null);
			if (fault === "extra line" && model === "indexed") {
				assert.equal(manager.getLeafId(), SessionManager.open(path, dir).getLeafId(), "a durable child is not rolled back");
			}
			if (fault === "unrelated valid line") {
				const message = manager.appendMessage(assistantMessage("ordinary host message"));
				assert.deepEqual(readFileSync(path).subarray(0, expected.length), expected);
				const reopened = SessionManager.open(path, dir);
				assert.equal(reopened.getEntry(message)?.parentId, anchor);
				assert.deepEqual(reopened.getBranch().map((item) => item.id), [anchor, message]);
			}
			if (fault === "short prefix") {
				const restore = t.mock.method(TeamManager.prototype, "restore");
				await start({ reason: "reload" }, ctx);
				assert.equal(restore.mock.calls.at(-1)!.arguments[0].activeWorkers.w1, undefined);
				assert.equal(manager.getLeafId(), anchor);
				observe(state);
				assert.equal(attempts, 1);
				assert.deepEqual(readFileSync(path), expected);
			}
			if (fault === "complete" || retry) {
				assert.equal(SessionManager.open(path, dir).getBranch().filter((e) => e.type === "custom").length, 1);
			}
		});
	}
}

for (const model of ["native", "indexed", "rolled back"] as const) {
	test(`partial append (${model}) stays blocked through reload and navigation until reopen`, () => checkPartialReopen(model));
}

async function checkPartialReopen(model: "native" | "indexed" | "rolled back") {
	type Handler = (event: unknown, ctx: ExtensionContext) => Promise<unknown> | unknown;
	const listeners: Array<(state: PersistedTeamState) => void> = [];
	const warnings: string[] = [];
	const sessionDir = mkdtempSync(join(tmpdir(), "pi-agent-team-persisted-append-"));
	const sessionManager = SessionManager.create(process.cwd(), sessionDir);
	const rootId = sessionManager.appendMessage(assistantMessage("root"));
	const destinationId = sessionManager.appendMessage(assistantMessage("other branch"));
	sessionManager.branch(rootId);
	const anchorId = sessionManager.appendMessage(assistantMessage("durable anchor"));
	const sessionFile = sessionManager.getSessionFile();
	assert.ok(sessionFile);
	const original = readFileSync(sessionFile);
	const writer = model === "rolled back" ? SessionManager.open(sessionFile, sessionDir) : sessionManager;
	const originalPersist = writer._persist.bind(writer);
	writer._persist = (entry) => {
		writer._persist = originalPersist;
		appendFileSync(sessionFile, JSON.stringify(entry).slice(0, -4));
		if (model === "native") throw new Error("partial disk write");
	};
	let attempts = 0;
	const makeContext = (manager: SessionManager) => ({
		cwd: process.cwd(),
		hasUI: true,
		ui: {
			notify(message: string, level: string) {
				if (level === "warning") warnings.push(message);
			},
			setStatus() {},
			setWidget() {},
			setTitle() {},
			addAutocompleteProvider() {},
		},
		sessionManager: manager,
	}) as unknown as ExtensionContext;
	const originalOnStateChange = TeamManager.prototype.onStateChange;
	try {
		TeamManager.prototype.onStateChange = function (listener: (state: PersistedTeamState) => void) {
			listeners.push(listener);
			return () => {};
		};
		const firstHandlers = new Map<string, Handler>();
		extension({
			registerTool() {}, registerCommand() {}, sendMessage() {},
			on(event: string, handler: Handler) { firstHandlers.set(event, handler); },
			appendEntry(type: string, data: unknown) {
				attempts++;
				writer.appendCustomEntry(type, data);
				throw new Error("partial disk write");
			},
		} as unknown as ExtensionAPI);
		const ctx = makeContext(sessionManager);
		await firstHandlers.get("session_start")?.({ reason: "startup" }, ctx);

		const state = createDefaultTeamState();
		state.activeWorkers.w1 = { ...makeWidgetState().activeWorkers.w1!, status: "completed" };
		const firstListener = listeners.at(-1)!;
		assert.doesNotThrow(() => firstListener(state));
		assert.equal(sessionManager.getLeafId(), anchorId, "non-durable phantom leaf is rolled back to the safe parent");
		assert.deepEqual(readFileSync(sessionFile), original, "only the attempted partial line is removed");
		const integrityWarning = warnings.find((message) => message.includes("compact persistence is disabled"));
		assert.ok(integrityWarning);
		assert.match(integrityWarning, /Restart Pi, reopen the session, or start a new session/);
		assert.match(integrityWarning, /plain \/reload is not sufficient/);
		assert.equal(sessionManager.getBranch().at(-1)?.id, anchorId);
		const controller = new AbortController();
		await firstHandlers.get("session_before_tree")?.({ preparation: { oldLeafId: anchorId }, signal: controller.signal }, ctx);
		controller.abort();
		await firstHandlers.get("agent_start")?.({}, ctx);
		firstListener(state);
		assert.equal(attempts, 1, "cancelling navigation cannot release the integrity block");
		assert.equal(sessionManager.getLeafId(), anchorId);
		assert.deepEqual(readFileSync(sessionFile), original);

		const reloadHandlers = new Map<string, Handler>();
		let sameManagerReloadAppendCalls = 0;
		extension({
			registerTool() {}, registerCommand() {}, sendMessage() {},
			on(event: string, handler: Handler) { reloadHandlers.set(event, handler); },
			appendEntry() { sameManagerReloadAppendCalls += 1; },
		} as unknown as ExtensionAPI);
		await reloadHandlers.get("session_start")?.({ reason: "reload" }, ctx);
		listeners.at(-1)!(state);
		assert.equal(sameManagerReloadAppendCalls, 0, "a second extension factory cannot bypass the same SessionManager integrity block");
		assert.equal(
			warnings.filter((message) => message.includes("plain /reload is not sufficient")).length,
			2,
			"the rebuilt factory repeats actionable recovery guidance instead of implying another /reload is safe",
		);
		await reloadHandlers.get("session_before_tree")?.({ preparation: { oldLeafId: anchorId } }, ctx);
		sessionManager.branch(destinationId);
		listeners.at(-1)!(state);
		await reloadHandlers.get("session_tree")?.({ oldLeafId: anchorId, newLeafId: destinationId }, ctx);
		listeners.at(-1)!(state);
		assert.equal(sameManagerReloadAppendCalls, 0, "neither dispatch nor confirmed movement unblocks writes");
		assert.equal(sessionManager.getLeafId(), destinationId);
		assert.deepEqual(readFileSync(sessionFile), original);

		const reopened = SessionManager.open(sessionFile, sessionDir);
		assert.equal(reopened.getLeafId(), anchorId, "disk retained its last durable parent");
		const restored = restorePersistedTeamState(reopened.getBranch(), DEFAULT_TEAM_CONFIG.persistence.stateCustomType);
		assert.equal(restored.activeWorkers.w1, undefined, "a reopened manager agrees with disk and contains no phantom state");
		assert.equal(
			reopened.getEntries().filter((item) =>
				item.type === "custom" && item.customType === DEFAULT_TEAM_CONFIG.persistence.stateCustomType).length,
			0,
		);

		const reopenedHandlers = new Map<string, Handler>();
		let reopenedAppendCalls = 0;
		extension({
			registerTool() {}, registerCommand() {}, sendMessage() {},
			on(event: string, handler: Handler) { reopenedHandlers.set(event, handler); },
			appendEntry(type: string, data: unknown) {
				reopenedAppendCalls += 1;
				reopened.appendCustomEntry(type, data);
			},
		} as unknown as ExtensionAPI);
		await reopenedHandlers.get("session_start")?.({ reason: "resume" }, makeContext(reopened));
		listeners.at(-1)!(state);
		listeners.at(-1)!(state);
		assert.equal(reopenedAppendCalls, 1, "only a genuinely reopened manager can retry, exactly once");
		const disk = readFileSync(sessionFile);
		assert.deepEqual(disk.subarray(0, original.length), original);
		const line = disk.subarray(original.length).toString();
		assert.equal(line.split("\n").length, 2);
		assert.equal(JSON.parse(line).parentId, anchorId);
		const verified = SessionManager.open(sessionFile, sessionDir);
		const restore = () => restorePersistedTeamState(verified.getBranch(), DEFAULT_TEAM_CONFIG.persistence.stateCustomType);
		assert.equal(restore().activeWorkers.w1?.status, "completed");
		verified.branch(destinationId);
		assert.equal(restore().activeWorkers.w1, undefined, "the sibling branch never receives the retry");
	} finally {
		TeamManager.prototype.onStateChange = originalOnStateChange;
	}
}

test("failed phantom-leaf rollback remains blocked across before_tree and session_tree", async () => {
	type Handler = (event: unknown, ctx: ExtensionContext) => Promise<unknown> | unknown;
	const handlers = new Map<string, Handler>();
	const listeners: Array<(state: PersistedTeamState) => void> = [];
	const warnings: string[] = [];
	const sessionDir = mkdtempSync(join(tmpdir(), "pi-agent-team-blocked-repair-"));
	const sessionManager = SessionManager.create(process.cwd(), sessionDir);
	const anchorId = sessionManager.appendMessage(assistantMessage("durable anchor"));
	const sessionFile = sessionManager.getSessionFile();
	assert.ok(sessionFile);
	const originalFileSize = statSync(sessionFile).size;
	const originalPersist = sessionManager._persist.bind(sessionManager);
	sessionManager._persist = (entry) => {
		appendFileSync(sessionFile, JSON.stringify(entry).slice(0, -4));
		throw new Error("partial disk write failed after SessionManager mutation");
	};
	const originalBranch = sessionManager.branch.bind(sessionManager);
	sessionManager.branch = () => {
		throw new Error("leaf rollback failed");
	};
	const originalOnStateChange = TeamManager.prototype.onStateChange;
	let appendCalls = 0;
	try {
		TeamManager.prototype.onStateChange = function (listener: (state: PersistedTeamState) => void) {
			listeners.push(listener);
			return () => {};
		};
		extension({
			registerTool() {},
			registerCommand() {},
			on(event: string, handler: Handler) {
				handlers.set(event, handler);
			},
			appendEntry(type: string, data: unknown) {
				appendCalls += 1;
				sessionManager.appendCustomEntry(type, data);
			},
			sendMessage() {},
		} as unknown as ExtensionAPI);
		const ctx = {
			cwd: process.cwd(),
			hasUI: true,
			ui: {
				notify(message: string, level: string) {
					if (level === "warning") warnings.push(message);
				},
				setStatus() {},
				setWidget() {},
				setTitle() {},
				addAutocompleteProvider() {},
			},
			sessionManager,
		} as unknown as ExtensionContext;
		await handlers.get("session_start")?.({ reason: "startup" }, ctx);

		const state = createDefaultTeamState();
		state.activeWorkers.w1 = { ...makeWidgetState().activeWorkers.w1!, status: "completed" };
		listeners.at(-1)!(state);
		assert.equal(appendCalls, 1);
		assert.equal(statSync(sessionFile).size, originalFileSize, "file repair can succeed even when leaf rollback fails");
		assert.equal(warnings.filter((message) => message.includes("boundary could not be captured or restored")).length, 1);

		const phantomLeafId = sessionManager.getLeafId();
		assert.ok(phantomLeafId);
		await handlers.get("session_before_tree")?.({
			preparation: { oldLeafId: phantomLeafId },
			signal: undefined,
		}, ctx);
		await handlers.get("session_tree")?.({ oldLeafId: phantomLeafId, newLeafId: anchorId }, ctx);
		state.activeWorkers.w1.usage.inputTokens += 1;
		listeners.at(-1)!(state);
		assert.equal(appendCalls, 1, "tree hooks do not clear an integrity block for the same session file");
	} finally {
		sessionManager._persist = originalPersist;
		sessionManager.branch = originalBranch;
		TeamManager.prototype.onStateChange = originalOnStateChange;
	}
});

test("non-ENOENT session-file open failure blocks before append without unlinking data", async () => {
	type Handler = (event: unknown, ctx: ExtensionContext) => Promise<unknown> | unknown;
	const handlers = new Map<string, Handler>();
	const listeners: Array<(state: PersistedTeamState) => void> = [];
	const warnings: string[] = [];
	const sessionDir = mkdtempSync(join(tmpdir(), "pi-agent-team-stat-failure-"));
	const sessionManager = SessionManager.create(process.cwd(), sessionDir);
	sessionManager.appendMessage(assistantMessage("durable anchor"));
	const sessionFile = sessionManager.getSessionFile();
	assert.ok(sessionFile);
	const originalContents = readFileSync(sessionFile);
	const originalOnStateChange = TeamManager.prototype.onStateChange;
	let appendCalls = 0;
	try {
		TeamManager.prototype.onStateChange = function (listener: (state: PersistedTeamState) => void) {
			listeners.push(listener);
			return () => {};
		};
		extension({
			registerTool() {},
			registerCommand() {},
			on(event: string, handler: Handler) {
				handlers.set(event, handler);
			},
			appendEntry() {
				appendCalls += 1;
			},
			sendMessage() {},
		} as unknown as ExtensionAPI);
		const ctx = {
			cwd: process.cwd(),
			hasUI: true,
			ui: {
				notify(message: string, level: string) {
					if (level === "warning") warnings.push(message);
				},
				setStatus() {},
				setWidget() {},
				setTitle() {},
				addAutocompleteProvider() {},
			},
			sessionManager,
		} as unknown as ExtensionContext;
		await handlers.get("session_start")?.({ reason: "startup" }, ctx);

		const state = createDefaultTeamState();
		state.activeWorkers.w1 = { ...makeWidgetState().activeWorkers.w1!, status: "completed" };
		// Windows honors the file read-only bit, not POSIX directory search permissions.
		chmodSync(sessionFile, 0o400);
		try {
			listeners.at(-1)!(state);
		} finally {
			chmodSync(sessionFile, 0o600);
		}
		assert.equal(appendCalls, 0, "an unusable persisted boundary blocks before pi.appendEntry");
		assert.deepEqual(readFileSync(sessionFile), originalContents, "a non-ENOENT open failure never unlinks or truncates data");
		assert.equal(warnings.filter((message) => message.includes("boundary could not be captured or restored")).length, 1);

		state.activeWorkers.w1.usage.inputTokens += 1;
		listeners.at(-1)!(state);
		assert.equal(appendCalls, 0, "restoring permissions alone does not clear the same-file integrity block");
		assert.deepEqual(readFileSync(sessionFile), originalContents);
	} finally {
		chmodSync(sessionFile, 0o600);
		TeamManager.prototype.onStateChange = originalOnStateChange;
	}
});

test("middle append failure retries only the uncommitted suffix in order", () => {
	const listeners: Array<(state: ReturnType<typeof createDefaultTeamState>) => void> = [];
	const attempted: string[] = [];
	const written: string[] = [];
	let calls = 0;
	const originalOnStateChange = TeamManager.prototype.onStateChange;
	try {
		TeamManager.prototype.onStateChange = function (listener: (state: any) => void) {
			listeners.push(listener);
			return () => {};
		};
		extension({
			registerTool() {}, registerCommand() {}, on() {}, sendMessage() {},
			appendEntry(_type: string, data: any) {
				calls += 1;
				attempted.push(data.recordId);
				if (calls === 2) throw new Error("middle failure");
				written.push(data.recordId);
			},
		} as any);
		const state = createDefaultTeamState();
		for (const workerId of ["w1", "w2", "w3"]) {
			state.activeWorkers[workerId] = { ...makeWidgetState().activeWorkers.w1!, workerId, status: "completed" };
		}
		const listener = listeners.at(-1)!;
		assert.doesNotThrow(() => listener(state));
		listener(state);
		assert.equal(written.length, 3);
		assert.deepEqual(attempted, [written[0], written[1], written[1], written[2]], "committed prefix is not retried");
	} finally {
		TeamManager.prototype.onStateChange = originalOnStateChange;
	}
});

test("teardown flush retries a final pending transition without another state event", async () => {
	const handlers = new Map<string, (...args: any[]) => Promise<unknown> | unknown>();
	const listeners: Array<(state: ReturnType<typeof createDefaultTeamState>) => void> = [];
	const writes: unknown[] = [];
	let calls = 0;
	const originalOnStateChange = TeamManager.prototype.onStateChange;
	const originalSnapshot = TeamManager.prototype.snapshot;
	try {
		TeamManager.prototype.onStateChange = function (listener: (state: any) => void) {
			listeners.push(listener);
			return () => {};
		};
		const state = createDefaultTeamState();
		state.activeWorkers.w1 = { ...makeWidgetState().activeWorkers.w1!, status: "completed" };
		TeamManager.prototype.snapshot = function () { return structuredClone(state); };
		extension({
			registerTool() {}, registerCommand() {}, sendMessage() {},
			on(event: string, handler: (...args: any[]) => Promise<unknown> | unknown) { handlers.set(event, handler); },
			appendEntry(_type: string, data: unknown) {
				calls += 1;
				if (calls === 1) throw new Error("initial failure");
				writes.push(data);
			},
		} as any);
		assert.doesNotThrow(() => listeners.at(-1)!(state));
		await handlers.get("session_shutdown")?.({}, { hasUI: false } as any);
		assert.equal(calls, 2);
		assert.equal(writes.length, 1, "teardown performs one successful final retry");
	} finally {
		TeamManager.prototype.snapshot = originalSnapshot;
		TeamManager.prototype.onStateChange = originalOnStateChange;
	}
});

test("same-session reload journals the final disposal charge before replay", async () => {
	const sessionManager = SessionManager.inMemory(process.cwd());
	const handlers = new Map<string, (...args: any[]) => unknown>();
	const originalDispose = TeamManager.prototype.dispose;
	const ctx = { cwd: process.cwd(), hasUI: false, sessionManager };
	extension({
		registerTool() {}, registerCommand() {}, sendMessage() {},
		on(event: string, handler: (...args: any[]) => unknown) { handlers.set(event, handler); },
		appendEntry(type: string, data: unknown) { sessionManager.appendCustomEntry(type, data); },
	} as any);
	try {
		TeamManager.prototype.dispose = async function () {
			const state = makeWidgetState();
			state.activeWorkers.w1!.status = "exited";
			state.activeWorkers.w1!.usage.costUsd = 0.091234567;
			this.restore(state);
			await originalDispose.call(this);
		};
		await handlers.get("session_start")?.({ reason: "reload" }, ctx);
		const replay = restorePersistedTeamState(sessionManager.getBranch(), DEFAULT_TEAM_CONFIG.persistence.stateCustomType);
		assert.equal(replay.activeWorkers.w1?.usage.costUsd, 0.091234567);
	} finally {
		TeamManager.prototype.dispose = originalDispose;
		await handlers.get("session_shutdown")?.({}, ctx);
	}
});

test("shutdown keeps persistence attached through disposal-generated exited state", async () => {
	const handlers = new Map<string, (...args: any[]) => Promise<unknown> | unknown>();
	const listeners: Array<(state: ReturnType<typeof createDefaultTeamState>) => void> = [];
	const writes: unknown[] = [];
	const originalOnStateChange = TeamManager.prototype.onStateChange;
	const originalDispose = TeamManager.prototype.dispose;
	const originalSnapshot = TeamManager.prototype.snapshot;
	const running = makeWidgetState();
	let currentState = running;
	try {
		TeamManager.prototype.onStateChange = function (listener: (state: any) => void) { listeners.push(listener); return () => {}; };
		TeamManager.prototype.snapshot = function () { return structuredClone(currentState); };
		TeamManager.prototype.dispose = async function () {
			currentState = structuredClone(currentState);
			currentState.activeWorkers.w1!.status = "exited";
			currentState.activeWorkers.w1!.usage.costUsd = 0.01987654321;
			currentState.activeWorkers.w1!.lastEventAt += 1;
			listeners.at(-1)!(currentState);
		};
		extension({
			registerTool() {}, registerCommand() {}, sendMessage() {},
			on(event: string, handler: (...args: any[]) => Promise<unknown> | unknown) { handlers.set(event, handler); },
			appendEntry(_type: string, data: unknown) { writes.push(data); },
		} as any);
		listeners.at(-1)!(running);
		await handlers.get("session_shutdown")?.({}, { hasUI: false } as any);
		assert.equal(writes.length, 1);
		const restored = restorePersistedTeamState(
			writes.map((data) => ({ type: "custom", customType: DEFAULT_TEAM_CONFIG.persistence.stateCustomType, data })),
			DEFAULT_TEAM_CONFIG.persistence.stateCustomType,
		);
		assert.equal(restored.activeWorkers.w1?.status, "exited");
		assert.equal(restored.activeWorkers.w1?.usage.costUsd, 0.01987654321);
	} finally {
		TeamManager.prototype.snapshot = originalSnapshot;
		TeamManager.prototype.dispose = originalDispose;
		TeamManager.prototype.onStateChange = originalOnStateChange;
	}
});

test("persistent teardown append failure is bounded and warns once", async () => {
	const handlers = new Map<string, (...args: any[]) => Promise<unknown> | unknown>();
	const listeners: Array<(state: ReturnType<typeof createDefaultTeamState>) => void> = [];
	const errors: string[] = [];
	let calls = 0;
	const originalOnStateChange = TeamManager.prototype.onStateChange;
	const originalConsoleError = console.error;
	try {
		console.error = (message?: unknown) => { errors.push(String(message)); };
		TeamManager.prototype.onStateChange = function (listener: (state: any) => void) {
			listeners.push(listener);
			return () => {};
		};
		extension({
			registerTool() {}, registerCommand() {}, sendMessage() {},
			on(event: string, handler: (...args: any[]) => Promise<unknown> | unknown) { handlers.set(event, handler); },
			appendEntry() { calls += 1; throw new Error("persistent failure"); },
		} as any);
		const state = createDefaultTeamState();
		state.activeWorkers.w1 = { ...makeWidgetState().activeWorkers.w1!, status: "completed" };
		assert.doesNotThrow(() => listeners.at(-1)!(state));
		await handlers.get("session_shutdown")?.({}, { hasUI: false } as any);
		assert.equal(calls, 2, "flush makes one bounded retry");
		assert.equal(errors.filter((message) => message.includes("final retry")).length, 1);
	} finally {
		console.error = originalConsoleError;
		TeamManager.prototype.onStateChange = originalOnStateChange;
	}
});

test("ephemeral sessions suppress physical persistence growth warnings", async () => {
	const handlers = new Map<string, (...args: any[]) => Promise<unknown> | unknown>();
	const warnings: string[] = [];
	const seedRecord = {
		version: 2, kind: "worker_pruned", recordId: "seed", workerId: "w1",
		usage: { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
	};
	const branch = Array.from({ length: _testing.PERSISTENCE_RECORD_WARNING_THRESHOLD }, () => ({
		type: "custom", customType: DEFAULT_TEAM_CONFIG.persistence.stateCustomType, data: seedRecord,
	}));
	extension({
		registerTool() {}, registerCommand() {}, appendEntry() {}, sendMessage() {},
		on(event: string, handler: (...args: any[]) => Promise<unknown> | unknown) { handlers.set(event, handler); },
	} as any);
	const ctx = {
		cwd: process.cwd(), hasUI: true,
		ui: {
			notify(message: string, level: string) { if (level === "warning" && message.includes("append-only")) warnings.push(message); },
			setStatus() {}, setWidget() {}, setTitle() {}, addAutocompleteProvider() {},
		},
		sessionManager: { isPersisted: () => false, getBranch: () => branch, getEntries: () => branch },
	} as any;
	await handlers.get("session_start")?.({ reason: "startup" }, ctx);
	assert.deepEqual(warnings, []);
	await handlers.get("session_shutdown")?.({}, ctx);
});

test("tree navigation retries pending persistence once on the old leaf, never the new leaf", async () => {
	const handlers = new Map<string, (...args: any[]) => Promise<unknown> | unknown>();
	const listeners: Array<(state: ReturnType<typeof createDefaultTeamState>) => void> = [];
	const appendedLeaves: string[] = [];
	let leaf = "old";
	let calls = 0;
	const originalOnStateChange = TeamManager.prototype.onStateChange;
	try {
		TeamManager.prototype.onStateChange = function (listener: (state: any) => void) {
			listeners.push(listener);
			return () => {};
		};
		extension({
			registerTool() {}, registerCommand() {}, sendMessage() {},
			on(event: string, handler: (...args: any[]) => Promise<unknown> | unknown) { handlers.set(event, handler); },
			appendEntry() {
				calls += 1;
				if (calls === 1) throw new Error("old leaf initial failure");
				appendedLeaves.push(leaf);
			},
		} as any);
		const ctx = {
			cwd: process.cwd(), hasUI: false,
			sessionManager: { getLeafId: () => leaf, getBranch: () => [], getEntries: () => [] },
		} as any;
		const state = createDefaultTeamState();
		state.activeWorkers.w1 = { ...makeWidgetState().activeWorkers.w1!, status: "completed" };
		assert.doesNotThrow(() => listeners.at(-1)!(state));
		await handlers.get("session_before_tree")?.({ preparation: { oldLeafId: "old" }, signal: undefined }, ctx);
		assert.deepEqual(appendedLeaves, ["old"], "bounded pre-tree retry still targets the old leaf");
		leaf = "new";
		await handlers.get("session_tree")?.({ oldLeafId: "old", newLeafId: "new" }, ctx);
		assert.deepEqual(appendedLeaves, ["old"], "post-tree replacement does not repeat the old transition");
		await handlers.get("session_shutdown")?.({}, ctx);
	} finally {
		TeamManager.prototype.onStateChange = originalOnStateChange;
	}
});

test("tree guard accepts multiple append-created successor leaves on the same branch", async () => {
	const handlers = new Map<string, (...args: any[]) => Promise<unknown> | unknown>();
	const listeners: Array<(state: ReturnType<typeof createDefaultTeamState>) => void> = [];
	let leaf = "old";
	const branch: Array<{ id: string }> = [{ id: "old" }];
	const writes: unknown[] = [];
	const originalOnStateChange = TeamManager.prototype.onStateChange;
	try {
		TeamManager.prototype.onStateChange = function (listener: (state: any) => void) { listeners.push(listener); return () => {}; };
		extension({
			registerTool() {}, registerCommand() {}, sendMessage() {},
			on(event: string, handler: (...args: any[]) => Promise<unknown> | unknown) { handlers.set(event, handler); },
			appendEntry(_type: string, data: unknown) {
				writes.push(data);
				leaf = `custom-${writes.length}`;
				branch.push({ id: leaf });
			},
		} as any);
		const ctx = {
			cwd: process.cwd(), hasUI: false,
			sessionManager: { getLeafId: () => leaf, getBranch: () => branch, getEntries: () => branch },
		} as any;
		await handlers.get("session_before_tree")?.({ preparation: { oldLeafId: "old" }, signal: undefined }, ctx);
		const state = createDefaultTeamState();
		for (const workerId of ["w1", "w2"]) {
			state.activeWorkers[workerId] = { ...makeWidgetState().activeWorkers.w1!, workerId, status: "completed" };
		}
		listeners.at(-1)!(state);
		assert.equal(writes.length, 2);
		assert.equal(leaf, "custom-2");
	} finally {
		TeamManager.prototype.onStateChange = originalOnStateChange;
	}
});

test("persistent pre-tree failure is warned and isolated from the new leaf", async () => {
	const handlers = new Map<string, (...args: any[]) => Promise<unknown> | unknown>();
	const listeners: Array<(state: ReturnType<typeof createDefaultTeamState>) => void> = [];
	const attempts: string[] = [];
	const warnings: string[] = [];
	let leaf = "old";
	const originalOnStateChange = TeamManager.prototype.onStateChange;
	try {
		TeamManager.prototype.onStateChange = function (listener: (state: any) => void) {
			listeners.push(listener);
			return () => {};
		};
		extension({
			registerTool() {}, registerCommand() {}, sendMessage() {},
			on(event: string, handler: (...args: any[]) => Promise<unknown> | unknown) { handlers.set(event, handler); },
			appendEntry() { attempts.push(leaf); throw new Error("persistent old failure"); },
		} as any);
		const ctx = {
			cwd: process.cwd(), hasUI: true,
			ui: {
				notify(message: string, level: string) { if (level === "warning") warnings.push(message); },
				setStatus() {}, setWidget() {}, setTitle() {}, addAutocompleteProvider() {},
			},
			sessionManager: { getLeafId: () => leaf, getBranch: () => [], getEntries: () => [] },
		} as any;
		const state = createDefaultTeamState();
		state.activeWorkers.w1 = { ...makeWidgetState().activeWorkers.w1!, status: "completed" };
		assert.doesNotThrow(() => listeners.at(-1)!(state));
		await handlers.get("session_before_tree")?.({ preparation: { oldLeafId: "old" }, signal: undefined }, ctx);
		assert.deepEqual(attempts, ["old", "old"], "pre-tree processing makes one bounded retry");
		assert.equal(warnings.filter((message) => message.includes("old-branch records were isolated")).length, 0, "provisional failure is not warned or dropped");
		assert.doesNotThrow(() => listeners.at(-1)!(state), "intervening old-leaf state event may retry");
		assert.deepEqual(attempts, ["old", "old", "old"]);
		leaf = "new";
		assert.doesNotThrow(() => listeners.at(-1)!(state), "append-boundary guard failure stays outside the callback");
		await handlers.get("session_tree")?.({ oldLeafId: "old", newLeafId: "new" }, ctx);
		assert.deepEqual(attempts, ["old", "old", "old"], "unresolved old record is never attempted at the new leaf");
		assert.equal(warnings.filter((message) => message.includes("old-branch records were isolated")).length, 1, "confirmed navigation warns once");
		await handlers.get("session_shutdown")?.({}, ctx);
	} finally {
		TeamManager.prototype.onStateChange = originalOnStateChange;
	}
});

test("cancelled tree navigation retains pending data for shutdown retry on the origin leaf", async () => {
	const handlers = new Map<string, (...args: any[]) => Promise<unknown> | unknown>();
	const listeners: Array<(state: ReturnType<typeof createDefaultTeamState>) => void> = [];
	const writes: string[] = [];
	let calls = 0;
	const originalOnStateChange = TeamManager.prototype.onStateChange;
	const originalSnapshot = TeamManager.prototype.snapshot;
	try {
		TeamManager.prototype.onStateChange = function (listener: (state: any) => void) { listeners.push(listener); return () => {}; };
		const state = createDefaultTeamState();
		state.activeWorkers.w1 = { ...makeWidgetState().activeWorkers.w1!, status: "completed" };
		TeamManager.prototype.snapshot = function () { return structuredClone(state); };
		extension({
			registerTool() {}, registerCommand() {}, sendMessage() {},
			on(event: string, handler: (...args: any[]) => Promise<unknown> | unknown) { handlers.set(event, handler); },
			appendEntry() {
				calls += 1;
				if (calls <= 2) throw new Error("provisional failure");
				writes.push("old");
			},
		} as any);
		const ctx = {
			cwd: process.cwd(), hasUI: false,
			sessionManager: { getLeafId: () => "old", getBranch: () => [], getEntries: () => [] },
		} as any;
		assert.doesNotThrow(() => listeners.at(-1)!(state));
		await handlers.get("session_before_tree")?.({ preparation: { oldLeafId: "old" }, signal: undefined }, ctx);
		// A later handler cancels: Pi emits no session_tree.
		await handlers.get("session_shutdown")?.({}, ctx);
		assert.equal(calls, 3);
		assert.deepEqual(writes, ["old"]);
	} finally {
		TeamManager.prototype.snapshot = originalSnapshot;
		TeamManager.prototype.onStateChange = originalOnStateChange;
	}
});

test("aborted tree flow keeps provisional data eligible for a later old-leaf state retry", async () => {
	const handlers = new Map<string, (...args: any[]) => Promise<unknown> | unknown>();
	const listeners: Array<(state: ReturnType<typeof createDefaultTeamState>) => void> = [];
	let calls = 0;
	const writes: string[] = [];
	const originalOnStateChange = TeamManager.prototype.onStateChange;
	try {
		TeamManager.prototype.onStateChange = function (listener: (state: any) => void) { listeners.push(listener); return () => {}; };
		extension({
			registerTool() {}, registerCommand() {}, sendMessage() {},
			on(event: string, handler: (...args: any[]) => Promise<unknown> | unknown) { handlers.set(event, handler); },
			appendEntry() {
				calls += 1;
				if (calls <= 2) throw new Error("summary aborted");
				writes.push("old");
			},
		} as any);
		const ctx = {
			cwd: process.cwd(), hasUI: false,
			sessionManager: { getLeafId: () => "old", getBranch: () => [], getEntries: () => [] },
		} as any;
		const state = createDefaultTeamState();
		state.activeWorkers.w1 = { ...makeWidgetState().activeWorkers.w1!, status: "completed" };
		assert.doesNotThrow(() => listeners.at(-1)!(state));
		await handlers.get("session_before_tree")?.({ preparation: { oldLeafId: "old" }, signal: undefined }, ctx);
		// Summary abort emits no session_tree; an ordinary state event remains safe.
		listeners.at(-1)!(state);
		assert.equal(calls, 3);
		assert.deepEqual(writes, ["old"]);
		await handlers.get("session_shutdown")?.({}, ctx);
	} finally {
		TeamManager.prototype.onStateChange = originalOnStateChange;
	}
});

test("cancelled or aborted root-origin navigation permits later same-branch terminal and prune appends", async () => {
	for (const outcome of ["cancelled", "aborted"] as const) {
		const handlers = new Map<string, (...args: any[]) => Promise<unknown> | unknown>();
		const listeners: Array<(state: ReturnType<typeof createDefaultTeamState>) => void> = [];
		const writes: any[] = [];
		const sessionManager = SessionManager.inMemory(process.cwd());
		const originalOnStateChange = TeamManager.prototype.onStateChange;
		try {
			TeamManager.prototype.onStateChange = function (listener: (state: any) => void) { listeners.push(listener); return () => {}; };
			extension({
				registerTool() {}, registerCommand() {}, sendMessage() {},
				on(event: string, handler: (...args: any[]) => Promise<unknown> | unknown) { handlers.set(event, handler); },
				appendEntry(type: string, data: unknown) {
					sessionManager.appendCustomEntry(type, data);
					writes.push(data);
				},
			} as any);
			const ctx = { cwd: process.cwd(), hasUI: false, sessionManager } as any;
			assert.equal(sessionManager.getLeafId(), null);
			const navigationAbort = new AbortController();
			await handlers.get("session_before_tree")?.({
				preparation: { oldLeafId: null },
				signal: navigationAbort.signal,
			}, ctx);
			navigationAbort.abort();
			// Pi emits no session_tree for either outcome. An unrelated extension entry
			// faithfully advances the in-memory SessionManager leaf from conceptual root.
			sessionManager.appendCustomEntry(`ordinary-${outcome}`, {});
			const ordinaryLeaf = sessionManager.getLeafId();
			assert.ok(ordinaryLeaf);

			const state = createDefaultTeamState();
			state.activeWorkers.w1 = { ...makeWidgetState().activeWorkers.w1!, status: "completed" };
			listeners.at(-1)!(state);
			delete state.activeWorkers.w1;
			listeners.at(-1)!(state);
			assert.deepEqual(writes.map((record) => record.kind), ["worker_terminal", "worker_pruned"], outcome);
			assert.equal(sessionManager.getBranch().some((entry) => entry.id === ordinaryLeaf), true);
		} finally {
			TeamManager.prototype.onStateChange = originalOnStateChange;
		}
	}
});

test("root-origin guard blocks old persistence while an earlier session_tree handler yields", async () => {
	type Handler = (event: unknown, ctx: ExtensionContext) => Promise<unknown> | unknown;
	const handlers = new Map<string, Handler>();
	const listeners: Array<(state: PersistedTeamState) => void> = [];
	const warnings: string[] = [];
	const sessionManager = SessionManager.inMemory(process.cwd());
	const destinationId = sessionManager.appendMessage(assistantMessage("existing destination"));
	sessionManager.resetLeaf();
	let appendCalls = 0;
	const originalOnStateChange = TeamManager.prototype.onStateChange;
	try {
		TeamManager.prototype.onStateChange = function (listener: (state: PersistedTeamState) => void) {
			listeners.push(listener);
			return () => {};
		};
		extension({
			registerTool() {},
			registerCommand() {},
			on(event: string, handler: Handler) {
				handlers.set(event, handler);
			},
			appendEntry(type: string, data: unknown) {
				appendCalls += 1;
				if (appendCalls <= 2) throw new Error("origin append unavailable");
				sessionManager.appendCustomEntry(type, data);
			},
			sendMessage() {},
		} as unknown as ExtensionAPI);
		const ctx = {
			cwd: process.cwd(),
			hasUI: true,
			ui: {
				notify(message: string, level: string) {
					if (level === "warning") warnings.push(message);
				},
				setStatus() {},
				setWidget() {},
				setTitle() {},
				addAutocompleteProvider() {},
			},
			sessionManager,
		} as unknown as ExtensionContext;
		await handlers.get("session_start")?.({ reason: "startup" }, ctx);
		const state = createDefaultTeamState();
		state.activeWorkers.w1 = { ...makeWidgetState().activeWorkers.w1!, status: "completed" };
		const listener = listeners.at(-1)!;
		listener(state);
		await handlers.get("session_before_tree")?.({
			preparation: { oldLeafId: null, targetId: destinationId },
			signal: undefined,
		}, ctx);
		assert.equal(appendCalls, 2);

		sessionManager.branch(destinationId);
		let releaseEarlierHandler: (() => void) | undefined;
		const earlierHandler = new Promise<void>((resolve) => {
			releaseEarlierHandler = resolve;
		});
		const treeDispatch = (async () => {
			await earlierHandler;
			await handlers.get("session_tree")?.({ oldLeafId: null, newLeafId: destinationId }, ctx);
		})();
		assert.doesNotThrow(() => listener(state));
		assert.equal(appendCalls, 2, "guard rejects the proven destination before invoking appendEntry");
		assert.equal(
			sessionManager.getBranch().filter((item) =>
				item.type === "custom" && item.customType === DEFAULT_TEAM_CONFIG.persistence.stateCustomType).length,
			0,
		);
		releaseEarlierHandler?.();
		await treeDispatch;
		assert.equal(warnings.filter((message) => message.includes("old-branch records were isolated")).length, 1);
	} finally {
		TeamManager.prototype.onStateChange = originalOnStateChange;
	}
});

test("root user target blocks null-to-null persistence while session_tree dispatch is pending", async () => {
	type Handler = (event: unknown, ctx: ExtensionContext) => Promise<unknown> | unknown;
	const handlers = new Map<string, Handler>();
	const listeners: Array<(state: PersistedTeamState) => void> = [];
	const sessionManager = SessionManager.inMemory(process.cwd());
	const targetId = sessionManager.appendMessage({
		role: "user",
		content: "root target",
		timestamp: Date.now(),
	});
	sessionManager.resetLeaf();
	let appendCalls = 0;
	const originalOnStateChange = TeamManager.prototype.onStateChange;
	try {
		TeamManager.prototype.onStateChange = function (listener: (state: PersistedTeamState) => void) {
			listeners.push(listener);
			return () => {};
		};
		extension({
			registerTool() {},
			registerCommand() {},
			on(event: string, handler: Handler) {
				handlers.set(event, handler);
			},
			appendEntry() {
				appendCalls += 1;
				throw new Error("root-origin append unavailable");
			},
			sendMessage() {},
		} as unknown as ExtensionAPI);
		const ctx = {
			cwd: process.cwd(),
			hasUI: false,
			sessionManager,
		} as unknown as ExtensionContext;
		await handlers.get("session_start")?.({ reason: "startup" }, ctx);
		const state = createDefaultTeamState();
		state.activeWorkers.w1 = { ...makeWidgetState().activeWorkers.w1!, status: "completed" };
		const listener = listeners.at(-1)!;
		listener(state);
		const navigationAbort = new AbortController();
		await handlers.get("session_before_tree")?.({
			preparation: { oldLeafId: null, targetId },
			signal: navigationAbort.signal,
		}, ctx);
		assert.equal(appendCalls, 2);
		assert.equal(sessionManager.getLeafId(), null);

		let releaseEarlierHandler: (() => void) | undefined;
		const earlierHandler = new Promise<void>((resolve) => {
			releaseEarlierHandler = resolve;
		});
		const treeDispatch = (async () => {
			await earlierHandler;
			await handlers.get("session_tree")?.({ oldLeafId: null, newLeafId: null }, ctx);
		})();
		assert.doesNotThrow(() => listener(state));
		assert.equal(appendCalls, 2, "null leaf equality cannot bypass the provisional root dispatch block");
		releaseEarlierHandler?.();
		await treeDispatch;
	} finally {
		TeamManager.prototype.onStateChange = originalOnStateChange;
	}
});

test("tree away and back restores fresh and reused running workers as detached without provisional cancellation", async () => {
	type Handler = (event: unknown, ctx: ExtensionContext) => Promise<unknown> | unknown;
	const handlers = new Map<string, Handler>();
	const listeners: Array<(state: PersistedTeamState) => void> = [];
	const tools: RegisteredTool[] = [];
	const sessionManager = SessionManager.inMemory(process.cwd());
	const anchorId = sessionManager.appendMessage(assistantMessage("visible origin"));
	let disposeCalls = 0;
	const originalOnStateChange = TeamManager.prototype.onStateChange;
	const originalDispose = TeamManager.prototype.dispose;
	try {
		TeamManager.prototype.onStateChange = function (listener: (state: PersistedTeamState) => void) {
			listeners.push(listener);
			return () => {};
		};
		TeamManager.prototype.dispose = async function () {
			disposeCalls += 1;
		};
		extension({
			registerTool(tool: RegisteredTool) {
				tools.push(tool);
			},
			registerCommand() {},
			on(event: string, handler: Handler) {
				handlers.set(event, handler);
			},
			appendEntry(type: string, data: unknown) {
				sessionManager.appendCustomEntry(type, data);
			},
			sendMessage() {},
		} as unknown as ExtensionAPI);
		const ctx = {
			cwd: process.cwd(),
			hasUI: false,
			sessionManager,
		} as unknown as ExtensionContext;
		await handlers.get("session_start")?.({ reason: "startup" }, ctx);
		const disposeBaseline = disposeCalls;

		const state = createDefaultTeamState();
		const fresh = structuredClone(makeWidgetState().activeWorkers.w1!);
		fresh.workerId = "w-fresh";
		fresh.profileName = "fresh";
		const reused = structuredClone(fresh);
		reused.workerId = "w-reused";
		reused.profileName = "reused";
		reused.usage.inputTokens = 777;
		reused.lastSummary = {
			workerId: reused.workerId,
			taskId: "prior-task",
			headline: "prior durable summary",
			status: "idle",
			readFiles: ["prior.ts"],
			changedFiles: [],
			risks: ["retain context"],
			relayQuestionCount: 0,
			updatedAt: reused.lastEventAt - 1,
		};
		state.activeWorkers[fresh.workerId] = fresh;
		state.activeWorkers[reused.workerId] = reused;
		listeners.at(-1)!(state);

		await handlers.get("session_before_tree")?.({
			preparation: { oldLeafId: anchorId },
			signal: undefined,
		}, ctx);
		const originLeafId = sessionManager.getLeafId();
		assert.ok(originLeafId);
		assert.notEqual(originLeafId, anchorId);
		assert.equal(disposeCalls, disposeBaseline, "provisional navigation does not dispose or cancel workers");
		const recordsBeforeCancelledContinuation = sessionManager.getBranch()
			.filter((item) => item.type === "custom" && item.customType === DEFAULT_TEAM_CONFIG.persistence.stateCustomType)
			.length;
		assert.deepEqual(Object.values(state.activeWorkers).map((item) => item.status), ["running", "running"]);
		listeners.at(-1)!(state);
		assert.equal(disposeCalls, disposeBaseline);
		assert.equal(
			sessionManager.getBranch()
				.filter((item) => item.type === "custom" && item.customType === DEFAULT_TEAM_CONFIG.persistence.stateCustomType)
				.length,
			recordsBeforeCancelledContinuation,
			"a cancelled provisional flow keeps workers live without duplicating detached snapshots",
		);

		const statusTool = tools.find((tool) => tool.name === "agent_status")!;
		sessionManager.branch(anchorId);
		const awayLeafId = sessionManager.appendMessage(assistantMessage("visible destination"));
		await handlers.get("session_tree")?.({ oldLeafId: originLeafId, newLeafId: awayLeafId }, ctx);
		const awayStatus = await statusTool.execute!("call", {});
		assert.deepEqual(awayStatus.details.workers, []);
		assert.equal(disposeCalls, disposeBaseline + 1, "runtime replacement begins only after confirmed navigation");

		sessionManager.branch(anchorId);
		sessionManager.appendCustomEntry(DEFAULT_TEAM_CONFIG.persistence.stateCustomType, {
			version: 999,
			kind: "worker_terminal",
			recordId: "future-shadow",
			worker: {},
		});
		sessionManager.branch(anchorId);
		sessionManager.appendCustomEntry(DEFAULT_TEAM_CONFIG.persistence.stateCustomType, {
			version: 2,
			kind: "worker_terminal",
			recordId: "malformed-shadow",
			worker: {},
		});
		sessionManager.branch(originLeafId);
		await handlers.get("session_tree")?.({ oldLeafId: awayLeafId, newLeafId: originLeafId }, ctx);
		const restoredStatus = await statusTool.execute!("call", {});
		const restoredWorkers: WorkerRuntimeState[] = restoredStatus.details.workers;
		assert.deepEqual(restoredWorkers.map((item) => item.workerId).sort(), ["w-fresh", "w-reused"]);
		assert.deepEqual(restoredWorkers.map((item) => item.status), ["exited", "exited"]);
		const restoredReused = restoredWorkers.find((item) => item.workerId === "w-reused");
		assert.equal(restoredReused?.usage.inputTokens, 777);
		assert.equal(restoredReused?.lastSummary?.headline, "prior durable summary");
		assert.equal(restoredReused?.lastSummary?.status, "exited");
	} finally {
		TeamManager.prototype.dispose = originalDispose;
		TeamManager.prototype.onStateChange = originalOnStateChange;
	}
});

test("extension durably checkpoints actual fresh and idle-reuse transitions before prompt and disk reopen restores exited", async () => {
	interface FakeWorker {
		state: WorkerRuntimeState;
		launch: LaunchWorkerOptions;
	}
	const fakeWorkers = new WeakMap<WorkerManager, Map<string, FakeWorker>>();
	let activeSessionManager: SessionManager | undefined;
	const promptTitles: string[] = [];
	const originalLaunchWorker = WorkerManager.prototype.launchWorker;
	const originalGetWorker = WorkerManager.prototype.getWorker;
	const originalGetLaunchSnapshot = WorkerManager.prototype.getLaunchSnapshot;
	const originalRefreshStats = WorkerManager.prototype.refreshStats;
	const originalPrepareWorkerReuse = WorkerManager.prototype.prepareWorkerReuse;
	const originalPromptWorker = WorkerManager.prototype.promptWorker;
	try {
		WorkerManager.prototype.launchWorker = async function (options): Promise<ManagedWorkerRecord> {
			const state = structuredClone(makeWidgetState().activeWorkers.w1!);
			state.workerId = options.workerId;
			state.profileName = options.profileName;
			state.status = "starting";
			state.currentTask = options.task;
			state.lastSummary = undefined;
			const workers = fakeWorkers.get(this) ?? new Map<string, FakeWorker>();
			workers.set(options.workerId, { state, launch: options });
			fakeWorkers.set(this, workers);
			return { workerId: options.workerId, state } as unknown as ManagedWorkerRecord;
		};
		WorkerManager.prototype.getWorker = function (workerId): ManagedWorkerRecord | undefined {
			const state = fakeWorkers.get(this)?.get(workerId)?.state;
			return state ? { workerId, state } as unknown as ManagedWorkerRecord : undefined;
		};
		WorkerManager.prototype.getLaunchSnapshot = function (workerId): WorkerLaunchSnapshot | undefined {
			const launch = fakeWorkers.get(this)?.get(workerId)?.launch;
			if (!launch) return undefined;
			return {
				cwd: launch.cwd,
				command: launch.command,
				baseArgs: launch.baseArgs,
				model: launch.model,
				thinkingLevel: launch.thinkingLevel,
				tools: launch.tools,
				workerExtensions: launch.workerExtensions,
				systemPromptPath: launch.systemPromptPath,
				extensionMode: launch.extensionMode,
				projectTrust: launch.projectTrust,
				allowSkills: launch.allowSkills === true,
			};
		};
		WorkerManager.prototype.refreshStats = async function (): Promise<RpcSessionStats> {
			return {
				sessionId: "checkpoint-test",
				userMessages: 1,
				assistantMessages: 1,
				toolCalls: 0,
				toolResults: 0,
				totalMessages: 2,
				tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
				cost: 0.01,
				contextUsage: { tokens: 15, contextWindow: 200_000, percent: 0.01 },
			};
		};
		WorkerManager.prototype.prepareWorkerReuse = function (workerId, task): ManagedWorkerRecord {
			const worker = fakeWorkers.get(this)?.get(workerId);
			assert.ok(worker);
			worker.state.currentTask = task;
			worker.state.status = "idle";
			worker.state.finalAnswer = undefined;
			worker.state.lastSummary = undefined;
			worker.state.error = undefined;
			return { workerId, state: worker.state } as unknown as ManagedWorkerRecord;
		};
		WorkerManager.prototype.promptWorker = async function (workerId): Promise<void> {
			const worker = fakeWorkers.get(this)?.get(workerId);
			assert.ok(worker);
			assert.ok(activeSessionManager);
			const checkpoint = restorePersistedTeamState(
				activeSessionManager.getBranch(),
				DEFAULT_TEAM_CONFIG.persistence.stateCustomType,
			).activeWorkers[workerId];
			assert.equal(checkpoint?.status, "exited", "durable detached checkpoint must exist before promptWorker");
			if (promptTitles.length === 0) {
				assert.deepEqual(worker.state.currentTask?.acceptanceCriteria, ["private criterion"]);
				assert.deepEqual(worker.state.currentTask?.requiredChecks, ["private check"]);
			}
			promptTitles.push(worker.state.currentTask?.title ?? "");
			worker.state.status = "idle";
			worker.state.lastEventAt += 1;
		};

		for (const transition of ["fresh", "reuse"] as const) {
			const sessionDir = mkdtempSync(join(tmpdir(), `pi-agent-team-${transition}-checkpoint-`));
			const sessionManager = SessionManager.create(process.cwd(), sessionDir);
			sessionManager.appendMessage(assistantMessage(`${transition} durable anchor`));
			activeSessionManager = sessionManager;
			promptTitles.length = 0;
			const handlers = new Map<string, (...args: unknown[]) => Promise<unknown> | unknown>();
			const tools: RegisteredTool[] = [];
			extension({
				registerTool(tool: RegisteredTool) {
					tools.push(tool);
				},
				registerCommand() {},
				on(event: string, handler: (...args: unknown[]) => Promise<unknown> | unknown) {
					handlers.set(event, handler);
				},
				appendEntry(type: string, data: unknown) {
					sessionManager.appendCustomEntry(type, data);
				},
				sendMessage() {},
			} as unknown as ExtensionAPI);
			const ctx = { cwd: process.cwd(), hasUI: false, sessionManager } as unknown as ExtensionContext;
			await handlers.get("session_start")?.({ reason: "startup" }, ctx);
			const delegate = tools.find((tool) => tool.name === "delegate_task")!;
			const fresh = await delegate.execute!("fresh", {
				title: transition === "fresh" ? "fresh transition" : "reuse seed",
				goal: "exercise actual TeamManager fresh transition",
				acceptanceCriteria: ["private criterion"], requiredChecks: ["private check"],
				profileName: "reviewer",
			}, new AbortController().signal, undefined, ctx);
			sessionManager.appendMessage({ role: "toolResult", toolName: "delegate_task", toolCallId: "fresh", ...fresh, timestamp: Date.now(), isError: false });
			assert.doesNotMatch(JSON.stringify(sessionManager.getBranch()), /private criterion|private check/);
			if (transition === "reuse") {
				await delegate.execute!("reuse", {
					title: "reuse transition",
					goal: "exercise actual TeamManager idle reuse transition",
					profileName: "reviewer",
					reuseWorkerId: fresh.details.worker.workerId,
				}, new AbortController().signal, undefined, ctx);
				assert.deepEqual(promptTitles, ["reuse seed", "reuse transition"]);
			} else {
				assert.deepEqual(promptTitles, ["fresh transition"]);
			}

			const sessionFile = sessionManager.getSessionFile();
			assert.ok(sessionFile);
			const reopened = SessionManager.open(sessionFile, sessionDir);
			const reopenedHandlers = new Map<string, (...args: unknown[]) => Promise<unknown> | unknown>();
			const reopenedTools: RegisteredTool[] = [];
			extension({
				registerTool(tool: RegisteredTool) {
					reopenedTools.push(tool);
				},
				registerCommand() {},
				on(event: string, handler: (...args: unknown[]) => Promise<unknown> | unknown) {
					reopenedHandlers.set(event, handler);
				},
				appendEntry(type: string, data: unknown) {
					reopened.appendCustomEntry(type, data);
				},
				sendMessage() {},
			} as unknown as ExtensionAPI);
			const reopenedCtx = { cwd: process.cwd(), hasUI: false, sessionManager: reopened } as unknown as ExtensionContext;
			await reopenedHandlers.get("session_start")?.({ reason: "resume" }, reopenedCtx);
			const status = await reopenedTools.find((tool) => tool.name === "agent_status")!.execute!("status", {
				workerId: fresh.details.worker.workerId,
			});
			assert.equal(status.details.workers[0]?.status, "exited");
			await reopenedHandlers.get("session_shutdown")?.({}, reopenedCtx);
			await handlers.get("session_shutdown")?.({}, ctx);
		}
	} finally {
		WorkerManager.prototype.launchWorker = originalLaunchWorker;
		WorkerManager.prototype.getWorker = originalGetWorker;
		WorkerManager.prototype.getLaunchSnapshot = originalGetLaunchSnapshot;
		WorkerManager.prototype.refreshStats = originalRefreshStats;
		WorkerManager.prototype.prepareWorkerReuse = originalPrepareWorkerReuse;
		WorkerManager.prototype.promptWorker = originalPromptWorker;
	}
});

test("extension restores only the active Pi branch and does not checkpoint on startup", async () => {
	const handlers = new Map<string, (...args: any[]) => Promise<unknown> | unknown>();
	const tools: RegisteredTool[] = [];
	const writes: unknown[] = [];
	const active = createDefaultTeamState();
	active.activeWorkers.w1 = {
		...makeWidgetState().activeWorkers.w1!,
		status: "completed",
		finalAnswer: "legacy final answer must be discarded",
	};
	const inactive = createDefaultTeamState();
	inactive.activeWorkers.w9 = { ...active.activeWorkers.w1, workerId: "w9" };
	const inactiveCompactChild = {
		version: 2,
		kind: "worker_terminal",
		recordId: "inactive-compact-child",
		worker: inactive.activeWorkers.w9,
	};
	let activeBranch = active;

	extension({
		registerTool(tool: RegisteredTool) { tools.push(tool); },
		registerCommand() {},
		on(event: string, handler: (...args: any[]) => Promise<unknown> | unknown) { handlers.set(event, handler); },
		appendEntry(_type: string, data: unknown) { writes.push(data); },
		sendMessage() {},
	} as any);
	const ctx = {
		cwd: process.cwd(), hasUI: false,
		sessionManager: {
			getEntries: () => [{ type: "custom", customType: DEFAULT_TEAM_CONFIG.persistence.stateCustomType, data: inactiveCompactChild }],
			getBranch: () => [{ type: "custom", customType: DEFAULT_TEAM_CONFIG.persistence.stateCustomType, data: activeBranch }],
		},
	} as any;
	await handlers.get("session_start")?.({ reason: "startup" }, ctx);
	assert.deepEqual(writes, [], "session restore must not append a checkpoint");
	const result = await tools.find((tool) => tool.name === "agent_result")!.execute!("call", { workerId: "w1" });
	assert.match(result.content[0].text, /live-session-only/);
	await assert.rejects(() => tools.find((tool) => tool.name === "agent_result")!.execute!("call", { workerId: "w9" }), /Unknown worker/);

	activeBranch = inactive;
	await handlers.get("session_tree")?.({}, ctx);
	await assert.rejects(() => tools.find((tool) => tool.name === "agent_result")!.execute!("call", { workerId: "w1" }), /Unknown worker/);
	const branchResult = await tools.find((tool) => tool.name === "agent_result")!.execute!("call", { workerId: "w9" });
	assert.match(branchResult.content[0].text, /live-session-only/);
	assert.deepEqual(writes, [], "tree navigation restore must not append a checkpoint");
	await handlers.get("session_shutdown")?.({}, ctx);
});

test("extension registers natural autocomplete provider when UI API is available", async () => {
	const handlers = new Map<string, (...args: any[]) => Promise<unknown> | unknown>();
	const autocompleteFactories: Array<(current: any) => any> = [];

	extension({
		registerTool() {},
		registerCommand() {},
		on(event: string, handler: (...args: any[]) => Promise<unknown> | unknown) {
			handlers.set(event, handler);
		},
		appendEntry() {},
		sendMessage() {},
	} as any);

	const cwd = mkdtempSync(join(tmpdir(), "pi-agent-team-autocomplete-"));
	const ctx = {
		cwd,
		hasUI: true,
		ui: {
			notify() {},
			setStatus() {},
			setWidget() {},
			setTitle() {},
			addAutocompleteProvider(factory: (current: any) => any) {
				autocompleteFactories.push(factory);
			},
		},
		sessionManager: {
			getEntries() {
				return [];
			},
		},
	} as any;

	await handlers.get("session_start")?.({ reason: "startup" }, ctx);

	assert.equal(autocompleteFactories.length, 1);
	const provider = autocompleteFactories[0]!({
		async getSuggestions() {
			return null;
		},
		applyCompletion() {},
	} as any);
	assert.deepEqual(provider.triggerCharacters, ["@", "$"]);
});

test("extension emits plain widget lines in RPC mode even when hasUI=true", async () => {
	const handlers = new Map<string, (...args: any[]) => Promise<unknown> | unknown>();
	const widgets: unknown[] = [];

	extension({
		registerTool() {},
		registerCommand() {},
		on(event: string, handler: (...args: any[]) => Promise<unknown> | unknown) {
			handlers.set(event, handler);
		},
		appendEntry() {},
		sendMessage() {},
	} as any);

	const cwd = mkdtempSync(join(tmpdir(), "pi-agent-team-rpc-widget-"));
	const ctx = {
		mode: "rpc",
		cwd,
		hasUI: true,
		ui: {
			theme: undefined,
			notify() {},
			setStatus() {},
			setWidget(_key: string, value: unknown) {
				widgets.push(value);
			},
			setTitle() {},
			addAutocompleteProvider() {},
		},
		sessionManager: {
			getBranch() {
				return [{
					type: "custom",
					customType: DEFAULT_TEAM_CONFIG.persistence.stateCustomType,
					data: makeWidgetState(),
				}];
			},
		},
	} as any;

	await handlers.get("session_start")?.({ reason: "startup" }, ctx);

	const definedWidgets = widgets.filter((value) => value !== undefined);
	assert.ok(definedWidgets.length > 0, "expected at least one widget update");
	assert.ok(definedWidgets.every((value) => Array.isArray(value)), "RPC widget updates must be string arrays");
	assert.ok(definedWidgets.flat().every((line) => typeof line === "string"), "RPC widget lines must be strings");
	assert.ok(definedWidgets.every((value) => typeof value !== "function"), "RPC widget updates must not be component factories");

	await handlers.get("session_shutdown")?.({}, ctx);
});

test("extension clears empty RPC widget with undefined", async () => {
	const handlers = new Map<string, (...args: any[]) => Promise<unknown> | unknown>();
	const widgets: unknown[] = [];

	extension({
		registerTool() {},
		registerCommand() {},
		on(event: string, handler: (...args: any[]) => Promise<unknown> | unknown) {
			handlers.set(event, handler);
		},
		appendEntry() {},
		sendMessage() {},
	} as any);

	const cwd = mkdtempSync(join(tmpdir(), "pi-agent-team-empty-rpc-widget-"));
	const ctx = {
		mode: "rpc",
		cwd,
		hasUI: true,
		ui: {
			theme: undefined,
			notify() {},
			setStatus() {},
			setWidget(_key: string, value: unknown) {
				widgets.push(value);
			},
			setTitle() {},
			addAutocompleteProvider() {},
		},
		sessionManager: {
			getEntries() {
				return [];
			},
		},
	} as any;

	await handlers.get("session_start")?.({ reason: "startup" }, ctx);

	assert.ok(widgets.includes(undefined), "empty active team state must clear the widget");
	assert.ok(widgets.every((value) => value === undefined), "empty active team state must not register blank arrays");

	await handlers.get("session_shutdown")?.({}, ctx);
});

test("extension keeps the orchestrator working between agent_end and agent_settled", async () => {
	const handlers = new Map<string, (...args: any[]) => Promise<unknown> | unknown>();
	const statusLines: Array<string | undefined> = [];

	extension({
		registerTool() {},
		registerCommand() {},
		on(event: string, handler: (...args: any[]) => Promise<unknown> | unknown) {
			handlers.set(event, handler);
		},
		appendEntry() {},
		sendMessage() {},
	} as any);

	const cwd = mkdtempSync(join(tmpdir(), "pi-agent-team-agent-start-"));
	const ctx = {
		cwd,
		hasUI: true,
		ui: {
			notify() {},
			setStatus(_key: string, value: string | undefined) {
				statusLines.push(value);
			},
			setWidget() {},
			setTitle() {},
		},
		sessionManager: {
			getEntries() {
				return [];
			},
		},
	} as any;

	await handlers.get("session_start")?.({ reason: "startup" }, ctx);
	assert.match(statusLines.at(-1) ?? "", /Orchestrator · Idle/);

	await handlers.get("agent_start")?.({}, ctx);
	assert.match(statusLines.at(-1) ?? "", /Orchestrator · Working\.\.\./);

	await handlers.get("agent_end")?.({}, ctx);
	assert.match(statusLines.at(-1) ?? "", /Orchestrator · Working\.\.\./);

	await handlers.get("agent_settled")?.({}, ctx);
	assert.match(statusLines.at(-1) ?? "", /Orchestrator · Idle/);

	await handlers.get("session_shutdown")?.({}, ctx);
});

test("extension rotates footer tips with an unref'd timer and clears it on shutdown", async () => {
	const handlers = new Map<string, (...args: any[]) => Promise<unknown> | unknown>();
	const statusLines: Array<string | undefined> = [];
	const callbacks: Array<() => void> = [];
	const timers: unknown[] = [];
	let intervalMs: number | undefined;
	let unrefCount = 0;
	let clearedTimer: unknown;
	const originalSetInterval = globalThis.setInterval;
	const originalClearInterval = globalThis.clearInterval;

	try {
		(globalThis as any).setInterval = (callback: () => void, ms?: number) => {
			callbacks.push(callback);
			intervalMs = ms;
			const timer = {
				unref() {
					unrefCount += 1;
				},
			};
			timers.push(timer);
			return timer;
		};
		(globalThis as any).clearInterval = (timer: unknown) => {
			clearedTimer = timer;
		};

		extension({
			registerTool() {},
			registerCommand() {},
			on(event: string, handler: (...args: any[]) => Promise<unknown> | unknown) {
				handlers.set(event, handler);
			},
			appendEntry() {},
			sendMessage() {},
		} as any);

		const cwd = mkdtempSync(join(tmpdir(), "pi-agent-team-tip-timer-"));
		const ctx = {
			cwd,
			hasUI: true,
			ui: {
				notify() {},
				setStatus(_key: string, value: string | undefined) {
					statusLines.push(value);
				},
				setWidget() {},
				setTitle() {},
			},
			sessionManager: {
				getEntries() {
					return [{
						type: "custom",
						customType: DEFAULT_TEAM_CONFIG.persistence.stateCustomType,
						data: makeWidgetState(),
					}];
				},
			},
		} as any;

		await handlers.get("session_start")?.({ reason: "startup" }, ctx);
		assert.equal(intervalMs, 15_000);
		assert.equal(unrefCount, 1);
		assert.match(statusLines.at(-1) ?? "", /Orchestrator · Idle · Tip: Use \/team to view workers/);

		callbacks[0]?.();
		assert.match(statusLines.at(-1) ?? "", /Orchestrator · Idle · Tip: Use \/team-result <id> for final output/);

		await handlers.get("before_agent_start")?.({ systemPrompt: "base", prompt: "work" }, ctx);
		assert.match(statusLines.at(-1) ?? "", /Orchestrator · Working\.\.\./);

		await handlers.get("agent_end")?.({ messages: [] }, ctx);
		assert.match(statusLines.at(-1) ?? "", /Orchestrator · Working\.\.\./);

		await handlers.get("agent_settled")?.({}, ctx);
		assert.match(statusLines.at(-1) ?? "", /Orchestrator · Idle/);

		await handlers.get("session_shutdown")?.({}, ctx);
		assert.equal(clearedTimer, timers[0]);
	} finally {
		globalThis.setInterval = originalSetInterval;
		globalThis.clearInterval = originalClearInterval;
	}
});

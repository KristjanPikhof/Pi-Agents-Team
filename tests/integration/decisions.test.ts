import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import extension from "../../extensions/pi-agent-team/index.js";
import { TeamManager } from "../../src/control-plane/team-manager.js";
import { WorkerManager } from "../../src/runtime/worker-manager.js";
import { MockWorkerHandle, MockWorkerTransport } from "../runtime/test-helpers.js";

process.env.PI_AGENT_TEAM_GLOBAL_CONFIG_PATH = "none";

const questions = "relay_question: Allow writes?\nassumption: yes\nrelay_question: Which branch?\nchoices:\n- main\n- dev";

async function setup(t: TestContext) {
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	// Keep distinct registries and lifetimes across reload. Replace only process launch and version probing.
	const subscribe = TeamManager.prototype.onStateChange;
	let active!: TeamManager;
	t.mock.method(TeamManager.prototype, "onStateChange", function (this: TeamManager, listener: Parameters<typeof subscribe>[0]) {
		active = this;
		return subscribe.call(this, listener);
	});
	type Handler = (...args: any[]) => any;
	const tools = new Map<string, Handler>();
	const hooks = new Map<string, Handler>();
	const commands = new Map<string, Handler>();
	const notices: string[] = [];
	const wakes: string[] = [];
	extension({
		registerTool(tool: { name: string; execute: Handler }) { tools.set(tool.name, tool.execute); },
		registerCommand(name: string, command: { handler: Handler }) { commands.set(name, command.handler); },
		on(name: string, handler: Handler) { hooks.set(name, handler); },
		appendEntry() {},
		sendMessage(message: { content: string }, options: { triggerTurn?: boolean }) {
			if (options?.triggerTurn) wakes.push(message.content);
		},
	} as any);
	const ctx = {
		cwd: process.cwd(), mode: "tui", hasUI: true, isIdle: () => true, hasPendingMessages: () => false,
		sessionManager: { getBranch: () => [], getEntries: () => [] },
		ui: {
			notify(message: string) { notices.push(message); }, setStatus() {}, setWidget() {}, setTitle() {},
			select: async (_title: string, _options: string[]): Promise<string | undefined> => undefined,
			input: async (): Promise<string | undefined> => undefined,
		},
	};
	const event = (name: string, data = {}) => hooks.get(name)!(data, ctx);
	const call = (name: string, args = {}) => tools.get(name)!(name, args, undefined, undefined, ctx);
	const direct = () => commands.get("team")!("reply", ctx);
	await event("session_start", { reason: "startup" });
	const team = active;
	const mock = new WorkerManager(() => new MockWorkerHandle(transport));
	Object.assign(team["workerManager"], { spawnProcess: mock["spawnProcess"], probeVersion: mock["probeVersion"] });
	t.after(async () => { await event("session_shutdown"); });
	await team.delegateTask({ title: "Manual task", goal: "Decide", cwd: ctx.cwd, profileName: "reviewer" });
	function settle(text = questions) {
		transport.completePrompt(text);
		transport.writeEvent({ type: "agent_settled" });
	}
	const pending = () => team.getWorkerStatus("w1")!.pendingRelayQuestions;
	return { call, direct, event, ctx, notices, wakes, team, transport, pending, settle };
}

test("late dashboard questions wake the idle TUI once without injecting worker text; status and chat expose the right decision", async t => {
	const h = await setup(t);
	h.settle();
	await setImmediate();
	assert.equal(h.wakes.length, 1);
	assert.match(h.wakes[0]!, /agent_status.*w1/);
	assert.doesNotMatch(h.wakes[0]!, /Allow writes|Which branch/);
	assert.ok(!h.notices.some(text => text.includes("Awaiting you")));
	const status = await h.call("agent_status");
	assert.equal(status.details.workers[0].reusable, false);
	assert.ok(status.content[0].text.includes(h.pending()[0]!.relayId));
	assert.match(status.content[0].text, /Which branch/);
	const start = await h.event("before_agent_start", { messageType: "user", systemPrompt: "base", prompt: "Use dev" });
	assert.match(start.systemPrompt, /unambiguous matching question/);
	await h.event("agent_settled");
	await setImmediate();
	assert.equal(h.wakes.length, 1);
});

test("pre-existing settled questions wake the first wait only; Esc defers, then normal chat can answer just one", async t => {
	const h = await setup(t);
	await h.event("agent_start");
	h.settle();
	await setImmediate();
	const first = await h.call("wait_for_agents");
	assert.equal(first.details.reason, "relay_raised");
	const [a, b] = first.details.newRelays;
	const reply = { workerId: "w1", relayId: a.relayId, message: "Need your permission" };
	const result = await h.call("agent_message", { ...reply, askUser: true });
	assert.equal(result.details.deferred, true);
	h.ctx.ui.select = async () => assert.fail("a deferred question should not reopen automatically");
	await h.call("agent_message", { ...reply, askUser: true });
	assert.equal(h.pending()[0]?.awaitingUser, true);
	assert.equal(h.notices.filter(text => text.includes("Awaiting you")).length, 1);
	assert.equal(h.transport.commands.filter(c => c.type === "prompt").length, 1);
	const again = await h.call("wait_for_agents");
	assert.equal(again.details.reason, "all_terminal");
	assert.match(again.content[0].text, /Awaiting user input/);
	assert.doesNotMatch(again.content[0].text, /all agents finished/);
	await h.event("agent_settled");
	await setImmediate();
	assert.equal(h.wakes.length, 0);
	await h.call("agent_message", { ...reply, message: "No changes allowed" });
	assert.deepEqual(h.pending().map(q => q.relayId), [b.relayId]);
	assert.match(h.transport.commands.filter(c => c.type === "prompt").at(-1)!.message!, /No changes allowed/);
});

test("interactive decision sends only explicit selected answer and records user attribution", async t => {
	const h = await setup(t);
	h.settle();
	const [a, b] = h.pending();
	h.ctx.ui.select = async (title, items) => {
		assert.match(title, /Which branch\?[\s\S]*Pick a destination/);
		return items.find(item => item.endsWith(". dev"));
	};
	const params = { workerId: "w1", relayId: b!.relayId, askUser: true, message: "Pick a destination" };
	await assert.rejects(h.call("agent_message", { ...params, relayId: undefined }), /relayId/);
	await assert.rejects(h.call("agent_message", { ...params, writeScopeOverride: "not-approved" }), /without scope overrides/);
	await h.call("agent_message", params);
	const sent = h.transport.commands.filter(c => c.type === "prompt").at(-1)!.message!;
	assert.match(sent, /Answer:\ndev$/);
	assert.doesNotMatch(sent, /Pick a destination/);
	assert.deepEqual(h.pending(), [a]);
	assert.ok(h.team.getWorkerActivity("w1")!.some(e => e.summary?.includes("Answered by user")));
});

test("/team reply chooses the exact question, accepts custom text and suppresses a stale competing reply", async t => {
	const h = await setup(t);
	h.settle();
	const [a, b] = h.pending();
	h.ctx.ui.select = async (title, items) => title.startsWith("Reply to which") ? items[1] : items[0];
	h.ctx.ui.input = async () => " use staging ";
	await h.direct();
	assert.deepEqual(h.pending(), [a]);
	const sent = h.transport.commands.filter(c => c.type === "prompt").at(-1)!.message!;
	assert.ok(sent.includes(b!.relayId));
	assert.match(sent, /Answer:\nuse staging$/);
	h.ctx.ui.input = async () => {
		await h.call("agent_message", { workerId: "w1", relayId: a!.relayId, message: "Do not edit" });
		return "stale answer";
	};
	await assert.rejects(h.direct(), /stale/);
	assert.ok(!h.transport.commands.some(c => c.message?.includes("stale answer")));
	await setImmediate();
	assert.deepEqual(h.wakes, []);
});

for (const mode of ["abort", "reload", "headless", "busy", "solo"] as const) {
	test(`background decision handoff respects ${mode}`, async t => {
		const h = await setup(t);
		if (mode === "headless") { h.ctx.mode = "print"; h.ctx.hasUI = false; }
		if (mode === "busy") h.ctx.isIdle = () => false;
		if (mode === "solo") h.team.setRoutingMode("solo");
		h.settle();
		if (mode === "abort") await h.event("agent_settled", { aborted: true });
		if (mode === "reload") await h.event("session_start", { reason: "reload" });
		await setImmediate();
		assert.deepEqual(h.wakes, []);
	});
}

test("unattended turns are bounded across custom triggers and resume only on user input", async t => {
	const h = await setup(t);
	for (let i = 0; i < 5; i++) {
		if (i) await h.team.messageWorker("w1", "continue");
		h.settle(`relay_question: Choose ${i}?`);
		await setImmediate();
		await h.event("before_agent_start", { messageType: "custom", systemPrompt: "base" });
		await h.event("agent_settled");
		await setImmediate();
	}
	assert.equal(h.wakes.length, 3);
	await h.event("before_agent_start", { messageType: "user", systemPrompt: "base", prompt: "Check again" });
	await h.event("agent_settled");
	await setImmediate();
	assert.equal(h.wakes.length, 4);
});

test("opt-out waits don't consume unseen decisions or lose invalid targets", async t => {
	const h = await setup(t);
	h.settle();
	assert.equal((await h.call("wait_for_agents", { wakeOnRelay: false })).details.reason, "all_terminal");
	await assert.rejects(h.call("wait_for_agents", { workerIds: ["w1", "w999"] }), /w999/);
	assert.equal((await h.call("wait_for_agents")).details.newRelays.length, 2);
});

test("unknown wait IDs fail immediately instead of consuming the timeout", async () => {
	const team = new TeamManager();
	await assert.rejects(team.waitForTerminal(["w999"], { timeoutMs: 10 }), /removed wait target.*w999/);
});

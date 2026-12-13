import test from "node:test";
import assert from "node:assert/strict";
import { TeamManager } from "../../src/control-plane/team-manager";
import { WorkerManager } from "../../src/runtime/worker-manager";
import { _testing as steerTesting, registerTeamSteerCommand } from "../../src/commands/team-steer";
import { MockWorkerHandle, MockWorkerTransport, waitForMicrotasks } from "../runtime/test-helpers";

interface RegisteredCommand {
	name: string;
	handler: (args: string, ctx: any) => Promise<void> | void;
}

function installTeamSteerCommand(teamManager: TeamManager) {
	const commands: RegisteredCommand[] = [];
	const emitted: string[] = [];
	const notifications: Array<{ message: string; level?: string }> = [];
	registerTeamSteerCommand(
		{
			registerCommand(name: string, spec: RegisteredCommand) {
				commands.push({ name, handler: spec.handler });
			},
		} as any,
		{
			teamManager,
			emitText: (_ctx, text) => emitted.push(text),
		},
	);
	const cmd = commands.find((c) => c.name === "team-steer");
	assert.ok(cmd, "team-steer command must register");
	const ctx = {
		cwd: process.cwd(),
		ui: { notify: (message: string, level?: string) => notifications.push({ message, level }) },
	} as any;
	return {
		run: (args: string) => cmd!.handler(args, ctx),
		emitted,
		notifications,
	};
}

test("parseSteerArgs accepts <target> <message>, [--queue], and rejects missing parts", () => {
	assert.deepEqual(steerTesting.parseSteerArgs("w1 hello there"), { target: "w1", message: "hello there", queue: false });
	assert.deepEqual(steerTesting.parseSteerArgs("all  also  check  tests"), { target: "all", message: "also  check  tests", queue: false });
	assert.deepEqual(steerTesting.parseSteerArgs("--queue w1 narrow scope"), { target: "w1", message: "narrow scope", queue: true });
	assert.deepEqual(steerTesting.parseSteerArgs("w2 --queue narrow scope"), { target: "w2", message: "narrow scope", queue: true });

	const empty = steerTesting.parseSteerArgs("");
	assert.match(empty.error ?? "", /Usage:/);

	const noMsg = steerTesting.parseSteerArgs("w1");
	assert.match(noMsg.error ?? "", /Usage:/);

	const onlyFlag = steerTesting.parseSteerArgs("--queue");
	assert.match(onlyFlag.error ?? "", /Usage:/);
});

test("/team-steer running worker → 'steer' delivery", async () => {
	const workerManager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport({ autoCompletePrompt: false })));
	const teamManager = new TeamManager({ workerManager });

	const delegated = await teamManager.delegateTask({
		title: "Inspect",
		goal: "stay running",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	assert.equal(teamManager.getWorkerStatus(delegated.worker.workerId)?.status, "running");

	const harness = installTeamSteerCommand(teamManager);
	await harness.run(`${delegated.worker.workerId} narrow the scope`);
	assert.equal(harness.emitted.length, 1);
	assert.match(harness.emitted[0]!, new RegExp(`Steered ${delegated.worker.workerId}`));
});

test("/team-steer idle worker → upgrades to 'prompt' so the session wakes (CLAUDE.md 3-way union)", async () => {
	const transport = new MockWorkerTransport();
	const workerManager = new WorkerManager(() => new MockWorkerHandle(transport));
	const teamManager = new TeamManager({ workerManager });

	const delegated = await teamManager.delegateTask({
		title: "complete fast",
		goal: "complete and idle",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	await waitForMicrotasks();
	transport.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();
	assert.equal(teamManager.getWorkerStatus(delegated.worker.workerId)?.status, "idle");

	const harness = installTeamSteerCommand(teamManager);
	await harness.run(`${delegated.worker.workerId} also check tests`);
	assert.equal(harness.emitted.length, 1);
	assert.match(harness.emitted[0]!, new RegExp(`Prompted ${delegated.worker.workerId}`));
});

test("/team-steer --queue on a running worker forces 'follow_up' delivery", async () => {
	const workerManager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport({ autoCompletePrompt: false })));
	const teamManager = new TeamManager({ workerManager });

	const delegated = await teamManager.delegateTask({
		title: "Inspect",
		goal: "stay running",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	assert.equal(teamManager.getWorkerStatus(delegated.worker.workerId)?.status, "running");

	const harness = installTeamSteerCommand(teamManager);
	await harness.run(`--queue ${delegated.worker.workerId} queued nudge`);
	assert.equal(harness.emitted.length, 1);
	assert.match(harness.emitted[0]!, new RegExp(`Queued follow-up for ${delegated.worker.workerId}`));
});

test("/team-steer --queue on an idle worker still upgrades to 'prompt' (resolver wakes the session)", async () => {
	const transport = new MockWorkerTransport();
	const workerManager = new WorkerManager(() => new MockWorkerHandle(transport));
	const teamManager = new TeamManager({ workerManager });

	const delegated = await teamManager.delegateTask({
		title: "complete fast",
		goal: "complete and idle",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	await waitForMicrotasks();
	transport.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();
	assert.equal(teamManager.getWorkerStatus(delegated.worker.workerId)?.status, "idle");

	const harness = installTeamSteerCommand(teamManager);
	await harness.run(`--queue ${delegated.worker.workerId} late nudge`);
	assert.equal(harness.emitted.length, 1);
	// CLAUDE.md "Delivery resolution is a 3-way union": idle/waiting must NOT
	// pre-block; messageWorker resolver upgrades to prompt regardless of input.
	assert.match(harness.emitted[0]!, new RegExp(`Prompted ${delegated.worker.workerId}`));
});

test("/team-steer terminal worker is refused via notify (CLAUDE.md: terminal workers reject messages)", async () => {
	const workerManager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport({ autoCompletePrompt: false })));
	const teamManager = new TeamManager({ workerManager });

	const delegated = await teamManager.delegateTask({
		title: "Doomed",
		goal: "exit",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	await teamManager.cancelWorker(delegated.worker.workerId);
	assert.equal(teamManager.getWorkerStatus(delegated.worker.workerId)?.status, "exited");

	const harness = installTeamSteerCommand(teamManager);
	await harness.run(`${delegated.worker.workerId} are you there`);
	assert.equal(harness.emitted.length, 0);
	assert.match(harness.notifications[0]?.message ?? "", /exited|disposed|Re-delegate/);
});

test("/team-steer all routes by per-worker status and tolerates partial failure", async () => {
	const transports: MockWorkerTransport[] = [];
	const workerManager = new WorkerManager(() => {
		const transport = new MockWorkerTransport({ autoCompletePrompt: false });
		transports.push(transport);
		return new MockWorkerHandle(transport);
	});
	const teamManager = new TeamManager({ workerManager });

	const running = await teamManager.delegateTask({
		title: "still running",
		goal: "stay running",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	const idle = await teamManager.delegateTask({
		title: "complete then idle",
		goal: "complete",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	transports[1]?.completePrompt();
	transports[1]?.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();
	await waitForMicrotasks();

	assert.equal(teamManager.getWorkerStatus(running.worker.workerId)?.status, "running");
	assert.equal(teamManager.getWorkerStatus(idle.worker.workerId)?.status, "idle");

	const harness = installTeamSteerCommand(teamManager);
	await harness.run("all check the spec link");
	assert.equal(harness.emitted.length, 1);
	const out = harness.emitted[0]!;
	// Running gets 'Steered', idle upgrades to 'Prompted'.
	assert.match(out, new RegExp(`Steered ${running.worker.workerId}`));
	assert.match(out, new RegExp(`Prompted ${idle.worker.workerId}`));
});

test("/team-steer all distinguishes rejected, accepted with uncertain status and delivered recipients", async () => {
	const transports: MockWorkerTransport[] = [];
	const workerManager = new WorkerManager(() => {
		const transport = new MockWorkerTransport({ autoCompletePrompt: false, rejectQueue: transports.length === 0 ? "queue rejected" : undefined });
		transports.push(transport);
		return new MockWorkerHandle(transport);
	});
	const teamManager = new TeamManager({ workerManager });

	const w1 = await teamManager.delegateTask({
		title: "first",
		goal: "first",
		profileName: "reviewer",
		cwd: process.cwd(),
	});
	const w2 = await teamManager.delegateTask({
		title: "second",
		goal: "second",
		profileName: "reviewer",
		cwd: process.cwd(),
	});

	await teamManager.delegateTask({ title: "third", goal: "third", profileName: "reviewer", cwd: process.cwd() });
	const refresh = workerManager.refreshState.bind(workerManager);
	workerManager.refreshState = async id => {
		if (id === w2.worker.workerId) throw new Error("refresh failed");
		return refresh(id);
	};
	const harness = installTeamSteerCommand(teamManager);
	await harness.run("all check the spec link");
	const out = harness.emitted[0]!;
	assert.match(out, /Failed w1.*queue rejected/i);
	assert.doesNotMatch(out, /Steered w1/);
	assert.match(out, /Uncertain w2.*accepted.*refresh.*do not resend/i);
	assert.match(out, /Delivered.*Steered w3/i);
	assert.match(out, /\/team-steer w1/);
	assert.equal(teamManager.getWorkerStatus(w1.worker.workerId)?.error, undefined);
	assert.deepEqual(transports.map(t => t.commands.filter(c => c.type === "steer").length), [1, 1, 1]);
});

test("all --running-only rechecks targets before send; all --queue still wakes idle", async () => {
	const transports: MockWorkerTransport[] = [];
	const manager = new WorkerManager(() => {
		const transport = new MockWorkerTransport({ autoCompletePrompt: false });
		transports.push(transport);
		return new MockWorkerHandle(transport);
	});
	const team = new TeamManager({ workerManager: manager });
	for (let i = 0; i < 3; i++) await team.delegateTask({ title: "run", goal: "work", profileName: "reviewer", cwd: process.cwd() });
	transports[2]!.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();
	const send = manager.followUpWorker.bind(manager);
	manager.followUpWorker = async (id, message) => {
		if (id === "w1") transports[1]!.writeEvent({ type: "agent_settled" });
		await send(id, message);
	};
	const harness = installTeamSteerCommand(team);
	await harness.run("all --queue --running-only focus");
	assert.match(harness.emitted[0]!, /Queued follow-up for w1/);
	assert.match(harness.emitted[0]!, /Skipped w2/);
	assert.match(harness.emitted[0]!, /Skipped w3/);
	assert.equal(transports[0]!.commands.find(c => c.type === "follow_up")?.message, "focus");
	for (const t of transports.slice(1)) assert.equal(t.commands.filter(c => c.type === "prompt").length, 1);
	await harness.run("all --queue wake");
	assert.match(harness.emitted[1]!, /Prompted w2/);
	assert.match(harness.emitted[1]!, /Prompted w3/);
	assert.match(steerTesting.parseSteerArgs("w1 --running-only hi").error ?? "", /all/);
});

async function timedOutWake() {
	const blocked: string[] = [];
	const transport = new MockWorkerTransport({ autoCompletePrompt: false, hangCommands: blocked });
	const workerManager = new WorkerManager(() => new MockWorkerHandle(transport));
	const team = new TeamManager({ workerManager, broadcastTimeoutMs: 50 });
	await team.delegateTask({ title: "work", goal: "run", profileName: "reviewer", cwd: process.cwd() });
	transport.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();
	blocked.push("prompt");
	const [receipt] = await team.messageAllWorkers("wake", "follow_up");
	assert.equal(receipt?.outcome, "uncertain");
	assert.equal(team.getWorkerStatus("w1")?.status, "running");
	const id = transport.commands.find(c => c.type === "prompt" && c.message === "wake")?.id;
	assert.ok(id);
	const pending = (workerManager.getWorker("w1")!.client as unknown as { pending: Map<string, unknown> }).pending;
	const reply = (outcome: "handled" | "rejected" | "started") => transport.writeEvent({
		type: "response", command: "prompt", id, success: outcome !== "rejected",
		...(outcome === "rejected" ? { error: "wake preflight rejected" } : { data: { disposition: outcome } }),
	});
	return { team, workerManager, transport, blocked, receipt, reply, pending };
}

for (const outcome of ["handled", "rejected"] as const) {
	test(`late ${outcome} ends a timed-out wake without changing its receipt`, { timeout: 1500 }, async () => {
		const { team, receipt, reply, pending } = await timedOutWake();
		const wait = team.waitForTerminal(["w1"], { timeoutMs: 300 });
		reply(outcome);
		await waitForMicrotasks();
		await team.pingWorkers({ mode: "active" });
		assert.equal((await wait).reason, "all_terminal");
		assert.equal(team.getWorkerStatus("w1")?.status, "error");
		assert.match(team.getWorkerStatus("w1")?.error ?? "", outcome === "handled" ? /handled/ : /wake preflight rejected/);
		assert.equal(receipt?.outcome, "uncertain");
		assert.equal(pending.size, 0);
	});
}

test("late started still requires settlement after a timed-out wake", { timeout: 1500 }, async () => {
	const { team, transport, reply, pending } = await timedOutWake();
	assert.equal(pending.size, 1);
	reply("started");
	transport.writeEvent({ type: "agent_end", messages: [] });
	await waitForMicrotasks();
	assert.equal(pending.size, 0);
	assert.equal(team.getWorkerStatus("w1")?.status, "running");
	transport.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();
	assert.equal(team.getWorkerStatus("w1")?.status, "idle");
});

test("settlement retires the timed-out wake before a new prompt generation", async () => {
	const { team, transport, blocked, reply, pending } = await timedOutWake();
	transport.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();
	assert.equal(pending.size, 0);
	blocked.length = 0;
	await team.messageWorker("w1", "new generation");
	reply("rejected");
	await waitForMicrotasks();
	assert.equal(team.getWorkerStatus("w1")?.status, "running");
	transport.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();
	assert.equal(team.getWorkerStatus("w1")?.status, "idle");
});

test("abort takes precedence over late wake rejection", async () => {
	const { workerManager, reply, pending } = await timedOutWake();
	const abort = workerManager.abortWorker("w1");
	reply("rejected");
	await abort;
	assert.equal(pending.size, 0);
	assert.equal(workerManager.getWorker("w1")?.state.status, "aborted");
});

for (const stage of ["steer", "get_state"]) {
	for (const loss of ["EOF", "malformed JSON", "malformed response", "silent"]) {
		test(`broadcast continues after ${loss} during ${stage} without process exit`, { timeout: 1500 }, async () => {
			const blocked: string[] = [];
			const first = new MockWorkerTransport({
				autoCompletePrompt: false,
				hangCommands: blocked,
				onCommand(command) {
					if (!blocked.includes(command.type)) return;
					if (loss === "EOF") first.stdout.end();
					if (loss === "malformed JSON") first.stdout.write('{"type":"response",broken}\n');
					if (loss === "malformed response") first.writeEvent({ type: "response", id: command.id, command: command.type, success: "yes" });
				},
			});
			const second = new MockWorkerTransport({ autoCompletePrompt: false });
			const transports = [first, second];
			const runtime = new WorkerManager(() => new MockWorkerHandle(transports.shift()!));
			const team = new TeamManager({ workerManager: runtime, broadcastTimeoutMs: loss === "silent" ? 100 : 5000 });
			for (let i = 0; i < 2; i++) await team.delegateTask({ title: "work", goal: "run", profileName: "reviewer", cwd: process.cwd() });
			blocked.push(stage);
			const harness = installTeamSteerCommand(team);
			await harness.run("all focus");
			const output = harness.emitted[0]!;
			assert.match(output, /Uncertain w1/);
			assert.doesNotMatch(output, /Steered w1|Failed w1|\/team-steer w1/);
			if (stage === "get_state") assert.match(output, /accepted.*refresh failed.*Do not resend/);
			else assert.doesNotMatch(output, /accepted/i);
			assert.match(output, /Delivered: Steered w2/);
			for (const t of [first, second]) assert.equal(t.commands.filter(c => c.type === "steer").length, 1);
			if (loss === "silent") {
				first.writeEvent({ type: "agent_end", messages: [] });
				await waitForMicrotasks();
				assert.equal(team.getWorkerStatus("w1")?.status, "running");
				first.writeEvent({ type: "agent_settled" });
				await waitForMicrotasks();
				assert.equal(team.getWorkerStatus("w1")?.status, "idle");
			}
		});
	}
}

test("/team-steer with missing message notifies usage", async () => {
	const workerManager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport()));
	const teamManager = new TeamManager({ workerManager });
	const harness = installTeamSteerCommand(teamManager);
	await harness.run("");
	assert.equal(harness.emitted.length, 0);
	assert.match(harness.notifications[0]?.message ?? "", /Usage: \/team-steer/);
});

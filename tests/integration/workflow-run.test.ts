import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { TeamManager } from "../../src/control-plane/team-manager.js";
import { WorkerManager } from "../../src/runtime/worker-manager.js";
import { MockWorkerHandle, MockWorkerTransport, waitForMicrotasks as flush } from "../runtime/test-helpers.js";

const context = { cwd: process.cwd() };
const ready = "headline: Found two files\ndeliverable: ready";
const step = (id: string, ...needs: string[]) => ({ id, needs, brief: { title: id, goal: "Inspect", profileName: "reviewer", expectedOutput: "Findings" } });
function fixture(t: TestContext) {
	const transports: MockWorkerTransport[] = [];
	const team = new TeamManager({ workerManager: new WorkerManager(() => {
		const transport = new MockWorkerTransport({ autoCompletePrompt: false });
		transports.push(transport);
		return new MockWorkerHandle(transport);
	}) });
	t.after(() => team.dispose());
	const finish = async (index: number, answer = ready, aborted = false) => {
		const transport = transports[index]!;
		transport.completePrompt(`<final_answer>${answer}</final_answer>`);
		transport.writeEvent({ type: "agent_settled", aborted });
		transport.writeEvent({ type: "agent_settled" });
		await flush();
	};
	const titles = () => team.listWorkers().map(w => w.currentTask?.title);
	return { team, transports, finish, titles };
}

test("pre-ACK abort or solo retains the running plan writer until settlement", async t => {
	for (const stop of ["abort", "solo"]) {
		const controller = new AbortController();
		const transports: MockWorkerTransport[] = [];
		const team = new TeamManager({ workerManager: new WorkerManager(() => {
			const transport = new MockWorkerTransport({ autoCompletePrompt: false, onCommand(command) {
				if (command.type !== "prompt" || transports.length !== 1) return;
				if (stop === "abort") controller.abort();
				else team.setRoutingMode("solo");
			} });
			transports.push(transport);
			return new MockWorkerHandle(transport);
		}) });
		t.after(() => team.dispose());
		const brief = { ...step("writer").brief, profileName: "fixer", pathScope: { roots: ["src"], allowWrite: true, allowReadOutsideRoots: false } };
		team.startPlan({ parallelism: 1, steps: [{ id: "write", needs: [], brief }, step("after")] }, context, controller.signal);
		await flush();
		team.setRoutingMode("team");
		assert.equal(team.getWorkerStatus("w1")?.status, "running");
		assert.equal(team.listWriteOwners()[0]?.workerId, "w1", stop);
		await assert.rejects(team.delegateTask({ ...brief, ...context }), /overlaps/);
		transports[0]!.writeEvent({ type: "agent_settled" });
		await flush();
		assert.deepEqual(team.listWriteOwners(), []);
		assert.equal(transports.length, 1);
	}
});

test("ordinary dependencies require exactly one canonical block without surrounding prose", async t => {
	const block = `<final_answer>${ready}</final_answer>`;
	for (const answer of [`${block}<final_answer>deliverable: blocked</final_answer>`, block.replaceAll("_", "-"), `prefix ${block}`, `${block} suffix`]) {
		const { team, transports } = fixture(t);
		team.startPlan({ parallelism: 1, steps: [step("base"), step("child", "base")] }, context);
		await flush();
		transports[0]!.completePrompt(answer);
		transports[0]!.writeEvent({ type: "agent_settled" });
		await flush();
		assert.equal(team.planView()!.rows[0]!.reason, "missing or invalid deliverable", answer);
		assert.equal(transports.length, 1);
	}
});

test("replacement prompts cannot satisfy a dependency or preserve a failed run's retry", async t => {
	for (const immediate of [true, false]) {
		const { team, transports, finish } = fixture(t);
		const plan = team.startPlan({ parallelism: 1, steps: [step("base"), step("child", "base")] }, context);
		await flush();
		let wake: Promise<unknown> | undefined;
		const off = team.onStateChange(state => {
			if (immediate && state.activeWorkers.w1?.status === "idle") {
				off();
				wake = team.messageWorker("w1", "replacement");
			}
		});
		transports[0]!.completePrompt("<final_answer>headline: incomplete</final_answer>");
		transports[0]!.writeEvent({ type: "agent_settled" });
		await flush();
		if (!immediate) {
			assert.equal(team.planView()!.rows[0]!.retry, true);
			wake = team.messageWorker("w1", "replacement");
		}
		await wake;
		assert.equal(team.getWorkerStatus("w1")?.status, "running");
		await finish(0);
		assert.equal(team.getWorkerStatus("w1")?.finalAnswer, ready);
		assert.equal(transports.length, 1);
		assert.equal(team.planView()!.rows[0]!.retry, false);
		await assert.rejects(team.planAction(plan.id, "base", "retry"));
	}
});

test("failed abort releases plan capacity after confirmed cleanup and notifies independent work", async t => {
	const transports: MockWorkerTransport[] = [];
	const cleanup = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const team = new TeamManager({ workerManager: new WorkerManager(() => {
		const transport = new MockWorkerTransport({ autoCompletePrompt: false, hangCommands: ["abort"] });
		transports.push(transport);
		const handle = new MockWorkerHandle(transport);
		const dispose = handle.dispose.bind(handle);
		handle.dispose = async signal => {
			cleanup.resolve();
			await release.promise;
			return dispose(signal);
		};
		return handle;
	}, undefined, { abortTimeoutMs: 20 }) });
	t.after(() => team.dispose());
	const plan = team.startPlan({ parallelism: 1, steps: [step("base"), step("child", "base"), step("independent")] }, context);
	await flush();
	const cancelled = assert.rejects(team.planAction(plan.id, "base", "cancel"), /worker process was terminated/);
	await cleanup.promise;
	assert.equal(team.planView()!.busy, 1);
	assert.equal(transports.length, 1);
	release.resolve();
	await cancelled;
	await flush();
	assert.equal(team.planView()!.rows[0]!.reason, "cancelled");
	assert.equal(team.getWorkerStatus("w2")?.currentTask?.title, "independent");
	assert.equal(transports.length, 2);
});

test("diamond consumes slots before asynchronous launch and joins only once after settlement", async t => {
	const { team, transports, finish, titles } = fixture(t);
	const steps = [step("root"), step("b", "root"), step("c", "root"), step("join", "b", "c")];
	assert.throws(() => team.startPlan({ steps: [...steps, { ...step("bad"), brief: { ...step("bad").brief, profileName: "missing" } }], parallelism: 2 }, context));
	await flush();
	assert.equal(transports.length, 0);
	team.startPlan({ steps, parallelism: 2 }, context);
	await flush();
	assert.deepEqual(titles(), ["root"]);
	assert.match(JSON.stringify(transports[0]!.commands), /deliverable: ready/);
	transports[0]!.completePrompt(`<final_answer>${ready}</final_answer>`);
	await flush();
	assert.equal(transports.length, 1);
	transports[0]!.writeEvent({ type: "agent_settled" });
	await flush();
	assert.deepEqual(titles(), ["root", "b", "c"]);
	await finish(2);
	assert.equal(transports.length, 3);
	await finish(1);
	await finish(3);
	assert.deepEqual(titles(), ["root", "b", "c", "join"]);
	assert.ok(team.planView()!.rows.every(row => row.reason === "accepted"));
});

test("failure, abort, unanswered relay and stale run block descendants but not independent work", async t => {
	for (const answer of ["headline: missing", "deliverable: ready\nheadline: none", `${ready}\ndeliverable: blocked`, `${ready}\nrelay_question: choose?\nassumption: yes`, "abort", "stale"]) {
		const { team, transports, finish, titles } = fixture(t);
		team.startPlan({ parallelism: 1, steps: [step("root"), step("other"), step("join", "root", "other"), step("end", "join")] }, context);
		await flush();
		await finish(0, ["abort", "stale"].includes(answer) ? ready : answer, answer === "abort");
		if (answer === "stale") await team.messageWorker("w1", "new prompt");
		await finish(1);
		assert.deepEqual(titles(), ["root", "other"], answer);
		assert.equal(transports.length, 2);
		assert.match(team.planView()!.rows[2]!.reason, /needs root/);
	}
});

test("overlapping writers wait; disjoint ready work fills the spare slot", async t => {
	const { team, finish, titles } = fixture(t);
	const writer = (id: string) => ({ ...step(id), brief: { ...step(id).brief, profileName: "fixer",
		pathScope: { roots: ["src"], allowWrite: true, allowReadOutsideRoots: false } } });
	team.startPlan({ parallelism: 2, steps: [writer("a"), writer("b"), step("c"), step("d")] }, context);
	await flush();
	assert.deepEqual(titles(), ["a", "c"]);
	assert.match(team.planView()!.rows[1]!.reason, /owner w1/);
	await finish(0);
	assert.deepEqual(titles(), ["a", "c", "b"]);
	assert.equal(team.planView()!.busy, 2);
});

test("stop barriers are permanent even when a queued pump or a late settlement fires", async t => {
	for (const stop of ["solo", "restore", "dispose", "abort", "cancelAll", "queued"]) {
		const { team, transports } = fixture(t);
		const controller = new AbortController();
		team.startPlan({ parallelism: 1, steps: [step("a"), step("b")] }, context, controller.signal);
		if (stop !== "queued") await flush();
		if (stop === "solo") { team.setRoutingMode("solo"); team.setRoutingMode("team"); }
		else if (stop === "dispose") await team.dispose();
		else if (stop === "restore") team.restore(team.snapshot());
		else if (stop === "cancelAll") await team.cancelAllWorkers();
		else controller.abort();
		if (!["dispose", "cancelAll"].includes(stop)) transports[0]?.writeEvent({ type: "agent_settled" });
		await flush();
		assert.equal(transports.length, stop === "queued" ? 0 : 1, stop);
	}
});

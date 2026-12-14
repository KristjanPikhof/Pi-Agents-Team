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

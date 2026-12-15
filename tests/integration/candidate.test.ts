import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { TeamManager } from "../../src/control-plane/team-manager.js";
import { WorkerManager } from "../../src/runtime/worker-manager.js";
import { fixture } from "../control-plane/worktree-fixture.js";
import { MockWorkerHandle, MockWorkerTransport, waitForMicrotasks } from "../runtime/test-helpers.js";

// Also run unchanged against the archived baseline (see CONTRIBUTING.md).
test("matched simulation: scoped writers, replacement decision and retained cost", async t => {
	const { cwd } = fixture(t);
	const transports: MockWorkerTransport[] = [];
	const team = new TeamManager({ workerManager: new WorkerManager(() => {
		const transport = new MockWorkerTransport({ autoCompletePrompt: false });
		transports.push(transport);
		return new MockWorkerHandle(transport);
	}) });
	t.after(() => team.dispose());
	const launch = (file: string) => team.delegateTask({ title: `Fix ${file}`, goal: `Set ${file} to fixed`, cwd, profileName: "fixer",
		pathScope: { roots: [file], allowWrite: true, allowReadOutsideRoots: false } });
	const started = performance.now();
	const a = await launch("a");
	const b = await launch("b"); // first writer is still running
	let interventions = 0;
	try { await launch("a"); } catch (error) {
		assert.match(String(error), /overlap|conflict/i);
		interventions++; // operator defers the rejected duplicate
	}
	const first = transports[0]!;
	first.completePrompt("relay_question: Keep A?");
	await waitForMicrotasks();
	const wait = team.waitForTerminal([a.worker.workerId], { timeoutMs: 200 });
	first.completePrompt("relay_question: Keep B?");
	const wake = await wait;
	const missed = Number(wake.reason !== "relay_raised" || wake.newRelays?.[0]?.question !== "Keep B?");
	const pending = team.getWorkerStatus(a.worker.workerId)!.pendingRelayQuestions[0]!;
	assert.equal(pending.question, "Keep B?");
	await team.messageWorker(a.worker.workerId, "No, proceed with the fix", "steer", pending.relayId);
	interventions++; // answer after wake or manual status inspection on timeout
	if (missed) interventions++;
	let duplicateEdits = 0;
	const edited = new Set<string>();
	for (const transport of transports) {
		assert.equal(transport.commands.filter(c => c.type === "prompt").length, 1);
		const file = transport === transports[1] ? "b" : "a";
		if (edited.has(file)) duplicateEdits++;
		edited.add(file);
		writeFileSync(join(cwd, file), "fixed");
		transport.completePrompt("<final_answer>headline: fixed</final_answer>");
		transport.writeEvent({ type: "agent_settled" });
	}
	await waitForMicrotasks();
	await team.pingWorkers({ mode: "active" });
	const accepted = [a, b].filter(({ worker }, i) => team.getWorkerResult(worker.workerId)?.worker.status === "idle"
		&& readFileSync(join(cwd, i ? "b" : "a"), "utf8") === "fixed").length;
	const cost = team.aggregateUsage().costUsd;
	await team.pruneTerminalWorkers();
	await team.pruneTerminalWorkers();
	team.restore(team.snapshot());
	assert.equal(team.aggregateUsage().costUsd, cost);
	assert.equal(cost, transports.length * 0.01);
	assert.equal(accepted, 2);
	t.diagnostic(JSON.stringify({ simulation: true, interventions, duplicateEdits, missed, accepted, launches: transports.length,
		elapsedMs: Math.round(performance.now() - started), mockCost: cost, piCost: null }));
	if (typeof team.listWriteOwners === "function") {
		assert.equal(missed, 0);
		assert.equal(duplicateEdits, 0);
		assert.equal(transports.length, 2);
		assert.equal(interventions, 2);
	}
});

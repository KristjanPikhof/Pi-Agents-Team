import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { DEFAULT_TEAM_CONFIG } from "../../src/config.js";
import { TeamManager } from "../../src/control-plane/team-manager.js";
import { WorkerManager } from "../../src/runtime/worker-manager.js";
import { MockWorkerHandle, MockWorkerTransport, waitForMicrotasks } from "../runtime/test-helpers.js";

const ready = "implementation: ready\nchanged_files:\n- a\nverification: lint reported\nrisks: migration\nheadline: private detail";
function fixture(t: TestContext, approveCheck?: NonNullable<ConstructorParameters<typeof TeamManager>[0]>["approveCheck"]) {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "team-review-")));
	t.after(() => rmSync(cwd, { force: true, recursive: true }));
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd });
	git("init", "-q");
	const file = join(cwd, "a");
	writeFileSync(file, "original");
	git("add", "a");
	git("commit", "-qm", "initial");
	const transports: MockWorkerTransport[] = [];
	const runtime = new WorkerManager(() => {
		const transport = new MockWorkerTransport({ autoCompletePrompt: false });
		transports.push(transport);
		return new MockWorkerHandle(transport);
	});
	const config = structuredClone(DEFAULT_TEAM_CONFIG);
	config.profiles.find(p => p.name === "reviewer")!.name = "auditor";
	const team = new TeamManager({ workerManager: runtime, config, approveCheck });
	t.after(() => team.dispose());
	const request = { title: "Edit", goal: "Change a", profileName: "fixer", reviewerProfile: "auditor", cwd,
		pathScope: { roots: ["a"], allowWrite: true, allowReadOutsideRoots: false } };
	async function settle(index: number, answer: string, aborted = false) {
		const transport = transports[index]!;
		transport.completePrompt(`private transcript<final_answer>${answer}</final_answer>`);
		transport.writeEvent({ type: "agent_settled", aborted });
		await waitForMicrotasks();
	}
	const prompt = (index: number) => String(transports[index]?.commands.find(c => c.type === "prompt")?.message);
	return { team, request, runtime, file, transports, settle, prompt };
}

test("review waits for settlement, launches a fresh restricted configured role with scoped evidence only", async t => {
	const { team, request, transports, file, runtime, prompt } = fixture(t);
	await team.delegateTask(request);
	writeFileSync(file, "current");
	transports[0]!.completePrompt(`private transcript<final_answer>${ready}</final_answer>`);
	await waitForMicrotasks();
	assert.equal(transports.length, 1);
	transports[0]!.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();
	assert.equal(transports.length, 2);
	assert.equal(team.getWorkerStatus("w2")?.profileName, "auditor");
	assert.deepEqual(runtime.getLaunchSnapshot("w2")?.tools, ["read", "grep", "find", "ls"]);
	assert.equal(team.getWorkerStatus("w2")?.currentTask?.pathScope?.allowWrite, false);
	assert.match(prompt(1), /Change a[\s\S]*[a-f0-9]{64}[\s\S]*lint reported[\s\S]*migration/);
	assert.doesNotMatch(prompt(1), /private (transcript|detail)/);
});

test("missing, same or write-enabled reviewer fails before launch; ordinary work stays single-step", async t => {
	const { team, request, transports, settle } = fixture(t);
	for (const reviewerProfile of ["missing", "fixer"]) await assert.rejects(team.delegateTask({ ...request, reviewerProfile }), /read-only/);
	await team.delegateTask({ ...request, reviewerProfile: undefined });
	await settle(0, ready);
	assert.equal(transports.length, 1);
});

test("aborted, invalid, unscoped, unresolved or unobserved evidence cannot trigger review", async t => {
	const { team, request, transports, settle } = fixture(t);
	for (const [index, answer] of [ready, "done", ready.replace("- a", "- ../a"), ready + "\nrelay_question: decide?", ready].entries()) {
		await team.delegateTask({ ...request, requiredChecks: index === 4 ? ["test"] : [] });
		await settle(index, answer, index === 0);
		assert.equal(transports.length, index + 1);
	}
});

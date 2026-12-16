import assert from "node:assert/strict";
import { existsSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import test from "node:test";
import { TeamManager } from "../../src/control-plane/team-manager.js";
import { WorkerManager } from "../../src/runtime/worker-manager.js";
import { previewIsolatedTask } from "../../src/ui/isolated-task.js";
import { fixture } from "../control-plane/worktree-fixture.js";
import { MockWorkerHandle, MockWorkerTransport, waitForMicrotasks } from "../runtime/test-helpers.js";

const task = { title: "Inspect", goal: "Summarize the project", profileName: "reviewer" };

test("isolated task rejects a different directory and Quick checks before preview", () => {
	const team = { previewIsolation: () => assert.fail("unexpected preview"), startPlan: () => assert.fail("unexpected launch") };
	const context = { cwd: "session" };
	assert.throws(() => previewIsolatedTask(team, { ...task, cwd: "other" }, context), /session working directory/);
	assert.throws(() => previewIsolatedTask(team, { ...task, ...context, requiredChecks: ["test"] }, context), /Verified or remove/);
});

test("Verified keeps review inputs but not launch overrides", () => {
	const context = { cwd: "session" };
	const brief = { ...task, profileName: "fixer", reviewerProfile: "reviewer", requiredChecks: ["test"],
		taskClass: "code", acceptanceCriteria: ["works"], contextHints: ["docs"], skills: ["typescript"],
		pathScope: { roots: ["src"], allowWrite: true, allowReadOutsideRoots: false }, expectedOutput: "Report" };
	const request = { ...brief, ...context, model: "ignored", writeScopeOverride: "ignored" };
	previewIsolatedTask({
		previewIsolation(plan) {
			assert.deepEqual(plan, { parallelism: 1, steps: [{ id: "task", needs: [], brief }] });
			return { cwd: "checkout", source: context.cwd, base: "base" };
		},
		startPlan: () => assert.fail("unexpected launch"),
	}, request, context);
});

test("only a current, trusted confirmation launches a single task in the pinned worktree", async t => {
	const { cwd, context } = fixture(t);
	const request = { ...task, cwd, model: "ignored", writeScopeOverride: "ignored", projectTrusted: false };
	const runtime = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport({ autoCompletePrompt: false })));
	const team = new TeamManager({ workerManager: runtime });
	t.after(() => team.dispose());
	const preview = () => previewIsolatedTask(team, request, context);
	const untrusted = { ...context, projectTrusted: false };
	assert.throws(() => previewIsolatedTask(team, request, untrusted), /trusted/);
	const first = preview();
	assert.throws(() => first.start({ ...context, cwd: dirname(cwd) }), /directory changed/);
	assert.throws(() => first.start(untrusted), /trusted/);
	const stale = preview();
	const replacement = preview();
	assert.throws(() => stale.start(context), /again/);
	const current = preview();
	for (const draft of [first, stale, replacement, current]) assert.equal(existsSync(draft.cwd), false);
	assert.equal(team.planView(), undefined);
	assert.equal(runtime.listWorkers().length, 0);
	assert.equal(current.source, cwd);
	const pinned = current.cwd;
	assert.equal(dirname(dirname(pinned)), realpathSync.native(tmpdir()));
	current.cwd = cwd;
	current.start(context);
	t.after(() => rmSync(dirname(pinned), { force: true, recursive: true }));
	await waitForMicrotasks();
	assert.deepEqual(team.listWorktrees(), [{ cwd: pinned, source: cwd, base: current.base }]);
	assert.equal(runtime.listWorkers().length, 1);
	assert.equal(runtime.getLaunchSnapshot("w1")!.cwd, pinned);
});

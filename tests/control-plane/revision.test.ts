import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fingerprintRevision } from "../../src/control-plane/revision.js";
import { TeamManager } from "../../src/control-plane/team-manager.js";
import { WorkerManager } from "../../src/runtime/worker-manager.js";
import { MockWorkerHandle, MockWorkerTransport, waitForMicrotasks } from "../runtime/test-helpers.js";

function fixture(t: TestContext) {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "verification repo ")));
	t.after(() => rmSync(cwd, { force: true, recursive: true }));
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8" });
	git("init", "-q");
	mkdirSync(join(cwd, "src"));
	const file = join(cwd, "src", "a");
	writeFileSync(file, "first");
	git("add", "src");
	git("commit", "-qm", "initial");
	const task = {
		taskId: "t", profileName: "fixer", goal: "edit", title: "edit", cwd, requestedBy: "operator" as const,
		createdAt: 0, contextHints: [], pathScope: { roots: ["src"], allowWrite: true, allowReadOutsideRoots: false },
	};
	return { cwd, file, git, task, revision: () => fingerprintRevision(task) };
}

test("same HEAD covers staged bytes independently of worktree, deletions, additions and workspace identity", t => {
	const { revision, git, cwd, file } = fixture(t);
	const original = revision();
	assert.ok(original);
	assert.equal(revision(), original);
	assert.notEqual(fixture(t).revision(), original);
	writeFileSync(join(cwd, "unrelated"), "not scoped");
	assert.equal(revision(), original);
	writeFileSync(file, "other");
	const dirty = revision();
	assert.notEqual(dirty, original);
	git("add", "src");
	assert.notEqual(revision(), dirty);
	writeFileSync(file, "first");
	assert.notEqual(revision(), original);
	git("reset", "-q", "HEAD");
	assert.equal(revision(), original);
	rmSync(file);
	const deleted = revision();
	assert.ok(deleted && deleted !== original);
	git("add", "-u");
	assert.notEqual(revision(), deleted);
	const added = join(cwd, "src", "new file");
	const before = revision();
	writeFileSync(added, "untracked");
	assert.notEqual(revision(), before);
	rmSync(added);
	assert.equal(revision(), before);
	git("commit", "--allow-empty", "-qm", "other history");
	assert.notEqual(revision(), before);
});

test("scope aliases include physical contents; dangling links, escapes and non-repos fail closed", t => {
	const { cwd, revision, task } = fixture(t);
	const target = join(cwd, "other");
	const alias = join(cwd, "src", "alias");
	mkdirSync(target);
	symlinkSync(target, alias, "dir");
	const first = revision();
	assert.ok(first);
	writeFileSync(join(target, "new"), "changed");
	assert.notEqual(revision(), first);
	task.pathScope.roots = [join(alias, "new")];
	const nested = revision();
	assert.ok(nested);
	writeFileSync(join(target, "new"), "updated");
	assert.notEqual(revision(), nested);
	rmSync(target, { recursive: true });
	assert.equal(revision(), undefined);
	rmSync(alias);
	symlinkSync(tmpdir(), alias, "dir");
	assert.equal(revision(), undefined);
	rmSync(join(cwd, ".git"), { recursive: true });
	assert.equal(revision(), undefined);
});

async function settled(t: TestContext) {
	const repo = fixture(t);
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const workerManager = new WorkerManager(() => new MockWorkerHandle(transport));
	const team = new TeamManager({ workerManager });
	t.after(() => team.dispose());
	const { worker } = await team.delegateTask({ ...repo.task, requiredChecks: ["test"] });
	const settle = async () => {
		transport.completePrompt("<final_answer>headline: done\nverification: passed</final_answer>");
		transport.writeEvent({ type: "agent_settled" });
		await waitForMicrotasks();
	};
	await settle();
	return { ...repo, team, settle, id: worker.workerId, taskId: worker.currentTask!.taskId };
}

const pass = async () => [process.execPath, "-e", "process.exit(0)"];

test("returned tasks and registry reads cannot remove required checks on launch or reuse", async t => {
	const { task } = fixture(t);
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const team = new TeamManager({ workerManager: new WorkerManager(() => new MockWorkerHandle(transport)) });
	t.after(() => team.dispose());
	let reuseWorkerId: string | undefined;
	for (const required of ["original", "new"]) {
		const request = { ...task, requiredChecks: [required], reuseWorkerId };
		const result = await team.delegateTask(request);
		reuseWorkerId = result.worker.workerId;
		transport.completePrompt("<final_answer>headline: done</final_answer>");
		transport.writeEvent({ type: "agent_settled" });
		await waitForMicrotasks();
		request.requiredChecks.length = 0;
		result.task!.requiredChecks!.length = 0;
		result.worker.currentTask!.requiredChecks!.length = 0;
		team.getWorkerResult(reuseWorkerId)!.task!.requiredChecks!.length = 0;
		const evidence = await team.verifyWorker(reuseWorkerId, result.task!.taskId);
		assert.deepEqual(evidence?.checks, [{ required, status: "not-run" }]);
		assert.deepEqual(team.getWorkerResult(reuseWorkerId)?.task?.requiredChecks, [required]);
		assert.equal(team.currentVerification(evidence!), undefined);
	}
});

test("review, acceptance and handoff revalidate private evidence; a new prompt invalidates the run", async t => {
	const { team, id, taskId, file, settle } = await settled(t);
	assert.equal(await team.verifyWorker(id, "unrelated", pass), undefined);
	const claim = (await team.verifyWorker(id, taskId))!;
	assert.equal(claim.checks[0]?.status, "not-run");
	claim.checks[0]!.status = "pass";
	assert.equal(team.currentVerification(claim), undefined);
	const failed = (await team.verifyWorker(id, taskId, async () => [process.execPath, "-e", "process.exit(2)"]))!;
	assert.equal(failed.checks[0]?.status, "fail");
	assert.equal(team.currentVerification(failed), undefined);
	const ref = (await team.verifyWorker(id, taskId, pass))!;
	assert.equal(ref.checks[0]?.status, "pass");
	assert.deepEqual(team.currentVerification(ref), ref);
	assert.deepEqual(team.currentVerification(ref), ref);
	assert.equal(team.currentVerification({ ...ref, taskId: "other" }), undefined);
	assert.ok(!JSON.stringify(team.snapshot()).includes(ref.fingerprint));
	writeFileSync(file, "later");
	assert.equal(team.currentVerification(ref), undefined);
	writeFileSync(file, "first");
	assert.equal(team.currentVerification(ref), undefined);
	const retry = (await team.verifyWorker(id, taskId, pass))!;
	await team.messageWorker(id, "wake");
	await settle();
	assert.equal(team.currentVerification(retry), undefined);
	assert.notEqual((await team.verifyWorker(id, taskId))?.runId, ref.runId);
});

test("a retargeted launch cwd cannot mint evidence for another workspace, even after reuse", async t => {
	const first = fixture(t);
	const second = fixture(t);
	const alias = join(first.cwd, "alias");
	symlinkSync(first.cwd, alias, "dir");
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const team = new TeamManager({ workerManager: new WorkerManager(() => new MockWorkerHandle(transport)) });
	t.after(() => team.dispose());
	const request = { ...first.task, cwd: alias, requiredChecks: ["test"] };
	const launch = async (reuseWorkerId?: string) => {
		const { worker } = await team.delegateTask({ ...request, reuseWorkerId });
		transport.completePrompt("<final_answer>headline: done</final_answer>");
		transport.writeEvent({ type: "agent_settled" });
		await waitForMicrotasks();
		return worker;
	};
	const worker = await launch();
	const id = worker.workerId;
	const taskId = worker.currentTask!.taskId;
	const ref = (await team.verifyWorker(id, taskId, pass))!;
	assert.ok(team.currentVerification(ref));
	rmSync(alias);
	symlinkSync(second.cwd, alias, "dir");
	assert.equal(team.currentVerification(ref), undefined);
	let approvals = 0;
	const approve = async () => { approvals++; return pass(); };
	assert.equal(await team.verifyWorker(id, taskId, approve), undefined);
	const reused = await launch(id);
	assert.equal(await team.verifyWorker(id, reused.currentTask!.taskId, approve), undefined);
	assert.equal(approvals, 0);
});

test("a valid loose object stored under the wrong staged ID fails content verification", t => {
	const { git, cwd, file, revision } = fixture(t);
	const objectPath = (ref: string) => {
		const oid = git("rev-parse", ref).trim();
		return join(cwd, ".git", "objects", oid.slice(0, 2), oid.slice(2));
	};
	writeFileSync(file, "other");
	git("add", "src/a");
	assert.ok(revision());
	const staged = objectPath(":src/a");
	rmSync(staged);
	writeFileSync(staged, readFileSync(objectPath("HEAD:src/a")));
	assert.equal(revision(), undefined);
});

test("missing staged-only blobs revoke evidence without fetching from a promisor remote", async t => {
	const { team, id, taskId, cwd, file, git } = await settled(t);
	writeFileSync(file, "staged only");
	git("add", "src/a");
	writeFileSync(file, "first");
	const oid = git("rev-parse", ":src/a").trim();
	const path = join(cwd, ".git", "objects", oid.slice(0, 2), oid.slice(2));
	const source = fixture(t);
	writeFileSync(source.file, "staged only");
	source.git("add", "src/a");
	source.git("commit", "-qm", "remote blob");
	git("remote", "add", "origin", source.cwd);
	git("config", "remote.origin.promisor", "true");
	const ref = (await team.verifyWorker(id, taskId, pass))!;
	assert.ok(team.currentVerification(ref));
	rmSync(path);
	assert.equal(team.currentVerification(ref), undefined);
	assert.equal(await team.verifyWorker(id, taskId, pass), undefined);
	assert.throws(() => readFileSync(path), /ENOENT/);
	assert.equal(git("count-objects", "-v").match(/^packs: (\d+)/m)?.[1], "0");
});

test("staging alone during a passing check invalidates the run; missing Git metadata revokes an earlier result", async t => {
	const { team, id, taskId, cwd, file } = await settled(t);
	writeFileSync(file, "dirty");
	assert.equal(await team.verifyWorker(id, taskId, async () => [process.execPath, "-e",
		"require('node:child_process').execFileSync('git',['add','src/a'])"]), undefined);
	const ref = (await team.verifyWorker(id, taskId, pass))!;
	assert.ok(team.currentVerification(ref));
	rmSync(join(cwd, ".git"), { recursive: true });
	assert.equal(team.currentVerification(ref), undefined);
});

test("changes during approval prevent execution; changes during a passing check invalidate the observation", async t => {
	const { team, id, taskId, file } = await settled(t);
	const mutate = [process.execPath, "-e", "require('node:fs').writeFileSync('src/a','ran')"];
	assert.equal(await team.verifyWorker(id, taskId, async () => {
		writeFileSync(file, "changed");
		return mutate;
	}), undefined);
	assert.equal(readFileSync(file, "utf8"), "changed");
	assert.equal(await team.verifyWorker(id, taskId, async () => mutate), undefined);
	assert.equal(readFileSync(file, "utf8"), "ran");
});

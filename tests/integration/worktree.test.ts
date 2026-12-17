import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerTeamCommand } from "../../src/commands/team.js";
import { createTeamDashboardOverlayComponent } from "../../src/ui/overlay.js";
import { DEFAULT_TEAM_CONFIG } from "../../src/config.js";
import { TeamManager } from "../../src/control-plane/team-manager.js";
import { WorkerManager } from "../../src/runtime/worker-manager.js";
import { PlanPanel } from "../../src/ui/plan-panel.js";
import { themedPalette } from "../../src/ui/theme.js";
import { fixture } from "../control-plane/worktree-fixture.js";
import { MockWorkerHandle, MockWorkerTransport, waitForMicrotasks } from "../runtime/test-helpers.js";

function setup(t: TestContext) {
	const { cwd, context, git } = fixture(t);
	const transports: MockWorkerTransport[] = [];
	const runtime = new WorkerManager(() => {
		const transport = new MockWorkerTransport({ autoCompletePrompt: false });
		transports.push(transport);
		return new MockWorkerHandle(transport);
	});
	const config = structuredClone(DEFAULT_TEAM_CONFIG);
	const pathScope = { roots: [join(cwd, "a")], allowWrite: true, allowReadOutsideRoots: false };
	config.profiles.find(p => p.name === "fixer")!.pathScope = pathScope;
	const team = new TeamManager({ workerManager: runtime, config });
	t.after(() => team.dispose());
	const read = { title: "Inspect", goal: "Read a", profileName: "reviewer", expectedOutput: "Summary" };
	const brief = { ...read, profileName: "fixer", reviewerProfile: "reviewer", pathScope };
	const plan = { parallelism: 1, steps: [{ id: "write", needs: [], brief }, { id: "after", needs: ["write"], brief: read }] };
	const settle = async (index: number, answer: string) => {
		transports[index]!.completePrompt(`<final_answer>${answer}</final_answer>`);
		transports[index]!.writeEvent({ type: "agent_settled" });
		await waitForMicrotasks();
	};
	return { team, runtime, transports, plan, context, git, settle };
}

test("isolated plan confirmation is bound to the preview and refuses failures before spawn", async t => {
	const { team, plan, context, transports } = setup(t);
	const draft = team.previewIsolation(plan, context);
	assert.throws(() => team.startPlan(plan, context, undefined, "different"), /again/);
	assert.equal(existsSync(draft.cwd), false);
	const next = team.previewIsolation(plan, context);
	writeFileSync(join(context.cwd, "a"), "preserve");
	assert.throws(() => team.startPlan(plan, context, undefined, next.cwd), /clean/);
	assert.equal(existsSync(next.cwd), false);
	await waitForMicrotasks();
	assert.equal(transports.length, 0);
});

for (const source of ["plan", "template"]) test(`${source} panel confirms one detached workspace for review, repair, recheck and gated successor`, async t => {
	const { team, plan, runtime, context, git, settle, transports } = setup(t);
	let started = false;
	if (source === "template") {
		const relative = structuredClone(plan);
		relative.steps[0]!.brief.pathScope!.roots = ["a"];
		team.config.templates = [{ name: "review", inputs: {}, workspace: "worktree", plan: relative }];
	}
	const panel = new PlanPanel(team, () => context, value => { started = value; }, source === "plan" ? plan : undefined, undefined, team.config.templates);
	const render = () => panel.render(140, 30, themedPalette()).join("\n");
	if (source === "template") await panel.handleInput("\x14");
	await panel.handleInput("\r");
	if (source === "template") {
		assert.match(render(), /allow review/);
		await panel.handleInput("v");
		assert.match(render(), /required isolation/);
		await panel.handleInput("y");
		assert.equal(started, false);
		render(); await panel.handleInput("v");
	}
	assert.match(render(), /isolat/);
	await panel.handleInput("i");
	await panel.handleInput("I");
	assert.equal(started, false);
	assert.match(render(), /Detached at/);
	await panel.handleInput("y");
	assert.equal(started, false);
	await panel.handleInput("I");
	await waitForMicrotasks();
	assert.equal(started, true, render());
	const cwd = runtime.getLaunchSnapshot("w1")!.cwd;
	assert.notEqual(cwd, context.cwd);
	t.after(() => rmSync(dirname(cwd), { recursive: true, force: true }));
	assert.ok(team.ownsCheckWorkspace(context.cwd, cwd));
	assert.deepEqual(team.getWorkerStatus("w1")?.currentTask?.pathScope?.roots, [join(cwd, "a")]);
	const ready = "implementation: ready\nchanged_files:\n- a\nverification: lint\nrisks: low\nheadline: changed";
	for (const index of [0, 2]) {
		const content = `isolated-${index}`;
		writeFileSync(join(cwd, "a"), content);
		await settle(index, ready);
		assert.equal(transports.length, index + 2);
		assert.equal(team.planView()!.rows[1]?.reason, "needs write");
		const proof = String(transports[index + 1]!.commands.find(c => c.type === "prompt")?.message);
		assert.ok(proof.includes(content));
		await settle(index + 1, JSON.stringify(["review-v1", proof.match(/[a-f0-9]{64}/)?.[0], index ? "approve" : "block", ["a"], "checked", index ? [] : ["repair"]]));
	}
	assert.equal(team.planView()!.rows[0]?.reason, "accepted");
	assert.equal(transports.length, 5);
	for (let i = 1; i <= 5; i++) {
		const launch = runtime.getLaunchSnapshot(`w${i}`)!;
		assert.equal(launch.cwd, cwd);
		assert.equal(launch.projectTrust, "no-approve");
	}
	await assert.rejects(team.delegateTask({ ...plan.steps[1]!.brief, cwd: context.cwd, reuseWorkerId: "w2" }), /isolated/);
	assert.equal(readFileSync(join(context.cwd, "a"), "utf8"), "base\n");
	assert.equal(git(context.cwd, "status", "--porcelain"), "");
});

async function isolated(t: TestContext) {
	const session = setup(t);
	const { team, context, plan } = session;
	const single = { ...plan, steps: plan.steps.slice(0, 1) };
	const tree = team.previewIsolation(single, context);
	t.after(() => rmSync(dirname(tree.cwd), { recursive: true, force: true }));
	team.startPlan(single, context, undefined, tree.cwd);
	await waitForMicrotasks();
	return { ...session, tree };
}

test("accepted isolated edit requires manual integration and source verification before removal", async t => {
	const { team, tree, context, git, transports, settle } = await isolated(t);
	writeFileSync(join(tree.cwd, "a"), "fixed\n");
	await settle(0, "implementation: ready\nchanged_files:\n- a\nverification: inspected\nrisks: low\nheadline: fixed");
	const prompt = String(transports[1]!.commands.find(c => c.type === "prompt")?.message);
	await settle(1, JSON.stringify(["review-v1", prompt.match(/[a-f0-9]{64}/)?.[0], "approve", ["a"], "checked", []]));
	assert.equal(team.reviewReceipt("w1")?.state, "accepted");
	assert.equal(git(context.cwd, "show", "HEAD:a"), "base");
	git(tree.cwd, "commit", "-qam", "fix");
	const revision = git(tree.cwd, "rev-parse", "HEAD");
	await team.pruneTerminalWorkers();
	assert.throws(() => team.removeWorktree(tree.cwd, context, true), /Unintegrated/);
	git(context.cwd, "merge", "--ff-only", revision);
	assert.equal(git(context.cwd, "rev-parse", "HEAD"), revision);
	assert.equal(readFileSync(join(context.cwd, "a"), "utf8").trim(), "fixed");
	team.removeWorktree(tree.cwd, context, true);
	assert.equal(existsSync(tree.cwd), false);
});

test("Inspect and /team worktrees expose the live base; active and unconfirmed cleanup refuse", async t => {
	const { team, tree, context, git } = await isolated(t);
	const overlay = createTeamDashboardOverlayComponent({ terminal: { rows: 50, columns: 120 } }, team, team.snapshot(), () => {}, { initialWorkerId: "w1" });
	t.after(() => overlay.dispose());
	overlay.handleInput("2");
	const rendered = overlay.render(120).join("\n");
	assert.ok(rendered.includes(tree.base), rendered);
	assert.match(rendered, /Isolated worktree/);
	assert.throws(() => team.removeWorktree(tree.cwd, context, true), /prune/);
	await team.cancelWorker("w1");
	await team.pruneTerminalWorkers();
	assert.throws(() => team.removeWorktree(tree.cwd, context, false), /Confirm/);
	let run!: (args: string, ctx: ExtensionContext) => Promise<void>;
	registerTeamCommand({ registerCommand: (_name: string, spec: { handler: typeof run }) => { run = spec.handler; } } as unknown as ExtensionAPI,
		{ teamManager: team, launchDefaults: () => context, emitText: () => assert.fail() });
	const messages: string[] = [];
	for (const confirm of [false, true]) {
		await run("worktrees", { cwd: context.cwd, hasUI: true, mode: "tui", ui: {
			select: async (_title: string, choices: string[]) => choices[0],
			confirm: async (_title: string, text: string) => { assert.ok(text.includes(tree.base)); return confirm; },
			notify: (message: string) => messages.push(message),
		} } as unknown as ExtensionContext);
		assert.equal(existsSync(tree.cwd), !confirm, messages.join("\n"));
	}
	assert.deepEqual(team.listWorktrees(), []);
	assert.equal(git(context.cwd, "rev-parse", "HEAD"), tree.base);
	assert.equal(git(context.cwd, "status", "--porcelain"), "");
});

test("a pending writer targeting the preview destination blocks worktree creation", async t => {
	const { team, context, plan } = setup(t);
	delete team.config.profiles.find(profile => profile.name === "fixer")!.pathScope;
	const draft = team.previewIsolation(plan, context);
	t.after(() => rmSync(dirname(draft.cwd), { recursive: true, force: true }));
	const writer = team.delegateTask({ title: "Pending", goal: "Edit", profileName: "fixer", cwd: context.cwd,
		pathScope: { roots: [join(draft.cwd, "future")], allowWrite: true, allowReadOutsideRoots: false } });
	assert.equal(team.listWriteOwners().length, 1);
	assert.throws(() => team.startPlan(plan, context, undefined, draft.cwd), /overlapping/);
	assert.equal(existsSync(draft.cwd), false);
	await writer;
});

test("owned checkout rejects standalone, nested, aliased and scoped access outside the confirmed plan", async t => {
	const { team, tree, context, plan, transports } = await isolated(t);
	await team.cancelWorker("w1");
	await team.pruneTerminalWorkers();
	const nested = join(tree.cwd, "nested");
	mkdirSync(nested);
	const alias = join(context.cwd, "alias");
	symlinkSync(tree.cwd, alias, "junction");
	const read = plan.steps[1]!.brief;
	for (const cwd of [`${tree.cwd}/`, nested, alias, join(alias, "nested")]) {
		await assert.rejects(team.delegateTask({ ...read, cwd }), /reserved/);
		assert.throws(() => team.startPlan({ parallelism: 1, steps: [{ id: "read", needs: [], brief: read }] }, { cwd }), /reserved/);
	}
	await assert.rejects(team.delegateTask({ ...read, cwd: context.cwd, pathScope: {
		roots: [join(alias, "a")], allowWrite: false, allowReadOutsideRoots: false,
	} }), /reserved/);
	assert.equal(transports.length, 1);
});

test("cleanup checks running worker directories including descendants and aliases", async t => {
	const { team, runtime, tree, context, plan } = await isolated(t);
	await team.cancelWorker("w1");
	await team.pruneTerminalWorkers();
	const alias = join(context.cwd, "alias");
	symlinkSync(tree.cwd, alias, "junction");
	mkdirSync(join(tree.cwd, "nested"));
	const read = plan.steps[1]!.brief;
	for (const cwd of [`${tree.cwd}/`, join(tree.cwd, "nested"), join(alias, "nested")]) {
		const task = { ...read, cwd, taskId: "external", requestedBy: "orchestrator" as const, contextHints: [], createdAt: Date.now() };
		await runtime.launchWorker({ workerId: "other", profileName: "reviewer", task, cwd, tools: ["read"], extensionMode: "worker-minimal" });
		await runtime.promptWorker("other", "read");
		assert.throws(() => team.removeWorktree(tree.cwd, context, true), /prune/);
		assert.ok(existsSync(tree.cwd));
		await runtime.removeWorker("other");
	}
});

test("cleanup rechecks physical scope after a live worker's alias moves", async t => {
	const { team, tree, context, plan } = await isolated(t);
	await team.cancelWorker("w1");
	await team.pruneTerminalWorkers();
	const read = plan.steps[1]!.brief;
	const link = join(context.cwd, "scope");
	symlinkSync(context.cwd, link, "junction");
	await team.delegateTask({ ...read, cwd: context.cwd, pathScope: { roots: [link], allowWrite: false, allowReadOutsideRoots: false } });
	rmSync(link);
	symlinkSync(tree.cwd, link, "junction");
	assert.throws(() => team.removeWorktree(tree.cwd, context, true), /prune/);
	assert.ok(existsSync(tree.cwd));
});

test("dirty and unintegrated work survives cancellation, prune, restore and shutdown without adoption", async t => {
	const { team, tree, context, git } = await isolated(t);
	const file = join(tree.cwd, "a");
	writeFileSync(file, "important");
	await team.cancelWorker("w1");
	await team.pruneTerminalWorkers();
	assert.throws(() => team.removeWorktree(tree.cwd, context, true), /dirty/);
	git(tree.cwd, "commit", "-qam", "isolated");
	assert.throws(() => team.removeWorktree(tree.cwd, context, true), /Unintegrated/);
	writeFileSync(file, "preserve me");
	team.restore(team.snapshot());
	assert.deepEqual(team.listWorktrees(), []);
	assert.throws(() => team.removeWorktree(tree.cwd, context, true), /owned/);
	await team.dispose();
	assert.equal(readFileSync(file, "utf8"), "preserve me");
	assert.ok(git(context.cwd, "worktree", "list", "--porcelain").includes(tree.cwd));
	assert.equal(git(context.cwd, "rev-parse", "HEAD"), tree.base);
	assert.equal(git(context.cwd, "status", "--porcelain"), "");
});

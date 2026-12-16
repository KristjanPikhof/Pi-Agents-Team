import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { DEFAULT_TEAM_CONFIG } from "../../src/config.js";
import { TeamManager } from "../../src/control-plane/team-manager.js";
import { WorkerManager } from "../../src/runtime/worker-manager.js";
import { createTeamDashboardOverlayComponent } from "../../src/ui/overlay.js";
import { fixture } from "../control-plane/worktree-fixture.js";
import { MockWorkerHandle, MockWorkerTransport, waitForMicrotasks } from "../runtime/test-helpers.js";

function dashboard(t: TestContext, config = structuredClone(DEFAULT_TEAM_CONFIG)) {
	const { cwd, git } = fixture(t);
	const defaults = { projectTrusted: true, projectTrustRoot: cwd, orchestratorModel: "demo/one" };
	const transports: MockWorkerTransport[] = [];
	const runtime = new WorkerManager(() => {
		const transport = new MockWorkerTransport({ autoCompletePrompt: false });
		transports.push(transport);
		return new MockWorkerHandle(transport);
	});
	const team = new TeamManager({ workerManager: runtime, config });
	const terminal = { columns: 112, rows: 36 };
	const overlay = createTeamDashboardOverlayComponent({ terminal }, team, team.snapshot(), () => {}, { cwd, launchDefaults: () => defaults });
	t.after(async () => {
		overlay.dispose();
		const trees = team.listWorktrees();
		await team.dispose();
		for (const tree of trees) rmSync(dirname(tree.cwd), { recursive: true, force: true });
	});
	function screen() {
		const lines = overlay.render(terminal.columns);
		assert.ok(lines.every(row => visibleWidth(row) <= terminal.columns));
		assert.ok(lines.length <= terminal.rows * 0.9);
		return stripVTControlCharacters(lines.join("\n"));
	}
	const send = (...keys: string[]) => { for (const key of keys) overlay.handleInput(key); };
	return { team, runtime, transports, terminal, defaults, cwd, git, screen, send };
}

for (const isolated of [false, true]) for (const verified of [false, true]) {
	test(`new task: ${verified ? "Verified" : "Quick"} in ${isolated ? "a separate worktree" : "the session checkout"}`, async t => {
		const { cwd, git, send, screen, team, transports, runtime } = dashboard(t);
		send("n", "Edit ./a");
		if (isolated || verified) send("\t");
		if (verified) send(" ");
		if (isolated) send("\t", " ");
		assert.doesNotMatch(screen(), /Criterion|Context|Directory/);
		const confirm = isolated ? "I" : "y";
		send("\r", confirm); // no launch before the preview was drawn
		const preview = screen();
		assert.match(preview, /Agent: fixer[\s\S]*Suggested edits[\s\S]*File: "a"/);
		if (verified) assert.match(preview, /Verified[\s\S]*review: reviewer[\s\S]*including deletions[\s\S]*one scoped repair/);
		else assert.doesNotMatch(preview, /review:|repair/);
		if (isolated) {
			assert.ok(preview.includes(git(cwd, "rev-parse", "HEAD")));
			assert.match(preview, /New checkout:[\s\S]*No automatic merge[\s\S]*\[I\]/);
		}
		send(isolated ? "y" : "I", `\x1b[200~${confirm}\x1b[201~`);
		assert.equal(team.listWorktrees().length, 0);
		assert.equal(transports.length, 0);
		send(confirm);
		await waitForMicrotasks();
		assert.equal(transports.length, 1, screen());
		const target = runtime.getLaunchSnapshot("w1")!.cwd;
		assert.equal(target !== cwd, isolated);
		if (isolated) assert.ok(preview.replaceAll("\n", "").includes(JSON.stringify(target)));
		assert.equal(runtime.getLaunchSnapshot("w1")!.model, "demo/one");
		assert.deepEqual(team.listWriteOwners()[0]?.roots, [join(target, "a")]);
		writeFileSync(join(target, "a"), "updated");
		transports[0]!.completePrompt("<final_answer>implementation: ready\ndeliverable: ready\nchanged_files:\n- a\nverification: inspected\nrisks: low\nheadline: changed</final_answer>");
		transports[0]!.writeEvent({ type: "agent_settled" });
		await waitForMicrotasks();
		assert.equal(transports.length, verified ? 2 : 1);
		if (verified) {
			assert.equal(team.getWorkerStatus("w2")?.profileName, "reviewer");
			assert.equal(runtime.getLaunchSnapshot("w2")!.cwd, target);
		}
		if (isolated) assert.equal(readFileSync(join(cwd, "a"), "utf8"), "base\n");
	});
}

test("small screens require seeing all edit paths, including after a resize", async t => {
	const { terminal, send, screen, team, transports } = dashboard(t);
	send("n", "Edit ./a", "\r");
	assert.match(screen(), /Approve edits/);
	terminal.columns = 32;
	terminal.rows = 10;
	assert.match(screen(), /Review before launch/);
	send("y");
	assert.equal(team.listWorkers().length, 0);
	const frames = [];
	for (let i = 0; i < 30; i++) {
		frames.push(screen());
		if (frames.at(-1)?.includes("[y]")) break;
		send("\x1b[B");
	}
	assert.match(frames.join("\n"), /File: "a"/);
	send("y");
	await waitForMicrotasks();
	assert.equal(transports.length, 1);
});

test("a manual path replaces a suggestion and survives edits and a changed model", async t => {
	const { defaults, send, screen, cwd, team, transports } = dashboard(t);
	send("n", "Edit ./a", "\r");
	assert.match(screen(), /Suggested edits/);
	send("p", "\x15", "docs", "\r");
	assert.match(screen(), /Allowed edits[\s\S]*New path: "docs"/);
	defaults.orchestratorModel = "demo/two";
	send("y");
	await waitForMicrotasks();
	assert.equal(transports.length, 0);
	assert.match(screen(), /Model changed/);
	send("\r");
	assert.match(screen(), /demo\/two[\s\S]*New path: "docs"/);
	send("y");
	await waitForMicrotasks();
	assert.deepEqual(team.listWriteOwners()[0]?.roots, [join(cwd, "docs")]);
});

test("clearing a suggested path never restores it and file-to-folder changes require a fresh preview", async t => {
	const { send, screen, cwd, transports } = dashboard(t);
	send("n", "Fix ./a", "\r", "p", "\x15", "\r");
	assert.match(screen(), /What can the agent edit/);
	send("a", "\r");
	assert.match(screen(), /File: "a"/);
	rmSync(join(cwd, "a"));
	mkdirSync(join(cwd, "a"));
	send("y");
	await waitForMicrotasks();
	assert.equal(transports.length, 0);
	assert.match(screen(), /Edit paths changed/);
	send("\r");
	assert.match(screen(), /Folder: "a"/);
});

test("no reviewer or lost trust never turns Verified or isolation into a normal launch", async t => {
	const config = structuredClone(DEFAULT_TEAM_CONFIG);
	config.profiles = config.profiles.filter(p => p.writePolicy === "scoped-write");
	const { defaults, send, screen, team, transports } = dashboard(t, config);
	send("n", "Edit ./a", "\t", " ", "\r");
	assert.match(screen(), /Verified needs a read-only reviewer/);
	send("\x1b", "n", "Edit ./a", "\t", "\t", " ", "\r");
	const preview = screen();
	const quoted = preview.replaceAll("\n", "").match(/New checkout:\s*("[^"]+")/)?.[1];
	assert.ok(quoted, preview);
	const destination = JSON.parse(quoted);
	defaults.projectTrusted = false;
	send("I");
	await waitForMicrotasks();
	assert.match(screen(), /trusted source/);
	assert.equal(existsSync(destination), false);
	assert.equal(team.listWorktrees().length, 0);
	assert.equal(transports.length, 0);
});

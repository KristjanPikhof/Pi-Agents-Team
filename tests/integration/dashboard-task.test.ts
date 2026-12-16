import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { TeamManager } from "../../src/control-plane/team-manager.js";
import { WorkerManager } from "../../src/runtime/worker-manager.js";
import { createTeamDashboardOverlayComponent } from "../../src/ui/overlay.js";
import { fixture } from "../control-plane/worktree-fixture.js";
import { MockWorkerHandle, MockWorkerTransport, waitForMicrotasks } from "../runtime/test-helpers.js";

test("offline dashboard: compose, settle and inspect a scoped task at 56 and 112 columns", async t => {
	const { cwd, git } = fixture(t);
	const transport = new MockWorkerTransport({ autoCompletePrompt: false });
	const team = new TeamManager({ workerManager: new WorkerManager(() => new MockWorkerHandle(transport)) });
	t.after(() => team.dispose());
	const terminal = { rows: 40, columns: 56 };
	const overlay = createTeamDashboardOverlayComponent({ terminal }, team, team.snapshot(), () => {}, { cwd });
	t.after(() => overlay.dispose());
	const screen = () => {
		const rows = overlay.render(terminal.columns);
		assert.ok(rows.every(row => visibleWidth(row) <= terminal.columns));
		assert.ok(rows.length <= terminal.rows * 0.9);
		return stripVTControlCharacters(rows.join("\n"));
	};
	const key = (input: string) => overlay.handleInput(input);
	key("n");
	assert.match(screen(), /What should the agent do\?[\s\S]*Quick/);
	key("Fix a");
	key("\r");
	assert.match(screen(), /What can the agent edit/);
	for (const input of ["a", "\t", " ", "\t", "a contains fixed", "\t", "read a", "\r"]) key(input);
	assert.match(screen(), /Agent: fixer[\s\S]*File: "a"[\s\S]*Criterion: a contains fixed[\s\S]*Check: read a/);
	assert.equal(team.listWorkers().length, 0);
	key("y");
	await waitForMicrotasks();
	assert.equal(team.listWorkers().length, 1);
	assert.deepEqual(team.listWriteOwners()[0]?.roots, [join(cwd, "a")]);
	writeFileSync(join(cwd, "a"), "fixed\n");
	transport.completePrompt("<final_answer>headline: scoped fix\nchanged_files:\n- a\nverification: read a</final_answer>");
	assert.equal(team.getWorkerStatus("w1")?.status, "running");
	transport.writeEvent({ type: "agent_settled" });
	await waitForMicrotasks();
	assert.equal(team.getWorkerResult("w1")?.worker.status, "idle");
	assert.deepEqual(team.listWriteOwners(), []);
	assert.equal(git(cwd, "diff", "--name-only"), "a");
	assert.equal(readFileSync(join(cwd, "a"), "utf8"), "fixed\n");
	for (const width of [56, 112]) {
		terminal.columns = width;
		for (const [number, label] of ["Workers", "Inspect", "Console", "Cost"].entries()) {
			key(String(number + 1));
			const view = screen();
			assert.ok(view.includes(`[${number + 1} ${label}]`), view);
			if (label === "Inspect") {
				assert.match(view, /scoped fix/);
				key("\r"); key("G");
				assert.match(screen(), /Acceptance criteria:[\s\S]*a contains fixed[\s\S]*Required checks:[\s\S]*read a/);
				key("\r");
			}
			if (label === "Console") {
				key("r");
				assert.match(screen(), /raw/i);
				key("r");
			}
		}
		t.diagnostic(`${width} columns: Workers, Inspect result, Console Activity/Raw, Cost; within row and width budgets`);
	}
});

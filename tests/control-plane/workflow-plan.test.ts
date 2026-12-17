import assert from "node:assert/strict";
import test from "node:test";
import { TeamManager } from "../../src/control-plane/team-manager.js";
import { readySteps } from "../../src/control-plane/workflow-plan.js";
import { WorkerManager } from "../../src/runtime/worker-manager.js";

const brief = { title: "Inspect", goal: "Read sources", expectedOutput: "Findings", profileName: "reviewer" };
const step = (id: string, ...needs: string[]) => ({ id, needs, brief });

test("logical diamond has stable waves even when join is declared first", () => {
	const input = { parallelism: 2, steps: [step("join", "b", "a"), step("b", "root"), step("root"), step("a", "root")] };
	const { steps } = new TeamManager().validatePlan(input, process.cwd());
	input.steps.reverse();
	const wave = (...done: string[]) => readySteps(steps, new Set(done)).map(s => s.id);
	assert.deepEqual(wave(), ["root"]);
	assert.deepEqual(wave("root"), ["b", "a"]);
	assert.deepEqual(wave("root", "a"), ["b"]);
	assert.deepEqual(wave("b", "a", "root"), ["join"]);
});

test("reject malformed graphs and unsafe late briefs before allocating anything", () => {
	let launches = 0;
	const team = new TeamManager({ workerManager: new WorkerManager(() => { launches++; throw new Error("unexpected"); }) });
	const root = step("root");
	const invalid = [[], Array.from({ length: 17 }, (_, i) => step(`s${i}`)), [root, root], [step(" ")], [root, step("x", "missing")],
		[root, step("x", "x")], [root, step("x", "y"), step("y", "x")], [root, step("x", "root", "root"), step("y")],
		...[{ title: "" }, { goal: "x".repeat(32768) }, { profileName: "unknown" }, { profileName: "fixer" }, { expectedOutput: " " },
			{ reviewerProfile: "reviewer" }, { requiredChecks: ["check"] }, { skills: [""] }, { writeScopeOverride: "x" }, { cwd: "/" },
			{ pathScope: { roots: ["."], allowReadOutsideRoots: false, allowWrite: true } }].map(patch => [root, { ...step("x", "root"), brief: { ...brief, ...patch } }])];
	for (const steps of invalid) assert.throws(() => team.validatePlan({ steps, parallelism: 1 }, process.cwd()));
	for (const parallelism of [0, 1.2, 5, Infinity, NaN]) assert.throws(() => team.validatePlan({ steps: [root], parallelism }, process.cwd()));
	assert.deepEqual(team.listWorkers(), []);
	assert.equal(launches, 0);
});

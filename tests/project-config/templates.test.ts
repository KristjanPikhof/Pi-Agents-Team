import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { expandTemplate } from "../../src/control-plane/workflow-template.js";
import { loadActiveTeamConfig } from "../../src/project-config/loader.js";

const brief = { title: "Update", goal: "Fix {{unit}}", profileName: "fixer", reviewerProfile: "reviewer", expectedOutput: "Patch",
	requiredChecks: ["unit tests"], pathScope: { roots: ["src/{{unit}}"], allowWrite: true, allowReadOutsideRoots: false } };
const step = { id: "fix", needs: [], brief };
const template = { name: "update", workspace: "session", inputs: { unit: "parser" }, plan: { parallelism: 1, steps: [step] } };
function fixture(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "templates-"));
	t.after(() => rmSync(cwd, { force: true, recursive: true }));
	mkdirSync(join(cwd, ".pi/agent"), { recursive: true });
	const globalConfigPath = join(cwd, "global.json");
	writeFileSync(globalConfigPath, JSON.stringify({ schemaVersion: 4, templates: [template] }));
	return { cwd, load: (templates: unknown[], projectConfigTrusted = true) => {
		writeFileSync(join(cwd, ".pi/agent/agents-team.json"), JSON.stringify({ schemaVersion: 4, templates }));
		return loadActiveTeamConfig({ cwd, globalConfigPath, projectConfigTrusted });
	} };
}

test("only the winning trusted file supplies deterministic template defaults; inputs cannot inject paths or expressions", t => {
	const { cwd, load } = fixture(t);
	assert.deepEqual(load([]).config.templates, []);
	const { templates, profiles } = load([{ name: "broken" }], false).config;
	assert.deepEqual(templates, [template]);
	const expand = (values: unknown) => expandTemplate(templates![0]!, values, profiles, cwd);
	const plan = expand({ unit: "lexer" });
	assert.equal(plan.steps[0]!.brief.goal, "Fix lexer");
	assert.deepEqual(plan.steps[0]!.brief.pathScope?.roots, ["src/lexer"]);
	assert.deepEqual(expand({ unit: "lexer" }), plan);
	assert.deepEqual(templates, [template]);
	for (const value of ["", "..", "../x", "/x", "a\\b", "$(id)", "`id`", "{{unit}}", "x".repeat(257), "a\nb"]) assert.throws(() => expand({ unit: value }));
	for (const values of [{}, { ...template.inputs, other: "x" }, null, []]) assert.throws(() => expand(values));
});

test("mixed substitutions count the actual serialized result regardless of expansion order", t => {
	const { cwd, load } = fixture(t);
	const inputs = { grow: "x".repeat(252), unit: "a" };
	const mixed = { ...brief, title: "{{grow}}", goal: "{{unit}}".repeat(56) };
	const plan = { parallelism: 1, steps: [{ ...step, brief: mixed }] };
	mixed.goal += "p".repeat(32645 - JSON.stringify(plan).length);
	const definition = { ...template, inputs, plan };
	const loaded = load([definition]);
	assert.equal(loaded.delegationEnabled, true);
	const expand = (values: unknown) => expandTemplate(loaded.config.templates![0]!, values, loaded.config.profiles, cwd);
	assert.equal(JSON.stringify(expand(inputs)).length, 32490);
	// Quotes count twice in JSON. The extra unit character occurs 57 times.
	const boundary = { grow: '"'.repeat(236) + "x", unit: "ab" };
	assert.equal(JSON.stringify(expand(boundary)).length, 32768);
	const oversized = { ...boundary, grow: boundary.grow + "x" };
	assert.throws(() => expand(oversized), /oversized expansion/);
	assert.equal(load([{ ...definition, inputs: oversized }]).delegationEnabled, false);
	mixed.goal = "{{grow}}".repeat(200);
	assert.throws(() => expandTemplate({ ...loaded.config.templates![0]!, plan }, inputs, loaded.config.profiles, cwd), /Expanded plan too large/);
});

test("invalid project templates fail closed without global fallback", t => {
	const { load } = fixture(t);
	for (const templates of [[template, template], [{ ...template, autoLaunch: true }], [{ ...template, inputs: { "bad.name": "x" } }],
		[{ ...template, plan: { parallelism: 1, steps: [{ ...step, needs: ["missing"] }] } }],
		...[{ skills: ["extra"] }, { model: "other" }, { tools: ["bash"] }, { profileName: "unknown" }, { profileName: "explorer" },
			{ reviewerProfile: "fixer" }, { goal: "{{missing}}" }, { goal: "${HOME}" }, { requiredChecks: ["{{unit}}"] },
			{ pathScope: { ...brief.pathScope, allowReadOutsideRoots: true } }, { pathScope: { ...brief.pathScope, roots: ["../outside"] } }]
			.map(patch => [{ ...template, plan: { parallelism: 1, steps: [{ ...step, brief: { ...brief, ...patch } }] } }])]) {
		const result = load(templates);
		assert.equal(result.delegationEnabled, false, JSON.stringify(templates));
		assert.equal(result.config.templates, undefined);
	}
});

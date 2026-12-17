import assert from "node:assert/strict";
import { statSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import test from "node:test";
import { DEFAULT_TEAM_CONFIG } from "../../src/config";
import { resolveProfile } from "../../src/profiles/loader";
import { resolvePathScope } from "../../src/safety/launch-policy";
import { isPathScopeNarrowerOrEqual, isPathWithinProjectRoot, normalizePathScope, writeRoots } from "../../src/safety/path-scope";
import { TaskRegistry } from "../../src/control-plane/task-registry";

const scope = (...roots: string[]) => ({ roots, allowWrite: true, allowReadOutsideRoots: false });

test("explicit home scopes normalize before authorization and write conflict checks", t => {
	const home = mkdtempSync(join(tmpdir(), "scope-home-"));
	const key = process.platform === "win32" ? "USERPROFILE" : "HOME";
	const previous = process.env[key];
	t.after(() => {
		if (previous === undefined) delete process.env[key];
		else process.env[key] = previous;
		rmSync(home, { force: true, recursive: true });
	});
	process.env[key] = home;
	const cwd = join(home, "project");
	mkdirSync(cwd);
	const file = join(home, "docs/file");
	assert.deepEqual(normalizePathScope(scope("~", "~/docs/file", file, "src/../lib", "./~/literal"), cwd),
		scope(home, file, join(cwd, "lib"), join(cwd, "~/literal")));
	assert.deepEqual(writeRoots(scope("~/docs/file"), cwd), writeRoots(scope(file), cwd));
	assert.equal(isPathScopeNarrowerOrEqual(scope("~/docs/file"), scope("~/docs"), cwd), true);
	assert.throws(() => normalizePathScope(scope("~other/docs"), cwd), /unsupported/i);

	const request = { cwd, profile: resolveProfile("fixer"), pathScope: scope("~/docs/file") };
	const safety = { ...DEFAULT_TEAM_CONFIG.safety, projectRoot: cwd, allowWorkerPathsOutsideProject: false };
	assert.throws(() => resolvePathScope(request, { ...DEFAULT_TEAM_CONFIG, safety }, ["write"]), /within the discovered project root/);
	assert.deepEqual(resolvePathScope({ ...request, pathScope: scope("~/project/lib") },
		{ ...DEFAULT_TEAM_CONFIG, safety }, ["write"]), scope(join(cwd, "lib")));
});

test("write conflicts use cwd, path components and owner/task identity, never reader scopes", () => {
	const registry = new TaskRegistry();
	const cwd = process.cwd();
	const owner = { workerId: "w1", taskId: "t1", roots: writeRoots(scope("src"), cwd) };
	const conflicts = (roots: string[]) => registry.writeConflicts(roots, [owner]);
	for (const root of ["../src", "../src/safety", "..", parse(cwd).root]) {
		assert.deepEqual(conflicts(writeRoots(scope(root), join(cwd, "tests"))), [owner]);
	}
	assert.deepEqual(conflicts(writeRoots(scope("src2", "docs"), cwd)), []);
	assert.deepEqual(conflicts(writeRoots({ ...scope("src"), allowWrite: false }, cwd)), []);
	assert.deepEqual(conflicts(writeRoots(undefined, cwd)), []);
	if (process.platform === "win32") assert.deepEqual(conflicts(writeRoots(scope("SRC"), cwd)), [owner]);
});

test("missing writer names follow the existing volume's case rules without widening authorization", () => {
	const cwd = process.cwd();
	const actual = statSync("src/usage.ts");
	const variant = statSync("src/USAGE.TS", { throwIfNoEntry: false });
	const insensitive = actual.dev === variant?.dev && actual.ino === variant.ino;
	const owner = { workerId: "w1", taskId: "t1", roots: writeRoots(scope("src/new-scope-test.ts"), cwd) };
	const registry = new TaskRegistry();
	for (const name of ["src/NEW-SCOPE-TEST.ts", "src/New-Scope-Test.ts/child"]) {
		assert.equal(registry.writeConflicts(writeRoots(scope(name), cwd), [owner]).length, Number(insensitive));
	}
	assert.equal(registry.writeConflicts(writeRoots(scope("src/NEW-SCOPE-TEST.ts2"), cwd), [owner]).length, 0);
	if (process.platform !== "win32") assert.equal(isPathScopeNarrowerOrEqual(scope("src/NEW"), scope("src/new"), cwd), false);
});

test("symlink aliases include nonexistent descendants without authorizing escapes", t => {
	const cwd = mkdtempSync(join(tmpdir(), "scope-"));
	t.after(() => rmSync(cwd, { force: true, recursive: true }));
	mkdirSync(join(cwd, "project"));
	mkdirSync(join(cwd, "other"));
	symlinkSync(join(cwd, "other"), join(cwd, "project/link"), "junction");
	const root = "project/link/new/file";
	const owner = { workerId: "w2", taskId: "t2", roots: writeRoots(scope(root), cwd) };
	assert.deepEqual(new TaskRegistry().writeConflicts(writeRoots(scope("other/new"), cwd), [owner]), [owner]);
	assert.equal(isPathWithinProjectRoot(root, join(cwd, "project"), cwd), false);
	assert.equal(isPathScopeNarrowerOrEqual(scope(root), scope("project"), cwd), false);
});

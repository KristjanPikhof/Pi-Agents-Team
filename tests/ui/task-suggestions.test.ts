import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { getDefaultProfile } from "../../src/profiles/default-profiles.js";
import { reviewRoles, suggestRole, suggestRoots } from "../../src/ui/task-suggestions.js";

const fixer = getDefaultProfile("fixer")!;
const explorer = getDefaultProfile("explorer")!;
const reviewer = getDefaultProfile("reviewer")!;
const author = { ...fixer, name: "author", tools: ["read", "edit"] };
const analyst = { ...explorer, name: "analyst" };

function project(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "team-suggestions-"));
	t.after(() => rmSync(cwd, { force: true, recursive: true }));
	mkdirSync(join(cwd, "src"));
	writeFileSync(join(cwd, "src/login.ts"), "");
	writeFileSync(join(cwd, "README.md"), "");
	return cwd;
}

test("capability before name, explicit edits or verified before read-only defaults", () => {
	const roles = [author, analyst, reviewer, fixer, explorer];
	for (const goal of ["Fix the login bug", "Please update README.md"]) {
		assert.equal(suggestRole(roles, goal, false), fixer);
		assert.equal(suggestRole([analyst, author], goal, false), author);
	}
	for (const goal of ["Analyze how to fix login", "How do I update README.md?", "Fix login?", "Don't edit", "Update plan (read-only)", "Update README.md (dry run)", "Edit a, but don't modify b", "Write a summary of src/"]) {
		assert.equal(suggestRole(roles, goal, false), explorer);
	}
	assert.equal(suggestRole(roles, "Review the changes", false), reviewer);
	assert.equal(suggestRole(roles, "Investigate login", true), fixer);
	assert.equal(suggestRole([author, analyst], "Investigate login", false), analyst);
});

test("no incompatible fallback when a capability is unavailable", () => {
	assert.equal(suggestRole([analyst], "Fix login", false), undefined);
	assert.equal(suggestRole([analyst], "Inspect", true), undefined);
	assert.equal(suggestRole([author], "Explain login", false), undefined);
	assert.equal(suggestRole([{ ...fixer, tools: ["read"] }], "Edit README.md", false), undefined);
});

test("reviewers require read-only, read and no extensions; preserve custom order", () => {
	const roles = [analyst, author, { ...reviewer, extensions: ["custom"] }, explorer, { ...reviewer, tools: [] }, reviewer];
	assert.deepEqual(reviewRoles(roles), [reviewer, analyst, explorer]);
	assert.equal(roles[0], analyst);
});

test("preview returns existing project-relative paths and checks the whole selection against role scope", t => {
	const cwd = project(t);
	const scoped = { ...author, pathScope: { roots: ["src"], allowReadOutsideRoots: false, allowWrite: true } };
	assert.deepEqual(suggestRoots("Please update README.md.", fixer, cwd), ["README.md"]);
	assert.deepEqual(suggestRoots("Edit `./src/login.ts` and README.md", author, cwd), ["src/login.ts", "README.md"]);
	assert.deepEqual(suggestRoots("Edit src/", scoped, cwd), ["src"]);
	assert.deepEqual(suggestRoots("Edit the folder src", scoped, cwd), ["src"]);
	assert.deepEqual(suggestRoots("Edit `src`", scoped, cwd), ["src"]);
	assert.deepEqual(suggestRoots("Edit src/", { ...scoped, pathScope: { ...scoped.pathScope, allowWrite: false } }, cwd), []);
	assert.deepEqual(suggestRoots("Fix the login bug", scoped, cwd), ["src/login.ts"]);
	assert.deepEqual(suggestRoots("Edit src/login.ts and README.md", scoped, cwd), []);
	assert.deepEqual(suggestRoots("Fix the typo in README.md", fixer, cwd), ["README.md"]);
	assert.deepEqual(suggestRoots("Update README.md to explain setup", fixer, cwd), ["README.md"]);
	assert.deepEqual(suggestRoots("Edit README.md", analyst, cwd), []);
});

test("mixed direct objects never suggest only the recognized paths", t => {
	const cwd = project(t);
	writeFileSync(join(cwd, "LICENSE"), "");
	for (const objects of ["README.md and LICENSE", "LICENSE and README.md", "README.md and src", "src and README.md", "README.md, LICENSE"]) {
		assert.deepEqual(suggestRoots(`Edit ${objects}`, fixer, cwd), [], objects);
	}
	assert.deepEqual(suggestRoots("Edit README.md and src/", fixer, cwd), ["README.md", "src"]);
});

test("prose, exclusions and references never supply an edit target, even with a manually selected writer", t => {
	const cwd = project(t);
	for (const goal of ["Write a short summary of src/", "Please write a detailed explanation of README.md"]) {
		assert.equal(suggestRole([fixer, explorer], goal, false), explorer);
		assert.deepEqual(suggestRoots(goal, fixer, cwd), []);
	}
	for (const goal of ["Update docs except src/", "Update documentation without touching src/", "Edit README.md but not src/",
		"Update README.md to explain src/", "Update docs using src/", "Fix the example based on README.md"]) {
		assert.deepEqual(suggestRoots(goal, fixer, cwd), [], goal);
	}
});

test("no guessed directory, partial selection, external path, metadata, traversal or symlink", t => {
	const cwd = project(t);
	mkdirSync(join(cwd, ".git"));
	writeFileSync(join(cwd, ".git/config"), "");
	symlinkSync(join(cwd, "src"), join(cwd, "alias"), "junction");
	for (const path of [".", "./", "src", "src/.", "../README.md", "src/../README.md", join(cwd, "README.md"),
		".git/config", "alias/", "alias/login.ts", "README.md and missing.ts", "C:\\README.md"]) {
		assert.deepEqual(suggestRoots(`Edit ${path}`, fixer, cwd), [], path);
	}
});

test("only a unique file within a completed bounded lookup is suggested", t => {
	const cwd = project(t);
	assert.deepEqual(suggestRoots("Fix the login bug", fixer, cwd), ["src/login.ts"]);
	writeFileSync(join(cwd, "login.js"), "");
	assert.deepEqual(suggestRoots("Fix the login bug", fixer, cwd), []);
	rmSync(join(cwd, "login.js"));
	for (let i = 0; i < 65; i++) mkdirSync(join(cwd, `dir${i}`));
	assert.deepEqual(suggestRoots("Fix the login bug", fixer, cwd), []);
});

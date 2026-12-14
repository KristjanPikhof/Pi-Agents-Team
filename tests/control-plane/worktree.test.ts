import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { previewWorktree } from "../../src/control-plane/worktree.js";
import { fixture } from "./worktree-fixture.js";

test("isolated checkout needs trusted Git root, policy, clean source and current confirmation", t => {
	const { cwd, context, git } = fixture(t);
	assert.throws(() => previewWorktree({ ...context, projectTrusted: undefined }), /trusted/);
	assert.throws(() => previewWorktree({ ...context, projectTrustRoot: join(cwd, "other") }), /trusted/);
	assert.throws(() => previewWorktree({ ...context, allowWorkerPathsOutsideProject: false }), /disallowed/);
	assert.throws(() => previewWorktree({ ...context, cwd: dirname(cwd), projectTrustRoot: dirname(cwd) }));
	const draft = previewWorktree(context);
	assert.throws(() => draft.create(context, false), /Confirm/);
	writeFileSync(join(cwd, "new"), "preserve");
	assert.throws(() => draft.create(context, true), /clean/);
	git(cwd, "add", "new");
	assert.throws(() => previewWorktree(context), /clean/);
	git(cwd, "commit", "-qm", "advanced");
	assert.throws(() => draft.create(context, true), /Confirm/);
	assert.equal(existsSync(dirname(draft.cwd)), false);
});

test("destination collisions and symlink substitutions preserve existing contents", t => {
	const { cwd, context } = fixture(t);
	for (const link of [false, true]) {
		const draft = previewWorktree(context);
		const parent = dirname(draft.cwd);
		if (link) symlinkSync(cwd, parent, "junction");
		else mkdirSync(parent);
		t.after(() => rmSync(parent, { recursive: true, force: true }));
		assert.throws(() => draft.create(context, true), /occupied/);
		assert.ok(existsSync(parent));
		assert.equal(readFileSync(join(cwd, "a"), "utf8"), "base\n");
	}
});

test("failed Git creation removes only its own empty parent", t => {
	const { cwd, context } = fixture(t);
	const draft = previewWorktree(context);
	writeFileSync(join(cwd, ".git", "worktrees"), "collision");
	assert.throws(() => draft.create(context, true), /creation failed/);
	assert.equal(existsSync(dirname(draft.cwd)), false);
	assert.equal(readFileSync(join(cwd, ".git", "worktrees"), "utf8"), "collision");
});

test("confirmed isolated checkout owns a fresh linked directory pinned to the preview", t => {
	const { cwd, context, git } = fixture(t);
	const draft = previewWorktree(context);
	const tree = draft.create(context, true);
	t.after(() => rmSync(dirname(tree.cwd), { recursive: true, force: true }));
	tree.assertOwned();
	assert.equal(git(tree.cwd, "rev-parse", "HEAD"), git(cwd, "rev-parse", "HEAD"));
	assert.equal(git(tree.cwd, "branch", "--show-current"), "");
	assert.throws(() => draft.create(context, true), /occupied/);
	assert.equal(git(cwd, "status", "--porcelain"), "");
});

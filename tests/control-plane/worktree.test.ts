import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

test("preview and confirmation reject hidden index flags even when status reports clean", t => {
	for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
		const { cwd, context, git } = fixture(t);
		const draft = previewWorktree(context);
		git(cwd, "update-index", flag, "a");
		writeFileSync(join(cwd, "a"), "not in HEAD");
		assert.equal(git(cwd, "status", "--porcelain"), "");
		assert.throws(() => previewWorktree(context), /hidden/);
		assert.throws(() => draft.create(context, true), /hidden/);
		assert.equal(existsSync(dirname(draft.cwd)), false);
		assert.equal(readFileSync(join(cwd, "a"), "utf8"), "not in HEAD");
	}
});

test("preflight rejects uninitialized gitlinks before allocating a checkout", t => {
	const { cwd, context, git } = fixture(t);
	const draft = previewWorktree(context);
	git(cwd, "update-index", "--add", "--cacheinfo", `160000,${draft.base},deps`);
	git(cwd, "commit", "-qm", "gitlink");
	mkdirSync(join(cwd, "deps"));
	writeFileSync(join(cwd, "deps", "unsaved.txt"), "preserve");
	assert.equal(git(cwd, "status", "--porcelain"), "");
	assert.throws(() => previewWorktree(context), /gitlink/);
	assert.throws(() => draft.create(context, true), /gitlink/);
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

test("cleanup refuses an integrated gitlink added after launch with unsaved submodule content", t => {
	const { cwd, context, git } = fixture(t);
	const tree = previewWorktree(context).create(context, true);
	t.after(() => rmSync(dirname(tree.cwd), { recursive: true, force: true }));
	writeFileSync(join(cwd, ".gitmodules"), '[submodule "deps"]\n\tpath = deps\n\turl = ./deps\n');
	git(cwd, "add", ".gitmodules");
	git(cwd, "update-index", "--add", "--cacheinfo", `160000,${tree.base},deps`);
	git(cwd, "commit", "-qm", "add gitlink");
	git(tree.cwd, "checkout", "-q", "--detach", git(cwd, "rev-parse", "HEAD"));
	const unsaved = join(tree.cwd, "deps", "unsaved.txt");
	writeFileSync(unsaved, "preserve me");
	assert.equal(git(tree.cwd, "status", "--porcelain", "--ignored", "--ignore-submodules=none"), "");
	assert.throws(() => tree.remove(true), /gitlink/);
	assert.equal(readFileSync(unsaved, "utf8"), "preserve me");
});

test("cleanup preserves ignored files, hidden modifications and a replaced checkout", t => {
	const { cwd, context, git } = fixture(t);
	const tree = previewWorktree(context).create(context, true);
	const parent = dirname(tree.cwd);
	t.after(() => rmSync(parent, { recursive: true, force: true }));
	mkdirSync(join(cwd, ".git", "info"), { recursive: true });
	writeFileSync(join(cwd, ".git", "info", "exclude"), "ignored\n");
	const ignored = join(tree.cwd, "ignored");
	writeFileSync(ignored, "keep");
	assert.throws(() => tree.remove(true), /ignored/);
	assert.equal(readFileSync(ignored, "utf8"), "keep");
	rmSync(ignored);
	git(tree.cwd, "update-index", "--skip-worktree", "a");
	assert.throws(() => tree.remove(true), /hidden/);
	git(tree.cwd, "update-index", "--no-skip-worktree", "a");
	git(tree.cwd, "update-index", "--assume-unchanged", "a");
	writeFileSync(join(tree.cwd, "a"), "hidden");
	assert.throws(() => tree.remove(true), /hidden/);
	const original = join(parent, "original");
	renameSync(tree.cwd, original);
	mkdirSync(tree.cwd);
	writeFileSync(join(tree.cwd, ".git"), readFileSync(join(original, ".git")));
	writeFileSync(join(tree.cwd, "a"), "base\n");
	assert.throws(() => tree.remove(true), /ownership/);
	assert.equal(readFileSync(join(original, "a"), "utf8"), "hidden");
	assert.ok(existsSync(join(tree.cwd, "a")));
});

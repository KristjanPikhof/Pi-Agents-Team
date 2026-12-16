import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { isPathWithinProjectRoot, physicalPath, writeRootKind } from "../safety/path-scope.js";

export interface IsolationContext {
	cwd: string;
	projectTrusted?: boolean;
	projectTrustRoot?: string;
	allowWorkerPathsOutsideProject: boolean;
}

function git(cwd: string, ...args: string[]) {
	if (Object.keys(process.env).some(key => /^GIT_(DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG.*|NAMESPACE)$/i.test(key))) {
		throw new Error("Git environment overrides are not supported for isolation.");
	}
	return execFileSync("git", ["--no-replace-objects", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], {
		cwd, encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"],
	}).replace(/\n$/, "");
}

function directory(path: string) {
	const stat = lstatSync(path, { bigint: true });
	if (!stat.isDirectory() || realpathSync.native(path) !== path || /[\x00-\x1f\x7f-\x9f\ufffd]/.test(path)) throw new Error("Unsafe worktree directory.");
	return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function repository(cwd: string) {
	if (git(cwd, "rev-parse", "--show-toplevel") !== cwd) throw new Error("Launch isolation from the repository root.");
	const common = realpathSync.native(git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"));
	const admin = git(cwd, "rev-parse", "--absolute-git-dir");
	return { common, admin, identity: [directory(cwd), directory(common), directory(admin)].join("/") };
}

// Porcelain can be empty for modified assume-unchanged/skip-worktree entries
// and for untracked content below an uninitialized gitlink (also tagged H).
function requireVisibleIndex(cwd: string) {
	const entries = git(cwd, "ls-files", "-v", "--stage", "-z").split("\0");
	if (entries.some(row => row && !/^H (?:100644|100755|120000) [0-9a-f]+ 0\t/.test(row))) {
		throw new Error("Isolation refuses gitlinks, hidden index flags and unresolved entries.");
	}
}

function clean(cwd: string) {
	requireVisibleIndex(cwd);
	if (git(cwd, "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none")) throw new Error("Isolation requires a clean repository including untracked files.");
}

// A clean index matches the pinned base, but ignored files and empty folders
// in the source are not copied to the checkout. Never preview those as present.
export function isolatedTaskKinds(source: string, roots: string[]) {
	if (!roots.length) return [];
	const tracked = git(source, "ls-files", "-z").split("\0");
	return roots.map(root => {
		const path = relative(source, root).split(sep).join("/");
		const kind = writeRootKind(root);
		if (path && kind !== "New path" && !tracked.some(file => file === path || file.startsWith(`${path}/`))) {
			throw new Error("This path is not tracked in the Git base. Choose a tracked file or a new path.");
		}
		return kind;
	});
}

function requireIntegrated(cwd: string, source: string, base: string, admin: string) {
	if (git(cwd, "branch", "--show-current") || !git(source, "branch", "--show-current")) throw new Error("Cleanup requires a detached checkout and a source branch.");
	if (["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_LOG", "index.lock", "locked"].some(name => lstatSync(join(admin, name), { throwIfNoEntry: false }))) {
		throw new Error("Worktree is locked or has an operation in progress.");
	}
	const target = git(source, "rev-parse", "--verify", "HEAD^{commit}");
	const history = git(cwd, "reflog", "show", "--format=%H", "HEAD").split("\n").filter(Boolean);
	if (git(cwd, "rev-list", "--count", base, "HEAD", ...history, "--not", target, "--") !== "0") {
		throw new Error("Unintegrated worktree commits. Integrate and verify manually first.");
	}
	requireVisibleIndex(cwd);
	if (git(cwd, "status", "--porcelain=v1", "--ignored", "--untracked-files=all", "--ignore-submodules=none")) {
		throw new Error("Worktree is dirty or has ignored or hidden files. Preserve and inspect them manually.");
	}
}

function inspect(context: IsolationContext, parent: string) {
	const cwd = resolve(context.cwd);
	if (context.projectTrusted !== true || !context.projectTrustRoot || !isPathWithinProjectRoot(cwd, context.projectTrustRoot, cwd)) throw new Error("Isolation requires a trusted source repository.");
	if (!context.allowWorkerPathsOutsideProject || !isPathWithinProjectRoot(parent, realpathSync.native(tmpdir()), cwd)
		|| isPathWithinProjectRoot(parent, cwd, cwd) || physicalPath(parent) !== parent || lstatSync(parent, { throwIfNoEntry: false })) {
		throw new Error("Worktree destination disallowed or occupied.");
	}
	const repo = repository(cwd);
	const base = git(cwd, "rev-parse", "--verify", "HEAD^{commit}");
	if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base)) throw new Error("Unknown worktree base.");
	clean(cwd);
	return { cwd, repo, parent, base, temporaryRoot: directory(realpathSync.native(tmpdir())) };
}

/** A preview grants no ownership. Only a successful exclusive creation issues a live handle. */
export function previewWorktree(context: IsolationContext) {
	const parent = join(realpathSync.native(tmpdir()), `pi-team-${randomUUID()}`);
	const source = inspect(context, parent);
	const cwd = join(parent, "checkout");
	return {
		cwd, base: source.base, source: source.cwd,
		create(current: IsolationContext, confirmed: boolean) {
			if (confirmed !== true || JSON.stringify(inspect(current, parent)) !== JSON.stringify(source)) throw new Error("Confirm the current worktree preview.");
			mkdirSync(parent, { mode: 0o700 });
			const owner = directory(parent);
			try {
				git(source.cwd, "worktree", "add", "--detach", "--", cwd, source.base);
				const linked = repository(cwd);
				const assertOwned = () => {
					if (directory(parent) !== owner || linked.common !== source.repo.common || linked.admin === source.repo.admin
						|| !isPathWithinProjectRoot(linked.admin, join(linked.common, "worktrees"), cwd)
						|| !lstatSync(join(cwd, ".git")).isFile()
						|| readFileSync(join(linked.admin, "gitdir"), "utf8").replace(/\r?\n$/, "") !== join(cwd, ".git")
						|| JSON.stringify(repository(source.cwd)) !== JSON.stringify(source.repo)
						|| JSON.stringify(repository(cwd)) !== JSON.stringify(linked)) throw new Error("Worktree ownership changed.");
				};
				assertOwned();
				clean(cwd);
				clean(source.cwd);
				if ([cwd, source.cwd].some(path => git(path, "rev-parse", "HEAD") !== source.base)) throw new Error("Worktree base changed.");
				const remove = (confirmed: boolean) => {
					if (confirmed !== true) throw new Error("Confirm worktree removal first.");
					assertOwned();
					requireIntegrated(cwd, source.cwd, source.base, linked.admin);
					assertOwned();
					git(source.cwd, "worktree", "remove", "--", cwd);
					try { if (directory(parent) === owner) rmdirSync(parent); } catch { /* leave anything else alone */ }
				};
				return { cwd, base: source.base, source: source.cwd, assertOwned, remove };
			} catch (error) {
				// Never recursively remove a partial checkout or someone else's replacement.
				try { if (directory(parent) === owner) rmdirSync(parent); } catch { /* preserve for manual inspection */ }
				throw new Error(`Worktree creation failed. Inspect ${cwd} with git worktree list.`, { cause: error });
			}
		},
	};
}

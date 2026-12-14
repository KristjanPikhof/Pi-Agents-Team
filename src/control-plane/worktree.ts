import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isPathWithinProjectRoot, physicalPath } from "../safety/path-scope.js";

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
	return execFileSync("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], {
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

function clean(cwd: string) {
	if (git(cwd, "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none")) throw new Error("Isolation requires a clean repository including untracked files.");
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
						|| JSON.stringify(repository(source.cwd)) !== JSON.stringify(source.repo)
						|| JSON.stringify(repository(cwd)) !== JSON.stringify(linked)) throw new Error("Worktree ownership changed.");
				};
				assertOwned();
				clean(cwd);
				clean(source.cwd);
				if ([cwd, source.cwd].some(path => git(path, "rev-parse", "HEAD") !== source.base)) throw new Error("Worktree base changed.");
				return { cwd, base: source.base, source: source.cwd, assertOwned };
			} catch (error) {
				// Never recursively remove a partial checkout or someone else's replacement.
				try { if (directory(parent) === owner) rmdirSync(parent); } catch { /* preserve for manual inspection */ }
				throw new Error(`Worktree creation failed. Inspect ${cwd} with git worktree list.`, { cause: error });
			}
		},
	};
}

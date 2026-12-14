import { relative, resolve, sep } from "node:path";
import { isPathWithinScope, physicalPath } from "../safety/path-scope.js";
import type { DelegatedTaskInput } from "../types.js";
import { fingerprintRevision, launchWorkspace } from "./revision.js";

/** Worktree bytes only: unrelated tracked files and Git metadata are not proof of scoped work. */
export class ReviewScope {
	private readonly roots: { lexical: string; physical: string }[];
	private readonly workspace: string;
	private readonly baseline: Map<string, string>;

	constructor(task: DelegatedTaskInput) {
		const workspace = launchWorkspace(task.cwd);
		if (!workspace || !task.pathScope?.roots.length) throw new Error("Review requires a scoped Git workspace.");
		this.workspace = workspace;
		this.roots = task.pathScope.roots.map(lexical => ({ lexical, physical: physicalPath(lexical) }));
		this.baseline = this.snapshot(task);
	}

	assertPinned() {
		if (this.roots.some(root => physicalPath(root.lexical) !== root.physical)) throw new Error("Review root changed target.");
	}

	private snapshot(task: DelegatedTaskInput, expected?: string) {
		this.assertPinned();
		const files = new Map<string, string>();
		const revision = fingerprintRevision(task, this.workspace, (path, digest) => {
			if (this.roots.some(root => path === root.physical || path.startsWith(root.physical + sep))) files.set(path, digest);
		});
		if (!revision || (expected && revision !== expected)) throw new Error("Unavailable or changed review workspace.");
		return files;
	}

	coversChanges(task: DelegatedTaskInput, revision: string, reported: string[]) {
		const current = this.snapshot(task, revision);
		const changed = new Set([...this.baseline.keys(), ...current.keys()].filter(path => this.baseline.get(path) !== current.get(path)));
		if (!changed.size || changed.size !== reported.length) return false;
		for (const file of reported) {
			const root = this.roots.find(({ lexical }) => isPathWithinScope(file, { ...task.pathScope!, roots: [lexical] }, task.cwd));
			if (!root || !changed.delete(resolve(root.physical, relative(root.lexical, resolve(task.cwd, file))))) return false;
		}
		return !changed.size;
	}
}

import { relative, resolve, sep } from "node:path";
import { isPathWithinScope, physicalPath } from "../safety/path-scope.js";
import type { DelegatedTaskInput } from "../types.js";
import { fingerprintRevision, launchWorkspace } from "./revision.js";

const SNAPSHOT_BYTES = 8 * 1024 * 1024;
const PROOF_BYTES = 64 * 1024;
interface SnapshotFile { digest: string; bytes?: Buffer }

function image(file?: SnapshotFile) {
	if (!file) return null;
	if (!file.bytes || file.bytes.includes(0)) throw new Error("Review requires complete text images.");
	const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.bytes);
	return { mode: Number(file.digest.split(":")[0]).toString(8), text };
}

/** Worktree bytes only: unrelated tracked files and Git metadata are not proof of scoped work. */
export class ReviewScope {
	private readonly roots: { lexical: string; physical: string }[];
	private readonly workspace: string;
	private baseline: Map<string, SnapshotFile>;
	private proof = "";
	private touched = new Set<string>();

	constructor(task: DelegatedTaskInput) {
		const workspace = launchWorkspace(task.cwd);
		if (!workspace || !task.pathScope?.roots.length) throw new Error("Review requires a scoped Git workspace.");
		this.workspace = workspace;
		this.roots = task.pathScope.roots.map(lexical => ({ lexical, physical: physicalPath(lexical) }));
		this.baseline = this.snapshot(task);
	}

	reviewProof() {
		if (!this.proof) throw new Error("Review evidence unavailable.");
		return this.proof;
	}

	discard() {
		this.baseline.clear();
		this.touched.clear();
		this.proof = "";
	}

	assertPinned() {
		if (this.roots.some(root => physicalPath(root.lexical) !== root.physical)) throw new Error("Review root changed target.");
	}

	currentRevision(task: DelegatedTaskInput) {
		try {
			this.assertPinned();
			return fingerprintRevision(task, this.workspace);
		} catch {
			return undefined;
		}
	}

	private snapshot(task: DelegatedTaskInput, expected?: string) {
		this.assertPinned();
		let remaining = SNAPSHOT_BYTES;
		const files = new Map<string, SnapshotFile>();
		const revision = fingerprintRevision(task, this.workspace, (path, digest, bytes) => {
			if (!this.roots.some(root => path === root.physical || path.startsWith(root.physical + sep))) return;
			const copy = bytes && bytes.length <= remaining ? Buffer.from(bytes) : undefined;
			remaining -= copy?.length ?? 0;
			files.set(path, { digest, bytes: copy });
		});
		if (!revision || (expected && revision !== expected)) throw new Error("Unavailable or changed review workspace.");
		return files;
	}

	recordChanges(task: DelegatedTaskInput, revision: string, reported: string[]) {
		const current = this.snapshot(task, revision);
		const delta = new Set([...this.baseline.keys(), ...current.keys()].filter(path => this.baseline.get(path)?.digest !== current.get(path)?.digest));
		// A repair must change scoped bytes relative to the blocked revision. Even
		// reverted paths remain part of the cumulative independent review.
		const touched = new Set([...this.touched, ...delta]);
		if (!delta.size || touched.size !== reported.length) return false;
		const remaining = new Set(touched);
		let proof = this.proof;
		let size = Buffer.byteLength(proof);
		for (const file of reported) {
			const root = this.roots.find(({ lexical }) => isPathWithinScope(file, { ...task.pathScope!, roots: [lexical] }, task.cwd));
			if (!root) return false;
			const path = resolve(root.physical, relative(root.lexical, resolve(task.cwd, file)));
			if (!remaining.delete(path)) return false;
			if (!delta.has(path)) continue;
			const line = JSON.stringify({ step: this.proof ? "repair" : "implementation", file,
				before: image(this.baseline.get(path)), after: image(current.get(path)) })
				.replace(/[<>`\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`) + "\n";
			size += Buffer.byteLength(line);
			if (size > PROOF_BYTES) return false;
			proof += line;
		}
		this.proof = proof;
		this.baseline = current;
		this.touched = touched;
		return true;
	}
}

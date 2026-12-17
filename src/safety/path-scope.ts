import { lstatSync, opendirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { TeamPathScope } from "../types.js";

// Resolve the deepest existing ancestor, including for files a worker will create.
// A dangling link is an existing entry: fail closed rather than treating it as absent.
function existingAncestor(path: string): string {
	let ancestor = path;
	while (!lstatSync(ancestor, { throwIfNoEntry: false })) {
		const parent = dirname(ancestor);
		if (parent === ancestor) throw new Error(`Cannot resolve path scope: ${path}`);
		ancestor = parent;
	}
	return ancestor;
}

export function physicalPath(path: string): string {
	const ancestor = existingAncestor(path);
	return resolve(realpathSync.native(ancestor), relative(ancestor, path));
}

export function writeRootKind(path: string) {
	const stat = statSync(path, { throwIfNoEntry: false });
	return !stat ? "New path" : stat.isDirectory() ? "Folder" : stat.isFile() ? "File" : "Other";
}

export function resolveScopeRoot(cwd: string, root: string): string {
	if (!root.startsWith("~")) return resolve(cwd, root);
	if (root !== "~" && !root.startsWith("~/")) throw new Error(`Unsupported path scope shorthand: ${root}`);
	const home = homedir();
	if (!isAbsolute(home)) throw new Error("Cannot resolve an absolute home directory for path scope.");
	return resolve(join(home, root.slice(1)));
}

export function writeRoots(scope: TeamPathScope | undefined, cwd: string): string[] {
	if (!scope?.allowWrite) return [];
	const roots = scope.roots.map(root => resolveScopeRoot(cwd, root));
	return [...new Set([...roots, ...roots.map(physicalPath)])];
}

// Compare an existing entry with a case variant, never create a probe file.
// A mount point's own name belongs to its parent volume, so look inside it.
function ignoresCase(path: string): boolean {
	let entry = realpathSync.native(existingAncestor(path));
	while (dirname(entry) !== entry && lstatSync(entry).dev === lstatSync(dirname(entry)).dev) {
		if (/[a-z]/i.test(basename(entry))) return aliasesCaseVariant(entry);
		entry = dirname(entry);
	}
	const dir = opendirSync(entry);
	try {
		for (let item = dir.readSync(); item; item = dir.readSync()) {
			if (/[a-z]/i.test(item.name)) return aliasesCaseVariant(join(entry, item.name));
		}
	} finally {
		dir.closeSync();
	}
	// No observable case distinction on an empty volume: conservatively conflict.
	return true;
}

function aliasesCaseVariant(path: string): boolean {
	const variant = basename(path).replace(/[a-z]/i, c => c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase());
	const actual = lstatSync(path);
	const other = lstatSync(join(dirname(path), variant), { throwIfNoEntry: false });
	return actual.dev === other?.dev && actual.ino === other.ino;
}

export function writeRootsOverlap(left: string[], right: string[]): boolean {
	return left.some(a => right.some(b => {
		if (isAbsolutePathWithinRoot(a, b) || isAbsolutePathWithinRoot(b, a)) return true;
		// Case folding is for coordination only, never for scope authorization.
		const x = a.toLowerCase();
		const y = b.toLowerCase();
		return (isAbsolutePathWithinRoot(x, y) || isAbsolutePathWithinRoot(y, x)) && ignoresCase(a);
	}));
}

export function normalizePathScope(pathScope: TeamPathScope | undefined, cwd: string): TeamPathScope | undefined {
	if (!pathScope) return undefined;
	const roots = Array.from(new Set(pathScope.roots.map((root) => resolveScopeRoot(cwd, root))));
	return {
		roots,
		allowReadOutsideRoots: pathScope.allowReadOutsideRoots,
		allowWrite: pathScope.allowWrite,
	};
}

function isAbsolutePathWithinRoot(targetPath: string, root: string): boolean {
	const suffix = relative(root, targetPath);
	return !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`);
}

/**
 * Containment check that also catches symlink-based escapes. Returns true when
 * both the lexical path AND the realpath (when it exists) are inside the real
 * root. A hostile repo could commit a symlink under the project root pointing
 * at an absolute path elsewhere (e.g. `project/linked -> ~/.ssh`); the lexical
 * check passes because the symlink file itself lives under project, but the
 * inode is outside — this function rejects that.
 */
function isAbsolutePathWithinRootWithRealpath(targetPath: string, root: string): boolean {
	if (!isAbsolutePathWithinRoot(targetPath, root)) return false;
	try {
		return isAbsolutePathWithinRoot(physicalPath(targetPath), physicalPath(root));
	} catch {
		return false;
	}
}

export function isPathWithinScope(targetPath: string, pathScope: TeamPathScope, cwd: string): boolean {
	const absoluteTargetPath = resolve(cwd, targetPath);
	return pathScope.roots.some((root) => isAbsolutePathWithinRootWithRealpath(absoluteTargetPath, resolveScopeRoot(cwd, root)));
}

export function isPathWithinProjectRoot(targetPath: string, projectRoot: string, cwd: string): boolean {
	return isAbsolutePathWithinRootWithRealpath(resolve(cwd, targetPath), resolve(projectRoot));
}

export function isPathScopeWithinProjectRoot(pathScope: TeamPathScope | undefined, projectRoot: string, cwd: string): boolean {
	const normalized = normalizePathScope(pathScope, cwd);
	if (!normalized) return true;
	const absoluteProjectRoot = resolve(projectRoot);
	return normalized.roots.every((root) => isAbsolutePathWithinRootWithRealpath(root, absoluteProjectRoot));
}

export function isPathScopeNarrowerOrEqual(
	candidate: TeamPathScope | undefined,
	baseline: TeamPathScope | undefined,
	cwd: string,
): boolean {
	const normalizedCandidate = normalizePathScope(candidate, cwd);
	if (!normalizedCandidate) return baseline === undefined;
	const normalizedBaseline = normalizePathScope(baseline, cwd);
	if (!normalizedBaseline) return true;
	if (normalizedCandidate.allowWrite && !normalizedBaseline.allowWrite) return false;
	if (normalizedCandidate.allowReadOutsideRoots && !normalizedBaseline.allowReadOutsideRoots) return false;
	return normalizedCandidate.roots.every((candidateRoot) =>
		normalizedBaseline.roots.some((baselineRoot) => isAbsolutePathWithinRootWithRealpath(candidateRoot, baselineRoot)),
	);
}

// For exclusion (not authorization), either lexical or physical containment is
// sufficient. Include read scopes and ancestors that grant access to the tree.
export function touchesWorktree(tree: string, cwd: string, scope?: TeamPathScope): boolean {
	const path = resolve(cwd);
	if (isAbsolutePathWithinRoot(path, tree) || isAbsolutePathWithinRoot(physicalPath(path), tree)) return true;
	return !!scope && writeRootsOverlap([tree], writeRoots({ ...scope, allowWrite: true }, path));
}

export function mapWorktreeScope(scope: TeamPathScope | undefined, source: string, cwd: string): TeamPathScope | undefined {
	if (!scope) return;
	const roots = scope.roots.map(root => {
		const original = resolveScopeRoot(source, root);
		const suffix = relative(source, original);
		const mapped = resolve(cwd, suffix);
		if (suffix.split(sep).some(part => part.toLowerCase() === ".git") || !isAbsolutePathWithinRoot(original, source)
			|| physicalPath(original) !== original || physicalPath(mapped) !== mapped) {
			throw new Error("Isolated roots must be physical paths inside the repository, outside Git metadata.");
		}
		return mapped;
	});
	return { ...scope, roots };
}

export function ensureWriteScope(pathScope: TeamPathScope | undefined, cwd: string): TeamPathScope {
	const normalized = normalizePathScope(pathScope, cwd);
	if (!normalized || normalized.roots.length === 0 || !normalized.allowWrite) {
		throw new Error("Write-capable workers require an explicit writable path scope.");
	}
	return normalized;
}

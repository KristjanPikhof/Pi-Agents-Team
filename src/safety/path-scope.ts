import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { TeamPathScope } from "../types.js";

// Resolve the deepest existing ancestor, including for files a worker will create.
// A dangling link is an existing entry: fail closed rather than treating it as absent.
function physicalPath(path: string): string {
	let ancestor = path;
	while (!lstatSync(ancestor, { throwIfNoEntry: false })) {
		const parent = dirname(ancestor);
		if (parent === ancestor) throw new Error(`Cannot resolve path scope: ${path}`);
		ancestor = parent;
	}
	return resolve(realpathSync.native(ancestor), relative(ancestor, path));
}

export function writeRoots(scope: TeamPathScope | undefined, cwd: string): string[] {
	if (!scope?.allowWrite) return [];
	const roots = scope.roots.map(root => resolve(cwd, root));
	return [...new Set([...roots, ...roots.map(physicalPath)])];
}

export function writeRootsOverlap(left: string[], right: string[]): boolean {
	return left.some(a => right.some(b => isAbsolutePathWithinRoot(a, b) || isAbsolutePathWithinRoot(b, a)));
}

export function normalizePathScope(pathScope: TeamPathScope | undefined, cwd: string): TeamPathScope | undefined {
	if (!pathScope) return undefined;
	const roots = Array.from(new Set(pathScope.roots.map((root) => resolve(cwd, root))));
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
	return pathScope.roots.some((root) => isAbsolutePathWithinRootWithRealpath(absoluteTargetPath, root));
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

export function ensureWriteScope(pathScope: TeamPathScope | undefined, cwd: string): TeamPathScope {
	const normalized = normalizePathScope(pathScope, cwd);
	if (!normalized || normalized.roots.length === 0 || !normalized.allowWrite) {
		throw new Error("Write-capable workers require an explicit writable path scope.");
	}
	return normalized;
}

import { lstatSync, opendirSync } from "node:fs";
import { join, parse } from "node:path";
import { isPathScopeNarrowerOrEqual, isPathWithinProjectRoot } from "../safety/path-scope.js";
import type { TeamProfileSpec } from "../types.js";

const edits = /^(?:please\s+)?(?:fix|update|edit|add|implement|change|remove|delete|rename|replace|refactor|create|patch|modify|write(?=\s+(?:\S*[./`]|tests?\b|code\b)))\s+/i;
const advisory = /\b(?:read[- ]only|do not|don['’]t|no (?:edits|changes|writes)|without (?:editing|changes|modifying|changing)|dry[- ]run)\b/i;
const editIntent = (text: string) => edits.test(text) && !text.includes("?") && !advisory.test(text);
const editTools = (role: TeamProfileSpec) => role.tools.some(tool => tool === "edit" || tool === "write");
const writer = (role: TeamProfileSpec) => role.writePolicy === "scoped-write" && editTools(role)
	&& (!role.pathScope || (role.pathScope.allowWrite && role.pathScope.roots.length > 0));
const reader = (role: TeamProfileSpec) => role.writePolicy === "read-only" && role.tools.includes("read") && !editTools(role);

export function reviewRoles(roles: TeamProfileSpec[]): TeamProfileSpec[] {
	return roles.filter(role => role.name.trim() && reader(role) && !role.extensions?.length)
		.sort((a, b) => Number(b.name === "reviewer") - Number(a.name === "reviewer"));
}

export function suggestRole(roles: TeamProfileSpec[], goal: string, verified: boolean): TeamProfileSpec | undefined {
	const text = goal.trim();
	// Only a leading imperative opts into edits; discussing a fix does not.
	const write = verified || editIntent(text);
	const candidates = roles.filter(role => role.name.trim() && (write ? writer(role) : reader(role)));
	const preferred = write ? "fixer" : /^(?:please\s+)?(?:review|audit|critique)\b/i.test(text) ? "reviewer" : "explorer";
	return candidates.find(role => role.name === preferred) ?? candidates[0];
}

// Exhaust the small search space or discard the result: the first match alone isn't evidence of uniqueness.
function uniqueFile(cwd: string, stem: string): string[] {
	const queue = [""];
	const matches: string[] = [];
	let budget = 600;
	for (const parent of queue) {
		const dir = opendirSync(join(cwd, parent));
		try {
			for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
				if (--budget < 0) return [];
				if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
				const path = parent ? `${parent}/${entry.name}` : entry.name;
				if (entry.isDirectory() && !["node_modules", "dist", "build", "coverage"].includes(entry.name)) {
					if (queue.length >= 64) return [];
					queue.push(path);
				} else if (entry.isFile() && parse(entry.name).name.toLowerCase() === stem) {
					if (matches.length) return [];
					matches.push(path);
				}
			}
		} finally {
			dir.closeSync();
		}
	}
	return matches;
}

// Preview only. Require explicit directory syntax; never promote an inferred file to its parent.
export function suggestRoots(goal: string, role: TeamProfileSpec, cwd: string): string[] {
	const text = goal.trim();
	if (!writer(role) || text.length > 2048 || !editIntent(text)) return [];
	if (/\b(?:not|except|excluding|exclude|without|avoid|never|instead|but|skip)\b/i.test(text)) return [];
	try {
		// Parse direct objects, not arbitrary path mentions in explanations or references.
		const tokens = text.replace(edits, "").replace(/^(?:the\s+)?(?:typo|error|bug)\s+in\s+/i, "").split(/\s+/);
		const words = tokens.map(word => word.replace(/(?<=[\w`'"])[.,;!]$/, ""));
		let roots: string[] = [];
		let start = 0;
		for (const [index, word] of words.entries()) {
			if (!/[./\\`]/.test(word) && !/^(?:file|folder|directory)$/i.test(words[index - 1])) continue;
			const prefix = words.slice(start, index).join(" ");
			if (prefix && !/^(?:(?:and )?(?:the )?(?:file|folder|directory)|and|the)$/i.test(prefix)) return [];
			roots.push(word.replace(/^([`'"])(.+)\1$/, "$2"));
			start = index + 1;
		}
		// A list separator before unparsed words means the selection is incomplete.
		if (start > 0 && start < words.length && (tokens[start - 1].endsWith(",") || /^(?:and|or|&)$/i.test(words[start]))) return [];
		if (!roots.length) {
			const subject = words.join(" ").match(/^(?:the )?([\w-]{3,})(?: bug)?$/i);
			if (!subject || /^(bug|issue|error|problem|code|files?)$/i.test(subject[1])) return [];
			roots = uniqueFile(cwd, subject[1].toLowerCase());
		}
		if (!roots.length || roots.length > 8) return [];
		roots = [...new Set(roots.map(root => root.replace(/^\.\//, "").replace(/\/$/, "")))];
		for (const root of roots) {
			const parts = root.split("/");
			if (parts.length > 16 || parts.some(part => !/^[\w-][\w.-]*$/.test(part) || part.endsWith("."))) return [];
			let path = cwd;
			for (const part of parts) {
				path = join(path, part);
				if (lstatSync(path).isSymbolicLink()) return [];
			}
			const stat = lstatSync(path);
			if ((!stat.isFile() && !stat.isDirectory()) || !isPathWithinProjectRoot(root, cwd, cwd)) return [];
		}
		const scope = { roots, allowWrite: true, allowReadOutsideRoots: false };
		return isPathScopeNarrowerOrEqual(scope, role.pathScope, cwd) ? roots : [];
	} catch {
		return [];
	}
}

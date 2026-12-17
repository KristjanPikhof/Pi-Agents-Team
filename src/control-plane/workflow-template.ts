import { resolve } from "node:path";
import { isPathScopeNarrowerOrEqual, isPathWithinProjectRoot } from "../safety/path-scope.js";
import type { TeamProfileSpec, WorkflowTemplate } from "../types.js";
import { validateGraph } from "./workflow-plan.js";

function literal(value: string) {
	if (typeof value !== "string" || !value.trim() || /[{}$`\p{Cc}\p{Cf}\u2028\u2029]/u.test(value)) {
		throw new Error("Use nonblank literal template text without control characters or expressions.");
	}
	return value;
}

/** Only the values come from the editor. The definition is from the winning config. */
export function expandTemplate(template: WorkflowTemplate, values: unknown, profiles: TeamProfileSpec[], cwd: string, goals?: unknown) {
	const names = Object.keys(template.inputs);
	if (!values || typeof values !== "object" || Array.isArray(values) || Object.keys(values).length !== names.length) {
		throw new Error("Provide exactly the declared template inputs.");
	}
	const inputs = new Map<string, string>();
	for (const name of names) {
		const value = (values as Record<string, string>)[name];
		if (!Object.hasOwn(values, name) || typeof value !== "string" || value.length > 256) throw new Error("Missing or oversized template input.");
		inputs.set(name, literal(value));
	}
	const used = new Set<string>();
	if (JSON.stringify(template.plan).length > 32768) throw new Error("Template plan too large.");
	// Bound replacement allocation independently: later tokens can shrink. The final
	// serialized length below includes unchanged text, escapes and edited goals.
	let remaining = 32768;
	function expand(text: string, path = false) {
		return literal(text.replace(/\{\{[a-zA-Z][\w-]{0,31}\}\}/g, token => {
			const key = token.slice(2, -2);
			const value = inputs.get(key);
			if (!value || (path && !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(value))) throw new Error("Unknown input or unsafe path segment.");
			used.add(key);
			remaining -= value.length;
			if (remaining < 0) throw new Error("Expanded plan too large.");
			return value;
		}));
	}
	if (goals !== undefined && (!goals || typeof goals !== "object" || Array.isArray(goals)
		|| Object.keys(goals).length !== template.plan.steps.length || template.plan.steps.some(step => !Object.hasOwn(goals, step.id)))) {
		throw new Error("Provide one goal per step ID.");
	}
	const plan = validateGraph(template.plan, ({ id, brief }) => {
		const role = profiles.find(p => p.name === literal(brief.profileName));
		if (!role) throw new Error("Unknown template role.");
		brief.title = expand(brief.title);
		brief.goal = expand(brief.goal);
		if (goals) brief.goal = literal((goals as Record<string, string>)[id]!);
		brief.expectedOutput = expand(brief.expectedOutput);
		for (const list of [brief.contextHints, brief.acceptanceCriteria]) list?.forEach((text, i) => { list[i] = expand(text); });
		brief.requiredChecks?.forEach(literal);
		const scope = brief.pathScope;
		const writer = role.writePolicy === "scoped-write" || role.tools.some(tool => tool === "edit" || tool === "write");
		if (writer !== !!scope?.allowWrite || (role.pathScope && !scope)) throw new Error("Declare an explicit scope matching the role.");
		if (scope) {
			scope.roots = scope.roots.map(root => {
				const path = expand(root, true);
				const prefix = root.split("{{")[0]!;
				if (/^[/\\]|[:\\]/.test(path) || path.split("/").includes("..") || !isPathWithinProjectRoot(path, cwd, cwd)
					|| (prefix !== root && (!prefix.endsWith("/") || !isPathWithinProjectRoot(path, resolve(cwd, prefix), cwd)))) {
					throw new Error("Use contained relative template roots with a fixed directory before inputs.");
				}
				return path;
			});
			if (!isPathScopeNarrowerOrEqual(scope, role.pathScope, cwd)) throw new Error("Template exceeds role scope.");
		}
		if (brief.reviewerProfile !== undefined) {
			const reviewer = profiles.find(p => p.name === literal(brief.reviewerProfile!));
			if (!scope?.allowWrite || !reviewer || reviewer === role || reviewer.writePolicy !== "read-only" || reviewer.extensions?.length
				|| !reviewer.tools.includes("read") || !isPathScopeNarrowerOrEqual({ ...scope, allowWrite: false }, reviewer.pathScope, cwd)) {
				throw new Error("Use a distinct read-only reviewer authorized for the writer scope.");
			}
		}
	});
	if (used.size !== names.length || JSON.stringify(plan).length > 32768) throw new Error("Unused input or oversized expansion.");
	return plan;
}

import type { WorkflowPlan, WorkflowStep } from "../types.js";

function fields(value: object, allowed: string[]) {
	if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) {
		throw new Error(`Expected only: ${allowed.join(", ")}.`);
	}
}

/** Stable declaration order, never allocation order. */
export function readySteps(steps: WorkflowStep[], accepted: ReadonlySet<string>) {
	return steps.filter(step => !accepted.has(step.id) && step.needs.every(id => accepted.has(id)));
}

export function validateGraph(input: WorkflowPlan, validate: (step: WorkflowStep) => void): WorkflowPlan {
	fields(input, ["steps", "parallelism"]);
	if (!Array.isArray(input.steps) || !input.steps.length || input.steps.length > 16
		|| !Number.isInteger(input.parallelism) || input.parallelism < 1 || input.parallelism > 4) {
		throw new Error("Use 1–16 steps and parallelism 1–4.");
	}
	const ids = new Set<string>();
	for (const step of input.steps) {
		fields(step, ["id", "needs", "brief"]);
		const { id, needs, brief } = step;
		if (typeof id !== "string" || !/^[a-zA-Z][\w-]{0,31}$/.test(id) || ids.has(id)) throw new Error("Invalid or duplicate step ID.");
		ids.add(id);
		if (!Array.isArray(needs) || needs.length >= input.steps.length || needs.includes(id) || new Set(needs).size !== needs.length) {
			throw new Error(`${id}: invalid prerequisites.`);
		}
		fields(brief, ["title", "goal", "taskClass", "profileName", "reviewerProfile", "acceptanceCriteria", "requiredChecks", "contextHints", "expectedOutput", "skills", "pathScope"]);
		if (brief.pathScope !== undefined) {
			fields(brief.pathScope, ["roots", "allowWrite", "allowReadOutsideRoots"]);
			const { roots, allowWrite, allowReadOutsideRoots } = brief.pathScope;
			if (!Array.isArray(roots) || !roots.length || typeof allowWrite !== "boolean" || typeof allowReadOutsideRoots !== "boolean") throw new Error(`${id}: invalid scope.`);
		}
		const checks = brief.requiredChecks ?? [];
		if (typeof brief.expectedOutput !== "string" || !brief.expectedOutput.trim()
			|| [brief.acceptanceCriteria, brief.requiredChecks, brief.contextHints, brief.skills].some(list => list !== undefined
				&& (!Array.isArray(list) || list.length > 128 || list.some(item => typeof item !== "string" || !item.trim())))
			|| checks.some(check => check.length > 1024) || new Set(checks).size !== checks.length || (checks.length && !brief.reviewerProfile)) {
			throw new Error(`${id}: provide expectedOutput, nonblank lists and unique required checks only with review.`);
		}
	}
	const plan = structuredClone(input);
	const accepted = new Set<string>();
	while (accepted.size < ids.size) {
		const wave = readySteps(plan.steps, accepted);
		if (!wave.length) throw new Error("Missing or cyclic prerequisites.");
		for (const step of wave) accepted.add(step.id);
	}
	for (const step of plan.steps) validate(step);
	return plan;
}

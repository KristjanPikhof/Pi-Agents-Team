import type { PlanContext, TeamManager } from "../control-plane/team-manager.js";
import type { TaskBrief, WorkflowPlan } from "../types.js";

export function previewIsolatedTask(
	team: Pick<TeamManager, "previewIsolation" | "startPlan">,
	request: TaskBrief,
	context: PlanContext,
) {
	const { cwd, title, goal, profileName, reviewerProfile, taskClass, acceptanceCriteria,
		requiredChecks, contextHints, pathScope, skills, expectedOutput } = request;
	if (cwd !== context.cwd) throw new Error("Use the session working directory for isolation.");
	if (requiredChecks?.length && !reviewerProfile) {
		throw new Error("Quick mode cannot require checks in isolation. Use Verified or remove the checks.");
	}
	const plan: WorkflowPlan = {
		parallelism: 1,
		steps: [{ id: "task", needs: [], brief: {
			title, goal, profileName, reviewerProfile, taskClass, acceptanceCriteria,
			requiredChecks, contextHints, pathScope, skills,
			expectedOutput: expectedOutput?.trim() || "Summarize the result, files changed, verification and remaining risks.",
		} }],
	};
	const preview = team.previewIsolation(plan, context, { pinTaskPaths: true });
	return {
		...preview,
		start(current: PlanContext): void {
			if (current.cwd !== cwd) throw new Error("Session working directory changed. Preview isolation again.");
			team.startPlan(plan, current, undefined, preview.cwd);
		},
	};
}

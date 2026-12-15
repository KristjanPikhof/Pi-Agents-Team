import { DEFAULT_TEAM_CONFIG } from "../../src/config.js";
import { TeamManager } from "../../src/control-plane/team-manager.js";
import { smoke, smokeFailure } from "./proof.js";

async function main() {
	const session = await smoke();
	const config = structuredClone(DEFAULT_TEAM_CONFIG);
	config.rpc.command = session.command;
	config.modelRouting = { enabled: true, rules: {} };
	const team = new TeamManager({ config, workerManager: session.manager });
	try {
		let workerId: string | undefined;
		for (const reuse of [false, true]) {
			const run = reuse ? session.reuse() : session.first;
			const result = await team.delegateTask({
				title: reuse ? "Reuse smoke" : "Team smoke", goal: run.goal, profileName: "explorer",
				cwd: process.cwd(), model: session.model, reuseWorkerId: workerId, tools: [],
			});
			workerId ??= result.worker.workerId;
			if (workerId !== result.worker.workerId) throw new Error("Different worker");
			const wait = await team.waitForTerminal([workerId], { timeoutMs: 60_000, wakeOnRelay: false });
			if (wait.reason !== "all_terminal" || wait.workers[0]?.status !== "idle") throw new Error("Wait failed");
			const worker = team.getWorkerResult(workerId)?.worker;
			run.verify(worker?.status, worker?.finalAnswer, reuse ? session.first : undefined);
		}
	} finally {
		await session.close(team);
	}
	console.log("Team smoke: same worker, two all_terminal waits; each running at agent_end -> settled idle; distinct markers and assistant provider/model verified");
}

main().catch(smokeFailure);

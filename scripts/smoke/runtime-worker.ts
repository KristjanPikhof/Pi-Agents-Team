import { smoke, smokeFailure } from "./proof.js";

async function main() {
	const session = await smoke();
	const { manager, first, command, model } = session;
	const workerId = "smoke";
	const cwd = process.cwd();
	try {
		await manager.launchWorker({
			workerId, profileName: "explorer", cwd, command, model, verifyModel: true,
			tools: [], extensionMode: "worker-minimal",
			task: { taskId: workerId, title: "Runtime smoke", goal: first.goal, requestedBy: "operator",
				profileName: "explorer", cwd, contextHints: [], createdAt: Date.now() },
		});
		const done = Promise.withResolvers<void>();
		const off = manager.onEvent((_worker, event) => {
			if (event.type === "worker_settled") done.resolve();
			if (event.type === "worker_error" || event.type === "worker_exit") done.reject();
		});
		const timer = setTimeout(() => done.reject(), 60_000);
		try {
			await Promise.all([manager.promptWorker(workerId, first.goal), done.promise]);
		} finally {
			clearTimeout(timer);
			off();
		}
		const state = manager.getWorker(workerId)?.state;
		first.verify(state?.status, state?.finalAnswer);
	} finally {
		await session.close(manager);
	}
	console.log("Runtime smoke: running at agent_end -> settled idle; current marker and assistant provider/model verified");
}

main().catch(smokeFailure);

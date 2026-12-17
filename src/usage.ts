import type { WorkerRuntimeState, WorkerUsageAggregate, WorkerUsageStats } from "./types.js";

function numericField(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function createZeroWorkerUsageAggregate(): WorkerUsageAggregate {
	return {
		workers: 0,
		turns: 0,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		costUsd: 0,
		contextTokens: 0,
	};
}

export function normalizeWorkerUsageAggregate(value: unknown): WorkerUsageAggregate {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return createZeroWorkerUsageAggregate();
	}
	const record = value as Record<string, unknown>;
	return {
		...(record.bestEffort === true && { bestEffort: true }),
		workers: numericField(record.workers),
		turns: numericField(record.turns),
		inputTokens: numericField(record.inputTokens),
		outputTokens: numericField(record.outputTokens),
		cacheReadTokens: numericField(record.cacheReadTokens),
		cacheWriteTokens: numericField(record.cacheWriteTokens),
		costUsd: numericField(record.costUsd),
		contextTokens: numericField(record.contextTokens),
	};
}

export function addWorkerUsageToAggregate(
	aggregate: WorkerUsageAggregate,
	usage: WorkerUsageStats,
	workerCount = 1,
): WorkerUsageAggregate {
	return {
		...((aggregate.bestEffort || usage.bestEffort) && { bestEffort: true }),
		workers: aggregate.workers + workerCount,
		turns: aggregate.turns + usage.turns,
		inputTokens: aggregate.inputTokens + usage.inputTokens,
		outputTokens: aggregate.outputTokens + usage.outputTokens,
		cacheReadTokens: aggregate.cacheReadTokens + usage.cacheReadTokens,
		cacheWriteTokens: aggregate.cacheWriteTokens + usage.cacheWriteTokens,
		costUsd: aggregate.costUsd + usage.costUsd,
		contextTokens: aggregate.contextTokens + (usage.contextTokens ?? 0),
	};
}

export function aggregateWorkerUsage(
	activeWorkers: Iterable<WorkerRuntimeState>,
	retainedUsage: WorkerUsageAggregate = createZeroWorkerUsageAggregate(),
): WorkerUsageAggregate {
	let aggregate = { ...retainedUsage };
	for (const worker of activeWorkers) {
		aggregate = addWorkerUsageToAggregate(aggregate, worker.usage);
	}
	return aggregate;
}

// A fresh RPC session starts at zero. Once reused, late session charges
// cannot reliably be partitioned between the old and new task.
export type CostGroup = { partial: boolean };
export type TaskCost = number | "shared" | "unavailable";

export class WorkerCostAttribution {
	private readonly owners = new Map<string, { taskId?: string; group?: CostGroup }>();

	track(workerId: string, taskId: string, group?: CostGroup) {
		this.owners.set(workerId, { taskId, group });
	}

	markShared(workerId: string) {
		const owner = this.owners.get(workerId);
		if (owner) owner.taskId = undefined;
	}

	remove(workerId: string) {
		const group = this.owners.get(workerId)?.group;
		if (group) group.partial = true;
		this.owners.delete(workerId);
	}

	clear() { this.owners.clear(); }

	task(worker?: WorkerRuntimeState): TaskCost {
		const owner = worker && this.owners.get(worker.workerId);
		if (!owner || !worker?.currentTask || worker.detached) return "unavailable";
		if (owner.taskId !== worker.currentTask.taskId) return "shared";
		const { costUsd, bestEffort } = worker.usage;
		return !bestEffort && Number.isFinite(costUsd) && costUsd > 0 ? costUsd : "unavailable";
	}

	selection(id: string, workers: Record<string, WorkerRuntimeState>) {
		const task = this.task(workers[id]);
		const group = this.owners.get(id)?.group;
		if (!group || task === "shared") return { task };
		let partial = group.partial;
		let workflow = 0;
		for (const [workerId, owner] of this.owners) {
			if (owner.group !== group) continue;
			const amount = this.task(workers[workerId]);
			if (typeof amount === "number") workflow += amount;
			else partial = true;
		}
		return { task, workflow: workflow || "unavailable" as const, partial };
	}
}

export function hasWorkerUsage(usage: WorkerUsageAggregate): boolean {
	return usage.bestEffort === true || usage.turns !== 0
		|| usage.inputTokens !== 0
		|| usage.outputTokens !== 0
		|| usage.cacheReadTokens !== 0
		|| usage.cacheWriteTokens !== 0
		|| usage.costUsd !== 0
		|| usage.contextTokens !== 0;
}

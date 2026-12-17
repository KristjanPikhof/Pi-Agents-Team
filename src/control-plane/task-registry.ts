import { buildDashboardEntries, createDefaultTeamState, normalizePersistedTeamState } from "../config.js";
import { collectPendingRelayQuestions } from "../comms/relay-queue.js";
import { compareWorkerIds, type DelegatedTaskInput, type PersistedTeamState, type WorkerRuntimeState, type WorkerUsageAggregate } from "../types.js";
import { addWorkerUsageToAggregate } from "../usage.js";
import { writeRootsOverlap } from "../safety/path-scope.js";

export interface WriteOwner {
	workerId: string;
	taskId: string;
	roots: string[];
}

export class TaskRegistry {
	writeConflicts<T extends WriteOwner>(roots: string[], owners: Iterable<T>): T[] {
		return Array.from(owners).filter(owner => writeRootsOverlap(roots, owner.roots));
	}

	private state: PersistedTeamState;

	constructor(initialState?: PersistedTeamState) {
		this.state = normalizePersistedTeamState(initialState ?? createDefaultTeamState());
		this.refreshDerivedState();
	}

	restore(nextState: PersistedTeamState): void {
		this.state = normalizePersistedTeamState(nextState);
		this.refreshDerivedState();
	}

	registerTask(task: DelegatedTaskInput): void {
		this.state.taskRegistry[task.taskId] = { ...task };
		this.touch();
	}

	unregisterTask(taskId: string): void {
		delete this.state.taskRegistry[taskId];
		this.touch();
	}

	upsertWorker(worker: WorkerRuntimeState): void {
		this.state.activeWorkers[worker.workerId] = structuredClone(worker);
		this.touch();
	}

	markWorkerExited(workerId: string, reason: string): WorkerRuntimeState | undefined {
		const worker = this.state.activeWorkers[workerId];
		if (!worker) return undefined;
		worker.status = "exited";
		worker.error = reason;
		worker.lastEventAt = Date.now();
		if (worker.lastSummary) {
			worker.lastSummary.status = "exited";
			worker.lastSummary.headline = reason;
			worker.lastSummary.updatedAt = worker.lastEventAt;
		}
		this.touch();
		return structuredClone(worker);
	}

	removeWorker(workerId: string): WorkerRuntimeState | undefined {
		const worker = this.state.activeWorkers[workerId];
		if (!worker) return undefined;
		this.state.prunedWorkerUsageTotals = addWorkerUsageToAggregate(this.state.prunedWorkerUsageTotals, worker.usage);
		delete this.state.activeWorkers[workerId];
		if (worker.currentTask?.taskId) {
			delete this.state.taskRegistry[worker.currentTask.taskId];
		}
		this.touch();
		return structuredClone(worker);
	}

	listWorkers(): WorkerRuntimeState[] {
		return Object.values(this.state.activeWorkers)
			.sort((left, right) => compareWorkerIds(left.workerId, right.workerId))
			.map((worker) => structuredClone(worker));
	}

	getWorker(workerId: string): WorkerRuntimeState | undefined {
		const worker = this.state.activeWorkers[workerId];
		return worker ? structuredClone(worker) : undefined;
	}

	getTask(taskId: string): DelegatedTaskInput | undefined {
		const task = this.state.taskRegistry[taskId];
		return task ? { ...task } : undefined;
	}

	getPrunedWorkerUsageTotals(): WorkerUsageAggregate {
		return structuredClone(this.state.prunedWorkerUsageTotals);
	}

	snapshot(): PersistedTeamState {
		this.refreshDerivedState();
		return structuredClone(this.state);
	}

	private touch(): void {
		this.state.updatedAt = Date.now();
		this.refreshDerivedState();
	}

	private refreshDerivedState(): void {
		this.state.ui.dashboardEntries = buildDashboardEntries(this.state.activeWorkers);
		this.state.ui.lastRenderAt = Date.now();
		this.state.relayQueue = collectPendingRelayQuestions(this.state.activeWorkers);
	}
}

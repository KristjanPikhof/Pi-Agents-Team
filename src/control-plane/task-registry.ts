import { randomUUID } from "node:crypto";
import { buildDashboardEntries, createDefaultTeamState, normalizePersistedTeamState } from "../config.js";
import { collectPendingRelayQuestions } from "../comms/relay-queue.js";
import { compareWorkerIds, type DelegatedTaskInput, type PersistedTeamState, type VerificationRun, type WorkerRuntimeState, type WorkerUsageAggregate } from "../types.js";
import { addWorkerUsageToAggregate } from "../usage.js";
import { fingerprintRevision, launchWorkspace } from "./revision.js";
import { observeLocalCheck, type ApproveCheck } from "./local-check.js";
import { writeRootsOverlap } from "../safety/path-scope.js";

export interface WriteOwner {
	workerId: string;
	taskId: string;
	roots: string[];
}

export interface VerificationEvidence extends VerificationRun {
	evidenceId: string;
	cwd: string;
	fingerprint: string;
}

export class TaskRegistry {
	private readonly workspaces = new Map<string, string>();
	private readonly evidence = new Map<string, VerificationEvidence>();
	private readonly checking = new Set<string>();

	private revision(workerId: string, task: DelegatedTaskInput): string | undefined {
		const workspace = this.workspaces.get(workerId);
		return workspace && fingerprintRevision(task, workspace);
	}

	private matchesDeclaration(run: VerificationRun): boolean {
		const task = this.state.taskRegistry[run.taskId];
		if (!task) return false;
		const required = task.requiredChecks ?? [];
		return required.length === run.checks.length && required.every((label, i) => label === run.checks[i]?.required);
	}

	async verifyWorker(workerId: string, taskId: string, live: () => VerificationRun | undefined,
		approve?: ApproveCheck, signal?: AbortSignal, validate?: (entry: VerificationEvidence) => boolean): Promise<VerificationEvidence | undefined> {
		const run = live();
		const worker = this.state.activeWorkers[workerId];
		const task = worker?.currentTask;
		if (signal?.aborted || !run || run.workerId !== workerId || run.taskId !== taskId || worker?.status !== "idle"
			|| task?.taskId !== taskId || !this.matchesDeclaration(run) || this.checking.has(workerId)) return undefined;
		this.evidence.delete(workerId);
		const fingerprint = this.revision(workerId, task);
		if (!fingerprint) return undefined;
		const entry = { ...run, evidenceId: randomUUID(), cwd: task.cwd, fingerprint };
		if (validate && !validate(structuredClone(entry))) return undefined;
		this.evidence.set(workerId, entry);
		this.checking.add(workerId);
		const current = () => this.evidence.get(workerId) === entry && live()?.runId === run.runId
			&& this.revision(workerId, task) === fingerprint;
		try {
			if (approve) {
				for (const check of entry.checks) {
					const request = { workerId, taskId, runId: run.runId, cwd: task.cwd, required: check.required };
					const result = await observeLocalCheck(request, approve, current, signal);
					if (!current()) {
						this.evidence.delete(workerId);
						return undefined;
					}
					Object.assign(check, signal?.aborted ? { status: "cancelled" } : result);
					if (signal?.aborted) break;
				}
			}
			return structuredClone(entry);
		} catch (error) {
			this.evidence.delete(workerId);
			throw error;
		} finally {
			this.checking.delete(workerId);
		}
	}

	/** Always compare the private original; caller-held reports are not credentials. */
	private currentEvidence(ref: VerificationEvidence, live: VerificationRun | undefined): VerificationEvidence | undefined {
		const entry = this.evidence.get(ref.workerId);
		if (!entry || this.checking.has(ref.workerId) || entry.evidenceId !== ref.evidenceId
			|| entry.taskId !== ref.taskId || entry.runId !== ref.runId || entry.cwd !== ref.cwd
			|| entry.fingerprint !== ref.fingerprint) return undefined;
		const worker = this.state.activeWorkers[entry.workerId];
		if (live?.runId !== entry.runId || !this.matchesDeclaration(entry) || !this.matchesDeclaration(live)
			|| worker?.status !== "idle" || worker.currentTask?.taskId !== entry.taskId
			|| this.revision(entry.workerId, worker.currentTask) !== entry.fingerprint) {
			this.evidence.delete(entry.workerId);
			return undefined;
		}
		return entry;
	}

	isEvidenceCurrent(ref: VerificationEvidence, live: VerificationRun | undefined): boolean {
		return this.currentEvidence(ref, live) !== undefined;
	}

	currentVerification(ref: VerificationEvidence, live: VerificationRun | undefined): VerificationEvidence | undefined {
		const entry = this.currentEvidence(ref, live);
		return entry?.checks.every(check => check.status === "pass") ? structuredClone(entry) : undefined;
	}

	writeConflicts<T extends WriteOwner>(roots: string[], owners: Iterable<T>): T[] {
		return Array.from(owners).filter(owner => writeRootsOverlap(roots, owner.roots));
	}

	private state: PersistedTeamState;

	constructor(initialState?: PersistedTeamState) {
		this.state = normalizePersistedTeamState(initialState ?? createDefaultTeamState());
		this.refreshDerivedState();
	}

	restore(nextState: PersistedTeamState): void {
		this.workspaces.clear();
		this.evidence.clear();
		this.state = normalizePersistedTeamState(nextState);
		this.refreshDerivedState();
	}

	registerTask(task: DelegatedTaskInput, launchingWorkerId?: string): void {
		// Reuse keeps the original process cwd, even if a lexical alias now points elsewhere.
		if (launchingWorkerId) {
			const workspace = launchWorkspace(task.cwd);
			if (workspace) this.workspaces.set(launchingWorkerId, workspace);
			else this.workspaces.delete(launchingWorkerId);
		}
		this.state.taskRegistry[task.taskId] = structuredClone(task);
		this.touch();
	}

	unregisterTask(taskId: string): void {
		for (const entry of this.evidence.values()) {
			if (entry.taskId === taskId) this.evidence.delete(entry.workerId);
		}
		delete this.state.taskRegistry[taskId];
		this.touch();
	}

	upsertWorker(worker: WorkerRuntimeState): void {
		if (worker.status !== "idle" || worker.currentTask?.taskId !== this.evidence.get(worker.workerId)?.taskId) {
			this.evidence.delete(worker.workerId);
		}
		this.state.activeWorkers[worker.workerId] = structuredClone(worker);
		this.touch();
	}

	markWorkerExited(workerId: string, reason: string): WorkerRuntimeState | undefined {
		const worker = this.state.activeWorkers[workerId];
		if (!worker) return undefined;
		this.evidence.delete(workerId);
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
		this.workspaces.delete(workerId);
		const worker = this.state.activeWorkers[workerId];
		if (!worker) return undefined;
		this.state.prunedWorkerUsageTotals = addWorkerUsageToAggregate(this.state.prunedWorkerUsageTotals, worker.usage);
		this.evidence.delete(workerId);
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
		return task ? structuredClone(task) : undefined;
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

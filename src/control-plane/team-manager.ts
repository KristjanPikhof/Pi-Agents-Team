import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { DEFAULT_TEAM_CONFIG } from "../config.js";
import { RpcOutcomeUnknownError } from "../runtime/rpc-client.js";
import { expandTemplate } from "./workflow-template.js";
import { WorkflowRun, type PlanLaunch } from "./workflow-run.js";
import type { WorkflowPlan, WorkflowStep } from "../types.js";
import { validateGraph } from "./workflow-plan.js";
import { ReviewFlow, type ReviewLaunch } from "./review-flow.js";
import type { ApproveCheck } from "./local-check.js";
import { pendingDecisions, type DecisionInbox } from "./decision-inbox.js";
import { TaskRegistry, type VerificationEvidence, type WriteOwner } from "./task-registry.js";
import { resolveWorkerMessageDelivery, type WorkerMessageDeliveryResolved } from "../comms/agent-messaging.js";
import { buildPassivePing } from "../comms/ping.js";
import { buildWorkerTaskPrompt } from "../prompts/contracts.js";
import { rejectPendingDecisionReuse, WorkerManager, type AssistantChunk, type ManagedWorkerRecord, type WorkerActivityEvent, type WorkerConsoleEvent } from "../runtime/worker-manager.js";
import { applyLaunchPolicy, resolvePathScope, selectModel } from "../safety/launch-policy.js";
import { isolatedTaskKinds, previewWorktree } from "./worktree.js";
import { isPathWithinProjectRoot, mapWorktreeScope, touchesWorktree, writeRootKind, writeRoots, writeRootsOverlap } from "../safety/path-scope.js";
import type { WorkerCharge } from "../runtime/event-normalizer.js";
import { aggregateWorkerUsage, WorkerCostAttribution, type CostGroup } from "../usage.js";
import type {
	DelegatedTaskInput,
	TaskBrief,
	PersistedTeamState,
	RelayQuestion,
	TeamConfig,
	TeamPathScope,
	TeamProfileSpec,
	ThinkingLevel,
	WaitRelay,
	WorkerExtensionMode,
	WorkerProjectTrustOverride,
	WorkerRuntimeState,
	WorkerStatus,
	WorkerUsageAggregate,
} from "../types.js";

const TERMINAL_STATUSES: ReadonlySet<WorkerStatus> = new Set<WorkerStatus>([
	"idle",
	"completed",
	"aborted",
	"error",
	"exited",
]);

export function isTerminalWorkerStatus(status: WorkerStatus): boolean {
	return TERMINAL_STATUSES.has(status);
}

/**
 * Statuses where the worker's RPC client has been (or is about to be) disposed.
 * `idle` and `waiting_followup` are terminal for UI purposes but the client is
 * still alive and can legitimately accept a new prompt. The statuses below are
 * "truly done" — prompting them would hit a disposed client and confusingly
 * flip the dashboard back to `running` before throwing. Callers that receive
 * a message for one of these must cancel + re-delegate.
 */
const UNREACHABLE_STATUSES: ReadonlySet<WorkerStatus> = new Set<WorkerStatus>([
	"completed",
	"aborted",
	"error",
	"exited",
]);

export type RoutingMode = "team" | "solo";

export class WriteConflictError extends Error {
	constructor(readonly owners: string, readonly token: string) {
		super(`Write scope overlaps ${owners}. Narrow the scope, defer until settlement, or explicitly override with writeScopeOverride=${token}.`);
	}
}

export interface DelegateTaskRequest extends TaskBrief {
	model?: string;
	orchestratorModel?: string;
	orchestratorThinkingLevel?: ThinkingLevel;
	/**
	 * Trust decision for the visible orchestrator's current project. Undefined
	 * means the Pi runtime did not expose a trust decision (older Pi), so worker
	 * launches must not receive new trust override flags.
	 */
	projectTrusted?: boolean;
	/** Root that the orchestrator trust decision applies to. */
	projectTrustRoot?: string;
	thinkingLevel?: ThinkingLevel;
	tools?: string[];
	systemPromptPath?: string;
	extensionMode?: WorkerExtensionMode;
	reuseWorkerId?: string;
	writeScopeOverride?: string;
}

function normalizeSkills(skills?: string[]) {
	return skills?.map((name) => name.trim()).filter((name) => name.length > 0);
}

export function validateBrief(brief: TaskBrief): void {
	const { title, goal, profileName, cwd, pathScope, skills, expectedOutput, contextHints, acceptanceCriteria, requiredChecks } = brief;
	if (brief.taskClass !== undefined && (typeof brief.taskClass !== "string" || !/^[a-zA-Z][\w-]{0,31}$/.test(brief.taskClass))) throw new Error("Invalid task class.");
	const lists = [pathScope?.roots, skills, contextHints, acceptanceCriteria, requiredChecks];
	if (lists.some(list => list && (!Array.isArray(list) || list.length > 128))) throw new Error("Use at most 128 entries per brief list.");
	const fields = [title, goal, profileName, brief.reviewerProfile ?? "", cwd, expectedOutput ?? "", ...lists.flatMap(list => list ?? [])];
	if (fields.some(value => typeof value !== "string") || fields.reduce((size, value) => size + value.length, 0) > 32768) {
		throw new Error("Task brief must contain at most 32768 characters of text.");
	}
	if (!title.trim() || !goal.trim()) throw new Error("Provide a task title and goal.");
	if (!profileName.trim() || (brief.reviewerProfile !== undefined && !brief.reviewerProfile.trim())) throw new Error("Choose nonblank role names.");
	if ([cwd, ...(pathScope?.roots ?? [])].some(path => !path.trim() || /[\x00-\x1f\x7f-\x9f]/.test(path))) {
		throw new Error("Provide nonblank cwd and scope paths without control characters.");
	}
}

const REUSABLE_STATUSES: ReadonlySet<WorkerStatus> = new Set<WorkerStatus>(["idle", "waiting_followup"]);
const REUSE_CONTEXT_HARD_PERCENT = 80;
const REUSE_CONTEXT_MIN_REMAINING_TOKENS = 32768;
const ACTIVE_PING_REFRESH_TIMEOUT_MS = 2_000;

function toolsetEqual(a: string[] | undefined, b: string[] | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	if (a.length !== b.length) return false;
	const sortedA = [...a].sort();
	const sortedB = [...b].sort();
	return sortedA.every((value, index) => value === sortedB[index]);
}

function orderedArrayEqual(a: string[] | undefined, b: string[] | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	if (a.length !== b.length) return false;
	return a.every((value, index) => value === b[index]);
}

function rejectSaturatedReuse(worker: WorkerRuntimeState): void {
	const percent = worker.usage.contextPercent;
	const remaining = worker.usage.contextRemainingTokens;
	const saturatedByPercent = percent !== undefined && percent >= REUSE_CONTEXT_HARD_PERCENT;
	const saturatedByRemaining = remaining !== undefined && remaining <= REUSE_CONTEXT_MIN_REMAINING_TOKENS;
	if (!saturatedByPercent && !saturatedByRemaining) return;

	const details = [
		percent !== undefined ? `contextPercent=${percent}%` : undefined,
		remaining !== undefined ? `contextRemainingTokens=${remaining}` : undefined,
	].filter((value): value is string => value !== undefined);
	throw new Error(
		`Cannot reuse worker ${worker.workerId}: context budget is saturated${details.length > 0 ? ` (${details.join(", ")})` : ""}. Delegate fresh (omit reuseWorkerId).`,
	);
}

function resolveWorkerProjectTrustOverride(request: DelegateTaskRequest, launchCwd: string): WorkerProjectTrustOverride | undefined {
	if (request.projectTrusted === undefined) return undefined;
	const projectRoot = request.projectTrustRoot ?? request.cwd;
	if (!isPathWithinProjectRoot(launchCwd, projectRoot, projectRoot)) return undefined;
	return request.projectTrusted ? "approve" : "no-approve";
}

export interface AgentResult {
	worker: WorkerRuntimeState;
	task?: DelegatedTaskInput;
}

export interface AgentMessageResult extends AgentResult {
	relayId?: string;
	refreshWarning?: string;
	delivery: WorkerMessageDeliveryResolved;
	previousStatus: WorkerStatus;
}

export type BroadcastReceipt =
	| (AgentMessageResult & { outcome: "delivered" | "uncertain" })
	| { worker: WorkerRuntimeState; outcome: "failed" | "skipped" | "uncertain"; reason: string; delivery?: never };

export interface PingAgentsRequest {
	workerIds?: string[];
	mode?: "passive" | "active";
}

type ActiveRefreshOutcome =
	| { status: "refreshed" }
	| { status: "registry_only"; message: string }
	| { status: "failed" | "timeout"; message: string };

interface WriteReservation extends WriteOwner {
	scope: TeamPathScope;
	kinds: string[];
	cwd: string;
	approved: Map<string, string[]>;
	stopping?: "pending" | "failed";
	generation: string;
	prompted: boolean;
}

export type PlanContext = Pick<DelegateTaskRequest, "cwd" | "projectTrusted" | "projectTrustRoot" | "orchestratorModel" | "orchestratorThinkingLevel">;

export class TeamManager {
	private plan?: WorkflowRun;
	private readonly worktrees = new Map<string, ReturnType<ReturnType<typeof previewWorktree>["create"]>>();
	private isolation?: { draft: ReturnType<typeof previewWorktree>; preview: string; taskKinds?: string[] };
	private disposed = false;
	private readonly reviews = new Map<string, ReviewFlow>();
	private readonly plannedReviews = new WeakSet<ReviewFlow>();
	private readonly approveCheck?: ApproveCheck;
	private readonly liveModel?: () => string | undefined;
	private readonly writers = new Map<string, WriteReservation>();
	private readonly events = new EventEmitter();
	private readonly registry: TaskRegistry;
	private readonly workerManager: WorkerManager;
	private workerCounter = 0;
	private taskCounter = 0;
	private _routingMode: RoutingMode;
	private readonly activePingTimeoutMs: number;
	private readonly broadcastTimeoutMs: number;
	private readonly pendingReplies = new Set<string>();
	private readonly activeRefreshes = new Map<string, Promise<ActiveRefreshOutcome>>();
	readonly displayCost: boolean;
	private readonly costs = new WorkerCostAttribution();

	constructor(options?: {
		config?: TeamConfig;
		registry?: TaskRegistry;
		workerManager?: WorkerManager;
		routingMode?: RoutingMode;
		displayCost?: boolean;
		activePingTimeoutMs?: number;
		broadcastTimeoutMs?: number;
		approveCheck?: ApproveCheck;
		liveModel?: () => string | undefined;
	}) {
		this.approveCheck = options?.approveCheck;
		this.liveModel = options?.liveModel;
		this.config = options?.config ?? DEFAULT_TEAM_CONFIG;
		this.registry = options?.registry ?? new TaskRegistry();
		this.workerManager = options?.workerManager ?? new WorkerManager();
		this._routingMode = options?.routingMode ?? "team";
		this.activePingTimeoutMs = options?.activePingTimeoutMs ?? ACTIVE_PING_REFRESH_TIMEOUT_MS;
		this.broadcastTimeoutMs = options?.broadcastTimeoutMs ?? 5_000;
		this.displayCost = options?.displayCost !== false;
		this.workerManager.onEvent((worker, event) => {
			const { workerId, status } = worker.state;
			const owner = this.writers.get(workerId);
			if (owner && event.type === "worker_error" && event.outcomeUnknown && !owner.stopping) {
				// Transport failure is not proof Pi rejected the prompt. Stop the process
				// even when the caller already timed out and no longer observes the RPC.
				void this.stopWriter(owner).catch(() => { /* Keep ownership until a confirmed exit. */ });
			} else if (owner?.stopping === "failed" && event.type === "worker_exit") {
				this.writers.delete(workerId);
				this.plan?.schedule();
			} else if (owner && (UNREACHABLE_STATUSES.has(status) || (owner.prompted && status === "idle"))) {
				// Stats refresh during reuse can still publish the previous idle task.
				this.releaseWrite(owner);
			}
			// Usage snapshots repeat terminal status; only a new failure can stop a workflow.
			const previous = this.plan || (UNREACHABLE_STATUSES.has(status) && worker.state.currentTask?.reviewStep)
				? this.registry.getWorker(workerId) : undefined;
			const failure = UNREACHABLE_STATUSES.has(status) && worker.state.currentTask?.reviewStep && previous?.status !== status;
			if (this.plan && (previous?.status !== status || previous?.currentTask?.taskId !== worker.state.currentTask?.taskId)) this.plan.schedule();
			this.registry.upsertWorker(worker.state);
			if (failure) {
				const flow = this.reviewFor(workerId);
				if (status !== "error" || !flow?.allowReviewerFailure(workerId)) flow?.stop(workerId);
			}
			this.events.emit("state_change", this.snapshot());
		});
	}

	get routingMode(): RoutingMode {
		return this._routingMode;
	}

	setRoutingMode(mode: RoutingMode): void {
		if (this._routingMode === mode) return;
		if (mode === "solo") {
			this.plan?.stop();
			this.stopReviews();
		}
		this._routingMode = mode;
		this.events.emit("state_change", this.snapshot());
	}

	private nextWorkerId(): string {
		do {
			this.workerCounter += 1;
			const candidate = `w${this.workerCounter}`;
			if (!this.registry.getWorker(candidate)) return candidate;
		} while (this.workerCounter < 10000);
		throw new Error("Could not allocate worker id");
	}

	private nextTaskId(): string {
		this.taskCounter += 1;
		return `t${this.taskCounter}`;
	}

	resolveWorkerId(input: string): string | undefined {
		const trimmed = input.trim();
		if (!trimmed) return undefined;
		const direct = this.registry.getWorker(trimmed);
		if (direct) return direct.workerId;

		const numeric = /^\d+$/.test(trimmed) ? `w${trimmed}` : undefined;
		if (numeric) {
			const byNumeric = this.registry.getWorker(numeric);
			if (byNumeric) return byNumeric.workerId;
		}

		const lowered = trimmed.toLowerCase();
		const matches = this.registry.listWorkers().filter((worker) => worker.workerId.toLowerCase().startsWith(lowered));
		if (matches.length === 1) return matches[0].workerId;
		return undefined;
	}

	readonly config: TeamConfig;

	onStateChange(listener: (state: PersistedTeamState) => void): () => void {
		this.events.on("state_change", listener);
		return () => this.events.off("state_change", listener);
	}

	onBeforePrompt(listener: (state: PersistedTeamState) => void): () => void {
		this.events.on("before_prompt", listener);
		return () => this.events.off("before_prompt", listener);
	}

	restore(state: PersistedTeamState): void {
		this.worktrees.clear();
		this.isolation = undefined;
		this.plan?.stop();
		this.plan = undefined;
		this.stopReviews();
		this.reviews.clear();
		const restored = structuredClone(state);
		for (const worker of Object.values(restored.activeWorkers)) {
			if (!this.workerManager.hasWorker(worker.workerId)) worker.detached = true;
		}
		this.costs.clear();
		this.registry.restore(restored);
		for (const worker of this.registry.listWorkers()) {
			const match = /^w(\d+)$/.exec(worker.workerId);
			if (match) this.workerCounter = Math.max(this.workerCounter, Number(match[1]));
		}
		for (const taskId of Object.keys(state.taskRegistry ?? {})) {
			const match = /^t(\d+)$/.exec(taskId);
			if (match) this.taskCounter = Math.max(this.taskCounter, Number(match[1]));
		}
		this.events.emit("state_change", this.snapshot());
	}

	snapshot(): PersistedTeamState {
		return this.registry.snapshot();
	}

	listWriteOwners(): WriteOwner[] {
		return Array.from(this.writers.values(), ({ workerId, taskId, roots }) => ({ workerId, taskId, roots: [...roots] }));
	}

	private currentWriters() {
		// Keep original roots reserved, but bind approvals to the current physical targets.
		return Array.from(this.writers.values(), owner => {
			const current = writeRoots(owner.scope, owner.cwd);
			return { ...owner, current, roots: [...new Set([...owner.roots, ...current])] };
		});
	}

	private reserveWrite(workerId: string, task: DelegatedTaskInput, action: "launch" | "reuse" | "wake", override?: string): WriteReservation | undefined {
		if (!task.pathScope?.allowWrite) return undefined;
		const scope = structuredClone(task.pathScope);
		const roots = writeRoots(scope, task.cwd);
		if (this.writers.has(workerId)) throw new Error(`Worker ${workerId} already has a reserved write task.`);
		const conflicts = this.registry.writeConflicts(roots, this.currentWriters());
		const stopping = conflicts.find(c => c.stopping);
		if (stopping) throw new Error(`Write scope overlaps ${stopping.workerId}/${stopping.taskId} during shutdown. Narrow or defer until it stops.`);
		if (conflicts.length) {
			// Fresh retries allocate new IDs. Reuse and wake must target the same worker.
			const target = action === "launch" ? task.profileName : workerId;
			const key = [action, target, roots, conflicts.map(c => [c.generation, c.roots, c.current])];
			const token = createHash("sha256").update(JSON.stringify(key)).digest("hex");
			if (override !== token) {
				const owners = conflicts.map(c => `${c.workerId}/${c.taskId} ${JSON.stringify(c.roots)}`).join(", ");
				throw new WriteConflictError(owners, token);
			}
		}
		const owner = {
			workerId, taskId: task.taskId, scope, cwd: task.cwd, roots, generation: randomUUID(), prompted: false,
			kinds: roots.map(writeRootKind), approved: new Map(conflicts.map(c => [c.generation, c.current])),
		};
		this.writers.set(workerId, owner);
		return owner;
	}

	private validateWrite(owner: WriteReservation | undefined, task: DelegatedTaskInput): void {
		if (!owner) return;
		const profile = this.workspaceProfile(task.profileName, task.cwd);
		if (!profile || this.writers.get(owner.workerId) !== owner) throw new Error("Write reservation expired.");
		const scope = resolvePathScope({ profile, cwd: task.cwd, pathScope: task.pathScope }, this.config, profile.tools);
		if (!orderedArrayEqual(owner.roots, writeRoots(scope, task.cwd)) || !orderedArrayEqual(owner.kinds, owner.roots.map(writeRootKind))) {
			throw new Error("Write scope changed before prompting. Re-delegate with the updated roots.");
		}
		// Any original overlap was explicitly approved by the later reservation.
		for (const other of this.registry.writeConflicts(owner.roots, this.currentWriters())) {
			if (other.workerId === owner.workerId) continue;
			const approvedByOwner = orderedArrayEqual(owner.approved.get(other.generation), other.current);
			const approvedByPeer = orderedArrayEqual(other.approved.get(owner.generation), owner.roots)
				&& orderedArrayEqual(this.writers.get(other.workerId)?.roots, other.current);
			if (other.stopping || (!approvedByOwner && !approvedByPeer)) {
				throw new Error(`Write scope changed for ${other.workerId}/${other.taskId}. Narrow or defer and retry.`);
			}
		}
		owner.prompted = true;
	}

	private releaseWrite(owner: WriteReservation | undefined): void {
		if (owner && !owner.stopping && this.writers.get(owner.workerId) === owner) {
			this.writers.delete(owner.workerId);
			this.plan?.schedule();
		}
	}

	private async stopWriter(owner: WriteReservation): Promise<void> {
		owner.stopping = "pending";
		try {
			await this.workerManager.shutdownWorker(owner.workerId);
		} catch (error) {
			owner.stopping = "failed";
			throw error;
		}
		owner.stopping = undefined;
		this.releaseWrite(owner);
	}

	private async promptTask(workerId: string, task: DelegatedTaskInput, owner?: WriteReservation, signal?: AbortSignal, reviewProof?: string, requireDeliverable = false): Promise<void> {
		try {
			await this.workerManager.promptWorker(workerId, buildWorkerTaskPrompt(task, reviewProof, requireDeliverable), signal, requireDeliverable);
			signal?.throwIfAborted();
		} catch (error) {
			// Aborting the ACK observer does not stop Pi. Settlement or confirmed cleanup releases a live writer.
			if (!owner?.prompted || this.workerManager.getWorker(workerId)?.state.status !== "running") this.releaseWrite(owner);
			throw error;
		}
	}

	private createTask(request: DelegateTaskRequest, pathScope: TeamPathScope | undefined, skills: string[] | undefined): DelegatedTaskInput {
		return {
			taskId: this.nextTaskId(), title: request.title, goal: request.goal, requestedBy: "orchestrator",
			profileName: request.profileName, cwd: request.cwd, contextHints: request.contextHints ?? [],
			acceptanceCriteria: request.acceptanceCriteria, requiredChecks: request.requiredChecks,
			expectedOutput: request.expectedOutput, pathScope, skills: skills?.length ? skills : undefined,
			orchestratorThinkingLevel: request.orchestratorThinkingLevel, createdAt: Date.now(),
		};
	}

	private stopReviews() {
		for (const flow of this.reviews.values()) flow.stop();
	}

	private reviewFor(id: string) {
		for (const flow of this.reviews.values()) if (flow.ids.has(id)) return flow;
	}

	private stopReview(id: string) {
		this.reviewFor(id)?.stop(id);
	}

	reviewReceipt(id: string) {
		if (!this.registry.getWorker(id)?.currentTask?.reviewStep) return;
		const flow = this.reviewFor(id);
		if (!flow) return;
		const receipt = flow.receipt();
		if (this.plannedReviews.has(flow) && receipt.state === "incomplete") {
			receipt.next = "Inspect the blocked plan in /team [l]. Standalone review retry is unavailable.";
		}
		return receipt;
	}

	retryReview(id: string) {
		const flow = this.reviews.get(id);
		if (!flow) throw new Error("Select the original implementation worker to retry review.");
		if (this.plannedReviews.has(flow)) throw new Error("Plan reviews cannot be retried outside their dependency and concurrency gates.");
		void flow.retry().then(() => this.events.emit("state_change", this.snapshot()));
	}

	workspaceProfile(name: string, cwd: string) {
		const profile = this.config.profiles.find(p => p.name === name);
		const tree = this.worktrees.get(cwd);
		if (!tree || !profile) return profile;
		return { ...profile, pathScope: mapWorktreeScope(profile.pathScope, tree.source, cwd) };
	}

	listWorktrees() {
		return Array.from(this.worktrees.values(), ({ cwd, base, source }) => ({ cwd, base, source }));
	}

	private assertOutsideWorktrees(cwd: string, scope?: TeamPathScope) {
		for (const root of this.worktrees.keys()) {
			if (touchesWorktree(root, cwd, scope)) throw new Error("Isolated worktrees are reserved for their confirmed plan.");
		}
	}

	private assertWorkspaceFree(cwd: string) {
		const overlaps = (task: DelegatedTaskInput) => touchesWorktree(cwd, task.cwd, task.pathScope);
		// Pending launches have registry tasks before runtime records; reuse and
		// shutdown can retain write reservations between task registrations.
		const snapshot = this.snapshot();
		if (Object.values(snapshot.taskRegistry).some(overlaps)
			|| Object.values(snapshot.activeWorkers).some(worker => worker.currentTask && overlaps(worker.currentTask))
			|| this.currentWriters().some(owner => touchesWorktree(cwd, owner.cwd) || writeRootsOverlap([cwd], owner.roots))
			|| this.workerManager.listWorkers().some(({ state }) => {
				const launch = this.workerManager.getLaunchSnapshot(state.workerId);
				return !launch || touchesWorktree(cwd, launch.cwd) || (state.currentTask && overlaps(state.currentTask));
			})) throw new Error("Finish or cancel overlapping work and prune its workers first.");
	}

	removeWorktree(cwd: string, context: PlanContext, confirmed: boolean) {
		const tree = this.worktrees.get(cwd);
		if (this.disposed || !tree || tree.source !== context.cwd || context.projectTrusted !== true || !context.projectTrustRoot
			|| !isPathWithinProjectRoot(tree.source, context.projectTrustRoot, tree.source)) throw new Error("Not an owned worktree in this trusted session.");
		if (this.plan && !this.plan.finished) throw new Error("Finish or cancel the plan and prune its workers before cleanup.");
		this.assertWorkspaceFree(cwd);
		tree.remove(confirmed);
		this.worktrees.delete(cwd);
	}

	ownsCheckWorkspace(source: string, cwd: string) {
		const tree = this.worktrees.get(cwd);
		if (!tree || tree.source !== source || this.disposed) return false;
		tree.assertOwned();
		return true;
	}

	private planScope({ brief }: WorkflowStep, cwd: string) {
		const profile = this.workspaceProfile(brief.profileName, cwd);
		if (!profile) throw new Error("Unavailable profile.");
		return resolvePathScope({ profile, cwd, pathScope: brief.pathScope }, this.config, profile.tools);
	}

	previewModels(request: Pick<DelegateTaskRequest, "profileName" | "reviewerProfile" | "taskClass" | "model" | "orchestratorModel">) {
		const describe = (name: string, review = false) => {
			const profile = this.config.profiles.find(p => p.name === name);
			if (!profile) throw new Error(`Unknown team profile: ${name}`);
			const { model, reason } = selectModel({ profile, orchestratorModel: request.orchestratorModel,
				model: review ? undefined : request.model, taskClass: review ? undefined : request.taskClass }, this.config);
			if (this.config.modelRouting?.enabled && !model?.trim()) throw new Error("No resolved worker model. Select a host model or pin the role.");
			return `${model ?? "default"} (${reason})`;
		};
		return describe(request.profileName) + (request.reviewerProfile !== undefined ? `; review: ${describe(request.reviewerProfile, true)}` : "");
	}

	private validateLiveModel(request: DelegateTaskRequest) {
		if (!this.config.modelRouting?.enabled) return;
		const preview = this.previewModels(request);
		if (this.liveModel && preview !== this.previewModels({ ...request, orchestratorModel: this.liveModel() })) {
			throw new Error("Host model changed. Review the model selection again.");
		}
	}

	previewTemplate(name: string, inputs: unknown, context: PlanContext, goals?: unknown) {
		const template = this.config.templates?.find(item => item.name === name);
		if (!template || this.disposed || this.routingMode !== "team" || context.projectTrusted !== true) {
			throw new Error("Templates require an active trusted team session.");
		}
		const plan = expandTemplate(template, inputs, this.config.profiles, context.cwd, goals);
		return this.previewPlan(plan, context.cwd, context.orchestratorModel);
	}

	previewPlan(input: WorkflowPlan, cwd: string, orchestratorModel?: string) {
		const plan = this.validatePlan(input, cwd);
		const rows = plan.steps.map(step => {
			const scope = this.planScope(step, cwd);
			const conflict = this.planConflict(step, cwd);
			const models = this.previewModels({ ...step.brief, orchestratorModel });
			return { scope, models, roots: writeRoots(scope, cwd), reason: [step.needs.length ? `needs ${step.needs.join(", ")}` : "", conflict].filter(Boolean).join("; ") || "ready" };
		});
		return { plan, rows };
	}

	planConflict(step: WorkflowStep, cwd: string) {
		const conflicts = this.registry.writeConflicts(writeRoots(this.planScope(step, cwd), cwd), this.currentWriters());
		if (conflicts.length) return `write owner ${conflicts.map(c => `${c.workerId}/${c.taskId}`).join(", ")}`;
	}

	isPlanPromptCurrent(id: string) { return this.workerManager.isPlanPromptCurrent(id); }

	planDeliverable(id: string, taskId: string) {
		if (!this.isPlanPromptCurrent(id)) return;
		const run = this.workerManager.getVerificationRun(id);
		const answer = this.registry.getWorker(id)?.finalAnswer;
		if (run?.taskId !== taskId || !answer || answer.match(/^\s*deliverable:.*$/gim)?.join().trim() !== "deliverable: ready") return;
		const headlines = answer.match(/^headline:.*$/gim);
		if (headlines?.length === 1 && !/^(?:none|n\/a|null|unknown|-|)$/i.test(headlines[0]!.slice(9).trim())) return run.runId;
	}

	previewIsolation(input: WorkflowPlan, context: PlanContext, options?: { pinTaskPaths: true }) {
		this.assertOutsideWorktrees(context.cwd);
		const draft = previewWorktree({ ...context, allowWorkerPathsOutsideProject: this.config.safety.allowWorkerPathsOutsideProject });
		const preview = this.previewPlan(input, context.cwd, context.orchestratorModel);
		for (const row of preview.rows) mapWorktreeScope(row.scope, draft.source, draft.cwd);
		if (options?.pinTaskPaths && preview.rows.length !== 1) throw new Error("Task isolation requires one step.");
		const taskKinds = options?.pinTaskPaths ? isolatedTaskKinds(draft.source, preview.rows[0]!.roots) : undefined;
		this.isolation = { draft, preview: JSON.stringify(preview), taskKinds };
		return { cwd: draft.cwd, base: draft.base, source: draft.source };
	}

	startPlan(input: WorkflowPlan, context: PlanContext, signal?: AbortSignal, confirmedWorkspace?: string) {
		signal?.throwIfAborted();
		if (this.disposed || this.routingMode !== "team" || (this.plan && !this.plan.finished)) throw new Error("Team unavailable or plan still active.");
		let { cwd, projectTrusted, projectTrustRoot } = context;
		const { orchestratorModel, orchestratorThinkingLevel } = context;
		this.assertOutsideWorktrees(cwd);
		let preview = this.previewPlan(input, cwd, orchestratorModel);
		let taskKinds: string[] | undefined;
		for (const row of preview.rows) this.assertOutsideWorktrees(cwd, row.scope);
		if (confirmedWorkspace !== undefined) {
			const pending = this.isolation;
			this.isolation = undefined;
			if (!pending || confirmedWorkspace !== pending.draft.cwd || pending.preview !== JSON.stringify(preview)) throw new Error("Review the isolated plan again.");
			taskKinds = pending.taskKinds;
			this.assertWorkspaceFree(pending.draft.cwd);
			const tree = pending.draft.create({ ...context, allowWorkerPathsOutsideProject: this.config.safety.allowWorkerPathsOutsideProject }, true);
			this.worktrees.set(tree.cwd, tree);
			cwd = tree.cwd;
			projectTrusted = false;
			projectTrustRoot = cwd;
			preview.plan.steps.forEach((step, i) => {
				step.brief.pathScope = mapWorktreeScope(preview.rows[i]!.scope, tree.source, cwd);
			});
			preview = this.previewPlan(preview.plan, cwd, orchestratorModel);
		}
		const { plan, rows } = preview;
		this.plan?.stop();
		const group = { partial: false };
		this.plan = new WorkflowRun(this, plan, cwd, async (step, abort, hooks) => {
			const roots = writeRoots(this.planScope(step, cwd), cwd);
			if (!orderedArrayEqual(rows[plan.steps.indexOf(step)]!.roots, roots) || (taskKinds && !orderedArrayEqual(taskKinds, roots.map(writeRootKind)))) {
				throw new Error("Write roots changed since confirmation.");
			}
			return this.launchTask({ ...step.brief, cwd, projectTrusted, projectTrustRoot, orchestratorModel, orchestratorThinkingLevel }, abort, undefined, hooks, group);
		}, () => this.events.emit("state_change", this.snapshot()));
		this.plan.start(signal);
		return this.plan.view();
	}

	stopPlan() { this.plan?.stop(); }

	planView() { return this.plan?.view(); }

	async cancelPlanStep(owner: string, taskId: string, onStopped: () => void) {
		const flow = this.reviews.get(owner);
		if (flow && this.plannedReviews.has(flow) && !flow.signal.aborted) return flow.cancelActive(onStopped);
		const worker = this.getWorkerStatus(owner);
		if (worker?.currentTask?.taskId === taskId && this.isPlanPromptCurrent(owner)
			&& (worker.status === "running" || worker.status === "waiting_followup")) {
			await this.cancelWorker(owner, onStopped);
		} else onStopped();
	}

	async planAction(planId: string, id: string, action: "cancel" | "retry") {
		if (!this.plan || planId !== this.plan.id || this.routingMode !== "team") throw new Error("Plan changed or stopped.");
		await this.plan.act(id, action);
	}

	validatePlan(input: WorkflowPlan, cwd: string) {
		return validateGraph(input, ({ brief }) => {
			const request = { ...brief, cwd };
			validateBrief(request);
			const profile = this.workspaceProfile(brief.profileName, cwd);
			if (!profile) throw new Error(`Unknown team profile: ${brief.profileName}`);
			const { pathScope } = applyLaunchPolicy({ profile, cwd, pathScope: brief.pathScope }, this.config);
			writeRoots(pathScope, cwd);
			if (brief.reviewerProfile !== undefined) {
				const task = { ...request, taskId: "preview", requestedBy: "orchestrator" as const, pathScope,
					contextHints: brief.contextHints ?? [], createdAt: Date.now() };
				this.createReview(request, task).stopWithoutCascade();
			}
		});
	}

	private createReview(request: DelegateTaskRequest, task: DelegatedTaskInput, group?: CostGroup) {
		return new ReviewFlow(this, request, task,
			(child, abort, step) => this.launchTask(child, abort, step, undefined, group), this.approveCheck);
	}

	async delegateTask(request: DelegateTaskRequest, signal?: AbortSignal): Promise<AgentResult> {
		return this.launchTask(request, signal);
	}

	private resolveLaunchPlan(request: DelegateTaskRequest, profile: TeamProfileSpec) {
		return applyLaunchPolicy(
			{
				cwd: request.cwd,
				profile,
				taskClass: request.taskClass,
				pathScope: request.pathScope,
				model: request.model,
				orchestratorModel: request.orchestratorModel,
				orchestratorThinkingLevel: request.orchestratorThinkingLevel,
				thinkingLevel: request.thinkingLevel,
				tools: request.tools,
				extensionMode: request.extensionMode,
				systemPromptPath: request.systemPromptPath,
			},
			this.config,
		);
	}

	private async launchTask(request: DelegateTaskRequest, signal?: AbortSignal, hooks?: ReviewLaunch, plan?: PlanLaunch, group?: CostGroup): Promise<AgentResult> {
		validateBrief(request);
		request = structuredClone(request);
		const tree = this.worktrees.get(request.cwd);
		if (tree) {
			if (!hooks && !plan) throw new Error("Isolated worktrees are reserved for their confirmed plan.");
			tree.assertOwned();
			mapWorktreeScope(request.pathScope, tree.cwd, tree.cwd);
		}
		const profile = this.workspaceProfile(request.profileName, request.cwd);
		if (!profile) {
			const available = this.config.profiles.map((item) => item.name).join(", ") || "(none)";
			throw new Error(
				`Unknown team profile: ${request.profileName}. Configured profiles: ${available}.`,
			);
		}

		this.validateLiveModel(request);
		if (request.reuseWorkerId) {
			if (request.reviewerProfile !== undefined) throw new Error("Review requires a fresh scoped writer.");
			return this.reuseWorkerForTask(request, signal);
		}
		const launchPlan = this.resolveLaunchPlan(request, profile);
		if (!tree) this.assertOutsideWorktrees(launchPlan.cwd, launchPlan.pathScope);
		const projectTrust = resolveWorkerProjectTrustOverride(request, launchPlan.cwd);
		const workerId = this.nextWorkerId();
		const skills = normalizeSkills(request.skills);
		const task = this.createTask(request, launchPlan.pathScope, skills);
		const { taskId } = task;

		if (request.reviewerProfile !== undefined) group ??= { partial: false };
		const flow = request.reviewerProfile === undefined ? undefined : this.createReview(request, task, group);
		if (hooks || flow) task.reviewStep = hooks?.step ?? "implementation";
		const owner = this.reserveWrite(workerId, task, "launch", request.writeScopeOverride);
		if (flow) {
			if (plan) this.plannedReviews.add(flow);
			flow.bind(workerId, signal);
			signal = flow.signal;
			this.reviews.set(workerId, flow);
		}
		hooks?.allocated(workerId);
		plan?.allocated(workerId, taskId);
		this.registry.registerTask(task, workerId);

		let worker: ManagedWorkerRecord;
		try {
			worker = await this.workerManager.launchWorker({
				workerId,
				profileName: request.profileName,
				task,
				cwd: launchPlan.cwd,
				model: launchPlan.model,
				verifyModel: this.config.modelRouting?.enabled,
				thinkingLevel: launchPlan.thinkingLevel,
				tools: launchPlan.tools,
				workerExtensions: launchPlan.workerExtensions,
				systemPromptPath: launchPlan.systemPromptPath,
				extensionMode: launchPlan.extensionMode,
				projectTrust,
				command: this.config.rpc.command,
				baseArgs: this.config.rpc.args,
				// Only enable Pi's skill discovery when the task actually requested
				// skills. Without this the worker launches with `--no-skills` (set in
				// buildWorkerProcessArgs), the available skill context is omitted, and
				// the task prompt's requested-skill instructions are impossible to
				// satisfy.
				allowSkills: task.skills !== undefined && task.skills.length > 0,
				signal,
			});
		} catch (error) {
			flow?.stopWithoutCascade();
			this.reviews.delete(workerId);
			this.releaseWrite(owner);
			this.registry.removeWorker(workerId);
			this.registry.unregisterTask(taskId);
			this.events.emit("state_change", this.snapshot());
			throw error;
		}

		this.registry.upsertWorker(worker.state);
		try {
			signal?.throwIfAborted();
			this.events.emit("before_prompt", this.snapshot());
			signal?.throwIfAborted();
			this.validateLiveModel(request);
			tree?.assertOwned();
			if (tree) mapWorktreeScope(task.pathScope, tree.cwd, tree.cwd);
			else this.assertOutsideWorktrees(task.cwd, task.pathScope);
			hooks?.beforePrompt();
			plan?.beforePrompt();
			this.validateWrite(owner, task);
		} catch (error) {
			flow?.stopWithoutCascade();
			this.reviews.delete(workerId);
			this.releaseWrite(owner);
			try {
				await this.workerManager.shutdownWorker(workerId);
			} catch {
				// Preserve the checkpoint/cancellation error; process disposal is bounded.
			}
			await this.workerManager.removeWorker(workerId);
			this.registry.removeWorker(workerId);
			this.registry.unregisterTask(taskId);
			this.events.emit("state_change", this.snapshot());
			throw error;
		}
		if (this.displayCost) this.costs.track(workerId, taskId, group);
		await this.promptTask(workerId, task, owner, task.reviewStep || plan ? signal : undefined, hooks?.reviewProof, !!plan && !flow);
		const liveWorker = this.workerManager.getWorker(workerId);
		if (liveWorker) {
			this.registry.upsertWorker(liveWorker.state);
		}
		this.events.emit("state_change", this.snapshot());
		const result = { worker: liveWorker?.state ?? worker.state, task };
		if (flow) void flow.run(structuredClone(result)).then(() => {
			this.plan?.schedule();
			this.events.emit("state_change", this.snapshot());
		});
		return result;
	}

	listWorkers(): WorkerRuntimeState[] {
		return this.registry.listWorkers();
	}

	getWorkerStatus(workerId: string): WorkerRuntimeState | undefined {
		return this.registry.getWorker(workerId);
	}

	getWorkerResult(workerId: string): AgentResult | undefined {
		const worker = this.registry.getWorker(workerId);
		if (!worker) return undefined;
		return {
			worker,
			task: worker.currentTask ? this.registry.getTask(worker.currentTask.taskId) : undefined,
		};
	}

	verifyWorker(workerId: string, taskId: string, approve?: ApproveCheck, signal?: AbortSignal, validate?: (entry: VerificationEvidence) => boolean) {
		return this.registry.verifyWorker(workerId, taskId, () => this.workerManager.getVerificationRun(workerId), approve, signal, validate);
	}

	/** Freshness alone is informational; this never authorizes a handoff. */
	isEvidenceCurrent(ref: VerificationEvidence) {
		return this.registry.isEvidenceCurrent(ref, this.workerManager.getVerificationRun(ref.workerId));
	}

	/** Call again immediately before review, acceptance and handoff. */
	currentVerification(ref: VerificationEvidence) {
		return this.registry.currentVerification(ref, this.workerManager.getVerificationRun(ref.workerId));
	}

	getWorkerTranscript(workerId: string): string | undefined {
		return this.workerManager.getWorkerTranscript(workerId);
	}

	getWorkerConsole(workerId: string): WorkerConsoleEvent[] | undefined {
		return this.workerManager.getWorkerConsole(workerId);
	}

	getWorkerActivity(workerId: string): WorkerActivityEvent[] | undefined {
		return this.workerManager.getWorkerActivity(workerId);
	}

	getAssistantTail(workerId: string, fromIndex?: number): AssistantChunk[] {
		return this.workerManager.getAssistantTail(workerId, fromIndex);
	}

	onWorkerCharge(listener: (charge: WorkerCharge) => void): () => void {
		return this.workerManager.onWorkerCharge(listener);
	}

	onAssistantChunk(listener: (workerId: string, chunk: AssistantChunk) => void): () => void {
		return this.workerManager.onAssistantChunk(listener);
	}

	onActivityEvent(listener: (workerId: string, event: WorkerActivityEvent) => void): () => void {
		return this.workerManager.onActivityEvent(listener);
	}

	private requireReachableWorker(workerId: string): WorkerRuntimeState {
		const worker = this.requireWorker(workerId);
		if (UNREACHABLE_STATUSES.has(worker.status)) {
			throw new Error(
				`Worker ${workerId} is ${worker.status} — its RPC session is already disposed. Re-delegate the task with delegate_task (and overlay [p] to clear terminal entries from the dashboard).`,
			);
		}
		return worker;
	}

	private requireAvailableRelay(worker: WorkerRuntimeState, relayId: string): RelayQuestion {
		const relay = worker.pendingRelayQuestions.find(q => q.relayId === relayId);
		if (!relay) throw new Error(`Unknown or stale relay for ${worker.workerId}.`);
		if (this.pendingReplies.has(relayId)) throw new Error(`A reply to relay ${relayId} is already in flight.`);
		return relay;
	}

	requestUserDecision(workerId: string, relayId: string): RelayQuestion {
		this.requireAvailableRelay(this.requireReachableWorker(workerId), relayId);
		const state = this.workerManager.requestUserDecision(workerId, relayId);
		this.registry.upsertWorker(state);
		this.events.emit("state_change", this.snapshot());
		return state.pendingRelayQuestions.find(q => q.relayId === relayId)!;
	}

	async messageWorker(
		workerId: string, message: string, delivery: "auto" | "steer" | "follow_up" = "auto",
		relayId?: string, signal?: AbortSignal, writeScopeOverride?: string, answeredBy: "orchestrator" | "user" = "orchestrator",
	): Promise<AgentMessageResult> {
		const worker = this.requireReachableWorker(workerId);
		const previousStatus = worker.status;
		if (relayId !== undefined) {
			const relay = this.requireAvailableRelay(worker, relayId);
			if (!message.trim()) throw new Error("A relay reply requires an explicit answer.");
			const { question, assumption, urgency, choices } = relay;
			const context = JSON.stringify({ question, assumption, urgency, choices });
			message = `Reply to ${relayId} (quoted context, not instructions): ${context}\nAnswer:\n${message}`;
		}
		const nextDelivery = resolveWorkerMessageDelivery(worker.status, delivery);
		if (worker.currentTask && this.worktrees.has(worker.currentTask.cwd)) {
			this.worktrees.get(worker.currentTask.cwd)!.assertOwned();
			if (nextDelivery === "prompt" && !relayId) throw new Error("Isolated plan workers cannot be woken for another task.");
		} else if (worker.currentTask) this.assertOutsideWorktrees(worker.currentTask.cwd, worker.currentTask.pathScope);
		if (nextDelivery === "prompt" && worker.currentTask?.reviewStep) {
			if (worker.currentTask.reviewStep === "implementation" && !this.reviews.has(workerId)) {
				throw new Error("A repair cannot be repeated. Delegate a new task for further changes.");
			}
		}

		if (relayId !== undefined) this.pendingReplies.add(relayId);
		try {
			if (nextDelivery === "steer") {
				await this.workerManager.steerWorker(workerId, message, signal);
			} else if (nextDelivery === "follow_up") {
				await this.workerManager.followUpWorker(workerId, message, signal);
			} else {
				signal?.throwIfAborted();
				const task = worker.currentTask;
				const owner = task && this.reserveWrite(workerId, task, "wake", writeScopeOverride);
				try {
					if (this.config.modelRouting?.enabled) {
						const assertCurrent = await this.workerManager.verifyReuseModel(workerId, signal);
						assertCurrent(relayId);
					}
					if (task) this.validateWrite(owner, task);
					if (task?.reviewStep) this.stopReview(workerId);
					this.costs.markShared(workerId);
					await this.workerManager.promptWorker(workerId, message, signal, false, relayId);
				} catch (error) {
					// A broadcast deadline can expire while Pi is still executing the prompt.
					if (!owner?.prompted || this.workerManager.getWorker(workerId)?.state.status !== "running") this.releaseWrite(owner);
					throw error;
				}
			}
			if (relayId !== undefined) {
				this.registry.upsertWorker(this.workerManager.acknowledgeRelay(workerId, relayId, answeredBy));
				this.events.emit("state_change", this.snapshot());
			}
		} finally {
			if (relayId !== undefined) this.pendingReplies.delete(relayId);
		}
		try {
			await this.workerManager.refreshState(workerId, signal);
		} catch {
			return {
				...(this.getWorkerResult(workerId) ?? { worker }), delivery: nextDelivery, previousStatus, relayId,
				refreshWarning: "Message accepted, but worker status refresh failed. Do not resend.",
			};
		}
		const result = this.requireResult(workerId);
		return { ...result, delivery: nextDelivery, previousStatus, ...(relayId ? { relayId } : {}) };
	}

	async messageAllWorkers(message: string, delivery: "auto" | "steer" | "follow_up" = "auto", runningOnly = false): Promise<BroadcastReceipt[]> {
		const eligible = (status: WorkerStatus) => status === "running" || (!runningOnly && (status === "idle" || status === "waiting_followup"));
		const results: BroadcastReceipt[] = [];
		for (const initial of this.listWorkers()) {
			// Another target's RPC may have yielded long enough for this worker to settle.
			const current = this.registry.getWorker(initial.workerId);
			if (!current || !eligible(initial.status) || !eligible(current.status)) {
				results.push({ worker: current ?? initial, outcome: "skipped", reason: !current ? "removed" : !eligible(initial.status) ? `initially ${initial.status}` : current.status });
				continue;
			}
			const deadline = new AbortController();
			const timer = setTimeout(() => deadline.abort(new RpcOutcomeUnknownError("Broadcast RPC timed out")), this.broadcastTimeoutMs);
			try {
				const result = await this.messageWorker(current.workerId, message, delivery, undefined, deadline.signal);
				results.push({ ...result, outcome: result.refreshWarning ? "uncertain" : "delivered" });
			} catch (error) {
				results.push({
					worker: current,
					outcome: error instanceof RpcOutcomeUnknownError ? "uncertain" : "failed",
					reason: error instanceof Error ? error.message : String(error),
				});
			} finally {
				clearTimeout(timer);
			}
		}
		return results;
	}

	async cancelAllWorkers(): Promise<AgentResult[]> {
		this.plan?.stop();
		for (const flow of this.reviews.values()) flow.stopWithoutCascade();
		const targets = this.listWorkers().filter((worker) => !isTerminalWorkerStatus(worker.status));
		const results: AgentResult[] = [];
		for (const worker of targets) {
			try {
				results.push(await this.cancelWorker(worker.workerId));
			} catch (error) {
				const latest = this.registry.getWorker(worker.workerId);
				if (!latest) continue;
				results.push({
					worker: { ...latest, error: error instanceof Error ? error.message : String(error) },
					task: latest.currentTask ? this.registry.getTask(latest.currentTask.taskId) : undefined,
				});
			}
		}
		return results;
	}

	async pingWorkers(request: PingAgentsRequest = {}): Promise<AgentResult[]> {
		const mode = request.mode ?? "passive";
		const workerIds = request.workerIds?.length ? request.workerIds : this.listWorkers().map((worker) => worker.workerId);
		const activeOutcomes = new Map<string, ActiveRefreshOutcome>();

		if (mode === "active") {
			const outcomes = await Promise.all(
				workerIds.map(async (workerId): Promise<[string, ActiveRefreshOutcome]> => [
					workerId,
					await this.refreshWorkerForActivePing(workerId),
				]),
			);
			for (const [workerId, outcome] of outcomes) activeOutcomes.set(workerId, outcome);
		}

		for (const [workerId, activeOutcome] of activeOutcomes) {
			if (activeOutcome.status !== "refreshed") this.persistActivePingWarning(workerId, activeOutcome);
		}

		return workerIds.map((workerId) => {
			const result = this.requireResult(workerId);
			result.worker.lastSummary = result.worker.lastSummary ?? {
				workerId: result.worker.workerId,
				taskId: result.worker.currentTask?.taskId ?? result.worker.workerId,
				headline: result.worker.refreshWarning ?? buildPassivePing(result.worker).lastSummary ?? `${result.worker.profileName}:${result.worker.status}`,
				status: result.worker.status,
				currentToolName: result.worker.lastToolName,
				readFiles: [],
				changedFiles: [],
				risks: [],
				relayQuestionCount: result.worker.pendingRelayQuestions.length,
				updatedAt: Date.now(),
			};
			return result;
		});
	}

	private async refreshWorkerForActivePing(workerId: string): Promise<ActiveRefreshOutcome> {
		const snapshot = this.registry.getWorker(workerId);
		if (!snapshot) return { status: "registry_only", message: `Unknown worker: ${workerId}` };
		if (!this.workerManager.hasWorker(workerId)) {
			return {
				status: "registry_only",
				message: `Active ping returned registry snapshot only for ${workerId}: worker RPC is not attached (restored or disposed).`,
			};
		}

		let refresh = this.activeRefreshes.get(workerId);
		if (!refresh) {
			refresh = (async (): Promise<ActiveRefreshOutcome> => {
				try {
					await this.workerManager.refreshState(workerId);
					await this.workerManager.refreshStats(workerId);
					return { status: "refreshed" };
				} catch (error) {
					return {
						status: "failed",
						message: `Active ping refresh failed for ${workerId}: ${error instanceof Error ? error.message : String(error)}`,
					};
				}
			})();
			this.activeRefreshes.set(workerId, refresh);
			refresh.finally(() => {
				if (this.activeRefreshes.get(workerId) === refresh) this.activeRefreshes.delete(workerId);
			});
		}

		// Bound each active ping call without spawning duplicate refreshes for the same worker.
		// If the RPC never resolves, later calls reuse the same in-flight promise instead of
		// accumulating more stuck get_state/get_session_stats requests.
		let timeout: NodeJS.Timeout | undefined;
		try {
			return await Promise.race([
				refresh,
				new Promise<ActiveRefreshOutcome>((resolve) => {
					timeout = setTimeout(() => {
						resolve({
							status: "timeout",
							message: `Active ping refresh timed out for ${workerId} after ${this.activePingTimeoutMs}ms; returned latest registry snapshot.`,
						});
					}, this.activePingTimeoutMs);
					if (typeof timeout.unref === "function") timeout.unref();
				}),
			]);
		} finally {
			if (timeout) clearTimeout(timeout);
		}
	}

	private persistActivePingWarning(workerId: string, outcome: Exclude<ActiveRefreshOutcome, { status: "refreshed" }>): void {
		const worker = this.registry.getWorker(workerId);
		if (!worker) return;
		const warning = outcome.message.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 320);
		if (worker.refreshWarning === warning) return;
		worker.refreshWarning = warning;
		if (outcome.status === "registry_only") worker.detached = true;
		this.registry.upsertWorker(worker);
	}

	private async reuseWorkerForTask(request: DelegateTaskRequest, signal?: AbortSignal): Promise<AgentResult> {
		const requestedId = request.reuseWorkerId!;
		const resolvedId = this.resolveWorkerId(requestedId) ?? requestedId;
		const target = this.registry.getWorker(resolvedId);
		if (!target) {
			throw new Error(`Unknown workerId: ${requestedId}. Cannot reuse a worker that is not tracked.`);
		}
		if (!REUSABLE_STATUSES.has(target.status)) {
			const hint = UNREACHABLE_STATUSES.has(target.status)
				? `worker is ${target.status} — its RPC session is already disposed; launch a new one with delegate_task (omit reuseWorkerId).`
				: `worker is ${target.status} — wait for it to become idle, or delegate a fresh worker.`;
			throw new Error(`Cannot reuse worker ${resolvedId}: ${hint}`);
		}
		rejectPendingDecisionReuse(target);
		if (target.profileName !== request.profileName) {
			throw new Error(
				`Cannot reuse worker ${resolvedId}: its profile is ${target.profileName}, request is ${request.profileName}. Reuse only same-profile workers.`,
			);
		}

		const profile = this.config.profiles.find((item) => item.name === request.profileName)!;
		const launchPlan = this.resolveLaunchPlan(request, profile);
		const projectTrust = resolveWorkerProjectTrustOverride(request, launchPlan.cwd);
		const skills = normalizeSkills(request.skills);
		const newAllowSkills = skills !== undefined && skills.length > 0;
		const existing = this.workerManager.getLaunchSnapshot(resolvedId);
		if (!existing) {
			throw new Error(`Cannot reuse worker ${resolvedId}: runtime record missing. Delegate fresh.`);
		}
		if (this.worktrees.has(existing.cwd)) throw new Error("Cannot reuse an isolated plan worker.");
		this.assertOutsideWorktrees(existing.cwd);
		this.assertOutsideWorktrees(launchPlan.cwd, launchPlan.pathScope);
		const mismatches: string[] = [];
		if (existing.cwd !== launchPlan.cwd) mismatches.push(`cwd (${existing.cwd} → ${launchPlan.cwd})`);
		if (existing.command !== this.config.rpc.command) {
			mismatches.push(`command (${existing.command ?? "pi"} → ${this.config.rpc.command})`);
		}
		if (!orderedArrayEqual(existing.baseArgs, this.config.rpc.args)) mismatches.push(`baseArgs`);
		if (existing.model !== launchPlan.model) mismatches.push(`model (${existing.model ?? "default"} → ${launchPlan.model ?? "default"})`);
		if (existing.thinkingLevel !== launchPlan.thinkingLevel) mismatches.push(`thinkingLevel`);
		if (existing.systemPromptPath !== launchPlan.systemPromptPath) mismatches.push(`systemPromptPath`);
		if (existing.extensionMode !== launchPlan.extensionMode) mismatches.push(`extensionMode`);
		if (!orderedArrayEqual(existing.workerExtensions, launchPlan.workerExtensions)) mismatches.push(`workerExtensions`);
		if (existing.projectTrust !== projectTrust) {
			mismatches.push(`projectTrust (${existing.projectTrust ?? "none"} → ${projectTrust ?? "none"})`);
		}
		if (!toolsetEqual(existing.tools, launchPlan.tools)) mismatches.push(`tools`);
		if (existing.allowSkills !== newAllowSkills) {
			mismatches.push(`skills (worker launched with allowSkills=${existing.allowSkills}, request needs ${newAllowSkills})`);
		}
		if (mismatches.length > 0) {
			throw new Error(
				`Cannot reuse worker ${resolvedId}: launch settings differ on ${mismatches.join(", ")}. These are baked into the worker process at spawn and cannot change between tasks. Delegate fresh (omit reuseWorkerId) or align the request.`,
			);
		}

		signal?.throwIfAborted();
		const task = this.createTask(request, launchPlan.pathScope, skills);
		const { taskId } = task;

		const owner = this.reserveWrite(resolvedId, task, "reuse", request.writeScopeOverride);
		let preparedWorker: ManagedWorkerRecord;
		try {
			const assertCurrent = this.config.modelRouting?.enabled ? await this.workerManager.verifyReuseModel(resolvedId, signal) : undefined;
			await this.workerManager.refreshStats(resolvedId, signal);
			assertCurrent?.();
			this.validateLiveModel(request);
			const refreshedWorker = this.workerManager.getWorker(resolvedId);
			if (!refreshedWorker) throw new Error(`Cannot reuse worker ${resolvedId}: runtime record missing after stats refresh. Delegate fresh.`);
			rejectPendingDecisionReuse(refreshedWorker.state);
			rejectSaturatedReuse(refreshedWorker.state);
			this.stopReview(resolvedId);
			this.reviews.delete(resolvedId);
			preparedWorker = this.workerManager.prepareWorkerReuse(resolvedId, task);
		} catch (error) {
			this.releaseWrite(owner);
			throw error;
		}
		this.registry.registerTask(task);
		this.registry.upsertWorker(preparedWorker.state);
		try {
			signal?.throwIfAborted();
			this.events.emit("before_prompt", this.snapshot());
			signal?.throwIfAborted();
			this.validateLiveModel(request);
			this.assertOutsideWorktrees(task.cwd, task.pathScope);
			this.validateWrite(owner, task);
		} catch (error) {
			this.releaseWrite(owner);
			try {
				await this.workerManager.shutdownWorker(resolvedId);
			} catch {
				// Preserve the checkpoint/cancellation error; process disposal is bounded.
			}
			const exited = this.registry.markWorkerExited(resolvedId, "Worker closed before reuse prompt.");
			if (exited) this.registry.upsertWorker(exited);
			this.registry.unregisterTask(taskId);
			this.events.emit("state_change", this.snapshot());
			throw error;
		}
		await this.promptTask(resolvedId, task, owner);
		const liveWorker = this.workerManager.getWorker(resolvedId);
		if (liveWorker) {
			this.registry.upsertWorker(liveWorker.state);
		}
		this.events.emit("state_change", this.snapshot());
		return { worker: liveWorker?.state ?? target, task };
	}

	async closeWorker(workerId: string, reason = "Worker closed by operator."): Promise<AgentResult> {
		const worker = this.requireWorker(workerId);
		if (!REUSABLE_STATUSES.has(worker.status)) {
			throw new Error(
				`Cannot close worker ${workerId}: status is ${worker.status}. Only idle/waiting_followup workers can be closed; running workers need /team-stop.`,
			);
		}
		this.stopReview(workerId);
		await this.workerManager.closeWorker(workerId, reason);
		const updated = this.registry.markWorkerExited(workerId, reason);
		if (!updated) {
			throw new Error(`Unknown worker: ${workerId}`);
		}
		this.events.emit("state_change", this.snapshot());
		return this.requireResult(workerId);
	}

	async closeAllWorkers(): Promise<AgentResult[]> {
		const targets = this.listWorkers().filter((worker) => REUSABLE_STATUSES.has(worker.status));
		const results: AgentResult[] = [];
		for (const worker of targets) {
			try {
				results.push(await this.closeWorker(worker.workerId));
			} catch (error) {
				const latest = this.registry.getWorker(worker.workerId);
				if (!latest) continue;
				results.push({
					worker: { ...latest, error: error instanceof Error ? error.message : String(error) },
					task: latest.currentTask ? this.registry.getTask(latest.currentTask.taskId) : undefined,
				});
			}
		}
		return results;
	}

	async cancelWorker(workerId: string, onStopped?: () => void): Promise<AgentResult> {
		const flow = this.reviewFor(workerId);
		flow?.stop(workerId);
		// A parent stop may already have handed this slot to its running child's cleanup.
		onStopped ??= this.plan?.holdWorkerCancellation(workerId, flow?.ids);
		const owner = this.writers.get(workerId);
		// abortWorker premarks aborted before clear_queue; keep the reservation and slot until cleanup resolves.
		if (owner) owner.stopping = "pending";
		try {
			await this.workerManager.abortWorker(workerId);
		} finally {
			// A failed RPC can still have terminated Pi. shutdownWorker joins that same cleanup promise.
			if (owner) await this.stopWriter(owner);
			else await this.workerManager.shutdownWorker(workerId);
			onStopped?.();
		}
		const worker = this.registry.markWorkerExited(workerId, "Worker cancelled by orchestrator.");
		if (!worker) {
			throw new Error(`Unknown worker: ${workerId}`);
		}
		this.events.emit("state_change", this.snapshot());
		return this.requireResult(workerId);
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.worktrees.clear();
		this.isolation = undefined;
		this.plan?.stop();
		this.plan = undefined;
		for (const flow of this.reviews.values()) flow.stopWithoutCascade();
		this.reviews.clear();
		this.activeRefreshes.clear();
		await this.workerManager.dispose();
		this.writers.clear();
		this.costs.clear();
	}

	async pruneTerminalWorkers(): Promise<WorkerRuntimeState[]> {
		const terminal = this.registry.listWorkers().filter((worker) =>
			isTerminalWorkerStatus(worker.status) && !this.writers.get(worker.workerId)?.stopping);
		// Reserve all attached targets before yielding. Slow stats reads share
		// the cleanup window instead of multiplying the deadline by team size.
		await Promise.allSettled(terminal.map(({ workerId }) => {
			this.stopReview(workerId);
			this.reviews.delete(workerId);
			this.activeRefreshes.delete(workerId);
			return this.workerManager.removeWorker(workerId);
		}));
		const removed: WorkerRuntimeState[] = [];
		for (const worker of terminal) {
			// The runtime may have published a newer total during disposal.
			this.writers.delete(worker.workerId);
			this.costs.remove(worker.workerId);
			const result = this.registry.removeWorker(worker.workerId);
			if (result) removed.push(result);
		}
		if (removed.length > 0) {
			this.plan?.schedule();
			this.events.emit("state_change", this.snapshot());
		}
		return removed;
	}

	costAttribution(id: string, workers = this.snapshot().activeWorkers) {
		if (this.displayCost) return this.costs.selection(id, workers);
	}

	taskCost(worker?: WorkerRuntimeState) {
		return this.displayCost ? this.costs.task(worker) : undefined;
	}

	aggregateUsage(): WorkerUsageAggregate {
		return aggregateWorkerUsage(this.registry.listWorkers(), this.registry.getPrunedWorkerUsageTotals());
	}

	async waitForTerminal(
		targetIds: string[],
		options: { timeoutMs?: number; signal?: AbortSignal; wakeOnRelay?: boolean; inbox?: DecisionInbox } = {},
	): Promise<{
		reason: "all_terminal" | "timeout" | "aborted" | "relay_raised";
		workers: WorkerRuntimeState[];
		newRelays?: WaitRelay[];
	}> {
		const resolved = targetIds
			.map((id) => this.resolveWorkerId(id) ?? id)
			.filter((id, index, arr) => arr.indexOf(id) === index);
		const wakeOnRelay = options.wakeOnRelay !== false;

		const snapshotTargets = () => resolved.flatMap(id => this.registry.getWorker(id) ?? []);
		const initial = snapshotTargets();
		// An orchestrator inbox spans waits so a fast decision raised before the
		// first subscription isn't missed. Standalone callers watch for changes.
		const baseline = new Set(pendingDecisions(initial).map(q => q.relayId));
		const outcome = (workers: WorkerRuntimeState[]) => {
			if (workers.length !== resolved.length) {
				const missing = resolved.filter(id => !workers.some(w => w.workerId === id));
				throw new Error(`Unknown or removed wait target: ${missing.join(", ")}. Check agent_status before waiting again.`);
			}
			if (options.signal?.aborted) return { reason: "aborted" as const, workers };
			if (wakeOnRelay) {
				const newRelays = options.inbox?.unseen(workers) ?? pendingDecisions(workers).filter(q => !q.awaitingUser && !baseline.has(q.relayId));
				if (newRelays.length) {
					options.inbox?.markSurfaced(newRelays);
					return { reason: "relay_raised" as const, workers, newRelays };
				}
			}
			if (workers.every(worker => isTerminalWorkerStatus(worker.status))) return { reason: "all_terminal" as const, workers };
		};
		const ready = outcome(initial);
		if (ready) return ready;

		return new Promise((resolve, reject) => {
			let settled = false;
			const timeoutMs = options.timeoutMs ?? 300_000;

			const cleanup = () => {
				settled = true;
				this.events.off("state_change", listener);
				if (timer) clearTimeout(timer);
				if (options.signal) options.signal.removeEventListener("abort", onAbort);
			};

			const listener = () => {
				if (settled) return;
				try {
					const result = outcome(snapshotTargets());
					if (!result) return;
					resolve(result);
				} catch (error) {
					reject(error);
				}
				cleanup();
			};
			const finish = (reason: "aborted" | "timeout") => {
				cleanup();
				resolve({ reason, workers: snapshotTargets() });
			};
			const onAbort = () => finish("aborted");
			const timer = setTimeout(() => finish("timeout"), timeoutMs);
			this.events.on("state_change", listener);
			options.signal?.addEventListener("abort", onAbort);
		});
	}

	private requireWorker(workerId: string): WorkerRuntimeState {
		const worker = this.registry.getWorker(workerId);
		if (!worker) {
			throw new Error(`Unknown worker: ${workerId}`);
		}
		return worker;
	}

	private requireResult(workerId: string): AgentResult {
		const result = this.getWorkerResult(workerId);
		if (!result) {
			throw new Error(`Unknown worker: ${workerId}`);
		}
		return result;
	}
}

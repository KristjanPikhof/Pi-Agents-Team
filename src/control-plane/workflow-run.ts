import { randomUUID } from "node:crypto";
import type { WorkflowPlan, WorkflowStep } from "../types.js";
import type { AgentResult, TeamManager } from "./team-manager.js";
import { readySteps } from "./workflow-plan.js";

export interface PlanLaunch {
	allocated(workerId: string, taskId: string): void;
	beforePrompt(): void;
}

interface Slot {
	step: WorkflowStep;
	controller?: AbortController;
	launching?: boolean;
	owner?: string;
	taskId?: string;
	credential?: string;
	failure?: string;
	retried?: boolean;
	cancelled?: boolean;
}

export class WorkflowRun {
	readonly id = randomUUID();
	private readonly slots = new Map<string, Slot>();
	private readonly lifetime = new AbortController();
	private queued = false;

	constructor(private team: TeamManager, private plan: WorkflowPlan, private cwd: string,
		private launch: (step: WorkflowStep, signal: AbortSignal, hooks: PlanLaunch) => Promise<AgentResult>,
		private changed: () => void) {
		for (const step of plan.steps) this.slots.set(step.id, { step });
	}

	start(signal?: AbortSignal) {
		signal?.throwIfAborted();
		signal?.addEventListener("abort", () => this.stop(), { once: true, signal: this.lifetime.signal });
		this.schedule();
	}

	stop() {
		if (this.lifetime.signal.aborted) return;
		this.lifetime.abort();
		for (const slot of this.slots.values()) if (!slot.credential) slot.controller?.abort();
	}

	private active(slot: Slot) {
		return slot.launching || (!!slot.controller && !slot.credential && !slot.failure);
	}

	private get busy() { return [...this.slots.values()].filter(slot => this.active(slot)).length; }
	get finished() {
		return this.lifetime.signal.aborted || (!this.busy && [...this.slots.values()].every(s => s.credential || s.failure || s.cancelled));
	}

	/** Pin the exact run, not the reusable worker ID or the first idle snapshot. */
	private inspect(slot: Slot) {
		if (!slot.owner || slot.launching || slot.failure || slot.cancelled) return;
		const worker = this.team.getWorkerStatus(slot.owner);
		let credential: string | undefined;
		let reason = "missing or invalid deliverable";
		if (!worker || worker.currentTask?.taskId !== slot.taskId) reason = "worker removed or reused";
		else if (slot.step.brief.reviewerProfile) {
			const receipt = this.team.reviewReceipt(slot.owner);
			if (receipt?.state === "pending" && !slot.credential) return;
			if (receipt?.state === "accepted") credential = `${receipt.ids.at(-1)}:${receipt.revision}`;
			else reason = `review ${receipt?.state ?? "unavailable"}`;
		} else if (!this.team.isPlanPromptCurrent(slot.owner)) reason = "original prompt no longer current";
		else if (worker.status === "idle") {
			if (worker.pendingRelayQuestions.length) reason = "unanswered relay";
			else credential = this.team.planDeliverable(slot.owner, slot.taskId!);
		} else if (["starting", "running", "waiting_followup"].includes(worker.status) && !slot.credential) return;
		else reason = `worker ${worker.status}`;
		if (!credential || (slot.credential && credential !== slot.credential)) {
			slot.failure = slot.credential ? "stale acceptance" : reason;
			slot.credential = undefined;
		} else slot.credential = credential;
	}

	private accepted() {
		const accepted = new Set<string>();
		for (const slot of this.slots.values()) this.inspect(slot);
		// Check the entire ancestry even when a direct predecessor is still current.
		for (;;) {
			const wave = readySteps(this.plan.steps, accepted).filter(s => this.slots.get(s.id)!.credential);
			if (!wave.length) return accepted;
			for (const step of wave) accepted.add(step.id);
		}
	}

	private conflict(step: WorkflowStep) {
		try { return this.team.planConflict(step, this.cwd); }
		catch { return "scope unavailable"; }
	}

	schedule() {
		if (this.queued || this.lifetime.signal.aborted) return;
		this.queued = true;
		queueMicrotask(() => {
			this.queued = false;
			if (this.lifetime.signal.aborted || this.team.routingMode !== "team") return;
			const accepted = this.accepted();
			for (const step of readySteps(this.plan.steps, accepted)) {
				if (this.lifetime.signal.aborted || this.busy >= this.plan.parallelism) break;
				const slot = this.slots.get(step.id)!;
				if (slot.controller || slot.cancelled || this.conflict(step)) continue;
				const current = step.needs.length ? this.accepted() : accepted;
				if (step.needs.some(id => !current.has(id))) continue;
				this.dispatch(slot);
			}
			this.changed();
		});
	}

	private dispatch(slot: Slot) {
		const controller = slot.controller = new AbortController();
		slot.launching = true;
		const guard = () => {
			controller.signal.throwIfAborted();
			const accepted = this.accepted();
			if (this.team.routingMode !== "team" || slot.step.needs.some(id => !accepted.has(id))) throw new Error("Stale prerequisites.");
		};
		void this.launch(slot.step, controller.signal, {
			allocated: (owner, taskId) => { slot.owner = owner; slot.taskId = taskId; }, beforePrompt: guard,
		}).catch(error => {
			if (!slot.cancelled) slot.failure = error instanceof Error ? error.message.slice(0, 256) : "launch failed";
		}).finally(() => { slot.launching = false; this.schedule(); });
	}

	private retryable(slot: Slot) {
		const worker = slot.owner && this.team.getWorkerStatus(slot.owner);
		return !slot.retried && !slot.cancelled && slot.failure === "missing or invalid deliverable"
			&& !!worker && worker.status === "idle" && !worker.pendingRelayQuestions.length && worker.currentTask?.taskId === slot.taskId
			&& this.team.isPlanPromptCurrent(worker.workerId);
	}

	private beginCancellation(slot: Slot) {
		slot.cancelled = true;
		return () => {
			slot.failure = "cancelled";
			this.schedule();
		};
	}

	/** Direct worker cancellation must hold the same slot as cancellation from the plan panel. */
	holdWorkerCancellation(workerId: string, reviewIds?: ReadonlySet<string>) {
		for (const slot of this.slots.values()) {
			if (!slot.owner || slot.cancelled || !this.active(slot)) continue;
			if (slot.owner === workerId || reviewIds?.has(slot.owner)) return this.beginCancellation(slot);
		}
	}

	async act(id: string, action: "cancel" | "retry") {
		const slot = this.slots.get(id);
		const accepted = this.accepted();
		if (!slot || this.lifetime.signal.aborted || slot.cancelled || slot.credential) throw new Error("Step no longer actionable.");
		if (action === "retry") {
			if (!this.retryable(slot) || this.busy >= this.plan.parallelism || this.conflict(slot.step)
				|| slot.step.needs.some(key => !accepted.has(key))) throw new Error("Retry blocked; check prerequisites, capacity and owners.");
			const retry = { step: slot.step, retried: true };
			this.slots.set(id, retry);
			this.dispatch(retry);
		} else {
			const stopped = this.beginCancellation(slot);
			if (slot.owner && slot.taskId) {
				// Claim the active review child before aborting the caller signal. Only
				// confirmed cleanup frees capacity, even when the abort RPC rejects.
				const cleanup = this.team.cancelPlanStep(slot.owner, slot.taskId, stopped);
				slot.controller?.abort();
				return cleanup;
			}
			return stopped();
		}
		this.schedule();
	}

	view() {
		const accepted = this.accepted();
		const stopped = this.lifetime.signal.aborted;
		const busy = this.busy;
		const rowReason = (slot: Slot) => {
			const { step } = slot;
			const missing = step.needs.filter(id => !accepted.has(id));
			if (slot.cancelled) return "cancelled";
			if (slot.failure != null) return slot.failure;
			if (accepted.has(step.id)) return "accepted";
			if (stopped) return "stopped";
			if (this.active(slot)) return "in progress";
			if (missing.length) return `needs ${missing.join(", ")}`;
			return this.conflict(step) ?? (busy >= this.plan.parallelism ? "waiting for capacity" : "ready");
		};
		const rows = [...this.slots.values()].map(slot => {
			const { step, owner } = slot;
			const reason = rowReason(slot);
			return { id: step.id, owner, reason, retry: !stopped && this.retryable(slot), cancel: !stopped && !slot.credential && !slot.cancelled };
		});
		return { id: this.id, parallelism: this.plan.parallelism, busy, stopped, rows };
	}
}

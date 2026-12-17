import type { WaitRelay, WorkerRuntimeState } from "../types.js";

/** Live decisions only. The worker manager owns delivery, revision and acknowledgement. */
export function pendingDecisions(workers: readonly WorkerRuntimeState[]): WaitRelay[] {
	return workers.flatMap(worker => {
		if (worker.detached || !["running", "waiting_followup", "idle"].includes(worker.status)) return [];
		return worker.pendingRelayQuestions.map(q => ({ ...q, profileName: worker.profileName }));
	});
}

/** One inbox per manager/session. Wait delivery and background wake-ups are separate:
 * a wake only tells the model to inspect live state, never consumes a decision. */
export class DecisionInbox {
	private surfaced = new Set<string>();
	private notified = new Set<string>();
	private scheduled?: NodeJS.Immediate;
	private remaining = 3;

	observe(workers: readonly WorkerRuntimeState[]) {
		const live = new Set(pendingDecisions(workers).map(q => q.relayId));
		for (const ids of [this.surfaced, this.notified]) {
			for (const id of ids) if (!live.has(id)) ids.delete(id);
		}
	}

	unseen(workers: readonly WorkerRuntimeState[]) {
		return pendingDecisions(workers).filter(q => !q.awaitingUser && !this.surfaced.has(q.relayId));
	}

	markSurfaced(questions: readonly WaitRelay[]) {
		for (const q of questions) this.surfaced.add(q.relayId);
	}

	// Never start an unbounded chain of paid turns. Only a new user turn resets the budget.
	resume() { this.remaining = 3; }

	stop() {
		this.remaining = 0;
		if (this.scheduled) clearImmediate(this.scheduled);
		this.scheduled = undefined;
	}

	schedule(current: () => readonly WorkerRuntimeState[], notify: (workerIds: string[]) => void) {
		if (this.scheduled || !this.remaining) return;
		this.scheduled = setImmediate(() => {
			this.scheduled = undefined;
			const unattended = this.unseen(current()).filter(q => !this.notified.has(q.relayId));
			if (!unattended.length) return;
			for (const q of unattended) this.notified.add(q.relayId);
			this.remaining--;
			notify([...new Set(unattended.map(q => q.workerId))]);
		});
	}
}

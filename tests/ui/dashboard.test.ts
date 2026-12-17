import test from "node:test";
import assert from "node:assert/strict";
import { createDefaultTeamState } from "../../src/config";
import { stripAnsi } from "../../src/ui/theme";
import { visibleWidth } from "@earendil-works/pi-tui";
import { buildTeamDashboardText } from "../../src/ui/dashboard";

test("buildTeamDashboardText groups workers by operator attention and surfaces prioritized snippets", () => {
	const state = createDefaultTeamState();
	state.activeWorkers["worker-1"] = {
		workerId: "worker-1",
		profileName: "reviewer",
		sessionMode: "worker",
		status: "running",
		startedAt: Date.now(),
		lastEventAt: Date.now(),
		currentTask: {
			taskId: "task-1",
			title: "Review UI",
			goal: "Inspect operator commands",
			requestedBy: "orchestrator",
			profileName: "reviewer",
			cwd: process.cwd(),
			contextHints: [],
			createdAt: Date.now(),
		},
		pendingRelayQuestions: [{
			relayId: "relay-1",
			workerId: "worker-1",
			taskId: "task-1",
			question: "Need operator confirmation",
			assumption: "wait",
			urgency: "high",
			createdAt: Date.now(),
		}],
		usage: {
			turns: 2,
			inputTokens: 1200,
			outputTokens: 10,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			costUsd: 0.02,
		},
		lastSummary: {
			workerId: "worker-1",
			taskId: "task-1",
			headline: "UI review in progress",
			status: "running",
			readFiles: [],
			changedFiles: [],
			risks: [],
			relayQuestionCount: 1,
			updatedAt: Date.now(),
		},
	};
	state.activeWorkers["worker-2"] = {
		workerId: "worker-2",
		profileName: "fixer",
		sessionMode: "worker",
		status: "error",
		startedAt: Date.now(),
		lastEventAt: Date.now(),
		pendingRelayQuestions: [],
		usage: {
			turns: 1,
			inputTokens: 5,
			outputTokens: 3400,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			costUsd: 0.01,
		},
		error: "RPC crashed",
	};
	state.activeWorkers["worker-3"] = {
		workerId: "worker-3",
		profileName: "reviewer",
		sessionMode: "worker",
		status: "idle",
		startedAt: Date.now(),
		lastEventAt: Date.now(),
		pendingRelayQuestions: [],
		usage: {
			turns: 3,
			inputTokens: 12,
			outputTokens: 6,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			costUsd: 0.03,
		},
		finalAnswer: "headline: done",
		lastSummary: {
			workerId: "worker-3",
			taskId: "task-3",
			headline: "Ship list is ready",
			status: "idle",
			readFiles: [],
			changedFiles: [],
			risks: [],
			relayQuestionCount: 0,
			updatedAt: Date.now(),
		},
	};
	const text = buildTeamDashboardText(state);
	assert.match(text, /Pi Agents Team Dashboard/);
	assert.match(text, /workers 3 · mode orchestrator · relays 1 · Decisions 1 · Needs recovery 1 · Working 0 · Done 1/);
	assert.match(text, /keyboard-first overlay with the complete worker registry grouped by attention/);
	assert.match(text, /Use \/team <worker-id> for direct focus, then inspect Workers \/ Inspect \/ Console \/ Cost tabs/);
	assert.match(text, /Use \/team-result <id> for the final deliverable block/);
	assert.match(text, /Decisions \(1\)/);
	assert.match(text, /reviewer \(worker-1\) — status: running\n  Awaiting orchestrator: Need operator confirmation/);
	assert.doesNotMatch(text, /Awaiting you|Reply in chat/);
	assert.match(text, /usage: turns=2 input=1\.2k output=10/);
	assert.match(text, /Needs recovery \(1\)/);
	assert.match(text, /fixer \(worker-2\) — recovery: RPC crashed/);
	assert.match(text, /status: error \(Error\) · action: Recover or delegate fresh/);
	assert.match(text, /usage: turns=1 input=5 output=3\.4k/);
	assert.match(text, /Done \(1\)/);
	assert.match(text, /reviewer \(worker-3\) — headline: Ship list is ready/);
	assert.match(text, /status: idle \(Done \(idle\)\) · action: Review result/);
});

test("dashboard prioritizes human decisions without relabeling routine questions on the same worker", () => {
	const state = createDefaultTeamState();
	for (const workerId of ["w1", "w2"]) {
		state.activeWorkers[workerId] = {
			workerId, profileName: "fixer", sessionMode: "worker", status: "idle", startedAt: 1, lastEventAt: 2, finalAnswer: "done",
			usage: { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
			pendingRelayQuestions: [{ relayId: workerId, workerId, taskId: "t1", question: "Scope?", assumption: "Wait", urgency: "normal", createdAt: 1 }],
		};
	}
	const pending = state.activeWorkers.w2!.pendingRelayQuestions;
	pending.push({ ...pending[0]!, relayId: "ask", question: "Ship?\n\x1b[2J状態", awaitingUser: true });
	for (const width of [22, 32, 100]) {
		const text = stripAnsi(buildTeamDashboardText(state, { width, displayCost: false }));
		assert.ok(text.split("\n").every(line => visibleWidth(line) <= width));
		assert.match(text, /\(w2\).*\n\s*Awaiting you:?\s+Ship\? 状態\nReply in chat or \/team\n\s*Awaiting orchestrator:?\s+Scope\?/);
		assert.equal(text.match(/Awaiting orchestrator/g)?.length, 2);
		assert.ok(text.indexOf("(w2)") < text.indexOf("(w1)"));
		assert.doesNotMatch(text, /Done \(idle\)|Review result|Cost|\x1b/);
	}
});

test("buildTeamDashboardText keeps print fallback useful when no workers are tracked", () => {
	const state = createDefaultTeamState();
	const text = buildTeamDashboardText(state);
	assert.match(text, /Pi Agents Team Dashboard/);
	assert.match(text, /Print mode stays summary-only/);
	assert.match(text, /No tracked workers\./);
});

test("buildTeamDashboardText omits the Cost tab when cost display is disabled", () => {
	const state = createDefaultTeamState();
	const text = buildTeamDashboardText(state, { displayCost: false });
	assert.match(text, /Workers \/ Inspect \/ Console tabs/);
	assert.doesNotMatch(text, /Workers \/ Inspect \/ Console \/ Cost tabs/);
});

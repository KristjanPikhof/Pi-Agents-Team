import test from "node:test";
import assert from "node:assert/strict";
import { CURSOR_MARKER, visibleWidth } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { createDefaultTeamState, DEFAULT_TEAM_CONFIG } from "../../src/config";
import { CompactPersistenceJournal } from "../../src/control-plane/persistence";
import { TeamManager } from "../../src/control-plane/team-manager";
import { WorkerManager } from "../../src/runtime/worker-manager";
import { MockWorkerHandle, MockWorkerTransport } from "../runtime/test-helpers";
import {
	buildTabBar,
	createTeamDashboardOverlayComponent,
	openTeamDashboardOverlay,
	sanitizeText,
	TEAM_DASHBOARD_INITIAL_REFRESH_TIMEOUT_MS,
	TEAM_DASHBOARD_OVERLAY_OPTIONS,
} from "../../src/ui/overlay";
import { sanitizeTerminalText, stripAnsi, themedPalette } from "../../src/ui/theme";
import {
	CONSOLE_ACTIVITY_GOLDEN_LINES,
	CONSOLE_RAW_FALLBACK_GOLDEN_LINES,
	INSPECT_RECENT_ACTIVITY_GOLDEN_LINES,
	NARROW_CONSOLE_ACTIVITY_GOLDEN_LINES,
	NARROW_CONSOLE_ACTIVITY_WIDTH,
} from "./activity-log-examples";

function plainLines(lines: string[]): string[] {
	return lines.map(stripAnsi);
}

interface OverlayComponent {
	render(width: number): string[];
	handleInput(data: string): void;
	dispose?(): void;
}

function renderPlain(component: OverlayComponent, width: number): string[] {
	return (component as { render(w: number): string[] }).render(width).map(stripAnsi);
}

function assertRenderedSubsequence(renderedLines: string[], expectedLines: readonly string[], label: string): void {
	let cursor = 0;
	for (const expected of expectedLines) {
		if (expected === "") continue;
		const index = renderedLines.findIndex((line, lineIndex) => lineIndex >= cursor && line.includes(expected));
		assert.ok(index >= 0, `expected ${label} line ${JSON.stringify(expected)} after index ${cursor}; got:\n${renderedLines.join("\n")}`);
		cursor = index + 1;
	}
}

function makeFakeTheme(): Theme {
	const roleCodes: Record<string, string> = {
		accent: "38;5;201",
		dim: "38;5;244",
		muted: "38;5;245",
		syntaxKeyword: "38;5;81",
		syntaxType: "38;5;141",
		success: "38;5;120",
		warning: "38;5;214",
		error: "38;5;196",
	};
	return {
		fg: (role: string, text: string) => `\x1b[${roleCodes[role] ?? "39"}m${text}\x1b[0m`,
		bold: (text: string) => `\x1b[1m${text}\x1b[0m`,
		inverse: (text: string) => `\x1b[7m${text}\x1b[0m`,
		bg: (_role: string, text: string) => `\x1b[48;5;237m${text}\x1b[49m`,
	} as unknown as Theme;
}
import type { AssistantChunk, WorkerActivityEvent, WorkerConsoleEvent } from "../../src/runtime/worker-manager";
import type { PersistedTeamState, WorkerRuntimeState, WorkerStatus } from "../../src/types";

function makeWorker(overrides: Partial<WorkerRuntimeState> & { workerId: string; status: WorkerStatus }): WorkerRuntimeState {
	return {
		workerId: overrides.workerId,
		profileName: overrides.profileName ?? "reviewer",
		sessionMode: "worker",
		status: overrides.status,
		requestedThinkingLevel: overrides.requestedThinkingLevel ?? "medium",
		effectiveThinkingLevel: overrides.effectiveThinkingLevel ?? "medium",
		startedAt: Date.now(),
		lastEventAt: Date.now(),
		pendingRelayQuestions: [],
		usage: {
			turns: 0,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			costUsd: 0,
		},
		...overrides,
	};
}

function makeState(workerCount = 2): PersistedTeamState {
	const state = createDefaultTeamState();
	for (let index = 1; index <= workerCount; index += 1) {
		const workerId = `w${index}`;
		state.activeWorkers[workerId] = makeWorker({
			workerId,
			status: "running",
			profileName: index % 2 === 0 ? "fixer" : "reviewer",
			currentTask: {
				taskId: `t${index}`,
				title: `Task ${index}`,
				goal: `Goal ${index}`,
				requestedBy: "orchestrator",
				profileName: index % 2 === 0 ? "fixer" : "reviewer",
				cwd: process.cwd(),
				contextHints: [],
				createdAt: Date.now(),
			},
			lastSummary: {
				workerId,
				taskId: `t${index}`,
				headline: `headline ${index}`,
				status: "running",
				readFiles: [],
				changedFiles: [],
				risks: [],
				relayQuestionCount: 0,
				updatedAt: Date.now(),
			},
		});
	}
	return state;
}

interface FakeManagerOptions {
	state: PersistedTeamState;
	transcripts?: Record<string, string>;
	consoles?: Record<string, WorkerConsoleEvent[]>;
	activities?: Record<string, WorkerActivityEvent[]>;
	chunks?: Record<string, AssistantChunk[]>;
	activityListeners?: Array<(workerId: string, event: WorkerActivityEvent) => void>;
	routingMode?: "team" | "solo";
	displayCost?: boolean;
	profiles?: string[];
	calls?: FakeManagerCalls;
	pingWorkers?: () => Promise<unknown>;
}

interface FakeManagerCalls {
	pings: number;
	messages: Array<{ workerId: string; message: string; delivery: string }>;
	closes: string[];
	cancels: string[];
	prunes: number;
	delegates: Array<{ profileName: string; goal: string; reuseWorkerId?: string; reviewerProfile?: string }>;
}

function makeFakeManager(options: FakeManagerOptions): TeamManager {
	const calls = options.calls ?? {
		pings: 0,
		messages: [],
		closes: [],
		cancels: [],
		prunes: 0,
		delegates: [],
	};
	options.calls = calls;
	return {
		snapshot: () => options.state,
		pingWorkers: async () => {
			calls.pings += 1;
			return options.pingWorkers?.();
		},
		getWorkerTranscript: (workerId: string) => options.transcripts?.[workerId],
		getWorkerConsole: (workerId: string) => options.consoles?.[workerId] ?? [],
		getWorkerActivity: (workerId: string) => options.activities?.[workerId] ?? [],
		getAssistantTail: (workerId: string) => options.chunks?.[workerId] ?? [],
		onAssistantChunk: () => () => {},
		onActivityEvent: (listener: (workerId: string, event: WorkerActivityEvent) => void) => {
			(options.activityListeners ??= []).push(listener);
			return () => {
				const index = options.activityListeners?.indexOf(listener) ?? -1;
				if (index >= 0) options.activityListeners?.splice(index, 1);
			};
		},
		messageWorker: async (workerId: string, message: string, delivery = "auto") => {
			calls.messages.push({ workerId, message, delivery });
			return { worker: options.state.activeWorkers[workerId]!, delivery };
		},
		closeWorker: async (workerId: string) => {
			calls.closes.push(workerId);
			return { worker: options.state.activeWorkers[workerId]! };
		},
		cancelWorker: async (workerId: string) => {
			calls.cancels.push(workerId);
			return { worker: options.state.activeWorkers[workerId]! };
		},
		pruneTerminalWorkers: async () => {
			calls.prunes += 1;
			return [];
		},
		delegateTask: async (request: { profileName: string; goal: string; reuseWorkerId?: string }) => {
			calls.delegates.push(request);
			return { worker: options.state.activeWorkers[Object.keys(options.state.activeWorkers)[0]]! };
		},
		routingMode: options.routingMode ?? "team",
		displayCost: options.displayCost !== false,
		config: { profiles: (options.profiles ?? ["reviewer", "fixer"]).map(name => DEFAULT_TEAM_CONFIG.profiles.find(role => role.name === name)!) },
	} as unknown as TeamManager;
}

function makeComponent(opts: {
	state?: PersistedTeamState;
	rows?: number;
	cols?: number;
	initialWorkerId?: string;
	transcripts?: Record<string, string>;
	consoles?: Record<string, WorkerConsoleEvent[]>;
	activities?: Record<string, WorkerActivityEvent[]>;
	chunks?: Record<string, AssistantChunk[]>;
	routingMode?: "team" | "solo";
	displayCost?: boolean;
	theme?: Theme;
}) {
	const state = opts.state ?? makeState();
	const tui = {
		terminal: { rows: opts.rows ?? 30, columns: opts.cols ?? 100 },
		requestRender: () => {},
	};
	const managerOpts: FakeManagerOptions = {
		state,
		transcripts: opts.transcripts,
		consoles: opts.consoles,
		activities: opts.activities,
		chunks: opts.chunks,
		routingMode: opts.routingMode,
		displayCost: opts.displayCost,
	};
	const manager = makeFakeManager(managerOpts);
	const component = createTeamDashboardOverlayComponent(tui, manager as unknown as Parameters<typeof createTeamDashboardOverlayComponent>[1], state, () => {}, {
		initialWorkerId: opts.initialWorkerId,
		theme: opts.theme,
	});
	return { component, state, tui, manager, calls: managerOpts.calls! };
}

test("stacked dashboard loaders preserve cached rows and independent focus across resize and disposal", async () => {
	const options: FakeManagerOptions = { state: makeState(), activityListeners: [] };
	const manager = makeFakeManager(options);
	const stack: Array<OverlayComponent & { invalidate(): void }> = [];
	const ctx = {
		mode: "tui",
		ui: {
			custom: async (factory: (...args: unknown[]) => unknown) => {
				const tui = { terminal: { rows: 30, columns: 120 }, requestRender() {} };
				const wrapper = factory(tui, makeFakeTheme(), {}, () => {}) as typeof stack[number] & {
					child: { render(width: number): readonly string[]; invalidate(): void };
				};
				stack.push(wrapper);
				const cached = Object.freeze(["\x1b[32m界\x1b[0m"]);
				let invalidated = false;
				wrapper.child.render = (width) => width === 2 ? cached : [];
				wrapper.child.invalidate = () => { invalidated = true; };
				assert.equal(wrapper.render(2), cached);
				assert.deepEqual(wrapper.render(1), []);
				wrapper.invalidate();
				assert.ok(invalidated);
				assert.equal(wrapper.render(2), cached);
			},
		},
	} as unknown as Parameters<typeof openTeamDashboardOverlay>[0];
	try {
		for (const initialWorkerId of ["w1", "w2"]) await openTeamDashboardOverlay(ctx, manager, { initialWorkerId });
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(options.activityListeners?.length, 2);
		for (const index of [1, 0]) {
			const wrapper = stack[index];
			for (const width of [110, 44, 110]) {
				const rows = wrapper.render(width);
				assert.ok(rows.every((line) => visibleWidth(line) <= width));
				assert.ok(plainLines(rows).join("\n").includes(`Task ${index + 1}`));
			}
			wrapper.dispose?.();
			wrapper.dispose?.();
			assert.equal(options.activityListeners?.length, index);
		}
	} finally {
		for (const wrapper of stack) wrapper.dispose?.();
	}
});

test("opening Inspect and refreshing twice preserves detached findings without journal churn", async () => {
	const state = makeState(1);
	const worker = state.activeWorkers.w1!;
	worker.status = "exited";
	worker.error = "Original terminal reason";
	worker.usage.inputTokens = 123;
	worker.lastSummary!.status = "exited";
	worker.lastSummary!.risks = ["Keep the backup"];
	worker.lastSummary!.nextRecommendation = "Check migration";
	const original = structuredClone(worker);
	const manager = new TeamManager();
	manager.restore(state);
	const journal = new CompactPersistenceJournal();
	journal.reset(state, DEFAULT_TEAM_CONFIG);
	const ctx = {
		mode: "tui", hasUI: true, cwd: process.cwd(),
		ui: { custom: async (factory: (...args: unknown[]) => OverlayComponent) => {
			const overlay = factory({ terminal: { rows: 50, columns: 100 }, requestRender() {} }, makeFakeTheme(), {}, () => {});
			try {
				for (let i = 0; i < 3; i++) {
					if (i) overlay.handleInput("r");
					await new Promise(resolve => setImmediate(resolve));
					const body = renderPlain(overlay, 100).join("\n");
					assert.match(body, /detached/i);
					assert.match(body, /Saved summary[\s\S]*headline 1[\s\S]*Keep the backup[\s\S]*Check migration/);
					assert.match(body, /Final answer[\s\S]*unavailable/i);
					const saved = manager.snapshot().activeWorkers.w1!;
					assert.deepEqual(saved.lastSummary, original.lastSummary);
					assert.deepEqual(saved.usage, original.usage);
					assert.equal(saved.error, original.error);
					assert.equal(saved.finalAnswer, undefined);
					assert.deepEqual(journal.prepare(manager.snapshot(), DEFAULT_TEAM_CONFIG), []);
				}
			} finally { overlay.dispose?.(); }
		} },
	} as unknown as Parameters<typeof openTeamDashboardOverlay>[0];
	await openTeamDashboardOverlay(ctx, manager, { initialWorkerId: "w1" });
});

test("openTeamDashboardOverlay uses the widened responsive overlay options", async () => {
	const state = makeState();
	const manager = makeFakeManager({ state });
	let capturedOptions: unknown;
	const fakeTheme = makeFakeTheme();
	const ctx = {
		mode: "tui",
		hasUI: true,
		cwd: process.cwd(),
		ui: {
			custom: async (factory: (...args: unknown[]) => unknown, customOptions: unknown) => {
				capturedOptions = customOptions;
				factory({ terminal: { rows: 30, columns: 120 }, requestRender: () => {} }, fakeTheme, {}, () => {});
			},
		},
	} as any;

	await openTeamDashboardOverlay(ctx, manager);
	assert.deepEqual((capturedOptions as { overlayOptions: unknown }).overlayOptions, TEAM_DASHBOARD_OVERLAY_OPTIONS);
	assert.equal(TEAM_DASHBOARD_OVERLAY_OPTIONS.width, "80%");
	assert.equal(TEAM_DASHBOARD_OVERLAY_OPTIONS.minWidth, 68);
	assert.equal(TEAM_DASHBOARD_OVERLAY_OPTIONS.maxHeight, "90%");
	assert.equal(TEAM_DASHBOARD_OVERLAY_OPTIONS.anchor, "top-right");
	assert.equal(TEAM_DASHBOARD_INITIAL_REFRESH_TIMEOUT_MS, 5_000);
});

test("openTeamDashboardOverlay falls back from the loading spinner when active ping hangs", async () => {
	const state = makeState();
	const manager = makeFakeManager({ state, pingWorkers: () => new Promise(() => {}) });
	let component: OverlayComponent | undefined;
	let renders = 0;
	const ctx = {
		mode: "tui",
		hasUI: true,
		cwd: process.cwd(),
		ui: {
			custom: async (factory: (...args: unknown[]) => unknown) => {
				component = factory({ terminal: { rows: 30, columns: 120 }, requestRender: () => { renders += 1; } }, makeFakeTheme(), {}, () => {}) as OverlayComponent;
			},
		},
	} as any;

	await openTeamDashboardOverlay(ctx, manager, { initialRefreshTimeoutMs: 1 });
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.ok(component, "expected overlay component");
	const lines = renderPlain(component!, 100);
	assert.ok(lines.some((line) => line.includes("Pi Agents Team · /team")), `expected dashboard after ping timeout; got:\n${lines.join("\n")}`);
	assert.ok(!lines.some((line) => line.includes("Loading team dashboard")), `expected loading spinner to be replaced; got:\n${lines.join("\n")}`);
	assert.equal((manager as unknown as { snapshot(): PersistedTeamState }).snapshot(), state);
	assert.ok(renders > 0, "expected fallback to request a render");
	component!.dispose?.();
});

test("openTeamDashboardOverlay tolerates a partial theme while showing the loader", async () => {
	const state = makeState();
	const manager = makeFakeManager({ state });
	let component: OverlayComponent | undefined;
	const ctx = {
		mode: "tui",
		hasUI: true,
		cwd: process.cwd(),
		ui: {
			custom: async (factory: (...args: unknown[]) => unknown) => {
				component = factory({ terminal: { rows: 30, columns: 120 }, requestRender: () => {} }, {}, {}, () => {}) as OverlayComponent;
			},
		},
	} as any;

	await openTeamDashboardOverlay(ctx, manager, { initialRefreshTimeoutMs: 1 });
	await new Promise((resolve) => setImmediate(resolve));

	assert.ok(component, "expected overlay component");
	const lines = renderPlain(component!, 100);
	assert.ok(lines.some((line) => line.includes("Pi Agents Team · /team")), `expected dashboard after partial-theme loader; got:\n${lines.join("\n")}`);
	component!.dispose?.();
});

test("overlay rendering uses the supplied Theme palette roles", () => {
	const { component } = makeComponent({ theme: makeFakeTheme(), rows: 30, cols: 120 });
	const lines = component.render(120);
	assert.ok(lines.some((line) => line.includes("\x1b[38;5;201m")), `expected themed accent role; got:\n${lines.join("\n")}`);
	assert.ok(lines.some((line) => line.includes("\x1b[38;5;244m")), `expected themed dim role; got:\n${lines.join("\n")}`);
	assert.ok(lines.some((line) => line.includes("\x1b[1m")), `expected themed bold role; got:\n${lines.join("\n")}`);
	assert.ok(!lines.some((line) => line.includes("\x1b[38;5;75m")), "expected no legacy accent fallback when a full Theme is supplied");
});

test("buildTabBar marks the active tab and shows solo badge when routingMode=solo", () => {
	const team = buildTabBar("workers", "team");
	assert.match(team, /\[1 Workers\]/);
	assert.match(team, /2 Inspect/);
	assert.match(team, /3 Console/);
	assert.match(team, /4 Cost/);
	assert.doesNotMatch(team, /solo/);

	const solo = buildTabBar("inspect", "solo");
	assert.match(solo, /\[2 Inspect\]/);
	assert.match(solo, /solo/);
});

test("number keys 1-4 jump to each tab and tab/shift-tab cycle", () => {
	const { component } = makeComponent({ rows: 28, cols: 100, initialWorkerId: "w1" });

	let lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("[2 Inspect]")), "expected initial inspect tab");

	component.handleInput("3");
	lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("[3 Console]")));

	component.handleInput("4");
	lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("[4 Cost]")));

	component.handleInput("1");
	lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("[1 Workers]")));

	component.handleInput("\t");
	lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("[2 Inspect]")));

	component.handleInput("\x1b[Z");
	lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("[1 Workers]")));
});

test("workers tab renders roster sections, reuse tag for idle workers, and supports up/down selection", () => {
	const state = makeState(3);
	state.activeWorkers.w2!.status = "idle";
	state.activeWorkers.w2!.finalAnswer = "headline: done";
	const { component } = makeComponent({ state, rows: 32, cols: 100 });

	component.handleInput("1");
	let lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("[reuse]")), "expected reuse hint for idle worker");
	assert.ok(lines.some((line) => line.includes("Working")));
	assert.ok(lines.some((line) => line.includes("Done")));

	component.handleInput("j");
	component.handleInput("j");
	lines = renderPlain(component, 100);
	const selectedRow = lines.findIndex(line => line.includes("> Task 2"));
	assert.ok(selectedRow >= 0, "expected selection arrow on the task title");
	assert.match(lines[selectedRow + 1]!, /w2 fixer.*Done \[reuse\]/);
});

test("workers tab keeps the selected worker visible on short overlays", () => {
	const state = makeState(35);
	const { component } = makeComponent({ state, rows: 20, cols: 100, initialWorkerId: "w30" });

	component.handleInput("1");
	const lines = renderPlain(component, 100);
	const selectedRow = lines.findIndex(line => line.includes("> Task 30"));
	assert.ok(selectedRow >= 0, `expected selected row to be visible; got:\n${lines.join("\n")}`);
	assert.match(lines[selectedRow + 1]!, /w30 fixer/);
	assert.match(lines.join("\n"), /30 of 35 agents/);
});

test("Workers shows the selected decision and a next step alongside the task list", () => {
	const state = makeState(4);
	state.activeWorkers.w1!.pendingRelayQuestions = [{
		relayId: "relay-1",
		workerId: "w1",
		taskId: "t1",
		question: "Need deployment approval?",
		assumption: "wait",
		urgency: "high",
		createdAt: Date.now(),
	}];
	state.activeWorkers.w2!.status = "error";
	state.activeWorkers.w2!.error = "RPC crashed";
	state.activeWorkers.w3!.status = "idle";
	state.activeWorkers.w3!.finalAnswer = "headline: done";
	const { component } = makeComponent({ state, rows: 34, cols: 96, initialWorkerId: "w1" });

	component.handleInput("1");
	const lines = renderPlain(component, 96);
	const body = lines.join("\n");
	assert.match(body, /4 agents .*1 awaiting orchestrator .*1 to check .*1 working .*1 done/);
	assert.match(body, /> Task 1.*│ Need deployment approval\?/);
	assert.match(body, /w1 reviewer.*Awaiting orchestrator.*│ Enter  Reply directly/);
	assert.doesNotMatch(body, /Answer relay|scroll 1-/);
	assert.match(body, /Decisions \(1\)/);
	assert.match(body, /Needs attention \(1\)/);
	assert.match(body, /Done \(1\)/);
	assert.equal(lines.length, Math.floor(34 * 0.9));
	for (const line of lines) assert.ok(visibleWidth(line) <= 96, `line exceeds width: ${visibleWidth(line)} ${line}`);
});

test("Workers shows the selected agent's latest tools without exposing arguments, output or other agents' activity", () => {
	const state = makeState(2);
	const activities: Record<string, WorkerActivityEvent[]> = {
		w1: ["read", "grep", "bash", "edit"].map((name, i) => ({
			id: name, ts: i, updatedAt: i + 50, toolName: name, actionKind: name === "bash" ? "command" : "tool",
			status: i === 3 ? "started" : i === 2 ? "error" : "completed", durationMs: 1200,
			label: "private label", command: "private command", summary: "private argument", outputSnippet: "private output",
			sourceEvent: "worker_tool_started",
		})),
		w2: [{ id: "custom", ts: 1, updatedAt: 1, toolName: "my\n\x1b[31mcustom\u202etool", label: "private", actionKind: "tool", status: "started", sourceEvent: "worker_tool_started" }],
	};
	const options: FakeManagerOptions = { state, activities, activityListeners: [] };
	const manager = makeFakeManager(options);
	const reads: string[] = [];
	manager.getWorkerActivity = id => { reads.push(id); return activities[id]; };
	manager.getWorkerTranscript = () => assert.fail("overview must not request the transcript");
	manager.getAssistantTail = () => assert.fail("overview must not request assistant chunks");
	const terminal = { rows: 36, columns: 112 };
	const component = createTeamDashboardOverlayComponent({ terminal }, manager, state, () => {});
	try {
		const screen = () => renderPlain(component, terminal.columns).join("\n");
		for (const columns of [112, 56, 44]) {
			terminal.columns = columns;
			const plain = screen();
			assert.match(plain, /Recent tools[\s\S]*Editing a file\s+edit[\s\S]*Command failed\s+bash\s+1\.2s[\s\S]*Searched file contents\s+grep/);
			assert.doesNotMatch(plain, /Read a file|private|custom/);
			assert.ok(component.render(columns).every(row => visibleWidth(row) <= columns));
		}
		options.activityListeners![0]!("w2", activities.w2![0]!);
		screen();
		assert.deepEqual(reads, ["w1"]);
		const edit = activities.w1!.at(-1)!;
		edit.status = "completed";
		options.activityListeners![0]!("w1", edit);
		assert.match(screen(), /Edited a file/);
		component.handleInput("j");
		const other = screen();
		assert.match(other, /Using a tool\s+my customtool/);
		assert.doesNotMatch(other, /Edited a file|Command failed|private|\x1b|\u202e/);
		assert.deepEqual(reads, ["w1", "w1", "w2"]);
		state.activeWorkers.w2!.status = "idle";
		assert.doesNotMatch(screen(), /Using a tool/);
		state.activeWorkers.w2!.currentTask!.taskId = "new";
		activities.w2 = [];
		assert.doesNotMatch(screen(), /customtool/);
	} finally { component.dispose(); }
	assert.equal(options.activityListeners!.length, 0);
});

test("Workers distinguishes selected session usage from team totals, including pruned and best-effort usage", () => {
	const state = makeState(2);
	state.activeWorkers.w1!.usage.costUsd = 0.125;
	state.activeWorkers.w2!.usage.costUsd = 0.05;
	state.prunedWorkerUsageTotals = { ...state.activeWorkers.w1!.usage, workers: 1, contextTokens: 0, bestEffort: true };
	const { component, tui } = makeComponent({ state, rows: 30, cols: 120 });
	for (const columns of [120, 56, 44]) {
		tui.terminal.columns = columns;
		const screen = () => renderPlain(component, columns).join("\n");
		assert.match(screen(), /Team cost est\. \$0\.3000/);
		assert.match(screen(), /w1 cost \$0\.1250/);
		component.handleInput("j");
		assert.match(screen(), /w2 cost \$0\.0500/);
		assert.doesNotMatch(screen(), /\$0\.1250/);
		component.handleInput("k");
	}
	state.activeWorkers = {};
	for (const width of [44, 30]) assert.match(renderPlain(component, width).join("\n"), /Team cost est\. \$0\.1250/);
	component.handleInput("4");
	assert.match(renderPlain(component, 44).join("\n"), /Pi usage estimate, not a bill/);
	component.dispose();
});

test("empty and solo overviews show only actions the operator can take", () => {
	for (const routingMode of ["solo", "team"] as const) {
		const { component } = makeComponent({ state: makeState(0), routingMode, rows: 26, cols: 44 });
		const view = () => renderPlain(component, 44).join("\n");
		if (routingMode === "team") {
			assert.equal(view().match(/n New task/g)?.length, 1);
			assert.match(view(), /Explain how login works/);
		} else {
			assert.match(view(), /solo[\s\S]*\/team-enable on/);
			assert.doesNotMatch(view(), /New task/);
		}
		component.handleInput("?");
		for (const tab of ["1", "2", "3", "4"]) {
			component.handleInput(tab);
			assert.doesNotMatch(view(), /Steer|Message|Remove idle|Enter Details|Choose|Cancel task|Copy/);
			if (routingMode === "solo") assert.doesNotMatch(view(), /New task/);
		}
		component.dispose();
	}
});

test("compact tabs preserve the active name and keep short actions intact without clipped keys", () => {
	const { component } = makeComponent({ state: makeState(1), rows: 24, cols: 32 });
	for (const [index, title] of ["Workers", "Inspect", "Console", "Cost"].entries()) {
		component.handleInput(String(index + 1));
		const screen = renderPlain(component, 32).join("\n");
		assert.ok(screen.includes(`[${index + 1} ${title}]`));
		assert.match(screen, /Tab switch/);
		assert.match(screen, /\? Help\s+q Quit/);
		if (index === 0) assert.match(screen, /Enter Details[\s\S]*n New task/);
	}
	component.dispose();
});

function decisionFixture(multiple = false) {
	const state = makeState(2);
	const worker = state.activeWorkers.w1!;
	worker.status = "waiting_followup";
	worker.pendingRelayQuestions = (multiple ? ["a", "b"] : ["a"]).map(id => ({
		relayId: `r-${id}`, workerId: "w1", taskId: "t1", question: `Select ${id}?`,
		urgency: "high", choices: ["Proceed", "Hold"], assumption: `wait-${id}`, createdAt: 1,
	}));
	worker.pendingRelayQuestions[0]!.awaitingUser = true;
	const { component, manager } = makeComponent({ state });
	const sent: unknown[][] = [];
	manager.messageWorker = async (...args) => {
		sent.push(args);
		if (args[3] && !worker.pendingRelayQuestions.some(q => q.relayId === args[3])) throw new Error("Stale decision");
		return { worker, delivery: "prompt", previousStatus: worker.status, relayId: args[3] };
	};
	const screen = (width = 96) => renderPlain(component, width).join("\n");
	return { component, worker, state, sent, screen };
}

test("Workers selects a specific decision, then requires an explicit answer and sends once", async () => {
	const { component, worker, sent, screen } = decisionFixture(true);
	assert.match(screen(), /1 awaiting you · 1 awaiting orchestrator/);
	component.handleInput("\r");
	assert.match(screen(), /Select a\?[\s\S]*Select b\?/);
	component.handleInput("\x1b[B");
	assert.match(screen(), /Awaiting orchestrator[\s\S]*r-b/);
	component.handleInput("\r");
	assert.match(screen(), /Direct reply · w1[\s\S]*wait-b[\s\S]*Normal chat → orchestrator/);
	component.handleInput("\r");
	assert.deepEqual(sent, []);
	worker.pendingRelayQuestions.reverse();
	component.handleInput("\x1b[B");
	assert.match(screen(), /> Proceed/);
	component.handleInput("\x1b[B");
	assert.match(screen(), /> Hold/);
	component.handleInput("\r");
	component.handleInput("\r");
	assert.deepEqual(sent, [["w1", "Hold", "auto", "r-b", undefined, undefined, "user"]]);
	await Promise.resolve();
	assert.match(screen(), /Reply sent to w1/);
	component.dispose();
});

test("Inspect keeps a stale direct reply draft and never retargets the replacement worker or decision", async () => {
	const { component, worker, state, sent, screen } = decisionFixture();
	component.handleInput("d");
	component.handleInput("d");
	assert.match(screen(), /d Less/);
	component.handleInput("\r");
	assert.match(screen(), /Awaiting you/);
	for (const key of "custom 123") component.handleInput(key);
	worker.pendingRelayQuestions[0]!.relayId = "replacement";
	delete state.activeWorkers.w1;
	assert.match(screen(), /r-a/);
	component.handleInput("\r");
	await Promise.resolve();
	assert.deepEqual(sent, [["w1", "custom 123", "auto", "r-a", undefined, undefined, "user"]]);
	assert.match(screen(), /custom 123[\s\S]*Stale decision/);
	component.handleInput("\x1b");
	assert.doesNotMatch(screen(), /Direct reply/);
	component.dispose();
});

test("direct reply accepts a custom answer without choices and does not submit pasted shortcuts", async () => {
	const { component, worker, sent, screen } = decisionFixture();
	delete worker.pendingRelayQuestions[0]!.choices;
	component.handleInput("\r");
	assert.match(screen(), /Custom reply/);
	component.handleInput("\x1b[200~use");
	component.handleInput("\r");
	component.handleInput("\x1b[2Jstaging\x1b[201~");
	assert.deepEqual(sent, []);
	assert.doesNotMatch(screen(), /\x1b\[2J/);
	component.handleInput("\r");
	await Promise.resolve();
	assert.deepEqual(sent, [["w1", "use staging", "auto", "r-a", undefined, undefined, "user"]]);
	component.dispose();
});

test("Esc leaves decisions pending and m/s never acknowledge one", async () => {
	const { component, worker, sent, screen } = decisionFixture();
	component.handleInput("\r");
	assert.match(screen(), /Direct reply/);
	component.handleInput("x");
	component.handleInput("\x1b");
	for (const key of ["m", "s"]) {
		component.handleInput(key);
		component.handleInput("x");
		component.handleInput("\r");
		await Promise.resolve();
	}
	assert.deepEqual(sent, [["w1", "x", "auto"], ["w1", "x", "steer"]]);
	assert.equal(worker.pendingRelayQuestions.length, 1);
	worker.detached = true;
	component.handleInput("\r");
	assert.doesNotMatch(screen(), /Direct reply|Enter Reply/);
	component.dispose();
});

test("direct reply keeps hostile fields inert and narrow actions within the frame", () => {
	const { component, worker, screen } = decisionFixture();
	const hostile = "界\r\n\x1b]0;bad\x07\x1b[2J\u202e";
	Object.assign(worker.pendingRelayQuestions[0]!, { question: hostile, assumption: hostile, choices: [hostile], relayId: hostile });
	assert.match(screen(32), /Enter Reply/);
	component.handleInput("\r");
	for (const width of [20, 32, 48, 96]) {
		const lines = component.render(width);
		assert.ok(lines.every(line => visibleWidth(line) <= width && !/[\r\n\u202e]|\x1b\[2J|bad/.test(line)));
		assert.match(plainLines(lines).join("\n"), /Enter Send[\s\S]*Esc Cancel/);
	}
	component.dispose();
});

test("Inspect shows each decision reference, choices and assumption safely", () => {
	const state = makeState(1);
	state.activeWorkers.w1!.pendingRelayQuestions = ["a", "b"].map(id => ({
		relayId: `decision-${id}`, workerId: "w1", taskId: "t1", question: `Select ${id}?`,
		urgency: "high", choices: ["yes\r", "no"], assumption: `wait-${id}`, createdAt: 1,
	}));
	const { component } = makeComponent({ state, rows: 46, cols: 64, initialWorkerId: "w1" });
	const lines = renderPlain(component, 64);
	assert.match(lines.join("\n"), /decision-a[\s\S]*decision-b[\s\S]*yes[\s\S]*no[\s\S]*wait-b/);
	assert.ok(lines.every(line => visibleWidth(line) <= 64 && !line.includes("\r")));
});

test("inspect tab renders a single thinking value when not clamped", () => {
	const state = makeState(1);
	state.activeWorkers.w1!.requestedThinkingLevel = "medium";
	state.activeWorkers.w1!.effectiveThinkingLevel = "medium";
	const { component } = makeComponent({ state, rows: 30, cols: 100, initialWorkerId: "w1" });

	const lines = renderPlain(component, 100);
	const thinkingLine = lines.find((line) => line.includes("Thinking:"));
	assert.ok(thinkingLine, "expected Thinking line in Inspect tab");
	assert.ok(thinkingLine.includes("Thinking: medium"), thinkingLine);
	assert.ok(!thinkingLine.includes("->"), thinkingLine);
	assert.ok(!thinkingLine.includes("(clamped)"), thinkingLine);
});

test("inspect tab renders requested -> effective thinking with warning color when clamped", () => {
	const state = makeState(1);
	state.activeWorkers.w1!.requestedThinkingLevel = "high";
	state.activeWorkers.w1!.effectiveThinkingLevel = "medium";
	const { component } = makeComponent({ state, rows: 30, cols: 100, initialWorkerId: "w1" });

	const rawLines = component.render(100);
	const lines = plainLines(rawLines);
	const thinkingLine = lines.find((line) => line.includes("Thinking:"));
	assert.ok(thinkingLine, "expected Thinking line in Inspect tab");
	assert.ok(thinkingLine.includes("Thinking: high -> medium (clamped)"), thinkingLine);
	assert.ok(
		rawLines.some((line) => line.includes("\x1b[38;5;179mhigh -> medium (clamped)\x1b[0m")),
		"expected clamped thinking value to use warning color",
	);
});

test("inspect tab renders structured readable sections with styled headers", () => {
	const state = makeState(1);
	state.activeWorkers.w1!.pendingRelayQuestions = [{
		id: "rq1",
		question: "Can I proceed with migration?",
		assumption: "Use the existing default.",
		urgency: "normal",
		createdAt: Date.now(),
	}];
	state.activeWorkers.w1!.finalAnswer = "headline: fixed\nchanged_files:\n- src/ui/overlay.ts";
	const { component } = makeComponent({
		state,
		rows: 48,
		cols: 100,
		initialWorkerId: "w1",
		transcripts: { w1: "latest assistant detail" },
	});

	const rawLines = component.render(100);
	const lines = plainLines(rawLines);
	const body = lines.join("\n");
	for (const section of ["Status", "Task", "Decisions", "Summary", "Final answer", "Latest assistant text"]) {
		assert.ok(body.includes(section), `expected Inspect section ${section}`);
	}
	assert.ok(lines.some((line) => line.includes("Status [running]")), "expected plain Status section");
	assert.ok(lines.some((line) => line.includes("Final answer [ok]")), "expected plain Final answer section");
	assert.ok(rawLines.some((line) => line.includes("\x1b[1;38;5;75mStatus\x1b[0m")), "expected styled Status header");
	assert.ok(rawLines.some((line) => line.includes("\x1b[1m\x1b[38;5;179mrunning")), "expected a worker needing a reply to use warning color");
	assert.ok(rawLines.some((line) => line.includes("\x1b[38;5;244mThinking:\x1b[0m")), "expected dimmed metadata label");
});

test("inspect tab marks oversized assistant transcript as truncated", () => {
	const state = makeState(1);
	const transcript = `${"older line\n".repeat(40_000)}tail line`;
	const { component } = makeComponent({
		state,
		rows: 10_000,
		cols: 100,
		initialWorkerId: "w1",
		transcripts: { w1: transcript },
	});

	component.handleInput("\r");
	const body = renderPlain(component, 100).join("\n");
	assert.match(body, /Latest assistant text \[tail\]/);
	assert.match(body, /\[transcript truncated: showing retained tail; omitted /);
	assert.match(body, /tail line/);
	assert.ok((body.match(/older line/g)?.length ?? 0) < 40_000, "inspect output should not include the full oversized transcript");
});

test("inspect tab visually separates final answer from latest assistant text and remains width-safe", () => {
	const state = makeState(1);
	state.activeWorkers.w1!.finalAnswer = `Final answer ${"alpha beta ".repeat(18)}`;
	const { component } = makeComponent({
		state,
		rows: 80,
		cols: 58,
		initialWorkerId: "w1",
		transcripts: { w1: `Latest assistant ${"gamma delta ".repeat(18)}` },
	});

	component.handleInput("\r");
	const lines = renderPlain(component, 58);
	const finalIndex = lines.findIndex((line) => line.includes("Final answer [ok]"));
	const latestIndex = lines.findIndex((line) => line.includes("Latest assistant text [tail]"));
	assert.ok(finalIndex >= 0, "expected Final answer block header");
	assert.ok(latestIndex > finalIndex, "expected Latest assistant text after Final answer");
	assert.ok(lines.slice(finalIndex + 1, latestIndex).some((line) => line.includes("Final answer alpha")), "expected final answer content under its header");
	assert.ok(lines.slice(latestIndex + 1).some((line) => line.includes("Latest assistant gamma")), "expected latest assistant text content under its header");
	assert.ok(lines[finalIndex]!.includes("Final answer [ok]"), lines[finalIndex]);
	assert.ok(lines[latestIndex]!.includes("Latest assistant text [tail]"), lines[latestIndex]);
	for (const line of lines) assert.ok(visibleWidth(line) <= 58, `line exceeds width: ${visibleWidth(line)} ${line}`);
});

test("workers tab shows clamped suffix without exceeding width or row budget", () => {
	const state = makeState(6);
	for (const worker of Object.values(state.activeWorkers)) {
		worker.requestedThinkingLevel = "high";
		worker.effectiveThinkingLevel = "low";
		worker.profileName = `reviewer-with-long-name-${worker.workerId}`;
	}

	const wide = makeComponent({ state, rows: 30, cols: 100 }).component;
	wide.handleInput("1");
	assert.ok(renderPlain(wide, 100).some((line) => line.includes("(clamped)")), "expected compact clamped suffix on worker rows");

	for (const termRows of [14, 30]) {
		for (const cols of [44, 60]) {
			const { component } = makeComponent({ state, rows: termRows, cols });
			component.handleInput("1");
			const lines = renderPlain(component, cols);
			assert.equal(lines.length, Math.floor(termRows * 0.9), `termRows=${termRows} cols=${cols}`);
			for (const line of lines) {
				assert.ok(visibleWidth(line) <= cols, `cols=${cols} got width ${visibleWidth(line)} for line: ${line}`);
			}
		}
	}
});

test("action bar dispatches steer/message/close/cancel/prune/refresh/copy through the manager", async () => {
	const state = makeState(1);
	state.activeWorkers.w1!.status = "running";
	const { component, calls } = makeComponent({ state, rows: 30, cols: 100, initialWorkerId: "w1" });

	component.handleInput("?");
	let lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("s Steer")));
	component.handleInput("?");

	component.handleInput("s");
	for (const ch of "focus on transport") component.handleInput(ch);
	component.handleInput("\r");
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(calls.messages.length, 1);
	assert.equal(calls.messages[0]!.delivery, "steer");
	assert.equal(calls.messages[0]!.message, "focus on transport");

	state.activeWorkers.w1!.status = "idle";
	component.handleInput("m");
	for (const ch of "next step") component.handleInput(ch);
	component.handleInput("\r");
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(calls.messages.length, 2);
	assert.equal(calls.messages[1]!.delivery, "auto");

	component.handleInput("c");
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(calls.closes, ["w1"]);

	state.activeWorkers.w1!.status = "running";
	component.handleInput("x");
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(calls.cancels, ["w1"]);

	component.handleInput("p");
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(calls.prunes, 1);

	component.handleInput("r");
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(calls.pings, 1);
});

test("Workers keeps the action target visible when expanded help takes the entire short viewport", () => {
	const state = makeState(3);
	state.activeWorkers.w3!.status = "idle";
	const { component, calls } = makeComponent({ state, rows: 14, cols: 32 });
	component.handleInput("?");
	for (const id of ["w1 reviewer", "w2 fixer"]) {
		if (id === "w2 fixer") component.handleInput("j");
		const lines = renderPlain(component, 32);
		assert.equal(lines.length, 12);
		assert.ok(lines.every(line => visibleWidth(line) <= 32));
		assert.ok(lines.some(line => line.includes(id)), lines.join("\n"));
		assert.match(lines.join("\n"), /x Cancel task/);
	}
	component.handleInput("x");
	assert.deepEqual(calls.cancels, ["w2"]);
	component.dispose();
});

test("Cost pins the action target even when its row has scrolled off the screen", () => {
	const { component, calls } = makeComponent({ state: makeState(15), rows: 16, cols: 68 });
	for (const key of ["4", "G", "?"]) component.handleInput(key);
	const screen = renderPlain(component, 68);
	assert.match(screen[2]!, /w1 reviewer.*Task 1.*Running/);
	assert.match(screen.join("\n"), /w15 reviewer/);
	assert.match(screen.join("\n"), /x Cancel task/);
	component.handleInput("x");
	assert.deepEqual(calls.cancels, ["w1"]);
	component.dispose();
});

test("isolated idle agents do not offer ordinary wake or reuse", () => {
	const state = makeState(1);
	state.activeWorkers.w1!.status = "idle";
	const { component, manager } = makeComponent({ state });
	Object.assign(manager, { listWorktrees: () => [{ cwd: process.cwd(), base: "base", source: "source" }] });
	component.handleInput("?");
	const plain = renderPlain(component, 100).join("\n");
	assert.doesNotMatch(plain, /\[reuse\]|m Message|s Steer/);
	assert.match(plain, /c Close agent/);
	component.dispose();
});

test("pruning agent questions, review records or check evidence needs a visible warning and separate confirmation", () => {
	for (const kind of ["question", "review", "checks"]) {
		const state = makeState(2);
		const idle = state.activeWorkers.w2!;
		idle.status = "idle";
		if (kind === "question") idle.pendingRelayQuestions = [{ question: "Proceed?", urgency: "normal", assumption: "Wait", createdAt: 1 }];
		if (kind === "review") idle.currentTask!.reviewStep = "implementation";
		if (kind === "checks") idle.currentTask!.requiredChecks = ["test"];
		const { component, calls, tui } = makeComponent({ state, rows: 28, cols: 44 });
		component.handleInput("p");
		component.handleInput("P");
		assert.equal(calls.prunes, 0);
		const warning = renderPlain(component, 44);
		assert.ok(warning.every(line => visibleWidth(line) <= 44));
		assert.match(warning.join(" ").replace(/\s+/g, " "), /idle and stopped agents.*pending questions.*review records.*P Remove all.*Esc Back/);
		component.handleInput("\x1b");
		assert.match(renderPlain(component, 44).join("\n"), /\[1 Workers\]/);
		component.handleInput("p");
		tui.terminal.rows = 5;
		assert.match(renderPlain(component, 44).join("\n"), /Enlarge terminal/);
		component.handleInput("P");
		assert.equal(calls.prunes, 0);
		tui.terminal.rows = 28;
		renderPlain(component, 44);
		state.activeWorkers.w1!.status = "idle";
		assert.match(renderPlain(component, 44).join("\n"), /Agents changed/);
		component.handleInput("P");
		assert.equal(calls.prunes, 0);
		component.handleInput("\x1b");
		component.handleInput("p");
		assert.match(renderPlain(component, 44).join("\n"), /w1, w2/);
		component.handleInput("P");
		assert.equal(calls.prunes, 1);
		component.dispose();
	}
});

test("overlay copy hotkey requests real worker activity events for the payload", async () => {
	const state = makeState(1);
	let activityCalls = 0;
	const manager = makeFakeManager({ state });
	(manager as unknown as { getWorkerActivity(workerId: string): WorkerActivityEvent[] }).getWorkerActivity = (workerId: string) => {
		activityCalls += 1;
		return [{
			id: "activity-1",
			ts: Date.now(),
			updatedAt: Date.now(),
			actionKind: "command",
			status: "completed",
			label: "Ran npm test",
			summary: "npm test",
			command: "npm test",
			sourceEvent: "worker_tool_finished",
		}];
	};
	const originalPath = process.env.PATH;
	process.env.PATH = "";
	try {
		const component = createTeamDashboardOverlayComponent(
			{ terminal: { rows: 30, columns: 100 }, requestRender: () => {} },
			manager as unknown as Parameters<typeof createTeamDashboardOverlayComponent>[1],
			state,
			() => {},
			{ initialWorkerId: "w1" },
		);
		component.handleInput("y");
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(activityCalls, 1);
	} finally {
		process.env.PATH = originalPath;
	}
});

test("inspect live-follow re-renders on activity-only updates", () => {
	const state = makeState(1);
	const managerOpts: FakeManagerOptions = { state, activityListeners: [] };
	let renders = 0;
	const tui = { terminal: { rows: 30, columns: 100 }, requestRender: () => { renders += 1; } };
	const manager = makeFakeManager(managerOpts);
	const component = createTeamDashboardOverlayComponent(tui, manager as unknown as Parameters<typeof createTeamDashboardOverlayComponent>[1], state, () => {}, {
		initialWorkerId: "w1",
	});
	component.handleInput("f");
	renders = 0;
	managerOpts.activityListeners![0]!("w1", {
		id: "activity-1",
		ts: Date.now(),
		updatedAt: Date.now(),
		actionKind: "tool",
		status: "completed",
		label: "Used read",
		sourceEvent: "worker_tool_finished",
	});
	assert.equal(renders, 1);
	component.dispose();
});

test("paused Console updates the selected tool without following new rows", () => {
	const event: WorkerActivityEvent = { id: "read-1", ts: 1, updatedAt: 1, actionKind: "tool", status: "started", toolName: "read", label: "Used read", summary: "selected.ts", sourceEvent: "worker_tool_started" };
	const managerOpts: FakeManagerOptions = { state: makeState(1), activities: { w1: [event] }, activityListeners: [] };
	let renders = 0;
	const component = createTeamDashboardOverlayComponent(
		{ terminal: { rows: 30, columns: 100 }, requestRender: () => { renders += 1; } },
		makeFakeManager(managerOpts), managerOpts.state, () => {},
	);
	component.handleInput("3");
	component.render(100);
	component.handleInput("f");
	managerOpts.activities!.w1!.push({ ...event, id: "read-2", summary: "new.ts" });
	event.status = "completed";
	event.outputSnippet = "Selected file finished";
	renders = 0;
	managerOpts.activityListeners![0]!("w1", event);
	assert.equal(renders, 1);
	const plain = renderPlain(component, 100).join("\n");
	assert.match(plain, /> read\s+selected.ts\s+\[ok\]/);
	assert.match(plain, /Selected file finished/);
	assert.match(plain, /Activity · \[paused\]/);
	component.dispose();
});

test("[s]teer accepts idle/waiting workers (delivery resolver upgrades to prompt)", async () => {
	const state = makeState(1);
	state.activeWorkers.w1!.status = "idle";
	const { component, calls } = makeComponent({ state, rows: 28, cols: 100, initialWorkerId: "w1" });

	component.handleInput("s");
	let lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("Steer w1:")), "expected steer modal to open on idle worker");
	for (const ch of "wake up") component.handleInput(ch);
	component.handleInput("\r");
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(calls.messages.length, 1);
	assert.equal(calls.messages[0]!.delivery, "steer", "overlay forwards steer; resolver in messageWorker handles upgrade");
});

test("[s]teer rejects only truly unreachable terminal workers", () => {
	const state = makeState(1);
	state.activeWorkers.w1!.status = "exited";
	const { component, calls } = makeComponent({ state, rows: 28, cols: 100, initialWorkerId: "w1" });
	component.handleInput("s");
	const lines = renderPlain(component, 100);
	assert.ok(!lines.some((line) => line.includes("Steer w1:")), "expected modal to refuse exited worker");
	assert.ok(lines.some((line) => line.includes("RPC disposed")), "expected status hint");
	assert.equal(calls.messages.length, 0);
});

test("[n]ew is refused while routingMode is solo", async () => {
	const state = makeState(1);
	state.activeWorkers.w1!.status = "idle";
	const { component, calls } = makeComponent({ state, rows: 28, cols: 100, initialWorkerId: "w1", routingMode: "solo" });
	component.handleInput("n");
	const lines = renderPlain(component, 100);
	assert.ok(!lines.some((line) => line.includes("New task")), "modal must not open in solo");
	assert.ok(lines.some((line) => line.includes("Team routing off")), "expected solo guard tip");
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(calls.delegates.length, 0);
});

test("inspect formatter preserves Markdown-like headings and tables", () => {
	const state = makeState(1);
	state.activeWorkers.w1!.finalAnswer = [
		"# Findings",
		"",
		"| Area | Status |",
		"| --- | --- |",
		"| formatter | passing |",
		"",
		"- list item with enough text to exercise continuation indentation in the report body",
	].join("\n");
	const { component } = makeComponent({ state, rows: 44, cols: 90, initialWorkerId: "w1" });

	const rawLines = component.render(90);
	const lines = plainLines(rawLines);
	assert.ok(lines.some((line) => line.includes("# Findings")), "expected heading text to be preserved");
	assert.ok(lines.some((line) => line.includes("| Area | Status |")), "expected table row to be preserved");
	assert.ok(lines.some((line) => line.includes("| --- | --- |")), "expected table separator to be preserved");
	assert.ok(rawLines.some((line) => line.includes("\x1b[1;38;5;75m# Findings\x1b[0m")), "expected heading styling");
	for (const line of lines) assert.ok(visibleWidth(line) <= 90, `line exceeds width: ${visibleWidth(line)} ${line}`);
});

test("console formatter wraps long indented lines without ellipsis or overflow", () => {
	const state = makeState(1);
	const longIndented = `        const result = ${"veryLongIdentifier".repeat(8)};`;
	const chunks: AssistantChunk[] = [{ index: 0, ts: Date.now(), text: longIndented }];
	const { component } = makeComponent({ state, rows: 30, cols: 58, initialWorkerId: "w1", chunks: { w1: chunks } });
	component.handleInput("3");

	const lines = renderPlain(component, 58);
	const wrapped = lines.filter((line) => line.startsWith("│     ") && (line.includes("veryLongIdentifier") || line.includes("const result")));
	assert.ok(wrapped.length >= 2, `expected long indented line to wrap, got:\n${lines.join("\n")}`);
	assert.ok(wrapped.some((line) => line.includes("const result")), "expected wrapped command/process text to remain visible");
	assert.ok(!wrapped.some((line) => line.includes("…")), "wrapping should not use truncation ellipsis");
	for (const line of lines) assert.ok(visibleWidth(line) <= 58, `line exceeds width: ${visibleWidth(line)} ${line}`);
});

test("formatter keeps mixed structured inspect output width-safe at narrow sizes", () => {
	const state = makeState(1);
	state.activeWorkers.w1!.finalAnswer = [
		"## Narrow report",
		"| Column | Long value |",
		"| --- | --- |",
		`| plain | ${"alpha beta ".repeat(12)} |`,
		"---",
		"Error: top level failure with a long stack-trace-like message that should continue safely",
		`    at Object.example (/tmp/${"nested/".repeat(10)}file.ts:12:34)`,
		`Plain paragraph ${"with many words ".repeat(14)}ending here.`,
	].join("\n");
	const { component } = makeComponent({ state, rows: 64, cols: 50, initialWorkerId: "w1" });

	const lines = renderPlain(component, 50);
	assert.ok(lines.some((line) => line.includes("## Narrow report")), "expected heading in narrow render");
	assert.ok(lines.some((line) => line.includes("↳") || line.includes("    at")), "expected continuation prefix or preserved stack indentation");
	for (const line of lines) {
		assert.ok(visibleWidth(line) <= 50, `line exceeds width: ${visibleWidth(line)} ${line}`);
	}
});

test("console separates assistant text and events with readable assistant formatting", () => {
	const state = makeState(1);
	const now = 1_700_000_000_000;
	const chunks: AssistantChunk[] = [{ index: 0, ts: now, text: "# Console Heading\nassistant paragraph" }];
	const events: WorkerConsoleEvent[] = [{ ts: now + 1_000, kind: "tool_start", text: "read src/ui/overlay.ts" }];
	const { component } = makeComponent({ state, rows: 44, cols: 90, initialWorkerId: "w1", chunks: { w1: chunks }, consoles: { w1: events } });
	component.handleInput("3");
	component.handleInput("r");

	const rawLines = component.render(90);
	const lines = plainLines(rawLines);
	const assistantDividerIndex = lines.findIndex((line) => line.includes("— assistant —"));
	const eventsDividerIndex = lines.findIndex((line) => line.includes("— events —"));
	assert.ok(assistantDividerIndex >= 0, "expected assistant divider");
	assert.ok(eventsDividerIndex > assistantDividerIndex, "expected events divider after assistant group");
	assert.ok(lines.some((line) => line.includes("# Console Heading")), "expected assistant heading text");
	assert.ok(rawLines.some((line) => line.includes("\x1b[1;38;5;75m# Console Heading\x1b[0m")), "expected readable heading styling in assistant content");
	assert.ok(lines.some((line) => line.includes("[tool_start]") && line.includes("read src/ui/overlay.ts")), "expected event row");
});

test("console dims routine event metadata and highlights errors or recovery", () => {
	const state = makeState(1);
	const now = 1_700_000_000_000;
	const events: WorkerConsoleEvent[] = [
		{ ts: now, kind: "status", text: "running" },
		{ ts: now + 1_000, kind: "error", text: "boom" },
		{ ts: now + 2_000, kind: "queue", text: "recovery prompt queued" },
	];
	const { component } = makeComponent({ state, rows: 44, cols: 90, initialWorkerId: "w1", consoles: { w1: events } });
	component.handleInput("3");
	component.handleInput("r");

	const rawLines = component.render(90);
	const lines = plainLines(rawLines);
	assert.ok(lines.some((line) => line.includes("[status] running")), "expected routine status row");
	assert.ok(lines.some((line) => line.includes("[error] boom")), "expected error row");
	assert.ok(lines.some((line) => line.includes("[queue] recovery prompt queued")), "expected recovery row");
	assert.ok(rawLines.some((line) => /\x1b\[2m\[\d{2}:\d{2}:\d{2}\]\x1b\[0m/.test(line) && line.includes("\x1b[2m[status]\x1b[0m")), "expected dimmed timestamp and routine kind metadata");
	assert.ok(rawLines.some((line) => line.includes("\x1b[1;38;5;167m[error]\x1b[0m") && line.includes("\x1b[38;5;167mboom\x1b[0m")), "expected error styling");
	assert.ok(rawLines.some((line) => line.includes("\x1b[1;38;5;179m[queue]\x1b[0m") && line.includes("\x1b[38;5;179mrecovery prompt queued\x1b[0m")), "expected recovery styling");
});

test("console keeps assistant and event rows width-safe", () => {
	const state = makeState(1);
	const chunks: AssistantChunk[] = [{ index: 0, ts: Date.now(), text: `## ${"long assistant content ".repeat(12)}` }];
	const events: WorkerConsoleEvent[] = [{ ts: Date.now(), kind: "tool_end", text: "metadata ".repeat(30) }];
	const { component } = makeComponent({ state, rows: 34, cols: 52, initialWorkerId: "w1", chunks: { w1: chunks }, consoles: { w1: events } });
	component.handleInput("3");
	component.handleInput("r");

	const lines = renderPlain(component, 52);
	assert.ok(lines.some((line) => line.includes("— raw —")), "expected raw diagnostics marker at narrow width");
	assert.ok(lines.some((line) => line.includes("assistant") || line.includes("tool_end") || line.includes("metadata")), "expected diagnostic content at narrow width");
	for (const line of lines) assert.ok(visibleWidth(line) <= 52, `line exceeds width: ${visibleWidth(line)} ${line}`);
});

function makeActivityContractInputs(now = 1_700_000_000_000): { chunks: AssistantChunk[]; events: WorkerConsoleEvent[] } {
	return {
		chunks: [
			{ index: 0, ts: now, text: "Mapping current console rendering before proposing UI changes." },
			{
				index: 1,
				ts: now + 4_000,
				text: [
					"<final_answer>",
					"headline: APPROVE — no blocking issues found.",
					"risks:",
					"- UI wrapping tests need updates.",
					"next_recommendation: Safe to continue after typecheck.",
					"confidence: definite",
					"</final_answer>",
				].join("\n"),
			},
		],
		events: [
			{ ts: now + 1_000, kind: "tool_start", text: "git diff --stat main...HEAD" },
			{ ts: now + 2_000, kind: "tool_end", text: "src/ui/overlay.ts              | 42 +++++++++++++++++\ntests/ui/overlay.test.ts       | 18 +++++++\n… +14 lines hidden" },
		],
	};
}

test("console Activity fallback coalesces adjacent assistant chunks while Raw keeps each chunk", () => {
	const state = makeState(1);
	const chunks: AssistantChunk[] = Array.from({ length: 8 }, (_, index) => ({
		index,
		ts: 1_700_000_000_000 + index,
		text: index === 7 ? "done" : `token-${index} `,
	}));
	const { component } = makeComponent({ state, rows: 80, cols: 100, initialWorkerId: "w1", chunks: { w1: chunks } });
	component.handleInput("3");

	let lines = renderPlain(component, 100);
	let body = lines.join("\n");
	assert.equal((body.match(/> (?:Thinking|Final answer)/g) ?? []).length, 1, body);
	assert.equal((body.match(/> Thinking/g)?.length ?? 0), 1, body);
	assert.match(body, /token-0 token-1 token-2/);
	assert.match(body, /done/);

	component.handleInput("r");
	lines = renderPlain(component, 100);
	body = lines.join("\n");
	assert.match(body, /\[raw\] assistant chunk #0/);
	assert.match(body, /\[raw\] assistant chunk #7/);
});

test("console Activity contract renders final-answer fields through the shared parser", () => {
	const state = makeState(1);
	const now = 1_700_000_000_000;
	const chunks: AssistantChunk[] = [{
		index: 0,
		ts: now,
		text: [
			"<final_answer>",
			"headline: shared overlay headline",
			"risks:",
			"- overlay drift risk",
			"next_recommendation: keep parser shared",
			"</final_answer>",
		].join("\n"),
	}];
	const { component } = makeComponent({ state, rows: 48, cols: 100, initialWorkerId: "w1", chunks: { w1: chunks } });
	component.handleInput("3");

	const body = renderPlain(component, 100).join("\n");
	assert.match(body, /Headline: shared overlay headline/);
	assert.match(body, /Risks: overlay drift risk/);
	assert.match(body, /Next: keep parser shared/);
});

test("console Activity fallback parses final-answer blocks split across assistant chunks", () => {
	const state = makeState(1);
	const now = 1_700_000_000_000;
	const chunks: AssistantChunk[] = [
		{ index: 0, ts: now, text: "Mapping result before final.\n<final_answer>\nhead" },
		{ index: 1, ts: now + 1_000, text: "line: split overlay headline\nrisks:\n- split tag risk\nnext_recommendation: keep fallback parser\n" },
		{ index: 2, ts: now + 2_000, text: "</final_answer>\nPostscript after final." },
	];
	const { component } = makeComponent({ state, rows: 60, cols: 100, initialWorkerId: "w1", chunks: { w1: chunks } });
	component.handleInput("3");
	renderPlain(component, 100);
	component.handleInput("k");

	const body = renderPlain(component, 100).join("\n");
	assert.match(body, /Thinking.*\[info\]/, "expected preamble/trailing activity to remain process thinking");
	assert.match(body, /Mapping result before final\./, "expected preamble process text");
	assert.match(body, /Postscript after final\./, "expected trailing process text");
	assert.match(body, /Final answer.*\[ok\]/, "expected split final-answer block as final summary");
	assert.match(body, /Headline: split overlay headline/);
	assert.match(body, /Risks: split tag risk/);
	assert.match(body, /Next: keep fallback parser/);
	assert.doesNotMatch(body, /Thinking[^\n]*headline: split overlay headline/, "final-answer body must not be rendered as process thinking");

	component.handleInput("r");
	const rawBody = renderPlain(component, 100).join("\n");
	assert.match(rawBody, /\[raw\] assistant chunk #0/);
	assert.match(rawBody, /<final_answer>/, "Raw diagnostics must retain original final-answer tag text");
	assert.match(rawBody, /<\/final_answer>/, "Raw diagnostics must retain original closing tag text");
});

test("console Activity fallback parses final-answer opening marker split across chunks", () => {
	const state = makeState(1);
	const now = 1_700_000_000_000;
	const chunks: AssistantChunk[] = [
		{ index: 0, ts: now, text: "Preamble before split marker.\n<fi" },
		{ index: 1, ts: now + 1_000, text: "nal_" },
		{ index: 2, ts: now + 2_000, text: "answer>\nheadline: split-open headline\nrisks:\n- open marker risk\n</final_answer>" },
	];
	const { component } = makeComponent({ state, rows: 70, cols: 100, initialWorkerId: "w1", chunks: { w1: chunks } });
	component.handleInput("3");

	const body = renderPlain(component, 100).join("\n");
	assert.match(body, /Final answer.*\[ok\]/);
	assert.match(body, /Headline: split-open headline/);
	assert.match(body, /Risks: open marker risk/);
	assert.doesNotMatch(body, /Thinking[^\n]*headline: split-open headline/);

	component.handleInput("r");
	const rawBody = renderPlain(component, 100).join("\n");
	assert.match(rawBody, /\[raw\] assistant chunk #0/);
	assert.match(rawBody, /<fi/);
	assert.match(rawBody, /nal_/);
	assert.match(rawBody, /answer>/);
});

test("console Activity fallback parses final-answer closing marker split across chunks", () => {
	const state = makeState(1);
	const now = 1_700_000_000_000;
	const chunks: AssistantChunk[] = [
		{ index: 0, ts: now, text: "<final_answer>\nheadline: split-close headline\nrisks:\n- close marker risk\n</fi" },
		{ index: 1, ts: now + 1_000, text: "nal_" },
		{ index: 2, ts: now + 2_000, text: "answer>\nTrailing after close." },
	];
	const { component } = makeComponent({ state, rows: 70, cols: 100, initialWorkerId: "w1", chunks: { w1: chunks } });
	component.handleInput("3");
	renderPlain(component, 100);
	component.handleInput("k");

	const body = renderPlain(component, 100).join("\n");
	assert.match(body, /Final answer.*\[ok\]/);
	assert.match(body, /Headline: split-close headline/);
	assert.match(body, /Risks: close marker risk/);
	assert.match(body, /Trailing after close\./);
	assert.doesNotMatch(body, /Thinking[^\n]*headline: split-close headline/);
});

test("console Activity fallback parses character-by-character final-answer streaming", () => {
	const state = makeState(1);
	const now = 1_700_000_000_000;
	const streamed = [
		"<final_answer>",
		"headline: char streamed headline",
		"risks:",
		"- char stream marker risk",
		"next_recommendation: keep char scanner",
		"</final_answer>",
	].join("\n");
	const chunks: AssistantChunk[] = Array.from(streamed).map((text, index) => ({ index, ts: now + index, text }));
	const { component } = makeComponent({ state, rows: 90, cols: 100, initialWorkerId: "w1", chunks: { w1: chunks } });
	component.handleInput("3");

	const body = renderPlain(component, 100).join("\n");
	assert.equal((body.match(/> (?:Thinking|Final answer)/g) ?? []).length, 1, body);
	assert.match(body, /Final answer.*\[ok\]/);
	assert.match(body, /Headline: char streamed headline/);
	assert.match(body, /Risks: char stream marker risk/);
	assert.match(body, /Next: keep char scanner/);
	assert.doesNotMatch(body, /Thinking[^\n]*headline: char streamed headline/);
});

test("console Activity fallback keeps unclosed final-answer tags visible as process text", () => {
	const state = makeState(1);
	const now = 1_700_000_000_000;
	const chunks: AssistantChunk[] = [
		{ index: 0, ts: now, text: "<final_answer>\nheadline: incomplete overlay headline" },
		{ index: 1, ts: now + 1_000, text: "\nrisks:\n- missing close tag" },
	];
	const { component } = makeComponent({ state, rows: 48, cols: 100, initialWorkerId: "w1", chunks: { w1: chunks } });
	component.handleInput("3");

	const body = renderPlain(component, 100).join("\n");
	assert.match(body, /Thinking.*\[info\]/, "unclosed blocks should remain visible as process text");
	assert.match(body, /<final_answer>/);
	assert.match(body, /headline: incomplete overlay headline/);
	assert.doesNotMatch(body, /Final answer.*\[ok\]/, "unclosed blocks must not be synthesized as final summaries");
});

test("inspect Recent activity with worker.finalAnswer avoids duplicate final-answer body", () => {
	const state = makeState(1);
	state.activeWorkers.w1!.finalAnswer = "headline: split overlay headline\nrisks:\n- duplicate body risk";
	const activities: WorkerActivityEvent[] = [{
		id: "final-1",
		ts: 1_700_000_000_000,
		updatedAt: 1_700_000_000_000,
		actionKind: "final_summary",
		status: "completed",
		label: "Final answer",
		summary: "headline: split overlay headline risks: duplicate body risk",
		sourceEvent: "worker_text_flush",
		finalSummaryFields: { headline: "split overlay headline", risks: ["duplicate body risk"] },
	}];
	const { component } = makeComponent({ state, rows: 48, cols: 100, initialWorkerId: "w1", activities: { w1: activities } });

	const lines = renderPlain(component, 100);
	const recentIndex = lines.findIndex((line) => line.includes("Recent activity"));
	const taskIndex = lines.findIndex((line) => /Task \[/.test(line));
	assert.ok(recentIndex >= 0 && taskIndex > recentIndex, `expected Recent activity before Task; got:\n${lines.join("\n")}`);
	const recentBlock = lines.slice(recentIndex, taskIndex).join("\n");
	assert.match(recentBlock, /• Final answer produced/);
	assert.doesNotMatch(recentBlock, /split overlay headline/);
	assert.doesNotMatch(recentBlock, /duplicate body risk/);
});

test("console Activity contract renders the golden command, output elision, process note, and final-answer fields", () => {
	const state = makeState(1);
	const { chunks, events } = makeActivityContractInputs();
	const { component } = makeComponent({ state, rows: 48, cols: 100, initialWorkerId: "w1", chunks: { w1: chunks }, consoles: { w1: events } });
	component.handleInput("3");

	assertRenderedSubsequence(renderPlain(component, 100), CONSOLE_ACTIVITY_GOLDEN_LINES, "Console Activity golden example");
});

test("console Raw fallback contract keeps timestamped diagnostic activity reachable", () => {
	const state = makeState(1);
	const { chunks, events } = makeActivityContractInputs();
	const { component } = makeComponent({ state, rows: 48, cols: 100, initialWorkerId: "w1", chunks: { w1: chunks }, consoles: { w1: events } });
	component.handleInput("3");
	component.handleInput("r");

	assertRenderedSubsequence(renderPlain(component, 100), CONSOLE_RAW_FALLBACK_GOLDEN_LINES, "Console Raw fallback golden example");
});

test("Console keeps tool names bold and lets operators expand earlier output", () => {
	const activities: WorkerActivityEvent[] = ["read", "bash"].map((toolName, index) => ({
		id: `tool-${index}`, ts: index, updatedAt: index + 10,
		actionKind: "tool", status: "completed", toolName, label: `Used ${toolName}`,
		summary: index === 0 ? "src/ui/overlay.ts" : "npm run typecheck",
		outputSnippet: index === 0 ? "Earlier file output" : "Latest check output",
		sourceEvent: "worker_tool_finished",
	}));
	const { component } = makeComponent({ state: makeState(1), activities: { w1: activities }, theme: makeFakeTheme() });
	component.handleInput("3");
	let rendered = component.render(100).join("\n");
	assert.match(rendered, /\x1b\[1m\x1b\[38;5;81mread/);
	assert.match(stripAnsi(rendered), /read\s+src\/ui\/overlay.ts/);
	assert.doesNotMatch(stripAnsi(rendered), /Earlier file output/);
	assert.match(stripAnsi(rendered), /Latest check output/);
	component.handleInput("k");
	let plain = renderPlain(component, 100).join("\n");
	assert.match(plain, /> read/);
	assert.match(plain, /Earlier file output/);
	assert.doesNotMatch(plain, /Latest check output/);
	component.handleInput("\r");
	assert.doesNotMatch(renderPlain(component, 100).join("\n"), /Earlier file output/);
	component.handleInput("\r");
	assert.match(renderPlain(component, 100).join("\n"), /Earlier file output/);
	component.dispose?.();
});

test("Console colors tool categories, dims summaries, and aligns status columns", () => {
	const activities: WorkerActivityEvent[] = ["read", "grep", "bash"].map((toolName, index) => ({
		id: String(index), ts: 1, updatedAt: 2, actionKind: toolName === "bash" ? "command" : "tool", status: "completed",
		toolName, label: `Used ${toolName}`, summary: `summary-${index}`, durationMs: 12, sourceEvent: "worker_tool_finished",
	}));
	const { component } = makeComponent({ state: makeState(1), activities: { w1: activities }, theme: makeFakeTheme() });
	component.handleInput("3");
	const rendered = component.render(100);
	const text = rendered.join("\n");
	assert.match(text, /38;5;81mread/);
	assert.match(text, /38;5;141mgrep/);
	assert.match(text, /38;5;214mbash/);
	assert.match(text, /38;5;245m  summary-0/);
	assert.match(text, /38;5;120mok/);
	const selectedRow = rendered.find((line) => stripAnsi(line).includes("> bash"))!;
	assert.ok(selectedRow.includes("\x1b[48;5;237m"));
	assert.ok(!rendered.find((line) => stripAnsi(line).includes("read  summary-0"))?.includes("\x1b[48;5;237m"));
	const rows = plainLines(rendered).filter((line) => /summary-\d/.test(line));
	assert.equal(rows.length, 3);
	assert.equal(new Set(rows.map((line) => line.indexOf("[ok]"))).size, 1);
	assert.equal(new Set(rows.map((line) => line.indexOf("12ms"))).size, 1);
	const readIndex = rendered.findIndex((line) => stripAnsi(line).includes("summary-0"));
	assert.equal(stripAnsi(rendered[readIndex + 1]!).replace(/│/g, "").trim(), "");
	component.dispose?.();
});

test("selected row background survives width truncation and nested style resets", () => {
	const palette = themedPalette(makeFakeTheme());
	const text = palette.selected("read\x1b[0m…\x1b[0m [ok]");
	assert.ok(text.includes("\x1b[0m\x1b[48;5;237m…"));
	assert.ok(text.includes("\x1b[0m\x1b[48;5;237m [ok]"));
	assert.ok(text.endsWith("\x1b[49m"));
});

test("Console running animation stops on settlement, tab change, and disposal", () => {
	const originalSetInterval = globalThis.setInterval;
	const originalClearInterval = globalThis.clearInterval;
	let callback: (() => void) | undefined;
	let unrefs = 0;
	let clears = 0;
	let renders = 0;
	const timer = { unref: () => { unrefs += 1; } } as unknown as ReturnType<typeof setInterval>;
	globalThis.setInterval = ((fn: () => void) => { callback = fn; return timer; }) as typeof setInterval;
	globalThis.clearInterval = (() => { clears += 1; callback = undefined; }) as typeof clearInterval;
	const state = makeState(1);
	const activities: WorkerActivityEvent[] = [{ id: "running", ts: 1, updatedAt: 1, actionKind: "tool", status: "started", toolName: "read", label: "Used read", sourceEvent: "worker_tool_started" }];
	const component = createTeamDashboardOverlayComponent({ terminal: { rows: 30, columns: 100 }, requestRender: () => { renders += 1; } }, makeFakeManager({ state, activities: { w1: activities } }), state, () => {});
	try {
		component.handleInput("3");
		assert.match(renderPlain(component, 100).join("\n"), /\[running\]\s+\|/);
		assert.equal(unrefs, 1);
		renders = 0;
		callback!();
		assert.equal(renders, 1);
		assert.match(renderPlain(component, 100).join("\n"), /\[running\]\s+\//);
		assert.equal(unrefs, 1, "render must not start a second timer");
		state.activeWorkers.w1!.status = "idle";
		component.render(100);
		assert.equal(clears, 1);
		state.activeWorkers.w1!.status = "running";
		component.render(100);
		component.handleInput("1");
		component.render(100);
		assert.equal(clears, 2);
		component.handleInput("3");
		component.render(100);
		component.dispose();
		component.dispose();
		assert.equal(clears, 3);
		assert.equal(callback, undefined);
	} finally {
		component.dispose();
		globalThis.setInterval = originalSetInterval;
		globalThis.clearInterval = originalClearInterval;
	}
});

test("Console keeps errors expanded even when another tool is selected", () => {
	const activities: WorkerActivityEvent[] = ["error", "completed"].map((status, index) => ({
		id: `tool-${index}`, ts: index, updatedAt: index + 10,
		actionKind: "command", status: status as "error" | "completed", toolName: "bash", label: "Ran npm test",
		command: "npm test", outputSnippet: index === 0 ? "Failed to run command" : "Finished",
		sourceEvent: "worker_tool_finished",
	}));
	const { component } = makeComponent({ state: makeState(1), activities: { w1: activities } });
	component.handleInput("3");
	assert.match(renderPlain(component, 100).join("\n"), /Failed to run command/);
	component.handleInput("k");
	component.render(100);
	component.handleInput("\r");
	assert.match(renderPlain(component, 100).join("\n"), /Failed to run command/);
	component.dispose?.();
});

test("Console follows new activity by default and preserves manual selection until resumed", () => {
	const activities: WorkerActivityEvent[] = Array.from({ length: 25 }, (_, index) => ({
		id: `tool-${index}`, ts: index, updatedAt: index + 10, actionKind: "tool", status: "completed",
		toolName: "read", label: "Used read", summary: `file-${index}.ts`, sourceEvent: "worker_tool_finished",
	}));
	const { component } = makeComponent({ state: makeState(1), rows: 24, activities: { w1: activities } });
	component.handleInput("3");
	let plain = renderPlain(component, 100).join("\n");
	assert.match(plain, /Activity · \[follow\]/);
	assert.match(plain, /> read\s+file-24.ts/);
	assert.doesNotMatch(plain, /file-0.ts/);
	component.handleInput("k");
	component.render(100);
	activities.push({ ...activities[24]!, id: "new-tool", summary: "newest-file.ts" });
	plain = renderPlain(component, 100).join("\n");
	assert.match(plain, /Activity · \[paused\]/);
	assert.match(plain, /> read\s+file-23.ts/);
	component.handleInput("f");
	plain = renderPlain(component, 100).join("\n");
	assert.match(plain, /Activity · \[follow\]/);
	assert.match(plain, /> read\s+newest-file.ts/);
	component.handleInput("g");
	plain = renderPlain(component, 100).join("\n");
	assert.match(plain, /> read\s+file-0.ts/);
	component.handleInput("G");
	assert.match(renderPlain(component, 100).join("\n"), /> read\s+newest-file.ts/);
	component.dispose?.();
});

test("footer reveals secondary actions on demand and Raw shows scroll hints", () => {
	const { component, state } = makeComponent({ state: makeState(1) });
	let plain = renderPlain(component, 100).join("\n");
	assert.doesNotMatch(plain, /Remove idle|Cancel task|Close agent/);
	component.handleInput("?");
	plain = renderPlain(component, 100).join("\n");
	for (const key of ["m Message", "s Steer", "x Cancel task"]) assert.ok(plain.includes(key), key);
	assert.doesNotMatch(plain, /c Close agent|p Remove idle/);
	state.activeWorkers.w1!.status = "idle";
	plain = renderPlain(component, 100).join("\n");
	assert.match(plain, /c Close agent/);
	assert.match(plain, /p Remove idle \+ stopped/);
	assert.doesNotMatch(plain, /x Cancel task/);
	component.handleInput("?");
	component.handleInput("3");
	component.handleInput("r");
	plain = renderPlain(component, 100).join("\n");
	assert.match(plain, /↑↓ Scroll/);
	assert.doesNotMatch(plain, /Enter Details/);
	assert.match(plain, /r Activity/);
	component.handleInput("1");
	assert.match(renderPlain(component, 100).join("\n"), /3 Raw console/);
	component.handleInput("3");
	assert.match(renderPlain(component, 100).join("\n"), /Raw ·/);
	component.dispose?.();
});

test("roster shows task titles while Inspect honors hidden cost", () => {
	const state = makeState(1);
	state.activeWorkers.w1!.usage.inputTokens = 9999;
	state.activeWorkers.w1!.usage.costUsd = 12.34;
	const { component } = makeComponent({ state, displayCost: false, rows: 48 });
	let plain = renderPlain(component, 100).join("\n");
	assert.match(plain, /> Task 1.*\n.*w1 reviewer/);
	assert.doesNotMatch(plain, /in=|out=|\$|\b[Cc]ost\b/);
	component.handleInput("2");
	plain = renderPlain(component, 100).join("\n");
	assert.match(plain, /(?:9[,.]?999|10k) input/);
	assert.doesNotMatch(plain, /\$12/);
	component.dispose?.();
});

test("console Activity uses bold tool names and semantic diff +/- styling", () => {
	const state = makeState(1);
	const now = 1_700_000_000_000;
	const activities: WorkerActivityEvent[] = [{
		id: "a1",
		ts: now,
		updatedAt: now + 300,
		actionKind: "command",
		status: "completed",
		label: "Ran git diff --stat && git diff",
		summary: "git diff --stat && git diff",
		command: "git diff --stat && git diff",
		toolName: "bash",
		outputSnippet: [
			"src/ui/overlay.ts | 3 ++-",
			"1 file changed, 2 insertions(+), 1 deletion(-)",
			"diff --git a/src/ui/overlay.ts b/src/ui/overlay.ts",
			"--- a/src/ui/overlay.ts",
			"+++ b/src/ui/overlay.ts",
			"@@ -1,2 +1,3 @@",
			"-old line",
			"+new line",
		].join("\n"),
		sourceEvent: "worker_tool_finished",
	}];
	const { component } = makeComponent({ state, rows: 48, cols: 100, initialWorkerId: "w1", activities: { w1: activities } });
	component.handleInput("3");

	const rendered = component.render(100).join("\n");
	const plain = stripAnsi(rendered);
	assert.match(plain, /bash\s+git diff --stat && git diff\s+\[ok\]/, "expected clear tool name and command summary");
	assert.doesNotMatch(plain, /╭─ tool/, "activities should not have their own boxes");
	assert.match(rendered, /\x1b\[[0-9;]*38;5;114m\+new line\x1b\[0m/, "expected addition line success styling");
	assert.match(rendered, /\x1b\[[0-9;]*38;5;167m-old line\x1b\[0m/, "expected deletion line danger styling");
	assert.match(rendered, /\x1b\[[0-9;]*38;5;75mdiff --git/, "expected diff headers to use accent styling");
	assert.ok(plain.includes("+++ b/src/ui/overlay.ts"), "expected +++ file header prefix preserved");
	assert.ok(plain.includes("--- a/src/ui/overlay.ts"), "expected --- file header prefix preserved");
});

test("console Activity blocks remain width-safe for long commands and output", () => {
	const state = makeState(1);
	const longCommand = `npm exec tsx -- --test ${"tests/ui/overlay.test.ts ".repeat(6)}`;
	const activities: WorkerActivityEvent[] = [{
		id: "a1",
		ts: 1_700_000_000_000,
		updatedAt: 1_700_000_000_000,
		actionKind: "command",
		status: "started",
		label: `Ran ${longCommand}`,
		summary: longCommand,
		command: longCommand,
		toolName: "bash",
		outputSnippet: "output ".repeat(40),
		sourceEvent: "worker_tool_started",
	}];
	const { component } = makeComponent({ state, rows: 42, cols: 40, initialWorkerId: "w1", activities: { w1: activities } });
	component.handleInput("3");

	const lines = renderPlain(component, 40);
	assert.ok(lines.some((line) => line.includes("bash") && line.includes("[running]")), "expected running command block");
	assert.ok(lines.some((line) => line.includes("$ npm exec tsx")), "expected command row");
	for (const line of lines) assert.ok(visibleWidth(line) <= 40, `line exceeds width: ${visibleWidth(line)} ${line}`);
});

test("inspect Recent activity contract renders compact recent commands, thinking, and final-answer signal", () => {
	const state = makeState(1);
	state.activeWorkers.w1!.finalAnswer = "headline: APPROVE — no blocking issues found.";
	const { component } = makeComponent({
		state,
		rows: 48,
		cols: 100,
		initialWorkerId: "w1",
		transcripts: { w1: "comparing overlay width behavior" },
		consoles: {
			w1: [
				{ ts: 1_700_000_000_000, kind: "tool_start", text: "grep \"buildConsoleLines\" src/ui/overlay.ts" },
				{ ts: 1_700_000_001_000, kind: "tool_start", text: "npm run typecheck" },
			],
		},
	});

	component.handleInput("\r");
	const lines = renderPlain(component, 100);
	assertRenderedSubsequence(lines, INSPECT_RECENT_ACTIVITY_GOLDEN_LINES, "Inspect Recent activity golden example");
	const statusIndex = lines.findIndex((line) => line.includes("Status"));
	const recentIndex = lines.findIndex((line) => line.includes("Recent activity"));
	const taskIndex = lines.findIndex((line) => /Task \[/.test(line));
	assert.ok(statusIndex >= 0 && recentIndex > statusIndex && taskIndex > recentIndex, `expected Recent activity near top between Status and Task; got:\n${lines.join("\n")}`);
});

test("inspect Recent activity stays compact at narrow width and does not duplicate dense transcripts", () => {
	const state = makeState(1);
	const denseTranscript = [
		"Assigned Task",
		"Goal: render every detail from a deliberately verbose prompt that should not be copied into Recent activity",
		"Context: alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu",
		"Expected output: lots of details that belong only in Latest assistant text",
	].join("\n");
	const { component } = makeComponent({
		state,
		rows: 54,
		cols: 52,
		initialWorkerId: "w1",
		transcripts: { w1: denseTranscript },
		consoles: {
			w1: [
				{ ts: 1_700_000_000_000, kind: "tool_start", text: "grep \"buildConsoleLines\" src/ui/overlay.ts" },
				{ ts: 1_700_000_001_000, kind: "tool_start", text: "npm exec tsx -- --test tests/ui/overlay.test.ts" },
			],
		},
	});

	const lines = renderPlain(component, 52);
	const recentIndex = lines.findIndex((line) => line.includes("Recent activity"));
	const taskIndex = lines.findIndex((line) => /Task \[/.test(line));
	assert.ok(recentIndex >= 0 && taskIndex > recentIndex, `expected Recent activity before Task; got:\n${lines.join("\n")}`);
	const recentBlock = lines.slice(recentIndex, taskIndex).join("\n");
	assert.ok(recentBlock.includes("• Ran grep"), recentBlock);
	assert.ok(!recentBlock.includes("Assigned Task"), "Recent activity must not duplicate dense transcript/task prompt text");
	assert.ok(!recentBlock.includes("Goal: render every detail"), "Recent activity must stay compact");
	for (const line of lines) assert.ok(visibleWidth(line) <= 52, `line exceeds width: ${visibleWidth(line)} ${line}`);
});

test("console Activity contract stays ANSI-width-safe and wraps nested output at narrow width", () => {
	const state = makeState(1);
	const { chunks, events } = makeActivityContractInputs();
	const { component } = makeComponent({ state, rows: 48, cols: NARROW_CONSOLE_ACTIVITY_WIDTH, initialWorkerId: "w1", chunks: { w1: chunks }, consoles: { w1: events } });
	component.handleInput("3");
	renderPlain(component, NARROW_CONSOLE_ACTIVITY_WIDTH);
	component.handleInput("k");

	const lines = renderPlain(component, NARROW_CONSOLE_ACTIVITY_WIDTH);
	assertRenderedSubsequence(lines, NARROW_CONSOLE_ACTIVITY_GOLDEN_LINES, "narrow Console Activity golden example");
	for (const line of lines) {
		assert.ok(visibleWidth(line) <= NARROW_CONSOLE_ACTIVITY_WIDTH, `line exceeds width: ${visibleWidth(line)} ${line}`);
	}
});

test("console auto-follow keeps the newest line visible", () => {
	const state = makeState(1);
	const chunks: AssistantChunk[] = Array.from({ length: 30 }, (_, i) => ({ index: i, ts: Date.now() + i, text: `line-${i}` }));
	const { component } = makeComponent({ state, rows: 22, cols: 100, initialWorkerId: "w1", chunks: { w1: chunks } });
	component.handleInput("3");
	const lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("line-29")), `expected last chunk in tail render; lines:\n${lines.join("\n")}`);
});

test("inline modal captures keystrokes and esc cancels", () => {
	const { component, calls } = makeComponent({ rows: 28, cols: 100, initialWorkerId: "w1" });
	component.handleInput("s");
	let lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("Steer w1:")), "expected steer modal label");

	for (const ch of "abort") component.handleInput(ch);
	lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("Steer w1: abort")));

	component.handleInput("\x1b");
	lines = renderPlain(component, 100);
	assert.ok(!lines.some((line) => line.includes("Steer w1:")));
	assert.equal(calls.messages.length, 0);
});

test("inline modal normalizes pasted multiline input to one rendered line", async () => {
	const { component, calls } = makeComponent({ rows: 28, cols: 100, initialWorkerId: "w1" });
	component.handleInput("s");
	component.handleInput("first line\nsecond line\r\nthird line");
	const lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("Steer w1: first line second line third line")));
	assert.ok(!lines.some((line) => line === "second line" || line === "third line"), "modal input must not create unframed rows");

	component.handleInput("\r");
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(calls.messages[0]!.message, "first line second line third line");
});

test("New task keeps the dashboard frame, shows access and returns to the previous selection", () => {
	const { component, tui, calls } = makeComponent({ initialWorkerId: "w2", theme: makeFakeTheme() });
	component.handleInput("n");
	component.handleInput("Do a code simplification pass.");
	for (const [columns, rows] of [[120, 35], [56, 20], [32, 12], [20, 5]]) {
		Object.assign(tui.terminal, { columns, rows });
		const frame = component.render(columns);
		assert.equal(frame.length, Math.floor(rows * 0.9));
		assert.ok(frame.every(line => visibleWidth(line) === columns));
		const plain = plainLines(frame);
		assert.match(plain[0]!, /^╭.*Team.*╮$/);
		assert.match(plain.at(-1)!, /^╰─+╯$/);
		if (columns >= 32) {
			assert.ok(frame.some(line => line.includes(CURSOR_MARKER)), "framing must preserve the Pi input cursor");
			assert.match(plain.join("\n"), /reviewer.*read-only/);
		}
		if (columns >= 56) {
			assert.match(plain.join("\n"), /Inspect.*New task[\s\S]*reviewer.*read-only/);
			assert.match(frame.join(""), /\x1b\[48;5;237m/);
			assert.match(plain.at(-2)!, /Enter.*[Pp]review.*Esc/);
		}
	}
	Object.assign(tui.terminal, { columns: 100, rows: 25 });
	for (const key of ["\t", "\t", "\t", " "]) component.handleInput(key);
	assert.match(renderPlain(component, 100).join("\n"), /> Agent.*fixer.*edit/);
	component.handleInput("\r");
	assert.match(renderPlain(component, 100).join("\n"), /What can the agent edit/);
	component.handleInput("src/ui");
	component.handleInput("\r");
	const preview = renderPlain(component, 100);
	assert.match(preview[0]!, /\/team/);
	assert.match(preview.join("\n"), /Preview[\s\S]*Folder: "src\/ui"[\s\S]*Approve edits/);
	component.handleInput("\x1b");
	assert.match(renderPlain(component, 100).join("\n"), /Do a code simplification pass/);
	component.handleInput("\x1b");
	assert.match(renderPlain(component, 100).join("\n"), /\[2 Inspect\][\s\S]*w2 fixer/);
	assert.equal(calls.delegates.length, 0);
	component.dispose();
});

test("new task modal calls delegateTask fresh (never reuses the selected worker)", async () => {
	const state = makeState(1);
	state.activeWorkers.w1!.profileName = "fixer";
	state.activeWorkers.w1!.status = "idle";
	const { component, calls } = makeComponent({ state, rows: 28, cols: 100, initialWorkerId: "w1" });

	component.handleInput("n");
	const initial = renderPlain(component, 100).join("\n");
	assert.match(initial, /What should the agent do\?[\s\S]*Quick[\s\S]*Git isolation\s+Off[\s\S]*Advanced\s+Show/);
	assert.doesNotMatch(initial, /Criterion|Check|Directory|Context|Role|Reviewer|Path/);
	for (const ch of "ship the doc") component.handleInput(ch);
	component.handleInput("\r");
	assert.match(renderPlain(component, 100).join("\n"), /Quick[\s\S]*reviewer · read-only[\s\S]*Edits: none/);
	assert.equal(calls.delegates.length, 0);
	component.handleInput("y");
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(calls.delegates.length, 1);
	assert.equal(calls.delegates[0]!.profileName, "reviewer");
	assert.equal(calls.delegates[0]!.goal, "ship the doc");
	assert.equal(calls.delegates[0]!.reuseWorkerId, undefined, "expected fresh delegate, not silent reuse");
});

test("Agent cycles through every configured role and back to Auto even when the suggestion is in the middle", () => {
	const { component, manager } = makeComponent({ state: makeState(0) });
	const roles = ["reviewer", "fixer", "explorer"].map(name => DEFAULT_TEAM_CONFIG.profiles.find(role => role.name === name)!);
	Object.assign(manager, { config: { profiles: roles } });
	for (const key of ["n", "Edit README.md", "\t", "\t", "\t"]) component.handleInput(key);
	const agent = () => renderPlain(component, 100).find(line => line.includes("> Agent"))!;
	assert.match(agent(), /fixer.*auto/);
	const seen = new Set<string>();
	for (const key of [" ", "\x1b[C", " "]) {
		component.handleInput(key);
		const line = agent();
		assert.doesNotMatch(line, /auto/);
		seen.add(line.match(/> Agent\s+(\w+)/)![1]!);
	}
	assert.deepEqual(seen, new Set(roles.map(role => role.name)));
	component.handleInput(" ");
	assert.match(agent(), /fixer.*auto/);
	component.handleInput("\x1b[D");
	assert.doesNotMatch(agent(), /auto/);
	component.dispose();
});

test("launch from Inspect selects the new task in Workers with fresh details", async () => {
	const { component, state, manager } = makeComponent({ state: makeState(1), initialWorkerId: "w1" });
	manager.delegateTask = async () => {
		const worker = makeState(2).activeWorkers.w2!;
		state.activeWorkers.w2 = worker;
		return { worker };
	};
	for (const key of ["\r", "n", "Read", "\r"]) component.handleInput(key);
	renderPlain(component, 100);
	component.handleInput("y");
	await new Promise(resolve => setImmediate(resolve));
	assert.match(renderPlain(component, 100).join("\n"), /\[1 Workers\][\s\S]*> Task 2/);
	component.handleInput("\r");
	const details = renderPlain(component, 100).join("\n");
	assert.match(details, /\[2 Inspect\][\s\S]*w2 fixer/);
	assert.doesNotMatch(details, /Goal 2/);
	component.dispose();
});

test("pending launches allow dashboard dismissal without resubmission or late renders", async () => {
	for (const key of ["q", "\x1b"]) {
		const state = makeState(0);
		const manager = makeFakeManager({ state });
		let launches = 0, closed = 0, renders = 0;
		let settle!: () => void;
		const pending = new Promise<void>(resolve => { settle = resolve; });
		const delegate = manager.delegateTask.bind(manager);
		manager.delegateTask = async request => {
			launches++;
			await pending;
			if (key === "q") throw new Error("late rejection");
			return delegate(request);
		};
		const tui = { terminal: { rows: 24, columns: 32 }, requestRender() { renders++; } };
		const component = createTeamDashboardOverlayComponent(tui, manager, state, () => { closed++; });
		for (const ch of "nRead\r") component.handleInput(ch);
		assert.match(renderPlain(component, 32).join("\n"), /\[y\] Launch/);
		component.handleInput("y");
		component.handleInput("y");
		component.handleInput("\x1b[200~");
		component.handleInput(key);
		component.handleInput("\x1b[201~");
		assert.equal(closed, 0);
		component.handleInput(key);
		assert.equal(closed, 1);
		const before = renders;
		for (const ch of "ynRead\ryq") component.handleInput(ch);
		settle();
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(launches, 1);
		assert.equal(closed, 1);
		assert.equal(renders, before);
	}
});

test("long composer goals produce plain width-limited task titles", async () => {
	const { component, manager } = makeComponent({ state: makeState(0) });
	const goal = "界".repeat(40);
	let title = "", submittedGoal = "";
	const delegate = manager.delegateTask.bind(manager);
	manager.delegateTask = async request => {
		title = request.title;
		submittedGoal = request.goal;
		return delegate(request);
	};
	for (const ch of `n${goal}\r`) component.handleInput(ch);
	renderPlain(component, 100);
	component.handleInput("y");
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(submittedGoal, goal);
	assert.match(title, /^界+/);
	assert.doesNotMatch(title, /\x1b/);
	assert.ok(visibleWidth(title) <= 60);
});

test("local plan preview and confirmed recovery preserve accepted and cancelled steps", async t => {
	const transports: MockWorkerTransport[] = [];
	const team = new TeamManager({ workerManager: new WorkerManager(() => {
		const transport = new MockWorkerTransport({ autoCompletePrompt: false });
		transports.push(transport);
		return new MockWorkerHandle(transport);
	}) });
	t.after(() => team.dispose());
	const component = createTeamDashboardOverlayComponent({ terminal: { rows: 30, columns: 120 } }, team, team.snapshot(), () => {});
	t.after(() => component.dispose());
	const send = (keys: string) => { for (const key of keys) component.handleInput(key); };
	const tick = () => new Promise(resolve => setImmediate(resolve));
	const show = () => renderPlain(component, 110).join("\n");
	const step = (id: string, ...needs: string[]) => ({ id, needs, brief: { title: id, goal: "private plan goal", profileName: "reviewer", expectedOutput: "private plan output" } });
	const plan = { parallelism: 1, steps: [step("base"), step("child", "base"), step("cancelMe", "child"), step("end", "child")] };
	const paste = () => component.handleInput(`\x1b[200~${JSON.stringify(plan)}\x1b[201~`);
	send("l"); paste(); send("\r");
	assert.match(show(), /Preview · parallelism 1[\s\S]*base · reviewer · ready[\s\S]*needs base/);
	assert.ok(component.render(29).every(line => visibleWidth(line) <= 29));
	assert.equal(transports.length, 0);
	assert.doesNotMatch(JSON.stringify(team.snapshot()), /cancelMe/);
	send("\x1b"); send("l"); paste(); send("\r"); show(); send("y"); await tick();
	const finish = async (index: number, ready = true) => {
		transports[index]!.completePrompt(`<final_answer>headline: Findings${ready ? "\ndeliverable: ready" : ""}</final_answer>`);
		transports[index]!.writeEvent({ type: "agent_settled" });
		await tick();
	};
	await finish(0); await finish(1, false);
	send("l");
	assert.match(show(), /0\/1 slots[\s\S]*base · w1 · accepted[\s\S]*child · w2 · missing or invalid deliverable/);
	component.handleInput("\x1b[B"); component.handleInput("\x1b[B"); send("x");
	assert.match(show(), /cancel cancelMe/); send("y"); await tick();
	assert.match(show(), /cancelMe · - · cancelled/);
	component.handleInput("\x1b[A"); send("r"); assert.match(show(), /retry child/);
	send("yy"); await tick(); await finish(2);
	assert.deepEqual(team.listWorkers().map(w => w.currentTask?.title), ["base", "child", "child", "end"]);
	assert.doesNotMatch(JSON.stringify(team.snapshot()), /cancelMe|parallelism/);
	const journal = new CompactPersistenceJournal().prepare(team.snapshot(), team.config);
	assert.doesNotMatch(JSON.stringify(journal), /cancelMe|parallelism|private plan|"needs"/);
});

test("plan retry confirmation rechecks live owners and prerequisite run identity", async t => {
	const transports: MockWorkerTransport[] = [];
	const team = new TeamManager({ workerManager: new WorkerManager(() => {
		const transport = new MockWorkerTransport({ autoCompletePrompt: false });
		transports.push(transport);
		return new MockWorkerHandle(transport);
	}) });
	t.after(() => team.dispose());
	const cwd = process.cwd();
	const read = { title: "Read", goal: "Scan", profileName: "reviewer", expectedOutput: "Summary" };
	const write = { ...read, profileName: "fixer", pathScope: { roots: ["src"], allowWrite: true, allowReadOutsideRoots: false } };
	team.startPlan({ parallelism: 1, steps: [{ id: "base", needs: [], brief: read }, { id: "edit", needs: ["base"], brief: write }] }, { cwd });
	const tick = () => new Promise(resolve => setImmediate(resolve));
	await tick();
	for (const answer of ["headline: summary\ndeliverable: ready", "headline: incomplete"]) {
		const transport = transports.at(-1)!;
		transport.completePrompt(`<final_answer>${answer}</final_answer>`);
		transport.writeEvent({ type: "agent_settled" });
		await tick();
	}
	const component = createTeamDashboardOverlayComponent({ terminal: { rows: 25, columns: 100 } }, team, team.snapshot(), () => {});
	t.after(() => component.dispose());
	component.handleInput("l"); component.handleInput("\x1b[B");
	for (const change of ["write", "stale"]) {
		component.handleInput("r");
		assert.match(renderPlain(component, 100).join("\n"), /retry edit/);
		if (change === "write") await team.delegateTask({ ...write, cwd });
		else await team.messageWorker("w1", "Start a fresh run");
		component.handleInput("y"); await tick();
		assert.match(renderPlain(component, 100).join("\n"), /Retry blocked/);
		assert.equal(transports.length, 3);
		if (change === "write") await team.cancelWorker("w3");
	}
});

test("template edits cannot inject authority, bypass trust or dispatch in solo mode", async t => {
	const brief = { title: "Read", goal: "Inspect {{part}}", expectedOutput: "Notes", profileName: "explorer" };
	const config = structuredClone(DEFAULT_TEAM_CONFIG);
	config.templates = [{ name: "scan", inputs: { part: "parser" }, workspace: "session",
		plan: { parallelism: 1, steps: [{ id: "read", needs: [], brief }] } }];
	const team = new TeamManager({ config, workerManager: new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport({ autoCompletePrompt: false }))) });
	t.after(() => team.dispose());
	let trusted = true;
	const component = createTeamDashboardOverlayComponent({ terminal: { rows: 35, columns: 120 } }, team, team.snapshot(), () => {},
		{ launchDefaults: () => ({ projectTrusted: trusted }) });
	t.after(() => component.dispose());
	const show = () => renderPlain(component, 110).join("\n");
	const send = (keys: string) => { for (const key of keys) component.handleInput(key); };
	const paste = (input: unknown) => component.handleInput(`\x1b[200~${JSON.stringify(input)}\x1b[201~`);
	send("l\x14\r"); assert.match(show(), /Inspect parser/);
	send("b"); assert.match(show(), /edit goals/);
	for (const goals of [{ read: "{{bad}}" }, { read: "x", profileName: "fixer" }, { read: "$(id)" }]) {
		paste(goals); send("\r"); assert.match(show(), /Error:/);
	}
	paste({ read: "Trace the lexer" }); send("\ry"); assert.match(show(), /Trace the lexer/);
	trusted = false; send("y"); assert.match(show(), /trusted team/);
	trusted = true; team.setRoutingMode("solo"); send("y"); assert.match(show(), /routing unavailable/);
	assert.equal(team.planView(), undefined);
	team.setRoutingMode("team"); send("y"); await new Promise(resolve => setImmediate(resolve));
	assert.equal(team.listWorkers()[0]?.currentTask?.goal, "Trace the lexer");
	assert.equal(brief.goal, "Inspect {{part}}");
});

test("plan confirmation detects a new write owner and solo before dispatch", async t => {
	const team = new TeamManager({ workerManager: new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport({ autoCompletePrompt: false }))) });
	t.after(() => team.dispose());
	const component = createTeamDashboardOverlayComponent({ terminal: { rows: 30, columns: 120 } }, team, team.snapshot(), () => {});
	t.after(() => component.dispose());
	const brief = { title: "Edit", goal: "Fix", profileName: "fixer", expectedOutput: "Changes", pathScope: { roots: ["src"], allowWrite: true, allowReadOutsideRoots: false } };
	component.handleInput("l");
	component.handleInput(`\x1b[200~${JSON.stringify({ parallelism: 1, steps: [{ id: "write", needs: [], brief }] })}\x1b[201~`);
	component.handleInput("\r"); component.render(100);
	await team.delegateTask({ ...brief, cwd: process.cwd() });
	component.handleInput("y");
	assert.match(renderPlain(component, 100).join("\n"), /write owner w1\/t1[\s\S]*Ownership changed/);
	team.setRoutingMode("solo"); component.handleInput("y");
	assert.match(renderPlain(component, 100).join("\n"), /routing unavailable/);
	assert.equal(team.planView(), undefined);
});

test("compose fixer work with live owners, retain rejected input and require explicit override", async t => {
	const transports: MockWorkerTransport[] = [];
	const runtime = new WorkerManager(() => {
		const transport = new MockWorkerTransport({ autoCompletePrompt: false });
		transports.push(transport);
		return new MockWorkerHandle(transport);
	});
	const team = new TeamManager({ workerManager: runtime });
	t.after(() => team.dispose());
	await team.delegateTask({ title: "First", goal: "Edit", cwd: process.cwd(), profileName: "fixer",
		pathScope: { roots: ["src"], allowWrite: true, allowReadOutsideRoots: false } });
	const tui = { terminal: { rows: 24, columns: 140 }, requestRender() {} };
	const component = createTeamDashboardOverlayComponent(tui, team, team.snapshot(), () => {}, {
		launchDefaults: () => ({ projectTrusted: false, projectTrustRoot: process.cwd(), orchestratorModel: "demo/model" }),
	});
	t.after(() => component.dispose());
	const send = (keys: string) => { for (const key of keys) component.handleInput(key); };
	const tick = () => new Promise(resolve => setImmediate(resolve));
	send("nFix 界\r");
	const missing = renderPlain(component, 100).join("\n");
	assert.match(missing, /> Path[\s\S]*What can the agent edit/);
	assert.doesNotMatch(missing, /Criterion/);
	send("src/ui\x0etests/ui\t \tWorks\tnpm test\tKeep API\r");
	for (const width of [32, 140]) {
		const frame = component.render(width);
		assert.ok(frame.every(line => visibleWidth(line) <= width));
		assert.ok(frame.length <= 21);
		if (width === 140) assert.match(plainLines(frame).join("\n"), /Owner w1\/t1/);
	}
	send("yy");
	await tick();
	assert.match(renderPlain(component, 100).join("\n"), /Overlap: w1\/t1[\s\S]*n\]arrow.*d\]efer.*o\]verride/);
	send("n");
	assert.match(renderPlain(component, 100).join("\n"), /Fix 界[\s\S]*> Path[\s\S]*npm test/);
	send("\r");
	renderPlain(component, 100);
	send("y");
	await tick();
	send("d");
	assert.match(renderPlain(component, 100).join("\n"), /Deferred/);
	send("y");
	await tick();
	renderPlain(component, 100);
	send("o");
	assert.equal(transports.length, 1);
	assert.match(renderPlain(component, 100).join("\n"), /Override overlap/);
	send("yy");
	await tick();
	assert.equal(transports.length, 2);
	const worker = team.listWorkers().find(w => w.workerId !== "w1")!;
	assert.equal(worker.profileName, "fixer");
	assert.equal(worker.currentTask?.pathScope?.allowWrite, true);
	assert.equal(worker.currentTask?.pathScope?.roots.length, 2);
	assert.deepEqual(worker.currentTask?.requiredChecks, ["npm test"]);
	assert.deepEqual(worker.currentTask?.acceptanceCriteria, ["Works"]);
	assert.deepEqual(worker.currentTask?.contextHints, ["Keep API"]);
	assert.equal(runtime.getLaunchSnapshot(worker.workerId)?.projectTrust, "no-approve");
	assert.equal(runtime.getLaunchSnapshot(worker.workerId)?.model, "demo/model");
});

test("Inspect shows a width-safe review snapshot without expanding transcripts and refreshes on r", () => {
	const { component, manager } = makeComponent({ state: makeState(1), initialWorkerId: "w1", rows: 60, cols: 76 });
	let calls = 0;
	Object.assign(manager, { reviewReceipt: () => ({
		state: ++calls === 1 ? "accepted" : "stale", ids: ["w1", "w2"], repairs: 0, reviewer: "audit", next: "Inspect edits",
		files: ["src/a"], observed: ["tests: pass"], reported: ["reported\x1b[2J"], blockers: [], verdict: "approve", revision: "a".repeat(64),
	}) });
	const lines = component.render(76);
	assert.ok(lines.every(line => visibleWidth(line) <= 76));
	assert.doesNotMatch(lines.join(""), /\x1b\[2J/);
	assert.match(renderPlain(component, 76).join("\n"), /Verification: accepted[\s\S]*Observed checks:[\s\S]*Reported checks:[\s\S]*Cost coverage: hidden/);
	assert.equal(calls, 1);
	component.handleInput("r");
	assert.match(renderPlain(component, 76).join("\n"), /Verification: stale/);
	component.dispose();
});

test("composer requires explicit choice of a configured review role", async () => {
	const { component, manager, calls } = makeComponent({ state: makeState(0) });
	Object.assign(manager, { config: { profiles: [
		{ name: "builder", writePolicy: "scoped-write", tools: ["edit"] },
		{ name: "audit", writePolicy: "read-only", tools: ["read"] },
	] } });
	for (const key of "nEdit src/\x16\r") component.handleInput(key);
	assert.match(renderPlain(component, 100).join("\n"), /Verified[\s\S]*review: audit[\s\S]*including deletions[\s\S]*one scoped repair/);
	component.handleInput("y");
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(calls.delegates[0]!.reviewerProfile, "audit");
});

test("composer cycles configured roles, rejects hostile paste and respects solo, cancel and disposal", async () => {
	const { component, manager, calls } = makeComponent({ state: makeState(0), rows: 12, cols: 32 });
	component.handleInput("n");
	component.handleInput("\x12");
	assert.match(renderPlain(component, 32).join("\n"), /fixer/);
	component.handleInput("\x1b[200~\x1b]52;bad\x07");
	component.handleInput("\r");
	component.handleInput("\x1b[201~");
	assert.doesNotMatch(component.render(32).join(""), /52;bad/);
	component.handleInput("\x1b");
	for (const key of "nRead\r") component.handleInput(key);
	assert.match(renderPlain(component, 32).join("\n"), /\[y\] Launch/);
	Object.assign(manager, { routingMode: "solo" });
	component.handleInput("y");
	await new Promise(resolve => setImmediate(resolve));
	assert.match(renderPlain(component, 32).join("\n"), /Read[\s\S]*Team routing off/);
	Object.assign(manager, { routingMode: "team" });
	component.dispose();
	component.handleInput("y");
	assert.equal(calls.delegates.length, 0);
});

test("dispose unsubscribes the assistant-chunk listener (and is idempotent)", () => {
	const state = makeState(1);
	let subscribed = 0;
	let unsubscribed = 0;
	const tui = { terminal: { rows: 28, columns: 100 }, requestRender: () => {} };
	const manager = makeFakeManager({ state });
	(manager as unknown as { onAssistantChunk: () => () => void }).onAssistantChunk = () => {
		subscribed += 1;
		return () => {
			unsubscribed += 1;
		};
	};
	const component = createTeamDashboardOverlayComponent(tui, manager as unknown as Parameters<typeof createTeamDashboardOverlayComponent>[1], state, () => {});
	renderPlain(component, 100);
	assert.equal(subscribed, 1);
	assert.equal(unsubscribed, 0);
	component.dispose();
	assert.equal(unsubscribed, 1);
	component.dispose();
	assert.equal(unsubscribed, 1, "expected dispose to be idempotent");
	component.handleInput("q");
	assert.equal(unsubscribed, 1, "q after explicit dispose must not double-unsubscribe");
});

test("console tab streams ring-buffer chunks with auto-follow toggle", () => {
	const state = makeState(1);
	const chunks: AssistantChunk[] = Array.from({ length: 8 }, (_, i) => ({ index: i, ts: Date.now() + i * 10, text: `chunk ${i}` }));
	const { component } = makeComponent({ state, rows: 40, cols: 100, initialWorkerId: "w1", chunks: { w1: chunks } });

	component.handleInput("3");
	let lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("chunks=") || line.includes("chunk 7")));
	assert.ok(lines.some((line) => line.includes("[follow]")));
	assert.ok(lines.some((line) => line.includes("chunk 7")));

	component.handleInput("\x1b[5~");
	lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("paused")));

	component.handleInput("G");
	lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("[follow]")));

	component.handleInput("f");
	lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("paused")), "f should toggle console follow off");

	component.handleInput("f");
	lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("[follow]")), "f should toggle console follow on");
});

test("inspect tab supports follow mode and mac-friendly scroll aliases", () => {
	const state = makeState(1);
	const transcript = Array.from({ length: 30 }, (_, i) => `assistant line ${i}`).join("\n");
	const { component } = makeComponent({ state, rows: 30, cols: 100, initialWorkerId: "w1", transcripts: { w1: transcript } });

	component.handleInput("\r");
	let lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("paused")), "Inspect should start in manual scroll mode");
	assert.ok(!lines.some((line) => line.includes("assistant line 29")), "tail should not be visible before jumping bottom");

	component.handleInput("G");
	lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("[follow]")), "G should jump bottom and follow");
	assert.ok(lines.some((line) => line.includes("assistant line 29")), "bottom should show latest assistant text");

	component.handleInput("b");
	lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("paused")), "b should page up and pause follow");

	component.handleInput("f");
	lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("[follow]")), "f should toggle Inspect follow back on");
});

test("Inspect and Console chrome stays compact at laptop panel width", () => {
	const state = makeState(1);
	const transcript = Array.from({ length: 40 }, (_, i) => `assistant line ${i}`).join("\n");
	const chunks: AssistantChunk[] = Array.from({ length: 40 }, (_, i) => ({ index: i, ts: Date.now() + i, text: `chunk ${i}` }));
	const { component } = makeComponent({ state, rows: 30, cols: 80, initialWorkerId: "w1", transcripts: { w1: transcript }, chunks: { w1: chunks } });

	for (const [tabKey, label] of [["2", "Inspect"], ["3", "Console"]] as const) {
		component.handleInput(tabKey);
		let lines = renderPlain(component, 80);
		const helpLine = lines.find(line => line.includes("Enter Details") && line.includes("↑↓"));
		assert.ok(helpLine, `expected compact ${label} help row`);
		assert.ok(!helpLine.includes("…"), helpLine);
		assert.doesNotMatch(helpLine, /Space\/b|g\/G/);
		component.handleInput("?");
		assert.match(renderPlain(component, 80).join("\n"), /Space\/b Page[\s\S]*g\/G First\/last/);
		component.handleInput("?");

		if (tabKey === "2") {
			component.handleInput("G");
			lines = renderPlain(component, 80);
		}
		const followLine = lines.find((line) => line.includes("[follow]") && line.includes("scroll"));
		assert.ok(followLine, `expected compact ${label} follow header`);
		assert.match(followLine, /\[follow\]\s+scroll \d+-\d+ \/ \d+/, followLine);
		assert.ok(!followLine.includes("…"), followLine);
		assert.ok(visibleWidth(followLine) <= 80, followLine);

		component.handleInput("b");
		lines = renderPlain(component, 80);
		const pausedLine = lines.find((line) => line.includes("[paused]") && line.includes("scroll"));
		assert.ok(pausedLine, `expected compact ${label} paused header`);
		assert.match(pausedLine, /\[paused\]\s+scroll \d+-\d+ \/ \d+/, pausedLine);
		assert.ok(!pausedLine.includes("…"), pausedLine);
		assert.ok(visibleWidth(pausedLine) <= 80, pausedLine);
	}
});

test("console isolates assistant text per worker", () => {
	const state = makeState(2);
	const { component } = makeComponent({
		state,
		rows: 30,
		cols: 100,
		initialWorkerId: "w1",
		chunks: {
			w1: [{ index: 0, ts: Date.now(), text: "alpha" }],
			w2: [{ index: 0, ts: Date.now(), text: "beta" }],
		},
	});
	component.handleInput("3");
	let lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("alpha")));
	assert.ok(!lines.some((line) => line.includes("beta")));

	component.handleInput("1");
	component.handleInput("j");
	component.handleInput("3");
	lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("beta")));
	assert.ok(!lines.some((line) => line.includes("alpha")));
});

test("solo routing mode shows badge in tab bar", () => {
	const { component } = makeComponent({ rows: 28, cols: 100, initialWorkerId: "w1", routingMode: "solo" });
	const lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("solo")));
});

test("Cost labels selected task and partial workflow amounts without changing totals", () => {
	const { component, manager } = makeComponent({ state: makeState(2), rows: 28, cols: 100, initialWorkerId: "w1" });
	Object.assign(manager, { costAttribution: () => ({ task: 0.125, workflow: 0.25, partial: true }) });
	component.handleInput("4");
	assert.match(renderPlain(component, 100).join("\n"), /w1 task: \$0\.1250.*workflow: \$0\.2500.*shared\/unavailable excluded/);
	Object.assign(manager, { costAttribution: () => ({ task: "shared" }) });
	assert.match(renderPlain(component, 100).join("\n"), /w1 task: shared/);
});

test("cost tab shows aggregate Σ and per-worker rows with compact tokens", () => {
	const state = makeState(2);
	state.activeWorkers.w1!.usage = { ...state.activeWorkers.w1!.usage, turns: 3, inputTokens: 123_456, outputTokens: 50_000, costUsd: 0.25 };
	state.activeWorkers.w2!.usage = { ...state.activeWorkers.w2!.usage, turns: 1, inputTokens: 20_000, outputTokens: 1_250_000, costUsd: 0.05 };
	const { component } = makeComponent({ state, rows: 28, cols: 100 });
	component.handleInput("4");
	const lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("Σ")));
	assert.ok(lines.some((line) => line.includes("143.5k input") && line.includes("1.3m output")), "expected compact aggregate token counts");
	assert.ok(lines.some((line) => line.includes("$0.3000")), "cost precision should remain monetary");
	assert.ok(lines.some((line) => line.includes("w1") && line.includes("reviewer") && /123\.5k\s+50k/.test(line)));
	assert.ok(!lines.some((line) => line.includes("Cache")), `zero-cache workers should stay uncluttered; got:\n${lines.join("\n")}`);
});

test("cost tab shows cache metrics for aggregate, retained, and per-worker usage", () => {
	const state = makeState(2);
	state.activeWorkers.w1!.usage = { ...state.activeWorkers.w1!.usage, turns: 3, inputTokens: 100_000, outputTokens: 50_000, cacheReadTokens: 12_000, cacheWriteTokens: 500, costUsd: 0.25 };
	state.activeWorkers.w2!.usage = { ...state.activeWorkers.w2!.usage, turns: 1, inputTokens: 20_000, outputTokens: 1_250_000, cacheReadTokens: 3_000, cacheWriteTokens: 0, costUsd: 0.05 };
	state.prunedWorkerUsageTotals = {
		workers: 1,
		turns: 2,
		inputTokens: 10_000,
		outputTokens: 5_000,
		cacheReadTokens: 1_000,
		cacheWriteTokens: 100,
		costUsd: 0.01,
		contextTokens: 0,
	};
	const { component } = makeComponent({ state, rows: 30, cols: 120 });
	component.handleInput("4");
	const lines = renderPlain(component, 120);
	assert.ok(lines.some((line) => line.includes("16k read") && line.includes("600 written")), `expected aggregate cache totals; got:\n${lines.join("\n")}`);
	assert.ok(lines.some((line) => line.includes("Pruned (1)") && /1k\s+100/.test(line)), "expected retained cache totals");
	assert.ok(lines.some((line) => line.includes("w1") && /12k\s+500/.test(line)), "expected per-worker cache totals");
});

test("cost tab includes retained pruned usage in aggregate and note", () => {
	const state = makeState(1);
	state.activeWorkers.w1!.usage = { ...state.activeWorkers.w1!.usage, turns: 3, inputTokens: 100_000, outputTokens: 50_000, costUsd: 0.25 };
	state.prunedWorkerUsageTotals = {
		workers: 2,
		turns: 4,
		inputTokens: 20_000,
		outputTokens: 1_250_000,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		costUsd: 0.05,
		contextTokens: 0,
	};
	const { component } = makeComponent({ state, rows: 28, cols: 100 });
	component.handleInput("4");
	const lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("120k input") && line.includes("1.3m output")), "expected active plus retained aggregate totals");
	assert.ok(lines.some((line) => line.includes("Pruned (2)") && line.includes("20k")), "expected retained/pruned note");
	assert.ok(lines.some((line) => line.includes("w1") && line.includes("100k")), "expected active per-worker row to remain visible");
});

test("cost tab shows retained-only aggregate after all workers are pruned", () => {
	const state = makeState(0);
	state.prunedWorkerUsageTotals = {
		bestEffort: true,
		workers: 2,
		turns: 4,
		inputTokens: 20_000,
		outputTokens: 1_250_000,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		costUsd: 0.05,
		contextTokens: 0,
	};
	const { component } = makeComponent({ state, rows: 28, cols: 100 });
	component.handleInput("4");
	const lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("20k input") && line.includes("1.3m output")), "expected retained-only aggregate totals");
	assert.ok(lines.some(line => line.includes("best effort")));
	assert.ok(lines.some((line) => line.includes("Pruned (2)")), "expected retained/pruned note");
	assert.ok(!lines.some((line) => /\bw\d+\b/.test(line)), "expected no per-worker rows");
});

test("inspect tab usage line uses compact tokens, cache metrics, and context budget", () => {
	const state = makeState(1);
	state.activeWorkers.w1!.usage = {
		...state.activeWorkers.w1!.usage,
		turns: 7,
		inputTokens: 1_250_000,
		outputTokens: 12_345,
		cacheReadTokens: 12_345,
		cacheWriteTokens: 600,
		costUsd: 1.2345,
		contextTokens: 128_000,
		contextWindow: 200_000,
		contextPercent: 64,
		contextRemainingTokens: 72_000,
	};
	const { component } = makeComponent({ state, rows: 30, cols: 100, initialWorkerId: "w1" });
	const lines = renderPlain(component, 100);
	const body = lines.join("\n");
	assert.match(body, /Turns: 7/);
	assert.match(body, /Tokens: 1\.3m input · 12\.3k output/);
	assert.match(body, /Cache: 12\.3k read · 600 written/);
	assert.match(body, /Cost: \$1\.2345/);
	assert.match(body, /Context: 64% used · 200k window · 72k remaining/);
});

test("cost tab compact large token counts do not exceed terminal width", () => {
	const state = makeState(3);
	state.activeWorkers.w1!.usage = { ...state.activeWorkers.w1!.usage, turns: 99_999, inputTokens: 987_654_321, outputTokens: 123_456_789, costUsd: 1234.5678 };
	state.activeWorkers.w2!.usage = { ...state.activeWorkers.w2!.usage, turns: 88_888, inputTokens: 876_543_210, outputTokens: 9_876_543, costUsd: 987.6543 };
	state.activeWorkers.w3!.usage = { ...state.activeWorkers.w3!.usage, turns: 77_777, inputTokens: 765_432_109, outputTokens: 8_765_432, costUsd: 876.5432 };
	const wide = makeComponent({ state, rows: 32, cols: 120 });
	wide.component.handleInput("4");
	assert.ok(renderPlain(wide.component, 120).some((line) => line.includes("987.7m")), "expected compact million-scale Cost tab tokens");

	for (const cols of [44, 52, 60]) {
		const { component } = makeComponent({ state, rows: 32, cols });
		component.handleInput("4");
		const lines = renderPlain(component, cols);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= cols, `cols=${cols} got width ${visibleWidth(line)} for line: ${line}`);
		}
	}
});

test("tabs and control chars in worker content do not bust panel width", () => {
	const state = makeState(1);
	state.activeWorkers.w1!.lastSummary!.headline = "first\tsecond\tthird\t" + "x".repeat(120);
	state.activeWorkers.w1!.currentTask!.goal = "line one\n\t\t\t// indented diff line that would overrun visibleWidth\n+\t\t\treturn null;";
	const transcripts = {
		w1: "tab\tseparated\tassistant\ttext\nplus\x1b[31mansi-looking\x1b[0m and\bbackspace and \x07bell",
	};
	const chunks: AssistantChunk[] = [
		{ index: 0, ts: Date.now(), text: "+\t\t\t// surprise tab line worth 32 cols when rendered" },
	];
	const widths = [80, 100, 116, 140];
	for (const cols of widths) {
		const { component } = makeComponent({ state, rows: 28, cols, initialWorkerId: "w1", transcripts, chunks: { w1: chunks } });
		for (const tabKey of ["1", "2", "3"]) {
			component.handleInput(tabKey);
			const lines = renderPlain(component, cols);
			for (const line of lines) {
				assert.ok(visibleWidth(line) <= cols, `tab ${tabKey} cols=${cols} got width ${visibleWidth(line)} for line: ${JSON.stringify(line)}`);
				assert.ok(!line.includes("\t"), `tab ${tabKey} cols=${cols} line still contains \\t: ${JSON.stringify(line)}`);
			}
		}
	}
});

test("render output is capped at min(width, terminal.columns) so an oversized panel cannot overflow the terminal", () => {
	const state = makeState(2);
	const tui = { terminal: { rows: 30, columns: 60 }, requestRender: () => {} };
	const manager = makeFakeManager({ state });
	const component = createTeamDashboardOverlayComponent(tui, manager as unknown as Parameters<typeof createTeamDashboardOverlayComponent>[1], state, () => {});
	component.handleInput("2");
	const lines = renderPlain(component, 120);
	for (const line of lines) {
		assert.ok(visibleWidth(line) <= 60, `expected cap at terminal 60, got ${visibleWidth(line)}: ${line}`);
	}
});

test("visibleWidth is enforced across all tabs and worst-case content", () => {
	const state = makeState(4);
	state.activeWorkers.w1!.lastSummary!.headline = "x".repeat(300);
	state.activeWorkers.w1!.currentTask!.title = "🚀".repeat(80);
	const widths = [60, 80, 100, 140];
	for (const cols of widths) {
		const { component } = makeComponent({ state, rows: 30, cols });
		for (const tabKey of ["1", "2", "3", "4"]) {
			component.handleInput(tabKey);
			const lines = renderPlain(component, cols);
			for (const line of lines) {
				assert.ok(visibleWidth(line) <= cols, `tab ${tabKey} cols=${cols} line ${visibleWidth(line)}: ${line}`);
			}
		}
	}
});

test("render row count matches overlay maxHeight so the bottom frame is never clipped", () => {
	const state = makeState(1);
	for (const termRows of [5, 14, 15, 30, 40, 60, 80]) {
		const { component } = makeComponent({ state, rows: termRows, cols: 100, initialWorkerId: "w1" });
		const lines = renderPlain(component, 100);
		const expected = Math.floor(termRows * 0.9);
		assert.equal(
			lines.length,
			expected,
			`termRows=${termRows} got ${lines.length} rows, expected ${expected} (must match maxHeight 90%)`,
		);
		assert.ok(lines[0].startsWith("╭"), `top frame missing for termRows=${termRows}`);
		assert.ok(lines[lines.length - 1].startsWith("╰"), `bottom frame missing for termRows=${termRows}`);
	}
});

test("framed panel renders top/bottom borders and side bars at any width", () => {
	const state = makeState(4);
	const { component } = makeComponent({ state, rows: 48, cols: 60, initialWorkerId: "w1" });
	component.handleInput("2");
	const lines = renderPlain(component, 60);
	assert.ok(lines[0].startsWith("╭") && lines[0].endsWith("╮"), `expected top frame, got: ${lines[0]}`);
	assert.ok(lines[lines.length - 1].startsWith("╰") && lines[lines.length - 1].endsWith("╯"), `expected bottom frame, got: ${lines[lines.length - 1]}`);
	assert.ok(lines.slice(1, -1).every((line) => line.startsWith("│") && line.endsWith("│")), "every body row must have side bars");
	assert.ok(lines.some((line) => line.includes("Pi Agents Team")), "title in top frame");
	assert.ok(lines.some((line) => line.includes("Final answer") || line.includes("Latest assistant text")));
	for (const line of lines) {
		assert.ok(visibleWidth(line) <= 60, `line exceeds width: ${visibleWidth(line)} ${line}`);
	}
});

test("Workers and Cost refresh when an unselected worker changes", () => {
	const options: FakeManagerOptions = { state: makeState(2), activityListeners: [] };
	let renders = 0;
	const component = createTeamDashboardOverlayComponent({ terminal: { rows: 30, columns: 100 }, requestRender: () => { renders += 1; } }, makeFakeManager(options), options.state, () => {}, { initialWorkerId: "w1" });
	for (const tab of ["1", "4"]) {
		component.handleInput(tab);
		renders = 0;
		options.activityListeners![0]!("w2", { id: "updated", ts: 1, updatedAt: 1, actionKind: "status", status: "info", label: "Worker idle", sourceEvent: "worker_settled" });
		assert.equal(renders, 1);
	}
	component.dispose();
});

test("Inspect keeps questions and results ahead of long details and reads transcripts only on demand", () => {
	const state = makeState(1);
	state.activeWorkers.w1!.currentTask!.goal = "Long instruction ".repeat(400);
	state.activeWorkers.w1!.pendingRelayQuestions = [{ question: "Approve the migration?", assumption: "Wait", urgency: "high", createdAt: 1 }];
	state.activeWorkers.w1!.finalAnswer = "headline: Ready for review";
	const manager = makeFakeManager({ state });
	let reads = 0;
	(manager as unknown as { getWorkerTranscript: () => string }).getWorkerTranscript = () => { reads += 1; return "Retained report text"; };
	const component = createTeamDashboardOverlayComponent({ terminal: { rows: 36, columns: 80 } }, manager, state, () => {}, { initialWorkerId: "w1" });
	let plain = renderPlain(component, 80).join("\n");
	assert.match(plain, /Approve the migration\?/);
	assert.match(plain, /Ready for review/);
	assert.doesNotMatch(plain, /Long instruction|Retained report text/);
	assert.equal(reads, 0);
	component.handleInput("\r");
	component.handleInput("G");
	plain = renderPlain(component, 80).join("\n");
	assert.match(plain, /Retained report text/);
	assert.ok(reads > 0);
	component.handleInput("\r");
	plain = renderPlain(component, 80).join("\n");
	assert.doesNotMatch(plain, /Retained report text/);
	assert.match(plain, /Approve the migration\?/);
	component.dispose();
});

test("Workers highlights both lines of the selected task and moves its preview below on resize", () => {
	const state = makeState(3);
	state.activeWorkers.w1!.currentTask!.title = "Verify the worker lifecycle and cancellation behavior";
	state.activeWorkers.w2!.status = "idle";
	state.activeWorkers.w2!.finalAnswer = "Ready";
	state.activeWorkers.w3!.status = "error";
	const { component, tui } = makeComponent({ state, rows: 40, cols: 110, theme: makeFakeTheme() });
	let rendered = component.render(110);
	assert.ok(rendered.some(line => /Needs attention \(1\).*│ Needs attention/.test(stripAnsi(line))));
	const selected = rendered.findIndex(line => stripAnsi(line).includes("> Task 3"));
	assert.ok(selected >= 0);
	for (const line of rendered.slice(selected, selected + 2)) assert.ok(line.includes("\x1b[48;5;237m"));
	assert.match(stripAnsi(rendered[selected + 1]!), /w3 reviewer/);
	assert.ok(rendered.some((line) => line.includes("\x1b[38;5;244mDone [reuse]")), "finished status should use the dim theme role");
	component.handleInput("j");
	tui.terminal.columns = 44;
	rendered = component.render(44);
	const plain = plainLines(rendered).join("\n");
	assert.match(plain, /> Verify the worker lifecycle.*\n.*w1 reviewer/);
	assert.match(plain, /Done \[reuse\][\s\S]*─{12,}[\s\S]*Latest update[\s\S]*headline 1/);
	assert.doesNotMatch(plain, /│.*│.*│/);
	for (const line of rendered) assert.ok(visibleWidth(line) <= 44);
	assert.equal(rendered.length, Math.floor(40 * 0.9));
	component.dispose();
});

test("Workers colors attention consistently and keeps finished identities and tasks quiet", () => {
	const state = makeState(5);
	state.activeWorkers.w1!.status = "idle";
	state.activeWorkers.w1!.finalAnswer = "Ready";
	state.activeWorkers.w1!.currentTask!.title = "Finished inventory";
	state.activeWorkers.w3!.pendingRelayQuestions = [{ question: "Choose the scope", assumption: "Wait", urgency: "normal", createdAt: 1 }];
	state.activeWorkers.w4!.status = "error";
	state.activeWorkers.w4!.error = "RPC crashed";
	state.activeWorkers.w5!.status = "waiting_followup";
	const { component } = makeComponent({ state, rows: 60, cols: 110, theme: makeFakeTheme() });
	const lines = component.render(110);
	const text = lines.join("\n");
	assert.match(text, /\x1b\[38;5;214mw3/);
	assert.match(text, /\x1b\[38;5;196mw4/);
	assert.match(text, /\x1b\[38;5;201mw2/);
	assert.match(text, /\x1b\[38;5;201mw5/);
	assert.match(text, /\x1b\[38;5;244mw1/);
	assert.match(text, /\x1b\[38;5;244mFinished inventory/);
	assert.doesNotMatch(stripAnsi(text), /All agents finished/);
	const rows = lines.map(stripAnsi).filter((line) => /[ >]w[1-5]\s+(reviewer|fixer)/.test(line));
	assert.deepEqual(rows.map((line) => line.match(/w[1-5]/)?.[0]), ["w3", "w4", "w2", "w5", "w1"]);
	component.dispose();
});

test("overlay all-finished summary waits for every worker and rejects pending diagnostics", () => {
	const state = makeState(2);
	for (const worker of Object.values(state.activeWorkers)) {
		worker.status = "idle";
		worker.finalAnswer = "Ready";
	}
	const { component } = makeComponent({ state, rows: 40, cols: 110, theme: makeFakeTheme() });
	assert.match(component.render(110).join("\n"), /\x1b\[38;5;120m✓ All agents finished/);
	state.activeWorkers.w2!.status = "running";
	assert.doesNotMatch(renderPlain(component, 110).join("\n"), /All agents finished/);
	state.activeWorkers.w2!.status = "idle";
	state.activeWorkers.w2!.error = "Provider warning still needs review";
	assert.doesNotMatch(renderPlain(component, 110).join("\n"), /All agents finished/);
	state.activeWorkers.w2!.error = undefined;
	state.relayQueue = [{ question: "Choose scope", assumption: "Wait", urgency: "normal", createdAt: 1 }];
	assert.doesNotMatch(renderPlain(component, 110).join("\n"), /All agents finished/);
	component.dispose();
});

test("Cost keeps totals and column labels visible while scrolling and retains exact amounts when stacked", () => {
	const state = makeState(24);
	for (const worker of Object.values(state.activeWorkers)) worker.usage.costUsd = 0.125;
	const { component, tui } = makeComponent({ state, rows: 28, cols: 100, initialWorkerId: "w1", theme: makeFakeTheme() });
	component.handleInput("4");
	component.handleInput("G");
	let plain = renderPlain(component, 100).join("\n");
	assert.match(plain, /Σ Agent total\s+\$3\.0000/);
	assert.match(plain, /Worker\s+Turns\s+Input\s+Output\s+Cost/);
	assert.match(plain, /w24/);
	component.handleInput("g");
	tui.terminal.columns = 44;
	plain = renderPlain(component, 44).join("\n");
	assert.match(plain, /Σ Agent total\s+\$3\.0000/);
	assert.match(plain, /Cost: \$0\.1250/);
	assert.match(plain, /Turns:/);
	for (const line of component.render(44)) assert.ok(visibleWidth(line) <= 44);
	component.dispose();
});

test("all tabs keep navigation and selected workers inside resized terminal row budgets", () => {
	const state = makeState(25);
	const { component, tui } = makeComponent({ state, rows: 30, cols: 100, initialWorkerId: "w24" });
	for (const columns of [20, 44, 76, 120]) {
		for (const rows of [14, 30, 50]) {
			tui.terminal.columns = columns;
			tui.terminal.rows = rows;
			for (const tab of ["1", "2", "3", "4"]) {
				component.handleInput(tab);
				const rendered = component.render(columns);
				assert.equal(rendered.length, Math.floor(rows * 0.9));
				for (const line of rendered) assert.ok(visibleWidth(line) <= columns);
				if (tab === "1" && columns >= 44) assert.match(plainLines(rendered).join("\n"), /> Task 24.*\n.*w24 fixer/);
			}
		}
	}
	component.dispose();
});

test("q quits the overlay", () => {
	const state = makeState(1);
	const tui = { terminal: { rows: 28, columns: 100 }, requestRender: () => {} };
	const manager = makeFakeManager({ state });
	let closed = 0;
	const component = createTeamDashboardOverlayComponent(tui, manager as unknown as Parameters<typeof createTeamDashboardOverlayComponent>[1], state, () => {
		closed += 1;
	});
	renderPlain(component, 100);
	component.handleInput("q");
	assert.equal(closed, 1);
});

test("overlay tab list shows 4 tabs when displayCost is true", () => {
	const { component } = makeComponent({ rows: 28, cols: 100, displayCost: true });
	const lines = renderPlain(component, 100);
	const tabLine = lines.find((line) => line.includes("Workers") && line.includes("Inspect") && line.includes("Console"));
	assert.ok(tabLine, "expected tab bar line");
	assert.ok(tabLine!.includes("Cost"), "expected Cost tab when displayCost=true");
});

test("overlay tab list shows 3 tabs (no Cost) when displayCost is false", () => {
	const { component } = makeComponent({ rows: 28, cols: 100, displayCost: false });
	const lines = renderPlain(component, 100);
	const tabLine = lines.find((line) => line.includes("Workers") && line.includes("Inspect") && line.includes("Console"));
	assert.ok(tabLine, "expected tab bar line");
	assert.ok(!tabLine!.includes("Cost"), "expected Cost tab absent when displayCost=false");
});

test("key 4 is ignored when displayCost is false", () => {
	const { component } = makeComponent({ rows: 28, cols: 100, displayCost: false });
	component.handleInput("1");
	let lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("[1 Workers]")), "should be on workers tab");

	component.handleInput("4");
	lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("[1 Workers]")), "key 4 must be a no-op when Cost tab is hidden");
});

test("tab cycle wraps through only 3 tabs when displayCost is false", () => {
	const { component } = makeComponent({ rows: 28, cols: 100, displayCost: false });
	component.handleInput("1");
	component.handleInput("\t");
	let lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("[2 Inspect]")));

	component.handleInput("\t");
	lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("[3 Console]")));

	component.handleInput("\t");
	lines = renderPlain(component, 100);
	assert.ok(lines.some((line) => line.includes("[1 Workers]")), "cycle should wrap back to Workers, skipping Cost");
});

test("render row count matches overlay maxHeight when displayCost is false", () => {
	const state = makeState(1);
	for (const termRows of [5, 14, 15, 30, 40]) {
		const { component } = makeComponent({ state, rows: termRows, cols: 100, displayCost: false });
		const lines = renderPlain(component, 100);
		const expected = Math.floor(termRows * 0.9);
		assert.equal(
			lines.length,
			expected,
			`termRows=${termRows} got ${lines.length} rows, expected ${expected} (must match maxHeight 90%)`,
		);
	}
});

test("inspect wraps non-breakable long tokens on narrow panels without dropping content", () => {
	const state = makeState(1);
	const longToken = "x".repeat(400);
	state.activeWorkers.w1!.finalAnswer = `prefix ${longToken} suffix`;
	const { component } = makeComponent({ state, rows: 80, cols: 48, initialWorkerId: "w1" });

	const lines = renderPlain(component, 48);
	const xRuns = lines.filter((line) => /x{4,}/.test(line));
	assert.ok(xRuns.length >= 3, `expected unbreakable token to wrap onto multiple rows, got runs:\n${xRuns.join("\n")}`);
	for (const line of lines) {
		assert.ok(visibleWidth(line) <= 48, `line exceeds width: ${visibleWidth(line)} ${line}`);
	}
	assert.ok(!xRuns.some((line) => line.includes("…")), "wrapping should not ellipsize the long token");
	const totalXVisible = xRuns.reduce((sum, line) => sum + (line.match(/x/g)?.length ?? 0), 0);
	assert.ok(totalXVisible >= 200, `expected most of the long token to remain visible across wrap chunks, saw ${totalXVisible}`);
});

test("classifier matches structural patterns after worker ANSI has been sanitized", () => {
	const state = makeState(1);
	const styledHeading = "\x1b[32m# Heading from tool\x1b[0m";
	state.activeWorkers.w1!.finalAnswer = styledHeading;
	const { component } = makeComponent({ state, rows: 40, cols: 60, initialWorkerId: "w1" });

	const rawLines = component.render(60);
	assert.ok(
		rawLines.some((line) => line.includes("\x1b[1;38;5;75m") && line.includes("# Heading from tool")),
		"expected trusted accentBold styling to wrap a sanitized heading",
	);
	assert.ok(!rawLines.map(stripAnsi).join("\n").includes("\x1b"), "expected worker ANSI escapes to be removed after trusted styling is stripped");
});

test("tiny terminals surface a 'terminal too small' hint instead of silently blank chrome", () => {
	const state = makeState(1);
	const { component } = makeComponent({ state, rows: 5, cols: 60, initialWorkerId: "w1" });
	const lines = renderPlain(component, 60);
	assert.equal(lines.length, Math.floor(5 * 0.9));
	assert.ok(lines[0].startsWith("╭"), "top frame retained");
	assert.ok(lines[lines.length - 1].startsWith("╰"), "bottom frame retained");
	assert.ok(
		lines.some((line) => line.includes("(terminal too small)")),
		`expected tiny-terminal hint, got:\n${lines.join("\n")}`,
	);
});

test("sanitizeText strips BEL and backspace but preserves ESC for trusted styling", () => {
	assert.equal(sanitizeText("a\x07b"), "ab");
	assert.equal(sanitizeText("a\x08b"), "ab");
	assert.ok(sanitizeText("\x1b[31mred\x1b[0m").includes("\x1b"), "expected ESC sequences to survive");
});

test("Console uses Pi's recorded tool duration instead of event arrival time", () => {
	for (const durationMs of [0, 1250, undefined]) {
		const { component } = makeComponent({
			state: makeState(1), rows: 40, cols: 100, initialWorkerId: "w1",
			activities: { w1: [{
				id: "recorded-duration", ts: 1000, updatedAt: 10000,
				actionKind: "tool", status: "completed", label: "Used read",
				toolName: "read", sourceEvent: "worker_tool_finished", durationMs,
			}] },
		});
		component.handleInput("3");
		const rendered = renderPlain(component, 100).join("\n");
		const duration = durationMs === undefined ? "9.0s" : durationMs === 0 ? "0ms" : "1.3s";
		assert.ok(rendered.includes(duration), rendered);
		component.dispose();
	}
});

test("sanitizeTerminalText strips hostile OSC, CSI, ESC, and control sequences from worker text", () => {
	const hostile = "start\x1b]52;c;Y2xpcA==\x07clip\x1b]0;owned\x1b\\title\x1b[2Jclear\x1b[10;5Hmove\x1b[31mred\x1b[0m\x07end";
	assert.equal(sanitizeTerminalText(hostile), "startcliptitleclearmoveredend");
	assert.equal(sanitizeTerminalText("safe\rspoof"), "safespoof");
});

test("inspect and console render worker terminal escapes inertly while preserving trusted theme styling", () => {
	const state = makeState(1);
	const hostile = "safe \x1b]52;c;Y2xpcA==\x07clip \x1b]0;owned\x1b\\title \x1b[2Jclear \x1b[10;5Hmove \x1b[31mred\x1b[0m end";
	state.activeWorkers.w1!.finalAnswer = `# Report\n${hostile}`;
	state.activeWorkers.w1!.lastSummary = {
		...state.activeWorkers.w1!.lastSummary!,
		headline: hostile,
		risks: [hostile],
		nextRecommendation: hostile,
	};
	const activities: WorkerActivityEvent[] = [{
		id: "hostile-activity",
		ts: 1_700_000_000_000,
		updatedAt: 1_700_000_000_500,
		actionKind: "command",
		status: "completed",
		label: `Ran ${hostile}`,
		summary: hostile,
		command: hostile,
		outputSnippet: hostile,
		sourceEvent: "worker_tool_finished",
	}];
	const events: WorkerConsoleEvent[] = [
		{ ts: 1_700_000_000_000, kind: "tool_start", text: hostile },
		{ ts: 1_700_000_000_500, kind: "tool_end", text: hostile },
	];
	const { component } = makeComponent({
		state,
		rows: 120,
		cols: 100,
		initialWorkerId: "w1",
		transcripts: { w1: hostile },
		chunks: { w1: [{ index: 0, ts: 1_700_000_000_000, text: hostile }] },
		consoles: { w1: events },
		activities: { w1: activities },
		theme: makeFakeTheme(),
	});

	let rendered = component.render(100).join("\n");
	assert.ok(rendered.includes("\x1b[38;5;201m"), "expected trusted theme accent styling to remain");
	assert.ok(!stripAnsi(rendered).includes("\x1b"), `expected no untrusted terminal escapes in inspect render:\n${stripAnsi(rendered)}`);
	assert.ok(stripAnsi(rendered).includes("clip title clear move red end"), "expected sanitized worker text content to remain");

	component.handleInput("3");
	rendered = component.render(100).join("\n");
	assert.ok(rendered.includes("\x1b[38;5;201m"), "expected trusted theme accent styling to remain in console activity");
	assert.ok(!stripAnsi(rendered).includes("\x1b"), `expected no untrusted terminal escapes in console activity:\n${stripAnsi(rendered)}`);

	component.handleInput("r");
	rendered = component.render(100).join("\n");
	assert.ok(!stripAnsi(rendered).includes("\x1b"), `expected no untrusted terminal escapes in console raw:\n${stripAnsi(rendered)}`);
});

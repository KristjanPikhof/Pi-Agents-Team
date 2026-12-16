import assert from "node:assert/strict";
import test from "node:test";
import type { WorkerActivityEvent } from "../../src/runtime/worker-manager.js";
import { recentTools } from "../../src/ui/recent-tools.js";

function tool(toolName: string, patch: Partial<WorkerActivityEvent> = {}): WorkerActivityEvent {
	return {
		id: toolName, toolName, actionKind: "tool", status: "started", sourceEvent: "worker_tool_started",
		ts: 10, updatedAt: 10, label: "private label", summary: "private arguments", outputSnippet: "private output",
		...patch,
	};
}

test("only tool and command actions appear, without process text, arguments, commands or results", () => {
	const events = [
		tool("read", { status: "completed", updatedAt: 11 }),
		tool("bash", { actionKind: "command", command: "private command", status: "error", updatedAt: 12 }),
		tool("private thoughts", { actionKind: "process", updatedAt: 13 }),
		tool("private error", { actionKind: "error", status: "error", updatedAt: 14 }),
		tool("private answer", { actionKind: "final_summary", updatedAt: 15 }),
	];
	assert.deepEqual(recentTools(events, "error"), [
		{ name: "bash", description: "Command failed", status: "error", durationMs: 2 },
		{ name: "read", description: "Read a file", status: "completed", durationMs: 1 },
	]);
	assert.deepEqual(recentTools([], "running"), []);
});

test("returns at most three latest updates, breaking ties by insertion order without reordering input", () => {
	const events = Object.freeze([
		tool("edit", { status: "completed", updatedAt: 30 }), tool("old"),
		tool("ls", { ts: 20, updatedAt: 20 }), tool("find", { ts: 20, updatedAt: 20 }),
	]);
	assert.deepEqual(recentTools(events, "running").map(row => row.name), ["edit", "find", "ls"]);
});

test("descriptions distinguish active, successful and failed actions without assuming search results", () => {
	for (const [name, started, completed, error] of [
		["read", "Reading a file", "Read a file", "Could not read a file"],
		["grep", "Searching file contents", "Searched file contents", "Could not search file contents"],
		["find", "Looking for files", "Looked for files", "Could not search for files"],
		["ls", "Listing files", "Listed files", "Could not list files"],
		["edit", "Editing a file", "Edited a file", "Could not edit a file"],
		["write", "Writing a file", "Wrote a file", "Could not write a file"],
		["bash", "Running a command", "Ran a command", "Command failed"],
		["shell", "Running a command", "Ran a command", "Command failed"],
		["constructor", "Using a tool", "Used a tool", "Tool reported an error"],
	] as const) {
		const events = [tool(name, { status: "error" }), tool(name, { status: "completed" }), tool(name)];
		assert.deepEqual(recentTools(events, "running").map(row => row.description), [started, completed, error]);
	}
});

test("unmatched starts become neutral when not running and never show a duration", () => {
	const events = [tool("write", { durationMs: 5, updatedAt: 50 })];
	for (const status of ["created", "starting", "waiting_followup", "idle", "completed", "aborted", "error", "exited"] as const) {
		assert.deepEqual(recentTools(events, status), [{ name: "write", status: "info", description: "Tool activity" }]);
	}
	assert.deepEqual(recentTools(events, "running"), [{ name: "write", status: "started", description: "Writing a file" }]);
});

test("custom names are inert and single-line; blank and missing names never fall back to labels", () => {
	const missing = tool("unused");
	delete missing.toolName;
	const events = [missing, tool(" \u2066\u200f\t"), tool("\x1b]52;c;private\x07 \x1b[31mMy\n\t\u202eTool\u2069\r\x1b[0m ")];
	assert.deepEqual(recentTools(events, "running").map(row => row.name), ["My Tool", "tool", "tool"]);
});

test("Pi timing wins, including zero; invalid durations fall back to valid elapsed times", () => {
	for (const durationMs of [0, 1.5, -1, NaN, Infinity]) {
		const event = tool("read", { status: "error", updatedAt: 60, durationMs });
		assert.equal(recentTools([event], "idle")[0]?.durationMs, durationMs === 0 || durationMs === 1.5 ? durationMs : 50);
	}
});

test("standalone finishes and invalid timestamps do not invent elapsed time", () => {
	for (const updatedAt of [10, 9, NaN, Infinity]) {
		const event = tool("read", { status: "completed", sourceEvent: "worker_tool_finished", updatedAt });
		assert.deepEqual(recentTools([event], "idle"), [{ name: "read", status: "completed", description: "Read a file" }]);
	}
});

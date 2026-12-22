import test from "node:test";
import { EventEmitter, once } from "node:events";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { buildWorkerProcessArgs, resolveWorkerSpawnImplementation, selectWorkerSpawn, spawnWorkerProcess, terminateWindowsWorkerTree } from "../../src/runtime/worker-process";
import { acquireWindowsWorkerJob, WINDOWS_JOB_SETUP_MS } from "../../src/runtime/windows-worker-job";
import { DEFAULT_HANDLE_DISPOSE_TIMEOUT_MS, WorkerManager } from "../../src/runtime/worker-manager";
import { RpcClient } from "../../src/runtime/rpc-client";
import { buildPiVersionArgs, HOST_PI_VERSION, probeWorkerPiVersion, type ProbeWorkerPiVersion } from "../../src/runtime/pi-version";
import { isolatedPiEnv } from "../integration/isolated-pi-env";
import { MockWorkerHandle, MockWorkerTransport } from "./test-helpers";
import { TeamManager } from "../../src/control-plane/team-manager";
import { CompactPersistenceJournal, restorePersistedTeamState } from "../../src/control-plane/persistence";
import { DEFAULT_TEAM_CONFIG } from "../../src/config";

test("buildWorkerProcessArgs maps trusted project decision to --approve", () => {
	const args = buildWorkerProcessArgs({ cwd: process.cwd(), projectTrust: "approve" });
	assert.ok(args.includes("--approve"));
	assert.ok(!args.includes("--no-approve"));
});

test("buildWorkerProcessArgs maps untrusted project decision to --no-approve", () => {
	const args = buildWorkerProcessArgs({ cwd: process.cwd(), projectTrust: "no-approve" });
	assert.ok(args.includes("--no-approve"));
	assert.ok(!args.includes("--approve"));
});

test("no-approve fails closed with conflicting launch flags", () => {
	for (const flag of ["--approve", "-a", "--"]) {
		assert.throws(() => buildWorkerProcessArgs({ cwd: process.cwd(), baseArgs: [flag], projectTrust: "no-approve" }), /conflict/);
	}
});

test("buildWorkerProcessArgs omits project trust flags when decision is unknown", () => {
	const args = buildWorkerProcessArgs({ cwd: process.cwd() });
	assert.ok(!args.includes("--approve"));
	assert.ok(!args.includes("--no-approve"));
});

test("buildWorkerProcessArgs preserves configured base args before launch flags", () => {
	const args = buildWorkerProcessArgs({
		cwd: process.cwd(),
		baseArgs: ["node", "dist/cli.js", "--mode", "rpc", "--no-session"],
		projectTrust: "approve",
		model: "provider/model",
	});

	assert.deepEqual(args.slice(0, 5), ["node", "dist/cli.js", "--mode", "rpc", "--no-session"]);
	assert.deepEqual(args.slice(5), ["--approve", "--model", "provider/model"]);
});

test("buildWorkerProcessArgs keeps complete launch option order stable", () => {
	const args = buildWorkerProcessArgs({
		cwd: process.cwd(),
		baseArgs: ["dist/cli.js", "--mode", "rpc", "--no-session"],
		projectTrust: "approve",
		model: "provider/model",
		thinkingLevel: "high",
		tools: ["read", "grep"],
		systemPromptPath: "/tmp/worker-prompt.md",
		extensionMode: "worker-minimal",
		workerExtensions: ["npm:@org/pi-provider", "/tmp/provider.ts"],
		extraArgs: ["--append-system-prompt", "/tmp/extra-prompt.md"],
	});

	assert.deepEqual(args, [
		"dist/cli.js",
		"--mode",
		"rpc",
		"--no-session",
		"--approve",
		"--model",
		"provider/model",
		"--thinking",
		"high",
		"--tools",
		"read,grep",
		"--exclude-tools",
		"mcp__*,list_mcp_resources,list_mcp_resource_templates,read_mcp_resource",
		"--append-system-prompt",
		"/tmp/worker-prompt.md",
		"--no-extensions",
		"--extension",
		"npm:@org/pi-provider",
		"--extension",
		"/tmp/provider.ts",
		"--no-prompt-templates",
		"--no-themes",
		"--no-context-files",
		"--no-skills",
		"--append-system-prompt",
		"/tmp/extra-prompt.md",
	]);
});

test("buildWorkerProcessArgs passes max through unchanged", () => {
	const args = buildWorkerProcessArgs({ cwd: process.cwd(), thinkingLevel: "max" });

	assert.deepEqual(args, ["--mode", "rpc", "--no-session", "--thinking", "max"]);
});

test("buildWorkerProcessArgs keeps worker-minimal resources reduced while loading explicit extensions", () => {
	const args = buildWorkerProcessArgs({
		cwd: process.cwd(),
		extensionMode: "worker-minimal",
		workerExtensions: ["npm:@org/pi-provider", "/tmp/provider.ts"],
	});

	assert.deepEqual(args, [
		"--mode",
		"rpc",
		"--no-session",
		"--no-extensions",
		"--extension",
		"npm:@org/pi-provider",
		"--extension",
		"/tmp/provider.ts",
		"--no-prompt-templates",
		"--no-themes",
		"--no-context-files",
		"--no-skills",
	]);
});

test("buildWorkerProcessArgs ignores explicit extensions in disable mode", () => {
	const args = buildWorkerProcessArgs({
		cwd: process.cwd(),
		extensionMode: "disable",
		workerExtensions: ["npm:@org/pi-provider"],
	});

	assert.ok(args.includes("--no-extensions"));
	assert.ok(!args.includes("--extension"));
	assert.ok(args.includes("--no-skills"));
});

test("Windows spawn selection preserves separate probe and RPC arguments", async () => {
	const spawn = selectWorkerSpawn("win32");
	assert.equal(spawn, createRequire(import.meta.url)("cross-spawn"));
	const prefix = ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", "--", String.raw`C:\Pi & Tools\cli.js`];
	const baseArgs = [...prefix, "--mode", "rpc", "--no-session"];
	const prompt = String.raw`C:\Team Files\worker (1).md`;
	const readArgs = async (args: string[]) => {
		const child = spawn(process.execPath, args, { stdio: "pipe" });
		let output = "";
		child.stdout.on("data", (chunk) => { output += chunk; });
		const [code] = await once(child, "close");
		assert.equal(code, 0);
		return JSON.parse(output);
	};
	assert.deepEqual(await readArgs(buildPiVersionArgs(baseArgs)), [prefix[3], "--version"]);
	const launch = buildWorkerProcessArgs({ cwd: process.cwd(), baseArgs, systemPromptPath: prompt });
	assert.deepEqual(await readArgs(launch), [prefix[3], "--mode", "rpc", "--no-session", "--append-system-prompt", prompt]);
});

test("resolveWorkerSpawnImplementation uses cross-spawn on Windows", () => {
	assert.equal(resolveWorkerSpawnImplementation("win32"), "cross-spawn");
	assert.equal(resolveWorkerSpawnImplementation("darwin"), "node:child_process");
	assert.equal(resolveWorkerSpawnImplementation("linux"), "node:child_process");
});

test("Windows worker termination selects taskkill tree escalation and falls back on failure", async () => {
	const childSignals: Array<NodeJS.Signals | undefined> = [];
	const taskkillCalls: Array<{ command: string; args: string[] }> = [];
	const child = {
		pid: 4321,
		kill(signal?: NodeJS.Signals) {
			childSignals.push(signal);
			return true;
		},
	};
	const spawnTaskkill = (command: string, args: string[]) => {
		taskkillCalls.push({ command, args });
		const killer = new EventEmitter() as EventEmitter & { pid: number; kill(signal?: NodeJS.Signals): boolean };
		killer.pid = 9999;
		killer.kill = () => true;
		queueMicrotask(() => killer.emit("close", 1));
		return killer;
	};

	await terminateWindowsWorkerTree(child, spawnTaskkill, 50);

	assert.deepEqual(taskkillCalls, [{
		command: "taskkill",
		args: ["/pid", "4321", "/T", "/F"],
	}]);
	assert.deepEqual(childSignals, ["SIGKILL"], "failed taskkill must fall back to direct forced termination");
});

test("WorkerManager rejects an unsupported worker before RPC process launch", async () => {
	let launches = 0;
	const manager = new WorkerManager(
		() => {
			launches += 1;
			return new MockWorkerHandle(new MockWorkerTransport());
		},
		async () => ({
			command: "old-pi",
			versionArgs: ["--version"],
			hostVersion: HOST_PI_VERSION,
			minimumVersion: "1.1.0",
			workerVersion: "0.85.0",
			supported: false,
			mismatch: false,
			message: "Cannot launch Pi worker: old-pi is Pi 0.85.0, but RPC workers require Pi 1.1.0 or newer. Update the selected worker command or rpc.command.",
		}),
	);
	await assert.rejects(
		manager.launchWorker({ workerId: "old", profileName: "fixer", task: {} as any, cwd: process.cwd() }),
		/RPC workers require Pi 1\.1\.0 or newer/,
	);
	assert.equal(launches, 0);
});

test("WorkerManager injects the selected command into preflight and emits mismatch diagnostics", async () => {
	const probes: Array<{ command?: string; baseArgs?: string[] }> = [];
	const probe: ProbeWorkerPiVersion = async (options) => {
		probes.push(options);
		return {
			command: options.command ?? "pi",
			versionArgs: ["--version"],
			hostVersion: HOST_PI_VERSION,
			minimumVersion: "1.1.0",
			workerVersion: "1.2.0",
			supported: true,
			mismatch: true,
		};
	};
	const manager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport()), probe);
	const warnings: string[] = [];
	manager.onPiVersionMismatch((event) => warnings.push(event.message));
	await manager.launchWorker({
		workerId: "newer",
		profileName: "fixer",
		task: {} as any,
		cwd: process.cwd(),
		command: "custom-pi",
		baseArgs: ["--mode", "rpc", "--no-session"],
	});
	assert.deepEqual(probes, [{ command: "custom-pi", baseArgs: ["--mode", "rpc", "--no-session"], cwd: process.cwd(), env: undefined }]);
	assert.deepEqual(warnings, [
		`Pi Agents Team: host Pi ${HOST_PI_VERSION} is launching worker Pi 1.2.0 via custom-pi; the supported version mismatch is non-fatal.`,
	]);
	await manager.dispose();
});

test("WorkerManager reports max clamping once and leaves supported max unclamped", async () => {
	const clampedTransport = new MockWorkerTransport({ initialState: { thinkingLevel: "xhigh" } });
	const clampedManager = new WorkerManager(() => new MockWorkerHandle(clampedTransport));
	const clampEvents: Array<{ type: string; requested?: string; effective?: string }> = [];
	clampedManager.onEvent((_worker, event) => clampEvents.push(event));

	const clampedWorker = await clampedManager.launchWorker({
		workerId: "max-clamped",
		profileName: "fixer",
		task: {} as any,
		cwd: process.cwd(),
		model: "provider/limited-model",
		thinkingLevel: "max",
	});
	await clampedManager.refreshState("max-clamped");

	assert.equal(clampedWorker.state.requestedThinkingLevel, "max");
	assert.equal(clampedWorker.state.effectiveThinkingLevel, "xhigh");
	assert.deepEqual(
		clampEvents.filter((event) => event.type === "thinking_clamped").map(({ requested, effective }) => ({ requested, effective })),
		[{ requested: "max", effective: "xhigh" }],
	);
	await clampedManager.dispose();

	const supportedTransport = new MockWorkerTransport({ initialState: { thinkingLevel: "max" } });
	const supportedManager = new WorkerManager(() => new MockWorkerHandle(supportedTransport));
	const supportedEvents: string[] = [];
	supportedManager.onEvent((_worker, event) => supportedEvents.push(event.type));
	const supportedWorker = await supportedManager.launchWorker({
		workerId: "max-supported",
		profileName: "fixer",
		task: {} as any,
		cwd: process.cwd(),
		thinkingLevel: "max",
	});

	assert.equal(supportedWorker.state.requestedThinkingLevel, "max");
	assert.equal(supportedWorker.state.effectiveThinkingLevel, "max");
	assert.equal(supportedEvents.filter((type) => type === "thinking_clamped").length, 0);
	await supportedManager.dispose();
});

test("injected worker launchers do not probe the machine-global Pi by default", async () => {
	const manager = new WorkerManager(() => new MockWorkerHandle(new MockWorkerTransport()));
	await manager.launchWorker({ workerId: "injected", profileName: "fixer", task: {} as any, cwd: process.cwd(), command: "custom-test-pi" });
	assert.equal(manager.hasWorker("injected"), true);
	await manager.dispose();
});

test("spawnWorkerProcess converts child_process spawn errors into waitForExit failure info", async () => {
	const handle = spawnWorkerProcess({
		cwd: process.cwd(),
		command: "pi-agent-team-definitely-missing-command-for-test",
	});

	const exitInfo = await handle.waitForExit();
	assert.equal(exitInfo.code, null);
	assert.equal(exitInfo.signal, null);
	assert.ok(exitInfo.error);
	assert.match(exitInfo.error.message, /ENOENT|not found/i);
	assert.match(handle.stderrBuffer, /ENOENT|not found/i);
});

test("probe and worker preserve spaced command, entrypoint and argument paths", { timeout: 15_000 }, async () => {
	const cwd = await mkdtemp(join(tmpdir(), "pi command path "));
	const windows = process.platform === "win32";
	const command = join(cwd, windows ? "worker shim.cmd" : "worker shim");
	const script = join(cwd, "pi entry.cjs");
	const prompt = join(cwd, "system prompt.md");
	try {
		await writeFile(command, windows ? '@echo off\r\n"%MATRIX_NODE%" %*\r\n' : '#!/bin/sh\nexec "$MATRIX_NODE" "$@"\n', { mode: 0o755 });
		await writeFile(script, `const args = process.argv.slice(2);
			console.log(args.length === 1 && args[0] === "--version" ? "1.11.0" : JSON.stringify(args));`);
		const options = { cwd, command, baseArgs: [script, "--mode", "rpc", "--no-session"],
			env: { ...isolatedPiEnv(cwd), MATRIX_NODE: process.execPath } };
		const probe = await probeWorkerPiVersion(options);
		assert.equal(probe.workerVersion, "1.11.0", probe.message);
		const handle = spawnWorkerProcess({ ...options, systemPromptPath: prompt });
		try {
			let output = "";
			handle.transport.stdout.on("data", (chunk) => { output += chunk; });
			await once(handle.transport.stdout, "end", { signal: AbortSignal.timeout(5_000) });
			assert.equal((await handle.waitForExit()).code, 0, handle.stderrBuffer);
			assert.deepEqual(JSON.parse(output), ["--mode", "rpc", "--no-session", "--append-system-prompt", prompt]);
		} finally {
			await handle.dispose();
		}
	} finally {
		await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
	}
});

test("stderr floods retain only a byte-bounded, terminal-safe UTF-8 tail", async () => {
	const handle = spawnWorkerProcess({
		cwd: process.cwd(), command: process.execPath,
		baseArgs: ["-e", `process.stderr.write('discard' + '界'.repeat(100000) + '\\x1b[31mend\\r\\x1b[0m');`],
	});
	await once(handle.transport.stderr, "end");
	assert.equal((await handle.waitForExit()).code, 0);
	assert.ok(Buffer.byteLength(handle.stderrBuffer) <= 8192);
	assert.match(handle.stderrBuffer, /^界+end$/);
});

test("startup warnings and dialogs stay out of answers while the worker responds", { timeout: 5000 }, async (t) => {
	const manager = new WorkerManager(() => spawnWorkerProcess({
		cwd: process.cwd(), command: process.execPath,
		baseArgs: ["-e", `
			process.stderr.write('warning: startup-only');
			const send = data => console.log(JSON.stringify(data));
			let state;
			require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
				const request = JSON.parse(line);
				if (request.type === 'get_state') {
					state = request.id;
					send({ type: 'extension_ui_request', method: 'notify', id: 'notice', notifyType: 'warning', message: '\\x1b[31mnotice-only\\r' });
					send({ type: 'extension_ui_request', method: 'confirm', id: 'dialog', message: 'private dialog' });
				} else if (request.type === 'extension_ui_response' && request.id === 'dialog' && request.cancelled) {
					send({ type: 'response', command: 'get_state', id: state, success: true, data: { isStreaming: false } });
				}
			});`],
	}));
	t.after(() => manager.dispose());
	const { state } = await manager.launchWorker({ workerId: "warnings", profileName: "fixer", task: {} as any, cwd: process.cwd() });
	assert.equal(state.status, "starting");
	assert.doesNotMatch(JSON.stringify(state), /notice-only|startup-only|private dialog/);
	const text = manager.getWorkerConsole("warnings")!.map(event => event.text).join(" ");
	assert.match(text, /startup-only/);
	assert.match(text, /Extension warning: notice-only/);
	assert.match(text, /Cancelled unsupported/);
	assert.doesNotMatch(text, /private dialog|\x1b|\r/);
});

for (const failure of ["unterminated ACK at EOF", "ACK followed by malformed JSON"]) {
	test(`initial get_state ${failure} rejects launch and reaps a live worker`, { timeout: 8000 }, async (t) => {
		const handle = spawnWorkerProcess({
			cwd: process.cwd(), command: process.execPath,
			baseArgs: ["-e", `
				setInterval(() => {}, 1000);
				process.stdin.once('data', data => {
					const ack = JSON.stringify({ type: 'response', command: 'get_state', id: JSON.parse(data).id,
						success: true, data: { isStreaming: false } });
					if (${failure === "unterminated ACK at EOF"}) process.stdout.end(ack);
					else process.stdout.write(ack + '\\n{private-malformed-record\\n');
				});`],
		});
		t.after(() => handle.dispose("SIGTERM"));
		const manager = new WorkerManager(() => handle);
		await assert.rejects(manager.launchWorker({ workerId: "lost", profileName: "fixer", task: {} as any, cwd: process.cwd() }),
			/^Error: Worker launch failed for lost: Pi did not complete get_state\. Check worker configuration and extensions\.$/);
		assert.equal(manager.hasWorker("lost"), false);
		await handle.waitForExit();
	});
}

for (const failure of ["stderr", "get_state"]) {
	test(`failed ${failure} launch never exposes private arguments or raw diagnostics`, async () => {
		const manager = new WorkerManager(() => spawnWorkerProcess({
			cwd: process.cwd(), command: process.execPath,
			baseArgs: ["-e", `
				const detail = '\\x1b[31m' + process.argv[1] + 'X'.repeat(16000);
				if (${failure === "stderr"}) {
					process.stderr.write(detail + process.argv[1]);
					process.exitCode = 1;
				} else {
					process.stdin.once('data', data => console.log(JSON.stringify({ type: 'response', command: 'get_state',
						id: JSON.parse(data).id, success: false, error: detail })));
				}`, "private-command-sentinel"],
		}));
		await assert.rejects(manager.launchWorker({ workerId: "fatal", profileName: "fixer", task: {} as any, cwd: process.cwd() }), (error: Error) => {
			assert.match(error.message, /Worker launch failed for fatal: .*get_state.*configuration/);
			assert.doesNotMatch(error.message, /private-command-sentinel|\x1b|XXX/);
			assert.ok(Buffer.byteLength(error.message) < 256);
			assert.equal(error.cause, undefined);
			return true;
		});
		assert.equal(manager.hasWorker("fatal"), false);
	});
}

test("Pi session_start dialog without an active stdin reader times out and releases its process", { timeout: 20_000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi-worker-dialog-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const extension = join(root, "dialog.mjs");
	await writeFile(extension, `export default function (pi) {
		pi.on('session_start', async (_event, ctx) => {
			const keepAlive = setInterval(() => {}, 1000);
			try { await ctx.ui.confirm('private-dialog', 'do not approve'); }
			finally { clearInterval(keepAlive); }
		});
	}`);
	const handle = spawnWorkerProcess({
		command: process.execPath,
		baseArgs: [resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js"), "--mode", "rpc", "--no-session"],
		cwd: root, env: isolatedPiEnv(root), extensionMode: "worker-minimal", workerExtensions: [extension], projectTrust: "approve",
	});
	t.after(() => handle.dispose("SIGTERM"));
	const manager = new WorkerManager(() => handle);
	let cancelledAt = 0;
	manager.onEvent((_, event) => {
		if (event.type === "worker_diagnostic" && event.message.startsWith("Cancelled")) cancelledAt = performance.now();
	});
	await assert.rejects(manager.launchWorker({ workerId: "dialog", profileName: "fixer", task: {} as any, cwd: root }), /Startup stalled after cancelling an extension dialog/);
	assert.ok(cancelledAt > 0);
	assert.ok(performance.now() - cancelledAt >= 950);
	assert.ok(performance.now() - cancelledAt < 1000 + DEFAULT_HANDLE_DISPOSE_TIMEOUT_MS);
	assert.equal(manager.hasWorker("dialog"), false);
	await handle.waitForExit();
});

if (process.platform !== "win32") {
	for (const duringRead of [false, true]) {
		test(`manager reaps resistant descendant when wrapper exits ${duringRead ? "during" : "before"} final read`, { timeout: 10_000 }, async t => {
			const child = `process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.send('ready');`;
			const wrapper = `
				const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
				child.once('message', () => require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
					const { type: command, id } = JSON.parse(line);
					if (command === 'get_session_stats') process.exit(0);
					console.log(JSON.stringify({ type: 'response', command, id, success: true, data: { isStreaming: false } }));
				}));`;
			const handle = spawnWorkerProcess({ cwd: process.cwd(), command: process.execPath, baseArgs: ["-e", wrapper] });
			t.after(() => handle.dispose("SIGTERM"));
			const manager = new WorkerManager(() => handle);
			await manager.launchWorker({ workerId: "wrapper", profileName: "fixer", task: {} as any, cwd: process.cwd() });
			if (!duringRead) {
				await assert.rejects(manager.refreshStats("wrapper"));
				await handle.waitForExit();
			}
			const start = performance.now();
			const disposal = manager.dispose();
			assert.equal(manager.dispose(), disposal);
			await disposal;
			assert.equal((await handle.waitForExit()).code, 0);
			assert.ok(performance.now() - start >= 1200, "preserve EOF grace for surviving descendants");
			// Only the descendant holds stdout after the wrapper exits.
			if (!handle.transport.stdout.readableEnded) await once(handle.transport.stdout, "end", { signal: AbortSignal.timeout(1500) });
			assert.equal(handle.transport.stdout.readableEnded, true);
		});
	}

	test("SIGTERM after ignored EOF marks the final snapshot best effort through prune and replay", { timeout: 10_000 }, async t => {
		const script = `
			setInterval(() => {}, 1000);
			require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
				const { type: command, id } = JSON.parse(line);
				const data = command === 'get_session_stats' ? { cost: 0.038 } : { isStreaming: false };
				console.log(JSON.stringify({ type: 'response', command, id, success: true, data }));
			});`;
		const handle = spawnWorkerProcess({ cwd: process.cwd(), command: process.execPath, baseArgs: ["-e", script] });
		t.after(() => handle.dispose("SIGTERM"));
		const workerManager = new WorkerManager(() => handle);
		const team = new TeamManager({ workerManager });
		const journal = new CompactPersistenceJournal();
		journal.reset(team.snapshot(), DEFAULT_TEAM_CONFIG);
		const customType = DEFAULT_TEAM_CONFIG.persistence.stateCustomType;
		const entries: { type: string; customType: string; data: unknown }[] = [];
		team.onStateChange(state => {
			for (const data of journal.collect(state, DEFAULT_TEAM_CONFIG)) entries.push({ type: "custom", customType, data });
		});
		await workerManager.launchWorker({ workerId: "forced", profileName: "fixer", task: {} as any, cwd: process.cwd() });
		await team.dispose();
		assert.equal((await handle.waitForExit()).signal, "SIGTERM");
		assert.equal(team.getWorkerStatus("forced")?.usage.bestEffort, true);
		await team.pruneTerminalWorkers();
		const retained = restorePersistedTeamState(entries, customType).prunedWorkerUsageTotals;
		assert.equal(retained.bestEffort, true);
		assert.equal(retained.costUsd, 0.038);
		assert.equal(retained.workers, 1);
	});
}

test("voluntary disposal shares one EOF shutdown and lets slow cleanup finish", async () => {
	const handle = spawnWorkerProcess({
		cwd: process.cwd(), command: process.execPath,
		baseArgs: ["-e", `
			process.on('SIGTERM', () => process.exit(2));
			process.stdin.on('end', () => setTimeout(() => process.exit(0), 400));
			process.stdin.resume();
			console.log('ready');`],
	});
	await once(handle.transport.stdout, "data");
	const first = handle.dispose();
	assert.equal(handle.dispose(), first);
	assert.equal((await first).code, 0);
	assert.equal(handle.transport.stdin.writableEnded, true);
	assert.equal(handle.dispose(), first);
});

for (const resistant of [false, true]) {
	test(`${process.platform} early EOF wrapper exit ${resistant ? "reaps a resistant child" : "preserves child cleanup grace"}`, { timeout: 12_000 }, async t => {
		const child = `
			process.on('SIGTERM', () => {});
			process.stdin.on('end', () => {
				console.log('cleanup-start');
				if (${resistant}) setTimeout(() => process.exit(2), 10000);
				else setTimeout(() => console.log('cleanup-complete'), 400);
			});
			process.stdin.resume();
			// Write the PID as plain text: console.log(number) can add ANSI colors.
			process.stdout.write(String(process.pid) + '\\n');`;
		const wrapper = `
			require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: ['pipe', 'inherit', 'inherit'] });
			process.stdin.on('end', () => process.exit(0));
			process.stdin.resume();`;
		const handle = spawnWorkerProcess({
			cwd: process.cwd(), command: process.execPath, baseArgs: ["-e", wrapper],
			// Exercise the colored terminal environment even when CI pipes output.
			env: { ...process.env, FORCE_COLOR: "1" },
		});
		// A failed readiness check must not leave the wrapper waiting for stdin forever.
		t.after(() => handle.dispose("SIGTERM"));
		let output = "";
		handle.transport.stdout.on("data", chunk => { output += chunk; });
		await once(handle.transport.stdout, "data", { signal: AbortSignal.timeout(5_000) });
		const pid = Number(output.trim());
		assert.ok(Number.isInteger(pid) && pid > 0, "expected the child PID before closing wrapper stdin");
		const ended = once(handle.transport.stdout, "end", { signal: AbortSignal.timeout(8_000) });
		const start = performance.now();
		const exit = await handle.dispose();
		assert.equal(exit.code, 0, "wrapper exited normally on EOF");
		assert.ok(performance.now() - start < DEFAULT_HANDLE_DISPOSE_TIMEOUT_MS);
		await ended;
		assert.match(output, /cleanup-start/);
		assert.equal(output.includes("cleanup-complete"), !resistant);
		// Only the descendant holds this pipe after the wrapper exits.
		assert.equal(handle.transport.stdout.readableEnded, true);
	});
}

if (process.platform === "win32") {
	test("Windows rejects a newer root under a stale PID without terminating it", { timeout: 8000 }, async (t) => {
		const handle = spawnWorkerProcess({ cwd: process.cwd(), command: process.execPath,
			baseArgs: ["-e", "process.stdin.resume(); console.log('ready');"] });
		t.after(() => handle.dispose("SIGTERM"));
		await once(handle.transport.stdout, "data");
		const start = performance.now();
		assert.equal(await acquireWindowsWorkerJob(handle.pid!, 0), undefined);
		assert.ok(performance.now() - start < WINDOWS_JOB_SETUP_MS + 500);
		assert.equal(process.kill(handle.pid!, 0), true);
	});

	test("Windows captures grandchildren created during job setup before wrapper EOF", { timeout: 12_000 }, async () => {
		const child = `
			process.stdin.once('data', () => setTimeout(() => {
				require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: ['ignore', 'inherit', 'inherit'] });
				console.log('spawned');
			}, 100));
			console.log('ready');`;
		const wrapper = `
			const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: ['pipe', 'inherit', 'inherit'] });
			process.stdin.on('data', data => child.stdin.write(data));
			process.stdin.on('end', () => { console.log('eof'); process.exit(0); });`;
		const handle = spawnWorkerProcess({ cwd: process.cwd(), command: process.execPath, baseArgs: ["-e", wrapper] });
		let output = "";
		handle.transport.stdout.on("data", chunk => { output += chunk; });
		await once(handle.transport.stdout, "data");
		const ended = once(handle.transport.stdout, "end", { signal: AbortSignal.timeout(DEFAULT_HANDLE_DISPOSE_TIMEOUT_MS + 500) });
		handle.transport.stdin.write("spawn");
		assert.equal((await handle.dispose()).code, 0);
		await ended;
		assert.match(output, /ready\s+spawned\s+eof/);
	});
}

test(`${process.platform} disposal terminates worker, child and grandchild`, {
	timeout: 12_000,
}, async (t) => {
	const grandchildSource = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
	const childSource = [
		"const { spawn } = require('node:child_process');",
		"process.on('SIGTERM', () => {});",
		`const grandchild = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildSource)}], { stdio: 'ignore' });`,
		"console.log(JSON.stringify({ child: process.pid, grandchild: grandchild.pid }));",
		"setInterval(() => {}, 1000);",
	].join("");
	const workerSource = [
		"const { spawn } = require('node:child_process');",
		"process.on('SIGTERM', () => {});",
		`const child = spawn(process.execPath, ['-e', ${JSON.stringify(childSource)}], { stdio: ['ignore', 'inherit', 'inherit'] });`,
		"console.log(JSON.stringify({ worker: process.pid, child: child.pid }));",
		"setInterval(() => {}, 1000);",
	].join("");
	const handle = spawnWorkerProcess({
		cwd: process.cwd(),
		command: process.execPath,
		baseArgs: ["-e", workerSource],
	});
	let output = "";
	const pids = new Set<number>();
	const ready = Promise.withResolvers<void>();
	handle.transport.stdout.on("data", (chunk) => {
		output += chunk.toString();
		for (const line of output.trim().split("\n")) {
			try {
				const parsed = JSON.parse(line) as { worker?: number; child?: number; grandchild?: number };
				for (const pid of [parsed.worker, parsed.child, parsed.grandchild]) {
					if (typeof pid === "number") pids.add(pid);
				}
			} catch {
				// Wait for a complete JSON line.
			}
		}
		if (pids.size === 3) ready.resolve();
	});
	t.after(async () => {
		await handle.dispose();
		for (const pid of pids) {
			try { process.kill(pid, "SIGKILL"); } catch { /* already reaped */ }
		}
	});
	await Promise.race([ready.promise, delay(5_000, undefined, { ref: false }).then(() => assert.fail("process tree startup timed out"))]);

	const disposeStartedAt = Date.now();
	await handle.dispose();
	assert.ok(Date.now() - disposeStartedAt < DEFAULT_HANDLE_DISPOSE_TIMEOUT_MS, "tree disposal must settle within its grace and exit bounds");

	const deadline = Date.now() + 1_500;
	while (Date.now() < deadline) {
		const survivors = [...pids].filter((pid) => {
			try {
				process.kill(pid, 0);
				return true;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
				return false;
			}
		});
		if (survivors.length === 0) {
			pids.clear();
			return;
		}
		// This integration assertion observes real kernel process reaping; fake
		// timers cannot advance an OS process from live/zombie to gone.
		await delay(20);
	}
	assert.fail(`process tree survivors after disposal: ${[...pids].join(", ")}`);
});

test("explicit role tools override Pi defaults, including an empty set and PowerShell", () => {
	const empty = buildWorkerProcessArgs({ cwd: process.cwd(), tools: [] });
	assert.ok(empty.includes("--no-tools"));
	assert.ok(!empty.includes("--tools"));
	const explicit = buildWorkerProcessArgs({ cwd: process.cwd(), tools: ["read", "powershell", "custom_tool"] });
	assert.equal(explicit[explicit.indexOf("--tools") + 1], "read,powershell,custom_tool");
	assert.ok(!explicit.includes("--no-tools"));
});

test("real Pi preserves explicit worker tools against configured defaults and extension tools", { timeout: 30_000 }, async () => {
	const root = await mkdtemp(join(tmpdir(), "pi-worker-tools-"));
	const agentDir = join(root, "agent");
	const extension = join(root, "fixture.mjs");
	const activeToolsFile = join(root, "active-tools.json");
	try {
		await mkdir(agentDir);
		await mkdir(join(root, ".pi"));
		await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["bash"] }));
		await writeFile(join(root, ".pi", "settings.json"), JSON.stringify({ defaultTools: ["write"] }));
		await writeFile(extension, `
import { writeFileSync } from "node:fs";
export default function (pi) {
	for (const name of ["custom_tool", "mcp__fixture__lookup", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]) {
		pi.registerTool({ name, label: "Fixture", description: "Test tool",
			parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: {} }) });
	}
	pi.on("session_start", () => writeFileSync(${JSON.stringify(activeToolsFile)}, JSON.stringify(pi.getActiveTools())));
	pi.on("input", () => ({ action: "handled" }));
}
`);
		for (const tools of [[], ["read", "custom_tool"], ["read", "mcp__fixture__lookup"], ["list_mcp_resources"]]) {
			const handle = spawnWorkerProcess({
				command: process.execPath,
				baseArgs: [resolve("node_modules/@earendil-works/pi-coding-agent/dist/cli.js"), "--mode", "rpc", "--no-session"],
				cwd: root,
				env: isolatedPiEnv(root),
				tools,
				extensionMode: "worker-minimal",
				workerExtensions: [extension],
				projectTrust: "approve",
			});
			const client = new RpcClient(handle.transport);
			try {
				await client.send({ type: "get_state" }, AbortSignal.timeout(10_000));
				assert.deepEqual(JSON.parse(await readFile(activeToolsFile, "utf8")).sort(), [...tools].sort());
				assert.equal(await client.prompt("Handled input fixture; do not call a model"), "handled");
			} finally {
				client.dispose();
				await handle.dispose();
			}
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("worker tool allowlists exclude unselected MCP tools", () => {
	assert.deepEqual(buildWorkerProcessArgs({ cwd: process.cwd(), tools: ["read"] }), [
		"--mode", "rpc", "--no-session", "--tools", "read", "--exclude-tools", "mcp__*,list_mcp_resources,list_mcp_resource_templates,read_mcp_resource",
	]);
	assert.deepEqual(buildWorkerProcessArgs({ cwd: process.cwd(), tools: ["read", "mcp__server__lookup"] }), [
		"--mode", "rpc", "--no-session", "--tools", "read,mcp__server__lookup", "--exclude-tools", "list_mcp_resources,list_mcp_resource_templates,read_mcp_resource",
	]);
	assert.deepEqual(buildWorkerProcessArgs({ cwd: process.cwd(), tools: [] }), ["--mode", "rpc", "--no-session", "--no-tools"]);
});

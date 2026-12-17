import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { _testing } from "../../extensions/pi-agent-team/index.js";
import { HOST_PI_VERSION, probeWorkerPiVersion } from "../../src/runtime/pi-version.js";
import { WorkerManager, type LaunchWorkerOptions } from "../../src/runtime/worker-manager.js";
import { spawnWorkerProcess } from "../../src/runtime/worker-process.js";

// Runs inside the selected Pi host, before it answers the parent's get_state.
export default function matrixHost(pi: ExtensionAPI) {
	pi.on("session_start", async () => {
		try {
			await exercisePair();
		} catch (error) {
			await writeFile("report.txt", error instanceof Error ? error.stack ?? error.message : String(error));
		}
	});
}

async function exercisePair() {
	const { host, worker, cli } = JSON.parse(await readFile("pair.json", "utf8"));
	assert.equal(HOST_PI_VERSION, host);
	const cwd = resolve("worker");
	const launch: Omit<LaunchWorkerOptions, "workerId"> = {
		command: process.execPath, cwd, profileName: "reviewer",
		task: { taskId: "matrix", title: "offline", goal: "inspect state", profileName: "reviewer", cwd,
			requestedBy: "operator", contextHints: [], createdAt: Date.now() },
		baseArgs: [cli, "--mode", "rpc", "--no-session", "--offline"],
		env: { ...process.env, HOME: cwd, USERPROFILE: cwd, PI_CODING_AGENT_DIR: resolve(cwd, "agent") },
		extensionMode: "worker-minimal", workerExtensions: [resolve(cwd, "worker fixture.mjs")], projectTrust: "approve",
		model: "fixture/first",
	};
	let launches = 0;
	const manager = new WorkerManager((options) => {
		launches++;
		return spawnWorkerProcess(options);
	}, probeWorkerPiVersion);
	const warnings: string[] = [];
	const notifier = _testing.createPiVersionMismatchNotifier((message) => warnings.push(message));
	manager.onPiVersionMismatch(notifier.notify);
	try {
		for (const version of ["1.0.4", "malformed"]) {
			const script = resolve(cwd, `${version}.cjs`);
			await writeFile(script, `console.log(${JSON.stringify(version)})`);
			await assert.rejects(manager.launchWorker({ ...launch, workerId: version, baseArgs: [script, "--mode", "rpc"] }), /1\.1\.0 or newer/);
		}
		assert.equal(launches, 0, "invalid versions must fail before RPC spawn");
		const probe = await probeWorkerPiVersion(launch);
		assert.equal(probe.workerVersion, worker);
		assert.equal(probe.hostVersion, host);
		assert.equal(probe.mismatch, host !== worker);
		for (const tools of [["read", "matrix_probe", "mcp__late__allowed"], ["matrix_probe"], []]) {
			await rm(resolve(cwd, "tools.json"), { force: true });
			const workerId = `tools-${tools.length}`;
			const record = await manager.launchWorker({ ...launch, workerId, tools, signal: AbortSignal.timeout(12_000) });
			const rpc = record.client;
			const signal = AbortSignal.timeout(4_000);
			const getState = () => rpc.send<{ isStreaming: boolean; model: { id: string }; sessionId: string }>({ type: "get_state" }, signal);
			const state = await getState();
			assert.equal(state.isStreaming, false);
			assert.equal(state.model.id, "first");
			assert.equal((await manager.refreshStats(workerId, signal)).sessionId, state.sessionId);
			// set_model is a Pi command outside the extension's normal request union.
			await rpc.send({ type: "set_model", provider: "fixture", modelId: "second" } as unknown as Parameters<typeof rpc.send>[0], signal);
			assert.equal((await getState()).model.id, "second");
			const result = JSON.parse(await readFile(resolve(cwd, "tools.json"), "utf8"));
			assert.deepEqual(result.active.sort(), [...tools].sort());
			assert.deepEqual(result.registered.sort(), [...tools].sort());
			if (tools.length) assert.deepEqual(result.callable.sort(), [...tools].sort());
			assert.equal(result.pendingSupported, worker === "1.10.0");
			// No prompt means no settlement: close the RPC stream, not an idle worker.
			record.handle.transport.stdin.end();
			const exit = await Promise.race([
				record.handle.waitForExit(),
				delay(4_000, undefined, { ref: false }).then(() => { throw new Error("Worker did not exit after RPC EOF"); }),
			]);
			assert.equal(exit.code, 0, record.handle.stderrBuffer);
			assert.equal(manager.getWorker(workerId)?.state.status, "exited");
		}
		assert.equal(launches, 3);
		assert.equal(warnings.length, host === worker ? 0 : 1);
		if (warnings.length) assert.ok(warnings[0].includes(`host Pi ${host} is launching worker Pi ${worker}`));
	} finally {
		await manager.dispose();
	}
	await writeFile("report.txt", `${host} -> ${worker} closed`);
}

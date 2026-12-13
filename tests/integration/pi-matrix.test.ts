import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { isolatedPiEnv } from "./isolated-pi-env";
import { RpcClient } from "../../src/runtime/rpc-client";
import { spawnWorkerProcess } from "../../src/runtime/worker-process";

const endpoints = [["minimum", "1.1.0"], ["target", "1.10.0"]] as const;

async function provision(root: string, fixture: string, version: string) {
	const dir = join(root, version);
	const modules = join(dir, "node_modules");
	const source = resolve(import.meta.dirname, `../fixtures/${fixture}-consumer`);
	const { dependencies } = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
	for (const [name, pin] of Object.entries(dependencies)) {
		const installed = JSON.parse(await readFile(join(source, "node_modules", name, "package.json"), "utf8"));
		assert.equal(installed.version, pin, `Reinstall the ${fixture} fixture: ${name}`);
	}
	await mkdir(modules, { recursive: true });
	for (const name of ["@earendil-works", "typebox", "cross-spawn"]) {
		// Use the extension's own patched spawn dependency even under the minimum host.
		await symlink(resolve(name === "cross-spawn" ? "." : source, "node_modules", name), join(modules, name), "junction");
	}
	const agent = join(modules, "@earendil-works/pi-coding-agent");
	const { bin, version: installed } = JSON.parse(await readFile(join(agent, "package.json"), "utf8"));
	assert.equal(installed, version);
	for (const folder of ["src", "extensions", "prompts", "profiles"]) await cp(folder, join(dir, folder), { recursive: true });
	await cp(join(import.meta.dirname, "matrix-host.ts"), join(dir, "tests/integration/matrix-host.ts"));
	return { dir, cli: join(agent, bin.pi), version };
}

test("isolated Pi RPC host and worker matrix", { timeout: 420_000 }, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pi rpc matrix "));
	try {
		const hosts = await Promise.all(endpoints.map(([fixture, version]) => provision(root, fixture, version)));
		for (const host of hosts) for (const worker of hosts) {
			await t.test(`host ${host.version} -> worker ${worker.version}`, async () => {
				const cwd = join(root, `${host.version} to ${worker.version}`);
				await mkdir(cwd);
				const workerRoot = join(cwd, "worker");
				await mkdir(join(workerRoot, "agent"), { recursive: true });
				await writeFile(join(workerRoot, "agent/models.json"), JSON.stringify({ providers: { fixture: {
					baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", apiKey: "offline-placeholder",
					models: [{ id: "first" }, { id: "second" }],
				} } }));
				await cp(join(import.meta.dirname, "matrix-worker.mjs"), join(workerRoot, "worker fixture.mjs"));
				await writeFile(join(cwd, "pair.json"), JSON.stringify({ host: host.version, worker: worker.version, cli: worker.cli }));
				const handle = spawnWorkerProcess({ cwd, env: isolatedPiEnv(cwd), command: process.execPath,
					baseArgs: [host.cli, "--mode", "rpc", "--no-session", "--offline"], tools: [], projectTrust: "approve",
					extensionMode: "worker-minimal", workerExtensions: [join(host.dir, "tests/integration/matrix-host.ts")] });
				const rpc = new RpcClient(handle.transport);
				try {
					const state = await rpc.send<{ isStreaming: boolean }>({ type: "get_state" }, AbortSignal.timeout(95_000));
					assert.equal(state.isStreaming, false);
					const report = await readFile(join(cwd, "report.txt"), "utf8").catch(() => handle.stderrBuffer);
					assert.equal(report, `${host.version} -> ${worker.version} closed`);
				} finally {
					rpc.dispose();
					await handle.dispose();
					assert.throws(() => process.kill(handle.pid!, 0), { code: "ESRCH" });
				}
			});
		}
	} finally {
		await rm(root, { recursive: true, force: true, maxRetries: 3 });
	}
});

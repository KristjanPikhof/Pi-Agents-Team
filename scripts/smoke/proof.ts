import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { NormalizedWorkerEvent } from "../../src/runtime/event-normalizer.js";
import { probeWorkerPiVersion } from "../../src/runtime/pi-version.js";
import { WorkerManager } from "../../src/runtime/worker-manager.js";
import { spawnWorkerProcess } from "../../src/runtime/worker-process.js";

// Only fixed diagnostics may cross the smoke boundary. RPC errors can contain prompts or credentials.
class ProofFailure extends Error {}

export function smokeFailure(error: unknown) {
	console.error(error instanceof ProofFailure ? error.message : "Smoke failed: check CLI, model, credentials and RPC availability locally.");
	process.exitCode = 1;
}

export function checkCleanup(pid: number | undefined, probe = (target: number) => process.kill(target, 0)) {
	if (!pid || pid <= 1) throw new ProofFailure("Missing RPC process identity");
	// POSIX workers are detached group leaders. The group can outlive the leader.
	for (const target of [pid, -pid]) {
		try { probe(target); } catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ESRCH") continue;
			throw new ProofFailure("RPC cleanup could not be verified");
		}
		throw new ProofFailure("RPC process or descendant group survived cleanup");
	}
}

export class RunProof {
	readonly marker = `smoke-${randomUUID()}`;
	readonly goal = `Do not use tools. Return a single <final_answer> block with this exact first line inside it: headline: ${this.marker}`;
	private phases: string[] = [];
	private matched = false;

	constructor(private model: string) {}

	observe(status: string, event: NormalizedWorkerEvent) {
		if (event.type === "worker_message" && event.message.role === "assistant") {
			this.matched = `${event.message.provider}/${event.message.model}` === this.model;
		}
		if (event.type === "worker_agent_end" || event.type === "worker_settled") this.phases.push(`${event.type}:${status}`);
	}

	verify(status: string | undefined, answer: string | undefined, previous?: RunProof) {
		if (status !== "idle" || this.phases.join() !== "worker_agent_end:running,worker_settled:idle") {
			throw new ProofFailure("Expected running at agent_end then one settled idle");
		}
		if (!this.matched) throw new ProofFailure("Missing or mismatched assistant provider/model");
		if (answer?.split(/\r?\n/, 1)[0]?.trim() !== `headline: ${this.marker}` || (previous && answer.includes(previous.marker))) {
			throw new ProofFailure("Missing or stale final result marker");
		}
	}
}

export async function smoke() {
	const command = process.env.PI_AGENT_TEAM_SMOKE_PI_COMMAND;
	const model = process.env.PI_AGENT_TEAM_SMOKE_MODEL;
	if (process.platform === "win32" || !command || !isAbsolute(command) || !model || !/^[\w.-]+\/[\w./-]+$/.test(model)) {
		throw new ProofFailure("Require POSIX, absolute PI_AGENT_TEAM_SMOKE_PI_COMMAND and PI_AGENT_TEAM_SMOKE_MODEL=provider/id");
	}
	const version = await probeWorkerPiVersion({ command, cwd: process.cwd() });
	if (!version.supported || version.workerVersion !== "1.10.0") throw new ProofFailure("Expected Pi CLI 1.10.0");
	const cli = createHash("sha256").update(realpathSync(command)).digest("hex").slice(0, 12);
	const pids: (number | undefined)[] = [];
	const manager = new WorkerManager(options => {
		if (pids.length || options.command !== command || options.model !== model) throw new ProofFailure("Unexpected RPC launch");
		const handle = spawnWorkerProcess(options);
		pids.push(handle.pid);
		return handle;
	}, probeWorkerPiVersion);
	let proof = new RunProof(model);
	const off = manager.onEvent((worker, event) => proof.observe(worker.state.status, event));
	return {
		manager, command, model, first: proof,
		reuse() { return proof = new RunProof(model); },
		async close(owner: { dispose(): Promise<void> }) {
			off();
			try { await owner.dispose(); } finally { for (const pid of pids) checkCleanup(pid); }
			if (pids.length !== 1) throw new ProofFailure("Expected exactly one RPC worker");
			console.log(`Pi CLI ${version.workerVersion} (realpath hash ${cli}); provider/model ${model}; one RPC worker; PID and process group gone`);
		},
	};
}

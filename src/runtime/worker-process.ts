import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import type { Readable, Writable } from "node:stream";
import { sanitizeTerminalText } from "../ui/theme.js";
import { createDeferred } from "./deferred.js";
import { acquireWindowsWorkerJob, WINDOWS_JOB_SETUP_MS, WINDOWS_JOB_STOP_MS } from "./windows-worker-job.js";
import type { ThinkingLevel, WorkerExtensionMode, WorkerProjectTrustOverride } from "../types.js";

const require = createRequire(import.meta.url);
const crossSpawn = require("cross-spawn") as typeof nodeSpawn;

export type WorkerSpawnImplementation = "node:child_process" | "cross-spawn";

export function resolveWorkerSpawnImplementation(platform: NodeJS.Platform = process.platform): WorkerSpawnImplementation {
	return platform === "win32" ? "cross-spawn" : "node:child_process";
}

export function selectWorkerSpawn(platform: NodeJS.Platform = process.platform): typeof nodeSpawn {
	return resolveWorkerSpawnImplementation(platform) === "cross-spawn" ? crossSpawn : nodeSpawn;
}

export interface WorkerProcessOptions {
	cwd: string;
	command?: string;
	baseArgs?: string[];
	model?: string;
	thinkingLevel?: ThinkingLevel;
	tools?: string[];
	workerExtensions?: string[];
	systemPromptPath?: string;
	extensionMode?: WorkerExtensionMode;
	projectTrust?: WorkerProjectTrustOverride;
	/**
	 * When true, do NOT pass `--no-skills` to the worker Pi session. Needed when
	 * the delegated task requested `skills: [...]`: without this, Pi's skill
	 * discovery is disabled and the requested skill names have no available
	 * skill context in the worker session. Default `false` keeps the tighter
	 * worker-minimal footprint.
	 */
	allowSkills?: boolean;
	extraArgs?: string[];
	env?: NodeJS.ProcessEnv;
}

export interface ExitInfo {
	code: number | null;
	signal: NodeJS.Signals | null;
	error?: Error;
}

export interface WorkerTransport {
	pid?: number;
	stdin: Writable;
	stdout: Readable;
	stderr: Readable;
	kill(signal?: NodeJS.Signals): boolean;
	on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
	on(event: "error", listener: (error: Error) => void): this;
	on(event: string, listener: (...args: unknown[]) => void): this;
	off(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
	off(event: "error", listener: (error: Error) => void): this;
	off(event: string, listener: (...args: unknown[]) => void): this;
}

export interface WorkerProcessHandle {
	readonly transport: WorkerTransport;
	readonly pid?: number;
	readonly stderrBuffer: string;
	waitForExit(): Promise<ExitInfo>;
	kill(signal?: NodeJS.Signals): boolean;
	dispose(signal?: NodeJS.Signals): Promise<ExitInfo>;
}

export type SpawnWorkerProcess = (options: WorkerProcessOptions) => WorkerProcessHandle;

// Pi MCP stdio shutdown allows two 500 ms intervals before killing a server.
const PROCESS_EOF_GRACE_MS = 1_250;
const PROCESS_TERMINATION_GRACE_MS = 250;
const PROCESS_EXIT_WAIT_MS = 500;
const WINDOWS_TREE_KILL_TIMEOUT_MS = 500;
export const WORKER_PROCESS_DISPOSE_MAX_MS = PROCESS_EOF_GRACE_MS
	+ (process.platform === "win32" ? WINDOWS_JOB_SETUP_MS + WINDOWS_JOB_STOP_MS + WINDOWS_TREE_KILL_TIMEOUT_MS : PROCESS_TERMINATION_GRACE_MS)
	+ PROCESS_EXIT_WAIT_MS;

interface KillableProcess {
	pid?: number;
	kill(signal?: NodeJS.Signals): boolean;
}

interface TaskkillProcess extends KillableProcess {
	once(event: "error", listener: () => void): unknown;
	once(event: "close", listener: (code: number | null) => void): unknown;
}

type TaskkillSpawn = (command: string, args: string[], options: { stdio: "ignore" }) => TaskkillProcess;

function delay(ms: number): Promise<void> {
	const { promise, resolve } = createDeferred<void>();
	setTimeout(resolve, ms);
	return promise;
}

function tryKill(processHandle: KillableProcess, signal: NodeJS.Signals): void {
	try {
		processHandle.kill(signal);
	} catch {
		// The process may already have exited.
	}
}

export async function terminateWindowsWorkerTree(
	processHandle: KillableProcess,
	spawnTaskkill: TaskkillSpawn = crossSpawn as unknown as TaskkillSpawn,
	timeoutMs = WINDOWS_TREE_KILL_TIMEOUT_MS,
): Promise<void> {
	if (processHandle.pid === undefined) {
		tryKill(processHandle, "SIGKILL");
		return;
	}
	const { promise, resolve } = createDeferred<void>();
	let killer: TaskkillProcess | undefined;
	let settled = false;
	const finish = (fallback: boolean) => {
		if (settled) return;
		settled = true;
		clearTimeout(timeout);
		if (fallback) tryKill(processHandle, "SIGKILL");
		resolve();
	};
	const timeout = setTimeout(() => {
		if (killer) tryKill(killer, "SIGKILL");
		finish(true);
	}, timeoutMs);
	try {
		killer = spawnTaskkill("taskkill", ["/pid", String(processHandle.pid), "/T", "/F"], { stdio: "ignore" });
		killer.once("error", () => finish(true));
		killer.once("close", (code) => finish(code !== 0));
	} catch {
		finish(true);
	}
	await promise;
}

function signalPosixProcessGroup(processHandle: KillableProcess, signal: NodeJS.Signals): boolean {
	if (processHandle.pid === undefined) return processHandle.kill(signal);
	try {
		process.kill(-processHandle.pid, signal);
		return true;
	} catch {
		return processHandle.kill(signal);
	}
}

async function waitForExitBounded(exitPromise: Promise<ExitInfo>, timeoutMs: number): Promise<ExitInfo | undefined> {
	const timeout = createDeferred<undefined>();
	const timer = setTimeout(() => timeout.resolve(undefined), timeoutMs);
	try {
		return await Promise.race([exitPromise, timeout.promise]);
	} finally {
		clearTimeout(timer);
	}
}

const STDERR_BYTES = 8 * 1024;

function byteTail(bytes: Buffer): Buffer {
	let start = Math.max(0, bytes.length - STDERR_BYTES);
	while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
	return bytes.subarray(start);
}

class NodeWorkerProcessHandle extends EventEmitter implements WorkerProcessHandle {
	private stderr: Buffer = Buffer.alloc(0);
	private readonly exitPromise: Promise<ExitInfo>;
	private disposePromise?: Promise<ExitInfo>;
	private exited = false;
	private readonly spawnedBy = Date.now();

	constructor(
		readonly transport: WorkerTransport,
		private readonly platform: NodeJS.Platform = process.platform,
	) {
		super();
		this.transport.stderr.on("data", (chunk) => {
			this.appendStderr(chunk);
		});
		this.transport.stdin.on("error", () => {
			// Child process launch failures are reported through the process "error" event below.
		});
		const { promise, resolve } = createDeferred<ExitInfo>();
		this.exitPromise = promise;
		this.transport.on("exit", (code, signal) => {
			this.exited = true;
			resolve({ code, signal });
		});
		this.transport.on("error", (error) => {
			this.appendStderr(`${error.message}\n`);
			resolve({ code: null, signal: null, error });
		});
	}

	get pid(): number | undefined {
		return this.transport.pid;
	}

	private appendStderr(chunk: Buffer | string): void {
		const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
		// Copy the retained slice so a large write cannot pin its backing store.
		this.stderr = Buffer.from(byteTail(bytes.length >= STDERR_BYTES ? bytes : Buffer.concat([this.stderr, bytes])));
	}

	get stderrBuffer(): string {
		// Decode after concatenation: UTF-8 and terminal sequences can straddle writes.
		return byteTail(Buffer.from(sanitizeTerminalText(this.stderr.toString()))).toString();
	}

	waitForExit(): Promise<ExitInfo> {
		return this.exitPromise;
	}

	kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
		return this.platform === "win32"
			? this.transport.kill(signal)
			: signalPosixProcessGroup(this.transport, signal);
	}

	dispose(signal?: NodeJS.Signals): Promise<ExitInfo> {
		if (!this.disposePromise) this.disposePromise = this.disposeProcess(signal);
		return this.disposePromise;
	}

	private hasProcessGroup(): boolean {
		if (!this.pid) return false;
		try {
			process.kill(-this.pid, 0);
			return true;
		} catch {
			return false;
		}
	}

	private async disposeProcess(signal?: NodeJS.Signals): Promise<ExitInfo> {
		if (this.platform === "win32") {
			if (this.exited) return this.exitPromise;
			const finishJob = !signal && this.pid ? await acquireWindowsWorkerJob(this.pid, this.spawnedBy) : undefined;
			if (finishJob) {
				// Never act on a job acquired after the original root disappeared.
				if (this.exited) {
					await finishJob(false);
					return this.exitPromise;
				}
				this.transport.stdin.end();
				await delay(PROCESS_EOF_GRACE_MS);
				if (!await finishJob(true)) {
					if (this.exited) throw new Error("Windows worker job cleanup failed after wrapper exit");
					await terminateWindowsWorkerTree(this.transport);
				}
			} else if (!this.exited) {
				await terminateWindowsWorkerTree(this.transport);
			}
		} else {
			if (!signal) {
				const deadline = performance.now() + PROCESS_EOF_GRACE_MS;
				this.transport.stdin.end();
				const exit = await waitForExitBounded(this.exitPromise, PROCESS_EOF_GRACE_MS);
				if (exit) {
					// EOF can close a wrapper well before its children finish cleaning up.
					while (this.hasProcessGroup()) {
						const remaining = deadline - performance.now();
						if (remaining <= 0) break;
						await delay(Math.min(50, remaining));
					}
					if (!this.hasProcessGroup()) return exit;
				}
			}
			this.kill(signal);
			await delay(PROCESS_TERMINATION_GRACE_MS);
			this.kill("SIGKILL");
		}
		return (await waitForExitBounded(this.exitPromise, PROCESS_EXIT_WAIT_MS))
			?? { code: null, signal: "SIGKILL" };
	}
}

export function buildWorkerProcessArgs(options: WorkerProcessOptions): string[] {
	const args = [...(options.baseArgs ?? ["--mode", "rpc", "--no-session"])];

	if (options.projectTrust === "approve") args.push("--approve");
	if (options.projectTrust === "no-approve") {
		if ([...args, ...options.extraArgs ?? []].some(arg => arg === "--" || arg === "-a" || arg === "--approve")) {
			throw new Error("Configured worker arguments conflict with --no-approve.");
		}
		args.push("--no-approve");
	}
	if (options.model) args.push("--model", options.model);
	if (options.thinkingLevel) args.push("--thinking", options.thinkingLevel);
	if (options.tools) {
		const tools = options.tools;
		if (tools.length > 0) {
			args.push("--tools", tools.join(","));
			// Pi preserves MCP tools unless --tools explicitly selects MCP names.
			const excludedMcpTools = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]
				.filter((tool) => !tools.includes(tool));
			if (!tools.some((tool) => tool.startsWith("mcp__"))) excludedMcpTools.unshift("mcp__*");
			if (excludedMcpTools.length > 0) args.push("--exclude-tools", excludedMcpTools.join(","));
		} else {
			args.push("--no-tools");
		}
	}
	if (options.systemPromptPath) args.push("--append-system-prompt", options.systemPromptPath);
	if (options.extensionMode && options.extensionMode !== "inherit") {
		args.push("--no-extensions");
		if (options.extensionMode === "worker-minimal") {
			for (const source of options.workerExtensions ?? []) args.push("--extension", source);
		}
		args.push("--no-prompt-templates", "--no-themes", "--no-context-files");
		if (!options.allowSkills) args.push("--no-skills");
	}
	if (options.extraArgs) args.push(...options.extraArgs);

	return args;
}

export function spawnWorkerProcess(options: WorkerProcessOptions): WorkerProcessHandle {
	const command = options.command ?? "pi";
	const args = buildWorkerProcessArgs(options);
	const spawn = selectWorkerSpawn();
	const child = spawn(command, args, {
		cwd: options.cwd,
		env: options.env,
		stdio: ["pipe", "pipe", "pipe"],
		...(process.platform === "win32" ? {} : { detached: true }),
	}) as ChildProcessWithoutNullStreams;

	return new NodeWorkerProcessHandle(child as unknown as WorkerTransport);
}

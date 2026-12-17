import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import type { CheckObservation } from "../types.js";

/** Host-only callback. The operator supplies the executable and arguments, not the report or brief. */
export type ApproveCheck = (request: Readonly<{
	workerId: string; taskId: string; runId: string; cwd: string; required: string;
}>) => Promise<readonly string[] | undefined>;

export async function observeLocalCheck(
	request: Parameters<ApproveCheck>[0], approve: ApproveCheck, stillCurrent: () => boolean, signal?: AbortSignal,
): Promise<CheckObservation> {
	const cancelled = { status: "cancelled" } as const;
	if (signal?.aborted) return cancelled;
	const approved = await approve(Object.freeze({ ...request }));
	if (signal?.aborted) return cancelled;
	if (!approved) return { status: "not-run" };
	const [file, ...args] = approved;
	if (!file || !isAbsolute(file) || !stillCurrent()) return { status: "not-run" };
	return new Promise(resolve => {
		const group = process.platform !== "win32";
		const child = spawn(file, args, { cwd: request.cwd, shell: false, stdio: "ignore", windowsHide: true, detached: group });
		let stopped = false;
		const stop = () => {
			if (stopped) return;
			stopped = true;
			if (group && child.pid) {
				try {
					process.kill(-child.pid, "SIGKILL");
					return;
				} catch {
					// The group may already be gone.
				}
			}
			child.kill("SIGKILL");
		};
		const timeout = setTimeout(stop, 300_000);
		signal?.addEventListener("abort", stop, { once: true });
		child.once("error", () => { stopped = true; });
		child.once("close", code => {
			clearTimeout(timeout);
			signal?.removeEventListener("abort", stop);
			if (signal?.aborted) resolve(cancelled);
			else if (stopped || code === null) resolve({ status: "fail" });
			else resolve({ status: code === 0 ? "pass" : "fail", exitCode: code });
		});
	});
}

import { spawn } from "node:child_process";
import { join } from "node:path";
import { createDeferred } from "./deferred.js";

export const WINDOWS_JOB_SETUP_MS = 2_500;
export const WINDOWS_JOB_STOP_MS = 500;

// Assign the live root first so later children inherit the job. Existing children
// need explicit assignment. Pin each process handle and check the snapshot's
// creation time before assignment; never terminate an orphan by numeric PID.
const script = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class WorkerJob {
    [DllImport("kernel32.dll")] public static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll")] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] public static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
    [DllImport("kernel32.dll")] public static extern bool TerminateJobObject(IntPtr job, uint code);
}
'@
$job = [WorkerJob]::CreateJobObject([IntPtr]::Zero, $null)
$root = [Diagnostics.Process]::GetProcessById([int]$env:PI_WORKER_JOB_PID)
$rootHandle = $root.Handle
$spawnedBy = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$env:PI_WORKER_SPAWNED_BY + 1)
if ($root.HasExited -or $root.StartTime.ToUniversalTime() -gt $spawnedBy.UtcDateTime) { exit 1 }
if (![WorkerJob]::AssignProcessToJobObject($job, $rootHandle)) { exit 1 }
$tree = @{}
$tree[$root.Id] = $root
do {
    # Assignment is not retroactive. Refresh after every growing pass to catch
    # descendants born between enumeration and assignment of their parent.
    $before = $tree.Count
    $snapshotStart = [DateTime]::UtcNow
    $rows = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId
    foreach ($row in $rows) {
        $id = [int]$row.ProcessId
        $parent = $tree[[int]$row.ParentProcessId]
        if (!$parent -or $tree.ContainsKey($id)) { continue }
        if ($parent.HasExited) { exit 1 }
        $child = [Diagnostics.Process]::GetProcessById($id)
        $handle = $child.Handle
        if ($child.HasExited -or $child.StartTime -lt $parent.StartTime) { exit 1 }
        $member = $false
        if (![WorkerJob]::IsProcessInJob($handle, $job, [ref]$member)) { exit 1 }
        if (!$member) {
            if ($child.StartTime.ToUniversalTime() -gt $snapshotStart) { exit 1 }
            if (![WorkerJob]::AssignProcessToJobObject($job, $handle)) { exit 1 }
        }
        $tree[$id] = $child
    }
    foreach ($owned in $tree.Values) {
        if ($owned.HasExited) { exit 1 }
    }
} while ($tree.Count -gt $before)
[Console]::WriteLine('ready')
if ([Console]::ReadLine() -eq 'stop' -and [WorkerJob]::TerminateJobObject($job, 1)) { exit 0 }
exit 1`;

/** No EOF until the helper confirms ownership. On setup failure the caller can still use taskkill on the live root. */
export async function acquireWindowsWorkerJob(pid: number, spawnedBy: number): Promise<((terminate: boolean) => Promise<boolean>) | undefined> {
	const root = process.env.SystemRoot;
	if (!root) return undefined;
	const helper = spawn(join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), [
		"-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
	], { env: { ...process.env, PI_WORKER_JOB_PID: String(pid), PI_WORKER_SPAWNED_BY: String(spawnedBy) }, windowsHide: true });
	const ready = createDeferred<boolean>();
	const stopped = createDeferred<boolean>();
	const failed = () => { ready.resolve(false); stopped.resolve(false); };
	helper.on("error", failed);
	helper.stdin.on("error", failed);
	helper.stderr.resume();
	helper.stdout.once("data", chunk => ready.resolve(chunk.toString().trim() === "ready"));
	helper.once("exit", code => { ready.resolve(false); stopped.resolve(code === 0); });
	async function bounded(result: Promise<boolean>, ms: number): Promise<boolean> {
		const timer = setTimeout(failed, ms);
		const ok = await result;
		clearTimeout(timer);
		if (!ok) helper.kill("SIGKILL");
		return ok;
	}
	if (!await bounded(ready.promise, WINDOWS_JOB_SETUP_MS)) return undefined;
	return (terminate) => {
		helper.stdin.end(terminate ? "stop\n" : "release\n");
		return bounded(stopped.promise, WINDOWS_JOB_STOP_MS);
	};
}

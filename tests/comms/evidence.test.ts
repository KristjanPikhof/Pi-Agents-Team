import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { observeLocalCheck } from "../../src/control-plane/local-check.js";

const request = { cwd: process.cwd(), workerId: "w", taskId: "t", runId: "r", required: "npm test" };

test("only explicit operator argv supplies exit metadata, never success text", async () => {
	for (const code of [0, 3]) {
		const outcome = await observeLocalCheck(request, async input => {
			assert.deepEqual(input, request);
			return [process.execPath, "-e", `console.log('PASS'); process.exitCode = ${code}`];
		}, () => true);
		assert.deepEqual(outcome, { status: code ? "fail" : "pass", exitCode: code });
	}
});

for (const reason of ["abort", "timeout"]) {
	test(`POSIX ${reason} stops a check's subprocess`, { skip: process.platform === "win32" }, async t => {
		const dir = mkdtempSync(join(tmpdir(), "check-tree-"));
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const pidFile = join(dir, "pid");
		const controller = new AbortController();
		t.after(() => controller.abort());
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const script = `require('node:child_process').spawn(process.execPath, ['-e',
			"const fs=require('node:fs'); fs.writeFileSync('tmp', String(process.pid)); fs.renameSync('tmp','pid'); setInterval(()=>{},1000)"]);`;
		const pending = observeLocalCheck({ ...request, cwd: dir }, async () => [process.execPath, "-e", script], () => true, controller.signal);
		for (let i = 0; i < 250 && !existsSync(pidFile); i++) await delay(20);
		const pid = Number(readFileSync(pidFile, "utf8"));
		assert.ok(pid > 1);
		const alive = () => {
			try { process.kill(pid, 0); return true; } catch { return false; }
		};
		t.after(() => { if (alive()) process.kill(pid, "SIGKILL"); });
		if (reason === "abort") controller.abort();
		else t.mock.timers.tick(300_000);
		assert.equal((await pending).status, reason === "abort" ? "cancelled" : "fail");
		for (let i = 0; i < 50 && alive(); i++) await delay(20);
		assert.equal(alive(), false);
	});
}

test("declined, stale, unavailable and aborted checks cannot pass", async () => {
	const current = () => true;
	assert.deepEqual(await observeLocalCheck(request, async () => undefined, current), { status: "not-run" });
	assert.deepEqual(await observeLocalCheck(request, async () => [process.execPath], () => false), { status: "not-run" });
	assert.deepEqual(await observeLocalCheck(request, async () => [process.execPath + "-missing"], current), { status: "fail" });
	const abort = new AbortController();
	const pending = observeLocalCheck(request, async () => [process.execPath, "-e", "setTimeout(()=>{},10000)"], current, abort.signal);
	await new Promise(resolve => setImmediate(resolve));
	abort.abort();
	assert.deepEqual(await pending, { status: "cancelled" });
});

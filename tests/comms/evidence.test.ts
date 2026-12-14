import assert from "node:assert/strict";
import test from "node:test";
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

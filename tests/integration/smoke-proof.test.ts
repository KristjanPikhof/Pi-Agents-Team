import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkCleanup, RunProof } from "../../scripts/smoke/proof.js";

test("smoke rejects early idle, reversed or duplicate settlement and wrong provider", () => {
	for (const variant of ["early", "reversed", "duplicate", "provider"]) {
		const run = new RunProof("fixture/offline");
		run.observe("running", { type: "worker_message", timestamp: 0, message: {
			role: "assistant", provider: variant === "provider" ? "other" : "fixture", model: "offline",
		} });
		const settle = () => run.observe("idle", { type: "worker_settled", timestamp: 0, aborted: false });
		if (variant === "reversed") settle();
		run.observe(variant === "early" ? "idle" : "running", { type: "worker_agent_end", timestamp: 0 });
		if (variant !== "reversed") settle();
		if (variant === "duplicate") settle();
		assert.throws(() => run.verify("idle", `headline: ${run.marker}`), variant === "provider" ? /provider/ : /settled idle/);
	}
});

test("smoke rejects a surviving process group after leader exit and inconclusive probes", () => {
	const gone = () => { throw Object.assign(new Error(), { code: "ESRCH" }); };
	assert.throws(() => checkCleanup(42, pid => pid === 42 ? gone() : true), /descendant/);
	assert.throws(() => checkCleanup(42, () => { throw Object.assign(new Error(), { code: "EPERM" }); }), /verified/);
	assert.throws(() => checkCleanup(undefined), /identity/);
	checkCleanup(42, gone);
});

test("offline CLI proves both smoke entrypoints and fails stale reuse without exposing output", { skip: process.platform === "win32" }, t => {
	const cwd = mkdtempSync(join(tmpdir(), "private-path "));
	t.after(() => rmSync(cwd, { force: true, recursive: true }));
	const command = join(cwd, "pi");
	copyFileSync(new URL("./smoke-cli.mjs", import.meta.url), command);
	chmodSync(command, 0o755);
	for (const [script, stale] of [["runtime-worker", false], ["team-flow", false], ["team-flow", true]] as const) {
		const result = spawnSync(process.execPath, ["--import", "tsx", `scripts/smoke/${script}.ts`], {
			env: { ...process.env, PI_AGENT_TEAM_SMOKE_PI_COMMAND: command, PI_AGENT_TEAM_SMOKE_MODEL: "fixture/offline", FIXTURE_STALE: stale ? "yes" : "no" },
			timeout: 20000, encoding: "utf8",
		});
		const output = result.stdout + result.stderr;
		assert.equal(result.status, stale ? 1 : 0, output);
		assert.match(output, /1\.10\.0.*fixture\/offline.*one RPC worker.*group gone/);
		assert.match(output, stale ? /stale final result/ : /settled idle/);
		assert.doesNotMatch(output, /private-path|private-output|smoke-[a-f0-9]{8}/);
	}
});

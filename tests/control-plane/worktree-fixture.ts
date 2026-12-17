import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export function fixture(t: TestContext) {
	const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "team isolated ")));
	const git = (path: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd: path, encoding: "utf8" }).trim();
	git(cwd, "init", "-q");
	writeFileSync(join(cwd, "a"), "base\n");
	git(cwd, "add", "a");
	git(cwd, "commit", "-qm", "base");
	t.after(() => rmSync(cwd, { force: true, recursive: true }));
	return { cwd, git, context: { cwd, projectTrusted: true, projectTrustRoot: cwd, allowWorkerPathsOutsideProject: true } };
}

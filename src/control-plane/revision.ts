import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, readlinkSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DelegatedTaskInput } from "../types.js";

function requireValid(value: unknown): asserts value {
	if (!value) throw new Error("Unavailable verification revision");
}

/** No diff drivers, clean filters, index refresh, or reliance on Git's stat cache. */
export function fingerprintRevision(task: DelegatedTaskInput): string | undefined {
	try {
		const roots = task.pathScope?.roots;
		requireValid(roots?.length && isAbsolute(task.cwd));
		const cwd = realpathSync.native(task.cwd);
		const git = (...args: string[]) => {
			const output = execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
				cwd, timeout: 5000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
			});
			return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(output);
		};
		requireValid(!process.env.GIT_DIR && !process.env.GIT_WORK_TREE && !process.env.GIT_INDEX_FILE);
		const [top, gitDir, head, end] = git("rev-parse", "--show-toplevel", "--absolute-git-dir", "HEAD").split("\n");
		requireValid(top && gitDir && head && /^[a-f0-9]{40,64}$/.test(head) && end === "");
		const repo = realpathSync.native(top);
		const hash = createHash("sha256");
		const add = (...parts: unknown[]) => hash.update(JSON.stringify(parts) + "\n");
		add(task.taskId, task.cwd, roots, head);
		for (const path of [repo, cwd, realpathSync.native(gitDir)]) {
			const stat = lstatSync(path, { bigint: true });
			add(path, String(stat.dev), String(stat.ino));
		}
		const inside = (path: string) => {
			const suffix = relative(repo, path);
			requireValid(!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`));
			requireValid(!suffix.split(sep).some(part => part.toLowerCase() === ".git"));
		};
		inside(cwd);
		const chunk = Buffer.allocUnsafe(64 * 1024);
		const seen = new Set<string>();
		let remaining = 256 * 1024 * 1024;
		const visit = (path: string, depth = 0): void => {
			inside(path);
			if (seen.has(path)) return;
			requireValid(depth <= 128 && seen.size < 50000);
			seen.add(path);
			const stat = lstatSync(path, { throwIfNoEntry: false });
			if (!stat) {
				add(path, "absent");
				return;
			}
			const physical = realpathSync.native(path);
			inside(physical);
			add(path, physical, stat.mode);
			if (stat.isSymbolicLink()) {
				add(readlinkSync(path, { encoding: "buffer" }).toString("base64"));
				visit(physical, depth + 1);
			} else if (stat.isDirectory()) {
				const dir = opendirSync(path);
				const names: string[] = [];
				try {
					for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
						const name = entry.name;
						requireValid(!name.includes("\uFFFD"));
						if (name === ".git" && physical === repo) continue;
						requireValid(names.length < 50000);
						names.push(name);
					}
				} finally {
					dir.closeSync();
				}
				for (const name of names.sort()) visit(join(path, name), depth + 1);
			} else {
				requireValid(stat.isFile() && stat.size <= remaining && stat.size <= 32 * 1024 * 1024);
				remaining -= stat.size;
				const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
				try {
					const opened = fstatSync(fd);
					requireValid(opened.isFile() && stat.ino === opened.ino && stat.dev === opened.dev && opened.size === stat.size);
					const content = createHash("sha256");
					let size = 0;
					for (let n = readSync(fd, chunk); n; n = readSync(fd, chunk)) {
						size += n;
						requireValid(size <= stat.size);
						content.update(chunk.subarray(0, n));
					}
					requireValid(size === stat.size && fstatSync(fd).ctimeMs === stat.ctimeMs);
					add(content.digest("hex"));
				} finally {
					closeSync(fd);
				}
			}
		};
		const index = git("-C", repo, "ls-files", "--stage", "-z");
		add(index);
		for (const row of index.split("\0")) {
			if (!row) continue;
			requireValid(/^(100644|100755|120000) [a-f0-9]+ 0\t/.test(row));
			visit(join(repo, row.slice(row.indexOf("\t") + 1)));
		}
		for (const name of git("-C", repo, "ls-tree", "-rz", "--name-only", "HEAD").split("\0")) {
			if (name) visit(join(repo, name));
		}
		for (const root of roots) {
			const path = resolve(task.cwd, root);
			const suffix = relative(task.cwd, path);
			requireValid(!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`));
			let ancestor = cwd;
			for (const part of suffix.split(sep).slice(0, -1)) {
				ancestor = join(ancestor, part);
				const entry = lstatSync(ancestor, { throwIfNoEntry: false });
				if (!entry) break;
				const target = realpathSync.native(ancestor);
				inside(target);
				add(ancestor, target, entry.isSymbolicLink() ? readlinkSync(ancestor) : undefined);
			}
			visit(resolve(cwd, suffix));
		}
		return hash.digest("hex");
	} catch {
		return undefined;
	}
}

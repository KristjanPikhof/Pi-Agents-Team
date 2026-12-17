import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readFileSync, readSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DelegatedTaskInput } from "../types.js";

function requireValid(value: unknown): asserts value {
	if (!value) throw new Error("Unavailable verification revision");
}

function identity(...paths: string[]): string {
	return JSON.stringify(paths.map(path => {
		const stat = lstatSync(path, { bigint: true });
		requireValid(stat.isDirectory());
		return [path, String(stat.dev), String(stat.ino)];
	}));
}

/** Pin the actual launch directories without invoking Git on ordinary delegations. */
export function launchWorkspace(path: string): string | undefined {
	try {
		const cwd = realpathSync.native(path);
		for (let repo = cwd; ; repo = dirname(repo)) {
			const marker = join(repo, ".git");
			const stat = lstatSync(marker, { throwIfNoEntry: false });
			if (stat) {
				if (stat.isDirectory()) return identity(repo, cwd, marker);
				requireValid(stat.isFile() && stat.size <= 4096);
				const target = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(readFileSync(marker, "utf8"))?.[1];
				requireValid(target);
				return identity(repo, cwd, realpathSync.native(resolve(repo, target)));
			}
			if (dirname(repo) === repo) return undefined;
		}
	} catch {
		return undefined;
	}
}

// A listing (or --batch-check) alone doesn't establish that each object can be read.
function verifyObjects(objects: Map<string, string>, data: Buffer): void {
	let offset = 0;
	for (const [oid, type] of objects) {
		const end = data.indexOf(10, offset);
		requireValid(end >= offset && end - offset < 100);
		const [id, kind, length] = data.toString("ascii", offset, end).split(" ");
		const size = Number(length);
		requireValid(id === oid && kind === type && Number.isSafeInteger(size) && size >= 0);
		offset = end + 1 + size;
		requireValid(data[offset] === 10);
		const digest = createHash(oid.length === 40 ? "sha1" : "sha256")
			.update(`${type} ${size}\0`).update(data.subarray(end + 1, offset)).digest("hex");
		requireValid(digest === oid);
		offset++;
	}
	requireValid(offset === data.length);
}

/** No diff drivers, clean filters, index refresh, or reliance on Git's stat cache. */
export function fingerprintRevision(task: DelegatedTaskInput, workspace = launchWorkspace(task.cwd),
	onFile?: (path: string, digest: string, bytes?: Buffer) => void): string | undefined {
	try {
		const roots = task.pathScope?.roots;
		requireValid(roots?.length && isAbsolute(task.cwd));
		const cwd = realpathSync.native(task.cwd);
		requireValid(workspace && launchWorkspace(task.cwd) === workspace);
		const runGit = (args: string[], input?: string) => execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
			cwd, input, timeout: 5000, maxBuffer: (input ? 64 : 8) * 1024 * 1024, stdio: ["pipe", "pipe", "ignore"],
			env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_NO_REPLACE_OBJECTS: "1" },
		});
		const git = (...args: string[]) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(runGit(args));
		requireValid(!process.env.GIT_DIR && !process.env.GIT_WORK_TREE && !process.env.GIT_INDEX_FILE);
		const [top, gitDir, head, tree, end] = git("rev-parse", "--show-toplevel", "--absolute-git-dir", "HEAD", "HEAD^{tree}").split("\n");
		requireValid(top && gitDir && head && tree && /^[a-f0-9]{40,64}$/.test(head) && end === "");
		const objects = new Map([[head, "commit"], [tree, "tree"]]);
		const repo = realpathSync.native(top);
		const hash = createHash("sha256");
		const add = (...parts: unknown[]) => hash.update(JSON.stringify(parts) + "\n");
		requireValid(identity(repo, cwd, realpathSync.native(gitDir)) === workspace);
		add(task.taskId, task.cwd, roots, head, workspace);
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
				const target = readlinkSync(path, { encoding: "buffer" }).toString("base64");
				add(target);
				onFile?.(path, `link:${target}`);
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
					let reads = 0;
					for (let n = readSync(fd, chunk); n; n = readSync(fd, chunk)) {
						reads++;
						size += n;
						requireValid(size <= stat.size);
						content.update(chunk.subarray(0, n));
					}
					requireValid(size === stat.size && fstatSync(fd).ctimeMs === stat.ctimeMs);
					const digest = content.digest("hex");
					add(digest);
					// The visitor must copy before returning. Only expose complete bytes from
					// the very same read as the digest, never reopen a potentially moved path.
					onFile?.(physical, `${stat.mode}:${digest}`, reads <= 1 ? chunk.subarray(0, size) : undefined);
				} finally {
					closeSync(fd);
				}
			}
		};
		const index = git("-C", repo, "ls-files", "--stage", "-z");
		add(index);
		for (const row of index.split("\0")) {
			if (!row) continue;
			const oid = /^(?:100644|100755|120000) ([a-f0-9]+) 0\t/.exec(row)?.[1];
			requireValid(oid);
			objects.set(oid, "blob");
			visit(join(repo, row.slice(row.indexOf("\t") + 1)));
		}
		for (const row of git("-C", repo, "ls-tree", "-rtz", tree).split("\0")) {
			if (!row) continue;
			const match = /^\d+ (blob|tree) ([a-f0-9]+)\t/.exec(row);
			requireValid(match?.[1] && match[2]);
			objects.set(match[2], match[1]);
			if (match[1] === "blob") visit(join(repo, row.slice(match[0].length)));
		}
		verifyObjects(objects, runGit(["cat-file", "--batch"], [...objects.keys()].join("\n") + "\n"));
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

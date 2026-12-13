import { closeSync, fstatSync, ftruncateSync, openSync, readSync, statSync } from "node:fs";
import type { TeamPersistenceRecord } from "../types.js";

const MAX_APPEND_BYTES = 32 * 1024;

function readBytes(fd: number, offset: number, length: number): Buffer {
	const bytes = Buffer.allocUnsafe(length);
	if (readSync(fd, bytes, 0, length, offset) !== length) throw new Error("Short session read");
	return bytes;
}

// Pin the actual file through append and repair. Pi can defer creation until
// the first conversation; never remove a file that appeared during the call.
export function captureSessionFileBoundary(path: string) {
	let fd: number;
	try {
		fd = openSync(path, "r+");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path, fd: undefined };
		throw error;
	}
	try {
		const stat = fstatSync(fd, { bigint: true });
		const size = Number(stat.size);
		const offset = Math.max(0, size - 4096);
		const tail = readBytes(fd, offset, size - offset);
		if (!stat.isFile() || tail.at(-1) !== 10) throw new Error("Invalid session boundary");
		return { path, fd, stat, size, offset, tail };
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

type Boundary = ReturnType<typeof captureSessionFileBoundary>;
type Outcome = "unchanged" | "repaired" | "complete" | "phantom" | "uncertain";

function containsEntry(bytes: Buffer, id: string): boolean {
	return bytes.toString("utf8").split("\n").some((line) => {
		try {
			return JSON.parse(line)?.id === id;
		} catch {
			return false; // A fragment cannot supply a durable parent on reopen.
		}
	});
}

// Both Pi versions serialize customType and data before the generated fields.
// A rolled-back manager no longer knows the generated ID or timestamp. Match
// their wire format, but require the exact payload prefix through recordId.
function classify(bytes: Buffer, customType: string, record: TeamPersistenceRecord, parentId: string | null, indexed: unknown): Outcome {
	const payload = JSON.stringify({ type: "custom", customType, data: record }).slice(0, -1);
	const marker = `"recordId":${JSON.stringify(record.recordId)}`;
	const markerAt = payload.indexOf(marker);
	if (markerAt < 0 || bytes.length < Buffer.byteLength(payload.slice(0, markerAt + marker.length))) return "uncertain";
	let line: Buffer;
	if (indexed) {
		const serialized = JSON.stringify(indexed);
		if (!serialized.startsWith(payload + ',"id":"')) return "uncertain";
		line = Buffer.from(serialized + "\n");
	} else {
		const start = Buffer.from(payload + ',"id":"');
		const suffix = bytes.subarray(start.length).toString("latin1");
		const id = suffix.slice(0, 8).padEnd(8, "0");
		if (!/^[a-f0-9]{8}$/.test(id)) return "uncertain";
		const middle = `${id}","parentId":${JSON.stringify(parentId)},"timestamp":"`;
		const timestamp = suffix.slice(Buffer.byteLength(middle), Buffer.byteLength(middle) + 24);
		const template = "0000-00-00T00:00:00.000Z";
		const padded = timestamp + template.slice(timestamp.length);
		if (padded.replace(/\d/g, "0") !== template) return "uncertain";
		if (timestamp.length === 24 && new Date(timestamp).toISOString() !== timestamp) return "uncertain";
		line = Buffer.concat([start, Buffer.from(`${middle}${padded}"}\n`)]);
	}
	if (bytes.equals(line)) return "complete";
	// A whole JSON object without its newline is not safe to discard.
	return bytes.length < line.length - 1 && bytes.equals(line.subarray(0, bytes.length)) ? "repaired" : "uncertain";
}

export function recoverSessionAppend(boundary: Boundary, customType: string, record: TeamPersistenceRecord, parentId: string | null, indexed: { id?: string } | undefined): Outcome {
	const { fd, path } = boundary;
	const current = statSync(path, { bigint: true, throwIfNoEntry: false });
	if (fd === undefined) return current ? "uncertain" : "unchanged";
	const { stat, size, offset, tail } = boundary;
	if (!current || current.dev !== stat.dev || current.ino !== stat.ino) return "uncertain";
	const delta = Number(current.size) - size;
	if (delta < 0 || delta > MAX_APPEND_BYTES || !tail.equals(readBytes(fd, offset, tail.length))) return "uncertain";
	if (!delta) return current.ctimeNs === stat.ctimeNs && current.mtimeNs === stat.mtimeNs ? "unchanged" : "uncertain";
	const bytes = readBytes(fd, size, delta);
	const outcome = classify(bytes, customType, record, parentId, indexed);
	const latest = fstatSync(fd, { bigint: true });
	if (latest.size !== current.size || latest.ctimeNs !== current.ctimeNs) return "uncertain";
	// The entire delta is known, but may be unrelated. Absence of the indexed
	// child permits leaf rollback only, never a change to these bytes.
	if (outcome === "uncertain" && indexed?.id && !containsEntry(bytes, indexed.id)) return "phantom";
	if (outcome === "repaired") {
		ftruncateSync(fd, size);
		if (fstatSync(fd).size !== size || !tail.equals(readBytes(fd, offset, tail.length))) return "uncertain";
	}
	return outcome;
}

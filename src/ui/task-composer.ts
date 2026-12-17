import { relative, resolve } from "node:path";
import { matchesKey, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { validateBrief, WriteConflictError, type DelegateTaskRequest, type PlanContext } from "../control-plane/team-manager.js";
import type { WriteOwner } from "../control-plane/task-registry.js";
import { physicalPath, resolveScopeRoot, writeRootKind } from "../safety/path-scope.js";
import type { TaskBrief, TeamProfileSpec } from "../types.js";
import type { previewIsolatedTask } from "./isolated-task.js";
import { TaskEditor } from "./task-editor.js";
import { sanitizeTerminalText, type ThemedPalette } from "./theme.js";

type Isolation = ReturnType<typeof previewIsolatedTask>;
interface Actions {
	context(): PlanContext;
	models?(request: DelegateTaskRequest): string;
	isolate(request: TaskBrief, context: PlanContext): Isolation;
	launch(request: DelegateTaskRequest, context: PlanContext, isolation?: Isolation): Promise<void>;
	cancel(): void;
}
interface Preview {
	request: TaskBrief;
	suggested: boolean;
	models?: string;
	isolation?: Isolation;
	paths: string[];
}

const clean = (text: string) => sanitizeTerminalText(text).replace(/[\n\u2028-\u202e\u2066-\u2069]/g, " ");
// JSON escapes preserve spaces even when a path wraps at a word boundary.
const quote = (path: string) => JSON.stringify(path).replace(/[\s\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g,
	c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

// Pin what the operator saw, including symlink targets and file-to-directory changes.
function editPaths({ cwd, pathScope }: TaskBrief, isolation?: Isolation) {
	if (!pathScope?.allowWrite) return [];
	return pathScope.roots.map(root => {
		const path = resolveScopeRoot(cwd, root);
		const target = physicalPath(path);
		const kind = writeRootKind(path);
		const display = root.startsWith("~") ? path : isolation || root.split(/[\\/]/).includes("..") ? relative(cwd, path) || "." : root;
		return `${kind}: ${quote(display)}${path !== target ? ` → ${quote(target)}` : ""}`;
	});
}

export class TaskComposer {
	private editor: TaskEditor;
	private preview?: Preview;
	private mode: "preview" | "conflict" | "override" | "sending" = "preview";
	private offset = 0;
	private seen = 0;
	private width = 0;
	private canConfirm = false;
	private notice = "";
	private conflict?: WriteConflictError;
	private paste?: string;

	constructor(roles: TeamProfileSpec[], cwd: string, private actions: Actions) {
		this.editor = new TaskEditor(roles, cwd);
	}

	private resetView() {
		this.offset = this.seen = 0;
		this.canConfirm = false;
	}

	private prepare() {
		try {
			const { request, suggested } = this.editor.brief();
			validateBrief(request);
			const context = this.actions.context();
			const models = this.actions.models?.({ ...context, ...request });
			const isolation = this.editor.isolated ? this.actions.isolate(request, context) : undefined;
			this.preview = { request, suggested, models, isolation, paths: editPaths(request, isolation) };
			this.mode = "preview";
			this.notice = this.editor.notice = "";
			this.resetView();
		} catch (error) { this.editor.notice = error instanceof Error ? error.message : String(error); }
	}

	private async submit(preview: Preview) {
		const writeScopeOverride = this.mode === "override" ? this.conflict?.token : undefined;
		this.mode = "sending";
		this.resetView();
		this.notice = "";
		try {
			const { request, isolation } = preview;
			const context = this.actions.context();
			const current = { ...context, ...request, writeScopeOverride };
			if (this.actions.models?.(current) !== preview.models) throw new Error("Model changed. Preview again.");
			if (JSON.stringify(editPaths(request, isolation)) !== JSON.stringify(preview.paths)) throw new Error("Edit paths changed. Preview again.");
			await this.actions.launch(current, context, isolation);
		} catch (error) {
			this.conflict = error instanceof WriteConflictError ? error : undefined;
			if (this.conflict) {
				this.mode = "conflict";
				this.notice = `Overlap: ${this.conflict.owners}`;
			} else {
				this.preview = undefined;
				this.editor.notice = error instanceof Error ? error.message : String(error);
			}
		}
	}

	handleInput(data: string): void | "dismiss" | Promise<void> {
		// Consume a whole bracketed paste before interpreting any shortcuts.
		if (this.paste !== undefined || data.startsWith("\x1b[200~")) {
			const text = this.paste === undefined ? data.substring(6) : this.paste + data;
			const end = text.indexOf("\x1b[201~");
			if (end < 0) { this.paste = text.substring(0, 32769); return; }
			this.paste = undefined;
			if (!this.preview) this.editor.paste(text.substring(0, end));
			return;
		}
		if (!this.preview) {
			if (matchesKey(data, "escape")) this.actions.cancel();
			else if (matchesKey(data, "enter") || data === "\n") this.prepare();
			else this.editor.handleInput(data);
			return;
		}
		if (this.mode === "sending") {
			if (data === "q" || matchesKey(data, "escape")) return "dismiss";
			return;
		}
		const paths = data === "p" || (this.mode === "conflict" && data === "n");
		if (matchesKey(data, "up")) this.offset = Math.max(0, this.offset - 1);
		else if (matchesKey(data, "down")) this.offset++;
		else if (matchesKey(data, "escape") || data === "e" || paths) {
			if (paths) this.editor.editPaths(this.preview.request.pathScope?.roots);
			this.preview = this.conflict = undefined;
		} else if (this.mode === "conflict") {
			if (data === "o" && this.canConfirm) { this.mode = "override"; this.resetView(); }
			if (data === "d") {
				this.mode = "preview";
				this.notice = "Deferred. Retry manually when free.";
				this.conflict = undefined;
				this.resetView();
			}
		} else if (data === (this.preview.isolation ? "I" : "y") && this.canConfirm) return this.submit(this.preview);
	}

	private previewAction(short: boolean) {
		if (!this.canConfirm) return "↓ Review before launch";
		if (this.mode === "conflict") return short ? "n Narrow d Defer o Allow" : "[n]arrow [d]efer [o]verride";
		if (this.mode === "override") return short ? "[y] Override and launch" : "[y] Override overlap + launch";
		if (this.preview?.isolation) return short ? "[I] Isolate and launch" : "[I] Create checkout + launch";
		if (this.preview?.paths.length) return short ? "[y] Approve and launch" : "[y] Approve edits + launch";
		return "[y] Launch";
	}

	render(width: number, rows: number, owners: WriteOwner[], palette: ThemedPalette) {
		if (width < 24 || rows < 7) {
			this.resetView();
			return { body: ["Enlarge terminal · Esc back"].slice(0, rows), footer: [] };
		}
		if (!this.preview) return this.editor.render(width, rows, palette);
		if (this.mode === "sending") return { body: [palette.accent("Launching…")], footer: ["Esc/q closes the dashboard only"] };
		const { request, models, paths, isolation, suggested } = this.preview;
		const { goal, profileName, reviewerProfile, cwd } = request;
		const lines: string[] = [];
		const add = (text: string, style?: (s: string) => string) => {
			for (const line of wrapTextWithAnsi(clean(text), width)) lines.push(style ? style(line) : line);
		};
		if (this.notice) add(this.notice, palette.warning);
		add(`Agent: ${profileName}${paths.length ? "" : " · read-only"}`);
		if (models) add(`Model: ${models}`, palette.muted);
		if (reviewerProfile !== undefined) {
			add(`Independent review: ${reviewerProfile}`);
			add("Share before/after text including deletions. Allow one scoped repair and recheck.", palette.warning);
		}
		if (isolation) {
			add(`Source: ${quote(isolation.source)}`);
			add(`Base: ${isolation.base}`);
			add(`New checkout: ${quote(isolation.cwd)}`);
			add("Changes stay there. No automatic merge.", palette.warning);
		} else add(`Directory: ${quote(resolve(cwd))}`);
		if (paths.length) {
			add(suggested ? "Suggested edits · confirm paths" : "Allowed edits", palette.accentBold);
			for (const path of paths) add(path);
			add("Paths are instructions, not a sandbox.", palette.muted);
		} else {
			add("Edits: none");
			for (const path of request.pathScope?.roots ?? []) add(`Read: ${quote(path)}`);
		}
		const required = lines.length;
		add(`Goal: ${goal}`);
		for (const value of request.acceptanceCriteria ?? []) add(`Criterion: ${value}`);
		for (const value of request.requiredChecks ?? []) add(`Check: ${value}`);
		for (const value of request.contextHints ?? []) add(`Context: ${value}`);
		if (!isolation) for (const owner of owners) add(`Owner ${owner.workerId}/${owner.taskId}: ${JSON.stringify(owner.roots)}`, palette.muted);

		// Never arm confirmation for a clipped or unseen permission, even on a resize.
		if (this.width !== width) { this.resetView(); this.width = width; }
		const compact = rows < 10;
		const room = rows - (compact ? 2 : 3);
		this.offset = Math.min(this.offset, this.seen, Math.max(0, lines.length - room));
		this.seen = Math.max(this.seen, this.offset + room);
		this.canConfirm = this.seen >= required;
		const action = this.previewAction(width < 30);
		const header = `${reviewerProfile !== undefined ? "Verified" : "Quick"} · ${isolation ? "Git isolation" : "Preview"}`;
		const body = lines.slice(this.offset, this.offset + room);
		if (!compact) body.unshift(palette.accentBold(header));
		const hints = width < 40 ? "Esc edit · p paths · ↑↓" : "Esc Edit   p Paths   ↑↓ Scroll";
		return { body, footer: [palette.accentBold(action), palette.muted(hints)] };
	}
}

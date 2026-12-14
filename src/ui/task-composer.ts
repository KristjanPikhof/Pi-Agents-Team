import { Input, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { validateBrief, WriteConflictError, type DelegateTaskRequest } from "../control-plane/team-manager.js";
import type { WriteOwner } from "../control-plane/task-registry.js";
import type { TeamProfileSpec } from "../types.js";
import { sanitizeTerminalText, type ThemedPalette } from "./theme.js";

const labels = ["Goal", "Root", "Criterion", "Check", "Context", "Cwd"] as const;
type Label = typeof labels[number];
type Role = Pick<TeamProfileSpec, "name" | "writePolicy">;
const clean = (text: string) => sanitizeTerminalText(text).replace(/[\n\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ");

export class TaskComposer {
	private fields = labels.map(label => ({ label, input: new Input() }));
	private focus = 0;
	private roleIndex: number;
	private reviewerProfile?: string;
	private mode: "edit" | "preview" | "conflict" | "override" | "sending" = "edit";
	private offset = 0;
	private notice = "";
	private conflict?: WriteConflictError;
	private paste?: string;
	private models?: string;

	constructor(private roles: Role[], selected: string | undefined, cwd: string,
		private launch: (request: DelegateTaskRequest) => Promise<void>, private cancel: () => void,
		private preview?: (request: DelegateTaskRequest) => string) {
		this.roleIndex = Math.max(0, roles.findIndex(role => role.name === selected));
		if (clean(cwd) === cwd) this.fields.at(-1)!.input.setValue(cwd);
		else this.notice = "Enter a plain working directory.";
	}

	private get role() { return this.roles[this.roleIndex]!; }
	private values(label: Label) {
		return this.fields.filter(field => field.label === label).map(field => field.input.getValue()).filter(Boolean);
	}

	private request(): DelegateTaskRequest {
		const goal = this.values("Goal")[0]?.trim();
		const cwd = this.values("Cwd")[0];
		const roots = this.values("Root");
		const allowWrite = this.role.writePolicy === "scoped-write";
		if (!goal) throw new Error("Enter a goal.");
		if (!cwd?.trim()) throw new Error("Enter a working directory.");
		if (allowWrite && !roots.length) throw new Error("Add an explicit writable root.");
		return {
			reviewerProfile: this.reviewerProfile,
			goal, title: clean(truncateToWidth(goal, 60)), profileName: this.role.name, cwd,
			acceptanceCriteria: this.values("Criterion"), requiredChecks: this.values("Check"), contextHints: this.values("Context"),
			pathScope: roots.length ? { roots, allowWrite, allowReadOutsideRoots: false } : undefined,
		};
	}

	private async submit() {
		const writeScopeOverride = this.mode === "override" ? this.conflict?.token : undefined;
		this.mode = "sending";
		this.notice = "";
		this.offset = 0;
		try {
			const request = this.request();
			const models = this.preview?.(request);
			if (models !== this.models) {
				this.models = models;
				throw new Error("Model changed. Review again.");
			}
			await this.launch({ ...request, writeScopeOverride });
		} catch (error) {
			this.conflict = error instanceof WriteConflictError ? error : undefined;
			this.mode = this.conflict ? "conflict" : "preview";
			this.notice = this.conflict ? `Overlap: ${this.conflict.owners}` : String(error);
		}
	}

	handleInput(data: string): void | "dismiss" | Promise<void> {
		const field = this.fields[this.focus]!;
		// Consume a whole bracketed paste before interpreting any shortcuts.
		if (this.paste !== undefined || data.startsWith("\x1b[200~")) {
			const text = this.paste === undefined ? data.substring(6) : this.paste + data;
			const end = text.indexOf("\x1b[201~");
			if (end < 0) { this.paste = text.substring(0, 32769); return; }
			this.paste = undefined;
			if (this.mode !== "edit") return;
			const value = text.substring(0, end);
			if (clean(value) !== value || field.input.getValue().length + value.length > 32768) {
				this.notice = "Paste one plain line (max 32768).";
				return;
			}
			field.input.handleInput(`\x1b[200~${value}\x1b[201~`);
			this.notice = "";
			return;
		}
		if (this.mode === "sending") {
			if (data === "q" || matchesKey(data, "escape")) return "dismiss";
			return;
		}
		if (this.mode !== "edit") {
			if (matchesKey(data, "up")) this.offset = Math.max(0, this.offset - 1);
			if (matchesKey(data, "down")) this.offset++;
			if (matchesKey(data, "escape") || data === "e" || (this.mode === "conflict" && data === "n")) {
				if (this.mode === "conflict") this.focus = 1;
				this.mode = "edit";
				this.conflict = undefined;
				this.notice = "";
			} else if (this.mode === "conflict") {
				if (data === "o") this.mode = "override";
				if (data === "d") {
					this.mode = "preview";
					this.notice = "Deferred. Retry manually when free.";
					this.conflict = undefined;
				}
			} else if (data === "y") return this.submit();
			return;
		}
		this.notice = "";
		if (matchesKey(data, "escape")) return this.cancel();
		if (matchesKey(data, "enter") || data === "\n") {
			try {
				validateBrief(this.request());
				this.models = this.preview?.(this.request());
				this.mode = "preview";
				this.offset = 0;
			} catch (error) { this.notice = String(error); }
		} else if (matchesKey(data, "ctrl+r")) {
			this.roleIndex = (this.roleIndex + 1) % this.roles.length;
			this.reviewerProfile = undefined;
		} else if (matchesKey(data, "ctrl+v")) {
			const names = this.roles.filter(role => role.writePolicy === "read-only").map(role => role.name);
			if (this.role.writePolicy !== "scoped-write" || !names.length) this.notice = "Select a writer with a read-only reviewer available.";
			else this.reviewerProfile = names[names.indexOf(this.reviewerProfile ?? "") + 1];
		}
		else if (matchesKey(data, "tab") || matchesKey(data, "down")) this.focus = (this.focus + 1) % this.fields.length;
		else if (matchesKey(data, "shift+tab") || matchesKey(data, "up")) this.focus = (this.focus + this.fields.length - 1) % this.fields.length;
		else if (matchesKey(data, "ctrl+n")) {
			if (field.label !== "Goal" && field.label !== "Cwd" && this.fields.filter(f => f.label === field.label).length < 128) {
				this.fields.splice(++this.focus, 0, { label: field.label, input: new Input() });
			}
		} else {
			const before = field.input.getValue();
			field.input.handleInput(data);
			const value = field.input.getValue();
			if (clean(value) !== value || value.length > 32768) {
				field.input.setValue(before);
				this.notice = "Use plain single-line text.";
			}
		}
	}

	render(width: number, rows: number, owners: WriteOwner[], palette: ThemedPalette): string[] {
		const edit = this.mode === "edit";
		const policy = this.role.writePolicy === "scoped-write" ? "write" : "read-only";
		const header = palette.accentBold(edit ? `New task (${clean(this.role.name)}): ${policy}` : `Fresh task · ${policy}`);
		const hints = edit ? ["Tab field · ^R role · ^N add", "Enter preview · Esc cancel"]
			: this.mode === "conflict" ? ["[n]arrow [d]efer [o]verride"]
			: this.mode === "sending" ? ["Launching… Esc/q close dashboard"]
			: [this.mode === "override" ? "[y] Override overlap + launch" : "[y] Launch fresh", "[e] Edit · ↑↓ scroll"];
		const lines = this.fields.flatMap(({ label, input }, index) => {
			if (edit && index === this.focus) {
				input.focused = true;
				return [palette.accent(`> ${label}`), ...input.render(width)];
			}
			const text = clean(input.getValue());
			const value = `${label}: ${text && !edit && (label === "Root" || label === "Cwd") ? JSON.stringify(text) : text || "-"}`;
			return edit ? [value] : wrapTextWithAnsi(value, width);
		});
		if (policy === "write") {
			const review = `^V review: ${clean(this.reviewerProfile ?? "off")}`;
			if (edit) hints.unshift(review);
			else lines.unshift(...wrapTextWithAnsi(this.reviewerProfile ? `${review} · share scoped before/after text including deletions · allow one scoped repair + recheck` : review, width));
		}
		if (!edit && this.models) lines.unshift(...wrapTextWithAnsi(clean(`Model: ${this.models}`), width));
		if (!edit) lines.unshift(...wrapTextWithAnsi(`Role: ${clean(this.role.name)}`, width));
		for (const owner of owners) lines.push(...wrapTextWithAnsi(clean(`Owner ${owner.workerId}/${owner.taskId}: ${JSON.stringify(owner.roots)}`), width));
		if (!edit && this.notice) lines.unshift(...wrapTextWithAnsi(clean(this.notice).substring(0, 32768), width).map(line => palette.warning(line)));
		if (edit && this.notice) hints.unshift(palette.warning(clean(this.notice)));
		const count = Math.max(1, rows - hints.length - 1);
		const start = Math.max(0, Math.min(lines.length - count, edit ? this.focus - Math.floor((count - 2) / 2) : this.offset));
		if (!edit) this.offset = start;
		return [header, ...lines.slice(start, start + count), ...hints].slice(0, rows).map(line => truncateToWidth(line, width));
	}
}

import { Input, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { isPathScopeNarrowerOrEqual } from "../safety/path-scope.js";
import type { TaskBrief, TeamProfileSpec } from "../types.js";
import { reviewRoles, suggestRole, suggestRoots } from "./task-suggestions.js";
import { sanitizeTerminalText, type ThemedPalette } from "./theme.js";

const clean = (text: string) => sanitizeTerminalText(text).replace(/[\n\u2028-\u202e\u2066-\u2069]/g, " ");
const labels = ["Path", "Criterion", "Check", "Context", "Directory"] as const;
type Label = typeof labels[number];
type Field = { label: Label | "Goal" | "Mode" | "Git isolation" | "Advanced" | "Role" | "Reviewer"; input?: Input };
const next = <T>(choices: T[], current?: T) => choices[current === undefined ? 0 : choices.indexOf(current) + 1];

/** Only explicit edits live in the form. Suggestions belong to a single preview. */
export class TaskEditor {
	private goal = new Input({ placeholder: "e.g. Explain how login works" });
	private details = labels.map(label => ({ label, input: new Input() }));
	private focus = 0;
	private expanded = false;
	private showPaths = false;
	private manualPaths = false;
	private selected?: TeamProfileSpec;
	private reviewers: TeamProfileSpec[];
	private reviewer?: TeamProfileSpec;
	private verified = false;
	isolated = false;
	notice = "";

	constructor(private roles: TeamProfileSpec[], private cwd: string) {
		this.roles = roles.filter(role => role.name.trim());
		this.reviewers = reviewRoles(this.roles);
		if (clean(cwd) === cwd) this.details.at(-1)!.input.setValue(cwd);
		else this.notice = "Enter a plain working directory in Advanced.";
	}

	private get fields(): Field[] {
		const fields: Field[] = [{ label: "Goal", input: this.goal }, { label: "Mode" }, { label: "Git isolation" }];
		if (this.showPaths) fields.push(...this.details.filter(field => field.label === "Path"));
		fields.push({ label: "Advanced" });
		if (this.expanded) {
			fields.push({ label: "Role" });
			if (this.verified) fields.push({ label: "Reviewer" });
			fields.push(...this.details.filter(field => !this.showPaths || field.label !== "Path"));
		}
		return fields;
	}

	private get role() { return this.selected ?? suggestRole(this.roles, this.goal.getValue(), this.verified); }

	private select(label: Field["label"]) {
		if (label === "Path") this.showPaths = true;
		else this.expanded = true;
		this.focus = this.fields.findIndex(field => field.label === label);
	}

	editPaths(suggestions: string[] = []) {
		if (!this.manualPaths && suggestions.length) {
			this.details.splice(0, 1, ...suggestions.map(value => {
				const input = new Input();
				input.setValue(value);
				return { label: "Path" as const, input };
			}));
			this.manualPaths = true;
		}
		this.select("Path");
	}

	private values(label: Label) {
		return this.details.filter(field => field.label === label).map(field => field.input.getValue()).filter(Boolean);
	}

	brief(): { request: TaskBrief; suggested: boolean } {
		const goal = this.goal.getValue().trim();
		const cwd = this.values("Directory")[0];
		const role = this.role;
		if (!goal) { this.focus = 0; throw new Error("Enter a goal."); }
		if (!cwd?.trim()) { this.select("Directory"); throw new Error("Enter a working directory."); }
		if (!role || (this.verified && role.writePolicy !== "scoped-write")) {
			this.select("Role");
			throw new Error(this.verified ? "Verified needs a writer. Choose a writing role." : "No matching role. Choose a role in Advanced.");
		}
		const allowWrite = role.writePolicy === "scoped-write";
		const suggested = allowWrite && !this.manualPaths && cwd === this.cwd;
		const roots = suggested ? suggestRoots(goal, role, cwd) : this.values("Path");
		if (allowWrite && !roots.length) {
			this.editPaths();
			throw new Error("What can the agent edit? Enter a file or folder.");
		}
		const pathScope = roots.length ? { roots, allowWrite, allowReadOutsideRoots: false } : undefined;
		if (pathScope && !isPathScopeNarrowerOrEqual(pathScope, role.pathScope, cwd)) {
			this.editPaths();
			throw new Error("Choose paths within the role’s configured scope.");
		}
		const reviewer = this.verified ? this.reviewer ?? this.reviewers[0] : undefined;
		if (this.verified && (!reviewer || reviewer.name === role.name || !isPathScopeNarrowerOrEqual({ roots, allowWrite: false, allowReadOutsideRoots: false }, reviewer.pathScope, cwd))) {
			this.select("Reviewer");
			throw new Error("Verified needs a read-only reviewer with access to these paths.");
		}
		return { suggested, request: {
			goal, title: clean(truncateToWidth(goal, 60)), cwd, profileName: role.name, reviewerProfile: reviewer?.name, pathScope,
			acceptanceCriteria: this.values("Criterion"), requiredChecks: this.values("Check"), contextHints: this.values("Context"),
		} };
	}

	private update(field: Field, data: string) {
		const input = field.input!;
		const before = input.getValue();
		input.handleInput(data);
		const value = input.getValue();
		if (clean(value) !== value || value.length > 32768) {
			input.setValue(before);
			this.notice = "Use plain single-line text.";
		} else if (field.label === "Path" && before !== value) this.manualPaths = true;
	}

	paste(value: string) {
		const field = this.fields[this.focus]!;
		if (!field.input) return;
		if (clean(value) !== value || field.input.getValue().length + value.length > 32768) {
			this.notice = "Paste one plain line (max 32768).";
			return;
		}
		this.notice = "";
		this.update(field, `\x1b[200~${value}\x1b[201~`);
	}

	handleInput(data: string) {
		this.notice = "";
		const fields = this.fields;
		const field = fields[this.focus]!;
		if (matchesKey(data, "tab") || matchesKey(data, "down")) this.focus = (this.focus + 1) % fields.length;
		else if (matchesKey(data, "shift+tab") || matchesKey(data, "up")) this.focus = (this.focus + fields.length - 1) % fields.length;
		else if (matchesKey(data, "ctrl+r")) {
			this.selected = next(this.roles, this.role) ?? this.roles[0];
			this.expanded = true;
		} else if (matchesKey(data, "ctrl+v")) {
			this.reviewer = this.verified ? next(this.reviewers, this.reviewer ?? this.reviewers[0]) : this.reviewers[0];
			this.verified = !!this.reviewer || !this.verified;
			if (!this.reviewer && this.verified) this.notice = "No eligible reviewer. Verified cannot launch.";
			this.focus = this.fields.findIndex(item => field.input ? item.input === field.input : item.label === field.label);
			if (this.focus < 0) this.select("Role");
		} else if (matchesKey(data, "ctrl+n")) {
			const detail = this.details.find(item => item.input === field.input);
			if (detail && detail.label !== "Directory" && this.details.filter(f => f.label === detail.label).length < 128) {
				this.details.splice(this.details.indexOf(detail) + 1, 0, { label: detail.label, input: new Input() });
				this.focus++;
			}
		} else if (field.input) this.update(field, data);
		else if (matchesKey(data, "space") || matchesKey(data, "right")) {
			switch (field.label) {
				case "Mode": this.verified = !this.verified; break;
				case "Git isolation": this.isolated = !this.isolated; break;
				case "Advanced": this.expanded = !this.expanded; break;
				case "Role": this.selected = next(this.roles, this.selected); break;
				case "Reviewer": this.reviewer = next(this.reviewers, this.reviewer ?? this.reviewers[0]); break;
			}
		}
	}

	render(width: number, rows: number, palette: ThemedPalette): string[] {
		const role = this.role;
		const reviewer = this.reviewer ?? this.reviewers[0];
		const values = {
			Mode: this.verified ? `Verified · ${reviewer?.name ?? "no reviewer"}` : width >= 34 ? "[Quick]  Verified" : "Quick ↔ Verified",
			"Git isolation": this.isolated ? "On · separate checkout" : "Off",
			Advanced: this.expanded ? "Hide" : "Show",
			Role: `${this.selected ? "" : "Auto: "}${role?.name ?? "no match"}`,
			Reviewer: reviewer?.name ?? "unavailable",
		};
		const fields = this.fields;
		const active = fields[this.focus]!;
		const lines: string[] = [];
		let cursor = 0;
		for (const [index, field] of fields.entries()) {
			const focused = index === this.focus;
			if (focused) cursor = lines.length;
			if (field.input && focused) {
				field.input.focused = true;
				lines.push(palette.accent(field.label === "Goal" ? "What should the agent do?" : `> ${field.label}`), ...field.input.render(width));
			} else {
				const label = field.label;
				const value = field.input?.getValue() ?? values[label as keyof typeof values];
				const padding = width < 34 && label === "Mode" ? 8 : 14;
				const line = `${focused ? "> " : "  "}${label.padEnd(padding)} ${clean(value || "—")}`;
				lines.push(focused ? palette.accentBold(line) : line);
			}
		}
		if (active.label === "Mode") {
			const help = this.verified ? "Independent review + one repair if blocked" : "Quick runs one agent. Space for Verified review.";
			lines.splice(cursor + 1, 0, ...wrapTextWithAnsi(help, width).map(palette.muted));
		}
		const help = !active.input ? "Space change" : active.label === "Goal" || active.label === "Directory" ? "" : "Ctrl+N add";
		const hints = ["Tab move", help, "Enter preview", "Esc cancel"].filter(Boolean).join(" · ");
		const footer = visibleWidth(hints) <= width ? [hints] : [`Tab move${help ? ` · ${help}` : ""}`, "Enter preview · Esc cancel"];
		const warning = this.notice ? wrapTextWithAnsi(clean(this.notice), width).slice(0, Math.max(1, rows - footer.length - 3)).map(palette.warning) : [];
		const room = Math.max(2, rows - 1 - footer.length - warning.length);
		const start = Math.max(0, Math.min(lines.length - room, cursor - Math.floor((room - 2) / 2)));
		return [palette.accentBold("New task"), ...lines.slice(start, start + room), ...warning, ...footer.map(palette.muted)];
	}
}

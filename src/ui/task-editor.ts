import { Input, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { isPathScopeNarrowerOrEqual } from "../safety/path-scope.js";
import type { TaskBrief, TeamProfileSpec } from "../types.js";
import { reviewRoles, suggestRole, suggestRoots } from "./task-suggestions.js";
import { sanitizeTerminalText, type ThemedPalette } from "./theme.js";

const clean = (text: string) => sanitizeTerminalText(text).replace(/[\n\u2028-\u202e\u2066-\u2069]/g, " ");
const labels = ["Path", "Criterion", "Check", "Context", "Directory"] as const;
type Label = typeof labels[number];
type Field = { label: Label | "Goal" | "Mode" | "Git isolation" | "Advanced" | "Agent" | "Reviewer"; input?: Input };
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
		const fields: Field[] = [{ label: "Goal", input: this.goal }, { label: "Mode" }, { label: "Git isolation" }, { label: "Agent" }];
		if (this.showPaths) fields.push(...this.details.filter(field => field.label === "Path"));
		fields.push({ label: "Advanced" });
		if (this.expanded) {
			if (this.verified) fields.push({ label: "Reviewer" });
			fields.push(...this.details.filter(field => !this.showPaths || field.label !== "Path"));
		}
		return fields;
	}

	private get autoRole() { return suggestRole(this.roles, this.goal.getValue(), this.verified); }
	private get role() { return this.selected ?? this.autoRole; }

	private cycleAgent(backwards: boolean) {
		// Auto is a separate choice. Offer alternatives before pinning the suggested agent.
		const auto = this.autoRole;
		const choices = this.roles.filter(role => role !== auto);
		if (auto) choices.push(auto);
		this.selected = next(backwards ? choices.reverse() : choices, this.selected);
		this.clearSuggestedPaths();
	}

	private select(label: Field["label"]) {
		if (label === "Path") this.showPaths = true;
		else if (label !== "Agent") this.expanded = true;
		this.focus = this.fields.findIndex(field => field.label === label);
	}

	editPaths(suggestions: string[] = []) {
		if (!this.manualPaths && suggestions.length) {
			const paths = this.details.filter(field => field.label === "Path");
			this.details.splice(0, paths.length, ...suggestions.map(value => {
				const input = new Input();
				input.setValue(value);
				return { label: "Path" as const, input };
			}));
		}
		this.select("Path");
	}

	private clearSuggestedPaths() {
		if (this.manualPaths || !this.showPaths) return;
		for (const field of this.details) if (field.label === "Path") field.input.setValue("");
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
			this.select("Agent");
			throw new Error(this.verified ? "Verified needs an agent that can edit files." : "No matching agent. Press Space to choose one.");
		}
		const allowWrite = role.writePolicy === "scoped-write";
		const suggested = allowWrite && !this.manualPaths && cwd === this.cwd;
		const roots = this.manualPaths ? this.values("Path") : suggested ? suggestRoots(goal, role, cwd) : [];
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
		} else if (before !== value) {
			if (field.label === "Path") this.manualPaths = true;
			if (field.label === "Goal" || field.label === "Directory") this.clearSuggestedPaths();
		}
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
			this.clearSuggestedPaths();
		} else if (matchesKey(data, "ctrl+v")) {
			this.reviewer = this.verified ? next(this.reviewers, this.reviewer ?? this.reviewers[0]) : this.reviewers[0];
			this.verified = !!this.reviewer || !this.verified;
			if (!this.reviewer && this.verified) this.notice = "No eligible reviewer. Verified cannot launch.";
			this.focus = this.fields.findIndex(item => field.input ? item.input === field.input : item.label === field.label);
			if (this.focus < 0) this.select("Agent");
			this.clearSuggestedPaths();
		} else if (matchesKey(data, "ctrl+n")) {
			const detail = this.details.find(item => item.input === field.input);
			if (detail && detail.label !== "Directory" && this.details.filter(f => f.label === detail.label).length < 128) {
				this.details.splice(this.details.indexOf(detail) + 1, 0, { label: detail.label, input: new Input() });
				this.focus++;
			}
		} else if (field.input) this.update(field, data);
		else if (matchesKey(data, "space") || matchesKey(data, "right") || matchesKey(data, "left")) {
			switch (field.label) {
				case "Mode": this.verified = !this.verified; this.clearSuggestedPaths(); break;
				case "Git isolation": this.isolated = !this.isolated; break;
				case "Advanced": this.expanded = !this.expanded; break;
				case "Agent": this.cycleAgent(matchesKey(data, "left")); break;
				case "Reviewer": {
					const choices = matchesKey(data, "left") ? [...this.reviewers].reverse() : this.reviewers;
					this.reviewer = next(choices, this.reviewer ?? this.reviewers[0]) ?? choices[0];
					break;
				}
			}
		}
	}

	render(width: number, rows: number, palette: ThemedPalette) {
		const role = this.role;
		const reviewer = this.reviewer ?? this.reviewers[0];
		const writer = role?.writePolicy === "scoped-write";
		const compact = width < 48;
		const access = writer ? "can edit" : "read-only";
		const auto = this.selected || compact ? "" : " (auto)";
		const checkout = this.isolated ? "separate checkout" : "current checkout";
		const values = {
			Mode: this.verified ? `Verified · ${reviewer?.name ?? "no reviewer"}` : "Quick · one agent",
			"Git isolation": (this.isolated ? "On" : "Off") + (compact ? "" : ` · ${checkout}`),
			Agent: role ? `${role.name}${compact ? " " : " · "}${access}${auto}` : "Choose an agent",
			Advanced: this.expanded ? "Hide" : "Show",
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
				lines.push(palette.bold(field.label === "Goal" ? "What should the agent do?" : `> ${field.label}`),
					...field.input.render(width).map(palette.selected));
			} else {
				const label = field.label;
				const value = field.input?.getValue() ?? values[label as keyof typeof values];
				const name = compact ? label : truncateToWidth(label, 14, "", true);
				const line = `${focused ? "> " : "  "}${palette.muted(name)} ${clean(value || "—")}`;
				lines.push(focused ? palette.selected(truncateToWidth(line, width, "…", true)) : line);
			}
			if (field.label === "Goal" && rows >= 12) lines.push("");
		}
		const key = (name: string, label: string) => `${palette.accentBold(name)} ${palette.muted(label)}`;
		const actions = [key("Tab", "Move")];
		if (!active.input) actions.push(key("Space", "Change"));
		else if (active.label === "Goal") actions.push(key("Ctrl+R", "Agent"));
		else if (active.label !== "Directory") actions.push(key("Ctrl+N", "Add"));
		const move = actions.join("   ");
		const submit = `${key("Enter", "Preview")}   ${key("Esc", width < 26 ? "Back" : "Cancel")}`;
		const hints = `${move}   ${submit}`;
		const footer = visibleWidth(hints) <= width ? [hints] : [move, submit];
		const warning = this.notice ? wrapTextWithAnsi(clean(this.notice), width).slice(0, rows - footer.length - 2).map(palette.warning) : [];
		const room = rows - footer.length - warning.length;
		const start = Math.max(0, Math.min(lines.length - room, cursor - Math.floor((room - 2) / 2)));
		const body = lines.slice(start, start + room);
		if (!this.notice && room > body.length + 1) {
			const help = this.help(active, writer);
			if (help) body.push("", ...wrapTextWithAnsi(help, width).slice(0, room - body.length - 1).map(palette.muted));
		}
		return { body: [...body, ...warning], footer };
	}

	private help(field: Field, writer: boolean) {
		switch (field.label) {
			case "Goal": {
				if (writer) return "You’ll confirm which files or folders this agent can edit.";
				const editor = suggestRole(this.roles, "", true);
				return editor ? `Need changes? Choose ${clean(editor.name)} on the Agent row.` : "No editing agent is configured.";
			}
			case "Agent": return "Use ← or → to choose an agent. Auto selects one based on the goal.";
			case "Mode": return this.verified ? "A second agent reviews changes and can request one repair." : "Press Space for Verified mode to have a second agent review edits.";
			case "Git isolation": return "Work in a separate Git checkout. You decide what to merge.";
			case "Advanced": return "Set paths, success criteria, checks, context or a working directory.";
			case "Path": return "Enter one file or folder per line. Ctrl+N adds another.";
		}
	}
}

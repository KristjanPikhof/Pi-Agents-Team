import { Input, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { PlanContext, TeamManager } from "../control-plane/team-manager.js";
import type { WorkflowPlan, WorkflowTemplate } from "../types.js";
import { sanitizeTerminalText, type ThemedPalette } from "./theme.js";

type Manager = Pick<TeamManager, "previewTemplate" | "planView" | "previewPlan" | "previewIsolation" | "startPlan" | "planAction">;
const plain = (value: string) => sanitizeTerminalText(value).replace(/[\n\u2028-\u202e\u2066-\u2069]/g, " ");
const limit = 32768;

/** Draft and preview live only in this component. Never pass the JSON through a Pi tool call. */
export class PlanPanel {
	private input = new Input();
	private preview?: ReturnType<Manager["previewPlan"]>;
	private isolation?: ReturnType<Manager["previewIsolation"]>;
	private editing: boolean;
	private paste?: string;
	private index = 0;
	private notice = "";
	private confirm?: { action: "retry" | "cancel"; id: string; plan: string; owner?: string };
	private pending = false;
	private shown = false;
	private template?: WorkflowTemplate;
	private reviewApproved = false;
	private savedInputs?: string;

	private validateDraft(context: PlanContext) {
		const draft = JSON.parse(this.input.getValue());
		if (!this.template) return this.team.previewPlan(draft, context.cwd, context.orchestratorModel);
		return this.savedInputs === undefined ? this.team.previewTemplate(this.template.name, draft, context)
			: this.team.previewTemplate(this.template.name, JSON.parse(this.savedInputs), context, draft);
	}

	private get needsReview() {
		return this.template && !this.reviewApproved && this.preview?.plan.steps.some(step => step.brief.reviewerProfile);
	}

	private resetApproval() {
		this.isolation = undefined;
		this.reviewApproved = false;
		this.shown = false;
		this.index = 0;
	}

	constructor(private team: Manager, private context: () => PlanContext, private close: (started: boolean) => void,
		seed?: WorkflowPlan, private signal?: AbortSignal, private templates: WorkflowTemplate[] = []) {
		this.editing = !!seed || !team.planView();
		if (seed) this.setDraft(JSON.stringify(seed));
	}

	private setDraft(value: string) {
		if (value.length > limit || value !== plain(value)) throw new Error("Use plain plan JSON up to 32768 characters.");
		this.input.setValue(value);
	}

	async handleInput(data: string) {
		if (this.pending) return;
		try {
			if (this.paste !== undefined || data.startsWith("\x1b[200~")) {
				const chunk = this.paste === undefined ? data.substring(6) : data;
				const end = chunk.indexOf("\x1b[201~");
				const text = (this.paste ?? "") + (end < 0 ? chunk : chunk.substring(0, end));
				this.paste = end < 0 ? text.substring(0, limit + 1) : undefined;
				if (end >= 0 && this.editing) this.setDraft(text.replace(/[\r\n\t]/g, " "));
				return;
			}
			if (matchesKey(data, "escape")) {
				if (this.confirm) this.confirm = undefined;
				else this.close(false);
				return;
			}
			this.notice = "";
			if (this.editing) {
				if (this.templates.length && matchesKey(data, "ctrl+t")) {
					if (this.context().projectTrusted !== true) throw new Error("Templates require project trust.");
					const next = this.template ? this.templates.indexOf(this.template) + 1 : 0;
					this.savedInputs = undefined;
					this.template = this.templates[next];
					this.setDraft(this.template ? JSON.stringify(this.template.inputs) : "");
				} else if (matchesKey(data, "enter")) {
					this.preview = this.validateDraft(this.context());
					this.editing = false;
					this.resetApproval();
				} else {
					const before = this.input.getValue();
					this.input.handleInput(data);
					const value = this.input.getValue();
					if (value.length > limit || value !== plain(value)) this.input.setValue(before);
				}
				return;
			}
			if (this.confirm) {
				const { action, plan, id, owner } = this.confirm;
				this.confirm = undefined;
				if (data !== "y" || !this.shown) return;
				const current = this.team.planView();
				if (current?.id !== plan || current.rows.find(row => row.id === id)?.owner !== owner) throw new Error("Step changed. Inspect again.");
				if (action === "retry") this.context();
				this.pending = true;
				await this.team.planAction(plan, id, action);
				return;
			}
			if (matchesKey(data, "up")) this.index = Math.max(0, this.index - 1);
			else if (matchesKey(data, "down")) this.index++;
			else if (this.preview) {
				if (data === "e" || (this.template && data === "b")) {
					if (data === "b") {
						this.savedInputs ??= this.input.getValue();
						this.setDraft(JSON.stringify(Object.fromEntries(this.preview.plan.steps.map(s => [s.id, s.brief.goal]))));
					} else if (this.savedInputs !== undefined) {
						this.setDraft(this.savedInputs);
						this.savedInputs = undefined;
					}
					this.resetApproval();
					this.preview = undefined;
					this.editing = true;
				} else if (this.needsReview) {
					if (data === "v" && this.shown) {
						this.reviewApproved = true;
						this.shown = false;
					}
				} else if (data === "i" && this.shown) {
					this.isolation = this.team.previewIsolation(this.preview.plan, this.context());
					this.index = 0;
					this.shown = false;
				} else if (data === (this.isolation ? "I" : "y") && this.shown) {
					if (this.template?.workspace === "worktree" && !this.isolation) throw new Error("Preview isolation with i first.");
					const context = this.context();
					const current = this.validateDraft(context);
					if (JSON.stringify(current) !== JSON.stringify(this.preview)) {
						this.preview = current;
						this.resetApproval();
						throw new Error("Ownership changed or model switched. Review again.");
					}
					this.team.startPlan(current.plan, context, this.signal, this.isolation?.cwd);
					this.close(true);
				}
			} else if (data === "n") { this.context(); this.editing = true; }
			else {
				const view = this.team.planView();
				const row = view?.rows[this.index];
				if (view && row && ((data === "x" && row.cancel) || (data === "r" && row.retry))) {
					this.shown = false;
					this.confirm = { action: data === "x" ? "cancel" : "retry", id: row.id, plan: view.id, owner: row.owner };
				}
			}
		} catch (error) {
			if (this.template && this.preview) this.resetApproval();
			this.notice = plain(String(error));
		}
		finally { this.pending = false; }
	}

	render(width: number, rows: number, palette: ThemedPalette) {
		this.shown = rows >= 5 && width >= 24;
		if (!this.shown) return [truncateToWidth("Terminal too small", width)].slice(0, rows);
		const room = Math.max(1, rows - 4);
		let title = "New plan · paste JSON (replaces draft)";
		let hints = "Enter preview · Esc back";
		let body: string[];
		if (this.editing) {
			if (this.templates.length) hints = "Ctrl+T cycle templates (replaces draft) · " + hints;
			this.input.focused = true;
			body = [...this.input.render(width)];
			if (this.template) {
				title = `${this.template.name} · edit ${this.savedInputs ? "goals" : "inputs"} · ${this.template.workspace}`;
				body.push("Paste a JSON object or edit the defaults. Enter previews the expanded plan.");
			} else body.push('Format: {"parallelism":2,"steps":[{"id":"a","needs":[],"brief":{…}}]}');
		} else if (this.preview) {
			const { plan, rows: details } = this.preview;
			title = `Preview · parallelism ${plan.parallelism}`;
			hints = "[y] launch · [i] isolate · [e] edit · ↑↓ scroll · Esc back";
			const lines = ["Ordinary steps use worker self-report."];
			if (plan.steps.some(s => s.brief.reviewerProfile)) lines.unshift("Review shares before/after text including deletions. Allow one scoped repair and a fresh recheck per reviewed step.");
			plan.steps.forEach(({ id, brief }, i) => {
				const row = details[i]!;
				lines.push(`${id} · ${brief.profileName} · ${row.reason} · ${row.models}`, JSON.stringify({ ...brief, pathScope: row.scope }));
				if (row.roots.length) lines.push(`Write roots: ${JSON.stringify(row.roots)}`);
			});
			if (this.template) {
				title = `${this.template.name} · ${this.template.workspace} · parallelism ${plan.parallelism}`;
				if (this.needsReview) hints = "[v] allow review and repair · [e] edit · ↑↓ scroll · Esc back";
				else if (this.template.workspace === "worktree") hints = "[i] preview required isolation · [e] edit · ↑↓ scroll · Esc back";
			}
			if (this.isolation) {
				title = "Isolated plan · all steps share one worktree";
				hints = "[I] create and launch · [e] edit · ↑↓ scroll · Esc back";
				lines.unshift(`Detached at ${this.isolation.base}`, `Map roots from ${this.isolation.source} into ${this.isolation.cwd}`,
					"No inherited project trust. Review and integrate manually. No automatic cleanup.");
			}
			if (this.template) hints = hints.replace("[e] edit", "[b] goals · [e] inputs");
			const wrapped = lines.flatMap(line => wrapTextWithAnsi(plain(line), Math.max(1, width)));
			this.index = Math.min(this.index, Math.max(0, wrapped.length - room));
			body = wrapped.slice(this.index, this.index + room);
		} else {
			const view = this.team.planView();
			const steps = view?.rows ?? [];
			this.index = Math.min(this.index, Math.max(0, steps.length - 1));
			const row = steps[this.index];
			title = `Plan · ${view?.busy ?? 0}/${view?.parallelism ?? 0} slots${view?.stopped ? " · stopped" : ""}`;
			const start = Math.max(0, this.index - room + 1);
			body = steps.slice(start, start + room).map((s, i) => {
				const text = plain(`${s.id} · ${s.owner ?? "-"} · ${s.reason}`);
				return i + start === this.index ? palette.accentBold(`> ${text}`) : `  ${text}`;
			});
			hints = this.confirm ? `[y] ${this.confirm.action} ${this.confirm.id}? Esc back` : `${row?.retry ? "[r] retry " : ""}${row?.cancel ? "[x] cancel " : ""}↑↓ select · [n] new · Esc back`;
		}
		return [palette.accentBold(title), ...body.slice(0, room), palette.warning(this.notice), hints].slice(0, rows).map(line => truncateToWidth(line, width));
	}
}

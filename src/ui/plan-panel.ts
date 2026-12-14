import { Input, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { PlanContext, TeamManager } from "../control-plane/team-manager.js";
import type { WorkflowPlan } from "../types.js";
import { sanitizeTerminalText, type ThemedPalette } from "./theme.js";

type Manager = Pick<TeamManager, "planView" | "previewPlan" | "previewIsolation" | "startPlan" | "planAction">;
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

	constructor(private team: Manager, private context: () => PlanContext, private close: (started: boolean) => void,
		seed?: WorkflowPlan, private signal?: AbortSignal) {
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
				if (matchesKey(data, "enter")) {
					const input: WorkflowPlan = JSON.parse(this.input.getValue());
					const context = this.context();
					this.preview = this.team.previewPlan(input, context.cwd, context.orchestratorModel);
					this.editing = false;
					this.shown = false;
					this.index = 0;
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
				if (data === "e") { this.isolation = undefined; this.preview = undefined; this.editing = true; }
				else if (data === "i" && this.shown) {
					this.isolation = this.team.previewIsolation(this.preview.plan, this.context());
					this.index = 0;
					this.shown = false;
				} else if (data === (this.isolation ? "I" : "y") && this.shown) {
					const context = this.context();
					const current = this.team.previewPlan(this.preview.plan, context.cwd, context.orchestratorModel);
					if (JSON.stringify(current.rows) !== JSON.stringify(this.preview.rows)) {
						this.preview = current;
						this.isolation = undefined;
						this.shown = false;
						this.index = 0;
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
		} catch (error) { this.notice = plain(String(error)); }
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
			this.input.focused = true;
			body = [...this.input.render(Math.max(4, width)), 'Format: {"parallelism":2,"steps":[{"id":"a","needs":[],"brief":{…}}]}'];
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
			if (this.isolation) {
				title = "Isolated plan · all steps share one worktree";
				hints = "[I] create and launch · [e] edit · ↑↓ scroll · Esc back";
				lines.unshift(`Detached at ${this.isolation.base}`, `Map roots from ${this.isolation.source} into ${this.isolation.cwd}`,
					"No inherited project trust. Review and integrate manually. No automatic cleanup.");
			}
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

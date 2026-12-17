import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RelayQuestion } from "../types.js";
import { sanitizeTerminalText } from "./theme.js";

const clean = (text: string) => sanitizeTerminalText(text).replace(/[\p{Cf}\u2028\u2029]/gu, "").replace(/\s+/gu, " ").trim();

/** Only an explicit selection or typed response is an answer. Never send the
 * orchestrator's explanation or an unchecked worker-supplied option as one. */
export async function promptForDecision(ctx: ExtensionContext, relay: RelayQuestion, reason: string, signal?: AbortSignal) {
	if (!ctx.hasUI || signal?.aborted) return;
	const question = clean(relay.question);
	if (!question) return;
	const title = [`Decision for ${relay.workerId}: ${question}`, clean(reason)].filter(Boolean).join("\n");
	const choices = relay.choices?.length ? relay.choices.map(clean).filter(Boolean) : ["Approve", "Reject"];
	const options = ["Write a reply", ...choices.map((choice, i) => `${i + 1}. ${choice}`), "Answer in chat instead"];
	const selected = await ctx.ui.select(title, options, { signal });
	if (signal?.aborted || !selected) return;
	if (selected === options[0]) {
		const answer = await ctx.ui.input(`Reply to ${relay.workerId}: ${question}`, "Enter your answer", { signal });
		return answer?.trim() || undefined;
	}
	return choices[options.indexOf(selected) - 1];
}

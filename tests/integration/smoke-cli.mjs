#!/usr/bin/env node
import { createInterface } from "node:readline";

if (process.argv.includes("--version")) {
	console.log("1.11.0");
	process.exit(0);
}
const emit = event => console.log(JSON.stringify(event));
const model = { provider: "fixture", id: "offline" };
let first;
for await (const line of createInterface({ input: process.stdin })) {
	const { id, type, message } = JSON.parse(line);
	const data = type === "get_state" ? { sessionId: "fixture", isStreaming: false, model }
		: type === "get_session_stats" ? { tokens: { input: 10, output: 5, total: 15 }, cost: 0, contextUsage: { tokens: 15, contextWindow: 200000, percent: 0.01 } }
		: { disposition: "started" };
	emit({ type: "response", id, command: type, success: true, data });
	if (type !== "prompt") continue;
	const marker = message.match(/headline: smoke-[a-f0-9-]+/)[0];
	first ??= marker;
	const mode = process.env.SMOKE_FIXTURE;
	const text = `<final_answer>${mode === "stale" ? first : marker}\nprivate-output</final_answer>`;
	const assistant = (provider, body) => ({ type: "message_end", message: {
		role: "assistant", provider, model: model.id, content: [{ type: "text", text: body }],
	} });
	const answer = assistant(model.provider, text);
	const end = { type: "agent_end", messages: [] };
	const settled = { type: "agent_settled", aborted: false };
	const events = mode === "split" ? [assistant("other", text), assistant(model.provider, ""), end, settled]
		: mode === "late" ? [end, settled, answer]
		: mode === "after-end" ? [end, answer, settled] : [answer, end, settled];
	// Deliver in one read so late events can race the wait continuation deterministically.
	process.stdout.write([{ type: "agent_start" }, ...events].map(event => JSON.stringify(event)).join("\n") + "\n");
}

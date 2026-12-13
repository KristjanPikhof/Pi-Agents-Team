import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { RpcClient, RpcOutcomeUnknownError, StrictJsonlParser } from "../../src/runtime/rpc-client";

test("StrictJsonlParser splits only on LF", () => {
	const records: Array<Record<string, unknown>> = [];
	const parser = new StrictJsonlParser(
		(record) => records.push(record),
		(error) => {
			throw error;
		},
	);

	const payload = JSON.stringify({
		type: "message_update",
		assistantMessageEvent: { type: "text_delta", delta: "hello\u2028world" },
	});

	parser.push(`${payload}\n`);

	assert.equal(records.length, 1);
	assert.equal((records[0].assistantMessageEvent as { delta: string }).delta, "hello world");
});

test("RpcClient correlates requests and responses", async () => {
	const stdin = new PassThrough();
	const stdout = new PassThrough();
	const client = new RpcClient({ stdin, stdout });

	stdin.on("data", (chunk) => {
		const line = chunk.toString().trim();
		const command = JSON.parse(line) as { id: string; type: string; message: string };
		stdout.write(
			`${JSON.stringify({ type: "response", id: command.id, command: command.type, success: true, data: { ok: true } })}\n`,
		);
	});

	const result = await client.send<{ ok: boolean }>({ type: "steer", message: "Focus on tests" });
	assert.deepEqual(result, { ok: true });

	client.dispose();
});

test("extension dialogs get matching cancellation only; notifications and pending commands are independent", async () => {
	const stdin = new PassThrough();
	const stdout = new PassThrough();
	const client = new RpcClient({ stdin, stdout });
	const sent: unknown[] = [];
	stdin.on("data", chunk => sent.push(JSON.parse(chunk.toString())));
	const accepted = client.steer("one");
	const dialogs = ["select", "confirm", "input", "editor"];
	for (const method of [...dialogs, "notify", "setStatus", "setTitle", "setWidget", "set_editor_text"]) {
		stdout.write(`${JSON.stringify({ type: "extension_ui_request", id: method, method, message: "private" })}\n`);
	}
	assert.deepEqual(sent.slice(1), dialogs.map(id => ({ type: "extension_ui_response", id, cancelled: true })));
	stdout.end('{"type":"response","id":"rpc-1","command":"steer","success":true,"data":{"disposition":"queued"}}');
	assert.equal(await accepted, "queued");
	client.dispose();
});

test("EOF flushes a valid unterminated ACK, rejects other calls and prevents new sends", { timeout: 1000 }, async () => {
	const stdout = new PassThrough();
	const client = new RpcClient({ stdin: new PassThrough(), stdout });
	const accepted = client.steer("one");
	const lost = client.followUp("two");
	stdout.end(JSON.stringify({ type: "response", id: "rpc-1", command: "steer", success: true, data: { disposition: "queued" } }));
	await Promise.all([assert.rejects(lost, RpcOutcomeUnknownError), accepted.then(value => assert.equal(value, "queued"))]);
	await assert.rejects(client.getState(), /closed|ended|unavailable/);
	client.dispose();
});

test("invalid disposition fails outstanding RPCs and prevents further sends", { timeout: 1000 }, async () => {
	const stdout = new PassThrough();
	const client = new RpcClient({ stdin: new PassThrough(), stdout });
	const sent = client.followUp("one");
	const pending = client.getState();
	stdout.write('{"type":"response","id":"rpc-1","command":"follow_up","success":true,"data":{"disposition":"invalid"}}\n');
	await Promise.all([sent, pending, client.getState()].map(request => assert.rejects(request, RpcOutcomeUnknownError)));
	client.dispose();
});

test("unrelated events, blank lines and stale response IDs do not consume pending ACKs", async () => {
	const stdout = new PassThrough();
	const client = new RpcClient({ stdin: new PassThrough(), stdout });
	const request = client.steer("one");
	stdout.write('startup noise\n\n{"type":"unknown_event"}\n{"type":"response","id":"stale","command":"steer","success":true}\n');
	stdout.write('{"type":"response","id":"rpc-1","command":"steer","success":true,"data":{"disposition":"queued"}}\n');
	assert.equal(await request, "queued");
	client.dispose();
});

test("RpcClient aborts in-flight stats requests and removes every pending deferred", async () => {
	const stdin = new PassThrough();
	const stdout = new PassThrough();
	const client = new RpcClient({ stdin, stdout });
	const pending = (client as unknown as { pending: Map<string, unknown> }).pending;

	for (let index = 0; index < 25; index += 1) {
		const controller = new AbortController();
		const request = client.getSessionStats(controller.signal);
		assert.equal(pending.size, 1);
		controller.abort();
		await assert.rejects(request, /RPC command aborted: get_session_stats/);
		assert.equal(pending.size, 0, `cancelled request ${index + 1} must not remain pending`);
	}

	client.dispose();
});

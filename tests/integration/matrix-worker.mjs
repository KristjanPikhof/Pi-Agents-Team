import { writeFileSync } from "node:fs";

export default function matrixWorker(pi) {
	let callable;
	const tool = {
		label: "Matrix fixture", description: "Never executed", parameters: { type: "object", properties: {} },
		execute: async () => { throw new Error("Unexpected tool invocation"); },
	};
	pi.registerTool({ ...tool, name: "matrix_probe", prepareLoadout(loadout) {
		callable = loadout.callable.map((entry) => entry.name);
	} });
	pi.on("session_start", async () => {
		const namespace = { name: "mcp__late" };
		const ready = Promise.resolve().then(() => {
			pi.registerTool({ ...tool, namespace, name: "mcp__late__allowed" });
			for (const exposure of ["direct", "codemode", "deferred"]) {
				pi.registerTool({ ...tool, namespace, name: `${namespace.name}__${exposure}`, exposure });
			}
			pi.registerTool({ ...tool, name: "codemode" });
		});
		pi.registerPendingNamespace?.(namespace, ready);
		await ready;
		writeFileSync("tools.json", JSON.stringify({ active: pi.getActiveTools(), callable,
			registered: pi.getAllTools().map((entry) => entry.name), pendingSupported: !!pi.registerPendingNamespace }));
	});
}

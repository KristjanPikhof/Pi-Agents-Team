import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as {
	version?: string;
	main?: string;
	exports?: { "."?: { types?: string; default?: string } };
	files?: string[];
	pi?: { extensions?: string[]; prompts?: string[] };
	dependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
};
const packageLock = JSON.parse(readFileSync("package-lock.json", "utf8")) as {
	version?: string;
	packages?: {
		""?: {
			version?: string;
			peerDependencies?: Record<string, string>;
			devDependencies?: Record<string, string>;
		};
	};
};

test("package manifest exposes only the compiled extension and dist-contained assets", () => {
	assert.equal(packageJson.main, "./dist/extensions/index.js");
	assert.deepEqual(packageJson.exports?.["."], {
		types: "./dist/extensions/index.d.ts",
		default: "./dist/extensions/index.js",
	});
	assert.deepEqual(packageJson.pi?.extensions, ["./dist/extensions/index.js"]);
	assert.deepEqual(packageJson.pi?.prompts, [], "internal worker prompts must not be exposed as Pi prompt resources");
	assert.deepEqual(packageJson.files, ["dist", "docs", "!docs/pi-1.10-review.md", "README.md", "CHANGELOG.md", "LICENSE"]);
	assert.ok(!packageJson.files?.includes("src"), "TypeScript sources must not be published");
	assert.ok(!packageJson.files?.includes("extensions"), "source extension entries must not be published");
	assert.ok(!packageJson.files?.includes("prompts"), "worker prompts ship under dist only");
	assert.ok(!packageJson.files?.includes("profiles"), "worker profiles ship under dist only");
});

test("package manifest pins development checks to Pi 1.11.0", () => {
	const testedPiVersions = {
		ai: packageJson.devDependencies?.["@earendil-works/pi-ai"],
		codingAgent: packageJson.devDependencies?.["@earendil-works/pi-coding-agent"],
		tui: packageJson.devDependencies?.["@earendil-works/pi-tui"],
	};
	assert.deepEqual(testedPiVersions, { ai: "1.11.0", codingAgent: "1.11.0", tui: "1.11.0" });
	assert.deepEqual(
		{
			ai: packageLock.packages?.[""]?.devDependencies?.["@earendil-works/pi-ai"],
			codingAgent: packageLock.packages?.[""]?.devDependencies?.["@earendil-works/pi-coding-agent"],
			tui: packageLock.packages?.[""]?.devDependencies?.["@earendil-works/pi-tui"],
		},
		testedPiVersions,
	);
});

test("package manifest consumes Pi's shared TypeBox runtime", () => {
	assert.equal(packageJson.dependencies?.typebox, undefined);
	assert.equal(packageJson.peerDependencies?.typebox, "*");
	assert.equal(packageJson.devDependencies?.typebox, "1.3.27");
});

test("package manifest requires the supported Pi 1.1.0 peer baseline", () => {
	const supportedPiVersions = {
		codingAgent: packageJson.peerDependencies?.["@earendil-works/pi-coding-agent"],
		tui: packageJson.peerDependencies?.["@earendil-works/pi-tui"],
	};
	assert.deepEqual(supportedPiVersions, { codingAgent: ">=1.1.0", tui: ">=1.1.0" });
	assert.deepEqual(
		{
			codingAgent: packageLock.packages?.[""]?.peerDependencies?.["@earendil-works/pi-coding-agent"],
			tui: packageLock.packages?.[""]?.peerDependencies?.["@earendil-works/pi-tui"],
		},
		supportedPiVersions,
	);
});

test("package manifest keeps npm lock metadata coherent", () => {
	assert.ok(existsSync("package-lock.json"), "npm lock must be present");
	assert.equal(packageLock.version, packageJson.version, "top-level lock version must match package version");
	assert.equal(packageLock.packages?.[""]?.version, packageJson.version, "root lock package must match package version");
	assert.ok(!existsSync("bun.lock"), "stale Bun lock must not coexist with npm lock");
});

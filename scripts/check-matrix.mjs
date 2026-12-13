import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";

// npm supplies its CLI path on every platform; avoid cmd.exe and shell quoting.
const npmCli = process.env.npm_execpath;
if (!npmCli) throw new Error("Use npm run check:matrix");
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 19)) throw new Error("Node >=22.19.0 required");
console.log(`Pi compatibility: ${process.platform} ${process.arch}, Node ${process.version}`);

function npm(...args) {
  console.log(`> npm ${args.join(" ")}`);
  const result = spawnSync(process.execPath, [npmCli, ...args], { stdio: "inherit", timeout: 15 * 60_000 });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

npm("--version");
npm("ci", "--no-audit", "--no-fund");
for (const fixture of ["target-consumer", "minimum-consumer"]) {
  const prefix = join("tests", "fixtures", fixture);
  // An old install can satisfy npm without populating a fresh cache.
  rmSync(join(prefix, "node_modules"), { recursive: true, force: true, maxRetries: 3 });
  npm("install", "--prefix", prefix, "--ignore-scripts", "--no-package-lock", "--no-save", "--no-audit", "--no-fund");
}
// check includes both packed consumers, four RPC pairs and real process-tree cleanup.
npm("run", "check", "--offline");
npm("run", "build");
npm("audit", "--omit=dev");

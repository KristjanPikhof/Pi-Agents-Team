import { join } from "node:path";

// Do not forward provider credentials, user configuration, or Node preload hooks.
export function isolatedPiEnv(dir: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const key of ["PATH", "PATHEXT", "SystemRoot", "ComSpec", "TEMP", "TMP", "TMPDIR"]) env[key] = process.env[key];
	return { ...env, HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, PI_OFFLINE: "1",
		PI_CODING_AGENT_DIR: join(dir, "agent"), NO_UPDATE_NOTIFIER: "1" };
}

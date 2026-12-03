// Runs a check script or hook as a child process, the way npm and git run them, and returns its exit status and output.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
export const fixture = (path: string): string => fileURLToPath(new URL(`../fixtures/${path}`, import.meta.url));

export function run(
	command: string,
	args: string[],
	env?: NodeJS.ProcessEnv,
): { status: number | null; output: string } {
	const result = spawnSync(command, args, { cwd: repoRoot, encoding: "utf8", env: env ?? process.env });
	return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

export const script = (name: string, ...args: string[]) =>
	run(process.execPath, [`${repoRoot}scripts/${name}`, ...args]);

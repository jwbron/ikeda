// The child process of a subagent (docs/plan.md P8, design "Subagents"): `subagent/tool.ts` `SpawnChild` on the host.
// The child starts in a process group of its own (`detached`), which the launcher keeps when it execs pi (it is the
// group's leader), so a kill reaches pi and everything it started in that group. Its standard input is a pipe the runner
// writes pi's rpc commands on (`send`: the task once the handshake is in, a dialog's cancel) and ends (`endInput`), and
// its standard output and error are read as UTF-8 text and handed on as they come. A write to a child that is gone is
// dropped. A spawn that fails gives no pid and an exit with the error.
//
// A graceful kill sends SIGTERM to the group, so the child's ikeda runs its shutdown (`pi/signals.ts`: srt's reset, the
// file worker's teardown, the macos reaper's cleanup), and escalates to SIGKILL on the group and then the pid once
// `killGraceMs` (`KILL_GRACE_MS` by default) passed without the child's exit. When the child exits within the grace,
// whatever is left in its group gets SIGKILL at once. An immediate kill is SIGKILL to the group, then to the pid, at
// once, for a child whose ikeda never confirmed it loaded, which has no cleanup of its own to run and must not run on.
//
// `LAUNCHER_PATHS` is what a child runs before its ikeda loads: the launcher's directory, the pin file it reads, and the
// modules its `strip-env.ts` imports, write-denied in every profile and with no human lane (`DenyContext.launcherPaths`,
// `LaneInput.launcherPaths`). `CHILD_EXTENSION_PATHS` is what a child loads as its ikeda: the extension entry and the
// source tree. A subagent never starts while either overlaps a writable root (`SandboxSession.launcherWriteProblem`),
// write deny or not, so a child never runs ikeda code a sandboxed command could have changed, as when the ikeda checkout
// itself is the writable project.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ChildKillMode, ChildProcess, ChildSpawnSpec } from "../subagent/tool.ts";

/** How long a gracefully killed child has to exit before it gets SIGKILL. */
export const KILL_GRACE_MS = 3000;

/**
 * The launcher (`launcher/`, holding `ikeda-pi.sh` and `strip-env.ts`), the pins it reads (`pins.json`), and every
 * module `strip-env.ts` imports (`src/startup/secret-names.ts`, `src/policy/jsonc.ts`, neither of which imports more).
 */
export const LAUNCHER_PATHS: readonly string[] = [
	fileURLToPath(new URL("../../launcher/", import.meta.url)),
	fileURLToPath(new URL("../../pins.json", import.meta.url)),
	fileURLToPath(new URL("../startup/secret-names.ts", import.meta.url)),
	fileURLToPath(new URL("../policy/jsonc.ts", import.meta.url)),
];

/** ikeda's extension entry (`extensions/ikeda.ts`) and source tree (`src/`), which a child pi loads as its ikeda. */
export const CHILD_EXTENSION_PATHS: readonly string[] = [
	fileURLToPath(new URL("../../extensions/ikeda.ts", import.meta.url)),
	fileURLToPath(new URL("../", import.meta.url)),
];

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Sends `signal` to `target` (a pid, or a process group as its negative). False when it is gone. */
const signalQuietly = (target: number, signal: NodeJS.Signals): boolean => {
	try {
		process.kill(target, signal);
		return true;
	} catch {
		// Gone already, or no group of its own.
		return false;
	}
};

export function spawnChildProcess(spec: ChildSpawnSpec, options: { killGraceMs?: number } = {}): ChildProcess {
	const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
	let resolveExit: (exit: Awaited<ChildProcess["exited"]>) => void = () => undefined;
	const exited = new Promise<Awaited<ChildProcess["exited"]>>((resolve) => {
		resolveExit = resolve;
	});
	let child: ReturnType<typeof spawn>;
	try {
		child = spawn(spec.command, [...spec.args], {
			cwd: spec.cwd,
			env: { ...spec.env },
			stdio: ["pipe", "pipe", "pipe"],
			detached: true,
			shell: false,
		});
	} catch (error) {
		resolveExit({ code: null, signal: null, error: message(error) });
		return { pid: undefined, exited, kill: () => undefined, send: () => undefined, endInput: () => undefined };
	}
	const { pid } = child;
	let settled = false;
	/** Whether a kill was asked for, after which whatever the child leaves in its group is killed at its exit. */
	let killing = false;
	let escalation: NodeJS.Timeout | undefined;
	const killNow = () => {
		if (pid === undefined) return;
		signalQuietly(-pid, "SIGKILL");
		signalQuietly(pid, "SIGKILL");
	};
	const settle = (exit: Awaited<ChildProcess["exited"]>) => {
		if (settled) return;
		settled = true;
		clearTimeout(escalation);
		resolveExit(exit);
	};
	// A child that exited or closed its input fails a later write (EPIPE), which changes nothing: its exit is the result.
	child.stdin?.on("error", () => undefined);
	const inputOpen = () => !settled && child.stdin !== null && child.stdin.writable && !child.stdin.writableEnded;
	child.stdout?.setEncoding("utf8").on("data", (chunk: string) => spec.onStdout(chunk));
	child.stderr?.setEncoding("utf8").on("data", (chunk: string) => spec.onStderr(chunk));
	child.on("error", (error) => settle({ code: null, signal: null, error: message(error) }));
	child.on("exit", () => {
		// The child's own shutdown has run: nothing it left in its group outlives it.
		if (killing && pid !== undefined) signalQuietly(-pid, "SIGKILL");
	});
	child.on("close", (code, signal) => settle({ code, signal }));
	return {
		pid,
		exited,
		send: (line: string) => {
			if (inputOpen()) child.stdin?.write(line);
		},
		endInput: () => {
			if (inputOpen()) child.stdin?.end();
		},
		kill: (mode: ChildKillMode = "graceful") => {
			if (pid === undefined || settled) return;
			if (mode === "immediate") {
				killing = true;
				clearTimeout(escalation);
				killNow();
				return;
			}
			if (killing) return;
			killing = true;
			if (!signalQuietly(-pid, "SIGTERM")) signalQuietly(pid, "SIGTERM");
			escalation = setTimeout(() => {
				if (!settled) killNow();
			}, killGraceMs);
		},
	};
}

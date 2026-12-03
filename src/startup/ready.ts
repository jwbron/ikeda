// The launcher handshake (docs/plan.md P1). The launcher puts a random value in IKEDA_LAUNCH_NONCE and kills pi
// unless `<state>/ready/<pid>` holds that value within 10 s. ikeda takes the value out of its environment at load,
// before any other startup work, and writes the file once the startup checks have finished.
//
// Deleting the variable does not remove it from the process: /proc/<pid>/environ keeps the initial environment block
// for the process's lifetime (docs/evidence/F-0.17.md, checked with node 22.23.1). The value stays readable to
// same-user host processes, which is acceptable because it is a liveness token, not a secret against the host, and
// sandboxed commands cannot read host /proc (G-0.10) and get an environment built from an allowlist.
import { posix } from "node:path";

export const NONCE_NAME = "IKEDA_LAUNCH_NONCE";

/** Removes the nonce from `env` and returns it, or undefined when pi was not started by the launcher. */
export function takeNonce(env: Record<string, string | undefined>): string | undefined {
	const nonce = env[NONCE_NAME];
	delete env[NONCE_NAME];
	return nonce === undefined || nonce.length === 0 ? undefined : nonce;
}

export interface ReadyFs {
	mkdir(path: string, mode: number): void;
	writeFile(path: string, data: string, mode: number): void;
	rename(from: string, to: string): void;
}

export const readyPath = (stateDir: string, pid: number): string => posix.join(stateDir, "ready", String(pid));

/** Writes the nonce to the ready file, through a temporary name so the launcher never reads a partial value. */
export function writeReady(fs: ReadyFs, stateDir: string, pid: number, nonce: string): string {
	const path = readyPath(stateDir, pid);
	fs.mkdir(posix.dirname(path), 0o700);
	const temporary = `${path}.tmp`;
	fs.writeFile(temporary, nonce, 0o600);
	fs.rename(temporary, path);
	return path;
}

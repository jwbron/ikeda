// ikeda's state directory (docs/plan.md "Conventions", Paths): the audit log, session records, ready files, and the
// pinned pi. launcher/ikeda-pi.sh computes the same path and must change with this function.
import { posix } from "node:path";

export function stateDir(home: string, platform: string): string {
	return platform === "darwin"
		? posix.join(home, "Library/Application Support/ikeda")
		: posix.join(home, ".local/state/ikeda");
}

/** The pinned pi executable, which no package manager updates and the sandbox cannot write. */
export const pinnedPiPath = (state: string, version: string): string => posix.join(state, "pi", version, "bin/pi");

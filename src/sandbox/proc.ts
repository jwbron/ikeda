// The linux process table for `cleanup.ts`'s marker sweep: a scan of `/proc/<pid>/environ` for the command's marker.
// A sandboxed process lives in its own pid namespace but is visible here under its host pid, and as the same user its
// environment is readable.
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { MARKER_NAME, type ProcessTable } from "./cleanup.ts";

/** The TMPDIR of every process whose environment this user can read (`stale-ca.ts`). */
export function linuxLiveTmpDirs(proc = "/proc"): Set<string> {
	const found = new Set<string>();
	for (const name of readdirSync(proc)) {
		if (!/^\d+$/.test(name)) continue;
		let environ: string;
		try {
			environ = readFileSync(`${proc}/${name}/environ`, "latin1");
		} catch {
			continue;
		}
		for (const entry of environ.split("\0")) if (entry.startsWith("TMPDIR=")) found.add(entry.slice(7));
	}
	return found;
}

/** The working directory of every process this user can see (`prewrap.ts`'s stale anchors). */
export function linuxLiveCwds(proc = "/proc"): Set<string> {
	const found = new Set<string>();
	for (const name of readdirSync(proc)) {
		if (!/^\d+$/.test(name)) continue;
		try {
			found.add(readlinkSync(`${proc}/${name}/cwd`));
		} catch {
			// Another user's, or gone.
		}
	}
	return found;
}

export function linuxProcessTable(proc = "/proc"): ProcessTable {
	return {
		withMarker(marker) {
			const needle = Buffer.from(`${MARKER_NAME}=${marker}\0`);
			const found: number[] = [];
			for (const name of readdirSync(proc)) {
				if (!/^\d+$/.test(name)) continue;
				let environ: Buffer;
				try {
					environ = readFileSync(`${proc}/${name}/environ`);
				} catch {
					continue;
				}
				if (environ.includes(needle)) found.push(Number(name));
			}
			return found;
		},
		kill(pid) {
			process.kill(pid, "SIGKILL");
		},
		pause: (ms) => sleep(ms).then(() => undefined),
	};
}

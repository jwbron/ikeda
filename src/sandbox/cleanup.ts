// Process and srt cleanup after each wrapped command (docs/plan.md P2a `sandbox/cleanup.ts`, G-0.9).
//
// srt's `cleanupAfterCommand()` decrements a process-wide count and removes its deny stubs only at zero
// (srt dist/sandbox/linux-sandbox-utils.js:919-931). So it runs exactly once for each wrap that counted: a missed call
// keeps every later command's stubs on the host, and an extra call while another command runs deletes that command's
// stub under it, after which it can write the denied path (G-0.9 S2 and S6). The ledger below hands each counted wrap
// one release that calls srt at most once, whatever path the command takes.
//
// `CommandKiller` is the platform interface. On linux srt's pid namespace and die-with-parent kill the tree when the
// command ends or is aborted (G-0.9), and a marker sweep (`killCommandTree`) catches anything that still carries the
// command's marker in its environment. On macos a persistent host-side reaper finds every process under the command's
// own Seatbelt profile with `sandbox_check()` (G-0.3, `macos-reaper.ts`), which needs a per-command read deny and its
// sibling's re-allow in the wrap (`markerReads`). A process that survives three kill attempts closes the session.

export interface WrapRelease {
	readonly id: string;
	/** Gives srt back this wrap's count. Calls srt the first time only. */
	release(): void;
	readonly released: boolean;
}

export interface CleanupLedger {
	/** Records a wrap that srt counted and returns its one release. */
	counted(id: string): WrapRelease;
	/** Counted wraps not yet released. */
	readonly outstanding: number;
	/** srt cleanups issued so far. */
	readonly issued: number;
}

export function createCleanupLedger(srtCleanup: () => void): CleanupLedger {
	let outstanding = 0;
	let issued = 0;
	return {
		counted(id) {
			outstanding++;
			let released = false;
			return {
				id,
				get released() {
					return released;
				},
				release() {
					if (released) return;
					released = true;
					outstanding--;
					issued++;
					srtCleanup();
				},
			};
		},
		get outstanding() {
			return outstanding;
		},
		get issued() {
			return issued;
		},
	};
}

/** The name of the environment variable each wrapped command carries, valued with its own random marker. */
export const MARKER_NAME = "IKEDA_SANDBOX_MARKER";

export interface KillRecord {
	marker: string;
}

/** The host effects the linux sweep uses, injected so a test can stand in an unkillable process. */
export interface ProcessTable {
	/** Pids whose environment holds `${MARKER_NAME}=<marker>`. */
	withMarker(marker: string): number[];
	kill(pid: number): void;
	/** Waits briefly between attempts. */
	pause(ms: number): Promise<void>;
}

export const KILL_ATTEMPTS = 3;

/** Kills every process carrying the command's marker. Resolves false when one survives three attempts. */
export async function killCommandTree(record: KillRecord, table: ProcessTable): Promise<boolean> {
	for (let attempt = 0; attempt < KILL_ATTEMPTS; attempt++) {
		const survivors = table.withMarker(record.marker);
		if (survivors.length === 0) return true;
		for (const pid of survivors) {
			try {
				table.kill(pid);
			} catch {
				// Gone already, or not ours: the next listing says which.
			}
		}
		await table.pause(50 * (attempt + 1));
	}
	return table.withMarker(record.marker).length === 0;
}

/** The reads a command's wrap must carry so its processes can be found: denied paths, and re-allowed ones. */
export interface MarkerReads {
	deny: string[];
	allow: string[];
}

export const NO_MARKER_READS: MarkerReads = { deny: [], allow: [] };

/** How a platform finds and kills what is left of a wrapped command. */
export interface CommandKiller {
	/** The marker reads a command's wrap must carry, their files made on the host before the wrap. None on linux. */
	markerReads(marker: string): MarkerReads;
	/** Kills every process of the command. Resolves false when one survives three attempts. */
	killCommandTree(record: KillRecord): Promise<boolean>;
	/** Starts what the killer needs. Throws when it cannot work. */
	start(): Promise<void>;
	/** Stops it. Idempotent. */
	stop(): Promise<void>;
}

/** linux: the marker sweep over a process table, with nothing to start. */
export function linuxCommandKiller(table: ProcessTable): CommandKiller {
	return {
		markerReads: () => NO_MARKER_READS,
		killCommandTree: (record) => killCommandTree(record, table),
		start: async () => undefined,
		stop: async () => undefined,
	};
}

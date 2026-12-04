// The scan's quarantine (docs/plan.md P3a `scan/scan.ts`, `/ikeda restore`): everything the scan reverts is moved to
// `<state>/quarantine/<session>/<timestamp>/<slot>/<name>` (`hostfs.ts` makes the slot, so a move never replaces
// anything) and recorded here with an id, the original path, the reason, and the time, so the human can take it back:
// the scan cannot tell a sandbox write from the human's own. The records are kept in memory for `/ikeda restore` and
// appended to `entries.jsonl` beside them, for the human.
//
// A restore puts the quarantined entry back at its original path through `hostfs.ts` `safeCreateNew`, only when nothing
// is there, making any missing parent directory: a regular file is created there with O_EXCL, so one that appeared
// meanwhile is never replaced, and a directory is rebuilt under a temporary name and renamed into place, so a failed
// restore leaves nothing at the original path and can be retried. A symlink is not restored (hostfs makes none), and
// is listed as left in the quarantine. The quarantine directory is under ikeda's state directory, which no sandbox can
// read or write.
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { posix } from "node:path";
import { HostFsRefused, type NewEntry, safeCreateNew, safeMakeDir, safeReadFile } from "./hostfs.ts";

export interface QuarantineEntry {
	id: string;
	/** The absolute path the entry was taken from. */
	original: string;
	/** The writable root it was under, canonical. */
	root: string;
	/** Where it is now. */
	quarantined: string;
	reason: string;
	/** When it was moved, as an ISO time. */
	time: string;
	restored: boolean;
}

export interface QuarantineDeps {
	stateDir: string;
	sessionId: string;
	now?: () => number;
}

/** Makes `dir` and its missing parents with mode 0700, and makes `dir` itself 0700. */
function privateDir(dir: string): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
}

export class Quarantine {
	/** `<state>/quarantine/<session>`. */
	readonly dir: string;
	private readonly deps: QuarantineDeps;
	private readonly entries = new Map<string, QuarantineEntry>();

	constructor(deps: QuarantineDeps) {
		this.deps = deps;
		this.dir = posix.join(deps.stateDir, "quarantine", deps.sessionId);
	}

	/** A new private directory for one scan's moves, named for the time. */
	newBatchDir(): string {
		const stamp = new Date((this.deps.now ?? Date.now)()).toISOString().replace(/[:.]/g, "-");
		const dir = posix.join(this.dir, `${stamp}-${randomBytes(3).toString("hex")}`);
		privateDir(this.dir);
		privateDir(dir);
		return dir;
	}

	/** A private directory for staged writes, beside the batches. */
	stagingDir(): string {
		const dir = posix.join(this.dir, "staging");
		privateDir(dir);
		return dir;
	}

	/** Records an entry and returns it. */
	record(original: string, root: string, quarantined: string, reason: string): QuarantineEntry {
		const entry: QuarantineEntry = {
			id: randomBytes(4).toString("hex"),
			original,
			root,
			quarantined,
			reason,
			time: new Date((this.deps.now ?? Date.now)()).toISOString(),
			restored: false,
		};
		this.entries.set(entry.id, entry);
		this.persist(entry);
		return entry;
	}

	list(): QuarantineEntry[] {
		return [...this.entries.values()];
	}

	get(id: string): QuarantineEntry | undefined {
		return this.entries.get(id);
	}

	/**
	 * Puts an entry back at its original path and returns the paths it left in the quarantine (symlinks). Throws when
	 * the id is unknown or restored already, when something is at the original path now, or when hostfs refuses a step.
	 */
	restore(id: string): string[] {
		const entry = this.entries.get(id);
		if (!entry) throw new Error(`there is no quarantine entry ${id}`);
		if (entry.restored) throw new Error(`quarantine entry ${id} was restored already`);
		const rel = posix.relative(entry.root, entry.original);
		if (rel === "" || rel.startsWith("..")) throw new Error(`${entry.original} is not under ${entry.root}`);
		if (lstatSync(entry.original, { throwIfNoEntry: false }) !== undefined)
			throw new HostFsRefused(`something is at ${entry.original} now: move it away first`);
		this.makeParents(entry.root, posix.dirname(rel));
		const left: string[] = [];
		const tree = this.treeOf(entry.quarantined, left);
		if (tree !== undefined) safeCreateNew(entry.root, rel, tree);
		entry.restored = true;
		this.persist(entry);
		return left;
	}

	private makeParents(root: string, relDir: string): void {
		if (relDir === "." || relDir === "") return;
		const parts = relDir.split("/");
		for (let i = 1; i <= parts.length; i++) safeMakeDir(root, parts.slice(0, i).join("/"));
	}

	/**
	 * The quarantined entry at `from` (host-only) as `safeCreateNew` takes it: a file's bytes read when it is created, a
	 * directory with its entries. Anything else (a symlink) is added to `left` and undefined is returned.
	 */
	private treeOf(from: string, left: string[]): NewEntry | undefined {
		const stat = lstatSync(from);
		if (stat.isDirectory()) {
			const entries: Array<[string, NewEntry]> = [];
			for (const name of readdirSync(from).sort()) {
				const inner = this.treeOf(posix.join(from, name), left);
				if (inner !== undefined) entries.push([name, inner]);
			}
			return { type: "dir", mode: stat.mode & 0o777, entries };
		}
		if (stat.isFile())
			return {
				type: "file",
				mode: stat.mode & 0o777,
				bytes: () => safeReadFile(posix.dirname(from), posix.basename(from)),
			};
		left.push(from);
		return undefined;
	}

	private persist(entry: QuarantineEntry): void {
		privateDir(this.dir);
		appendFileSync(posix.join(this.dir, "entries.jsonl"), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
	}
}

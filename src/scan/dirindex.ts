// The post-command scan's index of the writable roots (docs/plan.md P3a `scan/scan.ts`, G-0.14's fallback). Every
// directory under a root is recorded with its inode, mtime, and ctime, and every entry in it with its type, inode,
// size, mtime, ctime, and mode, from `lstat`, so a symlink is recorded as a link and never followed. `node_modules` (by
// name, at any depth) and the pruned paths (`${userCache}`) are recorded as entries but never entered.
//
// `refreshIndex` relists only the directories whose inode, mtime, or ctime changed since the previous index, and every
// directory it has not seen. A command cannot backdate a ctime, so a backdated directory is still relisted. A
// directory whose mtime or ctime was within `RACY_NS` of the moment it was listed is relisted next time whatever its
// times say, since a file system with coarse timestamps could give a later change the same time (git's racy check).
// An in-place edit of a file changes no directory, so the scan checks the files it protects by their own `lstat`.
//
// A directory that cannot be listed (a command can `chmod 000` one) is recorded with `unlistable` set and no entries,
// and the scan treats a new one as something it cannot check. `diffIndexes` compares two indexes by directory, and a
// record carried over unchanged is skipped by identity, so a refresh costs one `lstat` per directory plus the listing
// of the directories that changed.
import { trimTrailingSlashes, within } from "../paths/lists.ts";

export type IndexEntryType = "file" | "dir" | "symlink" | "other";

export interface IndexEntry {
	type: IndexEntryType;
	ino: bigint;
	size: bigint;
	mtime: bigint;
	ctime: bigint;
	/** Permission bits only. */
	mode: number;
}

export interface DirRecord {
	ino: bigint;
	mtime: bigint;
	ctime: bigint;
	/** Whether the directory changed so close to its listing that its times cannot be trusted to show the next change. */
	racy: boolean;
	/** Whether it could not be listed, so `names` is empty. */
	unlistable: boolean;
	names: Map<string, IndexEntry>;
}

/** Every directory under the roots, by absolute path. */
export type DirIndex = Map<string, DirRecord>;

/** The `lstat` fields the index keeps. */
export interface IndexStat {
	type: IndexEntryType;
	ino: bigint;
	size: bigint;
	mtimeNs: bigint;
	ctimeNs: bigint;
	mode: number;
}

/** The file system the index reads, injected so the worker and tests share one walk. */
export interface IndexFs {
	/** The `lstat` of a path, or undefined when nothing is there. Any other error throws. */
	lstat(path: string): IndexStat | undefined;
	/** The names in a directory. Throws an error with a `code` when it cannot be listed. */
	readdir(path: string): string[];
	/** The current time in nanoseconds, on the clock file times use. */
	nowNs(): bigint;
}

export interface IndexInput {
	/** The roots, absolute and canonical. A root inside another or inside a pruned path is not walked twice. */
	roots: readonly string[];
	/** Paths never entered. */
	pruned: readonly string[];
}

/** Directories never entered at any depth, as in `paths/index.ts`. */
export const INDEX_PRUNED_NAMES: ReadonlySet<string> = new Set(["node_modules"]);

/** How close to its listing a directory's time may be before the next refresh relists it anyway: 2 s. */
export const RACY_NS = 2_000_000_000n;

const UNLISTABLE = new Set(["EACCES", "EPERM"]);

export const joinPath = (dir: string, name: string): string => (dir === "/" ? `/${name}` : `${dir}/${name}`);

export const indexEntryOf = (stat: IndexStat): IndexEntry => ({
	type: stat.type,
	ino: stat.ino,
	size: stat.size,
	mtime: stat.mtimeNs,
	ctime: stat.ctimeNs,
	mode: stat.mode,
});

export const sameEntry = (a: IndexEntry, b: IndexEntry): boolean =>
	a.type === b.type && a.ino === b.ino && a.size === b.size && a.mtime === b.mtime && a.ctime === b.ctime;

/** The roots to walk: canonical, without one inside another or inside a pruned path. */
export function walkRoots(input: IndexInput): string[] {
	const roots = [...new Set(input.roots.map(trimTrailingSlashes))].sort();
	return roots.filter(
		(root) =>
			!input.pruned.some((pruned) => within(root, pruned)) &&
			!roots.some((other) => other !== root && within(root, other)),
	);
}

/** Whether the walk enters the directory at `path` named `name`. */
export const entered = (path: string, name: string, pruned: readonly string[]): boolean =>
	!INDEX_PRUNED_NAMES.has(name) && !pruned.some((dir) => within(path, dir));

function listDir(dir: string, stat: IndexStat, fs: IndexFs): DirRecord {
	const now = fs.nowNs();
	const racy = now - stat.mtimeNs < RACY_NS || now - stat.ctimeNs < RACY_NS;
	const names = new Map<string, IndexEntry>();
	let listing: string[];
	try {
		listing = fs.readdir(dir);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code ?? "";
		if (UNLISTABLE.has(code))
			return { ino: stat.ino, mtime: stat.mtimeNs, ctime: stat.ctimeNs, racy: true, unlistable: true, names };
		if (code === "ENOENT" || code === "ENOTDIR")
			return { ino: stat.ino, mtime: stat.mtimeNs, ctime: stat.ctimeNs, racy: true, unlistable: false, names };
		throw error;
	}
	for (const name of listing) {
		const entry = fs.lstat(joinPath(dir, name));
		// Gone between the listing and the lstat.
		if (entry !== undefined) names.set(name, indexEntryOf(entry));
	}
	return { ino: stat.ino, mtime: stat.mtimeNs, ctime: stat.ctimeNs, racy, unlistable: false, names };
}

/**
 * The index now. With `previous`, a directory whose inode, mtime, and ctime match its old record (and which was not
 * racy or unlistable) keeps that record, and every other directory is listed again. Without it, every directory is
 * listed (a full walk).
 */
export function refreshIndex(previous: DirIndex | undefined, input: IndexInput, fs: IndexFs): DirIndex {
	const next: DirIndex = new Map();
	const stack = walkRoots(input);
	while (stack.length > 0) {
		const dir = stack.pop() as string;
		const stat = fs.lstat(dir);
		if (stat === undefined || stat.type !== "dir") continue;
		const old = previous?.get(dir);
		const same =
			old !== undefined &&
			!old.racy &&
			!old.unlistable &&
			old.ino === stat.ino &&
			old.mtime === stat.mtimeNs &&
			old.ctime === stat.ctimeNs;
		const record = same ? old : listDir(dir, stat, fs);
		next.set(dir, record);
		for (const [name, entry] of record.names) {
			const path = joinPath(dir, name);
			if (entry.type === "dir" && entered(path, name, input.pruned)) stack.push(path);
		}
	}
	return next;
}

export interface IndexChange {
	path: string;
	before: IndexEntry | undefined;
	after: IndexEntry | undefined;
}

/**
 * What changed between two indexes, entry by entry: added (`before` undefined), changed, and removed (`after`
 * undefined). A directory present in only one index has every entry added or removed. Sorted by path, so a directory
 * comes before what it holds.
 */
export function diffIndexes(before: DirIndex, after: DirIndex): IndexChange[] {
	const changes: IndexChange[] = [];
	const empty = new Map<string, IndexEntry>();
	for (const [dir, record] of after) {
		const old = before.get(dir);
		if (old === record) continue;
		const oldNames = old?.names ?? empty;
		for (const [name, entry] of record.names) {
			const was = oldNames.get(name);
			if (was === undefined || !sameEntry(was, entry))
				changes.push({ path: joinPath(dir, name), before: was, after: entry });
		}
		for (const [name, entry] of oldNames)
			if (!record.names.has(name)) changes.push({ path: joinPath(dir, name), before: entry, after: undefined });
	}
	for (const [dir, record] of before) {
		if (after.has(dir)) continue;
		for (const [name, entry] of record.names)
			changes.push({ path: joinPath(dir, name), before: entry, after: undefined });
	}
	return changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** The entry at an absolute path in an index, from its parent's record, or undefined. */
export function entryAt(index: DirIndex, path: string): IndexEntry | undefined {
	const slash = path.lastIndexOf("/");
	const dir = slash <= 0 ? "/" : path.slice(0, slash);
	return index.get(dir)?.names.get(path.slice(slash + 1));
}

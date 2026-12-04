// srt's leftover deny stubs (docs/plan.md P3b `paths/stubs.ts`, design "Protected paths and the post-command scan",
// G-0.9). On linux srt makes a placeholder on the host for each absent write deny under a writable root (the first
// missing component, an empty read-only file or an empty directory, srt dist/sandbox/linux-sandbox-utils.js:2265) and
// removes it only when its count of active sandboxes reaches zero. ikeda passes an absent deny only inside a git
// directory (an absent `hooks`, `paths/denies.ts`), so those are the only ones left behind when pi dies mid-command.
//
// Each session records the stub paths of its wraps, with its id and pid, in `<state>/stubs/<sessionId>.json` (mode 0600,
// in a mode 0700 directory of this user's), before the wrap makes them. A clean stop removes its record once srt was
// reset. At startup, before this session wraps anything, the stubs directory is checked as a private directory of this
// user's, and each record is read only when it is a regular file of this user's with no group or other bits, never
// through a symlink. Nothing at all is removed while any other session or run may be live: a record whose pid is not
// confirmed gone (only ESRCH confirms it), or a live process the session finds for another pi run or session (or none
// known, when liveness cannot be read). A detached wrap of a dead session may still be bound to a placeholder, and on
// linux unlinking a mount point detaches the mount in that sandbox. Otherwise each recorded path of a dead session that
// is still an empty read-only file or an empty directory is removed through `scan/hostfs.ts` (which never follows a
// symlink), anything else there is kept, and the record is deleted. The post-command scan asks `isStub` so an empty
// regular file with no write bit at a recorded path is not taken for a new protected file.
//
// The sweep runs only while this session holds `<state>/stubs/.lock`, made with O_CREAT | O_EXCL and holding its pid
// and a random token (`withStubLock`), and a session sweeps before its first wrap. So a session that starts while
// another unlinks stubs waits for that sweep to finish before it wraps anything (srt would make its own placeholders at
// those paths, which the sweep could then unlink, detaching the mount in the new sandbox). A `.lock` is never renamed
// aside, since one a live session made since it was read would then be gone. A lock whose pid is gone (ESRCH) is
// unlinked only under `<state>/stubs/.reclaim`, a second O_CREAT | O_EXCL lock, and only while `.lock` is still the
// file that was read (its device, inode, and text) and its pid is still gone. A holder unlinks `.lock` on release only
// while it is still the file this session made, so it never unlinks another contender's lock. A `.reclaim` is never
// unlinked by anyone but the contender that made it, even when its pid is gone: a startup that finds one waits, then
// fails naming it and its pid, and the human removes it once no ikeda session is starting. One lock held for longer
// than `STUB_LOCK_WAIT_MS` fails the startup. File effects are injected.
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from "node:fs";
import { userInfo } from "node:os";
import { posix } from "node:path";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { nodeStateFs } from "../state/files.ts";
import { within } from "./lists.ts";

export const StubRecordSchema = Type.Object(
	{
		version: Type.Literal(1),
		sessionId: Type.String(),
		pid: Type.Integer({ minimum: 1 }),
		paths: Type.Array(Type.String()),
	},
	{ additionalProperties: false },
);
export type StubRecord = Static<typeof StubRecordSchema>;

/** What a stub's removal did: removed it, found nothing there, or kept what is there and why (`hostfs.ts`). */
export type StubRemoval = { removed: true } | { removed: false; absent: true } | { removed: false; kept: string };

/** The state directory's stub records, on node's file system or a test's. */
export interface StubFs {
	/** Makes a mode 0700 directory, or checks one there is a real directory of this user's with mode 0700. */
	privateDir(path: string): void;
	/** Writes a file with `mode` through a temp file in the same directory renamed over the name. */
	writeAtomic(path: string, text: string, mode: number): void;
	/**
	 * A record's text, or undefined when it does not exist. Opened without following a symlink, and refused unless it is
	 * a regular file of this user's with no group or other permission bits.
	 */
	read(path: string): string | undefined;
	/** The names in a directory, or an empty list when it does not exist. */
	list(dir: string): string[];
	/** Removes a record file. */
	remove(path: string): void;
	/**
	 * Creates a file with `text` and mode 0600 with O_CREAT | O_EXCL (which never follows a symlink). Its identity, or
	 * undefined when something exists at `path`.
	 */
	createExclusive(path: string, text: string): LockFileId | undefined;
	/**
	 * A lock file's text and identity, read from one open file, or undefined when it does not exist. Opened without
	 * following a symlink, and refused unless it is a regular file of this user's with no group or other permission bits.
	 */
	readLock(path: string): LockFileRead | undefined;
}

/** A lock file's device and inode. */
export interface LockFileId {
	dev: bigint;
	ino: bigint;
}

/** A lock file's text and identity, from one open file. */
export interface LockFileRead {
	text: string;
	id: LockFileId;
}

const code = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

export const nodeStubFs: StubFs = {
	privateDir: (path) => nodeStateFs.privateDir(path),
	writeAtomic: (path, text, mode) => nodeStateFs.writeAtomic(path, text, mode),
	read: (path) => nodeStateFs.readPrivate(path),
	list(dir) {
		try {
			return readdirSync(dir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
	},
	remove: (path) => rmSync(path, { force: true }),
	createExclusive(path, text) {
		let fd: number;
		try {
			fd = openSync(path, "wx", 0o600);
		} catch (error) {
			if (code(error) === "EEXIST") return undefined;
			throw error;
		}
		try {
			const { dev, ino } = fstatSync(fd, { bigint: true });
			writeSync(fd, text);
			return { dev, ino };
		} finally {
			closeSync(fd);
		}
	},
	readLock(path) {
		let fd: number;
		try {
			fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		} catch (error) {
			if (code(error) === "ENOENT") return undefined;
			if (code(error) === "ELOOP" || code(error) === "EMLINK")
				throw new Error(`${path} is a symlink, so it was not read`);
			throw error;
		}
		try {
			const stat = fstatSync(fd, { bigint: true });
			if (!stat.isFile() || stat.uid !== BigInt(userInfo().uid) || (stat.mode & 0o077n) !== 0n)
				throw new Error(`${path} is not a private regular file of this user's, so it was not read`);
			return { text: readFileSync(fd, "utf8"), id: { dev: stat.dev, ino: stat.ino } };
		} finally {
			closeSync(fd);
		}
	},
};

export const stubsDir = (stateDir: string): string => posix.join(stateDir, "stubs");

/** The lock a startup sweep holds (`withStubLock`). Not a `.json` name, so the sweep never takes it for a record. */
export const stubLockPath = (stateDir: string): string => posix.join(stubsDir(stateDir), ".lock");

/** The lock held while a stale `.lock` is unlinked (`reclaimStaleLock`). Not a `.json` name either. */
export const stubReclaimPath = (stateDir: string): string => posix.join(stubsDir(stateDir), ".reclaim");

/** How long a startup waits for another session's stub lock before it fails. */
export const STUB_LOCK_WAIT_MS = 5000;
/** How often it checks the lock meanwhile. */
export const STUB_LOCK_STEP_MS = 50;

const StubLockSchema = Type.Object(
	{ pid: Type.Integer({ minimum: 1 }), token: Type.Optional(Type.String()) },
	{ additionalProperties: false },
);

export interface StubLockDeps {
	stateDir: string;
	fs: StubFs;
	/** This process's pid, which the lock holds. */
	pid: number;
	/** Whether a process is alive. Only ESRCH tells a pid is dead: any other answer counts as alive. */
	alive: (pid: number) => boolean;
	sleep: (ms: number) => Promise<void>;
	/** Defaults `STUB_LOCK_WAIT_MS` and `STUB_LOCK_STEP_MS`. */
	waitMs?: number;
	stepMs?: number;
}

/** The pid a lock's text names, or undefined when it names none (one being written, or not a lock). */
function lockOwner(text: string | undefined): number | undefined {
	try {
		const parsed: unknown = JSON.parse(text ?? "");
		return Value.Check(StubLockSchema, parsed) ? parsed.pid : undefined;
	} catch {
		return undefined;
	}
}

const sameLock = (a: LockFileRead, b: LockFileRead): boolean =>
	a.id.dev === b.id.dev && a.id.ino === b.id.ino && a.text === b.text;

/**
 * Unlinks the lock file at `path` only while it is still `held` (its device, inode, and text), so a lock another
 * contender made since is never unlinked.
 */
function removeIfSame(fs: LockFileDeps["fs"], path: string, held: LockFileRead): void {
	const now = fs.readLock(path);
	if (now !== undefined && sameLock(now, held)) fs.remove(path);
}

/** Who holds a lock, for the message when the wait runs out. */
const holderOf = (owner: number | undefined): string =>
	owner === undefined ? "a process that wrote no pid" : `the live process ${owner}`;

/**
 * One exclusive lock file and its reclaim lock (`withLockFile`): the private directory both live in, their paths, the
 * name the lock's errors give it, and what the human is told to do about one left behind.
 */
export interface LockFileSpec {
	dir: string;
	lock: string;
	reclaim: string;
	/** `stub lock`, `mirror lock`. */
	name: string;
	/** `remove it once no ikeda session is starting`. */
	advice: string;
}

/** What `withLockFile` waits and checks with. */
export interface LockFileDeps {
	fs: Pick<StubFs, "privateDir" | "createExclusive" | "readLock" | "remove">;
	/** This process's pid, which the lock holds. */
	pid: number;
	/** Whether a process is alive. Only ESRCH tells a pid is dead: any other answer counts as alive. */
	alive: (pid: number) => boolean;
	/** Waits between tries. A rejection ends the wait and is thrown. */
	sleep: (ms: number) => Promise<void>;
	waitMs: number;
	stepMs: number;
}

/**
 * Unlinks the stale lock that was read as `seen`, whose owner `dead` is gone, while holding the reclaim lock, and only
 * while the lock is still that file and `dead` is still gone. Returns undefined when the caller should try the lock
 * again at once, or who holds the reclaim lock when another contender does. A reclaim lock this call did not make is
 * never unlinked, even when its owner is gone, so a crashed reclaim fails every later contender until the human
 * removes it.
 */
function reclaimStaleLock(
	spec: LockFileSpec,
	deps: LockFileDeps,
	seen: LockFileRead,
	dead: number,
	text: string,
): string | undefined {
	const { fs } = deps;
	const { lock, reclaim } = spec;
	const id = fs.createExclusive(reclaim, text);
	if (id === undefined) {
		const other = fs.readLock(reclaim);
		if (other === undefined) return undefined;
		const owner = lockOwner(other.text);
		if (owner !== undefined && !deps.alive(owner))
			return `the reclaim lock ${reclaim} still names the process ${owner}, which is gone,`;
		return `the reclaim lock ${reclaim} is held by ${holderOf(owner)}`;
	}
	try {
		const now = fs.readLock(lock);
		if (now !== undefined && sameLock(now, seen) && lockOwner(now.text) === dead && !deps.alive(dead)) fs.remove(lock);
	} finally {
		removeIfSame(fs, reclaim, { text, id });
	}
	return undefined;
}

/**
 * Runs `work` while holding the stub lock (`withLockFile` on `<state>/stubs/.lock`). Throws when the stubs directory is
 * not a private directory of this user's, a lock cannot be read safely, or another live process holds it past `waitMs`.
 */
export function withStubLock<T>(deps: StubLockDeps, work: () => T | Promise<T>): Promise<T> {
	return withLockFile(
		{
			dir: stubsDir(deps.stateDir),
			lock: stubLockPath(deps.stateDir),
			reclaim: stubReclaimPath(deps.stateDir),
			name: "stub lock",
			advice: "remove it once no ikeda session is starting",
		},
		{
			fs: deps.fs,
			pid: deps.pid,
			alive: deps.alive,
			sleep: deps.sleep,
			waitMs: deps.waitMs ?? STUB_LOCK_WAIT_MS,
			stepMs: deps.stepMs ?? STUB_LOCK_STEP_MS,
		},
		work,
	);
}

/**
 * Runs `work` while holding the lock file `spec.lock`: created with O_CREAT | O_EXCL holding this pid and a random
 * token, and removed when `work` settles if it is still the file this call made. While another live process holds it,
 * retries every `stepMs` for up to `waitMs`, then throws naming the lock and its pid. A lock whose pid is gone (only
 * ESRCH) is reclaimed (`reclaimStaleLock`), and a reclaim lock left behind fails the same way, never unlinked. Throws
 * when `spec.dir` is not a private directory of this user's, or a lock cannot be read safely.
 */
export async function withLockFile<T>(spec: LockFileSpec, deps: LockFileDeps, work: () => T | Promise<T>): Promise<T> {
	deps.fs.privateDir(spec.dir);
	const { lock } = spec;
	const { waitMs, stepMs } = deps;
	const text = `${JSON.stringify({ pid: deps.pid, token: randomBytes(16).toString("hex") })}\n`;
	let held: LockFileRead | undefined;
	let waited = 0;
	for (;;) {
		const id = deps.fs.createExclusive(lock, text);
		if (id !== undefined) {
			held = { text, id };
			break;
		}
		const seen = deps.fs.readLock(lock);
		// Released between the two calls: take it now.
		if (seen === undefined) continue;
		const owner = lockOwner(seen.text);
		let holder = `the ${spec.name} ${lock} is still held by ${holderOf(owner)}`;
		if (owner !== undefined && !deps.alive(owner)) {
			const busy = reclaimStaleLock(spec, deps, seen, owner, text);
			if (busy === undefined) continue;
			holder = busy;
		}
		if (waited >= waitMs) throw new Error(`${holder} after ${waitMs} ms: ${spec.advice}`);
		await deps.sleep(stepMs);
		waited += stepMs;
	}
	try {
		return await work();
	} finally {
		removeIfSame(deps.fs, lock, held);
	}
}

/** A session id that is safe as a file name. */
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;

const recordPath = (stateDir: string, sessionId: string): string => {
	if (!SESSION_ID.test(sessionId)) throw new Error(`the session id ${JSON.stringify(sessionId)} is not a safe name`);
	return posix.join(stubsDir(stateDir), `${sessionId}.json`);
};

/**
 * The placeholders srt makes for a wrap's write denies: for each deny that does not exist and lies under a writable
 * root, its first missing component.
 */
export function stubPaths(
	denyWrite: readonly string[],
	allowWrite: readonly string[],
	exists: (path: string) => boolean,
): string[] {
	const found = new Set<string>();
	for (const deny of denyWrite) {
		if (exists(deny) || !allowWrite.some((root) => within(deny, root) && deny !== root)) continue;
		let dest = posix.normalize(deny);
		for (let parent = posix.dirname(dest); parent !== dest && !exists(parent); parent = posix.dirname(dest))
			dest = parent;
		found.add(dest);
	}
	return [...found].sort();
}

export interface StubRecorderDeps {
	stateDir: string;
	sessionId: string;
	pid: number;
	fs: StubFs;
}

/** This session's record of the stub paths its wraps passed srt. */
export class StubRecorder {
	private readonly deps: StubRecorderDeps;
	private readonly paths = new Set<string>();
	private written = false;

	constructor(deps: StubRecorderDeps) {
		this.deps = deps;
		recordPath(deps.stateDir, deps.sessionId);
	}

	/** Adds `paths` to the record, written before the wrap that makes them. Throws when it cannot be written. */
	record(paths: readonly string[]): void {
		const before = this.paths.size;
		for (const path of paths) this.paths.add(path);
		if (this.paths.size === before) return;
		const { deps } = this;
		deps.fs.privateDir(stubsDir(deps.stateDir));
		const record: StubRecord = {
			version: 1,
			sessionId: deps.sessionId,
			pid: deps.pid,
			paths: [...this.paths].sort(),
		};
		deps.fs.writeAtomic(recordPath(deps.stateDir, deps.sessionId), `${JSON.stringify(record)}\n`, 0o600);
		this.written = true;
	}

	/** Whether `path` is one of the recorded stub paths. */
	isStub(path: string): boolean {
		return this.paths.has(path);
	}

	/** Removes the record, after a stop that reset srt, which removed its placeholders. */
	forget(): void {
		if (!this.written) return;
		this.deps.fs.remove(recordPath(this.deps.stateDir, this.deps.sessionId));
		this.written = false;
	}
}

export interface SweepDeps {
	stateDir: string;
	fs: StubFs;
	/** Whether a process is alive. Only ESRCH tells a pid is dead: any other answer counts as alive. */
	alive: (pid: number) => boolean;
	/**
	 * Whether another pi run or ikeda session may be live, apart from the records' pids: a live process of one, or
	 * liveness that cannot be read. Asked after the records were listed.
	 */
	otherRunLive: () => boolean;
	/** Removes one stub path if it is still an empty read-only file or an empty directory (`hostfs.ts` `safeRemoveStub`). */
	remove: (path: string) => StubRemoval;
}

export interface SweepResult {
	/** Stub paths removed. */
	removed: string[];
	/** Paths kept, and why: not a stub any more, a live session's, or a removal that failed. */
	kept: Array<{ path: string; why: string }>;
	/** Record files deleted: their pid was dead, or they did not parse. */
	deleted: string[];
	/** Why nothing was removed, when another session or run may be live. */
	skipped?: string;
}

/**
 * Removes the stubs of every recorded session whose pid is dead, then its record, when no other session or run may be
 * live: otherwise it removes and deletes nothing, and the records wait for a later startup. Runs at startup before this
 * session wraps anything (G-0.9). A record whose removals failed for any reason but the path's own state is kept for the
 * next startup. Throws when the stubs directory is not a private directory of this user's, or a record cannot be read
 * safely.
 */
export function sweepDeadStubs(deps: SweepDeps): SweepResult {
	const result: SweepResult = { removed: [], kept: [], deleted: [] };
	const dir = stubsDir(deps.stateDir);
	deps.fs.privateDir(dir);
	const names = deps.fs.list(dir);
	if (names.length === 0) return result;
	const records: Array<{ file: string; record: StubRecord | undefined }> = names
		.filter((name) => name.endsWith(".json"))
		.sort()
		.map((name) => {
			const file = posix.join(dir, name);
			// A record that is not a private regular file throws here: it is never parsed, and never deleted.
			const text = deps.fs.read(file);
			let record: StubRecord | undefined;
			try {
				const parsed: unknown = JSON.parse(text ?? "");
				if (
					Value.Check(StubRecordSchema, parsed) &&
					`${parsed.sessionId}.json` === name &&
					SESSION_ID.test(parsed.sessionId)
				)
					record = parsed;
			} catch {
				// Deleted below as a record that does not parse.
			}
			return { file, record };
		});
	const live = records.filter(({ record }) => record !== undefined && deps.alive(record.pid));
	if (live.length > 0) {
		result.skipped = `the session of ${live.map(({ file }) => posix.basename(file)).join(", ")} may still be live`;
		return result;
	}
	if (deps.otherRunLive()) {
		result.skipped = "another pi run or ikeda session may be live, or liveness could not be read";
		return result;
	}
	for (const { file, record } of records) {
		let failed = false;
		for (const path of record?.paths ?? []) {
			if (!path.startsWith("/") || posix.normalize(path) !== path || path === "/") {
				result.kept.push({ path, why: "not an absolute normalized path" });
				continue;
			}
			try {
				const removal = deps.remove(path);
				if (removal.removed) result.removed.push(path);
				else if ("kept" in removal) result.kept.push({ path, why: removal.kept });
			} catch (error) {
				failed = true;
				result.kept.push({ path, why: error instanceof Error ? error.message : String(error) });
			}
		}
		if (failed) continue;
		deps.fs.remove(file);
		result.deleted.push(file);
	}
	return result;
}

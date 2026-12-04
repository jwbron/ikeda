// `sandbox_escalate` with `kind: "widen"` (docs/plan.md P4 `sandbox/escalate.ts`, design "Shell commands inside srt"):
// one command the judge (or the human, in `strict` mode) approves to run once with declared directories writable.
//
// Refused before the judge: `/`, the home directory, an ancestor of either, an ancestor of ikeda's state directory or
// of pi's agent or temp directories, a path holding a glob character, a path that is or lies in a protected path (an
// entry with or without a human lane, `approval/lane.ts` `protectedContaining`), and a directory with over
// `WIDEN_MAX_ENTRIES` entries, counted by a host walk that never follows a symlink, reads each directory through the
// descriptor it verified (one entry at a time on linux, the descriptor's names through the openat addon on macos, no
// more than the count can take), and stops at one past the limit. `SandboxSession.validateWidening`, which every
// widening goes through (`sandbox_escalate` and the `!` widened rerun alike), enforces that limit and adds the widened
// profile's own checks: an existing canonical directory, no write-list entry it is, holds, or lies in, and no git
// directory or protected working-tree name.
//
// A widening runs either a `command` or a named `script` with `args`, never both. A script is checked against the read
// policy as named and canonical before it is read (`SandboxSession.planWiden`), then read on the host (a regular file of
// at most `MAX_SCRIPT_BYTES`, the judge prompt's field limit, no symlink anywhere in its path, one hard link), and its
// whole text and SHA-256 go to the judge. Its allow grants no path: only the exact action (the script's hash and args)
// is cached, so neither an earlier directory grant nor this allow covers another script.
// On allow its exact bytes are written to a fresh mode 0400 pinned copy in a directory outside every writable root that
// no widening may reach (`writePinnedScript`), and ikeda builds the command itself: `/bin/sh <pinned copy> <args>`, each
// word shell-quoted. Just before the command is handed to the shell the original's hash and the pinned copy's are
// checked again, and a change in either refuses the command. The pinned copy is removed once the command ends.
//
// While a widened command runs, no other command, file tool spawn, worker restart, or foreign tool starts in this pi
// process: the runner, `write`, `edit`, `grep`, `find`, the file worker's (re)start, and every foreign tool call (from
// its `tool_call` to its `tool_result`) take `ExclusivityLock` shared, and a widened command or widened file write
// takes it exclusive. Holds are kept by tool call id, so a tool call nested in one holding the lock shared
// (`ctx.executeTool`) joins that hold at once instead of queueing behind a waiting widening, and a widening it asks for
// is refused at once: either would otherwise wait for its own ancestor forever. The at-any-depth denies are expanded under every declared path by the widened profile
// (`SandboxSession.profile`), which also keeps every `.git/config` read-only.
import { createHash, randomBytes } from "node:crypto";
import {
	type BigIntStats,
	closeSync,
	type Dir,
	constants as fsConstants,
	fstatSync,
	lstatSync,
	opendirSync,
	openSync,
	readlinkSync,
	realpathSync,
} from "node:fs";
import { posix } from "node:path";
import { type Static, Type } from "typebox";
import { ProtectedEscalationSchema } from "../approval/lane.ts";
import { type MacosOpenAt, macosOpenAt } from "../fs/macos-openat.ts";
import { UNTRUSTED_FIELD_BYTES } from "../judge/prompt.ts";
import { expandPath, hasGlob, trimTrailingSlashes, unique, withinDeny } from "../paths/lists.ts";
import { safeCreateNew, safeReadSnapshot, safeRemove } from "../scan/hostfs.ts";
import { ProfileError, tooBroad } from "./profiles.ts";

/** The most entries a widened directory may hold, its whole tree counted. */
export const WIDEN_MAX_ENTRIES = 50_000;
/**
 * The largest script a widened command may name, in bytes: the judge prompt's field limit (`judge/prompt.ts`
 * `UNTRUSTED_FIELD_BYTES`), so the judge is always shown a script whole and never a cut one.
 */
export const MAX_SCRIPT_BYTES = UNTRUSTED_FIELD_BYTES;

/** A widening refused before the judge. A ProfileError, so the runner takes it for the caller's mistake. */
export class WidenRefusal extends ProfileError {
	override name = "WidenRefusal";
}

const P = ProtectedEscalationSchema.properties;

/** `sandbox_escalate`'s parameters: `kind: "protected"` (`approval/lane.ts`) or `kind: "widen"`. */
export const EscalationSchema = Type.Object(
	{
		kind: Type.Union([Type.Literal("protected"), Type.Literal("widen")], {
			description:
				'"protected": a write to a protected path, which the human approves. "widen": one command run with declared directories writable, which the judge approves.',
		}),
		operation: Type.Optional(P.operation),
		reason: Type.String({ description: "Why the change is needed, shown to the judge or the human." }),
		path: P.path,
		content: P.content,
		edits: P.edits,
		command: Type.Optional(
			Type.String({ description: "For bash, and for widen without a script: the one command to run." }),
		),
		paths: Type.Optional(
			Type.Array(Type.String(), {
				description:
					"For bash: the protected paths the command may write. For widen: the existing directories the command may write.",
			}),
		),
		script: Type.Optional(
			Type.String({
				description:
					"For widen, instead of command: a script file ikeda runs with /bin/sh and args. The judge reads its content, and ikeda runs a read-only copy of exactly those bytes.",
			}),
		),
		args: Type.Optional(
			Type.Array(Type.String(), {
				description: "For widen with a script: the script's arguments, each passed as one word.",
			}),
		),
	},
	{ additionalProperties: false },
);
export type EscalationParams = Static<typeof EscalationSchema>;

/** One widen request, checked, with its paths absolute. */
export interface WidenRequest {
	/** The command as the judge sees it: as given, or for a script `/bin/sh <script> <args>`, each word quoted. */
	command: string;
	reason: string;
	paths: string[];
	script: string | undefined;
	/** A script's arguments. Empty without a script. */
	args: string[];
}

/** One word for `/bin/sh`, single-quoted. */
export const shellWord = (word: string): string => `'${word.replaceAll("'", "'\\''")}'`;

/** The command that runs a script: `/bin/sh <script> <args>`, each word quoted, so no argument is read as shell. */
export const scriptCommand = (script: string, args: readonly string[]): string =>
	["/bin/sh", ...[script, ...args].map(shellWord)].join(" ");

/** A path from the agent made absolute: `~` and `~/` expand to the home directory, a relative one is from `cwd`. */
const absolute = (path: string, cwd: string, home: string): string =>
	path === "~" || path.startsWith("~/") ? expandPath(home, path) : trimTrailingSlashes(posix.resolve(cwd, path));

/** The widen request in `params`, or an error naming what is missing or does not belong. Globs refuse as submitted. */
export function widenRequest(params: EscalationParams, cwd: string, home: string): WidenRequest {
	if (params.kind !== "widen") throw new Error('a widen request needs kind "widen"');
	if (
		params.operation !== undefined ||
		params.path !== undefined ||
		params.content !== undefined ||
		params.edits !== undefined
	)
		throw new Error(
			"a widen escalation takes command or script and args, and paths, not operation, path, content, or edits",
		);
	const reason = params.reason.trim();
	if (reason.length === 0) throw new Error("sandbox_escalate needs a reason");
	if (params.script !== undefined && params.command !== undefined)
		throw new Error(
			"a widen escalation takes a command or a script with args, not both: ikeda builds the command that runs a script",
		);
	if (params.script === undefined && params.args !== undefined)
		throw new Error("a widen escalation takes args only with a script");
	if (params.script === undefined && !params.command?.trim())
		throw new Error("a widen escalation needs a command or a script");
	const raw = params.paths ?? [];
	if (raw.length === 0) throw new Error("a widen escalation needs the directories the command writes");
	for (const path of [...raw, ...(params.script === undefined ? [] : [params.script])])
		if (hasGlob(path))
			throw new WidenRefusal(`${path} holds a glob character (* ? [ ] { }), which a widening never takes`);
	const paths = unique(raw.map((path) => absolute(path, cwd, home)));
	const script = params.script === undefined ? undefined : absolute(params.script, cwd, home);
	const args = [...(params.args ?? [])];
	const command = script === undefined ? (params.command ?? "") : scriptCommand(script, args);
	return { command, reason, paths, script, args };
}

export interface WidenGuard {
	home: string;
	/** ikeda's state directory and pi's agent and temp directories: no widened path may be or hold one. */
	guarded: readonly string[];
	caseInsensitive: boolean;
}

/**
 * Why `path` may never be widened whatever the file system holds, or undefined: not absolute, `/`, the home directory
 * or an ancestor of it, or an ancestor of (or equal to) a guarded directory.
 */
export function widenPathRefusal(path: string, guard: WidenGuard): string | undefined {
	if (!path.startsWith("/")) return `${path} is not an absolute path`;
	const lexical = trimTrailingSlashes(posix.normalize(path));
	if (tooBroad(lexical, guard.home, guard.caseInsensitive))
		return `${lexical} is / or the home directory or an ancestor of it, which is never widened`;
	const held = guard.guarded.find((dir) => withinDeny(dir, lexical, guard.caseInsensitive));
	if (held !== undefined) return `${lexical} holds ${held}, which is never widened`;
	return undefined;
}

/** One entry of a directory being counted. `isDirectory` is false for a symlink, which is never followed. */
export interface ListedEntry {
	name: string;
	isDirectory(): boolean;
}

/**
 * A directory open for counting, its entries handed out one at a time. On linux they are read one at a time too, so a
 * huge flat directory is never held in memory. On macos the openat addon reads the descriptor's names at once, at most
 * as many as the count can still take.
 */
export interface DirListing {
	/** The next entry, or null once the directory is read through. */
	next(): ListedEntry | null;
	/** Closes the listing and every descriptor it holds. */
	close(): void;
}

/**
 * Opens a directory for `countEntries`, which needs at most `maxEntries` of its entries (all of them when undefined).
 * Throws when it is not a directory reached without a symlink.
 */
export type OpenListing = (dir: string, maxEntries?: number) => DirListing;

const sameInode = (a: BigIntStats, b: BigIntStats): boolean => a.dev === b.dev && a.ino === b.ino;

/** The open flag that refuses a symlink: in any component on macos (O_NOFOLLOW_ANY), the last one on linux. */
const noFollowFlag = (): number =>
	process.platform === "darwin" ? macosOpenAt().O_NOFOLLOW_ANY : fsConstants.O_NOFOLLOW;

/**
 * Whether the entry `name` of the directory open at `dirFd` is a directory, without following a symlink: opened
 * relative to the descriptor (`readdirAt`'s directory, never one reached by name) with O_DIRECTORY and O_NOFOLLOW. A
 * symlink or any other file is not. An entry that cannot be opened for another reason (no permission) counts as a
 * directory, so the walk tries to list it and refuses what it cannot count.
 */
function isDirectoryAt(openat: MacosOpenAt, dirFd: number, name: string): boolean {
	let fd: number;
	try {
		fd = openat.openAt(
			dirFd,
			name,
			fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
		);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code !== "ENOTDIR" && code !== "ELOOP" && code !== "ENOENT";
	}
	closeSync(fd);
	return true;
}

/**
 * Opens `dir` for counting without following a symlink: an lstat that must show a directory, an open with
 * `noFollowFlag`, and the descriptor's device and inode compared with the lstat. On linux the descriptor's own path
 * (`/proc/self/fd/<fd>`) must be `dir`, which refuses a symlink in an earlier component, and the listing reads that
 * descriptor. On macos, where O_NOFOLLOW_ANY already refused one, the listing reads the same descriptor through the
 * openat addon (`readdirAt`), and tells a directory entry from relative opens on it (`isDirectoryAt`), so the walk
 * never reads a directory reached by name again, which a swap could have replaced after the checks.
 */
export const openListing: OpenListing = (dir, maxEntries) => {
	const before = lstatSync(dir, { bigint: true });
	if (before.isSymbolicLink()) throw new Error(`${dir} is a symlink, which is never followed`);
	if (!before.isDirectory()) throw new Error(`${dir} is not a directory`);
	const fd = openSync(dir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NONBLOCK | noFollowFlag());
	let listed: Dir | undefined;
	let names: string[] | undefined;
	let openat: MacosOpenAt | undefined;
	try {
		const opened = fstatSync(fd, { bigint: true });
		if (!opened.isDirectory() || !sameInode(before, opened)) throw new Error(`${dir} changed while it was counted`);
		if (process.platform === "darwin") {
			openat = macosOpenAt();
			// The addon stops reading at `maxEntries`, so a huge flat directory is never read or sorted whole.
			names = openat.readdirAt(fd, maxEntries);
		} else {
			const self = `/proc/self/fd/${fd}`;
			if (readlinkSync(self) !== dir) throw new Error(`${dir} has a symlink in its path`);
			listed = opendirSync(self);
		}
	} catch (error) {
		try {
			listed?.closeSync();
		} finally {
			closeSync(fd);
		}
		throw error;
	}
	if (names !== undefined && openat !== undefined) {
		const entries = names;
		const addon = openat;
		let at = 0;
		let closed = false;
		return {
			next: () => {
				if (closed) throw new Error(`the listing of ${dir} is closed`);
				const name = entries[at++];
				if (name === undefined) return null;
				return { name, isDirectory: () => isDirectoryAt(addon, fd, name) };
			},
			close: () => {
				if (closed) return;
				closed = true;
				closeSync(fd);
			},
		};
	}
	const dirHandle = listed;
	if (dirHandle === undefined) {
		closeSync(fd);
		throw new Error(`${dir} could not be listed`);
	}
	return {
		next: () => dirHandle.readSync(),
		close: () => {
			try {
				dirHandle.closeSync();
			} finally {
				closeSync(fd);
			}
		},
	};
};

const why = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The entries under `dir`, its whole tree, taken one at a time and stopped at `limit + 1`, so a huge tree costs at most
 * that many entries' work, a huge flat directory too (each listing is opened for no more than the count can take). A
 * symlink is counted, never followed, and a directory swapped for one while it is counted is refused (`openListing`). Every listing is closed before this returns or throws. Throws a
 * WidenRefusal when a directory cannot be listed, since what it holds is unknown.
 */
export function countEntries(dir: string, limit: number = WIDEN_MAX_ENTRIES, open: OpenListing = openListing): number {
	let count = 0;
	const pending = [dir];
	for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
		let listing: DirListing;
		try {
			// One past what is left of the limit is all this walk can take from it.
			listing = open(next, limit - count + 1);
		} catch (error) {
			throw new WidenRefusal(`${next} cannot be listed (${why(error)}), so its size is unknown`);
		}
		try {
			for (;;) {
				let entry: ListedEntry | null;
				try {
					entry = listing.next();
				} catch (error) {
					throw new WidenRefusal(`${next} cannot be listed (${why(error)}), so its size is unknown`);
				}
				if (entry === null) break;
				count++;
				if (count > limit) return count;
				if (entry.isDirectory()) pending.push(posix.join(next, entry.name));
			}
		} finally {
			try {
				listing.close();
			} catch {
				// The count stands. A listing that failed to close holds nothing more this walk reads.
			}
		}
	}
	return count;
}

/** Throws a WidenRefusal when `dir` holds more than `limit` entries. */
export function checkWidenSize(dir: string, limit: number = WIDEN_MAX_ENTRIES, open: OpenListing = openListing): void {
	if (countEntries(dir, limit, open) > limit)
		throw new WidenRefusal(`${dir} holds over ${limit} entries, which is too large to widen`);
}

/** A script as the judge saw it. */
export interface ScriptSnapshot {
	path: string;
	sha256: string;
	content: string;
}

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** The bytes of the script at a canonical absolute path: a regular file with one link, no symlink in its path. */
function scriptBytes(path: string, maxBytes: number): Buffer {
	const parent = posix.dirname(path);
	let real: string;
	try {
		real = realpathSync.native(parent);
	} catch (error) {
		throw new WidenRefusal(
			`the script ${path} cannot be read (${error instanceof Error ? error.message : String(error)})`,
		);
	}
	if (real !== parent) throw new WidenRefusal(`the script ${path} has a symlink in its path (${parent} is ${real})`);
	try {
		return safeReadSnapshot("/", path.slice(1), { maxBytes }).bytes;
	} catch (error) {
		throw new WidenRefusal(
			`the script ${path} cannot be read as one regular file (${error instanceof Error ? error.message : String(error)})`,
		);
	}
}

/** Reads a named script for the judge: its UTF-8 text and SHA-256. Throws a WidenRefusal. */
export function readScript(path: string, maxBytes: number = MAX_SCRIPT_BYTES): ScriptSnapshot {
	if (!path.startsWith("/") || posix.normalize(path) !== path)
		throw new WidenRefusal(`the script ${path} is not a normalized absolute path`);
	const bytes = scriptBytes(path, maxBytes);
	const content = bytes.toString("utf8");
	if (!Buffer.from(content, "utf8").equals(bytes))
		throw new WidenRefusal(`the script ${path} is not UTF-8 text, so the judge cannot read it`);
	return { path, sha256: sha256(bytes), content };
}

/** Checks, just before the command runs, that the script is still the one the judge saw. Throws a WidenRefusal. */
export function verifyScript(script: ScriptSnapshot, maxBytes: number = MAX_SCRIPT_BYTES): void {
	let now: string;
	try {
		now = sha256(scriptBytes(script.path, maxBytes));
	} catch (error) {
		throw new WidenRefusal(
			`the script ${script.path} changed after it was judged, so the command did not run (${error instanceof Error ? error.message : String(error)})`,
		);
	}
	if (now !== script.sha256)
		throw new WidenRefusal(
			`the script ${script.path} changed after it was judged (sha256 ${script.sha256} is now ${now}), so the command did not run`,
		);
}

/**
 * Writes the judged bytes of `script` to a fresh pinned copy in `dir`, a directory no sandboxed process can write: a new
 * file (O_CREAT and O_EXCL, no symlink on the way) of mode 0400 under a random name. Returns its path. Throws a
 * WidenRefusal.
 */
export function writePinnedScript(dir: string, script: ScriptSnapshot): string {
	const path = posix.join(dir, `${randomBytes(16).toString("hex")}.sh`);
	try {
		if (realpathSync.native(dir) !== dir) throw new Error(`${dir} is not canonical`);
		const bytes = Buffer.from(script.content, "utf8");
		if (sha256(bytes) !== script.sha256) throw new Error("its text no longer has the judged sha256");
		safeCreateNew("/", path.slice(1), { type: "file", mode: 0o400, bytes: () => bytes });
	} catch (error) {
		throw new WidenRefusal(
			`the judged script ${script.path} could not be pinned (${error instanceof Error ? error.message : String(error)}), so the command did not run`,
		);
	}
	return path;
}

/**
 * Checks, just before the command runs, that the pinned copy at `path` is still a mode 0400 regular file with exactly
 * the judged bytes. Throws a WidenRefusal.
 */
export function verifyPinnedScript(path: string, script: ScriptSnapshot, maxBytes: number = MAX_SCRIPT_BYTES): void {
	let now: string;
	try {
		if ((lstatSync(path).mode & 0o7777) !== 0o400) throw new Error("its mode is not 0400");
		now = sha256(scriptBytes(path, maxBytes));
	} catch (error) {
		throw new WidenRefusal(
			`the pinned copy of ${script.path} changed, so the command did not run (${error instanceof Error ? error.message : String(error)})`,
		);
	}
	if (now !== script.sha256)
		throw new WidenRefusal(
			`the pinned copy of ${script.path} changed (sha256 ${script.sha256} is now ${now}), so the command did not run`,
		);
}

/** Removes a pinned copy once its command ended. Best effort: the session's stop removes the directory. */
export function removePinnedScript(path: string): void {
	try {
		safeRemove("/", path.slice(1));
	} catch {
		// Left for the session's stop, which removes the whole directory.
	}
}

interface Waiter {
	exclusive: boolean;
	owner: string | undefined;
	/** Queued by `sharedJoining`: granted into any active shared hold, ahead of a waiting exclusive request. */
	joining: boolean;
	grant: () => void;
}

/**
 * The widening exclusivity lock: any number of shared holders (commands, file writes and spawns, worker starts, foreign
 * tools) or one exclusive holder (a widened command or widened file write). Waiters are granted in arrival order,
 * consecutive shared waiters together, so a widened command waits only for the holders before it and nothing that
 * arrives after it starts before it ends.
 *
 * A hold may name its owner, the tool call id, and a nested tool call (one a tool made through `ctx.executeTool`, its
 * `parentToolCallId` recorded with `nest`) is judged by what its ancestors hold: when one of them, or the call itself,
 * holds the lock shared, a shared request joins that hold at once, never queued behind a waiting exclusive one, which
 * would wait for the ancestor forever, and an exclusive request is refused at once (`NestedExclusiveRefusal`) for the
 * same reason.
 */
export class ExclusivityLock {
	#shared = 0;
	#exclusive = false;
	readonly #waiting: Waiter[] = [];
	/** The shared holds by owner (tool call id), counted, since one call may hold several (its span and a spawn). */
	readonly #leases = new Map<string, number>();
	/** Each nested tool call's parent, from its `tool_call` until its execution ends. */
	readonly #parents = new Map<string, string>();

	/** Records that the tool call `toolCallId` was made by the tool call `parentToolCallId`. */
	nest(toolCallId: string, parentToolCallId: string): void {
		if (toolCallId !== parentToolCallId) this.#parents.set(toolCallId, parentToolCallId);
	}

	/** Forgets a nested tool call's parent once its execution ended. */
	unnest(toolCallId: string): void {
		this.#parents.delete(toolCallId);
	}

	/** Forgets every nested tool call's parent, at the end of an agent run. */
	unnestAll(): void {
		this.#parents.clear();
	}

	/** The tool call, `owner` itself or one of its ancestors, that holds the lock shared now, or undefined. */
	sharedHolder(owner: string | undefined): string | undefined {
		const seen = new Set<string>();
		for (let id = owner; id !== undefined && !seen.has(id); id = this.#parents.get(id)) {
			seen.add(id);
			if ((this.#leases.get(id) ?? 0) > 0) return id;
		}
		return undefined;
	}

	/**
	 * Runs `work` holding the lock shared, for `owner` when given. Rejects when `signal` aborts before the lock is
	 * granted.
	 */
	shared<T>(work: () => Promise<T>, signal?: AbortSignal, owner?: string): Promise<T> {
		return this.#hold(false, work, signal, owner);
	}

	/**
	 * Runs `work` holding the lock shared, with no owner, joining at once any shared hold active now rather than queueing
	 * behind a waiting exclusive request. For the session file worker's start and restart, which a file call holding the
	 * lock shared (or nested in a tool call that does) waits for: queued behind a widening that waits for that hold, the
	 * restart would wait forever. Joining keeps the lock's guarantee, since no exclusive hold is granted while a shared
	 * one is active. With none active the restart queues, and joins the first shared hold granted after (`#pump`), so a
	 * shared call granted when a widening ends, which waits for this restart, never waits behind the next widening too.
	 */
	async sharedJoining<T>(work: () => Promise<T>): Promise<T> {
		if (this.#shared === 0) await this.#acquire(false, undefined, undefined, true);
		else this.#take(false, undefined);
		return this.#run(false, work, undefined);
	}

	/**
	 * Runs `work` holding the lock alone, for `owner` when given. Rejects when `signal` aborts before the lock is granted,
	 * and at once with a `NestedExclusiveRefusal` when `owner` or an ancestor of it holds the lock shared.
	 */
	exclusive<T>(work: () => Promise<T>, signal?: AbortSignal, owner?: string): Promise<T> {
		return this.#hold(true, work, signal, owner);
	}

	/**
	 * Takes the lock shared for work that spans events (a foreign tool from its `tool_call` to its `tool_result`), for
	 * `owner` when given, and resolves with the release, which may be called any number of times. Rejects when `signal`
	 * aborts before the lock is granted.
	 */
	async acquireShared(signal?: AbortSignal, owner?: string): Promise<() => void> {
		await this.#acquire(false, signal, owner);
		let held = true;
		return () => {
			if (!held) return;
			held = false;
			this.#release(false, owner);
		};
	}

	/** The holders and waiters now, for tests and the audit log. */
	get state(): { shared: number; exclusive: boolean; waiting: number } {
		return { shared: this.#shared, exclusive: this.#exclusive, waiting: this.#waiting.length };
	}

	async #hold<T>(
		exclusive: boolean,
		work: () => Promise<T>,
		signal: AbortSignal | undefined,
		owner: string | undefined,
	): Promise<T> {
		await this.#acquire(exclusive, signal, owner);
		return this.#run(exclusive, work, owner);
	}

	/** Runs `work` in a hold already taken, and releases it after. */
	async #run<T>(exclusive: boolean, work: () => Promise<T>, owner: string | undefined): Promise<T> {
		try {
			return await work();
		} finally {
			this.#release(exclusive, owner);
		}
	}

	#release(exclusive: boolean, owner: string | undefined): void {
		if (exclusive) this.#exclusive = false;
		else {
			this.#shared--;
			if (owner !== undefined) {
				const left = (this.#leases.get(owner) ?? 1) - 1;
				if (left > 0) this.#leases.set(owner, left);
				else this.#leases.delete(owner);
			}
		}
		this.#pump();
	}

	#free(exclusive: boolean): boolean {
		return exclusive ? !this.#exclusive && this.#shared === 0 : !this.#exclusive;
	}

	#take(exclusive: boolean, owner: string | undefined): void {
		if (exclusive) this.#exclusive = true;
		else {
			this.#shared++;
			if (owner !== undefined) this.#leases.set(owner, (this.#leases.get(owner) ?? 0) + 1);
		}
	}

	#acquire(
		exclusive: boolean,
		signal: AbortSignal | undefined,
		owner: string | undefined,
		joining = false,
	): Promise<void> {
		signal?.throwIfAborted();
		const holder = this.sharedHolder(owner);
		if (holder !== undefined) {
			if (exclusive) return Promise.reject(new NestedExclusiveRefusal(holder));
			// The ancestor's shared hold keeps any exclusive holder out, so this joins it without queueing.
			this.#take(false, owner);
			return Promise.resolve();
		}
		if (this.#waiting.length === 0 && this.#free(exclusive)) {
			this.#take(exclusive, owner);
			return Promise.resolve();
		}
		return new Promise<void>((resolve, reject) => {
			const onAbort = () => {
				const at = this.#waiting.indexOf(waiter);
				if (at >= 0) this.#waiting.splice(at, 1);
				reject(signal?.reason ?? new Error("aborted"));
				this.#pump();
			};
			const waiter: Waiter = {
				exclusive,
				owner,
				joining,
				grant: () => {
					signal?.removeEventListener("abort", onAbort);
					resolve();
				},
			};
			this.#waiting.push(waiter);
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	/**
	 * Grants waiters in arrival order while the first one can be granted, then, while a shared hold is active, every
	 * queued `sharedJoining` waiter, ahead of a waiting exclusive request.
	 */
	#pump(): void {
		for (;;) {
			const head = this.#waiting[0];
			const at =
				head !== undefined && this.#free(head.exclusive)
					? 0
					: this.#shared > 0
						? this.#waiting.findIndex((waiter) => waiter.joining)
						: -1;
			const waiter = at >= 0 ? this.#waiting.splice(at, 1)[0] : undefined;
			if (waiter === undefined) return;
			this.#take(waiter.exclusive, waiter.owner);
			waiter.grant();
		}
	}
}

/**
 * An exclusive hold (a widened command or widened file write) asked for by a tool call that, or whose ancestor, holds
 * the lock shared: granting it would wait for that hold to end, which waits for this call. Refused before any wait.
 */
export class NestedExclusiveRefusal extends WidenRefusal {
	override name = "NestedExclusiveRefusal";
	constructor(holder: string) {
		super(
			`this widening was requested from inside the tool call ${holder}, which holds the widening lock shared until it ends, so it would wait for itself forever`,
		);
	}
}

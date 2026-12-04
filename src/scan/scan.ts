// The post-command scan (docs/plan.md P3a `scan/scan.ts`, design "Protected paths and the post-command scan", G-0.14).
// srt on linux takes no write patterns and ikeda passes it no absent-path deny outside a git directory, so a command
// can create a protected name (`.envrc`, `.pi`, a hook in a new repository, an absent policy `denyWrite` path) or change
// `.git/config`, which foreground commands may write from P3a. This scan finds and reverts those changes after each
// foreground command, once `killCommandTree` has finished, so no sandboxed process is left to race it.
//
// Before a command: the index of the writable roots (`dirindex.ts`) is brought up to date, and host-side copies are
// taken of every protected file and of every repository's `.git/config`. What changed since the last scan is the
// human's (no command was running), so it is taken as it is. After the command: the index again, relisting only the
// directories whose mtime or ctime changed, every protected file checked by its own `lstat` (an in-place edit changes
// no directory), every `.git/config` read and compared with its copy, and every 20th command a full walk in a worker
// thread that the next command waits for (G-0.14's fallback), bounded at 60 s. Foreground commands run one at a time
// (pi runs tool calls in parallel): each waits for the one before it to be reviewed before its own snapshot, so each
// is reviewed and counted on its own. A full walk keeps a change to a path every wrap since the last full walk denied,
// as the human's, and its reverts are shown at once (`reverted`), since no command result carries them.
//
// The writable roots of a widened command are the session's and its widened paths, the same ones its wrap writes. Its
// review ends with a full walk, since the scheduled one walks only the roots of the review before it. A command admitted
// that never ran (its profile or wrap failed, or its working directory was missing) lets the next one in without a review
// or a count (`cancel`). A session that closes cancels the scheduled full walk, the pre-command walk of a command that
// has not launched, and the commands not yet admitted first (`cancelPendingWalks`), and still reviews the commands that
// ran.
//
// The protected set: the at-any-depth working-tree names and git-directory entries (`paths/gitdirs.ts`), the directory
// each repository's effective `core.hooksPath` names (from the system and global configs, includes followed, and the
// repository's own, a linked worktree's from its repository's), and every write-list entry and policy `denyWrite`
// path under a writable root (from P2b those are kernel-denied only when they exist). A `config.worktree` counts whether
// or not `extensions.worktreeConfig` is on, so the directories with and without it are both protected. A hooks
// directory that becomes effective is taken whole, so its existing hooks get copies and kernel denies before the next
// wrap. One that a command's new git directory makes effective is protected in that command's review already, from the
// configs as they were before it, so a hook it wrote there is reverted, and every file already in it is compared by its
// own lstat with the index from before the command, so one it edited in place is moved to the quarantine. A submodule's
// relative `core.hooksPath` is taken from its checkout, the one its `core.worktree` names. A change to a
// protected path that a kernel deny covered for the whole command cannot have come from the sandbox, so it is kept
// and its copy refreshed. Any other new or changed protected path is moved to the quarantine (`quarantine.ts`), the copy is put back (a new path is
// only removed), and the revert is reported to the agent and the human, audited, and counted: outside
// `${sessionTmp}`, the third revert closes the session. A changed `.git/config` is checked against
// `git/config-allow.ts` and reverted the same way when a key is outside the list. A `config` that appears in a
// repository that had none is checked as a change from an empty one before it becomes the copy.
//
// A new git directory is accepted when its config passes the list as a new repository's, its `hooks` holds only
// git's stock `*.sample` files, and its redirect files pass `verifyGitRedirect` and name their own repository: a
// `commondir` only in `<common>/worktrees/<name>`, naming `<common>`, together with a `gitdir` naming a `.git` file that
// names the directory back (either one alone is reverted). A new `.git` file is accepted only when the git directory it names points back to it: a linked
// worktree's `worktrees/<name>` whose `gitdir` names it and whose `commondir` names the repository holding it, or a
// submodule's git directory whose `core.worktree` names its directory. Each part of a new repository that fails is
// reverted on its own, except in a new linked worktree's directory: when a part of it fails, its `commondir`, its
// `gitdir`, and its checkout's new `.git` are reverted with it. A submodule URL a command adds must be the one the `.gitmodules` copies of the repository's
// checkouts (its main working tree and each linked worktree) named at the snapshot before it, and a name two checkouts
// give different URLs takes none. A new protected working-tree name is reverted in a
// new repository's working tree too, a clone's included: a local `git init` and commit would match its `HEAD` as well
// as a clone does, so until P6's git broker can name the commits it fetched, nothing proves where the bytes came from.
//
// New files matching the read patterns, and the protected names and git directories found, go to the secret-file
// index (`paths/index.ts`) before the next wrap. A scan that fails closes the session. Every mutation goes through
// `hostfs.ts`, which refuses a symlink anywhere on the way. Each revert outside `${sessionTmp}` is counted as it
// completes, so a later revert that fails in the same scan loses none.
//
// A background wrap runs between scans, so before one the session asks for every repository's git directory and
// `config` as they are now (`gitInventory`), from a refresh of the index the scan does not keep.
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { posix } from "node:path";
import type { Json } from "../audit/log.ts";
import { checkGitConfig, type GitConfigCheck, type GitConfigCheckInput, parseGitConfig } from "../git/config-allow.ts";
import {
	effectiveHooksPaths,
	type GitDirKind,
	gitDirKind,
	isProtectedWritePath,
	physicalPath,
	trustedHooksPathValues,
	verifyGitRedirect,
} from "../paths/gitdirs.ts";
import type { EntryType, ScanFindings } from "../paths/index.ts";
import { matchesReadPattern, trimTrailingSlashes, unique, within, withinDeny } from "../paths/lists.ts";
import {
	type DirIndex,
	diffIndexes,
	entryAt,
	type IndexChange,
	type IndexEntry,
	type IndexFs,
	type IndexInput,
	indexEntryOf,
	joinPath,
	refreshIndex,
	sameEntry,
} from "./dirindex.ts";
import { sha256 } from "./git-host.ts";
import { HostFsRefused, safeMakeDir, safeMoveToQuarantine, safeReadFile, safeWriteFile } from "./hostfs.ts";
import { nodeIndexFs, walkIndexInWorker } from "./node-fs.ts";
import { Quarantine } from "./quarantine.ts";

/** A full walk every this many scans (G-0.14). */
export const FULL_WALK_EVERY = 20;
/** Reverts outside `${sessionTmp}` that close the session. */
export const REVERT_LIMIT = 3;

/** What the scan needs from the session at each snapshot. */
export interface ScanContext {
	/** The writable roots, as configured, with a widened command's validated paths (as its wrap has them). */
	roots: readonly string[];
	/** Paths not walked (`${userCache}`). */
	pruned: readonly string[];
	sessionTmp: string;
	/** Every write-list entry and policy `denyWrite` path, absolute. Those under a writable root are protected. */
	explicit: readonly string[];
}

export interface ScanRevert {
	path: string;
	reason: string;
	/** The quarantine entry holding what was there, when something was moved. */
	quarantineId?: string;
	/** Whether the copy was put back (a changed or removed path), as opposed to only removed. */
	restored: boolean;
	/** Whether it counts toward closing the session: outside `${sessionTmp}`. */
	counted: boolean;
	/** A remote was added or changed, which the user does. */
	remoteChanged?: boolean;
}

export interface ScanReport {
	reverts: ScanRevert[];
	/** Changes to protected paths a kernel deny covered, kept as the human's. */
	kept: string[];
}

export interface PostCommandScanDeps {
	/** The context for the session's writable roots, and with `widen` a widened command's. */
	context: (widen?: readonly string[]) => Promise<ScanContext>;
	stateDir: string;
	sessionId: string;
	home: string;
	caseInsensitive: boolean;
	/** Hands what the scan found to the secret-file index, before the next wrap. */
	findings: (findings: ScanFindings) => void;
	/**
	 * Counts one revert in the session tree and returns the total: at once in the root, and from the root's tree service
	 * in a child, whose answer the review waits for before it returns. A throw or a rejection closes the session, since
	 * the revert limit could not be enforced.
	 */
	addRevert: () => number | Promise<number>;
	close: (reason: string) => void;
	audit: (kind: string, data: Record<string, Json>) => void;
	/**
	 * The sha256 of git's stock hook samples (`git-host.ts`), skipping a git or template under `untrusted` (the writable
	 * roots of the review that first needs them, canonical). Read once.
	 */
	stockSamples: (untrusted: readonly string[]) => ReadonlySet<string>;
	/** The system and global git config files (`git-host.ts` `trustedGitConfigFiles`), read at each snapshot. */
	trustedConfigFiles: () => readonly string[];
	/** A full walk, by default in a worker thread. */
	walk?: (input: IndexInput, signal?: AbortSignal) => Promise<DirIndex>;
	fs?: IndexFs;
	/**
	 * Whether a path is one of srt's stubs (`paths/stubs.ts`, P3b): an empty regular file with no write permission bit
	 * there is not a new protected file.
	 */
	isStub?: (path: string) => boolean;
	fullWalkEvery?: number;
	revertLimit?: number;
	now?: () => number;
	/** Called before each revert's first mutation. Tests only, to swap a path under the scan. */
	beforeRevert?: (path: string) => void;
	/** Shows a full walk's reverts at once (the footer). The audit log and the count have them already. */
	reverted?: (report: ScanReport) => void;
}

/** A protected path the scan tracks, with a host-side copy of a regular file's bytes. */
interface Tracked {
	entry: IndexEntry;
	copy: Buffer | undefined;
}

/** A repository's `config` the allowlist checks: its entry and copy, both undefined while the repository has none. */
interface TrackedConfig {
	entry: IndexEntry | undefined;
	copy: Buffer | undefined;
}

/** The foreground command admitted now: from before its snapshot until its review ends. */
interface Admitted {
	id: string;
	/** The widened paths its writable roots add, as passed, sorted. */
	widen: string[];
	/** The write denies its wrap carried, canonical, once `covered` was called. */
	denies: string[] | undefined;
	/** The paths the human approved it to write (`approve`), canonical: its review keeps changes there. */
	approved: string[];
	/** Settles when its review ended, and lets the next command in. */
	done: Promise<void>;
	release: () => void;
}

interface Resolved {
	roots: string[];
	pruned: string[];
	sessionTmp: string;
	explicit: string[];
}

/** One part of a new git directory that did not pass, and why. */
interface Offence {
	path: string;
	reason: string;
	remoteChanged?: boolean;
}

interface GitDirVerdict {
	accepted: boolean;
	offences: Offence[];
}

/** An absolute path with the symlinks of its existing part resolved, in the case the volume stores. */
export function canonicalPath(path: string): string {
	const missing: string[] = [];
	let current = posix.normalize(path);
	for (;;) {
		try {
			return posix.join(realpathSync.native(current), ...missing.reverse());
		} catch {
			const parent = posix.dirname(current);
			if (parent === current) return posix.normalize(path);
			missing.push(posix.basename(current));
			current = parent;
		}
	}
}

/** A node lstat type, throwing ENOENT as `verifyGitRedirect` expects. */
function lstatType(path: string): EntryType {
	const stat = lstatSync(path);
	if (stat.isDirectory()) return "dir";
	if (stat.isSymbolicLink()) return "symlink";
	if (stat.isFile()) return "file";
	return "other";
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Whether a path lies under a deny in every one of `lists`, never when there are none: no wrap that carried them could change it. */
const coveredBy =
	(lists: readonly (readonly string[])[]) =>
	(path: string): boolean =>
		lists.length > 0 && lists.every((list) => list.some((deny) => within(path, deny)));

/** Waits for `promise`, or rejects with the abort reason once `signal` aborts. */
function untilAborted(promise: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
	if (!signal) return promise;
	signal.throwIfAborted();
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			() => {
				signal.removeEventListener("abort", onAbort);
				resolve();
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/** The text a scan's reverts add to a tool result, or undefined when nothing was reverted. */
export function formatScanReport(report: ScanReport | undefined): string | undefined {
	if (!report || report.reverts.length === 0) return undefined;
	const lines = report.reverts.map((revert) => {
		const where = revert.quarantineId
			? ` What was there is in ikeda's quarantine as ${revert.quarantineId}, which only the human can restore (/ikeda restore ${revert.quarantineId}).`
			: "";
		const put = revert.restored ? " Its previous content was put back." : "";
		const remote = revert.remoteChanged ? " Adding or changing a git remote is for the human to do." : "";
		return `ikeda reverted ${revert.path}: ${revert.reason}.${put}${where}${remote}`;
	});
	return [
		...lines,
		"Protected paths (agent and editor configuration, environment and hook files, git hooks and configuration, and the policy's write denies) cannot be changed from the sandbox. Ask the human to make this change, and do not try to work around it.",
	].join("\n");
}

export class PostCommandScan {
	readonly quarantine: Quarantine;
	private readonly deps: PostCommandScanDeps;
	private readonly fs: IndexFs;
	private readonly ci: boolean;
	private index: DirIndex | undefined;
	private ctx: Resolved | undefined;
	private gitDirs = new Map<string, GitDirKind>();
	private hooksPaths: string[] = [];
	private readonly tracked = new Map<string, Tracked>();
	/** Each repository's `config` the allowlist checks (a module's is protected instead), with its copy, absent included. */
	private readonly configs = new Map<string, TrackedConfig>();
	private readonly secrets = new Set<string>();
	private lastFindings = "";
	private lock: Promise<unknown> = Promise.resolve();
	/** The foreground command between its admission and the end of its review, when a restore must not touch the roots. */
	private admitted: Admitted | undefined;
	/** Settles when the command admitted last was reviewed: the next one waits for it. */
	private turn: Promise<void> = Promise.resolve();
	private scansSinceWalk = 0;
	/** The write denies of each command reviewed since the last full walk, which a full walk keeps changes under. */
	private walkDenies: string[][] = [];
	private stockCache: ReadonlySet<string> | undefined;
	/**
	 * Each repository's submodule URLs (`submoduleUrls`), taken at the snapshot before a command, so nothing the command
	 * does to a checkout changes what its config may name.
	 */
	private snapshotSubmoduleUrls = new Map<string, Map<string, string>>();
	private failure: string | undefined;
	private stopped = false;
	/** Set by `cancelPendingWalks`: the session is closing, so no command is admitted and no scheduled walk runs. */
	private closing = false;
	/** Aborts the walks of a command's review, which a closing session still runs: only `stop` aborts them. */
	private readonly abort = new AbortController();
	/**
	 * Aborts the walks a closing session drops (`cancelPendingWalks`): the scheduled full walk, and the pre-command walks
	 * (a snapshot's first walk, `gitInventory`) of commands that have not launched. Never a command's review.
	 */
	private readonly disposable = new AbortController();
	/** Scans run, for tests and the audit log. */
	scans = 0;
	fullWalks = 0;

	constructor(deps: PostCommandScanDeps) {
		this.deps = deps;
		this.fs = deps.fs ?? nodeIndexFs;
		this.ci = deps.caseInsensitive;
		this.quarantine = new Quarantine({
			stateDir: canonicalPath(deps.stateDir),
			sessionId: deps.sessionId,
			...(deps.now ? { now: deps.now } : {}),
		});
	}

	/**
	 * Stops for good: later commands are refused, and a running full walk is aborted, its worker terminated. Resolves
	 * once the review or walk holding the scan has settled. The runner drains its commands first (`SandboxSession.stop`),
	 * so a killed command's review is not skipped.
	 */
	async stop(): Promise<void> {
		this.stopped = true;
		this.abort.abort();
		this.disposable.abort();
		await this.lock;
	}

	/**
	 * For a session that is closing, before its runner drains: aborts a running scheduled full walk and skips a queued
	 * one, aborts the pre-command walk of a command that has not launched, and refuses every command not yet admitted, so
	 * the review of a command that ran is not held behind them. The reviews of admitted commands still run.
	 */
	cancelPendingWalks(): void {
		this.closing = true;
		this.disposable.abort();
	}

	/** The effective `core.hooksPath` directories as of the last scan, which a widening may not reach. */
	currentHooksPaths(): readonly string[] {
		return this.hooksPaths;
	}

	/**
	 * Admits a foreground command once the one before it was reviewed, and takes its snapshot. A widened command
	 * (`widen`) is walked with its widened paths as writable roots. Rejects when `signal` aborts while it waits, and when
	 * the scan failed, which closed the session.
	 */
	async begin(id: string, widen: readonly string[] = [], signal?: AbortSignal): Promise<void> {
		this.usable();
		const previous = this.turn;
		let release = () => {};
		const done = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.turn = previous.then(() => done);
		try {
			await untilAborted(previous, signal);
			this.usable();
		} catch (error) {
			release();
			throw error;
		}
		const admitted: Admitted = {
			id,
			widen: [...new Set(widen)].sort(),
			denies: undefined,
			approved: [],
			done,
			release,
		};
		this.admitted = admitted;
		try {
			await this.locked(() => {
				this.usable();
				return this.snapshot(admitted.widen);
			});
		} catch (error) {
			this.admitted = undefined;
			release();
			if ((this.stopped || this.closing) && this.failure === undefined)
				throw new Error(this.stopped ? "the post-command scan is stopped" : "the post-command scan is stopping");
			this.fail(`the pre-command scan failed: ${message(error)}`);
			throw new Error(this.failure ?? message(error));
		}
	}

	/** The write denies a command's wrap carried. A path they cover cannot have been changed by it. */
	covered(id: string, denyWrite: readonly string[]): void {
		if (this.admitted?.id !== id) return;
		// Resolved at each wrap: a symlink retargeted since an earlier wrap is denied where it points now.
		this.admitted.denies = denyWrite.map(canonicalPath);
	}

	/**
	 * The paths the human approved a command to write through the protected lane (`approval/lane.ts`): the fixed set the
	 * dialog showed and the profile got, as named and canonical, taken as given and never resolved again here. A change
	 * at or under one is kept by its review and taken as the new copy, like a change a kernel deny covered.
	 */
	approve(id: string, paths: readonly string[]): void {
		if (this.admitted?.id !== id) return;
		this.admitted.approved = [...paths];
	}

	/**
	 * Lets the next command in without a review, for an admitted command that never ran: its profile or wrap failed
	 * before anything was spawned. It does not count toward the full walk.
	 */
	cancel(id: string): void {
		const admitted = this.admitted;
		if (admitted?.id !== id) return;
		this.admitted = undefined;
		admitted.release();
	}

	/**
	 * Reviews the command and lets the next one in, returning the report. `clean` is false when the command's process
	 * tree could not be killed, which closed the session: no scan runs then, since a survivor could race it. Never
	 * rejects: a failed scan closes the session.
	 */
	async end(id: string, clean: boolean): Promise<ScanReport | undefined> {
		const admitted = this.admitted;
		if (admitted?.id !== id) return undefined;
		try {
			return await this.locked(async () => {
				if (!clean || this.stopped || this.failure !== undefined) return undefined;
				return this.postScan(admitted);
			});
		} catch (error) {
			this.fail(`the post-command scan failed: ${message(error)}`);
			return undefined;
		} finally {
			this.admitted = undefined;
			admitted.release();
		}
	}

	/**
	 * Restores a quarantine entry, once no command is admitted, so the next snapshot takes the restored path as the
	 * human's. Returns the paths left in the quarantine (symlinks).
	 */
	async restore(id: string): Promise<string[]> {
		for (;;) {
			const busy = this.admitted;
			if (busy) {
				await busy.done;
				continue;
			}
			const result = await this.locked(async () =>
				this.admitted !== undefined ? undefined : this.quarantine.restore(id),
			);
			if (result !== undefined) {
				this.deps.audit("quarantine_restored", { id, path: this.quarantine.get(id)?.original ?? null });
				return result;
			}
		}
	}

	/**
	 * Runs a host-side change the human approved (`approval/lane.ts`) once no command is admitted, under the scan's lock,
	 * then takes a snapshot, so the approved change is the copy the next review compares with and is never reverted.
	 * Before the first snapshot there is nothing to refresh: that snapshot takes everything as it is. `work` runs after
	 * the review of every command admitted before it, so it can check the change against what those reviews found.
	 */
	async hostChange<T>(work: () => T | Promise<T>): Promise<T> {
		for (;;) {
			const busy = this.admitted;
			if (busy) {
				await busy.done;
				continue;
			}
			const result = await this.locked(async () => {
				if (this.admitted !== undefined) return undefined;
				this.usable();
				const value = await work();
				if (this.index === undefined) return { value };
				try {
					await this.snapshot([]);
				} catch (error) {
					this.fail(`the scan after an approved change failed: ${message(error)}`);
					throw error;
				}
				return { value };
			});
			if (result !== undefined) return result.value;
		}
	}

	private usable(): void {
		if (this.failure !== undefined) throw new Error(this.failure);
		if (this.stopped) throw new Error("the post-command scan is stopped");
		if (this.closing) throw new Error("the post-command scan is stopping");
	}

	private fail(reason: string): void {
		if (this.failure !== undefined) return;
		this.failure = reason;
		this.deps.audit("scan_failed", { reason });
		this.deps.close(reason);
	}

	/** Runs `work` after every earlier holder of the lock settled. */
	private locked<T>(work: () => Promise<T> | T): Promise<T> {
		const run = this.lock.then(work, work);
		this.lock = run.catch(() => undefined);
		return run;
	}

	private async resolve(widen: readonly string[] = []): Promise<Resolved> {
		this.ctx = await this.resolveContext(widen);
		return this.ctx;
	}

	/** The context with its paths canonical, the roots that are directories, and the explicit paths under a root. */
	private async resolveContext(widen: readonly string[]): Promise<Resolved> {
		const context = await this.deps.context(widen.length > 0 ? widen : undefined);
		const exists = (path: string) => this.fs.lstat(path)?.type === "dir";
		const roots = unique(context.roots.map(canonicalPath)).filter(exists);
		const explicit = unique(context.explicit.map(canonicalPath)).filter(
			(entry) =>
				roots.some((root) => withinDeny(entry, root, this.ci)) &&
				!roots.some((root) => withinDeny(root, entry, this.ci)),
		);
		return {
			roots,
			pruned: unique(context.pruned.map(canonicalPath)),
			sessionTmp: canonicalPath(context.sessionTmp),
			explicit,
		};
	}

	/**
	 * Every repository's git directory and its `config` under the session's writable roots as they are now, from a
	 * refresh of the index that the scan does not keep (or a walk, before the first snapshot). For a background wrap's
	 * denies: background processes run between scans, so a repository made since the last snapshot must be denied too.
	 */
	async gitInventory(): Promise<{ gitDirs: string[]; gitConfigs: string[] }> {
		const input = this.input(await this.resolveContext([]));
		const index = this.index
			? refreshIndex(this.index, input, this.fs)
			: await (this.deps.walk ?? walkIndexInWorker)(input, this.disposable.signal);
		const gitDirs: string[] = [];
		const gitConfigs: string[] = [];
		for (const [dir, record] of index) {
			if (gitDirKind([...record.names.keys()], this.ci) !== "repository") continue;
			gitDirs.push(dir);
			const name = this.nameIn(record.names, "config");
			if (name !== undefined && record.names.get(name)?.type === "file") gitConfigs.push(joinPath(dir, name));
		}
		return { gitDirs: gitDirs.sort(), gitConfigs: gitConfigs.sort() };
	}

	private input(ctx: Resolved): IndexInput {
		return { roots: ctx.roots, pruned: ctx.pruned };
	}

	/** The snapshot before a command: the first full walk, or the index brought up to date with the human's changes. */
	private async snapshot(widen: readonly string[]): Promise<void> {
		const started = (this.deps.now ?? Date.now)();
		const ctx = await this.resolve(widen);
		if (!this.index) {
			this.index = await (this.deps.walk ?? walkIndexInWorker)(this.input(ctx), this.disposable.signal);
			this.gitDirs = new Map();
			this.updateGitDirs(new Map(), this.index);
			this.refreshConfigs();
			this.hooksPaths = this.computeHooksPaths(false);
			this.updateSecrets(diffIndexes(new Map(), this.index));
			this.absorb(this.allPaths());
		} else {
			const next = refreshIndex(this.index, this.input(ctx), this.fs);
			const changes = diffIndexes(this.index, next);
			const before = this.index;
			const previousGitDirs = new Set(this.gitDirs.keys());
			this.index = next;
			this.updateGitDirs(before, next);
			this.refreshConfigs();
			const newHooks = this.takeHooksPaths(this.hooksPaths);
			this.refreshPotentialHooks();
			this.updateSecrets(changes);
			const newGitDirs = [...this.gitDirs.keys()].filter((dir) => !previousGitDirs.has(dir));
			this.absorb([
				...changes.map((change) => change.path),
				...this.tracked.keys(),
				...ctx.explicit,
				...this.subtreePaths(newGitDirs),
				...newHooks,
				...this.subtreePaths(newHooks),
			]);
		}
		this.snapshotSubmoduleUrls = new Map(
			[...this.gitDirs]
				.filter(([, kind]) => kind === "repository")
				.map(([dir]) => [dir, this.submoduleUrls(dir)] as const),
		);
		this.pushFindings();
		this.deps.audit("scan", { phase: "pre", ms: (this.deps.now ?? Date.now)() - started });
	}

	/** Every path in the index, for the first snapshot. */
	private *allPaths(): Generator<string> {
		for (const [dir, record] of this.index ?? new Map<string, never>())
			for (const name of record.names.keys()) yield joinPath(dir, name);
		yield* this.ctx?.explicit ?? [];
	}

	private async postScan(admitted: Admitted): Promise<ScanReport> {
		const started = (this.deps.now ?? Date.now)();
		const ctx = this.ctx as Resolved;
		const before = this.index as DirIndex;
		const next = refreshIndex(before, this.input(ctx), this.fs);
		const denies = admitted.denies ?? [];
		this.walkDenies.push(denies);
		const denied = coveredBy([denies]);
		const approved = admitted.approved;
		// An approval never reaches into a git directory, one the command made under an approved directory included.
		const inGitDir = (path: string) =>
			path.split("/").some((part) => this.fold(part) === ".git") ||
			[...this.gitDirs.keys()].some((dir) => withinDeny(path, dir, this.ci));
		const report = await this.review(
			before,
			next,
			(path) => denied(path) || (approved.some((entry) => withinDeny(path, entry, this.ci)) && !inGitDir(path)),
		);
		this.scans++;
		this.scansSinceWalk++;
		this.deps.audit("scan", {
			phase: "post",
			ms: (this.deps.now ?? Date.now)() - started,
			reverts: report.reverts.length,
			kept: report.kept.length,
		});
		if (admitted.widen.length > 0) {
			// Its widened paths are roots of this review only: a later full walk would not see them, so they get one now.
			const full = await this.walkAll(this.abort.signal);
			return { reverts: [...report.reverts, ...full.reverts], kept: [...report.kept, ...full.kept] };
		}
		if (this.scansSinceWalk >= (this.deps.fullWalkEvery ?? FULL_WALK_EVERY)) {
			this.scansSinceWalk = 0;
			this.locked(() => this.fullWalk()).catch((error: unknown) => {
				if (!this.stopped && !this.closing) this.fail(`the scan's full walk failed: ${message(error)}`);
			});
		}
		return report;
	}

	/**
	 * The full walk every `FULL_WALK_EVERY` commands, before the next snapshot. Its reverts are shown at once. Skipped,
	 * or aborted while it runs, once the session is closing (`cancelPendingWalks`).
	 */
	private async fullWalk(): Promise<void> {
		if (this.stopped || this.closing || this.failure !== undefined) return;
		const report = await this.walkAll(this.disposable.signal);
		if (report.reverts.length > 0) this.deps.reverted?.(report);
	}

	/**
	 * A full walk of the last review's roots: whatever the incremental index missed is reviewed as a command's change,
	 * kept only where every wrap since the last full walk denied it (a host edit to a kernel-denied file is the human's).
	 * Starts the count to the next scheduled one again.
	 */
	private async walkAll(signal: AbortSignal): Promise<ScanReport> {
		const started = (this.deps.now ?? Date.now)();
		const denies = this.walkDenies;
		this.walkDenies = [];
		this.scansSinceWalk = 0;
		const ctx = this.ctx as Resolved;
		const full = await (this.deps.walk ?? walkIndexInWorker)(this.input(ctx), signal);
		const report = await this.review(this.index as DirIndex, full, coveredBy(denies));
		this.fullWalks++;
		this.deps.audit("scan", {
			phase: "full",
			ms: (this.deps.now ?? Date.now)() - started,
			reverts: report.reverts.length,
			kept: report.kept.length,
		});
		return report;
	}

	/**
	 * Reviews what changed from `before` to `next` (the index after a command, or a full walk), reverts what must not
	 * stay, and takes the result as the new state.
	 */
	private async review(before: DirIndex, next: DirIndex, covered: (path: string) => boolean): Promise<ScanReport> {
		const ctx = this.ctx as Resolved;
		const changes = diffIndexes(before, next);
		const previousGitDirs = new Map(this.gitDirs);
		const previousHooks = this.hooksPaths;
		this.index = next;
		this.updateGitDirs(before, next);
		// A hooks directory the command's git directories make effective (a `git init` under an inherited relative
		// `core.hooksPath`) is protected in this review, from the configs as they were before the command.
		this.hooksPaths = unique([...previousHooks, ...this.computeHooksPaths(true)]);
		const knownHooks = new Set(previousHooks);
		const effectiveNow = this.hooksPaths.filter((path) => !knownHooks.has(path));
		const reverter = new Reverter(this, ctx);

		// What may have changed: the index's changes, every tracked protected path, every explicit path, and everything in
		// a hooks directory the command made effective. An in-place edit of a file already there changes no directory, so
		// each one's own lstat is compared with the index from before the command: none of it was protected then, so it has
		// no copy, and a file that differs is the command's.
		const candidates = new Map<string, { before: IndexEntry | undefined; after: IndexEntry | undefined }>();
		for (const change of changes)
			candidates.set(change.path, {
				before: this.tracked.get(change.path)?.entry ?? change.before,
				after: change.after,
			});
		for (const path of [...this.tracked.keys(), ...ctx.explicit, ...this.subtreePaths(effectiveNow)]) {
			if (candidates.has(path)) continue;
			const stat = this.fs.lstat(path);
			const now = stat === undefined ? undefined : indexEntryOf(stat);
			const was = this.tracked.get(path)?.entry ?? entryAt(before, path);
			if (now === undefined && was === undefined) continue;
			if (now !== undefined && was !== undefined && sameEntry(now, was)) continue;
			candidates.set(path, { before: was, after: now });
		}

		const newGitDirs = [...this.gitDirs].filter(([dir]) => !previousGitDirs.has(dir));
		const newDotGits = this.newDotGits(changes);
		const verdicts = new Map<string, GitDirVerdict>();
		for (const [dir] of newGitDirs) verdicts.set(dir, this.checkNewGitDir(dir, newDotGits));

		const accepted: string[] = [];
		for (const path of [...candidates.keys()].sort()) {
			if (reverter.handled(path) || accepted.some((top) => within(path, top))) continue;
			const { before: was, after: now } = candidates.get(path) as {
				before: IndexEntry | undefined;
				after: IndexEntry | undefined;
			};
			if (this.configs.has(path)) continue;
			// The index may hold an older entry for a file edited in place earlier: the tracked entry is current.
			if (now !== undefined && was !== undefined && sameEntry(now, was)) continue;
			const type = (now ?? was)?.type ?? "file";
			if (!this.isProtected(path, type)) continue;
			if (covered(path)) {
				reverter.kept.push(path);
				continue;
			}
			if (now !== undefined && was === undefined) {
				// srt's placeholder is an empty regular file with no write bit. A writable one at a recorded path is not it.
				if (now.type === "file" && now.size === 0n && (now.mode & 0o222) === 0 && this.deps.isStub?.(path)) continue;
				const verdict = this.acceptNew(path, now, verdicts);
				if (verdict === true) {
					if (now.type === "dir" && this.innermostGitDir(path) === undefined) accepted.push(path);
					continue;
				}
				reverter.removeNew(path, verdict);
			} else if (now !== undefined && was !== undefined) {
				if (now.type === "dir" && was.type === "dir") continue;
				reverter.replace(path, "a protected path changed");
			} else {
				reverter.putBack(path, "a protected path was removed");
			}
		}

		// A directory the scan cannot list could hide anything, and hostfs can neither list nor move it (moving a directory
		// to another parent needs write permission on it), so one a command left unlistable stops the scan.
		for (const [dir, record] of next) {
			if (!record.unlistable || covered(dir) || before.get(dir)?.unlistable) continue;
			throw new Error(`a command left ${dir} unlistable, so ikeda cannot check what it holds`);
		}

		for (const verdict of verdicts.values())
			for (const offence of verdict.offences) {
				if (reverter.handled(offence.path) || covered(offence.path)) continue;
				if (this.fs.lstat(offence.path) === undefined) continue;
				reverter.removeNew(offence.path, offence.reason, offence.remoteChanged);
			}

		this.reviewConfigs(covered, reverter);

		// The state after the reverts becomes the copies and the index.
		const settled = refreshIndex(this.index, this.input(ctx), this.fs);
		const after = diffIndexes(this.index, settled);
		const beforeSettle = this.index;
		this.index = settled;
		this.updateGitDirs(beforeSettle, settled);
		this.refreshConfigs();
		const newHooks = this.takeHooksPaths(previousHooks);
		this.updateSecrets([...changes, ...after]);
		const newDirs = newGitDirs.map(([dir]) => dir).filter((dir) => this.gitDirs.has(dir));
		this.absorb([
			...changes.map((change) => change.path),
			...after.map((change) => change.path),
			...candidates.keys(),
			...this.subtreePaths(newDirs),
			...newHooks,
			...this.subtreePaths(newHooks),
		]);
		this.pushFindings();
		return await reverter.finish();
	}

	/** Every `.git` file a command added, by the git directory it names (lexically, before verification). */
	private newDotGits(changes: readonly IndexChange[]): Map<string, string> {
		const found = new Map<string, string>();
		for (const change of changes) {
			if (change.before !== undefined || change.after?.type !== "file") continue;
			if (this.fold(posix.basename(change.path)) !== ".git") continue;
			const target = this.redirectOf("dotgit", change.path);
			if (target !== undefined) found.set(target, change.path);
		}
		return found;
	}

	/** Where a redirect file points after `verifyGitRedirect` against the writable roots, or undefined. */
	private redirectOf(
		kind: "dotgit" | "commondir" | "gitdir",
		file: string,
		repository?: readonly string[],
	): string | undefined {
		const text = this.readText(file);
		if (text === undefined) return undefined;
		try {
			return verifyGitRedirect(kind, file, text, repository ?? (this.ctx as Resolved).roots, { lstatType });
		} catch {
			return undefined;
		}
	}

	private fold(name: string): string {
		return this.ci ? name.toLowerCase() : name;
	}

	/** The name in a listing equal to `wanted` (in any case on a case-insensitive volume). */
	private nameIn(names: Map<string, IndexEntry>, wanted: string): string | undefined {
		if (names.has(wanted)) return wanted;
		if (!this.ci) return undefined;
		return [...names.keys()].find((name) => name.toLowerCase() === wanted);
	}

	/** Checks a git directory a command created: its hooks, config, `config.worktree`, `commondir`, and `gitdir`. */
	private checkNewGitDir(dir: string, newDotGits: Map<string, string>): GitDirVerdict {
		const offences: Offence[] = [];
		const record = this.index?.get(dir);
		const names = record?.names ?? new Map<string, IndexEntry>();
		const hooksName = this.nameIn(names, "hooks");
		if (hooksName !== undefined) offences.push(...this.checkHooks(joinPath(dir, hooksName), names.get(hooksName)));
		const configWorktreeName = this.nameIn(names, "config.worktree");
		if (configWorktreeName !== undefined) {
			const path = joinPath(dir, configWorktreeName);
			const text = this.readText(path);
			if (text === undefined) {
				offences.push({ path, reason: "a new repository's config.worktree could not be read" });
			} else {
				const check = this.checkConfig({ previous: undefined, next: text });
				if (!check.allowed)
					offences.push({ path, reason: `a new repository's config.worktree sets ${describeKeys(check)}` });
			}
		}
		const configName = this.nameIn(names, "config");
		if (configName !== undefined) {
			const path = joinPath(dir, configName);
			const text = this.readText(path);
			if (text === undefined) offences.push({ path, reason: "a new repository's config is not a readable file" });
			else {
				const worktree = newDotGits.get(dir);
				const configWorktrees = this.configWorktrees(dir);
				const check = this.checkConfig({
					previous: undefined,
					next: text,
					submoduleClone: this.isModuleGitDir(dir),
					...(worktree === undefined ? {} : { expectedWorktree: posix.relative(dir, posix.dirname(worktree)) }),
					...(configWorktrees === undefined ? {} : { configWorktrees }),
				});
				if (!check.allowed)
					offences.push({
						path,
						reason: `a new repository's config sets ${describeKeys(check)}`,
						...(check.remoteChanged ? { remoteChanged: true } : {}),
					});
			}
		}
		// A new linked worktree's directory stays only whole: a `commondir` naming its repository, a `gitdir` naming a
		// working tree, and that working tree's `.git` naming it back. Either file without the rest is reverted.
		const commondirName = this.nameIn(names, "commondir");
		const gitdirName = this.nameIn(names, "gitdir");
		if ((commondirName !== undefined || gitdirName !== undefined) && this.linkedWorktree(dir) === undefined) {
			if (commondirName !== undefined)
				offences.push({
					path: joinPath(dir, commondirName),
					reason:
						this.ownCommonDir(dir) === undefined
							? "a new commondir that does not name the repository holding its worktrees directory"
							: "a new commondir without a gitdir naming a working tree whose .git names it back",
				});
			if (gitdirName !== undefined)
				offences.push({
					path: joinPath(dir, gitdirName),
					reason: "a new worktree gitdir that does not name a working tree whose .git names it back",
				});
		} else if (offences.length > 0) {
			// A whole linked worktree with a part that failed (its config.worktree) goes whole: its new commondir and gitdir
			// and its checkout's new .git, so no redirect is left naming a directory that is no longer a worktree.
			const linked = this.linkedWorktree(dir);
			const members = [
				...(commondirName === undefined ? [] : [joinPath(dir, commondirName)]),
				...(gitdirName === undefined ? [] : [joinPath(dir, gitdirName)]),
				...(linked !== undefined && newDotGits.get(dir) === linked.dotGit ? [linked.dotGit] : []),
			];
			for (const path of members)
				if (!this.tracked.has(path) && !offences.some((offence) => offence.path === path))
					offences.push({ path, reason: "a part of a new linked worktree another part of which ikeda reverted" });
		}
		return { accepted: offences.length === 0, offences };
	}

	/**
	 * The repository a linked worktree's directory `<common>/worktrees/<name>` belongs to: `<common>`, when it is a
	 * repository and the directory's `commondir` names exactly it. Undefined otherwise.
	 */
	private ownCommonDir(dir: string): string | undefined {
		const parent = posix.dirname(dir);
		if (this.fold(posix.basename(parent)) !== "worktrees") return undefined;
		const common = posix.dirname(parent);
		if (this.gitDirs.get(common) !== "repository") return undefined;
		const names = this.index?.get(dir)?.names;
		const commondirName = names && this.nameIn(names, "commondir");
		if (commondirName === undefined) return undefined;
		return this.redirectOf("commondir", joinPath(dir, commondirName), [common]) === common ? common : undefined;
	}

	/**
	 * A linked worktree's directory whose `commondir` names its own repository (`ownCommonDir`) and whose `gitdir`
	 * names a working tree's `.git` file that names the directory back: the repository and that `.git` file, or
	 * undefined.
	 */
	private linkedWorktree(dir: string): { common: string; dotGit: string } | undefined {
		const common = this.ownCommonDir(dir);
		const names = this.index?.get(dir)?.names;
		const gitdirName = names && this.nameIn(names, "gitdir");
		if (common === undefined || gitdirName === undefined) return undefined;
		const dotGit = this.redirectOf("gitdir", joinPath(dir, gitdirName));
		if (dotGit === undefined || this.fold(posix.basename(dotGit)) !== ".git") return undefined;
		return this.redirectOf("dotgit", dotGit) === dir ? { common, dotGit } : undefined;
	}

	/**
	 * The `.git` file a submodule's git directory names as its checkout: its config's last `core.worktree` with `.git`
	 * added, walked by `verifyGitRedirect`. The config is the copy from before the command when the scan tracked one.
	 */
	private moduleCheckout(dir: string): string | undefined {
		const names = this.index?.get(dir)?.names;
		const configName = names && this.nameIn(names, "config");
		if (configName === undefined) return undefined;
		const path = joinPath(dir, configName);
		const known = this.tracked.get(path);
		const bytes = known ? known.copy : this.readBytes(path);
		if (bytes === undefined) return undefined;
		try {
			let worktree: string | undefined;
			for (const entry of parseGitConfig(bytes.toString("utf8")))
				if (entry.name === "core.worktree" && entry.value !== null) worktree = entry.value;
			if (worktree === undefined) return undefined;
			return verifyGitRedirect("gitdir", path, `${worktree}/.git`, (this.ctx as Resolved).roots, { lstatType });
		} catch {
			return undefined;
		}
	}

	/**
	 * Whether a new `.git` file names a git directory that names it back: a linked worktree's directory
	 * (`linkedWorktree`) or a submodule's git directory (`moduleCheckout`), not one a check of this scan refused.
	 */
	private dotGitNamedBack(dotGit: string, verdicts: Map<string, GitDirVerdict>): boolean {
		const target = this.redirectOf("dotgit", dotGit);
		if (target === undefined || !this.gitDirs.has(target) || verdicts.get(target)?.accepted === false) return false;
		if (this.linkedWorktree(target)?.dotGit === dotGit) return true;
		return this.isModuleGitDir(target) && this.moduleCheckout(target) === dotGit;
	}

	/** The parts of a new repository's `hooks` that are not git's stock samples. */
	private checkHooks(hooks: string, entry: IndexEntry | undefined): Offence[] {
		if (entry?.type !== "dir") return [{ path: hooks, reason: "a new repository's hooks is not a directory" }];
		const record = this.index?.get(hooks);
		if (!record || record.unlistable) return [{ path: hooks, reason: "a new repository's hooks cannot be listed" }];
		const offences: Offence[] = [];
		this.stockCache ??= this.deps.stockSamples((this.ctx as Resolved).roots);
		for (const [name, hook] of record.names) {
			const path = joinPath(hooks, name);
			if (hook.type !== "file" || !name.endsWith(".sample")) {
				offences.push({ path, reason: "a hook in a new repository, which git never installs" });
				continue;
			}
			const bytes = this.readBytes(path);
			if (bytes === undefined || !this.stockCache.has(sha256(bytes)))
				offences.push({ path, reason: "a hook sample in a new repository that is not git's own" });
		}
		return offences;
	}

	private checkConfig(input: GitConfigCheckInput): GitConfigCheck {
		try {
			return checkGitConfig(input);
		} catch (error) {
			return {
				allowed: false,
				disallowedKeys: [`a config that does not parse (${message(error)})`],
				remoteChanged: false,
			};
		}
	}

	/** Whether a git directory is a submodule's own clone: inside another git directory's `modules`. */
	private isModuleGitDir(dir: string): boolean {
		for (const other of this.gitDirs.keys())
			if (other !== dir && within(dir, posix.join(other, "modules")) && dir !== posix.join(other, "modules"))
				return true;
		return false;
	}

	/** Whether a new protected path may stay, or the reason it may not. */
	private acceptNew(path: string, entry: IndexEntry, verdicts: Map<string, GitDirVerdict>): true | string {
		const gitDir = this.innermostGitDir(path);
		if (gitDir !== undefined) {
			const verdict = verdicts.get(gitDir);
			if (verdict === undefined) return "a new protected entry in an existing git directory";
			const first = this.fold(posix.relative(gitDir, path).split("/")[0] ?? "");
			// The parts `checkNewGitDir` checked: an offence among them is reverted on its own.
			if (["hooks", "config", "config.worktree", "commondir", "gitdir"].includes(first)) return true;
			return "a protected entry git does not create in a new repository";
		}
		if (this.fold(posix.basename(path)) === ".git" && entry.type !== "dir") {
			if (entry.type === "file" && this.dotGitNamedBack(path, verdicts)) return true;
			return "a new .git redirect that does not name a git directory of its own repository that names it back";
		}
		return "a new protected path";
	}

	/** The innermost git directory holding `path` (strictly), or undefined. */
	private innermostGitDir(path: string): string | undefined {
		let dir = posix.dirname(path);
		for (;;) {
			if (this.gitDirs.has(dir)) return dir;
			const parent = posix.dirname(dir);
			if (parent === dir) return undefined;
			dir = parent;
		}
	}

	/**
	 * Every repository config the allowlist checks, compared with its copy, and reverted when a key may not change. A
	 * config that appeared in a repository that had none is checked as a change from an empty one, and removed when a key
	 * may not be set.
	 */
	private reviewConfigs(covered: (path: string) => boolean, reverter: Reverter): void {
		for (const [path, known] of this.configs) {
			if (reverter.handled(path)) continue;
			const gitDir = posix.dirname(path);
			if (!this.gitDirs.has(gitDir)) continue;
			const stat = this.fs.lstat(path);
			if (known.entry === undefined) {
				if (stat === undefined) continue;
				if (covered(path)) {
					reverter.kept.push(path);
					continue;
				}
				const bytes = stat.type === "file" ? this.readBytes(path) : undefined;
				if (bytes === undefined) {
					reverter.removeNew(path, "a repository's new config is something ikeda cannot read");
					continue;
				}
				const configWorktrees = this.configWorktrees(gitDir);
				const check = this.checkConfig({
					previous: "",
					next: bytes.toString("utf8"),
					expectedSubmoduleUrls: this.snapshotSubmoduleUrls.get(gitDir) ?? new Map(),
					...(configWorktrees === undefined ? {} : { configWorktrees }),
				});
				if (!check.allowed)
					reverter.removeNew(path, `the command set ${describeKeys(check)} in ${path}`, check.remoteChanged);
				continue;
			}
			const tracked: Tracked = { entry: known.entry, copy: known.copy };
			if (stat === undefined) {
				if (!covered(path)) reverter.putBack(path, "a repository's config was removed", tracked);
				continue;
			}
			const bytes = stat.type === "file" ? this.readBytes(path) : undefined;
			if (bytes !== undefined && tracked.copy !== undefined && bytes.equals(tracked.copy)) continue;
			if (covered(path)) {
				reverter.kept.push(path);
				continue;
			}
			if (bytes === undefined || tracked.copy === undefined) {
				reverter.replace(path, "a repository's config became something ikeda cannot read", tracked);
				continue;
			}
			const configWorktrees = this.configWorktrees(gitDir);
			const check = this.checkConfig({
				previous: tracked.copy.toString("utf8"),
				next: bytes.toString("utf8"),
				expectedSubmoduleUrls: this.snapshotSubmoduleUrls.get(gitDir) ?? new Map(),
				...(configWorktrees === undefined ? {} : { configWorktrees }),
			});
			if (check.allowed) continue;
			reverter.replace(path, `the command changed ${describeKeys(check)} in ${path}`, tracked, check.remoteChanged);
		}
	}

	/**
	 * The submodule URLs the repository's checkouts name in `.gitmodules`, from their copies: the main working tree's and
	 * each linked worktree's (`linkedWorktree`), since a command in any of them writes this config. A name two checkouts
	 * give different URLs is left out, so adding either URL is refused. Taken at each snapshot (`snapshotSubmoduleUrls`).
	 */
	private submoduleUrls(gitDir: string): Map<string, string> {
		const checkouts: string[] = [];
		if (this.fold(posix.basename(gitDir)) === ".git") checkouts.push(posix.dirname(gitDir));
		for (const dir of this.gitDirs.keys()) {
			if (posix.dirname(posix.dirname(dir)) !== gitDir) continue;
			const linked = this.linkedWorktree(dir);
			if (linked?.common === gitDir) checkouts.push(posix.dirname(linked.dotGit));
		}
		const urls = new Map<string, string>();
		const conflicting = new Set<string>();
		for (const checkout of checkouts) {
			const names = this.index?.get(checkout)?.names;
			const name = names && this.nameIn(names, ".gitmodules");
			const copy = name === undefined ? undefined : this.tracked.get(joinPath(checkout, name))?.copy;
			if (copy === undefined) continue;
			try {
				for (const entry of parseGitConfig(copy.toString("utf8"))) {
					if (entry.section !== "submodule" || entry.subsection === undefined || entry.key !== "url") continue;
					if (entry.value === null) continue;
					const seen = urls.get(entry.subsection);
					if (seen !== undefined && seen !== entry.value) conflicting.add(entry.subsection);
					urls.set(entry.subsection, entry.value);
				}
			} catch {
				// A .gitmodules that does not parse names no URL.
			}
		}
		for (const name of conflicting) urls.delete(name);
		return urls;
	}

	/**
	 * The texts of every `config.worktree` of a repository: its own and each one under `worktrees/<name>`. Undefined, so
	 * a change to `extensions.worktreeConfig` is refused, unless every entry of `worktrees` is a directory the index
	 * listed and every `config.worktree` found reads.
	 */
	private configWorktrees(gitDir: string): string[] | undefined {
		const names = this.index?.get(gitDir)?.names;
		if (!names) return undefined;
		const paths: string[] = [];
		const own = this.nameIn(names, "config.worktree");
		if (own !== undefined) paths.push(joinPath(gitDir, own));
		const worktreesName = this.nameIn(names, "worktrees");
		if (worktreesName !== undefined) {
			if (names.get(worktreesName)?.type !== "dir") return undefined;
			const worktrees = joinPath(gitDir, worktreesName);
			const record = this.index?.get(worktrees);
			if (!record || record.unlistable) return undefined;
			for (const [name, entry] of record.names) {
				const inner = joinPath(worktrees, name);
				const innerRecord = this.index?.get(inner);
				if (entry.type !== "dir" || !innerRecord || innerRecord.unlistable) return undefined;
				const file = this.nameIn(innerRecord.names, "config.worktree");
				if (file !== undefined) paths.push(joinPath(inner, file));
			}
		}
		const texts: string[] = [];
		for (const path of paths) {
			const text = this.readText(path);
			if (text === undefined) return undefined;
			texts.push(text);
		}
		return texts;
	}

	/** The longest writable root holding `path`. */
	rootOf(path: string): string | undefined {
		let best: string | undefined;
		for (const root of this.ctx?.roots ?? [])
			if (within(path, root) && (best === undefined || root.length > best.length)) best = root;
		return best;
	}

	private isProtected(path: string, type: EntryType): boolean {
		const root = this.rootOf(path);
		if (root === undefined || path === root) return false;
		const ctx = { gitDirs: [...this.gitDirs.keys()], hooksPaths: this.hooksPaths, caseInsensitive: this.ci };
		if (isProtectedWritePath(path, root, ctx, type)) return true;
		return (this.ctx?.explicit ?? []).some((entry) => withinDeny(path, entry, this.ci));
	}

	private relOf(path: string): { root: string; rel: string } | undefined {
		const root = this.rootOf(path);
		if (root === undefined || path === root) return undefined;
		return { root, rel: posix.relative(root, path) };
	}

	/** A regular file's bytes through hostfs, or undefined when hostfs refuses it or it is gone. */
	readBytes(path: string): Buffer | undefined {
		const where = this.relOf(path);
		if (where === undefined) return undefined;
		try {
			return safeReadFile(where.root, where.rel);
		} catch {
			return undefined;
		}
	}

	private readText(path: string): string | undefined {
		return this.readBytes(path)?.toString("utf8");
	}

	/** Recomputes the git directories of every directory whose record changed. */
	private updateGitDirs(before: DirIndex, after: DirIndex): void {
		for (const dir of before.keys()) if (!after.has(dir)) this.gitDirs.delete(dir);
		for (const [dir, record] of after) {
			if (before.get(dir) === record) continue;
			const kind = gitDirKind([...record.names.keys()], this.ci);
			if (kind === undefined) this.gitDirs.delete(dir);
			else this.gitDirs.set(dir, kind);
		}
	}

	/**
	 * Takes a copy of each repository's config the allowlist checks, when new or changed, and records a repository that
	 * has none, so a config that appears there is checked before it becomes the copy.
	 */
	private refreshConfigs(): void {
		for (const path of this.configs.keys()) if (!this.gitDirs.has(posix.dirname(path))) this.configs.delete(path);
		for (const [dir, kind] of this.gitDirs) {
			if (kind !== "repository") continue;
			const names = this.index?.get(dir)?.names;
			const path = joinPath(dir, (names && this.nameIn(names, "config")) ?? "config");
			for (const other of this.configs.keys())
				if (other !== path && posix.dirname(other) === dir) this.configs.delete(other);
			if (this.isProtected(path, "file")) {
				this.configs.delete(path);
				continue;
			}
			const stat = this.fs.lstat(path);
			if (stat === undefined) {
				this.configs.set(path, { entry: undefined, copy: undefined });
				continue;
			}
			const entry = indexEntryOf(stat);
			const known = this.configs.get(path);
			if (known?.entry !== undefined && sameEntry(known.entry, entry) && known.copy !== undefined) continue;
			const copy = stat.type === "file" ? this.readBytes(path) : undefined;
			if (copy === undefined) throw new Error(`ikeda cannot take a copy of ${path}`);
			this.configs.set(path, { entry, copy });
		}
	}

	/** Takes the effective hooks directories as they are now, and returns those not among `previous`. */
	private takeHooksPaths(previous: readonly string[]): string[] {
		this.hooksPaths = this.computeHooksPaths(false);
		const known = new Set(previous);
		return this.hooksPaths.filter((path) => !known.has(path));
	}

	/**
	 * The effective `core.hooksPath` directories of every git directory, from the system and global configs and the
	 * copies of its own: a repository's `config` and `config.worktree`, and a linked worktree's repository `config` and
	 * its own `config.worktree`. A `config.worktree` counts only while `extensions.worktreeConfig` is on, which a command
	 * may change, so the directories with and without it are both taken. With `copiesOnly` (during a review, before its
	 * reverts) a config file is read only from the copy taken before the command, and one without a copy adds nothing:
	 * a new config that sets `core.hooksPath` or an include is reverted, and the inherited directories still count. A
	 * relative value is taken from the working tree's root and the git directory: a `.git` directory's parent, a linked
	 * worktree's checkout, or a submodule's checkout (`moduleCheckout`, which reads a new module's config as it is, since
	 * a checkout only adds directories to protect).
	 */
	private computeHooksPaths(copiesOnly: boolean): string[] {
		const fs = { lstatType, readlink: (path: string) => readlinkSync(path) };
		const inherited = this.inheritedHooksValues();
		const found: string[] = [];
		for (const [dir, kind] of this.gitDirs) {
			const names = this.index?.get(dir)?.names;
			if (!names) continue;
			const texts: string[] = [];
			const worktreeTexts: string[] = [];
			let worktree: string | undefined;
			if (kind === "repository") {
				texts.push(...this.configTexts(dir, names, ["config"], copiesOnly));
				worktreeTexts.push(...this.configTexts(dir, names, ["config.worktree"], copiesOnly));
				if (this.fold(posix.basename(dir)) === ".git") worktree = posix.dirname(dir);
				else if (this.isModuleGitDir(dir)) {
					// A submodule's git directory runs its hooks in its checkout, which its `core.worktree` names.
					const dotGit = this.moduleCheckout(dir);
					worktree = dotGit === undefined ? undefined : posix.dirname(dotGit);
				}
			} else {
				const commondirName = this.nameIn(names, "commondir");
				const common =
					commondirName === undefined ? undefined : this.redirectOf("commondir", joinPath(dir, commondirName));
				const commonNames = common === undefined ? undefined : this.index?.get(common)?.names;
				if (common !== undefined && commonNames)
					texts.push(...this.configTexts(common, commonNames, ["config"], copiesOnly));
				worktreeTexts.push(...this.configTexts(dir, names, ["config.worktree"], copiesOnly));
				const gitdirName = this.nameIn(names, "gitdir");
				const dotGit = gitdirName === undefined ? undefined : this.redirectOf("gitdir", joinPath(dir, gitdirName));
				worktree = dotGit === undefined ? undefined : posix.dirname(dotGit);
			}
			const options = { worktree, gitDir: dir, home: this.deps.home, inherited };
			found.push(...effectiveHooksPaths(texts, options, fs));
			if (worktreeTexts.length > 0) found.push(...effectiveHooksPaths([...texts, ...worktreeTexts], options, fs));
		}
		return unique(found.map(trimTrailingSlashes));
	}

	/** Every `core.hooksPath` value the system and global configs set (`trustedHooksPathValues`). */
	private inheritedHooksValues(): string[] {
		const ctx = this.ctx as Resolved;
		return trustedHooksPathValues(
			this.deps.trustedConfigFiles(),
			{ lstatType, readlink: (path) => readlinkSync(path), readFile: (path) => readFileSync(path, "utf8") },
			{ home: this.deps.home, untrusted: ctx.roots, caseInsensitive: this.ci },
		);
	}

	/**
	 * Before a command: brings the index's entries up to date under every directory an inherited `core.hooksPath` would
	 * make a hooks directory once a command makes a repository there (`potentialHooksDirs`). An in-place edit changes no
	 * directory, so the index may hold an older entry for a file the human edited there, and the review of a command that
	 * makes that directory effective would take the human's edit for the command's.
	 */
	private refreshPotentialHooks(): void {
		const index = this.index;
		if (!index) return;
		const wanted = this.potentialHooksDirs(index);
		if (wanted.size === 0) return;
		const holds = (dir: string): boolean => {
			for (let at = this.fold(dir); ; at = posix.dirname(at)) {
				if (wanted.has(at)) return true;
				if (at === "/") return false;
			}
		};
		for (const [dir, record] of index) {
			// An effective hooks directory is tracked, and the review compares it with the tracked entries.
			if (!holds(dir) || this.hooksPaths.some((hooks) => withinDeny(dir, hooks, this.ci))) continue;
			let names: Map<string, IndexEntry> | undefined;
			for (const [name, entry] of record.names) {
				const stat = this.fs.lstat(joinPath(dir, name));
				const now = stat === undefined ? undefined : indexEntryOf(stat);
				if (now !== undefined && sameEntry(now, entry)) continue;
				names ??= new Map(record.names);
				if (now === undefined) names.delete(name);
				else names.set(name, now);
			}
			if (names) index.set(dir, { ...record, names });
		}
	}

	/**
	 * Where an inherited `core.hooksPath` value would name a hooks directory, case-folded on a case-insensitive volume,
	 * each lexically and as the kernel resolves it as written (`physicalPath`, so a `..` after a symlink steps back from
	 * its target), as `computeHooksPaths` does: an absolute or `~/` value as it is, and a relative one below every
	 * directory the index holds, lexically with its leading `..` dropped, since the repository a command makes may lie
	 * deeper. As written, a relative value is joined onto each directory with each count of its leading `..` dropped, from
	 * none (a repository in that directory) to all (one in a new directory that many levels below), and resolved only
	 * where `linkOnWay` finds the index cannot vouch for the way, as the directories the index holds are physical. Each is
	 * also resolved with every component the index shows missing cancelled against the `..` after it
	 * (`withoutMissingUps`), since a command may make that directory and so open the way to a symlink after it. A value
	 * `computeHooksPaths` cannot resolve adds nothing here, and a path `physicalPath` cannot resolve adds only its lexical
	 * form, since `computeHooksPaths` throws on it once it names a hooks directory.
	 */
	private potentialHooksDirs(index: DirIndex): Set<string> {
		const fs = { lstatType, readlink: (path: string) => readlinkSync(path) };
		const wanted = new Set<string>();
		// `written` is the path as written, `..` not folded, or undefined when only the lexical form counts.
		const add = (lexical: string, written: string | undefined): void => {
			wanted.add(this.fold(lexical));
			if (written === undefined) return;
			try {
				wanted.add(this.fold(physicalPath(written, fs)));
			} catch {
				// Only the lexical form, as above.
			}
		};
		const partsOf = (path: string): string[] => path.split("/").filter((part) => part !== "" && part !== ".");
		const withoutLeadingUp = (parts: string[]): string[] => {
			let up = 0;
			while (parts[up] === "..") up++;
			return parts.slice(up);
		};
		for (const value of this.inheritedHooksValues()) {
			if (value === "~" || value.startsWith("~/")) {
				const written = `${this.deps.home}/${value.slice(1)}`;
				add(posix.resolve(written), written);
			} else if (value.startsWith("/")) add(posix.resolve(value), value);
			else if (!value.startsWith("~") && !value.startsWith("%(prefix)/")) {
				const parts = withoutLeadingUp(partsOf(posix.normalize(value)));
				const asWritten = partsOf(value);
				const ups = asWritten.length - withoutLeadingUp(asWritten).length;
				for (const dir of index.keys()) {
					add(parts.length === 0 ? dir : joinPath(dir, parts.join("/")), undefined);
					for (let dropped = 0; dropped <= ups; dropped++) {
						const writtenParts = asWritten.slice(dropped);
						const cancelled = this.withoutMissingUps(index, dir, writtenParts);
						for (const way of cancelled.length === writtenParts.length ? [writtenParts] : [writtenParts, cancelled]) {
							if (!this.linkOnWay(index, dir, way)) continue;
							const written = joinPath(dir, way.join("/"));
							add(posix.resolve(written), written);
						}
					}
				}
			}
		}
		return wanted;
	}

	/**
	 * Whether the way along `parts` below `dir` may hold a symlink: the index holds one on it, or the way steps into a
	 * directory the index does not hold (a `..` out of an indexed root) or one it could not list (searchable, so a named
	 * lookup through it still works), where the index cannot show there is none. A `..` steps back lexically, which is
	 * where the kernel goes as long as no symlink came before it.
	 */
	private linkOnWay(index: DirIndex, dir: string, parts: readonly string[]): boolean {
		let at = dir;
		for (const part of parts) {
			if (part === "..") {
				at = posix.dirname(at);
				if (!index.has(at)) return true;
				continue;
			}
			const record = index.get(at);
			if (record === undefined || record.unlistable) return true;
			const names = record.names;
			const name = this.nameIn(names, this.fold(part));
			const entry = name === undefined ? undefined : names.get(name);
			if (entry?.type === "symlink") return true;
			if (entry?.type !== "dir" || name === undefined) return false;
			at = joinPath(at, name);
		}
		return false;
	}

	/**
	 * `parts` below `dir` with each component the index shows missing cancelled against the `..` that steps back out of
	 * it (`scratch/../link/../hooks` gives `link/../hooks`), as the kernel walks once a command makes that directory. The
	 * rest is kept as written from the first entry that is not a directory, a directory the index does not hold or could
	 * not list, or a missing component no `..` steps back out of.
	 */
	private withoutMissingUps(index: DirIndex, dir: string, parts: readonly string[]): string[] {
		const kept: string[] = [];
		let at = dir;
		for (let i = 0; i < parts.length; i++) {
			const part = parts[i] as string;
			if (part === "..") {
				kept.push(part);
				at = posix.dirname(at);
				if (!index.has(at)) return [...kept, ...parts.slice(i + 1)];
				continue;
			}
			const record = index.get(at);
			if (record === undefined || record.unlistable) return [...kept, ...parts.slice(i)];
			const name = this.nameIn(record.names, this.fold(part));
			const entry = name === undefined ? undefined : record.names.get(name);
			if (entry !== undefined && name !== undefined) {
				if (entry.type !== "dir") return [...kept, ...parts.slice(i)];
				kept.push(part);
				at = joinPath(at, name);
				continue;
			}
			// A missing component, and every one below it, up to the `..` that steps back out of it.
			let depth = 0;
			let end = i;
			for (; end < parts.length; end++) {
				depth += parts[end] === ".." ? -1 : 1;
				if (depth === 0) break;
			}
			if (depth !== 0) return [...kept, ...parts.slice(i)];
			i = end;
		}
		return kept;
	}

	/**
	 * The texts of the config files `wanted` in the git directory `dir`, from their copies when the scan holds them, and
	 * otherwise read now unless `copiesOnly`.
	 */
	private configTexts(
		dir: string,
		names: Map<string, IndexEntry>,
		wanted: readonly string[],
		copiesOnly: boolean,
	): string[] {
		const texts: string[] = [];
		for (const one of wanted) {
			const name = this.nameIn(names, one);
			if (name === undefined) continue;
			const path = joinPath(dir, name);
			const copy =
				this.configs.get(path)?.copy ?? this.tracked.get(path)?.copy ?? (copiesOnly ? undefined : this.readBytes(path));
			if (copy !== undefined) texts.push(copy.toString("utf8"));
		}
		return texts;
	}

	private updateSecrets(changes: readonly IndexChange[]): void {
		for (const change of changes) {
			if (!matchesReadPattern(posix.basename(change.path), this.ci)) continue;
			if (change.after === undefined) this.secrets.delete(change.path);
			else {
				this.secrets.add(change.path);
				if (change.after.type === "symlink") {
					try {
						this.secrets.add(realpathSync(change.path));
					} catch {
						// A dangling link reads nothing.
					}
				}
			}
		}
	}

	/** Takes `paths` as they are now: a protected one tracked with a fresh copy, anything else dropped. */
	private absorb(paths: Iterable<string>): void {
		for (const path of new Set(paths)) {
			// The index's type decides whether a path is protected, and only a protected one costs a fresh lstat.
			const listed = this.index === undefined ? undefined : entryAt(this.index, path);
			if (listed !== undefined && (this.configs.has(path) || !this.isProtected(path, listed.type))) {
				this.tracked.delete(path);
				continue;
			}
			const stat = this.fs.lstat(path);
			if (stat === undefined) {
				this.tracked.delete(path);
				continue;
			}
			const entry = indexEntryOf(stat);
			if (this.configs.has(path) || !this.isProtected(path, entry.type)) {
				this.tracked.delete(path);
				continue;
			}
			const known = this.tracked.get(path);
			if (known && sameEntry(known.entry, entry) && (known.copy !== undefined || entry.type !== "file")) continue;
			this.tracked.set(path, { entry, copy: entry.type === "file" ? this.readBytes(path) : undefined });
		}
	}

	/**
	 * Every path in the index under each of `dirs`, the directories included. Case-folded on a case-insensitive file
	 * system, where a hooks directory a config names `.githooks` is listed as `.GitHooks`.
	 */
	private *subtreePaths(dirs: readonly string[]): Generator<string> {
		if (dirs.length === 0) return;
		for (const [dir, record] of this.index ?? new Map<string, never>())
			if (dirs.some((top) => withinDeny(dir, top, this.ci)))
				for (const name of record.names.keys()) yield joinPath(dir, name);
	}

	/** Hands the index what the scan found, when it changed. */
	private pushFindings(): void {
		const protectedNames = [...this.tracked.keys()].filter((path) => !this.tracked.has(posix.dirname(path)));
		const gitDirs = [...this.gitDirs].filter(([, kind]) => kind === "repository").map(([dir]) => dir);
		const gitConfigs = gitDirs.flatMap((dir) => {
			const names = this.index?.get(dir)?.names;
			const name = names && this.nameIn(names, "config");
			return name === undefined ? [] : [joinPath(dir, name)];
		});
		const findings: ScanFindings = {
			secrets: [...this.secrets].sort(),
			protectedNames: protectedNames.sort(),
			gitDirs: gitDirs.sort(),
			gitConfigs: gitConfigs.sort(),
		};
		const text = JSON.stringify(findings);
		if (text === this.lastFindings) return;
		this.lastFindings = text;
		this.deps.findings(findings);
	}

	// The reverter's access to the scan's state.
	/** @internal */
	trackedUnder(path: string): Array<[string, Tracked]> {
		return [...this.tracked].filter(([inner]) => within(inner, path)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	}
	/** @internal */
	get scanDeps(): PostCommandScanDeps {
		return this.deps;
	}
	/** @internal */
	where(path: string): { root: string; rel: string } {
		const where = this.relOf(path);
		if (where === undefined) throw new HostFsRefused(`${path} is not under a writable root`);
		return where;
	}
}

/** The keys a check refused, for a message. */
function describeKeys(check: GitConfigCheck): string {
	return check.disallowedKeys.length > 0 ? check.disallowedKeys.join(", ") : "a remote";
}

/** One review's reverts: the moves into the quarantine, the copies put back, and the counting. */
class Reverter {
	readonly kept: string[] = [];
	private readonly reverts: ScanRevert[] = [];
	private readonly done: string[] = [];
	private batch: string | undefined;
	/** Whether this review closed the session at the revert limit, or because a revert could not be counted. */
	private closed = false;
	/** The counts of this review's reverts still waiting on the session tree (a child's on the root's tree service). */
	private readonly counting: Promise<void>[] = [];
	private readonly scan: PostCommandScan;
	private readonly ctx: Resolved;

	constructor(scan: PostCommandScan, ctx: Resolved) {
		this.scan = scan;
		this.ctx = ctx;
	}

	/** Whether `path` is or lies in a path already reverted. */
	handled(path: string): boolean {
		return this.done.some((done) => within(path, done));
	}

	private batchDir(): string {
		this.batch ??= this.scan.quarantine.newBatchDir();
		return this.batch;
	}

	/** Moves what is at `path` to the quarantine. */
	private toQuarantine(path: string, reason: string): string {
		const { root, rel } = this.scan.where(path);
		const moved = safeMoveToQuarantine(root, rel, this.batchDir());
		return this.scan.quarantine.record(path, root, moved, reason).id;
	}

	/** Puts the tracked copies at and under `path` back. Returns whether anything was put back. */
	private putCopiesBack(path: string, single?: Tracked): boolean {
		const { root, rel } = this.scan.where(path);
		const items: Array<[string, Tracked]> = single ? [[path, single]] : this.scan.trackedUnder(path);
		if (items.length === 0) return false;
		const parent = posix.dirname(rel);
		if (parent !== ".") {
			const parts = parent.split("/");
			for (let i = 1; i <= parts.length; i++) safeMakeDir(root, parts.slice(0, i).join("/"));
		}
		let any = false;
		for (const [inner, tracked] of items) {
			const innerRel = posix.relative(root, inner);
			if (tracked.entry.type === "dir") {
				safeMakeDir(root, innerRel, tracked.entry.mode);
				any = true;
			} else if (tracked.entry.type === "file" && tracked.copy !== undefined) {
				safeWriteFile(root, innerRel, tracked.copy, {
					mode: tracked.entry.mode & 0o777,
					stagingDir: this.scan.quarantine.stagingDir(),
				});
				any = true;
			}
		}
		return any;
	}

	/** A new protected path: moved to the quarantine. */
	removeNew(path: string, reason: string, remoteChanged?: boolean): void {
		this.scan.scanDeps.beforeRevert?.(path);
		const id = this.toQuarantine(path, reason);
		this.record({ path, reason, quarantineId: id, restored: false, ...(remoteChanged ? { remoteChanged } : {}) });
	}

	/** A changed protected path: what is there moved to the quarantine, and the copy put back. */
	replace(path: string, reason: string, single?: Tracked, remoteChanged?: boolean): void {
		this.scan.scanDeps.beforeRevert?.(path);
		const id = this.toQuarantine(path, reason);
		const restored = this.putCopiesBack(path, single);
		this.record({ path, reason, quarantineId: id, restored, ...(remoteChanged ? { remoteChanged } : {}) });
	}

	/** A removed protected path: the copies put back. */
	putBack(path: string, reason: string, single?: Tracked): void {
		this.scan.scanDeps.beforeRevert?.(path);
		const restored = this.putCopiesBack(path, single);
		this.record({ path, reason, restored });
	}

	/**
	 * Records a completed revert, audits it, and counts it at once when it is outside `${sessionTmp}`, closing the session
	 * when the count reaches the limit, so a later revert that throws loses none.
	 */
	private record(revert: Omit<ScanRevert, "counted">): void {
		const deps = this.scan.scanDeps;
		const counted = !within(revert.path, this.ctx.sessionTmp);
		const full: ScanRevert = { ...revert, counted };
		this.reverts.push(full);
		this.done.push(revert.path);
		deps.audit("scan_revert", {
			path: revert.path,
			reason: revert.reason,
			quarantineId: revert.quarantineId ?? null,
			restored: revert.restored,
			counted,
		});
		if (!counted) return;
		const uncounted = (error: unknown) => {
			this.closed = true;
			deps.close(
				`ikeda could not count the revert of ${revert.path} in the session tree (${message(error)}), so the revert limit cannot be enforced`,
			);
		};
		let total: number | Promise<number>;
		try {
			total = deps.addRevert();
		} catch (error) {
			uncounted(error);
			return;
		}
		if (typeof total === "number") this.limit(total, revert.path);
		// Settled before the review returns (`finish`), and never rejects.
		else this.counting.push(total.then((counted) => this.limit(counted, revert.path), uncounted));
	}

	/** Closes the session once the tree's revert count reaches the limit, the first time it does. */
	private limit(total: number, path: string): void {
		const deps = this.scan.scanDeps;
		if (total < (deps.revertLimit ?? REVERT_LIMIT) || this.closed) return;
		this.closed = true;
		deps.close(
			`ikeda reverted ${total} changes to protected paths outside the session temp directory, the last ${path}`,
		);
	}

	/**
	 * The report of this review's reverts and kept paths, once every revert's count in the session tree was answered, so
	 * the session closed at the limit, or because a count failed, before the review returns.
	 */
	async finish(): Promise<ScanReport> {
		await Promise.all(this.counting);
		return { reverts: this.reverts, kept: this.kept };
	}
}

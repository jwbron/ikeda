// The secret-file index (docs/plan.md P2a `paths/index.ts`, G-0.13's fallback). srt would expand each home-wide read
// pattern with its own walk of the home directory at every wrap (17 s per command on the human's home), so ikeda walks
// once, off the main thread, and hands srt concrete paths. The same walk finds the existing at-any-depth protected names
// under the writable roots (`paths/denies.ts`).
//
// Built at session start (the first wrap waits for it), then at each user turn (the turn's first wrap waits for it) and
// every 5 minutes (nothing waits). A matching file created outside the writable roots during a turn is readable until
// the next rebuild (design "Security model").
//
// The three differences from srt's own expansion that G-0.13's review named are closed here: an unlistable directory
// is denied whole, an entry of unknown type is lstat'd, and a symlinked directory that leads out of the home directory
// is followed (with a cycle guard). A symlinked directory that stays inside the home directory is not followed, since
// the walk reaches its target directly and denying the real path covers every name that leads to it.
import { Worker } from "node:worker_threads";
import {
	GIT_DIR_NAMES,
	GIT_MODULE_NAMES,
	GIT_WORKTREE_NAMES,
	matchesReadPattern,
	PRUNED_DIRS,
	trimTrailingSlashes,
	unique,
	WORKING_TREE_NAMES,
	within,
	withinDeny,
} from "./lists.ts";

export type EntryType = "file" | "dir" | "symlink" | "other" | "unknown";

/** The file system the walk uses, injected so tests can give it a tree in memory. */
export interface WalkFs {
	/** Entries of a directory with their types. Throws an error with a `code` when the directory cannot be listed. */
	readdir(path: string): Array<{ name: string; type: EntryType }>;
	/** The type of a path without following a final symlink. */
	lstatType(path: string): EntryType;
	/** The type of what a path resolves to, or undefined when it resolves to nothing. */
	statType(path: string): EntryType | undefined;
	realpath(path: string): string;
}

export interface WalkInput {
	home: string;
	/** Writable roots. Protected names are collected only under these. Roots outside home are walked as well. */
	writableRoots: string[];
	/** Directories under a writable root where protected names are not collected (ikeda's toolchain caches). */
	pruned: string[];
	/**
	 * Whether the volume resolves names case-insensitively (macos's default APFS), where `.ENV` opens `.env` and `.GIT`
	 * is a `.git`. Read patterns, protected names, and git markers then match in any case. Pruning stays exact, since a
	 * folded prune would skip more.
	 */
	caseInsensitive: boolean;
}

export interface WalkResult {
	/** Concrete paths matching a read pattern, real paths of symlinked matches included. */
	secrets: string[];
	/** Existing at-any-depth protected names under the writable roots. */
	protectedNames: string[];
	/** Directories the walk could not list. Denied whole, as srt does. */
	unlistable: string[];
	/** Every existing git directory's `config` under the writable roots, for the background profile. */
	gitConfigs: string[];
	/** Every git directory (one holding HEAD, objects, and refs) under the writable roots, whose hooks are denied. */
	gitDirs: string[];
	entries: number;
	ms: number;
}

const ABSENT = new Set(["ENOENT", "ENOTDIR"]);
const WORKING_TREE = new Set<string>(WORKING_TREE_NAMES);
const WORKING_TREE_FOLDED = new Set<string>(WORKING_TREE_NAMES.map((name) => name.toLowerCase()));
const PRUNED = new Set<string>(PRUNED_DIRS);

const join = (dir: string, name: string): string => (dir === "/" ? `/${name}` : `${dir}/${name}`);

/** The entry names of a listing that are `wanted`, in their case on disk. With `caseInsensitive`, in any case. */
function namesMatching(names: readonly string[], wanted: readonly string[], caseInsensitive: boolean): string[] {
	if (!caseInsensitive) return names.filter((name) => wanted.includes(name));
	const folded = wanted.map((name) => name.toLowerCase());
	return names.filter((name) => folded.includes(name.toLowerCase()));
}

/** Whether a listing holds an entry named `wanted`, in any case with `caseInsensitive`. */
const hasName = (names: readonly string[], wanted: string, caseInsensitive: boolean): boolean =>
	namesMatching(names, [wanted], caseInsensitive).length > 0;

interface Frame {
	path: string;
	/** Whether protected names are collected here: under a writable root and not pruned. */
	names: boolean;
}

/** One synchronous walk. Pure apart from the injected file system and the clock. */
export function walk(input: WalkInput, fs: WalkFs, now: () => number = Date.now): WalkResult {
	const started = now();
	const secrets = new Set<string>();
	const protectedNames = new Set<string>();
	const unlistable = new Set<string>();
	const gitConfigs = new Set<string>();
	const gitDirs = new Set<string>();
	const visitedReal = new Set<string>();
	let entries = 0;
	const ci = input.caseInsensitive;
	const isWorkingTreeName = (name: string) =>
		ci ? WORKING_TREE_FOLDED.has(name.toLowerCase()) : WORKING_TREE.has(name);
	const isDotGit = (name: string) => (ci ? name.toLowerCase() : name) === ".git";

	const home = trimTrailingSlashes(input.home);
	const writableRoots = input.writableRoots.map(trimTrailingSlashes);
	// A root is written as configured and the walk meets it as spelled on disk. On a case-insensitive volume `/h/REPO`
	// is the directory `/h/repo`, so a root matches in any case there, which only collects more names.
	const sameDir = (a: string, b: string) => withinDeny(a, b, ci) && withinDeny(b, a, ci);
	const isWritableRoot = (path: string) => writableRoots.some((root) => sameDir(path, root));
	// Skipping a root's own walk needs it inside home exactly: on a case-sensitive volume `/Users/ME/repo` is not under
	// `/Users/me`, so a folded match here would leave it unwalked.
	const roots = [home, ...writableRoots.filter((root) => !within(root, home))];
	const inWalkedTree = (path: string) => roots.some((root) => within(path, root));
	const namesAt = (path: string, parentNames: boolean, name: string): boolean => {
		if (input.pruned.some((dir) => within(path, dir))) return false;
		if (PRUNED.has(name)) return false;
		return parentNames || isWritableRoot(path);
	};

	const stack: Frame[] = roots.map((root) => ({ path: root, names: isWritableRoot(root) }));
	while (stack.length > 0) {
		const frame = stack.pop() as Frame;
		let listing: Array<{ name: string; type: EntryType }>;
		try {
			listing = fs.readdir(frame.path);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code ?? "";
			if (!ABSENT.has(code)) unlistable.add(frame.path);
			continue;
		}
		const names = listing.map((entry) => entry.name);
		if (frame.names && ["HEAD", "objects", "refs"].every((marker) => hasName(names, marker, ci))) {
			gitDirs.add(frame.path);
			collectGitDir(frame.path, names, fs, protectedNames, ci);
			for (const config of namesMatching(names, ["config"], ci)) gitConfigs.add(join(frame.path, config));
		}
		for (const entry of listing) {
			entries++;
			const path = join(frame.path, entry.name);
			let type = entry.type;
			if (type === "unknown") {
				try {
					type = fs.lstatType(path);
				} catch {
					continue;
				}
			}
			if (matchesReadPattern(entry.name, ci)) {
				secrets.add(path);
				if (type === "symlink") {
					try {
						secrets.add(fs.realpath(path));
					} catch {
						// A dangling link reads nothing.
					}
				}
			}
			if (frame.names && (isWorkingTreeName(entry.name) || (isDotGit(entry.name) && type !== "dir")))
				protectedNames.add(path);
			if (type === "dir") {
				stack.push({ path, names: namesAt(path, frame.names, entry.name) });
			} else if (type === "symlink") {
				if (fs.statType(path) !== "dir") continue;
				let real: string;
				try {
					real = fs.realpath(path);
				} catch {
					continue;
				}
				// Inside a walked tree the target is walked where it is. Outside, follow it once.
				if (inWalkedTree(real) || visitedReal.has(real)) continue;
				visitedReal.add(real);
				stack.push({ path: real, names: false });
			}
		}
	}
	return {
		secrets: [...secrets].sort(),
		protectedNames: [...protectedNames].sort(),
		unlistable: [...unlistable].sort(),
		gitConfigs: [...gitConfigs].sort(),
		gitDirs: [...gitDirs].sort(),
		entries,
		ms: now() - started,
	};
}

/** The protected entries of one git directory that exist, in their case on disk. */
function collectGitDir(
	gitDir: string,
	names: readonly string[],
	fs: WalkFs,
	out: Set<string>,
	caseInsensitive: boolean,
): void {
	for (const name of namesMatching(names, GIT_DIR_NAMES, caseInsensitive)) out.add(join(gitDir, name));
	for (const [sub, inner] of [
		["worktrees", GIT_WORKTREE_NAMES],
		["modules", GIT_MODULE_NAMES],
	] as const) {
		for (const subName of namesMatching(names, [sub], caseInsensitive)) {
			let children: Array<{ name: string; type: EntryType }>;
			try {
				children = fs.readdir(join(gitDir, subName));
			} catch {
				continue;
			}
			for (const child of children) {
				const dir = join(join(gitDir, subName), child.name);
				let entries: Array<{ name: string; type: EntryType }>;
				try {
					entries = fs.readdir(dir);
				} catch {
					continue;
				}
				const entryNames = entries.map((entry) => entry.name);
				for (const name of namesMatching(entryNames, inner, caseInsensitive)) out.add(join(dir, name));
			}
		}
	}
}

/**
 * Runs one walk in a worker thread (`index-worker.ts`), so the 1.4 s walk never blocks pi's event loop. An abort
 * terminates the worker.
 */
export function walkInWorker(input: WalkInput, signal?: AbortSignal): Promise<WalkResult> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("the index walk was aborted"));
			return;
		}
		const worker = new Worker(new URL("./index-worker.ts", import.meta.url), { workerData: input });
		let settled = false;
		const onAbort = () => {
			if (settled) return;
			settled = true;
			reject(new Error("the index walk was aborted"));
			void worker.terminate();
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		const done = () => {
			settled = true;
			signal?.removeEventListener("abort", onAbort);
		};
		worker.once("message", (result: WalkResult) => {
			if (settled) return;
			done();
			resolve(result);
		});
		worker.once("error", (error) => {
			if (settled) return;
			done();
			reject(error);
		});
		worker.once("exit", (code) => {
			if (settled) return;
			done();
			reject(new Error(`index worker exited with code ${code} before answering`));
		});
	});
}

/** What the post-command scan found under the writable roots (`scan/scan.ts`), kept beside each walk's result. */
export interface ScanFindings {
	secrets: string[];
	protectedNames: string[];
	gitDirs: string[];
	gitConfigs: string[];
}

/** A walk's result with the scan's findings added. */
export const withFindings = (result: WalkResult, findings: ScanFindings | undefined): WalkResult =>
	findings === undefined
		? result
		: {
				...result,
				secrets: unique([...result.secrets, ...findings.secrets]),
				protectedNames: unique([...result.protectedNames, ...findings.protectedNames]),
				gitDirs: unique([...result.gitDirs, ...findings.gitDirs]),
				gitConfigs: unique([...result.gitConfigs, ...findings.gitConfigs]),
			};

export interface SecretIndexOptions {
	input: () => WalkInput;
	/** One walk. The signal aborts it when the index stops or the walk times out. */
	run: (input: WalkInput, signal?: AbortSignal) => Promise<WalkResult>;
	/** Called when a build fails or times out. The caller closes the session. */
	onError: (error: unknown) => void;
	/** Called after each rebuild after the first, with the new result. */
	onRebuild?: (result: WalkResult) => void;
	intervalMs?: number;
	/** How long one walk may take before it is aborted and counted as a failure. */
	timeoutMs?: number;
	setInterval?: (fn: () => void, ms: number) => { unref?: () => void };
	clearInterval?: (handle: unknown) => void;
}

export const INDEX_INTERVAL_MS = 5 * 60 * 1000;
/** The bound on one walk, about 40 times the 1.4 s the human's home took (G-0.13). */
export const INDEX_TIMEOUT_MS = 60 * 1000;

/**
 * The index across the session. `current()` waits for the first build, and for a rebuild a user turn started
 * (`rebuildForTurn`), so the first wrap of a turn sees every file that existed when the turn began. The timer's
 * rebuilds replace the result when they finish, and wraps meanwhile use the previous one. A timer rebuild requested
 * while a walk runs is folded into it. A turn's rebuild requested while a walk runs starts a fresh walk after it, since
 * the running walk may have passed a file created since. Every walk is bounded by `timeoutMs`. After a failed or timed
 * out walk every caller is refused, never handed the older index.
 */
export class SecretIndex {
	private readonly options: SecretIndexOptions;
	private first: Promise<WalkResult> | undefined;
	private latest: WalkResult | undefined;
	/** The latest walk's own result, before the scan's findings were added. */
	private walked: WalkResult | undefined;
	/** The post-command scan's latest findings, which replace the previous ones. */
	private findings: ScanFindings | undefined;
	private running: Promise<void> | undefined;
	/** The rebuild the current user turn started, which callers wait for. */
	private turn: Promise<void> | undefined;
	/** Whether that rebuild waits for a running walk and has not started its own yet. */
	private turnQueued = false;
	private failure: unknown;
	private timer: unknown;
	private stopped = false;
	private readonly abort = new AbortController();
	builds = 0;

	constructor(options: SecretIndexOptions) {
		this.options = options;
	}

	start(): Promise<WalkResult> {
		if (this.stopped) return Promise.reject(new Error("the secret-file index is stopped"));
		if (this.first) return this.first;
		this.first = this.build().then(() => {
			if (!this.latest) throw new Error("the secret-file index is stopped");
			return this.latest;
		});
		const every = this.options.setInterval ?? setInterval;
		const handle = every(() => this.rebuild(), this.options.intervalMs ?? INDEX_INTERVAL_MS);
		handle.unref?.();
		this.timer = handle;
		return this.first;
	}

	/**
	 * The latest index, waiting for the first build and for a rebuild a user turn started. Rejects when a build failed
	 * or timed out.
	 */
	async current(): Promise<WalkResult> {
		if (!this.first) return this.start();
		await this.first;
		if (this.turn) await this.turn;
		if (this.failure !== undefined) throw this.failure;
		return this.latest as WalkResult;
	}

	/** Starts a rebuild unless one is running, without making callers wait. Never rejects: a failure goes to onError. */
	rebuild(): void {
		if (this.stopped) return;
		if (!this.first) {
			this.start().catch(() => undefined);
			return;
		}
		if (this.running) return;
		this.build().catch(() => undefined);
	}

	/**
	 * Starts a rebuild that callers of `current()` wait for, after any walk already running. Never rejects: a failure
	 * goes to onError, and `current()` rejects.
	 */
	rebuildForTurn(): void {
		if (this.stopped) return;
		if (!this.first) {
			this.start().catch(() => undefined);
			return;
		}
		if (this.turnQueued) return;
		this.turnQueued = true;
		const turn: Promise<void> = (this.running ?? Promise.resolve())
			.then(() => {
				this.turnQueued = false;
				if (this.stopped) return;
				return this.build();
			})
			.catch(() => undefined)
			.finally(() => {
				if (this.turn === turn) this.turn = undefined;
			});
		this.turn = turn;
	}

	/**
	 * Takes the post-command scan's findings under the writable roots (new secret files, protected names, and git
	 * directories), which every later result carries until the scan replaces them, so the next wrap and the file worker
	 * see a file a command created without waiting for the next walk ([G-0.13]). Tells `onRebuild` when a result exists.
	 */
	setScanFindings(findings: ScanFindings): void {
		if (this.stopped) return;
		this.findings = findings;
		if (this.walked === undefined || this.failure !== undefined) return;
		this.latest = withFindings(this.walked, findings);
		this.options.onRebuild?.(this.latest);
	}

	/** Stops for good: clears the timer, aborts a running walk (terminating its worker), and ignores later calls. */
	stop(): void {
		this.stopped = true;
		(this.options.clearInterval ?? clearInterval)(this.timer as NodeJS.Timeout);
		this.abort.abort();
	}

	private build(): Promise<void> {
		const ms = this.options.timeoutMs ?? INDEX_TIMEOUT_MS;
		const own = new AbortController();
		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => {
				reject(new Error(`the secret-file index walk did not finish within ${ms} ms`));
				own.abort();
			}, ms);
			timer.unref?.();
		});
		const walk = this.options.run(this.options.input(), AbortSignal.any([this.abort.signal, own.signal]));
		const run = Promise.race([walk, timeout])
			.finally(() => clearTimeout(timer))
			.then((result) => {
				if (this.stopped) return;
				this.builds++;
				const rebuilt = this.latest !== undefined;
				this.walked = { ...result, secrets: unique(result.secrets) };
				this.latest = withFindings(this.walked, this.findings);
				if (rebuilt) this.options.onRebuild?.(this.latest);
			})
			.catch((error: unknown) => {
				if (!this.stopped) {
					this.failure ??= error;
					this.options.onError(error);
				}
				throw error;
			})
			.finally(() => {
				this.running = undefined;
			});
		// The walk's own rejection after a timeout has already lost the race.
		walk.catch(() => undefined);
		this.running = run.catch(() => undefined);
		return run;
	}
}

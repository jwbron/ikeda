// The secret-file index (docs/plan.md P2a `paths/index.ts`, G-0.13's fallback). srt would expand each home-wide read
// pattern with its own walk of the home directory at every wrap (17 s per command on the human's home), so ikeda walks
// once, off the main thread, and hands srt concrete paths. The same walk finds the existing at-any-depth protected names
// under the writable roots (`paths/denies.ts`).
//
// Built at session start (the first wrap waits for it), then at each user turn and every 5 minutes. A matching file
// created between rebuilds outside the writable roots is readable until the next rebuild (design "Security model").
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
	unique,
	WORKING_TREE_NAMES,
	within,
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
const PRUNED = new Set<string>(PRUNED_DIRS);

const join = (dir: string, name: string): string => (dir === "/" ? `/${name}` : `${dir}/${name}`);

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

	const roots = [input.home, ...input.writableRoots.filter((root) => !within(root, input.home))];
	const inWalkedTree = (path: string) => roots.some((root) => within(path, root));
	const namesAt = (path: string, parentNames: boolean, name: string): boolean => {
		if (input.pruned.some((dir) => within(path, dir))) return false;
		if (PRUNED.has(name)) return false;
		return parentNames || input.writableRoots.includes(path);
	};

	const stack: Frame[] = roots.map((root) => ({ path: root, names: input.writableRoots.includes(root) }));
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
		const names = new Set(listing.map((entry) => entry.name));
		if (frame.names && names.has("HEAD") && names.has("objects") && names.has("refs")) {
			gitDirs.add(frame.path);
			collectGitDir(frame.path, names, fs, protectedNames);
			if (names.has("config")) gitConfigs.add(join(frame.path, "config"));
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
			if (matchesReadPattern(entry.name)) {
				secrets.add(path);
				if (type === "symlink") {
					try {
						secrets.add(fs.realpath(path));
					} catch {
						// A dangling link reads nothing.
					}
				}
			}
			if (frame.names && (WORKING_TREE.has(entry.name) || (entry.name === ".git" && type !== "dir")))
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

/** The protected entries of one git directory that exist. */
function collectGitDir(gitDir: string, names: Set<string>, fs: WalkFs, out: Set<string>): void {
	for (const name of GIT_DIR_NAMES) if (names.has(name)) out.add(join(gitDir, name));
	for (const [sub, inner] of [
		["worktrees", GIT_WORKTREE_NAMES],
		["modules", GIT_MODULE_NAMES],
	] as const) {
		if (!names.has(sub)) continue;
		let children: Array<{ name: string; type: EntryType }>;
		try {
			children = fs.readdir(join(gitDir, sub));
		} catch {
			continue;
		}
		for (const child of children) {
			const dir = join(join(gitDir, sub), child.name);
			let entries: Array<{ name: string; type: EntryType }>;
			try {
				entries = fs.readdir(dir);
			} catch {
				continue;
			}
			for (const entry of entries)
				if ((inner as readonly string[]).includes(entry.name)) out.add(join(dir, entry.name));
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

export interface SecretIndexOptions {
	input: () => WalkInput;
	/** One walk. The signal aborts it when the index stops. */
	run: (input: WalkInput, signal?: AbortSignal) => Promise<WalkResult>;
	/** Called when a rebuild fails. The caller closes the session. */
	onError: (error: unknown) => void;
	/** Called after each rebuild after the first, with the new result. */
	onRebuild?: (result: WalkResult) => void;
	intervalMs?: number;
	setInterval?: (fn: () => void, ms: number) => { unref?: () => void };
	clearInterval?: (handle: unknown) => void;
}

export const INDEX_INTERVAL_MS = 5 * 60 * 1000;

/**
 * The index across the session. `current()` waits for the first build only. Later rebuilds replace the result when
 * they finish, and wraps meanwhile use the previous one. A rebuild requested while one runs is folded into it.
 */
export class SecretIndex {
	private readonly options: SecretIndexOptions;
	private first: Promise<WalkResult> | undefined;
	private latest: WalkResult | undefined;
	private running: Promise<void> | undefined;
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

	/** The latest index, waiting for the first build. Rejects when the first build failed. */
	async current(): Promise<WalkResult> {
		if (!this.first) return this.start();
		await this.first;
		return this.latest as WalkResult;
	}

	/** Starts a rebuild unless one is running. Never rejects: a failure goes to onError. */
	rebuild(): void {
		if (this.stopped) return;
		if (!this.first) {
			this.start().catch(() => undefined);
			return;
		}
		if (this.running) return;
		this.build().catch(() => undefined);
	}

	/** Stops for good: clears the timer, aborts a running walk (terminating its worker), and ignores later calls. */
	stop(): void {
		this.stopped = true;
		(this.options.clearInterval ?? clearInterval)(this.timer as NodeJS.Timeout);
		this.abort.abort();
	}

	private build(): Promise<void> {
		const run = this.options
			.run(this.options.input(), this.abort.signal)
			.then((result) => {
				if (this.stopped) return;
				this.builds++;
				const rebuilt = this.latest !== undefined;
				this.latest = { ...result, secrets: unique(result.secrets) };
				if (rebuilt) this.options.onRebuild?.(this.latest);
			})
			.catch((error: unknown) => {
				if (!this.stopped) this.options.onError(error);
				throw error;
			})
			.finally(() => {
				this.running = undefined;
			});
		this.running = run.catch(() => undefined);
		return run;
	}
}

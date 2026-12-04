// The git broker's host git (docs/plan.md P6 `brokers/git.ts`, design "Credentials and brokers", ledger L-131). Only the
// spawn areas start processes (scripts/check-boundaries.mjs), so `src/broker/git.ts` gets this module's work injected.
//
// Every call runs a trusted `git`: an absolute path found on PATH whose resolved file lies outside every writable root
// (`findTrustedGit`), never the repository's own hooks or fsmonitor (`HOST_GIT_OPTIONS`), with `hostGitEnv` (PATH and
// nothing of pi's own, no system or global config, no HOME, and no prompt), asynchronously, killed with SIGKILL at its
// timeout or when the caller aborts, and with its output bounded. Analysis runs with every transport refused
// (`protocol.allow=never`). Only the mirror's fetches allow one protocol, with an empty credential helper and
// redirects refused, and they reach the upstream only through the broker's loopback relay (`broker/git.ts`), which adds
// the upstream credential to its own outbound request. No credential is ever in host git's arguments, environment, or
// configuration. A failed git call's error names only the step, never git's standard error, which goes to the audit
// log alone (`GitCallError.detail`).
//
// The mirror: one host-owned bare partial clone (`--filter=blob:none`) per repository under
// `<state>/mirrors/<host>/<owner>/<repo>.git`, mode 0700, refreshed from the upstream before each push is checked, so
// its branch tips are the host-verified upstream state. Every ikeda process shares it, so every use of it (the refresh,
// the quarantine's index against it, the fetch of missing bases into it, and the outbound repack) runs only while this
// process holds the repository's mirror lock (`withMirrorLock`): `<state>/mirrors/.lock-<host>~<owner>~<repo>`, the
// key lower case so two spellings of one repository share it, made with O_CREAT | O_EXCL in the mode 0700 mirrors
// directory (`paths/stubs.ts` `withLockFile`), retried for at most `MIRROR_LOCK_WAIT_MS` while a live process holds it,
// then refused. `syncMirror` and `analyzeAndRepackPush` refuse to run without it. A new mirror is made and configured in
// a private staging directory under `<state>/mirrors/.staging/`, then renamed into place, so no process ever sees one
// half made.
//
// A push (`analyzeAndRepackPush`): the received pack is indexed in a private per-request quarantine repository that
// borrows the mirror's objects (`objects/info/alternates`), with `index-pack --stdin --fix-thin`. A thin pack whose
// delta bases the partial mirror lacks fails that first index, and the bases are fetched (the blobs of every upstream
// tip's tree) before one more try, or the push is refused. Then each update's fast-forward is checked with
// `merge-base --is-ancestor`, every pushed commit is diffed against each of its parents (`diff-tree -m`, no combined
// merge diff, no rename detection) and each updated tip's tree against the upstream tip's (the default branch's for a
// creation), and the outbound pack is regenerated with `pack-objects --revs` from the pushed tips minus every upstream
// tip, so the upstream never receives the client's raw pack bytes. The quarantine is removed in a `finally`.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { posix } from "node:path";
import type { CommandRunner, CommandRunResult } from "../broker/credentials.ts";
import { GitBrokerRefusal } from "../broker/git.ts";
import { withinDeny } from "../paths/lists.ts";
import { type LockFileDeps, nodeStubFs, withLockFile } from "../paths/stubs.ts";
import { HOST_GIT_OPTIONS, hostGitEnv } from "./git-host.ts";

/** How long one git call of the broker may run. */
export const BROKER_GIT_TIMEOUT_MS = 120_000;
/** The most bytes of standard output one git call may print, by default. */
export const MAX_GIT_STDOUT_BYTES = 64 * 1024 * 1024;
/** The most bytes of standard error kept for an error message. */
const MAX_GIT_STDERR_BYTES = 8 * 1024;
/** The most bytes a regenerated outbound pack may hold, by default. */
export const MAX_OUTBOUND_PACK_BYTES = 512 * 1024 * 1024;
/** The most commits one push may carry. */
export const MAX_PUSHED_COMMITS = 10_000;
/** The most changed paths one push may carry. */
export const MAX_CHANGED_PATHS = 100_000;
/** How long a push waits for another process's mirror lock on its repository before it is refused. */
export const MIRROR_LOCK_WAIT_MS = 60_000;
/** How often it tries the lock meanwhile. */
export const MIRROR_LOCK_STEP_MS = 100;

export interface GitRunResult {
	exitCode: number | null;
	signal: string | null;
	stdout: Buffer;
	stderr: string;
	timedOut: boolean;
	/** Whether standard output passed its bound and the child was killed. */
	truncated: boolean;
}

export interface RunOptions {
	/** Standard input. Closed at once when absent. */
	input?: Buffer;
	timeoutMs?: number;
	maxStdout?: number;
	signal?: AbortSignal | undefined;
	/** Discards standard error instead of keeping its start. */
	quietStderr?: boolean;
}

/**
 * Runs `command` with `args` (no shell) and the exact environment `env`, standard input from `options.input`, killed
 * with SIGKILL at the timeout, on abort, or once standard output passes its bound. Never rejects for the command's own
 * failure: the result says what happened. Rejects when the command cannot be started.
 */
export function runBounded(
	command: string,
	args: readonly string[],
	env: Readonly<Record<string, string>>,
	options: RunOptions = {},
): Promise<GitRunResult> {
	const timeoutMs = options.timeoutMs ?? BROKER_GIT_TIMEOUT_MS;
	const maxStdout = options.maxStdout ?? MAX_GIT_STDOUT_BYTES;
	return new Promise((resolve, reject) => {
		if (options.signal?.aborted) {
			reject(new Error("the git call was aborted before it started"));
			return;
		}
		const child = spawn(command, [...args], {
			env: { ...env },
			stdio: ["pipe", "pipe", options.quietStderr ? "ignore" : "pipe"],
			// Its own process group, so the kill reaches git's helpers (index-pack, remote-https) too.
			detached: true,
		});
		const stdout: Buffer[] = [];
		let stdoutBytes = 0;
		let stderr = "";
		let timedOut = false;
		let truncated = false;
		let done = false;
		const kill = () => {
			try {
				if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
			} catch {
				child.kill("SIGKILL");
			}
		};
		const timer = setTimeout(() => {
			timedOut = true;
			kill();
		}, timeoutMs);
		const onAbort = () => kill();
		options.signal?.addEventListener("abort", onAbort, { once: true });
		const finish = () => {
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
		};
		child.stdout?.on("data", (chunk: Buffer) => {
			if (truncated) return;
			stdoutBytes += chunk.length;
			if (stdoutBytes > maxStdout) {
				truncated = true;
				kill();
				return;
			}
			stdout.push(chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderr.length < MAX_GIT_STDERR_BYTES) stderr += chunk.toString("utf8").slice(0, MAX_GIT_STDERR_BYTES);
		});
		child.once("error", (error) => {
			if (done) return;
			done = true;
			finish();
			reject(error);
		});
		child.once("close", (exitCode, signal) => {
			if (done) return;
			done = true;
			finish();
			resolve({ exitCode, signal, stdout: Buffer.concat(stdout), stderr, timedOut, truncated });
		});
		// The child may exit before it reads all of its input, which makes this write fail with EPIPE.
		child.stdin?.on("error", () => undefined);
		child.stdin?.end(options.input ?? Buffer.alloc(0));
	});
}

/**
 * Credential commands run on the host (`broker/credentials.ts` `CommandRunner`) with pi's environment, which the
 * launcher stripped of secrets, so a command such as `gh auth token` finds its configuration. Standard error is
 * discarded.
 */
export function hostCommandRunner(env: Readonly<Record<string, string | undefined>>): CommandRunner {
	const childEnv: Record<string, string> = {};
	for (const [name, value] of Object.entries(env)) if (value !== undefined) childEnv[name] = value;
	return {
		run: async (command, args, options): Promise<CommandRunResult> => {
			const result = await runBounded(command, args, childEnv, {
				timeoutMs: options.timeoutMs,
				maxStdout: options.maxBytes,
				quietStderr: true,
			});
			return {
				exitCode: result.exitCode,
				signal: result.signal,
				stdout: result.stdout,
				timedOut: result.timedOut,
				truncated: result.truncated,
			};
		},
	};
}

/**
 * The first `git` on PATH, resolved, whose resolved file lies outside every writable root, or undefined. A command could
 * have written a git under a writable root, so one there is never run.
 */
export async function findTrustedGit(
	pathDirs: readonly string[],
	untrusted: { roots: readonly string[]; caseInsensitive: boolean },
): Promise<string | undefined> {
	for (const dir of pathDirs) {
		if (!dir.startsWith("/")) continue;
		try {
			const resolved = await realpath(posix.join(dir, "git"));
			const stat = await lstat(resolved);
			if (!stat.isFile() || (stat.mode & 0o111) === 0) continue;
			if (untrusted.roots.some((root) => withinDeny(resolved, root, untrusted.caseInsensitive))) continue;
			return resolved;
		} catch {
			// No git here.
		}
	}
	return undefined;
}

/** One repository of an upstream host, and how the mirror reaches it. */
export interface MirrorTarget {
	host: string;
	owner: string;
	repo: string;
	/**
	 * The URL the mirror fetches the repository from: the broker's credential-free loopback relay
	 * (`http://127.0.0.1:<port>/<capability>/<repo>.git`), live only while the broker's call runs.
	 */
	remoteUrl: string;
}

/** A push's ref update, as the broker parsed it from the receive-pack command list. */
export interface PushCommand {
	ref: string;
	oldOid: string;
	newOid: string;
}

export interface PushAnalysisInput {
	target: MirrorTarget;
	/** The pack the client sent, after its command list. Empty when it sent none (a delete-only push). */
	pack: Buffer;
	commands: readonly PushCommand[];
	/** The upstream's branch tips (`refs/heads/<name>` to object id), as `syncMirror` returned them. */
	upstreamTips: ReadonlyMap<string, string>;
	/** The upstream's default branch's short name, whose tip a creation's tree is compared with. */
	defaultBranch?: string | undefined;
	signal?: AbortSignal;
}

export interface AnalyzedRefUpdate extends PushCommand {
	/** Whether `newOid` descends from `oldOid`. Undefined for a creation, a deletion, or a ref outside `refs/heads/`. */
	isFastForward?: boolean | undefined;
}

export interface PushAnalysis {
	refUpdates: AnalyzedRefUpdate[];
	/** Refs the analysis itself refuses: a stale old id, a new id that is not a commit. */
	refRefusals: { ref: string; reason: string }[];
	/** Every path changed by every pushed commit against each parent, and by each tip against the upstream's. */
	changedPaths: string[];
	/** The regenerated outbound pack. Empty when no command sends objects (a delete-only push). */
	pack: Buffer;
	commits: number;
	/** How long the index of the received pack took, its retry included. */
	indexMs: number;
	/** How many missing delta bases were fetched into the mirror before the second index, 0 when none. */
	basesFetched: number;
}

/** A repository, as the mirror lock names it. */
export type MirrorRepository = Pick<MirrorTarget, "host" | "owner" | "repo">;

export interface GitBrokerWorker {
	/** The mirror's directory for a repository. */
	mirrorDir(target: MirrorRepository): string;
	/**
	 * Runs `work` while this process holds the repository's mirror lock, which `syncMirror` and `analyzeAndRepackPush`
	 * need. Throws when another live process holds it past the wait, or `signal` aborts the wait.
	 */
	withMirrorLock<T>(target: MirrorRepository, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T>;
	/**
	 * Creates the repository's mirror when missing and fetches the upstream's branches into it. Returns their tips. Only
	 * inside `withMirrorLock`.
	 */
	syncMirror(target: MirrorTarget, signal?: AbortSignal): Promise<Map<string, string>>;
	/** Only inside `withMirrorLock`. */
	analyzeAndRepackPush(input: PushAnalysisInput): Promise<PushAnalysis>;
}

/** A refusal the analysis reports to the client as the reason of every ref's `ng` line, in ikeda's own words. */
export class PushAnalysisError extends GitBrokerRefusal {}

/**
 * A git call that failed. Its message names only the step and is safe to show the sandbox. Its `detail` is the start
 * of git's standard error, for the audit log only.
 */
export class GitCallError extends PushAnalysisError {}

const ZERO = /^0+$/;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** A host, an owner, or a repository name that is safe as one path component under the mirrors directory. */
const HOST_NAME = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/;
const REPO_NAME = /^[A-Za-z0-9_.-]{1,100}$/;

/** Throws unless `name` is a safe single path component of the given kind. */
export function checkMirrorName(kind: "host" | "owner" | "repository", name: string): void {
	const pattern = kind === "host" ? HOST_NAME : REPO_NAME;
	if (!pattern.test(name) || name === "." || name === ".." || name.endsWith(".lock"))
		throw new Error(`not a valid ${kind} name for the git mirror`);
}

export const mirrorsDir = (stateDir: string): string => posix.join(stateDir, "mirrors");

/** The mirror lock's key for a repository: `<host>/<owner>/<repo>`, lower case. Throws on an unsafe name. */
export function mirrorKey(target: MirrorRepository): string {
	checkMirrorName("host", target.host);
	checkMirrorName("owner", target.owner);
	checkMirrorName("repository", target.repo);
	return `${target.host}/${target.owner}/${target.repo}`.toLowerCase();
}

/** The mirror lock of a repository and its reclaim lock, in the mirrors directory. `~` is in no valid name. */
export function mirrorLockPaths(stateDir: string, target: MirrorRepository): { lock: string; reclaim: string } {
	const name = mirrorKey(target).replaceAll("/", "~");
	return {
		lock: posix.join(mirrorsDir(stateDir), `.lock-${name}`),
		reclaim: posix.join(mirrorsDir(stateDir), `.reclaim-${name}`),
	};
}

/** Whether a process is alive: only ESRCH tells it is gone. */
const processAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
};

/** Waits `ms`, or rejects with the signal's reason once it aborts. */
const abortableSleep = (ms: number, signal: AbortSignal | undefined): Promise<void> =>
	new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason);
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});

/** The scheme of the mirror's fetch URL, which its fetch allows alone. */
function upstreamProtocol(remoteUrl: string): "https" | "http" {
	const protocol = new URL(remoteUrl).protocol;
	if (protocol === "https:") return "https";
	if (protocol === "http:") return "http";
	throw new Error("the git upstream is not an http or https URL");
}

/** The command-line configuration of a mirror's fetch. It carries no credential: the broker's relay adds it. */
function fetchArgs(target: MirrorTarget): string[] {
	const protocol = upstreamProtocol(target.remoteUrl);
	return [
		"-c",
		`protocol.${protocol}.allow=always`,
		"-c",
		"credential.helper=",
		"-c",
		"http.followRedirects=false",
		"-c",
		"core.askPass=",
	];
}

export interface GitBrokerWorkerOptions {
	/** The trusted git (`findTrustedGit`). */
	git: string;
	/** The PATH host git runs with, for its own helpers. */
	path: string;
	stateDir: string;
	timeoutMs?: number;
	maxOutboundPackBytes?: number;
	/** The mirror lock's file system, pid, liveness check, and wait. Defaults: node's, this process's, signal 0. */
	mirrorLock?: Partial<Omit<LockFileDeps, "sleep">>;
}

/** The async hardened host git of the git broker. */
export function createGitBrokerWorker(options: GitBrokerWorkerOptions): GitBrokerWorker {
	const timeoutMs = options.timeoutMs ?? BROKER_GIT_TIMEOUT_MS;
	const baseEnv = hostGitEnv(options.path);

	const git = async (
		args: readonly string[],
		run: RunOptions & { extraArgs?: readonly string[] } = {},
	): Promise<GitRunResult> =>
		runBounded(options.git, [...HOST_GIT_OPTIONS, ...(run.extraArgs ?? []), ...args], baseEnv, {
			timeoutMs,
			...run,
		});

	/**
	 * Runs git and returns its standard output, or throws a `GitCallError` naming `what` alone, with the start of git's
	 * standard error as its `detail`.
	 */
	const gitOk = async (
		what: string,
		args: readonly string[],
		run: RunOptions & { extraArgs?: readonly string[] } = {},
	) => {
		const result = await git(args, run);
		const detail = result.stderr.trim();
		if (run.signal?.aborted) throw new GitCallError(`${what} was stopped: the request ended`, detail);
		if (result.timedOut) throw new GitCallError(`${what} did not finish within ${timeoutMs} ms`, detail);
		if (result.truncated) throw new GitCallError(`${what} printed more than ikeda reads`, detail);
		if (result.exitCode !== 0) throw new GitCallError(`${what} failed`, detail);
		return result.stdout;
	};

	const mirrorDir = (target: MirrorRepository): string => {
		mirrorKey(target);
		return posix.join(mirrorsDir(options.stateDir), target.host, target.owner, `${target.repo}.git`);
	};

	/** The mirror keys whose lock this worker holds now. */
	const held = new Set<string>();

	const withMirrorLock = async <T>(
		target: MirrorRepository,
		signal: AbortSignal | undefined,
		work: () => Promise<T>,
	): Promise<T> => {
		const key = mirrorKey(target);
		const paths = mirrorLockPaths(options.stateDir, target);
		const lock = options.mirrorLock;
		let entered = false;
		try {
			return await withLockFile(
				{
					dir: mirrorsDir(options.stateDir),
					...paths,
					name: "mirror lock",
					advice: "remove it once no ikeda push to this repository is running",
				},
				{
					fs: lock?.fs ?? nodeStubFs,
					pid: lock?.pid ?? process.pid,
					alive: lock?.alive ?? processAlive,
					sleep: (ms) => abortableSleep(ms, signal),
					waitMs: lock?.waitMs ?? MIRROR_LOCK_WAIT_MS,
					stepMs: lock?.stepMs ?? MIRROR_LOCK_STEP_MS,
				},
				async () => {
					entered = true;
					held.add(key);
					try {
						return await work();
					} finally {
						held.delete(key);
					}
				},
			);
		} catch (error) {
			if (entered) throw error;
			if (signal?.aborted) throw new PushAnalysisError("the wait for the repository's mirror lock was stopped");
			// The lock's own message names the state directory, so it goes to the audit log alone.
			throw new PushAnalysisError(
				"another ikeda process holds the repository's mirror lock, so the push was refused, try again later",
				error instanceof Error ? error.message : String(error),
			);
		}
	};

	/** Throws unless this worker holds the repository's mirror lock. */
	const requireLock = (target: MirrorRepository): void => {
		if (!held.has(mirrorKey(target))) throw new Error("the git mirror is used only while its mirror lock is held");
	};

	/** Makes `dir` and every missing parent up to the state directory mode 0700, refusing a symlink on the way. */
	const privateDirs = async (dir: string): Promise<void> => {
		const parts = posix.relative(options.stateDir, dir).split("/");
		let current = options.stateDir;
		for (const part of parts) {
			current = posix.join(current, part);
			try {
				await mkdir(current, { mode: 0o700 });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			const stat = await lstat(current);
			if (!stat.isDirectory()) throw new Error(`${current} is not a directory, so the git mirror was not used`);
			if ((stat.mode & 0o077) !== 0) await chmod(current, 0o700);
		}
	};

	/**
	 * Makes a new mirror at `dir`: initialized and configured in a private staging directory, then renamed into place
	 * after whatever stood at `dir` without a `HEAD` (a mirror left half made before staging) is removed. Runs under the
	 * mirror lock.
	 */
	const createMirror = async (dir: string, signal?: AbortSignal): Promise<void> => {
		const stagingParent = posix.join(mirrorsDir(options.stateDir), ".staging");
		await privateDirs(stagingParent);
		const staging = await mkdtemp(posix.join(stagingParent, "mirror-"));
		try {
			await chmod(staging, 0o700);
			const staged = posix.join(staging, "mirror.git");
			await gitOk("git init of the mirror", ["init", "--bare", "--quiet", "--template=", staged], { signal });
			await chmod(staged, 0o700);
			const configure = async (key: string, value: string) =>
				gitOk("the mirror's configuration", ["--git-dir", staged, "config", key, value], { signal });
			await configure("core.repositoryformatversion", "1");
			await configure("extensions.partialclone", "origin");
			await configure("remote.origin.promisor", "true");
			await configure("remote.origin.partialclonefilter", "blob:none");
			await configure("gc.auto", "0");
			await rm(dir, { recursive: true, force: true });
			await rename(staged, dir);
		} finally {
			await rm(staging, { recursive: true, force: true });
		}
	};

	const syncMirror = async (target: MirrorTarget, signal?: AbortSignal): Promise<Map<string, string>> => {
		requireLock(target);
		const dir = mirrorDir(target);
		await privateDirs(posix.dirname(dir));
		let exists = true;
		try {
			await lstat(posix.join(dir, "HEAD"));
		} catch {
			exists = false;
		}
		if (!exists) await createMirror(dir, signal);
		// The promisor remote's URL is set on every refresh, so it is always the configured upstream's.
		await gitOk("the mirror's configuration", ["--git-dir", dir, "config", "remote.origin.url", target.remoteUrl], {
			signal,
		});
		await gitOk(
			"the mirror's fetch from the upstream",
			[
				"--git-dir",
				dir,
				"fetch",
				"--quiet",
				"--no-tags",
				"--prune",
				"--no-write-fetch-head",
				"--recurse-submodules=no",
				"--filter=blob:none",
				"origin",
				"+refs/heads/*:refs/heads/*",
			],
			{ signal, extraArgs: fetchArgs(target) },
		);
		const listed = await gitOk(
			"the mirror's branch list",
			["--git-dir", dir, "for-each-ref", "--format=%(objectname) %(refname)", "refs/heads/"],
			{ signal },
		);
		const tips = new Map<string, string>();
		for (const line of listed.toString("utf8").split("\n")) {
			const space = line.indexOf(" ");
			if (space < 0) continue;
			tips.set(line.slice(space + 1), line.slice(0, space));
		}
		return tips;
	};

	/** Fetches into the mirror the objects the trees of `tips` reach that it lacks: the delta bases of a thin pack. */
	const fetchMissingBases = async (target: MirrorTarget, tips: readonly string[], signal?: AbortSignal) => {
		if (tips.length === 0) return 0;
		const dir = mirrorDir(target);
		const listed = await gitOk(
			"the mirror's missing-object list",
			["--git-dir", dir, "rev-list", "--objects", "--no-walk", "--missing=print", "--stdin"],
			{ signal, input: Buffer.from(`${tips.join("\n")}\n`) },
		);
		const missing = listed
			.toString("utf8")
			.split("\n")
			.filter((line) => line.startsWith("?"))
			.map((line) => line.slice(1).trim())
			.filter((oid) => OID.test(oid));
		if (missing.length === 0) return 0;
		await gitOk(
			"the fetch of the pack's delta bases",
			[
				"--git-dir",
				dir,
				"-c",
				"fetch.negotiationAlgorithm=noop",
				"fetch",
				"--quiet",
				"--no-tags",
				"--no-write-fetch-head",
				"--recurse-submodules=no",
				"--filter=blob:none",
				"--stdin",
				"origin",
			],
			{ signal, extraArgs: fetchArgs(target), input: Buffer.from(`${missing.join("\n")}\n`) },
		);
		return missing.length;
	};

	const analyzeAndRepackPush = async (input: PushAnalysisInput): Promise<PushAnalysis> => {
		requireLock(input.target);
		const { signal } = input;
		const mirror = mirrorDir(input.target);
		const quarantineParent = posix.join(mirrorsDir(options.stateDir), ".quarantine");
		await privateDirs(quarantineParent);
		const quarantine = await mkdtemp(posix.join(quarantineParent, "push-"));
		try {
			await chmod(quarantine, 0o700);
			const q = (args: readonly string[]) => ["--git-dir", quarantine, ...args];
			await gitOk("git init of the quarantine", ["init", "--bare", "--quiet", "--template=", quarantine], { signal });
			await writeFile(posix.join(quarantine, "objects/info/alternates"), `${posix.join(mirror, "objects")}\n`, {
				mode: 0o600,
			});

			const started = Date.now();
			let basesFetched = 0;
			if (input.pack.length > 0) {
				const index = () =>
					git(q(["index-pack", "--stdin", "--fix-thin"]), { signal, input: input.pack, maxStdout: 4096 });
				let indexed = await index();
				if (signal?.aborted) throw new PushAnalysisError("the pushed pack's index was stopped: the request ended");
				if (indexed.exitCode !== 0 && !indexed.timedOut) {
					basesFetched = await fetchMissingBases(input.target, [...new Set(input.upstreamTips.values())], signal);
					if (basesFetched > 0) indexed = await index();
				}
				if (indexed.timedOut)
					throw new PushAnalysisError(`the pushed pack's index did not finish within ${timeoutMs} ms`);
				if (indexed.exitCode !== 0)
					throw new PushAnalysisError(
						"the pushed pack could not be resolved against the upstream, so the push is refused",
					);
			}
			const indexMs = Date.now() - started;

			const refRefusals: { ref: string; reason: string }[] = [];
			const refUpdates: AnalyzedRefUpdate[] = [];
			// A ref outside refs/heads/ is refused by the floor, so only branches are analyzed and packed.
			const sent = input.commands.filter(
				(command) => command.ref.startsWith("refs/heads/") && !ZERO.test(command.newOid),
			);
			const types = new Map<string, string>();
			if (sent.length > 0) {
				const checked = await gitOk("the pushed objects' check", q(["cat-file", "--batch-check"]), {
					signal,
					input: Buffer.from(`${sent.map((command) => command.newOid).join("\n")}\n`),
				});
				for (const line of checked.toString("utf8").split("\n")) {
					const [oid = "", type = ""] = line.split(" ");
					if (OID.test(oid)) types.set(oid, type);
				}
			}
			for (const command of input.commands) {
				const update: AnalyzedRefUpdate = { ...command };
				refUpdates.push(update);
				if (!command.ref.startsWith("refs/heads/")) continue;
				const upstream = input.upstreamTips.get(command.ref);
				const expected = upstream ?? command.oldOid.replace(/./g, "0");
				if (command.oldOid !== expected) {
					refRefusals.push({
						ref: command.ref,
						reason: "stale info: the upstream branch is not where the push expects it, fetch first",
					});
					continue;
				}
				if (ZERO.test(command.newOid)) continue;
				if (types.get(command.newOid) !== "commit") {
					refRefusals.push({ ref: command.ref, reason: "the pushed object is not a commit" });
					continue;
				}
				if (ZERO.test(command.oldOid)) continue;
				const ancestry = await git(q(["merge-base", "--is-ancestor", command.oldOid, command.newOid]), {
					signal,
					maxStdout: 4096,
				});
				if (ancestry.exitCode === 0) update.isFastForward = true;
				else if (ancestry.exitCode === 1) update.isFastForward = false;
				else throw new PushAnalysisError("the push's ancestry could not be checked");
			}
			if (refRefusals.length > 0)
				return { refUpdates, refRefusals, changedPaths: [], pack: Buffer.alloc(0), commits: 0, indexMs, basesFetched };

			const tips = sent.map((command) => command.newOid);
			const exclusions = [...new Set(input.upstreamTips.values())].map((oid) => `^${oid}`);
			let commits: string[] = [];
			if (tips.length > 0) {
				const listed = await gitOk(
					"the pushed commits' list",
					q(["rev-list", `--max-count=${MAX_PUSHED_COMMITS + 1}`, "--stdin"]),
					{
						signal,
						input: Buffer.from(`${[...tips, ...exclusions].join("\n")}\n`),
					},
				);
				commits = listed
					.toString("utf8")
					.split("\n")
					.filter((line) => OID.test(line));
				if (commits.length > MAX_PUSHED_COMMITS)
					throw new PushAnalysisError(`the push carries more than ${MAX_PUSHED_COMMITS} commits`);
			}

			const paths = new Set<string>();
			const addPaths = (out: Buffer) => {
				for (const path of out.toString("utf8").split("\0")) {
					if (path === "") continue;
					paths.add(path);
					if (paths.size > MAX_CHANGED_PATHS)
						throw new PushAnalysisError(`the push changes more than ${MAX_CHANGED_PATHS} paths`);
				}
			};
			const diffArgs = ["-r", "--no-renames", "--name-only", "-z", "--no-commit-id"];
			if (commits.length > 0)
				addPaths(
					await gitOk("the pushed commits' diff", q(["diff-tree", "--stdin", "-m", "--root", ...diffArgs]), {
						signal,
						input: Buffer.from(`${commits.join("\n")}\n`),
					}),
				);
			const defaultTip =
				input.defaultBranch === undefined ? undefined : input.upstreamTips.get(`refs/heads/${input.defaultBranch}`);
			let emptyTree: string | undefined;
			for (const command of sent) {
				let base = ZERO.test(command.oldOid) ? defaultTip : command.oldOid;
				if (base === undefined) {
					emptyTree ??= (await gitOk("the empty tree", q(["hash-object", "-t", "tree", "--stdin"]), { signal }))
						.toString("utf8")
						.trim();
					base = emptyTree;
				}
				addPaths(await gitOk("the pushed tip's diff", q(["diff-tree", ...diffArgs, base, command.newOid]), { signal }));
			}

			let pack: Buffer = Buffer.alloc(0);
			if (sent.length > 0) {
				pack = await gitOk("the outbound pack", q(["pack-objects", "--stdout", "--revs", "--quiet"]), {
					signal,
					maxStdout: options.maxOutboundPackBytes ?? MAX_OUTBOUND_PACK_BYTES,
					input: Buffer.from(`${[...sent.map((command) => command.newOid), ...exclusions].join("\n")}\n`),
				});
			}
			return {
				refUpdates,
				refRefusals,
				changedPaths: [...paths],
				pack,
				commits: commits.length,
				indexMs,
				basesFetched,
			};
		} finally {
			await rm(quarantine, { recursive: true, force: true });
		}
	};

	return { mirrorDir, withMirrorLock, syncMirror, analyzeAndRepackPush };
}

/** A short digest of a pack, for the audit log. */
export const packDigest = (pack: Buffer): string => createHash("sha256").update(pack).digest("hex").slice(0, 16);

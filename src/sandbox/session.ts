// One session's sandbox, put together from the P2a parts: the srt backend, the secret-file index, the deny lists, the
// profiles, the runner every shell command goes through, and the startup checks (the flag probe and the canary). The
// post-command scan (P3a) lives in `src/scan/scan.ts`: the session hands it its context and the runner calls it around
// each foreground command. The pi wiring lives in `src/pi/sandbox.ts`. A startup problem is returned, never swallowed,
// and closes the session.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import {
	accessSync,
	chmodSync,
	constants,
	copyFileSync,
	linkSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmdirSync,
	rmSync,
	type Stats,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { networkInterfaces } from "node:os";
import { posix } from "node:path";
import {
	canUseProtectedLane,
	type LaneContext,
	LaneRefusal,
	laneContext,
	protectedContaining,
} from "../approval/lane.ts";
import type { Json } from "../audit/log.ts";
import { caKeyPath, loadOrCreateCa } from "../broker/ca.ts";
import { BrokerChannel } from "../broker/channel.ts";
import { type CommandRunner, type CredentialFs, nodeCredentialFs, resolveCredential } from "../broker/credentials.ts";
import { GH_ROUTE, GH_SHIM_DIR, GH_SHIM_PATHS, GhBroker, GhBrokerRefusal, type GhWriteReview } from "../broker/gh.ts";
import {
	GitBroker,
	GitBrokerRefusal,
	type GitPushReview,
	type GitUpstream,
	githubBasicCredential,
	githubGitAuthorization,
	untilAborted,
} from "../broker/git.ts";
import { createGithubFacts, type GithubFacts } from "../broker/github-facts.ts";
import { type TrustStore, trustCa } from "../broker/trust.ts";
import type { UpstreamNetwork } from "../broker/upstream.ts";
import { seedLaunchVisibility, type Visibility } from "../floor/visibility.ts";
import { type FileCanaryHost, runFileCanary } from "../fs/canary.ts";
import { type CallOptions, FileWorker, type FileWorkerDeps } from "../fs/client.ts";
import { ADDON_DIR } from "../fs/macos-openat.ts";
import { readDenial } from "../fs/names.ts";
import type { FsPolicy, ToolName } from "../fs/protocol.ts";
import { isDeniedAddress } from "../net/addresses.ts";
import type { NetworkJudge } from "../net/decider.ts";
import { childWorktreeUnder, computeDenies } from "../paths/denies.ts";
import { GIT_DIR_MARKERS, GIT_WORKTREE_MARKERS, gitDirKind, type HooksPathFs, openablePath } from "../paths/gitdirs.ts";
import { SecretIndex, type WalkInput, type WalkResult, walkInWorker } from "../paths/index.ts";
import {
	appData,
	CACHE_CONFIG,
	CACHE_LINKS,
	type ListContext,
	pathDirectories,
	pathProblems,
	readList,
	type SandboxPaths,
	sandboxPaths,
	trimTrailingSlashes,
	unique,
	within,
	withinDeny,
} from "../paths/lists.ts";
import {
	nodeStubFs,
	type StubFs,
	type StubLockDeps,
	StubRecorder,
	type StubRemoval,
	stubPaths,
	sweepDeadStubs,
	withStubLock,
} from "../paths/stubs.ts";
import type { Source } from "../policy/schema.ts";
import { createGitBrokerWorker, findTrustedGit, hostCommandRunner, runBounded } from "../scan/git-broker-worker.ts";
import { HOST_GIT_OPTIONS, hostGitEnv, stockHookSamples, trustedGitConfigFiles } from "../scan/git-host.ts";
import {
	type FileSnapshot,
	HostFsRefused,
	safeCreateNew,
	safeMakeDir,
	safeReadSnapshot,
	safeRemoveStub,
	safeWriteFile,
} from "../scan/hostfs.ts";
import { PostCommandScan, type PostCommandScanDeps, type ScanContext, type ScanReport } from "../scan/scan.ts";
import {
	type ChildWorktree,
	createChildWorktree,
	type SalvageResult,
	salvageAndRemoveWorktree,
	type WorktreeGit,
} from "../scan/worktree.ts";
import { nodeBranchesFs, nodeStateFs, type StateFs } from "../state/files.ts";
import { LocalTree, type SharedTree } from "../state/remote-tree.ts";
import { TreeService } from "../state/tree.ts";
import { type LocalExec, type RunnerDeps, SandboxRunner, sandboxEnv, sessionRuntimeDir } from "./bash.ts";
import { type CanaryHost, nodeCanaryHost, runCanary } from "./canary.ts";
import {
	type CommandKiller,
	createCleanupLedger,
	type KillRecord,
	linuxCommandKiller,
	type ProcessTable,
} from "./cleanup.ts";
import { type Denial, denialReporter, outputDenials } from "./denials.ts";
import {
	checkWidenSize,
	ExclusivityLock,
	readScript,
	type ScriptSnapshot,
	WIDEN_MAX_ENTRIES,
	WidenRefusal,
	type WidenRequest,
	widenPathRefusal,
	writePinnedScript,
} from "./escalate.ts";
import {
	type DarwinLiveness,
	darwinLiveness,
	findPython3,
	MacosReaper,
	type PythonRuntime,
	pythonRuntime,
	pythonRuntimeProblem,
} from "./macos-reaper.ts";
import { brokerDomains } from "./network.ts";
import {
	type AnchorFs,
	prepareAnchor,
	type Settled,
	type SettleFs,
	settleAnchor,
	socketPathProblems,
	srtTmpEnvironment,
	staleAnchors,
} from "./prewrap.ts";
import { linuxLiveCwds, linuxLiveTmpDirs, linuxProcessTable } from "./proc.ts";
import {
	backgroundProfile,
	narrowProfile,
	overlapsWriteList,
	type Profile,
	type ProfileContext,
	ProfileError,
	type ProfileKind,
	protectedProfile,
	protectedWidening,
	widenedProfile,
	widenPaths,
	writableRoots,
} from "./profiles.ts";
import { ownPiTmpDir, stalePiTmpDirs, staleSessionDirs } from "./residue.ts";
import { type NetworkPlane, type SandboxBackend, srtSetNames, wrapProblems } from "./srt.ts";
import { CHILD_EXTENSION_PATHS, LAUNCHER_PATHS } from "./subagent-proc.ts";

export interface SandboxPolicy {
	projectRoot: string;
	workspaces: readonly string[];
	allowWrite: readonly string[];
	denyWrite: readonly string[];
	denyRead: readonly string[];
	appDataAllow: readonly string[];
	envAllow: readonly string[];
	registries: readonly string[];
	gitHosts: readonly string[];
	deniedDomains: readonly string[];
	/** The policy's `network.budgets`: client-chosen bytes per host and per session tree (`net/decider.ts`). */
	networkBudgets: { hostBytes: number; sessionBytes: number };
	credentialFiles: readonly string[];
	/** The policy's `ci.paths`, for the git broker's repository floor. */
	ciPaths?: readonly string[];
	/** The GitHub credential's source (`credentials.jsonc` `github`), which the git broker resolves and holds. */
	github?: { source: Source } | undefined;
}

export interface SandboxSessionDeps {
	backend: SandboxBackend;
	localExec: LocalExec;
	policy: SandboxPolicy;
	home: string;
	platform: string;
	uid: number;
	stateDir: string;
	piAgentDir: string;
	/** pi's temp directory, where srt writes its CA key and its unix sockets. */
	piTmpDir: string;
	/** The launcher's per-user root of every pi's temp directory (`paths/state.ts` `piTmpRoot`). */
	piTmpRoot: string;
	pid: number;
	nodePath: string;
	/** pi's environment as ikeda sees it, for the passed names and the lists. */
	env: Readonly<Record<string, string | undefined>>;
	/** The environment srt reads in its own process (`process.env`), where `CLAUDE_CODE_TMPDIR` goes. */
	srtEnv: Record<string, string | undefined>;
	close: (reason: string) => void;
	audit: (kind: string, data: Record<string, Json>) => void;
	/**
	 * The mode-aware judge of the network plane (`src/pi/network.ts`), read at each verdict. Without one every first
	 * contact and judged request is refused as the judge being unavailable.
	 */
	networkJudge?: NetworkJudge;
	/**
	 * Asked before the network plane allows what no judge decides now (`net/decider.ts` `beforeAllow`): a child's check
	 * that its mode can be read from the root. Returns why nothing may pass.
	 */
	networkReady?: () => Promise<string | undefined>;
	/** Defaults: a worker-thread walk, node's file system, /proc, the node canary host. */
	walk?: (input: WalkInput, signal?: AbortSignal) => Promise<WalkResult>;
	/** The linux marker sweep's process table. Given, it is used on every platform (tests). */
	processTable?: ProcessTable;
	/**
	 * What kills a command's processes. Default: the marker sweep over `processTable` or /proc, and on macos without a
	 * `processTable` the `sandbox_check()` reaper (`macos-reaper.ts`).
	 */
	killer?: CommandKiller;
	canaryHost?: CanaryHost;
	anchorFs?: AnchorFs;
	/** pi's launch directory, where the files pi wrote to the anchor go at shutdown. */
	launchDir: string;
	settleFs?: SettleFs;
	/**
	 * The working directory of every live process, or undefined when unknown. Default: /proc on linux, the reaper's
	 * listing on macos (`darwinLiveness`).
	 */
	liveCwds?: () => ReadonlySet<string> | undefined;
	/** Changes pi's process into the anchor (`process.chdir`), and reads where it is (`process.cwd`). */
	chdir?: (dir: string) => void;
	cwd?: () => string;
	/** What `residue.ts` reads and removes. Default: node's file system. */
	residueFs?: ResidueFs;
	now?: () => number;
	/** The TMPDIR of every live process, or undefined when unknown. Default: as `liveCwds`. */
	liveTmpDirs?: () => ReadonlySet<string> | undefined;
	exists?: (path: string) => boolean;
	sessionId?: string;
	/** Skips the canary. Plugin tests with a fake backend only, never production. */
	skipCanary?: boolean;
	/**
	 * A child whose canary digest matches the root's (`subagent/handshake.ts` `canaryDigest`): it reuses the root's
	 * canary result and runs neither canary. Every other startup check still runs, the flag probe and the file worker's
	 * start included.
	 */
	canaryReused?: boolean;
	/** Skips the file worker: file tools then refuse. Plugin tests that never call one, never production. */
	skipFileWorker?: boolean;
	/** Changes to the file worker's settings (its timings, test mode). Tests only. */
	fileWorker?: Partial<Pick<FileWorkerDeps, "pingMs" | "hangMs" | "startMs" | "test" | "spawn">>;
	/** What the file worker's canary writes and checks on the host. Default: node's file system. */
	fileCanaryHost?: FileCanaryHost;
	/** How often to check that srt was not reset outside ikeda. Default `LOST_CHECK_MS`. */
	lostCheckMs?: number;
	/** The state directory's records: the broker CA and the session record. Default: node's file system. */
	stateFs?: StateFs;
	/** pi's process trust, where the broker CA goes. Default: node's default CA set. */
	trust?: TrustStore;
	/** Whether a process is alive, for the tree service and the stub sweep. Default: signal 0 (`processAlive`). */
	alive?: (pid: number) => boolean;
	/** The stub records in the state directory (`paths/stubs.ts`). Default: node's file system. */
	stubFs?: StubFs;
	/** Changes to the stub lock's wait (`withStubLock`). Tests only. */
	stubLock?: Partial<Pick<StubLockDeps, "waitMs" | "stepMs" | "sleep">>;
	/** Shows the reverts of the scan's full walk, which no command result carries (the footer). */
	reverted?: (report: ScanReport) => void;
	/** The most entries a widened directory may hold (`sandbox/escalate.ts`). Default `WIDEN_MAX_ENTRIES`. */
	widenMaxEntries?: number;
	/**
	 * The human and the judge for the git broker's pushes (`broker/git.ts`), from the pi wiring. Without one every push
	 * is refused.
	 */
	gitReview?: GitPushReview;
	/**
	 * The human and the judge for the gh broker's writes (`broker/gh.ts`), from the pi wiring. Without one every write
	 * is refused.
	 */
	ghReview?: GhWriteReview;
	/**
	 * Whether this pi process is a subagent, whose every push, gh write, and network request but a GET is refused as an
	 * off-machine write (`subagents.offMachineWrites: deny`).
	 */
	isChild?: boolean;
	/**
	 * A child's link to the root's tree service (`state/remote-tree.ts` `RemoteTree`) and the root's tree socket: every
	 * read and change of the session tree goes there, and this session's own tree service never starts.
	 */
	rootTree?: { tree: SharedTree; socketPath: string };
	/** Runs a credential command on the host. Default: `hostCommandRunner` with pi's environment. */
	credentialRunner?: CommandRunner;
	/** Reads a credential file. Default: node's file system. */
	credentialFs?: CredentialFs;
	/** The GitHub REST base. Default `https://api.github.com`. Tests only. */
	githubApiBase?: string;
	/**
	 * Every address a host resolves to, for the git broker's and the REST facts client's upstream check. Default: node's
	 * `dns.lookup`.
	 */
	lookupHost?: (host: string) => Promise<readonly string[]>;
	/** This host's own interface addresses, which the git broker never dials. Default: node's `networkInterfaces`. */
	hostIps?: () => readonly string[];
	/** Changes to the post-command scan's settings (its full-walk period, the host git reads). Tests only. */
	scan?: Partial<
		Pick<
			PostCommandScanDeps,
			"fullWalkEvery" | "walk" | "stockSamples" | "trustedConfigFiles" | "isStub" | "beforeRevert"
		>
	>;
}

/** Every address `host` resolves to on the host. */
const lookupAllAddresses = async (host: string): Promise<readonly string[]> =>
	(await dnsLookup(host, { all: true, verbatim: true })).map((entry) => entry.address);

/** This host's own interface addresses. */
const interfaceAddresses = (): readonly string[] =>
	Object.values(networkInterfaces()).flatMap((entries) => (entries ?? []).map((entry) => entry.address));

/** The git broker's review without the pi wiring: every push is refused. */
const REFUSING_GIT_REVIEW: GitPushReview = {
	confirm: async () => false,
	judge: async () => ({ allowed: false, reason: "ikeda has no judge for git pushes in this session" }),
};

/** The gh broker's review without the pi wiring: every write is refused. */
const REFUSING_GH_REVIEW: GhWriteReview = {
	confirm: async () => false,
	judge: async () => ({ allowed: false, reason: "ikeda has no judge for gh writes in this session" }),
};

/**
 * The host, owner, and repository of a remote URL: `https://host/owner/repo[.git]`, `ssh://[user@]host/owner/repo`, or
 * scp-style `[user@]host:owner/repo`. Undefined for anything else.
 */
export function parseRemote(url: string): { host: string; owner: string; repo: string } | undefined {
	const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url);
	if (scp?.[1] && scp[2] && scp[3]) return { host: scp[1].toLowerCase(), owner: scp[2], repo: scp[3] };
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return undefined;
	}
	if (!["https:", "http:", "ssh:", "git:"].includes(parsed.protocol)) return undefined;
	const match = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(parsed.pathname);
	if (!match?.[1] || !match[2]) return undefined;
	return { host: parsed.hostname.toLowerCase(), owner: match[1], repo: match[2] };
}

/** Whether a process is alive: only ESRCH tells it is gone, and any other answer (EPERM included) counts as alive. */
export const processAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
};

/**
 * How often the session checks that srt's SandboxManager is still alive. srt can be reset outside ikeda (its own
 * signal listener in the moment before ikeda detaches it, or a crash), and the session closes then, so the footer
 * never says active over a dead bridge (P2b review).
 */
export const LOST_CHECK_MS = 1000;

/** The first executable of `names` in a PATH value's absolute directories, resolved, or undefined. */
export function toolOnPath(names: readonly string[], dirs: readonly string[]): string | undefined {
	for (const dir of dirs) {
		if (!dir.startsWith("/")) continue;
		for (const name of names) {
			const candidate = posix.join(dir, name);
			try {
				accessSync(candidate, constants.X_OK);
				if (!statSync(candidate).isFile()) continue;
				return realpathSync(candidate);
			} catch {
				// Not here.
			}
		}
	}
	return undefined;
}

/** A found host python3 resolved (`pythonRuntime`), why it did not resolve, or undefined when there is none. */
function resolvePython(python: string | undefined): PythonRuntime | { problem: string } | undefined {
	if (python === undefined) return undefined;
	try {
		return pythonRuntime(python);
	} catch (error) {
		return {
			problem: `the host python3 ${python} did not resolve: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

/**
 * The file worker's read re-allows (`FsPolicy.readAllow`), applied to every re-allow, `appDataAllow` and srt's binds
 * included: each entry resolved once by `resolve`, and kept as named and canonical only when neither spelling is or
 * lies in a `sessions` spelling unless it is one of `underSessions`. An entry with a spelling there is dropped whole, so
 * a symlink cannot re-allow another session's directory or a sibling's worktree. Only the spellings checked are
 * returned, never a second resolution, so a symlink swapped between the check and the policy adds no unchecked target.
 */
export function sessionReadAllows(
	entries: readonly string[],
	scope: { sessions: readonly string[]; underSessions: readonly string[]; caseInsensitive: boolean },
	resolve: (path: string) => string,
): string[] {
	const allowed = (spelling: string) =>
		scope.underSessions.includes(spelling) ||
		!scope.sessions.some((dir) => withinDeny(spelling, dir, scope.caseInsensitive));
	const kept = entries
		.map((entry): [string, string] => [entry, resolve(entry)])
		.filter((spellings) => spellings.every(allowed));
	return unique([...kept.map(([named]) => named), ...kept.map(([, canonical]) => canonical)]);
}

/** A path with its existing part's symlinks resolved, as the worker's canonical paths are. */
export function canonicalPath(path: string): string {
	const missing: string[] = [];
	let current = posix.normalize(path);
	for (;;) {
		try {
			return posix.join(realpathSync(current), ...missing.reverse());
		} catch {
			const parent = posix.dirname(current);
			if (parent === current) return posix.normalize(path);
			missing.push(posix.basename(current));
			current = parent;
		}
	}
}

export const nodeFileCanaryHost: FileCanaryHost = {
	writeFile: (path, text) => {
		mkdirSync(posix.dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(path, text, { mode: 0o600 });
	},
	symlink: (target, path) => symlinkSync(target, path),
	exists: (path) => {
		try {
			lstatSync(path);
			return true;
		} catch {
			return false;
		}
	},
	remove: (path) => rmSync(path, { force: true }),
};

const nodeExists = (path: string): boolean => {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
};

export const nodeAnchorFs: AnchorFs = {
	mkdir: (path) => mkdirSync(path, { recursive: true, mode: 0o700 }),
	list: (path) => readdirSync(path),
};

export const nodeSettleFs: SettleFs = {
	list: (dir) => {
		try {
			return readdirSync(dir, { withFileTypes: true }).map((entry) => ({ name: entry.name, file: entry.isFile() }));
		} catch {
			return [];
		}
	},
	moveNoReplace(from, to) {
		// A hard link fails with EEXIST instead of replacing. Across file systems, an exclusive copy does the same.
		try {
			linkSync(from, to);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
			copyFileSync(from, to, constants.COPYFILE_EXCL);
		}
		unlinkSync(from);
	},
	rmdir: (dir) => rmdirSync(dir),
};

export interface ResidueFs {
	/** Names in a directory, or an empty list when it cannot be listed. */
	list(dir: string): string[];
	/** A directory's modification time in ms, not following a symlink, or undefined when it is gone. */
	mtime(path: string): number | undefined;
	/** Removes a tree. A symlink is removed, never followed. */
	remove(path: string): void;
}

export const nodeResidueFs: ResidueFs = {
	list: (dir) => {
		try {
			return statSync(dir).isDirectory() ? readdirSync(dir) : [];
		} catch {
			return [];
		}
	},
	mtime: (path) => lstatOrUndefined(path)?.mtimeMs,
	remove: (path) => rmSync(path, { recursive: true, force: true }),
};

/** The common git directory of a linked worktree, or undefined when `root/.git` is not a worktree's `.git` file. */
export function commonGitDir(root: string, read: (path: string) => string | undefined): string | undefined {
	const dotGit = read(posix.join(root, ".git"));
	const gitdir = /^gitdir:\s*(.+)$/m.exec(dotGit ?? "")?.[1]?.trim();
	if (!gitdir) return undefined;
	const absolute = posix.resolve(root, gitdir);
	const common = read(posix.join(absolute, "commondir"))?.trim();
	return common ? posix.resolve(absolute, common) : undefined;
}

/**
 * A linked worktree's own record in its repository's common git directory (`<commonGitDir>/worktrees/<name>`), from
 * its `.git` file, or undefined when that file names anything else.
 */
export function linkedWorktreeRecord(root: string, commonGitDir: string): string | undefined {
	const gitdir = /^gitdir:\s*(.+)$/m.exec(readMaybe(posix.join(root, ".git")) ?? "")?.[1]?.trim();
	if (!gitdir) return undefined;
	const record = posix.resolve(root, gitdir);
	return posix.dirname(record) === posix.join(commonGitDir, "worktrees") ? record : undefined;
}

const lstatOrUndefined = (path: string) => {
	try {
		return lstatSync(path);
	} catch {
		return undefined;
	}
};

/**
 * The git directories among `path` and its ancestors, by structure (`gitDirKind`): each marker is looked up by name, so
 * a directory that cannot be listed is still recognized.
 */
function gitDirsHolding(path: string, caseInsensitive: boolean): string[] {
	const found: string[] = [];
	for (let dir = path; ; dir = posix.dirname(dir)) {
		const names = [...GIT_DIR_MARKERS, ...GIT_WORKTREE_MARKERS].filter(
			(name) => lstatOrUndefined(posix.join(dir, name)) !== undefined,
		);
		if (gitDirKind(names, caseInsensitive) !== undefined) found.push(dir);
		if (posix.dirname(dir) === dir) return found;
	}
}

const readlinkOrUndefined = (path: string): string | undefined => {
	try {
		return readlinkSync(path);
	} catch {
		return undefined;
	}
};

const ignoreExists = (make: () => void): void => {
	try {
		make();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
};

const isDirectory = (path: string): boolean => {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
};

const readMaybe = (path: string): string | undefined => {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
};

const optional = <K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> =>
	(value === undefined ? {} : { [key]: value }) as Partial<Record<K, string>>;

/**
 * Removes the stub at an absolute path through hostfs from `/` (`safeRemoveStub`): a symlink on the way is kept, never
 * followed, and a path whose directory is gone counts as absent.
 */
export function removeStubOnHost(path: string): StubRemoval {
	try {
		return safeRemoveStub("/", path.slice(1));
	} catch (error) {
		if (error instanceof HostFsRefused) return { removed: false, kept: error.message };
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return { removed: false, absent: true };
		throw error;
	}
}

const hardLinkProblem = (path: string, links: number): string =>
	`${path} is a regular file with ${links} hard links: a write to it would change its other names too, which the human does not see`;

/** The file system `protectedTreeCheck` walks, injected so a test can give it names not every file system can hold. */
export interface ProtectedTreeFs {
	/** The names in a directory, as the bytes the file system holds. */
	list(dir: string): Buffer[];
	/** A path's type and hard link count, never following a symlink. Throws as node's `lstatSync` does. */
	lstat(path: string): Pick<Stats, "isDirectory" | "isFile" | "isSymbolicLink" | "nlink">;
	/** A symlink's target, as the bytes the file system holds. */
	readlink(path: string): Buffer;
}

export const nodeProtectedTreeFs: ProtectedTreeFs = {
	list: (dir) => readdirSync(dir, { encoding: "buffer" }),
	lstat: (path) => lstatSync(path),
	readlink: (path) => readlinkSync(path, { encoding: "buffer" }),
};

/** `bytes` as text, or a ProfileError naming `what` when they are not valid UTF-8, which no path ikeda checks could name. */
function utf8Text(bytes: Buffer, what: () => string): string {
	const text = bytes.toString("utf8");
	if (!Buffer.from(text, "utf8").equals(bytes))
		throw new ProfileError(`${what()} is not valid UTF-8, so ikeda cannot check it`);
	return text;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Checks what an approved protected directory holds now (`SandboxSession.validateProtected`), never following a
 * symlink: a regular file with more than one hard link, or a symlink whose target has no lane, is refused, since the
 * command could write through it to a path the dialog does not show. A symlink's target is checked as written (joined
 * to the directory holding it, lexically normalized) and as the kernel resolves it (`openablePath`, so a `..` after a
 * symlink on the way steps back from where that symlink led). A name or target that is not valid UTF-8, an entry that
 * cannot be checked, and a target that cannot be resolved are refused too: a dangling one, and one the kernel would fail
 * with ENOTDIR, such as `settings.json/` on a regular file. Throws a ProfileError.
 */
export function protectedTreeCheck(dir: string, ctx: LaneContext, fs: ProtectedTreeFs = nodeProtectedTreeFs): void {
	// Strict, unlike git hooks resolution: a missing component throws an error with no ENOENT code, so the walk never
	// folds the rest lexically and a dangling target is refused.
	const targetFs: HooksPathFs = {
		lstatType: (path) => {
			let stat: ReturnType<ProtectedTreeFs["lstat"]>;
			try {
				stat = fs.lstat(path);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`${path} does not exist`);
				throw error;
			}
			return stat.isDirectory() ? "dir" : stat.isSymbolicLink() ? "symlink" : stat.isFile() ? "file" : "other";
		},
		readlink: (path) => utf8Text(fs.readlink(path), () => `the target of the symlink ${path}`),
	};
	const pending = [dir];
	for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
		let names: Buffer[];
		try {
			names = fs.list(next);
		} catch (error) {
			throw new ProfileError(`${next} in an approved directory cannot be listed (${errorText(error)})`);
		}
		for (const raw of names) {
			const name = utf8Text(
				raw,
				() => `a name in ${next} in an approved directory (${JSON.stringify(raw.toString("utf8"))})`,
			);
			const path = posix.join(next, name);
			let stat: ReturnType<ProtectedTreeFs["lstat"]>;
			try {
				stat = fs.lstat(path);
			} catch (error) {
				throw new ProfileError(`${path} in an approved directory cannot be checked (${errorText(error)})`);
			}
			if (stat.isDirectory()) pending.push(path);
			else if (stat.isFile() && stat.nlink > 1) throw new ProfileError(hardLinkProblem(path, stat.nlink));
			else if (stat.isSymbolicLink()) {
				let link: string;
				try {
					link = utf8Text(fs.readlink(path), () => `the target of the symlink ${path} in an approved directory`);
				} catch (error) {
					if (error instanceof ProfileError) throw error;
					throw new ProfileError(`the symlink ${path} in an approved directory cannot be read (${errorText(error)})`);
				}
				const written = link.startsWith("/") ? link : `${next}/${link}`;
				let physical: string | undefined;
				try {
					physical = openablePath(written, targetFs);
				} catch (error) {
					if (error instanceof ProfileError) throw error;
					throw new ProfileError(
						`the symlink ${path} in an approved directory points to ${written}, which cannot be resolved (${errorText(error)})`,
					);
				}
				if (physical === undefined)
					throw new ProfileError(
						`the symlink ${path} in an approved directory points to ${written}, which cannot be resolved (ENOTDIR: a component of it is not a directory)`,
					);
				for (const candidate of unique([posix.normalize(written), physical])) {
					const verdict = canUseProtectedLane(candidate, ctx);
					if (!verdict.allowed)
						throw new ProfileError(
							`the symlink ${path} in an approved directory points to ${written}: ${verdict.reason}`,
						);
				}
			}
		}
	}
}

/** An approved write or edit of one protected file, as the dialog shows it (`SandboxSession.planProtectedFile`). */
export interface ProtectedFilePlan {
	/** The path as the agent named it, absolute. */
	path: string;
	/** The path written: its parent's symlinks resolved, its last component as named. */
	target: string;
	/**
	 * Its bytes and identity when the plan was made, or undefined when it did not exist: the write replaces only this
	 * file, and a target that did not exist is created with O_EXCL.
	 */
	current: FileSnapshot | undefined;
	/** The missing parent directories it makes, outermost first. */
	parents: string[];
}

export class SandboxSession {
	readonly paths: SandboxPaths;
	readonly roots: string[];
	readonly index: SecretIndex;
	readonly runner: SandboxRunner;
	readonly ledger: ReturnType<typeof createCleanupLedger>;
	/** The file worker every file tool goes through. */
	readonly files: FileWorker;
	/** The session-tree service, held by this root (`state/tree.ts`). A child's is never started (`rootTree`). */
	readonly tree: TreeService;
	/**
	 * The session tree every process of the tree shares: this root's own service, or the root's over the tree socket in
	 * a child (`state/remote-tree.ts`). Budgets, first contacts, private-data state, reverts, and escalations go here.
	 */
	readonly sharedTree: SharedTree;
	/** The post-command scan around every foreground command (`scan/scan.ts`). */
	readonly scan: PostCommandScan;
	/** What kills each command's processes when it ends (`cleanup.ts`). */
	readonly killer: CommandKiller;
	/** The stub paths this session's wraps passed srt (`paths/stubs.ts`), recorded on linux. */
	readonly stubs: StubRecorder;
	/** This process's broker channel (`broker/channel.ts`), once started. */
	channel: BrokerChannel | undefined;
	/** The git broker on the channel's `git` name, when the session brokers any git host. */
	gitBroker: GitBroker | undefined;
	/** The gh broker on the channel's `gh` name, when the session brokers github.com. */
	ghBroker: GhBroker | undefined;
	/** The resolved GitHub credential, held in memory for the git and gh brokers only. */
	private githubToken: string | undefined;
	/** Why the configured GitHub credential could not be resolved. */
	private githubProblem: string | undefined;
	/**
	 * The configured GitHub credential's resolution and then the launch visibility's, started once the channels listen
	 * and never awaited by the start, so a slow credential command or REST call never holds the launcher's ready file
	 * (`resolveInBackground`). Undefined before then.
	 */
	private githubResolution: Promise<void> | undefined;
	private launchVisibilitySeeding: Promise<void> | undefined;
	/** Whether the session tree's launch visibility is recorded. Until it is, the tree counts as having read private data. */
	private launchVisibilitySeeded = false;
	/** Whether `closeChannels` ran: the background resolution records nothing after it. */
	private channelsClosed = false;
	/** The hosts the git broker serves, lower case. */
	private brokeredGitHosts: string[] = [];
	/** The GitHub REST client, when the session holds a GitHub credential or brokers github.com. */
	private githubFacts: GithubFacts | undefined;
	/**
	 * The widening exclusivity lock (`sandbox/escalate.ts`): a widened command or widened file write holds it alone, and
	 * every other command, file write, and spawn holds it shared.
	 */
	readonly exclusivity = new ExclusivityLock();
	/** The one-off widened file workers running now (`widenedFileCall`), closed with the session. */
	private readonly oneOffWorkers = new Set<FileWorker>();
	readonly sessionId: string;
	/**
	 * Where this session's judged scripts' pinned copies go (`sandbox/escalate.ts` `writePinnedScript`): its directory
	 * under `SandboxPaths.scripts`, readable in the sandbox, on the write list so no widening may reach it, and
	 * write-denied in every profile (`DenyContext.scripts`).
	 */
	private readonly pinnedScriptDir: string;
	/** The home directory, where `~` in a path the agent names expands. */
	get home(): string {
		return this.deps.home;
	}
	private readonly deps: SandboxSessionDeps;
	private readonly lists: ListContext;
	private readonly exists: (path: string) => boolean;
	/** The project's own git directories, whose hooks and config srt denied at its old anchor. */
	private readonly gitDirs: string[];
	private readonly cwd: () => string;
	/** macos's default APFS volume is case-insensitive: `.ENV` opens `.env` there, and `.GIT` is a `.git`. */
	private readonly caseInsensitive: boolean;
	/** The macos openat addon directory, canonical, write-denied in every profile (`DenyContext.addonDir`). */
	private readonly addonDir = canonicalPath(ADDON_DIR);
	/** The `gh` shim directory, canonical, first on bash commands' PATH. */
	private readonly ghShimDir = canonicalPath(GH_SHIM_DIR);
	/**
	 * The `gh` shim directory and every module the shim imports, as named and canonical, write-denied in every profile
	 * and with no human lane (`DenyContext.ghShimPaths`).
	 */
	private readonly ghShimPaths = unique(GH_SHIM_PATHS.flatMap((path) => [posix.resolve(path), canonicalPath(path)]));
	/**
	 * The subagent launcher and what it reads before ikeda loads, as named and canonical, write-denied in every profile
	 * and with no human lane (`DenyContext.launcherPaths`).
	 */
	private readonly launcherPaths = unique(LAUNCHER_PATHS.flatMap((path) => [posix.resolve(path), canonicalPath(path)]));
	/**
	 * ikeda's extension entry and source tree, which a subagent loads, as named and canonical: no subagent starts while
	 * one overlaps a writable root (`launcherWriteProblem`).
	 */
	private readonly childExtensionPaths = unique(
		CHILD_EXTENSION_PATHS.flatMap((path) => [posix.resolve(path), canonicalPath(path)]),
	);
	/**
	 * The writer subagent worktree this subagent runs in, re-allowed for reads on macos (`DenyContext.childWorktree`):
	 * set only in a subagent whose project root is a worktree its root made under the sessions directory.
	 */
	private readonly childWorktree: string | undefined;
	/**
	 * A subagent's linked worktree: its repository's common git directory and its own worktree record there, read once
	 * at start from its `.git` file, so a later rewrite of that file cannot make a sibling's record its own
	 * (`DenyContext.childGit`). Undefined in the root and outside a linked worktree.
	 */
	private readonly childGit: { commonGitDir: string; ownRecord: string | undefined } | undefined;
	/** The macos command markers of every session, canonical, write-denied in every macos profile (`DenyContext.markers`). */
	private readonly markers: string;
	/**
	 * The macos host python3 the reaper, the liveness listing, and the canary run, resolved once to its canonical
	 * executable and runtime tree before any of them starts (`pythonRuntime`), or why it could not be. Undefined off
	 * macos and without a python3, which the reaper's start reports.
	 */
	private readonly python: PythonRuntime | { problem: string } | undefined;
	private anchored = false;
	private lostTimer: NodeJS.Timeout | undefined;
	/** Whether this session made its session directory, which its stop removes. */
	private madeSessionDir = false;
	/** The channels' teardown while it runs (`closeChannels`). */
	private closingChannels: Promise<void> | undefined;
	/** The git the git broker runs, outside every writable root (`findTrustedGit`). */
	private trustedGit: string | undefined;
	/** The process teardown of a close (`stopProcesses`), which later calls join. */
	private stoppingProcesses: Promise<void> | undefined;

	constructor(deps: SandboxSessionDeps) {
		this.deps = deps;
		this.exists = deps.exists ?? nodeExists;
		this.sessionId = deps.sessionId ?? randomBytes(8).toString("hex");
		this.paths = sandboxPaths(deps.home, this.sessionId);
		this.markers = canonicalPath(this.paths.markers);
		this.pinnedScriptDir = posix.join(this.paths.scripts, this.sessionId);
		this.python = deps.platform === "darwin" ? resolvePython(findPython3()) : undefined;
		this.tree = new TreeService({
			stateDir: deps.stateDir,
			socketParent: deps.piTmpDir,
			sessionId: this.sessionId,
			fs: deps.stateFs ?? nodeStateFs,
			alive: deps.alive ?? processAlive,
			platform: deps.platform,
			onRequest: (entry) => {
				if (entry.refused) deps.audit("tree_refused", { ...entry });
			},
		});
		this.sharedTree = deps.rootTree?.tree ?? new LocalTree(this.tree);
		const { policy } = deps;
		const isGit = this.exists(posix.join(policy.projectRoot, ".git"));
		const common = isGit ? commonGitDir(policy.projectRoot, readMaybe) : undefined;
		const dotGit = posix.join(policy.projectRoot, ".git");
		this.gitDirs = [...(isGit && isDirectory(dotGit) ? [dotGit] : []), ...(common ? [common] : [])];
		const isChild = deps.isChild ?? false;
		this.childWorktree = isChild
			? (childWorktreeUnder(this.paths.sessions, policy.projectRoot) ??
				childWorktreeUnder(canonicalPath(this.paths.sessions), policy.projectRoot))
			: undefined;
		this.childGit =
			isChild && common
				? { commonGitDir: common, ownRecord: linkedWorktreeRecord(policy.projectRoot, common) }
				: undefined;
		this.cwd = deps.cwd ?? (() => process.cwd());
		this.caseInsensitive = deps.platform === "darwin";
		const isWorkspace = policy.workspaces
			.map((w) => (w.startsWith("~/") ? posix.join(deps.home, w.slice(2)) : w))
			.some((w) => within(policy.projectRoot, w));
		this.roots = writableRoots({
			home: deps.home,
			projectRoot: policy.projectRoot,
			projectKind: isGit ? "git" : isWorkspace ? "workspace" : "none",
			commonGitDir: common,
			isChild,
			ownWorktreeRecord: this.childGit?.ownRecord,
			sessionsDirs: unique([this.paths.sessions, canonicalPath(this.paths.sessions)]),
			canonical: canonicalPath,
			sessionTmp: this.paths.sessionTmp,
			userCache: this.paths.userCache,
			userState: this.paths.userState,
			allowWrite: policy.allowWrite,
			caseInsensitive: this.caseInsensitive,
		});
		this.lists = {
			home: deps.home,
			platform: deps.platform,
			stateDir: deps.stateDir,
			piAgentDir: deps.piAgentDir,
			env: deps.env,
			piTmpDir: deps.piTmpDir,
			piTmpRoot: deps.piTmpRoot,
			uid: deps.uid,
		};
		this.index = new SecretIndex({
			input: () => ({
				home: deps.home,
				writableRoots: this.roots,
				pruned: [this.paths.userCache],
				caseInsensitive: this.caseInsensitive,
			}),
			run: deps.walk ?? walkInWorker,
			onError: (error) => deps.close(`the secret-file index failed: ${error instanceof Error ? error.message : error}`),
			onRebuild: () => {
				this.filePolicyUpdate = this.filePolicyUpdate.then(() => this.sendFilePolicy());
			},
		});
		this.ledger = createCleanupLedger(() => deps.backend.cleanup());
		this.stubs = new StubRecorder({
			stateDir: deps.stateDir,
			sessionId: this.sessionId,
			pid: deps.pid,
			fs: deps.stubFs ?? nodeStubFs,
		});
		const pathDirs = pathDirectories(deps.env);
		const gitPath = deps.env.PATH ?? "/usr/bin:/bin";
		this.scan = new PostCommandScan({
			context: (widen) => this.scanContext(widen),
			stateDir: deps.stateDir,
			sessionId: this.sessionId,
			home: deps.home,
			caseInsensitive: this.caseInsensitive,
			findings: (findings) => this.index.setScanFindings(findings),
			// The root counts at once. A child counts on the root's service, which answers later.
			addRevert: () => (deps.rootTree ? deps.rootTree.tree.add("reverts", 1) : this.tree.add("reverts", 1)),
			close: deps.close,
			audit: deps.audit,
			stockSamples: (untrusted) =>
				stockHookSamples(pathDirs, gitPath, { roots: untrusted, caseInsensitive: this.caseInsensitive }),
			trustedConfigFiles: () => trustedGitConfigFiles(pathDirs, deps.home, deps.env),
			isStub: (path) => this.stubs.isStub(path),
			...(deps.reverted ? { reverted: deps.reverted } : {}),
			...(deps.now ? { now: deps.now } : {}),
			...deps.scan,
		});
		this.killer =
			deps.killer ??
			(deps.platform === "darwin" && !deps.processTable
				? new MacosReaper({
						python: this.pythonExecutable(),
						markerDir: posix.join(this.markers, this.sessionId),
						onReap: (marker, reply) => {
							if (reply.survivors.length > 0 || reply.rounds > 2)
								deps.audit("macos_reap", { marker, killed: reply.killed.length, rounds: reply.rounds, ms: reply.ms });
						},
					})
				: linuxCommandKiller(deps.processTable ?? linuxProcessTable()));
		const runnerDeps: RunnerDeps = {
			backend: deps.backend,
			ledger: this.ledger,
			localExec: deps.localExec,
			validateWidening: (widen) => this.validateWidening(widen),
			validateProtected: (paths) => this.validateProtected(paths),
			profile: (kind, widen, signal) => this.profile(kind, widen, signal),
			// The broker capability and the gh shim go to bash commands only, never to the file worker, which has no use for
			// either.
			env: (marker) =>
				sandboxEnv(deps.env, {
					envAllow: policy.envAllow,
					paths: this.paths,
					marker,
					ghShimDir: this.ghShimDir,
					...(this.channel
						? {
								broker: {
									token: this.channel.token,
									url: this.channel.url(),
									...(this.gitBroker ? { git: { url: this.channel.url("git"), hosts: this.brokeredGitHosts } } : {}),
									...(this.ghBroker ? { gh: { url: `${this.channel.url("gh")}${GH_ROUTE}` } } : {}),
								},
							}
						: {}),
				}),
			killTree: (record: KillRecord) => this.killer.killCommandTree(record),
			markerReads: (marker) => this.killer.markerReads(marker),
			close: deps.close,
			audit: deps.audit,
			srtSetNames: (wrapped) => srtSetNames(wrapped, deps.platform),
			scan: this.scan,
			lock: this.exclusivity,
		};
		this.runner = new SandboxRunner(runnerDeps);
		// The session's worker starts and restarts holding the exclusivity lock shared, so no restart begins while a widened
		// command runs. A one-off widened worker starts inside its own exclusive hold, so it never takes the lock.
		this.files = this.newFileWorker({
			profile: () => this.profile("narrow"),
			policy: () => this.startPolicy(),
			agentDir: posix.join(this.paths.sessionTmp, "file-worker-agent"),
			lock: this.exclusivity,
		});
	}

	/** A file worker with the session's settings, wrapped in `profile` and checking against `policy`. */
	private newFileWorker(parts: {
		profile: () => Promise<Profile>;
		policy: () => Promise<FsPolicy>;
		agentDir: string;
		lock?: ExclusivityLock;
	}): FileWorker {
		const { deps } = this;
		const pathDirs = pathDirectories(deps.env);
		return new FileWorker({
			backend: deps.backend,
			ledger: this.ledger,
			profile: parts.profile,
			config: async () => ({
				policy: await parts.policy(),
				home: deps.home,
				...optional("rg", toolOnPath(["rg"], pathDirs)),
				...optional("fd", toolOnPath(["fd", "fdfind"], pathDirs)),
				...(deps.fileWorker?.test ? { test: true } : {}),
			}),
			env: (marker) => sandboxEnv(deps.env, { envAllow: deps.policy.envAllow, paths: this.paths, marker }),
			agentDir: parts.agentDir,
			killTree: (record: KillRecord) => this.killer.killCommandTree(record),
			markerReads: (marker) => this.killer.markerReads(marker),
			close: deps.close,
			audit: deps.audit,
			nodePath: deps.nodePath,
			spawn,
			...(parts.lock ? { lock: parts.lock } : {}),
			...deps.fileWorker,
		});
	}

	/**
	 * The file worker's policy as of the latest index rebuild. bash takes each rebuild at its next wrap. The worker
	 * is told here, since its policy would otherwise stay as it was at its start (P2b review). Settled when the worker
	 * has applied it, or the session is closing.
	 */
	filePolicyUpdate: Promise<void> = Promise.resolve();
	private sentPolicy: string | undefined;

	/**
	 * Waits for a rebuild of the index that the current user turn started, and for the file worker to take the policy
	 * it gave, so a file tool call is checked against every file that existed when the turn began. Rejects when the
	 * rebuild failed or timed out, which closed the session.
	 */
	async filePolicyCurrent(): Promise<void> {
		await this.index.current();
		await this.filePolicyUpdate;
	}

	private async startPolicy(): Promise<FsPolicy> {
		const policy = await this.fsPolicy();
		this.sentPolicy = JSON.stringify(policy);
		return policy;
	}

	private async sendFilePolicy(): Promise<void> {
		try {
			const policy = await this.fsPolicy();
			const text = JSON.stringify(policy);
			if (text === this.sentPolicy) return;
			this.sentPolicy = text;
			await this.files.updatePolicy(policy);
		} catch (error) {
			void this.files.close();
			this.deps.close(
				`the file worker's policy could not be updated: ${error instanceof Error ? error.message : error}`,
			);
		}
	}

	/**
	 * The file worker's policy: the read list whether or not each entry exists, the app data trees, the credential
	 * files, the index's matches, and the policy's denies, re-allowed where srt binds a path back (the writable roots and
	 * `appDataAllow`); the writable roots; and every write deny and write-list entry. Paths are canonical, as the
	 * worker's are. `extra` are a widened file write's checked paths, writable roots for that one worker. Under the
	 * sessions directory only this session's temp directory and the writer subagent worktree this subagent runs in
	 * (`childWorktree`) are re-allowed, never another writable root or `appDataAllow` entry there, and the policy's
	 * `denyRead` is never re-allowed (`readDenyExplicit`).
	 */
	async fsPolicy(extra: readonly string[] = []): Promise<FsPolicy> {
		const index = await this.index.current();
		const roots = unique([...this.roots, ...extra]);
		const denies = this.denies(index, roots);
		const { policy } = this.deps;
		const apps = appData(this.lists, policy.appDataAllow);
		const expand = (path: string) =>
			path === "~" ? this.deps.home : path.startsWith("~/") ? posix.join(this.deps.home, path.slice(2)) : path;
		// Both as written and canonical: the worker checks a path as given before it resolves it, and canonical after.
		const canon = (paths: readonly string[]) => unique([...paths, ...paths.map(canonicalPath)]);
		const sessions = canon([this.paths.sessions]);
		const underSessions = canon([this.paths.sessionTmp, ...(this.childWorktree ? [this.childWorktree] : [])]);
		const readAllow = sessionReadAllows(
			[...roots, ...apps.allow, ...denies.allowRead],
			{ sessions, underSessions, caseInsensitive: this.caseInsensitive },
			canonicalPath,
		);
		return {
			readDeny: canon([
				...readList(this.lists),
				...apps.deny,
				...policy.credentialFiles,
				...index.secrets,
				...index.unlistable,
				...policy.denyRead.map(expand),
				...denies.denyRead,
			]),
			readDenyExplicit: canon(policy.denyRead.map(expand)),
			readAllow,
			writeRoots: canon(roots),
			writeDeny: canon([...denies.denyWrite, ...denies.writeList]),
			gitDirs: canon([...this.gitDirs, ...index.gitDirs]),
			caseInsensitive: this.caseInsensitive,
		};
	}

	/**
	 * The profile of a kind for the next wrap. A widened profile takes the paths `validateWidening` returned, which the
	 * scan's snapshot walked as writable roots, and treats them as writable roots for the deny lists and for a walk of
	 * its own. It checks them again with what the snapshot found (a hooks directory that became effective) and throws a
	 * ProfileError, so the command never runs, when they no longer pass as they are. `signal` aborts that walk, so a
	 * closing session does not wait for it.
	 */
	async profile(kind: ProfileKind, widen?: readonly string[], signal?: AbortSignal): Promise<Profile> {
		// srt finds its mandatory denies at process.cwd(). Anywhere but the empty anchor, its placeholders return.
		if (this.cwd() !== this.paths.anchor)
			throw new Error(`pi's working directory moved from ikeda's anchor ${this.paths.anchor} to ${this.cwd()}`);
		const index = await this.index.current();
		if (kind === "background") {
			// Background processes run between scans: every repository made since the last snapshot is denied too.
			const found = await this.scan.gitInventory();
			const current: WalkResult = {
				...index,
				gitDirs: unique([...index.gitDirs, ...found.gitDirs]),
				gitConfigs: unique([...index.gitConfigs, ...found.gitConfigs]),
			};
			return this.build(kind, current, this.roots, []);
		}
		if (kind === "protected") return this.build(kind, index, this.roots, widen ?? []);
		if (kind !== "widened") return this.build(kind, index, this.roots, []);
		const extra = this.widenedRoots(index, widen ?? []);
		if (extra.length !== (widen ?? []).length || extra.some((path, i) => path !== widen?.[i]))
			throw new ProfileError(
				`a widened profile's paths ${JSON.stringify(extra)} are not the checked ones the scan walked, ${JSON.stringify(widen ?? [])}`,
			);
		const run = this.deps.walk ?? walkInWorker;
		const walked = await run(
			{
				home: this.deps.home,
				writableRoots: extra,
				pruned: [this.paths.userCache],
				caseInsensitive: this.caseInsensitive,
			},
			signal,
		);
		const merged: WalkResult = {
			...index,
			secrets: unique([...index.secrets, ...walked.secrets]),
			protectedNames: unique([...index.protectedNames, ...walked.protectedNames]),
			unlistable: unique([...index.unlistable, ...walked.unlistable]),
			gitConfigs: unique([...index.gitConfigs, ...walked.gitConfigs]),
			gitDirs: unique([...index.gitDirs, ...walked.gitDirs]),
		};
		return this.build(kind, merged, unique([...this.roots, ...extra]), widen ?? []);
	}

	/**
	 * A widening's paths after the checks its profile makes: never `/`, home or its ancestors, or relative, and never a
	 * path that is, holds, or lies in a write-list entry or ikeda's own code (`CHILD_EXTENSION_PATHS`, which a subagent
	 * loads). Each must also be an existing directory named by its canonical
	 * path (no symlink anywhere in it), since the post-command scan walks only directories, and never be or lie in a
	 * protected path (`protectedWidening`): a git directory the index or the file system shows, a protected
	 * working-tree name, or an effective hooks directory. Throws ProfileError otherwise.
	 */
	private widenedRoots(index: WalkResult, widen: readonly string[]): string[] {
		const extra = widenPaths(this.deps.home, widen, this.caseInsensitive);
		const guard = unique([...this.denies(index, this.roots).writeList, ...this.childExtensionPaths]);
		for (const path of extra) {
			const entry = overlapsWriteList(path, guard, this.caseInsensitive);
			if (entry !== undefined)
				throw new ProfileError(`a widened profile may not add ${path}, which overlaps the write-list entry ${entry}`);
			const refusal = (why: string) => new ProfileError(`a widened profile may not add ${path}, which ${why}`);
			const stat = lstatOrUndefined(path);
			if (!stat?.isDirectory()) throw refusal(stat ? "is not a directory" : "does not exist");
			let real: string;
			try {
				real = realpathSync.native(path);
			} catch (error) {
				throw refusal(`cannot be resolved (${error instanceof Error ? error.message : String(error)})`);
			}
			if (real !== path) throw refusal(`is not canonical: it resolves to ${real}`);
			const gitDirs = unique([...this.gitDirs, ...index.gitDirs, ...gitDirsHolding(path, this.caseInsensitive)]);
			const hooksPaths = this.scan.currentHooksPaths();
			if (protectedWidening(path, { gitDirs, hooksPaths, caseInsensitive: this.caseInsensitive }))
				throw refusal("is or lies in a protected path");
		}
		return extra;
	}

	/**
	 * A widening's paths after the checks of `widenedRoots`, with the index as it is now: the runner calls it once per
	 * widened command, before its snapshot, and passes the result to both the scan and `profile`. Throws ProfileError.
	 */
	async validateWidening(widen: readonly string[]): Promise<string[]> {
		const checked = this.widenedRoots(await this.index.current(), widen);
		// The size limit (`sandbox/escalate.ts`), for every widening, the `!` widened rerun's included [ledger L-051].
		for (const dir of checked) checkWidenSize(dir, this.deps.widenMaxEntries ?? WIDEN_MAX_ENTRIES);
		return checked;
	}

	/**
	 * A `sandbox_escalate` widening checked before the judge (`sandbox/escalate.ts`): a named script, as named and
	 * canonical, is not read-denied by the file worker's full read policy (`fsPolicy`: the read list, ikeda's and pi's
	 * directories, the index's secrets, secret names, and the policy's `denyRead`), checked before it is read. Each path,
	 * as named and canonical, is not `/`, the home directory, or an ancestor of either, holds none of ikeda's state
	 * directory and pi's agent and temp directories, and is not and does not lie in a protected path. Then
	 * `validateWidening`'s checks and size limit, and the named script read for the judge. Throws a WidenRefusal (a
	 * ProfileError).
	 */
	async planWiden(request: Pick<WidenRequest, "paths" | "script">): Promise<{
		paths: string[];
		script: ScriptSnapshot | undefined;
	}> {
		const { deps } = this;
		if (request.script !== undefined) {
			const policy = await this.fsPolicy();
			for (const candidate of unique([request.script, canonicalPath(request.script)])) {
				const denial = readDenial(candidate, policy);
				if (denial !== undefined)
					throw new WidenRefusal(`the script ${candidate} may not be read (${denial}), so no one is shown it`);
			}
		}
		const guarded = [deps.stateDir, deps.piAgentDir, deps.piTmpDir, deps.piTmpRoot];
		const guard = {
			home: deps.home,
			guarded: unique([...guarded, ...guarded.map(canonicalPath)]),
			caseInsensitive: this.caseInsensitive,
		};
		const ctx = await this.laneContext();
		for (const path of request.paths)
			for (const candidate of unique([path, canonicalPath(path)])) {
				const why = widenPathRefusal(candidate, guard);
				if (why !== undefined) throw new WidenRefusal(why);
				const entry = protectedContaining(candidate, ctx);
				if (entry !== undefined)
					throw new WidenRefusal(
						`${candidate} ${candidate === entry ? "is" : "lies in"} the protected path ${entry}, which is never widened`,
					);
			}
		const paths = await this.validateWidening(request.paths);
		const script = request.script === undefined ? undefined : readScript(request.script);
		return { paths, script };
	}

	/** Writes a judged script's pinned copy (`writePinnedScript`) in this session's directory for them. Returns its path. */
	pinScript(script: ScriptSnapshot): string {
		return writePinnedScript(canonicalPath(this.pinnedScriptDir), script);
	}

	/**
	 * For a file-tool write or edit: undefined when the canonical target lies under a writable root, where the session's
	 * worker writes it. Otherwise the canonical target (`file`, the only path an allow grants) and the directory to widen
	 * for its one-off worker (`paths`), checked as `planWiden` checks one before the judge. A target with a human lane is
	 * refused with a pointer to that lane. Throws a LaneRefusal or a WidenRefusal.
	 */
	async fileWidening(target: string): Promise<{ file: string; paths: string[] } | undefined> {
		const canonical = canonicalPath(target);
		const roots = unique([...this.roots, ...this.roots.map(canonicalPath)]);
		if (roots.some((root) => within(canonical, root))) return undefined;
		const ctx = await this.laneContext();
		for (const candidate of unique([target, canonical]))
			if (canUseProtectedLane(candidate, ctx).allowed)
				throw new LaneRefusal(
					`${candidate} is a protected path, which only the human approves: use sandbox_escalate with kind "protected"`,
				);
		const { paths } = await this.planWiden({ paths: [posix.dirname(canonical)], script: undefined });
		return { file: canonical, paths };
	}

	/**
	 * One file-tool write or edit in a one-off file worker whose profile and policy add `plan.paths` (checked again here)
	 * as writable roots, and whose policy lets it write `plan.file` and nothing else (`FsPolicy.exactWritePath`), holding
	 * the exclusivity lock alone (for `owner`, the tool call id), between the post-command scan's snapshot and its review.
	 * The worker is stopped after the one call. `recheck` runs once the lock is held and again once the worker has
	 * started, with no wait between it and the call's request going out (`FileWorker.call` `beforeSend`), and refuses the
	 * call when it throws (an approval the mode or a close made stale while the call waited). A closed session refuses it
	 * there too.
	 */
	async widenedFileCall(
		tool: Extract<ToolName, "write" | "edit">,
		params: Record<string, unknown>,
		cwd: string,
		plan: { file: string; paths: readonly string[] },
		options: CallOptions = {},
		recheck?: () => void,
		owner?: string,
	): Promise<unknown> {
		const { signal } = options;
		return this.exclusivity.exclusive(
			async () => {
				recheck?.();
				const checked = await this.validateWidening(plan.paths);
				const id = `widened-file-${randomBytes(8).toString("hex")}`;
				await this.scan.begin(id, checked, signal);
				const worker = this.newFileWorker({
					profile: async () => {
						const profile = await this.profile("widened", checked, signal);
						this.scan.covered(id, profile.denyWrite);
						return profile;
					},
					policy: async () => ({ ...(await this.fsPolicy(checked)), exactWritePath: plan.file }),
					agentDir: posix.join(this.paths.sessionTmp, id),
				});
				this.oneOffWorkers.add(worker);
				let started = false;
				try {
					await worker.start();
					started = true;
					// The start took a while: the approval and the session are checked again as the call goes out.
					return await worker.call(tool, params, cwd, options, () => {
						recheck?.();
						this.runner.refuseIfClosed();
					});
				} finally {
					await worker.stop().catch(() => undefined);
					this.oneOffWorkers.delete(worker);
					if (started) await this.scan.end(id, true);
					else this.scan.cancel(id);
				}
			},
			signal,
			owner,
		);
	}

	/**
	 * What the post-command scan protects and walks: the writable roots (with `widen`, a widened command's paths exactly as
	 * `validateWidening` returned them, which its profile gets too), `${userCache}` pruned, and every write-list entry and
	 * policy `denyWrite` path (the scan keeps those under a writable root).
	 */
	async scanContext(widen?: readonly string[]): Promise<ScanContext> {
		const index = await this.index.current();
		const roots = unique([...this.roots, ...(widen ?? [])]);
		const denies = this.denies(index, roots);
		return {
			roots,
			pruned: [this.paths.userCache],
			sessionTmp: this.paths.sessionTmp,
			explicit: denies.writeList,
		};
	}

	/**
	 * A subagent's linked worktree's common git directory and every worktree record there but its own, listed at each
	 * wrap so a sibling made since is denied too (`DenyContext.childGit`). With its own record unknown, every record is.
	 */
	private childGitDenyContext(): { commonGitDir: string; siblingWorktrees: string[] } | undefined {
		if (!this.childGit) return undefined;
		const { commonGitDir, ownRecord } = this.childGit;
		const records = posix.join(commonGitDir, "worktrees");
		const fs = this.deps.residueFs ?? nodeResidueFs;
		const siblingWorktrees = fs
			.list(records)
			.map((name) => posix.join(records, name))
			.filter((path) => path !== ownRecord);
		return { commonGitDir, siblingWorktrees };
	}

	/**
	 * Why `path` (a subagent launcher) may not run now, or undefined: as named or canonical it lies in a writable root
	 * and no write deny covers it, or ikeda's extension entry or source tree (`CHILD_EXTENSION_PATHS`), as named or
	 * canonical, is, holds, or lies in a writable root, write deny or not, so a sandboxed command could have changed what
	 * the child runs (P8). Checked before each spawn. Dogfooding ikeda in its own writable checkout therefore starts no
	 * subagent.
	 */
	async launcherWriteProblem(path: string): Promise<string | undefined> {
		const index = await this.index.current();
		const denies = this.denies(index, this.roots);
		const ci = this.caseInsensitive;
		const roots = unique([...this.roots, ...this.roots.map(canonicalPath)]);
		for (const candidate of unique([posix.resolve(path), canonicalPath(path)])) {
			const root = roots.find((entry) => withinDeny(candidate, entry, ci));
			if (root === undefined) continue;
			if (denies.denyWrite.some((deny) => withinDeny(candidate, deny, ci))) continue;
			return `${candidate} lies in the writable root ${root}, and no write deny covers it`;
		}
		for (const code of this.childExtensionPaths) {
			const root = overlapsWriteList(code, roots, ci);
			if (root !== undefined)
				return `ikeda's own code ${code}, which a subagent loads, overlaps the writable root ${root}`;
		}
		return undefined;
	}

	private denies(index: WalkResult, roots: readonly string[]) {
		const { policy } = this.deps;
		const denies = computeDenies({
			lists: this.lists,
			writableRoots: roots,
			appDataAllow: policy.appDataAllow,
			denyRead: policy.denyRead,
			denyWrite: policy.denyWrite,
			credentialFiles: policy.credentialFiles,
			caDir: this.deps.backend.caDir(),
			index,
			exists: this.exists,
			sandbox: this.paths,
			gitDirs: this.gitDirs,
			addonDir: this.addonDir,
			ghShimPaths: this.ghShimPaths,
			launcherPaths: this.launcherPaths,
			childWorktree: this.childWorktree,
			childGit: this.childGitDenyContext(),
			markers: this.markers,
			pythonTree: this.python && "tree" in this.python ? this.python.tree : undefined,
			scripts: unique([this.paths.scripts, canonicalPath(this.paths.scripts)]),
		});
		// ikeda's own directories: other sessions', the anchor, the macos command markers, and the judged scripts' pinned
		// copies. A widening may not reach them either.
		return {
			...denies,
			writeList: unique([
				...denies.writeList,
				this.paths.sessions,
				this.paths.anchors,
				this.paths.markers,
				this.paths.scripts,
			]),
		};
	}

	/**
	 * The network plane (`net/decider.ts`): the policy's network block, this root's tree service, the judge, the
	 * foreground command, and whether the session closed (its runner closed, which every close and stop does first), so
	 * the close stops all traffic at once. srt's proxy decides with it, and so does the foreign-tool egress gate
	 * (`gate/egress.ts`).
	 */
	networkPlane(): NetworkPlane {
		const { policy } = this.deps;
		return {
			policy: {
				deniedDomains: policy.deniedDomains,
				registries: policy.registries,
				budgets: policy.networkBudgets,
			},
			tree: this.sharedTree,
			judge: async (request) => {
				const judge = this.deps.networkJudge;
				if (!judge) throw new Error("no network judge is configured");
				return judge(request);
			},
			activeCommand: () => this.runner.activeCommand(),
			closed: () => this.runner.isClosed(),
			...(this.deps.networkReady ? { beforeAllow: this.deps.networkReady } : {}),
			isChild: this.deps.isChild ?? false,
		};
	}

	/** The broker channel's names on its port, once it listens. */
	private brokerDomains(): string[] {
		return this.channel ? brokerDomains(this.channel.hosts(), this.channel.port) : [];
	}

	/**
	 * The per-install broker CA, trusted in pi's process, then the broker channel and the tree service. Returns every
	 * problem found.
	 */
	private async startChannels(): Promise<string[]> {
		const { deps } = this;
		const now = deps.now ?? Date.now;
		try {
			const ca = loadOrCreateCa(deps.stateDir, deps.stateFs ?? nodeStateFs, new Date(now()), deps.uid);
			if (ca.replaced) deps.audit("broker_ca_replaced", { reason: ca.replaced });
			trustCa(ca.certPem, deps.trust);
			const problems = await this.prepareGitBroker();
			if (problems.length > 0) return problems;
			const { gitBroker, ghBroker } = this;
			const channel = new BrokerChannel({
				ca,
				now,
				onRefused: (refusal) => deps.audit("broker_refused", { ...refusal }),
				handlers: {
					...(gitBroker ? { git: gitBroker.handle } : {}),
					...(ghBroker ? { gh: ghBroker.handle } : {}),
				},
			});
			await channel.start();
			this.channel = channel;
		} catch (error) {
			return [`the broker channel did not start: ${error instanceof Error ? error.message : String(error)}`];
		}
		try {
			// A child's tree is the root's, so it starts no tree service of its own.
			if (!deps.rootTree) await this.tree.start();
		} catch (error) {
			return [`the session-tree service did not start: ${error instanceof Error ? error.message : String(error)}`];
		}
		this.resolveInBackground();
		return [];
	}

	/**
	 * Starts the configured GitHub credential's resolution (a credential command may take up to its 30 s timeout) and
	 * then the launch visibility's (a REST call may take up to `FACTS_TIMEOUT_MS`), without waiting for either. Until the
	 * credential is resolved every github.com broker request waits for it, and until the launch visibility is recorded
	 * every push waits for it and the tree counts as having read private data (`treeReadPrivate`). A failure to record it
	 * is audited and leaves both that way for the session. Once the channels close, nothing more is recorded.
	 */
	private resolveInBackground(): void {
		this.githubResolution = this.resolveGithubCredential();
		this.launchVisibilitySeeding = this.githubResolution.then(() => {
			if (this.channelsClosed) throw new Error("the session's channels closed before the launch visibility was read");
			return this.seedVisibility();
		});
		this.launchVisibilitySeeding.then(
			() => {
				this.launchVisibilitySeeded = true;
			},
			(error: unknown) =>
				this.backgroundAudit("launch_visibility_unrecorded", {
					error: error instanceof Error ? error.message : String(error),
				}),
		);
	}

	/**
	 * An audit record from the background resolution, which no caller waits for: none once the channels closed (the
	 * state directory may be gone with the session), and a failed write is dropped.
	 */
	private backgroundAudit(kind: string, data: Record<string, Json>): void {
		if (this.channelsClosed) return;
		try {
			this.deps.audit(kind, data);
		} catch {
			// Nobody waits for the background resolution, so there is no caller to fail.
		}
	}

	/**
	 * Whether the session tree counts as having read private data: its flag, and true until the launch visibility is
	 * recorded, so a check that rests on it never passes on a seed still on its way.
	 */
	treeReadPrivate(): boolean {
		return !this.launchVisibilitySeeded || this.sharedTree.privateData();
	}

	/** As `treeReadPrivate`, with the session tree's flag read now, from the root's service in a child. */
	private async treeReadPrivateNow(): Promise<boolean> {
		if (!this.launchVisibilitySeeded) return true;
		return (await this.sharedTree.get("privateData")) === true;
	}

	/**
	 * The host git a writer subagent's worktree is made and removed with (`scan/worktree.ts`): the trusted git outside
	 * every writable root (`findTrustedGit`) and pi's PATH. Throws when there is none.
	 */
	private async worktreeGit(): Promise<WorktreeGit> {
		const { deps } = this;
		const git =
			this.trustedGit ??
			(await findTrustedGit(pathDirectories(deps.env), { roots: this.roots, caseInsensitive: this.caseInsensitive }));
		if (git === undefined) throw new Error("no trusted git was found outside the writable roots");
		return { git, path: deps.env.PATH ?? "/usr/bin:/bin" };
	}

	/**
	 * A writer subagent's worktree (P8): a detached worktree of the project repository at
	 * `${sessionTmp}/worktrees/<childId>`, made by host git while this session's sandbox writes nothing (the widening
	 * lock held alone, `ExclusivityLock.exclusive`). The subagent tool holds its own children off meanwhile.
	 */
	async createChildWorktree(childId: string): Promise<ChildWorktree> {
		const host = await this.worktreeGit();
		return createChildWorktree(
			{
				repoRoot: this.deps.policy.projectRoot,
				baseDir: posix.join(this.paths.sessionTmp, "worktrees"),
				childId,
				withExclusion: (run) => this.exclusivity.exclusive(run),
			},
			host,
		);
	}

	/**
	 * Saves a writer subagent's work on `refs/ikeda/salvage/<childId>` and removes its worktree (`scan/worktree.ts`
	 * `salvageAndRemoveWorktree`), under the widening lock held alone, as `createChildWorktree` makes it.
	 */
	async salvageChildWorktree(childId: string, worktree: ChildWorktree): Promise<SalvageResult> {
		const host = await this.worktreeGit();
		return salvageAndRemoveWorktree(
			{
				repoRoot: this.deps.policy.projectRoot,
				childId,
				worktree,
				withExclusion: (run) => this.exclusivity.exclusive(run),
			},
			host,
		);
	}

	/** Resolves once the configured GitHub credential's resolution ended, either way (`/ikeda doctor`). */
	async githubSettled(): Promise<void> {
		await this.githubResolution;
	}

	/** Resolves the configured GitHub credential into `githubToken`, or records why it could not (`githubProblem`). */
	private async resolveGithubCredential(): Promise<void> {
		const { deps } = this;
		const github = deps.policy.github;
		if (!github) return;
		try {
			this.githubToken = await resolveCredential(github.source, {
				fs: deps.credentialFs ?? nodeCredentialFs,
				runner: deps.credentialRunner ?? hostCommandRunner(deps.env),
				uid: deps.uid,
			});
		} catch (error) {
			this.githubProblem = `the GitHub credential could not be read: ${error instanceof Error ? error.message : String(error)}`;
			this.backgroundAudit("github_credential_unavailable", { reason: this.githubProblem });
		}
	}

	/**
	 * github.com's credential for the git broker, once resolved. Rejects with ikeda's own words when the configured
	 * credential could not be resolved, so github.com is never reached without it.
	 */
	private async githubCredentialFor(signal: AbortSignal): Promise<Pick<GitUpstream, "authorization" | "apiToken">> {
		await untilAborted(this.githubResolution ?? Promise.resolve(), signal);
		const token = this.githubToken;
		if (token === undefined)
			throw new GitBrokerRefusal(
				"the GitHub credential configured in credentials.jsonc could not be resolved, so ikeda refuses every github.com request: see /ikeda doctor",
			);
		return { authorization: githubGitAuthorization(token), apiToken: token };
	}

	/**
	 * The GitHub credential for the gh broker: undefined when none is configured, once resolved otherwise. Rejects with
	 * ikeda's own words when the configured credential could not be resolved, so no gh request goes out without it.
	 */
	private async githubTokenForGh(signal: AbortSignal): Promise<string | undefined> {
		if (!this.deps.policy.github) return undefined;
		await untilAborted(this.githubResolution ?? Promise.resolve(), signal);
		const token = this.githubToken;
		if (token === undefined)
			throw new GhBrokerRefusal(
				503,
				"the GitHub credential configured in credentials.jsonc could not be resolved, so ikeda refuses every gh request: see /ikeda doctor",
			);
		return token;
	}

	/**
	 * The values the audit log drops wherever they appear: the resolved GitHub credential, and its base64 form inside
	 * the git broker's `Authorization: Basic` header (`githubBasicCredential`).
	 */
	secrets(): string[] {
		const token = this.githubToken;
		return token === undefined ? [] : [token, githubBasicCredential(token)];
	}

	/** The resolved GitHub credential, for `/ikeda doctor`'s report of its type. Never shown. */
	githubCredential(): string | undefined {
		return this.githubToken;
	}

	/** Why the GitHub credential was not resolved, for `/ikeda doctor`. */
	githubCredentialProblem(): string | undefined {
		return this.githubProblem;
	}

	/** The GitHub REST client, for `/ikeda doctor`. */
	github(): GithubFacts | undefined {
		return this.githubFacts;
	}

	/**
	 * Builds the git broker when the session brokers any git host: the policy's `network.gitHosts`, and `github.com`
	 * when a GitHub credential is configured. Only `github.com` gets the credential and the REST facts. A configured
	 * credential is resolved later (`resolveInBackground`), and every github.com request waits for it and is refused
	 * when it could not be resolved, never sent without it. When `github.com` is brokered, the gh broker
	 * (`prepareGhBroker`) is built too, sharing the tree, the facts, the credential, and the network policy. Returns
	 * every problem found.
	 */
	private async prepareGitBroker(): Promise<string[]> {
		const { deps } = this;
		const { policy } = deps;
		const hosts = [
			...new Set([...policy.gitHosts.map((host) => host.toLowerCase()), ...(policy.github ? ["github.com"] : [])]),
		];
		// The git broker's upstream dials and the REST facts client pass the same network policy (`broker/upstream.ts`).
		const network: UpstreamNetwork = {
			deniedDomains: () => policy.deniedDomains,
			lookup: deps.lookupHost ?? lookupAllAddresses,
			deniedAddress: (ip) => isDeniedAddress(ip, (deps.hostIps ?? interfaceAddresses)()),
		};
		if (hosts.includes("github.com"))
			this.githubFacts = createGithubFacts(
				deps.githubApiBase === undefined ? { network } : { network, apiBase: deps.githubApiBase },
			);
		if (hosts.length === 0) return [];
		const git = await findTrustedGit(pathDirectories(deps.env), {
			roots: this.roots,
			caseInsensitive: this.caseInsensitive,
		});
		if (git === undefined) return ["the git broker found no git on PATH outside the writable roots"];
		const upstreams = new Map<string, GitUpstream>(
			hosts.map((host): [string, GitUpstream] =>
				host === "github.com"
					? [
							host,
							{
								baseUrl: "https://github.com",
								facts: this.githubFacts,
								...(policy.github ? { resolve: (signal: AbortSignal) => this.githubCredentialFor(signal) } : {}),
							},
						]
					: [host, { baseUrl: `https://${host}` }],
			),
		);
		const tree = this.sharedTree;
		if (this.githubFacts) this.ghBroker = this.prepareGhBroker(network, this.githubFacts);
		this.trustedGit = git;
		this.brokeredGitHosts = hosts;
		this.gitBroker = new GitBroker({
			upstreams,
			worker: createGitBrokerWorker({ git, path: deps.env.PATH ?? "/usr/bin:/bin", stateDir: deps.stateDir }),
			tree: { set: (key, value) => tree.set(key, value), privateData: () => this.treeReadPrivateNow() },
			network,
			readBudget: { tree, sessionBytes: () => policy.networkBudgets.sessionBytes },
			review: deps.gitReview ?? REFUSING_GIT_REVIEW,
			stateDir: deps.stateDir,
			sessionId: this.sessionId,
			branchesFs: nodeBranchesFs,
			isChild: deps.isChild ?? false,
			extraCiPaths: () => policy.ciPaths ?? [],
			audit: deps.audit,
			now: deps.now ?? Date.now,
			launchVisibilitySeeded: (signal) => untilAborted(this.launchVisibilitySeeding ?? Promise.resolve(), signal),
		});
		return [];
	}

	/**
	 * The gh broker (`broker/gh.ts`) for github.com: the session tree's private-data flag (true until the launch
	 * visibility is recorded) and read budget, the GitHub credential once resolved, the policy's `ci.paths`, and the pi
	 * wiring's human and judge.
	 */
	private prepareGhBroker(network: UpstreamNetwork, facts: GithubFacts): GhBroker {
		const { deps } = this;
		const tree = this.sharedTree;
		return new GhBroker({
			...(deps.githubApiBase === undefined ? {} : { apiBase: deps.githubApiBase }),
			network,
			facts,
			credential: (signal) => this.githubTokenForGh(signal),
			tree: {
				set: (key, value) => tree.set(key, value),
				privateData: () => this.treeReadPrivateNow(),
				chargeIfWithin: (charges) => tree.chargeIfWithin(charges),
			},
			review: deps.ghReview ?? REFUSING_GH_REVIEW,
			isChild: deps.isChild ?? false,
			extraCiPaths: () => deps.policy.ciPaths ?? [],
			audit: deps.audit,
			launchVisibilitySeeded: (signal) => untilAborted(this.launchVisibilitySeeding ?? Promise.resolve(), signal),
		});
	}

	/**
	 * At session start (`floor/visibility.ts` `seedLaunchVisibility`): the tree starts as having read private data when
	 * the launch directory is no repository or one without a remote, or when its remote is on a brokered host whose API
	 * does not report it public. The remote is read from the repository's own config file by the trusted git, before
	 * any sandboxed command runs.
	 */
	private async seedVisibility(): Promise<void> {
		const visibility = await this.launchVisibility();
		const seeded = await seedLaunchVisibility(this.sharedTree, visibility);
		this.deps.audit("launch_visibility", { visibility, privateData: seeded });
	}

	private async launchVisibility(): Promise<Visibility | "no-remote"> {
		const { deps } = this;
		const gitDir = this.gitDirs.at(-1);
		if (gitDir === undefined) return "no-remote";
		const git =
			this.trustedGit ??
			(await findTrustedGit(pathDirectories(deps.env), { roots: this.roots, caseInsensitive: this.caseInsensitive }));
		if (git === undefined) return "no-remote";
		const listed = await runBounded(
			git,
			[...HOST_GIT_OPTIONS, "config", "--file", posix.join(gitDir, "config"), "--get-regexp", "^remote\\..*\\.url$"],
			hostGitEnv(deps.env.PATH ?? "/usr/bin:/bin"),
			{ timeoutMs: 10_000, maxStdout: 64 * 1024, quietStderr: true },
		);
		const remotes = listed.stdout
			.toString("utf8")
			.split("\n")
			.flatMap((line) => {
				const match = /^remote\.(.+)\.url (.+)$/.exec(line);
				return match?.[1] && match[2] ? [{ name: match[1], url: match[2] }] : [];
			});
		const remote = remotes.find((entry) => entry.name === "origin") ?? remotes[0];
		if (remote === undefined) return "no-remote";
		const parsed = parseRemote(remote.url);
		if (parsed === undefined || !this.brokeredGitHosts.includes(parsed.host)) return "public";
		if (parsed.host !== "github.com" || !this.githubFacts) return "unknown";
		// A configured credential that could not be resolved is never replaced by an anonymous request.
		if (deps.policy.github && this.githubToken === undefined) return "unknown";
		try {
			return (await this.githubFacts.fetchRepo(parsed.owner, parsed.repo, this.githubToken)).visibility;
		} catch {
			return "unknown";
		}
	}

	private build(kind: ProfileKind, index: WalkResult, roots: string[], widen: readonly string[]): Profile {
		const denies = this.denies(index, roots);
		const ctx: ProfileContext = {
			home: this.deps.home,
			roots: this.roots,
			denyRead: denies.denyRead,
			allowRead: denies.allowRead,
			denyWrite: denies.denyWrite,
			allowedDomains: [...this.deps.policy.registries, ...this.deps.policy.gitHosts, ...this.brokerDomains()],
			deniedDomains: [...this.deps.policy.deniedDomains],
			gitConfigs: denies.gitConfigs,
			// ikeda's own code joins the widening guard only: a widening never opens it, and editing ikeda in its own
			// checkout through the narrow profile and the file tools stays possible (no subagent starts then).
			writeList: unique([...denies.writeList, ...this.childExtensionPaths]),
			caseInsensitive: this.caseInsensitive,
		};
		const profile =
			kind === "background"
				? backgroundProfile(ctx)
				: kind === "widened"
					? widenedProfile(ctx, widen)
					: kind === "protected"
						? protectedProfile(ctx, widen)
						: narrowProfile(ctx);
		this.recordStubs(profile);
		return profile;
	}

	/**
	 * On linux, records the placeholders srt will make for this profile's absent write denies before the wrap makes them
	 * (`paths/stubs.ts`), so a startup after a crash can remove them. Throws when the record cannot be written.
	 */
	private recordStubs(profile: Profile): void {
		if (this.deps.platform !== "linux") return;
		this.stubs.record(stubPaths(profile.denyWrite, profile.allowWrite, this.exists).map(canonicalPath));
	}

	/**
	 * Removes the stubs of dead sessions (`sweepDeadStubs`) while holding the stub lock (`withStubLock`), before this
	 * session wraps anything (G-0.9), so no session wraps while another's sweep unlinks. Returns a startup problem when
	 * the records cannot be read or another live process holds the lock for too long.
	 */
	private async sweepStubs(): Promise<string[]> {
		const { deps } = this;
		const fs = deps.stubFs ?? nodeStubFs;
		const alive = deps.alive ?? processAlive;
		try {
			const lock: StubLockDeps = {
				stateDir: deps.stateDir,
				fs,
				pid: deps.pid,
				alive,
				sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
				...deps.stubLock,
			};
			const swept = await withStubLock(lock, () =>
				sweepDeadStubs({
					stateDir: deps.stateDir,
					fs,
					alive,
					otherRunLive: () => this.otherRunLive(),
					remove: removeStubOnHost,
				}),
			);
			if (swept.removed.length > 0 || swept.kept.length > 0 || swept.deleted.length > 0 || swept.skipped !== undefined)
				deps.audit("stale_stubs", {
					removed: swept.removed,
					kept: swept.kept.map(({ path, why }) => ({ path, why })),
					deleted: swept.deleted,
					skipped: swept.skipped ?? null,
				});
			return [];
		} catch (error) {
			return [`srt's leftover stubs could not be swept: ${error instanceof Error ? error.message : String(error)}`];
		}
	}

	/**
	 * Whether another pi run or ikeda session may be live, for the stub sweep: a live process with a TMPDIR under the
	 * launcher's root or another session's directory, or working in another session's anchor. When live processes cannot
	 * be known, true. Read after the stub records were listed, as `residue.ts` reads liveness.
	 */
	private otherRunLive(): boolean {
		const { deps } = this;
		const linux = deps.platform === "linux";
		// On macos one listing gives both.
		let darwin: { live: DarwinLiveness | undefined } | undefined;
		const mac = () => {
			darwin ??= { live: this.darwinLiveness() };
			return darwin.live;
		};
		const tmps = (deps.liveTmpDirs ?? (() => (linux ? linuxLiveTmpDirs() : mac()?.tmpDirs)))();
		const cwds = (deps.liveCwds ?? (() => (linux ? linuxLiveCwds() : mac()?.cwds)))();
		if (tmps === undefined || cwds === undefined) return true;
		const ownTmp = ownPiTmpDir(deps.piTmpRoot, deps.piTmpDir);
		const other = (path: string, root: string, own: string | undefined) =>
			within(path, root) && trimTrailingSlashes(path) !== trimTrailingSlashes(root) && !(own && within(path, own));
		return (
			[...tmps].some(
				(tmp) => other(tmp, deps.piTmpRoot, ownTmp) || other(tmp, this.paths.sessions, this.paths.sessionDir),
			) || [...cwds].some((cwd) => other(cwd, this.paths.anchors, this.paths.anchor))
		);
	}

	/** The protected lane's context as of the latest index (`approval/lane.ts`). */
	private async laneContext(): Promise<LaneContext> {
		const index = await this.index.current();
		const { policy } = this.deps;
		return laneContext({
			lists: this.lists,
			roots: unique([...this.roots, ...this.roots.map(canonicalPath)]),
			credentialFiles: policy.credentialFiles,
			appDataAllow: policy.appDataAllow,
			denyWrite: policy.denyWrite,
			denyRead: policy.denyRead,
			secrets: index.secrets,
			sandbox: this.paths,
			addonDir: this.addonDir,
			ghShimPaths: this.ghShimPaths,
			launcherPaths: this.launcherPaths,
			markers: this.markers,
			pythonTree: this.python && "tree" in this.python ? this.python.tree : undefined,
			gitDirs: unique([...this.gitDirs, ...index.gitDirs]),
			caseInsensitive: this.caseInsensitive,
			resolve: canonicalPath,
		});
	}

	/**
	 * Checks `path` against the protected lane (`canUseProtectedLane`), and returns it with its parent's symlinks
	 * resolved, its last component as named, so a symlink there is refused rather than followed. Throws a LaneRefusal.
	 */
	async protectedTarget(path: string): Promise<string> {
		const ctx = await this.laneContext();
		const target = posix.join(canonicalPath(posix.dirname(path)), posix.basename(path));
		for (const candidate of unique([path, target])) {
			const verdict = canUseProtectedLane(candidate, ctx);
			if (!verdict.allowed) throw new LaneRefusal(verdict.reason);
		}
		return target;
	}

	/**
	 * What an approved write or edit of `path` would do, for the dialog: the target, its bytes now (undefined when it
	 * does not exist), and the parent directories it would make. Throws a LaneRefusal when the path or a missing parent
	 * has no lane, and HostFsRefused when hostfs refuses to read it.
	 */
	async planProtectedFile(path: string): Promise<ProtectedFilePlan> {
		const target = await this.protectedTarget(path);
		const parents: string[] = [];
		for (let dir = posix.dirname(target); !this.exists(dir) && dir !== "/"; dir = posix.dirname(dir))
			parents.unshift(dir);
		await this.checkMissingParents(parents);
		return { path, target, current: parents.length > 0 ? undefined : this.readProtected(target), parents };
	}

	/** Refuses a missing parent directory outside the writable roots that has no lane. Throws a LaneRefusal. */
	private async checkMissingParents(parents: readonly string[]): Promise<void> {
		const ctx = await this.laneContext();
		for (const dir of parents) {
			if (this.roots.some((root) => within(dir, canonicalPath(root)) && dir !== canonicalPath(root))) continue;
			const verdict = canUseProtectedLane(dir, ctx);
			if (!verdict.allowed) throw new LaneRefusal(`its parent directory is missing: ${verdict.reason}`);
		}
	}

	/** The regular file at a canonical `target`, read through hostfs, or undefined when there is none. */
	private readProtected(target: string): FileSnapshot | undefined {
		try {
			return safeReadSnapshot("/", target.slice(1));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
	}

	/**
	 * Writes the bytes the human approved to the plan's target through hostfs, once no command is admitted, under the
	 * scan's lock, and refreshes the scan's copies (`PostCommandScan.hostChange`), so the next command's review keeps
	 * it. Under the lock a target that did not exist is created with O_EXCL, so one made since the dialog is never
	 * replaced, and an existing one is replaced only while it is the file the dialog showed (its device, inode, and
	 * bytes, checked again just before the rename). The lane is checked again under the lock, against the index as the
	 * reviews of the commands before it left it, so a secret one of them made (a symlink to the target) refuses the write.
	 * Throws a LaneRefusal when the target no longer has a lane or resolves elsewhere, and an error when it changed since
	 * the plan was shown, or hostfs refuses it.
	 */
	async applyProtectedFile(plan: ProtectedFilePlan, bytes: Uint8Array): Promise<void> {
		const changed = (why: string) =>
			new Error(`${plan.path} changed after the human saw the change, so nothing was written (${why})`);
		await this.scan.hostChange(async () => {
			const target = await this.protectedTarget(plan.path);
			if (target !== plan.target) throw new LaneRefusal(`${plan.path} now resolves to ${target}, not ${plan.target}`);
			await this.checkMissingParents(plan.parents);
			const rel = target.slice(1);
			const { current } = plan;
			try {
				if (current === undefined) {
					for (const dir of plan.parents) safeMakeDir("/", dir.slice(1), 0o755);
					safeCreateNew("/", rel, { type: "file", mode: 0o644, bytes: () => bytes });
				} else {
					safeWriteFile("/", rel, bytes, {
						stagingDir: this.scan.quarantine.stagingDir(),
						expected: current,
					});
				}
			} catch (error) {
				if (error instanceof HostFsRefused) throw changed(error.message);
				throw error;
			}
		});
	}

	/**
	 * The paths of one protected command, checked against the lane: each as named, with its parent's symlinks resolved,
	 * and canonical, sorted. The dialog shows this set, the runner checks it again once the scan admitted the command
	 * (the same paths give the same set unless a symlink changed), and the profile and the scan get it as it is. A path a
	 * remaining write deny holds is refused, since the deny would still apply to it. Outside the writable roots, which
	 * the post-command scan walks and the deny lists cover, only an existing regular file may be approved: a directory
	 * there (`~/.config/fish`), a symlink, or a missing path, which the command could make a directory, would open what
	 * no scan checks. A regular file with more than one hard link is refused wherever it lies, since a write to it changes
	 * a name the dialog does not show, and so is an approved directory holding one, or a symlink whose target has no lane.
	 * Throws a ProfileError.
	 */
	async validateProtected(paths: readonly string[]): Promise<string[]> {
		if (paths.length === 0) throw new ProfileError("a protected command needs at least one approved path");
		const approved: string[] = [];
		for (const path of paths) {
			try {
				const target = await this.protectedTarget(path);
				approved.push(...unique([path, target, canonicalPath(path)]));
			} catch (error) {
				if (error instanceof LaneRefusal) throw new ProfileError(error.message);
				throw error;
			}
		}
		const checked = unique(approved).sort();
		const ctx = await this.laneContext();
		for (const path of checked) {
			const verdict = canUseProtectedLane(path, ctx);
			if (!verdict.allowed) throw new ProfileError(verdict.reason);
		}
		const roots = unique([...this.roots, ...this.roots.map(canonicalPath)]);
		for (const path of checked) {
			if (roots.some((root) => within(path, root))) continue;
			const stat = lstatOrUndefined(path);
			if (!stat?.isFile())
				throw new ProfileError(
					`${path} lies outside the writable roots and is ${stat === undefined ? "missing" : stat.isDirectory() ? "a directory" : stat.isSymbolicLink() ? "a symlink" : "not a regular file"}: there a command may write only an existing regular file`,
				);
		}
		const dirs: string[] = [];
		for (const path of checked) {
			const stat = lstatOrUndefined(path);
			if (stat?.isFile() && stat.nlink > 1) throw new ProfileError(hardLinkProblem(path, stat.nlink));
			if (stat?.isDirectory()) dirs.push(canonicalPath(path));
		}
		for (const dir of unique(dirs)) protectedTreeCheck(dir, ctx);
		const denies = this.denies(await this.index.current(), this.roots).denyWrite;
		for (const path of checked) {
			const holder = denies.find((deny) => within(path, deny) && deny !== path);
			if (holder !== undefined)
				throw new ProfileError(`${path} lies in the write-denied ${holder}: name ${holder} itself to approve it`);
		}
		return checked;
	}

	/** Starts srt, the index, the flag probe, and the canary. Returns every problem found. */
	async start(): Promise<string[]> {
		const { deps } = this;
		const pathEarly = [
			...pathProblems(deps.env),
			...socketPathProblems(deps.piTmpDir, deps.platform),
			...this.pythonProblems(),
		];
		if (pathEarly.length > 0) return pathEarly;
		const early = prepareAnchor(this.paths.anchor, deps.anchorFs ?? nodeAnchorFs);
		if (early.length > 0) return early;
		(deps.chdir ?? ((dir: string) => process.chdir(dir)))(this.paths.anchor);
		this.anchored = true;
		this.removeStaleAnchors();
		this.removeResidue();
		const swept = await this.sweepStubs();
		if (swept.length > 0) return swept;
		const runtimeDir = sessionRuntimeDir(this.paths.sessionTmp);
		this.madeSessionDir = true;
		for (const dir of [
			this.paths.sessionTmp,
			runtimeDir,
			this.paths.userCache,
			this.paths.userState,
			this.pinnedScriptDir,
		])
			mkdirSync(dir, { recursive: true, mode: 0o700 });
		// The write-denied cache configuration exists, empty when the human has none. srt's placeholder for an absent
		// deny is its first missing component (a whole cache directory when that is absent) bound to /dev/null, which
		// cargo and go fail to read.
		// cargo warns on every run when `config` and `config.toml` are both files, so the `.toml` names link to the legacy
		// ones (`CACHE_LINKS`). An empty file left by an earlier run is replaced.
		const links = CACHE_LINKS as Readonly<Record<string, string>>;
		for (const path of CACHE_CONFIG) {
			const full = posix.join(this.paths.userCache, path);
			const target = links[path];
			if (target !== undefined) {
				// srt denies the link's target, not the link, so a command can replace the link. Anything at the name
				// but the expected link is replaced, whatever its type or size.
				const stat = lstatOrUndefined(full);
				if (stat?.isSymbolicLink() && readlinkOrUndefined(full) === target) continue;
				if (stat) {
					rmSync(full, { recursive: true, force: true });
					deps.audit("cache_link_restored", {
						path: full,
						found: stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "dir" : "file",
					});
				}
				mkdirSync(posix.dirname(full), { recursive: true, mode: 0o700 });
				ignoreExists(() => symlinkSync(target, full));
				continue;
			}
			if (this.exists(full)) continue;
			if (path.endsWith(".d")) mkdirSync(full, { recursive: true, mode: 0o700 });
			else {
				mkdirSync(posix.dirname(full), { recursive: true, mode: 0o700 });
				// Another session may make it meanwhile.
				ignoreExists(() => writeFileSync(full, "", { flag: "wx", mode: 0o600 }));
			}
		}
		chmodSync(this.paths.sessionTmp, 0o700);
		chmodSync(runtimeDir, 0o700);
		Object.assign(deps.srtEnv, srtTmpEnvironment(this.paths.sessionTmp));
		const channels = await this.startChannels();
		if (channels.length > 0) {
			await this.closeChannels();
			return channels;
		}
		// A start that fails from here on closes the session, so the listener and the socket close with it.
		try {
			const problems = await this.startSandbox(this.channel as BrokerChannel);
			if (problems.length > 0) await this.closeChannels();
			return problems;
		} catch (error) {
			await this.closeChannels();
			throw error;
		}
	}

	/** srt, the index, the flag probe, the canary, and the file worker, once the channels listen. */
	private async startSandbox(channel: BrokerChannel): Promise<string[]> {
		const { deps } = this;
		try {
			await this.killer.start();
		} catch (error) {
			return [`process cleanup did not start: ${error instanceof Error ? error.message : String(error)}`];
		}
		await deps.backend.start({
			allowedDomains: [...deps.policy.registries, ...deps.policy.gitHosts],
			deniedDomains: [...deps.policy.deniedDomains],
			brokers: { hosts: channel.hosts(), port: channel.port },
			plane: this.networkPlane(),
		});
		this.watchForLoss();
		this.index.start().catch(() => undefined);
		const problems = await this.probeFlags();
		if (problems.length > 0) return problems;
		const skipCanaries = deps.skipCanary === true || deps.canaryReused === true;
		if (deps.canaryReused) deps.audit("canary_reused", {});
		const canary = skipCanaries ? [] : await this.bashCanary();
		if (canary.length > 0 || deps.skipFileWorker) return canary;
		try {
			await this.files.start();
		} catch (error) {
			return [`the file worker did not start: ${error instanceof Error ? error.message : String(error)}`];
		}
		if (skipCanaries) return [];
		return runFileCanary({
			call: (tool, params) => this.files.call(tool, params, this.paths.sessionTmp),
			host: deps.fileCanaryHost ?? nodeFileCanaryHost,
			home: deps.home,
			stateDir: deps.stateDir,
			sessionTmp: this.paths.sessionTmp,
		});
	}

	/**
	 * Closes the broker channel's listener and the tree service's socket, for a session that closed. srt's proxy stops
	 * resolving and forwarding to the channel first, so its loopback port is never released while the proxy would
	 * still forward to it. Callers that overlap (a close and the shutdown) join one teardown, and a call after it ends
	 * runs another, which finds both closed. The channel object stays until `stop`, so the audit log keeps dropping its
	 * token. Rejects with the first failure, once both have settled.
	 */
	closeChannels(): Promise<void> {
		this.channelsClosed = true;
		this.deps.backend.revokeBrokers();
		if (!this.closingChannels) {
			const closing = Promise.allSettled([this.channel?.close(), this.tree.stop()]).then((results) => {
				for (const result of results) if (result.status === "rejected") throw result.reason;
			});
			this.closingChannels = closing;
			const clear = () => {
				if (this.closingChannels === closing) this.closingChannels = undefined;
			};
			closing.then(clear, clear);
		}
		return this.closingChannels;
	}

	/**
	 * What the sandbox refused during a command (`denials.ts`): on macos srt's violation log for its id first, then the
	 * refusal lines of its output. A backend without a log (the plugin tests' fake) gives the output's only.
	 */
	denials(commandId: string, output: string): Denial[] {
		const log = this.deps.backend.violationLog?.();
		return log ? denialReporter(this.deps.platform, log).denials(commandId, output) : outputDenials(output);
	}

	/**
	 * After a close or a failed start: refuses later commands, and once every started command has ended (each killed
	 * through its review) and the file worker's kill has finished, stops the process killer, which no kill needs after
	 * them (on macos the reaper, with SIGKILL when it does not exit in time). Callers that overlap join one teardown.
	 * Rejects with the killer's failure.
	 */
	stopProcesses(): Promise<void> {
		this.stoppingProcesses ??= (async () => {
			this.runner.close();
			await Promise.allSettled([
				this.runner.drain(),
				this.files.close(),
				...[...this.oneOffWorkers].map((worker) => worker.close()),
			]);
			await this.killer.stop();
		})();
		return this.stoppingProcesses;
	}

	/** Closes the session when srt is found reset by anything but `stop`, until `stop`. */
	private watchForLoss(): void {
		const timer = setInterval(() => {
			if (this.lostTimer !== timer || this.deps.backend.alive()) return;
			clearInterval(timer);
			this.lostTimer = undefined;
			this.deps.close("the srt SandboxManager was lost");
		}, this.deps.lostCheckMs ?? LOST_CHECK_MS);
		timer.unref();
		this.lostTimer = timer;
	}

	private async bashCanary(): Promise<string[]> {
		const { deps } = this;
		return runCanary({
			run: async (id, command) => {
				let output = "";
				const { exitCode } = await this.runner.exec(id, command, this.paths.sessionTmp, {
					onData: (data) => {
						output += data.toString("utf8");
					},
				});
				return { exitCode, output, srtSet: this.runner.records.get(id)?.srtSet ?? [] };
			},
			host: deps.canaryHost ?? nodeCanaryHost,
			platform: deps.platform,
			home: deps.home,
			stateDir: deps.stateDir,
			sessionTmp: this.paths.sessionTmp,
			piPid: deps.pid,
			nodePath: deps.nodePath,
			credentialFiles: deps.policy.credentialFiles,
			caKeyPath: deps.backend.caDir() ? posix.join(deps.backend.caDir() as string, "ca.key") : undefined,
			dbusPath: /^unix:path=([^,;]+)/.exec(deps.env.DBUS_SESSION_BUS_ADDRESS ?? "")?.[1],
			sshAuthSock: deps.env.SSH_AUTH_SOCK || undefined,
			python: this.pythonExecutable(),
			envAllow: deps.policy.envAllow,
			...(this.channel
				? {
						broker: {
							url: this.channel.url(),
							treeUrl: `https://tree.ikeda.internal:${this.channel.port}`,
							treeSocket: deps.rootTree?.socketPath ?? this.tree.socketPath,
							caKeyPath: caKeyPath(deps.stateDir),
						},
					}
				: {}),
		});
	}

	/** Wraps `true` once without running it, checks srt's flags, and gives the count back (a never-run wrap). */
	private async probeFlags(): Promise<string[]> {
		const profile = await this.profile("narrow");
		const wrapped = await this.deps.backend.wrap("true", profile, undefined, `probe-${randomBytes(4).toString("hex")}`);
		this.ledger.counted("startup-probe").release();
		return wrapProblems(wrapped, this.deps.platform);
	}

	/**
	 * Refuses later commands and waits for the started ones to end, a killed foreground command through its review,
	 * then stops the index, the scan (its walk worker terminated), and srt, removes this session's directory (and on
	 * `quit`, pi's launcher-made TMPDIR, which no later session of this pi uses), then leaves the anchor: back to the
	 * launch directory, with every file pi wrote to the anchor moved there. Returns what moved, for the human. Idempotent.
	 */
	async stop(options: { quit?: boolean } = {}): Promise<Settled | undefined> {
		clearInterval(this.lostTimer);
		this.lostTimer = undefined;
		this.runner.close();
		// A scheduled full walk or a command waiting for its turn would hold the drain. The reviews of commands that ran
		// still run.
		this.scan.cancelPendingWalks();
		await this.runner.drain();
		this.index.stop();
		await this.scan.stop();
		try {
			// Resolves once the worker's kill has finished, whoever started it (`FileWorker.close`).
			await Promise.all([this.files.stop(), ...[...this.oneOffWorkers].map((worker) => worker.stop())]);
			await this.deps.backend.stop();
			// srt's reset removed its placeholders, so the record of them goes too.
			try {
				this.stubs.forget();
			} catch (error) {
				this.deps.audit("stub_record_kept", { error: error instanceof Error ? error.message : String(error) });
			}
		} finally {
			// After every command's and the file worker's kill, the last ones. Also when the worker or srt failed to stop.
			await this.killer.stop();
			// Also when the worker or srt failed to stop: the listener and the socket close either way.
			await this.closeChannels();
			this.channel = undefined;
		}
		const fs = this.deps.residueFs ?? nodeResidueFs;
		if (this.madeSessionDir) {
			this.madeSessionDir = false;
			// A writer subagent's worktree still here was kept because its salvage failed (or never ran): it holds the
			// subagent's work, so the session directory holding it stays, and so does every later session's residue sweep.
			const worktrees = fs.list(posix.join(this.paths.sessionTmp, "worktrees"));
			if (worktrees.length === 0) fs.remove(this.paths.sessionDir);
			else
				this.deps.audit("session_dir_kept", {
					path: this.paths.sessionDir,
					worktrees: worktrees.map((name) => posix.join(this.paths.sessionTmp, "worktrees", name)),
				});
			fs.remove(this.pinnedScriptDir);
		}
		const ownTmp = options.quit ? ownPiTmpDir(this.deps.piTmpRoot, this.deps.piTmpDir) : undefined;
		if (ownTmp) fs.remove(ownTmp);
		if (!this.anchored) return undefined;
		this.anchored = false;
		(this.deps.chdir ?? ((dir: string) => process.chdir(dir)))(this.deps.launchDir);
		const settled = settleAnchor(this.paths.anchor, this.deps.launchDir, this.deps.settleFs ?? nodeSettleFs);
		if (settled.moved.length > 0 || settled.left.length > 0)
			this.deps.audit("anchor_settled", {
				moved: settled.moved.map(({ from, to }) => ({ from, to })),
				left: settled.left,
			});
		return settled;
	}

	/** Removes dead runs' pi temp directories and dead sessions' directories (`residue.ts`), never a live one. */
	private removeResidue(): void {
		const { deps } = this;
		const fs = deps.residueFs ?? nodeResidueFs;
		const linux = deps.platform === "linux";
		const liveTmpDirs = deps.liveTmpDirs ?? (() => (linux ? linuxLiveTmpDirs() : this.darwinLiveness()?.tmpDirs));
		const liveCwds = deps.liveCwds ?? (() => (linux ? linuxLiveCwds() : this.darwinLiveness()?.cwds));
		const stale = [
			// macos's command markers of dead sessions. A live session works in its anchor.
			...(deps.platform === "darwin"
				? staleSessionDirs({
						sessions: this.paths.markers,
						anchors: this.paths.anchors,
						own: this.paths.markerDir,
						list: (dir) => fs.list(dir),
						liveCwds,
						liveTmpDirs,
					})
				: []),
			...stalePiTmpDirs({
				root: deps.piTmpRoot,
				own: deps.piTmpDir,
				live: liveTmpDirs,
				now: (deps.now ?? Date.now)(),
				mtime: (path) => fs.mtime(path),
				list: (dir) => fs.list(dir),
			}),
			// A dead session's directory holding a writer subagent's worktree keeps the subagent's work (`stop`).
			...staleSessionDirs({
				sessions: this.paths.sessions,
				anchors: this.paths.anchors,
				own: this.paths.sessionDir,
				list: (dir) => fs.list(dir),
				liveCwds,
				liveTmpDirs,
			}).filter((dir) => fs.list(posix.join(dir, "tmp", "worktrees")).length === 0),
			// Dead sessions' pinned script copies. A live session works in its anchor.
			...staleSessionDirs({
				sessions: this.paths.scripts,
				anchors: this.paths.anchors,
				own: this.pinnedScriptDir,
				list: (dir) => fs.list(dir),
				liveCwds,
				liveTmpDirs,
			}),
		];
		const removed: string[] = [];
		const kept: string[] = [];
		for (const path of stale) {
			try {
				fs.remove(path);
				removed.push(path);
			} catch {
				kept.push(path);
			}
		}
		if (stale.length > 0) deps.audit("stale_residue", { removed, kept });
	}

	/**
	 * On macos the working directory and TMPDIR of every live process, read afresh with the reaper's source. Undefined
	 * on other platforms or when they cannot be read.
	 */
	private darwinLiveness(): DarwinLiveness | undefined {
		return this.deps.platform === "darwin"
			? darwinLiveness(this.pythonExecutable(), this.deps.pid, process.cwd())
			: undefined;
	}

	/** The host python3's canonical executable, once it resolved and passed `pythonProblems`, or undefined. */
	private pythonExecutable(): string | undefined {
		return this.python && "executable" in this.python && this.pythonProblems().length === 0
			? this.python.executable
			: undefined;
	}

	/**
	 * Why the host python3 may not run for this session: it did not resolve, or its runtime tree overlaps a writable root
	 * (as written or canonical), where a sandboxed command could change what runs on the host. Checked at start, before
	 * the liveness listing, the reaper, or the canary's probe run it.
	 */
	private pythonProblems(): string[] {
		if (this.python === undefined) return [];
		if ("problem" in this.python) return [this.python.problem];
		const roots = unique([...this.roots, ...this.roots.map(canonicalPath)]);
		const problem = pythonRuntimeProblem(this.python, roots, this.caseInsensitive);
		return problem === undefined ? [] : [problem];
	}

	/** Removes the empty anchors of dead sessions. One holding files is kept and audited, never deleted. */
	private removeStaleAnchors(): void {
		const { deps } = this;
		const live = deps.liveCwds ?? (() => (deps.platform === "linux" ? linuxLiveCwds() : this.darwinLiveness()?.cwds));
		const fs = deps.settleFs ?? nodeSettleFs;
		const stale = staleAnchors({ anchors: this.paths.anchors, own: this.paths.anchor, live }, (dir) =>
			fs.list(dir).map((entry) => entry.name),
		);
		const removed: string[] = [];
		const kept: string[] = [];
		for (const dir of stale) {
			try {
				fs.rmdir(dir);
				removed.push(dir);
			} catch {
				kept.push(dir);
			}
		}
		if (stale.length > 0) deps.audit("stale_anchors", { removed, kept });
	}
}

// One session's sandbox, put together from the P2a parts: the srt backend, the secret-file index, the deny lists, the
// profiles, the runner every shell command goes through, and the startup checks (the flag probe and the canary). The
// post-command scan (P3a) lives in `src/scan/scan.ts`: the session hands it its context and the runner calls it around
// each foreground command. The pi wiring lives in `src/pi/sandbox.ts`. A startup problem is returned, never swallowed,
// and closes the session.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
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
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { posix } from "node:path";
import type { Json } from "../audit/log.ts";
import { caKeyPath, loadOrCreateCa } from "../broker/ca.ts";
import { BrokerChannel } from "../broker/channel.ts";
import { type TrustStore, trustCa } from "../broker/trust.ts";
import { type FileCanaryHost, runFileCanary } from "../fs/canary.ts";
import { FileWorker, type FileWorkerDeps } from "../fs/client.ts";
import { ADDON_DIR } from "../fs/macos-openat.ts";
import type { FsPolicy } from "../fs/protocol.ts";
import { computeDenies } from "../paths/denies.ts";
import { GIT_DIR_MARKERS, GIT_WORKTREE_MARKERS, gitDirKind } from "../paths/gitdirs.ts";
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
	unique,
	within,
} from "../paths/lists.ts";
import { stockHookSamples, trustedGitConfigFiles } from "../scan/git-host.ts";
import { PostCommandScan, type PostCommandScanDeps, type ScanContext, type ScanReport } from "../scan/scan.ts";
import { nodeStateFs, type StateFs } from "../state/files.ts";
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
	protectedWidening,
	widenedProfile,
	widenPaths,
	writableRoots,
} from "./profiles.ts";
import { ownPiTmpDir, stalePiTmpDirs, staleSessionDirs } from "./residue.ts";
import { type SandboxBackend, srtSetNames, wrapProblems } from "./srt.ts";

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
	credentialFiles: readonly string[];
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
	/** Whether a process is alive, for the tree service. Default: signal 0. */
	alive?: (pid: number) => boolean;
	/** Shows the reverts of the scan's full walk, which no command result carries (the footer). */
	reverted?: (report: ScanReport) => void;
	/** Changes to the post-command scan's settings (its full-walk period, the host git reads). Tests only. */
	scan?: Partial<
		Pick<
			PostCommandScanDeps,
			"fullWalkEvery" | "walk" | "stockSamples" | "trustedConfigFiles" | "isStub" | "beforeRevert"
		>
	>;
}

const processAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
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

export class SandboxSession {
	readonly paths: SandboxPaths;
	readonly roots: string[];
	readonly index: SecretIndex;
	readonly runner: SandboxRunner;
	readonly ledger: ReturnType<typeof createCleanupLedger>;
	/** The file worker every file tool goes through. */
	readonly files: FileWorker;
	/** The session-tree service, held by this root (`state/tree.ts`). */
	readonly tree: TreeService;
	/** The post-command scan around every foreground command (`scan/scan.ts`). */
	readonly scan: PostCommandScan;
	/** What kills each command's processes when it ends (`cleanup.ts`). */
	readonly killer: CommandKiller;
	/** This process's broker channel (`broker/channel.ts`), once started. */
	channel: BrokerChannel | undefined;
	readonly sessionId: string;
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
	/** The process teardown of a close (`stopProcesses`), which later calls join. */
	private stoppingProcesses: Promise<void> | undefined;

	constructor(deps: SandboxSessionDeps) {
		this.deps = deps;
		this.exists = deps.exists ?? nodeExists;
		this.sessionId = deps.sessionId ?? randomBytes(8).toString("hex");
		this.paths = sandboxPaths(deps.home, this.sessionId);
		this.markers = canonicalPath(this.paths.markers);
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
		const { policy } = deps;
		const isGit = this.exists(posix.join(policy.projectRoot, ".git"));
		const common = isGit ? commonGitDir(policy.projectRoot, readMaybe) : undefined;
		const dotGit = posix.join(policy.projectRoot, ".git");
		this.gitDirs = [...(isGit && isDirectory(dotGit) ? [dotGit] : []), ...(common ? [common] : [])];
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
		const pathDirs = pathDirectories(deps.env);
		const gitPath = deps.env.PATH ?? "/usr/bin:/bin";
		this.scan = new PostCommandScan({
			context: (widen) => this.scanContext(widen),
			stateDir: deps.stateDir,
			sessionId: this.sessionId,
			home: deps.home,
			caseInsensitive: this.caseInsensitive,
			findings: (findings) => this.index.setScanFindings(findings),
			addRevert: () => this.tree.add("reverts", 1),
			close: deps.close,
			audit: deps.audit,
			stockSamples: (untrusted) =>
				stockHookSamples(pathDirs, gitPath, { roots: untrusted, caseInsensitive: this.caseInsensitive }),
			trustedConfigFiles: () => trustedGitConfigFiles(pathDirs, deps.home, deps.env),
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
			profile: (kind, widen, signal) => this.profile(kind, widen, signal),
			// The broker capability goes to bash commands only, never to the file worker, which has no use for it.
			env: (marker) =>
				sandboxEnv(deps.env, {
					envAllow: policy.envAllow,
					paths: this.paths,
					marker,
					...(this.channel ? { broker: { token: this.channel.token, url: this.channel.url() } } : {}),
				}),
			killTree: (record: KillRecord) => this.killer.killCommandTree(record),
			markerReads: (marker) => this.killer.markerReads(marker),
			close: deps.close,
			audit: deps.audit,
			srtSetNames: (wrapped) => srtSetNames(wrapped, deps.platform),
			scan: this.scan,
		};
		this.runner = new SandboxRunner(runnerDeps);
		this.files = new FileWorker({
			backend: deps.backend,
			ledger: this.ledger,
			profile: () => this.profile("narrow"),
			config: async () => ({
				policy: await this.startPolicy(),
				home: deps.home,
				...optional("rg", toolOnPath(["rg"], pathDirs)),
				...optional("fd", toolOnPath(["fd", "fdfind"], pathDirs)),
				...(deps.fileWorker?.test ? { test: true } : {}),
			}),
			env: (marker) => sandboxEnv(deps.env, { envAllow: policy.envAllow, paths: this.paths, marker }),
			agentDir: posix.join(this.paths.sessionTmp, "file-worker-agent"),
			killTree: (record: KillRecord) => this.killer.killCommandTree(record),
			markerReads: (marker) => this.killer.markerReads(marker),
			close: deps.close,
			audit: deps.audit,
			nodePath: deps.nodePath,
			spawn,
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
	 * worker's are.
	 */
	async fsPolicy(): Promise<FsPolicy> {
		const index = await this.index.current();
		const denies = this.denies(index, this.roots);
		const { policy } = this.deps;
		const apps = appData(this.lists, policy.appDataAllow);
		const expand = (path: string) =>
			path === "~" ? this.deps.home : path.startsWith("~/") ? posix.join(this.deps.home, path.slice(2)) : path;
		// Both as written and canonical: the worker checks a path as given before it resolves it, and canonical after.
		const canon = (paths: readonly string[]) => unique([...paths, ...paths.map(canonicalPath)]);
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
			readAllow: canon([...this.roots, ...apps.allow, ...denies.allowRead]),
			writeRoots: canon(this.roots),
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
	 * path that is, holds, or lies in a write-list entry. Each must also be an existing directory named by its canonical
	 * path (no symlink anywhere in it), since the post-command scan walks only directories, and never be or lie in a
	 * protected path (`protectedWidening`): a git directory the index or the file system shows, a protected
	 * working-tree name, or an effective hooks directory. Throws ProfileError otherwise.
	 */
	private widenedRoots(index: WalkResult, widen: readonly string[]): string[] {
		const extra = widenPaths(this.deps.home, widen, this.caseInsensitive);
		const guard = this.denies(index, this.roots).writeList;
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
		return this.widenedRoots(await this.index.current(), widen);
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
			markers: this.markers,
			pythonTree: this.python && "tree" in this.python ? this.python.tree : undefined,
		});
		// ikeda's own directories: other sessions', the anchor, and the macos command markers. A widening may not reach
		// them either.
		return {
			...denies,
			writeList: unique([...denies.writeList, this.paths.sessions, this.paths.anchors, this.paths.markers]),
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
			const channel = new BrokerChannel({
				ca,
				now,
				onRefused: (refusal) => deps.audit("broker_refused", { ...refusal }),
			});
			await channel.start();
			this.channel = channel;
		} catch (error) {
			return [`the broker channel did not start: ${error instanceof Error ? error.message : String(error)}`];
		}
		try {
			await this.tree.start();
		} catch (error) {
			return [`the session-tree service did not start: ${error instanceof Error ? error.message : String(error)}`];
		}
		return [];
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
			writeList: denies.writeList,
			caseInsensitive: this.caseInsensitive,
		};
		if (kind === "background") return backgroundProfile(ctx);
		if (kind === "widened") return widenedProfile(ctx, widen);
		return narrowProfile(ctx);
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
		const runtimeDir = sessionRuntimeDir(this.paths.sessionTmp);
		this.madeSessionDir = true;
		for (const dir of [this.paths.sessionTmp, runtimeDir, this.paths.userCache, this.paths.userState])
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
		});
		this.watchForLoss();
		this.index.start().catch(() => undefined);
		const problems = await this.probeFlags();
		if (problems.length > 0) return problems;
		const canary = deps.skipCanary ? [] : await this.bashCanary();
		if (canary.length > 0 || deps.skipFileWorker) return canary;
		try {
			await this.files.start();
		} catch (error) {
			return [`the file worker did not start: ${error instanceof Error ? error.message : String(error)}`];
		}
		if (deps.skipCanary) return [];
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
			await Promise.allSettled([this.runner.drain(), this.files.close()]);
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
							treeSocket: this.tree.socketPath,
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
			await this.files.stop();
			await this.deps.backend.stop();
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
			fs.remove(this.paths.sessionDir);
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
			...staleSessionDirs({
				sessions: this.paths.sessions,
				anchors: this.paths.anchors,
				own: this.paths.sessionDir,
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

// The host effects ikeda's runtime uses, gathered in one place so tests can replace each one.

import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import {
	accessSync,
	appendFileSync,
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, networkInterfaces, tmpdir, userInfo } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { AuditFs, Json } from "../audit/log.ts";
import type { GhWriteReview } from "../broker/gh.ts";
import type { GitPushReview } from "../broker/git.ts";
import { macosOpenAt } from "../fs/macos-openat.ts";
import type { CallJudgeModel } from "../judge/judge.ts";
import type { NetworkJudge } from "../net/decider.ts";
import { pathDirectories } from "../paths/lists.ts";
import { piTmpRoot, stateDir } from "../paths/state.ts";
import { credentialFileDenies, type Exists, type LoadedPolicy, type ReadText } from "../policy/load.ts";
import { findPython3 } from "../sandbox/macos-reaper.ts";
import { SandboxSession, type SandboxSessionDeps, toolOnPath } from "../sandbox/session.ts";
import { SrtBackend, srtApplySeccompPath, srtPackageRoot } from "../sandbox/srt.ts";
import type { ScanReport } from "../scan/scan.ts";
import type { ReadyFs } from "../startup/ready.ts";
import type { TreeClient } from "../state/tree.ts";
import { canaryDigest } from "../subagent/handshake.ts";
import type { SpawnChild } from "../subagent/tool.ts";
import { localExec } from "./sandbox.ts";
import { processSignals, type SignalHost } from "./signals.ts";
import type { StartupDeps } from "./startup.ts";

/** What the sandbox factory gets from the startup checks. */
export interface SandboxRequest {
	policy: LoadedPolicy;
	close: (reason: string) => void;
	audit: (kind: string, data: Record<string, Json>) => void;
	/** Shows the post-command scan's reverts in the footer: those of a full walk, which no command result carries. */
	noticeReverts?: (report: ScanReport) => void;
	/** The network plane's mode-aware judge (`src/pi/network.ts`). */
	networkJudge: NetworkJudge;
	/** A child's check before the network plane allows what no judge decides now (`SandboxSessionDeps.networkReady`). */
	networkReady?: () => Promise<string | undefined>;
	/** The human and the judge for the git broker's pushes (`src/pi/extension.ts`). */
	gitReview?: GitPushReview;
	/** The human and the judge for the gh broker's writes (`src/pi/extension.ts`). */
	ghReview?: GhWriteReview;
	/** Whether this pi process is a subagent. */
	isChild?: boolean;
	/** A child's link to the root's tree service (`SandboxSessionDeps.rootTree`). */
	rootTree?: SandboxSessionDeps["rootTree"];
	/** A child whose canary digest matches the root's: the sandbox skips the canary (`SandboxSessionDeps.canaryReused`). */
	canaryReused?: boolean;
}

export type SandboxFactory = (request: SandboxRequest) => SandboxSession;

/** The parts of a sandbox session that come from the policy. */
export function sandboxPolicy(policy: LoadedPolicy): SandboxSessionDeps["policy"] {
	const { effective } = policy;
	return {
		projectRoot: policy.projectRoot,
		workspaces: effective.workspaces,
		allowWrite: effective.allowWrite,
		denyWrite: effective.denyWrite,
		denyRead: effective.denyRead,
		appDataAllow: effective.appDataAllow,
		envAllow: effective.envAllow,
		registries: effective.network.registries,
		gitHosts: effective.network.gitHosts,
		deniedDomains: effective.network.deniedDomains,
		networkBudgets: effective.network.budgets,
		credentialFiles: credentialFileDenies(policy.credentials).read,
		ciPaths: effective.ci.paths,
		github: policy.credentials.github,
	};
}

export interface IkedaDeps extends StartupDeps {
	/** Mutable: the launch nonce is deleted from it at load. */
	env: Record<string, string | undefined>;
	platform: string;
	/** The launcher script, for the alias line doctor prints. */
	launcherPath: string;
	/**
	 * ikeda's own extension path as pi records it in a tool's `sourceInfo.path`, for the ownership gate
	 * (`gate/ownership.ts`). `extensions/ikeda.ts` on the host, `<inline:N>` for the in-memory test harness.
	 */
	extensionPath: string;
	/** Every executable named `name` on PATH, resolved. */
	findOnPath: (name: string) => string[];
	/** Whether a path exists and is executable. */
	isExecutable: (path: string) => boolean;
	/** Builds the session's sandbox. Absent in tests that do not exercise it: the session closes "sandbox not built". */
	sandbox?: SandboxFactory;
	/**
	 * The judge's model call. Absent on the host, where `src/pi/judge.ts` calls the policy's `judge.model` through pi's
	 * model registry. Plugin tests pass a scripted judge (`test/fixtures/judge-stub.ts`), so no live model is called.
	 */
	judgeModel?: CallJudgeModel;
	/** The process's SIGTERM, SIGINT, and SIGHUP handling (`signals.ts`). Absent in tests in memory, which must not exit the test process. */
	signals?: SignalHost;
	/**
	 * Every address a host name resolves to on the host, for the foreign-tool egress gate (`gate/egress.ts`). Plugin
	 * tests pass a resolver that never reaches the network.
	 */
	lookupHost: (host: string) => Promise<readonly string[]>;
	/** This host's own interface addresses, which no foreign tool's destination may resolve to. */
	hostIps: () => readonly string[];
	/**
	 * The text of the user's own pi MCP config (`<agentDir>/mcp.json`), undefined when there is none. Read once at each
	 * session start, as pi reads it, for the MCP server endpoints the egress gate checks (`mcp-endpoints.ts`). The
	 * project MCP configs are read through `projectMcpConfig`.
	 */
	userMcpConfig: () => string | undefined;
	/**
	 * The text of the project MCP config `name` in `projectDir`, undefined when there is none, read at each session start
	 * (`readProjectMcpConfig`). Throws when it cannot be read as a small regular file under real directories, which
	 * leaves the session's MCP snapshot unknown, so every MCP call is refused.
	 */
	projectMcpConfig: (projectDir: string, name: string) => string | undefined;
	/**
	 * This process's canary digest for a policy (`subagent/handshake.ts` `canaryDigest`, `hostCanaryDigest`), undefined
	 * when it cannot be established. The root records its own in its tree service once its canary passed, and a child
	 * reuses the root's canary result only when its own equals the one it reads from there. Absent: a child always runs
	 * the canary.
	 */
	canaryDigest?: (policy: LoadedPolicy) => string | undefined;
	/**
	 * The launcher's per-user root of every pi's temp directory (`paths/state.ts` `piTmpRoot`), under which a child
	 * requires its root's tree socket (`startup/child.ts` `treeSocketProblem`).
	 */
	piTmpRoot: string;
	/** A child's client of the root's tree service. Default: `state/tree.ts` `createTreeClient`. */
	treeClient?: (socketPath: string, token: string, pid: number) => TreeClient;
	/** A child's heartbeat timing (`subagent/heartbeat.ts`). Default: 2 s, and 5 s unreachable. Tests only. */
	childHeartbeat?: { intervalMs: number; lostAfterMs: number };
	/**
	 * What the `subagent` tool starts a child with, before the child's own arguments. Default: the launcher
	 * (`launcherPath`) with no arguments. Tests start pi itself.
	 */
	subagentLauncher?: { command: string; args: readonly string[] };
	/** Spawns a child process (`subagent/tool.ts` `SpawnChild`). Default: `sandbox/subagent-proc.ts`. Tests only. */
	subagentSpawn?: SpawnChild;
	/** Shorter handshake timeout and cap checks of the `subagent` tool. Tests only. */
	subagentTimings?: { handshakeTimeoutMs?: number; budgetCheckMs?: number };
}

/** The most entries `sha256Tree` hashes. */
export const MAX_TREE_HASH_ENTRIES = 50_000;

const sha256Bytes = (bytes: string | Buffer): string => createHash("sha256").update(bytes).digest("hex");

/**
 * The sha256 of a directory tree: every regular file's path and content hash, in sorted order. A symlink is resolved
 * (`realpathSync`) and hashed as what it resolves to, the bytes of its file or the tree of its directory under the
 * symlink's own path, never as its target's name, so changing the file a symlink points at changes the digest. Throws
 * on a symlink that does not resolve, a directory symlink that loops back to a directory being walked, an entry that is
 * neither a file nor a directory, an unreadable entry, and past `MAX_TREE_HASH_ENTRIES` entries.
 */
export function sha256Tree(root: string): string {
	const tree = createHash("sha256");
	let entries = 0;
	const walk = (dir: string, prefix: string, walking: ReadonlySet<string>): void => {
		const real = realpathSync(dir);
		if (walking.has(real)) throw new Error(`${dir} loops back to ${real}, which is being hashed`);
		const inside = new Set([...walking, real]);
		const names = readdirSync(real).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
		for (const name of names) {
			if (++entries > MAX_TREE_HASH_ENTRIES)
				throw new Error(`${root} holds more than ${MAX_TREE_HASH_ENTRIES} entries`);
			const path = join(real, name);
			const rel = `${prefix}${name}`;
			const resolved = lstatSync(path).isSymbolicLink() ? realpathSync(path) : path;
			const stat = statSync(resolved);
			if (stat.isDirectory()) walk(resolved, `${rel}/`, inside);
			else if (stat.isFile()) tree.update(`F ${rel}\0${sha256Bytes(readFileSync(resolved))}\n`);
			else throw new Error(`${path} is neither a file nor a directory`);
		}
	};
	walk(root, "", new Set());
	return tree.digest("hex");
}

/** An external helper binary the sandbox runs, for the canary digest (`helpersHash`). */
export interface CanaryHelper {
	name: string;
	/** Where it is found, or undefined when it is not. */
	find: () => string | undefined;
	/** Whether the sandbox cannot run without it, so a missing one leaves the digest unknown. */
	required: boolean;
}

/**
 * The external helper binaries the sandbox runs on `platform`, found as the session finds them: srt's `bwrap` and
 * `socat` on pi's `PATH` and its `apply-seccomp` in its own package (`sandbox/srt.ts` `srtApplySeccompPath`, through
 * `applySeccomp`) on linux, the macos reaper's `python3` (`sandbox/macos-reaper.ts` `findPython3`), and the file
 * worker's `rg` and `fd` (or `fdfind`) on pi's `PATH`, which it runs without when they are absent.
 */
export function canaryHelpers(
	platform: string,
	env: Readonly<Record<string, string | undefined>>,
	applySeccomp: () => string | undefined = () => srtApplySeccompPath(srtPackageRoot(), process.arch, existsSync),
): CanaryHelper[] {
	const dirs = pathDirectories(env);
	const onPath = (names: readonly string[]) => () => toolOnPath(names, dirs);
	const fileWorker = [
		{ name: "rg", find: onPath(["rg"]), required: false },
		{ name: "fd", find: onPath(["fd", "fdfind"]), required: false },
	];
	return platform === "darwin"
		? [{ name: "python3", find: () => findPython3(), required: true }, ...fileWorker]
		: [
				{ name: "bwrap", find: onPath(["bwrap"]), required: true },
				{ name: "socat", find: onPath(["socat"]), required: true },
				{ name: "apply-seccomp", find: applySeccomp, required: true },
				...fileWorker,
			];
}

/**
 * The sha256 of the helpers: each one's resolved path and the bytes of the file it resolves to, or that an optional one
 * is absent. Throws when a required helper is missing or a found one cannot be resolved or read.
 */
export function helpersHash(helpers: readonly CanaryHelper[]): string {
	const lines = helpers.map(({ name, find, required }) => {
		const found = find();
		if (found === undefined) {
			if (required) throw new Error(`the sandbox helper ${name} was not found`);
			return `${name} absent`;
		}
		const real = realpathSync(found);
		return `${name} ${real}\0${sha256Bytes(readFileSync(real))}`;
	});
	return sha256Bytes(lines.join("\n"));
}

/**
 * The canary digest of this process, or undefined when any part of it cannot be read or identified, which makes a child
 * run its own canary: the pi binary's directory (pi's resolved entry script, `process.argv[1]`), srt's package, ikeda's
 * own `extensions/`, `src/`, `launcher/`, and `pins.json`, the external helper binaries (`canaryHelpers` for this
 * platform and pi's environment unless `helpers` is given), and the loaded policy without its project root and paths,
 * which a writer child's worktree changes.
 */
export function hostCanaryDigest(
	policy: LoadedPolicy,
	helpers: readonly CanaryHelper[] = canaryHelpers(process.platform, process.env),
): string | undefined {
	try {
		const entry = process.argv[1];
		if (entry === undefined) return undefined;
		const extension = ["extensions", "src", "launcher"].map((dir) => `${dir} ${sha256Tree(repoFile(dir))}`);
		extension.push(`pins.json ${sha256Bytes(readFileSync(repoFile("pins.json")))}`);
		const { user, credentials, project, effective } = policy;
		return canaryDigest({
			piHash: sha256Tree(dirname(realpathSync(entry))),
			srtHash: sha256Tree(srtPackageRoot()),
			extensionHash: sha256Bytes(extension.join("\n")),
			helpersHash: helpersHash(helpers),
			policyHash: sha256Bytes(JSON.stringify({ user, credentials, project, effective })),
		});
	} catch {
		return undefined;
	}
}

/** The most bytes of a project MCP config ikeda reads. A larger file is refused. */
export const MAX_PROJECT_MCP_CONFIG_BYTES = 256 * 1024;

/**
 * The text of the project MCP config `name` (a relative path such as `.pi/mcp.json`) in `projectDir`, undefined when
 * nothing is there. The project's author controls every component under `projectDir`, so each directory between
 * `projectDir` and the file (`.pi`) is opened without following a symlink, relative to the descriptor of the one
 * before, and must be a real directory, still the same one once the file is open. The file is opened relative to the
 * descriptor of its directory (`readProjectFileIn`), so a directory replaced after its open cannot redirect the read.
 * Throws, naming the path, when a directory is a symlink (dangling or not) or not a directory, or the file is a
 * symlink, not a regular file, larger than `MAX_PROJECT_MCP_CONFIG_BYTES`, or unreadable.
 */
export function readProjectMcpConfig(projectDir: string, name: string): string | undefined {
	const components = name.split("/");
	const dirFds: { path: string; fd: number }[] = [];
	try {
		let dir = projectDir;
		for (const component of components.slice(0, -1)) {
			const parentFd = dirFds.at(-1)?.fd;
			dir = join(dir, component);
			const dirFd = openProjectDir(parentFd, dir, component);
			if (dirFd === undefined) return undefined;
			dirFds.push({ path: dir, fd: dirFd });
		}
		const text = readProjectFileIn(dirFds.at(-1)?.fd, join(projectDir, name), components.at(-1) ?? name);
		for (const { path, fd } of dirFds) {
			const opened = fstatSync(fd);
			const now = lstatSync(path, { throwIfNoEntry: false });
			if (!now?.isDirectory() || now.dev !== opened.dev || now.ino !== opened.ino)
				throw new Error(`${path} changed while it was read`);
		}
		return text;
	} finally {
		for (const { fd } of dirFds) closeSync(fd);
	}
}

/**
 * Opens `leaf` relative to the directory open at `dirFd`, or `path` when there is no `dirFd`, read-only, without
 * following a final symlink, and without blocking. Relative opens go through /proc/self/fd/<fd>/<leaf> on linux and
 * openat(2) with O_NOFOLLOW_ANY on macos (`fs/macos-openat.ts`), which has no /proc/self/fd.
 */
function openProjectEntry(dirFd: number | undefined, path: string, leaf: string, flags: number): number {
	const base = constants.O_RDONLY | constants.O_NONBLOCK | flags;
	if (dirFd === undefined) return openSync(path, base | constants.O_NOFOLLOW);
	if (process.platform !== "darwin") return openSync(`/proc/self/fd/${dirFd}/${leaf}`, base | constants.O_NOFOLLOW);
	const addon = macosOpenAt();
	return addon.openAt(dirFd, leaf, base | addon.O_NOFOLLOW_ANY);
}

/**
 * A descriptor for the real directory `leaf` in the directory open at `parentFd` (or at `path` when there is no
 * `parentFd`), undefined when nothing is there. Throws for anything else.
 */
function openProjectDir(parentFd: number | undefined, path: string, leaf: string): number | undefined {
	let fd: number;
	try {
		fd = openProjectEntry(parentFd, path, leaf, constants.O_DIRECTORY);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return undefined;
		// macos refuses a symlink opened with O_DIRECTORY | O_NOFOLLOW with ENOTDIR, linux with ELOOP.
		if (code === "ELOOP" || code === "EMLINK" || lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
			throw new Error(`${path} is a symlink`);
		if (code === "ENOTDIR") throw new Error(`${path} is not a directory`);
		throw new Error(`${path} could not be opened (${code ?? String(error)})`);
	}
	if (!fstatSync(fd).isDirectory()) {
		closeSync(fd);
		throw new Error(`${path} is not a directory`);
	}
	return fd;
}

/**
 * The text of the small regular file `leaf` in the directory open at `dirFd` (or at `path` when there is no `dirFd`),
 * undefined when absent. `path` names the file in errors. Throws when it is a symlink, not a regular file, larger than
 * `MAX_PROJECT_MCP_CONFIG_BYTES`, or unreadable.
 */
export function readProjectFileIn(dirFd: number | undefined, path: string, leaf: string): string | undefined {
	let fd: number;
	try {
		fd = openProjectEntry(dirFd, path, leaf, 0);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return undefined;
		if (code === "ELOOP" || code === "EMLINK") throw new Error(`${path} is a symlink`);
		throw new Error(`${path} could not be opened (${code ?? String(error)})`);
	}
	try {
		if (!fstatSync(fd).isFile()) throw new Error(`${path} is not a regular file`);
		const buffer = Buffer.alloc(MAX_PROJECT_MCP_CONFIG_BYTES + 1);
		let length = 0;
		while (length < buffer.length) {
			const read = readSync(fd, buffer, length, buffer.length - length, null);
			if (read === 0) break;
			length += read;
		}
		if (length > MAX_PROJECT_MCP_CONFIG_BYTES)
			throw new Error(`${path} is larger than ${MAX_PROJECT_MCP_CONFIG_BYTES} bytes`);
		return buffer.toString("utf8", 0, length);
	} finally {
		closeSync(fd);
	}
}

/** Every address `host` resolves to on the host (`dns.lookup` with `all: true`). */
export const lookupAll = async (host: string): Promise<readonly string[]> =>
	(await lookup(host, { all: true, verbatim: true })).map((entry) => entry.address);

/** The text of the user's pi MCP config in `agentDir`, undefined when it has no `mcp.json`. */
export const userMcpConfigText = (agentDir: string): string | undefined => readText(join(agentDir, "mcp.json"));

/** This host's own unicast interface addresses. */
export const unicastHostIps = (): readonly string[] =>
	Object.values(networkInterfaces()).flatMap((entries) => (entries ?? []).map((entry) => entry.address));

const repoFile = (path: string): string => fileURLToPath(new URL(`../../${path}`, import.meta.url));

/** Whether a path exists, a dangling symlink included. */
export const exists: Exists = (path) => {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
};

/** A file's text, or undefined when nothing is there. A dangling symlink is not absent: it throws. */
export const readText: ReadText = (path) => {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		if (exists(path)) throw new Error(`${path} is a symlink to a missing file`);
		return undefined;
	}
};

export const nodeReadyFs: ReadyFs = {
	mkdir: (path, mode) => mkdirSync(path, { recursive: true, mode }),
	writeFile: (path, data, mode) => writeFileSync(path, data, { mode }),
	rename: (from, to) => renameSync(from, to),
};

export const nodeAuditFs: AuditFs = {
	mkdir: (path, mode) => mkdirSync(path, { recursive: true, mode }),
	append: (path, text) => appendFileSync(path, text, { mode: 0o600 }),
	size: (path) => {
		try {
			return statSync(path).size;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
	},
	rename: (from, to) => renameSync(from, to),
	list: (dir) => readdirSync(dir),
	mtimeMs: (path) => statSync(path).mtimeMs,
	remove: (path) => rmSync(path, { force: true }),
};

export const isExecutable = (path: string): boolean => {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
};

export function findOnPath(name: string, pathVariable = process.env.PATH ?? ""): string[] {
	const found = new Set<string>();
	for (const dir of pathVariable.split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, name);
		if (isExecutable(candidate)) found.add(realpathSync(candidate));
	}
	return [...found];
}

/** The real host. `env` is process.env itself, so taking the nonce deletes it from the process. */
export function hostDeps(piVersion: string): IkedaDeps {
	const home = homedir();
	return {
		piVersion,
		pinsJson: () => readFileSync(repoFile("pins.json"), "utf8"),
		env: process.env,
		home,
		cwd: process.cwd(),
		pid: process.pid,
		platform: process.platform,
		stateDir: stateDir(home, process.platform),
		readText,
		exists,
		readyFs: nodeReadyFs,
		auditFs: nodeAuditFs,
		now: Date.now,
		launcherPath: repoFile("launcher/ikeda-pi.sh"),
		extensionPath: repoFile("extensions/ikeda.ts"),
		findOnPath: (name) => findOnPath(name),
		isExecutable,
		signals: processSignals,
		lookupHost: lookupAll,
		hostIps: unicastHostIps,
		userMcpConfig: () => userMcpConfigText(getAgentDir()),
		projectMcpConfig: readProjectMcpConfig,
		canaryDigest: (policy) => hostCanaryDigest(policy),
		piTmpRoot: piTmpRoot(process.platform, userInfo().uid),
		sandbox: ({
			policy,
			close,
			audit,
			noticeReverts,
			networkJudge,
			networkReady,
			gitReview,
			ghReview,
			isChild,
			rootTree,
			canaryReused,
		}) =>
			new SandboxSession({
				backend: new SrtBackend({ platform: process.platform }),
				localExec: localExec(),
				policy: sandboxPolicy(policy),
				home,
				platform: process.platform,
				uid: userInfo().uid,
				stateDir: stateDir(home, process.platform),
				piAgentDir: getAgentDir(),
				piTmpDir: tmpdir(),
				piTmpRoot: piTmpRoot(process.platform, userInfo().uid),
				pid: process.pid,
				nodePath: process.execPath,
				env: process.env,
				srtEnv: process.env,
				// Read when the session is built, before it moves into its anchor.
				launchDir: process.cwd(),
				close,
				audit,
				networkJudge,
				...(networkReady ? { networkReady } : {}),
				lookupHost: lookupAll,
				hostIps: unicastHostIps,
				...(gitReview ? { gitReview } : {}),
				...(ghReview ? { ghReview } : {}),
				...(isChild !== undefined ? { isChild } : {}),
				...(rootTree ? { rootTree } : {}),
				...(canaryReused !== undefined ? { canaryReused } : {}),
				...(noticeReverts ? { reverted: noticeReverts } : {}),
			}),
	};
}

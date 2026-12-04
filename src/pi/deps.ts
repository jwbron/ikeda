// The host effects ikeda's runtime uses, gathered in one place so tests can replace each one.

import { lookup } from "node:dns/promises";
import {
	accessSync,
	appendFileSync,
	closeSync,
	constants,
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
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { AuditFs, Json } from "../audit/log.ts";
import type { GhWriteReview } from "../broker/gh.ts";
import type { GitPushReview } from "../broker/git.ts";
import { macosOpenAt } from "../fs/macos-openat.ts";
import type { CallJudgeModel } from "../judge/judge.ts";
import type { NetworkJudge } from "../net/decider.ts";
import { piTmpRoot, stateDir } from "../paths/state.ts";
import { credentialFileDenies, type Exists, type LoadedPolicy, type ReadText } from "../policy/load.ts";
import { SandboxSession, type SandboxSessionDeps } from "../sandbox/session.ts";
import { SrtBackend } from "../sandbox/srt.ts";
import type { ScanReport } from "../scan/scan.ts";
import type { ReadyFs } from "../startup/ready.ts";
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
	/** The human and the judge for the git broker's pushes (`src/pi/extension.ts`). */
	gitReview?: GitPushReview;
	/** The human and the judge for the gh broker's writes (`src/pi/extension.ts`). */
	ghReview?: GhWriteReview;
	/** Whether this pi process is a subagent. */
	isChild?: boolean;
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
		sandbox: ({ policy, close, audit, noticeReverts, networkJudge, gitReview, ghReview, isChild }) =>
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
				lookupHost: lookupAll,
				hostIps: unicastHostIps,
				...(gitReview ? { gitReview } : {}),
				...(ghReview ? { ghReview } : {}),
				...(isChild !== undefined ? { isChild } : {}),
				...(noticeReverts ? { reverted: noticeReverts } : {}),
			}),
	};
}

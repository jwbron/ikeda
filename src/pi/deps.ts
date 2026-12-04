// The host effects ikeda's runtime uses, gathered in one place so tests can replace each one.
import {
	accessSync,
	appendFileSync,
	constants,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { AuditFs, Json } from "../audit/log.ts";
import type { CallJudgeModel } from "../judge/judge.ts";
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
		credentialFiles: credentialFileDenies(policy.credentials).read,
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
}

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
		sandbox: ({ policy, close, audit, noticeReverts }) =>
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
				...(noticeReverts ? { reverted: noticeReverts } : {}),
			}),
	};
}

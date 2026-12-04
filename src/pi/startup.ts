// The startup checks (docs/design.md "Fail closed"): the pi version, the policy files, and pi's environment, then the
// sandbox (srt, its helpers, the flag probe, and the canary, `src/sandbox/session.ts`). The sandbox starts only when
// every earlier check passed. Without a sandbox starter (tests that do not exercise it) the session closes with
// "sandbox not built". The first reason to close is the one the footer shows, and every reason is logged. The ready
// file is written after the sandbox phase, so the launcher's 10 s watchdog covers it. What may take longer than that
// (the GitHub credential command and the launch repository's visibility, `SandboxSession.resolveInBackground`) runs
// after the sandbox phase returns, and what rests on it waits for it. A child (P8) first links to its root
// (`ChildLink`), once the earlier checks passed and before the sandbox, and runs under its policy narrowed by the
// root's project policy: a link that fails closes the session before any sandbox is built.
import { type AuditFs, type AuditLog, createAuditLog } from "../audit/log.ts";
import { type Exists, type LoadedPolicy, loadPolicy, type ReadText } from "../policy/load.ts";
import { environmentProblems } from "../startup/env.ts";
import { type ReadyFs, writeReady } from "../startup/ready.ts";
import { pinnedPiVersion, versionProblem } from "../startup/version.ts";
import { initialSession, reduceSession, type SessionState } from "../state/session.ts";

export const SANDBOX_NOT_BUILT = "sandbox not built";

export interface StartupDeps {
	piVersion: string;
	pinsJson: () => string;
	env: Readonly<Record<string, string | undefined>>;
	home: string;
	cwd: string;
	pid: number;
	stateDir: string;
	readText: ReadText;
	exists: Exists;
	readyFs: ReadyFs;
	auditFs: AuditFs;
	now: () => number;
	/**
	 * Values the audit log drops wherever they appear: the broker channel's token once it exists, and the credentials
	 * the brokers resolved (the GitHub token).
	 */
	auditSecrets?: () => readonly string[];
}

export interface StartupResult {
	state: SessionState;
	/** Every reason found, in order. The state carries the first. */
	reasons: string[];
	pinned: string | undefined;
	policy: LoadedPolicy | undefined;
	audit: AuditLog | undefined;
	readyFile: string | undefined;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What the earlier checks found, handed to the sandbox phase. */
export interface Checks {
	policy: LoadedPolicy;
	audit: AuditLog | undefined;
}

/** Starts the sandbox and returns every reason it found to close. A throw counts as one. */
export type SandboxStarter = (checks: Checks) => Promise<string[]>;

/**
 * A child's link to its root: connects to the root's tree service and returns the loaded policy narrowed by the root's
 * project policy (`policy/load.ts` `narrowByRootProject`). A throw closes the session with its message.
 */
export type ChildLink = (policy: LoadedPolicy) => Promise<LoadedPolicy>;

export async function runStartup(
	deps: StartupDeps,
	nonce: string | undefined,
	startSandbox?: SandboxStarter,
	childLink?: ChildLink,
): Promise<StartupResult> {
	const reasons: string[] = [];
	const close = (reason: string) => reasons.push(reason);

	let audit: AuditLog | undefined;
	try {
		audit = createAuditLog({
			stateDir: deps.stateDir,
			fs: deps.auditFs,
			now: deps.now,
			pid: deps.pid,
			secrets: () => [...(deps.auditSecrets?.() ?? [])],
		});
	} catch (error) {
		close(`audit log unavailable: ${message(error)}`);
	}

	let pinned: string | undefined;
	try {
		pinned = pinnedPiVersion(deps.pinsJson());
		const problem = versionProblem(deps.piVersion, pinned);
		if (problem) close(problem);
	} catch (error) {
		close(`pin unreadable: ${message(error)}`);
	}

	let policy: LoadedPolicy | undefined;
	try {
		policy = loadPolicy(deps.readText, deps.exists, deps.home, deps.cwd);
	} catch (error) {
		close(`policy: ${message(error)}`);
	}

	for (const problem of environmentProblems(deps.env, policy?.user.piEnv ?? [])) close(`environment: ${problem}`);

	if (reasons.length === 0 && policy && childLink) {
		try {
			policy = await childLink(policy);
		} catch (error) {
			close(message(error));
		}
	}

	if (reasons.length === 0 && policy) {
		if (!startSandbox) close(SANDBOX_NOT_BUILT);
		else {
			try {
				for (const reason of await startSandbox({ policy, audit })) close(reason);
			} catch (error) {
				close(`sandbox: ${message(error)}`);
			}
		}
	}

	const state = reasons.reduce<SessionState>(
		(current, reason) => reduceSession(current, { type: "close", reason }),
		initialSession,
	);

	// The ready file says ikeda loaded and holds the session, active or closed. A closed session blocks every tool
	// call, so it is safe to keep running and show the human why.
	let readyFile: string | undefined;
	if (nonce !== undefined) {
		try {
			readyFile = writeReady(deps.readyFs, deps.stateDir, deps.pid, nonce);
		} catch (error) {
			reasons.push(`ready file not written: ${message(error)}`);
		}
	}

	audit?.write("startup", { status: state.status, reasons, launched: nonce !== undefined, pid: deps.pid });
	return { state, reasons, pinned, policy, audit, readyFile };
}

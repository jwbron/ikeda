// The startup checks (docs/design.md "Fail closed"), in P1: the pi version, the policy files, and pi's environment.
// The sandbox does not exist yet, so the session always ends closed with "sandbox not built". The first reason to
// close is the one the footer shows, and every reason is logged.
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

export function runStartup(deps: StartupDeps, nonce: string | undefined): StartupResult {
	const reasons: string[] = [];
	const close = (reason: string) => reasons.push(reason);

	let audit: AuditLog | undefined;
	try {
		// TODO(P2c): pass the brokers' resolved credential values once brokers resolve them, so the log drops them.
		audit = createAuditLog({
			stateDir: deps.stateDir,
			fs: deps.auditFs,
			now: deps.now,
			pid: deps.pid,
			secrets: () => [],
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

	close(SANDBOX_NOT_BUILT);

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

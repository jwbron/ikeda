// The /ikeda command: doctor, log, mode, policy, restore. Each works whatever the session state, and doctor reports
// what P1 can check, from P6 the GitHub credential's type and permissions (`githubCredentialReport`), never the
// credential itself, and from P7a that configured `apis[]` brokers are not served in v0 (`deferredApisReport`). `restore` lists the post-command scan's quarantine, or puts one entry back (P3a, `scan/scan.ts`):
// only the human runs it, since the scan cannot tell the agent's write from the human's own.
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { classifyGithubToken } from "../broker/credentials.ts";
import { pinnedPiPath } from "../paths/state.ts";
import { policyPaths } from "../policy/load.ts";
import { isMode, MODES } from "../state/modes.ts";
import { footer } from "../state/session.ts";
import type { Runtime } from "./extension.ts";

export const SUBCOMMANDS = ["doctor", "log", "mode", "policy", "restore"] as const;
const LOG_LINES = 20;

type Handler = (args: string, runtime: Runtime) => Promise<string>;

/** The warning about CI a pushed branch can start, which `/ikeda doctor` gives whenever a GitHub credential is set. */
export const PUSH_CI_WARNING =
	"warning: a branch pushed through the git broker can start the repository's existing CI (push and pull_request workflows), which runs the pushed code with the repository's secrets unless GitHub environment rules prevent it";

/**
 * `/ikeda doctor`'s lines about the GitHub credential: its type by prefix, the scopes GitHub reported for it (classic
 * and OAuth tokens only, `undefined` when none were reported, `"unavailable"` when they could not be read), a warning
 * for any but a fine-grained token or for the workflow scope, and the push-triggered CI warning.
 */
export function githubCredentialReport(token: string, scopes: readonly string[] | undefined | "unavailable"): string[] {
	const { kind, warnings } = classifyGithubToken(token);
	const lines = [`github credential: a ${kind} token`];
	if (scopes === "unavailable") lines.push("github credential permissions: unverified, GitHub could not be asked");
	else if (scopes === undefined)
		lines.push(
			"github credential permissions: GitHub does not report a fine-grained token's permissions, so check that it lacks the workflows permission",
		);
	else {
		lines.push(`github credential scopes: ${scopes.length > 0 ? scopes.join(", ") : "none"}`);
		if (scopes.includes("workflow"))
			lines.push("warning: the GitHub credential carries the workflow scope, so it can change CI configuration");
	}
	return [...lines, ...warnings.map((warning) => `warning: ${warning}`), PUSH_CI_WARNING];
}

/**
 * `/ikeda doctor`'s note about `credentials.apis`: generic API brokers are deferred to after v0 (ledger L-133), so none
 * of the configured ones is served, while each `{ file }` credential source stays read-denied and write-denied with no
 * lane (`policy/load.ts` `credentialFileDenies`). Nothing when none is configured.
 */
export function deferredApisReport(apis: readonly { name: string }[]): string[] {
	if (apis.length === 0) return [];
	return [
		`api brokers: ${apis.length} configured in credentials.jsonc (${apis.map((api) => api.name).join(", ")}), none served: generic apis[] brokers are deferred to after v0, and their { file } credential sources stay read-denied and write-denied in the sandbox`,
	];
}

/** The GitHub credential's lines of `/ikeda doctor`. */
async function githubLines(runtime: Runtime, configured: boolean): Promise<string[]> {
	if (!configured) return ["github credential: none configured (github in credentials.jsonc)"];
	const sandbox = runtime.sandbox();
	// The credential resolves after the session started, so the report waits for it.
	await sandbox?.githubSettled();
	const token = sandbox?.githubCredential();
	if (token === undefined)
		return [
			`github credential: configured, not resolved in this session${sandbox?.githubCredentialProblem() ? `: ${sandbox.githubCredentialProblem()}` : ""}`,
		];
	let scopes: string[] | undefined | "unavailable";
	if (classifyGithubToken(token).kind !== "fine-grained") {
		try {
			scopes = (await sandbox?.github()?.tokenScopes(token)) ?? "unavailable";
		} catch {
			scopes = "unavailable";
		}
	}
	return githubCredentialReport(token, scopes);
}

async function doctor(_args: string, runtime: Runtime): Promise<string> {
	const { deps } = runtime;
	const startup = await runtime.ready;
	const pinned = startup.pinned ?? "unknown";
	const pinnedPath = pinnedPiPath(deps.stateDir, pinned);
	const others = deps.findOnPath("pi").filter((path) => path !== pinnedPath);
	return [
		`session: ${footer(runtime.state())}`,
		...startup.reasons.slice(1).map((reason) => `also: ${reason}`),
		`pi: running ${deps.piVersion}, pinned ${pinned}`,
		`pinned pi: ${pinnedPath} (${deps.isExecutable(pinnedPath) ? "present" : "missing"})`,
		`launched through the launcher: ${startup.readyFile ? "yes" : "no"}`,
		`alias line: alias pi='${deps.launcherPath}'`,
		others.length > 0
			? `other pi executables on PATH, which start pi without the launcher: ${others.join(", ")}`
			: "other pi executables on PATH: none",
		"unverified: shell functions, editor integrations, and scripts that start pi directly are not detected yet",
		...(await githubLines(runtime, startup.policy?.credentials.github !== undefined)),
		...deferredApisReport(startup.policy?.credentials.apis ?? []),
	].join("\n");
}

async function log(_args: string, runtime: Runtime): Promise<string> {
	const { audit } = await runtime.ready;
	if (!audit) return "the audit log is unavailable";
	const text = runtime.deps.readText(audit.path) ?? "";
	const lines = text.split("\n").filter(Boolean).slice(-LOG_LINES);
	return [`audit log: ${audit.path}`, ...lines].join("\n");
}

async function mode(args: string, runtime: Runtime): Promise<string> {
	const { audit } = await runtime.ready;
	const wanted = args.trim();
	if (!wanted) return `mode: ${runtime.mode()}`;
	if (!isMode(wanted)) return `unknown mode ${wanted}, expected one of ${MODES.join(", ")}`;
	const from = runtime.mode();
	try {
		// Recorded in the session tree, where children (P8) read it, and shown in the footer.
		runtime.setMode(wanted);
	} catch (error) {
		return `mode: still ${from}, the session tree did not take ${wanted}: ${error instanceof Error ? error.message : String(error)}`;
	}
	audit?.write("mode", { from, to: wanted, by: "human" });
	return `mode: ${wanted}`;
}

async function policy(_args: string, runtime: Runtime): Promise<string> {
	const startup = await runtime.ready;
	const paths = startup.policy?.paths ?? policyPaths(runtime.deps.home, runtime.deps.cwd);
	const files = `user ${paths.user}, credentials ${paths.credentials}, project ${paths.project}`;
	if (!startup.policy) {
		const problem = startup.reasons.find((reason) => reason.startsWith("policy: "));
		return `policy files: ${files}\n${problem ?? "policy not loaded"}`;
	}
	return `policy files: ${files}\neffective policy:\n${JSON.stringify(startup.policy.effective, null, 2)}`;
}

async function restore(args: string, runtime: Runtime): Promise<string> {
	await runtime.ready;
	const quarantine = runtime.quarantine();
	if (!quarantine) return "restore: this session has no sandbox, so nothing was quarantined";
	const id = args.trim();
	if (!id) {
		const entries = quarantine.list();
		if (entries.length === 0) return "restore: the quarantine of this session is empty";
		return [
			"quarantined by the post-command scan (restore one with /ikeda restore <id>):",
			...entries.map(
				(entry) =>
					`${entry.id}  ${entry.time}  ${entry.original}  ${entry.reason}${entry.restored ? "  (restored)" : ""}`,
			),
		].join("\n");
	}
	try {
		const left = await quarantine.restore(id);
		const entry = quarantine.list().find((candidate) => candidate.id === id);
		runtime.audit("quarantine_restore", { id, path: entry?.original ?? null, by: "human" });
		return [
			`restored ${entry?.original ?? id} from the quarantine`,
			...left.map((path) => `left in the quarantine (a symlink, which ikeda does not restore): ${path}`),
		].join("\n");
	} catch (error) {
		return `restore ${id} failed: ${error instanceof Error ? error.message : String(error)}`;
	}
}

const HANDLERS: Record<(typeof SUBCOMMANDS)[number], Handler> = { doctor, log, mode, policy, restore };

export async function runIkedaCommand(line: string, runtime: Runtime): Promise<string> {
	const [sub = "", ...rest] = line.trim().split(/\s+/);
	const handler = (HANDLERS as Record<string, Handler | undefined>)[sub];
	if (!handler) return `usage: /ikeda ${SUBCOMMANDS.join("|")}`;
	return handler(rest.join(" "), runtime);
}

export function registerCommands(pi: ExtensionAPI, runtime: Runtime): void {
	pi.registerCommand("ikeda", {
		description: "ikeda: doctor, log, mode, policy, restore",
		getArgumentCompletions: (prefix) =>
			SUBCOMMANDS.filter((sub) => sub.startsWith(prefix.trim())).map((sub) => ({ value: sub, label: sub })),
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			ctx.ui.notify(await runIkedaCommand(args, runtime), "info");
		},
	});
}

// The /ikeda command: doctor, log, mode, policy, restore. Each works whatever the session state, and doctor reports
// what P1 can check. `restore` lists the post-command scan's quarantine, or puts one entry back (P3a, `scan/scan.ts`):
// only the human runs it, since the scan cannot tell the agent's write from the human's own.
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { pinnedPiPath } from "../paths/state.ts";
import { policyPaths } from "../policy/load.ts";
import { isMode, MODES } from "../state/modes.ts";
import { footer } from "../state/session.ts";
import type { Runtime } from "./extension.ts";

export const SUBCOMMANDS = ["doctor", "log", "mode", "policy", "restore"] as const;
const LOG_LINES = 20;

type Handler = (args: string, runtime: Runtime) => Promise<string>;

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

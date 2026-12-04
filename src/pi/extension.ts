// ikeda's pi wiring (docs/design.md "pi integration and the launcher", "Fail closed"). At load it takes the launch
// nonce, registers the sandboxed tools, and starts the startup checks, the sandbox and its canary among them.
// before_agent_start and every tool_call wait for them. The session is active only when every check passed. The footer
// shows the session state. While the session is closed every tool call is blocked. A close during the session aborts
// every running sandboxed command. The logic lives in pure modules and `src/sandbox`, this file only connects them to
// pi's events.

import { realpathSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Json } from "../audit/log.ts";
import { builtinProblems, decideToolCall, type IsOwn } from "../gate/ownership.ts";
import type { SandboxSession } from "../sandbox/session.ts";
import type { Quarantine } from "../scan/quarantine.ts";
import type { ScanReport } from "../scan/scan.ts";
import { takeNonce } from "../startup/ready.ts";
import type { Mode } from "../state/modes.ts";
import { footer, reduceSession, type SessionState } from "../state/session.ts";
import { registerCommands } from "./commands.ts";
import type { IkedaDeps } from "./deps.ts";
import { registerFileTools } from "./fs-tools.ts";
import { registerSandboxTools } from "./sandbox.ts";
import { signalGuard } from "./signals.ts";
import { runStartup, type StartupResult } from "./startup.ts";

export const STATUS_KEY = "ikeda";

/** The live runtime, shared by the event handlers and the commands. */
export interface Runtime {
	deps: IkedaDeps;
	ready: Promise<StartupResult>;
	state(): SessionState;
	mode(): Mode;
	setMode(mode: Mode): void;
	sandbox(): SandboxSession | undefined;
	/** Closes the session for good, aborting every running sandboxed command. */
	close(reason: string): void;
	/** The footer text: the session state, and the scan's latest reverts. */
	footerText(): string;
	/** Shows the scan's reverts in the footer. */
	noticeReverts(report: ScanReport): void;
	/** The session's quarantine (`/ikeda restore`), whatever the session state, once the sandbox was built. */
	quarantine(): { list: Quarantine["list"]; restore: (id: string) => Promise<string[]> } | undefined;
	audit(kind: string, data: Record<string, Json>): void;
	/**
	 * Aborts every running command and stops the sandbox, whatever the state. On `quit` pi's own temp directory goes
	 * too, since pi exits (a reload, new, resume, or fork keeps the process and its TMPDIR).
	 */
	shutdown(reason?: string): Promise<void>;
}

/** Whether a tool's source path is ikeda's own extension: the same path, or the same file once resolved. */
export function ownExtension(extensionPath: string): IsOwn {
	const resolve = (path: string): string | undefined => {
		if (path.startsWith("<") || path.startsWith("builtin:")) return undefined;
		try {
			return realpathSync(path);
		} catch {
			return undefined;
		}
	};
	const own = resolve(extensionPath);
	return (path) => path === extensionPath || (own !== undefined && resolve(path) === own);
}

export const blockReason = (state: SessionState): string =>
	`ikeda blocked this tool call because the session is ${state.status}: ${"reason" in state ? state.reason : ""}. ` +
	"Report this to the human word for word and do not try to work around it.";

export function installIkeda(pi: ExtensionAPI, deps: IkedaDeps): Runtime {
	// Taken before anything else runs, so the value leaves process.env as early as possible (see startup/ready.ts).
	const nonce = takeNonce(deps.env);
	let result: StartupResult | undefined;
	let state: SessionState = { status: "closed", reason: "startup checks have not finished" };
	let mode: Mode = "auto";
	let sandbox: SandboxSession | undefined;
	let lastCtx: ExtensionContext | undefined;
	let started = false;
	/** The scan's latest reverts, shown after the state in the footer. */
	let revertNotice: string | undefined;
	let revertTotal = 0;
	const footerText = () => (revertNotice ? `${footer(state)} | ${revertNotice}` : footer(state));
	/** Closes requested before startup finished, applied once it has. */
	const early: string[] = [];

	const audit = (kind: string, data: Record<string, Json>) => {
		try {
			result?.audit?.write(kind, data);
		} catch {
			// The audit log is best effort once running. A failure to open it closed the session at startup.
		}
	};

	/** Stops the process killer once every command's and the file worker's kill has finished (`stopProcesses`). */
	const stopProcesses = () => {
		sandbox?.stopProcesses().catch((error: unknown) => {
			audit("process_cleanup_stop_failed", { error: error instanceof Error ? error.message : String(error) });
		});
	};

	const closeChannels = () => {
		sandbox?.closeChannels().catch((error: unknown) => {
			audit("channels_close_failed", { error: error instanceof Error ? error.message : String(error) });
		});
	};

	/**
	 * After a close: a scheduled full walk and the commands waiting for their turn are cancelled first, so they do not
	 * hold the drain. Once the started commands have ended (a killed foreground command through its post-command scan),
	 * the scan stops, its walk worker terminated. The quarantine stays for `/ikeda restore`.
	 */
	const stopScan = () => {
		const closing = sandbox;
		if (!closing) return;
		closing.scan.cancelPendingWalks();
		closing.runner
			.drain()
			.then(() => closing.scan.stop())
			.catch((error: unknown) => {
				audit("scan_stop_failed", { error: error instanceof Error ? error.message : String(error) });
			});
	};

	const noticeReverts = (report: ScanReport) => {
		revertTotal += report.reverts.length;
		const last = report.reverts[report.reverts.length - 1];
		if (!last) return;
		revertNotice = `reverted ${revertTotal} protected change${revertTotal === 1 ? "" : "s"}, last ${last.path} (/ikeda restore)`;
		try {
			lastCtx?.ui.setStatus(STATUS_KEY, footerText());
		} catch {
			// The footer is best effort. The tool result or the audit log names the revert too.
		}
	};

	const close = (reason: string) => {
		if (!started) {
			early.push(reason);
			return;
		}
		const before = state;
		state = reduceSession(state, { type: "close", reason });
		if (before.status === "closed") return;
		audit("session_closed", { reason });
		sandbox?.runner.close();
		void sandbox?.files.close();
		// No more rebuilds at user turns or on the timer: nothing will wrap again.
		sandbox?.index.stop();
		stopScan();
		// No command will start again, so the process killer stops once the running ones and the file worker are killed.
		stopProcesses();
		// Nothing will reach the broker channel or the tree service again either, so neither waits for the shutdown.
		closeChannels();
		try {
			lastCtx?.ui.setStatus(STATUS_KEY, footerText());
		} catch {
			// The footer is best effort.
		}
	};

	// Never rejects: an unexpected startup error closes the session instead.
	const ready = Promise.resolve()
		.then(() =>
			runStartup(
				// The broker channel's token never reaches the audit log, even if a command spells it out.
				{ ...deps, auditSecrets: () => (sandbox?.channel ? [sandbox.channel.token] : []) },
				nonce,
				deps.sandbox &&
					(async (checks) => {
						const factory = deps.sandbox;
						if (!factory) return [];
						sandbox = factory({
							policy: checks.policy,
							close,
							audit: (kind, data) => checks.audit?.write(kind, data),
							noticeReverts,
						});
						return sandbox.start();
					}),
			),
		)
		.catch(
			(error: unknown): StartupResult => ({
				state: {
					status: "closed",
					reason: `startup failed: ${error instanceof Error ? error.message : String(error)}`,
				},
				reasons: [],
				pinned: undefined,
				policy: undefined,
				audit: undefined,
				readyFile: undefined,
			}),
		)
		.then((done) => {
			result = done;
			state = done.state;
			started = true;
			mode = done.policy?.effective.mode ?? "sandbox-only";
			// A close requested during startup (by the canary's runner, say) still closes.
			for (const reason of early) close(reason);
			if (state.status === "closed") {
				sandbox?.runner.close();
				void sandbox?.files.close();
				sandbox?.index.stop();
				stopScan();
				stopProcesses();
				closeChannels();
				done.state = state;
			}
			return done;
		});

	const runtime: Runtime = {
		deps,
		ready,
		state: () => state,
		mode: () => mode,
		setMode: (next) => {
			mode = next;
		},
		sandbox: () => (state.status === "closed" ? undefined : sandbox),
		close,
		audit,
		footerText,
		noticeReverts,
		quarantine: () => {
			const scan = sandbox?.scan;
			if (!scan) return undefined;
			return { list: () => scan.quarantine.list(), restore: (id) => scan.restore(id) };
		},
		shutdown: async (reason) => {
			detachSignals?.();
			await ready;
			// No new command is admitted, and `stop` waits for the started ones (a killed foreground command through its
			// post-command scan) before it stops the scan and tears the sandbox down.
			sandbox?.runner.close();
			const settled = await sandbox?.stop({ quit: reason === "quit" });
			const lines = [
				...(settled?.moved ?? []).map(
					({ to }) => `ikeda: moved ${to} out of its anchor directory into the launch directory`,
				),
				...(settled?.left ?? []).map((path) => `ikeda: left ${path} in its anchor directory, which was kept`),
			];
			if (lines.length > 0) {
				try {
					lastCtx?.ui.notify(lines.join("\n"), "info");
				} catch {
					// Best effort. The files are in place either way.
				}
			}
		},
	};

	// A SIGTERM, SIGINT, or SIGHUP that pi's mode does not handle runs this runtime's shutdown, then ends the process
	// (`signals.ts`). A close first, so a startup still running gives up at its next command instead of holding the
	// shutdown.
	const guard = deps.signals && signalGuard(deps.signals);
	const detachSignals = guard?.attach(async () => {
		sandbox?.runner.close();
		void sandbox?.files.close();
		await runtime.shutdown("quit");
	});

	const showFooter = async (ctx: ExtensionContext) => {
		lastCtx = ctx;
		await ready;
		ctx.ui.setStatus(STATUS_KEY, footerText());
	};

	const isOwn = ownExtension(deps.extensionPath);

	/** Closes the session when a built-in tool name belongs to anything but ikeda (`gate/ownership.ts`). */
	const checkBuiltins = (): void => {
		const problems = builtinProblems(pi.getAllTools(), isOwn);
		if (problems.length > 0) close(`tool ownership: ${problems.join("; ")}`);
	};

	pi.on("session_start", async (_event, ctx) => {
		guard?.setMode(ctx.mode);
		await ready;
		// Startup's ownership check: every extension has registered its tools by now.
		checkBuiltins();
		await showFooter(ctx);
	});

	// The index is rebuilt at each user turn (docs/plan.md P2a `paths/index.ts`), and the turn's first wrap and file
	// tool call wait for it (P2b real pi test, "Secret file created mid-session"). A run starts at before_agent_start,
	// also when no input came first (a custom message with triggerTurn), so that rebuilds too, unless the input of the
	// same prompt already did: one prompt walks once. `!` commands rebuild before their wrap (`sandbox.ts`).
	let inputPrompt: string | undefined;
	pi.on("input", async (event) => {
		sandbox?.index.rebuildForTurn();
		inputPrompt = event.streamingBehavior === undefined ? event.text : undefined;
		return undefined;
	});

	pi.on("before_agent_start", async (event, ctx) => {
		const sameAsInput = event.messageType === "user" && inputPrompt !== undefined && event.prompt === inputPrompt;
		inputPrompt = undefined;
		if (!sameAsInput) sandbox?.index.rebuildForTurn();
		await showFooter(ctx);
	});

	pi.on("session_shutdown", async (event) => {
		await runtime.shutdown(event.reason);
	});

	pi.on("tool_call", async (event, ctx) => {
		lastCtx = ctx;
		await ready;
		if (runtime.state().status !== "closed") {
			const verdict = decideToolCall({
				toolName: event.toolName,
				tools: pi.getAllTools(),
				isOwn,
				declared: result?.policy?.effective.tools ?? {},
				mode,
			});
			if (verdict.action === "allow") return undefined;
			if (verdict.action === "refuse") {
				audit("tool_refused", { tool: event.toolName, toolCallId: event.toolCallId, reason: verdict.reason });
				return { block: true, reason: verdict.reason };
			}
			close(`tool ownership: ${verdict.reason}`);
		}
		const current = runtime.state();
		const reason = "reason" in current ? current.reason : "";
		audit("tool_blocked", { tool: event.toolName, toolCallId: event.toolCallId, reason });
		try {
			ctx.ui.setStatus(STATUS_KEY, footerText());
		} catch {
			// The footer is best effort. The block below is what matters.
		}
		return { block: true, reason: blockReason(current) };
	});

	registerSandboxTools(pi, runtime, deps.cwd);
	registerFileTools(pi, runtime, deps.cwd);
	registerCommands(pi, runtime);
	return runtime;
}

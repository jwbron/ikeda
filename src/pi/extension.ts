// ikeda's pi wiring (docs/design.md "pi integration and the launcher", "Fail closed"). At load it takes the launch
// nonce, registers the sandboxed tools, and starts the startup checks, the sandbox and its canary among them.
// before_agent_start and every tool_call wait for them. The session is active only when every check passed. The footer
// shows the session state. While the session is closed every tool call is blocked. A close during the session aborts
// every running sandboxed command. The logic lives in pure modules and `src/sandbox`, this file only connects them to
// pi's events.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Json } from "../audit/log.ts";
import type { SandboxSession } from "../sandbox/session.ts";
import { takeNonce } from "../startup/ready.ts";
import type { Mode } from "../state/modes.ts";
import { footer, reduceSession, type SessionState } from "../state/session.ts";
import { registerCommands } from "./commands.ts";
import type { IkedaDeps } from "./deps.ts";
import { registerFileTools } from "./fs-tools.ts";
import { registerSandboxTools } from "./sandbox.ts";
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
	audit(kind: string, data: Record<string, Json>): void;
	/**
	 * Aborts every running command and stops the sandbox, whatever the state. On `quit` pi's own temp directory goes
	 * too, since pi exits (a reload, new, resume, or fork keeps the process and its TMPDIR).
	 */
	shutdown(reason?: string): Promise<void>;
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
	/** Closes requested before startup finished, applied once it has. */
	const early: string[] = [];

	const audit = (kind: string, data: Record<string, Json>) => {
		try {
			result?.audit?.write(kind, data);
		} catch {
			// The audit log is best effort once running. A failure to open it closed the session at startup.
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
		sandbox?.files.close();
		// No more rebuilds at user turns or on the timer: nothing will wrap again.
		sandbox?.index.stop();
		try {
			lastCtx?.ui.setStatus(STATUS_KEY, footer(state));
		} catch {
			// The footer is best effort.
		}
	};

	// Never rejects: an unexpected startup error closes the session instead.
	const ready = Promise.resolve()
		.then(() =>
			runStartup(
				deps,
				nonce,
				deps.sandbox &&
					(async (checks) => {
						const factory = deps.sandbox;
						if (!factory) return [];
						sandbox = factory({ policy: checks.policy, close, audit: (kind, data) => checks.audit?.write(kind, data) });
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
				sandbox?.files.close();
				sandbox?.index.stop();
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
		shutdown: async (reason) => {
			await ready;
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

	const showFooter = async (ctx: ExtensionContext) => {
		lastCtx = ctx;
		await ready;
		ctx.ui.setStatus(STATUS_KEY, footer(runtime.state()));
	};

	pi.on("session_start", async (_event, ctx) => {
		await showFooter(ctx);
	});

	pi.on("before_agent_start", async (_event, ctx) => {
		await showFooter(ctx);
	});

	// The index is rebuilt at each user turn (docs/plan.md P2a `paths/index.ts`).
	pi.on("input", async () => {
		sandbox?.index.rebuild();
		return undefined;
	});

	pi.on("session_shutdown", async (event) => {
		await runtime.shutdown(event.reason);
	});

	pi.on("tool_call", async (event, ctx) => {
		lastCtx = ctx;
		await ready;
		const current = runtime.state();
		if (current.status !== "closed") return undefined;
		audit("tool_blocked", { tool: event.toolName, toolCallId: event.toolCallId, reason: current.reason });
		try {
			ctx.ui.setStatus(STATUS_KEY, footer(current));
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

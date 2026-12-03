// ikeda's pi wiring (docs/design.md "pi integration and the launcher", "Fail closed"). At load it takes the launch
// nonce and starts the startup checks. before_agent_start and every tool_call wait for them. The footer shows the
// session state. While the session is closed every tool call is blocked. The logic lives in pure modules, this file
// only connects them to pi's events.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { takeNonce } from "../startup/ready.ts";
import type { Mode } from "../state/modes.ts";
import { footer, type SessionState } from "../state/session.ts";
import { registerCommands } from "./commands.ts";
import type { IkedaDeps } from "./deps.ts";
import { runStartup, type StartupResult } from "./startup.ts";

export const STATUS_KEY = "ikeda";

/** The live runtime, shared by the event handlers and the commands. */
export interface Runtime {
	deps: IkedaDeps;
	ready: Promise<StartupResult>;
	state(): SessionState;
	mode(): Mode;
	setMode(mode: Mode): void;
}

export const blockReason = (state: SessionState): string =>
	`ikeda blocked this tool call because the session is ${state.status}: ${"reason" in state ? state.reason : ""}. ` +
	"Report this to the human word for word and do not try to work around it.";

export function installIkeda(pi: ExtensionAPI, deps: IkedaDeps): Runtime {
	// Taken before anything else runs, so the value leaves process.env as early as possible (see startup/ready.ts).
	const nonce = takeNonce(deps.env);
	let result: StartupResult | undefined;
	let mode: Mode = "auto";
	// Never rejects: an unexpected startup error closes the session instead.
	const ready = Promise.resolve()
		.then(() => runStartup(deps, nonce))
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
			mode = done.policy?.effective.mode ?? "sandbox-only";
			return done;
		});

	const runtime: Runtime = {
		deps,
		ready,
		state: () => result?.state ?? { status: "closed", reason: "startup checks have not finished" },
		mode: () => mode,
		setMode: (next) => {
			mode = next;
		},
	};

	const showFooter = async (ctx: ExtensionContext) => {
		await ready;
		ctx.ui.setStatus(STATUS_KEY, footer(runtime.state()));
	};

	pi.on("session_start", async (_event, ctx) => {
		await showFooter(ctx);
	});

	pi.on("before_agent_start", async (_event, ctx) => {
		await showFooter(ctx);
	});

	pi.on("tool_call", async (event, ctx) => {
		await ready;
		const state = runtime.state();
		if (state.status !== "closed") return undefined;
		try {
			result?.audit?.write("tool_blocked", {
				tool: event.toolName,
				toolCallId: event.toolCallId,
				reason: state.reason,
			});
			ctx.ui.setStatus(STATUS_KEY, footer(state));
		} catch {
			// Logging and the footer are best effort here. The block below is what matters.
		}
		return { block: true, reason: blockReason(state) };
	});

	// A `!` command with no user_bash result runs on the host (pi-coding-agent dist/core/extensions/runner.js:987), so
	// while closed ikeda answers with a refusal instead. P2a replaces this with the sandbox wrap. The handler never
	// throws, since pi treats a throwing handler as no answer.
	pi.on("user_bash", async (event) => {
		await ready;
		const state = runtime.state();
		if (state.status !== "closed") return undefined;
		try {
			result?.audit?.write("user_bash_blocked", { command: event.command, reason: state.reason });
		} catch {
			// Best effort, as for tool calls.
		}
		return {
			result: {
				output: `ikeda blocked this command because the session is closed: ${state.reason}\n`,
				exitCode: 126,
				cancelled: false,
				truncated: false,
			},
		};
	});

	registerCommands(pi, runtime);
	return runtime;
}

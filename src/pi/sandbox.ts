// The pi side of P2a (docs/plan.md P2a `sandbox/bash.ts`): the `bash` replacement, `!` commands, the `powershell`
// override, and the wrap-record check on bash results. Every shell command runs through `SandboxRunner.exec`.
//
// `bash`: pi's bash tool is built per call in `execute`, with the tool call id in the closure, the arguments copied on
// entry, `exposeSessionEnvironment: false`, and operations whose `exec` wraps in srt (G-0.6).
//
// `!` commands: a `user_bash` with no answer runs on the host (pi-coding-agent dist/core/extensions/runner.js:987), so
// ikeda always answers: with the sandboxed operations while active, and with a refusal otherwise. A command the narrow
// profile refused can be rerun widened from a dialog, without the judge, because the human typed it.
//
// `powershell` is a built-in on every platform (F-0.1) and is overridden to refuse.

import { randomBytes } from "node:crypto";
import {
	type BashOperations,
	createBashToolDefinition,
	createLocalBashOperations,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { Json } from "../audit/log.ts";
import { refusalHint } from "../sandbox/bash.ts";
import type { SandboxSession } from "../sandbox/session.ts";
import type { SessionState } from "../state/session.ts";

/** What the wiring needs from the runtime. */
export interface SandboxRuntime {
	state(): SessionState;
	ready: Promise<unknown>;
	sandbox(): SandboxSession | undefined;
	close(reason: string): void;
	audit(kind: string, data: Record<string, Json>): void;
}

export const localExec = (): BashOperations["exec"] => createLocalBashOperations().exec;

const refusedText = (state: SessionState): string =>
	`ikeda refused this command because the session is ${state.status}${"reason" in state ? `: ${state.reason}` : ""}. ` +
	"Report this to the human word for word and do not try to work around it.";

/**
 * The sandboxed operations for one command id. A runner throw before any wrap record exists (an aborted queued call,
 * a refused widening, a closed session) is reported through `onRefused`, so its result is not taken for an unwrapped one.
 */
function operationsFor(
	session: SandboxSession,
	id: string,
	widen?: readonly string[],
	onRefused?: (id: string) => void,
): BashOperations {
	return {
		exec: async (command, cwd, options) => {
			try {
				return await session.runner.exec(id, command, cwd, options, widen ? "widened" : "narrow", widen);
			} catch (error) {
				if (!session.runner.records.has(id)) onRefused?.(id);
				throw error;
			}
		},
	};
}

export function registerSandboxTools(pi: ExtensionAPI, runtime: SandboxRuntime, launchCwd: string): void {
	const template = createBashToolDefinition(launchCwd);
	/** Bash calls whose execute ran but refused before any wrap, so they have no record on purpose. */
	const refusedBeforeWrap = new Set<string>();

	pi.registerTool({
		...template,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			// Decide on a copy: another extension may hold the input object and change it later (F-0.1).
			const args = structuredClone(params);
			await runtime.ready;
			const state = runtime.state();
			const session = runtime.sandbox();
			if (state.status === "closed" || !session) {
				refusedBeforeWrap.add(toolCallId);
				throw new Error(refusedText(state));
			}
			const perCall = createBashToolDefinition(ctx.cwd, {
				exposeSessionEnvironment: false,
				operations: operationsFor(session, toolCallId, undefined, (id) => refusedBeforeWrap.add(id)),
			});
			try {
				const result = await perCall.execute(toolCallId, args, signal, onUpdate, ctx);
				const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
				const hint = refusalHint(text, session.runner.records.get(toolCallId)?.exitCode ?? 0);
				if (!hint) return result;
				return { ...result, content: [...result.content, { type: "text" as const, text: `\n\n${hint}` }] };
			} catch (error) {
				const text = error instanceof Error ? error.message : String(error);
				const hint = refusalHint(text, session.runner.records.get(toolCallId)?.exitCode ?? 1);
				throw new Error(hint ? `${text}\n\n${hint}` : text);
			}
		},
	});

	pi.registerTool({
		name: "powershell",
		label: "powershell",
		description: "Not available under ikeda. Use bash.",
		parameters: template.parameters,
		async execute() {
			throw new Error("ikeda refused powershell: shell commands run through the sandboxed bash tool only.");
		},
	});

	// A bash result that no wrap produced closes the session (design "Shell commands inside srt"), error or not. pi
	// emits tool_result only after a tool's execute ran: a call blocked in tool_call, one that failed validation, and
	// one aborted before it started get their error result with no tool_result event (pi-agent-core
	// dist/agent-loop.js, prepareToolCall and finalizeExecutedToolCall). So a bash result with neither a wrap record nor
	// ikeda's own refusal record came from an execute that is not ikeda's (another extension's tool named bash), which
	// may have run on the host whatever its result says.
	pi.on("tool_result", async (event) => {
		if (event.toolName !== "bash") return undefined;
		const session = runtime.sandbox();
		const id = event.toolCallId;
		const wrapped = session?.runner.records.has(id) ?? false;
		const refused = refusedBeforeWrap.has(id);
		if (!wrapped && !refused && runtime.state().status !== "closed") {
			runtime.close(`a bash result for ${id} has no wrap record`);
			return {
				content: [{ type: "text", text: refusedText(runtime.state()) }],
				isError: true,
			};
		}
		return undefined;
	});

	pi.on("user_bash", async (event, ctx) => {
		await runtime.ready;
		const state = runtime.state();
		const session = runtime.sandbox();
		if (state.status === "closed" || !session) {
			try {
				runtime.audit("user_bash_blocked", { command: event.command, reason: "reason" in state ? state.reason : "" });
			} catch {
				// Best effort. The refusal below is what matters.
			}
			return {
				result: {
					output: `ikeda blocked this command because the session is closed: ${"reason" in state ? state.reason : "no sandbox"}\n`,
					exitCode: 126,
					cancelled: false,
					truncated: false,
				},
			};
		}
		return { operations: userBashOperations(session, runtime, ctx) };
	});
}

/** `!` commands: the narrow wrap, then on a refusal a dialog offering a widened rerun of the same command. */
function userBashOperations(session: SandboxSession, runtime: SandboxRuntime, ctx: ExtensionContext): BashOperations {
	return {
		async exec(command, cwd, options) {
			// The human typed it: a turn of its own, so the wrap waits for a fresh index (P2b review).
			session.index.rebuildForTurn();
			const id = `user-${randomBytes(8).toString("hex")}`;
			let output = "";
			const narrow = await session.runner.exec(id, command, cwd, {
				...options,
				onData: (data) => {
					output += data.toString("utf8");
					options.onData(data);
				},
			});
			if (!refusalHint(output, narrow.exitCode) || !ctx.hasUI || options.signal?.aborted) return narrow;
			const answer = await ctx.ui.input(
				"ikeda: the sandbox refused part of this command, which may have had partial effects. Rerun it widened? Enter the paths to make writable, separated by spaces, or leave empty to keep the refusal.",
				"",
			);
			const paths = (answer ?? "").split(/\s+/).filter(Boolean);
			runtime.audit("prompt", {
				trigger: "user-bash-widen",
				command,
				paths,
				answer: paths.length > 0 ? "widen" : "keep",
			});
			if (paths.length === 0) return narrow;
			options.onData(Buffer.from(`\nikeda: rerunning widened with ${paths.join(", ")}\n`));
			try {
				return await operationsFor(session, `${id}-widened`, paths).exec(command, cwd, options);
			} catch (error) {
				options.onData(Buffer.from(`ikeda: ${error instanceof Error ? error.message : String(error)}\n`));
				return narrow;
			}
		},
	};
}

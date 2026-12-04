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
//
// After each command the refusals the sandbox recorded (`sandbox/denials.ts`: srt's violation log on macos, the
// command's output on both) are counted by kind in a bounded notice and audited, and on macos one in srt's log also
// offers the widened rerun. A widened rerun's refusals are counted and audited the same way, also when it throws after
// its wrap (aborted, say), with no further offer.
// After each command the post-command scan's reverts (P3a, `scan/scan.ts`) are appended to its result, which then
// reads as an error naming each reverted path, and shown in the footer. A git command that failed on a kernel-denied
// protected file gets the hint that the human updates it.

import { randomBytes } from "node:crypto";
import {
	type BashOperations,
	createBashToolDefinition,
	createLocalBashOperations,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { Json } from "../audit/log.ts";
import { gitProtectedHint, refusalHint } from "../sandbox/bash.ts";
import { type Denial, denialKind, denialNotice } from "../sandbox/denials.ts";
import type { SandboxSession } from "../sandbox/session.ts";
import { formatScanReport, type ScanReport } from "../scan/scan.ts";
import type { SessionState } from "../state/session.ts";

/** What the wiring needs from the runtime. */
export interface SandboxRuntime {
	state(): SessionState;
	ready: Promise<unknown>;
	sandbox(): SandboxSession | undefined;
	close(reason: string): void;
	audit(kind: string, data: Record<string, Json>): void;
	/** Shows the scan's reverts in the footer. */
	noticeReverts(report: ScanReport): void;
}

/** The hints for a finished command's output, each once, in order. */
function hintsFor(command: string, output: string, exitCode: number | null): string[] {
	return [refusalHint(output, exitCode), gitProtectedHint(command, output, exitCode)].filter(
		(hint): hint is string => hint !== undefined,
	);
}

export const localExec = (): BashOperations["exec"] => createLocalBashOperations().exec;

/**
 * The refusals a finished command met (`SandboxSession.denials`), audited, and the bounded notice for its result
 * (`denialNotice`): kinds and counts only, never the command's output or a refused path. A refusal from srt's log
 * counts whatever the exit code, one only in the output when the command failed, as `refusalHint` reads it.
 */
function denialsFor(
	session: SandboxSession,
	runtime: SandboxRuntime,
	id: string,
	output: string,
	exitCode: number | null,
): { denials: Denial[]; notice: string | undefined } {
	const found = session.denials(id, output);
	const denials = exitCode !== 0 ? found : found.filter((denial) => denial.source === "log");
	if (denials.length > 0)
		runtime.audit("sandbox_denials", {
			toolCallId: id,
			count: denials.length,
			kinds: [...new Set(denials.map(denialKind))].slice(0, 20),
		});
	return { denials, notice: denialNotice(denials) };
}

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
			const scanned = (): string | undefined => {
				const report = session.runner.records.get(toolCallId)?.scan;
				if (report && report.reverts.length > 0) runtime.noticeReverts(report);
				return formatScanReport(report);
			};
			const command = typeof args.command === "string" ? args.command : "";
			let result: Awaited<ReturnType<typeof perCall.execute>>;
			try {
				result = await perCall.execute(toolCallId, args, signal, onUpdate, ctx);
			} catch (error) {
				const text = error instanceof Error ? error.message : String(error);
				const exitCode = session.runner.records.get(toolCallId)?.exitCode ?? 1;
				const extra = [...hintsFor(command, text, exitCode)];
				const { notice } = denialsFor(session, runtime, toolCallId, text, exitCode);
				if (notice) extra.push(notice);
				const reverts = scanned();
				if (reverts) extra.push(reverts);
				throw new Error([text, ...extra].join("\n\n"));
			}
			const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
			const exitCode = session.runner.records.get(toolCallId)?.exitCode ?? 0;
			const extra = hintsFor(command, text, exitCode);
			const { notice } = denialsFor(session, runtime, toolCallId, text, exitCode);
			if (notice) extra.push(notice);
			const reverts = scanned();
			// A revert denies the command's change to a protected path, so the result reads as an error.
			if (reverts) throw new Error([text, ...extra, reverts].join("\n\n"));
			if (extra.length === 0) return result;
			return {
				...result,
				content: [...result.content, ...extra.map((hint) => ({ type: "text" as const, text: `\n\n${hint}` }))],
			};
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
			const report = session.runner.records.get(id)?.scan;
			const reverts = formatScanReport(report);
			if (report && reverts) {
				runtime.noticeReverts(report);
				options.onData(Buffer.from(`\n${reverts}\n`));
			}
			const gitHint = gitProtectedHint(command, output, narrow.exitCode);
			if (gitHint) options.onData(Buffer.from(`\n${gitHint}\n`));
			const { denials, notice } = denialsFor(session, runtime, id, output, narrow.exitCode);
			if (notice) options.onData(Buffer.from(`\n${notice}\n`));
			// A refusal in the output, or one srt's log recorded for a command that failed.
			const refused =
				refusalHint(output, narrow.exitCode) !== undefined || (narrow.exitCode !== 0 && denials.length > 0);
			if (!refused || !ctx.hasUI || options.signal?.aborted) return narrow;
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
			const widenedId = `${id}-widened`;
			let widenedOutput = "";
			try {
				const widened = await operationsFor(session, widenedId, paths).exec(command, cwd, {
					...options,
					onData: (data) => {
						widenedOutput += data.toString("utf8");
						options.onData(data);
					},
				});
				const widenedReport = session.runner.records.get(widenedId)?.scan;
				const widenedReverts = formatScanReport(widenedReport);
				if (widenedReport && widenedReverts) {
					runtime.noticeReverts(widenedReport);
					options.onData(Buffer.from(`\n${widenedReverts}\n`));
				}
				// Reported and audited as the narrow run's are. No further widening is offered.
				const widenedDenials = denialsFor(session, runtime, widenedId, widenedOutput, widened.exitCode);
				if (widenedDenials.notice) options.onData(Buffer.from(`\n${widenedDenials.notice}\n`));
				return widened;
			} catch (error) {
				options.onData(Buffer.from(`ikeda: ${error instanceof Error ? error.message : String(error)}\n`));
				// A widened run that was wrapped and then failed (aborted after a refusal, say) had its refusals too.
				const widenedRecord = session.runner.records.get(widenedId);
				if (widenedRecord) {
					const exitCode = widenedRecord.exitCode ?? 1;
					const widenedDenials = denialsFor(session, runtime, widenedId, widenedOutput, exitCode);
					if (widenedDenials.notice) options.onData(Buffer.from(`\n${widenedDenials.notice}\n`));
				}
				return narrow;
			}
		},
	};
}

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
//
// `sandbox_escalate` with `kind: "protected"` (P3b, `approval/lane.ts`): the human lane for a persistence surface. A
// path with no lane is refused before any dialog, and with no UI every request is denied. Otherwise a dialog shows the
// exact diff of a write or edit (made from the bytes that will be written), or the exact command and paths of a bash
// run, every untrusted part escaped and set apart (`dialogText`, `quotedBlock`, and `quotedList`, one escaped line per
// path), and every answer is audited with the trigger `protected-write`. An allowed write or edit is applied on the
// host through `scan/hostfs.ts`, and an allowed command runs once in the protected profile, with exactly the path set
// the dialog showed writable, refused when that set no longer checks the same once the scan admitted it. Either way the post-command scan takes the result as its
// copy, so the next command's review does not revert it.
//
// `sandbox_escalate` with `kind: "widen"` (P4, `sandbox/escalate.ts`): one command, or one named script with args, run
// once with declared directories writable. The refusals that need no judge come first (`SandboxSession.planWiden`, a
// script's read policy among them, before it is read), then the judge gate decides in the current mode (`pi/judge.ts`),
// with the declared paths as the grant for a command and no grant for a script, and on allow the command runs in the widened profile, holding the exclusivity
// lock alone. A script runs only as ikeda's `/bin/sh <pinned copy> <args>`, the pinned copy holding exactly the judged
// bytes, and just before the command is handed to the shell the original's and the pinned copy's hashes are checked
// again, and so is the allow, which a mode change or a close since the verdict makes stale.
// The `!` widened rerun takes the same lock and size limit through the runner and `validateWidening` [ledger L-051].
// A widening asked for from inside a tool call that holds the lock shared (a nested call, `ctx.executeTool`) is refused
// before the judge, since it would wait for that call forever.

import { isUtf8 } from "node:buffer";
import { randomBytes } from "node:crypto";
import {
	type BashOperations,
	createBashToolDefinition,
	createLocalBashOperations,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
	generateUnifiedPatch,
} from "@earendil-works/pi-coding-agent";
import {
	applyExactEdits,
	dialogText,
	LaneRefusal,
	type ProtectedEscalationParams,
	type ProtectedRequest,
	protectedRequest,
	quotedBlock,
	quotedList,
} from "../approval/lane.ts";
import type { Json } from "../audit/log.ts";
import { gitProtectedHint, refusalHint } from "../sandbox/bash.ts";
import { type Denial, denialKind, denialNotice } from "../sandbox/denials.ts";
import {
	type EscalationParams,
	EscalationSchema,
	NestedExclusiveRefusal,
	removePinnedScript,
	type ScriptSnapshot,
	scriptCommand,
	verifyPinnedScript,
	verifyScript,
	type WidenRequest,
	widenRequest,
} from "../sandbox/escalate.ts";
import { ProfileError } from "../sandbox/profiles.ts";
import type { SandboxSession } from "../sandbox/session.ts";
import { formatScanReport, type ScanReport } from "../scan/scan.ts";
import type { SessionState } from "../state/session.ts";
import type { JudgeGate } from "./judge.ts";

/** What the wiring needs from the runtime. */
export interface SandboxRuntime {
	state(): SessionState;
	ready: Promise<unknown>;
	sandbox(): SandboxSession | undefined;
	close(reason: string): void;
	audit(kind: string, data: Record<string, Json>): void;
	/** Shows the scan's reverts in the footer. */
	noticeReverts(report: ScanReport): void;
	/** The judge gate, once startup has finished. */
	judge(): JudgeGate | undefined;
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

	registerEscalation(pi, runtime);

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

export const ESCALATE_TOOL = "sandbox_escalate";

/** The text of a lane refusal: there is no lane, so the agent must not look for another route. */
const laneRefusedText = (reason: string): string =>
	`ikeda refused this change: ${reason}. No one can approve it from here. Report this to the human word for word and do not try to work around it.`;

/**
 * `sandbox_escalate`: the human lane for one write to a protected path, or one command that writes some (P3b,
 * `kind: "protected"`), and one judged command with declared directories writable (P4, `kind: "widen"`).
 */
function registerEscalation(pi: ExtensionAPI, runtime: SandboxRuntime): void {
	pi.registerTool({
		name: ESCALATE_TOOL,
		label: ESCALATE_TOOL,
		description:
			'Ask for one action the sandbox refuses. kind "protected": ask the human to approve one change to a protected path (agent and editor configuration such as AGENTS.md, .pi, .vscode, .husky, .envrc, and shell or tool startup files such as ~/.zshrc and ~/.gitconfig), which the sandbox refuses or reverts. operation "write" (path, content) or "edit" (path, edits) changes one file, shown to the human as a diff. operation "bash" (command, paths) runs one command once with exactly those paths writable. Credential stores, ~/.ssh, pi\'s and ikeda\'s own directories, and git directories have no lane and are always refused. Without a human at the terminal every request is denied. kind "widen": run one command (command, reason, paths), or one script with /bin/sh (script, args, reason, paths, no command), once with the existing directories in paths writable, as the judge decides. / and the home directory, their ancestors, protected paths, and directories with over 50,000 entries are refused. A script must be readable under the read policy and at most 8,192 bytes, is judged on every request, is pinned by its sha256, runs from a read-only copy of exactly the judged bytes, and is refused if it changes. Request widening before running a command you know writes outside the allowed directories.',
		parameters: EscalationSchema,
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			// Decide on a copy: another extension may hold the input object and change it later (F-0.1).
			const args = structuredClone(params);
			await runtime.ready;
			const state = runtime.state();
			const session = runtime.sandbox();
			if (state.status === "closed" || !session) throw new Error(refusedText(state));
			if (args.kind === "widen") return widenCommand(session, runtime, args, toolCallId, signal, ctx);
			if (args.operation === undefined) throw new Error("a protected escalation needs an operation");
			if (args.script !== undefined || args.args !== undefined)
				throw new Error("a protected escalation takes no script or args");
			const { script: _script, args: _args, ...rest } = args;
			let request: ProtectedRequest;
			try {
				request = protectedRequest(
					{ ...rest, kind: "protected", operation: args.operation } as ProtectedEscalationParams,
					ctx.cwd,
					session.home,
				);
			} catch (error) {
				if (!(error instanceof LaneRefusal)) throw error;
				runtime.audit("protected_lane_refused", { tool: ESCALATE_TOOL, reason: error.message });
				throw new Error(laneRefusedText(error.message));
			}
			if (request.operation === "bash") return protectedBash(session, runtime, request, toolCallId, signal, ctx);
			return protectedFile(session, runtime, request, ctx);
		},
	});
}

type FileRequest = Exclude<ProtectedRequest, { operation: "bash" }>;
type BashRequest = Extract<ProtectedRequest, { operation: "bash" }>;

/** Audits a protected-lane prompt: the trigger, the action, the answer, and the outcome. */
function auditPrompt(
	runtime: SandboxRuntime,
	action: { path?: string; command?: string; paths?: string[] },
	answer: "allow" | "deny" | "no-ui",
	reason: string,
): void {
	runtime.audit("prompt", {
		trigger: "protected-write",
		action: {
			tool: ESCALATE_TOOL,
			...(action.path !== undefined ? { path: action.path } : {}),
			...(action.command !== undefined ? { command: action.command } : {}),
			...(action.paths !== undefined ? { target: action.paths.join(" ") } : {}),
		},
		answer,
		outcome: answer === "allow" ? "allowed" : "denied",
		reason,
	});
}

const deniedText = (what: string, answer: "deny" | "no-ui"): string =>
	answer === "no-ui"
		? `ikeda denied ${what}: there is no human at a terminal to approve it. Report this to the human and do not try to work around it.`
		: `The human denied ${what}. Do not try it again another way.`;

/** A write or edit of one protected file: the diff in a dialog, then on allow the write through hostfs. */
async function protectedFile(
	session: SandboxSession,
	runtime: SandboxRuntime,
	request: FileRequest,
	ctx: ExtensionToolContext,
) {
	let plan: Awaited<ReturnType<SandboxSession["planProtectedFile"]>>;
	try {
		plan = await session.planProtectedFile(request.path);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (error instanceof LaneRefusal) {
			runtime.audit("protected_lane_refused", { tool: ESCALATE_TOOL, path: request.path, reason: message });
			throw new Error(laneRefusedText(message));
		}
		throw new Error(`ikeda could not read ${request.path} for the human: ${message}`);
	}
	const current = plan.current?.bytes;
	if (current !== undefined && !isUtf8(current))
		throw new Error(`ikeda refused this change: ${request.path} is not UTF-8 text, so no diff can show it`);
	const before = current?.toString("utf8");
	let edited: string;
	if (request.operation === "write") edited = request.content;
	else {
		if (before === undefined) throw new Error(`ikeda refused this edit: ${request.path} does not exist`);
		edited = applyExactEdits(before, request.edits);
	}
	// The diff is made from the bytes written, so what the human sees is what lands (a lone surrogate included).
	const bytes = Buffer.from(edited, "utf8");
	const after = bytes.toString("utf8");
	if (current !== undefined && bytes.equals(current))
		throw new Error(`ikeda refused this change: it leaves ${request.path} as it is`);
	const what = `the ${request.operation} of ${plan.target}`;
	if (!ctx.hasUI) {
		auditPrompt(runtime, { path: plan.target }, "no-ui", request.reason);
		throw new Error(deniedText(what, "no-ui"));
	}
	const patch = generateUnifiedPatch(plan.target, before ?? "", after);
	const message = [
		`The agent asks to ${request.operation === "write" ? (before === undefined ? "create" : "replace") : "edit"} the protected file ${dialogText(plan.target)}.`,
		...(plan.parents.length > 0
			? [`It also creates the directories ${plan.parents.map((dir) => dialogText(dir)).join(", ")}.`]
			: []),
		"",
		quotedBlock("Reason", request.reason),
		"",
		quotedBlock("Diff", patch.replace(/\n$/, "")),
	].join("\n");
	const allowed = await ctx.ui.confirm("ikeda: allow this change to a protected file?", message);
	auditPrompt(runtime, { path: plan.target }, allowed ? "allow" : "deny", request.reason);
	if (!allowed) throw new Error(deniedText(what, "deny"));
	if (runtime.sandbox() !== session) throw new Error(refusedText(runtime.state()));
	try {
		await session.applyProtectedFile(plan, bytes);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		runtime.audit("protected_write_failed", { path: plan.target, reason });
		throw new Error(`ikeda could not apply the approved change to ${plan.target}: ${reason}`);
	}
	runtime.audit("protected_write_applied", { path: plan.target, operation: request.operation });
	return {
		content: [
			{ type: "text" as const, text: `ikeda applied the human-approved ${request.operation} of ${plan.target}.` },
		],
		details: undefined,
	};
}

/** One command the human approves to write `paths`: the command and paths in a dialog, then on allow one protected run. */
async function protectedBash(
	session: SandboxSession,
	runtime: SandboxRuntime,
	request: BashRequest,
	toolCallId: string,
	signal: AbortSignal | undefined,
	ctx: ExtensionToolContext,
) {
	let approved: string[];
	try {
		approved = await session.validateProtected(request.paths);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (error instanceof ProfileError) {
			runtime.audit("protected_lane_refused", { tool: ESCALATE_TOOL, command: request.command, reason: message });
			throw new Error(laneRefusedText(message));
		}
		throw error;
	}
	const what = `the command ${JSON.stringify(request.command)}`;
	if (!ctx.hasUI) {
		auditPrompt(runtime, { command: request.command, paths: approved }, "no-ui", request.reason);
		throw new Error(deniedText(what, "no-ui"));
	}
	const message = [
		"The agent asks to run this command once, sandboxed, with these protected paths writable.",
		"",
		quotedBlock("Reason", request.reason),
		"",
		quotedBlock("Command", request.command),
		"",
		quotedList("Working directory", [ctx.cwd]),
		"",
		quotedList("Writable protected paths", approved),
	].join("\n");
	const allowed = await ctx.ui.confirm("ikeda: allow this command to write protected paths?", message);
	auditPrompt(runtime, { command: request.command, paths: approved }, allowed ? "allow" : "deny", request.reason);
	if (!allowed) throw new Error(deniedText(what, "deny"));
	if (runtime.sandbox() !== session) throw new Error(refusedText(runtime.state()));
	const perCall = createBashToolDefinition(ctx.cwd, {
		exposeSessionEnvironment: false,
		operations: {
			exec: (command, cwd, options) => session.runner.exec(toolCallId, command, cwd, options, "protected", approved),
		},
	});
	const scanned = (): string | undefined => {
		const report = session.runner.records.get(toolCallId)?.scan;
		if (report && report.reverts.length > 0) runtime.noticeReverts(report);
		return formatScanReport(report);
	};
	let result: Awaited<ReturnType<typeof perCall.execute>> | undefined;
	let failure: string | undefined;
	try {
		result = await perCall.execute(toolCallId, { command: request.command }, signal, undefined, ctx);
	} catch (error) {
		failure = error instanceof Error ? error.message : String(error);
	}
	const reverts = scanned();
	if (failure !== undefined || result === undefined)
		throw new Error([failure ?? "the command did not run", ...(reverts ? [reverts] : [])].join("\n\n"));
	if (!reverts) return result;
	// A revert denies part of the command's change, so the result reads as an error.
	const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
	throw new Error([text, reverts].join("\n\n"));
}

/** The text of a widening refused before the judge: the path can never be widened, so the agent must not try another. */
const widenRefusedText = (reason: string): string =>
	`ikeda refused this widening before asking the judge: ${reason}. Report this to the user word for word and do not try to work around it.`;

/**
 * One widened command (`kind: "widen"`): the checks that need no judge, then the judge gate, then one run in the widened
 * profile with exactly the checked paths writable. A named script runs from its pinned copy, both hashes and the allow
 * checked again just before the run, and the copy removed after it.
 */
async function widenCommand(
	session: SandboxSession,
	runtime: SandboxRuntime,
	args: EscalationParams,
	toolCallId: string,
	signal: AbortSignal | undefined,
	ctx: ExtensionToolContext,
) {
	let request: WidenRequest;
	let paths: string[];
	let script: ScriptSnapshot | undefined;
	try {
		// A widening asked for from inside a tool call holding the lock shared would wait for that call forever.
		const holder = session.exclusivity.sharedHolder(toolCallId);
		if (holder !== undefined) throw new NestedExclusiveRefusal(holder);
		request = widenRequest(args, ctx.cwd, session.home);
		({ paths, script } = await session.planWiden(request));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (!(error instanceof ProfileError)) throw error;
		runtime.audit("widen_refused", { tool: ESCALATE_TOOL, reason: message });
		throw new Error(widenRefusedText(message));
	}
	const gate = runtime.judge();
	if (!gate) throw new Error(refusedText(runtime.state()));
	const decision = await gate.decide(
		{
			action: {
				tool: ESCALATE_TOOL,
				command: request.command,
				paths,
				reason: request.reason,
				...(script ? { script: { path: script.path, sha256: script.sha256, content: script.content } } : {}),
			},
			offMachineWrite: false,
			// A script's allow grants no path, and no path grant covers a script: the judge always reads the script, and
			// only the exact action (its sha256 and args) is cached.
			...(script ? {} : { grantPaths: paths }),
			target: { command: request.command, paths },
		},
		ctx,
		signal,
	);
	if (!decision.allowed) throw new Error(decision.reason);
	if (runtime.sandbox() !== session) throw new Error(refusedText(runtime.state()));
	const pinned = script ? session.pinScript(script) : undefined;
	// Run holding the lock, just before the shell: the allow is still fresh, and a script and its pinned copy unchanged.
	const preflight = () => {
		const stale = gate.staleReason(decision);
		if (stale !== undefined) throw new Error(stale);
		if (script && pinned !== undefined) {
			verifyScript(script);
			verifyPinnedScript(pinned, script);
		}
	};
	const command = script && pinned !== undefined ? scriptCommand(pinned, request.args) : request.command;
	const perCall = createBashToolDefinition(ctx.cwd, {
		exposeSessionEnvironment: false,
		operations: {
			// The command ikeda built, whatever reaches exec: a script runs only from its pinned copy.
			exec: (_command, cwd, options) =>
				session.runner.exec(toolCallId, command, cwd, options, "widened", paths, preflight),
		},
	});
	const scanned = (): string | undefined => {
		const report = session.runner.records.get(toolCallId)?.scan;
		if (report && report.reverts.length > 0) runtime.noticeReverts(report);
		return formatScanReport(report);
	};
	let result: Awaited<ReturnType<typeof perCall.execute>> | undefined;
	let failure: string | undefined;
	try {
		result = await perCall.execute(toolCallId, { command }, signal, undefined, ctx);
	} catch (error) {
		failure = error instanceof Error ? error.message : String(error);
	} finally {
		if (pinned !== undefined) removePinnedScript(pinned);
	}
	const reverts = scanned();
	if (failure !== undefined || result === undefined)
		throw new Error([failure ?? "the command did not run", ...(reverts ? [reverts] : [])].join("\n\n"));
	runtime.audit("widen_ran", {
		toolCallId,
		command: request.command,
		paths,
		by: decision.by,
		...(script ? { script: script.path, sha256: script.sha256 } : {}),
	});
	if (!reverts) return result;
	const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
	throw new Error([text, reverts].join("\n\n"));
}

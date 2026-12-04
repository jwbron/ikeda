// ikeda's read, write, edit, grep, find, and ls, registered under pi's built-in names (docs/plan.md P2b
// `fs/client.ts`, design "File tools inside srt"). Each keeps pi's own name, description, parameters, and renderers, and
// replaces `execute` with a forward to the file worker inside srt (`src/fs/client.ts`). pi's process does nothing with
// the path: pi's own grep would run the host's rg, and its read, write, and edit check paths on the host before they
// call their operations (F-0.1).
//
// The edit renderer would compute its diff preview by reading the file from pi's process (pi-coding-agent
// dist/core/tools/renderers/edit.js, `computeEditsDiff`), so the call is rendered as if its arguments were still
// streaming, which skips the preview. The result's diff, computed in the worker, still shows.
//
// A `write` or `edit` whose target lies outside the writable roots (P4, design "File tools inside srt") is checked as a
// widening of the target's directory before any judge (`SandboxSession.fileWidening`: a protected path with a human lane
// points to `sandbox_escalate`, one without a lane is refused), then goes to the judge gate in the current mode with
// the canonical target file as its only grant (never its directory, so the allow covers no other file and no widened
// command), and on allow runs in a one-off widened file worker holding the exclusivity lock alone
// (`SandboxSession.widenedFileCall`), never in pi's process, once the allow is checked fresh again under the lock and
// again once the worker has started. That worker writes only the approved file (`FsPolicy.exactWritePath`), so a
// symlink swapped in after the approval cannot point the write at a sibling. Other writes and edits, and grep and find,
// which spawn rg and fd, hold the lock shared for their tool call. A widened write asked for from inside a tool call
// that holds the lock shared is refused before the judge, since it would wait for that call forever. Reads never reach
// the judge.
import { posix } from "node:path";
import {
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ExtensionAPI,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { LaneRefusal } from "../approval/lane.ts";
import type { Json } from "../audit/log.ts";
import type { CallOptions } from "../fs/client.ts";
import type { ModelInfo, ToolName } from "../fs/protocol.ts";
import { expandPath } from "../paths/lists.ts";
import { NestedExclusiveRefusal } from "../sandbox/escalate.ts";
import { ProfileError } from "../sandbox/profiles.ts";
import type { SandboxSession } from "../sandbox/session.ts";
import type { SessionState } from "../state/session.ts";
import type { JudgeGate } from "./judge.ts";

/** What the file tools need from the runtime. */
export interface FileToolRuntime {
	state(): SessionState;
	ready: Promise<unknown>;
	sandbox(): SandboxSession | undefined;
	/** The judge gate, once startup has finished. */
	judge(): JudgeGate | undefined;
	audit(kind: string, data: Record<string, Json>): void;
}

/**
 * A file tool's path as pi's tools resolve it (pi-coding-agent dist/core/tools/path-utils.js `resolveToCwd`): a leading
 * `@` dropped, `~` and `~/` from the home directory, anything else from `cwd`. The worker resolves the path itself, and
 * checks its result against the writable roots, so a different reading here can only refuse, never widen more.
 */
export function fileToolTarget(path: string, cwd: string, home: string): string {
	const named = path.startsWith("@") ? path.slice(1) : path;
	return named === "~" || named.startsWith("~/") ? expandPath(home, named) : posix.resolve(cwd, named);
}

const fileRefusedText = (tool: string, reason: string): string =>
	`ikeda refused this ${tool}: ${reason}. Report this to the user word for word and do not try to work around it.`;

/**
 * A write or edit: in the session's worker under the writable roots, holding the exclusivity lock shared, or judged
 * and then in a one-off widened worker outside them.
 */
async function writeCall(
	name: "write" | "edit",
	toolCallId: string,
	args: Record<string, unknown>,
	session: SandboxSession,
	runtime: FileToolRuntime,
	ctx: Parameters<ToolDefinition["execute"]>[4],
	options: CallOptions,
): Promise<unknown> {
	const path = typeof args.path === "string" ? args.path : undefined;
	let widen: { file: string; paths: string[] } | undefined;
	let target: string | undefined;
	if (path !== undefined) {
		target = fileToolTarget(path, ctx.cwd, session.home);
		try {
			widen = await session.fileWidening(target);
		} catch (error) {
			if (!(error instanceof LaneRefusal || error instanceof ProfileError)) throw error;
			runtime.audit("file_widen_refused", { tool: name, path: target, reason: error.message });
			throw new Error(fileRefusedText(name, error.message));
		}
	}
	if (widen === undefined || target === undefined)
		return session.exclusivity.shared(
			() => session.files.call(name, args, ctx.cwd, options),
			options.signal,
			toolCallId,
		);
	// A call nested in one holding the lock shared would wait for it forever (`ExclusivityLock`): refused before the judge.
	const holder = session.exclusivity.sharedHolder(toolCallId);
	if (holder !== undefined) {
		const reason = new NestedExclusiveRefusal(holder).message;
		runtime.audit("file_widen_refused", { tool: name, path: target, reason });
		throw new Error(fileRefusedText(name, reason));
	}
	const gate = runtime.judge();
	if (!gate) throw new Error(refusedText(runtime.state()));
	const decision = await gate.decide(
		{
			action: { tool: name, paths: [target], arguments: structuredClone(args) },
			offMachineWrite: false,
			// The exact file only: an allow to write `/outside/a.txt` grants neither `/outside/b.txt` nor `/outside`.
			grantPaths: [widen.file],
			target: { path: target },
		},
		ctx,
		options.signal,
	);
	if (!decision.allowed) throw new Error(decision.reason);
	if (runtime.sandbox() !== session) throw new Error(refusedText(runtime.state()));
	const recheck = () => {
		const stale = gate.staleReason(decision);
		if (stale !== undefined) throw new Error(stale);
	};
	runtime.audit("file_widened", { tool: name, path: target, paths: widen.paths, by: decision.by });
	return session.widenedFileCall(name, args, ctx.cwd, widen, options, recheck, toolCallId);
}

const refusedText = (state: SessionState): string =>
	`ikeda refused this file tool because the session is ${state.status}${"reason" in state ? `: ${state.reason}` : ""}. ` +
	"Report this to the human word for word and do not try to work around it.";

/** pi's built-in definitions of the six file tools, for their names, schemas, descriptions, and renderers. */
export function fileToolTemplates(cwd: string): Record<ToolName, ToolDefinition> {
	return {
		read: createReadToolDefinition(cwd),
		write: createWriteToolDefinition(cwd),
		edit: createEditToolDefinition(cwd),
		grep: createGrepToolDefinition(cwd),
		find: createFindToolDefinition(cwd),
		ls: createLsToolDefinition(cwd),
	} as unknown as Record<ToolName, ToolDefinition>;
}

/** The parts of pi's model the worker's read tool looks at. */
function modelInfo(model: unknown): ModelInfo | undefined {
	const value = model as { id?: unknown; input?: unknown; inputLimits?: unknown } | undefined;
	if (typeof value?.id !== "string" || !Array.isArray(value.input)) return undefined;
	return {
		id: value.id,
		input: value.input.filter((item): item is string => typeof item === "string"),
		...(value.inputLimits === undefined ? {} : { inputLimits: structuredClone(value.inputLimits) }),
	};
}

export function registerFileTools(
	pi: Pick<ExtensionAPI, "registerTool" | "getSettings">,
	runtime: FileToolRuntime,
	launchCwd: string,
	templates: Record<ToolName, ToolDefinition> = fileToolTemplates(launchCwd),
): void {
	for (const [name, template] of Object.entries(templates) as Array<[ToolName, ToolDefinition]>) {
		const renderCall = template.renderCall;
		pi.registerTool({
			...template,
			...(name === "edit" && renderCall
				? {
						renderCall: (args: unknown, theme: unknown, context: { argsComplete: boolean }) =>
							(renderCall as (a: unknown, t: unknown, c: unknown) => unknown)(args, theme, {
								...context,
								argsComplete: false,
							}),
					}
				: {}),
			async execute(toolCallId, params, signal, _onUpdate, ctx) {
				// Decide on a copy: another extension may hold the input object and change it later (F-0.1).
				const args = structuredClone(params) as Record<string, unknown>;
				await runtime.ready;
				const state = runtime.state();
				const session = runtime.sandbox();
				if (state.status === "closed" || !session) throw new Error(refusedText(state));
				// The turn's index rebuild first (P2b real pi test). A failed one closed the session.
				try {
					await session.filePolicyCurrent();
				} catch {
					throw new Error(refusedText(runtime.state()));
				}
				const model = modelInfo(ctx.model);
				// pi gives its own read tool `images.autoResize` (default on, pi-coding-agent dist/core/agent-session.js).
				const autoResizeImages = pi.getSettings().images?.autoResize ?? true;
				const options: CallOptions = {
					autoResizeImages,
					...(model ? { model } : {}),
					...(signal ? { signal } : {}),
				};
				const call = () => session.files.call(name, args, ctx.cwd, options);
				const result =
					name === "write" || name === "edit"
						? await writeCall(name, toolCallId, args, session, runtime, ctx, options)
						: name === "grep" || name === "find"
							? await session.exclusivity.shared(call, signal, toolCallId)
							: await call();
				return result as Awaited<ReturnType<ToolDefinition["execute"]>>;
			},
		} as ToolDefinition);
	}
}

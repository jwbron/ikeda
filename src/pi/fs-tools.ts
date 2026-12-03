// ikeda's read, write, edit, grep, find, and ls, registered under pi's built-in names (docs/plan.md P2b
// `fs/client.ts`, design "File tools inside srt"). Each keeps pi's own name, description, parameters, and renderers, and
// replaces `execute` with a forward to the file worker inside srt (`src/fs/client.ts`). pi's process does nothing with
// the path: pi's own grep would run the host's rg, and its read, write, and edit check paths on the host before they
// call their operations (F-0.1).
//
// The edit renderer would compute its diff preview by reading the file from pi's process (pi-coding-agent
// dist/core/tools/renderers/edit.js, `computeEditsDiff`), so the call is rendered as if its arguments were still
// streaming, which skips the preview. The result's diff, computed in the worker, still shows.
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
import type { ModelInfo, ToolName } from "../fs/protocol.ts";
import type { SandboxSession } from "../sandbox/session.ts";
import type { SessionState } from "../state/session.ts";

/** What the file tools need from the runtime. */
export interface FileToolRuntime {
	state(): SessionState;
	ready: Promise<unknown>;
	sandbox(): SandboxSession | undefined;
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
			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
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
				const result = await session.files.call(name, args, ctx.cwd, {
					autoResizeImages,
					...(model ? { model } : {}),
					...(signal ? { signal } : {}),
				});
				return result as Awaited<ReturnType<ToolDefinition["execute"]>>;
			},
		} as ToolDefinition);
	}
}

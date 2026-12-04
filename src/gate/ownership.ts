// Tool ownership (docs/plan.md P2c `gate/ownership.ts`, design "Tools from other extensions and MCP", F-0.1). Pure: the
// pi adapter hands it `pi.getAllTools()` and ikeda's own extension path.
//
// A built-in name (`bash`, `powershell`, `read`, `write`, `edit`, `grep`, `find`, `ls`) owned by anything but ikeda
// closes the session: a same-named tool from any top-level user or project extension loads ahead of a package and
// wins, and it would run on the host (F-0.1 review). Every other tool ikeda does not own runs in pi's process outside
// the sandbox, so it is refused unless the user policy declares it with a class. `local` passes here, and every other
// class goes on to `gate/toolcall.ts`, which applies the class and the mode (P4).
//
// MCP (P5, ledger L-130). Every call of a `builtin:mcp` tool must select exactly one MCP server (`mcpServerOf`), however
// the tool is declared, so the egress gate can check that server's endpoint: any tool but a resource tool by its
// namespace's `aliases`, which must hold exactly one server name, and a resource tool by its call's `server`. A server
// name is a non-empty string without leading or trailing whitespace, taken as written. A call that selects no server is
// refused, even when the tool is declared by its own name. `mcp:<server>` in the tools map declares the tools of pi's own
// MCP extension for that server: it matches a tool only when the tool comes from `builtin:mcp` and selects `<server>`.
// The keys are reserved for that lookup: a tool's own name never matches one, so another extension cannot claim a
// server's class by naming a tool `mcp:<server>` or `mcp__<server>__...`, or by copying its namespace. The three resource
// tools of `builtin:mcp` (`MCP_RESOURCE_TOOLS`) carry no namespace and reach every connected server, so every call must
// name one in `server` that the policy declares as `mcp:<server>`, even when the resource tool is declared by its own
// name, so a listing cannot fan out to servers the policy does not declare. Such a call takes the class of its own
// name's entry when there is one, and otherwise that of `mcp:<server>`. Any other `builtin:mcp` tool takes the class of
// its own name's entry when there is one, and otherwise that of `mcp:<server>` for the server its alias names.
//
// `codemode` (P5, ledger L-130). ikeda registers pi's `codemode` tool itself with `models: false`
// (`createCodemodeExtension`), which replaces the built-in one, so scripts reach no model outside `tool_call`. Only
// ikeda's own `codemode` is callable, and only once declared, as the built-in one was: the built-in one, which would
// expose `models`, and one any other extension registers are refused whatever the policy says.

/** pi 1.7.0's built-in tool names on linux and macos (F-0.1). ikeda registers all eight. */
export const BUILTIN_TOOLS = ["bash", "powershell", "read", "write", "edit", "grep", "find", "ls"] as const;

export type ToolClass = "local" | "readOnly" | "judged" | "hostExec";
export type GateMode = "auto" | "strict" | "sandbox-only";

/** The source path of pi's built-in MCP extension. */
export const MCP_SOURCE_PATH = "builtin:mcp";
/** The un-namespaced resource tools of pi's MCP extension, each taking a `server` argument. */
export const MCP_RESOURCE_TOOLS: readonly string[] = [
	"list_mcp_resources",
	"list_mcp_resource_templates",
	"read_mcp_resource",
];
/** pi's `codemode` tool, which ikeda registers with `models: false`. */
export const CODEMODE_TOOL = "codemode";
/** The source path of pi's built-in `codemode` extension, which exposes `models` to scripts. */
export const BUILTIN_CODEMODE_PATH = "builtin:codemode";

/** The parts of pi's `ToolInfo` the gate reads. */
export interface ToolOwner {
	name: string;
	sourceInfo: { path: string; source: string };
	/** The tool's group, such as one MCP server's tools (`mcp__<server>`, aliases `[<server>]`). */
	namespace?: { name: string; aliases?: readonly string[] };
}

export type Verdict =
	| { action: "allow" }
	| { action: "refuse"; reason: string }
	| { action: "close"; reason: string }
	/** A tool ikeda does not own, declared with a class `gate/toolcall.ts` decides. */
	| { action: "classed"; toolClass: Exclude<ToolClass, "local"> };

/** Whether a source path is ikeda's own extension. */
export type IsOwn = (path: string) => boolean;

const describe = (tool: ToolOwner): string => `${tool.sourceInfo.path} (${tool.sourceInfo.source})`;

/** Every built-in name present in the registry and owned by anything but ikeda. A name pi left out is not callable. */
export function builtinProblems(tools: readonly ToolOwner[], isOwn: IsOwn): string[] {
	const builtins = new Set<string>(BUILTIN_TOOLS);
	return tools
		.filter((tool) => builtins.has(tool.name) && !isOwn(tool.sourceInfo.path))
		.map((tool) => `the built-in tool ${tool.name} is owned by ${describe(tool)}, not ikeda`);
}

/** A tool's declared class in the policy's `tools` map, or undefined. The map's number entries are budgets. */
export function declaredClass(declared: Readonly<Record<string, unknown>>, name: string): ToolClass | undefined {
	if (!Object.hasOwn(declared, name)) return undefined;
	const value = declared[name];
	return value === "local" || value === "readOnly" || value === "judged" || value === "hostExec" ? value : undefined;
}

/** The `mcp:<server>` key for a server. */
export const mcpKey = (server: string): string => `mcp:${server}`;

/** The prefix of the keys reserved for MCP servers, which no tool's own name matches. */
const MCP_KEY_PREFIX = "mcp:";

/** A tool's class declared by its own name, never by a reserved `mcp:<server>` key. */
function ownNameClass(tool: ToolOwner, declared: Readonly<Record<string, unknown>>): ToolClass | undefined {
	return tool.name.startsWith(MCP_KEY_PREFIX) ? undefined : declaredClass(declared, tool.name);
}

/** Whether `name` can name an MCP server: a non-empty string without leading or trailing whitespace. */
const isServerName = (name: unknown): name is string =>
	typeof name === "string" && name.length > 0 && name.trim() === name;

/** The `server` a resource tool's call names, as the call spells it, or undefined when it names none. */
function rawServerArgument(args: unknown): unknown {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return undefined;
	return Object.hasOwn(args, "server") ? (args as Record<string, unknown>).server : undefined;
}

/**
 * The MCP server a `builtin:mcp` tool's call selects, or undefined, whatever the policy declares: for a resource tool
 * the `server` its call names, and for any other the one alias of its namespace. Either must be a server name
 * (`isServerName`), and a namespace without exactly one alias selects nothing.
 */
export function mcpServerOf(tool: ToolOwner, args: unknown): string | undefined {
	if (tool.sourceInfo.path !== MCP_SOURCE_PATH) return undefined;
	if (MCP_RESOURCE_TOOLS.includes(tool.name)) {
		const server = rawServerArgument(args);
		return isServerName(server) ? server : undefined;
	}
	const aliases = tool.namespace?.aliases;
	if (aliases?.length !== 1) return undefined;
	const [alias] = aliases;
	return isServerName(alias) ? alias : undefined;
}

/**
 * A tool's class, or undefined when nothing declares it. A `builtin:mcp` tool must select a server (`mcpServerOf`): a
 * resource tool needs that server's `mcp:<server>` entry and takes its own name's class when it has one, and any other
 * takes its own name's class, or that server's entry when its own name declares nothing. Any other tool is declared by
 * its own name only.
 */
export function toolClassOf(
	tool: ToolOwner,
	declared: Readonly<Record<string, unknown>>,
	args: unknown,
): ToolClass | undefined {
	const own = ownNameClass(tool, declared);
	if (tool.sourceInfo.path !== MCP_SOURCE_PATH) return own;
	const server = mcpServerOf(tool, args);
	if (server === undefined) return undefined;
	const byServer = declaredClass(declared, mcpKey(server));
	if (MCP_RESOURCE_TOOLS.includes(tool.name) && byServer === undefined) return undefined;
	return own ?? byServer;
}

/** Why a `builtin:mcp` tool's call that nothing declares was refused. */
function mcpRefusal(tool: ToolOwner, args: unknown): string {
	if (MCP_RESOURCE_TOOLS.includes(tool.name)) {
		const raw = rawServerArgument(args);
		const named =
			raw === undefined
				? "names none"
				: isServerName(raw)
					? `names ${JSON.stringify(raw)}, which the policy does not declare`
					: `names ${typeof raw === "string" ? JSON.stringify(raw) : "a server that is not a string"}, which is not a server name`;
		return (
			`ikeda refused ${tool.name}: it reaches MCP servers outside the sandbox, so every call must name in server ` +
			`one the user policy declares as mcp:<server>, and this call ${named}. ` +
			"Only the human can declare a tool, in the policy's tools map."
		);
	}
	if (mcpServerOf(tool, args) === undefined)
		return (
			`ikeda refused ${tool.name}: it comes from ${describe(tool)}, and its namespace does not name exactly one MCP ` +
			"server, so the server it reaches cannot be checked. Report this to the user word for word."
		);
	return (
		`ikeda refused ${tool.name}: it comes from ${describe(tool)} and runs outside the sandbox, and the user ` +
		"policy does not declare it. Only the human can declare a tool, in the policy's tools map."
	);
}

/** The ownership verdict for one tool call. A declared class other than `local` goes on to `gate/toolcall.ts`. */
export function decideToolCall(input: {
	toolName: string;
	tools: readonly ToolOwner[];
	isOwn: IsOwn;
	declared: Readonly<Record<string, unknown>>;
	/** The call's arguments, read for the `server` of an MCP resource tool. */
	args?: unknown;
}): Verdict {
	const problems = builtinProblems(input.tools, input.isOwn);
	if (problems.length > 0) return { action: "close", reason: problems.join("; ") };
	const tool = input.tools.find((candidate) => candidate.name === input.toolName);
	if (!tool) return { action: "refuse", reason: `ikeda refused ${input.toolName}: no such tool is registered` };
	if (tool.name === CODEMODE_TOOL && !input.isOwn(tool.sourceInfo.path))
		return {
			action: "refuse",
			reason:
				tool.sourceInfo.path === BUILTIN_CODEMODE_PATH
					? `ikeda refused ${tool.name}: pi's built-in codemode lets scripts call models outside ikeda's checks, ` +
						"and ikeda's own codemode, which does not, should have replaced it."
					: `ikeda refused ${tool.name}: it comes from ${describe(tool)}, and only ikeda's own codemode, which ` +
						"gives scripts no models, is callable.",
		};
	if (input.isOwn(tool.sourceInfo.path) && tool.name !== CODEMODE_TOOL) return { action: "allow" };
	const cls = toolClassOf(tool, input.declared, input.args);
	if (cls === undefined)
		return {
			action: "refuse",
			reason:
				tool.sourceInfo.path === MCP_SOURCE_PATH
					? mcpRefusal(tool, input.args)
					: `ikeda refused ${tool.name}: it comes from ${describe(tool)} and runs outside the sandbox, and the user ` +
						"policy does not declare it. Only the human can declare a tool, in the policy's tools map.",
		};
	if (cls === "local") return { action: "allow" };
	return { action: "classed", toolClass: cls };
}

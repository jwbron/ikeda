// Tool ownership (docs/plan.md P2c `gate/ownership.ts`, design "Tools from other extensions and MCP", F-0.1). Pure: the
// pi adapter hands it `pi.getAllTools()` and ikeda's own extension path.
//
// A built-in name (`bash`, `powershell`, `read`, `write`, `edit`, `grep`, `find`, `ls`) owned by anything but ikeda
// closes the session: a same-named tool from any top-level user or project extension loads ahead of a package and
// wins, and it would run on the host (F-0.1 review). Every other tool ikeda does not own runs in pi's process outside
// the sandbox, so it is refused unless the user policy declares it with a class. `local` passes here, and every other
// class goes on to `gate/toolcall.ts`, which applies the class and the mode (P4).

/** pi 1.7.0's built-in tool names on linux and macos (F-0.1). ikeda registers all eight. */
export const BUILTIN_TOOLS = ["bash", "powershell", "read", "write", "edit", "grep", "find", "ls"] as const;

export type ToolClass = "local" | "readOnly" | "judged" | "hostExec";
export type GateMode = "auto" | "strict" | "sandbox-only";

/** The parts of pi's `ToolInfo` the gate reads. */
export interface ToolOwner {
	name: string;
	sourceInfo: { path: string; source: string };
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

/** The ownership verdict for one tool call. A declared class other than `local` goes on to `gate/toolcall.ts`. */
export function decideToolCall(input: {
	toolName: string;
	tools: readonly ToolOwner[];
	isOwn: IsOwn;
	declared: Readonly<Record<string, unknown>>;
}): Verdict {
	const problems = builtinProblems(input.tools, input.isOwn);
	if (problems.length > 0) return { action: "close", reason: problems.join("; ") };
	const tool = input.tools.find((candidate) => candidate.name === input.toolName);
	if (!tool) return { action: "refuse", reason: `ikeda refused ${input.toolName}: no such tool is registered` };
	if (input.isOwn(tool.sourceInfo.path)) return { action: "allow" };
	const cls = declaredClass(input.declared, tool.name);
	if (cls === undefined)
		return {
			action: "refuse",
			reason:
				`ikeda refused ${tool.name}: it comes from ${describe(tool)} and runs outside the sandbox, and the user ` +
				"policy does not declare it. Only the human can declare a tool, in the policy's tools map.",
		};
	if (cls === "local") return { action: "allow" };
	return { action: "classed", toolClass: cls };
}

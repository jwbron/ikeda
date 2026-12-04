// The ownership gate's verdicts (docs/plan.md P2c `gate/ownership.ts`): a built-in name owned by anything but ikeda
// closes, a tool ikeda does not own is refused unless declared, `local` passes, and every other class goes on to
// `gate/toolcall.ts` (P4). `mcp:<server>` keys match only `builtin:mcp` tools by an exact namespace alias, the MCP
// resource tools always need a declared server, and only ikeda's own `codemode` is callable, once declared (P5, L-130).
import { describe, expect, it } from "vitest";
import {
	BUILTIN_CODEMODE_PATH,
	BUILTIN_TOOLS,
	builtinProblems,
	CODEMODE_TOOL,
	decideToolCall,
	declaredClass,
	MCP_RESOURCE_TOOLS,
	MCP_SOURCE_PATH,
	mcpServerOf,
	type ToolOwner,
} from "../../src/gate/ownership.ts";

const conformance = { tags: ["conformance"] };
const IKEDA = "/opt/ikeda/extensions/ikeda.ts";
const isOwn = (path: string) => path === IKEDA;
const tool = (name: string, path = IKEDA, source = "local"): ToolOwner => ({ name, sourceInfo: { path, source } });
const ikedaTools = BUILTIN_TOOLS.map((name) => tool(name));

const decide = (toolName: string, tools: ToolOwner[], declared: Record<string, unknown> = {}) =>
	decideToolCall({ toolName, tools, isOwn, declared });

describe("built-in names", () => {
	it("are all eight of pi 1.7.0's", () => {
		expect([...BUILTIN_TOOLS].sort()).toEqual(["bash", "edit", "find", "grep", "ls", "powershell", "read", "write"]);
	});

	it("pass when ikeda owns every one present", () => {
		expect(builtinProblems(ikedaTools, isOwn)).toEqual([]);
		expect(builtinProblems([tool("bash")], isOwn)).toEqual([]);
	});

	it("close the session when another extension owns one, whichever tool is called", conformance, () => {
		const tools = [...ikedaTools.filter((t) => t.name !== "read"), tool("read", "/home/u/.pi/agent/extensions/x.ts")];
		expect(builtinProblems(tools, isOwn)).toEqual([
			"the built-in tool read is owned by /home/u/.pi/agent/extensions/x.ts (local), not ikeda",
		]);
		for (const name of ["read", "bash"]) expect(decide(name, tools).action).toBe("close");
	});

	it("close the session when pi's own built-in is still registered", conformance, () => {
		const tools = [
			...ikedaTools.filter((t) => t.name !== "powershell"),
			tool("powershell", "builtin:powershell", "builtin"),
		];
		expect(decide("bash", tools)).toMatchObject({ action: "close", reason: expect.stringContaining("powershell") });
	});
});

describe("other tools", () => {
	const todo = tool("todo", "/home/u/.pi/agent/extensions/todo.ts");
	const tools = [...ikedaTools, todo];

	it("pass when ikeda owns them", () => {
		expect(decide("bash", tools)).toEqual({ action: "allow" });
		expect(decide("sandbox_escalate", [...tools, tool("sandbox_escalate")])).toEqual({ action: "allow" });
	});

	it("are refused when undeclared", conformance, () => {
		expect(decide("todo", tools)).toMatchObject({
			action: "refuse",
			reason: expect.stringContaining("does not declare"),
		});
	});

	it("pass when declared local", conformance, () => {
		expect(decide("todo", tools, { todo: "local" })).toEqual({ action: "allow" });
	});

	it("go on to the class gate when declared readOnly, judged, or hostExec", conformance, () => {
		for (const cls of ["readOnly", "judged", "hostExec"])
			expect(decide("todo", tools, { todo: cls }), cls).toEqual({ action: "classed", toolClass: cls });
	});

	it("are refused when no such tool is registered", () => {
		expect(decide("ghost", tools).action).toBe("refuse");
	});

	it("read only class strings from the tools map, never the budget or inherited names", () => {
		expect(declaredClass({ readOnlyBytes: 65536 }, "readOnlyBytes")).toBeUndefined();
		expect(declaredClass({}, "constructor")).toBeUndefined();
		expect(declaredClass({ x: "local" }, "x")).toBe("local");
		expect(declaredClass({ x: "admin" }, "x")).toBeUndefined();
	});
});

const mcpTool = (name: string, aliases?: string[]): ToolOwner => ({
	name,
	sourceInfo: { path: MCP_SOURCE_PATH, source: "builtin" },
	...(aliases === undefined ? {} : { namespace: { name: `mcp__${aliases[0] ?? "x"}`, aliases } }),
});
const call = (tool: ToolOwner, declared: Record<string, unknown>, args: unknown = {}) =>
	decideToolCall({ toolName: tool.name, tools: [...ikedaTools, tool], isOwn, declared, args });

describe("mcp:<server> keys", () => {
	it("never match a tool by its own name, whoever registers it", conformance, () => {
		const declared = { "mcp:docs": "local" };
		const thirdParty = tool("mcp:docs", "/home/u/.pi/agent/extensions/x.ts");
		expect(call(thirdParty, declared).action).toBe("refuse");
		// Not even pi's MCP extension's: only a namespace alias names a server.
		expect(call(mcpTool("mcp:docs"), declared).action).toBe("refuse");
	});

	it("match a builtin:mcp tool only by an exact alias of its namespace", conformance, () => {
		expect(call(mcpTool("mcp__docs__search", ["docs"]), { "mcp:docs": "readOnly" })).toEqual({
			action: "classed",
			toolClass: "readOnly",
		});
		// The namespace name pi-mcp spells (`mcp__my_docs` for `my-docs`) is not an alias.
		const byName: ToolOwner = { ...mcpTool("mcp__my_docs__x"), namespace: { name: "mcp__my_docs" } };
		expect(call(byName, { "mcp:my-docs": "local" }).action).toBe("refuse");
		expect(call(mcpTool("mcp__docs__x", ["Docs"]), { "mcp:docs": "local" }).action).toBe("refuse");
		expect(mcpServerOf(mcpTool("mcp__docs__x", ["docs"]), {})).toBe("docs");
		// Two aliases select no one server.
		const both = mcpTool("mcp__docs__x", ["docs", "wiki"]);
		expect(mcpServerOf(both, {})).toBeUndefined();
		expect(call(both, { "mcp:docs": "local", "mcp:wiki": "local" }).action).toBe("refuse");
	});
});

describe("a builtin:mcp tool declared by its own name", () => {
	it("selects its server by its one alias, whatever the policy declares", conformance, () => {
		const search = mcpTool("mcp__docs__search", ["docs"]);
		expect(mcpServerOf(search, {})).toBe("docs");
		expect(call(search, { mcp__docs__search: "readOnly" })).toEqual({ action: "classed", toolClass: "readOnly" });
		// Its own name's class wins over the server's entry.
		expect(call(search, { mcp__docs__search: "judged", "mcp:docs": "local" })).toEqual({
			action: "classed",
			toolClass: "judged",
		});
	});

	it("is refused when its namespace does not hold exactly one server name", conformance, () => {
		const declared = { mcp__docs__search: "readOnly" };
		for (const aliases of [undefined, [], ["docs", "wiki"], ["docs", "docs"], [""], [" docs"], ["docs\t"]]) {
			const search = mcpTool("mcp__docs__search", aliases);
			expect(mcpServerOf(search, {}), JSON.stringify(aliases)).toBeUndefined();
			expect(call(search, declared), JSON.stringify(aliases)).toMatchObject({
				action: "refuse",
				reason: expect.stringContaining("does not name exactly one MCP server"),
			});
		}
	});
});

describe("the MCP resource tools", () => {
	it("always need a non-blank server the policy declares as mcp:<server>", conformance, () => {
		for (const name of MCP_RESOURCE_TOOLS) {
			const resource = mcpTool(name);
			const declared = { [name]: "local", "mcp:docs": "readOnly" };
			expect(call(resource, declared, { server: "docs" }), name).toEqual({ action: "allow" });
			expect(call(resource, { "mcp:docs": "readOnly" }, { server: "docs" }), name).toEqual({
				action: "classed",
				toolClass: "readOnly",
			});
			for (const args of [{}, { server: "" }, { server: "   " }, { server: "wiki" }, { server: ["docs"] }])
				expect(call(resource, declared, args).action, `${name} ${JSON.stringify(args)}`).toBe("refuse");
			expect(mcpServerOf(resource, { server: "  " })).toBeUndefined();
		}
	});

	it("refuse a server with leading or trailing whitespace before any policy lookup", conformance, () => {
		for (const name of MCP_RESOURCE_TOOLS) {
			const resource = mcpTool(name);
			// Even a policy entry spelled with the same padding does not match it.
			const declared = { "mcp: docs": "local", "mcp:docs\t": "local", "mcp:docs": "local" };
			for (const server of [" docs", "docs\t", " docs "]) {
				expect(mcpServerOf(resource, { server }), `${name} ${JSON.stringify(server)}`).toBeUndefined();
				expect(call(resource, declared, { server }), `${name} ${JSON.stringify(server)}`).toMatchObject({
					action: "refuse",
					reason: expect.stringContaining("which is not a server name"),
				});
			}
			expect(call(resource, declared, { server: "docs" }), name).toEqual({ action: "allow" });
		}
	});
});

describe("codemode", () => {
	it("is callable only as ikeda's own, once declared", conformance, () => {
		const declared = { codemode: "local" };
		expect(call(tool(CODEMODE_TOOL), declared)).toEqual({ action: "allow" });
		expect(call(tool(CODEMODE_TOOL), {}).action).toBe("refuse");
		const thirdParty = tool(CODEMODE_TOOL, "/home/u/.pi/agent/extensions/codemode.ts");
		expect(call(thirdParty, declared)).toMatchObject({
			action: "refuse",
			reason: expect.stringContaining("only ikeda's own codemode"),
		});
		expect(call(tool(CODEMODE_TOOL, BUILTIN_CODEMODE_PATH, "builtin"), declared).action).toBe("refuse");
	});
});

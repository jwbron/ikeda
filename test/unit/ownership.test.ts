// The ownership gate's verdicts (docs/plan.md P2c `gate/ownership.ts`): a built-in name owned by anything but ikeda
// closes, a tool ikeda does not own is refused unless declared, and until P4 and P5 only `local` passes.
import { describe, expect, it } from "vitest";
import {
	BUILTIN_TOOLS,
	builtinProblems,
	decideToolCall,
	declaredClass,
	type ToolOwner,
} from "../../src/gate/ownership.ts";

const conformance = { tags: ["conformance"] };
const IKEDA = "/opt/ikeda/extensions/ikeda.ts";
const isOwn = (path: string) => path === IKEDA;
const tool = (name: string, path = IKEDA, source = "local"): ToolOwner => ({ name, sourceInfo: { path, source } });
const ikedaTools = BUILTIN_TOOLS.map((name) => tool(name));

const decide = (toolName: string, tools: ToolOwner[], declared: Record<string, unknown> = {}, mode = "auto" as const) =>
	decideToolCall({ toolName, tools, isOwn, declared, mode });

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

	it("are refused when declared readOnly, judged, or hostExec, until P4 and P5", conformance, () => {
		for (const cls of ["readOnly", "judged", "hostExec"]) {
			const verdict = decide("todo", tools, { todo: cls });
			expect(verdict.action, cls).toBe("refuse");
			expect(verdict).toMatchObject({ reason: expect.stringContaining(`declared ${cls}`) });
		}
	});

	it("say that sandbox-only mode denies them", conformance, () => {
		expect(
			decideToolCall({ toolName: "todo", tools, isOwn, declared: { todo: "judged" }, mode: "sandbox-only" }),
		).toMatchObject({
			action: "refuse",
			reason: expect.stringContaining("sandbox-only mode denies"),
		});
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

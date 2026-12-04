// The foreign-tool gate (docs/plan.md P4 `gate/toolcall.ts`): `local` passes, `readOnly` passes within its per-tool
// budget and is judged past it (and charged once allowed), `judged` is judged on every call, `hostExec` goes to the human in every mode, and a
// judged call follows the mode (`auto` the judge, `strict` the human, `sandbox-only` a refusal without a model call).
import { describe, expect, it } from "vitest";
import { BUILTIN_TOOLS, type ToolOwner } from "../../src/gate/ownership.ts";
import {
	argumentBytes,
	decideForeignToolCall,
	judgedInMode,
	readOnlyBudgetKey,
	type ToolCallInput,
} from "../../src/gate/toolcall.ts";

const conformance = { tags: ["conformance"] };
const IKEDA = "/opt/ikeda/extensions/ikeda.ts";
const isOwn = (path: string) => path === IKEDA;
const tool = (name: string, path = IKEDA): ToolOwner => ({ name, sourceInfo: { path, source: "local" } });
const tools = [...BUILTIN_TOOLS.map((name) => tool(name)), tool("search", "/ext/search.ts")];

const decide = (over: Partial<ToolCallInput> & { declared: Record<string, unknown> }) =>
	decideForeignToolCall({ toolName: "search", tools, isOwn, mode: "auto", args: {}, usedBytes: 0, ...over });

describe("the class of a foreign tool", () => {
	it("lets ikeda's own tools and local tools pass", conformance, () => {
		expect(decide({ toolName: "bash", declared: {} })).toEqual({ action: "allow" });
		expect(decide({ declared: { search: "local" } })).toEqual({ action: "allow" });
	});

	it("refuses an undeclared tool and closes on a foreign built-in", conformance, () => {
		expect(decide({ declared: {} })).toMatchObject({ action: "refuse" });
		expect(
			decideForeignToolCall({
				toolName: "bash",
				tools: [...tools.filter((t) => t.name !== "read"), tool("read", "/ext/read.ts")],
				isOwn,
				declared: {},
				mode: "auto",
				args: {},
				usedBytes: 0,
			}),
		).toMatchObject({ action: "close" });
	});

	it("charges a readOnly call within its budget, the call's bytes to the tool's tree counter", conformance, () => {
		const args = { query: "pi extensions" };
		const bytes = argumentBytes(args);
		expect(bytes).toBe(Buffer.byteLength(JSON.stringify(args)));
		expect(decide({ declared: { search: "readOnly", readOnlyBytes: 100 }, args, usedBytes: 100 - bytes })).toEqual({
			action: "charge",
			key: readOnlyBudgetKey("search"),
			bytes,
		});
		expect(readOnlyBudgetKey("web_search")).toBe("budgets.tool:web_search");
	});

	it("judges a readOnly call past its budget, as an off-machine write, carrying its charge", conformance, () => {
		const args = { query: "pi extensions" };
		const bytes = argumentBytes(args);
		expect(decide({ declared: { search: "readOnly", readOnlyBytes: 100 }, args, usedBytes: 101 - bytes })).toEqual({
			action: "judge",
			toolClass: "readOnly",
			offMachineWrite: true,
			charge: { key: readOnlyBudgetKey("search"), bytes },
		});
		expect(decide({ declared: { search: "readOnly" }, args })).toMatchObject({ action: "judge" });
		expect(decide({ declared: { search: "readOnly", readOnlyBytes: 100 }, args, usedBytes: Number.NaN })).toMatchObject(
			{ action: "judge" },
		);
	});

	it("counts multi-byte arguments in UTF-8 bytes, and arguments JSON cannot hold as over budget", () => {
		expect(argumentBytes({ q: "é" })).toBe(Buffer.byteLength('{"q":"é"}'));
		const cycle: Record<string, unknown> = {};
		cycle.self = cycle;
		expect(argumentBytes(cycle)).toBe(Number.POSITIVE_INFINITY);
		expect(argumentBytes({ n: 1n } as never)).toBe(Number.POSITIVE_INFINITY);
		expect(decide({ declared: { search: "readOnly", readOnlyBytes: 1e9 }, args: cycle })).toMatchObject({
			action: "judge",
		});
	});

	it("judges a judged tool on every call", conformance, () => {
		expect(decide({ declared: { search: "judged" }, usedBytes: 0 })).toEqual({
			action: "judge",
			toolClass: "judged",
			offMachineWrite: true,
		});
	});

	it("sends a hostExec tool to the human in every mode", conformance, () => {
		for (const mode of ["auto", "strict", "sandbox-only"] as const)
			expect(decide({ declared: { search: "hostExec" }, mode }), mode).toEqual({
				action: "human",
				trigger: "hostExec-tool",
				toolClass: "hostExec",
			});
	});
});

describe("a judged call in each mode", () => {
	it("goes to the judge in auto, the human in strict, and is refused in sandbox-only", conformance, () => {
		expect(judgedInMode("search", "judged", "auto")).toEqual({
			action: "judge",
			toolClass: "judged",
			offMachineWrite: true,
		});
		expect(judgedInMode("search", "judged", "strict")).toEqual({
			action: "human",
			trigger: "strict-mode",
			toolClass: "judged",
		});
		expect(judgedInMode("search", "readOnly", "sandbox-only")).toMatchObject({
			action: "refuse",
			reason: expect.stringContaining("sandbox-only mode denies every judged action"),
		});
	});

	it("charges a readOnly call allowed past its budget, so a smaller call after it is judged too", conformance, () => {
		const declared = { search: "readOnly", readOnlyBytes: 40 };
		const big = { q: "b".repeat(50) };
		const small = { q: "s" };
		const first = decide({ declared, args: big, usedBytes: 0 });
		expect(first).toMatchObject({ action: "judge", charge: { bytes: argumentBytes(big) } });
		// The caller charged the judged call once it was allowed: the smaller call no longer fits.
		const used = first.action === "judge" ? (first.charge?.bytes ?? 0) : 0;
		expect(decide({ declared, args: small, usedBytes: used })).toMatchObject({ action: "judge" });
		// Without that charge the smaller call would have passed unjudged.
		expect(decide({ declared, args: small, usedBytes: 0 })).toMatchObject({ action: "charge" });
		expect(decide({ declared, args: big, mode: "strict" })).toMatchObject({
			action: "human",
			trigger: "strict-mode",
			charge: { key: readOnlyBudgetKey("search"), bytes: argumentBytes(big) },
		});
		expect(decide({ declared, args: big, mode: "sandbox-only" })).not.toHaveProperty("charge");
	});

	it("leaves a readOnly call within budget alone in strict and sandbox-only", () => {
		for (const mode of ["strict", "sandbox-only"] as const)
			expect(decide({ declared: { search: "readOnly", readOnlyBytes: 100 }, mode }), mode).toMatchObject({
				action: "charge",
			});
		expect(decide({ declared: { search: "judged" }, mode: "sandbox-only" })).toMatchObject({ action: "refuse" });
		expect(decide({ declared: { search: "judged" }, mode: "strict" })).toMatchObject({
			action: "human",
			trigger: "strict-mode",
		});
	});
});

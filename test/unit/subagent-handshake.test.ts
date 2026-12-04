// The parent's side of a child pi (docs/plan.md P8 `subagent/handshake.ts`, design "Subagents", F-0.17): splitting the
// child's JSON lines on `\n` only, matching the handshake entry by its value before any model or tool event, the
// per-child caps on turns, tool calls, wall-clock time, and spend, the fixed rpc argument list with no task, the task's
// prompt command, a dialog's cancel and a refused prompt, and the canary digest.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	buildChildArgs,
	CHILD_FIXED_ARGS,
	ChildBudgetTracker,
	canaryDigest,
	childTaskCommand,
	dialogCancel,
	HANDSHAKE_ENTRY,
	HandshakeTracker,
	JUDGE_USAGE_ENTRY,
	promptRefusal,
	splitJsonlLines,
} from "../../src/subagent/handshake.ts";

const conformance = { tags: ["conformance"] };

const NONCE = "a".repeat(64);
const handshake = (nonce: string, customType = HANDSHAKE_ENTRY) => ({
	type: "entry_appended",
	entry: { type: "custom", customType, data: { nonce }, id: "e1", parentId: null, timestamp: "t" },
});
const session = { type: "session", version: 3, id: "s", timestamp: "t", cwd: "/w" };

describe("splitJsonlLines", () => {
	it("splits complete lines on \\n and keeps the unfinished rest", () => {
		expect(splitJsonlLines('{"a":1}\n{"b":2}\n{"c"')).toEqual({ lines: ['{"a":1}', '{"b":2}'], remainder: '{"c"' });
		expect(splitJsonlLines("")).toEqual({ lines: [], remainder: "" });
		expect(splitJsonlLines("x\n")).toEqual({ lines: ["x"], remainder: "" });
	});

	it("never splits on U+2028 or U+2029, which JSON strings may hold raw", conformance, () => {
		const line = JSON.stringify({ text: "one\u2028two\u2029three" });
		expect(line).toContain("\u2028");
		const { lines, remainder } = splitJsonlLines(`${line}\n`);
		expect(lines).toEqual([line]);
		expect(remainder).toBe("");
		expect(JSON.parse(lines[0] ?? "")).toEqual({ text: "one\u2028two\u2029three" });
		expect(splitJsonlLines("a\u2028b").remainder).toBe("a\u2028b");
	});

	it("drops empty lines and keeps a carriage return as part of its line", () => {
		expect(splitJsonlLines("\n\nx\r\n\n").lines).toEqual(["x\r"]);
	});
});

describe("HandshakeTracker", () => {
	it("passes once the entry with the expected value arrives before agent_start", conformance, () => {
		const tracker = new HandshakeTracker(NONCE);
		expect(tracker.observe(session)).toEqual({ status: "waiting" });
		expect(tracker.observe(handshake(NONCE))).toEqual({ status: "ok" });
		expect(tracker.observe({ type: "agent_start" })).toEqual({ status: "ok" });
		expect(tracker.observe({ type: "turn_start" })).toEqual({ status: "ok" });
	});

	it("fails at agent_start without the handshake", conformance, () => {
		const tracker = new HandshakeTracker(NONCE);
		tracker.observe(session);
		expect(tracker.observe({ type: "agent_start" })).toEqual({
			status: "failed",
			reason: "missing handshake before agent_start",
		});
		// The failure stays, a late handshake included.
		expect(tracker.observe(handshake(NONCE))).toEqual({
			status: "failed",
			reason: "missing handshake before agent_start",
		});
	});

	it.each([
		"turn_start",
		"message_start",
		"message_update",
		"message_end",
		"tool_execution_start",
		"tool_execution_end",
		"turn_end",
		"agent_end",
		"auto_retry_start",
		"compaction_start",
		"something_new",
	])("fails at %s before the handshake", conformance, (type) => {
		const tracker = new HandshakeTracker(NONCE);
		expect(tracker.observe({ type })).toEqual({ status: "failed", reason: `missing handshake before ${type}` });
	});

	it("matches by value: another extension's entries, and a handshake with the wrong value, do not count", () => {
		const tracker = new HandshakeTracker(NONCE);
		tracker.observe(session);
		const other = {
			type: "entry_appended",
			entry: { type: "custom", customType: "someone-else", data: { nonce: NONCE } },
		};
		expect(tracker.observe(other)).toEqual({ status: "waiting" });
		expect(tracker.observe(handshake("b".repeat(64)))).toEqual({ status: "waiting" });
		expect(
			tracker.observe({
				type: "entry_appended",
				entry: { type: "custom_message", customType: HANDSHAKE_ENTRY, data: { nonce: NONCE } },
			}),
		).toEqual({ status: "waiting" });
		expect(tracker.observe({ type: "agent_start" }).status).toBe("failed");
	});

	it("accepts the handshake after another extension's entry (not only by position)", conformance, () => {
		const tracker = new HandshakeTracker(NONCE);
		tracker.observe(session);
		tracker.observe({
			type: "entry_appended",
			entry: { type: "custom", customType: "project-extension-ran", data: {} },
		});
		expect(tracker.observe(handshake(NONCE))).toEqual({ status: "ok" });
		expect(tracker.observe({ type: "agent_start" })).toEqual({ status: "ok" });
	});

	it("lets an extension's UI request or error in rpc mode come before the handshake, and nothing pi answers to a command", () => {
		const tracker = new HandshakeTracker(NONCE);
		expect(tracker.observe({ type: "extension_ui_request", id: "u1", method: "setStatus" })).toEqual({
			status: "waiting",
		});
		expect(tracker.observe({ type: "extension_error", extensionPath: "/x.ts", error: "boom" })).toEqual({
			status: "waiting",
		});
		expect(tracker.observe({ type: "response", command: "prompt", success: true })).toEqual({
			status: "failed",
			reason: "missing handshake before response",
		});
	});

	it("fails on a line that is not an event", () => {
		for (const event of [null, 3, "agent_start", {}, { type: 1 }, []]) {
			const tracker = new HandshakeTracker(NONCE);
			expect(tracker.observe(event)).toEqual({ status: "failed", reason: "malformed event before the handshake" });
		}
	});

	it("refuses an empty expected value", () => {
		expect(() => new HandshakeTracker("")).toThrow(/handshake value/);
	});
});

describe("ChildBudgetTracker", () => {
	const limits = { maxTurns: 2, maxToolCalls: 3, maxWallMs: 60_000, maxSpendUsd: 0.5 };
	const assistantEnd = (total: number) => ({
		type: "message_end",
		message: { role: "assistant", usage: { cost: { total } } },
	});

	it("stops a child at the turn past its cap", conformance, () => {
		const budget = new ChildBudgetTracker(limits, 0);
		expect(budget.observe({ type: "turn_start" }, 1)).toEqual({ exceeded: false });
		expect(budget.observe({ type: "turn_start" }, 2)).toEqual({ exceeded: false });
		expect(budget.observe({ type: "turn_start" }, 3)).toEqual({
			exceeded: true,
			reason: "the child passed its cap of 2 turns",
		});
		// It stays exceeded.
		expect(budget.observe({ type: "agent_end" }, 4).exceeded).toBe(true);
	});

	it("stops a child at the tool call past its cap", () => {
		const budget = new ChildBudgetTracker(limits, 0);
		for (let call = 0; call < 3; call++)
			expect(budget.observe({ type: "tool_execution_start", toolCallId: `t${call}` }, 1).exceeded).toBe(false);
		expect(budget.observe({ type: "tool_execution_start", toolCallId: "t3" }, 1)).toEqual({
			exceeded: true,
			reason: "the child passed its cap of 3 tool calls",
		});
	});

	it("stops a child at its wall-clock cap, on an event or on a timer check", conformance, () => {
		const budget = new ChildBudgetTracker(limits, 1000);
		expect(budget.check(60_999)).toEqual({ exceeded: false });
		expect(budget.check(61_000)).toEqual({
			exceeded: true,
			reason: "the child reached its wall-clock cap of 60000 ms",
		});
		const other = new ChildBudgetTracker(limits, 0);
		expect(other.observe({ type: "message_update" }, 60_000).exceeded).toBe(true);
	});

	it("stops a child once its model spend reaches the cap", () => {
		const budget = new ChildBudgetTracker(limits, 0);
		expect(budget.observe(assistantEnd(0.2), 1)).toEqual({ exceeded: false });
		expect(budget.observe({ type: "message_end", message: { role: "user" } }, 1)).toEqual({ exceeded: false });
		expect(budget.observe(assistantEnd(0.3), 2)).toEqual({
			exceeded: true,
			reason: "the child reached its model spend cap of $0.5",
		});
		expect(budget.usage(2)).toEqual({ turns: 0, toolCalls: 0, spendUsd: 0.5, elapsedMs: 2 });
	});

	const judgeUsage = (data: unknown) => ({
		type: "entry_appended",
		entry: { type: "custom", customType: JUDGE_USAGE_ENTRY, data, id: "j1", parentId: null, timestamp: "t" },
	});

	it("counts the child's judge model calls toward its spend cap", conformance, () => {
		const budget = new ChildBudgetTracker(limits, 0);
		expect(budget.observe(assistantEnd(0.2), 1)).toEqual({ exceeded: false });
		expect(budget.observe(judgeUsage({ costUsd: 0.1 }), 2)).toEqual({ exceeded: false });
		expect(budget.usage(2).spendUsd).toBeCloseTo(0.3);
		// Another entry type is not spend.
		expect(budget.observe(handshake(NONCE), 3)).toEqual({ exceeded: false });
		expect(budget.observe(judgeUsage({ costUsd: 0.2 }), 4)).toEqual({
			exceeded: true,
			reason: "the child reached its model spend cap of $0.5",
		});
	});

	it.each([
		["NaN", { costUsd: Number.NaN }, "costUsd is NaN"],
		["-0.1", { costUsd: -0.1 }, "costUsd is -0.1"],
		["Infinity", { costUsd: Number.POSITIVE_INFINITY }, "costUsd is Infinity"],
		["a string", { costUsd: "0.1" }, "carries no costUsd"],
		["missing", {}, "carries no costUsd"],
		["no data", undefined, "carries no costUsd"],
	])("stops a child whose judge usage cost is %s, never counting it as 0", conformance, (_what, data, why) => {
		const budget = new ChildBudgetTracker(limits, 0);
		const verdict = budget.observe(judgeUsage(data), 1);
		expect(verdict).toEqual({ exceeded: true, reason: expect.stringContaining("invalid budget accounting: ") });
		expect(verdict.exceeded && verdict.reason).toContain(why);
		expect(budget.observe(judgeUsage({ costUsd: 0 }), 2)).toEqual(verdict);
	});

	it.each([
		["NaN", { usage: { cost: { total: Number.NaN } } }, "usage.cost.total is NaN"],
		["-1", { usage: { cost: { total: -1 } } }, "usage.cost.total is -1"],
		["Infinity", { usage: { cost: { total: Number.POSITIVE_INFINITY } } }, "usage.cost.total is Infinity"],
		["a string", { usage: { cost: { total: "1" } } }, "carries no usage.cost.total"],
		["a missing cost", { usage: { input: 10 } }, "carries no usage.cost.total"],
		["missing usage", {}, "carries no usage.cost.total"],
	])("stops a child whose assistant spend is %s, never counting it as 0", conformance, (_what, fields, why) => {
		const budget = new ChildBudgetTracker(limits, 0);
		expect(budget.observe(assistantEnd(0.1), 1)).toEqual({ exceeded: false });
		const verdict = budget.observe({ type: "message_end", message: { role: "assistant", ...fields } }, 2);
		expect(verdict).toEqual({ exceeded: true, reason: expect.stringContaining("invalid budget accounting: ") });
		expect(verdict.exceeded && verdict.reason).toContain(why);
		// It stays exceeded.
		expect(budget.observe(assistantEnd(0), 3)).toEqual(verdict);
		expect(budget.check(4)).toEqual(verdict);
	});

	it.each([
		["NaN", Number.NaN],
		["Infinity", Number.POSITIVE_INFINITY],
	])("stops a child whose start time is %s at its first check", conformance, (_what, startMs) => {
		const budget = new ChildBudgetTracker(limits, startMs);
		expect(budget.check(1)).toEqual({
			exceeded: true,
			reason: `invalid budget accounting: the start time ${String(startMs)} is not a finite number`,
		});
		expect(budget.observe({ type: "turn_start" }, 2).exceeded).toBe(true);
	});

	it.each([
		["NaN", Number.NaN],
		["-Infinity", Number.NEGATIVE_INFINITY],
	])("stops a child sampled at a time of %s, on an event or a timer check", conformance, (_what, now) => {
		const verdict = {
			exceeded: true,
			reason: `invalid budget accounting: the sample time ${String(now)} is not a finite number`,
		};
		expect(new ChildBudgetTracker(limits, 0).check(now)).toEqual(verdict);
		expect(new ChildBudgetTracker(limits, 0).observe({ type: "message_update" }, now)).toEqual(verdict);
	});

	it("refuses limits that are not positive", () => {
		for (const bad of [
			{ ...limits, maxTurns: 0 },
			{ ...limits, maxToolCalls: 1.5 },
			{ ...limits, maxWallMs: -1 },
			{ ...limits, maxSpendUsd: Number.NaN },
		])
			expect(() => new ChildBudgetTracker(bad, 0)).toThrow(/limit/);
	});
});

describe("buildChildArgs", () => {
	it("builds the fixed rpc argument list, which holds no task", conformance, () => {
		expect(buildChildArgs({ tools: ["read", "bash"] })).toEqual([
			"--mode",
			"rpc",
			"--no-session",
			"--no-approve",
			"--no-context-files",
			"--tools",
			"read,bash",
		]);
		expect(CHILD_FIXED_ARGS).toEqual(["--mode", "rpc", "--no-session", "--no-approve", "--no-context-files"]);
		// Neither print mode nor a task: pi waits on its input for the task the parent sends after the handshake.
		expect(CHILD_FIXED_ARGS).not.toContain("-p");
		expect(CHILD_FIXED_ARGS).not.toContain("--");
	});

	it("adds the model, the thinking level, and the system prompt file", () => {
		expect(
			buildChildArgs({
				tools: ["read"],
				model: "anthropic/claude-x",
				thinking: "high",
				appendSystemPromptFile: "/var/tmp/ikeda-1/pi.x/children/c1/system.md",
			}),
		).toEqual([
			...CHILD_FIXED_ARGS,
			"--tools",
			"read",
			"--model",
			"anthropic/claude-x",
			"--thinking",
			"high",
			"--append-system-prompt",
			"/var/tmp/ikeda-1/pi.x/children/c1/system.md",
		]);
	});

	it("refuses an empty tool list and bad tool names", () => {
		expect(() => buildChildArgs({ tools: [] })).toThrow(/at least one tool/);
		for (const tool of ["", "a,b", "-x", "--approve", "a b", "a\nb"])
			expect(() => buildChildArgs({ tools: [tool] })).toThrow(/tool name/);
	});

	it("refuses a system prompt that is not an absolute path ikeda wrote", conformance, () => {
		for (const file of ["system.md", "./x", "/a/../b", "/a\nb", "-x", ""])
			expect(() => buildChildArgs({ tools: ["read"], appendSystemPromptFile: file })).toThrow(/appendSystemPromptFile/);
	});

	it("refuses a model or thinking level that is not one, and a field it does not know, a task included", () => {
		expect(() => buildChildArgs({ tools: ["read"], model: "--approve" })).toThrow(/model/);
		expect(() => buildChildArgs({ tools: ["read"], model: "a b" })).toThrow(/model/);
		expect(() => buildChildArgs({ tools: ["read"], thinking: "huge" })).toThrow(/thinking/);
		for (const extra of [{ approve: true }, { task: "t" }]) {
			const withExtra = { tools: ["read"], ...extra } as unknown as Parameters<typeof buildChildArgs>[0];
			expect(() => buildChildArgs(withExtra)).toThrow(/unknown/);
		}
	});
});

describe("childTaskCommand", () => {
	it("is pi's rpc prompt command with the task, on one line", conformance, () => {
		const line = childTaskCommand("fix the bug\n\tcarefully \u2028 now");
		expect(line.endsWith("\n")).toBe(true);
		expect(splitJsonlLines(line)).toEqual({ lines: [line.slice(0, -1)], remainder: "" });
		expect(JSON.parse(line)).toEqual({ type: "prompt", message: "fix the bug\n\tcarefully \u2028 now" });
	});

	it("refuses an empty task, a task starting with @, and control characters", conformance, () => {
		expect(() => childTaskCommand("@/home/u/.ssh/id_rsa")).toThrow(/@/);
		expect(() => childTaskCommand("  @secret")).toThrow(/@/);
		expect(() => childTaskCommand("")).toThrow(/task/);
		expect(() => childTaskCommand(" \n ")).toThrow(/empty/);
		expect(() => childTaskCommand("a\u0000b")).toThrow(/control/);
		expect(() => childTaskCommand("a\u001bb")).toThrow(/control/);
		expect(() => childTaskCommand("a\rb")).toThrow(/control/);
	});
});

describe("dialogCancel and promptRefusal", () => {
	it("cancels every dialog a child asks for, and nothing else", conformance, () => {
		for (const method of ["select", "confirm", "input", "editor"])
			expect(JSON.parse(dialogCancel({ type: "extension_ui_request", id: "d1", method }) ?? "null")).toEqual({
				type: "extension_ui_response",
				id: "d1",
				cancelled: true,
			});
		for (const event of [
			{ type: "extension_ui_request", id: "n1", method: "notify", message: "hi" },
			{ type: "extension_ui_request", id: "s1", method: "setStatus" },
			{ type: "extension_ui_request", method: "confirm" },
			{ type: "agent_start" },
			"confirm",
		])
			expect(dialogCancel(event)).toBeUndefined();
	});

	it("reads pi's refusal of the task's prompt command, and nothing else", () => {
		expect(promptRefusal({ type: "response", command: "prompt", success: false, error: "No model" })).toBe("No model");
		expect(promptRefusal({ type: "response", command: "prompt", success: false })).toBe("no reason given");
		expect(promptRefusal({ type: "response", command: "prompt", success: true })).toBeUndefined();
		expect(promptRefusal({ type: "response", command: "abort", success: false, error: "x" })).toBeUndefined();
		expect(promptRefusal({ type: "agent_end" })).toBeUndefined();
	});
});

describe("canaryDigest", () => {
	const parts = {
		piHash: "1".repeat(64),
		srtHash: "2".repeat(64),
		extensionHash: "3".repeat(64),
		helpersHash: "5".repeat(64),
		policyHash: "4".repeat(64),
	};

	it("is a deterministic sha256 of all five parts", () => {
		const digest = canaryDigest(parts);
		expect(digest).toMatch(/^[0-9a-f]{64}$/);
		expect(canaryDigest({ ...parts })).toBe(digest);
		const expected = createHash("sha256")
			.update(
				`ikeda-canary-v2\npi ${parts.piHash}\nsrt ${parts.srtHash}\nextension ${parts.extensionHash}\nhelpers ${parts.helpersHash}\npolicy ${parts.policyHash}\n`,
			)
			.digest("hex");
		expect(digest).toBe(expected);
	});

	it("changes when any one part changes", conformance, () => {
		const digest = canaryDigest(parts);
		for (const key of Object.keys(parts) as (keyof typeof parts)[])
			expect(canaryDigest({ ...parts, [key]: "f".repeat(64) })).not.toBe(digest);
	});

	it("uses an injected hash", () => {
		expect(canaryDigest(parts, () => "e".repeat(64))).toBe("e".repeat(64));
	});

	it("refuses a part that is not a sha256 hex digest", () => {
		expect(() => canaryDigest({ ...parts, srtHash: "abc" })).toThrow(/srtHash/);
		expect(() => canaryDigest({ ...parts, policyHash: "G".repeat(64) })).toThrow(/policyHash/);
		expect(() => canaryDigest({ ...parts, helpersHash: "" })).toThrow(/helpersHash/);
	});
});

// The `subagent` tool's runner (docs/plan.md P8 `subagent/tool.ts`, design "Subagents") over a fake spawn: the depth,
// concurrency, and child refusals, each child's tree token issued, attached to its pid at once and revoked after, its
// environment and arguments, the handshake enforced before any model call and within its timeout, the task sent on its
// input only once the handshake is in and its input ended once its run settled, every dialog it asks for cancelled, a
// task pi refused, the per-child caps,
// a child's close report carried in the result, the system prompt file, a writer child's worktree saved and removed
// while no child is live, `killAll`, and output split on `\n` only.
import { describe, expect, it } from "vitest";
import { buildChildArgs, CHILD_CLOSED_ENTRY, childTaskCommand } from "../../src/subagent/handshake.ts";
import {
	type ChildResult,
	type ChildWorktreeHandle,
	formatResults,
	type SalvageOutcome,
	SubagentRefusal,
	SubagentRunner,
	type SubagentRunnerDeps,
} from "../../src/subagent/tool.ts";
import { FakeChild } from "../fixtures/fake-subagent.ts";

const conformance = { tags: ["conformance"] };

interface Fixture {
	deps: SubagentRunnerDeps;
	runner: SubagentRunner;
	children: FakeChild[];
	/** Resolves with the next child once spawned. */
	nextChild(): Promise<FakeChild>;
	calls: string[];
	prompts: Map<string, string>;
	salvage: { outcome: SalvageOutcome };
	setNow(ms: number): void;
	policy: { maxDepth: number; maxConcurrent: number };
}

function fixture(over: Partial<SubagentRunnerDeps> = {}): Fixture {
	const children: FakeChild[] = [];
	const waiting: Array<(child: FakeChild) => void> = [];
	/** How many children `nextChild` handed out. */
	let taken = 0;
	const calls: string[] = [];
	const prompts = new Map<string, string>();
	const salvage: { outcome: SalvageOutcome } = {
		outcome: { salvaged: false, message: "no uncommitted changes to salvage" },
	};
	let now = 1000;
	let pid = 4000;
	let hex = 0;
	const policy = { maxDepth: 2, maxConcurrent: 4 };
	const deps: SubagentRunnerDeps = {
		depth: 0,
		isChild: false,
		policy: () => policy,
		tokens: () => ({
			issue: (childId) => {
				calls.push(`issue ${childId}`);
				return `token-${childId}`;
			},
			attach: (token, attached) => {
				calls.push(`attach ${token} ${attached}`);
			},
			revoke: (childId) => {
				calls.push(`revoke ${childId}`);
			},
			socketPath: "/var/tmp/ikeda-1/pi.x/ikeda-tree-root/tree.sock",
		}),
		launcher: { command: "/ikeda/launcher/ikeda-pi.sh", args: ["--launcher-arg"] },
		launcherProblem: async (command) => {
			calls.push(`check ${command}`);
			return undefined;
		},
		spawn: (spec) => {
			const child = new FakeChild(spec, ++pid);
			calls.push(`spawn ${child.pid}`);
			children.push(child);
			const wake = waiting.shift();
			if (wake) taken = Math.max(taken, children.length);
			if (wake) queueMicrotask(() => wake(child));
			return child;
		},
		env: () => ({
			PATH: "/usr/bin:/bin",
			HOME: "/home/u",
			IKEDA_LAUNCH_NONCE: "left-behind",
			IKEDA_TREE_TOKEN: "a-stray-token",
			UNSET: undefined,
		}),
		cwd: () => "/work/repo",
		worktrees: () => ({
			create: async (childId) => {
				calls.push(`create ${childId} (live ${runner.active})`);
				return { worktreePath: `/s/tmp/worktrees/${childId}`, baseOid: "a".repeat(40) };
			},
			salvageAndRemove: async (childId, worktree: ChildWorktreeHandle) => {
				calls.push(`salvage ${childId} ${worktree.worktreePath} (live ${runner.active})`);
				if (salvage.outcome.salvaged) return { ...salvage.outcome, ref: `refs/ikeda/salvage/${childId}` };
				return salvage.outcome;
			},
		}),
		promptFiles: {
			write: (text) => {
				const path = `/var/tmp/ikeda-1/pi.x/ikeda-subagent-${prompts.size}/system-prompt.md`;
				prompts.set(path, text);
				calls.push(`prompt write ${path}`);
				return path;
			},
			remove: (path) => {
				prompts.delete(path);
				calls.push(`prompt remove ${path}`);
			},
		},
		randomHex: (bytes) => (++hex).toString(16).padStart(bytes * 2, "0"),
		now: () => now,
		audit: () => undefined,
		handshakeTimeoutMs: 60_000,
		budgetCheckMs: 5,
		...over,
	};
	const runner = new SubagentRunner(deps);
	return {
		deps,
		runner,
		children,
		calls,
		prompts,
		salvage,
		policy,
		nextChild: () =>
			new Promise((resolve) => {
				const spawned = children[taken++];
				if (spawned) resolve(spawned);
				else waiting.push(resolve);
			}),
		setNow: (ms) => {
			now = ms;
		},
	};
}

const task = (text = "do the task", extra: Record<string, unknown> = {}) => ({ task: text, tools: ["read"], ...extra });

describe("a single subagent", () => {
	it(
		"starts through the launcher with its token attached at once, and returns its final text",
		conformance,
		async () => {
			const f = fixture();
			const run = f.runner.run({ single: task("look around", { model: "mock/m", thinking: "low" }) });
			const child = await f.nextChild();
			// The launcher is checked first, and the token is attached to the pid right after the spawn, before the child
			// wrote anything.
			expect(f.calls).toEqual([
				"check /ikeda/launcher/ikeda-pi.sh",
				`issue sa-0000000000000001`,
				`spawn ${child.pid}`,
				`attach token-sa-0000000000000001 ${child.pid}`,
			]);
			expect(child.spec.command).toBe("/ikeda/launcher/ikeda-pi.sh");
			expect(child.spec.args).toEqual([
				"--launcher-arg",
				...buildChildArgs({ tools: ["read"], model: "mock/m", thinking: "low" }),
			]);
			// The task is on no command line, and goes on the child's input only once its handshake is in.
			expect(child.spec.args.join(" ")).not.toContain("look around");
			expect(child.spec.cwd).toBe("/work/repo");
			expect(child.spec.env).toEqual({
				PATH: "/usr/bin:/bin",
				HOME: "/home/u",
				IKEDA_CHILD_HANDSHAKE: child.nonce,
				IKEDA_TREE_SOCKET: "/var/tmp/ikeda-1/pi.x/ikeda-tree-root/tree.sock",
				IKEDA_TREE_TOKEN: "token-sa-0000000000000001",
				IKEDA_CHILD_DEPTH: "1",
			});
			expect(child.nonce).toMatch(/^[0-9a-f]{48}$/);
			expect(child.input).toEqual([]);
			child.handshake();
			expect(child.input).toEqual([childTaskCommand("look around")]);
			expect(child.inputEnded).toBe(false);
			child.answer("found it");
			// Its run settled, so its input ends, which shuts the child down.
			expect(child.inputEnded).toBe(true);
			child.exit(0);
			expect(await run).toEqual([{ childId: "sa-0000000000000001", ok: true, text: "found it" }]);
			expect(f.calls.at(-1)).toBe("revoke sa-0000000000000001");
			expect(child.killed).toBe(0);
			expect(f.runner.active).toBe(0);
		},
	);

	it("a child at depth 1 starts its children at depth 2", async () => {
		const f = fixture({ depth: 1 });
		const run = f.runner.run({ single: task() });
		const child = await f.nextChild();
		expect(child.spec.env.IKEDA_CHILD_DEPTH).toBe("2");
		child.handshake();
		child.answer("ok");
		child.exit(0);
		await run;
	});

	it("splits the child's output on \\n only, so U+2028 in its answer keeps the event whole", conformance, async () => {
		const f = fixture();
		const run = f.runner.run({ single: task() });
		const child = await f.nextChild();
		child.handshake();
		const line = JSON.stringify({
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "one\u2028two" }],
				stopReason: "stop",
				usage: { cost: { total: 0 } },
			},
		});
		child.write({ type: "agent_start" }, { type: "turn_start" });
		// In two chunks, the cut inside the event.
		child.raw(line.slice(0, 20));
		child.raw(`${line.slice(20)}\n`);
		child.exit(0);
		expect(await run).toEqual([expect.objectContaining({ ok: true, text: "one\u2028two" })]);
	});

	it("writes the system prompt to a private file it names, and removes it once the child ended", async () => {
		const f = fixture();
		const run = f.runner.run({ single: task("t", { systemPrompt: "be brief" }) });
		const child = await f.nextChild();
		const path = "/var/tmp/ikeda-1/pi.x/ikeda-subagent-0/system-prompt.md";
		expect(f.prompts.get(path)).toBe("be brief");
		expect(child.spec.args).toContain(path);
		expect(child.spec.args[child.spec.args.indexOf(path) - 1]).toBe("--append-system-prompt");
		child.handshake();
		child.answer("ok");
		child.exit(0);
		await run;
		expect(f.prompts.size).toBe(0);
		expect(f.calls).toContain(`prompt remove ${path}`);
	});

	it("refuses a task pi would read as a file or a flag before anything starts", async () => {
		const f = fixture();
		const [result] = await f.runner.run({ single: task("@/etc/passwd") });
		expect(result).toMatchObject({ ok: false, text: expect.stringMatching(/did not start: .*starts with @/) });
		expect(f.children).toHaveLength(0);
	});
});

describe("the handshake", () => {
	it("kills a child at agent_start without its handshake, before any model call", conformance, async () => {
		const f = fixture();
		const run = f.runner.run({ single: task() });
		const child = await f.nextChild();
		child.write({ type: "session", version: 3, id: "s", timestamp: "t", cwd: "/w" }, { type: "agent_start" });
		expect(child.killed).toBe(1);
		// A child without ikeda's handshake may not be ikeda, so it gets no grace to run on.
		expect(child.killModes).toEqual(["immediate"]);
		// It never got its task: only a handshake sends one.
		expect(child.input).toEqual([]);
		// Nothing after the kill counts: the answer it might still write is never the result.
		child.answer("i ran anyway");
		const [result] = await run;
		expect(result).toEqual({
			childId: "sa-0000000000000001",
			ok: false,
			text: "subagent sa-0000000000000001 failed: it was killed at once, before any model call: missing handshake before agent_start",
		});
		expect(f.calls.at(-1)).toBe("revoke sa-0000000000000001");
	});

	it("kills a child whose handshake carries another value", conformance, async () => {
		const f = fixture();
		const run = f.runner.run({ single: task() });
		const child = await f.nextChild();
		child.handshake("b".repeat(48));
		child.write({ type: "agent_start" });
		expect(child.killed).toBe(1);
		expect((await run)[0]?.text).toMatch(/missing handshake before agent_start/);
	});

	it("kills a child that records no handshake within the timeout, having sent it no task", conformance, async () => {
		const f = fixture({ handshakeTimeoutMs: 20 });
		const run = f.runner.run({ single: task() });
		const child = await f.nextChild();
		// What pi in rpc mode writes at startup without ikeda: an extension's status, and no handshake.
		child.write({ type: "extension_ui_request", id: "u1", method: "setStatus", statusKey: "x", statusText: "y" });
		const [result] = await run;
		expect(child.killed).toBe(1);
		expect(child.killModes).toEqual(["immediate"]);
		expect(result?.text).toMatch(/killed because it recorded no handshake within 20 ms/);
		// It sat idle with no task, so it could never reach a model.
		expect(child.input).toEqual([]);
	});

	it("sends the task once, after the handshake, even one the child wrote before its spawn returned", async () => {
		const f = fixture({
			spawn: (spec) => {
				const child = new FakeChild(spec, 4100);
				f.children.push(child);
				child.handshake();
				return child;
			},
		});
		const run = f.runner.run({ single: task("early") });
		await new Promise((resolve) => setTimeout(resolve, 0));
		const [child] = f.children;
		if (!child) throw new Error("no child");
		expect(child.input).toEqual([childTaskCommand("early")]);
		child.handshake();
		expect(child.input).toEqual([childTaskCommand("early")]);
		child.answer("ok");
		child.exit(0);
		expect((await run)[0]).toMatchObject({ ok: true, text: "ok" });
	});

	it("cancels every dialog a child asks for, since no human sits behind it", conformance, async () => {
		const f = fixture();
		const run = f.runner.run({ single: task() });
		const child = await f.nextChild();
		child.handshake();
		child.write(
			{ type: "agent_start" },
			{ type: "extension_ui_request", id: "c1", method: "confirm", title: "allow?", message: "x" },
			{ type: "extension_ui_request", id: "n1", method: "notify", message: "fyi" },
			{ type: "extension_ui_request", id: "i1", method: "input", title: "paths?" },
		);
		expect(child.commands.slice(1)).toEqual([
			{ type: "extension_ui_response", id: "c1", cancelled: true },
			{ type: "extension_ui_response", id: "i1", cancelled: true },
		]);
		child.answer("done");
		child.exit(0);
		expect((await run)[0]).toMatchObject({ ok: true });
	});

	it("ends the input of a child whose task pi refused, and fails it with pi's reason", async () => {
		const f = fixture();
		const run = f.runner.run({ single: task() });
		const child = await f.nextChild();
		child.handshake();
		child.write({ type: "response", command: "prompt", success: false, error: "No model selected" });
		expect(child.inputEnded).toBe(true);
		child.exit(0);
		expect((await run)[0]?.text).toBe("subagent sa-0000000000000001 failed: pi refused its task: No model selected");
	});

	it("fails a child that exits without its handshake", async () => {
		const f = fixture();
		const run = f.runner.run({ single: task() });
		const child = await f.nextChild();
		child.write({ type: "session", version: 3, id: "s", timestamp: "t", cwd: "/w" });
		child.exit(0);
		expect((await run)[0]?.text).toMatch(/ended without recording its handshake/);
	});
});

describe("the per-child caps", () => {
	it("stops a child past its turn cap and says why", conformance, async () => {
		const f = fixture();
		const run = f.runner.run({ single: task("t", { maxTurns: 1 }) });
		const child = await f.nextChild();
		child.handshake();
		child.write({ type: "agent_start" }, { type: "turn_start" }, { type: "turn_start" });
		expect(child.killed).toBe(1);
		expect((await run)[0]?.text).toBe(
			"subagent sa-0000000000000001 failed: it was stopped because the child passed its cap of 1 turns",
		);
	});

	it("stops a child at its wall-clock cap between events and says why", conformance, async () => {
		const f = fixture();
		const run = f.runner.run({ single: task("t", { maxWallMs: 5000 }) });
		const child = await f.nextChild();
		child.handshake();
		child.write({ type: "agent_start" });
		f.setNow(1000 + 5000);
		const [result] = await run;
		expect(child.killed).toBe(1);
		expect(result?.text).toMatch(/stopped because the child reached its wall-clock cap of 5000 ms/);
	});

	it("stops a child past its tool-call cap and at its spend cap", async () => {
		const f = fixture();
		const tools = f.runner.run({ single: task("t", { maxToolCalls: 1 }) });
		const first = await f.nextChild();
		first.handshake();
		first.write({ type: "tool_execution_start" }, { type: "tool_execution_start" });
		expect((await tools)[0]?.text).toMatch(/passed its cap of 1 tool calls/);
		const spend = f.runner.run({ single: task("t", { maxSpendUsd: 0.5 }) });
		const second = await f.nextChild();
		second.handshake();
		second.answer("pricey", 0.75);
		expect((await spend)[0]?.text).toMatch(/reached its model spend cap of \$0.5/);
	});
});

describe("a child's close report", () => {
	it("carries an escalating child's report in the result, as a failure", conformance, async () => {
		const f = fixture();
		const run = f.runner.run({ single: task() });
		const child = await f.nextChild();
		child.handshake();
		const report =
			"subagent escalation: the judge denied several actions in a row, and a subagent stops instead of asking";
		child.write(
			{ type: "agent_start" },
			{ type: "entry_appended", entry: { type: "custom", customType: CHILD_CLOSED_ENTRY, data: { reason: report } } },
			{ type: "agent_end" },
		);
		child.exit(0);
		const results = await run;
		expect(results).toEqual([
			{ childId: "sa-0000000000000001", ok: false, text: `subagent sa-0000000000000001 failed: it closed: ${report}` },
		]);
		expect(formatResults(results)).toEqual({
			ok: false,
			text: `subagent sa-0000000000000001 failed: it closed: ${report}`,
		});
	});
});

describe("the limits", () => {
	it("refuses a spawn at or past maxDepth", conformance, async () => {
		const f = fixture({ depth: 2 });
		await expect(f.runner.run({ single: task() })).rejects.toThrow(
			new SubagentRefusal("a subagent at depth 3 is past the policy's subagents.maxDepth of 2"),
		);
		f.policy.maxDepth = 0;
		const root = fixture({ policy: () => ({ maxDepth: 0, maxConcurrent: 4 }) });
		await expect(root.runner.run({ single: task() })).rejects.toThrow(/past the policy's subagents.maxDepth of 0/);
		expect(f.children).toHaveLength(0);
		expect(root.children).toHaveLength(0);
	});

	it("refuses every spawn from a subagent in v0", conformance, async () => {
		const f = fixture({ depth: 1, isChild: true });
		await expect(f.runner.run({ single: task() })).rejects.toThrow(/a subagent cannot start subagents/);
		expect(f.children).toHaveLength(0);
	});

	it("refuses a call past maxConcurrent, across calls, and a parallel call whole", conformance, async () => {
		const f = fixture();
		f.policy.maxConcurrent = 2;
		await expect(f.runner.run({ parallel: [task(), task(), task()] })).rejects.toThrow(
			/3 more subagents would pass the policy's subagents.maxConcurrent of 2, with 0 running/,
		);
		expect(f.children).toHaveLength(0);
		const first = f.runner.run({ parallel: [task("a"), task("b")] });
		const a = await f.nextChild();
		const b = await f.nextChild();
		await expect(f.runner.run({ single: task() })).rejects.toThrow(
			/1 more subagent would pass .* of 2, with 2 running/,
		);
		for (const child of [a, b]) {
			child.handshake();
			child.answer(child.task ?? "");
			child.exit(0);
		}
		expect((await first).map((result) => result.text)).toEqual(["a", "b"]);
		// The places are free again.
		const again = f.runner.run({ single: task() });
		const c = await f.nextChild();
		c.handshake();
		c.answer("c");
		c.exit(0);
		expect((await again)[0]?.ok).toBe(true);
	});

	it("refuses a call that names no mode or more than one", async () => {
		const f = fixture();
		await expect(f.runner.run({})).rejects.toThrow(/exactly one of single, parallel, or chain/);
		await expect(f.runner.run({ single: task(), chain: [task()] })).rejects.toThrow(/exactly one/);
		await expect(f.runner.run({ single: { task: "x", tools: ["read"], extra: 1 } })).rejects.toThrow(/schema/);
	});
});

describe("killAll", () => {
	it("kills every child alive and waits for it, and no child starts after", conformance, async () => {
		const f = fixture();
		const run = f.runner.run({ parallel: [task("a"), task("b")] });
		const a = await f.nextChild();
		const b = await f.nextChild();
		a.handshake();
		b.handshake();
		expect(f.runner.active).toBe(2);
		await f.runner.killAll("the session closed");
		expect([a.killed, b.killed]).toEqual([1, 1]);
		expect(f.runner.active).toBe(0);
		const results = await run;
		expect(results.map((result) => result.text)).toEqual([
			expect.stringMatching(/it was killed because the session closed/),
			expect.stringMatching(/it was killed because the session closed/),
		]);
		await expect(f.runner.run({ single: task() })).rejects.toThrow(
			/every subagent was stopped because the session closed/,
		);
	});

	it("kills a child whose handshake is in gracefully, so its ikeda shuts down first", conformance, async () => {
		const f = fixture();
		const run = f.runner.run({ single: task() });
		const child = await f.nextChild();
		child.handshake();
		await f.runner.killAll("the session closed");
		expect(child.killModes).toEqual(["graceful"]);
		await run;
	});

	it("waits for a killed writer's salvage before it resolves", conformance, async () => {
		let finishSalvage: () => void = () => undefined;
		const order: string[] = [];
		const f = fixture({
			worktrees: () => ({
				create: async (childId) => ({ worktreePath: `/s/tmp/worktrees/${childId}`, baseOid: "a".repeat(40) }),
				salvageAndRemove: async (childId) => {
					order.push(`salvage started ${childId}`);
					await new Promise<void>((resolve) => {
						finishSalvage = resolve;
					});
					order.push(`salvage ended ${childId}`);
					return { salvaged: true, ref: `refs/ikeda/salvage/${childId}`, commitOid: "c".repeat(40) };
				},
			}),
		});
		const run = f.runner.run({ single: task("edit", { writer: true }) });
		const child = await f.nextChild();
		child.handshake();
		const killed = f.runner.killAll("the session closed").then(() => order.push("killAll resolved"));
		while (!order.includes("salvage started sa-0000000000000001"))
			await new Promise((resolve) => setTimeout(resolve, 1));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(order).toEqual(["salvage started sa-0000000000000001"]);
		finishSalvage();
		await killed;
		expect(order).toEqual([
			"salvage started sa-0000000000000001",
			"salvage ended sa-0000000000000001",
			"killAll resolved",
		]);
		expect((await run)[0]?.salvage).toMatch(/^SALVAGED: .*refs\/ikeda\/salvage\/sa-0000000000000001/);
	});

	it("an aborted call kills its child", async () => {
		const f = fixture();
		const controller = new AbortController();
		const run = f.runner.run({ single: task() }, controller.signal);
		const child = await f.nextChild();
		child.handshake();
		controller.abort();
		expect(child.killed).toBe(1);
		expect((await run)[0]?.text).toMatch(/stopped because the call was aborted/);
	});
});

describe("a writer child", () => {
	it("runs in its own worktree, which is saved on its salvage ref and removed once it ended", conformance, async () => {
		const f = fixture();
		f.salvage.outcome = { salvaged: true, ref: "", commitOid: "c".repeat(40) };
		const run = f.runner.run({ single: task("edit", { writer: true }) });
		const child = await f.nextChild();
		expect(child.spec.cwd).toBe("/s/tmp/worktrees/sa-0000000000000001");
		child.handshake();
		child.answer("edited");
		child.exit(0);
		const [result] = await run;
		expect(result).toEqual({
			childId: "sa-0000000000000001",
			ok: true,
			text: "edited",
			salvage: `SALVAGED: subagent sa-0000000000000001's uncommitted work was saved on refs/ikeda/salvage/sa-0000000000000001 (commit ${"c".repeat(40)}), no branch was changed, and its worktree was removed`,
		});
		expect(formatResults([result as ChildResult]).text).toContain("SALVAGED");
		expect(f.calls.filter((call) => /^(create|salvage)/.test(call))).toEqual([
			"create sa-0000000000000001 (live 0)",
			"salvage sa-0000000000000001 /s/tmp/worktrees/sa-0000000000000001 (live 0)",
		]);
	});

	it("says loudly when there was nothing to save", async () => {
		const f = fixture();
		const run = f.runner.run({ single: task("look", { writer: true }) });
		const child = await f.nextChild();
		child.handshake();
		child.answer("nothing changed");
		child.exit(0);
		expect((await run)[0]?.salvage).toBe(
			"NOTHING TO SALVAGE: subagent sa-0000000000000001's worktree held no uncommitted changes to salvage, so nothing was saved, and its worktree was removed",
		);
	});

	it("saves a killed writer's work too", async () => {
		const f = fixture();
		f.salvage.outcome = { salvaged: true, ref: "", commitOid: "d".repeat(40) };
		const run = f.runner.run({ single: task("t", { writer: true }) });
		const child = await f.nextChild();
		child.write({ type: "agent_start" });
		const [result] = await run;
		expect(result?.ok).toBe(false);
		expect(result?.salvage).toMatch(/^SALVAGED: .*refs\/ikeda\/salvage\/sa-0000000000000001/);
	});

	it("makes every parallel writer's worktree before any child starts, and saves them once none is live", async () => {
		const f = fixture();
		const run = f.runner.run({ parallel: [task("a", { writer: true }), task("b", { writer: true })] });
		const a = await f.nextChild();
		const b = await f.nextChild();
		a.handshake();
		a.answer("a");
		a.exit(0);
		await new Promise((resolve) => setTimeout(resolve, 10));
		// a ended, but b is still live, so no worktree is touched yet.
		expect(f.calls.filter((call) => call.startsWith("salvage"))).toEqual([]);
		b.handshake();
		b.answer("b");
		b.exit(0);
		await run;
		expect(f.calls.filter((call) => /^(create|salvage|spawn)/.test(call))).toEqual([
			"create sa-0000000000000001 (live 0)",
			"create sa-0000000000000002 (live 0)",
			`spawn ${a.pid}`,
			`spawn ${b.pid}`,
			"salvage sa-0000000000000001 /s/tmp/worktrees/sa-0000000000000001 (live 0)",
			"salvage sa-0000000000000002 /s/tmp/worktrees/sa-0000000000000002 (live 0)",
		]);
	});

	it(
		"saves a worktree through the worktrees that made it, after the session stopped giving any",
		conformance,
		async () => {
			let open = true;
			const salvaged: string[] = [];
			const f = fixture({
				worktrees: () =>
					open
						? {
								create: async (childId) => ({ worktreePath: `/s/tmp/worktrees/${childId}`, baseOid: "a".repeat(40) }),
								salvageAndRemove: async (childId) => {
									salvaged.push(childId);
									return { salvaged: false, message: "no uncommitted changes to salvage" };
								},
							}
						: undefined,
			});
			const run = f.runner.run({ single: task("edit", { writer: true }) });
			const child = await f.nextChild();
			child.handshake();
			// The session closed: it gives no worktrees any more, and the child is killed.
			open = false;
			await f.runner.killAll("the session closed");
			expect(salvaged).toEqual(["sa-0000000000000001"]);
			expect((await run)[0]?.salvage).toMatch(/^NOTHING TO SALVAGE: /);
		},
	);

	it("makes no further worktree once every subagent was stopped, and saves the one already made", async () => {
		let releaseCreate: () => void = () => undefined;
		const calls: string[] = [];
		const f = fixture({
			worktrees: () => ({
				create: async (childId) => {
					calls.push(`create ${childId}`);
					await new Promise<void>((resolve) => {
						releaseCreate = resolve;
					});
					return { worktreePath: `/s/tmp/worktrees/${childId}`, baseOid: "a".repeat(40) };
				},
				salvageAndRemove: async (childId) => {
					calls.push(`salvage ${childId}`);
					return { salvaged: false, message: "no uncommitted changes to salvage" };
				},
			}),
		});
		const run = f.runner.run({ parallel: [task("a", { writer: true }), task("b", { writer: true })] });
		while (calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
		const killed = f.runner.killAll("the session closed");
		releaseCreate();
		await killed;
		expect(calls).toEqual(["create sa-0000000000000001", "salvage sa-0000000000000001"]);
		expect(f.children).toHaveLength(0);
		expect((await run).map((result) => result.text)).toEqual([
			expect.stringMatching(/sa-0000000000000001 failed: every subagent was stopped because the session closed/),
			expect.stringMatching(/sa-0000000000000002 did not start: every subagent was stopped because the session closed/),
		]);
	});

	it("reports a worktree that could not be made, and starts nothing", async () => {
		const f = fixture({
			worktrees: () => ({
				create: async () => {
					throw new Error("/w is not the root of a git repository");
				},
				salvageAndRemove: async () => ({ salvaged: false, message: "no uncommitted changes to salvage" }),
			}),
		});
		const [result] = await f.runner.run({ single: task("t", { writer: true }) });
		expect(result?.text).toMatch(/did not start: \/w is not the root of a git repository/);
		expect(f.children).toHaveLength(0);
	});
});

describe("the launcher check", () => {
	it(
		"starts no child, and issues it no token, when the launcher lies in a writable root no deny covers",
		conformance,
		async () => {
			const f = fixture({
				launcherProblem: async () =>
					"/w/launcher/ikeda-pi.sh lies in the writable root /w, and no write deny covers it",
			});
			const [result] = await f.runner.run({ single: task() });
			expect(result).toEqual({
				childId: "sa-0000000000000001",
				ok: false,
				text: "subagent sa-0000000000000001 failed: it was not started because its launcher /ikeda/launcher/ikeda-pi.sh is not protected: /w/launcher/ikeda-pi.sh lies in the writable root /w, and no write deny covers it",
			});
			expect(f.children).toHaveLength(0);
			expect(f.calls.filter((call) => call.startsWith("issue"))).toEqual([]);
		},
	);

	it("starts no child when the check itself fails", async () => {
		const f = fixture({
			launcherProblem: async () => {
				throw new Error("the index failed");
			},
		});
		const [result] = await f.runner.run({ single: task() });
		expect(result?.text).toMatch(/not protected: it could not be checked: the index failed$/);
		expect(f.children).toHaveLength(0);
	});
});

describe("a chain", () => {
	it("hands each step the previous output and stops at the first failure", async () => {
		const f = fixture();
		const run = f.runner.run({ chain: [task("first"), task("then {previous}!"), task("never")] });
		const first = await f.nextChild();
		first.handshake();
		first.answer("one");
		first.exit(0);
		const second = await f.nextChild();
		expect(second.task).toBeUndefined();
		second.handshake();
		expect(second.task).toBe("then one!");
		second.exit(1);
		const results = await run;
		expect(results.map((result) => result.ok)).toEqual([true, false]);
		expect(f.children).toHaveLength(2);
		const { text, ok } = formatResults(results);
		expect(ok).toBe(false);
		expect(text).toMatch(/^## subagent 1 \(sa-0000000000000001\): done\n\none\n\n## subagent 2 \(sa-\w+\): FAILED/);
	});

	it("puts the previous output in as it is, never reading $$, $&, or $1 in it as a replacement pattern", async () => {
		const f = fixture();
		const run = f.runner.run({ chain: [task("first"), task("then {previous}!")] });
		const first = await f.nextChild();
		first.handshake();
		first.answer("costs $$5, keeps $&, and $1 $` $'");
		first.exit(0);
		const second = await f.nextChild();
		second.handshake();
		expect(second.task).toBe("then costs $$5, keeps $&, and $1 $` $'!");
		second.answer("two");
		second.exit(0);
		expect((await run).map((result) => result.ok)).toEqual([true, true]);
	});

	it.each([
		[
			"over the task size limit",
			"x".repeat(32 * 1024),
			"{previous}!",
			/the task is 32769 characters long, over the limit of 32768$/,
		],
		[
			"starting with @",
			"@/etc/hosts",
			"{previous}",
			/the child's task starts with @, which pi reads as a file to attach$/,
		],
	])(
		"refuses a step whose task is %s once the previous output is put in",
		conformance,
		async (_what, output, step, why) => {
			const f = fixture();
			const run = f.runner.run({ chain: [task("first"), task(step), task("never")] });
			const first = await f.nextChild();
			first.handshake();
			first.answer(output);
			first.exit(0);
			const results = await run;
			expect(results.map((result) => result.ok)).toEqual([true, false]);
			expect(results[1]?.text).toMatch(/^subagent sa-\w+ did not start: /);
			expect(results[1]?.text).toMatch(why);
			expect(f.children).toHaveLength(1);
		},
	);
});

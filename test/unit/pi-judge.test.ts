// The judge's model adapter (docs/plan.md P4 `judge/judge.ts`, src/pi/judge.ts): it calls
// `ctx.modelRegistry.streamSimple(...).result()`, never `complete()`, with the pinned model, temperature 0, 512 tokens,
// `maxRetries: 0`, `disableContinuation: true`, `timeoutMs`, and a signal that aborts at the deadline or with the caller,
// and hands the stop reason to the engine, which takes anything but "stop" for the judge being unavailable. Also which
// `input` sources are the human's, and which process is the root. Also the gate's dialogs: each gets the caller's
// signal and a finite timeout, and one that times out, aborts, or fails denies.
import { describe, expect, it } from "vitest";
import { JudgeEngine } from "../../src/judge/judge.ts";
import { ghWriteReview } from "../../src/pi/git-review.ts";
import {
	DIALOG_TIMEOUT_MS,
	ESCALATION_CHOICES,
	isHumanInput,
	JUDGE_MAX_TOKENS,
	type JudgedRequest,
	JudgeGate,
	type JudgeGateDeps,
	modelRegistryJudge,
	resolveJudgeModel,
	sha256Hex,
} from "../../src/pi/judge.ts";

const conformance = { tags: ["conformance"] };

interface Recorded {
	model: unknown;
	context: { systemPrompt?: string; messages: Array<{ role: string; content: unknown }> };
	options: Record<string, unknown> & { signal?: AbortSignal };
}

/** A registry that records each `streamSimple` call and answers with `reply`, and fails `complete`. */
function fakeRegistry(reply: (options: Recorded["options"]) => Promise<{ stopReason: string; text: string }>) {
	const calls: Recorded[] = [];
	const models = new Map([["acme/judge-1", { id: "judge-1", provider: "acme" }]]);
	const registry = {
		find: (provider: string, id: string) => models.get(`${provider}/${id}`),
		streamSimple: (model: unknown, context: Recorded["context"], options: Recorded["options"]) => {
			calls.push({ model, context, options });
			return {
				result: async () => {
					const { stopReason, text } = await reply(options);
					return { stopReason, content: [{ type: "text", text }] };
				},
			};
		},
		complete: () => {
			throw new Error("complete() must not be called");
		},
	};
	return { registry: registry as never, calls };
}

const PROMPT = { systemPrompt: "rules", userMessage: "the action" };

describe("the model adapter", () => {
	it(
		"streams through the registry with the judge's fixed options and returns the stop reason and text",
		conformance,
		async () => {
			const { registry, calls } = fakeRegistry(async () => ({ stopReason: "stop", text: '{"decision":"allow"}' }));
			const call = modelRegistryJudge({
				registry: () => registry,
				spec: "acme/judge-1",
				timeoutMs: 15_000,
				now: () => 7,
			});
			const caller = new AbortController();
			expect(await call(PROMPT, caller.signal)).toEqual({ stopReason: "stop", text: '{"decision":"allow"}' });
			expect(calls).toHaveLength(1);
			const [recorded] = calls;
			expect(recorded?.model).toEqual({ id: "judge-1", provider: "acme" });
			expect(recorded?.context).toEqual({
				systemPrompt: "rules",
				messages: [{ role: "user", content: "the action", timestamp: 7 }],
			});
			expect(recorded?.options).toMatchObject({
				temperature: 0,
				maxTokens: JUDGE_MAX_TOKENS,
				maxRetries: 0,
				timeoutMs: 15_000,
				disableContinuation: true,
			});
			expect(JUDGE_MAX_TOKENS).toBe(512);
			expect(recorded?.options.signal?.aborted).toBe(false);
			caller.abort();
			expect(recorded?.options.signal?.aborted).toBe(true);
		},
	);

	it("hands each answered model call's usage.cost.total to onCost before it returns", conformance, async () => {
		const costs: Array<number | undefined> = [];
		const registry = {
			find: () => ({ id: "judge-1", provider: "acme" }),
			streamSimple: () => ({
				result: async () => ({
					stopReason: "stop",
					content: [{ type: "text", text: "{}" }],
					usage: { cost: { total: 0.0042 } },
				}),
			}),
		} as never;
		const call = modelRegistryJudge({
			registry: () => registry,
			spec: "acme/judge-1",
			timeoutMs: 1000,
			now: Date.now,
			onCost: (cost) => costs.push(cost),
		});
		await call(PROMPT, new AbortController().signal);
		expect(costs).toEqual([0.0042]);
		// A reply without usage hands on undefined, which the parent's cap takes as an accounting error.
		const { registry: bare } = fakeRegistry(async () => ({ stopReason: "stop", text: "{}" }));
		await modelRegistryJudge({
			registry: () => bare,
			spec: "acme/judge-1",
			timeoutMs: 1000,
			now: Date.now,
			onCost: (cost) => costs.push(cost),
		})(PROMPT, new AbortController().signal);
		expect(costs).toEqual([0.0042, undefined]);
	});

	it("passes a signal that aborts at the deadline even when the caller never aborts", conformance, async () => {
		let seen: AbortSignal | undefined;
		const { registry } = fakeRegistry(async (options) => {
			seen = options.signal;
			await new Promise((resolve) => setTimeout(resolve, 60));
			return { stopReason: "aborted", text: "" };
		});
		const call = modelRegistryJudge({ registry: () => registry, spec: "acme/judge-1", timeoutMs: 20, now: Date.now });
		expect(await call(PROMPT, new AbortController().signal)).toEqual({ stopReason: "aborted", text: "" });
		expect(seen?.aborted).toBe(true);
	});

	it("throws without a registry or a known model, which the engine takes for unavailable", async () => {
		const { registry } = fakeRegistry(async () => ({ stopReason: "stop", text: "" }));
		const signal = new AbortController().signal;
		await expect(
			modelRegistryJudge({ registry: () => undefined, spec: "acme/judge-1", timeoutMs: 1, now: Date.now })(
				PROMPT,
				signal,
			),
		).rejects.toThrow(/model registry/);
		await expect(
			modelRegistryJudge({ registry: () => registry, spec: undefined, timeoutMs: 1, now: Date.now })(PROMPT, signal),
		).rejects.toThrow(/no judge model is configured/);
		expect(resolveJudgeModel(registry, "acme")).toMatch(/not <provider>\/<model id>/);
		expect(resolveJudgeModel(registry, "acme/other")).toMatch(/not known to pi/);
	});

	it("feeds the engine, which allows only on a stop reason of stop", conformance, async () => {
		for (const [stopReason, decision, source] of [
			["stop", "allow", "model"],
			["length", "deny", "unavailable"],
			["error", "deny", "unavailable"],
		] as const) {
			const { registry } = fakeRegistry(async () => ({
				stopReason,
				text: '{"decision":"allow","reason":"fine"}',
			}));
			const engine = new JudgeEngine({
				callModel: modelRegistryJudge({
					registry: () => registry,
					spec: "acme/judge-1",
					timeoutMs: 1000,
					now: Date.now,
				}),
				now: Date.now,
				hash: sha256Hex,
			});
			const verdict = await engine.judge({
				input: {
					policy: {},
					facts: { targetVisibility: "none", treeReadPrivate: false, offMachineWrite: false },
					authority: { typed: [], answers: [] },
					action: { tool: "sandbox_escalate", command: "make" },
				},
			});
			expect(verdict, stopReason).toMatchObject({ decision, source });
		}
	});
});

describe("whose input it is", () => {
	it("takes interactive and rpc input as the human's, never an extension's", conformance, () => {
		expect(isHumanInput("interactive")).toBe(true);
		expect(isHumanInput("rpc")).toBe(true);
		expect(isHumanInput("extension")).toBe(false);
	});
});

describe("the gate's dialogs", () => {
	type DialogOptions = { signal?: AbortSignal; timeout?: number };
	const REQUEST: JudgedRequest = {
		action: { tool: "shell_out", arguments: { q: "ls" } },
		offMachineWrite: true,
		target: {},
	};

	/** A gate whose engine denies every action, with `consecutive: 1` so each deny escalates. */
	const gate = (over: Partial<JudgeGateDeps> = {}) => {
		const audits: Array<Record<string, unknown>> = [];
		let acknowledged = 0;
		const engine = new JudgeEngine({
			callModel: async () => ({ stopReason: "stop", text: '{"decision":"deny","reason":"no"}' }),
			now: Date.now,
			hash: sha256Hex,
			escalateAfter: { consecutive: 1 },
		});
		const judgeGate = new JudgeGate({
			engine,
			mode: () => "auto",
			policy: () => ({}),
			authority: () => ({ typed: [], answers: [] }),
			pasted: () => [],
			treeReadPrivate: () => false,
			countDenial: () => undefined,
			acknowledgeEscalation: () => {
				acknowledged++;
			},
			statusChanged: () => undefined,
			audit: (_kind, data) => audits.push(data),
			root: true,
			modeGen: () => 0,
			closed: () => false,
			dialogTimeoutMs: 50,
			...over,
		});
		return { judgeGate, audits, acknowledged: () => acknowledged };
	};

	/** A UI whose dialogs record their options and act as pi's do at a timeout: confirm false, select undefined. */
	const ctxWith = (ui: { confirm?: unknown; select?: unknown }) =>
		({ hasUI: true, abort: () => undefined, ui }) as never;
	const timingOut = (seen: DialogOptions[]) => ({
		confirm: (_title: string, _message: string, opts: DialogOptions) => {
			seen.push(opts);
			return new Promise<boolean>((resolve) => setTimeout(() => resolve(false), opts.timeout));
		},
		select: (_title: string, _options: string[], opts: DialogOptions) => {
			seen.push(opts);
			return new Promise<string | undefined>((resolve) => setTimeout(() => resolve(undefined), opts.timeout));
		},
	});

	it("passes the caller's signal and the timeout, and denies when the dialog times out", conformance, async () => {
		const seen: DialogOptions[] = [];
		const { judgeGate, audits, acknowledged } = gate();
		const caller = new AbortController();
		const ctx = ctxWith(timingOut(seen));
		expect(await judgeGate.human("hostExec-tool", REQUEST, ctx, caller.signal)).toMatchObject({ allowed: false });
		expect(await judgeGate.decide(REQUEST, ctx, caller.signal)).toMatchObject({ allowed: false, source: "model" });
		expect(seen).toEqual([
			{ signal: caller.signal, timeout: 50 },
			{ signal: caller.signal, timeout: 50 },
		]);
		expect(audits.filter((entry) => "trigger" in entry).map((entry) => [entry.trigger, entry.answer])).toEqual([
			["hostExec-tool", "deny"],
			["escalation", "none"],
		]);
		// No answer acknowledges nothing, so the next denial asks again.
		expect(acknowledged()).toBe(0);
		expect(DIALOG_TIMEOUT_MS).toBe(120_000);
	});

	it("denies when the dialog throws or its signal aborted, whatever it answered", conformance, async () => {
		const { judgeGate } = gate();
		const failing = ctxWith({
			confirm: async () => {
				throw new Error("ui gone");
			},
			select: async () => {
				throw new Error("ui gone");
			},
		});
		expect(await judgeGate.human("strict-mode", REQUEST, failing)).toMatchObject({ allowed: false });
		expect(await judgeGate.decide(REQUEST, failing)).toMatchObject({ allowed: false });
		const caller = new AbortController();
		const late = ctxWith({
			confirm: async () => {
				caller.abort();
				return true;
			},
			select: async () => {
				caller.abort();
				return ESCALATION_CHOICES[0];
			},
		});
		expect(await judgeGate.human("hostExec-tool", REQUEST, late, caller.signal)).toMatchObject({ allowed: false });
		const again = new AbortController();
		const lateSelect = ctxWith({
			select: async () => {
				again.abort();
				return ESCALATION_CHOICES[0];
			},
		});
		const { judgeGate: other } = gate();
		expect(await other.decide(REQUEST, lateSelect, again.signal)).toMatchObject({ allowed: false });
	});

	it("shows the human every body the action sends, with its encoding, escaped", conformance, async () => {
		const post: JudgedRequest = {
			action: {
				tool: "network",
				arguments: { method: "POST", url: "https://api.example.com/v1", bodyEncoding: "utf8" },
				bodies: ['{"token":"abc"}\n\u001b[2Kline two'],
			},
			offMachineWrite: true,
			target: {},
		};
		const messages: string[] = [];
		const ctx = ctxWith({
			confirm: async (_title: string, message: string) => {
				messages.push(message);
				return false;
			},
			select: async (message: string) => {
				messages.push(message);
				return ESCALATION_CHOICES[1];
			},
		});
		const { judgeGate: strict } = gate({ mode: () => "strict" });
		expect(await strict.decide(post, ctx)).toMatchObject({ allowed: false });
		const { judgeGate: auto } = gate();
		expect(await auto.decide(post, ctx)).toMatchObject({ allowed: false });
		expect(messages).toHaveLength(2);
		for (const message of messages) {
			expect(message).toContain("Body 1 of 1 (UTF-8 text) (untrusted, control characters escaped):");
			expect(message).toContain('  | {"token":"abc"}');
			expect(message).toContain("  | \\x1b[2Kline two");
			expect(message).not.toContain("\u001b");
		}
		const binary = { ...post, action: { ...post.action, arguments: { bodyEncoding: "base64" }, bodies: ["AAEC"] } };
		messages.length = 0;
		await strict.decide(binary, ctx);
		expect(messages[0]).toContain("Body 1 of 1 (base64, not UTF-8 text)");
	});

	it("ends a child on an escalation, with the report, instead of asking", conformance, async () => {
		const ended: string[] = [];
		const selects: string[] = [];
		const ctx = ctxWith({
			select: async (message: string) => {
				selects.push(message);
				return ESCALATION_CHOICES[0];
			},
		});
		const { judgeGate, audits } = gate({ root: false, endChild: (report) => ended.push(report) });
		expect(await judgeGate.decide(REQUEST, ctx)).toMatchObject({ allowed: false, source: "model" });
		expect(selects).toEqual([]);
		expect(ended).toEqual([
			"subagent escalation: the judge denied several actions in a row, and a subagent stops instead of asking",
		]);
		expect(audits.filter((entry) => entry.trigger === "escalation")).toEqual([
			expect.objectContaining({ answer: "child", outcome: "denied" }),
		]);
	});

	it("rereads a child's mode before each judged action, and decides in the mode it read", conformance, async () => {
		let mode: "auto" | "sandbox-only" = "auto";
		let modeGen = 0;
		let asked = 0;
		const counting = new JudgeEngine({
			callModel: async () => {
				asked++;
				return { stopReason: "stop", text: '{"decision":"allow","reason":"ok"}' };
			},
			now: Date.now,
			hash: sha256Hex,
		});
		const reads: string[] = [];
		const { judgeGate } = gate({
			engine: counting,
			mode: () => mode,
			modeGen: () => modeGen,
			refreshMode: async () => {
				reads.push("mode");
				// The root moved to sandbox-only since the last action.
				if (mode !== "sandbox-only") {
					mode = "sandbox-only";
					modeGen++;
				}
				return undefined;
			},
		});
		const ctx = ctxWith({});
		expect(await judgeGate.decide(REQUEST, ctx)).toMatchObject({ allowed: false, source: "mode" });
		expect(await judgeGate.human("hostExec-tool", REQUEST, ctx)).toMatchObject({ allowed: false });
		expect(reads).toEqual(["mode", "mode"]);
		expect(asked).toBe(0);
	});

	it(
		"denies a child's judged action as unavailable when its mode cannot be read, asking nobody",
		conformance,
		async () => {
			let asked = 0;
			const counting = new JudgeEngine({
				callModel: async () => {
					asked++;
					return { stopReason: "stop", text: '{"decision":"allow","reason":"ok"}' };
				},
				now: Date.now,
				hash: sha256Hex,
			});
			const confirms: string[] = [];
			const ctx = ctxWith({
				confirm: async (title: string) => {
					confirms.push(title);
					return true;
				},
			});
			const { judgeGate, audits } = gate({
				engine: counting,
				mode: () => "auto",
				refreshMode: async () =>
					"the root's mode could not be read (tree: no answer), so this subagent's mode is unavailable",
			});
			const decided = await judgeGate.decide(REQUEST, ctx);
			expect(decided).toMatchObject({ allowed: false, source: "unavailable" });
			expect(decided.reason).toContain("this subagent's mode is unavailable");
			expect(await judgeGate.human("hostExec-tool", REQUEST, ctx)).toMatchObject({
				allowed: false,
				source: "unavailable",
			});
			expect(asked).toBe(0);
			expect(confirms).toEqual([]);
			expect(audits.filter((entry) => entry.source === "unavailable")).toHaveLength(2);
		},
	);

	it("starts no model call when the session closed while a child's mode was reread", conformance, async () => {
		let asked = 0;
		let closed = false;
		const counting = new JudgeEngine({
			callModel: async () => {
				asked++;
				return { stopReason: "stop", text: '{"decision":"allow","reason":"ok"}' };
			},
			now: Date.now,
			hash: sha256Hex,
		});
		const { judgeGate, audits } = gate({
			engine: counting,
			closed: () => closed,
			refreshMode: async () => {
				// The child closed while the root's mode was being read.
				closed = true;
				return undefined;
			},
		});
		const decided = await judgeGate.decide(REQUEST, ctxWith({}));
		expect(decided).toMatchObject({ allowed: false, source: "unavailable" });
		expect(decided.reason).toContain("the session is closed");
		expect(asked).toBe(0);
		expect(audits).toContainEqual(expect.objectContaining({ source: "unavailable", reason: "the session is closed" }));
	});

	it("passes the session's signal to the model call, so a close aborts it", conformance, async () => {
		const session = new AbortController();
		const signals: AbortSignal[] = [];
		const engine = new JudgeEngine({
			callModel: async (_prompt, signal) => {
				signals.push(signal);
				session.abort();
				return { stopReason: "stop", text: '{"decision":"allow","reason":"ok"}' };
			},
			now: Date.now,
			hash: sha256Hex,
		});
		const { judgeGate } = gate({ engine, sessionSignal: session.signal });
		await judgeGate.decide(REQUEST, ctxWith({}));
		expect(signals).toHaveLength(1);
		expect(signals[0]?.aborted).toBe(true);
	});

	it("names a private-to-public dialog a write, which covers a push and a gh write", conformance, async () => {
		const titles: string[] = [];
		const ctx = ctxWith({
			confirm: async (title: string) => {
				titles.push(title);
				return false;
			},
		});
		await gate().judgeGate.human("private-to-public", REQUEST, ctx);
		expect(titles).toEqual(["ikeda: allow this write to a public repository, after this session read private data?"]);
	});

	it(
		"gives a gh write's allow a freshness check that goes stale with a mode change or the session's close",
		conformance,
		async () => {
			let modeGen = 0;
			let closed = false;
			const allowing = new JudgeEngine({
				callModel: async () => ({ stopReason: "stop", text: '{"decision":"allow","reason":"ok"}' }),
				now: Date.now,
				hash: sha256Hex,
			});
			const { judgeGate } = gate({ engine: allowing, modeGen: () => modeGen, closed: () => closed });
			const review = ghWriteReview({
				gate: () => judgeGate,
				ctx: () => ctxWith({}),
				timeoutMs: () => 1000,
			});
			const write = {
				op: "issue comment",
				targetRepo: "o/r",
				method: "POST",
				path: "/repos/o/r/issues/1/comments",
				body: { body: "hi" },
				targetVisibility: "public",
				treeReadPrivate: false,
				offMachineWrite: true,
			} as const;
			const verdict = await review.judge(write);
			if (!verdict.allowed) throw new Error(`the judge denied: ${verdict.reason}`);
			expect(verdict.isFresh()).toBeUndefined();
			modeGen = 1;
			expect(verdict.isFresh()).toMatch(/the mode changed/);

			const again = await review.judge(write);
			if (!again.allowed) throw new Error(`the judge denied: ${again.reason}`);
			expect(again.isFresh()).toBeUndefined();
			closed = true;
			expect(again.isFresh()).toMatch(/the session closed/);
		},
	);

	it("acknowledges the tree's watermark once the human answers an escalation", async () => {
		const { judgeGate, acknowledged } = gate();
		const ctx = ctxWith({ select: async () => ESCALATION_CHOICES[1] });
		expect(await judgeGate.decide(REQUEST, ctx)).toMatchObject({ allowed: false });
		expect(acknowledged()).toBe(1);
	});
});

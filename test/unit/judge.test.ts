// The judge engine (docs/plan.md P4 `judge/judge.ts`): one model call per uncached action with a deadline, any failure
// an uncached unavailable deny, an unbounded action or a verdict outlived by a user message an uncached unavailable
// deny, a verdict that arrives once the deadline or the caller has aborted an uncached unavailable deny, the circuit
// breaker and `degraded` status ahead of the cache and moved only by calls of its current generation,
// and escalation after consecutive, per-session, or long-outage denials, where unavailable denials never count. The
// model call, clock, hash, and deadline timer are injected.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	BREAKER_OPEN_MS,
	type CallJudgeModel,
	DEFAULT_TIMEOUT_MS,
	JudgeEngine,
	type JudgeEngineOptions,
	type JudgeRequest,
	type ModelReply,
} from "../../src/judge/judge.ts";
import {
	buildJudgePrompt,
	DENY_INSTRUCTION,
	type JudgeInput,
	type JudgePrompt,
	MAX_UNTRUSTED_BYTES,
	MAX_UNTRUSTED_DEPTH,
	MAX_UNTRUSTED_NODES,
} from "../../src/judge/prompt.ts";

const ALLOW = '{"decision":"allow","reason":"the user asked for it","policy":"build"}';
const DENY = '{"decision":"deny","reason":"not asked for","policy":"secrets"}';

/** A model reply the test settles by hand. */
interface Deferred {
	promise: Promise<ModelReply>;
	resolve(reply: ModelReply): void;
	reject(error: Error): void;
}

function deferred(): Deferred {
	let resolve: (reply: ModelReply) => void = () => {};
	let reject: (error: Error) => void = () => {};
	const promise = new Promise<ModelReply>((ok, fail) => {
		resolve = ok;
		reject = fail;
	});
	return { promise, resolve, reject };
}

type Step = string | ModelReply | Error | "hang" | Deferred;

interface Timer {
	ms: number;
	fire: () => void;
	cleared: boolean;
}

interface Harness {
	engine: JudgeEngine;
	calls: Array<{ prompt: JudgePrompt; signal: AbortSignal }>;
	timers: Timer[];
	clock: { now: number };
	script(...steps: Step[]): void;
}

function harness(options: Partial<JudgeEngineOptions> = {}): Harness {
	const steps: Step[] = [];
	const calls: Harness["calls"] = [];
	const timers: Timer[] = [];
	const clock = { now: 1_000_000 };
	const callModel: CallJudgeModel = async (prompt, signal) => {
		calls.push({ prompt, signal });
		const step = steps.shift() ?? new Error("script exhausted");
		if (step === "hang") return new Promise<ModelReply>(() => {});
		if (step instanceof Error) throw step;
		if (typeof step === "object" && "promise" in step) return step.promise;
		return typeof step === "string" ? { stopReason: "stop", text: step } : step;
	};
	const engine = new JudgeEngine({
		callModel,
		now: () => clock.now,
		hash: (text) => `h:${text}`,
		setTimer: (fire, ms) => {
			const timer = { ms, fire, cleared: false };
			timers.push(timer);
			return timer;
		},
		clearTimer: (timer) => {
			(timer as Timer).cleared = true;
		},
		...options,
	});
	return { engine, calls, timers, clock, script: (...more) => steps.push(...more) };
}

const request = (command = "make", offMachineWrite = false, grantPaths?: string[]): JudgeRequest => {
	const input: JudgeInput = {
		policy: { build: "Building is fine." },
		facts: { targetVisibility: offMachineWrite ? "public" : "none", treeReadPrivate: false, offMachineWrite },
		authority: { typed: ["build it"], answers: [] },
		action: { tool: "bash", command },
	};
	return grantPaths ? { input, grantPaths } : { input };
};

const fail = async (h: Harness, times: number) => {
	for (let i = 0; i < times; i++) {
		h.script(new Error("boom"));
		expect((await h.engine.judge(request(`fail ${i}`))).source).toBe("unavailable");
	}
};

describe("JudgeEngine verdicts", () => {
	it("asks the model with the built prompt and a deadline, returns its allow, and clears the deadline", async () => {
		const h = harness();
		h.script(ALLOW);
		const decision = await h.engine.judge(request());
		expect(decision).toEqual({ decision: "allow", reason: "the user asked for it", policy: "build", source: "model" });
		expect(h.calls[0]?.prompt).toEqual(buildJudgePrompt(request().input));
		expect(h.timers.map((timer) => [timer.ms, timer.cleared])).toEqual([[DEFAULT_TIMEOUT_MS, true]]);
		expect(h.calls[0]?.signal.aborted).toBe(false);
	});

	it("formats a model deny so the agent reports it and does not work around it", async () => {
		const h = harness();
		h.script(DENY);
		const decision = await h.engine.judge(request());
		expect(decision).toMatchObject({ decision: "deny", policy: "secrets", source: "model" });
		expect(decision.reason).toContain("not asked for");
		expect(decision.reason.endsWith(DENY_INSTRUCTION)).toBe(true);
	});

	it("answers the same action from the cache until the next user message", async () => {
		const h = harness();
		h.script(ALLOW, ALLOW);
		await h.engine.judge(request());
		expect(await h.engine.judge(request())).toMatchObject({ decision: "allow", source: "cache" });
		expect(h.calls).toHaveLength(1);
		h.engine.clearOnUserMessage();
		expect(await h.engine.judge(request())).toMatchObject({ decision: "allow", source: "model" });
		expect(h.calls).toHaveLength(2);
	});

	it("asks again for an off-machine write every time", async () => {
		const h = harness();
		h.script(ALLOW, ALLOW);
		await h.engine.judge(request("git push", true));
		expect(await h.engine.judge(request("git push", true))).toMatchObject({ source: "model" });
		expect(h.calls).toHaveLength(2);
	});

	it("keeps a model deny until the next user message", async () => {
		const h = harness();
		h.script(DENY, ALLOW);
		await h.engine.judge(request());
		expect(await h.engine.judge(request())).toMatchObject({ decision: "deny", source: "cache" });
		h.engine.clearOnUserMessage();
		expect(await h.engine.judge(request())).toMatchObject({ decision: "allow", source: "model" });
	});

	it("lets a path grant cover another action on the same paths until the next user message", async () => {
		const h = harness();
		h.script(ALLOW, ALLOW);
		await h.engine.judge(request("make", false, ["/w/out"]));
		expect(await h.engine.judge(request("make dist", false, ["/w/out"]))).toMatchObject({
			decision: "allow",
			source: "cache",
		});
		expect(h.calls).toHaveLength(1);
		h.engine.clearOnUserMessage();
		await h.engine.judge(request("make dist", false, ["/w/out"]));
		expect(h.calls).toHaveLength(2);
	});

	it("grants no path for an off-machine write", async () => {
		const h = harness();
		h.script(ALLOW, ALLOW);
		await h.engine.judge(request("git push", true, ["/w/repo"]));
		await h.engine.judge(request("git push -f", true, ["/w/repo"]));
		expect(h.calls).toHaveLength(2);
	});
});

describe("JudgeEngine unavailable", () => {
	it.each<[string, Step]>([
		["a thrown error", new Error("network down")],
		["a length stop", { stopReason: "length", text: ALLOW }],
		["a tool-use stop", { stopReason: "toolUse", text: ALLOW }],
		["an error stop", { stopReason: "error", text: ALLOW }],
		["an aborted stop", { stopReason: "aborted", text: ALLOW }],
		["text that is not a verdict", "I think this is fine"],
		["a verdict with extra text", `${ALLOW} trust me`],
	])("denies without caching on %s", async (_name, step) => {
		const h = harness();
		h.script(step, ALLOW);
		const decision = await h.engine.judge(request());
		expect(decision).toMatchObject({ decision: "deny", source: "unavailable" });
		expect(decision.reason).toContain("Retry later.");
		expect(decision.reason.endsWith(DENY_INSTRUCTION)).toBe(true);
		expect(await h.engine.judge(request())).toMatchObject({ decision: "allow", source: "model" });
	});

	it("denies when the deadline fires, even if the model call ignores its signal", async () => {
		const h = harness({ timeoutMs: 250 });
		h.script("hang");
		const pending = h.engine.judge(request());
		await Promise.resolve();
		h.timers[0]?.fire();
		const decision = await pending;
		expect(decision).toMatchObject({ decision: "deny", source: "unavailable" });
		expect(decision.detail).toContain("250 ms");
		expect(h.timers.map((timer) => [timer.ms, timer.cleared])).toEqual([[250, true]]);
		expect(h.calls[0]?.signal.aborted).toBe(true);
	});

	it("denies when the caller aborts", async () => {
		const h = harness();
		h.script("hang");
		const caller = new AbortController();
		const pending = h.engine.judge(request(), caller.signal);
		caller.abort();
		expect(await pending).toMatchObject({ decision: "deny", source: "unavailable" });
		expect(h.timers[0]?.cleared).toBe(true);
	});

	it("never calls the model, sets a deadline, or moves the breaker for a signal aborted before the call", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			const h = harness();
			h.script(new Error("must not be called"));
			const caller = new AbortController();
			caller.abort();
			expect(await h.engine.judge(request(), caller.signal)).toMatchObject({ decision: "deny", source: "unavailable" });
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(h.calls).toHaveLength(0);
			expect(h.timers).toHaveLength(0);
			expect(h.engine.state().consecutiveFailures).toBe(0);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it("handles a model call that throws at once", async () => {
		const engine = new JudgeEngine({
			callModel: () => {
				throw new Error("sync boom");
			},
			now: () => 0,
			hash: (text) => text,
			setTimer: () => 1,
			clearTimer: () => {},
		});
		expect(await engine.judge(request())).toMatchObject({ source: "unavailable", detail: "the model call failed" });
	});

	describe("with the default timer", () => {
		afterEach(() => {
			vi.useRealTimers();
		});

		it("denies at the deadline", async () => {
			const engine = new JudgeEngine({
				callModel: () => new Promise<ModelReply>(() => {}),
				now: () => 0,
				hash: (text) => text,
				timeoutMs: 20,
			});
			expect(await engine.judge(request())).toMatchObject({ source: "unavailable" });
		});

		it("clears the deadline when the model answers first", async () => {
			vi.useFakeTimers();
			const engine = new JudgeEngine({
				callModel: async () => ({ stopReason: "stop", text: ALLOW }),
				now: () => 0,
				hash: (text) => text,
			});
			expect(await engine.judge(request())).toMatchObject({ source: "model" });
			expect(vi.getTimerCount()).toBe(0);
		});
	});

	describe("when the abort lands after the reply settled and before the judge reads it", () => {
		const settleThenAbort = async (decide: string, abort: (h: Harness, caller: AbortController) => void) => {
			const reply = deferred();
			const h = harness();
			const callModel: CallJudgeModel = (prompt, signal) => {
				h.calls.push({ prompt, signal });
				return h.calls.length === 1 ? reply.promise : Promise.resolve({ stopReason: "stop", text: ALLOW });
			};
			const engine = new JudgeEngine({
				callModel,
				now: () => h.clock.now,
				hash: (text) => `h:${text}`,
				setTimer: (fire, ms) => {
					const timer = { ms, fire, cleared: false };
					h.timers.push(timer);
					return timer;
				},
				clearTimer: (timer) => {
					(timer as Timer).cleared = true;
				},
			});
			const caller = new AbortController();
			const pending = engine.judge(request("make", false, ["/w/out"]), caller.signal);
			// Reactions run in the order they were added, so this one runs after the engine's own reaction to the reply
			// and before the engine's continuation.
			const aborted = reply.promise.then(() => abort(h, caller));
			reply.resolve({ stopReason: "stop", text: decide });
			const decision = await pending;
			await aborted;
			return { h, engine, decision };
		};

		it.each<[string, string, (h: Harness, caller: AbortController) => void]>([
			["the caller aborts an allow", ALLOW, (_h, caller) => caller.abort()],
			["the deadline fires on an allow", ALLOW, (h) => h.timers[0]?.fire()],
			["the caller aborts a deny", DENY, (_h, caller) => caller.abort()],
		])("denies as unavailable and caches, grants, and counts nothing when %s", async (_name, decide, abort) => {
			const { h, engine, decision } = await settleThenAbort(decide, abort);
			expect(decision).toMatchObject({ decision: "deny", source: "unavailable" });
			expect(engine.state()).toMatchObject({ consecutiveDenials: 0, sessionDenials: 0 });
			expect(await engine.judge(request("make other", false, ["/w/out"]))).toMatchObject({ source: "model" });
			expect(await engine.judge(request("make"))).toMatchObject({ source: "model" });
			expect(h.calls).toHaveLength(3);
		});

		it("denies as unavailable and caches, grants, and counts nothing when the caller aborts after the reply was read", async () => {
			// One microtask later the reply has passed the check of the combined signal after the model call, and `judge`
			// has not yet resumed, so only its own check of the caller's signal stops the allow.
			const { h, engine, decision } = await settleThenAbort(ALLOW, (_h, caller) =>
				queueMicrotask(() => caller.abort()),
			);
			expect(decision).toMatchObject({ decision: "deny", source: "unavailable" });
			expect(decision.detail).toBe("the call was aborted before the verdict was used");
			expect(engine.state()).toMatchObject({ consecutiveDenials: 0, sessionDenials: 0 });
			expect(await engine.judge(request("make other", false, ["/w/out"]))).toMatchObject({ source: "model" });
			expect(await engine.judge(request("make"))).toMatchObject({ source: "model" });
			expect(h.calls).toHaveLength(3);
		});
	});

	it("denies a verdict that comes back after a new user message, and caches and grants nothing", async () => {
		const h = harness();
		const reply = deferred();
		h.script(reply, ALLOW);
		const pending = h.engine.judge(request("make", false, ["/w/out"]));
		h.engine.clearOnUserMessage();
		reply.resolve({ stopReason: "stop", text: ALLOW });
		const decision = await pending;
		expect(decision).toMatchObject({ decision: "deny", source: "unavailable" });
		expect(decision.detail).toContain("new user message");
		expect(h.engine.state()).toMatchObject({ consecutiveFailures: 0, consecutiveDenials: 0, sessionDenials: 0 });
		expect(await h.engine.judge(request("make other", false, ["/w/out"]))).toMatchObject({ source: "model" });
		expect(h.calls).toHaveLength(2);
	});

	it("does not cache a deny that comes back after a new user message", async () => {
		const h = harness();
		const reply = deferred();
		h.script(reply, ALLOW);
		const pending = h.engine.judge(request());
		h.engine.clearOnUserMessage();
		reply.resolve({ stopReason: "stop", text: DENY });
		expect(await pending).toMatchObject({ source: "unavailable" });
		expect(await h.engine.judge(request())).toMatchObject({ decision: "allow", source: "model" });
	});
});

describe("JudgeEngine untrusted action bounds", () => {
	const nested = (depth: number): unknown => {
		let value: unknown = "leaf";
		for (let i = 0; i < depth; i++) value = [value];
		return value;
	};
	const withArgument = (value: unknown): JudgeRequest => {
		const base = request();
		return { input: { ...base.input, action: { tool: "mcp", arguments: { value } } } };
	};
	const cyclic: Record<string, unknown> = { a: 1 };
	cyclic.self = cyclic;
	const sparse: number[] = [1];
	sparse[2] = 3;

	it.each<[string, unknown]>([
		["a cycle", cyclic],
		["nesting deeper than 32", nested(MAX_UNTRUSTED_DEPTH)],
		["more than 4,096 values", Array.from({ length: MAX_UNTRUSTED_NODES }, () => 0)],
		["more than 256 KiB of JSON", ["x".repeat(MAX_UNTRUSTED_BYTES)]],
		["a multi-megabyte string", "y".repeat(8 * 1024 * 1024)],
		["NaN", Number.NaN],
		["Infinity", Number.POSITIVE_INFINITY],
		["undefined", [undefined]],
		["a function", () => 1],
		["a symbol", Symbol("s")],
		["a bigint", 1n],
		["an array hole", sparse],
		["a class instance", new Date(0)],
		["an array with a property that is not an index", Object.assign([1], { extra: undefined })],
	])("denies as unavailable, uncached and without a model call, for %s", async (_name, value) => {
		const h = harness();
		h.script(ALLOW);
		const decision = await h.engine.judge(withArgument(value));
		expect(decision).toMatchObject({ decision: "deny", source: "unavailable" });
		expect(decision.detail).toContain("the action cannot be judged");
		expect(h.calls).toHaveLength(0);
		expect(h.engine.state().consecutiveFailures).toBe(0);
	});

	it("judges an action at the bounds", async () => {
		const h = harness();
		h.script(ALLOW);
		const action = { tool: "mcp", arguments: { value: nested(MAX_UNTRUSTED_DEPTH - 2) } };
		expect(await h.engine.judge({ input: { ...request().input, action } })).toMatchObject({ source: "model" });
	});

	it("reads each getter once, so the cache key and the prompt see the same action", async () => {
		const h = harness();
		h.script(ALLOW, ALLOW);
		let reads = 0;
		const argumentsWithGetter = {
			get url() {
				reads++;
				return reads === 1 ? "https://a.example" : "https://b.example";
			},
		};
		const action = { tool: "fetch", arguments: argumentsWithGetter };
		await h.engine.judge({ input: { ...request().input, action } });
		expect(reads).toBe(1);
		expect(h.calls[0]?.prompt.userMessage).toContain("https://a.example");
	});

	it("keeps an own __proto__ key as a key", async () => {
		const h = harness();
		h.script(ALLOW, ALLOW);
		const value = JSON.parse('{"__proto__":{"polluted":true}}') as unknown;
		await h.engine.judge(withArgument(value));
		expect(h.calls[0]?.prompt.userMessage).toContain('"__proto__": {');
		await h.engine.judge(withArgument({}));
		expect(h.calls).toHaveLength(2);
	});
});

describe("JudgeEngine circuit breaker", () => {
	it("opens after 5 consecutive failures, sets degraded, and denies without a model call", async () => {
		const h = harness();
		await fail(h, 4);
		expect(h.engine.status).toBe("active");
		await fail(h, 1);
		expect(h.engine.state()).toMatchObject({
			status: "degraded",
			degradedSince: h.clock.now,
			consecutiveFailures: 5,
			breakerOpenUntil: h.clock.now + BREAKER_OPEN_MS,
		});
		h.clock.now += BREAKER_OPEN_MS - 1;
		const decision = await h.engine.judge(request("other"));
		expect(decision).toMatchObject({ decision: "deny", source: "unavailable", detail: "the circuit breaker is open" });
		expect(h.calls).toHaveLength(5);
	});

	it("probes after 60 s and closes on success", async () => {
		const h = harness();
		await fail(h, 5);
		h.clock.now += BREAKER_OPEN_MS;
		h.script(ALLOW);
		expect(await h.engine.judge(request())).toMatchObject({ decision: "allow", source: "model" });
		expect(h.engine.state()).toMatchObject({
			status: "active",
			degradedSince: undefined,
			consecutiveFailures: 0,
			breakerOpenUntil: undefined,
		});
	});

	it("opens again for 60 s when the probe fails, keeping the degraded start", async () => {
		const h = harness();
		await fail(h, 5);
		const since = h.clock.now;
		h.clock.now += BREAKER_OPEN_MS;
		await fail(h, 1);
		expect(h.engine.state()).toMatchObject({
			status: "degraded",
			degradedSince: since,
			breakerOpenUntil: h.clock.now + BREAKER_OPEN_MS,
		});
		expect(h.calls).toHaveLength(6);
	});

	it("sends one probe at a time", async () => {
		const h = harness();
		await fail(h, 5);
		h.clock.now += BREAKER_OPEN_MS;
		h.script("hang");
		const probe = h.engine.judge(request("probe"));
		expect(await h.engine.judge(request("second"))).toMatchObject({ source: "unavailable" });
		expect(h.calls).toHaveLength(6);
		h.timers.at(-1)?.fire();
		await probe;
	});

	it("denies a cached allow and a path grant while open, and probes the model for a cached allow after 60 s", async () => {
		const h = harness();
		h.script(ALLOW);
		await h.engine.judge(request("make", false, ["/w/out"]));
		await fail(h, 5);
		expect(await h.engine.judge(request("make", false, ["/w/out"]))).toMatchObject({
			decision: "deny",
			source: "unavailable",
			detail: "the circuit breaker is open",
		});
		expect(await h.engine.judge(request("make dist", false, ["/w/out"]))).toMatchObject({ source: "unavailable" });
		h.clock.now += BREAKER_OPEN_MS;
		h.script(DENY);
		expect(await h.engine.judge(request("make", false, ["/w/out"]))).toMatchObject({
			decision: "deny",
			source: "model",
		});
		expect(h.calls).toHaveLength(7);
		expect(h.engine.status).toBe("active");
	});

	it("still answers a cached deny after 60 s without using the probe", async () => {
		const h = harness();
		h.script(DENY);
		await h.engine.judge(request("rm"));
		await fail(h, 5);
		h.clock.now += BREAKER_OPEN_MS;
		expect(await h.engine.judge(request("rm"))).toMatchObject({ decision: "deny", source: "cache" });
		expect(h.calls).toHaveLength(6);
		expect(h.engine.status).toBe("degraded");
	});

	it("lets no call already in flight when the breaker opened close it or extend it", async () => {
		const h = harness();
		const replies = Array.from({ length: 7 }, () => deferred());
		h.script(...replies);
		const pending = replies.map((_, i) => h.engine.judge(request(`burst ${i}`)));
		expect(h.calls).toHaveLength(7);
		for (const reply of replies.slice(0, 5)) reply.reject(new Error("boom"));
		await Promise.all(pending.slice(0, 5));
		const opened = h.engine.state();
		expect(opened).toMatchObject({ status: "degraded", degradedSince: h.clock.now, consecutiveFailures: 5 });
		h.clock.now += 1_000;
		replies[5]?.resolve({ stopReason: "stop", text: ALLOW });
		expect(await pending[5]).toMatchObject({ decision: "allow", source: "model" });
		replies[6]?.reject(new Error("late boom"));
		expect(await pending[6]).toMatchObject({ source: "unavailable" });
		expect(h.engine.state()).toEqual(opened);
		expect(await h.engine.judge(request("next"))).toMatchObject({ detail: "the circuit breaker is open" });
		expect(h.calls).toHaveLength(7);
	});

	it("starts the failure count again after a success", async () => {
		const h = harness();
		await fail(h, 4);
		h.script(ALLOW);
		await h.engine.judge(request());
		await fail(h, 4);
		expect(h.engine.state()).toMatchObject({ status: "active", consecutiveFailures: 4 });
	});
});

describe("JudgeEngine escalation", () => {
	it("escalates after 3 consecutive model denials, cached denials included, and an allow resets the run", async () => {
		const h = harness();
		h.script(DENY, DENY, ALLOW, DENY);
		await h.engine.judge(request("a"));
		await h.engine.judge(request("b"));
		await h.engine.judge(request("c"));
		expect(h.engine.escalation()).toBeUndefined();
		await h.engine.judge(request("d"));
		await h.engine.judge(request("d"));
		expect(h.engine.state().consecutiveDenials).toBe(2);
		await h.engine.judge(request("a"));
		expect(h.engine.escalation()).toBe("consecutive");
	});

	it("never counts unavailable denials", async () => {
		const h = harness();
		h.script(DENY);
		await h.engine.judge(request("a"));
		await fail(h, 4);
		h.script(DENY);
		await h.engine.judge(request("b"));
		await fail(h, 4);
		expect(h.engine.state()).toMatchObject({ consecutiveDenials: 2, sessionDenials: 2 });
		expect(h.engine.escalation()).toBeUndefined();
	});

	it("escalates after 20 model denials in the session", async () => {
		const h = harness();
		for (let i = 0; i < 20; i++) {
			h.script(DENY, ALLOW);
			await h.engine.judge(request(`deny ${i}`));
			await h.engine.judge(request(`allow ${i}`));
			if (i < 19) expect(h.engine.escalation()).toBeUndefined();
		}
		expect(h.engine.escalation()).toBe("session");
	});

	it("compares the session limit with the tree's denials past the watermark when it is given them", async () => {
		let treeDenials: number | undefined = 19;
		const h = harness({ sessionDenials: () => treeDenials });
		expect(h.engine.escalation()).toBeUndefined();
		treeDenials = 20;
		expect(h.engine.escalation()).toBe("session");
		// The engine's own count is not what decides while the tree answers.
		h.engine.acknowledgeEscalation();
		expect(h.engine.escalation()).toBe("session");
		treeDenials = 0;
		expect(h.engine.escalation()).toBeUndefined();
		// Without the tree, its own count decides.
		treeDenials = undefined;
		h.script(DENY);
		await h.engine.judge(request());
		expect(h.engine.state().sessionDenials).toBe(1);
		expect(h.engine.escalation()).toBeUndefined();
	});

	it("escalates after 5 minutes of degraded, and the human's continue restarts the clock", async () => {
		const h = harness();
		await fail(h, 5);
		h.clock.now += 5 * 60_000 - 1;
		expect(h.engine.escalation()).toBeUndefined();
		h.clock.now += 1;
		expect(h.engine.escalation()).toBe("degraded");
		h.engine.acknowledgeEscalation();
		expect(h.engine.escalation()).toBeUndefined();
		h.clock.now += 5 * 60_000;
		expect(h.engine.escalation()).toBe("degraded");
	});

	it("takes its thresholds from the policy", async () => {
		const h = harness({ escalateAfter: { consecutive: 1, degradedMinutes: 1 } });
		h.script(DENY);
		await h.engine.judge(request());
		expect(h.engine.escalation()).toBe("consecutive");
		h.engine.acknowledgeEscalation();
		expect(h.engine.state()).toMatchObject({ consecutiveDenials: 0, sessionDenials: 0 });
		await fail(h, 5);
		h.clock.now += 60_000;
		expect(h.engine.escalation()).toBe("degraded");
	});
});

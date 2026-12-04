// A child's link to the root's tree service (docs/plan.md P8, design "Subagents", "Fail closed"): the first hello at
// startup, which waits only while the root has not attached the child's token yet, and the 2 s heartbeat that closes
// the child once the root has been unreachable for 5 s.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { firstHello, HEARTBEAT_MS, ROOT_UNREACHABLE_MS, TreeHeartbeat } from "../../src/subagent/heartbeat.ts";

const conformance = { tags: ["conformance"] };

describe("TreeHeartbeat", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("says hello every 2 s and stays up while the root answers", async () => {
		const hello = vi.fn(async () => ({ child: "c1" }));
		const onLost = vi.fn();
		const beat = new TreeHeartbeat({ hello, onLost });
		beat.start();
		expect(hello).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 5);
		expect(hello).toHaveBeenCalledTimes(6);
		expect(onLost).not.toHaveBeenCalled();
		beat.stop();
		await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 5);
		expect(hello).toHaveBeenCalledTimes(6);
	});

	it("closes once the root has been unreachable for 5 s", conformance, async () => {
		let up = true;
		const hello = vi.fn(async () => {
			if (!up) throw Object.assign(new Error("connect ENOENT /x/tree.sock"), { code: "ENOENT" });
			return { child: "c1" };
		});
		const onLost = vi.fn();
		const beat = new TreeHeartbeat({ hello, onLost });
		beat.start();
		await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
		up = false;
		// The last answer came at 2 s, so the child closes at 7 s, not before.
		await vi.advanceTimersByTimeAsync(ROOT_UNREACHABLE_MS - 1);
		expect(onLost).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(onLost).toHaveBeenCalledTimes(1);
		expect(onLost.mock.calls[0]?.[0]).toMatch(/unreachable for 5 s.*ENOENT/);
		const calls = hello.mock.calls.length;
		await vi.advanceTimersByTimeAsync(HEARTBEAT_MS * 5);
		expect(hello.mock.calls.length).toBe(calls);
		expect(onLost).toHaveBeenCalledTimes(1);
	});

	it("closes when a hello never answers, without stacking more of them", conformance, async () => {
		const hello = vi.fn(() => new Promise<{ child: string }>(() => undefined));
		const onLost = vi.fn();
		new TreeHeartbeat({ hello, onLost }).start();
		await vi.advanceTimersByTimeAsync(ROOT_UNREACHABLE_MS);
		expect(hello).toHaveBeenCalledTimes(1);
		expect(onLost).toHaveBeenCalledTimes(1);
	});

	it("recovers from a short outage", async () => {
		let failures = 1;
		const hello = vi.fn(async () => {
			if (failures-- > 0) throw new Error("tree: no answer");
			return { child: "c1" };
		});
		const onLost = vi.fn();
		const beat = new TreeHeartbeat({ hello, onLost });
		beat.start();
		await vi.advanceTimersByTimeAsync(ROOT_UNREACHABLE_MS * 3);
		expect(onLost).not.toHaveBeenCalled();
		beat.stop();
	});
});

describe("firstHello", () => {
	it("returns the root's answer", async () => {
		await expect(firstHello(async () => ({ child: "c1" }))).resolves.toEqual({ child: "c1" });
	});

	it("waits while the root has not attached the token yet", async () => {
		let refusals = 2;
		const hello = vi.fn(async () => {
			if (refusals-- > 0) throw new Error("the token is not attached to a process yet");
			return { child: "c1" };
		});
		await expect(firstHello(hello, { retryMs: 1, withinMs: 1000 })).resolves.toEqual({ child: "c1" });
		expect(hello).toHaveBeenCalledTimes(3);
	});

	it("fails at once on any other refusal or error", conformance, async () => {
		const hello = vi.fn(async () => {
			throw new Error("unknown token");
		});
		await expect(firstHello(hello, { retryMs: 1, withinMs: 1000 })).rejects.toThrow(/unknown token/);
		expect(hello).toHaveBeenCalledTimes(1);
	});

	it("gives up once the wait passes its bound", async () => {
		const hello = vi.fn(async () => {
			throw new Error("the token is not attached to a process yet");
		});
		await expect(firstHello(hello, { retryMs: 5, withinMs: 30 })).rejects.toThrow(/not attached/);
		expect(hello.mock.calls.length).toBeGreaterThan(1);
	});
});

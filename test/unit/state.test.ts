import { describe, expect, it } from "vitest";
import { isMode, MODES, stricterOf } from "../../src/state/modes.ts";
import {
	footer,
	initialSession,
	reduceSession,
	type SessionEvent,
	type SessionState,
} from "../../src/state/session.ts";

const events: SessionEvent[] = [
	{ type: "recover" },
	{ type: "degrade", reason: "judge down" },
	{ type: "close", reason: "second" },
];

describe("session reducer", () => {
	it("never leaves closed, whatever the event", () => {
		const closed: SessionState = { status: "closed", reason: "first" };
		for (const event of events) expect(reduceSession(closed, event)).toEqual(closed);
	});

	it("never leaves closed over any sequence of events", () => {
		let state = reduceSession(initialSession, { type: "close", reason: "first" });
		for (let i = 0; i < 300; i++) state = reduceSession(state, events[i % events.length] as SessionEvent);
		expect(state).toEqual({ status: "closed", reason: "first" });
	});

	it("moves between active and degraded", () => {
		const degraded = reduceSession(initialSession, { type: "degrade", reason: "judge down" });
		expect(degraded.status).toBe("degraded");
		expect(reduceSession(degraded, { type: "recover" })).toEqual({ status: "active" });
	});

	it("shows the state and reason in the footer", () => {
		expect(footer({ status: "closed", reason: "sandbox not built" })).toBe("closed: sandbox not built");
	});
});

describe("modes", () => {
	it("orders auto, strict, sandbox-only", () => {
		expect(stricterOf("auto", "strict")).toBe("strict");
		expect(stricterOf("sandbox-only", "strict")).toBe("sandbox-only");
		expect(stricterOf("auto", "auto")).toBe("auto");
		for (const a of MODES) for (const b of MODES) expect(stricterOf(a, b)).toBe(stricterOf(b, a));
	});

	it("recognizes only the three modes", () => {
		expect(isMode("strict")).toBe(true);
		expect(isMode("off")).toBe(false);
	});
});

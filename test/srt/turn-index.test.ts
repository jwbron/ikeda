// The first command of a user turn sees every secret file that existed when the turn began (docs/evidence
// P2b-real-pi.md, "Secret file created mid-session"): the turn's index rebuild is waited for before the first wrap, and
// before the file worker's check. A real srt, with pi in memory and the faux model issuing one call per turn.
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { toolResults } from "../plugin/harness.ts";
import { resetSrt, type SrtHarness, startSrtHarness } from "./sandbox-harness.ts";

const conformance = { tags: ["conformance"], timeout: 120_000 };

let harness: SrtHarness | undefined;
afterEach(async () => {
	await harness?.dispose();
	harness = undefined;
});
afterAll(resetSrt);

const active = async () => {
	harness = await startSrtHarness({ tools: ["bash", "read"] });
	const ready = await harness.runtime.ready;
	expect(harness.runtime.state(), JSON.stringify(ready.reasons)).toEqual({ status: "active" });
	return harness;
};

/** Sends one user turn whose only call is `tool` with `args`, and returns its result with the call's duration. */
async function turn(h: SrtHarness, tool: string, args: Record<string, string>) {
	h.setResponses([
		fauxAssistantMessage(fauxToolCall(tool, args, { id: `t-${Date.now()}` }), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxText("done")),
	]);
	let started = 0;
	let ms = 0;
	const unsubscribe = h.session.subscribe((event) => {
		if (event.type === "tool_execution_start") started = performance.now();
		if (event.type === "tool_execution_end") ms = performance.now() - started;
	});
	const before = toolResults(h.session).length;
	try {
		await h.session.prompt("run");
	} finally {
		unsubscribe();
	}
	const [result] = toolResults(h.session).slice(before);
	return { result, ms };
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

describe("a secret file created between user turns", () => {
	it("is refused to the first bash command of the next turn", conformance, async () => {
		const h = await active();
		// Let the startup build settle, so the files below are created after the index the session holds.
		await h.runtime.sandbox()?.index.current();
		const env = h.fake.path("x/.env");
		mkdirSync(h.fake.path("x"), { recursive: true });
		writeFileSync(env, "TURN-SECRET-env\n");
		const { result } = await turn(h, "bash", { command: `cat ${env}` });
		expect(result?.text).not.toContain("TURN-SECRET-env");
		expect(result?.isError).toBe(true);
	});

	it("is refused to bash and read when only the index knows it (a symlink's target)", conformance, async () => {
		const h = await active();
		await h.runtime.sandbox()?.index.current();
		// No component of the target's path matches a read pattern: only the index, through the link, knows it.
		const target = h.fake.path("z/plain.txt");
		mkdirSync(h.fake.path("z"), { recursive: true });
		mkdirSync(h.fake.path("y"), { recursive: true });
		writeFileSync(target, "TURN-SECRET-target\n");
		symlinkSync(target, h.fake.path("y/.env"));
		const bash = await turn(h, "bash", { command: `cat ${target}` });
		expect(bash.result?.text).not.toContain("TURN-SECRET-target");
		expect(bash.result?.isError).toBe(true);
		// A fresh file for the file tool's turn, so the bash turn's rebuild did not already cover it.
		const second = h.fake.path("z/plain2.txt");
		writeFileSync(second, "TURN-SECRET-second\n");
		symlinkSync(second, h.fake.path("y/.env.local"));
		const read = await turn(h, "read", { path: second });
		expect(read.result?.text).not.toContain("TURN-SECRET-second");
		expect(read.result?.text).toMatch(/ikeda refused/);
		expect(h.runtime.state()).toEqual({ status: "active" });
	});

	it("costs the first call of a turn the rebuild's time, measured on the fake home", conformance, async () => {
		const h = await active();
		const session = h.runtime.sandbox();
		if (!session) throw new Error("no sandbox");
		await session.index.current();
		const command = `cat ${join(h.project, "README.md")} 2>/dev/null; true`;
		const first: number[] = [];
		const second: number[] = [];
		const wait: number[] = [];
		for (let i = 0; i < 5; i++) {
			// One turn, two calls in sequence: only the first waits for the turn's rebuild.
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("bash", { command }, { id: `a-${i}` }), { stopReason: "toolUse" }),
				fauxAssistantMessage(fauxToolCall("bash", { command }, { id: `b-${i}` }), { stopReason: "toolUse" }),
				fauxAssistantMessage(fauxText("done")),
			]);
			const starts = new Map<string, number>();
			const unsubscribe = h.session.subscribe((event) => {
				if (event.type === "tool_execution_start") starts.set(event.toolCallId, performance.now());
				if (event.type === "tool_execution_end")
					(event.toolCallId.startsWith("a-") ? first : second).push(
						performance.now() - (starts.get(event.toolCallId) ?? 0),
					);
			});
			try {
				await h.session.prompt("run");
			} finally {
				unsubscribe();
			}
			// The rebuild alone, as the input handler starts it.
			const started = performance.now();
			session.index.rebuildForTurn();
			await session.index.current();
			wait.push(performance.now() - started);
		}
		const walkMs = (await session.index.current()).ms;
		const show = (values: number[]) => `${values.map(Math.round).join(", ")} ms (median ${Math.round(median(values))})`;
		console.log(
			`turn-index latency: first call ${show(first)}, second call ${show(second)}, ` +
				`rebuild wait alone ${show(wait)}, walk ${walkMs} ms over ${(await session.index.current()).entries} entries`,
		);
		expect(first).toHaveLength(5);
		expect(second).toHaveLength(5);
	});
});

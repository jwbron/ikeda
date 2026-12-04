// Self-test of the srt harness and the mock model: a real pi from node_modules with the ikeda extension runs a
// scripted bash call against the mock model, under a fake HOME, and the events and recorded requests line up.
import { afterEach, describe, expect, it } from "vitest";
import { type HarnessRun, runPi } from "./harness.ts";

// A real pi start runs ikeda's whole startup canary, about 4 s on macos alone and more under a parallel run, so the test
// waits as long as runPi's own 30 s limit plus its cleanup.
const realPi = { timeout: 60_000 };

describe("srt harness", () => {
	let run: HarnessRun | undefined;
	afterEach(async () => {
		await run?.cleanup();
		run = undefined;
	});

	it("replays a scripted tool call through a real pi and records the model requests", realPi, async () => {
		run = await runPi({
			prompt: "write the marker file",
			turns: [
				{ text: "writing it", toolCalls: [{ name: "bash", arguments: { command: "echo harness-ok > marker.txt" } }] },
				(request) => ({ text: `saw ${request.messages.length} messages` }),
			],
		});
		expect(run.exitCode, run.stderr).toBe(0);
		expect(run.events[0]).toMatchObject({ type: "session", cwd: run.home.project });
		// The tool result's content is whatever ikeda decides (it blocks every call until the sandbox exists), so
		// only its arrival is asserted: the call ran through pi's tool path and its result went back to the model.
		expect(run.ofType("tool_execution_start")).toMatchObject([{ toolName: "bash" }]);
		expect(run.ofType("tool_execution_end")).toHaveLength(1);
		expect(run.ofType("agent_settled")).toHaveLength(1);
		expect(run.model.requests).toHaveLength(2);
		expect(run.model.requests[0]?.tools).toContain("bash");
		expect(run.model.requests[1]?.messages.at(-1)).toMatchObject({ role: "tool" });
		expect(run.model.pending).toBe(0);
		expect(run.model.overruns).toBe(0);
	});

	it("runs pi under the fake home, where it finds the mock model's provider", realPi, async () => {
		// The harness sets HOME and not PI_CODING_AGENT_DIR, so pi can only know the mock provider from
		// <fake home>/.pi/agent/models.json. A pi reading the real home would fail to resolve the model.
		run = await runPi({ prompt: "hello", turns: [{ text: "hi" }] });
		expect(run.exitCode, run.stderr).toBe(0);
		expect(run.model.requests).toHaveLength(1);
		expect(run.stateDir.startsWith(`${run.home.home}/`)).toBe(true);
	});

	it("fails pi when an extension path does not load, so the ikeda extension is really loaded", realPi, async () => {
		run = await runPi({ prompt: "x", turns: [{ text: "x" }], args: ["--extension", "/nonexistent/ikeda-probe.ts"] });
		expect(run.exitCode).not.toBe(0);
		expect(run.stderr).toContain("Failed to load extension");
		expect(run.model.requests).toHaveLength(0);
	});
});

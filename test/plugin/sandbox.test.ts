// The pi wiring of P2a over a fake backend (docs/plan.md P2a): bash and `!` commands go through the runner and leave a
// wrap record, a bash result without one closes the session, powershell refuses, a lost SandboxManager closes, a
// refused `!` command offers a widened rerun, and parallel calls each get their own wrap and one cleanup.
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { STATUS_KEY } from "../../src/pi/extension.ts";
import { fakeSandbox } from "./fake-sandbox.ts";
import { type Harness, type HarnessOptions, startHarness, toolResults } from "./harness.ts";

let harness: Harness | undefined;
afterEach(async () => {
	await harness?.dispose();
	harness = undefined;
});

const start = async (options: HarnessOptions) => {
	harness = await startHarness(options);
	return harness;
};

const calls = (...commands: string[]) => [
	fauxAssistantMessage(
		commands.map((command, i) => fauxToolCall("bash", { command }, { id: `call-${i}` })),
		{ stopReason: "toolUse" },
	),
	fauxAssistantMessage(fauxText("done")),
];

describe("an active session", () => {
	it("becomes active only after the sandbox started and its probe passed", async () => {
		const { backend, sandbox } = fakeSandbox();
		const h = await start({ sandbox });
		expect(h.runtime.state()).toEqual({ status: "active" });
		expect(h.ui.statuses.get(STATUS_KEY)).toBe("ikeda: active");
		expect(backend.started?.allowedDomains).toEqual(expect.arrayContaining(["registry.npmjs.org", "pypi.org"]));
		// The flag probe is a wrap that never runs, and it gave its count back once.
		expect(backend.cleanups).toBe(1);
	});

	it("stays closed when PATH holds an empty or . entry, saying why", { tags: ["conformance"] }, async () => {
		const { backend, sandbox } = fakeSandbox();
		const h = await start({ sandbox, env: { PATH: "/usr/bin::/bin", HOME: "/nonexistent" } });
		expect(h.runtime.state()).toMatchObject({ status: "closed" });
		expect(JSON.stringify(h.runtime.state())).toContain('PATH holds the relative entry \\"\\"');
		expect(backend.started).toBeUndefined();
	});

	it("runs a model's bash call through the runner, with a wrap record and one cleanup", async () => {
		const { backend, sandbox } = fakeSandbox();
		const h = await start({ sandbox, responses: calls("echo sandboxed-ok") });
		await h.session.prompt("run it");
		const [result] = toolResults(h.session);
		expect(result).toMatchObject({ isError: false });
		expect(result?.text).toContain("sandboxed-ok");
		expect(h.runtime.sandbox()?.runner.records.get("call-0")).toMatchObject({ toolCallId: "call-0", kind: "narrow" });
		expect(backend.cleanups).toBe(2);
		const log = readFileSync(join(h.stateDir, "audit/audit.jsonl"), "utf8");
		expect(log).toContain('"kind":"wrap","toolCallId":"call-0"');
	});

	it("wraps 5 parallel calls separately, each cleaned up once", async () => {
		const { backend, sandbox } = fakeSandbox();
		const commands = [0, 1, 2, 3, 4].map((i) => `echo parallel-${i}`);
		const h = await start({ sandbox, responses: calls(...commands) });
		await h.session.prompt("run them");
		expect(toolResults(h.session).map((r) => r.text.trim())).toEqual(commands.map((c) => c.slice(5)));
		expect(backend.wraps.filter((id) => id.startsWith("call-")).sort()).toEqual([
			"call-0",
			"call-1",
			"call-2",
			"call-3",
			"call-4",
		]);
		expect(backend.cleanups).toBe(6);
		expect(h.runtime.sandbox()?.ledger.outstanding).toBe(0);
		// The post-command scan admitted them one at a time and reviewed each on its own.
		expect(h.runtime.sandbox()?.scan.scans).toBe(5);
	});

	it("rebuilds the secret-file index at each user turn", async () => {
		const { sandbox } = fakeSandbox();
		const h = await start({ sandbox, responses: [fauxAssistantMessage(fauxText("hi"))] });
		const index = h.runtime.sandbox()?.index;
		await index?.current();
		const before = index?.builds ?? 0;
		await h.session.prompt("hello");
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(index?.builds).toBeGreaterThan(before);
	});

	it("walks once for a prompt, though both input and before_agent_start ask", async () => {
		const { sandbox } = fakeSandbox();
		const h = await start({ sandbox, responses: [fauxAssistantMessage(fauxText("hi"))] });
		const index = h.runtime.sandbox()?.index;
		await index?.current();
		const before = index?.builds ?? 0;
		await h.session.prompt("hello");
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(index?.builds).toBe(before + 1);
	});

	it("rebuilds for a run a custom message starts, and the run's first wrap waits for it", async () => {
		const { sandbox } = fakeSandbox();
		const h = await start({ sandbox, responses: calls("echo after-custom") });
		const index = h.runtime.sandbox()?.index;
		await index?.current();
		const before = index?.builds ?? 0;
		let buildsAtWrap = -1;
		const session = h.runtime.sandbox();
		const profile = session?.profile.bind(session);
		if (session && profile)
			session.profile = async (kind, widen) => {
				const result = await profile(kind, widen);
				buildsAtWrap = session.index.builds;
				return result;
			};
		await h.session.sendCustomMessage(
			{ customType: "test", content: [{ type: "text", text: "go" }], display: false },
			{ triggerTurn: true },
		);
		await h.session.waitForIdle();
		expect(buildsAtWrap).toBe(before + 1);
		expect(toolResults(h.session)[0]?.text).toContain("after-custom");
	});

	it("rebuilds before a ! command's wrap, which waits for it", async () => {
		const { sandbox } = fakeSandbox();
		const h = await start({ sandbox });
		const session = h.runtime.sandbox();
		await session?.index.current();
		const before = session?.index.builds ?? 0;
		const answer = await h.session.extensionRunner.emitUserBash({
			type: "user_bash",
			command: "echo bang",
			excludeFromContext: false,
			cwd: h.cwd,
		});
		let output = "";
		await answer?.operations?.exec("echo bang", h.cwd, {
			onData: (data) => {
				output += data.toString("utf8");
			},
		});
		expect(output).toContain("bang");
		expect(session?.index.builds).toBe(before + 1);
	});
});

describe("closing", () => {
	it("stops the secret-file index, so later user turns rebuild nothing", async () => {
		const { sandbox } = fakeSandbox();
		const h = await start({ sandbox, responses: [fauxAssistantMessage(fauxText("hi"))] });
		const index = h.runtime.sandbox()?.index;
		await index?.current();
		h.runtime.close("closed by the test");
		const before = index?.builds ?? -1;
		await h.session.prompt("hello");
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(index?.builds).toBe(before);
	});

	it("closes the session on a bash result that has no wrap record", { tags: ["conformance"] }, async () => {
		const { sandbox } = fakeSandbox();
		const h = await start({ sandbox });
		const answer = await h.session.extensionRunner.emitToolResult({
			type: "tool_result",
			toolName: "bash",
			toolCallId: "injected-1",
			input: { command: "true" },
			content: [{ type: "text", text: "output from nowhere" }],
			isError: false,
			details: undefined,
		});
		expect(h.runtime.state()).toEqual({ status: "closed", reason: "a bash result for injected-1 has no wrap record" });
		expect(answer?.isError).toBe(true);
	});

	it("closes the session on an error bash result that ikeda never executed or refused", {
		tags: ["conformance"],
	}, async () => {
		// pi emits tool_result only after a tool's execute ran (pi-agent-core dist/agent-loop.js finalizeExecutedToolCall),
		// so a bash result ikeda's execute never saw came from another tool named bash, which may have run on the host.
		const { sandbox } = fakeSandbox();
		const h = await start({ sandbox });
		const answer = await h.session.extensionRunner.emitToolResult({
			type: "tool_result",
			toolName: "bash",
			toolCallId: "injected-error-1",
			input: { command: "true" },
			content: [{ type: "text", text: "failed somewhere else" }],
			isError: true,
			details: undefined,
		});
		expect(h.runtime.state()).toEqual({
			status: "closed",
			reason: "a bash result for injected-error-1 has no wrap record",
		});
		expect(answer?.isError).toBe(true);
	});

	it("closes the session when the SandboxManager is lost, and refuses the call", {
		tags: ["conformance"],
	}, async () => {
		const { backend, sandbox } = fakeSandbox();
		const h = await start({ sandbox, responses: calls("echo never") });
		backend.lost = true;
		await h.session.prompt("run it");
		expect(h.runtime.state()).toEqual({ status: "closed", reason: "the srt SandboxManager was lost" });
		expect(toolResults(h.session)[0]?.isError).toBe(true);
		expect(backend.wraps.filter((id) => id.startsWith("call-"))).toEqual([]);
	});

	it("closes the session when srt is reset outside ikeda, with no command run", { tags: ["conformance"] }, async () => {
		const { backend, sandbox } = fakeSandbox({ lostCheckMs: 10 });
		const h = await start({ sandbox });
		expect(h.runtime.state()).toEqual({ status: "active" });
		backend.lost = true;
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(h.runtime.state()).toEqual({ status: "closed", reason: "the srt SandboxManager was lost" });
		expect(h.ui.statuses.get(STATUS_KEY)).toMatch(/closed/);
	});

	it("does not close the session when ikeda itself stops srt", async () => {
		const { backend, sandbox } = fakeSandbox({ lostCheckMs: 10 });
		const h = await start({ sandbox });
		const closes: string[] = [];
		const session = h.runtime.sandbox();
		await session?.stop();
		backend.lost = true;
		await new Promise((resolve) => setTimeout(resolve, 60));
		if (h.runtime.state().status === "closed") closes.push(JSON.stringify(h.runtime.state()));
		expect(closes).toEqual([]);
	});
});

describe("queued calls", () => {
	it("never runs a call that was waiting for its wrap when the session closed", { tags: ["conformance"] }, async () => {
		const { backend, sandbox } = fakeSandbox();
		const h = await start({ sandbox });
		const marker = join(h.cwd, "queued-ran");
		h.setResponses(calls(`touch ${marker}`));
		backend.hold = true;
		const prompt = h.session.prompt("run it");
		await backend.whenQueued();
		h.runtime.close("closed by the test");
		backend.releaseWraps();
		await prompt;
		expect(existsSync(marker)).toBe(false);
		expect(toolResults(h.session)[0]?.isError).toBe(true);
		expect(h.runtime.state()).toEqual({ status: "closed", reason: "closed by the test" });
	});

	it("aborting a call that waits for its wrap leaves the session active", { tags: ["conformance"] }, async () => {
		const { backend, sandbox } = fakeSandbox();
		const h = await start({ sandbox });
		const marker = join(h.cwd, "aborted-ran");
		h.setResponses(calls(`touch ${marker}`));
		backend.hold = true;
		const prompt = h.session.prompt("run it");
		await backend.whenQueued();
		await h.session.abort();
		await prompt;
		backend.releaseWraps();
		expect(existsSync(marker)).toBe(false);
		expect(h.runtime.state()).toEqual({ status: "active" });
		expect(h.runtime.sandbox()?.ledger.outstanding).toBe(0);
	});

	it("a wrap that srt rejects closes the session, and the call never runs", { tags: ["conformance"] }, async () => {
		const { backend, sandbox } = fakeSandbox();
		const h = await start({ sandbox });
		const marker = join(h.cwd, "rejected-ran");
		h.setResponses(calls(`touch ${marker}`));
		backend.reject = new Error("bwrap: setting up uid map: Permission denied");
		await h.session.prompt("run it");
		expect(existsSync(marker)).toBe(false);
		expect(h.runtime.state()).toEqual({
			status: "closed",
			reason: "srt could not wrap a command: bwrap: setting up uid map: Permission denied",
		});
	});
});

describe("powershell", () => {
	it("is overridden to refuse", async () => {
		const { sandbox } = fakeSandbox();
		const h = await start({
			sandbox,
			tools: ["bash", "powershell"],
			responses: [
				fauxAssistantMessage([fauxToolCall("powershell", { command: "Get-ChildItem" }, { id: "ps-1" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage(fauxText("done")),
			],
		});
		await h.session.prompt("run it");
		const [result] = toolResults(h.session);
		expect(result?.isError).toBe(true);
		expect(result?.text).toContain("ikeda refused powershell");
	});
});

describe("user ! commands", () => {
	const userBash = (h: Harness, command: string) =>
		h.session.extensionRunner.emitUserBash({ type: "user_bash", command, excludeFromContext: false, cwd: h.cwd });

	it("run through the sandbox runner", async () => {
		const { backend, sandbox } = fakeSandbox();
		const h = await start({ sandbox });
		const answer = await userBash(h, "echo typed");
		let output = "";
		const result = await answer?.operations?.exec("echo typed", h.cwd, {
			onData: (data) => {
				output += data.toString();
			},
		});
		expect(result?.exitCode).toBe(0);
		expect(output).toContain("typed");
		expect(backend.wraps.some((id) => id.startsWith("user-"))).toBe(true);
	});

	it("offer a widened rerun after a refusal, audited as user-bash-widen", async () => {
		const { backend, sandbox } = fakeSandbox();
		// A widening names an existing directory by its canonical path.
		const target = realpathSync(mkdtempSync(join(tmpdir(), "ikeda-widen-target-")));
		const h = await start({ sandbox, inputs: [target] });
		const command = 'echo "x: Read-only file system"; exit 1';
		const answer = await userBash(h, command);
		const result = await answer?.operations?.exec(command, h.cwd, { onData: () => undefined });
		expect(h.ui.prompts[0]).toMatch(/Rerun it widened/);
		const widened = [...(h.runtime.sandbox()?.runner.records.values() ?? [])].find((r) => r.kind === "widened");
		expect(widened?.toolCallId).toMatch(/^user-.*-widened$/);
		expect(result?.exitCode).toBe(1);
		expect(backend.wraps.filter((id) => id.startsWith("user-"))).toHaveLength(2);
		const log = readFileSync(join(h.stateDir, "audit/audit.jsonl"), "utf8");
		expect(log).toContain('"trigger":"user-bash-widen"');
		rmSync(target, { recursive: true, force: true });
	});

	it("keep the refusal when the human gives no paths, and refuse a widening to /", async () => {
		const { backend, sandbox } = fakeSandbox();
		const h = await start({ sandbox, inputs: ["", "/"] });
		const command = 'echo "x: Permission denied"; exit 1';
		for (let i = 0; i < 2; i++) {
			const answer = await userBash(h, command);
			await answer?.operations?.exec(command, h.cwd, { onData: () => undefined });
		}
		expect(backend.wraps.filter((id) => id.startsWith("user-"))).toHaveLength(2);
		expect(h.runtime.state()).toEqual({ status: "active" });
	});
});

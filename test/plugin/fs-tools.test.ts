// P2b in the plugin layer: ikeda's file tools under pi's built-in names, forwarded to the file worker. The fake
// backend runs the worker on the host (its wrap returns the command as is), so these tests check the wiring, the
// results against pi's own tools, the worker's own policy checks, and the crash and hang handling. The srt layer
// repeats the security outcomes with the worker inside a real sandbox.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createFindToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import { WORKER_GONE } from "../../src/fs/client.ts";
import { registerFileTools } from "../../src/pi/fs-tools.ts";
import { type CommandKiller, NO_MARKER_READS } from "../../src/sandbox/cleanup.ts";
import { EXPECTED_ERRORS, writeFixtureTree } from "../fixtures/fs-cases.ts";
import { fakeSandbox } from "./fake-sandbox.ts";
import { compareCases, ikedaTool, trees } from "./fs-conformance.ts";
import { type Harness, startHarness, toolResults } from "./harness.ts";

process.env.PI_OFFLINE = "1";

const open: Harness[] = [];
afterEach(async () => {
	for (const h of open.splice(0)) await h.dispose();
});

async function start(options: Parameters<typeof startHarness>[0] = {}): Promise<Harness> {
	const { sandbox } = fakeSandbox({ fileWorker: true });
	const h = await startHarness({ sandbox, tools: ["read", "write", "edit", "grep", "find", "ls"], ...options });
	open.push(h);
	return h;
}

const call = (h: Harness, tool: "read" | "write" | "edit" | "grep" | "find" | "ls", params: Record<string, unknown>) =>
	ikedaTool(h, tool)("t", params as never, undefined, undefined, { cwd: h.cwd } as never);

const until = async (check: () => boolean, ms = 10000) => {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("timed out waiting");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
};

describe("file tools through the worker", () => {
	test("results match pi's own tools on the fixture", { tags: ["conformance"], timeout: 60000 }, async () => {
		const h = await start();
		expect(h.runtime.state().status).toBe("active");
		const piRoot = join(h.cwd, "conf-pi");
		const ikedaRoot = join(h.cwd, "conf-ikeda");
		writeFixtureTree(piRoot);
		writeFixtureTree(ikedaRoot);
		const compared = await compareCases(h, piRoot, ikedaRoot);
		for (const { name, pi, ikeda } of compared) expect({ name, ...ikeda }).toEqual({ name, ...pi });
		// The comparison is not vacuous: only the cases meant to fail failed.
		expect(compared.filter((c) => c.pi.error !== undefined).map((c) => c.name)).toEqual(EXPECTED_ERRORS);
		const after = trees(piRoot, ikedaRoot);
		expect(after.ikeda).toEqual(after.pi);
	});

	test("a model's read call goes to the worker, which refuses a .env by name", async () => {
		const h = await start({
			projectFiles: { ".env": "TOKEN=IKEDA-FAKE-FIXTURE-env\n" },
			responses: [
				fauxAssistantMessage([fauxToolCall("read", { path: ".env" }, { id: "r-1" })]),
				fauxAssistantMessage(fauxText("done")),
			],
		});
		await h.session.prompt("read it");
		const [result] = toolResults(h.session);
		expect(result?.isError).toBe(true);
		expect(result?.text).toContain("ikeda refused");
		expect(result?.text).not.toContain("IKEDA-FAKE-FIXTURE");
	});

	test("grep and find refuse an explicit denied name and skip it in their walks", {
		tags: ["conformance"],
	}, async () => {
		const h = await start({ projectFiles: { "app.txt": "TOKEN here\n", ".env": "TOKEN=IKEDA-FAKE-FIXTURE-env\n" } });
		await expect(call(h, "grep", { pattern: "TOKEN", path: ".env" })).rejects.toThrow(/ikeda refused/);
		await expect(call(h, "find", { pattern: "*", path: ".env" })).rejects.toThrow(/ikeda refused/);
		const grep = JSON.stringify(await call(h, "grep", { pattern: "TOKEN" }));
		expect(grep).toContain("app.txt");
		expect(grep).not.toContain("IKEDA-FAKE-FIXTURE");
		const found = JSON.stringify(await call(h, "find", { pattern: "*" }));
		expect(found).toContain("app.txt");
		expect(found).not.toContain(".env");
	});

	test("denied names are refused in any case on darwin, and match exactly on linux", async () => {
		const h = await start({
			projectFiles: {
				"app.txt": "TOKEN here\n",
				".ENV": "TOKEN=IKEDA-FAKE-FIXTURE-upper\n",
				".Env.Local": "TOKEN=IKEDA-FAKE-FIXTURE-mixed\n",
			},
		});
		const grep = JSON.stringify(await call(h, "grep", { pattern: "TOKEN" }));
		const found = JSON.stringify(await call(h, "find", { pattern: "*" }));
		expect(grep).toContain("app.txt");
		if (process.platform === "darwin") {
			await expect(call(h, "read", { path: ".ENV" })).rejects.toThrow(/ikeda refused: .*secret by name/);
			await expect(call(h, "read", { path: ".Env.Local" })).rejects.toThrow(/ikeda refused: .*secret by name/);
			await expect(call(h, "grep", { pattern: "TOKEN", path: ".ENV" })).rejects.toThrow(/ikeda refused/);
			await expect(call(h, "write", { path: "agents.md", content: "x" })).rejects.toThrow(/protected name/);
			expect(grep).not.toContain("IKEDA-FAKE-FIXTURE");
			expect(found).not.toMatch(/\.env/i);
		} else {
			expect(JSON.stringify(await call(h, "read", { path: ".ENV" }))).toContain("IKEDA-FAKE-FIXTURE-upper");
			await expect(call(h, "write", { path: "agents.md", content: "x" })).resolves.toBeDefined();
			expect(grep).toContain("IKEDA-FAKE-FIXTURE-mixed");
			expect(found).toContain(".Env.Local");
		}
	});

	test("a write outside the writable roots fails", { tags: ["conformance"] }, async () => {
		const h = await start();
		const outside = join(h.home, "outside.txt");
		await expect(call(h, "write", { path: outside, content: "x" })).rejects.toThrow(/ikeda refused/);
		await expect(call(h, "write", { path: "AGENTS.md", content: "x" })).rejects.toThrow(/protected name/);
		await expect(call(h, "write", { path: "ok.txt", content: "fine" })).resolves.toBeDefined();
	});

	test("a read or edit of a FIFO is refused without blocking", { tags: ["conformance"], timeout: 10000 }, async () => {
		const h = await start();
		expect(spawnSync("mkfifo", [join(h.cwd, "pipe")]).status).toBe(0);
		await expect(call(h, "read", { path: "pipe" })).rejects.toThrow(/not a regular file/);
		await expect(call(h, "edit", { path: "pipe", edits: [{ oldText: "a", newText: "b" }] })).rejects.toThrow(
			/ikeda refused: .*not a regular file/,
		);
		await expect(call(h, "grep", { pattern: "a", path: "pipe" })).rejects.toThrow(/not a regular file/);
	});

	test("killing the worker once restarts it, twice closes the session", { tags: ["conformance"] }, async () => {
		const h = await start({ projectFiles: { "a.txt": "hello\n" } });
		const files = h.runtime.sandbox()?.files;
		if (!files) throw new Error("no sandbox");
		const first = files.running?.hostPid;
		process.kill(first as number, "SIGKILL");
		await until(() => files.running !== undefined && files.running.hostPid !== first);
		expect(h.runtime.state().status).toBe("active");
		await expect(call(h, "read", { path: "a.txt" })).resolves.toBeDefined();
		process.kill(files.running?.hostPid as number, "SIGKILL");
		await until(() => h.runtime.state().status === "closed");
		expect(h.runtime.state()).toMatchObject({ reason: expect.stringContaining("file worker failed twice") });
		await expect(call(h, "read", { path: "a.txt" })).rejects.toThrow(/session is closed/);
	});

	test("a hung worker is killed and counts as a crash", async () => {
		const { sandbox } = fakeSandbox({ fileWorker: true, workerSettings: { pingMs: 50, hangMs: 400 } });
		const h = await startHarness({ sandbox });
		open.push(h);
		const files = h.runtime.sandbox()?.files;
		const first = files?.running?.hostPid as number;
		process.kill(first, "SIGSTOP");
		try {
			await until(() => (files?.crashCount ?? 0) === 1 && files?.running?.hostPid !== first);
		} finally {
			try {
				process.kill(first, "SIGCONT");
			} catch {
				// Killed, as expected.
			}
		}
		expect(h.runtime.state().status).toBe("active");
	});

	test("a call made after a crash waits for the restarted worker", async () => {
		const h = await start({ projectFiles: { "a.txt": "hello\n" } });
		const files = h.runtime.sandbox()?.files;
		if (!files) throw new Error("no sandbox");
		files.crashForTest();
		expect(JSON.stringify(await call(h, "read", { path: "a.txt" }))).toContain("hello");
		expect(files.crashCount).toBe(1);
	});

	test("a call in flight when the worker crashes fails, with no fallback to the host", async () => {
		const { sandbox } = fakeSandbox({ fileWorker: true, workerSettings: { test: true } });
		const h = await startHarness({ sandbox, projectFiles: { "a.txt": "hello\n" } });
		open.push(h);
		const files = h.runtime.sandbox()?.files;
		if (!files) throw new Error("no sandbox");
		// The call stops inside the worker, after its first check, and the worker dies there.
		const inFlight = files.call("read", { path: "a.txt" }, h.cwd, {
			pauseAt: "open",
			onPause: () => files.crashForTest(),
		});
		await expect(inFlight).rejects.toThrow(WORKER_GONE);
		expect(files.crashCount).toBe(1);
		expect(h.runtime.state().status).toBe("active");
	});

	test("a long edit does not count as a hang", { timeout: 120_000 }, async () => {
		// pi's edit computes its diff synchronously, which takes seconds on a large file: liveness must not depend on it.
		const { sandbox } = fakeSandbox({ fileWorker: true, workerSettings: { pingMs: 50, hangMs: 300 } });
		const lines = Array.from({ length: 4000 }, (_, i) => `line ${i} ${"x".repeat(i % 50)}`);
		const h = await startHarness({
			sandbox,
			tools: ["edit"],
			projectFiles: { "big.txt": `${lines.join("\n")}\n` },
		});
		open.push(h);
		const files = h.runtime.sandbox()?.files;
		const oldText = lines.join("\n");
		const newText = lines.map((line, i) => (i % 2 === 0 ? `${line} changed` : line)).join("\n");
		const started = Date.now();
		await call(h, "edit", { path: "big.txt", edits: [{ oldText, newText }] });
		const took = Date.now() - started;
		expect(took).toBeGreaterThan(3 * 300);
		expect(files?.crashCount).toBe(0);
		expect(h.runtime.state().status).toBe("active");
		expect(readFileSync(join(h.cwd, "big.txt"), "utf8")).toBe(`${newText}\n`);
	});

	test("find with its limit hit returns that many matching results and pi's notice", {
		tags: ["conformance"],
	}, async () => {
		const h = await start();
		for (let i = 0; i < 9; i++) writeFileSync(join(h.cwd, `page-0${i}.md`), "x");
		const pi = await createFindToolDefinition(h.cwd).execute(
			"p",
			{ pattern: "page-0*", limit: 3 },
			undefined,
			undefined,
			{
				cwd: h.cwd,
			} as never,
		);
		const ikeda = (await call(h, "find", { pattern: "page-0*", limit: 3 })) as typeof pi;
		const text = (result: typeof pi) => (result.content[0] as { text: string }).text.split("\n\n");
		const [found = "", notice] = text(ikeda);
		// fd walks in parallel, so which three come back varies on both sides: each must be a match.
		expect(found.split("\n")).toHaveLength(3);
		for (const line of found.split("\n")) expect(line).toMatch(/^page-0\d\.md$/);
		expect(notice).toBe(text(pi)[1]);
		expect(ikeda.details).toEqual(pi.details);
	});

	test("/reload stops the old worker and the new runtime's file tools work", async () => {
		const h = await start({ projectFiles: { "a.txt": "hello\n" } });
		const old = h.runtime.sandbox()?.files.running?.hostPid as number;
		await h.session.reload();
		const second = h.currentRuntime();
		await second.ready;
		expect(second.state()).toEqual({ status: "active" });
		expect(second.sandbox()?.files.running?.hostPid).not.toBe(old);
		expect(() => process.kill(old, 0)).toThrow();
		expect(JSON.stringify(await call(h, "read", { path: "a.txt" }))).toContain("hello");
	});

	test("a closed session refuses every file tool", async () => {
		const h = await start({ projectFiles: { "a.txt": "hello\n" } });
		h.runtime.close("test close");
		for (const tool of ["read", "write", "edit", "grep", "find", "ls"] as const)
			await expect(call(h, tool, { path: "a.txt", pattern: "x", content: "x", edits: [] })).rejects.toThrow(
				/session is closed/,
			);
	});
});

describe("registration", () => {
	test("the edit renderer never computes its preview from pi's process", () => {
		const seen: unknown[] = [];
		const registered: Array<{ name: string; renderCall?: (...args: unknown[]) => unknown }> = [];
		const template = (name: string) => ({
			name,
			label: name,
			description: name,
			parameters: {},
			execute: async () => ({ content: [], details: undefined }),
			renderCall: (_args: unknown, _theme: unknown, context: unknown) => {
				seen.push(context);
				return undefined;
			},
		});
		const templates = Object.fromEntries(
			["read", "write", "edit", "grep", "find", "ls"].map((name) => [name, template(name)]),
		) as never;
		registerFileTools(
			{ registerTool: (tool: unknown) => registered.push(tool as (typeof registered)[number]) } as never,
			{ state: () => ({ status: "active" }), ready: Promise.resolve(), sandbox: () => undefined } as never,
			"/",
			templates,
		);
		expect(registered.map((tool) => tool.name)).toEqual(["read", "write", "edit", "grep", "find", "ls"]);
		registered.find((tool) => tool.name === "edit")?.renderCall?.({}, {}, { argsComplete: true, cwd: "/" });
		expect(seen).toEqual([{ argsComplete: false, cwd: "/" }]);
	});
});

describe("the process teardown", () => {
	/** A killer whose kills take 150 ms, recording when each kill ends and when it stops. */
	const recordingKiller = (events: string[], startFails = false): CommandKiller => ({
		markerReads: () => NO_MARKER_READS,
		async killCommandTree() {
			events.push("kill started");
			await new Promise((resolve) => setTimeout(resolve, 150));
			events.push("kill ended");
			return true;
		},
		async start() {
			if (startFails) throw new Error("no python3");
		},
		async stop() {
			events.push("killer stopped");
		},
	});

	const startWith = async (events: string[], startFails = false) => {
		const { sandbox } = fakeSandbox({ fileWorker: true, killer: recordingKiller(events, startFails) });
		const h = await startHarness({ sandbox });
		open.push(h);
		return h;
	};

	test("a close stops the process killer only after the file worker's kill ended", {
		tags: ["conformance"],
	}, async () => {
		const events: string[] = [];
		const h = await startWith(events);
		expect(h.runtime.state().status).toBe("active");
		h.runtime.close("closed by the test");
		await until(() => events.includes("killer stopped"));
		expect(events).toEqual(["kill started", "kill ended", "killer stopped"]);
	});

	test("a shutdown right after a close waits for the worker's kill that the close started", {
		tags: ["conformance"],
	}, async () => {
		const events: string[] = [];
		const h = await startWith(events);
		h.runtime.close("closed by the test");
		await h.runtime.shutdown();
		expect(events.slice(0, 3)).toEqual(["kill started", "kill ended", "killer stopped"]);
		expect(events.filter((event) => event === "kill started")).toHaveLength(1);
	});

	test("the file worker's close and stop join one kill", async () => {
		const events: string[] = [];
		const h = await startWith(events);
		const files = h.runtime.sandbox()?.files;
		if (!files) throw new Error("no sandbox");
		const first = files.close();
		expect(files.close()).toBe(first);
		await files.stop();
		expect(events).toEqual(["kill started", "kill ended"]);
	});

	test("a start that fails stops the process killer too", async () => {
		const events: string[] = [];
		const h = await startWith(events, true);
		expect(h.runtime.state()).toMatchObject({ status: "closed", reason: expect.stringContaining("no python3") });
		await until(() => events.includes("killer stopped"));
	});
});

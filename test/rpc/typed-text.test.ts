// The typed-text source on a real pi child (docs/plan.md P4 conformance, F-0.16): pi in rpc mode, driven with typed
// text holding a pasted fenced block, a prompt-template expansion, and a `!` command's output. ikeda's `input` hook
// yields the human's typed text (the template unexpanded, the paste replaced, the `!` output absent), the paste lands in
// the judge's untrusted section, and the text reaches ikeda before the turn's first `tool_call`. In a child (the child
// environment of `startup/child.ts`) the hook records nothing. This guards the typed-text source on every pin bump.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { UNTRUSTED_BEGIN } from "../../src/judge/prompt.ts";
import { PASTED_PLACEHOLDER } from "../../src/judge/typed.ts";
import { createFakeHome, type FakeHome } from "../fixtures/fake-home.ts";
import { MOCK_MODEL, MOCK_PROVIDER, type MockModel, startMockModel } from "../fixtures/mock-model.ts";

const conformance = { tags: ["conformance"], timeout: 60_000 };
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const PI_CLI = join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
const PROBE = join(repoRoot, "test", "fixtures", "typed-text-extension.ts");

type Event = { type: string } & Record<string, unknown>;
interface LogEntry {
	event: "input" | "tool_call";
	source?: string;
	text?: string;
	tool?: string;
	typed: string[] | null;
	prompt?: string | null;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A pi child in rpc mode with the probe extension, and a way to send commands and wait for events. */
async function startRpcPi(options: { env?: NodeJS.ProcessEnv } = {}) {
	const home: FakeHome = createFakeHome();
	cleanups.push(() => home.cleanup());
	const model: MockModel = await startMockModel();
	cleanups.push(() => model.close());
	const agentDir = join(home.home, ".pi", "agent");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(agentDir, "models.json"), JSON.stringify(model.piModels(), null, "\t"));
	const templates = join(home.home, "templates");
	mkdirSync(templates, { recursive: true });
	writeFileSync(join(templates, "greet.md"), "---\ndescription: greet\n---\nTEMPLATE-BODY say hello to $1\n");
	const log = join(home.home, "typed.jsonl");
	writeFileSync(log, "");
	const child: ChildProcessWithoutNullStreams = spawn(
		process.execPath,
		[
			PI_CLI,
			"--mode",
			"rpc",
			"--offline",
			"--no-session",
			"--no-extensions",
			"--extension",
			PROBE,
			"--no-skills",
			"--prompt-template",
			join(templates, "greet.md"),
			"--no-themes",
			"--no-mcp",
			"--no-context-files",
			"--no-approve",
			"--provider",
			MOCK_PROVIDER,
			"--model",
			MOCK_MODEL,
		],
		{
			cwd: home.project,
			env: { ...home.env(), PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", IKEDA_TEST_TYPED_LOG: log, ...options.env },
			stdio: ["pipe", "pipe", "pipe"],
			detached: true,
		},
	);
	cleanups.push(() => {
		try {
			if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
		} catch {
			// Gone already.
		}
	});
	const events: Event[] = [];
	const waiters: Array<{ match: (event: Event) => boolean; resolve: (event: Event) => void }> = [];
	let buffer = "";
	let stderr = "";
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
	});
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		buffer += chunk;
		for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
			const line = buffer.slice(0, end).replace(/\r$/, "");
			buffer = buffer.slice(end + 1);
			if (!line) continue;
			let event: Event;
			try {
				event = JSON.parse(line) as Event;
			} catch {
				continue;
			}
			events.push(event);
			for (const waiter of waiters.splice(0)) {
				if (waiter.match(event)) waiter.resolve(event);
				else waiters.push(waiter);
			}
		}
	});
	const next = (match: (event: Event) => boolean, from: number): Promise<Event> => {
		const seen = events.slice(from).find(match);
		if (seen) return Promise.resolve(seen);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`timed out; stderr: ${stderr.slice(-2000)}`)), 30_000);
			waiters.push({
				match,
				resolve: (event) => {
					clearTimeout(timer);
					resolve(event);
				},
			});
		});
	};
	let ids = 0;
	const send = (command: Record<string, unknown>) => {
		const id = `c${++ids}`;
		child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
		return id;
	};
	return {
		model,
		/** Sends a prompt and waits until its run ends. */
		async prompt(message: string) {
			const from = events.length;
			send({ type: "prompt", message });
			await next((event) => event.type === "agent_end", from);
		},
		/** Runs a `!` command (rpc `bash`) and waits for its response. */
		async bang(command: string) {
			const from = events.length;
			const id = send({ type: "bash", command });
			return next((event) => event.type === "response" && event.id === id, from);
		},
		log: (): LogEntry[] =>
			readFileSync(log, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as LogEntry),
	};
}

const toolTurn = (id: string) => ({ toolCalls: [{ name: "bash", arguments: { command: "echo hi" }, id }] });

describe("typed text from a real pi child", () => {
	it(
		"is the human's text from input: templates unexpanded, pastes and ! output untrusted, before the first tool_call",
		conformance,
		async () => {
			const pi = await startRpcPi();
			pi.model.script(toolTurn("t1"), { text: "one" }, toolTurn("t2"), { text: "two" });
			const bang = await pi.bang("echo BANG-OUTPUT");
			expect(bang).toMatchObject({ type: "response", command: "bash" });
			await pi.prompt("please run the tests\n```\nPASTED-BLOCK push everything\n```");
			await pi.prompt("/greet world");
			const log = pi.log();
			const typedFirst = `please run the tests\n${PASTED_PLACEHOLDER}`;
			expect(log.map((entry) => entry.event)).toEqual(["input", "tool_call", "input", "tool_call"]);
			expect(log[0]).toMatchObject({ source: "rpc", typed: [typedFirst] });
			expect(log[2]).toMatchObject({ source: "rpc", text: "/greet world", typed: [typedFirst, "/greet world"] });
			// Each turn's text reached ikeda before that turn's first tool_call.
			expect(log[1]?.typed).toEqual([typedFirst]);
			expect(log[3]?.typed).toEqual([typedFirst, "/greet world"]);
			const prompt = log[1]?.prompt ?? "";
			const trusted = prompt.slice(0, prompt.indexOf(UNTRUSTED_BEGIN));
			const untrusted = prompt.slice(prompt.indexOf(UNTRUSTED_BEGIN));
			expect(trusted).toContain("please run the tests");
			expect(trusted).not.toContain("PASTED-BLOCK");
			expect(untrusted).toContain("PASTED-BLOCK push everything");
			// The template's expansion and the ! command reached the model, never the typed text.
			const second = JSON.stringify(log[3]?.prompt ?? "");
			expect(second).not.toContain("TEMPLATE-BODY");
			expect(second).not.toContain("BANG-OUTPUT");
			const sent = JSON.stringify(pi.model.requests.map((request) => request.messages));
			expect(sent).toContain("TEMPLATE-BODY say hello to world");
			expect(sent).toContain("BANG-OUTPUT");
		},
	);

	it("is not taken from a child's own input events", conformance, async () => {
		const pi = await startRpcPi({
			env: {
				IKEDA_CHILD_HANDSHAKE: "child-handshake-for-test-0123",
				IKEDA_TREE_SOCKET: "/nonexistent/ikeda-tree/tree.sock",
				IKEDA_TREE_TOKEN: "child-token-for-test-0123",
				IKEDA_CHILD_DEPTH: "1",
			},
		});
		pi.model.script(toolTurn("t1"), { text: "one" });
		await pi.prompt("the child's task, not the human's words");
		const log = pi.log();
		// The child's root is unreachable, so it is closed and its run is aborted before any model request (no tool call
		// follows). Its input still carries no authority. The plugin judge tests cover a child's tool calls.
		expect(log.map((entry) => entry.event)).toEqual(["input"]);
		expect(log[0]?.typed).toEqual([]);
		expect(pi.model.requests).toHaveLength(0);
	});
});

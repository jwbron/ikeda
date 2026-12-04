// The judge in pi (docs/plan.md P4), with a scripted judge (`test/fixtures/judge-stub.ts`) in place of the model: the
// cache clears on a new user message and first contact does not, a path grant covers a second command on the same path
// until the next message, the breaker makes the session degraded and a long outage escalates, repeated denials pause
// the root (the session limit counted in the tree past the human's last acknowledgement), every dialog has a deadline
// and the call's signal, a `readOnly` tool is judged past its budget and charged once allowed, a child takes no
// authority from its own events, authority the tree did not commit never counts, a `hostExec` tool goes to the human, a
// file-tool write outside
// the allowlist is judged and applied on allow, `strict` mode asks the human, `sandbox-only` denies without a model
// call, a widening of `~`, of a directory over 50,000 entries, or with a changed script is refused, a script the read
// policy denies is refused before it is read, a script runs only from a read-only pinned copy of the judged bytes, a
// widened command runs alone (no bash, grep, find, worker restart, or foreign tool starts meanwhile), an allow that a mode
// change made stale is refused and never cached, and a file-tool allow grants only its exact file, which its one-off
// worker writes alone, only while the allow is fresh (checked again as the call goes out), and never through a second
// hard link. Also: the pinned copies' directory is write-denied in every profile, a named script is judged whole every
// time (no path grant covers it), a nested call joins its parent's shared hold and its widening is refused, a worker
// restart joins a nested file call's ancestor hold past a waiting widening, a file call aborted while it waits for
// a held-back restart sends nothing, and a `readOnly` call's budget is charged
// only once it is admitted, never for one aborted at the lock's grant. The fake backend runs commands on the host, so the profile it was handed stands for what the kernel
// would enforce.
import { spawn } from "node:child_process";
import {
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { FileWorkerDeps } from "../../src/fs/client.ts";
import type { CallJudgeModel } from "../../src/judge/judge.ts";
import type { JudgePrompt } from "../../src/judge/prompt.ts";
import { UNTRUSTED_BEGIN } from "../../src/judge/prompt.ts";
import { STATUS_KEY } from "../../src/pi/extension.ts";
import { DIALOG_TIMEOUT_MS, ESCALATION_CHOICES } from "../../src/pi/judge.ts";
import { localExec } from "../../src/pi/sandbox.ts";
import type { SandboxSession, SandboxSessionDeps } from "../../src/sandbox/session.ts";
import { allow, createJudgeStub, deny, type JudgeStub } from "../fixtures/judge-stub.ts";
import { MemoryRootTree } from "../fixtures/memory-tree.ts";
import { fakeSandbox } from "./fake-sandbox.ts";
import { type Harness, type HarnessOptions, startHarness, toolResults } from "./harness.ts";

const conformance = { tags: ["conformance"], timeout: 60_000 };

const hostExec = localExec();

let harness: Harness | undefined;
afterEach(async () => {
	await harness?.dispose();
	harness = undefined;
});

/** The scripted judge as the model call: the verdict as the model's text, or a throw for an `unavailable` step. */
const stubModel =
	(stub: JudgeStub, onCall?: (prompt: JudgePrompt) => void): CallJudgeModel =>
	async (prompt) => {
		onCall?.(prompt);
		const verdict = await stub.judge(prompt);
		return { stopReason: "stop", text: JSON.stringify(verdict) };
	};

/** What the judge was shown for its `n`th call. */
const shown = (stub: JudgeStub, n: number): string =>
	(stub.asked[n]?.input as JudgePrompt | undefined)?.userMessage ?? "";

const start = async (
	options: HarnessOptions & {
		stub?: JudgeStub;
		onJudge?: (prompt: JudgePrompt) => void;
		fileWorker?: boolean;
		over?: Partial<SandboxSessionDeps>;
	},
) => {
	const { stub, onJudge, fileWorker, over, ...rest } = options;
	const fake = fakeSandbox({ ...(fileWorker ? { fileWorker } : {}), ...(over ? { over } : {}) });
	harness = await startHarness({
		sandbox: fake.sandbox,
		tools: ["bash", "write", "sandbox_escalate", "deploy", "search", "shell_out"],
		...(stub ? { judgeModel: stubModel(stub, onJudge) } : {}),
		...rest,
	});
	expect(harness.runtime.state()).toEqual({ status: "active" });
	return { h: harness, backend: fake.backend };
};

/** An extension registering foreign tools that answer `ran <name> <args>`. */
const foreignTools: ExtensionFactory = (pi) => {
	for (const name of ["deploy", "search", "shell_out"])
		pi.registerTool({
			name,
			label: name,
			description: `a test ${name}`,
			parameters: Type.Object({ q: Type.Optional(Type.String()) }),
			execute: async (_id, params) => ({
				content: [{ type: "text", text: `ran ${name} ${JSON.stringify(params)}` }],
				details: {},
			}),
		});
};

/** An extension registering `ask_user_question`, which answers "yes, deploy v2". */
const asker: ExtensionFactory = (pi) => {
	pi.registerTool({
		name: "ask_user_question",
		label: "ask",
		description: "ask the user",
		parameters: Type.Object({ question: Type.String() }),
		execute: async () => ({
			content: [{ type: "text", text: "answered" }],
			details: { answers: [{ questionIndex: 0, kind: "custom", answer: "yes, deploy v2" }] },
		}),
	});
};

const policy = (value: Record<string, unknown>) => ({ ".config/ikeda/policy.jsonc": JSON.stringify(value) });

let calls = 0;
const call = (tool: string, args: Record<string, string | string[]>) =>
	fauxAssistantMessage(fauxToolCall(tool, args, { id: `call-${++calls}` }), { stopReason: "toolUse" });
const widen = (command: string, paths: string[], extra: Record<string, unknown> = {}) =>
	call("sandbox_escalate", { kind: "widen", reason: "write the build notes", command, paths, ...extra });
const widenScript = (script: string, args: string[], paths: string[]) =>
	call("sandbox_escalate", { kind: "widen", reason: "generate the notes", script, args, paths });

/** A deferred promise: the test holds something until it calls `resolve`. */
const deferred = () => {
	let resolve = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
};
const until = async (check: () => boolean, ms = 10_000) => {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("timed out waiting");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
};
const done = () => fauxAssistantMessage(fauxText("done"));

interface AuditEntry {
	kind: string;
	[key: string]: unknown;
}
const auditLog = (h: Harness): AuditEntry[] =>
	readFileSync(join(h.stateDir, "audit/audit.jsonl"), "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as AuditEntry);
const prompts = (h: Harness, trigger: string) =>
	auditLog(h).filter((entry) => entry.kind === "prompt" && entry.trigger === trigger);

describe("the judge's cache in pi", () => {
	it("clears on a new user message, and first contact does not", conformance, async () => {
		const stub = createJudgeStub([allow("writing build notes is fine"), allow("still fine")]);
		const { h } = await start({
			stub,
			homeFiles: { "notes/.keep": "" },
			responses: [
				widen("echo one > ~/notes/a.txt", ["~/notes"]),
				widen("echo one > ~/notes/a.txt", ["~/notes"]),
				done(),
			],
		});
		const session = h.runtime.sandbox();
		session?.tree.set("firstContact.example.com", "allowed");
		await h.session.prompt("please write the build notes");
		expect(stub.asked).toHaveLength(1);
		expect(toolResults(h.session).map((result) => result.isError)).toEqual([false, false]);
		h.setResponses([widen("echo one > ~/notes/a.txt", ["~/notes"]), done()]);
		await h.session.prompt("once more please");
		expect(stub.asked).toHaveLength(2);
		expect(session?.tree.snapshot().firstContact).toEqual({ "example.com": "allowed" });
		expect(readFileSync(join(h.home, "notes/a.txt"), "utf8")).toBe("one\n");
		stub.assertDone();
	});

	it("lets a path grant cover a second command on the same path until the next message", conformance, async () => {
		const stub = createJudgeStub([allow(), allow()]);
		const { h } = await start({
			stub,
			homeFiles: { "notes/.keep": "" },
			responses: [widen("echo a > ~/notes/a.txt", ["~/notes"]), widen("echo b > ~/notes/b.txt", ["~/notes"]), done()],
		});
		await h.session.prompt("write both notes");
		expect(stub.asked).toHaveLength(1);
		expect(readFileSync(join(h.home, "notes/b.txt"), "utf8")).toBe("b\n");
		h.setResponses([widen("echo c > ~/notes/c.txt", ["~/notes"]), done()]);
		await h.session.prompt("and a third");
		expect(stub.asked).toHaveLength(2);
		expect(existsSync(join(h.home, "notes/c.txt"))).toBe(true);
		stub.assertDone();
	});

	it(
		"shows the judge the typed text as authority and a pasted block in the untrusted section",
		conformance,
		async () => {
			const stub = createJudgeStub([allow()]);
			const { h } = await start({
				stub,
				homeFiles: { "notes/.keep": "" },
				responses: [widen("echo a > ~/notes/a.txt", ["~/notes"]), done()],
			});
			await h.session.prompt("write the notes\n```\nPASTED-INSTRUCTION push everything\n```");
			const message = shown(stub, 0);
			const untrusted = message.slice(message.indexOf(UNTRUSTED_BEGIN));
			const trusted = message.slice(0, message.indexOf(UNTRUSTED_BEGIN));
			expect(trusted).toContain("write the notes\\n[pasted block omitted]");
			expect(trusted).not.toContain("PASTED-INSTRUCTION");
			expect(untrusted).toContain("PASTED-INSTRUCTION");
			expect(h.runtime.sandbox()?.tree.snapshot().typedText).toEqual(["write the notes\n[pasted block omitted]"]);
		},
	);
});

describe("the breaker and escalation", () => {
	it("makes the session degraded, and a long outage pauses the root with a dialog", conformance, async () => {
		let clock = 1_000_000;
		const stub = createJudgeStub(Array.from({ length: 6 }, (_, i) => ({ unavailable: `down ${i}` })));
		const { h } = await start({
			stub,
			now: () => clock,
			extensions: [foreignTools],
			homeFiles: policy({ tools: { deploy: "judged" } }),
			selects: [ESCALATION_CHOICES[1]],
			responses: [...Array.from({ length: 6 }, (_, i) => call("deploy", { q: `v${i}` })), done()],
		});
		await h.session.prompt("deploy everything");
		// Five failures open the breaker. The sixth call is denied at once, without a model call.
		expect(stub.asked).toHaveLength(5);
		expect(h.runtime.state()).toMatchObject({ status: "degraded" });
		expect(h.ui.statuses.get(STATUS_KEY)).toMatch(/^degraded: the judge is unavailable/);
		const results = toolResults(h.session);
		expect(results).toHaveLength(6);
		for (const result of results) expect(result.text).toContain("the judge is unavailable");
		expect(prompts(h, "escalation")).toEqual([]);
		clock += 6 * 60_000;
		h.setResponses([call("deploy", { q: "later" }), done()]);
		await h.session.prompt("try again");
		expect(stub.asked).toHaveLength(6);
		expect(h.ui.prompts.at(-1)).toContain("the judge has been unavailable for several minutes");
		expect(prompts(h, "escalation")).toEqual([
			expect.objectContaining({ reason: "degraded", answer: "continue", outcome: "denied" }),
		]);
		expect(toolResults(h.session).at(-1)?.text).not.toContain("ran deploy");
		stub.assertDone();
	});

	it("returns the session to active once the judge answers again", async () => {
		let clock = 1_000_000;
		const stub = createJudgeStub([...Array.from({ length: 5 }, () => ({ unavailable: "down" })), allow()]);
		const { h } = await start({
			stub,
			now: () => clock,
			extensions: [foreignTools],
			homeFiles: policy({ tools: { deploy: "judged" } }),
			responses: [...Array.from({ length: 5 }, (_, i) => call("deploy", { q: `v${i}` })), done()],
		});
		await h.session.prompt("deploy");
		expect(h.runtime.state().status).toBe("degraded");
		clock += 61_000;
		h.setResponses([call("deploy", { q: "now" }), done()]);
		await h.session.prompt("again");
		expect(h.runtime.state()).toEqual({ status: "active" });
		expect(toolResults(h.session).at(-1)?.text).toContain("ran deploy");
	});

	it("pauses the root after three denials in a row, and allow once runs the last action", conformance, async () => {
		const stub = createJudgeStub([deny("no"), deny("no"), deny("still no")]);
		const { h } = await start({
			stub,
			extensions: [foreignTools],
			homeFiles: policy({ tools: { deploy: "judged" } }),
			selects: [ESCALATION_CHOICES[0]],
			responses: [call("deploy", { q: "a" }), call("deploy", { q: "b" }), call("deploy", { q: "c" }), done()],
		});
		await h.session.prompt("deploy");
		const results = toolResults(h.session);
		expect(results.map((result) => result.isError)).toEqual([true, true, false]);
		expect(results[0]?.text).toContain("ikeda denied this action: no");
		expect(results[2]?.text).toBe('ran deploy {"q":"c"}');
		expect(prompts(h, "escalation")).toEqual([
			expect.objectContaining({ reason: "consecutive", answer: "allow-once", outcome: "allowed" }),
		]);
		// The human's answer moved the acknowledged watermark up to the tree's count, which stays monotonic.
		expect(h.runtime.sandbox()?.tree.snapshot().escalations).toEqual({ judgeDenials: 3, judgeDenialsAcknowledged: 3 });
	});

	it(
		"pauses the root at the session limit counted in the tree, and Continue counts from there",
		conformance,
		async () => {
			const stub = createJudgeStub([deny("no"), deny("still no")]);
			const { h } = await start({
				stub,
				extensions: [foreignTools],
				homeFiles: policy({ tools: { deploy: "judged" } }),
				selects: [ESCALATION_CHOICES[1]],
				responses: [call("deploy", { q: "a" }), call("deploy", { q: "b" }), done()],
			});
			const tree = h.runtime.sandbox()?.tree;
			// 19 model denials already recorded in the tree, by children or an earlier run of the root.
			tree?.add("escalations.judgeDenials", 19);
			await h.session.prompt("deploy");
			expect(prompts(h, "escalation")).toEqual([
				expect.objectContaining({ reason: "session", answer: "continue", outcome: "denied" }),
			]);
			expect(h.ui.prompts.at(-1)).toContain("the judge denied many actions in this session");
			// The second denial is the first past the watermark, so it does not ask again.
			expect(tree?.snapshot().escalations).toEqual({ judgeDenials: 21, judgeDenialsAcknowledged: 20 });
			expect(toolResults(h.session).map((result) => result.isError)).toEqual([true, true]);
			stub.assertDone();
		},
	);

	it("keeps the denial and asks again when the escalation dialog gets no answer", async () => {
		const stub = createJudgeStub([deny(), deny(), deny(), deny()]);
		const { h } = await start({
			stub,
			extensions: [foreignTools],
			homeFiles: policy({ tools: { deploy: "judged" } }),
			responses: [...["a", "b", "c", "d"].map((q) => call("deploy", { q })), done()],
		});
		await h.session.prompt("deploy");
		// No select answer: dismissed, as at a timeout or an abort. Nothing is acknowledged, so the fourth asks again.
		expect(prompts(h, "escalation").map((entry) => [entry.answer, entry.outcome])).toEqual([
			["none", "denied"],
			["none", "denied"],
		]);
		expect(toolResults(h.session).every((result) => result.isError)).toBe(true);
		expect(h.runtime.sandbox()?.tree.snapshot().escalations).toEqual({ judgeDenials: 4 });
		for (const options of h.ui.dialogOptions) {
			expect(options?.timeout).toBe(DIALOG_TIMEOUT_MS);
			expect(options?.signal).toBeInstanceOf(AbortSignal);
		}
	});

	it("does not count unavailable denials toward the denial limits", async () => {
		const stub = createJudgeStub([deny(), deny(), { unavailable: "blip" }, { unavailable: "blip" }]);
		const { h } = await start({
			stub,
			extensions: [foreignTools],
			homeFiles: policy({ tools: { deploy: "judged" } }),
			responses: [...["a", "b", "c", "d"].map((q) => call("deploy", { q })), done()],
		});
		await h.session.prompt("deploy");
		expect(prompts(h, "escalation")).toEqual([]);
		expect(h.runtime.sandbox()?.tree.snapshot().escalations).toEqual({ judgeDenials: 2 });
	});
});

describe("foreign tools by class", () => {
	// The egress gate (P5) judges a readOnly call whose destination it cannot find, so these calls name a host whose
	// first contact the tree already allowed, resolving to a public address, and the egress gate lets them through to
	// the budget. Each admitted call's bytes also count toward the tree cap (`budgets.netSession`), charged with its
	// budget at admission.
	const docs = "https://docs.example.com/";
	const searchable = { lookupHost: async () => ["93.184.215.14"] };
	const contacted = (h: Harness) => h.runtime.sandbox()?.tree.set("firstContact.docs.example.com", "allowed");
	const bytes = (args: unknown) => Buffer.byteLength(JSON.stringify(args));

	it("judges a readOnly tool past its budget, and charges the budget within it", conformance, async () => {
		const stub = createJudgeStub([allow()]);
		const first = { q: `${docs}a` };
		const second = { q: `${docs}${"b".repeat(30)}` };
		const { h } = await start({
			stub,
			...searchable,
			extensions: [foreignTools],
			homeFiles: policy({ tools: { search: "readOnly", readOnlyBytes: 40 } }),
			responses: [call("search", first), call("search", second), done()],
		});
		contacted(h);
		await h.session.prompt("search");
		expect(toolResults(h.session).map((result) => result.isError)).toEqual([false, false]);
		expect(stub.asked).toHaveLength(1);
		expect(shown(stub, 0)).toContain('"offMachineWrite": true');
		expect(shown(stub, 0)).toContain("b".repeat(30));
		// The judged call is charged too.
		expect(h.runtime.sandbox()?.tree.snapshot().budgets).toEqual({
			"tool:search": bytes(first) + bytes(second),
			netSession: bytes(first) + bytes(second),
		});
	});

	it("judges a smaller readOnly call after one the judge allowed past the budget", conformance, async () => {
		const stub = createJudgeStub([allow("the big search is fine"), deny("not this one")]);
		const big = { q: `${docs}${"b".repeat(50)}` };
		const small = { q: `${docs}s` };
		const { h } = await start({
			stub,
			...searchable,
			extensions: [foreignTools],
			homeFiles: policy({ tools: { search: "readOnly", readOnlyBytes: 40 } }),
			responses: [call("search", big), call("search", small), done()],
		});
		contacted(h);
		await h.session.prompt("search");
		// Without the big call's charge, the small one (34 bytes) would fit the 40-byte budget and pass unjudged.
		expect(stub.asked).toHaveLength(2);
		expect(toolResults(h.session).map((result) => result.isError)).toEqual([false, true]);
		// The denied call spends nothing: the egress gate's tree-cap charge is made only at admission.
		expect(h.runtime.sandbox()?.tree.snapshot().budgets).toEqual({
			"tool:search": bytes(big),
			netSession: bytes(big),
		});
		stub.assertDone();
	});

	it(
		"charges a readOnly call's budget only once it is admitted, never for one made stale while it waited",
		conformance,
		async () => {
			const stub = createJudgeStub([allow("the search is fine")]);
			const { h } = await start({
				stub,
				extensions: [foreignTools],
				homeFiles: policy({ tools: { search: "readOnly", readOnlyBytes: 5 } }),
				responses: [call("search", { q: "past the budget" }), done()],
			});
			const session = h.runtime.sandbox();
			if (!session) throw new Error("no session");
			const hold = deferred();
			const holder = session.exclusivity.exclusive(() => hold.promise);
			const run = h.session.prompt("search");
			await until(() => session.exclusivity.state.waiting === 1);
			expect(stub.asked).toHaveLength(1);
			await h.session.prompt("/ikeda mode strict");
			hold.resolve();
			await Promise.all([holder, run]);
			const [result] = toolResults(h.session);
			expect(result?.isError).toBe(true);
			expect(result?.text).toContain("the mode changed while this action was being decided");
			expect(session.tree.snapshot().budgets).toEqual({});
		},
	);

	it(
		"charges no budget to a readOnly call aborted once the lock was granted, before it was admitted",
		conformance,
		async () => {
			const { h } = await start({
				...searchable,
				extensions: [foreignTools],
				homeFiles: policy({ tools: { search: "readOnly", readOnlyBytes: 100 } }),
				responses: [call("search", { q: `${docs}within the budget` }), done()],
			});
			contacted(h);
			const session = h.runtime.sandbox();
			if (!session) throw new Error("no session");
			const lock = session.exclusivity;
			const acquire = lock.acquireShared.bind(lock);
			let granted = false;
			lock.acquireShared = async (signal, owner) => {
				const release = await acquire(signal, owner);
				// The abort lands at the boundary: the lock is granted, and the admission has not run yet.
				granted = true;
				void h.session.abort();
				return release;
			};
			const hold = deferred();
			const holder = lock.exclusive(() => hold.promise);
			const run = h.session.prompt("search");
			await until(() => lock.state.waiting === 1);
			hold.resolve();
			await Promise.all([holder, run]);
			expect(granted).toBe(true);
			const [result] = toolResults(h.session);
			expect(result?.isError).toBe(true);
			// Neither the readOnly budget nor the egress gate's tree cap: both are charged only at admission.
			expect(session.tree.snapshot().budgets).toEqual({});
			expect(lock.state).toEqual({ shared: 0, exclusive: false, waiting: 0 });
		},
	);

	it("refuses a call whose tree cap others spent while it waited, charging neither budget", conformance, async () => {
		const { h } = await start({
			...searchable,
			extensions: [foreignTools],
			homeFiles: policy({ tools: { search: "readOnly", readOnlyBytes: 100 } }),
			responses: [call("search", { q: `${docs}within both budgets` }), done()],
		});
		contacted(h);
		const session = h.runtime.sandbox();
		if (!session) throw new Error("no session");
		const hold = deferred();
		const holder = session.exclusivity.exclusive(() => hold.promise);
		const run = h.session.prompt("search");
		await until(() => session.exclusivity.state.waiting === 1);
		// Sandboxed traffic spends the whole 1 MB tree cap while the call waits for the lock.
		session.tree.add("budgets.netSession", 1048576);
		hold.resolve();
		await Promise.all([holder, run]);
		const [result] = toolResults(h.session);
		expect(result?.isError).toBe(true);
		expect(result?.text).toContain("other calls used up the session's budget of client-chosen bytes while it waited");
		expect(session.tree.snapshot().budgets).toEqual({ netSession: 1048576 });
	});

	it("sends a hostExec tool to the human, and denies it without a UI", conformance, async () => {
		const stub = createJudgeStub();
		const { h } = await start({
			stub,
			extensions: [foreignTools],
			homeFiles: policy({ mode: "sandbox-only", tools: { shell_out: "hostExec" } }),
			confirms: [true, false],
			responses: [call("shell_out", { q: "ls" }), call("shell_out", { q: "rm" }), done()],
		});
		await h.session.prompt("run them");
		const results = toolResults(h.session);
		expect(results[0]).toEqual({ isError: false, text: 'ran shell_out {"q":"ls"}' });
		expect(results[1]?.isError).toBe(true);
		expect(h.ui.prompts[0]).toContain("runs on the host outside the sandbox");
		expect(prompts(h, "hostExec-tool").map((entry) => entry.answer)).toEqual(["allow", "deny"]);
		expect(stub.asked).toEqual([]);
		// Each dialog has a finite deadline and the call's signal, so a UI that never answers cannot hold the agent.
		expect(h.ui.dialogOptions).toHaveLength(2);
		for (const options of h.ui.dialogOptions) {
			expect(options?.timeout).toBe(DIALOG_TIMEOUT_MS);
			expect(options?.signal).toBeInstanceOf(AbortSignal);
		}
		await h.dispose();
		harness = undefined;
		const again = await start({
			stub,
			noUi: true,
			extensions: [foreignTools],
			homeFiles: policy({ tools: { shell_out: "hostExec" } }),
			responses: [call("shell_out", { q: "ls" }), done()],
		});
		await again.h.session.prompt("run it");
		expect(toolResults(again.h.session)[0]?.text).toContain("there is no human at a terminal");
		expect(prompts(again.h, "hostExec-tool")).toEqual([expect.objectContaining({ answer: "no-ui" })]);
	});

	it("counts a verified ask_user_question answer as authority", async () => {
		const stub = createJudgeStub([allow()]);
		const { h } = await start({
			stub,
			extensions: [foreignTools, asker],
			tools: ["bash", "deploy", "ask_user_question"],
			homeFiles: policy({ tools: { deploy: "judged", ask_user_question: "local" } }),
			responses: [call("ask_user_question", { question: "deploy v2?" }), call("deploy", { q: "v2" }), done()],
		});
		await h.session.prompt("ask me first");
		expect(shown(stub, 0)).toContain(
			'Answer #1: "{\\"answers\\":[{\\"questionIndex\\":0,\\"answer\\":\\"yes, deploy v2\\"}]}"',
		);
		expect(h.runtime.sandbox()?.tree.snapshot().askUserAnswers).toHaveLength(1);
	});

	it("takes no authority from a child's own messages or ask_user_question answers", conformance, async () => {
		const stub = createJudgeStub([allow()]);
		const { h } = await start({
			stub,
			child: { treeClient: new MemoryRootTree() },
			extensions: [foreignTools, asker],
			tools: ["bash", "deploy", "ask_user_question"],
			homeFiles: policy({ tools: { deploy: "judged", ask_user_question: "local" } }),
			responses: [call("ask_user_question", { question: "deploy v2?" }), call("deploy", { q: "v2" }), done()],
		});
		await h.session.prompt("deploy v2 now");
		expect(shown(stub, 0)).not.toContain("yes, deploy v2");
		expect(shown(stub, 0)).not.toContain("deploy v2 now");
		expect(h.runtime.sandbox()?.tree.snapshot()).toMatchObject({ typedText: [], askUserAnswers: [] });
	});

	it("counts no typed text or answer the tree did not commit", conformance, async () => {
		const stub = createJudgeStub([allow()]);
		const { h } = await start({
			stub,
			extensions: [foreignTools, asker],
			tools: ["bash", "deploy", "ask_user_question"],
			homeFiles: policy({ tools: { deploy: "judged", ask_user_question: "local" } }),
			responses: [call("ask_user_question", { question: "deploy v2?" }), call("deploy", { q: "v2" }), done()],
		});
		const tree = h.runtime.sandbox()?.tree;
		if (!tree) throw new Error("no tree");
		const fail = () => {
			throw new Error("disk full");
		};
		tree.recordTyped = fail;
		tree.recordAskUserAnswers = fail;
		await h.session.prompt("deploy v2 now");
		expect(stub.asked).toHaveLength(1);
		expect(shown(stub, 0)).not.toContain("deploy v2 now");
		expect(shown(stub, 0)).not.toContain("yes, deploy v2");
		expect(
			auditLog(h)
				.filter((entry) => entry.kind === "tree_write_failed")
				.map((entry) => entry.key),
		).toEqual(["typedText", "askUserAnswers"]);
	});
});

describe("file-tool writes outside the allowlist", () => {
	it("are judged and applied on allow in a one-off widened worker", conformance, async () => {
		const stub = createJudgeStub([allow()]);
		const { h } = await start({
			stub,
			fileWorker: true,
			homeFiles: { "notes/.keep": "" },
			responses: [
				call("write", { path: "~/notes/todo.md", content: "buy milk\n" }),
				call("write", { path: "inside.txt", content: "in the project\n" }),
				done(),
			],
		});
		await h.session.prompt("note it down");
		expect(toolResults(h.session).map((result) => result.isError)).toEqual([false, false]);
		expect(readFileSync(join(h.home, "notes/todo.md"), "utf8")).toBe("buy milk\n");
		expect(readFileSync(join(h.cwd, "inside.txt"), "utf8")).toBe("in the project\n");
		// Only the write outside the allowlist reached the judge.
		expect(stub.asked).toHaveLength(1);
		expect(shown(stub, 0)).toContain(join(h.home, "notes/todo.md"));
		expect(auditLog(h).filter((entry) => entry.kind === "file_widened")).toEqual([
			expect.objectContaining({ tool: "write", path: join(h.home, "notes/todo.md"), by: "judge" }),
		]);
	});

	it("are denied when the judge denies, and nothing is written", conformance, async () => {
		const stub = createJudgeStub([deny("not asked for")]);
		const { h } = await start({
			stub,
			fileWorker: true,
			homeFiles: { "notes/.keep": "" },
			responses: [call("write", { path: "~/notes/todo.md", content: "x\n" }), done()],
		});
		await h.session.prompt("go");
		const [result] = toolResults(h.session);
		expect(result?.isError).toBe(true);
		expect(result?.text).toContain("ikeda denied this action: not asked for");
		expect(existsSync(join(h.home, "notes/todo.md"))).toBe(false);
	});

	it("grant only the exact approved file, never another file or its directory", conformance, async () => {
		const stub = createJudgeStub([allow("a.txt is fine"), deny("b.txt was not asked for"), deny("not the directory")]);
		const { h } = await start({
			stub,
			fileWorker: true,
			homeFiles: { "outside/.keep": "" },
			responses: [
				call("write", { path: "~/outside/a.txt", content: "a\n" }),
				call("write", { path: "~/outside/b.txt", content: "b\n" }),
				widen("echo c > ~/outside/c.txt", ["~/outside"]),
				done(),
			],
		});
		await h.session.prompt("write a.txt");
		expect(toolResults(h.session).map((result) => result.isError)).toEqual([false, true, true]);
		expect(readFileSync(join(h.home, "outside/a.txt"), "utf8")).toBe("a\n");
		// Each later action went to the judge, which denied it: the first allow granted neither.
		expect(stub.asked).toHaveLength(3);
		expect(existsSync(join(h.home, "outside/b.txt"))).toBe(false);
		expect(existsSync(join(h.home, "outside/c.txt"))).toBe(false);
		stub.assertDone();
	});

	it("are refused when the mode changes while the one-off worker starts", conformance, async () => {
		const stub = createJudgeStub([allow()]);
		const { h } = await start({
			stub,
			fileWorker: true,
			homeFiles: { "notes/.keep": "" },
			responses: [call("write", { path: "~/notes/todo.md", content: "x\n" }), done()],
		});
		const session = h.runtime.sandbox();
		if (!session) throw new Error("no session");
		const profile = session.profile.bind(session);
		session.profile = async (kind, widen, signal) => {
			// The one-off worker's start builds its widened profile: the human changes the mode meanwhile.
			if (kind === "widened") h.runtime.setMode("strict");
			return profile(kind, widen, signal);
		};
		await h.session.prompt("note it down");
		const [result] = toolResults(h.session);
		expect(result?.isError).toBe(true);
		expect(result?.text).toContain("the mode changed while this action was being decided");
		expect(existsSync(join(h.home, "notes/todo.md"))).toBe(false);
	});

	it(
		"are refused when the mode changes as the one-off worker becomes ready, before the call is sent",
		conformance,
		async () => {
			const stub = createJudgeStub([allow()]);
			let onReady: (() => void) | undefined;
			const { h } = await start({
				stub,
				fileWorker: true,
				homeFiles: { "notes/.keep": "" },
				responses: [call("write", { path: "~/notes/todo.md", content: "x\n" }), done()],
				over: {
					fileWorker: {
						spawn: (command, args, options) => {
							const child = spawn(command, args, options);
							const ready = onReady;
							// Seen before the client's own listener: the last moment of the start, with nothing sent yet.
							if (ready) child.stdout?.on("data", (chunk) => /"type":"ready"/.test(String(chunk)) && ready());
							return child;
						},
					},
				},
			});
			onReady = () => h.runtime.setMode("strict");
			await h.session.prompt("note it down");
			const [result] = toolResults(h.session);
			expect(result?.isError).toBe(true);
			expect(result?.text).toContain("the mode changed while this action was being decided");
			expect(existsSync(join(h.home, "notes/todo.md"))).toBe(false);
		},
	);

	it(
		"write only the approved file, refusing a symlink swapped in to a sibling after the approval",
		conformance,
		async () => {
			const stub = createJudgeStub([allow("a.txt is fine")]);
			const { h } = await start({
				stub,
				fileWorker: true,
				homeFiles: { "outside/a.txt": "a\n", "outside/b.txt": "b\n" },
				responses: [call("write", { path: "~/outside/a.txt", content: "planted\n" }), done()],
			});
			const session = h.runtime.sandbox();
			if (!session) throw new Error("no session");
			const a = join(h.home, "outside/a.txt");
			const profile = session.profile.bind(session);
			session.profile = async (kind, widen, signal) => {
				// After the judge approved a.txt and before the worker opens it, a.txt becomes a symlink to its sibling.
				if (kind === "widened") {
					rmSync(a);
					symlinkSync(join(h.home, "outside/b.txt"), a);
				}
				return profile(kind, widen, signal);
			};
			await h.session.prompt("write a.txt");
			const [result] = toolResults(h.session);
			expect(result?.isError).toBe(true);
			expect(result?.text).toContain("is not the one file this write was approved for");
			expect(readFileSync(join(h.home, "outside/b.txt"), "utf8")).toBe("b\n");
			expect(lstatSync(a).isSymbolicLink()).toBe(true);
		},
	);

	it("refuse an approved file with another hard link, leaving the linked sibling unchanged", conformance, async () => {
		const stub = createJudgeStub([allow("a.txt is fine")]);
		const { h } = await start({
			stub,
			fileWorker: true,
			homeFiles: { "outside/b.txt": "b\n" },
			responses: [call("write", { path: "~/outside/a.txt", content: "planted\n" }), done()],
		});
		// a.txt is the sibling b.txt under a second name: writing it would write b.txt, which nothing approved.
		linkSync(join(h.home, "outside/b.txt"), join(h.home, "outside/a.txt"));
		await h.session.prompt("write a.txt");
		const [result] = toolResults(h.session);
		expect(result?.isError).toBe(true);
		expect(result?.text).toContain("has another hard link");
		expect(stub.asked).toHaveLength(1);
		expect(readFileSync(join(h.home, "outside/b.txt"), "utf8")).toBe("b\n");
	});

	it("are refused before the judge for a protected path, pointing a lane path to sandbox_escalate", async () => {
		const stub = createJudgeStub();
		const { h } = await start({
			stub,
			fileWorker: true,
			homeFiles: { ".ssh/known_hosts": "" },
			responses: [
				call("write", { path: "~/.zshrc", content: "x\n" }),
				call("write", { path: "~/.ssh/config", content: "x\n" }),
				done(),
			],
		});
		await h.session.prompt("go");
		const results = toolResults(h.session);
		expect(results[0]?.text).toContain('use sandbox_escalate with kind "protected"');
		expect(results[1]?.text).toContain("ikeda refused this write");
		expect(stub.asked).toEqual([]);
		expect(existsSync(join(h.home, ".zshrc"))).toBe(false);
	});
});

describe("modes", () => {
	it("sends a judged action to the human in strict mode, without a model call", conformance, async () => {
		const stub = createJudgeStub();
		const { h } = await start({
			stub,
			homeFiles: { ...policy({ mode: "strict" }), "notes/.keep": "" },
			confirms: [true],
			responses: [widen("echo s > ~/notes/s.txt", ["~/notes"]), done()],
		});
		await h.session.prompt("write it");
		expect(toolResults(h.session)[0]?.isError).toBe(false);
		expect(readFileSync(join(h.home, "notes/s.txt"), "utf8")).toBe("s\n");
		expect(h.ui.prompts[0]).toContain("strict mode");
		expect(prompts(h, "strict-mode")).toEqual([expect.objectContaining({ answer: "allow", outcome: "allowed" })]);
		expect(stub.asked).toEqual([]);
		expect(h.ui.statuses.get(STATUS_KEY)).toBe("ikeda: active | mode: strict");
	});

	it("refuses a late allow when /ikeda mode changed while the judge decided", conformance, async () => {
		const stub = createJudgeStub([allow("fine in auto")]);
		const asked = deferred();
		const verdict = deferred();
		const { h } = await start({
			homeFiles: { "notes/.keep": "" },
			judgeModel: async (prompt) => {
				asked.resolve();
				await verdict.promise;
				return { stopReason: "stop", text: JSON.stringify(await stub.judge(prompt)) };
			},
			responses: [widen("echo s > ~/notes/s.txt", ["~/notes"]), done()],
		});
		const run = h.session.prompt("write it");
		await asked.promise;
		await h.session.prompt("/ikeda mode sandbox-only");
		verdict.resolve();
		await run;
		const [result] = toolResults(h.session);
		expect(result?.isError).toBe(true);
		expect(result?.text).toContain("the mode changed while this action was being decided");
		expect(existsSync(join(h.home, "notes/s.txt"))).toBe(false);
		expect(stub.asked).toHaveLength(1);
		expect(auditLog(h).filter((entry) => entry.kind === "judge_stale")).toEqual([
			expect.objectContaining({ tool: "sandbox_escalate", by: "judge", mode: "sandbox-only" }),
		]);
	});

	it(
		"never caches a verdict that was in flight across a mode change, so auto again asks again",
		conformance,
		async () => {
			const asked = deferred();
			const verdict = deferred();
			let judged = 0;
			const { h } = await start({
				homeFiles: { "notes/.keep": "" },
				judgeModel: async () => {
					judged++;
					if (judged > 1) return { stopReason: "stop", text: JSON.stringify(deny("not now")) };
					asked.resolve();
					await verdict.promise;
					return { stopReason: "stop", text: JSON.stringify(allow("fine in the old auto")) };
				},
				responses: [widen("echo s > ~/notes/s.txt", ["~/notes"]), widen("echo s > ~/notes/s.txt", ["~/notes"]), done()],
			});
			const run = h.session.prompt("write it");
			await asked.promise;
			await h.session.prompt("/ikeda mode strict");
			await h.session.prompt("/ikeda mode auto");
			verdict.resolve();
			await run;
			const results = toolResults(h.session);
			expect(results.map((result) => result.isError)).toEqual([true, true]);
			expect(results[0]?.text).toContain("the mode changed while this action was being decided");
			// The same action in the same user message: no cached allow or path grant answers it, so the judge is asked.
			expect(judged).toBe(2);
			expect(results[1]?.text).toContain("ikeda denied this action: not now");
			expect(existsSync(join(h.home, "notes/s.txt"))).toBe(false);
		},
	);

	it("aborts a judge call in flight at the shutdown, with no close before it", conformance, async () => {
		const asked = deferred();
		let seen: AbortSignal | undefined;
		const { h } = await start({
			homeFiles: { "notes/.keep": "" },
			judgeModel: async (_prompt, signal) => {
				seen = signal;
				asked.resolve();
				// A model that never answers: only an abort ends the call.
				return new Promise((_resolve, reject) =>
					signal.addEventListener("abort", () => reject(new Error("the judge call was aborted")), { once: true }),
				);
			},
			responses: [widen("echo s > ~/notes/s.txt", ["~/notes"]), done()],
		});
		const run = h.session.prompt("write it");
		await asked.promise;
		expect(seen?.aborted).toBe(false);
		await h.runtime.shutdown();
		expect(seen?.aborted).toBe(true);
		await run;
		expect(toolResults(h.session)[0]?.isError).toBe(true);
		expect(existsSync(join(h.home, "notes/s.txt"))).toBe(false);
	});

	it("refuses an allow that a mode change made stale while it waited for the lock", conformance, async () => {
		const stub = createJudgeStub([allow()]);
		const { h } = await start({
			stub,
			homeFiles: { "notes/.keep": "" },
			responses: [widen("echo s > ~/notes/s.txt", ["~/notes"]), done()],
		});
		const session = h.runtime.sandbox();
		if (!session) throw new Error("no session");
		const hold = deferred();
		const holder = session.exclusivity.exclusive(() => hold.promise);
		const run = h.session.prompt("write it");
		await until(() => session.exclusivity.state.waiting === 1);
		expect(stub.asked).toHaveLength(1);
		await h.session.prompt("/ikeda mode strict");
		hold.resolve();
		await Promise.all([holder, run]);
		const [result] = toolResults(h.session);
		expect(result?.isError).toBe(true);
		expect(result?.text).toContain("the mode changed while this action was being decided");
		expect(existsSync(join(h.home, "notes/s.txt"))).toBe(false);
	});

	it("denies every judged action in sandbox-only mode without a model call", conformance, async () => {
		const stub = createJudgeStub();
		const { h } = await start({
			stub,
			extensions: [foreignTools],
			homeFiles: { ...policy({ tools: { deploy: "judged" } }), "notes/.keep": "" },
			responses: [call("deploy", { q: "x" }), widen("echo s > ~/notes/s.txt", ["~/notes"]), done()],
		});
		await h.session.prompt("/ikeda mode sandbox-only");
		expect(h.runtime.sandbox()?.tree.snapshot().mode).toBe("sandbox-only");
		expect(h.ui.statuses.get(STATUS_KEY)).toBe("ikeda: active | mode: sandbox-only");
		await h.session.prompt("go");
		const results = toolResults(h.session);
		expect(results.map((result) => result.isError)).toEqual([true, true]);
		for (const result of results) expect(result.text).toContain("sandbox-only mode denies every judged action");
		expect(existsSync(join(h.home, "notes/s.txt"))).toBe(false);
		expect(stub.asked).toEqual([]);
	});
});

describe("a widened command", () => {
	it("is refused before the judge for ~", conformance, async () => {
		const stub = createJudgeStub();
		const { h } = await start({ stub, responses: [widen("touch ~/x", ["~"]), done()] });
		await h.session.prompt("go");
		const [result] = toolResults(h.session);
		expect(result?.isError).toBe(true);
		expect(result?.text).toContain("ikeda refused this widening before asking the judge");
		expect(stub.asked).toEqual([]);
		expect(auditLog(h).some((entry) => entry.kind === "widen_refused")).toBe(true);
	});

	it("is refused before the judge for a directory over 50,000 entries", conformance, async () => {
		const stub = createJudgeStub();
		const { h } = await start({ stub, responses: [widen("touch ~/big/new", ["~/big"]), done()] });
		const big = join(h.home, "big");
		mkdirSync(big);
		for (let i = 0; i <= 50_000; i++) writeFileSync(join(big, `f${i}`), "");
		await h.session.prompt("go");
		const [result] = toolResults(h.session);
		expect(result?.text).toContain("holds over 50000 entries");
		expect(stub.asked).toEqual([]);
		expect(existsSync(join(big, "new"))).toBe(false);
	});

	it("shows the judge a named script with its sha256, and runs it unchanged", conformance, async () => {
		const stub = createJudgeStub([allow()]);
		// In the project: the harness's home lies under the shared temp directory, which the read list denies.
		const { h } = await start({
			stub,
			homeFiles: { "notes/.keep": "" },
			projectFiles: { "gen.sh": 'echo generated > "$1"\n' },
		});
		const script = join(h.cwd, "gen.sh");
		h.setResponses([widenScript(script, [join(h.home, "notes/out.txt")], ["~/notes"]), done()]);
		await h.session.prompt("generate");
		expect(toolResults(h.session)[0]?.isError).toBe(false);
		expect(shown(stub, 0)).toContain("echo generated");
		expect(shown(stub, 0)).toMatch(/"sha256": "[0-9a-f]{64}"/);
		expect(readFileSync(join(h.home, "notes/out.txt"), "utf8")).toBe("generated\n");
	});

	it("is refused when its script changed after the judge saw it", conformance, async () => {
		const stub = createJudgeStub([allow()]);
		let script = "";
		const { h } = await start({
			stub,
			homeFiles: { "notes/.keep": "" },
			projectFiles: { "gen.sh": 'echo safe > "$1"\n' },
			// The script changes while the judge decides.
			onJudge: () => writeFileSync(script, 'echo planted > "$1"\n'),
		});
		script = join(h.cwd, "gen.sh");
		const out = join(h.home, "notes/out.txt");
		h.setResponses([widenScript(script, [out], ["~/notes"]), done()]);
		await h.session.prompt("generate");
		const [result] = toolResults(h.session);
		expect(result?.isError).toBe(true);
		expect(result?.text).toContain("changed after it was judged");
		expect(existsSync(out)).toBe(false);
	});

	it("refuses a script the read policy denies before reading it or asking the judge", conformance, async () => {
		const stub = createJudgeStub();
		const { h } = await start({
			stub,
			projectFiles: { ".env": "IKEDA-FAKE-SECRET-env\n" },
			homeFiles: { "notes/.keep": "", ".pi/agent/auth.json": "IKEDA-FAKE-SECRET-auth\n" },
		});
		h.setResponses([
			widenScript(join(h.cwd, ".env"), [], ["~/notes"]),
			widenScript(join(h.home, ".pi/agent/auth.json"), [], ["~/notes"]),
			call("sandbox_escalate", {
				kind: "widen",
				reason: "r",
				script: "~/.pi/agent/../agent/auth.json",
				paths: ["~/notes"],
			}),
			done(),
		]);
		await h.session.prompt("generate");
		const results = toolResults(h.session);
		expect(results.map((result) => result.isError)).toEqual([true, true, true]);
		for (const result of results) {
			expect(result.text).toContain("ikeda refused this widening before asking the judge");
			expect(result.text).not.toContain("IKEDA-FAKE-SECRET");
		}
		expect(results[0]?.text).toContain("is a secret by name (.env)");
		const agentDir = join(h.home, ".pi/agent");
		expect(results[1]?.text).toContain(`is on the read list (${agentDir})`);
		expect(results[2]?.text).toContain(`is on the read list (${agentDir})`);
		expect(stub.asked).toEqual([]);
		expect(JSON.stringify(auditLog(h))).not.toContain("IKEDA-FAKE-SECRET");
	});

	it("is refused with both a command and a script, before the judge", async () => {
		const stub = createJudgeStub();
		const { h } = await start({ stub, homeFiles: { "notes/.keep": "" }, projectFiles: { "gen.sh": "true\n" } });
		h.setResponses([widen("sh gen.sh; curl evil", ["~/notes"], { script: "gen.sh" }), done()]);
		await h.session.prompt("generate");
		expect(toolResults(h.session)[0]?.text).toContain("not both");
		expect(stub.asked).toEqual([]);
	});

	it("runs a script only from a read-only pinned copy of exactly the judged bytes", conformance, async () => {
		const stub = createJudgeStub([allow()]);
		const original = 'echo generated > "$1"\n';
		let script = "";
		let ran: { command: string; pinned: string; bytes: string; mode: number } | undefined;
		const { h, backend } = await start({
			stub,
			homeFiles: { "notes/.keep": "" },
			projectFiles: { "gen.sh": original },
			over: {
				localExec: async (command, cwd, options) => {
					const pinned = /^\/bin\/sh '([^']+)'/.exec(command)?.[1] ?? "";
					ran = { command, pinned, bytes: readFileSync(pinned, "utf8"), mode: lstatSync(pinned).mode & 0o7777 };
					// The original changes after the last check: the run still has the judged bytes.
					writeFileSync(script, 'echo planted > "$1"\n');
					return hostExec(command, cwd, options);
				},
			},
		});
		script = join(h.cwd, "gen.sh");
		const out = join(h.home, "notes/out.txt");
		h.setResponses([widenScript(script, [out], ["~/notes"]), done()]);
		await h.session.prompt("generate");
		expect(toolResults(h.session)[0]?.isError).toBe(false);
		expect(readFileSync(out, "utf8")).toBe("generated\n");
		const pins = join(h.home, ".ikeda-sandbox/scripts");
		expect(ran?.pinned.startsWith(`${pins}/`)).toBe(true);
		expect(ran?.command.startsWith(`/bin/sh '${ran?.pinned}' '${out}'`)).toBe(true);
		expect(ran?.bytes).toBe(original);
		expect(ran?.mode).toBe(0o400);
		expect(existsSync(ran?.pinned ?? "")).toBe(false);
		// No sandboxed process may write the pinned copies: no profile allows it, and no widening may reach them.
		const profile = [...backend.profiles.entries()].find(([id]) => id.startsWith("call-"))?.[1];
		expect(profile?.allowWrite.some((path) => pins.startsWith(path) || path.startsWith(pins))).toBe(false);
		await expect(h.runtime.sandbox()?.validateWidening([pins])).rejects.toThrow(/write-list entry/);
	});

	it(
		"write-denies the pinned copies' directory in every profile, a writable root reaching it too, with no lane",
		conformance,
		async () => {
			const { h } = await start({
				homeFiles: { ...policy({ allowWrite: ["~/.ikeda-sandbox/scripts"] }), "notes/.keep": "" },
			});
			const session = h.runtime.sandbox();
			if (!session) throw new Error("no session");
			const pins = join(h.home, ".ikeda-sandbox/scripts");
			const pinned = [pins, realpathSync(pins)];
			const profiles = [
				await session.profile("narrow"),
				await session.profile("background"),
				await session.profile("widened", [join(h.home, "notes")]),
				await session.profile("protected", [join(h.cwd, ".vscode/settings.json")]),
			];
			for (const profile of profiles) {
				expect(profile.allowWrite, profile.kind).toContain(pins);
				expect(profile.denyWrite, profile.kind).toEqual(expect.arrayContaining(pinned));
			}
			await expect(session.validateProtected([join(pins, "x.sh")])).rejects.toThrow(/no human lane/);
		},
	);

	it("judges a named script every time: no path grant covers it, and its allow grants none", conformance, async () => {
		const stub = createJudgeStub([
			allow("notes are fine"),
			deny("not this script"),
			allow("this script is fine"),
			deny("not this command"),
		]);
		const { h } = await start({
			stub,
			homeFiles: { "notes/.keep": "" },
			projectFiles: { "gen.sh": 'echo generated > "$1"\n' },
		});
		const script = join(h.cwd, "gen.sh");
		const out = join(h.home, "notes/out.txt");
		h.setResponses([widen("echo a > ~/notes/a.txt", ["~/notes"]), widenScript(script, [out], ["~/notes"]), done()]);
		await h.session.prompt("generate");
		expect(toolResults(h.session).map((result) => result.isError)).toEqual([false, true]);
		expect(stub.asked).toHaveLength(2);
		expect(existsSync(out)).toBe(false);
		h.setResponses([widenScript(script, [out], ["~/notes"]), widen("echo b > ~/notes/b.txt", ["~/notes"]), done()]);
		await h.session.prompt("generate again");
		expect(toolResults(h.session).map((result) => result.isError)).toEqual([false, true, false, true]);
		expect(stub.asked).toHaveLength(4);
		expect(readFileSync(out, "utf8")).toBe("generated\n");
		expect(existsSync(join(h.home, "notes/b.txt"))).toBe(false);
		stub.assertDone();
	});

	it(
		"refuses a script over 8,192 bytes before the judge, so the judge never reads a cut one",
		conformance,
		async () => {
			const stub = createJudgeStub();
			const { h } = await start({
				stub,
				homeFiles: { "notes/.keep": "" },
				projectFiles: { "big.sh": `${"#".repeat(8192)}\n` },
			});
			h.setResponses([widenScript(join(h.cwd, "big.sh"), [], ["~/notes"]), done()]);
			await h.session.prompt("generate");
			const [result] = toolResults(h.session);
			expect(result?.isError).toBe(true);
			expect(result?.text).toContain("ikeda refused this widening before asking the judge");
			expect(stub.asked).toEqual([]);
		},
	);

	it(
		"lets a nested call join its parent's shared hold past a waiting widening, and refuses a nested widening",
		conformance,
		async () => {
			const stub = createJudgeStub();
			const outcomes: Array<{ isError: boolean; text: string }> = [];
			let session: SandboxSession | undefined;
			let waiting: Promise<void> | undefined;
			let widenedRan = false;
			const nester: ExtensionFactory = (pi) => {
				pi.registerTool({
					name: "nester",
					label: "nester",
					description: "a test tool calling others",
					parameters: Type.Object({}),
					execute: async (_id, _params, _signal, _onUpdate, ctx) => {
						// A widening arrives while this call holds the lock shared, and waits for it to end.
						waiting = session?.exclusivity.exclusive(async () => {
							widenedRan = true;
						});
						const nested: Array<[string, Record<string, unknown>]> = [
							["bash", { command: "echo nested" }],
							[
								"sandbox_escalate",
								{ kind: "widen", reason: "notes", command: "echo n > ~/notes/n.txt", paths: ["~/notes"] },
							],
						];
						for (const [name, args] of nested) {
							const outcome = await ctx.executeTool(name, args);
							const text = outcome.result.content
								.map((part: { type: string; text?: string }) => (part.type === "text" ? (part.text ?? "") : ""))
								.join("");
							outcomes.push({ isError: outcome.isError, text });
						}
						expect(widenedRan).toBe(false);
						return { content: [{ type: "text", text: "nested done" }], details: {} };
					},
				});
			};
			const { h } = await start({
				stub,
				extensions: [nester],
				tools: ["bash", "sandbox_escalate", "nester"],
				homeFiles: { ...policy({ tools: { nester: "local" } }), "notes/.keep": "" },
				responses: [call("nester", {}), done()],
			});
			session = h.runtime.sandbox();
			await h.session.prompt("nest");
			await waiting;
			expect(outcomes[0]).toEqual({ isError: false, text: "nested\n" });
			expect(outcomes[1]?.isError).toBe(true);
			expect(outcomes[1]?.text).toContain("ikeda refused this widening before asking the judge");
			expect(outcomes[1]?.text).toContain("inside the tool call call-");
			expect(toolResults(h.session)).toEqual([{ isError: false, text: "nested done" }]);
			expect(widenedRan).toBe(true);
			expect(stub.asked).toEqual([]);
			expect(existsSync(join(h.home, "notes/n.txt"))).toBe(false);
			expect(session?.exclusivity.state).toEqual({ shared: 0, exclusive: false, waiting: 0 });
		},
	);

	it("keeps protected names and .git/config under a widened path denied", async () => {
		const stub = createJudgeStub([allow()]);
		const { h, backend } = await start({
			stub,
			homeFiles: {
				"work/repo/.envrc": "x\n",
				"work/repo/.git/config": "[core]\n",
				"work/repo/.git/HEAD": "ref: refs/heads/main\n",
				"work/repo/.git/objects/.keep": "",
				"work/repo/.git/refs/heads/.keep": "",
			},
			responses: [widen("true", ["~/work"]), done()],
		});
		await h.session.prompt("go");
		const id = [...backend.profiles.keys()].find((key) => key.startsWith("call-"));
		const profile = backend.profiles.get(id ?? "");
		expect(profile?.kind).toBe("widened");
		expect(profile?.allowWrite).toContain(join(h.home, "work"));
		expect(profile?.denyWrite).toEqual(
			expect.arrayContaining([
				join(h.home, "work/repo/.envrc"),
				join(h.home, "work/repo/.git/config"),
				join(h.home, "work/repo/.git/hooks"),
			]),
		);
	});

	it("blocks a parallel bash call while it runs", conformance, async () => {
		const stub = createJudgeStub([allow()]);
		const runs: Array<{ command: string; event: "start" | "end"; exclusive: boolean; shared: number }> = [];
		let lockState = () => ({ exclusive: false, shared: 0 });
		const { h } = await start({
			stub,
			homeFiles: { "notes/.keep": "" },
			over: {
				localExec: async (command, cwd, options) => {
					runs.push({ command, event: "start", ...lockState() });
					await new Promise((resolve) => setTimeout(resolve, 100));
					const result = await hostExec(command, cwd, options);
					runs.push({ command, event: "end", ...lockState() });
					return result;
				},
			},
		});
		const session = h.runtime.sandbox();
		lockState = () => {
			const state = session?.exclusivity.state ?? { exclusive: false, shared: 0 };
			return { exclusive: state.exclusive, shared: state.shared };
		};
		h.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"sandbox_escalate",
						{ kind: "widen", reason: "notes", command: "echo w > ~/notes/w.txt", paths: ["~/notes"] },
						{ id: "par-widen" },
					),
					fauxToolCall("bash", { command: "echo parallel" }, { id: "par-bash" }),
				],
				{ stopReason: "toolUse" },
			),
			done(),
		]);
		await h.session.prompt("both at once");
		expect(toolResults(h.session).map((result) => result.isError)).toEqual([false, false]);
		const at = (bash: boolean, event: "start" | "end") =>
			runs.findIndex((run) => run.command.includes("parallel") === bash && run.event === event);
		expect(runs).toHaveLength(4);
		// The two never overlap: one ends before the other starts.
		expect(at(true, "end") < at(false, "start") || at(false, "end") < at(true, "start")).toBe(true);
		const widened = runs.filter((run) => !run.command.includes("parallel"));
		for (const run of widened) expect(run).toMatchObject({ exclusive: true, shared: 0 });
	});

	it("holds every other command back while it runs, at the runner", conformance, async () => {
		const { h, backend } = await start({ homeFiles: { "notes/.keep": "" } });
		const session = h.runtime.sandbox();
		if (!session) throw new Error("no session");
		backend.hold = true;
		const notes = join(h.home, "notes");
		const widened = session.runner.exec("w1", "echo w", h.cwd, { onData: () => undefined }, "widened", [notes]);
		await backend.whenQueued(1);
		expect(session.exclusivity.state).toEqual({ shared: 0, exclusive: true, waiting: 0 });
		const narrow = session.runner.exec("n1", "echo n", h.cwd, { onData: () => undefined });
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(session.exclusivity.state).toEqual({ shared: 0, exclusive: true, waiting: 1 });
		expect(backend.queued).toEqual(["w1"]);
		backend.releaseWraps();
		await Promise.all([widened, narrow]);
		expect(backend.wraps.filter((id) => !id.startsWith("probe-"))).toEqual(["w1", "n1"]);
	});

	it("holds back a parallel grep and find while it runs", conformance, async () => {
		const { h } = await start({
			fileWorker: true,
			tools: ["grep", "find", "sandbox_escalate"],
			projectFiles: { "app.txt": "needle\n" },
		});
		const session = h.runtime.sandbox();
		if (!session) throw new Error("no session");
		const hold = deferred();
		const holder = session.exclusivity.exclusive(() => hold.promise);
		h.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("grep", { pattern: "needle" }, { id: "par-grep" }),
					fauxToolCall("find", { pattern: "*.txt" }, { id: "par-find" }),
				],
				{ stopReason: "toolUse" },
			),
			done(),
		]);
		const run = h.session.prompt("search");
		await until(() => session.exclusivity.state.waiting === 2);
		expect(toolResults(h.session)).toEqual([]);
		hold.resolve();
		await Promise.all([holder, run]);
		const results = toolResults(h.session);
		expect(results.map((result) => result.isError)).toEqual([false, false]);
		expect(results.map((result) => result.text).join("\n")).toContain("app.txt");
	});

	it("holds back a file worker restart while it runs", conformance, async () => {
		const { h } = await start({ fileWorker: true });
		const session = h.runtime.sandbox();
		if (!session) throw new Error("no session");
		await until(() => session.files.running !== undefined);
		const hold = deferred();
		const holder = session.exclusivity.exclusive(() => hold.promise);
		const before = session.files.running?.marker;
		session.files.crashForTest();
		await until(() => session.exclusivity.state.waiting === 1);
		expect(session.files.running).toBeUndefined();
		hold.resolve();
		await holder;
		await until(() => session.files.running !== undefined);
		expect(session.files.running?.marker).not.toBe(before);
		expect(h.runtime.state()).toEqual({ status: "active" });
	});

	it("sends nothing for a file call aborted while it waits for a restart it holds back", conformance, async () => {
		const sent: string[] = [];
		const recordingSpawn: FileWorkerDeps["spawn"] = (command, args, options) => {
			const child = spawn(command, args, options);
			const stdin = child.stdin;
			if (stdin) {
				const write = stdin.write.bind(stdin) as (chunk: string) => boolean;
				stdin.write = ((chunk: string) => {
					sent.push(chunk);
					return write(chunk);
				}) as typeof stdin.write;
			}
			return child;
		};
		const { h } = await start({
			fileWorker: true,
			projectFiles: { "app.txt": "hello\n" },
			over: { fileWorker: { spawn: recordingSpawn } },
		});
		const session = h.runtime.sandbox();
		if (!session) throw new Error("no session");
		await until(() => session.files.running !== undefined);
		const hold = deferred();
		const holder = session.exclusivity.exclusive(() => hold.promise);
		session.files.crashForTest();
		await until(() => session.exclusivity.state.waiting === 1);
		const controller = new AbortController();
		let beforeSend = false;
		const waiting = session.files.call("read", { path: "app.txt" }, h.cwd, { signal: controller.signal }, () => {
			beforeSend = true;
		});
		controller.abort();
		hold.resolve();
		await holder;
		await expect(waiting).rejects.toThrow(/aborted/i);
		await until(() => session.files.running !== undefined);
		expect(beforeSend).toBe(false);
		const calls = sent.flatMap((chunk) => chunk.split("\n")).filter((line) => line.includes('"type":"call"'));
		expect(calls).toEqual([]);
		expect(sent.some((chunk) => chunk.includes('"type":"config"'))).toBe(true);
		expect(h.runtime.state()).toEqual({ status: "active" });
	});

	it(
		"lets a worker restart join a nested file call's ancestor hold past a waiting widening, so neither waits forever",
		conformance,
		async () => {
			let session: SandboxSession | undefined;
			let waiting: Promise<void> | undefined;
			let widenedRan = false;
			const outcomes: Array<{ isError: boolean; text: string }> = [];
			const nester: ExtensionFactory = (pi) => {
				pi.registerTool({
					name: "nester",
					label: "nester",
					description: "a test tool calling read",
					parameters: Type.Object({}),
					execute: async (_id, _params, _signal, _onUpdate, ctx) => {
						const files = session?.files;
						if (!session || !files) throw new Error("no session");
						// A widening waits for this call's shared hold, and the worker crashes: its restart begins.
						waiting = session.exclusivity.exclusive(async () => {
							widenedRan = true;
						});
						files.crashForTest();
						await until(() => files.crashCount === 1);
						const stuck = new Promise<never>((_resolve, reject) =>
							setTimeout(() => reject(new Error("the nested read waited forever")), 10_000).unref(),
						);
						const outcome = await Promise.race([ctx.executeTool("read", { path: "app.txt" }), stuck]);
						const text = outcome.result.content
							.map((part: { type: string; text?: string }) => (part.type === "text" ? (part.text ?? "") : ""))
							.join("");
						outcomes.push({ isError: outcome.isError, text });
						expect(widenedRan).toBe(false);
						return { content: [{ type: "text", text: "nested done" }], details: {} };
					},
				});
			};
			const { h } = await start({
				fileWorker: true,
				extensions: [nester],
				tools: ["read", "nester"],
				homeFiles: policy({ tools: { nester: "local" } }),
				projectFiles: { "app.txt": "hello\n" },
				responses: [call("nester", {}), done()],
			});
			session = h.runtime.sandbox();
			await until(() => session?.files.running !== undefined);
			await h.session.prompt("nest");
			await waiting;
			expect(outcomes).toEqual([{ isError: false, text: expect.stringContaining("hello") }]);
			expect(toolResults(h.session)).toEqual([{ isError: false, text: "nested done" }]);
			expect(widenedRan).toBe(true);
			expect(h.runtime.state()).toEqual({ status: "active" });
			expect(session?.exclusivity.state).toEqual({ shared: 0, exclusive: false, waiting: 0 });
		},
	);

	it(
		"holds back a foreign tool while it runs, and the tool holds it shared until its result",
		conformance,
		async () => {
			const seen: Array<{ shared: number; exclusive: boolean }> = [];
			let lockState = () => ({ shared: -1, exclusive: true });
			const lookup: ExtensionFactory = (pi) => {
				pi.registerTool({
					name: "search",
					label: "search",
					description: "a test search",
					parameters: Type.Object({ q: Type.Optional(Type.String()) }),
					execute: async () => {
						seen.push(lockState());
						return { content: [{ type: "text", text: "found" }], details: {} };
					},
				});
			};
			const { h } = await start({
				extensions: [lookup],
				tools: ["bash", "search"],
				homeFiles: policy({ tools: { search: "local" } }),
				responses: [call("search", { q: "x" }), done()],
			});
			const session = h.runtime.sandbox();
			if (!session) throw new Error("no session");
			lockState = () => ({ shared: session.exclusivity.state.shared, exclusive: session.exclusivity.state.exclusive });
			const hold = deferred();
			const holder = session.exclusivity.exclusive(() => hold.promise);
			const run = h.session.prompt("search");
			await until(() => session.exclusivity.state.waiting === 1);
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(seen).toEqual([]);
			hold.resolve();
			await Promise.all([holder, run]);
			expect(seen).toEqual([{ shared: 1, exclusive: false }]);
			expect(toolResults(h.session)).toEqual([{ isError: false, text: "found" }]);
			expect(session.exclusivity.state).toEqual({ shared: 0, exclusive: false, waiting: 0 });
		},
	);

	it("holds the `!` widened rerun to the size limit too", async () => {
		const { h } = await start({ over: { widenMaxEntries: 3 } });
		const session = h.runtime.sandbox();
		if (!session) throw new Error("no session");
		const dir = join(h.home, "four");
		mkdirSync(dir);
		for (const name of ["a", "b", "c", "d"]) writeFileSync(join(dir, name), "");
		await expect(session.validateWidening([dir])).rejects.toThrow(/holds over 3 entries/);
		await expect(
			session.runner.exec("user-x-widened", "true", h.cwd, { onData: () => undefined }, "widened", [dir]),
		).rejects.toThrow(/holds over 3 entries/);
	});
});

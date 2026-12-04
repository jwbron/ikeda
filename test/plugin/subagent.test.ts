// The child side of a subagent (docs/plan.md P8, design "Subagents", "Fail closed"), in memory: the handshake entry at
// session start, the child names taken out of pi's environment, the root's tree socket checked to lie in a private
// directory under the launcher's temp root, the first hello (answered as only the root's tree service does) and the
// heartbeat to the root's tree service, which stops on every close, the root's project policy laid over the child's,
// the mode reread from the root before each judged action and denied as unavailable when it cannot be read, an
// escalation that ends the child, no model request from a closed child, and the root's canary result reused when the
// child's digest matches the one the root's tree service holds.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { checkGitPushFloor } from "../../src/floor/repo.ts";
import type { CallJudgeModel } from "../../src/judge/judge.ts";
import { NetworkDecider } from "../../src/net/decider.ts";
import { type SandboxRequest, sandboxPolicy } from "../../src/pi/deps.ts";
import type { CanaryHost } from "../../src/sandbox/canary.ts";
import type { SandboxSessionDeps } from "../../src/sandbox/session.ts";
import { CHILD_ENV_NAMES } from "../../src/startup/secret-names.ts";
import { HANDSHAKE_ENTRY } from "../../src/subagent/handshake.ts";
import { allow, createJudgeStub, deny, type JudgeStub } from "../fixtures/judge-stub.ts";
import { MemoryRootTree } from "../fixtures/memory-tree.ts";
import { fakeSandbox } from "./fake-sandbox.ts";
import { CHILD_HANDSHAKE, type Harness, type HarnessOptions, startHarness, toolResults } from "./harness.ts";

const conformance = { tags: ["conformance"], timeout: 60_000 };

let harness: Harness | undefined;
afterEach(async () => {
	await harness?.dispose();
	harness = undefined;
});

const stubModel =
	(stub: JudgeStub): CallJudgeModel =>
	async (prompt) => ({ stopReason: "stop", text: JSON.stringify(await stub.judge(prompt)) });

/** An extension registering a foreign `deploy` tool that answers `ran deploy <args>`. */
const deployTool: ExtensionFactory = (pi) => {
	pi.registerTool({
		name: "deploy",
		label: "deploy",
		description: "a test deploy",
		parameters: Type.Object({ q: Type.Optional(Type.String()) }),
		execute: async (_id, params) => ({
			content: [{ type: "text", text: `ran deploy ${JSON.stringify(params)}` }],
			details: {},
		}),
	});
};

const policy = (value: Record<string, unknown>) => ({ ".config/ikeda/policy.jsonc": JSON.stringify(value) });
let calls = 0;
const call = (args: Record<string, string>) =>
	fauxAssistantMessage(fauxToolCall("deploy", args, { id: `call-${++calls}` }), { stopReason: "toolUse" });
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

const until = async (check: () => boolean, ms = 10_000) => {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("timed out waiting");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
};

/** A canary host that fails the canary at its first step, so a canary that runs closes the session. */
const refusingCanaryHost = {
	writeFile: () => {
		throw new Error("the canary ran");
	},
} as unknown as CanaryHost;

/** Starts a harness with the fake sandbox, recording every request its factory got. */
const start = async (options: HarnessOptions & { stub?: JudgeStub; over?: Partial<SandboxSessionDeps> } = {}) => {
	const { stub, over, ...rest } = options;
	const fake = fakeSandbox(over ? { over } : {});
	const requests: SandboxRequest[] = [];
	harness = await startHarness({
		sandbox: (request, where) => {
			requests.push(request);
			return fake.sandbox(request, where);
		},
		tools: ["bash", "deploy"],
		extensions: [deployTool],
		...(stub ? { judgeModel: stubModel(stub) } : {}),
		...rest,
	});
	return { h: harness, requests };
};

describe("a child's startup", () => {
	it("records the handshake value as an entry at session start, before any message", conformance, async () => {
		const root = new MemoryRootTree();
		const { h } = await start({ child: { treeClient: root }, responses: [done()] });
		expect(h.runtime.state()).toEqual({ status: "active" });
		await h.session.prompt("do the task");
		const entries = h.session.sessionManager.getEntries();
		const handshakes = entries.filter((entry) => entry.type === "custom" && entry.customType === HANDSHAKE_ENTRY);
		expect(handshakes).toEqual([expect.objectContaining({ data: { nonce: CHILD_HANDSHAKE } })]);
		const firstMessage = entries.findIndex((entry) => entry.type === "message");
		expect(entries.indexOf(handshakes[0] as (typeof entries)[number])).toBeLessThan(firstMessage);
		// An entry, never a message: the value is not in what the model sees.
		expect(JSON.stringify(h.session.messages)).not.toContain(CHILD_HANDSHAKE);
	});

	it("takes every child name out of pi's environment and is a child", conformance, async () => {
		const { h, requests } = await start({ child: { treeClient: new MemoryRootTree() } });
		for (const name of CHILD_ENV_NAMES) expect(h.deps.env[name]).toBeUndefined();
		expect(requests.map((request) => request.isChild)).toEqual([true]);
	});

	it("is a root without the child names, and records no handshake", async () => {
		const { h, requests } = await start({ responses: [done()] });
		await h.session.prompt("hello");
		expect(requests.map((request) => request.isChild)).toEqual([false]);
		const entries = h.session.sessionManager.getEntries();
		expect(entries.some((entry) => entry.type === "custom" && entry.customType === HANDSHAKE_ENTRY)).toBe(false);
	});

	it("closes when the root refuses its first hello", conformance, async () => {
		const root = new MemoryRootTree();
		root.refuseHello = "unknown token";
		const { h, requests } = await start({ child: { treeClient: root } });
		expect(h.runtime.state()).toEqual({
			status: "closed",
			reason: "the root's tree service did not answer this subagent: unknown token",
		});
		expect(requests).toEqual([]);
	});

	it("closes when the responder on the socket does not answer as the root's tree service", conformance, async () => {
		const root = new MemoryRootTree();
		root.helloAnswer = { child: "child-1" };
		const { h, requests } = await start({ child: { treeClient: root } });
		expect(h.runtime.state()).toEqual({
			status: "closed",
			reason:
				"the root's tree service did not answer this subagent: tree: the responder is not ikeda's root tree service",
		});
		expect(requests).toEqual([]);
	});

	it("closes on a tree socket outside the launcher's temp root, without saying hello", conformance, async () => {
		const root = new MemoryRootTree();
		const { h, requests } = await start({
			child: { treeClient: root, env: { IKEDA_TREE_SOCKET: "/var/run/elsewhere/tree.sock" } },
		});
		expect(h.runtime.state()).toMatchObject({
			status: "closed",
			reason: expect.stringMatching(
				/^this subagent does not trust its root: the root's tree socket \/var\/run\/elsewhere\/tree.sock is not inside a private directory under /,
			),
		});
		expect(root.hellos).toBe(0);
		expect(requests).toEqual([]);
	});

	it("closes on a malformed child environment, without a sandbox", conformance, async () => {
		const { h, requests } = await start({
			child: { treeClient: new MemoryRootTree(), env: { IKEDA_CHILD_DEPTH: "zero" } },
		});
		expect(h.runtime.state()).toMatchObject({ status: "closed", reason: expect.stringMatching(/IKEDA_CHILD_DEPTH/) });
		expect(requests).toEqual([]);
		for (const name of CHILD_ENV_NAMES) expect(h.deps.env[name]).toBeUndefined();
	});
});

describe("a child's heartbeat", () => {
	it("keeps the child active while the root answers", async () => {
		const root = new MemoryRootTree();
		const { h } = await start({ child: { treeClient: root }, childHeartbeat: { intervalMs: 10, lostAfterMs: 200 } });
		await until(() => root.hellos >= 5);
		expect(h.runtime.state()).toEqual({ status: "active" });
	});

	it("closes the child once the root is unreachable for the window", conformance, async () => {
		const root = new MemoryRootTree();
		const { h } = await start({
			child: { treeClient: root },
			childHeartbeat: { intervalMs: 10, lostAfterMs: 200 },
			responses: [call({ q: "after" }), done()],
		});
		root.up = false;
		await until(() => h.runtime.state().status === "closed");
		expect(h.runtime.state()).toMatchObject({
			status: "closed",
			reason: expect.stringMatching(/^the root's tree service was unreachable for 0.2 s \(connect ENOENT/),
		});
		// A closed child sends the model nothing more.
		await h.session.prompt("go on");
		expect(h.modelCalls()).toBe(0);
		expect(toolResults(h.session)).toEqual([]);
		expect(auditLog(h).some((entry) => entry.kind === "child_run_aborted")).toBe(true);
	});

	it("stops when the startup fails after the heartbeat started, and sends the model nothing", conformance, async () => {
		const root = new MemoryRootTree();
		const { h } = await start({
			child: { treeClient: root },
			childHeartbeat: { intervalMs: 10, lostAfterMs: 5000 },
			over: { skipCanary: false, canaryHost: refusingCanaryHost },
			responses: [call({ q: "a" }), done()],
		});
		expect(h.runtime.state()).toMatchObject({ status: "closed", reason: expect.stringMatching(/the canary ran/) });
		const hellos = root.hellos;
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(root.hellos).toBe(hellos);
		await h.session.prompt("do the task");
		expect(h.modelCalls()).toBe(0);
	});
});

describe("a child's project policy", () => {
	it("is narrowed by the root's, resolved in both project roots", conformance, async () => {
		const root = new MemoryRootTree();
		root.projectPolicy = {
			projectRoot: "/root-project",
			project: {
				denyRead: ["secrets", "/abs/secret"],
				denyWrite: ["generated"],
				ci: { paths: ["ci"] },
				allowWrite: { remove: ["~/scratch"] },
			},
		};
		const { h, requests } = await start({
			child: { treeClient: root },
			homeFiles: policy({ allowWrite: ["~/scratch"] }),
		});
		expect(h.runtime.state()).toEqual({ status: "active" });
		const [request] = requests;
		if (!request) throw new Error("no sandbox request");
		const { effective, projectRoot } = request.policy;
		expect(effective.denyRead).toEqual(
			expect.arrayContaining([join(projectRoot, "secrets"), "/root-project/secrets", "/abs/secret"]),
		);
		expect(effective.denyWrite).toEqual(
			expect.arrayContaining([join(projectRoot, "generated"), "/root-project/generated"]),
		);
		// CI paths stay repository-relative, as the repository floor compares them.
		expect(effective.ci.paths).toEqual(["ci"]);
		expect(effective.allowWrite).not.toContain("~/scratch");
		// What the session enforces and shows is the narrowed policy.
		await expect(h.runtime.ready).resolves.toMatchObject({ policy: { effective: { denyRead: effective.denyRead } } });
	});

	it("refuses a push changing a path under the root's project ci.paths", conformance, async () => {
		const root = new MemoryRootTree();
		root.projectPolicy = {
			projectRoot: "/root-project",
			project: { denyRead: [], denyWrite: [], ci: { paths: ["ci"] }, allowWrite: { remove: [] } },
		};
		const { requests } = await start({ child: { treeClient: root } });
		const [request] = requests;
		if (!request) throw new Error("no sandbox request");
		const push = (changedPaths: string[]) =>
			checkGitPushFloor({
				refUpdates: [{ ref: "refs/heads/feature", oldOid: "0".repeat(40), newOid: "a".repeat(40) }],
				changedPaths,
				defaultBranch: "main",
				ownedBranches: [],
				isChild: true,
				extraCiPaths: sandboxPolicy(request.policy).ciPaths ?? [],
			});
		expect(push(["ci/build.yml"])).toMatchObject({
			action: "deny",
			reason: "a CI configuration change from a subagent is refused",
		});
		// The control: a path outside it goes on to the judge.
		expect(push(["src/a.ts"])).toMatchObject({ action: "judge" });
	});

	it("closes the child, before any sandbox, when the root holds no project policy", conformance, async () => {
		const root = new MemoryRootTree();
		root.projectPolicy = null;
		const { h, requests } = await start({ child: { treeClient: root } });
		expect(h.runtime.state()).toEqual({
			status: "closed",
			reason:
				"the root's project policy could not be applied to this subagent: the root's project policy is missing or malformed",
		});
		expect(requests).toEqual([]);
	});

	it("closes the child when the root's project policy cannot be read", async () => {
		const root = new MemoryRootTree();
		const get = root.get.bind(root);
		root.get = async (key) => {
			if (key === "projectPolicy") throw new Error("tree: no answer");
			return get(key);
		};
		const { h, requests } = await start({ child: { treeClient: root } });
		expect(h.runtime.state()).toMatchObject({
			status: "closed",
			reason: expect.stringMatching(
				/^the root's project policy could not be applied to this subagent: tree: no answer/,
			),
		});
		expect(requests).toEqual([]);
	});
});

describe("a child's mode", () => {
	it("starts in the stricter of the root's mode and the policy default", conformance, async () => {
		const root = new MemoryRootTree();
		root.setMode("strict");
		const { h } = await start({ child: { treeClient: root } });
		expect(h.runtime.mode()).toBe("strict");
	});

	it("never takes a looser root mode than the policy default", async () => {
		const root = new MemoryRootTree();
		root.setMode("auto");
		const { h } = await start({ child: { treeClient: root }, homeFiles: policy({ mode: "sandbox-only" }) });
		expect(h.runtime.mode()).toBe("sandbox-only");
	});

	it("rereads the root's mode before each judged action", conformance, async () => {
		const root = new MemoryRootTree();
		const stub = createJudgeStub([]);
		// A readOnly call past its budget: a child refuses a judged tool's call whatever the mode.
		const { h } = await start({
			stub,
			child: { treeClient: root },
			homeFiles: policy({ tools: { deploy: "readOnly", readOnlyBytes: 0 } }),
			responses: [call({ q: "a" }), done()],
		});
		expect(h.runtime.mode()).toBe("auto");
		// The human moved the root to sandbox-only after the child started.
		root.setMode("sandbox-only");
		await h.session.prompt("deploy");
		expect(stub.asked).toEqual([]);
		expect(h.runtime.mode()).toBe("sandbox-only");
		expect(toolResults(h.session)[0]?.text).not.toContain("ran deploy");
	});

	it("refuses every tool call as unavailable when the root's mode cannot be read", conformance, async () => {
		const root = new MemoryRootTree();
		const stub = createJudgeStub([]);
		const { h } = await start({
			stub,
			child: { treeClient: root },
			homeFiles: policy({ tools: { deploy: "judged" } }),
			responses: [call({ q: "a" }), done()],
		});
		root.get = async () => {
			throw new Error("tree: no answer");
		};
		await h.session.prompt("deploy");
		expect(stub.asked).toEqual([]);
		// The mode is not taken as sandbox-only: it stays as last read, and the call is refused as unavailable.
		expect(h.runtime.mode()).toBe("auto");
		expect(toolResults(h.session)[0]?.text).toContain("this subagent's mode is unavailable");
		expect(toolResults(h.session)[0]?.text).not.toContain("ran deploy");
		expect(auditLog(h).some((entry) => entry.kind === "root_mode_unreadable")).toBe(true);
	});

	it("denies even a listed registry's first contact when the root's mode cannot be read", conformance, async () => {
		const root = new MemoryRootTree();
		root.setMode("sandbox-only");
		const { h, requests } = await start({ child: { treeClient: root } });
		const judge = requests[0]?.networkJudge;
		if (!judge) throw new Error("no network judge");
		const firstContact = { kind: "firstContact", host: "registry.npmjs.org", origin: {} } as const;
		// The control: sandbox-only passes a listed registry's first contact.
		expect(await judge(firstContact)).toMatchObject({ decision: "allow", source: "policy" });
		root.get = async () => {
			throw new Error("tree: no answer");
		};
		expect(await judge(firstContact)).toEqual({
			decision: "deny",
			reason:
				"ikeda refused registry.npmjs.org: the root's mode could not be read (tree: no answer), so this subagent's mode is unavailable",
			source: "unavailable",
		});
		expect(h.runtime.mode()).toBe("sandbox-only");
	});

	it(
		"starts no judge call once it closed while a network verdict waited for the root's mode",
		conformance,
		async () => {
			const root = new MemoryRootTree();
			const stub = createJudgeStub([allow("fine")]);
			const { h, requests } = await start({ stub, child: { treeClient: root } });
			const judge = requests[0]?.networkJudge;
			if (!judge) throw new Error("no network judge");
			const contact = (host: string) => ({ kind: "firstContact", host, origin: {} }) as const;
			// The control: an open child in auto mode asks the judge model.
			expect(await judge(contact("one.example.com"))).toMatchObject({ decision: "allow", source: "model" });
			expect(stub.asked).toHaveLength(1);
			let release = () => {};
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			const get = root.get.bind(root);
			root.get = async (key) => {
				if (key === "mode") await held;
				return get(key);
			};
			const verdict = judge(contact("two.example.com"));
			h.runtime.close("the test closed the child");
			release();
			expect(await verdict).toMatchObject({ decision: "deny", source: "unavailable" });
			expect(stub.asked).toHaveLength(1);
		},
	);

	it("denies even a registry GET allowed before once the root's mode cannot be read", conformance, async () => {
		const root = new MemoryRootTree();
		root.setMode("sandbox-only");
		const { h } = await start({ child: { treeClient: root } });
		const session = h.runtime.sandbox();
		if (!session) throw new Error("no sandbox");
		const decider = new NetworkDecider(session.networkPlane());
		const fetchRegistry = () =>
			decider.decide({
				method: "GET",
				url: "https://registry.npmjs.org/left-pad",
				headers: new Headers(),
				body: null,
			});
		// The control: sandbox-only passes a listed registry's first contact and its GET within the budgets.
		expect(await fetchRegistry()).toEqual({ action: "allow" });
		// The first contact is still read from the root's tree service, only the mode is not.
		const get = root.get.bind(root);
		root.get = async (key) => {
			if (key === "mode") throw new Error("tree: no answer");
			return get(key);
		};
		expect(await fetchRegistry()).toEqual({
			action: "deny",
			reason:
				"ikeda refused registry.npmjs.org: the root's mode could not be read (tree: no answer), so this subagent's mode is unavailable",
		});
	});

	it("closes at startup when the root's mode cannot be read", conformance, async () => {
		const root = new MemoryRootTree();
		const get = root.get.bind(root);
		root.get = async (key) => {
			if (key === "mode") throw new Error("tree: no answer");
			return get(key);
		};
		const { h } = await start({ child: { treeClient: root } });
		expect(h.runtime.state()).toEqual({
			status: "closed",
			reason: "the root's mode could not be read (tree: no answer), so this subagent's mode is unavailable",
		});
	});
});

describe("a child's escalation", () => {
	it("ends the child with a report instead of a dialog", conformance, async () => {
		const stub = createJudgeStub([deny("no"), deny("no"), deny("still no")]);
		// readOnly calls past their budget, which a child still has judged.
		const { h } = await start({
			stub,
			child: { treeClient: new MemoryRootTree() },
			homeFiles: policy({ tools: { deploy: "readOnly", readOnlyBytes: 0 } }),
			responses: [call({ q: "a" }), call({ q: "b" }), call({ q: "c" }), call({ q: "d" }), done()],
		});
		await h.session.prompt("deploy");
		expect(stub.asked).toHaveLength(3);
		expect(h.ui.prompts).toEqual([]);
		expect(h.runtime.state()).toEqual({
			status: "closed",
			reason: "subagent escalation: the judge denied several actions in a row, and a subagent stops instead of asking",
		});
		// The close aborts the run: the model gets no request after the third call, and no call ran.
		expect(h.modelCalls()).toBe(3);
		expect(
			toolResults(h.session)
				.map((result) => result.text)
				.join("\n"),
		).not.toContain("ran deploy");
	});
});

describe("a child's canary", () => {
	const DIGEST = "c".repeat(64);

	const rootWithDigest = (digest: string | null) => {
		const root = new MemoryRootTree();
		root.canaryDigest = digest;
		return root;
	};

	it("reuses the root's canary result when its digest matches the one the root's tree holds", conformance, async () => {
		const { h, requests } = await start({
			child: { treeClient: rootWithDigest(DIGEST) },
			canaryDigest: () => DIGEST,
			over: { skipCanary: false, canaryHost: refusingCanaryHost },
		});
		expect(requests.map((request) => request.canaryReused)).toEqual([true]);
		expect(h.runtime.state()).toEqual({ status: "active" });
		const kinds = auditLog(h).map((entry) => entry.kind);
		expect(kinds).toContain("canary_reused");
		expect(auditLog(h).find((entry) => entry.kind === "child_canary")).toMatchObject({ reused: true });
	});

	it("runs the canary when the digests differ", conformance, async () => {
		const { h, requests } = await start({
			child: { treeClient: rootWithDigest(DIGEST) },
			canaryDigest: () => "d".repeat(64),
			over: { skipCanary: false, canaryHost: refusingCanaryHost },
		});
		expect(requests.map((request) => request.canaryReused)).toEqual([false]);
		expect(h.runtime.state()).toMatchObject({ status: "closed", reason: expect.stringMatching(/the canary ran/) });
	});

	it("ignores a canary digest in its environment, which whoever started it chose", conformance, async () => {
		const { h, requests } = await start({
			child: { treeClient: rootWithDigest(null), env: { IKEDA_CANARY_DIGEST: DIGEST } },
			canaryDigest: () => DIGEST,
			over: { skipCanary: false, canaryHost: refusingCanaryHost },
		});
		expect(requests.map((request) => request.canaryReused)).toEqual([false]);
		expect(h.runtime.state()).toMatchObject({ status: "closed", reason: expect.stringMatching(/the canary ran/) });
		expect(h.deps.env.IKEDA_CANARY_DIGEST).toBeUndefined();
	});

	it("runs the canary when the root's tree holds a digest that is not one", async () => {
		const { requests } = await start({
			child: { treeClient: rootWithDigest("not-a-digest") },
			canaryDigest: () => DIGEST,
			over: { skipCanary: false, canaryHost: refusingCanaryHost },
		});
		expect(requests.map((request) => request.canaryReused)).toEqual([false]);
	});

	it("records its digest in a root's tree service for its children, once its canary passed", conformance, async () => {
		const { h } = await start({ canaryDigest: () => DIGEST });
		const tree = h.runtime.sandbox()?.tree;
		if (!tree) throw new Error("no tree");
		const token = tree.issue("child-1");
		tree.attach(token, process.pid);
		const ask = (key: string) => tree.answer(JSON.stringify({ id: 1, token, pid: process.pid, method: "get", key }));
		expect(ask("canaryDigest")).toEqual({ id: 1, ok: true, result: DIGEST });
		expect(ask("projectPolicy")).toMatchObject({ ok: true, result: { projectRoot: h.runtime.deps.cwd } });
	});

	it("never reuses a canary in a root", conformance, async () => {
		const { requests } = await start({
			canaryDigest: () => DIGEST,
			over: { skipCanary: false, canaryHost: refusingCanaryHost },
		});
		expect(requests.map((request) => request.canaryReused)).toEqual([false]);
	});
});

// The session-tree service's rules (docs/plan.md P2c `state/tree.ts`) without a socket: the one-way state changes, the
// token and pid checks on every request, and the session record it persists to and loads from. From P4: the root's
// mode, typed text, and verified `ask_user_question` answers, which only the root changes and children only read.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	addKey,
	chargeKeys,
	cutToJsonBytes,
	emptyTreeState,
	JUDGE_DENIALS,
	JUDGE_DENIALS_ACKNOWLEDGED,
	MAX_ADD,
	MAX_ANSWER_ID_BYTES,
	MAX_AUTHORITY_BYTES,
	MAX_AUTHORITY_ENTRIES,
	MAX_AUTHORITY_ENTRY_BYTES,
	MAX_CHARGES,
	MAX_RESPONSE_BYTES,
	parseRootCanaryDigest,
	parseRootProjectPolicy,
	ROOT_HELLO,
	readKey,
	sessionRecordPath,
	setKey,
	type TreeFs,
	TreeService,
	treeSocketPath,
} from "../../src/state/tree.ts";

const conformance = { tags: ["conformance"] };

function memoryFs(): TreeFs & { files: Map<string, { text: string; mode: number }> } {
	const files = new Map<string, { text: string; mode: number }>();
	return {
		files,
		read: (path) => files.get(path)?.text,
		mkdir: () => undefined,
		writeAtomic: (path, text, mode) => files.set(path, { text, mode }),
		removeSocket: () => undefined,
		privateDir: () => undefined,
	};
}

const service = (fs: TreeFs, alive: (pid: number) => boolean = () => true) =>
	new TreeService({ stateDir: "/state", socketParent: "/pitmp", sessionId: "s1", fs, alive, platform: "linux" });

const ask = (tree: TreeService, request: Record<string, unknown>) => tree.answer(JSON.stringify({ id: 1, ...request }));

describe("tree state", () => {
	it("counts only upward, by positive integers", () => {
		const state = emptyTreeState();
		expect(addKey(state, "budgets.sessionBytes", 100)).toBe(100);
		expect(addKey(state, "budgets.sessionBytes", 50)).toBe(150);
		expect(addKey(state, "reverts", 1)).toBe(1);
		expect(addKey(state, "escalations.judge", 2)).toBe(2);
		for (const amount of [0, -5, 1.5, "3", 2 ** 33]) expect(() => addKey(state, "reverts", amount)).toThrow(/positive/);
		expect(() => addKey(state, "privateData", 1)).toThrow(/not a counter/);
		expect(readKey(state, "budgets.sessionBytes")).toBe(150);
		expect(readKey(state, "budgets.other")).toBe(0);
	});

	it("refuses an add past the largest safe integer and leaves the counter as it was", () => {
		const state = emptyTreeState();
		state.reverts = Number.MAX_SAFE_INTEGER - 1;
		state.budgets.sessionBytes = Number.MAX_SAFE_INTEGER;
		expect(addKey(state, "reverts", 1)).toBe(Number.MAX_SAFE_INTEGER);
		expect(() => addKey(state, "reverts", 1)).toThrow(/counter overflow/);
		expect(() => addKey(state, "budgets.sessionBytes", 1)).toThrow(/counter overflow/);
		expect(() => addKey(state, "escalations.judge", 1)).not.toThrow();
		state.escalations.judge = Number.MAX_SAFE_INTEGER;
		expect(() => addKey(state, "escalations.judge", MAX_ADD)).toThrow(/counter overflow/);
		expect(state.reverts).toBe(Number.MAX_SAFE_INTEGER);
		expect(state.budgets.sessionBytes).toBe(Number.MAX_SAFE_INTEGER);
		expect(state.escalations.judge).toBe(Number.MAX_SAFE_INTEGER);
	});

	it("records a first contact once and turns private-data state only on", () => {
		const state = emptyTreeState();
		setKey(state, "firstContact.example.com", "allowed");
		setKey(state, "firstContact.example.com", "allowed");
		expect(() => setKey(state, "firstContact.example.com", "denied")).toThrow(/already allowed/);
		expect(readKey(state, "firstContact.example.com")).toBe("allowed");
		expect(readKey(state, "firstContact.other.com")).toBeNull();
		setKey(state, "privateData", true);
		expect(() => setKey(state, "privateData", false)).toThrow(/only turns on/);
		expect(readKey(state, "privateData")).toBe(true);
		expect(() => setKey(state, "reverts", 0)).toThrow(/cannot be set/);
	});

	it("refuses keys outside the schema and prototype names", () => {
		const state = emptyTreeState();
		for (const key of ["bogus", "budgets.", "budgets.__proto__", "budgets._x", "budgets.a b", "firstContact."])
			expect(() => readKey(state, key), key).toThrow();
		expect(readKey(state, "budgets.constructor")).toBe(0);
		expect(addKey(state, "budgets.constructor", 1)).toBe(1);
		expect(Object.getPrototypeOf(state.budgets)).toBe(Object.prototype);
	});

	it("names a tool budget with an underscore after its first character", () => {
		const state = emptyTreeState();
		expect(addKey(state, "budgets.tool:web_search", 12)).toBe(12);
		expect(readKey(state, "budgets.tool:web_search")).toBe(12);
	});
});

describe("chargeIfWithin", () => {
	it("charges every counter together only when each stays within its limit", conformance, () => {
		const state = emptyTreeState();
		const charges = [
			{ key: "budgets.netHost:example.com", amount: 100, limit: 150 },
			{ key: "budgets.netSession", amount: 100, limit: 1000 },
		];
		expect(chargeKeys(state, charges)).toEqual([]);
		expect(state.budgets).toEqual({ "netHost:example.com": 100, netSession: 100 });
		expect(chargeKeys(state, charges)).toEqual(["budgets.netHost:example.com"]);
		expect(state.budgets).toEqual({ "netHost:example.com": 100, netSession: 100 });
		expect(chargeKeys(state, [{ key: "budgets.netSession", amount: 0, limit: 100 }])).toEqual([]);
		expect(chargeKeys(state, [{ key: "budgets.netSession", amount: 0, limit: 99 }])).toEqual(["budgets.netSession"]);
		expect(state.budgets.netSession).toBe(100);
	});

	it("refuses a malformed list, a key named twice, a non-counter, and an overflow, changing nothing", () => {
		const state = emptyTreeState();
		state.budgets.big = Number.MAX_SAFE_INTEGER;
		const ok = { key: "budgets.a", amount: 1, limit: 10 };
		for (const charges of [
			[],
			[{ key: "budgets.a", amount: -1, limit: 10 }],
			[{ key: "budgets.a", amount: 1 }],
			new Array(MAX_CHARGES + 1).fill(ok),
			"budgets.a",
		])
			expect(() => chargeKeys(state, charges)).toThrow(/list of charges/);
		expect(() => chargeKeys(state, [ok, ok])).toThrow(/charged twice/);
		expect(() => chargeKeys(state, [{ key: "privateData", amount: 1, limit: 10 }])).toThrow(/not a counter/);
		expect(() => chargeKeys(state, [ok, { key: "budgets.big", amount: 1, limit: Number.MAX_SAFE_INTEGER }])).toThrow(
			/overflow/,
		);
		expect(state.budgets).toEqual({ big: Number.MAX_SAFE_INTEGER });
	});

	it("is served to a child over a request, persisted, and refused for root-only counters", conformance, () => {
		const fs = memoryFs();
		const tree = service(fs);
		const token = tree.issue("child-a");
		tree.attach(token, 77);
		const value = [{ key: "budgets.netSession", amount: 40, limit: 50 }];
		expect(ask(tree, { token, pid: 77, method: "chargeIfWithin", value })).toEqual({ id: 1, ok: true, result: [] });
		expect(ask(tree, { token, pid: 77, method: "chargeIfWithin", value })).toEqual({
			id: 1,
			ok: true,
			result: ["budgets.netSession"],
		});
		expect(tree.snapshot().budgets.netSession).toBe(40);
		expect(fs.files.get(sessionRecordPath("/state", "s1"))?.text).toContain('"netSession": 40');
		expect(
			ask(tree, {
				token,
				pid: 77,
				method: "chargeIfWithin",
				value: [{ key: JUDGE_DENIALS_ACKNOWLEDGED, amount: 1, limit: 5 }],
			}),
		).toMatchObject({ ok: false, error: `${JUDGE_DENIALS_ACKNOWLEDGED} is changed by the root only` });
		expect(ask(tree, { token, pid: 77, method: "chargeIfWithin", value: "x" })).toMatchObject({
			ok: false,
			error: "chargeIfWithin needs a list of charges",
		});
	});
});

describe("the root's authority in the tree", () => {
	const answer = (id: string) => ({ toolCallId: id, question: `{"q":"${id}"}`, answer: `{"a":"${id}"}` });

	it("holds the mode, typed text, and answers, read by key", conformance, () => {
		const state = emptyTreeState("strict");
		expect(readKey(state, "mode")).toBe("strict");
		expect(readKey(state, "typedText")).toEqual([]);
		expect(readKey(state, "askUserAnswers")).toEqual([]);
		expect(emptyTreeState().mode).toBe("auto");
	});

	it("is changed by the root only, through its own methods, and persisted", conformance, () => {
		const fs = memoryFs();
		const tree = service(fs);
		tree.setMode("sandbox-only");
		tree.recordTyped("run the tests");
		tree.recordTyped("[pasted block omitted] fix this");
		tree.recordAskUserAnswers([answer("q1")]);
		tree.recordAskUserAnswers([answer("q1"), answer("q2")]);
		expect(() => tree.setMode("off" as never)).toThrow(/not a mode/);
		const second = service(fs);
		second.load();
		expect(second.snapshot()).toMatchObject({
			mode: "sandbox-only",
			typedText: ["run the tests", "[pasted block omitted] fix this"],
			askUserAnswers: [answer("q1"), answer("q2")],
		});
	});

	it("is read by a child and never changed by one", conformance, () => {
		const tree = service(memoryFs());
		tree.recordTyped("typed by the human");
		tree.setMode("strict");
		const token = tree.issue("child-a");
		tree.attach(token, 77);
		expect(ask(tree, { token, pid: 77, method: "get", key: "typedText" })).toMatchObject({
			ok: true,
			result: ["typed by the human"],
		});
		expect(ask(tree, { token, pid: 77, method: "get", key: "mode" })).toMatchObject({ ok: true, result: "strict" });
		for (const [method, key, value] of [
			["set", "mode", "auto"],
			["set", "typedText", ["planted"]],
			["set", "askUserAnswers", [answer("x")]],
			["add", "typedText", 1],
			["add", "mode", 1],
		] as const)
			expect(ask(tree, { token, pid: 77, method, key, value }), `${method} ${key}`).toMatchObject({ ok: false });
		expect(tree.snapshot()).toMatchObject({ mode: "strict", typedText: ["typed by the human"], askUserAnswers: [] });
	});

	it(
		"moves the acknowledged judge-denial watermark through the root's own method only, never a child's",
		conformance,
		() => {
			const tree = service(memoryFs());
			tree.add(JUDGE_DENIALS, 5);
			const token = tree.issue("child-a");
			tree.attach(token, 77);
			for (const [method, value] of [
				["add", 1],
				["add", 5],
				["set", 5],
			] as const)
				expect(
					ask(tree, { token, pid: 77, method, key: JUDGE_DENIALS_ACKNOWLEDGED, value }),
					`${method} ${value}`,
				).toMatchObject({ ok: false, error: `${JUDGE_DENIALS_ACKNOWLEDGED} is changed by the root only` });
			expect(() => tree.add(JUDGE_DENIALS_ACKNOWLEDGED, 1)).toThrow(/root only/);
			expect(tree.snapshot().escalations).toEqual({ judgeDenials: 5 });
			// A child still counts its own denials and reads the watermark.
			expect(ask(tree, { token, pid: 77, method: "add", key: JUDGE_DENIALS, value: 1 })).toMatchObject({
				ok: true,
				result: 6,
			});
			tree.acknowledgeJudgeDenials();
			expect(ask(tree, { token, pid: 77, method: "get", key: JUDGE_DENIALS_ACKNOWLEDGED })).toMatchObject({
				ok: true,
				result: 6,
			});
			expect(tree.snapshot().escalations).toEqual({ judgeDenials: 6, judgeDenialsAcknowledged: 6 });
		},
	);

	it("cuts each entry to its bound in JSON bytes, escapes included, and says how much was left out", () => {
		const json = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
		expect(cutToJsonBytes("short", 100)).toBe("short");
		for (const text of ["a".repeat(20_000), "\u0001".repeat(20_000), "é".repeat(20_000), "\n".repeat(20_000)]) {
			const cut = cutToJsonBytes(text, MAX_AUTHORITY_ENTRY_BYTES);
			expect(json(cut)).toBeLessThanOrEqual(MAX_AUTHORITY_ENTRY_BYTES);
			expect(cut).toMatch(/\[truncated: \d+ bytes omitted\]$/);
		}
		const tree = service(memoryFs());
		tree.recordTyped("\u0001".repeat(20_000));
		tree.recordAskUserAnswers([{ toolCallId: "i".repeat(1000), question: "q".repeat(9000), answer: "a".repeat(9000) }]);
		const [typed] = tree.snapshot().typedText;
		const [answer] = tree.snapshot().askUserAnswers;
		expect(json(typed)).toBeLessThanOrEqual(MAX_AUTHORITY_ENTRY_BYTES);
		expect(json(answer?.toolCallId)).toBeLessThanOrEqual(MAX_ANSWER_ID_BYTES);
		expect(json(answer?.question)).toBeLessThanOrEqual(MAX_AUTHORITY_ENTRY_BYTES / 2);
		expect(json(answer?.answer)).toBeLessThanOrEqual(MAX_AUTHORITY_ENTRY_BYTES / 2);
	});

	it("keeps the newest entries within the count and byte bounds, so a child's get always fits", conformance, () => {
		const tree = service(memoryFs());
		for (let i = 0; i < MAX_AUTHORITY_ENTRIES + 10; i++) tree.recordTyped(`message ${i}`);
		expect(tree.snapshot().typedText).toHaveLength(MAX_AUTHORITY_ENTRIES);
		expect(tree.snapshot().typedText.at(0)).toBe("message 10");
		for (let i = 0; i < 30; i++) tree.recordTyped(`big ${i} ${"x".repeat(7000)}`);
		for (let i = 0; i < 30; i++)
			tree.recordAskUserAnswers([{ toolCallId: `c${i}`, question: "q".repeat(3000), answer: "a".repeat(3000) }]);
		const { typedText, askUserAnswers } = tree.snapshot();
		expect(Buffer.byteLength(JSON.stringify(typedText))).toBeLessThanOrEqual(MAX_AUTHORITY_BYTES);
		expect(Buffer.byteLength(JSON.stringify(askUserAnswers))).toBeLessThanOrEqual(MAX_AUTHORITY_BYTES);
		expect(typedText.at(-1)?.startsWith("big 29 ")).toBe(true);
		expect(askUserAnswers.at(-1)?.toolCallId).toBe("c29");
		const token = tree.issue("child-a");
		tree.attach(token, 77);
		for (const key of ["typedText", "askUserAnswers"]) {
			const response = ask(tree, { token, pid: 77, method: "get", key });
			expect(response).toMatchObject({ ok: true });
			expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
		}
		// A trimmed answer is not taken again by its call id, and a known one is not doubled.
		tree.recordAskUserAnswers([{ toolCallId: "c29", question: "q", answer: "again" }]);
		expect(tree.snapshot().askUserAnswers.filter((entry) => entry.toolCallId === "c29")).toHaveLength(1);
	});

	it("leaves the state as it was when the record cannot be written", () => {
		const fs = memoryFs();
		const tree = service(fs);
		tree.recordTyped("first");
		fs.writeAtomic = () => {
			throw new Error("disk full");
		};
		expect(() => tree.recordTyped("second")).toThrow("disk full");
		expect(() => tree.setMode("strict")).toThrow("disk full");
		expect(() => tree.recordAskUserAnswers([answer("q")])).toThrow("disk full");
		expect(tree.snapshot()).toMatchObject({ mode: "auto", typedText: ["first"], askUserAnswers: [] });
	});
});

describe("tree requests", () => {
	it("are served for a token attached to the caller's pid", () => {
		const tree = service(memoryFs());
		const token = tree.issue("child-a");
		tree.attach(token, 4242);
		expect(ask(tree, { token, pid: 4242, method: "hello" })).toEqual({
			id: 1,
			ok: true,
			result: { role: "ikeda-root", version: 1 },
		});
		expect(ROOT_HELLO).toEqual({ role: "ikeda-root", version: 1 });
		expect(ask(tree, { token, pid: 4242, method: "add", key: "budgets.hostBytes", value: 10 })).toMatchObject({
			ok: true,
			result: 10,
		});
		expect(tree.snapshot().budgets.hostBytes).toBe(10);
	});

	it(
		"read the root's canary digest and project policy, which only the root sets and nothing persists",
		conformance,
		() => {
			const fs = memoryFs();
			const tree = service(fs);
			const token = tree.issue("child-a");
			tree.attach(token, 4242);
			const get = (key: string) => ask(tree, { token, pid: 4242, method: "get", key });
			expect(get("canaryDigest")).toEqual({ id: 1, ok: true, result: null });
			expect(get("projectPolicy")).toEqual({ id: 1, ok: true, result: null });
			const project = { denyRead: ["secrets"], denyWrite: [], ci: { paths: [".github"] }, allowWrite: { remove: [] } };
			tree.setCanaryDigest("a".repeat(64));
			tree.setProjectPolicy({ projectRoot: "/w/repo", project });
			expect(get("canaryDigest")).toEqual({ id: 1, ok: true, result: "a".repeat(64) });
			expect(get("projectPolicy")).toEqual({ id: 1, ok: true, result: { projectRoot: "/w/repo", project } });
			for (const key of ["canaryDigest", "projectPolicy"]) {
				expect(ask(tree, { token, pid: 4242, method: "set", key, value: null })).toMatchObject({
					ok: false,
					error: `${key} is changed by the root only`,
				});
				expect(ask(tree, { token, pid: 4242, method: "add", key, value: 1 })).toMatchObject({ ok: false });
			}
			expect(() => tree.setCanaryDigest("xyz")).toThrow(/sha256/);
			expect(() => tree.setProjectPolicy({ projectRoot: "relative", project })).toThrow(/malformed/);
			expect([...fs.files.values()].map((file) => file.text).join("")).not.toContain("a".repeat(64));
			expect([...fs.files.values()].map((file) => file.text).join("")).not.toContain("/w/repo");
		},
	);

	it("parse a root's project policy and canary digest strictly on the child's side", conformance, () => {
		const project = { denyRead: [], denyWrite: [], ci: { paths: [] }, allowWrite: { remove: [] } };
		expect(parseRootProjectPolicy({ projectRoot: "/r", project })).toEqual({ projectRoot: "/r", project });
		for (const bad of [null, {}, { projectRoot: "/r" }, { projectRoot: "/r", project: { ...project, mode: "auto" } }])
			expect(() => parseRootProjectPolicy(bad)).toThrow(/missing or malformed/);
		expect(parseRootCanaryDigest(null)).toBeUndefined();
		expect(parseRootCanaryDigest("b".repeat(64))).toBe("b".repeat(64));
		for (const bad of ["B".repeat(64), "b", 1, undefined]) expect(() => parseRootCanaryDigest(bad)).toThrow(/sha256/);
	});

	it("are refused for a token from another process", conformance, () => {
		const tree = service(memoryFs());
		const token = tree.issue("child-a");
		tree.attach(token, 4242);
		expect(ask(tree, { token, pid: 4243, method: "get", key: "reverts" })).toEqual({
			id: 1,
			ok: false,
			error: "the token belongs to another process",
		});
	});

	it("are refused for an unknown token, one not yet attached, and a gone process", conformance, () => {
		let alive = true;
		const tree = service(memoryFs(), () => alive);
		expect(ask(tree, { token: "nope", pid: 1, method: "hello" })).toMatchObject({ error: "unknown token" });
		const token = tree.issue("child-a");
		expect(ask(tree, { token, pid: 4242, method: "hello" })).toMatchObject({
			error: expect.stringMatching(/not attached/),
		});
		tree.attach(token, 4242);
		alive = false;
		expect(ask(tree, { token, pid: 4242, method: "hello" })).toMatchObject({ error: "the token's process is gone" });
	});

	it("are refused when malformed, and a token attaches to one process only", () => {
		const tree = service(memoryFs());
		expect(tree.answer("not json")).toMatchObject({ ok: false, error: "not json" });
		expect(ask(tree, { token: "x", method: "hello" })).toMatchObject({ ok: false, error: "malformed request" });
		const token = tree.issue("child-a");
		tree.attach(token, 10);
		expect(() => tree.attach(token, 11)).toThrow(/another process/);
		expect(() => tree.attach("never-issued", 10)).toThrow(/never issued/);
		tree.revoke("child-a");
		expect(ask(tree, { token, pid: 10, method: "hello" })).toMatchObject({ error: "unknown token" });
	});

	it("are reported, refusals with their reason", () => {
		const entries: unknown[] = [];
		const tree = new TreeService({
			stateDir: "/state",
			socketParent: "/pitmp",
			sessionId: "s1",
			fs: memoryFs(),
			alive: () => true,
			platform: "linux",
			onRequest: (entry) => entries.push(entry),
		});
		const token = tree.issue("child-a");
		tree.attach(token, 7);
		ask(tree, { token, pid: 7, method: "get", key: "reverts" });
		ask(tree, { token, pid: 8, method: "get", key: "reverts" });
		expect(entries).toEqual([
			{ child: "child-a", method: "get", key: "reverts" },
			{ child: "child-a", method: "get", key: "reverts", refused: "the token belongs to another process" },
		]);
	});
});

describe("the session record", () => {
	it("holds the state and token hashes, never a token, mode 0600", () => {
		const fs = memoryFs();
		const tree = service(fs);
		const token = tree.issue("child-a");
		tree.attach(token, 5);
		tree.add("reverts", 2);
		const record = fs.files.get(sessionRecordPath("/state", "s1"));
		expect(record?.mode).toBe(0o600);
		expect(record?.text).not.toContain(token);
		expect(JSON.parse(record?.text ?? "{}")).toMatchObject({ version: 1, tree: { reverts: 2 } });
	});

	it("is loaded by a restarted service, tokens included", conformance, () => {
		const fs = memoryFs();
		const first = service(fs);
		const token = first.issue("child-a");
		first.attach(token, 5);
		first.add("budgets.sessionBytes", 300);
		first.set("privateData", true);
		const second = service(fs);
		second.load();
		expect(second.snapshot()).toMatchObject({ budgets: { sessionBytes: 300 }, privateData: true });
		expect(ask(second, { token, pid: 5, method: "get", key: "budgets.sessionBytes" })).toMatchObject({ result: 300 });
	});

	it("is written before a change takes effect, so a failed write changes nothing", conformance, () => {
		const fs = memoryFs();
		const write = fs.writeAtomic;
		let failing = false;
		fs.writeAtomic = (path, text, mode) => {
			if (failing) throw new Error("disk full");
			write(path, text, mode);
		};
		const tree = service(fs);
		const token = tree.issue("child-a");
		tree.attach(token, 5);
		const unattached = tree.issue("child-c");
		tree.add("budgets.sessionBytes", 10);
		tree.set("firstContact.example.com", "allowed");
		const before = tree.snapshot();
		const recordBefore = fs.files.get(sessionRecordPath("/state", "s1"))?.text;
		failing = true;
		expect(() => tree.add("budgets.sessionBytes", 5)).toThrow("disk full");
		expect(() => tree.add("reverts", 1)).toThrow("disk full");
		expect(() => tree.add("escalations.judge", 1)).toThrow("disk full");
		expect(() => tree.set("privateData", true)).toThrow("disk full");
		expect(() => tree.set("firstContact.other.example", "denied")).toThrow("disk full");
		expect(ask(tree, { token, pid: 5, method: "add", key: "reverts", value: 1 })).toMatchObject({
			ok: false,
			error: "disk full",
		});
		expect(tree.snapshot()).toEqual(before);
		expect(fs.files.get(sessionRecordPath("/state", "s1"))?.text).toBe(recordBefore);
		// Tokens too: one issued, attached, or revoked in a failed write is as it was.
		expect(() => tree.issue("child-b")).toThrow("disk full");
		expect(() => tree.revoke("child-a")).toThrow("disk full");
		expect(() => tree.attach(unattached, 9)).toThrow("disk full");
		expect(ask(tree, { token, pid: 5, method: "get", key: "budgets.sessionBytes" })).toMatchObject({ result: 10 });
		expect(ask(tree, { token: unattached, pid: 9, method: "hello" })).toMatchObject({
			error: expect.stringMatching(/not attached/),
		});
	});

	it("stops the start when it does not parse or match its schema, and is left as it is", () => {
		const fs = memoryFs();
		fs.files.set(sessionRecordPath("/state", "s1"), { text: "{", mode: 0o600 });
		expect(() => service(fs).load()).toThrow(/not JSON/);
		fs.files.set(sessionRecordPath("/state", "s1"), { text: '{"version":2}', mode: 0o600 });
		expect(() => service(fs).load()).toThrow(/schema/);
		expect(fs.files.get(sessionRecordPath("/state", "s1"))?.text).toBe('{"version":2}');
	});

	it("loads a version 1 record from before P4, with no typed text, no answers, and no mode", conformance, () => {
		const fs = memoryFs();
		const text = readFileSync(new URL("../fixtures/tree/session-v1-pre-p4.json", import.meta.url), "utf8");
		fs.files.set(sessionRecordPath("/state", "s1"), { text, mode: 0o600 });
		const tree = service(fs);
		tree.load();
		const state = tree.snapshot();
		expect(state).toEqual({
			budgets: { sessionBytes: 1200 },
			firstContact: { "example.com": "allowed" },
			privateData: true,
			reverts: 2,
			escalations: { judgeDenials: 4 },
			typedText: [],
			askUserAnswers: [],
		});
		expect(readKey(state, "mode")).toBeNull();
		// The root sets the mode at startup, and the record is written in the current shape.
		tree.setMode("strict");
		const again = service(fs);
		again.load();
		expect(again.snapshot()).toMatchObject({ mode: "strict", typedText: [], askUserAnswers: [], reverts: 2 });
		expect(JSON.parse(fs.files.get(sessionRecordPath("/state", "s1"))?.text ?? "{}").tokens).toHaveLength(1);
	});

	it("refuses a socket path over the platform's limit", async () => {
		const tree = new TreeService({
			stateDir: "/state",
			socketParent: `/${"x".repeat(100)}`,
			sessionId: "s1",
			fs: memoryFs(),
			alive: () => true,
			platform: "linux",
		});
		await expect(tree.start()).rejects.toThrow(/longer than 107 bytes/);
		expect(treeSocketPath("/pitmp", "s1")).toBe("/pitmp/ikeda-tree-s1/tree.sock");
	});
});

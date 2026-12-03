// The session-tree service's rules (docs/plan.md P2c `state/tree.ts`) without a socket: the one-way state changes, the
// token and pid checks on every request, and the session record it persists to and loads from.
import { describe, expect, it } from "vitest";
import {
	addKey,
	emptyTreeState,
	MAX_ADD,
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
		for (const key of ["mode", "budgets.", "budgets.__proto__", "budgets.a b", "firstContact."])
			expect(() => readKey(state, key), key).toThrow();
		expect(readKey(state, "budgets.constructor")).toBe(0);
		expect(addKey(state, "budgets.constructor", 1)).toBe(1);
		expect(Object.getPrototypeOf(state.budgets)).toBe(Object.prototype);
	});
});

describe("tree requests", () => {
	it("are served for a token attached to the caller's pid", () => {
		const tree = service(memoryFs());
		const token = tree.issue("child-a");
		tree.attach(token, 4242);
		expect(ask(tree, { token, pid: 4242, method: "hello" })).toEqual({ id: 1, ok: true, result: { child: "child-a" } });
		expect(ask(tree, { token, pid: 4242, method: "add", key: "budgets.hostBytes", value: 10 })).toMatchObject({
			ok: true,
			result: 10,
		});
		expect(tree.snapshot().budgets.hostBytes).toBe(10);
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

// The judge's cache (docs/plan.md P4 `judge/cache.ts`): allows, path grants, and model denies keyed by the injected hash
// of the action (or path) and the stable facts, an off-machine write's allow never kept, an unavailable deny never
// kept, all of it dropped on a new user message, and an action that is not bounded plain JSON refused.
import { describe, expect, it } from "vitest";
import { canonicalJson, JudgeCache } from "../../src/judge/cache.ts";
import { type JudgeFacts, MAX_UNTRUSTED_BYTES, UntrustedJsonError } from "../../src/judge/prompt.ts";

const sparse: number[] = [1];
sparse[2] = 3;

const local: JudgeFacts = { targetVisibility: "none", treeReadPrivate: false, offMachineWrite: false };
const offMachine: JudgeFacts = { targetVisibility: "public", treeReadPrivate: false, offMachineWrite: true };
const allow = { source: "model", verdict: { decision: "allow", reason: "typed" } } as const;
const deny = { source: "model", verdict: { decision: "deny", reason: "no", policy: "secrets" } } as const;

function cache() {
	const hashed: string[] = [];
	const store = new JudgeCache((text) => {
		hashed.push(text);
		return `h:${text}`;
	});
	return { store, hashed };
}

describe("canonicalJson", () => {
	it("sorts keys at every level", () => {
		expect(canonicalJson({ b: 1, a: { d: [2, { f: 1, e: 0 }], c: null } })).toBe(
			'{"a":{"c":null,"d":[2,{"e":0,"f":1}]},"b":1}',
		);
	});

	it("keeps an own __proto__ key", () => {
		expect(canonicalJson(JSON.parse('{"__proto__":{"x":1}}'))).toBe('{"__proto__":{"x":1}}');
		expect(canonicalJson(JSON.parse('{"__proto__":{"x":1}}'))).not.toBe(canonicalJson({}));
	});

	it.each<[string, unknown]>([
		["undefined", undefined],
		["an undefined field", { a: undefined }],
		["NaN", Number.NaN],
		["Infinity", Number.POSITIVE_INFINITY],
		["negative infinity", [Number.NEGATIVE_INFINITY]],
		["a function", { f: () => 1 }],
		["a symbol", [Symbol("s")]],
		["a symbol key", { [Symbol("s")]: 1 }],
		["a bigint", 1n],
		["an array hole", sparse],
		["a Date", new Date(0)],
		["an array with a property that is not an index", Object.assign([1], { extra: undefined })],
		["an array with a hidden property", Object.defineProperty([1], "hidden", { value: 2, enumerable: false })],
	])("refuses %s rather than collapsing it", (_name, value) => {
		expect(() => canonicalJson(value)).toThrow(TypeError);
	});
});

describe("JudgeCache", () => {
	it("keys actions through the injected hash, whatever the key order", () => {
		const { store, hashed } = cache();
		store.remember({ tool: "bash", command: "make" }, local, allow);
		expect(store.lookup({ command: "make", tool: "bash" }, local)).toEqual({ decision: "allow", reason: "typed" });
		expect(hashed.every((text) => text.startsWith('{"action":'))).toBe(true);
	});

	it("misses for another action or other facts", () => {
		const { store } = cache();
		store.remember({ tool: "bash", command: "make" }, local, allow);
		expect(store.lookup({ tool: "bash", command: "make test" }, local)).toBeUndefined();
		expect(store.lookup({ tool: "bash", command: "make" }, { ...local, treeReadPrivate: true })).toBeUndefined();
	});

	it("never keeps an off-machine write's allow", () => {
		const { store } = cache();
		store.remember({ tool: "bash", command: "git push" }, offMachine, allow);
		expect(store.lookup({ tool: "bash", command: "git push" }, offMachine)).toBeUndefined();
		expect(store.size.allows).toBe(0);
	});

	it("keeps a model deny, for off-machine writes too, and a deny wins over an allow", () => {
		const { store } = cache();
		store.remember({ tool: "bash", command: "git push" }, offMachine, deny);
		expect(store.lookup({ tool: "bash", command: "git push" }, offMachine)).toEqual(deny.verdict);
		store.remember({ tool: "bash", command: "make" }, local, allow);
		store.remember({ tool: "bash", command: "make" }, local, deny);
		store.remember({ tool: "bash", command: "make" }, local, allow);
		expect(store.lookup({ tool: "bash", command: "make" }, local)).toEqual(deny.verdict);
	});

	it("never keeps an unavailable deny", () => {
		const { store } = cache();
		store.remember({ tool: "bash", command: "make" }, local, { source: "unavailable", reason: "timeout" });
		expect(store.lookup({ tool: "bash", command: "make" }, local)).toBeUndefined();
		expect(store.size).toEqual({ allows: 0, denies: 0, paths: 0 });
	});

	it("returns copies, so a caller cannot change what is cached", () => {
		const { store } = cache();
		store.remember({ tool: "bash" }, local, allow);
		const first = store.lookup({ tool: "bash" }, local);
		if (first) first.decision = "deny";
		expect(store.lookup({ tool: "bash" }, local)?.decision).toBe("allow");
	});

	it("grants paths under the same facts, never for off-machine writes or no paths", () => {
		const { store } = cache();
		store.grantPaths(["/w/out", "/w/dist"], local);
		expect(store.pathsGranted(["/w/out"], local)).toBe(true);
		expect(store.pathsGranted(["/w/out", "/w/dist"], local)).toBe(true);
		expect(store.pathsGranted(["/w/out", "/w/other"], local)).toBe(false);
		expect(store.pathsGranted(["/w/out"], { ...local, treeReadPrivate: true })).toBe(false);
		expect(store.pathsGranted([], local)).toBe(false);
		store.grantPaths(["/w/push"], offMachine);
		expect(store.pathsGranted(["/w/push"], offMachine)).toBe(false);
		expect(store.size.paths).toBe(2);
	});

	const cyclic: Record<string, unknown> = { tool: "bash" };
	cyclic.self = cyclic;

	it.each<[string, unknown]>([
		["a cycle", cyclic],
		["more than 256 KiB of JSON", { tool: "bash", command: "x".repeat(MAX_UNTRUSTED_BYTES) }],
		["an array with a property that is not an index", { tool: "bash", paths: Object.assign(["/w"], { extra: 1 }) }],
	])("refuses an action with %s in lookup and remember, hashing nothing", (_name, action) => {
		const { store, hashed } = cache();
		expect(() => store.lookup(action, local)).toThrow(UntrustedJsonError);
		expect(() => store.remember(action, local, allow)).toThrow(UntrustedJsonError);
		expect(hashed).toEqual([]);
		expect(store.size).toEqual({ allows: 0, denies: 0, paths: 0 });
	});

	it("drops allows, path grants, and model denies on a new user message", () => {
		const { store } = cache();
		store.remember({ tool: "a" }, local, allow);
		store.remember({ tool: "b" }, local, deny);
		store.grantPaths(["/w/out"], local);
		store.clearOnUserMessage();
		expect(store.lookup({ tool: "a" }, local)).toBeUndefined();
		expect(store.lookup({ tool: "b" }, local)).toBeUndefined();
		expect(store.pathsGranted(["/w/out"], local)).toBe(false);
		expect(store.size).toEqual({ allows: 0, denies: 0, paths: 0 });
	});
});

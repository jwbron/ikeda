// The judge's cache (docs/plan.md P4 `judge/cache.ts`, design "The judge" caching): action allows and path grants keyed
// by a hash of the action (or path) and the stable facts, and model denies keyed like action allows. A new user message
// drops all three. An off-machine write's allow is never cached and never grants a path, and an unavailable judge's
// deny is never cached, so both are asked again. First-contact state lives in the session-tree service
// (`state/tree.ts`), not here, so it outlives a user message. An action that is not bounded plain JSON (prompt.ts
// `boundUntrustedJson`) is refused.
//
// Pure: the hash is injected (SHA-256 from the caller).
import { boundUntrustedJson, type JudgeFacts, type JudgeVerdict } from "./prompt.ts";

export type JudgeHash = (text: string) => string;

/** What the judge answered: a verdict from the model, or no verdict because the judge was unavailable. */
export type JudgeOutcome = { source: "model"; verdict: JudgeVerdict } | { source: "unavailable"; reason: string };

/**
 * JSON with object keys sorted at every level, so equal values give equal text. Throws a `TypeError` for anything JSON
 * cannot hold (`undefined`, a function, a symbol, a bigint, a non-finite number, an array hole, an array property that
 * is not an index, a symbol key, an object that is not a plain object) rather than dropping it or writing `null`, so two
 * different values never share a key.
 */
export function canonicalJson(value: unknown): string {
	if (value === null) return "null";
	switch (typeof value) {
		case "string":
		case "boolean":
			return JSON.stringify(value);
		case "number":
			if (!Number.isFinite(value)) throw new TypeError(`canonicalJson: ${value} is not JSON`);
			return JSON.stringify(value);
		case "object":
			break;
		default:
			throw new TypeError(`canonicalJson: a ${typeof value} is not JSON`);
	}
	if (Object.getOwnPropertySymbols(value).length > 0) throw new TypeError("canonicalJson: a symbol key is not JSON");
	if (Array.isArray(value)) {
		const items: string[] = [];
		for (let i = 0; i < value.length; i++) {
			if (!Object.hasOwn(value, i)) throw new TypeError("canonicalJson: an array hole is not JSON");
			items.push(canonicalJson(value[i]));
		}
		if (Object.getOwnPropertyNames(value).length !== value.length + 1)
			throw new TypeError("canonicalJson: an array property that is not an index is not JSON");
		return `[${items.join(",")}]`;
	}
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) throw new TypeError("canonicalJson: the object is not plain");
	const fields = Object.entries(value)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([key, field]) => `${JSON.stringify(key)}:${canonicalJson(field)}`);
	return `{${fields.join(",")}}`;
}

const copy = (verdict: JudgeVerdict): JudgeVerdict => ({ ...verdict });

export class JudgeCache {
	readonly #hash: JudgeHash;
	readonly #allows = new Map<string, JudgeVerdict>();
	readonly #denies = new Map<string, JudgeVerdict>();
	readonly #paths = new Set<string>();

	constructor(hash: JudgeHash) {
		this.#hash = hash;
	}

	/** Throws `UntrustedJsonError` when the action is not bounded plain JSON (prompt.ts `boundUntrustedJson`). */
	#actionKey(action: unknown, facts: JudgeFacts): string {
		return this.#hash(canonicalJson({ kind: "action", action: boundUntrustedJson(action), facts }));
	}

	#pathKey(path: string, facts: JudgeFacts): string {
		return this.#hash(canonicalJson({ kind: "path", path, facts }));
	}

	/**
	 * A cached verdict for this action: a model deny first, then an allow, which an off-machine write never gets. Throws
	 * `UntrustedJsonError` when the action is not bounded plain JSON.
	 */
	lookup(action: unknown, facts: JudgeFacts): JudgeVerdict | undefined {
		const key = this.#actionKey(action, facts);
		const deny = this.#denies.get(key);
		if (deny) return copy(deny);
		if (facts.offMachineWrite) return undefined;
		const allow = this.#allows.get(key);
		return allow ? copy(allow) : undefined;
	}

	/**
	 * Records what the judge answered. Unavailable outcomes and off-machine write allows are not kept. Throws
	 * `UntrustedJsonError` when a kept outcome's action is not bounded plain JSON.
	 */
	remember(action: unknown, facts: JudgeFacts, outcome: JudgeOutcome): void {
		if (outcome.source !== "model") return;
		const { verdict } = outcome;
		if (verdict.decision === "allow" && facts.offMachineWrite) return;
		const key = this.#actionKey(action, facts);
		if (verdict.decision === "deny") {
			this.#allows.delete(key);
			this.#denies.set(key, copy(verdict));
		} else if (!this.#denies.has(key)) {
			this.#allows.set(key, copy(verdict));
		}
	}

	/** Grants each canonical path under these facts until the next user message. Off-machine writes grant nothing. */
	grantPaths(paths: readonly string[], facts: JudgeFacts): void {
		if (facts.offMachineWrite) return;
		for (const path of paths) this.#paths.add(this.#pathKey(path, facts));
	}

	/** True when there is at least one path, every one is granted under these facts, and the action is not off-machine. */
	pathsGranted(paths: readonly string[], facts: JudgeFacts): boolean {
		if (facts.offMachineWrite || paths.length === 0) return false;
		return paths.every((path) => this.#paths.has(this.#pathKey(path, facts)));
	}

	/** Drops every action allow, path grant, and model deny, on each new user message. */
	clearOnUserMessage(): void {
		this.#allows.clear();
		this.#denies.clear();
		this.#paths.clear();
	}

	get size(): { allows: number; denies: number; paths: number } {
		return { allows: this.#allows.size, denies: this.#denies.size, paths: this.#paths.size };
	}
}

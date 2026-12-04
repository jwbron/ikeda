// An in-memory tree store (`net/decider.ts` `TreeStore`) over `state/tree.ts`'s own rules and key validator: counters
// only grow, a first contact is recorded once, a key outside the schema throws, and `chargeIfWithin` checks and charges
// in one step. With `yieldReads`, each read waits a tick first, so concurrent callers interleave as they do over the
// tree service's socket.
import type { TreeStore } from "../../src/net/decider.ts";
import type { Mode } from "../../src/state/modes.ts";
import {
	addKey,
	type BudgetCharge,
	chargeKeys,
	emptyTreeState,
	ROOT_HELLO,
	type RootHello,
	type RootProjectPolicy,
	readKey,
	setKey,
	type TreeClient,
	type TreeState,
} from "../../src/state/tree.ts";

export class MemoryTree implements TreeStore {
	readonly state: TreeState = emptyTreeState();
	private readonly yieldReads: boolean;

	constructor(options: { yieldReads?: boolean } = {}) {
		this.yieldReads = options.yieldReads ?? false;
	}

	async get(key: string): Promise<unknown> {
		if (this.yieldReads) await new Promise((resolve) => setTimeout(resolve, 0));
		return readKey(this.state, key);
	}

	async set(key: string, value: unknown): Promise<void> {
		setKey(this.state, key, value);
	}

	async add(key: string, amount: number): Promise<number> {
		return addKey(this.state, key, amount);
	}

	async chargeIfWithin(charges: readonly BudgetCharge[]): Promise<string[]> {
		return chargeKeys(this.state, charges);
	}

	/** A key's value now, without yielding. */
	peek(key: string): unknown {
		return readKey(this.state, key);
	}

	/** Records a value as another process would. */
	record(key: string, value: unknown): void {
		setKey(this.state, key, value);
	}
}

/** A project policy that narrows nothing, as a root without a project policy holds. */
export const EMPTY_ROOT_PROJECT_POLICY: RootProjectPolicy = {
	projectRoot: "/root-project",
	project: { denyRead: [], denyWrite: [], ci: { paths: [] }, allowWrite: { remove: [] } },
};

/**
 * A root's tree service as a child's `TreeClient` sees it, over a `MemoryTree`: `hello` answers `ROOT_HELLO` while `up`
 * is true and fails as an unreachable socket does otherwise, `setMode` stands for the root's `/ikeda mode`, and
 * `projectPolicy` and `canaryDigest` are what the root recorded for its children (`TreeService.setProjectPolicy` and
 * `setCanaryDigest`), read through `get` as the service answers them.
 */
export class MemoryRootTree extends MemoryTree implements TreeClient {
	up = true;
	hellos = 0;
	/** What a hello is refused with while the root is up, as the service refuses a token. */
	refuseHello: string | undefined;
	/** What a hello answers while the root is up: `ROOT_HELLO` unless a test stands in another responder. */
	helloAnswer: unknown = ROOT_HELLO;
	projectPolicy: RootProjectPolicy | null = structuredClone(EMPTY_ROOT_PROJECT_POLICY);
	canaryDigest: string | null = null;

	async hello(): Promise<RootHello> {
		this.hellos++;
		if (!this.up) throw Object.assign(new Error("connect ENOENT tree.sock"), { code: "ENOENT" });
		if (this.refuseHello !== undefined) throw new Error(this.refuseHello);
		return this.helloAnswer as RootHello;
	}

	override async get(key: string): Promise<unknown> {
		if (!this.up) throw Object.assign(new Error("connect ENOENT tree.sock"), { code: "ENOENT" });
		if (key === "projectPolicy") return structuredClone(this.projectPolicy);
		if (key === "canaryDigest") return this.canaryDigest;
		return super.get(key);
	}

	setMode(mode: Mode): void {
		this.state.mode = mode;
	}
}

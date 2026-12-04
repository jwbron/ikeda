// An in-memory tree store (`net/decider.ts` `TreeStore`) over `state/tree.ts`'s own rules and key validator: counters
// only grow, a first contact is recorded once, a key outside the schema throws, and `chargeIfWithin` checks and charges
// in one step. With `yieldReads`, each read waits a tick first, so concurrent callers interleave as they do over the
// tree service's socket.
import type { TreeStore } from "../../src/net/decider.ts";
import {
	addKey,
	type BudgetCharge,
	chargeKeys,
	emptyTreeState,
	readKey,
	setKey,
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

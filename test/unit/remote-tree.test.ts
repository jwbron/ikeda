// A child's view of the root's tree service (docs/plan.md P8 `state/remote-tree.ts`, design "Subagents"): overlapping
// refreshes never take the snapshot back to an older read when the older one answers last, and the private-data flag,
// once read as true, stays true.
import { describe, expect, it } from "vitest";
import { RemoteTree } from "../../src/state/remote-tree.ts";
import { JUDGE_DENIALS, type TreeClient } from "../../src/state/tree.ts";

const conformance = { tags: ["conformance"] };

/** The root's state as a refresh reads it, key by key. */
interface RootState {
	privateData: boolean;
	typedText: string[];
	askUserAnswers: unknown[];
	"escalations.judgeDenials": number;
	"escalations.judgeDenialsAcknowledged": number;
}

/**
 * A tree client whose reads take the root's state when they are made and answer only when the test releases them, while
 * `held` is true, so a test can finish one refresh's reads before another's.
 */
class HeldClient {
	state: RootState = {
		privateData: false,
		typedText: ["one"],
		askUserAnswers: [],
		"escalations.judgeDenials": 1,
		"escalations.judgeDenialsAcknowledged": 0,
	};
	held = true;
	readonly waiting: Array<() => void> = [];

	async get(key: string): Promise<unknown> {
		const value = structuredClone(this.state[key as keyof RootState]);
		if (this.held) await new Promise<void>((resolve) => this.waiting.push(resolve));
		return value;
	}

	/** Answers the oldest held read, and lets the refresh that made it go on to its next read. */
	async releaseOne(): Promise<void> {
		this.waiting.shift()?.();
		await new Promise((resolve) => setImmediate(resolve));
	}
}

const remoteOver = (client: HeldClient) => new RemoteTree(client as unknown as TreeClient);

describe("RemoteTree.refresh", () => {
	it("keeps a newer read when an older overlapping refresh answers last", conformance, async () => {
		const client = new HeldClient();
		const tree = remoteOver(client);
		const older = tree.refresh();
		// The older refresh reads all five keys of the root's earlier state, its last read still unanswered.
		for (let read = 0; read < 4; read++) await client.releaseOne();
		expect(client.waiting).toHaveLength(1);
		client.state = {
			...client.state,
			privateData: true,
			typedText: ["one", "two"],
			"escalations.judgeDenials": 3,
		};
		client.held = false;
		await tree.refresh();
		expect(tree.authority().typed).toEqual(["one", "two"]);
		expect(tree.privateData()).toBe(true);
		expect(tree.counter(JUDGE_DENIALS)).toBe(3);
		await client.releaseOne();
		await older;
		expect(tree.authority().typed).toEqual(["one", "two"]);
		expect(tree.privateData()).toBe(true);
		expect(tree.counter(JUDGE_DENIALS)).toBe(3);
	});

	it("keeps the private-data flag true once read, whatever a later read says", conformance, async () => {
		const client = new HeldClient();
		client.held = false;
		const tree = remoteOver(client);
		// Until the first refresh the flag is taken as true.
		expect(tree.privateData()).toBe(true);
		await tree.refresh();
		expect(tree.privateData()).toBe(false);
		client.state.privateData = true;
		await tree.refresh();
		expect(tree.privateData()).toBe(true);
		client.state.privateData = false;
		client.state.typedText = ["one", "two"];
		await tree.refresh();
		expect(tree.authority().typed).toEqual(["one", "two"]);
		expect(tree.privateData()).toBe(true);
	});

	it("takes the private-data flag from an older refresh that answers last with it", conformance, async () => {
		const client = new HeldClient();
		const tree = remoteOver(client);
		client.state.privateData = true;
		const older = tree.refresh();
		for (let read = 0; read < 4; read++) await client.releaseOne();
		client.state.privateData = false;
		client.held = false;
		await tree.refresh();
		expect(tree.privateData()).toBe(false);
		await client.releaseOne();
		await older;
		expect(tree.privateData()).toBe(true);
	});
});

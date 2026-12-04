// The session tree as one pi process uses it (docs/plan.md P8, design "Subagents"): the budgets, first contacts,
// private-data state, revert count, and escalation counts every process of the tree shares, and the root's authority
// (its typed text and verified `ask_user_question` answers), which a child's judge reads. The root holds them in its own
// tree service (`LocalTree` over `state/tree.ts` `TreeService`). A child holds none of its own and starts no tree
// service: every read and change goes to the root's service over the child's tree client (`RemoteTree`), so parallel
// children share one budget, one first-contact map, one private-data flag, one revert count, and one escalation count.
//
// Every change and every fresh read is asynchronous (`TreeStore`). What the judge's input reads at once (the private-data
// flag, the root's authority, and the model-denial counters of the session limit) comes from the root's service as the
// last `refresh` read it. A child refreshes before each judged action, together with the root's mode, and denies the
// action when the refresh fails, so its judge never decides with the authority of its own task text. Until its first
// refresh a child counts as having read private data, and holds no authority. Overlapping refreshes never take the
// snapshot back to an older read, and the private-data flag, once read as true, stays true.
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { type AskUserAnswer, AskUserAnswerSchema } from "../judge/prompt.ts";
import type { TreeStore } from "../net/decider.ts";
import {
	type BudgetCharge,
	JUDGE_DENIALS,
	JUDGE_DENIALS_ACKNOWLEDGED,
	readKey,
	type TreeClient,
	type TreeService,
} from "./tree.ts";

/** The root's authority as the judge reads it: the human's typed messages and verified answers, oldest first. */
export interface TreeAuthority {
	typed: string[];
	answers: AskUserAnswer[];
}

/** The session tree as this process uses it: the root's own service, or the root's service over the tree socket. */
export interface SharedTree extends TreeStore {
	/** Whether the tree is the root's service reached over the tree socket, as in a child. */
	readonly remote: boolean;
	/** Whether the session tree read private data, as of now in the root and as of the last refresh in a child. */
	privateData(): boolean;
	/** The root's authority, as of now in the root and as of the last refresh in a child. */
	authority(): TreeAuthority;
	/**
	 * The model-denial counters (`JUDGE_DENIALS` and `JUDGE_DENIALS_ACKNOWLEDGED`), as of now in the root and as of the
	 * last refresh or this process's own count in a child. Undefined for any other key.
	 */
	counter(key: string): number | undefined;
	/** Reads what the sync reads above give from the root's service. Rejects when it could not. */
	refresh(): Promise<void>;
}

/** The counters a refresh reads, for the judge's session denial limit. */
export const REFRESHED_COUNTERS = [JUDGE_DENIALS, JUDGE_DENIALS_ACKNOWLEDGED] as const;

/** The root's own tree service as the shared tree. Each change is made at once, in the call. */
export class LocalTree implements SharedTree {
	readonly remote = false;
	readonly #service: TreeService;

	constructor(service: TreeService) {
		this.#service = service;
	}

	async get(key: string): Promise<unknown> {
		return readKey(this.#service.snapshot(), key);
	}

	async set(key: string, value: unknown): Promise<void> {
		this.#service.set(key, value);
	}

	async add(key: string, amount: number): Promise<number> {
		return this.#service.add(key, amount);
	}

	async chargeIfWithin(charges: readonly BudgetCharge[]): Promise<string[]> {
		return this.#service.chargeIfWithin(charges);
	}

	privateData(): boolean {
		return this.#service.snapshot().privateData;
	}

	authority(): TreeAuthority {
		const { typedText, askUserAnswers } = this.#service.snapshot();
		return { typed: typedText, answers: askUserAnswers };
	}

	counter(key: string): number | undefined {
		if (!(REFRESHED_COUNTERS as readonly string[]).includes(key)) return undefined;
		const value = readKey(this.#service.snapshot(), key);
		return typeof value === "number" ? value : undefined;
	}

	async refresh(): Promise<void> {}
}

const RefreshSchema = Type.Object({
	privateData: Type.Boolean(),
	typedText: Type.Array(Type.String()),
	askUserAnswers: Type.Array(AskUserAnswerSchema),
	judgeDenials: Type.Integer({ minimum: 0 }),
	judgeDenialsAcknowledged: Type.Integer({ minimum: 0 }),
});
type Refreshed = Static<typeof RefreshSchema>;

/** The root's tree service reached over the tree socket, from a child. */
export class RemoteTree implements SharedTree {
	readonly remote = true;
	readonly #client: TreeClient;
	#last: Refreshed | undefined;
	/** The number of the latest refresh started, and of the one whose read `#last` holds. */
	#refreshSeq = 0;
	#appliedSeq = 0;
	/** The model-denial counters as this process last learned them: a refresh, or its own count's answer. */
	readonly #counters = new Map<string, number>();

	constructor(client: TreeClient) {
		this.#client = client;
	}

	get(key: string): Promise<unknown> {
		return this.#client.get(key);
	}

	set(key: string, value: unknown): Promise<void> {
		return this.#client.set(key, value);
	}

	async add(key: string, amount: number): Promise<number> {
		const total = await this.#client.add(key, amount);
		if ((REFRESHED_COUNTERS as readonly string[]).includes(key))
			this.#counters.set(key, Math.max(total, this.#counters.get(key) ?? 0));
		return total;
	}

	chargeIfWithin(charges: readonly BudgetCharge[]): Promise<string[]> {
		return this.#client.chargeIfWithin(charges);
	}

	/** True until the first refresh, so nothing rests on a flag the root's service has not answered. */
	privateData(): boolean {
		return this.#last?.privateData ?? true;
	}

	authority(): TreeAuthority {
		return {
			typed: [...(this.#last?.typedText ?? [])],
			answers: (this.#last?.askUserAnswers ?? []).map((answer) => ({ ...answer })),
		};
	}

	counter(key: string): number | undefined {
		return this.#counters.get(key);
	}

	/**
	 * One read after another, so a child holds at most one connection to the root's service for it at a time. Refreshes
	 * may overlap: one that started before the latest applied read never replaces it, so the authority never goes back to
	 * an older read. The private-data flag and the counters only grow, from every read, an older one's included.
	 */
	async refresh(): Promise<void> {
		const seq = ++this.#refreshSeq;
		const read = {
			privateData: await this.#client.get("privateData"),
			typedText: await this.#client.get("typedText"),
			askUserAnswers: await this.#client.get("askUserAnswers"),
			judgeDenials: await this.#client.get(JUDGE_DENIALS),
			judgeDenialsAcknowledged: await this.#client.get(JUDGE_DENIALS_ACKNOWLEDGED),
		};
		if (!Value.Check(RefreshSchema, read)) throw new Error("the root's tree service answered with malformed state");
		// Once read as true, the flag stays true: the root's never goes back, so a false read is an older one.
		const privateData = (this.#last?.privateData ?? false) || read.privateData;
		if (seq > this.#appliedSeq) {
			this.#appliedSeq = seq;
			this.#last = { ...structuredClone(read), privateData };
		} else if (this.#last) this.#last.privateData = privateData;
		// Counters only grow, so a refresh never lowers what this process counted itself.
		this.#counters.set(JUDGE_DENIALS, Math.max(read.judgeDenials, this.#counters.get(JUDGE_DENIALS) ?? 0));
		this.#counters.set(
			JUDGE_DENIALS_ACKNOWLEDGED,
			Math.max(read.judgeDenialsAcknowledged, this.#counters.get(JUDGE_DENIALS_ACKNOWLEDGED) ?? 0),
		);
	}
}

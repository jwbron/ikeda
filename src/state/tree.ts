// The session-tree service (docs/plan.md P2c `state/tree.ts`, design "Subagents"): the state that belongs to the whole
// session tree (budgets, first-contact state, private-data state, the revert count, escalation counts), held in memory
// by the root and persisted to its session record, `<state>/sessions/<session>.json`, on every change. Child pi
// processes (and `fake-child` until P8) read and change it over a unix socket, which srt's seccomp filter makes
// unreachable from every sandbox (G-0.10). The socket lives in a mode 0700 directory in pi's private temp directory,
// which every profile read-denies too, not in the state directory the plan names: the state directory is under HOME,
// and with a long HOME its path passes the unix socket limit (107 bytes on linux, 103 on macos), as srt's own sockets
// did before the launcher's short TMPDIR ([P2a-real-pi]). No file locks: the root is the only writer of its record.
//
// Every request carries a tree token and the caller's pid. The root issues a token per child, gives it to the child in
// the child's host environment (never a sandbox environment), and attaches it to the child's pid once the child is
// spawned. A request is refused when its token is unknown or not attached yet, when it names another pid than the one
// the token is attached to, and when that process is gone. node has no peer-credential API for unix sockets, so the
// pid is the caller's claim: it keeps a token from being used by another process that holds it by accident (a child's
// descendant, say), not by a same-user process that lies, which could read the child's environment anyway.
//
// Changes only move one way: counters only grow, a first contact is recorded once, and private-data state only turns
// on, so a child cannot hand budget back to itself or clear what the tree has seen. A budget check and its charge are
// one step (`chargeIfWithin`): it charges several counters together only when each stays within its limit, so two
// processes, or the proxy and the foreign-tool gate, never both read the same remaining budget and both pass it.
//
// The root's authority lives here too (docs/plan.md P4, design "The judge"), so children read it rather than take it
// from their own `input` events, which carry their task: the mode the human chose (`/ikeda mode`), the human's typed
// messages with pastes removed (`judge/typed.ts`), and the verified `ask_user_question` answers. Only the root changes
// them, through its own methods (`setMode`, `recordTyped`, `recordAskUserAnswers`): a child's `set` and `add` refuse
// these keys, and the two lists only take new entries. So does the watermark of model denials the human acknowledged
// (`JUDGE_DENIALS_ACKNOWLEDGED`), which only the root's `acknowledgeJudgeDenials` moves. They are bounded: each typed message is cut at
// `MAX_AUTHORITY_ENTRY_BYTES` of JSON (an answer's question and answer at half that each, its call id at
// `MAX_ANSWER_ID_BYTES`), so the newest entry always fits, and each list keeps its newest `MAX_AUTHORITY_ENTRIES` whose
// JSON fits in `MAX_AUTHORITY_BYTES`, the oldest dropped first. So a child's `get` of either list always fits in one
// answer of at most `MAX_RESPONSE_BYTES`, which the service checks again on every answer it sends, a refusal included,
// and the client checks however the answer's line arrives.
//
// A session record written before P4 (version 1 without the mode, typed text, or answers) loads with no typed text, no
// answers, and no mode, which the root sets at startup.
//
// What a child takes from its root and nowhere else (P8, design "Subagents"): the service answers a `hello` with
// exactly `ROOT_HELLO`, which the client checks, so a responder that is not this service fails a child's startup. The
// root's canary digest (`subagent/handshake.ts` `canaryDigest`) and its validated project-policy narrowing
// (`RootProjectPolicy`) are set by the root only (`setCanaryDigest`, `setProjectPolicy`) and read by children through
// `get("canaryDigest")` and `get("projectPolicy")`. Both are held in memory only, never in the session record, so a
// restarted root serves only what it set in this run.
import { createHash, randomBytes } from "node:crypto";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { posix } from "node:path";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { type AskUserAnswer, AskUserAnswerSchema, truncateUtf8, utf8Length } from "../judge/prompt.ts";
import { type Mode, ModeSchema, ProjectPolicySchema } from "../policy/schema.ts";

const count = Type.Integer({ minimum: 0 });

export const TreeStateSchema = Type.Object(
	{
		budgets: Type.Record(Type.String(), count),
		firstContact: Type.Record(Type.String(), Type.Union([Type.Literal("allowed"), Type.Literal("denied")])),
		privateData: Type.Boolean(),
		reverts: count,
		escalations: Type.Record(Type.String(), count),
		/**
		 * The mode the root runs in, which only the root changes (`/ikeda mode`). Absent only in a record from before P4
		 * until the root sets it at startup.
		 */
		mode: Type.Optional(ModeSchema),
		/** The human's typed messages in the root, oldest first, each with its pastes replaced (`judge/typed.ts`). */
		typedText: Type.Array(Type.String()),
		/** The verified `ask_user_question` answers in the root (`judge/typed.ts` `extractAskUserAuthority`). */
		askUserAnswers: Type.Array(AskUserAnswerSchema),
	},
	{ additionalProperties: false },
);
export type TreeState = Static<typeof TreeStateSchema>;

export const emptyTreeState = (mode: Mode = "auto"): TreeState => ({
	budgets: {},
	firstContact: {},
	privateData: false,
	reverts: 0,
	escalations: {},
	mode,
	typedText: [],
	askUserAnswers: [],
});

export const TreeRequest = Type.Object(
	{
		id: Type.Integer(),
		token: Type.String(),
		pid: Type.Integer({ minimum: 1 }),
		method: Type.Union([
			Type.Literal("hello"),
			Type.Literal("get"),
			Type.Literal("set"),
			Type.Literal("add"),
			Type.Literal("chargeIfWithin"),
		]),
		key: Type.Optional(Type.String()),
		value: Type.Optional(Type.Unknown()),
	},
	{ additionalProperties: false },
);
export type TreeRequest = Static<typeof TreeRequest>;

export const TreeResponse = Type.Union([
	Type.Object({ id: Type.Integer(), ok: Type.Literal(true), result: Type.Unknown() }),
	Type.Object({ id: Type.Integer(), ok: Type.Literal(false), error: Type.String() }),
]);
export type TreeResponse = Static<typeof TreeResponse>;

const TokenRecord = Type.Object(
	{ hash: Type.String(), child: Type.String(), pid: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]) },
	{ additionalProperties: false },
);
type TokenRecord = Static<typeof TokenRecord>;

export const SessionRecordSchema = Type.Object(
	{ version: Type.Literal(1), tree: TreeStateSchema, tokens: Type.Array(TokenRecord) },
	{ additionalProperties: false },
);
export type SessionRecord = Static<typeof SessionRecordSchema>;

/** A session record from before P4: version 1 without the root's authority. Loaded by `migrateSessionRecord`. */
const LegacyTreeStateSchema = Type.Object(
	{
		budgets: TreeStateSchema.properties.budgets,
		firstContact: TreeStateSchema.properties.firstContact,
		privateData: TreeStateSchema.properties.privateData,
		reverts: TreeStateSchema.properties.reverts,
		escalations: TreeStateSchema.properties.escalations,
		mode: Type.Optional(ModeSchema),
		typedText: Type.Optional(TreeStateSchema.properties.typedText),
		askUserAnswers: Type.Optional(TreeStateSchema.properties.askUserAnswers),
	},
	{ additionalProperties: false },
);
const LegacySessionRecordSchema = Type.Object(
	{ version: Type.Literal(1), tree: LegacyTreeStateSchema, tokens: Type.Array(TokenRecord) },
	{ additionalProperties: false },
);

/**
 * A parsed session record as this version holds it: a pre-P4 record gets no typed text and no answers, and keeps its
 * mode absent, and the authority lists are bounded (`boundAuthority`). Throws when it matches neither schema.
 */
export function migrateSessionRecord(parsed: unknown): SessionRecord {
	if (!Value.Check(LegacySessionRecordSchema, parsed)) throw new Error("it does not match its schema");
	const { typedText = [], askUserAnswers = [], ...rest } = parsed.tree;
	const tree: TreeState = { ...rest, typedText, askUserAnswers };
	boundAuthority(tree);
	const record: SessionRecord = { version: 1, tree, tokens: parsed.tokens };
	if (!Value.Check(SessionRecordSchema, record)) throw new Error("it does not match its schema");
	return record;
}

/** The largest answer the service sends and the client reads, its newline excluded. */
export const MAX_RESPONSE_BYTES = 64 * 1024;
/** The most bytes the JSON of the typed-text list, or of the answer list, takes, well under `MAX_RESPONSE_BYTES`. */
export const MAX_AUTHORITY_BYTES = 48 * 1024;
/** The most entries the typed-text list, or the answer list, holds. */
export const MAX_AUTHORITY_ENTRIES = 256;
/**
 * The longest typed message the tree holds, in UTF-8 bytes of its JSON (escapes included). A longer one is cut, and
 * says how much was left out.
 */
export const MAX_AUTHORITY_ENTRY_BYTES = 8 * 1024;
/** The longest `ask_user_question` call id the tree holds, in UTF-8 bytes of its JSON. */
export const MAX_ANSWER_ID_BYTES = 256;

const jsonBytes = (value: unknown): number => utf8Length(JSON.stringify(value));

/** `text` cut (`truncateUtf8`) so that its JSON takes at most `maxBytes`, escapes included. */
export function cutToJsonBytes(text: string, maxBytes: number): string {
	let cut = truncateUtf8(text, maxBytes);
	// Each pass shrinks the cut in proportion to its overshoot, and by at least 64 bytes, so this ends.
	for (let budget = maxBytes; jsonBytes(cut) > maxBytes && budget > 0; ) {
		budget = Math.max(0, Math.floor((budget * maxBytes) / jsonBytes(cut)) - 64);
		cut = truncateUtf8(text, budget);
	}
	return cut;
}

/** One answer within its bounds: its call id, question, and answer cut. */
const boundAnswer = (answer: AskUserAnswer): AskUserAnswer => ({
	toolCallId: cutToJsonBytes(answer.toolCallId, MAX_ANSWER_ID_BYTES),
	question: cutToJsonBytes(answer.question, MAX_AUTHORITY_ENTRY_BYTES / 2),
	answer: cutToJsonBytes(answer.answer, MAX_AUTHORITY_ENTRY_BYTES / 2),
});

/** The newest entries of `list` within `MAX_AUTHORITY_ENTRIES` and, as JSON, `MAX_AUTHORITY_BYTES`. */
function newestWithin<T>(list: readonly T[]): T[] {
	const kept = list.slice(-MAX_AUTHORITY_ENTRIES);
	// The list's JSON is its entries', each followed by a comma or the closing bracket, after the opening one.
	let bytes = 1;
	let from = kept.length;
	while (from > 0) {
		const more = jsonBytes(kept[from - 1]) + 1;
		if (bytes + more > MAX_AUTHORITY_BYTES) break;
		bytes += more;
		from--;
	}
	return kept.slice(from);
}

/** Bounds the root's authority in `state` in place: each entry cut, each list's newest entries within the limits. */
export function boundAuthority(state: TreeState): void {
	state.typedText = newestWithin(state.typedText.map((text) => cutToJsonBytes(text, MAX_AUTHORITY_ENTRY_BYTES)));
	state.askUserAnswers = newestWithin(state.askUserAnswers.map(boundAnswer));
}

/** The tree service's answer to a `hello`, and the only one a client accepts. */
export const RootHelloSchema = Type.Object(
	{ role: Type.Literal("ikeda-root"), version: Type.Literal(1) },
	{ additionalProperties: false },
);
export type RootHello = Static<typeof RootHelloSchema>;
export const ROOT_HELLO: RootHello = { role: "ikeda-root", version: 1 };

/** `answer` as the root's hello. Throws on anything but exactly `ROOT_HELLO`, which no other responder gives. */
export function checkRootHello(answer: unknown): RootHello {
	if (!Value.Check(RootHelloSchema, answer)) throw new Error("tree: the responder is not ikeda's root tree service");
	return { ...answer };
}

/**
 * The root's validated project policy and the project root its relative entries are resolved against, which a child
 * lays over its own policy (`policy/load.ts` `narrowByRootProject`).
 */
export const RootProjectPolicySchema = Type.Object(
	{ projectRoot: Type.String({ minLength: 1, maxLength: 4096, pattern: "^/" }), project: ProjectPolicySchema },
	{ additionalProperties: false },
);
export type RootProjectPolicy = Static<typeof RootProjectPolicySchema>;

/** A root's project policy as a child reads it from the tree. Throws when it is missing or malformed. */
export function parseRootProjectPolicy(value: unknown): RootProjectPolicy {
	if (!Value.Check(RootProjectPolicySchema, value))
		throw new Error("the root's project policy is missing or malformed");
	return structuredClone(value);
}

const CANARY_DIGEST = /^[0-9a-f]{64}$/;

/** A root's canary digest as a child reads it from the tree: undefined when the root set none. Throws on anything else. */
export function parseRootCanaryDigest(value: unknown): string | undefined {
	if (value === null) return undefined;
	if (typeof value !== "string" || !CANARY_DIGEST.test(value))
		throw new Error("the root's canary digest is not a sha256 hex digest");
	return value;
}

/** Keys only the root sets, through its own methods, and children read. */
const ROOT_ONLY_VALUES: ReadonlySet<string> = new Set(["canaryDigest", "projectPolicy"]);

/** The largest single addition, so a counter stays a safe integer. */
export const MAX_ADD = 2 ** 32;
/** A request line longer than this is refused. */
export const MAX_REQUEST_BYTES = 64 * 1024;
/** A connection that sends no full request within this time is dropped, and a client stops waiting for its answer. */
export const REQUEST_TIMEOUT_MS = 5000;
/** The most connections the service holds at once. Each serves one request. */
export const MAX_CONNECTIONS = 64;

/** The tree's model denials (`judge/judge.ts`), which every process counts up. */
export const JUDGE_DENIALS = "escalations.judgeDenials";
/**
 * The watermark of `JUDGE_DENIALS` the human last acknowledged by answering an escalation dialog. Only the root moves
 * it (`TreeService.acknowledgeJudgeDenials`): a child's `add` refuses it, so no child can silence the session limit.
 */
export const JUDGE_DENIALS_ACKNOWLEDGED = "escalations.judgeDenialsAcknowledged";
/** Counter keys only the root changes, through its own methods. */
const ROOT_ONLY_COUNTERS: ReadonlySet<string> = new Set([JUDGE_DENIALS_ACKNOWLEDGED]);

const COUNTERS = /^(budgets|escalations)\.(.+)$/;
/**
 * A budget, escalation, or host name: no prototype names (the first character is a letter or digit), no spaces, no
 * control characters. An underscore may follow the first character, as in a tool's budget (`tool:web_search`).
 */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:@/_-]{0,252}$/;

const own = <T>(map: Record<string, T>, name: string): T | undefined =>
	Object.hasOwn(map, name) ? map[name] : undefined;

/** The map and name a counter key names, or undefined. */
function counterOf(state: TreeState, key: string): { map: Record<string, number>; name: string } | undefined {
	const match = COUNTERS.exec(key);
	if (!match?.[1] || !match[2] || !NAME.test(match[2])) return undefined;
	return { map: match[1] === "budgets" ? state.budgets : state.escalations, name: match[2] };
}

/** The host a first-contact key names, or undefined. */
const contactOf = (key: string): string | undefined => {
	if (!key.startsWith("firstContact.")) return undefined;
	const host = key.slice("firstContact.".length);
	return NAME.test(host) ? host : undefined;
};

/** A key's value in the state, or null. Throws on a key outside the schema. */
export function readKey(state: TreeState, key: string): unknown {
	if (key === "privateData") return state.privateData;
	if (key === "reverts") return state.reverts;
	if (key === "mode") return state.mode ?? null;
	if (key === "typedText") return [...state.typedText];
	if (key === "askUserAnswers") return state.askUserAnswers.map((answer) => ({ ...answer }));
	const counter = counterOf(state, key);
	if (counter) return own(counter.map, counter.name) ?? 0;
	const host = contactOf(key);
	if (host !== undefined) return own(state.firstContact, host) ?? null;
	throw new Error(`unknown key ${key}`);
}

/**
 * Adds `amount` to a counter and returns the new total. Throws on anything but a counter and a positive amount, and on
 * a total past `Number.MAX_SAFE_INTEGER`, where adding would stop counting upward exactly.
 */
export function addKey(state: TreeState, key: string, amount: unknown): number {
	if (typeof amount !== "number" || !Number.isInteger(amount) || amount <= 0 || amount > MAX_ADD)
		throw new Error("add needs a positive integer amount");
	if (key === "reverts") {
		const total = state.reverts + amount;
		if (!Number.isSafeInteger(total)) throw new Error("counter overflow");
		state.reverts = total;
		return total;
	}
	const counter = counterOf(state, key);
	if (!counter) throw new Error(`${key} is not a counter`);
	const total = (own(counter.map, counter.name) ?? 0) + amount;
	if (!Number.isSafeInteger(total)) throw new Error("counter overflow");
	counter.map[counter.name] = total;
	return total;
}

/** Records a one-way value: a first contact once, private-data state only on. Throws on anything else. */
export function setKey(state: TreeState, key: string, value: unknown): void {
	if (key === "privateData") {
		if (value !== true) throw new Error("private-data state only turns on");
		state.privateData = true;
		return;
	}
	const host = contactOf(key);
	if (host !== undefined) {
		if (value !== "allowed" && value !== "denied") throw new Error("a first contact is allowed or denied");
		const before = own(state.firstContact, host);
		if (before !== undefined && before !== value)
			throw new Error(`the first contact with ${host} is already ${before}`);
		state.firstContact[host] = value;
		return;
	}
	throw new Error(`${key} cannot be set`);
}

/** The most counters one `chargeIfWithin` charges together. */
export const MAX_CHARGES = 8;

/** One counter of a `chargeIfWithin`: `amount` is added to `key` only if the total stays at or under `limit`. */
export const BudgetChargeSchema = Type.Object(
	{
		key: Type.String(),
		amount: Type.Integer({ minimum: 0, maximum: MAX_ADD }),
		limit: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
	},
	{ additionalProperties: false },
);
export type BudgetCharge = Static<typeof BudgetChargeSchema>;

const BudgetChargesSchema = Type.Array(BudgetChargeSchema, { minItems: 1, maxItems: MAX_CHARGES });

/**
 * Charges every counter in `charges` together, or none: when any would pass its limit, nothing changes and the keys
 * that would are returned, in order. An empty answer means every counter was charged. A zero amount only checks.
 * Throws on a malformed list, a key named twice, a key that is not a budget or escalation counter, and an overflow.
 */
export function chargeKeys(state: TreeState, charges: unknown): string[] {
	if (!Value.Check(BudgetChargesSchema, charges)) throw new Error("chargeIfWithin needs a list of charges");
	const seen = new Set<string>();
	const over: string[] = [];
	const totals: { map: Record<string, number>; name: string; total: number }[] = [];
	for (const { key, amount, limit } of charges) {
		if (seen.has(key)) throw new Error(`${key} is charged twice`);
		seen.add(key);
		const counter = counterOf(state, key);
		if (!counter) throw new Error(`${key} is not a counter`);
		const total = (own(counter.map, counter.name) ?? 0) + amount;
		if (!Number.isSafeInteger(total)) throw new Error("counter overflow");
		if (total > limit) over.push(key);
		totals.push({ ...counter, total });
	}
	if (over.length > 0) return over;
	for (const { map, name, total } of totals) if (total !== (own(map, name) ?? 0)) map[name] = total;
	return [];
}

const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

export interface TreeFs {
	/** A file's text, or undefined when it does not exist. */
	read(path: string): string | undefined;
	mkdir(path: string, mode: number): void;
	/** Makes a mode 0700 directory, or checks one there is a real directory of this user's with mode 0700. */
	privateDir(path: string): void;
	/** Writes a file with `mode` atomically (a temp file renamed over the name). */
	writeAtomic(path: string, text: string, mode: number): void;
	/** Removes a stale socket file at `path`, refusing anything but a socket. */
	removeSocket(path: string): void;
}

export interface TreeRecordEntry {
	child: string | null;
	method: string;
	key?: string;
	refused?: string;
}

export interface TreeServiceDeps {
	stateDir: string;
	/** pi's private temp directory, where the socket's own directory goes. */
	socketParent: string;
	sessionId: string;
	fs: TreeFs;
	/** Whether a process is alive. */
	alive: (pid: number) => boolean;
	platform: string;
	/** Called for every request, for the audit log. */
	onRequest?: (entry: TreeRecordEntry) => void;
}

/** The unix socket path limit: 107 usable bytes on linux, 103 on macos. */
export const socketLimit = (platform: string): number => (platform === "darwin" ? 103 : 107);

export const treeSocketPath = (socketParent: string, sessionId: string): string =>
	posix.join(socketParent, `ikeda-tree-${sessionId}`, "tree.sock");
export const sessionRecordPath = (stateDir: string, sessionId: string): string =>
	posix.join(stateDir, "sessions", `${sessionId}.json`);

export class TreeService {
	readonly socketPath: string;
	readonly recordPath: string;
	private readonly deps: TreeServiceDeps;
	private state: TreeState = emptyTreeState();
	private tokens = new Map<string, TokenRecord>();
	/** The root's canary digest, in memory only (`setCanaryDigest`). */
	private canaryDigest: string | undefined;
	/** The root's project-policy narrowing, in memory only (`setProjectPolicy`). */
	private projectPolicy: RootProjectPolicy | undefined;
	private server: Server | undefined;
	private readonly sockets = new Set<Socket>();
	/** The stop while it runs, which every caller joins. */
	private stopping: Promise<void> | undefined;

	constructor(deps: TreeServiceDeps) {
		this.deps = deps;
		this.socketPath = treeSocketPath(deps.socketParent, deps.sessionId);
		this.recordPath = sessionRecordPath(deps.stateDir, deps.sessionId);
	}

	/** A copy of the current state, for the root's own reads. */
	snapshot(): TreeState {
		return structuredClone(this.state);
	}

	/**
	 * The root's own changes go through the same rules as a child's. Every change is made to a copy, which is persisted
	 * and only then becomes the state, so a failed write leaves the state as the record has it.
	 */
	add(key: string, amount: number): number {
		if (ROOT_ONLY_COUNTERS.has(key)) throw new Error(`${key} is changed by the root only`);
		const next = structuredClone(this.state);
		const total = addKey(next, key, amount);
		this.commit(next, this.tokens);
		return total;
	}

	/** Charges every counter in `charges` together if each stays within its limit (`chargeKeys`). */
	chargeIfWithin(charges: readonly BudgetCharge[]): string[] {
		for (const charge of charges)
			if (ROOT_ONLY_COUNTERS.has(charge.key)) throw new Error(`${charge.key} is changed by the root only`);
		const next = structuredClone(this.state);
		const over = chargeKeys(next, charges);
		if (over.length === 0) this.commit(next, this.tokens);
		return over;
	}

	/**
	 * Moves the acknowledged watermark (`JUDGE_DENIALS_ACKNOWLEDGED`) up to the tree's model denials, after the human
	 * answered an escalation dialog. It never moves down. Root only.
	 */
	acknowledgeJudgeDenials(): void {
		const denials = own(this.state.escalations, JUDGE_DENIALS.slice("escalations.".length)) ?? 0;
		const name = JUDGE_DENIALS_ACKNOWLEDGED.slice("escalations.".length);
		if (denials <= (own(this.state.escalations, name) ?? 0)) return;
		const next = structuredClone(this.state);
		next.escalations[name] = denials;
		this.commit(next, this.tokens);
	}

	set(key: string, value: unknown): void {
		const next = structuredClone(this.state);
		setKey(next, key, value);
		this.commit(next, this.tokens);
	}

	/** The root's canary digest, once its canary passed, for children to compare theirs with. Root only. */
	setCanaryDigest(digest: string): void {
		if (!CANARY_DIGEST.test(digest)) throw new Error("the canary digest is not a sha256 hex digest");
		this.canaryDigest = digest;
	}

	/** The root's validated project-policy narrowing, which every child lays over its own policy. Root only. */
	setProjectPolicy(value: RootProjectPolicy): void {
		this.projectPolicy = parseRootProjectPolicy(value);
	}

	/** The root's mode, changed by the human (`/ikeda mode`) or set from the policy at startup. Root only. */
	setMode(mode: Mode): void {
		if (!Value.Check(ModeSchema, mode)) throw new Error(`${String(mode)} is not a mode`);
		const next = structuredClone(this.state);
		next.mode = mode;
		this.commit(next, this.tokens);
	}

	/**
	 * Appends one typed message of the human's, pastes already replaced (`judge/typed.ts`), within the authority bounds
	 * (`boundAuthority`). Root only.
	 */
	recordTyped(text: string): void {
		const next = structuredClone(this.state);
		next.typedText.push(text);
		boundAuthority(next);
		this.commit(next, this.tokens);
	}

	/** Appends verified `ask_user_question` answers whose call id is not recorded yet, within the bounds. Root only. */
	recordAskUserAnswers(answers: readonly AskUserAnswer[]): void {
		const seen = new Set(this.state.askUserAnswers.map((answer) => answer.toolCallId));
		const fresh = answers.map(boundAnswer).filter((answer) => !seen.has(answer.toolCallId));
		if (fresh.length === 0) return;
		const next = structuredClone(this.state);
		next.askUserAnswers.push(...fresh);
		boundAuthority(next);
		this.commit(next, this.tokens);
	}

	/** Issues a fresh token for `child`. It works once attached to the child's pid. */
	issue(child: string): string {
		const token = randomBytes(32).toString("hex");
		const next = new Map(this.tokens);
		next.set(hashToken(token), { hash: hashToken(token), child, pid: null });
		this.commit(this.state, next);
		return token;
	}

	/** Attaches an issued token to the pid of the process it was given to. A token attaches once. */
	attach(token: string, pid: number): void {
		const hash = hashToken(token);
		const record = this.tokens.get(hash);
		if (!record) throw new Error("tree: attach of a token that was never issued");
		if (record.pid !== null && record.pid !== pid) throw new Error("tree: the token is attached to another process");
		const next = new Map(this.tokens);
		next.set(hash, { ...record, pid });
		this.commit(this.state, next);
	}

	/** Withdraws every token of `child`. */
	revoke(child: string): void {
		const next = new Map([...this.tokens].filter(([, record]) => record.child !== child));
		this.commit(this.state, next);
	}

	/**
	 * Loads the session record if there is one, a pre-P4 one migrated (`migrateSessionRecord`). A record that does not
	 * parse throws, and is left as it is.
	 */
	load(): void {
		const text = this.deps.fs.read(this.recordPath);
		if (text !== undefined) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(text);
			} catch {
				throw new Error(`the session record ${this.recordPath} is not JSON`);
			}
			let record: SessionRecord;
			try {
				record = migrateSessionRecord(parsed);
			} catch {
				throw new Error(`the session record ${this.recordPath} does not match its schema`);
			}
			this.state = record.tree;
			this.tokens = new Map(record.tokens.map((token) => [token.hash, token]));
		}
	}

	/** Loads the session record, then listens. A record that does not parse stops the start. */
	async start(): Promise<void> {
		if (this.server) return;
		const limit = socketLimit(this.deps.platform);
		if (Buffer.byteLength(this.socketPath) > limit)
			throw new Error(`the tree service socket path ${this.socketPath} is longer than ${limit} bytes`);
		this.load();
		const { fs } = this.deps;
		fs.mkdir(posix.dirname(this.recordPath), 0o700);
		fs.privateDir(posix.dirname(this.socketPath));
		fs.removeSocket(this.socketPath);
		this.commit(this.state, this.tokens);
		const server = createServer((socket) => this.serve(socket));
		server.maxConnections = MAX_CONNECTIONS;
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen({ path: this.socketPath, readableAll: false, writableAll: false }, () => {
				server.off("error", reject);
				resolve();
			});
		});
		this.server = server;
	}

	/**
	 * Stops listening, drops every connection, and removes the socket. The record stays, for a restart and for the
	 * human. Callers that overlap join one stop.
	 */
	stop(): Promise<void> {
		if (this.stopping) return this.stopping;
		const server = this.server;
		if (!server) return Promise.resolve();
		const closed = new Promise<void>((resolve) => server.close(() => resolve()));
		for (const socket of this.sockets) socket.destroy();
		this.stopping = closed.then(() => {
			this.server = undefined;
			this.stopping = undefined;
			try {
				this.deps.fs.removeSocket(this.socketPath);
			} catch {
				// Gone already.
			}
		});
		return this.stopping;
	}

	/** Persists `state` and `tokens`, then makes them the service's. A failed write throws and changes nothing. */
	private commit(state: TreeState, tokens: Map<string, TokenRecord>): void {
		const record: SessionRecord = { version: 1, tree: state, tokens: [...tokens.values()] };
		this.deps.fs.writeAtomic(this.recordPath, `${JSON.stringify(record, null, "\t")}\n`, 0o600);
		this.state = state;
		this.tokens = tokens;
	}

	/**
	 * Serves one request per connection: the first line, at most `MAX_REQUEST_BYTES`, within `REQUEST_TIMEOUT_MS` of
	 * the connection. Anything after the first line is ignored, so one connection never makes two changes.
	 */
	private serve(socket: Socket): void {
		this.sockets.add(socket);
		const deadline = setTimeout(() => socket.destroy(), REQUEST_TIMEOUT_MS);
		deadline.unref();
		socket.on("close", () => {
			clearTimeout(deadline);
			this.sockets.delete(socket);
		});
		const chunks: Buffer[] = [];
		let size = 0;
		const onData = (chunk: Buffer) => {
			const newline = chunk.indexOf(0x0a);
			const length = size + (newline < 0 ? chunk.length : newline);
			if (length > MAX_REQUEST_BYTES) {
				socket.off("data", onData);
				socket.destroy();
				return;
			}
			if (newline < 0) {
				chunks.push(chunk);
				size = length;
				return;
			}
			socket.off("data", onData);
			const line = Buffer.concat([...chunks, chunk.subarray(0, newline)]).toString("utf8");
			socket.end(`${JSON.stringify(this.answer(line))}\n`);
		};
		socket.on("data", onData);
		socket.on("error", () => socket.destroy());
	}

	/**
	 * One request's answer, at most `MAX_RESPONSE_BYTES` of JSON whatever it is: one that would be longer, a refusal
	 * whose reason quotes a long key included, is replaced by a short refusal. Every request is recorded, refusals with
	 * their reason.
	 */
	answer(raw: string): TreeResponse {
		const response = this.answerUnbounded(raw);
		if (jsonBytes(response) <= MAX_RESPONSE_BYTES) return response;
		return { id: response.id, ok: false, error: `the answer is over ${MAX_RESPONSE_BYTES} bytes` };
	}

	private answerUnbounded(raw: string): TreeResponse {
		const refuse = (id: number, error: string, entry: TreeRecordEntry): TreeResponse => {
			this.record({ ...entry, refused: error });
			return { id, ok: false, error };
		};
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			return refuse(0, "not json", { child: null, method: "?" });
		}
		if (!Value.Check(TreeRequest, parsed)) return refuse(0, "malformed request", { child: null, method: "?" });
		const request = parsed;
		const base = { method: request.method, ...(request.key === undefined ? {} : { key: request.key }) };
		const token = this.tokens.get(hashToken(request.token));
		if (!token) return refuse(request.id, "unknown token", { child: null, ...base });
		const entry = { child: token.child, ...base };
		if (token.pid === null) return refuse(request.id, "the token is not attached to a process yet", entry);
		if (token.pid !== request.pid) return refuse(request.id, "the token belongs to another process", entry);
		if (!this.deps.alive(request.pid)) return refuse(request.id, "the token's process is gone", entry);
		try {
			const result = this.apply(request);
			const response: TreeResponse = { id: request.id, ok: true, result };
			if (jsonBytes(response) > MAX_RESPONSE_BYTES)
				return refuse(request.id, `the answer is over ${MAX_RESPONSE_BYTES} bytes`, entry);
			this.record(entry);
			return response;
		} catch (error) {
			return refuse(request.id, error instanceof Error ? error.message : String(error), entry);
		}
	}

	private apply(request: TreeRequest): unknown {
		if (request.method === "hello") return { ...ROOT_HELLO };
		if (request.method === "chargeIfWithin") {
			if (!Value.Check(BudgetChargesSchema, request.value)) throw new Error("chargeIfWithin needs a list of charges");
			return this.chargeIfWithin(request.value);
		}
		if (request.key === undefined) throw new Error("missing key");
		if (request.method !== "get" && (ROOT_ONLY_COUNTERS.has(request.key) || ROOT_ONLY_VALUES.has(request.key)))
			throw new Error(`${request.key} is changed by the root only`);
		if (request.key === "canaryDigest") return this.canaryDigest ?? null;
		if (request.key === "projectPolicy") return this.projectPolicy ? structuredClone(this.projectPolicy) : null;
		if (request.method === "get") return readKey(this.state, request.key);
		if (request.method === "add") return this.add(request.key, request.value as number);
		this.set(request.key, request.value);
		return null;
	}

	private record(entry: TreeRecordEntry): void {
		try {
			this.deps.onRequest?.(entry);
		} catch {
			// Best effort.
		}
	}
}

/** What a child (and `fake-child`) asks the root's tree service. */
export interface TreeClient {
	/** The root's `ROOT_HELLO`. Rejects on any other answer, which no root tree service gives. */
	hello(): Promise<RootHello>;
	get(key: string): Promise<unknown>;
	set(key: string, value: unknown): Promise<void>;
	/** Adds to a counter and returns the new total. */
	add(key: string, amount: number): Promise<number>;
	/** Charges the counters together if each stays within its limit, and returns the keys that would not. */
	chargeIfWithin(charges: readonly BudgetCharge[]): Promise<string[]>;
}

/**
 * One request over its own connection. Rejects with the service's refusal, when the connection ends or fails before a
 * whole answer, when the answer's line is over `MAX_RESPONSE_BYTES` (whether its newline came yet or not), and when no
 * answer came within `timeoutMs` of the call, however the connection behaves meanwhile.
 */
export function treeCall(socketPath: string, request: TreeRequest, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(socketPath);
		let settled = false;
		const settle = (finish: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(deadline);
			socket.destroy();
			finish();
		};
		const fail = (message: string) => settle(() => reject(new Error(message)));
		const deadline = setTimeout(() => fail("tree: no answer"), timeoutMs);
		let buffer = "";
		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			const end = buffer.indexOf("\n");
			const line = end < 0 ? buffer : buffer.slice(0, end);
			if (Buffer.byteLength(line) > MAX_RESPONSE_BYTES) return fail("tree: the answer is too large");
			if (end < 0) return;
			let response: unknown;
			try {
				response = JSON.parse(line);
			} catch {
				return fail("tree: malformed response");
			}
			if (!Value.Check(TreeResponse, response)) return fail("tree: malformed response");
			if (response.ok) {
				const { result } = response;
				settle(() => resolve(result));
			} else fail(response.error);
		});
		socket.on("end", () => fail("tree: the connection closed before an answer"));
		socket.on("close", () => fail("tree: the connection closed before an answer"));
		socket.on("error", (error) => settle(() => reject(error)));
	});
}

/** A client for this process: every request carries `token` and `pid`. */
export function createTreeClient(socketPath: string, token: string, pid: number): TreeClient {
	let nextId = 1;
	const call = (method: TreeRequest["method"], key?: string, value?: unknown) =>
		treeCall(socketPath, {
			id: nextId++,
			token,
			pid,
			method,
			...(key === undefined ? {} : { key }),
			...(value === undefined ? {} : { value }),
		});
	return {
		hello: async () => checkRootHello(await call("hello")),
		get: (key) => call("get", key),
		set: async (key, value) => {
			await call("set", key, value);
		},
		add: async (key, amount) => (await call("add", key, amount)) as number,
		chargeIfWithin: async (charges) => (await call("chargeIfWithin", undefined, charges)) as string[],
	};
}

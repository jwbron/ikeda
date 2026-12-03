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
// on, so a child cannot hand budget back to itself or clear what the tree has seen.
import { createHash, randomBytes } from "node:crypto";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { posix } from "node:path";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

const count = Type.Integer({ minimum: 0 });

export const TreeStateSchema = Type.Object(
	{
		budgets: Type.Record(Type.String(), count),
		firstContact: Type.Record(Type.String(), Type.Union([Type.Literal("allowed"), Type.Literal("denied")])),
		privateData: Type.Boolean(),
		reverts: count,
		escalations: Type.Record(Type.String(), count),
	},
	{ additionalProperties: false },
);
export type TreeState = Static<typeof TreeStateSchema>;

export const emptyTreeState = (): TreeState => ({
	budgets: {},
	firstContact: {},
	privateData: false,
	reverts: 0,
	escalations: {},
});

export const TreeRequest = Type.Object(
	{
		id: Type.Integer(),
		token: Type.String(),
		pid: Type.Integer({ minimum: 1 }),
		method: Type.Union([Type.Literal("hello"), Type.Literal("get"), Type.Literal("set"), Type.Literal("add")]),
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

/** The largest single addition, so a counter stays a safe integer. */
export const MAX_ADD = 2 ** 32;
/** A request line longer than this is refused. */
export const MAX_REQUEST_BYTES = 64 * 1024;
/** A connection that sends no full request within this time is dropped, and a client stops waiting for its answer. */
export const REQUEST_TIMEOUT_MS = 5000;
/** The most connections the service holds at once. Each serves one request. */
export const MAX_CONNECTIONS = 64;

const COUNTERS = /^(budgets|escalations)\.(.+)$/;
/** A budget, escalation, or host name: no prototype names, no spaces, no control characters. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,252}$/;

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
		const next = structuredClone(this.state);
		const total = addKey(next, key, amount);
		this.commit(next, this.tokens);
		return total;
	}

	set(key: string, value: unknown): void {
		const next = structuredClone(this.state);
		setKey(next, key, value);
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

	/** Loads the session record if there is one. A record that does not parse throws, and is left as it is. */
	load(): void {
		const text = this.deps.fs.read(this.recordPath);
		if (text !== undefined) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(text);
			} catch {
				throw new Error(`the session record ${this.recordPath} is not JSON`);
			}
			if (!Value.Check(SessionRecordSchema, parsed))
				throw new Error(`the session record ${this.recordPath} does not match its schema`);
			this.state = parsed.tree;
			this.tokens = new Map(parsed.tokens.map((record) => [record.hash, record]));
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

	/** One request's answer. Every request is recorded, refusals with their reason. */
	answer(raw: string): TreeResponse {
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
			const result = this.apply(request, token.child);
			this.record(entry);
			return { id: request.id, ok: true, result };
		} catch (error) {
			return refuse(request.id, error instanceof Error ? error.message : String(error), entry);
		}
	}

	private apply(request: TreeRequest, child: string): unknown {
		if (request.method === "hello") return { child };
		if (request.key === undefined) throw new Error("missing key");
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
	/** The child identity the root holds for this token. */
	hello(): Promise<{ child: string }>;
	get(key: string): Promise<unknown>;
	set(key: string, value: unknown): Promise<void>;
	/** Adds to a counter and returns the new total. */
	add(key: string, amount: number): Promise<number>;
}

/**
 * One request over its own connection. Rejects with the service's refusal, when the connection ends or fails before a
 * whole answer, and when no answer came within `timeoutMs` of the call, however the connection behaves meanwhile.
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
			if (end < 0) {
				if (Buffer.byteLength(buffer) > MAX_REQUEST_BYTES) fail("tree: malformed response");
				return;
			}
			let response: unknown;
			try {
				response = JSON.parse(buffer.slice(0, end));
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
		hello: async () => (await call("hello")) as { child: string },
		get: (key) => call("get", key),
		set: async (key, value) => {
			await call("set", key, value);
		},
		add: async (key, amount) => (await call("add", key, amount)) as number,
	};
}

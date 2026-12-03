// A stand-in for a subagent until P8: a second node process with its own capability tokens and a session-tree client.
// The tree service is P2c's `state/tree.ts`, so this file defines the client interface and wire format it will be
// held to, plus a minimal in-memory server for the fixture's own test. The wire is JSON lines over a unix socket,
// one request per connection. Every request carries a tree token, and the server maps each token to one child.
//
// Run as a program (`node fake-child.ts`), it reads commands from stdin and answers on stdout, one JSON line each,
// using IKEDA_TREE_SOCKET, IKEDA_TREE_TOKEN, and IKEDA_BROKER_TOKEN from its environment.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

export const TreeRequest = Type.Object(
	{
		id: Type.Integer(),
		token: Type.String(),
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

/** What a child (and `fake-child`) may ask the root's tree service. */
export interface TreeClient {
	/** The child identity the server holds for this token. */
	hello(): Promise<{ child: string }>;
	get(key: string): Promise<unknown>;
	set(key: string, value: unknown): Promise<void>;
	/** Adds to a numeric value (budgets, counts) and returns the new total. */
	add(key: string, amount: number): Promise<number>;
}

export function createTreeClient(socketPath: string, token: string): TreeClient {
	let nextId = 1;
	const call = (method: TreeRequest["method"], key?: string, value?: unknown) =>
		treeCall(socketPath, {
			id: nextId++,
			token,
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

function treeCall(socketPath: string, request: TreeRequest): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(socketPath);
		let buffer = "";
		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			const end = buffer.indexOf("\n");
			if (end < 0) return;
			socket.end();
			const response = JSON.parse(buffer.slice(0, end)) as unknown;
			if (!Value.Check(TreeResponse, response)) return reject(new Error("tree: malformed response"));
			if (response.ok) resolve(response.result);
			else reject(new Error(response.error));
		});
		socket.on("error", reject);
	});
}

export interface TreeServerRecord {
	child: string | null;
	method: string;
	key?: string;
	refused?: string;
}

/** The minimal in-memory tree service for fixture tests. P2c replaces it with `state/tree.ts`. */
export interface TreeServer {
	readonly socketPath: string;
	readonly state: Map<string, unknown>;
	readonly requests: TreeServerRecord[];
	/** Issues a fresh token bound to `child`. */
	issue(child: string): string;
	close(): Promise<void>;
}

export async function startTreeServer(socketPath: string): Promise<TreeServer> {
	const state = new Map<string, unknown>();
	const tokens = new Map<string, string>();
	const requests: TreeServerRecord[] = [];

	const answer = (raw: string): TreeResponse => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			requests.push({ child: null, method: "?", refused: "not json" });
			return { id: 0, ok: false, error: "not json" };
		}
		if (!Value.Check(TreeRequest, parsed)) {
			requests.push({ child: null, method: "?", refused: "malformed" });
			return { id: 0, ok: false, error: "malformed request" };
		}
		const request = parsed;
		const child = tokens.get(request.token) ?? null;
		const record: TreeServerRecord = { child, method: request.method, ...(request.key ? { key: request.key } : {}) };
		requests.push(record);
		if (!child) {
			record.refused = "unknown token";
			return { id: request.id, ok: false, error: "unknown token" };
		}
		if (request.method === "hello") return { id: request.id, ok: true, result: { child } };
		if (request.key === undefined) return { id: request.id, ok: false, error: "missing key" };
		if (request.method === "get") return { id: request.id, ok: true, result: state.get(request.key) ?? null };
		if (request.method === "set") {
			state.set(request.key, request.value);
			return { id: request.id, ok: true, result: null };
		}
		const current = state.get(request.key) ?? 0;
		if (typeof current !== "number" || typeof request.value !== "number") {
			return { id: request.id, ok: false, error: "add needs numbers" };
		}
		state.set(request.key, current + request.value);
		return { id: request.id, ok: true, result: current + request.value };
	};

	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		let buffer = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			const end = buffer.indexOf("\n");
			if (end < 0) return;
			socket.end(`${JSON.stringify(answer(buffer.slice(0, end)))}\n`);
		});
		socket.on("error", () => socket.destroy());
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, resolve);
	});

	return {
		socketPath,
		state,
		requests,
		issue: (child) => {
			const token = randomBytes(24).toString("hex");
			tokens.set(token, child);
			return token;
		},
		close: () =>
			new Promise<void>((resolve) => {
				for (const socket of sockets) socket.destroy();
				server.close(() => {
					rmSync(socketPath, { force: true });
					resolve();
				});
			}),
	};
}

/** A command to the fake child. `token` overrides the child's own tree token for one request. */
export type ChildCommand =
	| { op: "identity" }
	| { op: "tree"; method: TreeRequest["method"]; key?: string; value?: unknown; token?: string };

export type ChildReply = { ok: true; result: unknown } | { ok: false; error: string };

export interface FakeChild {
	readonly pid: number;
	readonly treeToken: string;
	readonly brokerToken: string;
	send(command: ChildCommand): Promise<ChildReply>;
	/** The child's tree client, run in the child process. */
	readonly tree: TreeClient;
	kill(): Promise<void>;
}

export interface FakeChildOptions {
	/** Tree service socket the child talks to. */
	socketPath: string;
	/** The child's tree token, as issued by the root's tree service. */
	treeToken: string;
	/** The child's broker capability token. Default: a fresh random one. */
	brokerToken?: string;
	/** Environment for the child. Default: PATH only, so no host secret reaches it. */
	env?: NodeJS.ProcessEnv;
}

const SELF = fileURLToPath(import.meta.url);

export function startFakeChild(options: FakeChildOptions): Promise<FakeChild> {
	const brokerToken = options.brokerToken ?? randomBytes(24).toString("hex");
	const child: ChildProcessWithoutNullStreams = spawn(process.execPath, [SELF], {
		env: {
			...(options.env ?? { PATH: process.env.PATH }),
			IKEDA_TREE_SOCKET: options.socketPath,
			IKEDA_TREE_TOKEN: options.treeToken,
			IKEDA_BROKER_TOKEN: brokerToken,
		},
		stdio: ["pipe", "pipe", "pipe"],
	});
	const waiting: Array<(reply: ChildReply) => void> = [];
	let stdout = "";
	let stderr = "";
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
	});
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		stdout += chunk;
		for (let end = stdout.indexOf("\n"); end >= 0; end = stdout.indexOf("\n")) {
			const line = stdout.slice(0, end);
			stdout = stdout.slice(end + 1);
			waiting.shift()?.(JSON.parse(line) as ChildReply);
		}
	});
	const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
	const send = (command: ChildCommand) =>
		new Promise<ChildReply>((resolve, reject) => {
			if (child.exitCode !== null) return reject(new Error(`fake-child exited: ${stderr}`));
			waiting.push(resolve);
			child.stdin.write(`${JSON.stringify(command)}\n`);
		});
	const unwrap = async (command: ChildCommand) => {
		const reply = await send(command);
		if (!reply.ok) throw new Error(reply.error);
		return reply.result;
	};
	return new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("spawn", () =>
			resolve({
				pid: child.pid ?? -1,
				treeToken: options.treeToken,
				brokerToken,
				send,
				tree: {
					hello: async () => (await unwrap({ op: "tree", method: "hello" })) as { child: string },
					get: (key) => unwrap({ op: "tree", method: "get", key }),
					set: async (key, value) => {
						await unwrap({ op: "tree", method: "set", key, value });
					},
					add: async (key, amount) => (await unwrap({ op: "tree", method: "add", key, value: amount })) as number,
				},
				kill: async () => {
					child.stdin.end();
					if (child.exitCode === null) child.kill();
					await exited;
				},
			}),
		);
	});
}

// The child side: one command per stdin line, one reply per stdout line, in order.
async function childMain(): Promise<void> {
	const socketPath = process.env.IKEDA_TREE_SOCKET ?? "";
	const ownToken = process.env.IKEDA_TREE_TOKEN ?? "";
	let nextId = 1;
	let buffer = "";
	let chain = Promise.resolve();
	const handle = async (command: ChildCommand): Promise<ChildReply> => {
		if (command.op === "identity") {
			return {
				ok: true,
				result: {
					pid: process.pid,
					treeToken: ownToken,
					brokerToken: process.env.IKEDA_BROKER_TOKEN ?? "",
				},
			};
		}
		const request: TreeRequest = {
			id: nextId++,
			token: command.token ?? ownToken,
			method: command.method,
			...(command.key === undefined ? {} : { key: command.key }),
			...(command.value === undefined ? {} : { value: command.value }),
		};
		try {
			return { ok: true, result: await treeCall(socketPath, request) };
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
	};
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk: string) => {
		buffer += chunk;
		for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
			const command = JSON.parse(buffer.slice(0, end)) as ChildCommand;
			buffer = buffer.slice(end + 1);
			chain = chain.then(async () => {
				process.stdout.write(`${JSON.stringify(await handle(command))}\n`);
			});
		}
	});
}

if (process.argv[1] === SELF) await childMain();

// A stand-in for a subagent until P8: a second node process with its own capability tokens, a client of the root's
// session-tree service (`src/state/tree.ts`, P2c). The wire format and the client are the service's own, so the
// fixture is held to the real thing.
//
// Run as a program (`node fake-child.ts`), it reads commands from stdin and answers on stdout, one JSON line each,
// using IKEDA_TREE_SOCKET, IKEDA_TREE_TOKEN, and IKEDA_BROKER_TOKEN from its environment. Every request carries its
// own pid unless a command names another.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { type RootHello, type TreeClient, type TreeRequest, treeCall } from "../../src/state/tree.ts";

/** A command to the fake child. `token` and `pid` override the child's own for one request. */
export type ChildCommand =
	| { op: "identity" }
	| { op: "tree"; method: TreeRequest["method"]; key?: string; value?: unknown; token?: string; pid?: number };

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
					hello: async () => (await unwrap({ op: "tree", method: "hello" })) as RootHello,
					get: (key) => unwrap({ op: "tree", method: "get", key }),
					set: async (key, value) => {
						await unwrap({ op: "tree", method: "set", key, value });
					},
					add: async (key, amount) => (await unwrap({ op: "tree", method: "add", key, value: amount })) as number,
					chargeIfWithin: async (charges) =>
						(await unwrap({ op: "tree", method: "chargeIfWithin", value: charges })) as string[],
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
			pid: command.pid ?? process.pid,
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

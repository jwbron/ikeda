// The session-tree service over its unix socket (docs/plan.md P2c, G-2c.1), with fake-child standing in for child pi
// processes: a token works only from the process it is attached to, and the state survives a restart of the service.
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nodeStateFs } from "../../src/state/files.ts";
import {
	createTreeClient,
	MAX_AUTHORITY_BYTES,
	MAX_CONNECTIONS,
	MAX_REQUEST_BYTES,
	MAX_RESPONSE_BYTES,
	ROOT_HELLO,
	TreeService,
	treeCall,
} from "../../src/state/tree.ts";
import { type FakeChild, startFakeChild } from "../fixtures/fake-child.ts";

const conformance = { tags: ["conformance"], timeout: 30_000 };

let dir: string;
const services: TreeService[] = [];
const children: FakeChild[] = [];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "ikeda-tree-"));
});
afterEach(async () => {
	for (const child of children.splice(0)) await child.kill();
	for (const service of services.splice(0)) await service.stop();
	rmSync(dir, { recursive: true, force: true });
});

const processAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

const startService = async (alive: (pid: number) => boolean = processAlive) => {
	const service = new TreeService({
		stateDir: dir,
		socketParent: dir,
		sessionId: "root-session",
		fs: nodeStateFs,
		alive,
		platform: process.platform,
	});
	await service.start();
	services.push(service);
	return service;
};

const child = async (service: TreeService, name: string, attach = true) => {
	const token = service.issue(name);
	const started = await startFakeChild({ socketPath: service.socketPath, treeToken: token });
	if (attach) service.attach(token, started.pid);
	children.push(started);
	return started;
};

describe("tree tokens", () => {
	it("serve the child they are attached to", conformance, async () => {
		const service = await startService();
		const a = await child(service, "child-a");
		expect(await a.tree.hello()).toEqual(ROOT_HELLO);
		expect(await a.tree.add("reverts", 1)).toBe(1);
	});

	it("are refused from the wrong process, the root's token included", conformance, async () => {
		const service = await startService();
		const a = await child(service, "child-a");
		const b = await child(service, "child-b");
		// Child b presents a's token: the service sees b's pid.
		expect(await b.send({ op: "tree", method: "add", key: "reverts", value: 1, token: a.treeToken })).toEqual({
			ok: false,
			error: "the token belongs to another process",
		});
		// A token attached to the root's own process, presented by a child.
		const rootToken = service.issue("root");
		service.attach(rootToken, process.pid);
		expect(await b.send({ op: "tree", method: "hello", token: rootToken })).toEqual({
			ok: false,
			error: "the token belongs to another process",
		});
		expect(service.snapshot().reverts).toBe(0);
	});

	it("are refused before they are attached to a process", conformance, async () => {
		const service = await startService();
		const a = await child(service, "child-a", false);
		expect(await a.send({ op: "tree", method: "hello" })).toMatchObject({
			ok: false,
			error: expect.stringMatching(/not attached/),
		});
	});

	it("are refused for a process that is gone", conformance, async () => {
		const service = await startService();
		const a = await child(service, "child-a");
		const pid = a.pid;
		await a.kill();
		const client = createTreeClient(service.socketPath, a.treeToken, pid);
		await expect(client.hello()).rejects.toThrow("the token's process is gone");
	});
});

describe("tree state", () => {
	it("survives a restart of the root's service, with the children's tokens", conformance, async () => {
		const first = await startService();
		const a = await child(first, "child-a");
		await a.tree.add("budgets.sessionBytes", 4096);
		await a.tree.set("privateData", true);
		await a.tree.set("firstContact.example.com", "allowed");
		await first.stop();
		services.splice(services.indexOf(first), 1);
		await expect(a.tree.hello()).rejects.toThrow();

		const second = await startService();
		expect(await a.tree.get("budgets.sessionBytes")).toBe(4096);
		expect(await a.tree.get("privateData")).toBe(true);
		expect(await a.tree.add("budgets.sessionBytes", 4)).toBe(4100);
		expect(second.snapshot().firstContact).toEqual({ "example.com": "allowed" });
	});

	it("is persisted to a mode 0600 record in a mode 0700 directory, without tokens", async () => {
		const service = await startService();
		const a = await child(service, "child-a");
		await a.tree.add("escalations.judge", 1);
		const record = statSync(service.recordPath);
		expect(record.mode & 0o777).toBe(0o600);
		expect(statSync(join(dir, "sessions")).mode & 0o777).toBe(0o700);
		expect(statSync(join(dir, "ikeda-tree-root-session")).mode & 0o777).toBe(0o700);
		expect(lstatSync(service.socketPath).isSocket()).toBe(true);
		expect(readFileSync(service.recordPath, "utf8")).not.toContain(a.treeToken);
	});

	it("refuses changes that would hand budget back or clear what the tree has seen", conformance, async () => {
		const service = await startService();
		const a = await child(service, "child-a");
		await a.tree.add("budgets.sessionBytes", 10);
		await a.tree.set("privateData", true);
		await expect(a.tree.add("budgets.sessionBytes", -10)).rejects.toThrow(/positive/);
		await expect(a.tree.set("privateData", false)).rejects.toThrow(/only turns on/);
		await expect(a.tree.set("budgets.sessionBytes", 0)).rejects.toThrow(/cannot be set/);
		expect(service.snapshot()).toMatchObject({ budgets: { sessionBytes: 10 }, privateData: true });
	});

	it("refuses a socket directory planted as a symlink or with a wider mode", async () => {
		const elsewhere = join(dir, "elsewhere");
		mkdirSync(elsewhere, { mode: 0o700 });
		symlinkSync(elsewhere, join(dir, "ikeda-tree-root-session"));
		await expect(startService()).rejects.toThrow(/not a mode 0700 directory/);
		rmSync(join(dir, "ikeda-tree-root-session"));
		mkdirSync(join(dir, "ikeda-tree-root-session"), { mode: 0o755 });
		await expect(startService()).rejects.toThrow(/not a mode 0700 directory/);
	});

	it("removes its socket at stop and keeps the record", async () => {
		const service = await startService();
		await service.stop();
		services.splice(services.indexOf(service), 1);
		expect(() => lstatSync(service.socketPath)).toThrow();
		expect(statSync(service.recordPath).isFile()).toBe(true);
	});
});

/** Writes `payload` on one connection and returns everything the service sent before it closed the connection. */
function exchange(socketPath: string, payload: string | Buffer): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(socketPath);
		let received = "";
		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(payload));
		socket.on("data", (chunk: string) => {
			received += chunk;
		});
		socket.on("close", () => resolve(received));
		socket.on("error", (error: NodeJS.ErrnoException) => {
			if (error.code !== "EPIPE" && error.code !== "ECONNRESET") reject(error);
		});
	});
}

/** A token attached to this test process, and an `add reverts 1` request line carrying it. */
const ownRequest = (service: TreeService, padding = 0) => {
	const token = service.issue("self");
	service.attach(token, process.pid);
	const line = JSON.stringify({ id: 1, token, pid: process.pid, method: "add", key: "reverts", value: 1 });
	return `${line}${" ".repeat(padding)}\n`;
};

describe("tree connections", () => {
	it("refuse a request line over the limit, even once its newline arrived", conformance, async () => {
		const service = await startService();
		const fits = ownRequest(service, 1000);
		expect(JSON.parse(await exchange(service.socketPath, fits))).toMatchObject({ ok: true, result: 1 });
		const over = ownRequest(service, MAX_REQUEST_BYTES);
		expect(Buffer.byteLength(over)).toBeGreaterThan(MAX_REQUEST_BYTES);
		expect(await exchange(service.socketPath, over)).toBe("");
		expect(service.snapshot().reverts).toBe(1);
	});

	it("bound a refusal's answer to MAX_RESPONSE_BYTES too, however its reason grows", conformance, async () => {
		const service = await startService();
		const token = service.issue("self");
		service.attach(token, process.pid);
		// Each byte that is not UTF-8 reads as U+FFFD, three bytes, so a key within the request limit makes a refusal
		// ("unknown key <key>") about three times as long, well past the answer limit.
		const head = Buffer.from(JSON.stringify({ id: 7, token, pid: process.pid, method: "get" }).slice(0, -1));
		const key = Buffer.concat([Buffer.from(',"key":"'), Buffer.alloc(60_000, 0x80), Buffer.from('"}\n')]);
		const request = Buffer.concat([head, key]);
		expect(request.length).toBeLessThan(MAX_REQUEST_BYTES);
		const answer = await exchange(service.socketPath, request);
		expect(answer.endsWith("\n")).toBe(true);
		expect(Buffer.byteLength(answer) - 1).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
		expect(JSON.parse(answer)).toEqual({ id: 7, ok: false, error: `the answer is over ${MAX_RESPONSE_BYTES} bytes` });
		// A short refusal still comes through whole.
		const client = createTreeClient(service.socketPath, token, process.pid);
		await expect(client.get("no.such.key")).rejects.toThrow("unknown key no.such.key");
	});

	it("serve only the first of two requests sent on one connection", conformance, async () => {
		const service = await startService();
		const line = ownRequest(service);
		const answer = await exchange(service.socketPath, `${line}${line}`);
		expect(
			answer
				.split("\n")
				.filter(Boolean)
				.map((text) => JSON.parse(text)),
		).toEqual([{ id: 1, ok: true, result: 1 }]);
		expect(service.snapshot().reverts).toBe(1);
	});

	it("hold at most MAX_CONNECTIONS at once", async () => {
		const service = await startService();
		const held: Socket[] = [];
		try {
			for (let i = 0; i < MAX_CONNECTIONS; i++) {
				const socket = createConnection(service.socketPath);
				await new Promise<void>((resolve, reject) => {
					socket.once("connect", resolve);
					socket.once("error", reject);
				});
				held.push(socket);
			}
			// Let the service accept every one before the next arrives.
			await new Promise((resolve) => setTimeout(resolve, 50));
			// The service drops a connection past the cap at once: it closes with no answer.
			expect(await exchange(service.socketPath, ownRequest(service))).toBe("");
			for (const socket of held.splice(0)) socket.destroy();
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(JSON.parse(await exchange(service.socketPath, ownRequest(service)))).toMatchObject({ ok: true });
		} finally {
			for (const socket of held) socket.destroy();
		}
	});
});

describe("the tree client", () => {
	it("says hello only to the root's tree service, and rejects any other responder", conformance, async () => {
		const service = await startService();
		const token = service.issue("self");
		service.attach(token, process.pid);
		expect(await createTreeClient(service.socketPath, token, process.pid).hello()).toEqual(ROOT_HELLO);
		// A caller-owned responder that answers every request with success, but not as the root does.
		for (const result of [{ child: "self" }, { role: "ikeda-root", version: 2 }, { ...ROOT_HELLO, extra: 1 }, null]) {
			const path = join(dir, "impostor.sock");
			const impostor = createServer((socket) => {
				socket.once("data", () => socket.end(`${JSON.stringify({ id: 1, ok: true, result })}\n`));
			});
			await new Promise<void>((resolve) => impostor.listen(path, resolve));
			try {
				await expect(createTreeClient(path, token, process.pid).hello()).rejects.toThrow(
					"tree: the responder is not ikeda's root tree service",
				);
			} finally {
				await new Promise<void>((resolve) => impostor.close(() => resolve()));
			}
		}
	});

	it("rejects when the root stops while its request is in flight", conformance, async () => {
		let stopping: Promise<void> | undefined;
		let stopOnRequest = false;
		const service = await startService((pid) => {
			// The root stops between receiving the request and answering it.
			if (stopOnRequest) stopping = service.stop();
			return processAlive(pid);
		});
		const token = service.issue("self");
		service.attach(token, process.pid);
		stopOnRequest = true;
		const client = createTreeClient(service.socketPath, token, process.pid);
		await expect(client.hello()).rejects.toThrow("tree: the connection closed before an answer");
		await stopping;
		services.splice(services.indexOf(service), 1);
	});

	it("rejects when the connection closes before an answer, or none comes in time", conformance, async () => {
		const path = join(dir, "silent.sock");
		const sockets = new Set<Socket>();
		let closeOnData = true;
		const silent = createServer((socket) => {
			sockets.add(socket);
			socket.on("data", () => {
				if (closeOnData) socket.end();
			});
		});
		await new Promise<void>((resolve) => silent.listen(path, resolve));
		try {
			const request = { id: 1, token: "t", pid: process.pid, method: "hello" as const };
			await expect(treeCall(path, request)).rejects.toThrow("tree: the connection closed before an answer");
			closeOnData = false;
			const started = Date.now();
			await expect(treeCall(path, request, 200)).rejects.toThrow("tree: no answer");
			expect(Date.now() - started).toBeLessThan(2000);
		} finally {
			for (const socket of sockets) socket.destroy();
			await new Promise<void>((resolve) => silent.close(() => resolve()));
		}
	});

	it(
		"rejects an answer over MAX_RESPONSE_BYTES, also when its newline arrives with the rest",
		conformance,
		async () => {
			const path = join(dir, "big.sock");
			const sockets = new Set<Socket>();
			const big = JSON.stringify({ id: 1, ok: true, result: "x".repeat(MAX_RESPONSE_BYTES) });
			let split = true;
			const server = createServer((socket) => {
				sockets.add(socket);
				socket.once("data", () => {
					if (!split) {
						socket.write(`${big}\n`);
						return;
					}
					// Within the limit before the newline, then the rest and the newline in one chunk.
					socket.write(big.slice(0, MAX_RESPONSE_BYTES - 100));
					setTimeout(() => socket.write(`${big.slice(MAX_RESPONSE_BYTES - 100)}\n`), 50);
				});
			});
			await new Promise<void>((resolve) => server.listen(path, resolve));
			try {
				const request = { id: 1, token: "t", pid: process.pid, method: "hello" as const };
				await expect(treeCall(path, request)).rejects.toThrow("tree: the answer is too large");
				split = false;
				await expect(treeCall(path, request)).rejects.toThrow("tree: the answer is too large");
			} finally {
				for (const socket of sockets) socket.destroy();
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		},
	);

	it("reads the root's full typed text and answers in one answer, however much was recorded", conformance, async () => {
		const service = await startService();
		for (let i = 0; i < 40; i++) service.recordTyped(`${i} ${"\u0001".repeat(9000)}`);
		service.recordAskUserAnswers(
			Array.from({ length: 40 }, (_, i) => ({
				toolCallId: `call-${i}`,
				question: "\u0002".repeat(5000),
				answer: "\u0003".repeat(5000),
			})),
		);
		const token = service.issue("self");
		service.attach(token, process.pid);
		const client = createTreeClient(service.socketPath, token, process.pid);
		const typed = (await client.get("typedText")) as string[];
		const answers = (await client.get("askUserAnswers")) as unknown[];
		expect(typed.length).toBeGreaterThanOrEqual(5);
		expect(answers.length).toBeGreaterThanOrEqual(5);
		expect(typed).toEqual(service.snapshot().typedText);
		expect(answers).toEqual(service.snapshot().askUserAnswers);
		expect(Buffer.byteLength(JSON.stringify(typed))).toBeLessThanOrEqual(MAX_AUTHORITY_BYTES);
		expect(typed.at(-1)?.startsWith("39 ")).toBe(true);
	});
});

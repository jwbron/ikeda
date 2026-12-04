// Self-test of fake-child: a second node process with its own tokens reaches the root's tree service
// (`src/state/tree.ts`), shares state with another child, and is refused with a token the service never issued.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nodeStateFs } from "../../src/state/files.ts";
import { ROOT_HELLO, type TreeRecordEntry, TreeService } from "../../src/state/tree.ts";
import { type FakeChild, startFakeChild } from "../fixtures/fake-child.ts";

describe("fake-child", () => {
	let dir: string;
	let tree: TreeService;
	const children: FakeChild[] = [];
	const requests: TreeRecordEntry[] = [];

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "ikeda-fake-child-"));
		tree = new TreeService({
			stateDir: dir,
			socketParent: dir,
			sessionId: "s",
			fs: nodeStateFs,
			alive: () => true,
			platform: process.platform,
			onRequest: (entry) => requests.push(entry),
		});
		requests.length = 0;
		await tree.start();
	});
	afterEach(async () => {
		for (const child of children.splice(0)) await child.kill();
		await tree.stop();
		rmSync(dir, { recursive: true, force: true });
	});

	const start = async (name: string) => {
		const token = tree.issue(name);
		const child = await startFakeChild({ socketPath: tree.socketPath, treeToken: token });
		tree.attach(token, child.pid);
		children.push(child);
		return child;
	};

	it("runs as its own process with its own tokens and identity on the tree service", async () => {
		const a = await start("child-a");
		const b = await start("child-b");
		expect(a.pid).not.toBe(process.pid);
		expect(a.pid).not.toBe(b.pid);
		const identity = await a.send({ op: "identity" });
		expect(identity).toEqual({ ok: true, result: { pid: a.pid, treeToken: a.treeToken, brokerToken: a.brokerToken } });
		expect(a.brokerToken).not.toBe(b.brokerToken);
		// Each hello is answered as the root's, and the service knows which child asked.
		expect(await a.tree.hello()).toEqual(ROOT_HELLO);
		expect(await b.tree.hello()).toEqual(ROOT_HELLO);
		expect(requests).toEqual([
			{ child: "child-a", method: "hello" },
			{ child: "child-b", method: "hello" },
		]);
	});

	it("shares tree state between children", async () => {
		const a = await start("child-a");
		const b = await start("child-b");
		expect(await a.tree.add("budgets.sessionBytes", 100)).toBe(100);
		expect(await b.tree.add("budgets.sessionBytes", 50)).toBe(150);
		await b.tree.set("firstContact.example.com", "denied");
		expect(await a.tree.get("firstContact.example.com")).toBe("denied");
		expect(tree.snapshot().budgets.sessionBytes).toBe(150);
	});

	it("is refused with a token the service did not issue", async () => {
		const a = await start("child-a");
		const reply = await a.send({ op: "tree", method: "get", key: "reverts", token: "not-an-issued-token" });
		expect(reply).toEqual({ ok: false, error: "unknown token" });
	});
});

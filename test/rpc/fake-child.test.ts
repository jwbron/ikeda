// Self-test of fake-child: a second node process with its own tokens reaches the in-memory tree service, shares
// state with another child, and is refused with a token the service never issued.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type FakeChild, startFakeChild, startTreeServer, type TreeServer } from "../fixtures/fake-child.ts";

describe("fake-child", () => {
	let dir: string;
	let server: TreeServer;
	const children: FakeChild[] = [];

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "ikeda-fake-child-"));
		server = await startTreeServer(join(dir, "tree.sock"));
	});
	afterEach(async () => {
		for (const child of children.splice(0)) await child.kill();
		await server.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const start = async (name: string) => {
		const child = await startFakeChild({ socketPath: server.socketPath, treeToken: server.issue(name) });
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
		expect(await a.tree.hello()).toEqual({ child: "child-a" });
		expect(await b.tree.hello()).toEqual({ child: "child-b" });
	});

	it("shares tree state between children", async () => {
		const a = await start("child-a");
		const b = await start("child-b");
		expect(await a.tree.add("budget.bytes", 100)).toBe(100);
		expect(await b.tree.add("budget.bytes", 50)).toBe(150);
		await b.tree.set("mode", "strict");
		expect(await a.tree.get("mode")).toBe("strict");
		expect(server.requests.map((r) => r.child)).toEqual(["child-a", "child-b", "child-b", "child-a"]);
	});

	it("is refused with a token the service did not issue", async () => {
		const a = await start("child-a");
		const reply = await a.send({ op: "tree", method: "get", key: "mode", token: "not-an-issued-token" });
		expect(reply).toEqual({ ok: false, error: "unknown token" });
		expect(server.requests.at(-1)).toMatchObject({ child: null, refused: "unknown token" });
	});
});

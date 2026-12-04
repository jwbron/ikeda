// The broker channel's TLS listener (docs/plan.md P2c `broker/channel.ts`) from a host client, as srt's upstream leg
// reaches it: by name, verified against the per-install CA in the process's default trust, with the token checked.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { createServer as createHttpsServer, request } from "node:https";
import { isIP } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { caCertPath, caDir, caKeyPath, loadOrCreateCa } from "../../src/broker/ca.ts";
import { BrokerChannel, type ChannelRefusal } from "../../src/broker/channel.ts";
import { trustCa } from "../../src/broker/trust.ts";
import { makeLeaf, type Pem } from "../../src/broker/x509.ts";
import { nodeStateFs } from "../../src/state/files.ts";

const conformance = { tags: ["conformance"], timeout: 30_000 };

let dir: string;
let channel: BrokerChannel | undefined;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "ikeda-channel-"));
});
afterEach(async () => {
	await channel?.close();
	channel = undefined;
	rmSync(dir, { recursive: true, force: true });
});

interface Answer {
	status?: number;
	body?: string;
	error?: string;
}

/** A GET to 127.0.0.1:`port` naming `host` for SNI, the Host header, and the identity check. */
function get(
	port: number,
	host: string,
	path: string,
	headers: Record<string, string>,
	ca?: string[],
): Promise<Answer> {
	return new Promise((resolve) => {
		const req = request(
			{
				host: "127.0.0.1",
				port,
				path,
				// An IP literal is not a server name: node checks it against the leaf's iPAddress SANs instead.
				...(isIP(host) === 0 ? { servername: host } : {}),
				headers: { host: `${host}:${port}`, ...headers },
				...(ca ? { ca } : {}),
				agent: false,
			},
			(res) => {
				let body = "";
				res.setEncoding("utf8");
				res.on("data", (chunk: string) => {
					body += chunk;
				});
				res.on("end", () => resolve({ ...(res.statusCode ? { status: res.statusCode } : {}), body }));
			},
		);
		req.on("error", (error: NodeJS.ErrnoException) => resolve({ error: `${error.code}: ${error.message}` }));
		req.setTimeout(10_000, () => req.destroy(new Error("timeout")));
		req.end();
	});
}

const loadCa = () => loadOrCreateCa(dir, nodeStateFs, new Date(), userInfo().uid);

/** An https server with `leaf` that answers every request 200, and counts the requests that reached it. */
async function serveLeaf(leaf: Pem) {
	const served = { requests: 0 };
	const server = createHttpsServer({ cert: leaf.certPem, key: leaf.keyPem }, (_req, res) => {
		served.requests++;
		res.writeHead(200, { "content-type": "text/plain" });
		res.end("ok\n");
	});
	server.on("tlsClientError", () => undefined);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		served,
		port: (server.address() as { port: number }).port,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

const startChannel = async (refusals: ChannelRefusal[] = []) => {
	const ca = loadCa();
	channel = new BrokerChannel({ ca, now: Date.now, onRefused: (r) => refusals.push(r) });
	await channel.start();
	return { ca, channel };
};

describe("the broker channel", () => {
	it("keeps its CA key in a mode 0700 directory, mode 0600", async () => {
		await startChannel();
		expect(statSync(caKeyPath(dir)).mode & 0o777).toBe(0o600);
		expect(statSync(caCertPath(dir)).mode & 0o777).toBe(0o600);
		expect(statSync(join(dir, "broker-ca")).mode & 0o777).toBe(0o700);
	});

	it("refuses a broker-ca directory planted as a symlink or open to group, and writes nothing", conformance, () => {
		const elsewhere = join(dir, "elsewhere");
		mkdirSync(elsewhere, { mode: 0o700 });
		symlinkSync(elsewhere, caDir(dir));
		expect(loadCa).toThrow(/not a mode 0700 directory/);
		expect(existsSync(join(elsewhere, "ca.key"))).toBe(false);
		rmSync(caDir(dir));
		loadCa();
		chmodSync(caDir(dir), 0o770);
		expect(loadCa).toThrow(/not a mode 0700 directory/);
		expect(statSync(caDir(dir)).mode & 0o777).toBe(0o770);
	});

	it("refuses a broker-ca directory with mode 0700 plus the setgid bit, and writes nothing", conformance, () => {
		mkdirSync(caDir(dir), { mode: 0o700 });
		chmodSync(caDir(dir), 0o2700);
		expect(statSync(caDir(dir)).mode & 0o7777).toBe(0o2700);
		expect(loadCa).toThrow(/not a mode 0700 directory/);
		expect(existsSync(caKeyPath(dir))).toBe(false);
	});

	it("serves /health over TLS by name with this process's token", conformance, async () => {
		const { ca, channel } = await startChannel();
		const answer = await get(
			channel.port,
			"channel.ikeda.internal",
			"/health",
			{ authorization: `Bearer ${channel.token}` },
			[ca.certPem],
		);
		expect(answer).toEqual({ status: 200, body: "ok\n" });
	});

	it("refuses a wrong token and a name not its own, and reports both without the token", conformance, async () => {
		const refusals: ChannelRefusal[] = [];
		const { ca, channel } = await startChannel(refusals);
		const wrong = await get(
			channel.port,
			"channel.ikeda.internal",
			"/health",
			{ authorization: `Bearer ${"0".repeat(64)}` },
			[ca.certPem],
		);
		expect(wrong.status).toBe(403);
		const other = await get(
			channel.port,
			"tree.ikeda.internal",
			"/health",
			{ authorization: `Bearer ${channel.token}` },
			[ca.certPem],
		);
		expect(other.status).toBe(421);
		expect(refusals).toEqual([
			{ host: "channel.ikeda.internal", path: "/health", method: "GET", reason: "wrong token" },
			{ host: "tree.ikeda.internal", path: "/health", method: "GET", reason: "unknown name" },
		]);
		expect(JSON.stringify(refusals)).not.toContain(channel.token);
	});

	it(
		"hands a broker only requests to its name whose token passed, and keeps /health its own",
		conformance,
		async () => {
			const refusals: ChannelRefusal[] = [];
			const ca = loadCa();
			const seen: string[] = [];
			channel = new BrokerChannel({
				ca,
				now: Date.now,
				onRefused: (r) => refusals.push(r),
				handlers: {
					git: (req, res) => {
						seen.push(req.url ?? "");
						res.writeHead(200, { "content-type": "text/plain" });
						res.end("git\n");
					},
				},
			});
			await channel.start();
			const auth = { authorization: `Bearer ${channel.token}` };
			expect(await get(channel.port, "git.ikeda.internal", "/x", auth, [ca.certPem])).toEqual({
				status: 200,
				body: "git\n",
			});
			expect(await get(channel.port, "git.ikeda.internal", "/health", auth, [ca.certPem])).toEqual({
				status: 200,
				body: "ok\n",
			});
			const wrong = await get(channel.port, "git.ikeda.internal", "/x", { authorization: "Bearer 00" }, [ca.certPem]);
			expect(wrong.status).toBe(403);
			const none = await get(channel.port, "git.ikeda.internal", "/x", {}, [ca.certPem]);
			expect(none.status).toBe(403);
			expect((await get(channel.port, "gh.ikeda.internal", "/x", auth, [ca.certPem])).status).toBe(404);
			expect(seen).toEqual(["/x"]);
			expect(refusals.map((r) => r.reason)).toEqual(["wrong token", "wrong token", "not found"]);
		},
	);

	it("answers 500 when a broker throws", async () => {
		const ca = loadCa();
		channel = new BrokerChannel({
			ca,
			now: Date.now,
			handlers: {
				git: async () => {
					throw new Error("boom");
				},
			},
		});
		await channel.start();
		const answer = await get(channel.port, "git.ikeda.internal", "/x", { authorization: `Bearer ${channel.token}` }, [
			ca.certPem,
		]);
		expect(answer).toEqual({ status: 500, body: "ikeda broker: internal error\n" });
	});

	it("is a different capability in every channel", async () => {
		const { ca } = await startChannel();
		const second = new BrokerChannel({ ca, now: Date.now });
		await second.start();
		try {
			expect(second.token).not.toBe(channel?.token);
			const answer = await get(
				second.port,
				"channel.ikeda.internal",
				"/health",
				{ authorization: `Bearer ${channel?.token}` },
				[ca.certPem],
			);
			expect(answer.status).toBe(403);
		} finally {
			await second.close();
		}
	});

	it("is trusted through the process's default CA set once the CA is added", conformance, async () => {
		const { ca, channel } = await startChannel();
		trustCa(ca.certPem);
		const answer = await get(channel.port, "channel.ikeda.internal", "/health", {
			authorization: `Bearer ${channel.token}`,
		});
		expect(answer.status).toBe(200);
	});

	it("has a CA that vouches for a channel name, the control for the refusals below", conformance, async () => {
		const ca = loadCa();
		const server = await serveLeaf(makeLeaf(ca, ["channel.ikeda.internal"], { now: new Date(), days: 1 }));
		try {
			expect(await get(server.port, "channel.ikeda.internal", "/", {}, [ca.certPem])).toEqual({
				status: 200,
				body: "ok\n",
			});
			expect(server.served.requests).toBe(1);
		} finally {
			await server.close();
		}
	});

	it("has a CA that cannot vouch for a name outside ikeda.internal", conformance, async () => {
		const ca = loadCa();
		const server = await serveLeaf(makeLeaf(ca, ["example.com"], { now: new Date(), days: 1 }));
		try {
			const answer = await get(server.port, "example.com", "/", {}, [ca.certPem]);
			// The TLS library's wording for the name-constraint failure differs by build, so only the refusal is checked.
			expect(answer.status).toBeUndefined();
			expect(answer.error).toBeTruthy();
			expect(server.served.requests).toBe(0);
		} finally {
			await server.close();
		}
	});

	it("has a CA that cannot vouch for an IP address, even beside a channel name", conformance, async () => {
		// The leaf's channel name and its subject are inside the permitted name, so only the IP exclusion refuses it.
		const ca = loadCa();
		const server = await serveLeaf(makeLeaf(ca, ["channel.ikeda.internal", "127.0.0.1"], { now: new Date(), days: 1 }));
		try {
			for (const host of ["channel.ikeda.internal", "127.0.0.1"]) {
				const answer = await get(server.port, host, "/", {}, [ca.certPem]);
				expect(answer.status, host).toBeUndefined();
				expect(answer.error, host).toBeTruthy();
			}
			expect(server.served.requests).toBe(0);
		} finally {
			await server.close();
		}
	});
});

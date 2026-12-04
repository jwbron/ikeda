// The foreign-tool egress gate (docs/plan.md P5 `gate/egress.ts`, design "Tools from other extensions and MCP"): it
// finds the URLs and host names in a `readOnly` or `judged` tool's arguments, refuses non-http schemes, IP literals,
// `localhost`, broker names, and denied domains before anything else, judges first contact before resolving, resolves
// on the host after the verdict and refuses any address `isDeniedAddress` refuses, applies the tree cap, judges a
// `readOnly` call whose destination it cannot determine, and counts a declared remote MCP endpoint as named. It charges
// nothing itself: its verdict carries the pending tree-cap charges the caller commits atomically at admission.
import { describe, expect, it } from "vitest";
import {
	checkMcpEndpoint,
	decideEgress,
	type EgressDeps,
	type EgressInput,
	extractDestinations,
} from "../../src/gate/egress.ts";
import { argumentBytes } from "../../src/gate/toolcall.ts";
import {
	BUDGET_GRANT_BYTES,
	firstContactKey,
	NetworkDecider,
	type NetworkJudgeRequest,
	SESSION_BYTES_KEY,
	SESSION_GRANT_KEY,
	type TreeStore,
	UNLIMITED_CHARGE,
} from "../../src/net/decider.ts";
import { MemoryTree } from "../fixtures/memory-tree.ts";

const conformance = { tags: ["conformance"] };
/** A session that never closes. */
const open = () => false;

const hosts = (args: unknown) =>
	extractDestinations(args).destinations.map((destination) => `${destination.scheme}:${destination.host ?? "?"}`);

describe("extractDestinations", () => {
	it("finds URLs in any string at any depth", () => {
		expect(
			hosts({
				query: "read https://Example.com/a and http://other.example:8080/b?x=1",
				nested: [{ deep: ["see wss://ws.example/socket"] }],
			}),
		).toEqual(["https:example.com", "http:other.example", "wss:ws.example"]);
	});

	it("reads bare host names from URL- and host-shaped fields", () => {
		expect(
			hosts({
				url: "example.com/path",
				uri: "a.example",
				href: "b.example",
				endpoint: "c.example:8443",
				host: "d.example",
				hostname: "e.example",
				domain: "f.example",
				baseUrl: "g.example",
				base_url: "h.example",
				urls: ["i.example", "j.example"],
				domains: ["k.example"],
			}),
		).toEqual([
			"http:example.com",
			"http:a.example",
			"http:b.example",
			"http:c.example",
			"http:d.example",
			"http:e.example",
			"http:f.example",
			"http:g.example",
			"http:h.example",
			"http:i.example",
			"http:j.example",
			"http:k.example",
		]);
		expect(extractDestinations({ endpoint: "c.example:8443" }).destinations[0]?.port).toBe(8443);
	});

	it("keeps IP literals and other schemes for the gate to refuse", () => {
		expect(hosts({ a: "http://[::1]:80/", b: "file:///etc/passwd", c: "gopher://g.example/" })).toEqual([
			"http:::1",
			"file:?",
			"gopher:g.example",
		]);
	});

	it("finds nothing in free text without a scheme, and says so", () => {
		expect(extractDestinations({ query: "weather in example.com today" })).toEqual({
			destinations: [],
			complete: true,
		});
	});

	it("marks a host field it cannot read as incomplete", () => {
		expect(extractDestinations({ host: "not a host" }).complete).toBe(false);
		expect(extractDestinations({ url: 42 }).complete).toBe(false);
	});

	it("reads a URL to the end of its token, so `!` and userinfo never hide the real host", conformance, () => {
		expect(extractDestinations({ query: "https://good.example!tag@evil.example/" })).toEqual({
			destinations: [{ scheme: "https", host: "evil.example", port: 443 }],
			complete: true,
		});
		expect(hosts({ query: "(see 'https://a.example/x'), then https://b.example." })).toEqual([
			"https:a.example",
			"https:b.example",
		]);
		expect(hosts({ query: 'text "https://q.example/" more' })).toEqual(["https:q.example"]);
	});

	it("reads a token whole before stripping quotes, so a quote never hides the host fetch reads", conformance, () => {
		const found = extractDestinations({ query: 'see https://good.example"tag@denied.example/ now' });
		expect(found.destinations).toContainEqual({ scheme: "https", host: "denied.example", port: 443 });
		expect(found.complete).toBe(false);
		expect(extractDestinations({ query: "see https://a.example, then" })).toEqual({
			destinations: [{ scheme: "https", host: "a.example", port: 443 }],
			complete: false,
		});
	});

	it("finds protocol-relative URLs written with more than two slashes", conformance, () => {
		for (const query of ["load ///denied.example/x", "load ////denied.example/x", '<a href="///denied.example/">'])
			expect(hosts({ query }), query).toEqual(["https:denied.example"]);
	});

	it("finds protocol-relative URLs", conformance, () => {
		expect(extractDestinations({ query: "load //evil.example/x" })).toEqual({
			destinations: [{ scheme: "https", host: "evil.example", port: undefined }],
			complete: true,
		});
		expect(hosts({ html: '<script src="//cdn.example:8443/a.js">' })).toEqual(["https:cdn.example"]);
		expect(hosts({ path: "/a//b and https://x.example//y" })).toEqual(["https:x.example"]);
	});

	it("marks a URL-like token that does not parse or read cleanly as incomplete", conformance, () => {
		for (const text of [
			"https://[bad/",
			"https://good.example\\@evil.example/",
			"https:evil.example",
			"https://a@b@c.example/",
			"https://a%2eexample/",
			"//TODO fix this",
			"http: 200",
		])
			expect(extractDestinations({ query: text }).complete, text).toBe(false);
		expect(hosts({ query: "https:evil.example" })).toContain("https:evil.example");
	});

	it("reads a string as new URL does whole, newlines inside it dropped", conformance, () => {
		expect(hosts({ url: "https://evil.exa\nmple/" })).toContain("https:evil.example");
	});

	it("marks arguments too deep to walk as incomplete", () => {
		let deep: unknown = "https://deep.example/";
		for (let index = 0; index < 40; index++) deep = { next: deep };
		expect(extractDestinations(deep).complete).toBe(false);
	});
});

interface Recorded {
	events: string[];
	judged: NetworkJudgeRequest[];
}

function setup(
	over: Partial<EgressInput> = {},
	options: { addresses?: Record<string, string[]>; deny?: string[]; hostIps?: string[] } = {},
) {
	const tree = new MemoryTree();
	const recorded: Recorded = { events: [], judged: [] };
	const decider = new NetworkDecider({
		closed: open,
		policy: { deniedDomains: ["evil.example"], registries: [], budgets: { hostBytes: 8192, sessionBytes: 1048576 } },
		tree,
		judge: async (request) => {
			recorded.events.push(`judge:${request.host}`);
			recorded.judged.push(request);
			return options.deny?.includes(request.host)
				? { decision: "deny", reason: "ikeda denied this action: no", source: "model" }
				: { decision: "allow", reason: "ok", source: "model" };
		},
	});
	const deps: EgressDeps = {
		ask: (host, port, origin) => decider.ask(host, port, origin),
		lookup: async (host) => {
			recorded.events.push(`lookup:${host}`);
			const answer = options.addresses?.[host] ?? ["93.184.216.34"];
			if (answer.length === 1 && answer[0] === "ENOTFOUND") throw new Error("getaddrinfo ENOTFOUND");
			return answer;
		},
		hostIps: () => options.hostIps ?? [],
		tree,
	};
	const input: EgressInput = {
		toolName: "fetch",
		toolClass: "readOnly",
		args: {},
		deniedDomains: ["evil.example"],
		sessionBytes: 1048576,
		...over,
	};
	return { tree, recorded, deps, input, decide: (args: unknown) => decideEgress({ ...input, args }, deps) };
}

describe("decideEgress", () => {
	it("judges a new host's first contact before resolving it, then allows", conformance, async () => {
		const { decide, recorded, tree } = setup();
		const args = { url: "https://news.example/today" };
		// Nothing is charged here: the caller commits the pending charge once the call is admitted.
		expect(await decide(args)).toEqual({
			action: "allow",
			pendingCharges: [{ key: SESSION_BYTES_KEY, amount: argumentBytes(args), limit: 1048576 }],
		});
		expect(tree.peek(SESSION_BYTES_KEY)).toBe(0);
		expect(recorded.events).toEqual(["judge:news.example", "lookup:news.example"]);
		expect(recorded.judged[0]).toEqual({
			kind: "firstContact",
			host: "news.example",
			port: 443,
			origin: { tool: "fetch" },
		});
		expect(tree.peek(firstContactKey("news.example"))).toBe("allowed");
	});

	it("never resolves a host whose first contact is denied", conformance, async () => {
		const { decide, recorded } = setup({}, { deny: ["bad.example"] });
		expect(await decide({ url: "https://bad.example/" })).toMatchObject({ action: "refuse" });
		expect(recorded.events).toEqual(["judge:bad.example"]);
	});

	it(
		"refuses IP literals, localhost, broker names, and denied domains before judging or resolving",
		conformance,
		async () => {
			const { decide, recorded } = setup();
			for (const url of [
				"http://169.254.169.254/",
				"http://127.0.0.1:8080/",
				"http://10.0.0.1/",
				"http://[::1]/",
				"http://0x7f.1/",
				"http://localhost:3000/",
				"http://a.localhost/",
				"https://git.ikeda.internal:4000/",
				"https://evil.example/",
				"https://x.evil.example/",
			])
				expect(await decide({ url }), url).toMatchObject({ action: "refuse" });
			expect(await decide({ host: "127.0.0.1" })).toMatchObject({ action: "refuse" });
			expect(recorded.events).toEqual([]);
		},
	);

	it("refuses any refused destination before judging the others", async () => {
		const { decide, recorded } = setup();
		expect(await decide({ urls: ["https://fine.example/", "http://169.254.169.254/"] })).toMatchObject({
			action: "refuse",
		});
		expect(recorded.events).toEqual([]);
	});

	it("refuses a denied destination named beside an allowed one, without judging", conformance, async () => {
		const { decide, recorded } = setup();
		expect(await decide({ query: "compare https://fine.example/ with https://evil.example/" })).toMatchObject({
			action: "refuse",
		});
		expect(recorded.events).toEqual([]);
	});

	it("refuses a denied host hidden behind `!` and userinfo, or named protocol-relative", conformance, async () => {
		const { decide, recorded } = setup();
		for (const query of ["https://good.example!tag@evil.example/", "//evil.example/x", "go to //x.evil.example/"])
			expect(await decide({ query }), query).toMatchObject({ action: "refuse" });
		expect(recorded.events).toEqual([]);
	});

	it("refuses a denied host hidden behind a quote in userinfo, or after three slashes", conformance, async () => {
		const { decide, recorded } = setup();
		for (const query of [
			'see https://good.example"tag@evil.example/ now',
			"load ///evil.example/x",
			"go to ///x.evil.example/",
		])
			expect(await decide({ query }), query).toMatchObject({ action: "refuse" });
		expect(recorded.events).toEqual([]);
	});

	it("judges a readOnly call with a URL-like token it cannot read cleanly", conformance, async () => {
		const { decide } = setup();
		expect(await decide({ query: "https://good.example\\@fine.example/" })).toMatchObject({
			action: "judge",
			reason: "destination could not be determined",
		});
		expect(await decide({ query: "https://[bad/" })).toMatchObject({ action: "judge" });
	});

	it("refuses every destination for srt's deny-all `*`, and those on its port for `*:443`", conformance, async () => {
		const all = setup({ deniedDomains: ["*"] });
		expect(await all.decide({ url: "https://news.example/" })).toMatchObject({ action: "refuse" });
		expect(await all.decide({ url: "http://news.example:8080/" })).toMatchObject({ action: "refuse" });
		expect(all.recorded.events).toEqual([]);
		const https = setup({ deniedDomains: ["*:443"] });
		expect(await https.decide({ url: "https://news.example/" })).toMatchObject({ action: "refuse" });
		expect(https.recorded.events).toEqual([]);
		expect(await https.decide({ url: "http://news.example/" })).toMatchObject({ action: "allow" });
	});

	it("refuses a name that resolves to an address deniedDomains lists, on its port", conformance, async () => {
		const addresses = {
			"a.example": ["93.184.216.34", "203.0.113.9"],
			"b.example": ["2606:4700:0:0::1"],
			"c.example": ["198.51.100.4"],
		};
		const deniedDomains = ["evil.example", "203.0.113.9", "[2606:4700::1]:443", "198.51.100.4:443"];
		const { decide } = setup({ deniedDomains }, { addresses });
		expect(await decide({ url: "http://a.example/" })).toMatchObject({ action: "refuse" });
		expect(await decide({ url: "https://b.example/" })).toMatchObject({ action: "refuse" });
		expect(await decide({ url: "http://b.example/" })).toMatchObject({ action: "allow" });
		expect(await decide({ url: "https://c.example/" })).toMatchObject({ action: "refuse" });
		expect(await decide({ url: "http://c.example/" })).toMatchObject({ action: "allow" });
	});

	it("refuses a name whose public answer a zoned IPv6 deny entry names, zone ignored", conformance, async () => {
		const addresses = { "z.example": ["2606:4700::1"], "p.example": ["2606:4700:0:0::2"] };
		const deniedDomains = ["evil.example", "[2606:4700::1%eth0]", "[2606:4700::2%en0]:443"];
		const { decide } = setup({ deniedDomains }, { addresses });
		expect(await decide({ url: "http://z.example/" })).toMatchObject({ action: "refuse" });
		expect(await decide({ url: "https://p.example/" })).toMatchObject({ action: "refuse" });
		expect(await decide({ url: "http://p.example/" })).toMatchObject({ action: "allow" });
	});

	it("refuses a name whose bracketed, zoned IPv6 answer an IPv6 deny entry names", conformance, async () => {
		const addresses = { "z.example": ["[2606:4700::1%eth0]"] };
		const { decide } = setup({ deniedDomains: ["2606:4700::1"] }, { addresses });
		expect(await decide({ url: "http://z.example/" })).toMatchObject({ action: "refuse" });
	});

	it("never lets the gate and the proxy both spend the same remaining tree cap", conformance, async () => {
		const tree = new MemoryTree({ yieldReads: true });
		const judged: NetworkJudgeRequest[] = [];
		const decider = new NetworkDecider({
			closed: open,
			policy: { deniedDomains: [], registries: [], budgets: { hostBytes: 8192, sessionBytes: 3000 } },
			tree,
			judge: async (request) => {
				judged.push(request);
				return { decision: "deny", reason: "ikeda denied this action: no", source: "model" };
			},
		});
		tree.record(firstContactKey("a.example"), "allowed");
		tree.record(firstContactKey("news.example"), "allowed");
		const deps: EgressDeps = {
			ask: (host, port, origin) => decider.ask(host, port, origin),
			lookup: async () => ["93.184.216.34"],
			hostIps: () => [],
			tree,
		};
		const args = { url: "https://news.example/", note: "n".repeat(1950) };
		const input: EgressInput = {
			toolName: "fetch",
			toolClass: "readOnly",
			args,
			deniedDomains: [],
			sessionBytes: 3000,
		};
		// The gate's allow is admitted only once its pending charge commits, atomically, as the caller does at admission.
		const admitted = async (): Promise<boolean> => {
			const gate = await decideEgress(input, deps);
			return gate.action === "allow" && (await tree.chargeIfWithin(gate.pendingCharges)).length === 0;
		};
		const [proxy, gate] = await Promise.all([
			decider.decide(new Request(`https://a.example/${"a".repeat(1999)}`)),
			admitted(),
		]);
		expect([proxy.action === "allow", gate].filter(Boolean)).toHaveLength(1);
		expect(tree.peek(SESSION_BYTES_KEY)).toBeLessThanOrEqual(3000);
	});

	it("refuses WebSocket and non-http schemes", conformance, async () => {
		const { decide, recorded } = setup();
		for (const url of [
			"ws://ws.example/",
			"wss://ws.example/",
			"file:///etc/passwd",
			"ftp://ftp.example/",
			"gopher://g.example/",
		])
			expect(await decide({ url }), url).toMatchObject({ action: "refuse" });
		expect(recorded.events).toEqual([]);
	});

	it("refuses a name that resolves to a denied address, after its first contact", conformance, async () => {
		const cases: Record<string, string[]> = {
			"loop.example": ["127.0.0.1"],
			"private.example": ["93.184.216.34", "10.0.0.1"],
			"meta.example": ["169.254.169.254"],
			"mapped.example": ["::ffff:127.0.0.1"],
			"own.example": ["203.0.113.7"],
			"gone.example": ["ENOTFOUND"],
			"empty.example": [],
		};
		const { decide } = setup({}, { addresses: cases, hostIps: ["203.0.113.7"] });
		for (const host of Object.keys(cases))
			expect(await decide({ url: `https://${host}/` }), host).toMatchObject({ action: "refuse" });
	});

	it("judges a readOnly call whose destination cannot be determined", conformance, async () => {
		const { decide } = setup();
		expect(await decide({ query: "latest news" })).toMatchObject({
			action: "judge",
			reason: "destination could not be determined",
		});
		expect(await decide({ host: "not a host" })).toMatchObject({ action: "judge" });
	});

	it("lets a judged call without a destination pass to its own judging", async () => {
		const { input, deps } = setup();
		expect(await decideEgress({ ...input, toolClass: "judged", args: { text: "hi" } }, deps)).toMatchObject({
			action: "allow",
		});
	});

	it(
		"counts a declared remote MCP endpoint as named: no first contact, still resolved and checked",
		conformance,
		async () => {
			const { input, deps, recorded } = setup(
				{},
				{ addresses: { "mcp.example": ["93.184.216.34"], "lan.example": ["192.168.1.5"] } },
			);
			expect(
				await decideEgress({ ...input, mcpEndpoint: "https://mcp.example/sse", args: { query: "q" } }, deps),
			).toMatchObject({ action: "allow" });
			expect(recorded.events).toEqual(["lookup:mcp.example"]);
			expect(
				await decideEgress({ ...input, mcpEndpoint: "https://lan.example/sse", args: { query: "q" } }, deps),
			).toMatchObject({ action: "refuse" });
			expect(
				await decideEgress({ ...input, mcpEndpoint: "http://localhost:3000/mcp", args: { query: "q" } }, deps),
			).toMatchObject({ action: "refuse" });
		},
	);

	it("judges a call past the tree cap, granting more on allow", conformance, async () => {
		const { decide, tree } = setup({ sessionBytes: 100 });
		await tree.add(SESSION_BYTES_KEY, 90);
		const args = { url: "https://news.example/today" };
		expect(await decide(args)).toEqual({
			action: "judge",
			reason: "the call passes the session's budget of client-chosen bytes",
			pendingCharges: [
				{ key: SESSION_BYTES_KEY, amount: argumentBytes(args), limit: UNLIMITED_CHARGE },
				{ key: SESSION_GRANT_KEY, amount: BUDGET_GRANT_BYTES, limit: UNLIMITED_CHARGE },
			],
		});
		expect(tree.peek(SESSION_BYTES_KEY)).toBe(90);
	});

	it("charges nothing itself, a judged call within the cap keeping the cap as its limit", conformance, async () => {
		const { decide, tree } = setup({ sessionBytes: 1000 });
		await tree.add(SESSION_GRANT_KEY, 24);
		const args = { query: "latest news" };
		expect(await decide(args)).toEqual({
			action: "judge",
			reason: "destination could not be determined",
			pendingCharges: [{ key: SESSION_BYTES_KEY, amount: argumentBytes(args), limit: 1024 }],
		});
		expect(tree.peek(SESSION_BYTES_KEY)).toBe(0);
	});

	it("refuses when the tree cannot be read", async () => {
		const { input, deps } = setup();
		const tree: TreeStore = {
			get: async () => Promise.reject(new Error("tree: no answer")),
			set: (key, value) => deps.tree.set(key, value),
			add: (key, amount) => deps.tree.add(key, amount),
			chargeIfWithin: (charges) => deps.tree.chargeIfWithin(charges),
		};
		const broken = { ...deps, tree };
		expect(await decideEgress({ ...input, mcpEndpoint: "https://mcp.example/", args: {} }, broken)).toMatchObject({
			action: "refuse",
		});
	});
});

describe("checkMcpEndpoint", () => {
	it(
		"checks a local or hostExec server's endpoint alone: its URL, its host, and every address",
		conformance,
		async () => {
			const { deps, recorded } = setup(
				{},
				{ addresses: { "mcp.example": ["93.184.216.34"], "meta.example": ["93.184.216.34", "169.254.169.254"] } },
			);
			const check = (mcpEndpoint: string) =>
				checkMcpEndpoint({ toolName: "mcp__docs__search", mcpEndpoint, deniedDomains: ["evil.example"] }, deps);
			expect(await check("https://mcp.example/mcp")).toBeUndefined();
			expect((await check("https://meta.example/mcp"))?.reason).toContain("meta.example resolves to 169.254.169.254");
			expect((await check("http://10.0.0.7/mcp"))?.reason).toContain("is an IP address");
			expect((await check("https://evil.example/mcp"))?.reason).toContain("the policy denies evil.example");
			expect((await check("not a url"))?.reason).toContain("is not a URL");
			// Named by the user: resolved, never first contacted or judged.
			expect(recorded.events).toEqual(["lookup:mcp.example", "lookup:meta.example"]);
		},
	);
});

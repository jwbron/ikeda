// The network plane's decider (docs/plan.md P5 `net/decider.ts`, design "Network"): srt's ask callback judges first
// contact per exact host before any resolution and records it in the tree, and the request decider (`filterRequest`)
// refuses IP literals, `localhost`, dead broker names, WebSocket upgrades, and unshown bodies, judges every non-GET
// (HEAD included), every authenticated GET, and every URL over 2 KB, and lets unauthenticated GETs pass within the
// per-host and per-tree budgets of client-chosen bytes, checked and charged in one atomic tree step, judging past them
// and granting another 8 KB on a judged allow. Registries pass first contact like any host. Once the session closed it
// refuses everything, and the judge is shown the foreground command as it was when srt called.
import { describe, expect, it } from "vitest";
import { UNTRUSTED_FIELD_BYTES } from "../../src/judge/prompt.ts";
import {
	BUDGET_GRANT_BYTES,
	clientChosenBytes,
	firstContactKey,
	hostBytesKey,
	hostGrantKey,
	MAX_JUDGED_BODY_BYTES,
	NetworkDecider,
	type NetworkDeciderDeps,
	type NetworkJudgeRequest,
	type NetworkPolicy,
	type NetworkVerdict,
	SESSION_BYTES_KEY,
	SESSION_GRANT_KEY,
	type TreeStore,
} from "../../src/net/decider.ts";
import { addKey, type BudgetCharge, emptyTreeState, readKey, setKey, TreeService } from "../../src/state/tree.ts";
import { MemoryTree } from "../fixtures/memory-tree.ts";

const conformance = { tags: ["conformance"] };
/** A session that never closes. */
const open = () => false;

const allow: NetworkVerdict = { decision: "allow", reason: "fine", source: "model" };
const deny: NetworkVerdict = { decision: "deny", reason: "ikeda denied this action: no", source: "model" };
const unavailable: NetworkVerdict = { decision: "deny", reason: "judge unavailable", source: "unavailable" };

const policy: NetworkPolicy = {
	deniedDomains: ["evil.example", "*.blocked.example"],
	registries: ["registry.npmjs.org"],
	budgets: { hostBytes: 8192, sessionBytes: 1048576 },
};

function setup(over: Partial<NetworkDeciderDeps> = {}, verdicts: NetworkVerdict[] = []) {
	const tree = new MemoryTree();
	const calls: NetworkJudgeRequest[] = [];
	const judge = async (request: NetworkJudgeRequest) => {
		calls.push(request);
		return verdicts.shift() ?? allow;
	};
	const decider = new NetworkDecider({ policy, tree, judge, closed: open, ...over });
	return { tree, calls, decider };
}

const get = (url: string, headers: Record<string, string> = {}) => new Request(url, { method: "GET", headers });
const post = (url: string, body: string, headers: Record<string, string> = {}) =>
	new Request(url, { method: "POST", body, headers });

/** Records `host` as allowed in the tree, as an earlier ask callback did. */
const seen = (tree: MemoryTree, host: string) => tree.record(firstContactKey(host), "allowed");

describe("the ask callback", () => {
	it("refuses empty and invalid hosts, IP literals, and localhost names without judging", conformance, async () => {
		const { decider, calls, tree } = setup();
		for (const host of [
			"",
			"a b",
			"127.0.0.1",
			"0x7f.1",
			"2130706433",
			"[::1]",
			"::1",
			"::ffff:7f00:1",
			"[::ffff:127.0.0.1]",
			"10.0.0.1",
			"169.254.169.254",
			"localhost",
			"LOCALHOST.",
			"a.localhost",
			"foo.localhost.",
		]) {
			const answer = await decider.ask(host, 443);
			expect(answer, host).toMatchObject({ allow: false });
		}
		expect(calls).toEqual([]);
		expect(tree.state).toEqual(emptyTreeState());
	});

	it("refuses denied domains and their subdomains without judging", conformance, async () => {
		const { decider, calls } = setup();
		for (const host of ["evil.example", "a.evil.example", "blocked.example", "x.blocked.example"])
			expect(await decider.ask(host, 443), host).toMatchObject({ allow: false });
		expect(calls).toEqual([]);
	});

	it(
		"allows a live broker listener without judging and refuses any other ikeda.internal name",
		conformance,
		async () => {
			const live = { hosts: ["git.ikeda.internal"], listeners: ["git.ikeda.internal:4000"] };
			const brokers = { hosts: () => live.hosts, listeners: () => live.listeners };
			const { decider, calls } = setup({ brokers });
			expect(await decider.ask("git.ikeda.internal", 4000)).toBe(true);
			expect(await decider.ask("GIT.ikeda.internal.", 4000)).toBe(true);
			expect(await decider.ask("git.ikeda.internal", 4001)).toMatchObject({ allow: false });
			expect(await decider.ask("gh.ikeda.internal", 4000)).toMatchObject({ allow: false });
			expect(await decider.ask("ikeda.internal", 4000)).toMatchObject({ allow: false });
			live.hosts = [];
			live.listeners = [];
			expect(await decider.ask("git.ikeda.internal", 4000)).toMatchObject({ allow: false });
			expect(calls).toEqual([]);
		},
	);

	it("judges first contact once, records the allow, and never judges the host again", conformance, async () => {
		const { decider, calls, tree } = setup({ activeCommand: () => "curl https://example.com/" });
		expect(await decider.ask("Example.com.", 443)).toBe(true);
		expect(await decider.ask("example.com", 443)).toBe(true);
		expect(calls).toEqual([
			{ kind: "firstContact", host: "example.com", port: 443, origin: { command: "curl https://example.com/" } },
		]);
		expect(tree.peek(firstContactKey("example.com"))).toBe("allowed");
	});

	it("judges a subdomain as its own first contact", conformance, async () => {
		const { decider, calls } = setup();
		await decider.ask("example.com", 443);
		await decider.ask("data.example.com", 443);
		expect(calls.map((call) => call.host)).toEqual(["example.com", "data.example.com"]);
	});

	it("records a model deny and refuses the host again without judging", conformance, async () => {
		const { decider, calls, tree } = setup({}, [deny]);
		expect(await decider.ask("example.com", 443)).toEqual({ allow: false, reason: deny.reason });
		expect(await decider.ask("example.com", 443)).toMatchObject({ allow: false });
		expect(calls).toHaveLength(1);
		expect(tree.peek(firstContactKey("example.com"))).toBe("denied");
	});

	it("does not record an unavailable judge, so the host is judged again", async () => {
		const { decider, calls, tree } = setup({}, [unavailable, allow]);
		expect(await decider.ask("example.com", 443)).toMatchObject({ allow: false });
		expect(tree.peek(firstContactKey("example.com"))).toBeNull();
		expect(await decider.ask("example.com", 443)).toBe(true);
		expect(calls).toHaveLength(2);
	});

	it("refuses without recording when the judge throws", async () => {
		const tree = new MemoryTree();
		const decider = new NetworkDecider({
			closed: open,
			policy,
			tree,
			judge: async () => {
				throw new Error("boom");
			},
		});
		expect(await decider.ask("example.com", 443)).toMatchObject({ allow: false });
		expect(tree.state).toEqual(emptyTreeState());
	});

	it("follows a first contact another process recorded", conformance, async () => {
		const { decider, calls, tree } = setup();
		tree.record(firstContactKey("a.example"), "allowed");
		tree.record(firstContactKey("b.example"), "denied");
		expect(await decider.ask("a.example", 443)).toBe(true);
		expect(await decider.ask("b.example", 443)).toMatchObject({ allow: false });
		expect(calls).toEqual([]);
	});

	it("takes the recorded verdict when another process recorded first", async () => {
		const tree = new MemoryTree();
		const decider = new NetworkDecider({
			closed: open,
			policy,
			tree,
			judge: async () => {
				tree.record(firstContactKey("example.com"), "denied");
				return allow;
			},
		});
		expect(await decider.ask("example.com", 443)).toMatchObject({ allow: false });
	});

	it("refuses when the tree cannot be read", async () => {
		const tree = new MemoryTree();
		tree.get = async () => {
			throw new Error("tree: no answer");
		};
		const decider = new NetworkDecider({ closed: open, policy, tree, judge: async () => allow });
		expect(await decider.ask("example.com", 443)).toMatchObject({ allow: false });
	});

	it("coalesces concurrent first contacts with one host into one judge call", conformance, async () => {
		const tree = new MemoryTree();
		let release: (verdict: NetworkVerdict) => void = () => {};
		let judged = 0;
		const decider = new NetworkDecider({
			closed: open,
			policy,
			tree,
			judge: () => {
				judged++;
				return new Promise((resolve) => {
					release = resolve;
				});
			},
		});
		const first = decider.ask("example.com", 443);
		const second = decider.ask("EXAMPLE.com", 443);
		await new Promise((resolve) => setTimeout(resolve, 0));
		release(allow);
		expect(await Promise.all([first, second])).toEqual([true, true]);
		expect(judged).toBe(1);
	});
});

describe("clientChosenBytes", () => {
	it("counts subdomain labels beyond the last two, the path and query, every header, and the body", () => {
		const bytes = clientChosenBytes({
			host: "abc.def.example.com",
			target: "/path?q=1",
			headers: [
				["accept", "*/*"],
				["user-agent", "curl/8"],
				["x-data", "secret"],
				["cookie", "a=b"],
			],
			bodyBytes: 10,
		});
		expect(bytes).toBe(
			"abc.def".length +
				"/path?q=1".length +
				"accept".length +
				3 +
				"user-agent".length +
				6 +
				"x-data".length +
				6 +
				"cookie".length +
				3 +
				10,
		);
	});

	it("counts nothing for the framing headers whose values cannot carry data", () => {
		const headers: [string, string][] = [
			["content-length", "0"],
			["connection", "keep-alive"],
			["host", "Example.com:443"],
		];
		expect(clientChosenBytes({ host: "example.com", target: "/", headers, bodyBytes: 0 })).toBe(1);
		expect(
			clientChosenBytes({ host: "example.com", target: "/", headers: [["host", "other.example"]], bodyBytes: 0 }),
		).toBe(1 + "host".length + "other.example".length);
	});

	it("counts a short user-agent in full, with no free allowance, and a repeated header once per line", () => {
		expect(clientChosenBytes({ host: "example.com", target: "/", headers: [["user-agent", "x"]], bodyBytes: 0 })).toBe(
			1 + "user-agent".length + 1,
		);
		const repeated: [string, string][] = [
			["x-a", "1"],
			["x-a", "2"],
		];
		expect(clientChosenBytes({ host: "example.com", target: "/", headers: repeated, bodyBytes: 0 })).toBe(1 + 4 + 4);
	});
});

describe("the request decider", () => {
	it("refuses an unparseable URL, IP literals, localhost names, and denied domains", conformance, async () => {
		const { decider, calls } = setup();
		const fake = (url: string) => ({ method: "GET", url, headers: new Headers(), body: null });
		expect(await decider.decide(fake("not a url"))).toMatchObject({ action: "deny" });
		for (const url of [
			"http://127.0.0.1/",
			"http://10.0.0.1/",
			"http://169.254.169.254/latest/meta-data/",
			"http://[::1]/",
			"http://[::ffff:7f00:1]/",
			"http://0x7f.1/",
			"http://localhost/",
			"http://a.localhost./",
			"https://evil.example/",
			"https://x.blocked.example/",
		])
			expect(await decider.decide(get(url)), url).toMatchObject({ action: "deny" });
		expect(calls).toEqual([]);
	});

	it("passes a live broker listener over https without reading the body", conformance, async () => {
		const brokers = { hosts: () => ["git.ikeda.internal"], listeners: () => ["git.ikeda.internal:4000"] };
		const { decider, calls } = setup({ brokers });
		const request = post("https://git.ikeda.internal:4000/repo/git-receive-pack", "pack");
		expect(await decider.decide(request)).toEqual({ action: "allow" });
		expect(request.bodyUsed).toBe(false);
		expect(request.body?.locked).toBe(false);
		expect(await decider.decide(get("http://git.ikeda.internal:4000/"))).toMatchObject({ action: "deny" });
		expect(await decider.decide(get("https://git.ikeda.internal:4001/"))).toMatchObject({ action: "deny" });
		expect(await decider.decide(get("https://other.ikeda.internal:4000/"))).toMatchObject({ action: "deny" });
		expect(calls).toEqual([]);
	});

	it("refuses WebSocket upgrades", conformance, async () => {
		const { decider, tree } = setup();
		seen(tree, "example.com");
		expect(await decider.decide(get("https://example.com/ws", { upgrade: "websocket" }))).toMatchObject({
			action: "deny",
		});
		expect(await decider.decide(get("https://example.com/ws", { connection: "keep-alive, Upgrade" }))).toMatchObject({
			action: "deny",
		});
	});

	it("refuses a request carrying any Sec-WebSocket-* header, without judging", conformance, async () => {
		const { decider, calls, tree } = setup();
		seen(tree, "example.com");
		for (const name of ["Sec-WebSocket-Key", "sec-websocket-version", "Sec-WebSocket-Extensions"])
			expect(await decider.decide(get("https://example.com/ws", { [name]: "x" })), name).toMatchObject({
				action: "deny",
			});
		const raw = { rawHeaders: ["Sec-WebSocket-Protocol", "chat"] };
		expect(await decider.decide(get("https://example.com/ws"), raw)).toMatchObject({ action: "deny" });
		expect(calls).toEqual([]);
	});

	it("refuses a GET whose body the request does not show, without judging", conformance, async () => {
		const { decider, calls, tree } = setup();
		seen(tree, "example.com");
		const info = { unshownBody: async () => true };
		expect(await decider.decide(get("https://example.com/"), info)).toMatchObject({ action: "deny" });
		const failing = { unshownBody: async () => Promise.reject(new Error("reset")) };
		expect(await decider.decide(get("https://example.com/"), failing)).toMatchObject({ action: "deny" });
		expect(calls).toEqual([]);
		expect(await decider.decide(get("https://example.com/"), { unshownBody: async () => false })).toEqual({
			action: "allow",
		});
	});

	it(
		"passes a seen host's GETs within 8 KB, then judges, and a judged allow grants 8 KB more",
		conformance,
		async () => {
			const { decider, calls, tree } = setup({}, [allow]);
			seen(tree, "example.com");
			const path = `/${"a".repeat(1999)}`;
			for (let index = 0; index < 4; index++)
				expect(await decider.decide(get(`https://example.com${path}`))).toEqual({ action: "allow" });
			expect(tree.peek(hostBytesKey("example.com"))).toBe(8000);
			expect(calls).toEqual([]);
			expect(await decider.decide(get(`https://example.com${path}`))).toEqual({ action: "allow" });
			expect(calls).toHaveLength(1);
			expect(calls[0]).toMatchObject({ kind: "request", method: "GET", offMachineWrite: false });
			for (let index = 0; index < 3; index++)
				expect(await decider.decide(get(`https://example.com${path}`))).toEqual({ action: "allow" });
			expect(calls).toHaveLength(1);
			expect(tree.peek(hostBytesKey("example.com"))).toBe(16000);
			expect(tree.peek(hostGrantKey("example.com"))).toBe(BUDGET_GRANT_BYTES);
			expect(tree.peek(SESSION_BYTES_KEY)).toBe(16000);
		},
	);

	it("denies past the budget on a judged deny and charges nothing", conformance, async () => {
		const { decider, tree } = setup({ policy: { ...policy, budgets: { hostBytes: 10, sessionBytes: 1048576 } } }, [
			deny,
		]);
		seen(tree, "example.com");
		expect(await decider.decide(get("https://example.com/0123456789abc"))).toEqual({
			action: "deny",
			reason: deny.reason,
		});
		expect(tree.peek(hostBytesKey("example.com"))).toBe(0);
	});

	it("judges every POST, never as a cached kind, and shows the body", conformance, async () => {
		const { decider, calls, tree } = setup();
		seen(tree, "example.com");
		for (let index = 0; index < 2; index++)
			expect(await decider.decide(post("https://example.com/api", "same body"))).toEqual({ action: "allow" });
		expect(calls).toHaveLength(2);
		expect(calls[0]).toMatchObject({
			kind: "request",
			method: "POST",
			offMachineWrite: true,
			body: "same body",
			url: "https://example.com/api",
		});
	});

	it("judges PUT, PATCH, DELETE, OPTIONS, and HEAD like POST, as off-machine writes", conformance, async () => {
		const { decider, calls, tree } = setup();
		seen(tree, "example.com");
		for (const method of ["PUT", "PATCH", "DELETE", "OPTIONS", "HEAD", "HEAD"])
			expect(await decider.decide(new Request("https://example.com/x", { method }))).toEqual({ action: "allow" });
		expect(calls.map((call) => (call.kind === "request" ? call.method : ""))).toEqual([
			"PUT",
			"PATCH",
			"DELETE",
			"OPTIONS",
			"HEAD",
			"HEAD",
		]);
		for (const call of calls) expect(call).toMatchObject({ offMachineWrite: true });
	});

	it("refuses a body too large to show the judge", conformance, async () => {
		const { decider, calls, tree } = setup();
		seen(tree, "example.com");
		const body = "x".repeat(MAX_JUDGED_BODY_BYTES + 1);
		expect(await decider.decide(post("https://example.com/upload", body))).toMatchObject({ action: "deny" });
		expect(calls).toEqual([]);
	});

	it("shows a body that is not UTF-8 as base64", async () => {
		const { decider, calls, tree } = setup();
		seen(tree, "example.com");
		await decider.decide(new Request("https://example.com/b", { method: "POST", body: new Uint8Array([0xff, 0xfe]) }));
		expect(calls[0]).toMatchObject({ body: "//4=", bodyEncoding: "base64" });
	});

	it("shows a body that is only a UTF-8 byte order mark as text, the mark kept", async () => {
		const { decider, calls, tree } = setup();
		seen(tree, "example.com");
		const body = new Uint8Array([0xef, 0xbb, 0xbf]);
		expect(await decider.decide(new Request("https://example.com/b", { method: "POST", body }))).toEqual({
			action: "allow",
		});
		expect(calls[0]).toMatchObject({ body: "\uFEFF", bodyEncoding: "utf8" });
	});

	it("judges a URL over 2 KB even within the budgets", conformance, async () => {
		const { decider, calls, tree } = setup();
		seen(tree, "example.com");
		expect(await decider.decide(get(`https://example.com/${"a".repeat(2048)}`))).toEqual({ action: "allow" });
		expect(calls).toHaveLength(1);
	});

	it("exempts a plain registry GET from the host budget but charges the tree", conformance, async () => {
		const { decider, calls, tree } = setup({
			policy: { ...policy, budgets: { hostBytes: 10, sessionBytes: 1048576 } },
		});
		seen(tree, "registry.npmjs.org");
		const url = "https://registry.npmjs.org/some-package-name";
		expect(await decider.decide(get(url, { "npm-command": "install" }))).toEqual({ action: "allow" });
		expect(await decider.decide(get(url))).toEqual({ action: "allow" });
		expect(calls).toEqual([]);
		expect(tree.peek(SESSION_BYTES_KEY)).toBeGreaterThan(40);
		expect(await decider.decide(get(url, { cookie: "session=1" }))).toEqual({ action: "allow" });
		expect(calls).toHaveLength(1);
	});

	it("judges past the tree cap, which every process shares", conformance, async () => {
		const tree = new MemoryTree();
		const calls: NetworkJudgeRequest[] = [];
		const judge = async (request: NetworkJudgeRequest) => {
			calls.push(request);
			return allow;
		};
		const small = { ...policy, budgets: { hostBytes: 8192, sessionBytes: 3000 } };
		const root = new NetworkDecider({ closed: open, policy: small, tree, judge });
		const child = new NetworkDecider({ closed: open, policy: small, tree, judge });
		seen(tree, "a.example");
		seen(tree, "b.example");
		expect(await root.decide(get(`https://a.example/${"a".repeat(1999)}`))).toEqual({ action: "allow" });
		expect(calls).toEqual([]);
		expect(await child.decide(get(`https://b.example/${"b".repeat(1999)}`))).toEqual({ action: "allow" });
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({ host: "b.example" });
	});

	it("judges first contact for a host the ask callback never saw, and refuses a denied one", conformance, async () => {
		const { decider, calls, tree } = setup();
		tree.record(firstContactKey("bad.example"), "denied");
		expect(await decider.decide(get("https://bad.example/"))).toMatchObject({ action: "deny" });
		expect(calls).toEqual([]);
		expect(await decider.decide(get("https://new.example/"))).toEqual({ action: "allow" });
		expect(calls.map((call) => call.kind)).toEqual(["firstContact"]);
	});
});

describe("deniedDomains deny-all entries", () => {
	it("refuses every host for srt's `*`, without judging", conformance, async () => {
		const { decider, calls } = setup({ policy: { ...policy, deniedDomains: ["*"] } });
		expect(await decider.ask("example.com", 443)).toMatchObject({ allow: false });
		expect(await decider.ask("example.com", 8080)).toMatchObject({ allow: false });
		expect(await decider.decide(get("https://example.com/"))).toMatchObject({ action: "deny" });
		expect(calls).toEqual([]);
	});

	it("refuses every host on the port of `*:443` only", conformance, async () => {
		const { decider, calls, tree } = setup({ policy: { ...policy, deniedDomains: ["*:443"] } });
		seen(tree, "example.com");
		expect(await decider.ask("other.example", 443)).toMatchObject({ allow: false });
		expect(await decider.decide(get("https://example.com/"))).toMatchObject({ action: "deny" });
		expect(calls).toEqual([]);
		expect(await decider.decide(get("http://example.com/"))).toEqual({ action: "allow" });
	});
});

describe("policy registries", () => {
	it("pass their first contact like any host, and a denied one stays denied", conformance, async () => {
		const { decider, calls, tree } = setup({}, [deny]);
		const url = "https://registry.npmjs.org/some-package-name";
		expect(await decider.decide(get(url))).toEqual({ action: "deny", reason: deny.reason });
		expect(calls.map((call) => call.kind)).toEqual(["firstContact"]);
		expect(tree.peek(firstContactKey("registry.npmjs.org"))).toBe("denied");
		expect(await decider.decide(get(url))).toMatchObject({ action: "deny" });
		expect(calls).toHaveLength(1);
	});

	it("are refused when deniedDomains names them", conformance, async () => {
		const { decider, calls, tree } = setup({
			policy: { ...policy, deniedDomains: ["npmjs.org"], registries: ["registry.npmjs.org"] },
		});
		seen(tree, "registry.npmjs.org");
		expect(await decider.decide(get("https://registry.npmjs.org/x"))).toMatchObject({ action: "deny" });
		expect(calls).toEqual([]);
	});
});

describe("the check before an unjudged allow", () => {
	const UNREADABLE = "the root's mode could not be read";

	it("refuses a first contact recorded as allowed when it names a reason, recording nothing", conformance, async () => {
		const { decider, calls, tree } = setup({ beforeAllow: async () => UNREADABLE });
		seen(tree, "registry.npmjs.org");
		expect(await decider.ask("registry.npmjs.org", 443)).toEqual({
			allow: false,
			reason: `ikeda refused registry.npmjs.org: ${UNREADABLE}`,
		});
		expect(calls).toEqual([]);
		expect(tree.peek(firstContactKey("registry.npmjs.org"))).toBe("allowed");
	});

	it("refuses a registry GET within the budgets when it names a reason, charging nothing", conformance, async () => {
		const answers: (string | undefined)[] = [undefined, undefined, undefined, UNREADABLE];
		const { decider, calls, tree } = setup({ beforeAllow: async () => answers.shift() });
		seen(tree, "registry.npmjs.org");
		const url = "https://registry.npmjs.org/left-pad";
		// The control: the same GET passes while the check names no reason (one check at first contact, one at the GET).
		expect(await decider.decide(get(url))).toEqual({ action: "allow" });
		const charged = tree.peek(SESSION_BYTES_KEY);
		// The first contact passes its check, and the GET is refused at its own.
		expect(await decider.decide(get(url))).toEqual({
			action: "deny",
			reason: `ikeda refused GET registry.npmjs.org: ${UNREADABLE}`,
		});
		expect(tree.peek(SESSION_BYTES_KEY)).toBe(charged);
		expect(answers).toEqual([]);
		expect(calls).toEqual([]);
	});
});

describe("unjudged admission", () => {
	it("judges an authenticated GET on every call even within the budgets", conformance, async () => {
		const { decider, calls, tree } = setup();
		seen(tree, "example.com");
		for (const headers of [{ authorization: "Bearer t" }, { "proxy-authorization": "Basic x" }, { cookie: "a=b" }])
			expect(await decider.decide(get("https://example.com/", headers))).toEqual({ action: "allow" });
		expect(await decider.decide(get("https://example.com/"), { rawHeaders: ["Cookie", "a=b"] })).toEqual({
			action: "allow",
		});
		expect(calls).toHaveLength(4);
		for (const call of calls) expect(call).toMatchObject({ kind: "request", method: "GET", offMachineWrite: false });
		expect(await decider.decide(get("https://example.com/"))).toEqual({ action: "allow" });
		expect(calls).toHaveLength(4);
	});

	it("shows the judge every header line as received, a repeated one once per line", async () => {
		const { decider, calls, tree } = setup();
		seen(tree, "example.com");
		const request = new Request("https://example.com/api", { method: "POST", body: "x" });
		const rawHeaders = ["X-Tag", "one", "X-Tag", "two", "Content-Length", "1"];
		await decider.decide(request, { rawHeaders });
		expect(calls[0]).toMatchObject({
			headers: [
				["X-Tag", "one"],
				["X-Tag", "two"],
				["Content-Length", "1"],
			],
		});
	});
});

describe("judged request bodies", () => {
	it("shows the judge a body of exactly the field limit whole", conformance, async () => {
		const { decider, calls, tree } = setup();
		seen(tree, "example.com");
		const body = "y".repeat(MAX_JUDGED_BODY_BYTES);
		expect(MAX_JUDGED_BODY_BYTES).toBe(UNTRUSTED_FIELD_BYTES);
		expect(await decider.decide(post("https://example.com/upload", body))).toEqual({ action: "allow" });
		expect(calls[0]).toMatchObject({ body, bodyEncoding: "utf8" });
	});

	it("refuses a binary body whose base64 form passes the field limit, without judging", conformance, async () => {
		const { decider, calls, tree } = setup();
		seen(tree, "example.com");
		const fits = new Uint8Array(6144).fill(0xff);
		expect(await decider.decide(new Request("https://example.com/b", { method: "POST", body: fits }))).toEqual({
			action: "allow",
		});
		const tooLarge = new Uint8Array(6145).fill(0xff);
		expect(
			await decider.decide(new Request("https://example.com/b", { method: "POST", body: tooLarge })),
		).toMatchObject({ action: "deny" });
		expect(calls).toHaveLength(1);
	});

	it("refuses an oversized body on one branch of a tee whose other branch is never read", conformance, async () => {
		const { decider, calls, tree } = setup();
		seen(tree, "example.com");
		const chunk = new Uint8Array(4096).fill(0x61);
		let sent = 0;
		const source = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (sent++ < 8) controller.enqueue(chunk);
				else controller.close();
			},
		});
		const [forDecider, upstream] = source.tee();
		const request = { method: "POST", url: "https://example.com/upload", headers: new Headers(), body: forDecider };
		const decision = await Promise.race([
			decider.decide(request),
			new Promise((resolve) => setTimeout(() => resolve("stalled"), 1000)),
		]);
		expect(decision).toMatchObject({ action: "deny" });
		expect(calls).toEqual([]);
		expect(upstream.locked).toBe(false);
	});
});

describe("the budgets across processes", () => {
	it("never lets two deciders sharing a tree both spend the same remaining budget", conformance, async () => {
		const tree = new MemoryTree({ yieldReads: true });
		const calls: NetworkJudgeRequest[] = [];
		const judge = async (request: NetworkJudgeRequest) => {
			calls.push(request);
			return deny;
		};
		const small = { ...policy, budgets: { hostBytes: 8192, sessionBytes: 3000 } };
		const root = new NetworkDecider({ closed: open, policy: small, tree, judge });
		const child = new NetworkDecider({ closed: open, policy: small, tree, judge });
		seen(tree, "a.example");
		seen(tree, "b.example");
		const decisions = await Promise.all([
			root.decide(get(`https://a.example/${"a".repeat(1999)}`)),
			child.decide(get(`https://b.example/${"b".repeat(1999)}`)),
		]);
		expect(decisions.filter((decision) => decision.action === "allow")).toHaveLength(1);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({ why: ["it passes the session's budget of client-chosen bytes"] });
		expect(tree.peek(SESSION_BYTES_KEY)).toBe(2000);
		expect(tree.peek(SESSION_GRANT_KEY)).toBe(0);
	});

	it("charges a judged GET's own bytes before publishing its grant", conformance, async () => {
		const sessionBytes = 3000;
		const small = { ...policy, budgets: { hostBytes: 1048576, sessionBytes } };
		let judged = 0;
		const judge = async () => (judged++ === 0 ? allow : deny);
		const concurrent: string[] = [];
		let child: NetworkDecider | undefined;
		class GrantHookTree extends MemoryTree {
			override async chargeIfWithin(charges: readonly BudgetCharge[]): Promise<string[]> {
				const over = await super.chargeIfWithin(charges);
				if (charges.some(({ key }) => key === SESSION_GRANT_KEY) && child) {
					const other = child;
					child = undefined;
					for (let index = 0; index < 5; index++)
						concurrent.push((await other.decide(get(`https://b.example/${"b".repeat(1999)}`))).action);
				}
				return over;
			}
		}
		const tree = new GrantHookTree();
		const root = new NetworkDecider({ closed: open, policy: small, tree, judge });
		child = new NetworkDecider({ closed: open, policy: small, tree, judge });
		seen(tree, "a.example");
		seen(tree, "b.example");
		await tree.add(SESSION_BYTES_KEY, 2000);
		expect(await root.decide(get(`https://a.example/${"a".repeat(1999)}`))).toEqual({ action: "allow" });
		expect(concurrent).toEqual(["allow", "allow", "allow", "deny", "deny"]);
		expect(tree.peek(SESSION_BYTES_KEY)).toBe(10000);
		expect(tree.peek(SESSION_BYTES_KEY)).toBeLessThanOrEqual(sessionBytes + BUDGET_GRANT_BYTES);
	});
});

describe("tree keys for hosts", () => {
	const longHost = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}`;

	it("hold a 253-byte host and a host starting with an underscore under the tree's key rules", conformance, () => {
		expect(longHost).toHaveLength(253);
		for (const host of [longHost, "_dmarc.example.com"]) {
			const state = emptyTreeState();
			for (const key of [firstContactKey(host), hostBytesKey(host), hostGrantKey(host)])
				expect(() => readKey(state, key), key).not.toThrow();
			setKey(state, firstContactKey(host), "allowed");
			expect(addKey(state, hostBytesKey(host), 1)).toBe(1);
			expect(addKey(state, hostGrantKey(host), 1)).toBe(1);
		}
		expect(firstContactKey("example.com")).toBe("firstContact.example.com");
		expect(firstContactKey(longHost)).not.toBe(firstContactKey(`${longHost.slice(0, -1)}e`));
	});

	it("let the decider judge, record, and charge such hosts in a real TreeService", conformance, async () => {
		const service = new TreeService({
			stateDir: "/state",
			socketParent: "/pitmp",
			sessionId: "s1",
			fs: {
				read: () => undefined,
				mkdir: () => undefined,
				privateDir: () => undefined,
				writeAtomic: () => undefined,
				removeSocket: () => undefined,
			},
			alive: () => true,
			platform: "linux",
		});
		const tree: TreeStore = {
			get: async (key) => readKey(service.snapshot(), key),
			set: async (key, value) => service.set(key, value),
			add: async (key, amount) => service.add(key, amount),
			chargeIfWithin: async (charges) => service.chargeIfWithin(charges),
		};
		const calls: NetworkJudgeRequest[] = [];
		const small = { ...policy, budgets: { hostBytes: 10, sessionBytes: 1048576 } };
		const decider = new NetworkDecider({
			closed: open,
			policy: small,
			tree,
			judge: async (request) => {
				calls.push(request);
				return allow;
			},
		});
		for (const host of [longHost, "_dmarc.example.com"]) {
			expect(await decider.ask(host, 443), host).toBe(true);
			expect(readKey(service.snapshot(), firstContactKey(host))).toBe("allowed");
			expect(await decider.decide(get(`https://${host}/x`)), host).toEqual({ action: "allow" });
			expect(await decider.decide(get(`https://${host}/0123456789`)), host).toEqual({ action: "allow" });
			const state = service.snapshot();
			expect(readKey(state, hostBytesKey(host))).toBeGreaterThan(0);
			expect(readKey(state, hostGrantKey(host))).toBe(BUDGET_GRANT_BYTES);
		}
		expect(Object.keys(service.snapshot().firstContact).every((name) => name.startsWith("sha256:"))).toBe(true);
		expect(calls.map((call) => call.kind)).toEqual(["firstContact", "request", "firstContact", "request"]);
	});

	it("let the decider judge, record, and charge such hosts", conformance, async () => {
		const { decider, calls, tree } = setup();
		for (const host of [longHost, "_dmarc.example.com"]) {
			expect(await decider.ask(host, 443), host).toBe(true);
			expect(tree.peek(firstContactKey(host))).toBe("allowed");
			expect(await decider.decide(get(`https://${host}/x`)), host).toEqual({ action: "allow" });
			expect(tree.peek(hostBytesKey(host))).toBeGreaterThan(0);
		}
		expect(calls.map((call) => call.kind)).toEqual(["firstContact", "firstContact"]);
	});
});

describe("the session's close", () => {
	it("refuses a seen host and a GET within the budgets at once", conformance, async () => {
		let closed = false;
		const { decider, calls, tree } = setup({ closed: () => closed });
		seen(tree, "example.com");
		expect(await decider.decide(get("https://example.com/a"))).toEqual({ action: "allow" });
		const charged = tree.peek(SESSION_BYTES_KEY);
		closed = true;
		expect(await decider.ask("example.com", 443)).toMatchObject({
			allow: false,
			reason: expect.stringContaining("closed"),
		});
		expect(await decider.decide(get("https://example.com/a"))).toMatchObject({ action: "deny" });
		expect(await decider.decide(post("https://example.com/a", "x"))).toMatchObject({ action: "deny" });
		expect(calls).toEqual([]);
		expect(tree.peek(SESSION_BYTES_KEY)).toBe(charged);
	});

	it("records no first contact and charges nothing when it lands during a verdict", conformance, async () => {
		let closed = false;
		const closeDuring = async (): Promise<NetworkVerdict> => {
			closed = true;
			return allow;
		};
		const { decider, tree } = setup({ closed: () => closed, judge: closeDuring });
		expect(await decider.ask("example.com", 443)).toMatchObject({ allow: false });
		expect(tree.peek(firstContactKey("example.com"))).toBeNull();
		closed = false;
		seen(tree, "api.example.com");
		expect(await decider.decide(post("https://api.example.com/v1", "body"))).toMatchObject({ action: "deny" });
		expect(tree.peek(SESSION_BYTES_KEY)).toBe(0);
		expect(tree.peek(hostBytesKey("api.example.com"))).toBe(0);
	});

	it("lets no write commit after it when it lands during a judged request's commit", conformance, async () => {
		let closed = false;
		const writes: string[][] = [];
		/** Records each committed write, and closes the session during it. */
		class CloseDuringCommit extends MemoryTree {
			override async add(key: string, amount: number): Promise<number> {
				writes.push([key]);
				return super.add(key, amount);
			}
			override async chargeIfWithin(charges: readonly BudgetCharge[]): Promise<string[]> {
				const over = await super.chargeIfWithin(charges);
				if (over.length === 0) {
					writes.push(charges.map(({ key }) => key));
					closed = true;
				}
				return over;
			}
		}
		const tree = new CloseDuringCommit();
		const small = { ...policy, budgets: { hostBytes: 10, sessionBytes: 10 } };
		const decider = new NetworkDecider({ closed: () => closed, policy: small, tree, judge: async () => allow });
		seen(tree, "example.com");
		const path = `/${"a".repeat(40)}`;
		// Past both allowances, judged and allowed: its bytes and both grants are one write, and the close after it denies.
		expect(await decider.decide(get(`https://example.com${path}`))).toMatchObject({ action: "deny" });
		const bytes = tree.peek(SESSION_BYTES_KEY);
		expect(bytes).toBeGreaterThan(10);
		expect(writes).toEqual([
			[hostBytesKey("example.com"), SESSION_BYTES_KEY, hostGrantKey("example.com"), SESSION_GRANT_KEY],
		]);
		expect(tree.peek(hostBytesKey("example.com"))).toBe(bytes);
		expect(tree.peek(hostGrantKey("example.com"))).toBe(BUDGET_GRANT_BYTES);
		expect(tree.peek(SESSION_GRANT_KEY)).toBe(BUDGET_GRANT_BYTES);

		// A judged POST's two charges are one write as well.
		closed = false;
		writes.length = 0;
		expect(await decider.decide(post("https://example.com/v1", "body"))).toMatchObject({ action: "deny" });
		expect(writes).toEqual([[hostBytesKey("example.com"), SESSION_BYTES_KEY]]);
	});
});

describe("the judged command", () => {
	it("is the foreground command when srt called, not the one after an await", conformance, async () => {
		let command = "curl https://example.com/";
		const { decider, calls } = setup({ activeCommand: () => command });
		const info = {
			unshownBody: async () => {
				command = "npm install";
				return false;
			},
		};
		expect(await decider.decide(get("https://example.com/"), info)).toEqual({ action: "allow" });
		expect(calls).toEqual([
			{ kind: "firstContact", host: "example.com", port: 443, origin: { command: "curl https://example.com/" } },
		]);
	});
});

describe("a subagent's requests", () => {
	const child = (over: Partial<NetworkDeciderDeps> = {}) => {
		let reads = 0;
		const s = setup({ isChild: true, ...over });
		const get = s.tree.get.bind(s.tree);
		s.tree.get = async (key) => {
			reads++;
			return get(key);
		};
		return { ...s, reads: () => reads };
	};

	it.each([
		["POST over plain http", "http://api.example.com/items", "POST"],
		["POST over https", "https://api.example.com/items", "POST"],
		["PUT", "https://api.example.com/items", "PUT"],
		["DELETE", "https://api.example.com/items", "DELETE"],
		["HEAD", "https://api.example.com/items", "HEAD"],
		["OPTIONS", "https://api.example.com/items", "OPTIONS"],
	])("refuses a %s without its first contact, a budget, or the judge", conformance, async (_what, url, method) => {
		const { decider, calls, tree, reads } = child();
		const unshown = { calls: 0 };
		const body = method === "POST" || method === "PUT" ? "x=1" : undefined;
		const verdict = await decider.decide(new Request(url, { method, ...(body ? { body } : {}) }), {
			unshownBody: async () => {
				unshown.calls++;
				return false;
			},
		});
		const shown = new URL(url).host;
		expect(verdict).toEqual({
			action: "deny",
			reason: `ikeda refused ${method} ${shown}: it is an off-machine write from a subagent, and the policy's subagents.offMachineWrites is deny, so the human pushes a subagent's work`,
		});
		expect(calls).toEqual([]);
		expect(reads()).toBe(0);
		expect(unshown.calls).toBe(0);
		expect(tree.state).toEqual(emptyTreeState());
	});

	it(
		"refuses a POST to a host whose first contact srt's CONNECT already judged, without judging or charging it",
		conformance,
		async () => {
			const { decider, calls, tree } = child();
			// srt's proxy asks for the tunnel's host at CONNECT, before it resolves it and before any method is known.
			expect(await decider.ask("api.example.com", 443)).toBe(true);
			expect(calls).toEqual([{ kind: "firstContact", host: "api.example.com", port: 443, origin: {} }]);
			const before = structuredClone(tree.state);
			const verdict = await decider.decide(post("https://api.example.com/items", "secret=1"));
			expect(verdict).toMatchObject({ action: "deny", reason: expect.stringContaining("subagents.offMachineWrites") });
			expect(calls).toHaveLength(1);
			expect(tree.state).toEqual(before);
		},
	);

	it("lets a GET within the budgets pass unjudged, as in the root", conformance, async () => {
		const { decider, calls, tree } = child();
		seen(tree, "registry.npmjs.org");
		expect(await decider.decide(get("https://registry.npmjs.org/left-pad"))).toEqual({ action: "allow" });
		expect(calls).toEqual([]);
		expect(tree.peek(SESSION_BYTES_KEY)).toBeGreaterThan(0);
	});
});

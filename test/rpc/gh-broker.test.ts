// The gh broker end to end (docs/plan.md P7a `brokers/gh.ts` tests, ledger L-132, L-133): the shim's raw argv posted
// to `gh.ikeda.internal` on the broker channel over TLS, parsed on the host, and translated to GitHub REST requests
// against `test/fixtures/github-api.ts`, reached through `upstream.ts`'s checked and pinned dial by a host name only
// the injected resolver knows. The client holds only the channel's capability token, never the credential.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { caCertPath, loadOrCreateCa } from "../../src/broker/ca.ts";
import { BrokerChannel, type BrokerHandler } from "../../src/broker/channel.ts";
import {
	GH_READ_BUDGET_BYTES,
	GH_READ_BUDGET_KEY,
	GhBroker,
	type GhBrokerDeps,
	GhBrokerRefusal,
	type GhJudgedWrite,
	MAX_DETAIL_CHARS,
	MAX_GH_REQUEST_BYTES,
	MAX_OUTPUT_BYTES,
	REDACTED,
} from "../../src/broker/gh.ts";
import { DIFF_ACCEPT } from "../../src/broker/gh-parse.ts";
import { createGithubFacts } from "../../src/broker/github-facts.ts";
import type { UpstreamNetwork } from "../../src/broker/upstream.ts";
import { isDeniedAddress } from "../../src/net/addresses.ts";
import { nodeStateFs } from "../../src/state/files.ts";
import { fakeSha, type GitHubApi, type RouteHandler, startGitHubApi } from "../fixtures/github-api.ts";
import { MemoryTree } from "../fixtures/memory-tree.ts";

const conformance = { tags: ["conformance"], timeout: 30_000 };
const PAT = "github_pat_ikedaFixtureCredential0123456789";
/** The REST API's host name, which only the injected resolver knows. */
const API_HOST = "api-upstream.test";

interface Harness {
	dir: string;
	stateDir: string;
	api: GitHubApi;
	channel: BrokerChannel;
	tree: MemoryTree;
	privateData: { value: boolean };
	dialogs: GhJudgedWrite[];
	judged: GhJudgedWrite[];
	answers: { confirm: boolean; judge: boolean };
	/** While set, runs while the judge judges, as a change during the review would. */
	duringJudge: { run: (() => void) | undefined };
	/** What the judge's allow answers when the broker asks whether it still holds (`GhWriteVerdict` `isFresh`). */
	stale: { reason: string | undefined };
	audits: { kind: string; data: unknown }[];
	lookups: string[];
	deniedDomains: string[];
	/** Registers a route tried before every route `beforeEach` registered. */
	route(method: string, path: RegExp, handler: RouteHandler): void;
	/**
	 * Starts a new broker and channel with these changes, in place of the current ones. `wrap` stands between the
	 * channel and the broker's handler.
	 */
	restart(changes?: Partial<GhBrokerDeps>, wrap?: (handle: BrokerHandler) => BrokerHandler): Promise<void>;
}

let h: Harness;

beforeEach(async () => {
	const dir = mkdtempSync(join(tmpdir(), "ikeda-gh-broker-"));
	const stateDir = join(dir, "state");
	mkdirSync(stateDir, { mode: 0o700 });
	const api = await startGitHubApi();
	const overrides: { method: string; path: RegExp; handler: RouteHandler }[] = [];
	for (const method of ["GET", "HEAD", "POST"])
		api.route(method, /.*/, async (request) => {
			for (const override of overrides) {
				if (override.method !== method) continue;
				const params = override.path.exec(request.path);
				const answer = params ? await override.handler(request, params.slice(1)) : undefined;
				if (answer) return answer;
			}
			return undefined;
		});
	api.addRepo({ owner: "o", name: "r", visibility: "public", branches: { main: fakeSha("main"), feat: fakeSha("f") } });
	api.addRepo({ owner: "priv", name: "repo", visibility: "private" });
	api.addRepo({ owner: "pub", name: "repo", visibility: "public" });
	for (const repo of ["o/r", "priv/repo", "pub/repo"]) {
		const escaped = repo.replace("/", "\\/");
		api.route("GET", new RegExp(`^/repos/${escaped}/pulls$`), () => ({ status: 200, body: [{ number: 1 }] }));
		api.route("GET", new RegExp(`^/repos/${escaped}/pulls/1$`), (request) =>
			request.headers.accept === DIFF_ACCEPT
				? { status: 200, body: "diff --git a/x b/x" }
				: { status: 200, body: { number: 1, title: "a pull request" } },
		);
		api.route("GET", new RegExp(`^/repos/${escaped}/issues/1$`), () => ({ status: 200, body: { number: 1 } }));
		api.route("GET", new RegExp(`^/repos/${escaped}/issues/1/comments$`), () => ({
			status: 200,
			body: [{ body: "a comment" }],
		}));
		api.route("POST", new RegExp(`^/repos/${escaped}/pulls$`), (request) => ({
			status: 201,
			body: { number: 2, request: request.body },
		}));
		api.route("POST", new RegExp(`^/repos/${escaped}/issues/1/comments$`), () => ({
			status: 201,
			body: { id: 9 },
		}));
	}
	const apiBase = new URL(api.url);
	apiBase.hostname = API_HOST;
	const ca = loadOrCreateCa(stateDir, nodeStateFs, new Date(), userInfo().uid);
	const tree = new MemoryTree();
	const privateData = { value: false };
	const dialogs: GhJudgedWrite[] = [];
	const judged: GhJudgedWrite[] = [];
	const answers = { confirm: true, judge: true };
	const duringJudge: Harness["duringJudge"] = { run: undefined };
	const stale: Harness["stale"] = { reason: undefined };
	const audits: Harness["audits"] = [];
	const lookups: string[] = [];
	const deniedDomains: string[] = [];
	const network: UpstreamNetwork = {
		deniedDomains: () => deniedDomains,
		lookup: async (host) => {
			lookups.push(host);
			if (host === API_HOST) return ["127.0.0.1"];
			throw new Error(`no fixture address for ${host}`);
		},
		// The fixture server listens on loopback, which production refuses.
		deniedAddress: (ip) => (ip === "127.0.0.1" ? undefined : isDeniedAddress(ip)),
	};
	const makeBroker = (changes: Partial<GhBrokerDeps>) =>
		new GhBroker({
			apiBase: apiBase.origin,
			network,
			facts: createGithubFacts({ apiBase: apiBase.origin, network }),
			credential: async () => PAT,
			tree: {
				set: async (key, value) => {
					privateData.value = true;
					await tree.set(key, value);
				},
				privateData: () => privateData.value,
				chargeIfWithin: (charges) => tree.chargeIfWithin(charges),
			},
			review: {
				confirm: async (_trigger, write) => {
					dialogs.push(write);
					return answers.confirm;
				},
				judge: async (write) => {
					judged.push(write);
					duringJudge.run?.();
					return answers.judge
						? { allowed: true, reason: "ok", isFresh: () => stale.reason }
						: { allowed: false, reason: "the judge denied it" };
				},
			},
			isChild: false,
			extraCiPaths: () => [],
			audit: (kind, data) => audits.push({ kind, data }),
			...changes,
		});
	const startChannel = async (
		changes: Partial<GhBrokerDeps>,
		wrap: (handle: BrokerHandler) => BrokerHandler = (handle) => handle,
	) => {
		const channel = new BrokerChannel({ ca, now: Date.now, handlers: { gh: wrap(makeBroker(changes).handle) } });
		await channel.start();
		return channel;
	};
	h = {
		dir,
		stateDir,
		api,
		channel: await startChannel({}),
		tree,
		privateData,
		dialogs,
		judged,
		answers,
		duringJudge,
		stale,
		audits,
		lookups,
		deniedDomains,
		route: (method, path, handler) => {
			overrides.push({ method, path, handler });
		},
		restart: async (changes = {}, wrap = undefined) => {
			await h.channel.close();
			h.channel = await startChannel(changes, wrap);
		},
	};
});

afterEach(async () => {
	await h.channel.close();
	await h.api.close();
	rmSync(h.dir, { recursive: true, force: true });
});

interface Reply {
	status: number;
	text: string;
	json: Record<string, unknown>;
}

/** Every answer the broker gave in this test, to check none carries the credential. */
const replies: string[] = [];

/** A raw request to the broker over the channel, as the shim sends it. */
function post(
	body: string | Buffer,
	options: { path?: string; method?: string; token?: string; name?: string } = {},
): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const name = options.name ?? "gh";
		const request = httpsRequest({
			host: "127.0.0.1",
			port: h.channel.port,
			servername: `${name}.ikeda.internal`,
			ca: readFileSync(caCertPath(h.stateDir)),
			method: options.method ?? "POST",
			path: options.path ?? "/gh",
			agent: false,
			headers: {
				host: `${name}.ikeda.internal:${h.channel.port}`,
				authorization: `Bearer ${options.token ?? h.channel.token}`,
				"content-type": "application/json",
			},
		});
		request.once("response", (response) => {
			const chunks: Buffer[] = [];
			response.on("data", (chunk: Buffer) => chunks.push(chunk));
			response.once("end", () => {
				const text = Buffer.concat(chunks).toString("utf8");
				replies.push(text);
				let json: Record<string, unknown> = {};
				try {
					json = JSON.parse(text) as Record<string, unknown>;
				} catch {
					// A channel refusal is plain text.
				}
				resolve({ status: response.statusCode ?? 0, text, json });
			});
			response.once("error", reject);
		});
		request.once("error", reject);
		request.end(body);
	});
}

const gh = (argv: string[], repo: { owner: string; repo: string } | undefined = { owner: "o", repo: "r" }) =>
	post(JSON.stringify(repo === undefined ? { argv } : { argv, repo }));

const upstreamCalls = (method: string) =>
	h.api.requests.filter((request) => request.method === method && !/^\/repos\/[^/]+\/[^/]+$/.test(request.path));

describe("gh broker reads", () => {
	it("gh pr view, pr list, pr diff, and issue view pass and charge the read budget", conformance, async () => {
		const view = await gh(["pr", "view", "1"]);
		expect(view.status).toBe(200);
		expect(view.json.status).toBe(200);
		expect(JSON.parse(String(view.json.body))).toEqual({ number: 1, title: "a pull request" });
		expect(h.tree.peek(GH_READ_BUDGET_KEY)).toBe("/repos/o/r/pulls/1".length);

		const list = await gh(["pr", "list", "-sall", "-L5"]);
		expect(list.status).toBe(200);
		expect(JSON.parse(String(list.json.body))).toEqual([{ number: 1 }]);
		expect(h.api.requests.at(-1)?.query).toBe("state=all&per_page=5");

		const diff = await gh(["pr", "diff", "1"]);
		expect(diff.status).toBe(200);
		expect(JSON.parse(String(diff.json.body))).toBe("diff --git a/x b/x");
		expect(h.api.requests.at(-1)?.headers.accept).toBe(DIFF_ACCEPT);

		const issue = await gh(["issue", "view", "1", "--comments"]);
		expect(issue.status).toBe(200);
		expect(JSON.parse(String((issue.json.comments as { body: string }).body))).toEqual([{ body: "a comment" }]);

		const charged =
			"/repos/o/r/pulls/1".length +
			"/repos/o/r/pulls?state=all&per_page=5".length +
			"/repos/o/r/pulls/1".length +
			"/repos/o/r/issues/1".length +
			"/repos/o/r/issues/1/comments?per_page=100".length;
		expect(h.tree.peek(GH_READ_BUDGET_KEY)).toBe(charged);
		// Public reads leave the tree clean.
		expect(h.privateData.value).toBe(false);
		// A public repository's data is asked for without the credential, and only its facts with it.
		for (const request of upstreamCalls("GET")) expect(request.headers.authorization).toBeUndefined();
		const facts = h.api.requests.filter((request) => request.path === "/repos/o/r");
		expect(facts).toHaveLength(4);
		for (const request of facts) expect(request.headers.authorization).toBe(`Bearer ${PAT}`);
		expect(h.audits.filter((audit) => audit.kind === "gh_read")).toHaveLength(4);
	});

	it("a private repository read marks the tree before the answer is released", conformance, async () => {
		let markedBeforeUpstream: boolean | undefined;
		h.route("GET", /^\/repos\/priv\/repo\/issues\/1$/, () => {
			markedBeforeUpstream = h.privateData.value;
			return undefined;
		});
		const read = await gh(["issue", "view", "1", "-R", "priv/repo"]);
		expect(read.status).toBe(200);
		expect(markedBeforeUpstream).toBe(true);
		expect(h.tree.peek("privateData")).toBe(true);
	});

	it(
		"a public read sends no credential, so a repository made private before its data request answers nothing",
		conformance,
		async () => {
			const repo = h.api.repos.get("o/r");
			h.route("GET", /^\/repos\/o\/r$/, () => {
				// The visibility is read as public, and the repository goes private before its data is asked for.
				if (repo) repo.visibility = "private";
				return { status: 200, body: { default_branch: "main", visibility: "public", private: false } };
			});
			h.route("GET", /^\/repos\/o\/r\/pulls\/1$/, (request) =>
				repo?.visibility === "private" && request.headers.authorization === undefined
					? { status: 404, body: { message: "Not Found" } }
					: undefined,
			);
			const read = await gh(["pr", "view", "1"]);
			expect(read.status).toBe(200);
			expect(read.json).toMatchObject({ status: 404, body: "", error: "the GitHub API answered HTTP 404" });
			expect(h.privateData.value).toBe(false);
			const data = h.api.requests.filter((request) => request.path === "/repos/o/r/pulls/1");
			expect(data).toHaveLength(1);
			expect(data[0]?.headers.authorization).toBeUndefined();
		},
	);

	it("a private read sends the credential only after the tree is marked", conformance, async () => {
		let marked: boolean | undefined;
		h.route("GET", /^\/repos\/priv\/repo\/pulls\/1$/, (request) => {
			marked = h.privateData.value && request.headers.authorization === `Bearer ${PAT}`;
			return undefined;
		});
		expect((await gh(["pr", "view", "1", "-R", "priv/repo"])).status).toBe(200);
		expect(marked).toBe(true);
	});

	it("gh api passes a read-only repository path", conformance, async () => {
		const read = await gh(["api", "repos/{owner}/{repo}/pulls"]);
		expect(read.status).toBe(200);
		expect(JSON.parse(String(read.json.body))).toEqual([{ number: 1 }]);
		expect(h.api.requests.at(-1)).toMatchObject({ method: "GET", path: "/repos/o/r/pulls" });
	});

	it("gh api graphql and mutating gh api calls are refused before any upstream request", conformance, async () => {
		for (const argv of [
			["api", "graphql", "-f", "query=query{viewer{login}}"],
			["api", "-X", "PUT", "repos/o/r/actions/secrets/X"],
			["api", "-X", "PATCH", "repos/o/r/git/refs/heads/main"],
			["api", "-X", "PUT", "repos/o/r/pulls/1/merge"],
			["api", "-X", "POST", "repos/o/r/issues"],
			["api", "-X", "DELETE", "repos/o/r"],
			["api", "-f", "key=val", "repos/o/r/issues"],
			["api", "--input", "body.json", "repos/o/r/issues"],
			["api", "https://evil.example/repos/o/r"],
			["api", "user"],
		]) {
			const refused = await gh(argv);
			expect(refused.status, argv.join(" ")).toBe(400);
			expect(String(refused.json.error)).toMatch(/^ikeda gh broker: gh api/);
		}
		expect(h.api.requests).toHaveLength(0);
		expect(h.tree.peek(GH_READ_BUDGET_KEY)).toBe(0);
	});

	it("unmapped commands are refused naming the unmapped part", conformance, async () => {
		for (const [argv, named] of [
			[["pr", "checks", "1"], "gh pr checks"],
			[["pr", "edit", "1"], "gh pr edit"],
			[["pr", "ready", "1"], "gh pr ready"],
			[["issue", "list"], "gh issue list"],
			[["issue", "create"], "gh issue create"],
			[["run", "view"], "gh run"],
			[["run", "list"], "gh run"],
			[["auth", "token"], "gh auth"],
		] as const) {
			const refused = await gh([...argv]);
			expect(refused.status).toBe(400);
			expect(String(refused.json.error)).toContain(named);
		}
		expect(h.api.requests).toHaveLength(0);
	});

	it("a read past the gh read budget is refused", conformance, async () => {
		await h.tree.add(GH_READ_BUDGET_KEY, GH_READ_BUDGET_BYTES - 5);
		const refused = await gh(["pr", "view", "1"]);
		expect(refused.status).toBe(429);
		expect(h.api.requests).toHaveLength(0);
	});

	it(
		"an upstream error body is never passed on, and the credential is struck from an echoing answer",
		conformance,
		async () => {
			h.route("GET", /^\/repos\/o\/r\/issues\/1$/, () => ({
				status: 404,
				body: { message: `Not Found for ${PAT}` },
			}));
			const missing = await gh(["issue", "view", "1"]);
			expect(missing.status).toBe(200);
			expect(missing.json).toMatchObject({ status: 404, body: "", error: "the GitHub API answered HTTP 404" });

			h.route("GET", /^\/repos\/o\/r\/pulls\/1$/, () => ({ status: 200, body: { echoed: PAT } }));
			const echoed = await gh(["pr", "view", "1"]);
			expect(JSON.parse(String(echoed.json.body))).toEqual({ echoed: REDACTED });
		},
	);

	it("an answer past the response cap is refused", conformance, async () => {
		await h.restart({ limits: { responseBytes: 16 } });
		const refused = await gh(["pr", "view", "1"]);
		expect(refused.status).toBe(502);
		expect(String(refused.json.error)).toMatch(/more than 16 bytes/);
	});

	it(
		"a whole answer past MAX_OUTPUT_BYTES is refused, though its body and comments each fit",
		conformance,
		async () => {
			const part = MAX_OUTPUT_BYTES / 2 + 1024;
			h.route("GET", /^\/repos\/o\/r\/issues\/1$/, () => ({ status: 200, body: { body: "a".repeat(part) } }));
			h.route("GET", /^\/repos\/o\/r\/issues\/1\/comments$/, () => ({
				status: 200,
				body: [{ body: "b".repeat(part) }],
			}));
			const refused = await gh(["issue", "view", "1", "--comments"]);
			expect(refused.status).toBe(502);
			expect(String(refused.json.error)).toContain(`more than ${MAX_OUTPUT_BYTES} bytes`);
			// Each part alone is passed on.
			expect((await gh(["issue", "view", "1"])).status).toBe(200);
		},
	);

	it(
		"an answer's media type is the broker's own, never the upstream's Content-Type, which may hold the credential",
		conformance,
		async () => {
			h.route("GET", /^\/repos\/o\/r\/pulls\/1$/, (request) =>
				request.headers.accept === DIFF_ACCEPT
					? { status: 200, body: "diff", headers: { "content-type": `application/vnd.github.v3.diff; x=${PAT}` } }
					: { status: 200, body: { number: 1 }, headers: { "content-type": `application/json; x=${PAT}` } },
			);
			h.route("GET", /^\/repos\/o\/r\/pulls$/, () => ({
				status: 200,
				body: [],
				headers: { "content-type": `text/plain; charset=${PAT}` },
			}));
			h.route("GET", /^\/repos\/o\/r\/issues\/1$/, () => ({
				status: 200,
				body: {},
				headers: { "content-type": `text/html ${PAT}` },
			}));
			expect((await gh(["pr", "view", "1"])).json.contentType).toBe("application/json");
			expect((await gh(["pr", "diff", "1"])).json.contentType).toBe(DIFF_ACCEPT);
			expect((await gh(["pr", "list"])).json.contentType).toBe("text/plain");
			expect((await gh(["issue", "view", "1"])).json.contentType).toBe("application/octet-stream");
			for (const reply of replies) expect(reply).not.toContain(PAT);
		},
	);

	it("a HEAD answer or a 204 is not gzip-decoded, whatever its Content-Encoding says", conformance, async () => {
		const gzipped = { "content-type": "application/json", "content-encoding": "gzip" };
		h.route("HEAD", /^\/repos\/o\/r\/pulls$/, () => ({ status: 200, body: undefined, headers: gzipped }));
		h.route("GET", /^\/repos\/o\/r\/pulls\/7$/, () => ({ status: 204, body: undefined, headers: gzipped }));
		const head = await gh(["api", "-X", "HEAD", "repos/o/r/pulls"]);
		expect(head.status).toBe(200);
		expect(head.json).toMatchObject({ status: 200, body: "", contentType: "application/json" });
		const empty = await gh(["api", "repos/o/r/pulls/7"]);
		expect(empty.status).toBe(200);
		expect(empty.json).toMatchObject({ status: 204, body: "" });
	});

	it(
		"a 304 is not gzip-decoded, whatever its Content-Encoding says, and is passed on as its status",
		conformance,
		async () => {
			const gzipped = { "content-type": "application/json", "content-encoding": "gzip" };
			h.route("GET", /^\/repos\/o\/r\/pulls\/7$/, () => ({ status: 304, body: undefined, headers: gzipped }));
			const unchanged = await gh(["api", "repos/o/r/pulls/7"]);
			expect(unchanged.status).toBe(200);
			expect(unchanged.json).toEqual({
				status: 304,
				contentType: "",
				body: "",
				error: "the GitHub API answered HTTP 304",
			});
		},
	);

	it("a denied API host is refused before any lookup", conformance, async () => {
		h.deniedDomains.push(API_HOST);
		const refused = await gh(["pr", "view", "1"]);
		expect(refused.status).toBe(403);
		expect(h.lookups).not.toContain(API_HOST);
		expect(h.api.requests).toHaveLength(0);
	});
});

describe("gh broker writes", () => {
	it(
		"gh pr create verifies the pushed head, reaches the judge as an off-machine write, and is sent on allow",
		conformance,
		async () => {
			const created = await gh(["pr", "create", "-t", "Title", "-H", "feat", "-b", "Body"]);
			expect(created.status).toBe(200);
			expect(created.json.status).toBe(201);
			expect(h.judged).toEqual([
				{
					op: "pr create",
					targetRepo: "o/r",
					method: "POST",
					path: "/repos/o/r/pulls",
					body: { title: "Title", head: "feat", body: "Body", draft: false, base: "main" },
					targetVisibility: "public",
					treeReadPrivate: false,
					offMachineWrite: true,
				},
			]);
			expect(h.dialogs).toHaveLength(0);
			const [posted] = upstreamCalls("POST");
			expect(posted?.body).toEqual({ title: "Title", head: "feat", body: "Body", draft: false, base: "main" });
			expect(posted?.headers.authorization).toBe(`Bearer ${PAT}`);
		},
	);

	it(
		"gh pr create with an unpushed head, bundled -dR, or --body-file is refused before the judge",
		conformance,
		async () => {
			const unpushed = await gh(["pr", "create", "-t", "T", "-H", "nope"]);
			expect(unpushed.status).toBe(403);
			expect(String(unpushed.json.error)).toMatch(/not a branch pushed/);
			const retargeted = await gh(["pr", "create", "-dR", "other/repo", "-t", "T", "-H", "feat"]);
			expect(retargeted.status).toBe(400);
			expect(String(retargeted.json.error)).toMatch(/-R is refused on a write/);
			const file = await gh(["pr", "create", "-t", "T", "-H", "feat", "--body-file", "/etc/passwd"]);
			expect(file.status).toBe(400);
			expect(String(file.json.error)).toMatch(/--body-file is refused/);
			expect(h.judged).toHaveLength(0);
			expect(upstreamCalls("POST")).toHaveLength(0);
		},
	);

	it(
		"gh pr create looks up the head first and the visibility last, so a flip to public meanwhile sends nothing",
		conformance,
		async () => {
			const repo = h.api.repos.get("priv/repo");
			if (repo) repo.branches.feat = fakeSha("f");
			h.privateData.value = true;
			let branchLookups = 0;
			h.route("GET", /^\/repos\/priv\/repo\/branches$/, () => {
				branchLookups++;
				// The final head lookup: the repository goes public while it runs.
				if (branchLookups === 2 && repo) repo.visibility = "public";
				return undefined;
			});
			const created = await gh(["pr", "create", "-t", "T", "-H", "feat"], { owner: "priv", repo: "repo" });
			expect(created.status).toBe(409);
			expect(branchLookups).toBe(2);
			expect(h.judged).toMatchObject([{ targetVisibility: "private", treeReadPrivate: true }]);
			expect(h.api.requests.slice(-2).map((request) => request.path)).toEqual([
				"/repos/priv/repo/branches",
				"/repos/priv/repo",
			]);
			expect(upstreamCalls("POST")).toHaveLength(0);
		},
	);

	it("gh pr comment on an issue that is not a pull request is refused before the judge", conformance, async () => {
		const refused = await gh(["pr", "comment", "5", "-b", "hi"]);
		expect(refused.status).toBe(404);
		expect(String(refused.json.error)).toMatch(/#5 is not a pull request in o\/r/);
		expect(h.api.requests.some((request) => request.path === "/repos/o/r/pulls/5")).toBe(true);
		expect(h.dialogs).toHaveLength(0);
		expect(h.judged).toHaveLength(0);
		expect(upstreamCalls("POST")).toHaveLength(0);
		// A pull request's number passes the check.
		expect((await gh(["pr", "comment", "1", "-b", "hi"])).json.status).toBe(201);
	});

	it("a judge deny sends nothing", conformance, async () => {
		h.answers.judge = false;
		const denied = await gh(["pr", "comment", "1", "-b", "hi"]);
		expect(denied.status).toBe(403);
		expect(String(denied.json.error)).toMatch(/the judge denied it/);
		expect(upstreamCalls("POST")).toHaveLength(0);
	});

	it(
		"a judge's denial reason past MAX_OUTPUT_BYTES is not shown, and its audit copy has no control characters",
		conformance,
		async () => {
			const reason = `\u001b[31m${PAT}\r\n${"x".repeat(MAX_OUTPUT_BYTES)}\u0007`;
			await h.restart({
				review: { confirm: async () => true, judge: async () => ({ allowed: false, reason }) },
			});
			const denied = await gh(["pr", "comment", "1", "-b", "hi"]);
			expect(denied.status).toBe(403);
			expect(Buffer.byteLength(denied.text)).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
			expect(String(denied.json.error)).toBe(
				`ikeda gh broker: the request was refused, and its reason would be more than ${MAX_OUTPUT_BYTES} bytes`,
			);
			const refused = h.audits.find((audit) => audit.kind === "gh_refused")?.data as { reason: string };
			expect(refused.reason).toHaveLength(MAX_DETAIL_CHARS);
			expect(refused.reason).not.toMatch(/\p{Cc}/u);
			expect(refused.reason.startsWith(` [31m${REDACTED}  x`)).toBe(true);
			expect(upstreamCalls("POST")).toHaveLength(0);
		},
	);

	it("a clean tree's public gh issue comment goes straight to the judge", conformance, async () => {
		const posted = await gh(["issue", "comment", "1", "-b", "hello"], { owner: "pub", repo: "repo" });
		expect(posted.status).toBe(200);
		expect(posted.json.status).toBe(201);
		expect(h.dialogs).toHaveLength(0);
		expect(h.judged).toMatchObject([
			{ op: "issue comment", targetRepo: "pub/repo", targetVisibility: "public", treeReadPrivate: false },
		]);
	});

	it(
		"after a private read, a public gh issue comment opens the private-to-public dialog, then the judge",
		conformance,
		async () => {
			expect((await gh(["pr", "view", "1", "-R", "priv/repo"])).status).toBe(200);
			const posted = await gh(["issue", "comment", "1", "-b", "hello"], { owner: "pub", repo: "repo" });
			expect(posted.status).toBe(200);
			expect(h.dialogs).toMatchObject([{ targetRepo: "pub/repo", targetVisibility: "public", treeReadPrivate: true }]);
			expect(h.judged).toMatchObject([{ treeReadPrivate: true, offMachineWrite: true }]);

			h.answers.confirm = false;
			const refused = await gh(["pr", "comment", "1", "-b", "again"], { owner: "pub", repo: "repo" });
			expect(refused.status).toBe(403);
			expect(String(refused.json.error)).toMatch(/the human did not allow/);
			expect(upstreamCalls("POST")).toHaveLength(1);
		},
	);

	it(
		"in a child, every write is refused with 403 citing subagents.offMachineWrites, and nothing is sent",
		conformance,
		async () => {
			let credentialAsked = 0;
			await h.restart({
				isChild: true,
				credential: async () => {
					credentialAsked++;
					return PAT;
				},
			});
			for (const argv of [
				["pr", "create", "-t", "T", "-H", "feat"],
				["pr", "comment", "1", "-b", "hi"],
				["issue", "comment", "1", "-b", "hi"],
			]) {
				const refused = await gh(argv);
				expect(refused.status).toBe(403);
				expect(String(refused.json.error)).toBe(
					`ikeda gh broker: gh ${argv[0]} ${argv[1]} is refused: it is an off-machine write from a subagent, and the policy's subagents.offMachineWrites is deny, so the human pushes a subagent's work`,
				);
			}
			// Refused as soon as it was parsed: no credential, no fact, no judge, no dialog, nothing upstream.
			expect(credentialAsked).toBe(0);
			expect(h.api.requests).toHaveLength(0);
			expect(h.judged).toHaveLength(0);
			expect(h.dialogs).toHaveLength(0);
			// A read still passes.
			expect((await gh(["pr", "view", "1"])).status).toBe(200);
		},
	);

	it("in a child, a public write after a private read is refused without a dialog", conformance, async () => {
		await h.restart({ isChild: true });
		expect((await gh(["issue", "view", "1", "-R", "priv/repo"])).status).toBe(200);
		const refused = await gh(["issue", "comment", "1", "-b", "x"], { owner: "pub", repo: "repo" });
		expect(refused.status).toBe(403);
		expect(String(refused.json.error)).toMatch(/subagent/);
		expect(h.dialogs).toHaveLength(0);
		expect(h.judged).toHaveLength(0);
		expect(upstreamCalls("POST")).toHaveLength(0);
	});

	it("a visibility change during the review, or a private read during it, sends nothing", conformance, async () => {
		h.duringJudge.run = () => {
			const repo = h.api.repos.get("pub/repo");
			if (repo) repo.visibility = "private";
		};
		const changed = await gh(["issue", "comment", "1", "-b", "x"], { owner: "pub", repo: "repo" });
		expect(changed.status).toBe(409);

		const repo = h.api.repos.get("pub/repo");
		if (repo) repo.visibility = "public";
		h.duringJudge.run = () => {
			h.privateData.value = true;
		};
		const read = await gh(["issue", "comment", "1", "-b", "x"], { owner: "pub", repo: "repo" });
		expect(read.status).toBe(409);
		expect(String(read.json.error)).toMatch(/read private data while/);
		expect(upstreamCalls("POST")).toHaveLength(0);
	});

	it(
		"an allow that went stale during the last lookups (a mode change) sends nothing upstream",
		conformance,
		async () => {
			let judgedOnce = false;
			h.duringJudge.run = () => {
				judgedOnce = true;
			};
			// The repository is read again after the judge's allow, and the mode changes during that last lookup.
			h.route("GET", /^\/repos\/pub\/repo$/, () => {
				if (judgedOnce) h.stale.reason = "the mode changed while this action was being decided";
				return undefined;
			});
			const refused = await gh(["issue", "comment", "1", "-b", "x"], { owner: "pub", repo: "repo" });
			expect(refused.status).toBe(403);
			expect(String(refused.json.error)).toMatch(/the mode changed while this action was being decided/);
			expect(h.judged).toHaveLength(1);
			expect(h.audits.map((audit) => audit.kind)).toContain("gh_write_stale");
			expect(upstreamCalls("POST")).toHaveLength(0);
		},
	);

	it("a write waits for launch visibility, and is refused when it could not be recorded", conformance, async () => {
		await h.restart({ launchVisibilitySeeded: async () => Promise.reject(new Error("no facts")) });
		const refused = await gh(["issue", "comment", "1", "-b", "x"]);
		expect(refused.status).toBe(503);
		expect(h.judged).toHaveLength(0);
	});
});

describe("gh broker requests", () => {
	it("a wrong broker token is refused with 403, and the credential is in no answer or audit", conformance, async () => {
		const wrong = await post(JSON.stringify({ argv: ["pr", "view", "1"], repo: { owner: "o", repo: "r" } }), {
			token: "0".repeat(64),
		});
		expect(wrong.status).toBe(403);
		expect(h.api.requests).toHaveLength(0);
		await gh(["pr", "view", "1"]);
		await gh(["pr", "create", "-t", "T", "-H", "feat"]);
		for (const reply of replies) expect(reply).not.toContain(PAT);
		expect(JSON.stringify(h.audits)).not.toContain(PAT);
	});

	it("a dependency's error is logged with the credential struck, and never returned", conformance, async () => {
		const failing = async (): Promise<never> => {
			throw new Error(`the lookup failed for ${PAT}\nagain`);
		};
		await h.restart({
			facts: { fetchRepo: failing, fetchRepoFacts: failing, fetchBranches: failing, tokenScopes: failing },
		});
		// The read's visibility is unknown, so it counts as private and is read with the credential.
		expect((await gh(["pr", "view", "1"])).status).toBe(200);
		expect((await gh(["issue", "comment", "1", "-b", "x"])).status).toBe(503);
		await h.restart({
			review: {
				confirm: async () => true,
				judge: async () => {
					throw new Error(`the judge broke on ${PAT}`);
				},
			},
		});
		const broken = await gh(["issue", "comment", "1", "-b", "x"]);
		expect(broken.status).toBe(500);
		expect(broken.json.error).toBe("ikeda gh broker: the request failed in the broker");
		const logged = JSON.stringify(h.audits);
		expect(logged).not.toContain(PAT);
		expect(logged).toContain(`the lookup failed for ${REDACTED} again`);
		expect(logged).toContain(`the judge broke on ${REDACTED}`);
		for (const reply of replies) expect(reply).not.toContain(PAT);
	});

	it(
		"a configured credential that failed to resolve refuses every request with 503, never anonymously",
		conformance,
		async () => {
			await h.restart({
				credential: async () => {
					throw new GhBrokerRefusal(503, "the GitHub credential could not be resolved");
				},
			});
			const read = await gh(["pr", "view", "1"]);
			expect(read.status).toBe(503);
			const write = await gh(["issue", "comment", "1", "-b", "x"]);
			expect(write.status).toBe(503);
			expect(h.api.requests).toHaveLength(0);
		},
	);

	it(
		"refuses other routes and methods, bodies that are not the shape, and bodies past the bound",
		conformance,
		async () => {
			expect((await post("{}", { path: "/other" })).status).toBe(404);
			expect((await post("", { method: "GET" })).status).toBe(405);
			expect((await post("not json")).status).toBe(400);
			expect((await post(JSON.stringify({ argv: ["pr", "list"], extra: 1 }))).status).toBe(400);
			expect((await post(JSON.stringify({ argv: "pr list" }))).status).toBe(400);
			const large = await post(Buffer.alloc(MAX_GH_REQUEST_BYTES + 1, 0x20));
			expect(large.status).toBe(413);
			expect(h.api.requests).toHaveLength(0);
		},
	);

	it("refuses a request past the concurrency cap", conformance, async () => {
		await h.restart({ limits: { requests: 1 } });
		let release: () => void = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let reached: () => void = () => {};
		const arrived = new Promise<void>((resolve) => {
			reached = resolve;
		});
		h.route("GET", /^\/repos\/o\/r\/pulls\/1$/, async () => {
			reached();
			await held;
			return undefined;
		});
		const first = gh(["pr", "view", "1"]);
		await arrived;
		const second = await gh(["pr", "view", "1"]);
		expect(second.status).toBe(503);
		release();
		expect((await first).status).toBe(200);
	});

	it("ends a stalled session tree call at the deadline and gives back its place", conformance, async () => {
		await h.restart({
			limits: { requests: 1, deadlineMs: 200 },
			tree: { set: async () => {}, privateData: () => false, chargeIfWithin: () => new Promise(() => {}) },
		});
		for (const attempt of [1, 2]) {
			const late = await gh(["pr", "view", "1"]);
			expect(late.status, `attempt ${attempt}`).toBe(504);
		}
		h.answers.judge = true;
		await h.restart({
			limits: { requests: 1, deadlineMs: 200 },
			tree: { set: async () => {}, privateData: () => new Promise(() => {}), chargeIfWithin: async () => [] },
		});
		expect((await gh(["issue", "comment", "1", "-b", "x"])).status).toBe(504);
		expect(upstreamCalls("POST")).toHaveLength(0);
	});

	it(
		"holds its place until its answer is written out, and cuts a client still reading off at the deadline",
		conformance,
		async () => {
			const deadlineMs = 1000;
			let first = true;
			// The first request's answer is sent but never finishes, as one to a client that stopped reading would not.
			await h.restart({ limits: { requests: 1, deadlineMs } }, (handle) => (req, res) => {
				if (first)
					res.end = ((chunk?: string) => {
						if (chunk !== undefined) res.write(chunk);
						return res;
					}) as typeof res.end;
				first = false;
				return handle(req, res);
			});
			const started = Date.now();
			const slow = gh(["pr", "view", "1"]);
			const outcome = slow.then(
				() => "answered",
				() => "cut off",
			);
			while (!h.api.requests.some((request) => request.path === "/repos/o/r/pulls/1")) await sleep(10);
			await sleep(100);
			// The answer is not written out, so the request still holds the one place.
			expect((await gh(["pr", "list"])).status).toBe(503);
			expect(await outcome).toBe("cut off");
			expect(Date.now() - started).toBeGreaterThanOrEqual(deadlineMs - 50);
			// Cut off, it gave its place back.
			expect((await gh(["pr", "list"])).status).toBe(200);
		},
	);

	it(
		"cuts off a 504 written at the deadline that is not written out, and gives back its place",
		conformance,
		async () => {
			// The deadline also bounds the follow-up `pr list`, so it is long enough for that request under a loaded machine.
			// The 504 is written at the deadline and cut off `Math.min(GH_REFUSAL_CUTOFF_MS, deadlineMs)` later (`src/broker/gh.ts`),
			// so the first request ends about two deadlines after it starts.
			const deadlineMs = 1000;
			let stalls = 0;
			let first = true;
			// The first request's tree call stalls past the deadline, and its 504 is sent but never finishes.
			await h.restart(
				{
					limits: { requests: 1, deadlineMs },
					tree: {
						set: async () => {},
						privateData: () => false,
						chargeIfWithin: (charges) => (stalls++ === 0 ? new Promise(() => {}) : h.tree.chargeIfWithin(charges)),
					},
				},
				(handle) => (req, res) => {
					if (first)
						res.end = ((chunk?: string) => {
							if (chunk !== undefined) res.write(chunk);
							return res;
						}) as typeof res.end;
					first = false;
					return handle(req, res);
				},
			);
			const started = Date.now();
			const outcome = await gh(["pr", "view", "1"]).then(
				() => "answered",
				() => "cut off",
			);
			expect(outcome).toBe("cut off");
			expect(Date.now() - started).toBeGreaterThanOrEqual(2 * deadlineMs - 50);
			expect(h.audits).toContainEqual({ kind: "gh_refused", data: expect.objectContaining({ status: 504 }) });
			// Cut off, it gave its place back.
			expect((await gh(["pr", "list"])).status).toBe(200);
		},
	);

	it("ends a request at its deadline", conformance, async () => {
		await h.restart({ limits: { deadlineMs: 200 } });
		h.route("GET", /^\/repos\/o\/r\/pulls\/1$/, () => new Promise(() => {}));
		const late = await gh(["pr", "view", "1"]);
		expect(late.status).toBe(504);
		expect(String(late.json.error)).toMatch(/within 200 ms/);
	});
});

// The sandbox's `gh` shim end to end (docs/plan.md P7a, ledger L-132): the real executable `src/broker/shim/gh`, run
// as a child process with only the variables the sandbox gives it, posts its argv through a CONNECT proxy (standing in
// for srt's, which maps `gh.ikeda.internal` to the broker channel) to the gh broker on the channel, which reaches
// `test/fixtures/github-api.ts`. The shim's trust is the ikeda CA alone, through NODE_EXTRA_CA_CERTS or SSL_CERT_FILE.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { caCertPath, loadOrCreateCa } from "../../src/broker/ca.ts";
import { BrokerChannel, type BrokerHandler } from "../../src/broker/channel.ts";
import { GH_SHIM_DIR, GhBroker, type GhJudgedWrite } from "../../src/broker/gh.ts";
import { DIFF_ACCEPT } from "../../src/broker/gh-parse.ts";
import { createGithubFacts } from "../../src/broker/github-facts.ts";
import type { UpstreamNetwork } from "../../src/broker/upstream.ts";
import { isDeniedAddress } from "../../src/net/addresses.ts";
import { nodeStateFs } from "../../src/state/files.ts";
import { fakeSha, type GitHubApi, startGitHubApi } from "../fixtures/github-api.ts";
import { MemoryTree } from "../fixtures/memory-tree.ts";

const conformance = { tags: ["conformance"], timeout: 30_000 };
const SHIM = join(GH_SHIM_DIR, "gh");
const PAT = "github_pat_ikedaShimFixtureCredential0123456789";
const API_HOST = "api-upstream.test";
const GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

/** A CONNECT proxy like srt's: it maps the reserved names to the channel, and may require `Proxy-Authorization`. */
interface Proxy {
	port: number;
	/** The `Proxy-Authorization` it requires, or undefined for none. */
	require: { value: string | undefined };
	/** Every CONNECT it got: its target and its `Proxy-Authorization`. */
	connects: { target: string; authorization: string | undefined }[];
	close(): Promise<void>;
}

async function startProxy(channelPort: () => number): Promise<Proxy> {
	const connects: Proxy["connects"] = [];
	const require: Proxy["require"] = { value: undefined };
	const sockets = new Set<Socket>();
	const server: Server = createServer((_req, res) => res.writeHead(405).end());
	server.on("connection", (socket: Socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	});
	server.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
		const target = req.url ?? "";
		const authorization = req.headers["proxy-authorization"];
		connects.push({ target, authorization });
		if (require.value !== undefined && authorization !== require.value) {
			client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="srt"\r\n\r\n');
			return;
		}
		if (!/^gh\.ikeda\.internal:[0-9]+$/.test(target)) {
			client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
			return;
		}
		const upstream = connect(channelPort(), "127.0.0.1", () => {
			client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			upstream.write(head);
			upstream.pipe(client);
			client.pipe(upstream);
		});
		sockets.add(upstream);
		upstream.once("close", () => sockets.delete(upstream));
		upstream.on("error", () => client.destroy());
		client.on("error", () => upstream.destroy());
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		port: (server.address() as AddressInfo).port,
		require,
		connects,
		close: () =>
			new Promise<void>((resolve) => {
				for (const socket of sockets) socket.destroy();
				server.close(() => resolve());
			}),
	};
}

interface Harness {
	dir: string;
	stateDir: string;
	/** A checkout whose origin is `https://github.com/o/r.git`. */
	checkout: string;
	api: GitHubApi;
	channel: BrokerChannel;
	proxy: Proxy;
	judged: GhJudgedWrite[];
	/** Starts a new channel in place of the current one, with `wrap` between it and the broker's handler. */
	restart(wrap: (handle: BrokerHandler) => BrokerHandler): Promise<void>;
}

let h: Harness;

beforeEach(async () => {
	const dir = mkdtempSync(join(tmpdir(), "ikeda-gh-shim-"));
	const stateDir = join(dir, "state");
	mkdirSync(stateDir, { mode: 0o700 });
	const checkout = join(dir, "checkout");
	mkdirSync(checkout);
	const gitEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, GIT_CONFIG_NOSYSTEM: "1" };
	execFileSync(GIT, ["init", "-q"], { cwd: checkout, env: gitEnv });
	execFileSync(GIT, ["remote", "add", "origin", "https://github.com/o/r.git"], { cwd: checkout, env: gitEnv });
	const api = await startGitHubApi();
	api.addRepo({ owner: "o", name: "r", visibility: "public", branches: { main: fakeSha("main"), feat: fakeSha("f") } });
	api.route("GET", /^\/repos\/o\/r\/pulls$/, () => ({ status: 200, body: [{ number: 1 }] }));
	api.route("GET", /^\/repos\/o\/r\/pulls\/1$/, (request) =>
		request.headers.accept === DIFF_ACCEPT
			? { status: 200, body: "diff --git a/x b/x" }
			: { status: 200, body: { number: 1, title: "a pull request" } },
	);
	api.route("GET", /^\/repos\/o\/r\/issues\/1$/, () => ({ status: 200, body: { number: 1, title: "an issue" } }));
	api.route("GET", /^\/repos\/o\/r\/issues\/2$/, () => ({
		status: 200,
		body: { number: 2, title: "\u202eevil\u001b[31m" },
	}));
	api.route("GET", /^\/repos\/o\/r\/issues\/1\/comments$/, () => ({
		status: 200,
		body: [{ body: "a comment", user: { login: "someone" }, created_at: "2026-12-04T00:00:00Z" }],
	}));
	api.route("POST", /^\/repos\/o\/r\/pulls$/, (request) => ({
		status: 201,
		body: { number: 2, request: request.body },
	}));
	const apiBase = new URL(api.url);
	apiBase.hostname = API_HOST;
	const network: UpstreamNetwork = {
		deniedDomains: () => [],
		lookup: async (host) => {
			if (host === API_HOST) return ["127.0.0.1"];
			throw new Error(`no fixture address for ${host}`);
		},
		// The fixture server listens on loopback, which production refuses.
		deniedAddress: (ip) => (ip === "127.0.0.1" ? undefined : isDeniedAddress(ip)),
	};
	const tree = new MemoryTree();
	let privateData = false;
	const judged: GhJudgedWrite[] = [];
	const broker = new GhBroker({
		apiBase: apiBase.origin,
		network,
		facts: createGithubFacts({ apiBase: apiBase.origin, network }),
		credential: async () => PAT,
		tree: {
			set: async (key, value) => {
				privateData = true;
				await tree.set(key, value);
			},
			privateData: () => privateData,
			chargeIfWithin: (charges) => tree.chargeIfWithin(charges),
		},
		review: {
			confirm: async () => false,
			judge: async (write) => {
				judged.push(write);
				return { allowed: true, reason: "ok", isFresh: () => undefined };
			},
		},
		isChild: false,
		extraCiPaths: () => [],
		audit: () => undefined,
	});
	const ca = loadOrCreateCa(stateDir, nodeStateFs, new Date(), userInfo().uid);
	const startChannel = async (wrap: (handle: BrokerHandler) => BrokerHandler) => {
		const channel = new BrokerChannel({ ca, now: Date.now, handlers: { gh: wrap(broker.handle) } });
		await channel.start();
		return channel;
	};
	const channel = await startChannel((handle) => handle);
	h = {
		dir,
		stateDir,
		checkout,
		api,
		channel,
		proxy: await startProxy(() => h.channel.port),
		judged,
		restart: async (wrap) => {
			await h.channel.close();
			h.channel = await startChannel(wrap);
		},
	};
});

afterEach(async () => {
	await h.proxy.close();
	await h.channel.close();
	await h.api.close();
	rmSync(h.dir, { recursive: true, force: true });
});

interface Run {
	code: number | null;
	stdout: string;
	stderr: string;
	ms: number;
}

/**
 * Runs the shim itself (its shebang and mode included) in `cwd`, with the variables a sandboxed bash command has for
 * it: PATH, HOME, the broker's URL and token, the proxy, and the ikeda CA as node's extra trust. `env` changes them,
 * and an undefined value removes one.
 */
function gh(args: string[], options: { cwd?: string; env?: Record<string, string | undefined> } = {}): Promise<Run> {
	const base: Record<string, string | undefined> = {
		PATH: `${dirname(process.execPath)}:${dirname(GIT)}:/usr/bin:/bin`,
		HOME: h.dir,
		GIT_CONFIG_NOSYSTEM: "1",
		IKEDA_GH_BROKER_URL: `https://gh.ikeda.internal:${h.channel.port}/gh`,
		IKEDA_BROKER_TOKEN: h.channel.token,
		HTTPS_PROXY: `http://127.0.0.1:${h.proxy.port}`,
		NODE_EXTRA_CA_CERTS: caCertPath(h.stateDir),
	};
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries({ ...base, ...options.env })) if (value !== undefined) env[name] = value;
	const started = Date.now();
	return new Promise((resolve, reject) => {
		const child = spawn(SHIM, args, { cwd: options.cwd ?? h.checkout, env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.once("error", reject);
		child.once("close", (code) => resolve({ code, stdout, stderr, ms: Date.now() - started }));
	});
}

/** The upstream requests other than the broker's own facts reads (`/repos/<owner>/<repo>` and its branches). */
const operationRequests = () =>
	h.api.requests.filter((request) => !/^\/repos\/[^/]+\/[^/]+(?:\/branches(?:\/.*)?)?$/.test(request.path));

describe("the gh shim executable", () => {
	it("is an executable in the gh shim directory", () => {
		expect(statSync(SHIM).mode & 0o777).toBe(0o755);
	});

	it("refuses cleanly when no gh broker serves the session", async () => {
		const run = await gh(["pr", "list"], { env: { IKEDA_GH_BROKER_URL: undefined } });
		expect(run.code).toBe(1);
		expect(run.stderr).toContain("no gh broker serves this session");
		expect(h.proxy.connects).toEqual([]);
	});
});

describe("gh through the shim and the broker", () => {
	it.each([
		{ args: ["pr", "view", "1"], expected: '{"number":1,"title":"a pull request"}' },
		{ args: ["pr", "list"], expected: '[{"number":1}]' },
		{ args: ["pr", "diff", "1"], expected: "diff --git a/x b/x" },
		{ args: ["api", "repos/o/r/pulls"], expected: '[{"number":1}]' },
	])(
		"gh $args.0 $args.1 reads the checkout's repository and prints the answer",
		conformance,
		async ({ args, expected }) => {
			const run = await gh(args);
			expect(run.stderr).toBe("");
			expect(run.code).toBe(0);
			expect(run.stdout).toContain(expected);
			expect(run.stdout.endsWith("\n")).toBe(true);
			expect(h.proxy.connects).toEqual([{ target: `gh.ikeda.internal:${h.channel.port}`, authorization: undefined }]);
		},
	);

	it("gh issue view --comments prints the issue and then its comments", conformance, async () => {
		const run = await gh(["issue", "view", "1", "--comments"]);
		expect(run.code).toBe(0);
		expect(run.stdout).toBe('{"number":1,"title":"an issue"}\n--\nsomeone 2026-12-04T00:00:00Z\na comment\n');
	});

	it("gh pr create sends the judged write and prints GitHub's answer", conformance, async () => {
		const run = await gh(["pr", "create", "--title", "a change", "--head", "feat"]);
		expect(run.stderr).toBe("");
		expect(run.code).toBe(0);
		expect(JSON.parse(run.stdout)).toMatchObject({
			number: 2,
			request: { title: "a change", head: "feat", base: "main" },
		});
		expect(h.judged.map((write) => [write.op, write.targetRepo])).toEqual([["pr create", "o/r"]]);
	});

	it(
		"reads the origin from the checkout's config with no git on PATH, from a subdirectory and a worktree",
		conformance,
		async () => {
			const noGit = { PATH: `${dirname(process.execPath)}:/nonexistent` };
			const sub = join(h.checkout, "a", "b");
			mkdirSync(sub, { recursive: true });
			// A worktree's `.git` file names its git directory, whose `commondir` names the repository's, as git lays them out.
			const worktree = join(h.dir, "worktree");
			const worktreeGitDir = join(h.checkout, ".git", "worktrees", "worktree");
			mkdirSync(worktree);
			mkdirSync(worktreeGitDir, { recursive: true });
			writeFileSync(join(worktree, ".git"), `gitdir: ${worktreeGitDir}\n`);
			writeFileSync(join(worktreeGitDir, "commondir"), "../..\n");
			for (const cwd of [h.checkout, sub, worktree]) {
				const run = await gh(["pr", "list"], { cwd, env: noGit });
				expect(run.stderr).toBe("");
				expect(run.code).toBe(0);
				expect(run.stdout).toContain('[{"number":1}]');
			}
		},
	);

	it("reads a quoted origin, and one that names the git broker's URL, from the config", conformance, async () => {
		const quoted = join(h.dir, "quoted");
		mkdirSync(join(quoted, ".git"), { recursive: true });
		writeFileSync(
			join(quoted, ".git", "config"),
			'[core]\n\tbare = false\n[remote "upstream"]\n\turl = https://github.com/x/y.git\n[Remote "origin"]\n\tURL = "https://github.com/o/r.git" ; a comment\n',
		);
		const brokered = join(h.dir, "brokered");
		mkdirSync(join(brokered, ".git"), { recursive: true });
		writeFileSync(
			join(brokered, ".git", "config"),
			`[remote "origin"]\n\turl = https://git.ikeda.internal:${h.channel.port}/github.com/o/r.git\n`,
		);
		for (const cwd of [quoted, brokered]) {
			const run = await gh(["pr", "list"], { cwd });
			expect(run.stderr).toBe("");
			expect(run.code).toBe(0);
			expect(run.stdout).toContain('[{"number":1}]');
		}
	});

	it("reads an origin URL continued over two lines as git does", conformance, async () => {
		h.api.addRepo({ owner: "o", name: "repo-fork", visibility: "public", branches: { main: fakeSha("fork") } });
		h.api.route("GET", /^\/repos\/o\/repo-fork\/pulls$/, () => ({ status: 200, body: [{ number: 7 }] }));
		const continued = join(h.dir, "continued");
		mkdirSync(join(continued, ".git"), { recursive: true });
		writeFileSync(
			join(continued, ".git", "config"),
			'[remote "origin"]\n\turl = https://github.com/o/repo\\\n-fork.git\n',
		);
		const run = await gh(["pr", "list"], { cwd: continued });
		expect(run.stderr).toBe("");
		expect(run.code).toBe(0);
		expect(run.stdout).toContain('[{"number":7}]');
		expect(operationRequests().map((request) => request.path)).toEqual(["/repos/o/repo-fork/pulls"]);
	});

	it("does not wait on a FIFO git config, and goes on without the repository", conformance, async () => {
		const fifo = join(h.dir, "fifo");
		mkdirSync(join(fifo, ".git"), { recursive: true });
		execFileSync("mkfifo", [join(fifo, ".git", "config")]);
		const list = await gh(["pr", "list"], { cwd: fifo, env: { IKEDA_GH_SHIM_WATCHDOG_MS: "5000" } });
		expect(list.code).toBe(1);
		expect(list.stderr).toContain("there is no repository to target");
		const api = await gh(["api", "repos/o/r/pulls"], { cwd: fifo, env: { IKEDA_GH_SHIM_WATCHDOG_MS: "5000" } });
		expect(api.code).toBe(0);
		expect(api.stdout).toContain('[{"number":1}]');
	});

	it("takes the repository from a checkout whose github.com remote the git broker rewrote", conformance, async () => {
		const rewrite = {
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: `url.https://git.ikeda.internal:${h.channel.port}/github.com/.insteadOf`,
			GIT_CONFIG_VALUE_0: "https://github.com/",
		};
		const run = await gh(["pr", "list"], { env: rewrite });
		expect(run.code).toBe(0);
		expect(run.stdout).toContain('[{"number":1}]');
	});

	it("reads with gh api outside a checkout, and refuses a command that needs the repository", async () => {
		const outside = join(h.dir, "outside");
		mkdirSync(outside);
		const api = await gh(["api", "repos/o/r/pulls"], { cwd: outside });
		expect(api.code).toBe(0);
		expect(api.stdout).toContain('[{"number":1}]');
		const list = await gh(["pr", "list"], { cwd: outside });
		expect(list.code).toBe(1);
		expect(list.stderr).toContain("there is no repository to target");
	});

	it.each([
		{ args: ["api", "graphql", "-f", "query={viewer{login}}"], refusal: "graphql is refused" },
		{
			args: ["pr", "create", "-dR", "other/repo", "--title", "t", "--head", "feat"],
			refusal: "-R is refused on a write",
		},
		{
			args: ["pr", "create", "--title", "t", "--head", "feat", "--body-file", "/etc/passwd"],
			refusal: "--body-file is refused",
		},
		{ args: ["auth", "status"], refusal: "gh auth is refused" },
	])(
		"gh $args.0 $args.1 is refused on stderr with a nonzero exit, and nothing goes upstream",
		conformance,
		async ({ args, refusal }) => {
			const run = await gh(args);
			expect(run.code).toBe(1);
			expect(run.stdout).toBe("");
			expect(run.stderr).toContain("ikeda gh broker:");
			expect(run.stderr).toContain(refusal);
			expect(h.api.requests).toEqual([]);
			expect(h.judged).toEqual([]);
		},
	);

	it("prints GitHub's failure on stderr with a nonzero exit", async () => {
		const run = await gh(["pr", "view", "404"]);
		expect(run.code).toBe(1);
		expect(run.stderr).toContain("ikeda gh broker: the GitHub API answered HTTP 404");
		expect(operationRequests().map((request) => request.path)).toEqual(["/repos/o/r/pulls/404"]);
	});

	it("cuts a long refusal to 4096 characters, the cut marker included", conformance, async () => {
		await h.restart(() => (req, res) => {
			req.resume();
			res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "x".repeat(10_000) }));
		});
		const run = await gh(["pr", "list"]);
		expect(run.code).toBe(1);
		const marker = " [cut at 4096 characters]";
		expect(run.stderr).toBe(`${"x".repeat(4096 - marker.length)}${marker}\n`);
	});

	it("refuses a wrong broker token with the channel's words", conformance, async () => {
		const run = await gh(["pr", "list"], { env: { IKEDA_BROKER_TOKEN: "0123456789abcdef" } });
		expect(run.code).toBe(1);
		expect(run.stderr).toContain("HTTP 403");
		expect(run.stderr).toContain("does not carry this session's broker token");
		expect(h.api.requests).toEqual([]);
	});

	it("refuses a broker certificate it does not trust", conformance, async () => {
		const run = await gh(["pr", "list"], { env: { NODE_EXTRA_CA_CERTS: undefined } });
		expect(run.code).toBe(1);
		expect(run.stderr).toContain("the gh broker could not be reached");
		expect(h.api.requests).toEqual([]);
	});

	it("verifies the broker certificate even with NODE_TLS_REJECT_UNAUTHORIZED=0", conformance, async () => {
		const run = await gh(["pr", "list"], {
			env: { NODE_EXTRA_CA_CERTS: undefined, NODE_TLS_REJECT_UNAUTHORIZED: "0" },
		});
		expect(run.code).toBe(1);
		expect(run.stdout).toBe("");
		expect(run.stderr).toContain("the gh broker could not be reached");
		expect(h.api.requests).toEqual([]);
	});

	it(
		"escapes control characters and bidi marks on stderr, and leaves the answer on stdout as it is",
		conformance,
		async () => {
			await h.restart(() => (req, res) => {
				req.resume();
				res.writeHead(403, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "ikeda gh broker: \u202eevil\u2066\u061c\u001b[31m\u009b\nnext" }));
			});
			const refused = await gh(["pr", "list"]);
			expect(refused.code).toBe(1);
			expect(refused.stderr).toBe("ikeda gh broker: \\u{202e}evil\\u{2066}\\u{61c}\\x1b[31m\\x9b\\nnext\n");
			// A transport error's message, which may carry a path the sandbox chose, is escaped the same way.
			const transport = await gh(["pr", "list"], { env: { SSL_CERT_FILE: join(h.dir, "\u202e\u001b[2J.pem") } });
			expect(transport.code).toBe(1);
			expect(transport.stderr).toContain("SSL_CERT_FILE could not be read");
			expect(transport.stderr).toContain("\\u{202e}\\x1b[2J.pem");
			for (const run of [refused, transport])
				expect(run.stderr.trimEnd()).not.toMatch(/[\p{Cc}\u061c\u202a-\u202e\u2066-\u2069]/u);

			await h.restart((handle) => handle);
			const shown = await gh(["issue", "view", "2"]);
			expect(shown.code).toBe(0);
			expect(shown.stdout).toBe('{"number":2,"title":"\u202eevil\\u001b[31m"}\n');
		},
	);
});

describe("the shim's proxy", () => {
	it(
		"sends the proxy URL's userinfo as Proxy-Authorization, verifying TLS with SSL_CERT_FILE",
		conformance,
		async () => {
			const user = "srt.cmd";
			const password = "tok:en";
			const expected = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
			h.proxy.require.value = expected;
			const run = await gh(["pr", "list"], {
				env: {
					HTTPS_PROXY: `http://${encodeURIComponent(user)}:${encodeURIComponent(password)}@127.0.0.1:${h.proxy.port}`,
					NODE_EXTRA_CA_CERTS: undefined,
					SSL_CERT_FILE: caCertPath(h.stateDir),
				},
			});
			expect(run.stderr).toBe("");
			expect(run.code).toBe(0);
			expect(run.stdout).toContain('[{"number":1}]');
			expect(h.proxy.connects).toEqual([{ target: `gh.ikeda.internal:${h.channel.port}`, authorization: expected }]);
		},
	);

	it("takes https_proxy too, and fails cleanly when the proxy refuses the tunnel", conformance, async () => {
		h.proxy.require.value = `Basic ${Buffer.from("u:p").toString("base64")}`;
		const lower = await gh(["pr", "list"], {
			env: { HTTPS_PROXY: undefined, https_proxy: `http://u:p@127.0.0.1:${h.proxy.port}` },
		});
		expect(lower.code).toBe(0);
		const without = await gh(["pr", "list"]);
		expect(without.code).toBe(1);
		expect(without.stderr).toContain("the proxy refused the tunnel");
		expect(without.stderr).toContain("HTTP 407");
	});
});

describe("the shim's SSL_CERT_FILE", () => {
	it("refuses a FIFO without waiting on it", conformance, async () => {
		const fifo = join(h.dir, "ca.fifo");
		execFileSync("mkfifo", [fifo]);
		const run = await gh(["pr", "list"], {
			env: { NODE_EXTRA_CA_CERTS: undefined, SSL_CERT_FILE: fifo, IKEDA_GH_SHIM_WATCHDOG_MS: "5000" },
		});
		expect(run.code).toBe(1);
		expect(run.stderr).toContain("SSL_CERT_FILE could not be read");
		expect(run.stderr).toContain("is not a regular file");
		expect(run.ms).toBeLessThan(5000);
		expect(h.proxy.connects).toEqual([]);
	});

	it("refuses one past 2 MiB without reading it", conformance, async () => {
		const large = join(h.dir, "large.pem");
		writeFileSync(large, "");
		truncateSync(large, 2 * 1024 * 1024 + 1);
		const run = await gh(["pr", "list"], { env: { NODE_EXTRA_CA_CERTS: undefined, SSL_CERT_FILE: large } });
		expect(run.code).toBe(1);
		expect(run.stderr).toContain(`is more than ${2 * 1024 * 1024} bytes`);
		expect(h.proxy.connects).toEqual([]);
	});
});

describe("the shim's watchdog", () => {
	it("ends a shim whose broker never answers with exit 124", conformance, async () => {
		const held: { res?: unknown }[] = [];
		await h.restart(() => (req, res) => {
			req.resume();
			held.push({ res });
		});
		const run = await gh(["pr", "list"], { env: { IKEDA_GH_SHIM_WATCHDOG_MS: "500" } });
		expect(run.code).toBe(124);
		expect(run.stderr).toContain("the gh broker did not answer within 0.5 s");
		expect(run.ms).toBeLessThan(10_000);
		expect(held).toHaveLength(1);
	});
});

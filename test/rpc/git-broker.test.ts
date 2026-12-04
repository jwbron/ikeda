// The git broker end to end (docs/plan.md P6 `brokers/git.ts` tests): a real git client, configured as the sandbox's
// git is (`sandbox/bash.ts` `gitBrokerConfig`), reaches the broker on the broker channel over TLS by its reserved name,
// and the broker reaches `test/fixtures/git-server.ts` through a recording proxy, with the mock GitHub REST API for its
// facts. The client holds only the channel's capability token, never the upstream credential.
import { execFile, spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, request, type Server } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { caCertPath, loadOrCreateCa } from "../../src/broker/ca.ts";
import { BrokerChannel } from "../../src/broker/channel.ts";
import {
	GitBroker,
	type GitBrokerDeps,
	type GitBrokerLimits,
	GitBrokerRefusal,
	type GitDialogTrigger,
	type GitPushSummary,
	type GitUpstream,
	githubBasicCredential,
	MAX_UPLOAD_REQUEST_BYTES,
	outboundPrelude,
	readBody,
} from "../../src/broker/git.ts";
import { createGithubFacts, MAX_FACTS_RESPONSE_BYTES } from "../../src/broker/github-facts.ts";
import { encodeReportStatus } from "../../src/broker/pktline.ts";
import { pinnedFetch, type UpstreamNetwork } from "../../src/broker/upstream.ts";
import { isDeniedAddress } from "../../src/net/addresses.ts";
import { SESSION_BYTES_KEY } from "../../src/net/decider.ts";
import { gitBrokerConfig, gitConfigEnv } from "../../src/sandbox/bash.ts";
import {
	createGitBrokerWorker,
	findTrustedGit,
	type GitBrokerWorker,
	type GitBrokerWorkerOptions,
	type MirrorTarget,
	mirrorLockPaths,
	mirrorsDir,
	type PushAnalysis,
} from "../../src/scan/git-broker-worker.ts";
import { agentBranches, agentBranchTips, branchesPath } from "../../src/state/branches.ts";
import { nodeBranchesFs, nodeStateFs } from "../../src/state/files.ts";
import { type GitServer, startGitServer } from "../fixtures/git-server.ts";
import { type GitHubApi, startGitHubApi } from "../fixtures/github-api.ts";
import { MemoryTree } from "../fixtures/memory-tree.ts";

const conformance = { tags: ["conformance"], timeout: 60_000 };
const PAT = "github_pat_ikedaFixtureCredential0123456789";
const BASIC_CREDENTIAL = githubBasicCredential(PAT);
const BASIC = `Basic ${BASIC_CREDENTIAL}`;
/** The upstream's host name, which only the broker's injected resolver knows: it resolves to the loopback proxy. */
const UPSTREAM_HOST = "git-upstream.test";
/** The REST API's host name, which the injected resolver answers with `Config.restAddress`. */
const API_HOST = "api-upstream.test";
const ZERO = "0".repeat(40);

/** An http proxy in front of the git server that records each request's path, Authorization, and body. */
interface Recorded {
	method: string;
	path: string;
	authorization: string | undefined;
	body: Buffer;
}

/** An answer the proxy gives instead of forwarding, for the requests `match` picks. */
interface ProxyFailure {
	match: (path: string) => boolean;
	status: number;
	body: string | Buffer;
	/** Sends the status and body but never ends the answer, so only the broker closing the connection ends it. */
	hang?: boolean;
}

async function startRecordingProxy(
	target: string,
	onRequest: (path: string) => void,
): Promise<{
	port: number;
	recorded: Recorded[];
	failure: { next: ProxyFailure | undefined; hungClosed: number };
	close(): Promise<void>;
}> {
	const recorded: Recorded[] = [];
	const failure: { next: ProxyFailure | undefined; hungClosed: number } = { next: undefined, hungClosed: 0 };
	const server: Server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const body = Buffer.concat(chunks);
			recorded.push({ method: req.method ?? "", path: req.url ?? "", authorization: req.headers.authorization, body });
			onRequest(req.url ?? "");
			const fail = failure.next;
			if (fail?.match(req.url ?? "")) {
				res.writeHead(fail.status, { "content-type": "text/plain" });
				if (fail.hang) {
					res.once("close", () => failure.hungClosed++);
					res.write(fail.body);
				} else res.end(fail.body);
				return;
			}
			const headers = { ...req.headers };
			delete headers.host;
			delete headers["transfer-encoding"];
			headers["content-length"] = String(body.length);
			const upstream = request(
				new URL(req.url ?? "/", target),
				{ method: req.method, headers, agent: false },
				(answer: IncomingMessage) => {
					res.writeHead(answer.statusCode ?? 502, answer.headers);
					answer.pipe(res);
				},
			);
			upstream.on("error", () => res.destroy());
			upstream.end(body);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		port: (server.address() as AddressInfo).port,
		recorded,
		failure,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

/** What a test changes in the broker's network policy and budget. */
interface Config {
	deniedDomains: string[];
	/** Checks the upstream's addresses as production does, which refuses the loopback fixture. */
	productionAddresses: boolean;
	sessionBytes: number;
	/** The address the REST API's host name resolves to. */
	restAddress: string;
	/** While set, every lookup stalls and never answers. */
	stallLookup: boolean;
}

interface Harness {
	dir: string;
	home: string;
	server: GitServer;
	api: GitHubApi;
	proxy: Awaited<ReturnType<typeof startRecordingProxy>>;
	channel: BrokerChannel;
	privateData: { value: boolean };
	dialogs: { trigger: GitDialogTrigger; push: GitPushSummary }[];
	judged: GitPushSummary[];
	/** The signal each judged push's request ends with. */
	judgeSignals: (AbortSignal | undefined)[];
	/** While set, the judge waits for it (or for its request to end) before it answers. */
	judgeHold: { until: Promise<void> | undefined };
	/** While set, runs while the judge judges, as a change upstream during the dialogs and the judge would. */
	duringJudge: { run: (() => void) | undefined };
	audits: { kind: string; data: unknown }[];
	analyses: { received: Buffer; analysis: PushAnalysis }[];
	answers: { confirm: boolean; judge: boolean };
	config: Config;
	budget: MemoryTree;
	/** Every argument list and environment host git was run with. */
	hostGitLog: string;
	env: NodeJS.ProcessEnv;
	/** The real worker's options, for a test that makes another worker, as another ikeda process would have. */
	workerOptions: GitBrokerWorkerOptions;
	/** In order: each host name looked up (`lookup <host>`), each REST request, and each receive-pack upstream. */
	events: string[];
	/** Starts a new broker and channel with these changes, in place of the current ones. */
	restart(changes: BrokerChanges): Promise<void>;
}

/** What `restart` changes in a new broker: its limits, its upstream's fields, and its other deps. */
interface BrokerChanges {
	limits?: Partial<GitBrokerLimits>;
	upstream?: Partial<GitUpstream>;
	deps?: Partial<Pick<GitBrokerDeps, "launchVisibilitySeeded" | "worker" | "isChild">>;
}

let h: Harness;

/** A git that records its arguments and environment, then runs the trusted git. */
function recordingGit(dir: string, real: string, log: string): string {
	const quote = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;
	const path = join(dir, "recording-git");
	writeFileSync(
		path,
		`#!/bin/sh\n{ printf '%s\\n' '--- argv' "$@" '--- env'; env; } >> ${quote(log)}\nexec ${quote(real)} "$@"\n`,
	);
	chmodSync(path, 0o755);
	return path;
}

beforeEach(async () => {
	const dir = mkdtempSync(join(tmpdir(), "ikeda-git-broker-"));
	const home = join(dir, "home");
	const stateDir = join(dir, "state");
	mkdirSync(home);
	mkdirSync(stateDir, { mode: 0o700 });
	const server = await startGitServer();
	const api = await startGitHubApi();
	const events: string[] = [];
	const proxy = await startRecordingProxy(server.url, (path) => {
		if (path.endsWith("/git-receive-pack")) events.push("receive-pack");
	});
	api.route("GET", /^\/repos\//, (request) => {
		events.push(`rest ${request.path}`);
		return undefined;
	});
	const apiBase = new URL(api.url);
	apiBase.hostname = API_HOST;
	const ca = loadOrCreateCa(stateDir, nodeStateFs, new Date(), userInfo().uid);
	const trusted = await findTrustedGit((process.env.PATH ?? "").split(":"), { roots: [dir], caseInsensitive: false });
	if (trusted === undefined) throw new Error("no git on PATH");
	const hostGitLog = join(dir, "host-git.log");
	const workerOptions: GitBrokerWorkerOptions = {
		git: recordingGit(dir, trusted, hostGitLog),
		path: process.env.PATH ?? "/usr/bin:/bin",
		stateDir,
		mirrorLock: { waitMs: 400, stepMs: 20 },
	};
	const real = createGitBrokerWorker(workerOptions);
	const analyses: Harness["analyses"] = [];
	const worker: GitBrokerWorker = {
		...real,
		analyzeAndRepackPush: async (input) => {
			const analysis = await real.analyzeAndRepackPush(input);
			analyses.push({ received: input.pack, analysis });
			return analysis;
		},
	};
	const privateData = { value: false };
	const dialogs: Harness["dialogs"] = [];
	const judged: GitPushSummary[] = [];
	const judgeSignals: Harness["judgeSignals"] = [];
	const judgeHold: Harness["judgeHold"] = { until: undefined };
	const duringJudge: Harness["duringJudge"] = { run: undefined };
	const audits: Harness["audits"] = [];
	const answers = { confirm: true, judge: true };
	const config: Config = {
		deniedDomains: [],
		productionAddresses: false,
		sessionBytes: 10_000_000,
		restAddress: "127.0.0.1",
		stallLookup: false,
	};
	const budget = new MemoryTree();
	const network: UpstreamNetwork = {
		deniedDomains: () => config.deniedDomains,
		lookup: async (host) => {
			events.push(`lookup ${host}`);
			if (config.stallLookup) return new Promise<readonly string[]>(() => {});
			if (host === UPSTREAM_HOST) return ["127.0.0.1"];
			if (host === API_HOST) return [config.restAddress];
			throw new Error(`no fixture address for ${host}`);
		},
		// The fixture servers listen on loopback, which production refuses.
		deniedAddress: (ip) => (!config.productionAddresses && ip === "127.0.0.1" ? undefined : isDeniedAddress(ip)),
	};
	const makeBroker = (changes: BrokerChanges) =>
		new GitBroker({
			upstreams: new Map([
				[
					"github.com",
					{
						baseUrl: `http://${UPSTREAM_HOST}:${proxy.port}`,
						authorization: BASIC,
						apiToken: PAT,
						facts: createGithubFacts({ apiBase: apiBase.origin, network }),
						...changes.upstream,
					},
				],
			]),
			worker: changes.deps?.worker ?? worker,
			tree: {
				set: () => {
					privateData.value = true;
				},
				privateData: () => privateData.value,
			},
			network,
			readBudget: { tree: budget, sessionBytes: () => config.sessionBytes },
			review: {
				confirm: async (trigger, push) => {
					dialogs.push({ trigger, push });
					return answers.confirm;
				},
				judge: async (push, _facts, signal) => {
					judged.push(push);
					judgeSignals.push(signal);
					duringJudge.run?.();
					const hold = judgeHold.until;
					if (hold)
						await Promise.race([
							hold,
							new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true })),
						]);
					return answers.judge ? { allowed: true, reason: "ok" } : { allowed: false, reason: "the judge denied it" };
				},
			},
			stateDir,
			sessionId: "session-1",
			branchesFs: nodeBranchesFs,
			isChild: changes.deps?.isChild ?? false,
			extraCiPaths: () => [],
			audit: (kind, data) => audits.push({ kind, data }),
			now: Date.now,
			limits: changes.limits ?? {},
			...(changes.deps?.launchVisibilitySeeded ? { launchVisibilitySeeded: changes.deps.launchVisibilitySeeded } : {}),
		});
	const startChannel = async (ca: ReturnType<typeof loadOrCreateCa>, changes: BrokerChanges) => {
		const channel = new BrokerChannel({ ca, now: Date.now, handlers: { git: makeBroker(changes).handle } });
		await channel.start();
		const env: NodeJS.ProcessEnv = {
			...server.clientEnv(home),
			...gitConfigEnv([
				...gitBrokerConfig(channel.url("git"), ["github.com"], channel.token),
				["http.sslCAInfo", caCertPath(stateDir)],
				["http.curloptResolve", `git.ikeda.internal:${channel.port}:127.0.0.1`],
			]),
			GIT_TERMINAL_PROMPT: "0",
		};
		return { channel, env };
	};
	const { channel, env } = await startChannel(ca, {});
	h = {
		dir,
		home,
		server,
		api,
		proxy,
		channel,
		privateData,
		dialogs,
		judged,
		judgeSignals,
		judgeHold,
		duringJudge,
		audits,
		analyses,
		answers,
		config,
		budget,
		hostGitLog,
		env,
		workerOptions,
		events,
		restart: async (changes) => {
			await h.channel.close();
			const started = await startChannel(ca, changes);
			h.channel = started.channel;
			h.env = started.env;
		},
	};
});

afterEach(async () => {
	await h.channel.close();
	await h.proxy.close();
	await h.api.close();
	await h.server.close();
	rmSync(h.dir, { recursive: true, force: true });
});

const stateDir = () => join(h.dir, "state");

interface Run {
	code: number;
	stdout: string;
	stderr: string;
}

/** Runs the client git asynchronously: the servers answer in this process. */
function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = h.env): Promise<Run> {
	return new Promise((resolve) => {
		execFile("git", args, { cwd, env, encoding: "utf8", timeout: 60_000 }, (error, stdout, stderr) => {
			const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
			resolve({ code, stdout, stderr });
		});
	});
}

async function ok(cwd: string, ...args: string[]): Promise<string> {
	const run = await git(cwd, args);
	if (run.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr}`);
	return run.stdout.trim();
}

/** Clones `github.com/<name>` through the broker into `<dir>/<as>`. */
async function clone(name: string, as = "work"): Promise<string> {
	await ok(h.dir, "clone", "--quiet", `https://github.com/${name}.git`, as);
	return join(h.dir, as);
}

async function commit(work: string, files: Record<string, string>, message = "change"): Promise<string> {
	for (const [file, text] of Object.entries(files)) {
		mkdirSync(join(work, file, ".."), { recursive: true });
		writeFileSync(join(work, file), text);
	}
	await ok(work, "add", "--all");
	await ok(work, "commit", "--quiet", "-m", message);
	return ok(work, "rev-parse", "HEAD");
}

const repo = (
	name: string,
	visibility: "public" | "private" = "public",
	branches?: Record<string, Record<string, string>>,
) => {
	h.server.createRepo(`o/${name}`, branches ? { branches } : {});
	h.api.addRepo({ owner: "o", name, visibility, defaultBranch: "main" });
};

const receivePackBodies = () => h.proxy.recorded.filter((entry) => entry.path.endsWith("/git-receive-pack"));

/** Every file under `dir`, recursively. */
function filesUnder(dir: string): string[] {
	return readdirSync(dir, { recursive: true, encoding: "utf8" })
		.map((name) => join(dir, name))
		.filter((path) => statSync(path).isFile());
}

/** A request straight to the broker over the channel, as the sandbox's git would send it. */
interface RawRequest {
	/** The answer's status and body. */
	answer: Promise<{ status: number; body: string }>;
	request: ReturnType<typeof httpsRequest>;
}

function brokerRequest(method: string, path: string, headers: Record<string, string> = {}): RawRequest {
	const request = httpsRequest({
		host: "127.0.0.1",
		port: h.channel.port,
		servername: "git.ikeda.internal",
		ca: readFileSync(caCertPath(stateDir())),
		method,
		path,
		agent: false,
		headers: {
			host: `git.ikeda.internal:${h.channel.port}`,
			authorization: `Bearer ${h.channel.token}`,
			...headers,
		},
	});
	const answer = new Promise<{ status: number; body: string }>((resolve, reject) => {
		request.once("response", (response) => {
			const chunks: Buffer[] = [];
			response.on("data", (chunk: Buffer) => chunks.push(chunk));
			response.once("end", () =>
				resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
			);
			response.once("error", reject);
		});
		request.once("error", reject);
	});
	return { request, answer };
}

/** Sends a whole body to the broker, with its Content-Length unless it is sent chunked, and returns its answer. */
function sendWhole(method: string, path: string, body: Buffer, headers: Record<string, string> = {}) {
	const length = "transfer-encoding" in headers ? {} : { "content-length": String(body.length) };
	const raw = brokerRequest(method, path, { ...length, ...headers });
	raw.request.end(body);
	return raw.answer;
}

/** Waits until `check` holds, up to 20 s. */
async function waitFor(check: () => boolean): Promise<void> {
	const until = Date.now() + 20_000;
	while (!check()) {
		if (Date.now() > until) throw new Error("timed out waiting");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

/**
 * A receive-pack request body for a new branch `ref` at `work`'s HEAD: ikeda's own command list form, then the pack
 * of what the upstream's main lacks.
 */
async function pushBody(work: string, ref: string): Promise<Buffer> {
	const head = await ok(work, "rev-parse", "HEAD");
	const pack = await new Promise<Buffer>((resolve, reject) => {
		const child = spawn("git", ["pack-objects", "--stdout", "--revs", "--quiet"], { cwd: work, env: h.env });
		const chunks: Buffer[] = [];
		child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
		child.once("error", reject);
		child.once("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error("pack-objects"))));
		child.stdin.end(`${head}\n^origin/main\n`);
	});
	return Buffer.concat([outboundPrelude([{ ref, oldOid: ZERO, newOid: head }]), pack]);
}

const RECEIVE_PACK = "/github.com/o/r.git/git-receive-pack";
const RECEIVE_PACK_HEADERS = { "content-type": "application/x-git-receive-pack-request" };

describe("the git broker", () => {
	it(
		"serves a fetch with no credential in the client, and injects the credential only upstream",
		conformance,
		async () => {
			repo("r");
			const work = await clone("o/r");
			expect(readFileSync(join(work, "README.md"), "utf8")).toBe("fixture o/r\n");
			const fetches = h.proxy.recorded.filter((entry) => entry.path.startsWith("/o/r.git/"));
			expect(fetches.length).toBeGreaterThan(0);
			for (const entry of fetches) expect(entry.authorization).toBe(BASIC);
			expect(h.api.requests.every((entry) => entry.headers.authorization === `Bearer ${PAT}`)).toBe(true);
			expect(JSON.stringify(h.env)).not.toContain(PAT);
		},
	);

	it(
		"refuses a push to the default branch with an ng line, also after origin/HEAD is rewritten",
		conformance,
		async () => {
			repo("r", "public", { main: { "README.md": "r\n" }, other: { "o.txt": "o\n" } });
			const work = await clone("o/r");
			await commit(work, { "a.txt": "a\n" });
			const push = await git(work, ["push", "origin", "main"]);
			expect(push.code).not.toBe(0);
			expect(push.stderr).toMatch(/\[remote rejected\] main -> main \(an update of the default branch is refused\)/);
			expect(push.stderr).not.toMatch(/Everything up-to-date/);
			await ok(work, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/other");
			const again = await git(work, ["push", "origin", "main"]);
			expect(again.code).not.toBe(0);
			expect(again.stderr).toMatch(/an update of the default branch is refused/);
			expect(receivePackBodies()).toEqual([]);
			expect(h.server.refUpdates).toEqual([]);
		},
	);

	it(
		"in a child, refuses every push, a CI change included, with ng lines citing subagents.offMachineWrites",
		conformance,
		async () => {
			repo("r");
			const work = await clone("o/r");
			await h.restart({ deps: { isChild: true } });
			await ok(work, "checkout", "--quiet", "-b", "feature");
			await commit(work, { "src/a.ts": "export {}\n" });
			const push = await git(work, ["push", "origin", "feature"]);
			expect(push.code).not.toBe(0);
			expect(push.stderr).toMatch(
				/\[remote rejected\] feature -> feature \(this push is refused: it is an off-machine write from a subagent, and the policy's subagents.offMachineWrites is deny/,
			);
			await commit(work, { ".github/workflows/ci.yml": "on: push\n" });
			const ci = await git(work, ["push", "origin", "feature"]);
			expect(ci.code).not.toBe(0);
			expect(ci.stderr).toMatch(/subagents.offMachineWrites is deny/);
			// Nothing was checked, judged, asked, or sent.
			expect(h.judged).toEqual([]);
			expect(h.dialogs).toEqual([]);
			expect(h.analyses).toEqual([]);
			expect(receivePackBodies()).toEqual([]);
			expect(h.server.branches("o/r").feature).toBeUndefined();
		},
	);

	it("refuses a deletion, a tag, and a foreign force-push with ng lines", conformance, async () => {
		repo("r", "public", { main: { "README.md": "r\n" }, other: { "o.txt": "o\n" } });
		const work = await clone("o/r");
		const deletion = await git(work, ["push", "origin", ":other"]);
		expect(deletion.code).not.toBe(0);
		expect(deletion.stderr).toMatch(/\[remote rejected\] other \(a deletion is refused\)/);
		const tag = await git(work, ["push", "origin", "HEAD:refs/tags/v1"]);
		expect(tag.code).not.toBe(0);
		expect(tag.stderr).toMatch(/a push outside refs\/heads\/ is refused/);
		await ok(work, "checkout", "--quiet", "-b", "other", "origin/other");
		await ok(work, "reset", "--quiet", "--hard", "origin/main");
		await commit(work, { "rewrite.txt": "x\n" });
		const force = await git(work, ["push", "--force", "origin", "other"]);
		expect(force.code).not.toBe(0);
		expect(force.stderr).toMatch(/a non-fast-forward update of a branch this session tree did not create is refused/);
		expect(receivePackBodies()).toEqual([]);
		expect(h.server.branches("o/r").other).not.toBe(await ok(work, "rev-parse", "HEAD"));
	});

	it(
		"sends a new branch to the judge with its changed paths, upstream as a regenerated pack, and records it",
		conformance,
		async () => {
			repo("r");
			const work = await clone("o/r");
			await ok(work, "checkout", "--quiet", "-b", "feature");
			const head = await commit(work, { "src/a.ts": "export {}\n", "docs/b.md": "b\n" });
			const push = await git(work, ["push", "origin", "feature"]);
			expect(push.code, push.stderr).toBe(0);
			expect(h.judged).toHaveLength(1);
			expect(h.judged[0]?.changedPaths.sort()).toEqual(["docs/b.md", "src/a.ts"]);
			expect(h.judged[0]?.refs).toEqual([{ ref: "refs/heads/feature", oldOid: "0".repeat(40), newOid: head }]);
			expect(h.server.branches("o/r").feature).toBe(head);
			const [sent] = receivePackBodies();
			const [analyzed] = h.analyses;
			if (!sent || !analyzed) throw new Error("no push reached the upstream");
			// The upstream got ikeda's own command list and the pack the broker regenerated, byte for byte.
			const regenerated = Buffer.concat([outboundPrelude(h.judged[0]?.refs ?? []), analyzed.analysis.pack]);
			expect(sent.body.equals(regenerated)).toBe(true);
			expect(analyzed.analysis.pack.subarray(0, 4).toString("latin1")).toBe("PACK");
			expect(agentBranches(nodeBranchesFs, stateDir(), "https://github.com/o/r")).toEqual(["feature"]);
			// The mirror's fetches and the push carried the credential, which only the broker holds.
			expect(h.proxy.recorded.some((entry) => entry.path.includes("git-upload-pack") && entry.method === "POST")).toBe(
				true,
			);
			for (const entry of h.proxy.recorded) expect(entry.authorization, entry.path).toBe(BASIC);
			// The mirror is private to the user, and the push's quarantine is gone.
			const mirrors = join(stateDir(), "mirrors");
			expect(statSync(join(mirrors, "github.com/o/r.git")).mode & 0o777).toBe(0o700);
			expect(statSync(mirrors).mode & 0o777).toBe(0o700);
			expect(readdirSync(join(mirrors, ".quarantine"))).toEqual([]);
		},
	);

	it("records a new branch only after the upstream reports it ok", conformance, async () => {
		repo("r");
		h.answers.judge = false;
		const work = await clone("o/r");
		await ok(work, "checkout", "--quiet", "-b", "denied");
		await commit(work, { "x.txt": "x\n" });
		const push = await git(work, ["push", "origin", "denied"]);
		expect(push.code).not.toBe(0);
		expect(push.stderr).toMatch(/the judge denied it/);
		expect(agentBranches(nodeBranchesFs, stateDir(), "https://github.com/o/r")).toEqual([]);
		expect(h.server.branches("o/r").denied).toBeUndefined();
	});

	it(
		"opens the ci-change dialog for a workflow that differs only against a merge's second parent, and applies on allow",
		conformance,
		async () => {
			const workflow = ".github/workflows/ci.yml";
			repo("r", "public", {
				main: { "README.md": "r\n", [workflow]: "on: push\n" },
				side: { [workflow]: "on: pull_request\n" },
			});
			const work = await clone("o/r");
			/** Merges origin/side keeping this branch's tree, so the workflow differs against the second parent alone. */
			const mergeSide = async () => {
				await ok(work, "merge", "--quiet", "--no-edit", "-s", "ours", "origin/side");
				const against = async (base: string) =>
					(await ok(work, "diff", "--name-only", base, "HEAD")).split("\n").filter(Boolean);
				expect(await against("HEAD^1")).toEqual([]);
				expect(await against("origin/main")).not.toContain(workflow);
				expect(await against("HEAD^2")).toContain(workflow);
			};
			await ok(work, "checkout", "--quiet", "-b", "merged");
			await commit(work, { "m.txt": "m\n" });
			await mergeSide();
			const head = await ok(work, "rev-parse", "HEAD");
			const push = await git(work, ["push", "origin", "merged"]);
			expect(push.code, push.stderr).toBe(0);
			expect(h.dialogs.map((dialog) => dialog.trigger)).toEqual(["ci-change"]);
			expect(h.dialogs[0]?.push.ciPaths).toEqual([workflow]);
			expect(h.server.branches("o/r").merged).toBe(head);

			h.answers.confirm = false;
			await ok(work, "checkout", "--quiet", "-b", "merged-again", "origin/main");
			await commit(work, { "n.txt": "n\n" });
			await mergeSide();
			const refused = await git(work, ["push", "origin", "merged-again"]);
			expect(refused.code).not.toBe(0);
			expect(refused.stderr).toMatch(/the human did not allow this CI configuration change/);
			expect(h.server.branches("o/r")["merged-again"]).toBeUndefined();
		},
	);

	it(
		"handles a thin pack with deltas against blobs the partial mirror lacks, and records the time",
		conformance,
		async () => {
			const big = Array.from({ length: 4000 }, (_, index) => `line ${index} of a large fixture file\n`).join("");
			repo("thin", "public", { main: { "big.txt": big } });
			const bare = join(h.server.root, "o/thin.git");
			// The upstream serves partial clones, so the mirror lacks the blob the client's delta is against.
			for (const key of ["uploadpack.allowFilter", "uploadpack.allowAnySHA1InWant"])
				await ok(h.dir, "--git-dir", bare, "config", key, "true");
			const work = await clone("o/thin");
			await ok(work, "checkout", "--quiet", "-b", "edit");
			const head = await commit(work, { "big.txt": big.replace("line 2000 of", "line 2000, edited, of") });
			const push = await git(work, ["push", "origin", "edit"]);
			expect(push.code, push.stderr).toBe(0);
			expect(h.server.branches("o/thin").edit).toBe(head);
			const analyzed = h.audits.find((entry) => entry.kind === "git_push_analyzed")?.data as Record<string, unknown>;
			expect(analyzed.basesFetched).toBeGreaterThan(0);
			expect(typeof analyzed.indexMs).toBe("number");
			// The client's thin pack carries a delta, and the upstream got the broker's own self-contained pack instead.
			const [thin] = h.analyses;
			expect(thin?.received.length).toBeLessThan(big.length / 2);
			expect(thin?.analysis.pack.equals(thin.received)).toBe(false);
			expect(receivePackBodies()[0]?.body.includes(thin?.analysis.pack ?? Buffer.alloc(1))).toBe(true);
			// A second push refreshes the partial mirror and is checked against it again.
			const next = await commit(work, { "big.txt": big.replace("line 3000 of", "line 3000, edited, of") });
			const again = await git(work, ["push", "origin", "edit"]);
			expect(again.code, again.stderr).toBe(0);
			expect(h.server.branches("o/thin").edit).toBe(next);
		},
	);

	it(
		"opens the private-to-public dialog for a push to a public repository after a private read",
		conformance,
		async () => {
			repo("secret", "private");
			repo("open", "public");
			await clone("o/secret", "secret");
			expect(h.privateData.value).toBe(true);
			h.answers.confirm = false;
			const work = await clone("o/open", "open");
			await ok(work, "checkout", "--quiet", "-b", "leak");
			await commit(work, { "leak.txt": "x\n" });
			const push = await git(work, ["push", "origin", "leak"]);
			expect(push.code).not.toBe(0);
			expect(h.dialogs.map((dialog) => dialog.trigger)).toEqual(["private-to-public"]);
			expect(push.stderr).toMatch(/after a private read/);
			expect(receivePackBodies()).toEqual([]);
		},
	);

	it(
		"refuses a wrong broker token with 403, and the credential reaches no client file, environment, or audit",
		conformance,
		async () => {
			repo("r");
			const wrong = {
				...h.env,
				...gitConfigEnv([
					...gitBrokerConfig(h.channel.url("git"), ["github.com"], "f".repeat(64)),
					["http.sslCAInfo", caCertPath(stateDir())],
					["http.curloptResolve", `git.ikeda.internal:${h.channel.port}:127.0.0.1`],
				]),
			};
			const refused = await git(h.dir, ["clone", "--quiet", "https://github.com/o/r.git", "wrong"], wrong);
			expect(refused.code).not.toBe(0);
			expect(refused.stderr).toMatch(/403/);
			expect(h.proxy.recorded).toEqual([]);

			const work = await clone("o/r");
			await ok(work, "checkout", "--quiet", "-b", "feature");
			await commit(work, { "f.txt": "f\n" });
			expect((await git(work, ["push", "origin", "feature"])).code).toBe(0);
			expect(JSON.stringify(h.env)).not.toContain(PAT);
			for (const file of filesUnder(work)) expect(readFileSync(file).includes(PAT), file).toBe(false);
			for (const file of filesUnder(join(stateDir(), "mirrors")))
				expect(readFileSync(file).includes(PAT), file).toBe(false);
			expect(JSON.stringify(h.audits)).not.toContain(PAT);
		},
	);
	it(
		"refuses a host the policy's deniedDomains names, and an upstream that resolves to a refused address",
		conformance,
		async () => {
			repo("r");
			h.config.deniedDomains = ["github.com"];
			const denied = await git(h.dir, ["clone", "--quiet", "https://github.com/o/r.git", "denied"]);
			expect(denied.code).not.toBe(0);
			expect(denied.stderr).toMatch(/403/);
			h.config.deniedDomains = [UPSTREAM_HOST];
			expect((await git(h.dir, ["clone", "--quiet", "https://github.com/o/r.git", "denied-upstream"])).code).not.toBe(
				0,
			);
			h.config.deniedDomains = ["127.0.0.1"];
			expect((await git(h.dir, ["clone", "--quiet", "https://github.com/o/r.git", "denied-address"])).code).not.toBe(0);
			h.config.deniedDomains = [];
			// Production's address check refuses the loopback address the upstream's name resolves to.
			h.config.productionAddresses = true;
			const loopback = await git(h.dir, ["clone", "--quiet", "https://github.com/o/r.git", "loopback"]);
			expect(loopback.code).not.toBe(0);
			expect(loopback.stderr).toMatch(/403/);
			expect(h.proxy.recorded).toEqual([]);
			expect(h.api.requests).toEqual([]);
			expect(h.audits.filter((entry) => entry.kind === "git_broker_refused")).toHaveLength(4);
		},
	);

	it(
		"refuses an upload-pack body that is not upload-pack negotiation, before any upstream request",
		conformance,
		async () => {
			repo("r");
			const path = "/github.com/o/r.git/git-upload-pack";
			const headers = { "content-type": "application/x-git-upload-pack-request", "git-protocol": "version=2" };
			const want = `want ${"a".repeat(40)}\n`;
			const pkt = (line: string) => `${(line.length + 4).toString(16).padStart(4, "0")}${line}`;
			const bodies = [
				Buffer.from("opaque bytes that are no pkt-line at all"),
				Buffer.from(`${pkt("exfiltrate this text\n")}0000`),
				Buffer.from(`${pkt("command=fetch\n")}0001${pkt("server-option=data\n")}0000`),
				Buffer.from(pkt(want)),
				Buffer.from(`${pkt(want)}0000trailing`),
			];
			for (const body of bodies) {
				const answer = await sendWhole("POST", path, body, headers);
				expect(answer.status, body.subarray(0, 40).toString()).toBe(400);
			}
			// Past the bound: a chunked body once it passes it, and a declared Content-Length before any of the body.
			const oversized = Buffer.from(`${pkt(want)}${"0000".repeat(MAX_UPLOAD_REQUEST_BYTES / 4)}`);
			const chunked = await sendWhole("POST", path, oversized, { ...headers, "transfer-encoding": "chunked" });
			expect(chunked).toEqual({
				status: 400,
				body: `ikeda git broker: the request is larger than ${MAX_UPLOAD_REQUEST_BYTES} bytes\n`,
			});
			const declared = brokerRequest("POST", path, {
				...headers,
				"content-length": String(MAX_UPLOAD_REQUEST_BYTES + 1),
			});
			declared.request.write(pkt(want));
			expect(await declared.answer).toEqual({
				status: 400,
				body: `ikeda git broker: the request is larger than ${MAX_UPLOAD_REQUEST_BYTES} bytes\n`,
			});
			declared.request.destroy();
			expect(h.proxy.recorded).toEqual([]);
			// Real negotiation passes: a clone sends protocol v2's ls-refs and fetch.
			await clone("o/r");
			expect(h.proxy.recorded.some((entry) => entry.method === "POST" && entry.path.endsWith("/git-upload-pack"))).toBe(
				true,
			);
		},
	);

	it(
		"charges a read's client-chosen bytes to the session tree, and refuses a read past the budget",
		conformance,
		async () => {
			repo("r");
			const work = await clone("o/r");
			const charged = h.audits
				.filter((entry) => entry.kind === "git_read")
				.reduce((sum, entry) => sum + Number((entry.data as { chargedBytes: number }).chargedBytes), 0);
			expect(charged).toBeGreaterThan(0);
			expect(h.budget.peek(SESSION_BYTES_KEY)).toBe(charged);
			const forwarded = h.proxy.recorded.length;
			h.config.sessionBytes = charged;
			const refused = await git(work, ["fetch", "origin"]);
			expect(refused.code).not.toBe(0);
			expect(refused.stderr).toMatch(/429/);
			expect(h.proxy.recorded).toHaveLength(forwarded);
			expect(h.budget.peek(SESSION_BYTES_KEY)).toBe(charged);
		},
	);

	it(
		"keeps the credential and its Basic form out of host git and out of every error, and hides upstream error bodies",
		conformance,
		async () => {
			repo("r");
			const work = await clone("o/r");
			await ok(work, "checkout", "--quiet", "-b", "feature");
			await commit(work, { "f.txt": "f\n" });
			expect((await git(work, ["push", "origin", "feature"])).code).toBe(0);
			// The mirror's fetches went upstream with the credential, which only the broker's relay added.
			expect(
				h.proxy.recorded.some((entry) => entry.path.endsWith("/git-upload-pack") && entry.authorization === BASIC),
			).toBe(true);

			const upstreamBody = "UPSTREAM-ERROR-BODY";
			h.proxy.failure.next = {
				match: (path) => path.includes("git-upload-pack"),
				status: 500,
				body: `${upstreamBody} ${PAT} ${BASIC}`,
			};
			await commit(work, { "g.txt": "g\n" });
			const failed = await git(work, ["push", "origin", "feature"]);
			expect(failed.code).not.toBe(0);
			expect(failed.stderr).toMatch(/the mirror's fetch from the upstream failed/);

			const log = readFileSync(h.hostGitLog, "utf8");
			expect(log).toContain("--- argv");
			expect(log).toMatch(/http:\/\/127\.0\.0\.1:[0-9]+\/[0-9a-f]{32}\/r\.git/);
			const shown = [failed.stderr, failed.stdout, JSON.stringify(h.audits), log];
			for (const secret of [PAT, BASIC_CREDENTIAL, "x-access-token", upstreamBody])
				for (const text of shown) expect(text).not.toContain(secret);
			for (const file of filesUnder(join(stateDir(), "mirrors")))
				for (const secret of [PAT, BASIC_CREDENTIAL]) expect(readFileSync(file).includes(secret), file).toBe(false);
		},
	);

	it(
		"stops a push whose client went away while it was judged, before anything goes upstream",
		conformance,
		async () => {
			repo("r");
			const work = await clone("o/r");
			await ok(work, "checkout", "--quiet", "-b", "feature");
			await commit(work, { "f.txt": "f\n" });
			const body = await pushBody(work, "refs/heads/feature");
			let release = () => {};
			h.judgeHold.until = new Promise<void>((resolve) => {
				release = resolve;
			});
			const push = brokerRequest("POST", RECEIVE_PACK, {
				...RECEIVE_PACK_HEADERS,
				"content-length": String(body.length),
			});
			push.answer.catch(() => undefined);
			push.request.end(body);
			await waitFor(() => h.judged.length === 1);
			push.request.destroy();
			await waitFor(() => h.judgeSignals[0]?.aborted === true);
			release();
			await waitFor(() => h.audits.some((entry) => entry.kind === "git_push_refused"));
			expect(receivePackBodies()).toEqual([]);
			expect(h.server.branches("o/r").feature).toBeUndefined();
			expect(JSON.stringify(h.audits.find((entry) => entry.kind === "git_push_refused"))).toMatch(
				/the client went away/,
			);
		},
	);

	it("refuses a request past the concurrency caps before reading any of its body", conformance, async () => {
		repo("r");
		const work = await clone("o/r");
		await ok(work, "checkout", "--quiet", "-b", "feature");
		await commit(work, { "f.txt": "f\n" });
		const body = await pushBody(work, "refs/heads/feature");
		await h.restart({ limits: { requests: 2, pushes: 1 } });
		let release = () => {};
		h.judgeHold.until = new Promise<void>((resolve) => {
			release = resolve;
		});
		const first = sendWhole("POST", RECEIVE_PACK, body, RECEIVE_PACK_HEADERS);
		await waitFor(() => h.judged.length === 1);

		// A second push is refused at once, although its declared body never arrives.
		const second = brokerRequest("POST", RECEIVE_PACK, {
			...RECEIVE_PACK_HEADERS,
			"content-length": String(10 * 1024 * 1024),
		});
		second.request.write(Buffer.alloc(1024));
		expect((await second.answer).status).toBe(503);
		second.request.destroy();

		// A read still in its body holds the second request slot, so a third request is refused.
		const reading = brokerRequest("POST", "/github.com/o/r.git/git-upload-pack", {
			"content-type": "application/x-git-upload-pack-request",
			"content-length": "100",
		});
		reading.answer.catch(() => undefined);
		reading.request.write("0032want ");
		await new Promise((resolve) => setTimeout(resolve, 100));
		const third = brokerRequest("GET", "/github.com/o/r.git/info/refs?service=git-upload-pack");
		third.request.end();
		expect((await third.answer).status).toBe(503);
		reading.request.destroy();

		release();
		expect((await first).status).toBe(200);
		expect(h.analyses).toHaveLength(1);
		expect(h.server.branches("o/r").feature).toBe(await ok(work, "rev-parse", "HEAD"));
		expect(h.audits.filter((entry) => entry.kind === "git_broker_busy")).toHaveLength(2);
	});

	it(
		"reports the upstream's ng for a ref local review allowed in ikeda's words, and records no branch for it",
		conformance,
		async () => {
			repo("r");
			// The upstream itself declines every ref update.
			const hook = join(h.server.root, "o/r.git/hooks/pre-receive");
			mkdirSync(join(hook, ".."), { recursive: true });
			writeFileSync(hook, "#!/bin/sh\nexit 1\n");
			chmodSync(hook, 0o755);
			const work = await clone("o/r");
			await ok(work, "checkout", "--quiet", "-b", "feature");
			await commit(work, { "f.txt": "f\n" });
			const push = await git(work, ["push", "origin", "feature"]);
			expect(push.code).not.toBe(0);
			expect(push.stderr).toMatch(/\[remote rejected\] feature -> feature \(upstream refused the ref update\)/);
			expect(push.stderr).not.toMatch(/pre-receive hook declined/);
			// The upstream's own reason goes to the audit log alone.
			expect(JSON.stringify(h.audits.find((entry) => entry.kind === "git_push"))).toMatch(/pre-receive hook declined/);
			expect(h.judged).toHaveLength(1);
			expect(receivePackBodies()).toHaveLength(1);
			expect(h.server.branches("o/r").feature).toBeUndefined();
			expect(agentBranches(nodeBranchesFs, stateDir(), "https://github.com/o/r")).toEqual([]);
			expect(existsSync(branchesPath(stateDir()))).toBe(false);
		},
	);

	it(
		"refuses a push whose default branch or visibility changed while it was judged, before anything goes upstream",
		conformance,
		async () => {
			repo("r");
			const facts = h.api.repos.get("o/r");
			if (!facts) throw new Error("no mock repository");
			const work = await clone("o/r");
			await ok(work, "checkout", "--quiet", "-b", "feature");
			await commit(work, { "f.txt": "f\n" });
			h.duringJudge.run = () => {
				facts.defaultBranch = "feature";
			};
			const branch = await git(work, ["push", "origin", "feature"]);
			expect(branch.code).not.toBe(0);
			expect(branch.stderr).toMatch(/the repository's default branch or visibility changed while the push was checked/);
			facts.defaultBranch = "main";
			h.duringJudge.run = () => {
				facts.visibility = "private";
			};
			const visibility = await git(work, ["push", "origin", "feature"]);
			expect(visibility.code).not.toBe(0);
			expect(visibility.stderr).toMatch(
				/the repository's default branch or visibility changed while the push was checked/,
			);
			expect(h.judged).toHaveLength(2);
			expect(receivePackBodies()).toEqual([]);
			expect(h.server.branches("o/r").feature).toBeUndefined();
			expect(agentBranches(nodeBranchesFs, stateDir(), "https://github.com/o/r")).toEqual([]);
			expect(h.audits.filter((entry) => entry.kind === "git_push_facts_changed").map((entry) => entry.data)).toEqual([
				{ repository: "github.com/o/r", defaultBranch: ["main", "feature"], visibility: ["public", "public"] },
				{ repository: "github.com/o/r", defaultBranch: ["main", "main"], visibility: ["public", "private"] },
			]);
		},
	);

	it(
		"never shows the sandbox an upstream's unpack text or ng reason, which can carry the credential",
		conformance,
		async () => {
			repo("r");
			const work = await clone("o/r");
			await ok(work, "checkout", "--quiet", "-b", "feature");
			await commit(work, { "f.txt": "f\n" });
			const sentinel = `${PAT} ${BASIC_CREDENTIAL} x-access-token`;
			const shown = (run: Run) => `${run.stdout}${run.stderr}`;
			const upstreamReport = (unpack: string, reason: string) =>
				encodeReportStatus({
					unpack,
					refs: [{ ref: "refs/heads/feature", ok: false, reason }],
					sideBand64k: true,
				});
			h.proxy.failure.next = {
				match: (path) => path.endsWith("/git-receive-pack"),
				status: 200,
				body: upstreamReport("ok", `declined for ${sentinel}`),
			};
			const refused = await git(work, ["push", "origin", "feature"]);
			expect(refused.code).not.toBe(0);
			expect(refused.stderr).toMatch(/\[remote rejected\] feature -> feature \(upstream refused the ref update\)/);
			h.proxy.failure.next = {
				match: (path) => path.endsWith("/git-receive-pack"),
				status: 200,
				body: upstreamReport(`index-pack failed for ${sentinel}`, `unpacker error ${sentinel}`),
			};
			const unpack = await git(work, ["push", "origin", "feature"]);
			expect(unpack.code).not.toBe(0);
			expect(unpack.stderr).toMatch(/upstream rejected the pack/);
			expect(unpack.stderr).toMatch(/\[remote rejected\] feature -> feature \(upstream refused the ref update\)/);
			for (const run of [refused, unpack])
				for (const secret of [PAT, BASIC_CREDENTIAL, "x-access-token", "declined for", "index-pack failed"])
					expect(shown(run)).not.toContain(secret);
			expect(receivePackBodies()).toHaveLength(2);
			// The upstream's own words reach the audit log, which production redacts.
			const pushes = h.audits.filter((entry) => entry.kind === "git_push").map((entry) => JSON.stringify(entry.data));
			expect(pushes[0]).toContain("declined for");
			expect(pushes[1]).toContain("index-pack failed");
			expect(agentBranches(nodeBranchesFs, stateDir(), "https://github.com/o/r")).toEqual([]);
		},
	);

	it(
		"resolves the push's upstream before the last checks, so no lookup comes between them and the push",
		conformance,
		async () => {
			repo("r");
			const work = await clone("o/r");
			await ok(work, "checkout", "--quiet", "-b", "feature");
			await commit(work, { "f.txt": "f\n" });
			h.events.length = 0;
			const push = await git(work, ["push", "origin", "feature"]);
			expect(push.code, push.stderr).toBe(0);
			const lastRest = h.events.lastIndexOf("rest /repos/o/r");
			expect(lastRest).toBeGreaterThan(0);
			// The last REST check, then the push, with no lookup between.
			expect(h.events.slice(lastRest)).toEqual(["rest /repos/o/r", "receive-pack"]);
			expect(h.events.slice(0, lastRest)).toContain(`lookup ${UPSTREAM_HOST}`);
		},
	);

	it(
		"refuses a push to a public repository when the session tree read private data while it was judged",
		conformance,
		async () => {
			repo("r");
			const work = await clone("o/r");
			await ok(work, "checkout", "--quiet", "-b", "feature");
			await commit(work, { "f.txt": "f\n" });
			expect(h.privateData.value).toBe(false);
			h.duringJudge.run = () => {
				h.privateData.value = true;
			};
			const push = await git(work, ["push", "origin", "feature"]);
			expect(push.code).not.toBe(0);
			expect(push.stderr).toMatch(
				/the session tree read private data while the push to a repository that may be public was checked/,
			);
			expect(h.judged).toHaveLength(1);
			expect(h.dialogs).toEqual([]);
			expect(receivePackBodies()).toEqual([]);
			expect(h.server.branches("o/r").feature).toBeUndefined();
			expect(h.audits.some((entry) => entry.kind === "git_push_private_read_during_review")).toBe(true);

			// A private target is not affected by the flag.
			repo("p", "private");
			const priv = await clone("o/p", "p");
			await ok(priv, "checkout", "--quiet", "-b", "feature");
			await commit(priv, { "p.txt": "p\n" });
			h.privateData.value = false;
			const allowed = await git(priv, ["push", "origin", "feature"]);
			expect(allowed.code, allowed.stderr).toBe(0);
		},
	);

	it(
		"sends the REST facts requests through the network policy: a denied host and a denied DNS answer",
		conformance,
		async () => {
			repo("r");
			h.config.deniedDomains = [API_HOST];
			const work = await clone("o/r");
			// No REST request was sent, so the read's visibility is unknown, which counts as private.
			expect(h.api.requests).toEqual([]);
			expect(h.privateData.value).toBe(true);
			expect(JSON.stringify(h.audits.filter((entry) => entry.kind === "git_broker_facts_failed"))).toMatch(
				/the GitHub API request GET \/repos\/o\/r failed/,
			);
			expect(h.events).not.toContain(`lookup ${API_HOST}`);
			await ok(work, "checkout", "--quiet", "-b", "feature");
			await commit(work, { "f.txt": "f\n" });
			const denied = await git(work, ["push", "origin", "feature"]);
			expect(denied.code).not.toBe(0);
			expect(denied.stderr).toMatch(/the service API's facts about the repository could not be read/);

			h.config.deniedDomains = [];
			for (const address of ["169.254.169.254", "::ffff:127.0.0.1"]) {
				h.config.restAddress = address;
				h.events.length = 0;
				const answered = await git(work, ["push", "origin", "feature"]);
				expect(answered.code, address).not.toBe(0);
				expect(answered.stderr).toMatch(/the service API's facts about the repository could not be read/);
				expect(h.events).toContain(`lookup ${API_HOST}`);
			}
			expect(h.api.requests).toEqual([]);
			expect(h.analyses).toEqual([]);
			expect(receivePackBodies()).toEqual([]);
		},
	);

	it(
		"ends a stalled DNS lookup when its client goes away or its timeout passes, freeing the request's slot",
		conformance,
		async () => {
			repo("r");
			await h.restart({ limits: { requests: 1, dnsTimeoutMs: 60_000 } });
			const infoRefs = "/github.com/o/r.git/info/refs?service=git-upload-pack";
			h.config.stallLookup = true;
			const stalled = brokerRequest("GET", infoRefs);
			stalled.answer.catch(() => undefined);
			stalled.request.end();
			await waitFor(() => h.events.includes(`lookup ${UPSTREAM_HOST}`));
			stalled.request.destroy();
			await waitFor(() => h.audits.some((entry) => JSON.stringify(entry.data).includes("the client went away")));
			h.config.stallLookup = false;
			expect((await sendWhole("GET", infoRefs, Buffer.alloc(0))).status).toBe(200);

			await h.restart({ limits: { requests: 1, dnsTimeoutMs: 200 } });
			h.config.stallLookup = true;
			const started = Date.now();
			const timedOut = await sendWhole("GET", infoRefs, Buffer.alloc(0));
			expect(timedOut).toEqual({
				status: 403,
				body: `ikeda git broker: ${UPSTREAM_HOST} did not resolve within 200 ms\n`,
			});
			expect(Date.now() - started).toBeLessThan(10_000);
			h.config.stallLookup = false;
			expect((await sendWhole("GET", infoRefs, Buffer.alloc(0))).status).toBe(200);
		},
	);

	it(
		"destroys an upstream answer it discards, rather than draining it after the request ends",
		conformance,
		async () => {
			repo("r");
			const work = await clone("o/r");
			await ok(work, "checkout", "--quiet", "-b", "feature");
			await commit(work, { "f.txt": "f\n" });
			h.proxy.failure.next = {
				match: (path) => path.includes("/info/refs"),
				status: 500,
				body: "an answer that never ends",
				hang: true,
			};
			const read = await sendWhole("GET", "/github.com/o/r.git/info/refs?service=git-upload-pack", Buffer.alloc(0));
			expect(read.status).toBe(502);
			await waitFor(() => h.proxy.failure.hungClosed === 1);

			h.proxy.failure.next = {
				match: (path) => path.endsWith("/git-receive-pack"),
				status: 500,
				body: "an answer that never ends",
				hang: true,
			};
			const push = await git(work, ["push", "origin", "feature"]);
			expect(push.code).not.toBe(0);
			expect(push.stderr).toMatch(/the upstream answered the push with HTTP 500/);
			await waitFor(() => h.proxy.failure.hungClosed === 2);
		},
	);

	it(
		"holds request bodies within the aggregate bound, the joined copy and gzip's expansion included",
		conformance,
		async () => {
			repo("r");
			const limit = 8192;
			await h.restart({ limits: { bufferedBytes: limit } });
			const path = "/github.com/o/r.git/git-upload-pack";
			const headers = { "content-type": "application/x-git-upload-pack-request", "git-protocol": "version=2" };
			const pkt = (line: string) => `${(Buffer.byteLength(line) + 4).toString(16).padStart(4, "0")}${line}`;
			/** An ls-refs request of about `bytes` bytes, which the upstream answers. */
			const lsRefs = (bytes: number) => {
				const prefixes = Array.from({ length: Math.ceil(bytes / 1000) }, (_, index) =>
					pkt(`ref-prefix refs/heads/${String(index).padStart(4, "0")}${"x".repeat(960)}\n`),
				);
				return Buffer.from(`${pkt("command=ls-refs\n")}0001${prefixes.join("")}0000`);
			};
			const busy = "ikeda git broker: the broker holds as many request bytes as it may, try again later\n";

			// A declared length is held whole, once: a body of 5 KB fits within 8 KiB.
			const body = lsRefs(5000);
			expect(body.length).toBeGreaterThan(limit / 2);
			expect((await sendWhole("POST", path, body, headers)).status).toBe(200);

			// Sent in chunks with no length, the same body needs its chunks and the joined copy, more than the bound.
			const chunked = brokerRequest("POST", path, { ...headers, "transfer-encoding": "chunked" });
			for (let start = 0; start < body.length; start += 1024) {
				chunked.request.write(body.subarray(start, start + 1024));
				await new Promise((resolve) => setTimeout(resolve, 30));
			}
			chunked.request.end();
			expect(await chunked.answer).toEqual({ status: 400, body: busy });

			// A body another request holds counts against every other one.
			const holding = brokerRequest("POST", path, { ...headers, "content-length": "6000" });
			holding.answer.catch(() => undefined);
			holding.request.write(body.subarray(0, 100));
			await new Promise((resolve) => setTimeout(resolve, 100));
			const second = brokerRequest("POST", path, { ...headers, "content-length": "3000" });
			second.request.flushHeaders();
			expect(await second.answer).toEqual({ status: 400, body: busy });
			second.request.destroy();
			holding.request.destroy();
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect((await sendWhole("POST", path, lsRefs(3000), headers)).status).toBe(200);

			// A small gzip body whose expansion passes the bound is refused as it expands.
			const expanding = gzipSync(lsRefs(20_000));
			expect(expanding.length).toBeLessThan(limit / 4);
			expect(await sendWhole("POST", path, expanding, { ...headers, "content-encoding": "gzip" })).toEqual({
				status: 400,
				body: busy,
			});
			const forwarded = h.proxy.recorded.filter((entry) => entry.path.endsWith("/git-upload-pack"));
			expect(forwarded).toHaveLength(2);
		},
	);

	it("refuses an atomic push with ng lines, before any check or upstream request", conformance, async () => {
		repo("r");
		const work = await clone("o/r");
		await ok(work, "checkout", "--quiet", "-b", "feature");
		await commit(work, { "f.txt": "f\n" });
		const push = await git(work, ["push", "--atomic", "origin", "feature"]);
		expect(push.code).not.toBe(0);
		expect(push.stderr).toMatch(
			/\[remote rejected\] feature -> feature \(an atomic push \(git push --atomic\) is refused/,
		);
		expect(h.analyses).toEqual([]);
		expect(h.judged).toEqual([]);
		expect(receivePackBodies()).toEqual([]);
		expect(h.server.branches("o/r").feature).toBeUndefined();
	});

	it(
		"lets the agent rewind its own branch only while the upstream tip is the last one its own push left",
		conformance,
		async () => {
			repo("r");
			const url = "https://github.com/o/r";
			const lastTip = () => agentBranchTips(nodeBranchesFs, stateDir(), url).get("feature");
			const work = await clone("o/r");
			await ok(work, "checkout", "--quiet", "-b", "feature");
			const created = await commit(work, { "a.txt": "a\n" });
			expect((await git(work, ["push", "origin", "feature"])).code).toBe(0);
			expect(lastTip()).toBe(created);
			// A fast-forward moves the last tip.
			const forward = await commit(work, { "b.txt": "b\n" });
			expect((await git(work, ["push", "origin", "feature"])).code).toBe(0);
			expect(lastTip()).toBe(forward);
			// A rewind passes: the upstream tip is the one ikeda last pushed.
			await ok(work, "reset", "--quiet", "--hard", "origin/main");
			const rewound = await commit(work, { "c.txt": "c\n" });
			const allowed = await git(work, ["push", "--force", "origin", "feature"]);
			expect(allowed.code, allowed.stderr).toBe(0);
			expect(h.server.branches("o/r").feature).toBe(rewound);
			expect(lastTip()).toBe(rewound);
			expect(h.judged).toHaveLength(3);

			// Someone moves the branch outside the broker, so the next rewind would replace their commit.
			const theirs = await commit(work, { "theirs.txt": "t\n" });
			await ok(work, "push", "--quiet", `${h.server.url}/o/r.git`, "HEAD:refs/heads/feature");
			await ok(work, "fetch", "--quiet", "origin");
			await ok(work, "reset", "--quiet", "--hard", "origin/main");
			await commit(work, { "d.txt": "d\n" });
			const refused = await git(work, ["push", "--force", "origin", "feature"]);
			expect(refused.code).not.toBe(0);
			expect(refused.stderr).toMatch(/the branch's upstream tip is not the one ikeda last pushed/);
			expect(h.server.branches("o/r").feature).toBe(theirs);
			expect(lastTip()).toBe(rewound);
			expect(h.judged).toHaveLength(3);
		},
	);

	it("refuses a rewind of an owned branch recorded before last tips were, which has none", conformance, async () => {
		repo("r", "public", { main: { "README.md": "r\n" }, legacy: { "l.txt": "l\n" } });
		const record = {
			version: 1,
			repositories: {
				"github.com/o/r": { legacy: { createdAt: "2026-12-01T00:00:00.000Z", session: "earlier" } },
			},
		};
		writeFileSync(branchesPath(stateDir()), `${JSON.stringify(record)}\n`, { mode: 0o600 });
		expect(agentBranchTips(nodeBranchesFs, stateDir(), "https://github.com/o/r")).toEqual(
			new Map([["legacy", undefined]]),
		);
		const work = await clone("o/r");
		await ok(work, "checkout", "--quiet", "-b", "legacy", "origin/legacy");
		await ok(work, "reset", "--quiet", "--hard", "origin/main");
		await commit(work, { "x.txt": "x\n" });
		const push = await git(work, ["push", "--force", "origin", "legacy"]);
		expect(push.code).not.toBe(0);
		expect(push.stderr).toMatch(/the branch's upstream tip is not the one ikeda last pushed/);
		expect(receivePackBodies()).toEqual([]);
	});

	it(
		"holds every request until the upstream's credential resolves, and refuses every one when it does not",
		conformance,
		async () => {
			repo("r");
			let release: (credential: { authorization: string; apiToken: string }) => void = () => {};
			const pending = new Promise<{ authorization: string; apiToken: string }>((resolve) => {
				release = resolve;
			});
			await h.restart({ upstream: { authorization: undefined, apiToken: undefined, resolve: () => pending } });
			const cloning = git(h.dir, ["clone", "--quiet", "https://github.com/o/r.git", "held"]);
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(h.proxy.recorded).toEqual([]);
			expect(h.api.requests).toEqual([]);
			release({ authorization: BASIC, apiToken: PAT });
			const cloned = await cloning;
			expect(cloned.code, cloned.stderr).toBe(0);
			expect(h.proxy.recorded.length).toBeGreaterThan(0);
			for (const entry of h.proxy.recorded) expect(entry.authorization).toBe(BASIC);

			const forwarded = h.proxy.recorded.length;
			const asked = h.api.requests.length;
			const unresolved = "the GitHub credential configured in credentials.jsonc could not be resolved";
			await h.restart({
				upstream: {
					authorization: undefined,
					apiToken: undefined,
					resolve: async () => {
						throw new GitBrokerRefusal(unresolved);
					},
				},
			});
			const refused = await git(h.dir, ["clone", "--quiet", "https://github.com/o/r.git", "refused"]);
			expect(refused.code).not.toBe(0);
			expect(refused.stderr).toMatch(/503/);
			const answer = await sendWhole("GET", "/github.com/o/r.git/info/refs?service=git-upload-pack", Buffer.alloc(0));
			expect(answer).toEqual({ status: 503, body: `ikeda git broker: ${unresolved}\n` });
			expect(h.proxy.recorded).toHaveLength(forwarded);
			expect(h.api.requests).toHaveLength(asked);
		},
	);

	it(
		"holds a push until the launch visibility is recorded, and refuses it when it cannot be",
		conformance,
		async () => {
			repo("r");
			const work = await clone("o/r");
			await ok(work, "checkout", "--quiet", "-b", "feature");
			await commit(work, { "f.txt": "f\n" });
			let fail: (error: Error) => void = () => {};
			const seeding = new Promise<void>((_resolve, reject) => {
				fail = reject;
			});
			seeding.catch(() => undefined);
			await h.restart({ deps: { launchVisibilitySeeded: () => seeding } });
			const pushing = git(work, ["push", "origin", "feature"]);
			await waitFor(() => h.proxy.recorded.some((entry) => entry.path.includes("service=git-receive-pack")));
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(h.analyses).toEqual([]);
			expect(h.judged).toEqual([]);
			fail(new Error("the session tree is gone"));
			const push = await pushing;
			expect(push.code).not.toBe(0);
			expect(push.stderr).toMatch(/the session tree's launch visibility is not recorded, so no push is sent/);
			expect(h.analyses).toEqual([]);
			expect(receivePackBodies()).toEqual([]);
			expect(h.server.branches("o/r").feature).toBeUndefined();
		},
	);
});

describe("the git broker's mirror lock", () => {
	const target = (owner: string, repo: string): MirrorTarget => ({
		host: "github.com",
		owner,
		repo,
		remoteUrl: `${h.server.url}/o/r.git`,
	});

	it(
		"refuses a push while another live process holds the repository's mirror lock, under any spelling",
		conformance,
		async () => {
			repo("r");
			const work = await clone("o/r");
			await ok(work, "checkout", "--quiet", "-b", "feature");
			await commit(work, { "f.txt": "f\n" });
			const paths = mirrorLockPaths(stateDir(), { host: "github.com", owner: "O", repo: "R" });
			expect(paths).toEqual(mirrorLockPaths(stateDir(), { host: "github.com", owner: "o", repo: "r" }));
			mkdirSync(mirrorsDir(stateDir()), { mode: 0o700 });
			// This test's own pid, which is alive, holds it, as another ikeda process's push would.
			writeFileSync(paths.lock, `${JSON.stringify({ pid: process.pid, token: "f".repeat(32) })}\n`, {
				mode: 0o600,
				flag: "wx",
			});
			const forwarded = h.proxy.recorded.length;
			const push = await git(work, ["push", "origin", "feature"]);
			expect(push.code).not.toBe(0);
			expect(push.stderr).toMatch(/another ikeda process holds the repository's mirror lock/);
			expect(push.stderr).not.toContain(stateDir());
			// The mirror was neither made nor fetched into: only the client's own ref advertisement went upstream.
			expect(h.proxy.recorded.slice(forwarded).map((entry) => entry.path)).toEqual([
				"/o/r.git/info/refs?service=git-receive-pack",
			]);
			expect(existsSync(join(mirrorsDir(stateDir()), "github.com"))).toBe(false);
			expect(receivePackBodies()).toEqual([]);

			rmSync(paths.lock);
			const again = await git(work, ["push", "origin", "feature"]);
			expect(again.code, again.stderr).toBe(0);
			expect(existsSync(paths.lock)).toBe(false);
		},
	);

	it(
		"serializes two workers' use of one mirror across spellings, and makes a new mirror only through private staging",
		conformance,
		async () => {
			repo("r");
			const first = createGitBrokerWorker(h.workerOptions);
			const second = createGitBrokerWorker({ ...h.workerOptions, mirrorLock: { waitMs: 30_000, stepMs: 20 } });
			// A directory without HEAD, as an init interrupted before staging could leave, is replaced.
			const dir = first.mirrorDir(target("o", "r"));
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			writeFileSync(join(dir, "leftover"), "x\n");
			const order: string[] = [];
			let release = () => {};
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			const firstRun = first.withMirrorLock(target("o", "r"), undefined, async () => {
				order.push("first in");
				const tips = await first.syncMirror(target("o", "r"));
				await held;
				order.push("first out");
				return tips;
			});
			await waitFor(() => order.length === 1);
			const secondRun = second.withMirrorLock(target("O", "R"), undefined, async () => {
				order.push("second in");
				const tips = await second.syncMirror(target("O", "R"));
				order.push("second out");
				return tips;
			});
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(order).toEqual(["first in"]);
			release();
			const [firstTips, secondTips] = await Promise.all([firstRun, secondRun]);
			expect(order).toEqual(["first in", "first out", "second in", "second out"]);
			expect(firstTips.get("refs/heads/main")).toBe(h.server.branches("o/r").main);
			expect(secondTips).toEqual(firstTips);
			expect(existsSync(join(dir, "HEAD"))).toBe(true);
			expect(existsSync(join(dir, "leftover"))).toBe(false);
			expect(statSync(dir).mode & 0o777).toBe(0o700);
			const mirrors = mirrorsDir(stateDir());
			expect(statSync(join(mirrors, ".staging")).mode & 0o777).toBe(0o700);
			expect(readdirSync(join(mirrors, ".staging"))).toEqual([]);
			expect(readdirSync(mirrors).filter((name) => name.startsWith(".lock-") || name.startsWith(".reclaim-"))).toEqual(
				[],
			);
			// Outside the lock the mirror is not used.
			await expect(first.syncMirror(target("o", "r"))).rejects.toThrow(/only while its mirror lock is held/);
		},
	);

	it("reclaims a mirror lock whose process is gone", conformance, async () => {
		repo("r");
		const gone = 999_999_001;
		const worker = createGitBrokerWorker({
			...h.workerOptions,
			mirrorLock: { waitMs: 400, stepMs: 20, alive: (pid) => pid !== gone },
		});
		const paths = mirrorLockPaths(stateDir(), target("o", "r"));
		mkdirSync(mirrorsDir(stateDir()), { mode: 0o700 });
		writeFileSync(paths.lock, `${JSON.stringify({ pid: gone })}\n`, { mode: 0o600, flag: "wx" });
		const tips = await worker.withMirrorLock(target("o", "r"), undefined, () => worker.syncMirror(target("o", "r")));
		expect(tips.get("refs/heads/main")).toBe(h.server.branches("o/r").main);
		expect(existsSync(paths.lock)).toBe(false);
		expect(existsSync(paths.reclaim)).toBe(false);
	});
});

describe("readBody", () => {
	const unbounded = { reserve: () => true, release: () => undefined };

	/** Sends `body` to a server whose handler runs `readBody`, and answers with the body and the listeners left on it. */
	async function readOne(headers: Record<string, string>, body: Buffer) {
		let seen: { body: Buffer; listeners: Record<string, number> } | undefined;
		const server = createServer((req, res) => {
			readBody(req, 1024, unbounded, new AbortController().signal).then((read) => {
				seen = {
					body: read,
					listeners: {
						data: req.listenerCount("data"),
						end: req.listenerCount("end"),
						error: req.listenerCount("error"),
					},
				};
				res.end("ok");
			}, res.destroy.bind(res));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		try {
			const { port } = server.address() as AddressInfo;
			await new Promise<void>((resolve, reject) => {
				const sent = request({ host: "127.0.0.1", port, method: "POST", path: "/", headers, agent: false }, (res) => {
					res.resume();
					res.once("end", resolve);
				});
				sent.once("error", reject);
				sent.write(body.subarray(0, 3));
				sent.end(body.subarray(3));
			});
		} finally {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
		return seen;
	}

	it("removes every listener it added once a body with a Content-Length is read", async () => {
		const body = Buffer.from("0123456789");
		const seen = await readOne({ "content-length": String(body.length) }, body);
		expect(seen?.body).toEqual(body);
		expect(seen?.listeners).toEqual({ data: 0, end: 0, error: 0 });
	});

	it("removes every listener it added once a chunked body is read", async () => {
		const body = Buffer.from("0123456789");
		const seen = await readOne({ "transfer-encoding": "chunked" }, body);
		expect(seen?.body).toEqual(body);
		expect(seen?.listeners).toEqual({ data: 0, end: 0, error: 0 });
	});
});

describe("the GitHub REST facts client's pinned fetch", () => {
	const loopback: UpstreamNetwork = {
		deniedDomains: () => [],
		lookup: async () => ["127.0.0.1"],
		deniedAddress: (ip) => (ip === "127.0.0.1" ? undefined : isDeniedAddress(ip)),
	};

	/** A REST server that answers every request with `answer`, recording each request's Accept-Encoding. */
	async function startEncodedApi(answer: { encoding: string | undefined; body: Buffer }) {
		const acceptEncodings: Array<string | undefined> = [];
		const server = createServer((req, res) => {
			acceptEncodings.push(req.headers["accept-encoding"]);
			res.writeHead(200, {
				"content-type": "application/json",
				...(answer.encoding === undefined ? {} : { "content-encoding": answer.encoding }),
			});
			res.end(answer.body);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		return {
			origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
			acceptEncodings,
			close: () =>
				new Promise<void>((resolve) => {
					server.closeAllConnections();
					server.close(() => resolve());
				}),
		};
	}
	const repoJson = Buffer.from(JSON.stringify({ default_branch: "main", visibility: "public" }));

	it("asks for Accept-Encoding identity, over a caller's own Accept-Encoding", async () => {
		const api = await startEncodedApi({ encoding: undefined, body: repoJson });
		try {
			const facts = createGithubFacts({ apiBase: api.origin, network: loopback });
			expect(await facts.fetchRepo("o", "r", undefined)).toEqual({ defaultBranch: "main", visibility: "public" });
			const answer = await pinnedFetch(loopback)(`${api.origin}/x`, { headers: { "accept-encoding": "gzip, br" } });
			await answer.body?.cancel();
			expect(api.acceptEncodings).toEqual(["identity", "identity"]);
		} finally {
			await api.close();
		}
	});

	it("decodes a gzipped answer, counting the decoded bytes against the response bound", async () => {
		const api = await startEncodedApi({ encoding: "gzip", body: gzipSync(repoJson) });
		try {
			const facts = createGithubFacts({ apiBase: api.origin, network: loopback });
			expect(await facts.fetchRepo("o", "r", undefined)).toEqual({ defaultBranch: "main", visibility: "public" });
		} finally {
			await api.close();
		}
		const padded = Buffer.from(
			JSON.stringify({ default_branch: "main", padding: "a".repeat(MAX_FACTS_RESPONSE_BYTES) }),
		);
		const bomb = await startEncodedApi({ encoding: "gzip", body: gzipSync(padded) });
		try {
			expect(gzipSync(padded).length).toBeLessThan(MAX_FACTS_RESPONSE_BYTES);
			const facts = createGithubFacts({ apiBase: bomb.origin, network: loopback });
			await expect(facts.fetchRepo("o", "r", undefined)).rejects.toThrow(
				`the GitHub API answered with more than ${MAX_FACTS_RESPONSE_BYTES} bytes`,
			);
		} finally {
			await bomb.close();
		}
	});

	it("refuses an answer in an encoding other than gzip or identity", async () => {
		const api = await startEncodedApi({ encoding: "br", body: repoJson });
		try {
			await expect(pinnedFetch(loopback)(`${api.origin}/x`, {})).rejects.toThrow(
				/the upstream answered in an unsupported Content-Encoding/,
			);
			const facts = createGithubFacts({ apiBase: api.origin, network: loopback });
			await expect(facts.fetchRepo("o", "r", undefined)).rejects.toThrow(
				/the GitHub API request GET \/repos\/o\/r failed/,
			);
		} finally {
			await api.close();
		}
	});
});

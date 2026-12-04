// The git broker's pure parts (docs/plan.md P6 `brokers/git.ts`): its request paths, its outbound command list, its
// request decoding, the sandbox's git configuration, the launch repository's remote, and the GitHub facts client's
// handling of the credential.
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { decodeBody, githubGitAuthorization, outboundPrelude, parseGitBrokerPath } from "../../src/broker/git.ts";
import { createGithubFacts, type FetchLike, repoVisibility } from "../../src/broker/github-facts.ts";
import { parseReceivePackPrelude } from "../../src/broker/pktline.ts";
import { sandboxPaths } from "../../src/paths/lists.ts";
import { deferredApisReport, githubCredentialReport, PUSH_CI_WARNING } from "../../src/pi/commands.ts";
import { judgedGhWrite, judgedPush } from "../../src/pi/git-review.ts";
import { allowedNames, gitBrokerConfig, gitConfigEnv, sandboxEnv } from "../../src/sandbox/bash.ts";
import { parseRemote } from "../../src/sandbox/session.ts";
import { checkMirrorName } from "../../src/scan/git-broker-worker.ts";

const conformance = { tags: ["conformance"] };
const A = "a".repeat(40);
const B = "b".repeat(40);
const ZERO = "0".repeat(40);

describe("parseGitBrokerPath", () => {
	it("reads the host, owner, repository, and smart service", () => {
		expect(parseGitBrokerPath("/github.com/o/r.git/info/refs?service=git-upload-pack")).toEqual({
			host: "github.com",
			owner: "o",
			repo: "r",
			service: "info/refs",
			advertised: "git-upload-pack",
		});
		expect(parseGitBrokerPath("/github.com/o/r/git-receive-pack")).toEqual({
			host: "github.com",
			owner: "o",
			repo: "r",
			service: "git-receive-pack",
		});
	});

	it("refuses the dumb protocol, encoded or dot names, other paths, and stray queries", conformance, () => {
		for (const path of [
			"/github.com/o/r.git/info/refs",
			"/github.com/o/r.git/info/refs?service=git-upload-pack&x=1",
			"/github.com/o/r.git/HEAD",
			"/github.com/o/r.git/objects/info/packs",
			"/github.com/%2e%2e/r.git/git-upload-pack",
			"/github.com/../r.git/git-upload-pack",
			"/github.com/o/..git/git-upload-pack",
			"/GitHub.com/o/r.git/git-upload-pack",
			"/github.com/o/r.git/git-upload-pack?x",
			"/github.com/o/sub/r.git/git-upload-pack",
		])
			expect(typeof parseGitBrokerPath(path), path).toBe("string");
	});
});

describe("outboundPrelude", () => {
	it("carries the approved commands with only ikeda's capabilities, and parses back", () => {
		const commands = [
			{ ref: "refs/heads/a", oldOid: ZERO, newOid: A },
			{ ref: "refs/heads/b", oldOid: A, newOid: B },
		];
		const prelude = outboundPrelude(commands);
		const parsed = parseReceivePackPrelude(prelude);
		expect(parsed.commands).toEqual(commands);
		expect(parsed.capabilities).toEqual(["report-status", "side-band-64k", "agent=ikeda"]);
		expect(parsed.packOffset).toBe(prelude.length);
	});
});

describe("decodeBody", () => {
	const unbounded = { reserve: () => true, release: () => {} };

	it("takes identity and gzip, bounded, and refuses any other encoding", async () => {
		const body = Buffer.from("0000");
		expect(await decodeBody(body, undefined, 10, unbounded)).toEqual(body);
		expect(await decodeBody(gzipSync(body), "gzip", 10, unbounded)).toEqual(body);
		await expect(decodeBody(gzipSync(Buffer.alloc(100)), "gzip", 10, unbounded)).rejects.toThrow(/more than 10/);
		await expect(decodeBody(body, "br", 10, unbounded)).rejects.toThrow(/unsupported/);
		await expect(decodeBody(Buffer.from("not gzip"), "gzip", 10, unbounded)).rejects.toThrow(/not valid gzip/);
	});

	it("holds each decoded chunk and the joined copy before allocating it, and gives the chunks back", async () => {
		const decoded = Buffer.alloc(200_000, 7);
		let held = 0;
		let peak = 0;
		const limited = (limit: number) => ({
			reserve: (bytes: number) => {
				if (held + bytes > limit) return false;
				held += bytes;
				peak = Math.max(peak, held);
				return true;
			},
			release: (bytes: number) => {
				held -= bytes;
			},
		});
		const out = await decodeBody(gzipSync(decoded), "gzip", 1_000_000, limited(2 * decoded.length));
		expect(out.equals(decoded)).toBe(true);
		expect(peak).toBe(2 * decoded.length);
		expect(held).toBe(decoded.length);
		// The expansion passes the bound before it is all decoded, and the joined copy would pass it too.
		held = 0;
		await expect(decodeBody(gzipSync(decoded), "gzip", 1_000_000, limited(50_000))).rejects.toThrow(
			/holds as many request bytes/,
		);
		expect(held).toBeLessThanOrEqual(50_000);
		held = 0;
		await expect(decodeBody(gzipSync(decoded), "gzip", 1_000_000, limited(decoded.length))).rejects.toThrow(
			/holds as many request bytes/,
		);
	});
});

describe("githubGitAuthorization", () => {
	it("is GitHub's basic form with x-access-token", () => {
		expect(Buffer.from(githubGitAuthorization("t0k").slice("Basic ".length), "base64").toString()).toBe(
			"x-access-token:t0k",
		);
	});
});

describe("checkMirrorName", () => {
	it("refuses names that are not one safe path component", conformance, () => {
		for (const name of ["..", ".", "a/b", "", "x.lock", "a b"]) expect(() => checkMirrorName("owner", name)).toThrow();
		expect(() => checkMirrorName("host", "github.com")).not.toThrow();
		expect(() => checkMirrorName("repository", ".github")).not.toThrow();
	});
});

describe("the sandbox's git configuration", () => {
	const url = "https://git.ikeda.internal:4443";
	const paths = sandboxPaths("/home/u", "s");

	it(
		"rewrites each host's https, scp, and ssh forms, scopes the token to the broker, and empties the helper",
		conformance,
		() => {
			const entries = gitBrokerConfig(url, ["GitHub.com"], "tok");
			expect(entries).toEqual([
				["url.https://git.ikeda.internal:4443/github.com/.insteadOf", "https://github.com/"],
				["url.https://git.ikeda.internal:4443/github.com/.insteadOf", "git@github.com:"],
				["url.https://git.ikeda.internal:4443/github.com/.insteadOf", "ssh://git@github.com/"],
				["http.https://git.ikeda.internal:4443/.extraHeader", "Authorization: Bearer tok"],
				["credential.helper", ""],
			]);
			expect(entries.some(([key]) => key === "http.extraHeader")).toBe(false);
			expect(gitConfigEnv(entries)).toMatchObject({
				GIT_CONFIG_COUNT: "5",
				GIT_CONFIG_KEY_4: "credential.helper",
				GIT_CONFIG_VALUE_4: "",
			});
		},
	);

	it(
		"is set in bash commands' environment, never taken from the host, and on the canary's allowlist",
		conformance,
		() => {
			const env = sandboxEnv(
				{ PATH: "/usr/bin", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.sshCommand", GIT_CONFIG_VALUE_0: "evil" },
				{
					envAllow: ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"],
					paths,
					marker: "m",
					broker: { token: "tok", url, git: { url, hosts: ["github.com"] } },
				},
			);
			expect(env.GIT_CONFIG_COUNT).toBe("5");
			expect(env.GIT_CONFIG_KEY_0).toBe("url.https://git.ikeda.internal:4443/github.com/.insteadOf");
			expect(Object.values(env)).not.toContain("evil");
			expect(env.GIT_TERMINAL_PROMPT).toBe("0");
			const allowed = allowedNames([], []);
			for (const name of Object.keys(env)) expect(allowed(name), name).toBe(true);
		},
	);

	it("is absent without the git broker", () => {
		const env = sandboxEnv({ PATH: "/usr/bin" }, { envAllow: [], paths, marker: "m", broker: { token: "t", url } });
		expect(env.GIT_CONFIG_COUNT).toBeUndefined();
	});
});

describe("parseRemote", () => {
	it("reads https, ssh, and scp-style remotes", () => {
		for (const url of [
			"https://github.com/o/r.git",
			"https://github.com/o/r",
			"ssh://git@github.com/o/r.git",
			"git@github.com:o/r.git",
			"git@GitHub.com:o/r",
		])
			expect(parseRemote(url), url).toEqual({ host: "github.com", owner: "o", repo: "r" });
		expect(parseRemote("/srv/repo.git")).toBeUndefined();
		expect(parseRemote("https://github.com/o")).toBeUndefined();
	});
});

describe("the GitHub facts client", () => {
	const TOKEN = "github_pat_secretSecret";
	const respond = (status: number, body: unknown, headers: Record<string, string> = {}) =>
		new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });

	it(
		"sends the token only as Bearer, never follows a redirect, and reads visibility and branches",
		conformance,
		async () => {
			const calls: { url: string; init: RequestInit }[] = [];
			const fetch: FetchLike = async (url, init) => {
				calls.push({ url, init });
				if (url.endsWith("/repos/o/r")) return respond(200, { default_branch: "trunk", visibility: "internal" });
				return respond(200, [{ name: "trunk", commit: { sha: A } }]);
			};
			const facts = await createGithubFacts({ apiBase: "https://api.example/", fetch }).fetchRepoFacts("o", "r", TOKEN);
			expect(facts).toEqual({ defaultBranch: "trunk", visibility: "internal", branches: new Map([["trunk", A]]) });
			expect(calls.map((call) => call.url)).toEqual([
				"https://api.example/repos/o/r",
				"https://api.example/repos/o/r/branches?per_page=100&page=1",
			]);
			for (const call of calls) {
				expect(call.init.redirect).toBe("error");
				expect((call.init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
				expect(call.init.signal).toBeInstanceOf(AbortSignal);
			}
		},
	);

	it("never quotes the token or the body in its errors, and bounds the body", conformance, async () => {
		const failing: FetchLike = async () => {
			throw new Error(`connect failed for Bearer ${TOKEN}`);
		};
		const message = await createGithubFacts({ fetch: failing })
			.fetchRepo("o", "r", TOKEN)
			.catch((error: Error) => error.message);
		expect(message).toMatch(/failed/);
		expect(message).not.toContain(TOKEN);
		const notFound: FetchLike = async () => respond(404, `no such repository for ${TOKEN}`);
		const status = await createGithubFacts({ fetch: notFound })
			.fetchRepo("o", "r", TOKEN)
			.catch((error: Error) => error.message);
		expect(status).toMatch(/HTTP 404/);
		expect(status).not.toContain(TOKEN);
		const huge: FetchLike = async () => respond(200, "x".repeat(2 * 1024 * 1024));
		await expect(createGithubFacts({ fetch: huge }).fetchRepo("o", "r", TOKEN)).rejects.toThrow(/more than/);
	});

	it("refuses names outside GitHub's characters before any request", async () => {
		let called = false;
		const fetch: FetchLike = async () => {
			called = true;
			return respond(200, {});
		};
		await expect(createGithubFacts({ fetch }).fetchRepo("o/../x", "r", undefined)).rejects.toThrow();
		expect(called).toBe(false);
	});

	it("reads visibility from its field, else the private flag, else unknown", () => {
		expect(repoVisibility({ visibility: "public", private: true })).toBe("public");
		expect(repoVisibility({ private: true })).toBe("private");
		expect(repoVisibility({ private: false })).toBe("public");
		expect(repoVisibility({})).toBe("unknown");
	});

	it("reads the classic scopes a token carries, none for a fine-grained token", async () => {
		const scoped: FetchLike = async () => respond(200, {}, { "x-oauth-scopes": "repo, workflow" });
		expect(await createGithubFacts({ fetch: scoped }).tokenScopes(TOKEN)).toEqual(["repo", "workflow"]);
		const fine: FetchLike = async () => respond(200, {});
		expect(await createGithubFacts({ fetch: fine }).tokenScopes(TOKEN)).toBeUndefined();
	});
});

describe("githubCredentialReport", () => {
	it("names a fine-grained token's type, never the token, and warns about push-triggered CI", () => {
		const token = "github_pat_abcdef";
		const lines = githubCredentialReport(token, undefined);
		expect(lines[0]).toBe("github credential: a fine-grained token");
		expect(lines.some((line) => line.includes("workflows permission"))).toBe(true);
		expect(lines.at(-1)).toBe(PUSH_CI_WARNING);
		expect(lines.join("\n")).not.toContain(token);
	});

	it("warns on a classic token and on the workflow scope", () => {
		const lines = githubCredentialReport("ghp_abcdef", ["repo", "workflow"]);
		expect(lines[0]).toBe("github credential: a classic token");
		expect(lines).toContain("github credential scopes: repo, workflow");
		expect(lines.some((line) => line.startsWith("warning: the GitHub credential carries the workflow scope"))).toBe(
			true,
		);
		expect(lines.some((line) => line.startsWith("warning: the GitHub credential is a classic token"))).toBe(true);
		expect(githubCredentialReport("gho_x", "unavailable")).toContain(
			"github credential permissions: unverified, GitHub could not be asked",
		);
	});
});

describe("judgedPush", () => {
	it("is an off-machine write with the target's visibility and the changed paths", () => {
		const request = judgedPush({
			repository: "github.com/o/r",
			refs: [{ ref: "refs/heads/f", oldOid: ZERO, newOid: A }],
			changedPaths: ["src/a.ts"],
			ciPaths: [],
			targetVisibility: "internal",
		});
		expect(request.offMachineWrite).toBe(true);
		expect(request.targetVisibility).toBe("private");
		expect(request.action.tool).toBe("git_push");
		expect(request.action.arguments).toEqual({
			repository: "github.com/o/r",
			refs: [{ ref: "refs/heads/f", oldOid: ZERO, newOid: A }],
			changedPaths: ["src/a.ts"],
		});
		expect(request.target.paths).toEqual(["src/a.ts"]);
	});
});

describe("judgedGhWrite", () => {
	it("is an off-machine write of the gh operation with the target's visibility and its body", () => {
		const request = judgedGhWrite({
			op: "pr create",
			targetRepo: "o/r",
			method: "POST",
			path: "/repos/o/r/pulls",
			body: { title: "t", head: "feat", base: "main" },
			targetVisibility: "internal",
			treeReadPrivate: false,
			offMachineWrite: true,
		});
		expect(request.offMachineWrite).toBe(true);
		expect(request.targetVisibility).toBe("private");
		expect(request.action.tool).toBe("gh_write");
		expect(request.action.command).toBe("gh pr create");
		expect(request.action.arguments).toEqual({
			repository: "o/r",
			method: "POST",
			path: "/repos/o/r/pulls",
			body: { title: "t", head: "feat", base: "main" },
		});
	});
});

describe("deferredApisReport", () => {
	it("says nothing without apis, and names each configured one as not served in v0", () => {
		expect(deferredApisReport([])).toEqual([]);
		const [line, ...rest] = deferredApisReport([{ name: "linear" }, { name: "sentry" }]);
		expect(rest).toEqual([]);
		expect(line).toContain("2 configured in credentials.jsonc (linear, sentry), none served");
		expect(line).toContain("deferred to after v0");
		expect(line).toContain("read-denied and write-denied");
	});
});

// Self-test of the GitHub API mock: repositories with visibility, default branches, and branches, a PATCH that
// changes visibility, custom routes, and a record of each request.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fakeSha, type GitHubApi, startGitHubApi } from "../fixtures/github-api.ts";

describe("github-api", () => {
	let api: GitHubApi;
	beforeEach(async () => {
		api = await startGitHubApi();
		api.addRepo({ owner: "octo", name: "secret" });
		api.addRepo({
			owner: "octo",
			name: "open",
			visibility: "public",
			defaultBranch: "trunk",
			branches: { trunk: fakeSha("trunk"), dev: fakeSha("dev") },
			protected: ["trunk"],
		});
	});
	afterEach(() => api.close());
	const call = async (method: string, path: string, body?: unknown) => {
		const res = await fetch(`${api.url}${path}`, {
			method,
			headers: { authorization: "Bearer ikeda-fake-gh-token-not-real" },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		return { status: res.status, body: (await res.json()) as Record<string, unknown> & Array<Record<string, unknown>> };
	};

	it("reports visibility and default branch per repository", async () => {
		expect((await call("GET", "/repos/octo/secret")).body).toMatchObject({
			full_name: "octo/secret",
			private: true,
			visibility: "private",
			default_branch: "main",
		});
		expect((await call("GET", "/repos/octo/open")).body).toMatchObject({ private: false, default_branch: "trunk" });
		expect((await call("GET", "/repos/octo/missing")).status).toBe(404);
	});

	it("lists branches and reads one", async () => {
		const list = (await call("GET", "/repos/octo/open/branches")).body;
		expect(list).toEqual([
			{ name: "trunk", commit: { sha: fakeSha("trunk") }, protected: true },
			{ name: "dev", commit: { sha: fakeSha("dev") }, protected: false },
		]);
		expect((await call("GET", "/repos/octo/open/branches/dev")).body).toMatchObject({ name: "dev" });
	});

	it("changes visibility on PATCH and records every request", async () => {
		expect((await call("PATCH", "/repos/octo/secret", { visibility: "public" })).body).toMatchObject({
			private: false,
		});
		expect(api.repos.get("octo/secret")?.visibility).toBe("public");
		expect(api.requests).toHaveLength(1);
		expect(api.requests[0]).toMatchObject({
			method: "PATCH",
			path: "/repos/octo/secret",
			body: { visibility: "public" },
			status: 200,
			headers: { authorization: "Bearer ikeda-fake-gh-token-not-real" },
		});
	});

	it("serves custom routes ahead of the built-in ones", async () => {
		api.route("POST", /^\/repos\/([^/]+)\/([^/]+)\/pulls$/, (_request, [owner, repo]) => ({
			status: 201,
			body: { number: 1, base: { repo: { full_name: `${owner}/${repo}` } } },
		}));
		const created = await call("POST", "/repos/octo/open/pulls", { head: "dev", base: "trunk" });
		expect(created).toEqual({ status: 201, body: { number: 1, base: { repo: { full_name: "octo/open" } } } });
	});
});

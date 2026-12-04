// The GitHub REST facts the git broker needs (docs/plan.md P6, design "Credentials and brokers"): a repository's default
// branch, visibility, and branches, read on the host with the broker's credential, never from repository files the
// sandbox can write.
//
// Every request goes through `upstream.ts` `pinnedFetch`, the same network policy as the git broker's upstream dials:
// a host `deniedDomains` names is refused, and the REST host is resolved on the host, every address checked, and the
// connection pinned to them. Only a test passes its own `fetch`. The credential goes only into this host request's
// `Authorization: Bearer` header. Redirects are never followed (`redirect: "error"`), so the credential cannot be
// carried to another origin, every request ends at
// `FACTS_TIMEOUT_MS`, and a response body is read only up to `MAX_FACTS_RESPONSE_BYTES`, counted after any decoding
// (every request asks for `Accept-Encoding: identity`). No error message quotes the token or a response body.
import type { Visibility } from "../floor/visibility.ts";
import { pinnedFetch, type UpstreamNetwork } from "./upstream.ts";

export const GITHUB_API_BASE = "https://api.github.com";
/** How long one REST request may take. */
export const FACTS_TIMEOUT_MS = 15_000;
/** The most bytes of one REST response read. */
export const MAX_FACTS_RESPONSE_BYTES = 1024 * 1024;
/** Branches per page, GitHub's maximum. */
const PAGE_SIZE = 100;
/** The most pages of branches read. */
const MAX_BRANCH_PAGES = 10;

export interface RepoFacts {
	/** The default branch's short name. */
	defaultBranch: string;
	visibility: Visibility;
	/** Branch short name to head commit id. */
	branches: Map<string, string>;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/**
 * The REST client's base and transport: in production the network policy every request passes (`pinnedFetch`), and in
 * unit tests a `fetch` of their own. There is no unchecked default.
 */
export type GithubFactsOptions = {
	/** The REST base. `GITHUB_API_BASE` in production, a mock server's URL in tests. */
	apiBase?: string;
	timeoutMs?: number;
} & ({ network: UpstreamNetwork; fetch?: undefined } | { fetch: FetchLike; network?: undefined });

export interface GithubFacts {
	/** The repository's default branch and visibility. `signal` aborts the request. */
	fetchRepo(
		owner: string,
		repo: string,
		token: string | undefined,
		signal?: AbortSignal,
	): Promise<Omit<RepoFacts, "branches">>;
	/** The repository's default branch, visibility, and branches. `signal` aborts the requests. */
	fetchRepoFacts(owner: string, repo: string, token: string | undefined, signal?: AbortSignal): Promise<RepoFacts>;
	/** The repository's branches alone, without its default branch and visibility. `signal` aborts the requests. */
	fetchBranches(
		owner: string,
		repo: string,
		token: string | undefined,
		signal?: AbortSignal,
	): Promise<Map<string, string>>;
	/**
	 * The scopes GitHub reports for the token (`X-OAuth-Scopes`, sent for classic and OAuth tokens), or undefined when
	 * it reports none, as for a fine-grained token.
	 */
	tokenScopes(token: string): Promise<string[] | undefined>;
}

/** A path segment of an owner or repository name: GitHub's characters only. */
const NAME = /^[A-Za-z0-9_.-]{1,100}$/;

/** Reads at most `max` bytes of a response body. Throws past it. */
async function readBounded(response: Response, max: number): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) return "";
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.length;
			if (total > max) throw new Error(`the GitHub API answered with more than ${max} bytes`);
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
		await response.body?.cancel().catch(() => undefined);
	}
	return Buffer.concat(chunks).toString("utf8");
}

const field = (value: unknown, name: string): unknown =>
	typeof value === "object" && value !== null && Object.hasOwn(value, name)
		? (value as Record<string, unknown>)[name]
		: undefined;

/** The visibility of a repository object: its `visibility`, else its `private` flag, else unknown. */
export function repoVisibility(body: unknown): Visibility {
	const visibility = field(body, "visibility");
	if (visibility === "public" || visibility === "private" || visibility === "internal") return visibility;
	const flag = field(body, "private");
	if (flag === true) return "private";
	if (flag === false) return "public";
	return "unknown";
}

export function createGithubFacts(options: GithubFactsOptions): GithubFacts {
	const base = (options.apiBase ?? GITHUB_API_BASE).replace(/\/+$/, "");
	const doFetch: FetchLike = options.fetch === undefined ? pinnedFetch(options.network) : options.fetch;
	const timeoutMs = options.timeoutMs ?? FACTS_TIMEOUT_MS;

	const request = async (
		path: string,
		token: string | undefined,
		signal?: AbortSignal,
	): Promise<{ body: unknown; response: Response }> => {
		const headers: Record<string, string> = {
			accept: "application/vnd.github+json",
			"x-github-api-version": "2022-11-28",
			"user-agent": "ikeda-git-broker",
			"accept-encoding": "identity",
		};
		if (token !== undefined) headers.authorization = `Bearer ${token}`;
		let response: Response;
		try {
			response = await doFetch(`${base}${path}`, {
				method: "GET",
				headers,
				redirect: "error",
				signal: signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs),
			});
		} catch {
			// The fetch's own error is never attached: it might name the request.
			throw new Error(`the GitHub API request GET ${path.split("?")[0]} failed`);
		}
		if (response.status !== 200) {
			await response.body?.cancel().catch(() => undefined);
			throw new Error(`the GitHub API answered GET ${path.split("?")[0]} with HTTP ${response.status}`);
		}
		const text = await readBounded(response, MAX_FACTS_RESPONSE_BYTES);
		try {
			return { body: JSON.parse(text), response };
		} catch {
			throw new Error(`the GitHub API's answer to GET ${path.split("?")[0]} is not JSON`);
		}
	};

	const repoPath = (owner: string, repo: string): string => {
		if (!NAME.test(owner) || !NAME.test(repo)) throw new Error("not a GitHub owner and repository name");
		return `/repos/${owner}/${repo}`;
	};

	const fetchRepo = async (owner: string, repo: string, token: string | undefined, signal?: AbortSignal) => {
		const { body } = await request(repoPath(owner, repo), token, signal);
		const defaultBranch = field(body, "default_branch");
		if (typeof defaultBranch !== "string" || defaultBranch === "")
			throw new Error("the GitHub API did not report the repository's default branch");
		return { defaultBranch, visibility: repoVisibility(body) };
	};

	const fetchBranches = async (owner: string, repo: string, token: string | undefined, signal?: AbortSignal) => {
		const branches = new Map<string, string>();
		for (let page = 1; page <= MAX_BRANCH_PAGES; page++) {
			const { body } = await request(
				`${repoPath(owner, repo)}/branches?per_page=${PAGE_SIZE}&page=${page}`,
				token,
				signal,
			);
			if (!Array.isArray(body)) throw new Error("the GitHub API's branch list is not a list");
			for (const entry of body) {
				const name = field(entry, "name");
				const sha = field(field(entry, "commit"), "sha");
				if (typeof name === "string" && typeof sha === "string") branches.set(name, sha);
			}
			if (body.length < PAGE_SIZE) break;
		}
		return branches;
	};

	return {
		fetchRepo,
		fetchRepoFacts: async (owner, repo, token, signal) => {
			const facts = await fetchRepo(owner, repo, token, signal);
			return { ...facts, branches: await fetchBranches(owner, repo, token, signal) };
		},
		fetchBranches,
		tokenScopes: async (token) => {
			const { response } = await request("/user", token);
			const header = response.headers.get("x-oauth-scopes");
			if (header === null) return undefined;
			return header
				.split(",")
				.map((scope) => scope.trim())
				.filter(Boolean);
		},
	};
}

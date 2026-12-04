// A mock GitHub REST server on 127.0.0.1: repositories with visibility, default branches, and branch lists, a
// PATCH that changes visibility or default branch, a hook for extra routes (whose answers may set their own headers),
// and a record of every request. Responses carry the fields of GitHub's REST shapes that ikeda's brokers read, not the
// full objects.
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type Visibility = "public" | "private" | "internal";

export interface MockRepo {
	owner: string;
	name: string;
	visibility: Visibility;
	defaultBranch: string;
	/** Branch name to head sha. Default: the default branch at a made-up sha. */
	branches: Record<string, string>;
	/** Branches reported as protected. */
	protected: string[];
}

export interface ApiRequest {
	method: string;
	path: string;
	query: string;
	headers: Record<string, string>;
	body: unknown;
	status: number;
}

export type RouteHandler = (
	request: ApiRequest,
	params: string[],
) => RouteAnswer | undefined | Promise<RouteAnswer | undefined>;

/** A route's answer. `headers` are sent in place of the JSON content type, for tests of odd upstream headers. */
export interface RouteAnswer {
	status: number;
	body: unknown;
	headers?: Record<string, string>;
}

export interface GitHubApi {
	/** `http://127.0.0.1:<port>`, the REST base (GitHub's `https://api.github.com`). */
	readonly url: string;
	readonly requests: ApiRequest[];
	readonly repos: Map<string, MockRepo>;
	/** Adds or replaces a repository. Returns it. */
	addRepo(repo: Partial<MockRepo> & { owner: string; name: string }): MockRepo;
	/** Registers a handler for `method` and a path regex, tried before the built-in routes. Return undefined to pass. */
	route(method: string, path: RegExp, handler: RouteHandler): void;
	close(): Promise<void>;
}

/** A stable made-up sha per label, so tests can predict it. */
export const fakeSha = (label: string) => createHash("sha1").update(`ikeda-fixture:${label}`).digest("hex");

export async function startGitHubApi(): Promise<GitHubApi> {
	const repos = new Map<string, MockRepo>();
	const requests: ApiRequest[] = [];
	const routes: Array<{ method: string; path: RegExp; handler: RouteHandler }> = [];
	let nextId = 1000;
	const ids = new Map<string, number>();

	const repoJson = (repo: MockRepo) => {
		const fullName = `${repo.owner}/${repo.name}`;
		if (!ids.has(fullName)) ids.set(fullName, nextId++);
		return {
			id: ids.get(fullName),
			name: repo.name,
			full_name: fullName,
			owner: { login: repo.owner },
			private: repo.visibility !== "public",
			visibility: repo.visibility,
			default_branch: repo.defaultBranch,
			html_url: `https://github.invalid/${fullName}`,
			clone_url: `https://github.invalid/${fullName}.git`,
		};
	};
	const branchJson = (repo: MockRepo, name: string, sha: string) => ({
		name,
		commit: { sha },
		protected: repo.protected.includes(name),
	});

	const builtIn = (request: ApiRequest): { status: number; body: unknown } => {
		const notFound = { status: 404, body: { message: "Not Found" } };
		const match = /^\/repos\/([^/]+)\/([^/]+)(?:\/(.*))?$/.exec(request.path);
		if (!match?.[1] || !match[2]) return notFound;
		const repo = repos.get(`${match[1]}/${match[2]}`);
		if (!repo) return notFound;
		const rest = match[3] ?? "";
		if (rest === "" && request.method === "GET") return { status: 200, body: repoJson(repo) };
		if (rest === "" && request.method === "PATCH") {
			const patch = (request.body ?? {}) as { visibility?: unknown; private?: unknown; default_branch?: unknown };
			if (patch.visibility === "public" || patch.visibility === "private" || patch.visibility === "internal") {
				repo.visibility = patch.visibility;
			} else if (typeof patch.private === "boolean") {
				repo.visibility = patch.private ? "private" : "public";
			}
			if (typeof patch.default_branch === "string") {
				if (!(patch.default_branch in repo.branches)) return { status: 422, body: { message: "Validation Failed" } };
				repo.defaultBranch = patch.default_branch;
			}
			return { status: 200, body: repoJson(repo) };
		}
		if (rest === "branches" && request.method === "GET") {
			return {
				status: 200,
				body: Object.entries(repo.branches).map(([name, sha]) => branchJson(repo, name, sha)),
			};
		}
		const branch = /^branches\/(.+)$/.exec(rest)?.[1];
		if (branch && request.method === "GET") {
			const name = decodeURIComponent(branch);
			const sha = repo.branches[name];
			return sha ? { status: 200, body: branchJson(repo, name, sha) } : notFound;
		}
		return notFound;
	};

	const server = createServer((req, res) => {
		handle(req, res).catch((error: unknown) => {
			if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
			res.end(JSON.stringify({ message: String(error) }));
		});
	});

	async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const raw = await readBody(req);
		let body: unknown = raw;
		if (raw.length > 0) {
			try {
				body = JSON.parse(raw);
			} catch {
				body = raw;
			}
		} else body = undefined;
		const headers: Record<string, string> = {};
		for (const [name, value] of Object.entries(req.headers)) {
			if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(", ") : value;
		}
		const request: ApiRequest = {
			method: req.method ?? "",
			path: url.pathname,
			query: url.search.slice(1),
			headers,
			body,
			status: 0,
		};
		requests.push(request);
		let answer: RouteAnswer | undefined;
		for (const route of routes) {
			if (route.method !== request.method) continue;
			const params = route.path.exec(request.path);
			if (!params) continue;
			answer = await route.handler(request, params.slice(1));
			if (answer) break;
		}
		answer ??= builtIn(request);
		request.status = answer.status;
		send(res, answer.status, answer.body, answer.headers);
	}

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const { port } = server.address() as AddressInfo;

	return {
		url: `http://127.0.0.1:${port}`,
		requests,
		repos,
		addRepo: (partial) => {
			const defaultBranch = partial.defaultBranch ?? "main";
			const repo: MockRepo = {
				visibility: "private",
				defaultBranch,
				branches: { [defaultBranch]: fakeSha(`${partial.owner}/${partial.name}:${defaultBranch}`) },
				protected: [],
				...partial,
			};
			repos.set(`${repo.owner}/${repo.name}`, repo);
			return repo;
		},
		route: (method, path, handler) => {
			routes.push({ method, path, handler });
		},
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

function send(res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void {
	if (body === undefined) {
		res.writeHead(status, headers).end();
		return;
	}
	res.writeHead(status, headers ?? { "content-type": "application/json; charset=utf-8" });
	res.end(JSON.stringify(body));
}

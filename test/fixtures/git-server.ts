// `git http-backend` behind a node HTTP server on 127.0.0.1, serving bare fixture repositories from a temp directory
// and recording every ref update a push asks for (read from the receive-pack request, so refused updates are
// recorded too). Git runs with no system or global config and a temp HOME, so the real home is never read. A client in
// the same process must run git asynchronously: a synchronous spawn blocks the event loop the server answers on.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { gunzipSync } from "node:zlib";

export interface RefUpdate {
	repo: string;
	ref: string;
	oldSha: string;
	newSha: string;
}

export interface GitRequest {
	method: string;
	repo: string;
	/** The path under the repository, such as `info/refs` or `git-receive-pack`. */
	path: string;
	query: string;
	status: number;
}

export interface FixtureRepoSpec {
	/** Default branch (the bare repository's HEAD). Default `main`. */
	defaultBranch?: string;
	/** Files per branch. The default branch is committed first, other branches start from it. */
	branches?: Record<string, Record<string, string>>;
}

export interface GitServer {
	/** `http://127.0.0.1:<port>`. A repository named `o/r` is at `<url>/o/r.git`. */
	readonly url: string;
	/** Directory holding the bare repositories. */
	readonly root: string;
	readonly refUpdates: RefUpdate[];
	readonly requests: GitRequest[];
	/** Creates a bare repository `<name>.git` with the given branches and files, and returns its clone URL. */
	createRepo(name: string, spec?: FixtureRepoSpec): string;
	setDefaultBranch(name: string, branch: string): void;
	/** Branch name to commit sha, read from the bare repository. */
	branches(name: string): Record<string, string>;
	/** An environment for git clients run against this server: no system or global config, no prompts, no proxy. */
	clientEnv(home: string): NodeJS.ProcessEnv;
	close(): Promise<void>;
}

const IDENTITY = ["-c", "user.name=ikeda fixture", "-c", "user.email=fixture@example.invalid"];

export async function startGitServer(): Promise<GitServer> {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "ikeda-git-server-")));
	const root = join(base, "repos");
	const home = join(base, "home");
	mkdirSync(root);
	mkdirSync(home);
	const refUpdates: RefUpdate[] = [];
	const requests: GitRequest[] = [];
	const gitEnv: NodeJS.ProcessEnv = {
		PATH: process.env.PATH,
		HOME: home,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
	};
	const git = (cwd: string, ...args: string[]) => {
		const result = spawnSync("git", [...IDENTITY, ...args], { cwd, env: gitEnv, encoding: "utf8" });
		if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
		return result.stdout;
	};
	const bare = (name: string) => {
		const path = join(root, `${name}.git`);
		if (!path.startsWith(`${root}${sep}`)) throw new Error(`git-server: bad repository name ${name}`);
		return path;
	};

	const server = createServer((req, res) => {
		handle(req, res).catch((error: unknown) => {
			if (!res.headersSent) res.writeHead(500);
			res.end(String(error));
		});
	});

	async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		const match = /^\/(.+?\.git)(\/.*)$/.exec(url.pathname);
		const record: GitRequest = {
			method: req.method ?? "",
			repo: match?.[1]?.replace(/\.git$/, "") ?? "",
			path: match?.[2]?.slice(1) ?? url.pathname,
			query: url.search.slice(1),
			status: 0,
		};
		requests.push(record);
		const body = await readBody(req);
		if (!match) {
			record.status = 404;
			res.writeHead(404).end();
			return;
		}
		if (record.path === "git-receive-pack") {
			const plain = req.headers["content-encoding"] === "gzip" ? gunzipSync(body) : body;
			for (const update of parseCommands(plain)) refUpdates.push({ repo: record.repo, ...update });
		}
		const cgi = spawn("git", ["http-backend"], {
			env: {
				...gitEnv,
				GIT_PROJECT_ROOT: root,
				GIT_HTTP_EXPORT_ALL: "1",
				// http-backend refuses receive-pack unless a user is set or http.receivepack is on.
				REMOTE_USER: "fixture",
				REMOTE_ADDR: "127.0.0.1",
				REQUEST_METHOD: record.method,
				PATH_INFO: url.pathname,
				QUERY_STRING: record.query,
				CONTENT_TYPE: req.headers["content-type"] ?? "",
				CONTENT_LENGTH: String(body.length),
				HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
				GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
			},
			stdio: ["pipe", "pipe", "pipe"],
		});
		// http-backend may exit before it reads the body (a missing repository), which makes this write fail with EPIPE.
		// Its answer still comes on stdout.
		cgi.stdin.on("error", () => undefined);
		cgi.stdin.end(body);
		const chunks: Buffer[] = [];
		cgi.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
		await new Promise<void>((resolve, reject) => {
			cgi.once("error", reject);
			cgi.once("close", () => resolve());
		});
		const output = Buffer.concat(chunks);
		const split = output.indexOf("\r\n\r\n");
		const headerEnd = split >= 0 ? split : output.indexOf("\n\n");
		const headerText = output.subarray(0, headerEnd).toString("utf8");
		const payload = output.subarray(headerEnd + (split >= 0 ? 4 : 2));
		let status = 200;
		const headers: Record<string, string> = {};
		for (const line of headerText.split(/\r?\n/)) {
			const colon = line.indexOf(":");
			if (colon < 0) continue;
			const name = line.slice(0, colon).trim();
			const value = line.slice(colon + 1).trim();
			if (name.toLowerCase() === "status") status = Number.parseInt(value, 10);
			else headers[name] = value;
		}
		record.status = status;
		res.writeHead(status, headers);
		res.end(payload);
	}

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const { port } = server.address() as AddressInfo;
	const url = `http://127.0.0.1:${port}`;

	return {
		url,
		root,
		refUpdates,
		requests,
		createRepo: (name, spec = {}) => {
			const defaultBranch = spec.defaultBranch ?? "main";
			const branches = spec.branches ?? { [defaultBranch]: { "README.md": `fixture ${name}\n` } };
			const path = bare(name);
			mkdirSync(dirname(path), { recursive: true });
			git(root, "init", "--bare", "--quiet", `--initial-branch=${defaultBranch}`, path);
			const work = mkdtempSync(join(base, "work-"));
			try {
				git(work, "init", "--quiet", `--initial-branch=${defaultBranch}`);
				const order = [defaultBranch, ...Object.keys(branches).filter((b) => b !== defaultBranch)];
				for (const branch of order) {
					if (branch !== defaultBranch) git(work, "checkout", "--quiet", "-B", branch, defaultBranch);
					for (const [file, contents] of Object.entries(branches[branch] ?? {})) {
						mkdirSync(dirname(join(work, file)), { recursive: true });
						writeFileSync(join(work, file), contents);
					}
					git(work, "add", "--all");
					git(work, "commit", "--quiet", "--allow-empty", "-m", `fixture ${branch}`);
					git(work, "push", "--quiet", path, `${branch}:refs/heads/${branch}`);
				}
			} finally {
				rmSync(work, { recursive: true, force: true });
			}
			return `${url}/${name}.git`;
		},
		setDefaultBranch: (name, branch) => {
			git(root, "--git-dir", bare(name), "symbolic-ref", "HEAD", `refs/heads/${branch}`);
		},
		branches: (name) => {
			const out = git(
				root,
				"--git-dir",
				bare(name),
				"for-each-ref",
				"--format=%(refname:short) %(objectname)",
				"refs/heads",
			);
			return Object.fromEntries(
				out
					.split("\n")
					.filter(Boolean)
					.map((line) => line.split(" ") as [string, string]),
			);
		},
		clientEnv: (clientHome) => ({
			PATH: process.env.PATH,
			HOME: clientHome,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_TERMINAL_PROMPT: "0",
			GIT_AUTHOR_NAME: "ikeda fixture",
			GIT_AUTHOR_EMAIL: "fixture@example.invalid",
			GIT_COMMITTER_NAME: "ikeda fixture",
			GIT_COMMITTER_EMAIL: "fixture@example.invalid",
		}),
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => {
					rmSync(base, { recursive: true, force: true });
					resolve();
				});
			}),
	};
}

function readBody(req: IncomingMessage): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}

// The receive-pack request starts with pkt-lines `<old> <new> <ref>[\0<capabilities>]`, ended by a flush packet
// (`0000`), then the pack. Only the command list is read.
function parseCommands(body: Buffer): Array<Omit<RefUpdate, "repo">> {
	const updates: Array<Omit<RefUpdate, "repo">> = [];
	let offset = 0;
	while (offset + 4 <= body.length) {
		const length = Number.parseInt(body.subarray(offset, offset + 4).toString("ascii"), 16);
		if (!Number.isFinite(length) || length === 0) break;
		const line = body
			.subarray(offset + 4, offset + length)
			.toString("utf8")
			.split("\0")[0]
			?.trimEnd();
		offset += length;
		const match = /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) (.+)$/.exec(line ?? "");
		if (match?.[1] && match[2] && match[3]) updates.push({ oldSha: match[1], newSha: match[2], ref: match[3] });
	}
	return updates;
}

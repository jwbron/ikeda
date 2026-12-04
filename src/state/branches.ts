// The branches record (docs/plan.md P2c `state/tree.ts`, design "Subagents" and "Credentials and brokers"): every branch
// the agent creates, by repository, across sessions, in `<state>/branches.json`, so the agent can keep updating its
// own branch the next day and the repository floor (P6) can tell a branch the session tree created from one it did not.
// The state directory is denied to every sandbox, so only ikeda writes it.
//
// Each entry also keeps `lastTip`, the commit the git broker's last upstream-confirmed push left on the branch, so the
// floor lets the agent rewind its own branch only while nobody else moved it since (`broker/git.ts`). An entry written
// before `lastTip` existed has none, and a rewind of it is refused until the agent's next push records one.
//
// No file locks: each write reads the file again, changes its entry, and renames a temp file over it. Two sessions
// writing in the same instant can lose one change, which only makes the floor stricter (an unrecorded branch is
// treated as one the agent did not create, and a stale `lastTip` refuses a rewind). A record that does not parse is
// refused, never overwritten, so nothing recorded is lost. File effects are injected.
import { posix } from "node:path";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

/** A commit's object id, sha1 or sha256. */
const TIP = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const BranchEntry = Type.Object(
	{
		createdAt: Type.String(),
		session: Type.String(),
		lastTip: Type.Optional(Type.String({ pattern: TIP.source })),
	},
	{ additionalProperties: false },
);

export const BranchesSchema = Type.Object(
	{
		version: Type.Literal(1),
		repositories: Type.Record(Type.String(), Type.Record(Type.String(), BranchEntry)),
	},
	{ additionalProperties: false },
);
export type Branches = Static<typeof BranchesSchema>;

export interface BranchesFs {
	read(path: string): string | undefined;
	mkdir(path: string, mode: number): void;
	writeAtomic(path: string, text: string, mode: number): void;
}

export const branchesPath = (stateDir: string): string => posix.join(stateDir, "branches.json");

/**
 * Forges where one repository has one path under every transport: `git@host:owner/repo`, `ssh://git@host/owner/repo`,
 * and `https://host/owner/repo` are the same repository there, whatever the login.
 */
export const FORGE_HOSTS = ["github.com"];

const DEFAULT_PORTS: Readonly<Record<string, string>> = { https: "443", http: "80", ssh: "22", git: "9418" };

/**
 * The record's key for a repository URL. The host is lower case, and credentials, a default port, and trailing slashes
 * are dropped. The path keeps its case, so two spellings never share branches by accident.
 *
 * On a forge (`FORGE_HOSTS`) at its default port, every transport gives `host/path`, a trailing `.git` dropped, since
 * the forge serves one repository under both. Anywhere else the key keeps the path's `.git`, since `/srv/repo` and
 * `/srv/repo.git` can be two repositories there, and keeps the transport and any other port, since a server may serve
 * different repositories over each: `https://host/path`,
 * `ssh://host/abs/path` for an absolute path (the scp-like `host:/abs/path` too), and `ssh://user@host/~/path` for a
 * path from the login's home directory (the scp-like `user@host:path` too), which keeps the login, since another
 * login's home holds another repository.
 */
export function repoKey(url: string): string {
	const trimmed = url.trim();
	const scp = /^(?:([^@/\s]+)@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(trimmed);
	let scheme: string;
	let user: string;
	let host: string;
	let port: string;
	let path: string;
	// An scp-like path without a leading `/` or `~` starts at the login's home directory.
	let scpRelative = false;
	if (scp?.[2] && scp[3] && !/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
		scheme = "ssh";
		user = scp[1] ?? "";
		host = scp[2];
		port = "";
		scpRelative = !scp[3].startsWith("/") && !scp[3].startsWith("~");
		path = scp[3].startsWith("/") ? scp[3] : `/${scp[3]}`;
	} else {
		let parsed: URL;
		try {
			parsed = new URL(trimmed);
		} catch {
			throw new Error(`not a repository URL: ${url}`);
		}
		scheme = parsed.protocol.slice(0, -1);
		if (!Object.hasOwn(DEFAULT_PORTS, scheme)) throw new Error(`not a repository URL: ${url}`);
		user = decodeURIComponent(parsed.username);
		host = parsed.hostname;
		port = parsed.port === DEFAULT_PORTS[scheme] ? "" : parsed.port;
		path = decodeURIComponent(parsed.pathname);
	}
	host = host.toLowerCase();
	path = path.replace(/\/+$/, "");
	const forge = FORGE_HOSTS.includes(host) && port === "" && !path.startsWith("/~");
	if (forge) path = path.replace(/\.git$/, "");
	const parts = path.split("/").slice(1);
	if (!host || parts.length === 0 || parts.some((part) => part === "" || part === "." || part === ".."))
		throw new Error(`not a repository URL: ${url}`);
	if (forge) return `${host}/${parts.join("/")}`;
	if (scpRelative) path = `/~${path}`;
	const where = `${host}${port ? `:${port}` : ""}`;
	// Only a path from the login's own home directory depends on the login.
	const login = scheme === "ssh" && path.startsWith("/~/") && user ? `${user}@` : "";
	return `${scheme}://${login}${where}${path}`;
}

/** Sets an own, enumerable property, so a name like `__proto__` is a key like any other. */
const define = <T>(target: Record<string, T>, key: string, value: T): void => {
	Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
};

/** A branch name as recorded: `refs/heads/` removed. Throws on a name git would refuse. */
export function branchName(ref: string): string {
	const name = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
	const bad =
		name.length === 0 ||
		name.length > 255 ||
		name.startsWith("-") ||
		name.startsWith("/") ||
		name.endsWith("/") ||
		name.endsWith(".") ||
		name.endsWith(".lock") ||
		name.includes("..") ||
		name.includes("//") ||
		name.includes("@{") ||
		name === "@" ||
		/[\s~^:?*[\\\p{Cc}]/u.test(name);
	if (bad) throw new Error(`not a branch name: ${ref}`);
	return name;
}

function load(fs: BranchesFs, stateDir: string): Branches {
	const path = branchesPath(stateDir);
	const text = fs.read(path);
	if (text === undefined) return { version: 1, repositories: {} };
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error(`${path} is not JSON, so it was left as it is`);
	}
	if (!Value.Check(BranchesSchema, parsed))
		throw new Error(`${path} does not match its schema, so it was left as it is`);
	return parsed;
}

function checkTip(tip: string): string {
	if (!TIP.test(tip)) throw new Error(`not a commit id: ${tip}`);
	return tip;
}

function save(fs: BranchesFs, stateDir: string, branches: Branches): void {
	fs.mkdir(stateDir, 0o700);
	fs.writeAtomic(branchesPath(stateDir), `${JSON.stringify(branches, null, "\t")}\n`, 0o600);
}

/**
 * Records that the agent created `branch` in `repo` during `session`, with `tip` as its last tip when given. A branch
 * recorded before keeps its entry, and only its last tip moves to `tip`.
 */
export function recordBranch(
	fs: BranchesFs,
	stateDir: string,
	entry: { repo: string; branch: string; session: string; now: Date; tip?: string },
): void {
	const key = repoKey(entry.repo);
	const name = branchName(entry.branch);
	const tip = entry.tip === undefined ? undefined : checkTip(entry.tip);
	const branches = load(fs, stateDir);
	const repo = Object.hasOwn(branches.repositories, key) ? (branches.repositories[key] ?? {}) : {};
	const before = Object.hasOwn(repo, name) ? repo[name] : undefined;
	if (before !== undefined) {
		if (tip === undefined || before.lastTip === tip) return;
		define(repo, name, { ...before, lastTip: tip });
	} else
		define(repo, name, {
			createdAt: entry.now.toISOString(),
			session: entry.session,
			...(tip === undefined ? {} : { lastTip: tip }),
		});
	define(branches.repositories, key, repo);
	save(fs, stateDir, branches);
}

/**
 * Moves the last tip of `branch` in `repo` to `tip`, when the agent created that branch. Returns whether it did: a
 * branch the agent did not create is left unrecorded.
 */
export function recordBranchTip(
	fs: BranchesFs,
	stateDir: string,
	entry: { repo: string; branch: string; tip: string },
): boolean {
	const key = repoKey(entry.repo);
	const name = branchName(entry.branch);
	const tip = checkTip(entry.tip);
	const branches = load(fs, stateDir);
	const repo = Object.hasOwn(branches.repositories, key) ? branches.repositories[key] : undefined;
	const before = repo !== undefined && Object.hasOwn(repo, name) ? repo[name] : undefined;
	if (repo === undefined || before === undefined) return false;
	if (before.lastTip === tip) return true;
	define(repo, name, { ...before, lastTip: tip });
	save(fs, stateDir, branches);
	return true;
}

/** The branches the agent created in `repo`, in any session. */
export function agentBranches(fs: BranchesFs, stateDir: string, repo: string): string[] {
	return [...agentBranchTips(fs, stateDir, repo).keys()];
}

/** The branches the agent created in `repo`, in any session, each with its last tip, undefined when none is recorded. */
export function agentBranchTips(fs: BranchesFs, stateDir: string, repo: string): Map<string, string | undefined> {
	const branches = load(fs, stateDir);
	const key = repoKey(repo);
	const entries = Object.hasOwn(branches.repositories, key) ? (branches.repositories[key] ?? {}) : {};
	return new Map(Object.entries(entries).map(([name, entry]) => [name, entry.lastTip]));
}

/** Whether the agent created `branch` in `repo`. */
export function isAgentBranch(fs: BranchesFs, stateDir: string, repo: string, branch: string): boolean {
	return agentBranches(fs, stateDir, repo).includes(branchName(branch));
}

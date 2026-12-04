// modeled on spf13/pflag `parseArgs`, `parseLongArg`, and `parseSingleShortArg` as gh uses them (unverified: no pflag
// version was checked against source), and on the previous setup's gh translator's fail-closed parsing
// The gh broker's argv parser (docs/plan.md P7a `brokers/gh.ts`, design "Credentials and brokers", ledger L-132). Pure.
//
// The sandbox's `gh` shim sends its raw argv, and the broker parses it here itself: nothing the shim parsed is trusted.
// Flags are read the way gh's pflag reads them (`splitFlags`): `--flag=value`, `--flag value`, bundled short flags
// (`-dR evil/repo`, `-bfoo`, `-F/etc/passwd`), `-f=value`, and `--` ending the flags, a value flag taking the next
// argument even when it starts with `-`. Flags before the command words are refused rather than resolved the way
// cobra's command search would.
//
// Only the v0 operations translate: `pr list`, `pr view`, `pr diff`, `pr create`, `pr comment`, `issue view`, and
// `issue comment`, each to one GitHub REST request, and a read-only `gh api` GET or HEAD of one repository's REST path
// (`repos/<owner>/<repo>[/...]`, so the broker can classify its visibility). Everything else is refused naming the
// unmapped part: `gh auth`, `gh alias`, `gh search`, `gh extension`, `gh api graphql` (or any argument or decoded
// path segment naming graphql, `%67raphql` too), any other command, any unknown flag, and on writes `-R`/`--repo` (a write targets the request's
// repository), `--hostname`/`--host`, a URL naming another repository, and `-F`/`--body-file`. On reads `-R`/`--repo`
// takes `owner/repo` only. On `gh api`, a method other than GET or HEAD, fields (`-f`, `-F`, `--raw-field`, `--field`,
// which turn it into a write), `--input`, arbitrary headers (`-H`, `--header`), `--hostname`, `--paginate`, and a
// control character in a decoded path segment or query key or value are refused. In v0, `pr list --label` is refused as unmapped (GitHub's pulls endpoint has no label filter), and
// `--comments` on `pr view` and `issue view` asks the broker for a second read of the issue's comments.
import { isValidBranchName } from "../git/config-allow.ts";

/** A GitHub repository, `owner/repo`. */
export interface GhRepo {
	owner: string;
	repo: string;
}

export type GhOpName =
	| "pr list"
	| "pr view"
	| "pr diff"
	| "pr create"
	| "pr comment"
	| "issue view"
	| "issue comment"
	| "api";

/** A typed write's JSON body, as ikeda builds it from the parsed flags. */
export type GhWriteBody = Readonly<Record<string, string | boolean>>;

/** One GitHub REST request the broker makes for a gh command. */
export interface GhOperation {
	kind: "read" | "write";
	op: GhOpName;
	targetRepo: GhRepo;
	method: "GET" | "HEAD" | "POST";
	/** The REST path, `/repos/<owner>/<repo>/...`, each segment percent-encoded, no query. */
	path: string;
	/** The query without its `?`, or empty. */
	query: string;
	/** The `Accept` header, when not GitHub's JSON media type. */
	accept?: string;
	/** A write's JSON body. `pr create` leaves `base` out when the flag is absent: the broker uses the default branch. */
	body?: GhWriteBody;
	/** `--comments` on `pr view` and `issue view`: a second read, of the issue's comments. */
	comments?: { path: string; query: string };
}

/** A refusal of a gh command, in ikeda's own words, naming the refused or unmapped part. */
export class GhParseError extends Error {}

/** The media type `gh pr diff` asks for. */
export const DIFF_ACCEPT = "application/vnd.github.v3.diff";
/** The most arguments one gh command may have. */
export const MAX_ARGS = 128;
/** The most characters of a comment or pull request body, GitHub's own limit. */
export const MAX_BODY_CHARS = 65_536;
/** The most characters of a pull request title. */
const MAX_TITLE_CHARS = 1024;
/** The most characters of a `gh api` endpoint. */
const MAX_ENDPOINT_CHARS = 2048;
/** The page size of `pr list` when `--limit` is absent, gh's default, and the most GitHub serves in one page. */
const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;

/** A flag a command accepts: its long name, its one-letter short name, and whether it takes a value. */
export interface FlagSpec {
	long: string;
	short?: string;
	value: boolean;
}

/** What `splitFlags` read: value flags (each occurrence, in order), bool flags (last wins), and positionals. */
export interface SplitFlags {
	values: Map<string, string[]>;
	bools: Map<string, boolean>;
	positionals: string[];
}

/** Go's `strconv.ParseBool`, which pflag uses for `--flag=value` on a bool flag. */
function parseGoBool(value: string, flag: string, command: string): boolean {
	if (["1", "t", "T", "TRUE", "true", "True"].includes(value)) return true;
	if (["0", "f", "F", "FALSE", "false", "False"].includes(value)) return false;
	throw new GhParseError(`${command}: ${flag}=${value} is not a boolean`);
}

/**
 * Splits `args` the way pflag does (interspersed flags, bundled short flags, `--` ending the flags). A flag found in
 * `refusals` throws with its reason, and any other flag outside `specs` throws as unsupported.
 */
export function splitFlags(
	args: readonly string[],
	specs: readonly FlagSpec[],
	command: string,
	refusals: ReadonlyMap<string, string>,
): SplitFlags {
	const out: SplitFlags = { values: new Map(), bools: new Map(), positionals: [] };
	const unknown = (flag: string): never => {
		const reason = refusals.get(flag);
		throw new GhParseError(`${command}: ${flag} ${reason ?? "is not supported"}`);
	};
	const record = (spec: FlagSpec, value: string | undefined, flag: string) => {
		if (spec.value) {
			if (value === undefined) throw new GhParseError(`${command}: ${flag} needs a value`);
			out.values.set(spec.long, [...(out.values.get(spec.long) ?? []), value]);
		} else out.bools.set(spec.long, value === undefined ? true : parseGoBool(value, flag, command));
	};
	const rest = [...args];
	while (rest.length > 0) {
		const arg = rest.shift() as string;
		if (arg.length < 2 || !arg.startsWith("-")) {
			out.positionals.push(arg);
			continue;
		}
		if (arg === "--") {
			out.positionals.push(...rest);
			break;
		}
		if (arg.startsWith("--")) {
			const body = arg.slice(2);
			if (body.startsWith("-") || body.startsWith("=")) throw new GhParseError(`${command}: ${arg} is bad flag syntax`);
			const equals = body.indexOf("=");
			const name = equals < 0 ? body : body.slice(0, equals);
			const flag = `--${name}`;
			const spec = specs.find((one) => one.long === name);
			if (!spec) return unknown(flag);
			if (equals >= 0) record(spec, body.slice(equals + 1), flag);
			else if (!spec.value) record(spec, undefined, flag);
			else record(spec, rest.shift(), flag);
			continue;
		}
		let shorts = arg.slice(1);
		while (shorts.length > 0) {
			const letter = shorts[0] as string;
			const flag = `-${letter}`;
			const spec = specs.find((one) => one.short === letter);
			if (!spec) return unknown(flag);
			if (shorts.length > 2 && shorts[1] === "=") {
				record(spec, shorts.slice(2), flag);
				shorts = "";
			} else if (!spec.value) {
				record(spec, undefined, flag);
				shorts = shorts.slice(1);
			} else if (shorts.length > 1) {
				record(spec, shorts.slice(1), flag);
				shorts = "";
			} else {
				record(spec, rest.shift(), flag);
				shorts = "";
			}
		}
	}
	return out;
}

/** An owner or repository name: GitHub's characters, and not `.` or `..`. */
const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const validName = (name: string): boolean => NAME.test(name) && name !== "." && name !== "..";

/** `owner/repo`, strictly, or undefined. */
export function parseRepoName(value: string): GhRepo | undefined {
	const parts = value.split("/");
	if (parts.length !== 2) return undefined;
	const [owner = "", repo = ""] = parts;
	return validName(owner) && validName(repo) ? { owner, repo } : undefined;
}

const sameRepo = (a: GhRepo, b: GhRepo): boolean =>
	a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase();

const repoPath = (repo: GhRepo): string => `/repos/${repo.owner}/${repo.repo}`;

/** A branch name as GitHub takes it: git's check-ref-format rules, no leading `-`, no space or control character. */
function checkBranch(value: string, flag: string, command: string): string {
	if (value.includes(":"))
		throw new GhParseError(
			`${command}: ${flag} ${value} names another fork's branch, and a cross-fork head is refused`,
		);
	const valid = isValidBranchName(value) && value.length <= 255 && !value.startsWith("-") && !/[\s\p{Cc}]/u.test(value);
	if (!valid) throw new GhParseError(`${command}: ${flag} ${value} is not a valid branch name`);
	return value;
}

/** Text with no control character but a line break or a tab, within `max` characters. */
function checkText(value: string, flag: string, command: string, max: number, multiline: boolean): string {
	if (value.length > max) throw new GhParseError(`${command}: ${flag} is longer than ${max} characters`);
	const checked = multiline ? value.replace(/[\n\r\t]/g, "") : value;
	if (/\p{Cc}/u.test(checked)) throw new GhParseError(`${command}: ${flag} holds a control character`);
	return value;
}

/** The last value of a value flag, or undefined. */
const last = (split: SplitFlags, long: string): string | undefined => split.values.get(long)?.at(-1);

const REPO_FLAG: FlagSpec = { long: "repo", short: "R", value: true };
const JSON_FLAG: FlagSpec = { long: "json", value: true };
const COMMENTS_FLAG: FlagSpec = { long: "comments", short: "c", value: false };
const BODY_FLAG: FlagSpec = { long: "body", short: "b", value: true };

/** Flags refused with a reason on every command. */
const HOST_REFUSALS: [string, string][] = [
	["--hostname", "is refused: the broker reaches github.com only"],
	["--host", "is refused: the broker reaches github.com only"],
];
const FILE_REFUSALS: [string, string][] = [
	["--body-file", "is refused: the broker reads no file"],
	["-F", "is refused: the broker reads no file"],
];
const WRITE_REFUSALS = new Map<string, string>([
	...HOST_REFUSALS,
	...FILE_REFUSALS,
	["-R", "is refused on a write: a write targets the session's repository"],
	["--repo", "is refused on a write: a write targets the session's repository"],
]);
const READ_REFUSALS = new Map<string, string>([...HOST_REFUSALS, ...FILE_REFUSALS]);
const LIST_REFUSALS = new Map<string, string>([
	...READ_REFUSALS,
	["--label", "is not mapped in v0: GitHub's pulls endpoint has no label filter"],
	["-l", "is not mapped in v0: GitHub's pulls endpoint has no label filter"],
]);
const API_REFUSALS = new Map<string, string>([
	...HOST_REFUSALS,
	["-f", "is refused: a field turns gh api into a write"],
	["-F", "is refused: a field turns gh api into a write"],
	["--raw-field", "is refused: a field turns gh api into a write"],
	["--field", "is refused: a field turns gh api into a write"],
	["--input", "is refused: a request body turns gh api into a write"],
	["-H", "is refused: arbitrary request headers are not passed"],
	["--header", "is refused: arbitrary request headers are not passed"],
	["--paginate", "is refused: the broker reads one page"],
	["--slurp", "is refused: the broker reads one page"],
]);

const PR_URL = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/(pull|issues)\/([0-9]+)\/?$/i;
const NUMBER = /^#?([1-9][0-9]{0,9})$/;

/**
 * The repository and number a pull request or issue argument names: a number (`12`, `#12`) in `defaultRepo`, or a
 * `https://github.com/<owner>/<repo>/<pull|issues>/<n>` URL.
 */
function numberArgument(
	value: string,
	kind: "pull" | "issues",
	command: string,
): { number: string; repo: GhRepo | undefined } {
	const plain = NUMBER.exec(value);
	if (plain?.[1]) return { number: plain[1], repo: undefined };
	const url = PR_URL.exec(value);
	if (url) {
		const repo = parseRepoName(`${url[1]}/${url[2]}`);
		if (!repo || url[3]?.toLowerCase() !== kind || !url[4] || !/^[1-9][0-9]{0,9}$/.test(url[4]))
			throw new GhParseError(
				`${command}: ${value} is not a URL of ${kind === "pull" ? "a pull request" : "an issue"} ikeda accepts`,
			);
		return { number: url[4], repo };
	}
	throw new GhParseError(`${command}: ${value} is not a number or URL of a pull request or issue`);
}

/** The one positional of a command that takes one pull request or issue. */
function onePositional(split: SplitFlags, command: string): string {
	const [only, ...extra] = split.positionals;
	if (only === undefined || extra.length > 0)
		throw new GhParseError(`${command} takes one pull request or issue number`);
	return only;
}

const needRepo = (repo: GhRepo | undefined, command: string): GhRepo => {
	if (repo === undefined) throw new GhParseError(`${command}: there is no repository to target`);
	return repo;
};

/** A read's target: `-R owner/repo`, a URL argument's repository, or the request's repository. */
function readTarget(
	split: SplitFlags,
	fromUrl: GhRepo | undefined,
	defaultRepo: GhRepo | undefined,
	command: string,
): GhRepo {
	const flag = last(split, "repo");
	let named: GhRepo | undefined;
	if (flag !== undefined) {
		named = parseRepoName(flag);
		if (!named) throw new GhParseError(`${command}: -R takes owner/repo only, not ${flag}`);
	}
	if (named && fromUrl && !sameRepo(named, fromUrl))
		throw new GhParseError(`${command}: the URL names another repository than -R`);
	return named ?? fromUrl ?? needRepo(defaultRepo, command);
}

/** A write's target: the request's repository, which a URL argument must name too. */
function writeTarget(fromUrl: GhRepo | undefined, defaultRepo: GhRepo | undefined, command: string): GhRepo {
	const target = needRepo(defaultRepo, command);
	if (fromUrl && !sameRepo(fromUrl, target))
		throw new GhParseError(`${command}: the URL names another repository, and a write targets the session's`);
	return target;
}

const JSON_FIELDS = /^[A-Za-z][A-Za-z0-9]{0,63}(?:,[A-Za-z][A-Za-z0-9]{0,63}){0,63}$/;

function checkJsonFields(split: SplitFlags, command: string): void {
	for (const value of split.values.get("json") ?? [])
		if (!JSON_FIELDS.test(value)) throw new GhParseError(`${command}: --json takes a list of field names`);
}

function prList(args: readonly string[], defaultRepo: GhRepo | undefined): GhOperation {
	const command = "gh pr list";
	const split = splitFlags(
		args,
		[
			REPO_FLAG,
			JSON_FLAG,
			{ long: "state", short: "s", value: true },
			{ long: "limit", short: "L", value: true },
			{ long: "head", short: "H", value: true },
			{ long: "base", short: "B", value: true },
		],
		command,
		LIST_REFUSALS,
	);
	if (split.positionals.length > 0) throw new GhParseError(`${command} takes no arguments`);
	checkJsonFields(split, command);
	const targetRepo = readTarget(split, undefined, defaultRepo, command);
	const state = last(split, "state") ?? "open";
	if (state !== "open" && state !== "closed" && state !== "all")
		throw new GhParseError(`${command}: --state takes open, closed, or all`);
	const limitText = last(split, "limit") ?? String(DEFAULT_LIMIT);
	const limit = /^[0-9]{1,4}$/.test(limitText) ? Number(limitText) : 0;
	if (limit < 1 || limit > MAX_LIMIT) throw new GhParseError(`${command}: --limit takes 1 to ${MAX_LIMIT}`);
	const query = new URLSearchParams({ state });
	const head = last(split, "head");
	if (head !== undefined) query.set("head", `${targetRepo.owner}:${checkBranch(head, "--head", command)}`);
	const base = last(split, "base");
	if (base !== undefined) query.set("base", checkBranch(base, "--base", command));
	query.set("per_page", String(limit));
	return {
		kind: "read",
		op: "pr list",
		targetRepo,
		method: "GET",
		path: `${repoPath(targetRepo)}/pulls`,
		query: query.toString(),
	};
}

function viewOrDiff(
	op: "pr view" | "pr diff" | "issue view",
	args: readonly string[],
	defaultRepo: GhRepo | undefined,
): GhOperation {
	const command = `gh ${op}`;
	const specs = op === "pr diff" ? [REPO_FLAG] : [REPO_FLAG, JSON_FLAG, COMMENTS_FLAG];
	const split = splitFlags(args, specs, command, READ_REFUSALS);
	checkJsonFields(split, command);
	const kind = op === "issue view" ? "issues" : "pull";
	const { number, repo } = numberArgument(onePositional(split, command), kind, command);
	const targetRepo = readTarget(split, repo, defaultRepo, command);
	const operation: GhOperation = {
		kind: "read",
		op,
		targetRepo,
		method: "GET",
		path: `${repoPath(targetRepo)}/${kind === "pull" ? "pulls" : "issues"}/${number}`,
		query: "",
	};
	if (op === "pr diff") operation.accept = DIFF_ACCEPT;
	if (split.bools.get("comments") === true)
		operation.comments = { path: `${repoPath(targetRepo)}/issues/${number}/comments`, query: "per_page=100" };
	return operation;
}

function prCreate(args: readonly string[], defaultRepo: GhRepo | undefined): GhOperation {
	const command = "gh pr create";
	const split = splitFlags(
		args,
		[
			BODY_FLAG,
			{ long: "title", short: "t", value: true },
			{ long: "base", short: "B", value: true },
			{ long: "head", short: "H", value: true },
			{ long: "draft", short: "d", value: false },
		],
		command,
		WRITE_REFUSALS,
	);
	if (split.positionals.length > 0) throw new GhParseError(`${command} takes no arguments`);
	const targetRepo = writeTarget(undefined, defaultRepo, command);
	const title = last(split, "title");
	if (title === undefined || title.trim() === "") throw new GhParseError(`${command} needs --title`);
	const head = last(split, "head");
	if (head === undefined) throw new GhParseError(`${command} needs --head, a branch already pushed to the repository`);
	const base = last(split, "base");
	const body: Record<string, string | boolean> = {
		title: checkText(title, "--title", command, MAX_TITLE_CHARS, false),
		head: checkBranch(head, "--head", command),
		body: checkText(last(split, "body") ?? "", "--body", command, MAX_BODY_CHARS, true),
		draft: split.bools.get("draft") ?? false,
	};
	if (base !== undefined) body.base = checkBranch(base, "--base", command);
	return {
		kind: "write",
		op: "pr create",
		targetRepo,
		method: "POST",
		path: `${repoPath(targetRepo)}/pulls`,
		query: "",
		body,
	};
}

function comment(
	op: "pr comment" | "issue comment",
	args: readonly string[],
	defaultRepo: GhRepo | undefined,
): GhOperation {
	const command = `gh ${op}`;
	const split = splitFlags(args, [BODY_FLAG], command, WRITE_REFUSALS);
	const { number, repo } = numberArgument(
		onePositional(split, command),
		op === "pr comment" ? "pull" : "issues",
		command,
	);
	const targetRepo = writeTarget(repo, defaultRepo, command);
	const text = last(split, "body");
	if (text === undefined || text.trim() === "") throw new GhParseError(`${command} needs --body`);
	return {
		kind: "write",
		op,
		targetRepo,
		method: "POST",
		path: `${repoPath(targetRepo)}/issues/${number}/comments`,
		query: "",
		body: { body: checkText(text, "--body", command, MAX_BODY_CHARS, true) },
	};
}

/** Raw characters a `gh api` path segment may hold, before percent-decoding. */
const SEGMENT_CHARS = /^[A-Za-z0-9._~%@:+,=!-]+$/;
/** Raw characters a `gh api` query may hold. */
const QUERY_CHARS = /^[A-Za-z0-9._~%@:+,=&!-]*$/;

/**
 * A `gh api` endpoint as one repository's REST path: `repos/<owner>/<repo>[/...]`, with gh's `{owner}` and `{repo}`
 * placeholders filled from the request's repository, each segment decoded and checked, then encoded again.
 */
function apiEndpoint(
	raw: string,
	defaultRepo: GhRepo | undefined,
	command: string,
): { targetRepo: GhRepo; path: string; query: string } {
	if (raw.length > MAX_ENDPOINT_CHARS) throw new GhParseError(`${command}: the endpoint is too long`);
	if (raw.includes("://") || raw.startsWith("//") || raw.includes("\\"))
		throw new GhParseError(`${command}: an endpoint URL or host is refused, only a REST path is taken`);
	let endpoint = raw;
	if (endpoint.includes("{owner}") || endpoint.includes("{repo}")) {
		const repo = needRepo(defaultRepo, command);
		endpoint = endpoint.replaceAll("{owner}", repo.owner).replaceAll("{repo}", repo.repo);
	}
	if (endpoint.includes("{") || endpoint.includes("}"))
		throw new GhParseError(`${command}: only the {owner} and {repo} placeholders are filled`);
	const queryAt = endpoint.indexOf("?");
	const pathPart = (queryAt < 0 ? endpoint : endpoint.slice(0, queryAt)).replace(/^\//, "");
	const query = queryAt < 0 ? "" : endpoint.slice(queryAt + 1);
	if (!QUERY_CHARS.test(query)) throw new GhParseError(`${command}: a character in the query is not allowed`);
	for (const part of query.split("&")) {
		let decoded: string;
		try {
			decoded = decodeURIComponent(part.replace(/\+/g, " "));
		} catch {
			throw new GhParseError(`${command}: the query does not decode`);
		}
		if (/\p{Cc}/u.test(decoded)) throw new GhParseError(`${command}: the query holds a control character`);
	}
	const segments: string[] = [];
	for (const segment of pathPart.split("/")) {
		if (segment !== "" && !SEGMENT_CHARS.test(segment))
			throw new GhParseError(`${command}: a character in the endpoint is not allowed`);
		let decoded: string;
		try {
			decoded = decodeURIComponent(segment);
		} catch {
			throw new GhParseError(`${command}: the endpoint does not decode`);
		}
		if (decoded === "" || decoded === "." || decoded === "..")
			throw new GhParseError(`${command}: the endpoint holds an empty, \`.\`, or \`..\` segment`);
		if (decoded.includes("/") || decoded.includes("\\"))
			throw new GhParseError(`${command}: an encoded slash in the endpoint is refused`);
		if (/[\p{Cc}]/u.test(decoded)) throw new GhParseError(`${command}: the endpoint holds a control character`);
		// The raw arguments were checked for graphql already, and this catches a percent-encoded spelling.
		if (/graphql/i.test(decoded))
			throw new GhParseError(`${command}: graphql is refused, only read-only REST paths are taken`);
		segments.push(decoded);
	}
	const [first = "", owner = "", repo = ""] = segments;
	const targetRepo = parseRepoName(`${owner}/${repo}`);
	if (first !== "repos" || !targetRepo)
		throw new GhParseError(
			`${command}: only repos/<owner>/<repo> paths are taken, so the read's visibility can be classified`,
		);
	return { targetRepo, path: `/${segments.map(encodeURIComponent).join("/")}`, query };
}

function api(args: readonly string[], defaultRepo: GhRepo | undefined): GhOperation {
	const command = "gh api";
	// Checked before the flags, so `gh api graphql -f query=...` is refused as graphql.
	if (args.some((arg) => /graphql/i.test(arg)))
		throw new GhParseError(`${command}: graphql is refused, only read-only REST paths are taken`);
	const split = splitFlags(
		args,
		[
			{ long: "method", short: "X", value: true },
			{ long: "jq", short: "q", value: true },
			{ long: "silent", value: false },
		],
		command,
		API_REFUSALS,
	);
	const [endpoint, ...extra] = split.positionals;
	if (endpoint === undefined || extra.length > 0) throw new GhParseError(`${command} takes one endpoint`);
	const method = (last(split, "method") ?? "GET").toUpperCase();
	if (method !== "GET" && method !== "HEAD")
		throw new GhParseError(`${command}: method ${method} is refused, gh api is read-only (GET and HEAD)`);
	const { targetRepo, path, query } = apiEndpoint(endpoint, defaultRepo, command);
	return { kind: "read", op: "api", targetRepo, method, path, query };
}

/** Commands refused outright, with why. */
const REFUSED_COMMANDS: ReadonlyMap<string, string> = new Map([
	["auth", "gh auth is refused: the credential stays on the host"],
	["alias", "gh alias is refused: it would map commands out of the broker's sight"],
	["search", "gh search is refused: it reads across repositories whose visibility cannot be classified"],
	["extension", "gh extension is refused: it runs code outside the broker"],
]);

/**
 * The REST request for a gh command, or a `GhParseError` naming what is refused. `defaultRepo` is the request's
 * repository, which every write targets and every read defaults to.
 */
export function parseGhArgv(argv: readonly string[], defaultRepo: GhRepo | undefined): GhOperation {
	if (argv.length === 0) throw new GhParseError("there is no gh command");
	if (argv.length > MAX_ARGS) throw new GhParseError(`a gh command may have at most ${MAX_ARGS} arguments`);
	const repo = defaultRepo && parseRepoName(`${defaultRepo.owner}/${defaultRepo.repo}`);
	if (defaultRepo && !repo) throw new GhParseError("the request's repository is not a valid owner/repo");
	const [top = "", sub = "", ...rest] = argv;
	if (top.startsWith("-")) throw new GhParseError("flags before the command are not supported");
	const refusedCommand = REFUSED_COMMANDS.get(top);
	if (refusedCommand) throw new GhParseError(refusedCommand);
	if (top === "api") return api(argv.slice(1), repo);
	if (top !== "pr" && top !== "issue") throw new GhParseError(`gh ${top} is not supported by ikeda's gh broker in v0`);
	if (sub.startsWith("-")) throw new GhParseError("flags before the command are not supported");
	const op = `${top} ${sub}`;
	switch (op) {
		case "pr list":
			return prList(rest, repo);
		case "pr view":
		case "pr diff":
		case "issue view":
			return viewOrDiff(op, rest, repo);
		case "pr create":
			return prCreate(rest, repo);
		case "pr comment":
		case "issue comment":
			return comment(op, rest, repo);
		default:
			throw new GhParseError(`gh ${sub === "" ? top : op} is not supported by ikeda's gh broker in v0`);
	}
}

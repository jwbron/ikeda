// The gh broker's argv parser (docs/plan.md P7a `brokers/gh.ts`, ledger L-132): `gh` argv parsed the way gh's pflag
// does, bundled short flags included, translated to one of the 7 typed operations or a read-only classified `gh api`
// request, and refused otherwise.
import { describe, expect, it } from "vitest";
import {
	DIFF_ACCEPT,
	GhParseError,
	type GhRepo,
	parseGhArgv,
	parseRepoName,
	splitFlags,
} from "../../src/broker/gh-parse.ts";

const SESSION: GhRepo = { owner: "o", repo: "r" };
const parse = (...argv: string[]) => parseGhArgv(argv, SESSION);
const refused = (argv: string[], pattern: RegExp) => expect(() => parseGhArgv(argv, SESSION)).toThrow(pattern);

describe("splitFlags (pflag's parsing)", () => {
	const specs = [
		{ long: "body", short: "b", value: true },
		{ long: "draft", short: "d", value: false },
		{ long: "title", short: "t", value: true },
	] as const;
	const split = (args: string[]) => splitFlags(args, specs, "gh test", new Map());

	it("reads --flag=value, --flag value, and a bool --flag", () => {
		const parsed = split(["--body=x", "--title", "y", "--draft", "pos"]);
		expect(parsed.values.get("body")).toEqual(["x"]);
		expect(parsed.values.get("title")).toEqual(["y"]);
		expect(parsed.bools.get("draft")).toBe(true);
		expect(parsed.positionals).toEqual(["pos"]);
	});

	it("reads bundled short flags: bools, then one taking the rest of the bundle or the next argument", () => {
		expect(split(["-dbfoo"]).values.get("body")).toEqual(["foo"]);
		expect(split(["-dbfoo"]).bools.get("draft")).toBe(true);
		expect(split(["-db", "next"]).values.get("body")).toEqual(["next"]);
		expect(split(["-b=foo"]).values.get("body")).toEqual(["foo"]);
		// pflag reads `-b=` (two characters) as the value `=`.
		expect(split(["-b="]).values.get("body")).toEqual(["="]);
	});

	it("takes the next argument as a value even when it looks like a flag", () => {
		expect(split(["--body", "--draft"]).values.get("body")).toEqual(["--draft"]);
		expect(split(["-b", "-d"]).values.get("body")).toEqual(["-d"]);
	});

	it("ends flags at --, and keeps - as a positional", () => {
		const parsed = split(["-", "--", "--draft", "-b"]);
		expect(parsed.positionals).toEqual(["-", "--draft", "-b"]);
		expect(parsed.bools.has("draft")).toBe(false);
	});

	it("reads Go's boolean spellings for --flag=value, and refuses others", () => {
		expect(split(["--draft=false"]).bools.get("draft")).toBe(false);
		expect(split(["--draft=T"]).bools.get("draft")).toBe(true);
		expect(split(["-d=0"]).bools.get("draft")).toBe(false);
		expect(() => split(["--draft=yes"])).toThrow(/not a boolean/);
	});

	it("refuses unknown long and short flags, also inside a bundle", () => {
		expect(() => split(["--web"])).toThrow(/--web is not supported/);
		expect(() => split(["-dz"])).toThrow(/-z is not supported/);
		expect(() => split(["--=x"])).toThrow(/bad flag syntax/);
		expect(() => split(["---body"])).toThrow(/bad flag syntax/);
	});

	it("refuses a value flag at the end of argv", () => {
		expect(() => split(["--body"])).toThrow(/needs a value/);
		expect(() => split(["-db"])).toThrow(/needs a value/);
	});
});

describe("parseRepoName", () => {
	it("accepts owner/repo only", () => {
		expect(parseRepoName("octo/hello.world")).toEqual({ owner: "octo", repo: "hello.world" });
		for (const bad of ["octo", "github.com/octo/r", "https://github.com/octo/r", "octo/..", "./r", "o/r/", "o r/x", ""])
			expect(parseRepoName(bad)).toBeUndefined();
	});
});

describe("parseGhArgv refusals", () => {
	it("refuses gh auth, alias, search, extension, and every other command", () => {
		refused(["auth", "token"], /gh auth is refused/);
		refused(["alias", "set", "x", "y"], /gh alias is refused/);
		refused(["search", "repos", "x"], /gh search is refused/);
		refused(["extension", "install", "x"], /gh extension is refused/);
		refused(["run", "list"], /gh run is not supported/);
		refused(["repo", "view"], /gh repo is not supported/);
		refused([], /no gh command/);
		refused(["--version"], /flags before the command/);
		refused(["pr", "-R", "x/y", "view", "1"], /flags before the command/);
	});

	it("refuses unmapped pr and issue subcommands, naming them", () => {
		for (const sub of ["checks", "edit", "ready", "merge", "close", "checkout", "ls"])
			refused(["pr", sub, "1"], new RegExp(`gh pr ${sub} is not supported`));
		for (const sub of ["list", "create", "edit", "close"])
			refused(["issue", sub], new RegExp(`gh issue ${sub} is not supported`));
	});

	it("refuses gh api graphql and any path naming graphql", () => {
		refused(["api", "graphql", "-f", "query=x"], /graphql/);
		refused(["api", "graphql"], /graphql/);
		refused(["api", "/graphql"], /graphql/);
		refused(["api", "repos/o/r/GraphQL"], /graphql/);
	});

	it("refuses a percent-encoded graphql in the decoded path, in any case", () => {
		refused(["api", "%67raphql"], /graphql is refused/);
		refused(["api", "repos/o/r/%67raphql"], /graphql is refused/);
		refused(["api", "repos/o/r/%47%52aph%51L"], /graphql is refused/);
	});

	it("refuses a decoded control character in a gh api query key or value", () => {
		refused(["api", "repos/o/r/pulls?state=%00"], /query holds a control character/);
		refused(["api", "repos/o/r/pulls?state=open%0a"], /query holds a control character/);
		refused(["api", "repos/o/r/pulls?per_page=5&%1b=x"], /query holds a control character/);
		refused(["api", "repos/o/r/pulls?%0A=x"], /query holds a control character/);
		expect(parse("api", "repos/o/r/pulls?state=open%20x").query).toBe("state=open%20x");
	});

	it("refuses gh api writes: non-GET methods, fields, input, and headers", () => {
		refused(["api", "-X", "PUT", "repos/o/r/actions/secrets/X"], /method PUT is refused/);
		refused(["api", "-X", "PATCH", "repos/o/r/git/refs/heads/main"], /method PATCH is refused/);
		refused(["api", "-XPUT", "repos/o/r/pulls/1/merge"], /method PUT is refused/);
		refused(["api", "--method=DELETE", "repos/o/r"], /method DELETE is refused/);
		refused(["api", "--method", "post", "repos/o/r/issues"], /method POST is refused/);
		refused(["api", "-f", "key=val", "repos/o/r/issues"], /-f/);
		refused(["api", "-F", "key=@/etc/passwd", "repos/o/r/issues"], /-F/);
		refused(["api", "-F/etc/passwd", "repos/o/r/issues"], /-F/);
		refused(["api", "--raw-field", "a=b", "repos/o/r/issues"], /--raw-field/);
		refused(["api", "--field=a=b", "repos/o/r/issues"], /--field/);
		refused(["api", "--input", "f.json", "repos/o/r/issues"], /--input/);
		refused(["api", "-H", "X-Foo: bar", "repos/o/r"], /-H/);
		refused(["api", "--header=Accept: x", "repos/o/r"], /--header/);
		refused(["api", "--hostname", "evil.example", "repos/o/r"], /--hostname/);
		refused(["api", "--paginate", "repos/o/r/pulls"], /--paginate/);
		refused(["api", "--preview", "x", "repos/o/r"], /--preview is not supported/);
	});

	it("refuses gh api endpoints that are not one repository's REST paths", () => {
		refused(["api", "https://evil.example/repos/o/r"], /URL or host/);
		refused(["api", "//evil.example/repos/o/r"], /URL or host/);
		refused(["api", "user"], /only repos\/<owner>\/<repo>/);
		refused(["api", "search/code?q=x"], /only repos\/<owner>\/<repo>/);
		refused(["api", "repos/o"], /only repos\/<owner>\/<repo>/);
		refused(["api", "repos/o/r/../../user"], /empty, `\.`, or `\.\.` segment/);
		refused(["api", "repos/o/r/%2e%2e/x"], /empty, `\.`, or `\.\.` segment/);
		refused(["api", "repos/o/r//pulls"], /empty, `\.`, or `\.\.` segment/);
		refused(["api", "repos/o/r/./pulls"], /empty, `\.`, or `\.\.` segment/);
		refused(["api", "repos/o/r/a%2fb"], /encoded slash/);
		refused(["api", "repos/o/r/pulls#x"], /not allowed/);
		refused(["api", "repos/o/r/pul ls"], /not allowed/);
		refused(["api", "repos/{branch}/r"], /placeholder/);
		refused(["api", "repos/o/r", "extra"], /one endpoint/);
		refused(["api"], /one endpoint/);
		refused(["api", "repos/o/r?x=%zz"], /does not decode/);
	});

	it("refuses retargeting and file bodies on writes, bundled flags included", () => {
		refused(["pr", "create", "-dR", "other/repo", "-t", "x", "-H", "b"], /-R is refused on a write/);
		refused(["pr", "create", "--repo=other/repo", "-t", "x", "-H", "b"], /--repo is refused on a write/);
		refused(["pr", "create", "-t", "x", "-H", "b", "--body-file", "/etc/passwd"], /--body-file is refused/);
		refused(["pr", "create", "-t", "x", "-H", "b", "-F/etc/passwd"], /-F is refused/);
		refused(["pr", "create", "-t", "x", "-H", "b", "--hostname", "ghe.example"], /--hostname is refused/);
		refused(["pr", "create", "-t", "x", "-H", "b", "--web"], /--web is not supported/);
		refused(["pr", "comment", "1", "-R", "evil/repo", "-b", "x"], /-R is refused on a write/);
		refused(["pr", "comment", "1", "-bx", "--body-file=f"], /--body-file is refused/);
		refused(["issue", "comment", "1", "-b", "x", "--host=ghe.example"], /--host is refused/);
		refused(["issue", "comment", "1", "-b", "x", "--edit-last"], /--edit-last is not supported/);
		refused(["issue", "comment", "https://github.com/evil/repo/issues/1", "-b", "x"], /another repository/);
		refused(["pr", "comment", "https://github.com/evil/repo/pull/1", "-b", "x"], /another repository/);
	});

	it("refuses incomplete or malformed writes", () => {
		refused(["pr", "create", "-H", "b"], /--title/);
		refused(["pr", "create", "-t", "x"], /--head/);
		refused(["pr", "create", "-t", "x", "-H", "fork:branch"], /cross-fork/);
		refused(["pr", "create", "-t", "x", "-H", "bad..name"], /not a valid branch/);
		refused(["pr", "create", "-t", "x", "-H", "b", "-B", "-main"], /not a valid branch/);
		refused(["pr", "create", "-t", "x\u0007", "-H", "b"], /control character/);
		refused(["pr", "create", "-t", "x", "-H", "b", "extra"], /takes no arguments/);
		refused(["pr", "comment", "1"], /--body/);
		refused(["pr", "comment", "1", "-b", ""], /--body/);
		refused(["pr", "comment", "-b", "x"], /one pull request or issue/);
		refused(["pr", "comment", "branch-name", "-b", "x"], /not a number/);
		refused(["issue", "comment", "0", "-b", "x"], /not a number/);
		refused(["issue", "comment", "1", "-b", "x\u0000y"], /control character/);
		refused(["issue", "comment", "1", "-b", "x".repeat(65_537)], /longer than/);
	});

	it("refuses reads with other hosts, file bodies, unknown flags, and loose repositories", () => {
		refused(["pr", "view", "1", "--hostname", "x"], /--hostname is refused/);
		refused(["pr", "view", "1", "--web"], /--web is not supported/);
		refused(["pr", "view", "1", "-R", "github.com/o/r"], /owner\/repo/);
		refused(["pr", "view", "1", "-R", "https://github.com/o/r"], /owner\/repo/);
		refused(["issue", "view", "1", "-R", "o/r/x"], /owner\/repo/);
		refused(["pr", "list", "--label", "bug"], /--label is not mapped/);
		refused(["pr", "list", "-lbug"], /-l is not mapped/);
		refused(["pr", "list", "--state", "merged"], /--state/);
		refused(["pr", "list", "--limit", "101"], /--limit/);
		refused(["pr", "list", "-L0"], /--limit/);
		refused(["pr", "list", "--json", "number,title;rm"], /--json/);
		refused(["pr", "list", "--search", "x"], /--search is not supported/);
		refused(["pr", "list", "--head", "fork:b"], /cross-fork/);
		refused(["pr", "view"], /one pull request or issue/);
		refused(["pr", "diff", "1", "2"], /one pull request or issue/);
		refused(["pr", "view", "https://github.com/a/b/pull/1", "-R", "c/d"], /names another repository than -R/);
		refused(["issue", "view", "https://github.com/a/b/pull/1"], /not a URL of an issue/);
	});

	it("refuses an operation with no repository to target", () => {
		for (const argv of [
			["pr", "list"],
			["pr", "comment", "1", "-b", "x"],
			["api", "repos/{owner}/{repo}/pulls"],
		])
			expect(() => parseGhArgv(argv, undefined)).toThrow(/no repository/);
		expect(() => parseGhArgv(["pr", "list"], { owner: "o", repo: ".." })).toThrow(/not a valid owner\/repo/);
	});
});

describe("parseGhArgv translations", () => {
	it("pr list", () => {
		expect(parse("pr", "list")).toEqual({
			kind: "read",
			op: "pr list",
			targetRepo: SESSION,
			method: "GET",
			path: "/repos/o/r/pulls",
			query: "state=open&per_page=30",
		});
		expect(
			parse("pr", "list", "-sall", "-L", "5", "--head", "feat/x", "--base=main", "--json", "number,title"),
		).toEqual({
			kind: "read",
			op: "pr list",
			targetRepo: SESSION,
			method: "GET",
			path: "/repos/o/r/pulls",
			query: "state=all&head=o%3Afeat%2Fx&base=main&per_page=5",
		});
		expect(parse("pr", "list", "-R", "a/b").path).toBe("/repos/a/b/pulls");
	});

	it("pr view and issue view, with comments", () => {
		expect(parse("pr", "view", "12")).toEqual({
			kind: "read",
			op: "pr view",
			targetRepo: SESSION,
			method: "GET",
			path: "/repos/o/r/pulls/12",
			query: "",
		});
		expect(parse("pr", "view", "#12", "--comments", "--json", "title").comments).toEqual({
			path: "/repos/o/r/issues/12/comments",
			query: "per_page=100",
		});
		expect(parse("issue", "view", "7", "-c")).toEqual({
			kind: "read",
			op: "issue view",
			targetRepo: SESSION,
			method: "GET",
			path: "/repos/o/r/issues/7",
			query: "",
			comments: { path: "/repos/o/r/issues/7/comments", query: "per_page=100" },
		});
		expect(parse("pr", "view", "https://github.com/a/b/pull/3")).toMatchObject({
			targetRepo: { owner: "a", repo: "b" },
			path: "/repos/a/b/pulls/3",
		});
		expect(parse("issue", "view", "--repo", "a/b", "--", "4").path).toBe("/repos/a/b/issues/4");
	});

	it("pr diff asks for the diff media type", () => {
		expect(parse("pr", "diff", "3")).toEqual({
			kind: "read",
			op: "pr diff",
			targetRepo: SESSION,
			method: "GET",
			path: "/repos/o/r/pulls/3",
			query: "",
			accept: DIFF_ACCEPT,
		});
	});

	it("pr create", () => {
		expect(parse("pr", "create", "-dt", "Title", "-H", "feat/x", "-bBody", "-B", "dev")).toEqual({
			kind: "write",
			op: "pr create",
			targetRepo: SESSION,
			method: "POST",
			path: "/repos/o/r/pulls",
			query: "",
			body: { title: "Title", head: "feat/x", body: "Body", draft: true, base: "dev" },
		});
		expect(parse("pr", "create", "--title=T", "--head", "b").body).toEqual({
			title: "T",
			head: "b",
			body: "",
			draft: false,
		});
	});

	it("pr comment and issue comment post to the issue's comments", () => {
		expect(parse("pr", "comment", "5", "-b", "hi")).toEqual({
			kind: "write",
			op: "pr comment",
			targetRepo: SESSION,
			method: "POST",
			path: "/repos/o/r/issues/5/comments",
			query: "",
			body: { body: "hi" },
		});
		expect(parse("issue", "comment", "https://github.com/O/R/issues/6", "--body", "line\nnext")).toEqual({
			kind: "write",
			op: "issue comment",
			targetRepo: SESSION,
			method: "POST",
			path: "/repos/o/r/issues/6/comments",
			query: "",
			body: { body: "line\nnext" },
		});
	});

	it("gh api reads, placeholders substituted, segments re-encoded", () => {
		expect(parse("api", "repos/o/r/pulls")).toEqual({
			kind: "read",
			op: "api",
			targetRepo: SESSION,
			method: "GET",
			path: "/repos/o/r/pulls",
			query: "",
		});
		expect(parse("api", "/repos/{owner}/{repo}/pulls?state=all&per_page=5", "-q", ".[].number")).toMatchObject({
			targetRepo: SESSION,
			path: "/repos/o/r/pulls",
			query: "state=all&per_page=5",
		});
		expect(parse("api", "-XHEAD", "repos/a/b").method).toBe("HEAD");
		expect(parse("api", "--method", "get", "--silent", "repos/a/b/contents/dir%20x/f.md").path).toBe(
			"/repos/a/b/contents/dir%20x/f.md",
		);
		expect(parse("api", "repos/a/b/compare/main...o:feat").path).toBe("/repos/a/b/compare/main...o%3Afeat");
	});
});

describe("GhParseError", () => {
	it("is what every refusal throws", () => {
		expect(() => parse("auth", "status")).toThrow(GhParseError);
	});
});

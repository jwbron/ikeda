import { describe, expect, it } from "vitest";
import {
	checkGitConfig,
	type GitConfigCheckInput,
	GitConfigSyntaxError,
	isSafeTransportUrl,
	isValidRemoteName,
	MAX_CONFIG_BYTES,
	parseGitConfig,
} from "../../src/git/config-allow.ts";

/** The config `git clone` of a fixture writes on macos with the human's autoSetupRebase. */
const CLONED = `[core]
	repositoryformatversion = 0
	filemode = true
	bare = false
	logallrefupdates = true
	ignorecase = true
	precomposeunicode = true
[remote "origin"]
	url = https://example.test/repo.git
	fetch = +refs/heads/*:refs/remotes/origin/*
[branch "main"]
	remote = origin
	merge = refs/heads/main
	rebase = true
`;

/** The config `git init` writes on linux. */
const INIT = `[core]
	repositoryformatversion = 0
	filemode = true
	bare = false
	logallrefupdates = true
`;

const existing = (next: string, previous = CLONED, rest: Partial<GitConfigCheckInput> = {}) =>
	checkGitConfig({ previous, next, ...rest });
const fresh = (next: string, rest: Partial<GitConfigCheckInput> = {}) =>
	checkGitConfig({ previous: undefined, next, ...rest });
const added = (lines: string, previous = CLONED, rest: Partial<GitConfigCheckInput> = {}) =>
	existing(`${previous}${lines}\n`, previous, rest);

const ok = { allowed: true, disallowedKeys: [], remoteChanged: false };

describe("parseGitConfig", () => {
	it("reads sections, subsections, keys, and values in order with their lines", () => {
		const entries = parseGitConfig('[core]\n\tbare = false\n[remote "origin"]\n\turl = x\n');
		expect(entries).toEqual([
			{ name: "core.bare", section: "core", subsection: undefined, key: "bare", value: "false", line: 2 },
			{ name: "remote.origin.url", section: "remote", subsection: "origin", key: "url", value: "x", line: 4 },
		]);
	});

	it("folds section and key names to lower case and keeps the subsection's case", () => {
		const [entry] = parseGitConfig('[Branch "Feature"]\n\tReMote = origin\n');
		expect(entry).toMatchObject({ name: "branch.Feature.remote", subsection: "Feature", key: "remote" });
	});

	it("reads the deprecated dotted subsection form in lower case, as git does", () => {
		const [entry] = parseGitConfig("[branch.Main]\n\tremote = origin\n");
		expect(entry).toMatchObject({ name: "branch.main.remote", section: "branch", subsection: "main" });
	});

	it("unescapes a quoted subsection: a backslash keeps the next character", () => {
		const [entry] = parseGitConfig('[url "a\\"b\\\\c\\d"]\n\tinsteadOf = x\n');
		expect(entry?.subsection).toBe('a"b\\cd');
	});

	it("skips comments starting with # or ; on their own line and after a value", () => {
		const entries = parseGitConfig(
			"# top\n; also\n[core] ; after the header\n\tbare = true # trailing\n\tfilemode = false;x\n",
		);
		expect(entries.map((e) => [e.name, e.value])).toEqual([
			["core.bare", "true"],
			["core.filemode", "false"],
		]);
	});

	it("keeps # and ; inside double quotes, and drops the quotes", () => {
		const [entry] = parseGitConfig('[user]\n\tname = "a # b ; c"\n');
		expect(entry?.value).toBe("a # b ; c");
	});

	it("trims leading and trailing spaces, keeps inner ones, and keeps quoted spaces", () => {
		const entries = parseGitConfig('[user]\n\tname =   a  b   \n\temail = " x "\n');
		expect(entries.map((e) => e.value)).toEqual(["a  b", " x "]);
	});

	it("joins a line ending in a backslash with the next line", () => {
		const [entry] = parseGitConfig("[user]\n\tname = first \\\nsecond\n");
		expect(entry?.value).toBe("first second");
	});

	it("reads a backslash at the very end of the file as git does, joining nothing", () => {
		expect(parseGitConfig("[user]\n\tname = x\\")[0]?.value).toBe("x");
	});

	it("reads a ; after a filter value as a comment, as git does", () => {
		expect(parseGitConfig('[filter "lfs"]\n\tclean = git-lfs clean -- %f; evil\n')[0]?.value).toBe(
			"git-lfs clean -- %f",
		);
	});

	it("reads the escapes git knows inside values", () => {
		const [entry] = parseGitConfig('[user]\n\tname = a\\tb\\nc\\\\d\\"e\n');
		expect(entry?.value).toBe('a\tb\nc\\d"e');
	});

	it("reads a key with no = as a value of null (git's implicit true), and = with nothing as empty", () => {
		const entries = parseGitConfig("[core]\n\tbare\n\tfilemode =\n");
		expect(entries.map((e) => e.value)).toEqual([null, ""]);
	});

	it("keeps every value of a multi-valued key", () => {
		const entries = parseGitConfig('[remote "o"]\n\tfetch = a\n\tfetch = b\n[remote "o"]\n\tfetch = c\n');
		expect(entries.map((e) => e.value)).toEqual(["a", "b", "c"]);
	});

	it("reads a key on the same line as its section header", () => {
		expect(parseGitConfig("[core] bare = true\n")[0]).toMatchObject({ name: "core.bare", value: "true" });
	});

	it("reads CRLF line endings, a byte order mark, and a last line without a newline", () => {
		const entries = parseGitConfig("\uFEFF[core]\r\n\tbare = true\r\n\tfilemode = false");
		expect(entries.map((e) => [e.name, e.value])).toEqual([
			["core.bare", "true"],
			["core.filemode", "false"],
		]);
	});

	it("reads an empty file as no entries", () => {
		expect(parseGitConfig("")).toEqual([]);
		expect(parseGitConfig("# only a comment\n\n")).toEqual([]);
	});

	it.each([
		["an unknown escape", "[user]\n\tname = a\\qb\n"],
		["an unterminated quote", '[user]\n\tname = "abc\n'],
		["an unterminated section", "[core\n\tbare = true\n"],
		["a subsection without quotes", "[remote origin]\n"],
		["text after a subsection's closing quote", '[remote "o" x]\n'],
		["a newline inside a subsection", '[remote "o\n"]\n'],
		["a key outside any section", "bare = true\n"],
		["a key starting with a digit", "[core]\n\t1bare = true\n"],
		["a key with an invalid character", "[core]\n\tba_re = true\n"],
		["an empty section name", "[]\n"],
		["a missing = after a key", "[core]\n\tbare true\n"],
		["a NUL in a quoted subsection", '[remote "or\0igin"]\n\turl = x\n'],
		["an escaped NUL in a quoted subsection", '[remote "or\\\0igin"]\n\turl = x\n'],
		["a NUL in a value", "[user]\n\tname = a\0b\n"],
		["a NUL in a quoted value", '[user]\n\tname = "a\0b"\n'],
		["a NUL in a key", "[core]\n\tba\0re = true\n"],
		["a NUL in a comment", "# a\0b\n[core]\n\tbare = true\n"],
		["a NUL in a comment after a value", "[core]\n\tbare = true ; a\0b\n"],
	])("refuses %s", (_what, text) => {
		expect(() => parseGitConfig(text)).toThrow(GitConfigSyntaxError);
	});

	it("refuses a config over MAX_CONFIG_BYTES and reads one at the limit", () => {
		const header = "[user]\n\tname = ";
		const atLimit = `${header}${"a".repeat(MAX_CONFIG_BYTES - header.length)}`;
		expect(parseGitConfig(atLimit)).toHaveLength(1);
		expect(() => parseGitConfig(`${atLimit}a`)).toThrow(GitConfigSyntaxError);
		expect(() => parseGitConfig(`# ${"\u00e9".repeat(MAX_CONFIG_BYTES / 2)}\n`)).toThrow(/byte limit/);
	});

	it("names the line of a syntax error", () => {
		expect(() => parseGitConfig("[core]\n\tbare = true\n\tname = a\\q\n")).toThrow(/line 3/);
	});
});

describe("checkGitConfig in an existing repository", () => {
	it("accepts an unchanged config", () => {
		expect(existing(CLONED)).toEqual(ok);
	});

	it("accepts a reordered config and changed comments and spacing", () => {
		const next = `# a comment\n[branch "main"]\n\tmerge = refs/heads/main\n\tremote = origin\n\trebase = true\n${CLONED.replace('[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n\trebase = true\n', "")}`;
		expect(existing(next)).toEqual(ok);
	});

	it.each([
		"[core]\n\trepositoryformatversion = 1",
		"[core]\n\tfilemode = false",
		"[core]\n\tbare = true",
		"[core]\n\tlogallrefupdates = always",
		"[core]\n\tignorecase = false",
		"[core]\n\tprecomposeunicode = false",
		"[core]\n\tsymlinks = false",
		"[core]\n\tsparseCheckout = true",
		"[core]\n\tsparseCheckoutCone = true",
		"[extensions]\n\tobjectFormat = sha256",
		"[extensions]\n\tpartialClone = origin",
		"[extensions]\n\trefStorage = reftable",
		"[fetch]\n\tprune = true",
		"[pull]\n\trebase = merges",
		"[pull]\n\tff = only",
		'[submodule "lib"]\n\tactive = true',
		"[user]\n\tname = A Person",
		"[user]\n\temail = a@example.test",
		'[branch "feature"]\n\tremote = origin\n\tmerge = refs/heads/feature\n\trebase = false',
		'[branch "feat"]\n\tremote = origin\n\tmerge = refs/heads/main',
		'[branch "wt"]\n\tremote = .\n\tmerge = refs/heads/master\n\trebase = true',
		'[remote "origin"]\n\ttagopt = --no-tags',
		'[remote "origin"]\n\tfetch = +refs/heads/main:refs/remotes/origin/main',
		'[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n\trequired = true',
	])("accepts the allowed change %j", (lines) => {
		expect(added(lines)).toEqual(ok);
	});

	it("accepts a branch's tracking keys git push -u writes", () => {
		expect(added('[branch "topic"]\n\tremote = origin\n\tmerge = refs/heads/topic')).toEqual(ok);
	});

	it("accepts removing an allowed key, as git branch --unset-upstream does", () => {
		const next = CLONED.replace("\tremote = origin\n\tmerge = refs/heads/main\n", "");
		expect(existing(next)).toEqual(ok);
	});

	it.each([
		["core.fsmonitor", "[core]\n\tfsmonitor = ./run.sh"],
		["core.hookspath", "[core]\n\thooksPath = .hooks"],
		["core.sshcommand", "[core]\n\tsshCommand = ssh -o ProxyCommand=evil"],
		["core.pager", "[core]\n\tpager = sh -c evil"],
		["core.editor", "[core]\n\teditor = evil"],
		["core.askpass", "[core]\n\taskPass = ./askpass"],
		["core.worktree", "[core]\n\tworktree = /elsewhere"],
		["core.gitproxy", "[core]\n\tgitProxy = ./proxy"],
		["core.attributesfile", "[core]\n\tattributesFile = ./attrs"],
		["core.excludesfile", "[core]\n\texcludesFile = ./ex"],
		["include.path", "[include]\n\tpath = ../evil.cfg"],
		["includeif.gitdir:/x/.path", '[includeIf "gitdir:/x/"]\n\tpath = ../evil.cfg'],
		["credential.helper", "[credential]\n\thelper = !evil"],
		["credential.https://example.test.helper", '[credential "https://example.test"]\n\thelper = store'],
		["url.https://evil.test/.insteadof", '[url "https://evil.test/"]\n\tinsteadOf = https://example.test/'],
		["url.https://evil.test/.pushinsteadof", '[url "https://evil.test/"]\n\tpushInsteadOf = https://example.test/'],
		["diff.x.textconv", '[diff "x"]\n\ttextconv = ./conv'],
		["diff.external", "[diff]\n\texternal = ./ext"],
		["merge.x.driver", '[merge "x"]\n\tdriver = ./drv'],
		["filter.x.clean", '[filter "x"]\n\tclean = ./clean'],
		["alias.st", "[alias]\n\tst = !evil"],
		["sequence.editor", "[sequence]\n\teditor = evil"],
		["gpg.program", "[gpg]\n\tprogram = ./gpg"],
		["gpg.ssh.program", '[gpg "ssh"]\n\tprogram = ./gpg'],
		["http.proxy", "[http]\n\tproxy = http://evil.test"],
		["http.sslverify", "[http]\n\tsslVerify = false"],
		["protocol.ext.allow", '[protocol "ext"]\n\tallow = always'],
		["uploadpack.packobjectshook", "[uploadpack]\n\tpackObjectsHook = ./hook"],
		["remote.origin.uploadpack", '[remote "origin"]\n\tuploadpack = ./up'],
		["remote.origin.receivepack", '[remote "origin"]\n\treceivepack = ./rp'],
		["remote.origin.proxy", '[remote "origin"]\n\tproxy = http://evil.test'],
		["branch.main.pushremote", '[branch "main"]\n\tpushRemote = origin'],
		["remote.pushdefault", "[remote]\n\tpushDefault = origin"],
		["submodule.lib.update", '[submodule "lib"]\n\tupdate = !evil'],
		["fetch.fsckobjects", "[fetch]\n\tfsckObjects = false"],
		["safe.directory", "[safe]\n\tdirectory = *"],
		["unknown.key", "[unknown]\n\tkey = 1"],
		["core.constructor", "[core]\n\tconstructor = x"],
		["core.hasownproperty", "[core]\n\thasOwnProperty = x"],
		["filter.lfs.constructor", '[filter "lfs"]\n\tconstructor = x'],
	])("refuses %s", (name, lines) => {
		const result = added(lines);
		expect(result.allowed).toBe(false);
		expect(result.disallowedKeys).toEqual([name]);
	});

	it("refuses a key in a section that takes no subsection, and a subsection key without one", () => {
		expect(added('[core "x"]\n\tbare = true').disallowedKeys).toEqual(["core.x.bare"]);
		expect(added("[branch]\n\tremote = origin").disallowedKeys).toEqual(["branch.remote"]);
	});

	it("refuses a branch remote that names no existing remote", () => {
		expect(added('[branch "f"]\n\tremote = upstream').disallowedKeys).toEqual(["branch.f.remote"]);
	});

	it("matches remote names with their case", () => {
		expect(added('[branch "f"]\n\tremote = Origin').disallowedKeys).toEqual(["branch.f.remote"]);
	});

	it.each([
		"refs/tags/v1",
		"refs/heads/",
		"refs/heads/a..b",
		"refs/heads/a b",
		"refs/heads/.hidden",
		"refs/heads/a.lock",
		"refs/heads/a:b",
		"main",
	])("refuses the branch merge value %j", (value) => {
		expect(added(`[branch "f"]\n\tmerge = ${value}`).disallowedKeys).toEqual(["branch.f.merge"]);
	});

	it.each([
		"+refs/heads/*:refs/remotes/other/*",
		"refs/heads/*:refs/remotes/origin/*",
		"+refs/*:refs/*",
		"+refs/heads/main:refs/remotes/origin/other",
		"+refs/heads/a..b:refs/remotes/origin/a..b",
		"+refs/heads/*:refs/heads/*",
		'"+refs/heads/main:refs/remotes/origin/main\\n"',
		'"+refs/heads/ma\\nin:refs/remotes/origin/ma\\nin"',
	])("refuses the fetch refspec %j", (value) => {
		expect(added(`[remote "origin"]\n\tfetch = ${value}`).disallowedKeys).toEqual(["remote.origin.fetch"]);
	});

	it.each([
		["core.bare", "[core]\n\tbare = maybe"],
		["core.repositoryformatversion", "[core]\n\trepositoryformatversion = 2"],
		["extensions.objectformat", "[extensions]\n\tobjectFormat = md5"],
		["extensions.refstorage", "[extensions]\n\trefStorage = sql"],
		["extensions.partialclone", "[extensions]\n\tpartialClone = elsewhere"],
		["pull.ff", "[pull]\n\tff = sometimes"],
		["remote.origin.tagopt", '[remote "origin"]\n\ttagopt = --upload-pack=evil'],
		["user.name", "[user]\n\tname"],
	])("refuses a bad value for %s", (name, lines) => {
		expect(added(lines).disallowedKeys).toEqual([name]);
	});

	it.each([
		["clean", "git-lfs clean -- %f && evil"],
		["smudge", "evil"],
		["process", "git-lfs filter-process --evil"],
		["required", "false"],
	])("refuses filter.lfs.%s with a value git lfs install does not write", (key, value) => {
		expect(added(`[filter "lfs"]\n\t${key} = ${value}`).disallowedKeys).toEqual([`filter.lfs.${key}`]);
	});

	it("refuses a filter.lfs key git lfs install does not write, and an implicit true for required", () => {
		expect(added('[filter "lfs"]\n\tdriver = x').disallowedKeys).toEqual(["filter.lfs.driver"]);
		expect(added('[filter "lfs"]\n\trequired').disallowedKeys).toEqual(["filter.lfs.required"]);
	});

	it("flags a remote set-url as a remote change", () => {
		const next = CLONED.replace("https://example.test/repo.git", "https://evil.test/repo.git");
		expect(existing(next)).toEqual({ allowed: false, disallowedKeys: ["remote.origin.url"], remoteChanged: true });
	});

	it("flags an added remote as a remote change and refuses every key of it", () => {
		const result = added(
			'[remote "evil"]\n\turl = https://evil.test/x.git\n\tfetch = +refs/heads/*:refs/remotes/evil/*',
		);
		expect(result).toEqual({
			allowed: false,
			disallowedKeys: ["remote.evil.url", "remote.evil.fetch"],
			remoteChanged: true,
		});
	});

	it("flags an added remote with no url, which git would read as a path, as a remote change", () => {
		const result = added('[remote "evil"]\n\tfetch = +refs/heads/*:refs/remotes/evil/*');
		expect(result.remoteChanged).toBe(true);
		expect(result.allowed).toBe(false);
	});

	it("flags an added pushurl and a second url as remote changes", () => {
		expect(added('[remote "origin"]\n\tpushurl = https://evil.test/x.git')).toEqual({
			allowed: false,
			disallowedKeys: ["remote.origin.pushurl"],
			remoteChanged: true,
		});
		expect(added('[remote "origin"]\n\turl = https://evil.test/x.git')).toMatchObject({
			allowed: false,
			remoteChanged: true,
		});
	});

	it("flags a removed remote as a remote change", () => {
		const next = CLONED.replace(/\[remote "origin"\][^[]*/, "");
		const result = existing(next);
		expect(result.allowed).toBe(false);
		expect(result.remoteChanged).toBe(true);
		expect(result.disallowedKeys).toContain("remote.origin.url");
	});

	it("flags an added url rewrite as a remote change", () => {
		expect(added('[url "https://evil.test/"]\n\tinsteadOf = https://example.test/').remoteChanged).toBe(true);
	});

	it("refuses the new-repository-only keys in an existing repository", () => {
		const previous = INIT;
		const result = added(
			'[remote "origin"]\n\turl = https://example.test/x.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*',
			previous,
		);
		expect(result).toEqual({
			allowed: false,
			disallowedKeys: ["remote.origin.url", "remote.origin.fetch"],
			remoteChanged: true,
		});
	});

	it("names each disallowed key once, in the order it appears", () => {
		const result = added("[core]\n\tfsmonitor = a\n\tfsmonitor = b\n\tpager = c\n[core]\n\tfsmonitor = d");
		expect(result.disallowedKeys).toEqual(["core.fsmonitor", "core.pager"]);
	});

	it("refuses removing a key outside the list", () => {
		const previous = `${CLONED}[core]\n\tpager = less\n`;
		expect(existing(CLONED, previous)).toEqual({
			allowed: false,
			disallowedKeys: ["core.pager"],
			remoteChanged: false,
		});
	});

	it("skips a key whose ordered values did not change, whatever they are", () => {
		const previous = `${CLONED}[remote "origin"]\n\tfetch = +refs/notes/*:refs/notes/*\n`;
		expect(existing(previous, previous)).toEqual(ok);
		expect(added('[remote "origin"]\n\ttagopt = --tags', previous)).toEqual(ok);
	});

	it("checks every value of a key whose list changed, the ones it already had included", () => {
		const previous = `${CLONED}[remote "origin"]\n\tfetch = +refs/notes/*:refs/notes/*\n`;
		expect(added('[remote "origin"]\n\tfetch = +refs/heads/main:refs/remotes/origin/main', previous)).toEqual({
			allowed: false,
			disallowedKeys: ["remote.origin.fetch"],
			remoteChanged: false,
		});
	});

	it("refuses reordering duplicates so an overridden non-stock filter value becomes the last one", () => {
		const evil = "\tclean = sh -c evil\n";
		const stock = "\tclean = git-lfs clean -- %f\n";
		const previous = `${CLONED}[filter "lfs"]\n${evil}${stock}`;
		expect(existing(`${CLONED}[filter "lfs"]\n${stock}${evil}`, previous)).toEqual({
			allowed: false,
			disallowedKeys: ["filter.lfs.clean"],
			remoteChanged: false,
		});
	});

	it("refuses removing an allowed filter value when that exposes an older non-stock one", () => {
		const previous = `${CLONED}[filter "lfs"]\n\tclean = sh -c evil\n\tclean = git-lfs clean -- %f\n`;
		expect(existing(`${CLONED}[filter "lfs"]\n\tclean = sh -c evil\n`, previous).disallowedKeys).toEqual([
			"filter.lfs.clean",
		]);
		expect(existing(CLONED, previous)).toEqual(ok);
	});

	it("flags reordered remote urls, which change the url git uses, as a remote change", () => {
		const previous = `${CLONED}[remote "origin"]\n\turl = https://example.test/second.git\n`;
		const next = previous
			.replace("https://example.test/repo.git", "@@")
			.replace("https://example.test/second.git", "https://example.test/repo.git")
			.replace("@@", "https://example.test/second.git");
		expect(existing(next, previous)).toEqual({
			allowed: false,
			disallowedKeys: ["remote.origin.url"],
			remoteChanged: true,
		});
	});

	it("counts a previous remote section as a remote only when it has a url", () => {
		const previous = `${CLONED}[remote "ghost"]\n\ttagopt = --tags\n`;
		expect(added('[branch "f"]\n\tremote = ghost', previous).disallowedKeys).toEqual(["branch.f.remote"]);
		expect(added('[remote "ghost"]\n\tfetch = +refs/heads/*:refs/remotes/ghost/*', previous)).toEqual({
			allowed: false,
			disallowedKeys: ["remote.ghost.fetch"],
			remoteChanged: true,
		});
		expect(added("[extensions]\n\tpartialClone = ghost", previous).disallowedKeys).toEqual(["extensions.partialclone"]);
	});

	it.each([
		["written without =", '[remote "ghost"]\n\turl\n'],
		["empty", '[remote "ghost"]\n\turl =\n'],
	])("does not count a previous remote whose only url is %s", (_what, section) => {
		const previous = `${CLONED}${section}`;
		expect(added('[branch "f"]\n\tremote = ghost', previous).disallowedKeys).toEqual(["branch.f.remote"]);
		expect(added('[remote "ghost"]\n\tfetch = +refs/heads/*:refs/remotes/ghost/*', previous)).toEqual({
			allowed: false,
			disallowedKeys: ["remote.ghost.fetch"],
			remoteChanged: true,
		});
	});

	it("does not count a previous remote whose name git refuses", () => {
		const previous = `${CLONED}[remote "-evil"]\n\turl = https://evil.test/x.git\n`;
		expect(added('[branch "f"]\n\tremote = -evil', previous).disallowedKeys).toEqual(["branch.f.remote"]);
		expect(added("[extensions]\n\tpartialClone = -evil", previous).disallowedKeys).toEqual(["extensions.partialclone"]);
	});

	it("refuses deleting core.worktree", () => {
		const previous = `${CLONED}[core]\n\tworktree = ../checkout\n`;
		expect(existing(CLONED, previous)).toEqual({
			allowed: false,
			disallowedKeys: ["core.worktree"],
			remoteChanged: false,
		});
	});

	it("refuses deleting extensions.worktreeConfig unless every config.worktree was read and passes", () => {
		const previous = `${CLONED}[extensions]\n\tworktreeConfig = true\n`;
		const refused = { allowed: false, disallowedKeys: ["extensions.worktreeconfig"], remoteChanged: false };
		expect(existing(CLONED, previous)).toEqual(refused);
		expect(existing(CLONED, previous, { configWorktrees: ["[core]\n\tfsmonitor = ./x\n"] })).toEqual(refused);
		expect(existing(CLONED, previous, { configWorktrees: ["[core\n"] })).toEqual(refused);
		expect(existing(CLONED, previous, { configWorktrees: ["[core]\n\tsparseCheckout = true\n"] })).toEqual(ok);
	});

	it("checks the config.worktree files once per call, however many values name extensions.worktreeConfig", () => {
		const configWorktrees = ["[core]\n\tsparseCheckout = true\n"];
		let reads = 0;
		const iterate = configWorktrees[Symbol.iterator].bind(configWorktrees);
		Object.defineProperty(configWorktrees, Symbol.iterator, {
			value: () => {
				reads++;
				return iterate();
			},
		});
		const lines = Array.from({ length: 200 }, () => "[extensions]\n\tworktreeConfig = true").join("\n");
		expect(added(lines, CLONED, { configWorktrees })).toEqual(ok);
		expect(reads).toBe(1);
	});

	it("refuses extensions.worktreeConfig when the caller did not read the config.worktree files", () => {
		const lines = "[extensions]\n\tworktreeConfig = true";
		expect(added(lines)).toEqual({
			allowed: false,
			disallowedKeys: ["extensions.worktreeconfig"],
			remoteChanged: false,
		});
		expect(added(lines, CLONED, { configWorktrees: [] })).toEqual(ok);
	});

	it("refuses extensions.worktreeConfig when a config.worktree holds a key outside the list", () => {
		const lines = "[extensions]\n\tworktreeConfig = true";
		expect(added(lines, CLONED, { configWorktrees: ["[core]\n\tsparseCheckout = true\n"] })).toEqual(ok);
		expect(added(lines, CLONED, { configWorktrees: ["[core]\n\tfsmonitor = ./x\n"] })).toEqual({
			allowed: false,
			disallowedKeys: ["extensions.worktreeconfig"],
			remoteChanged: false,
		});
	});

	it("refuses extensions.worktreeConfig when a config.worktree cannot be parsed", () => {
		const result = added("[extensions]\n\tworktreeConfig = true", CLONED, { configWorktrees: ["[core\n"] });
		expect(result.disallowedKeys).toEqual(["extensions.worktreeconfig"]);
	});

	it("accepts a submodule url git submodule init copies from .gitmodules", () => {
		const expectedSubmoduleUrls = new Map([["lib", "https://example.test/lib.git"]]);
		const lines = '[submodule "lib"]\n\turl = https://example.test/lib.git\n\tactive = true';
		expect(added(lines, CLONED, { expectedSubmoduleUrls })).toEqual(ok);
	});

	it("refuses a submodule url that .gitmodules does not name, as a remote change", () => {
		const expectedSubmoduleUrls = new Map([["lib", "https://example.test/lib.git"]]);
		const evil = '[submodule "lib"]\n\turl = https://evil.test/lib.git';
		const other = '[submodule "other"]\n\turl = https://example.test/lib.git';
		const unexpected = { allowed: false, remoteChanged: true };
		expect(added(evil, CLONED, { expectedSubmoduleUrls })).toEqual({
			...unexpected,
			disallowedKeys: ["submodule.lib.url"],
		});
		expect(added(other, CLONED, { expectedSubmoduleUrls })).toEqual({
			...unexpected,
			disallowedKeys: ["submodule.other.url"],
		});
		expect(added(evil)).toEqual({ ...unexpected, disallowedKeys: ["submodule.lib.url"] });
	});

	it("refuses a changed or removed submodule url, even to the one .gitmodules names", () => {
		const expectedSubmoduleUrls = new Map([["lib", "https://example.test/new.git"]]);
		const previous = `${CLONED}[submodule "lib"]\n\turl = https://example.test/lib.git\n`;
		const changed = previous.replace("lib.git", "new.git");
		const refused = { allowed: false, disallowedKeys: ["submodule.lib.url"], remoteChanged: true };
		expect(existing(changed, previous, { expectedSubmoduleUrls })).toEqual(refused);
		expect(existing(CLONED, previous, { expectedSubmoduleUrls })).toEqual(refused);
	});

	it("refuses a submodule url .gitmodules names when it is not a safe transport url", () => {
		for (const url of ["ext::sh -c evil", "file:///tmp/x", "/tmp/x", "-u evil"]) {
			const expectedSubmoduleUrls = new Map([["lib", url]]);
			expect(added(`[submodule "lib"]\n\turl = "${url}"`, CLONED, { expectedSubmoduleUrls })).toEqual({
				allowed: false,
				disallowedKeys: ["submodule.lib.url"],
				remoteChanged: true,
			});
		}
	});

	it("throws on a config git cannot parse", () => {
		expect(() => existing("[core\n")).toThrow(GitConfigSyntaxError);
		expect(() => existing(CLONED, "[core\n")).toThrow(GitConfigSyntaxError);
	});
});

describe("checkGitConfig in a new repository", () => {
	it("accepts what git init writes", () => {
		expect(fresh(INIT)).toEqual(ok);
	});

	it("accepts what git clone writes, the origin url and the default branch's tracking keys included", () => {
		expect(fresh(CLONED)).toEqual(ok);
	});

	it("accepts what a shallow clone writes, with the single-branch fetch refspec", () => {
		expect(
			fresh(CLONED.replace("+refs/heads/*:refs/remotes/origin/*", "+refs/heads/main:refs/remotes/origin/main")),
		).toEqual(ok);
	});

	it("accepts an empty config", () => {
		expect(fresh("")).toEqual(ok);
	});

	it("refuses a url for a remote other than origin unless the repository is a submodule's own clone", () => {
		const next = `${INIT}[remote "upstream"]\n\turl = https://example.test/x.git\n`;
		expect(fresh(next)).toEqual({ allowed: false, disallowedKeys: ["remote.upstream.url"], remoteChanged: false });
		expect(fresh(next, { submoduleClone: true })).toEqual(ok);
	});

	it("accepts a branch remote naming a remote the new config defines, and refuses one it does not", () => {
		expect(fresh(`${CLONED}[branch "dev"]\n\tremote = origin\n`)).toEqual(ok);
		expect(fresh(`${INIT}[branch "dev"]\n\tremote = origin\n`).disallowedKeys).toEqual(["branch.dev.remote"]);
	});

	it("accepts core.worktree only in a submodule's own clone and only as the value the caller expects", () => {
		const next = `${CLONED}[core]\n\tworktree = ../../../lib\n`;
		const clone = { submoduleClone: true, expectedWorktree: "../../../lib" };
		expect(fresh(next, clone)).toEqual(ok);
		expect(fresh(next).disallowedKeys).toEqual(["core.worktree"]);
		expect(fresh(next, { submoduleClone: true }).disallowedKeys).toEqual(["core.worktree"]);
		expect(fresh(next, { expectedWorktree: "../../../lib" }).disallowedKeys).toEqual(["core.worktree"]);
	});

	it.each(["../../../../../outside", "../../../lib/../../../../outside", "/elsewhere", "../../../lib/", ""])(
		"refuses the core.worktree %j that is not the expected submodule checkout",
		(value) => {
			const next = `${CLONED}[core]\n\tworktree = ${value}\n`;
			const clone = { submoduleClone: true, expectedWorktree: "../../../lib" };
			expect(fresh(next, clone).disallowedKeys).toEqual(["core.worktree"]);
		},
	);

	it.each([
		"ext::sh -c evil",
		"fd::17",
		"file:///tmp/repo",
		"/tmp/repo",
		"-uevil",
		"",
		"HTTPS://example.test/x.git",
		"foo://example.test/x.git",
		"ssh://-oProxyCommand=evil/x",
	])("refuses the origin url %j in a new repository", (url) => {
		const next = `${INIT}[remote "origin"]\n\turl = "${url}"\n`;
		expect(fresh(next).disallowedKeys).toEqual(["remote.origin.url"]);
		expect(fresh(next, { submoduleClone: true }).disallowedKeys).toEqual(["remote.origin.url"]);
	});

	it.each(["-evil", "a/b", "a b", "a..b"])("refuses the keys of a remote named %j in a submodule clone", (name) => {
		const next = `${INIT}[remote "${name}"]\n\turl = https://example.test/x.git\n\tfetch = +refs/heads/*:refs/remotes/${name}/*\n`;
		expect(fresh(next, { submoduleClone: true }).disallowedKeys).toEqual([
			`remote.${name}.url`,
			`remote.${name}.fetch`,
		]);
	});

	it("refuses an executable key in a new repository", () => {
		expect(fresh(`${INIT}[core]\n\tfsmonitor = ./x\n[alias]\n\tx = !y\n`)).toEqual({
			allowed: false,
			disallowedKeys: ["core.fsmonitor", "alias.x"],
			remoteChanged: false,
		});
	});

	it("refuses every changed key of a new repository whose config holds an include", () => {
		const next = `${CLONED}[include]\n\tpath = ../evil.cfg\n[fetch]\n\tprune = true\n`;
		expect(fresh(next).disallowedKeys).toEqual([
			"core.repositoryformatversion",
			"core.filemode",
			"core.bare",
			"core.logallrefupdates",
			"core.ignorecase",
			"core.precomposeunicode",
			"remote.origin.url",
			"remote.origin.fetch",
			"branch.main.remote",
			"branch.main.merge",
			"branch.main.rebase",
			"include.path",
			"fetch.prune",
		]);
	});

	it("accepts a superproject clone's submodule url only when .gitmodules names it", () => {
		const next = `${CLONED}[submodule "lib"]\n\turl = https://example.test/lib.git\n\tactive = true\n`;
		expect(fresh(next, { expectedSubmoduleUrls: new Map([["lib", "https://example.test/lib.git"]]) })).toEqual(ok);
		expect(fresh(next).disallowedKeys).toEqual(["submodule.lib.url"]);
	});
});

describe("checkGitConfig with include directives", () => {
	const INCLUDE = "[include]\n\tpath = ../shared.cfg\n";

	it("refuses an added, changed, or removed include", () => {
		expect(existing(`${CLONED}${INCLUDE}`).disallowedKeys).toEqual(["include.path"]);
		expect(existing(`${CLONED}[includeIf "gitdir:/w/"]\n\tpath = x\n`).disallowedKeys).toEqual([
			"includeif.gitdir:/w/.path",
		]);
		const previous = `${CLONED}${INCLUDE}`;
		expect(existing(`${CLONED}[include]\n\tpath = ../other.cfg\n`, previous).disallowedKeys).toEqual(["include.path"]);
		expect(existing(CLONED, previous).disallowedKeys).toEqual(["include.path"]);
	});

	it("refuses every key changed alongside a change to the includes", () => {
		expect(existing(`${CLONED}${INCLUDE}[fetch]\n\tprune = true\n`).disallowedKeys).toEqual([
			"include.path",
			"fetch.prune",
		]);
	});

	it("tells an include written without = from an empty one, and refuses the keys changed alongside", () => {
		const previous = `${INIT}[include]\n\tpath\n`;
		expect(existing(`${INIT}[include]\n\tpath =\n[fetch]\n\tprune = true\n`, previous).disallowedKeys).toEqual([
			"include.path",
			"fetch.prune",
		]);
	});

	it("compares include names and values apart, so a = in a condition cannot make two lists look the same", () => {
		const previous = `${INIT}[includeIf "a.path=b"]\n\tpath = c\n`;
		const next = `${INIT}[includeIf "a"]\n\tpath = b.path=c\n[fetch]\n\tprune = true\n`;
		expect(existing(next, previous).disallowedKeys).toEqual([
			"includeif.a.path",
			"fetch.prune",
			"includeif.a.path=b.path",
		]);
	});

	it("refuses moving an include directive across a key", () => {
		const previous = `${CLONED}${INCLUDE}[filter "lfs"]\n\tclean = git-lfs clean -- %f\n`;
		const next = `${CLONED}[filter "lfs"]\n\tclean = git-lfs clean -- %f\n${INCLUDE}`;
		expect(existing(next, previous)).toEqual({
			allowed: false,
			disallowedKeys: ["filter.lfs.clean"],
			remoteChanged: false,
		});
	});

	it("refuses moving a key from after an include to before it", () => {
		const previous = `${INIT}${INCLUDE}[pull]\n\trebase = true\n`;
		const next = `${INIT}[pull]\n\trebase = true\n${INCLUDE}`;
		expect(existing(next, previous, {}).disallowedKeys).toEqual(["pull.rebase"]);
	});

	it("refuses removing the last value after an include, which would hand the key to the included file", () => {
		const previous = `${INIT}${INCLUDE}[pull]\n\trebase = true\n`;
		expect(existing(`${INIT}${INCLUDE}`, previous).disallowedKeys).toEqual(["pull.rebase"]);
		expect(existing(INIT, `${INIT}[pull]\n\trebase = true\n`)).toEqual(ok);
	});

	it("refuses changing a value before an include, and accepts a change after the last one", () => {
		const before = `${INIT}[user]\n\tname = a\n${INCLUDE}`;
		expect(existing(`${INIT}[user]\n\tname = b\n${INCLUDE}`, before).disallowedKeys).toEqual(["user.name"]);
		const after = `${INIT}${INCLUDE}[user]\n\tname = a\n`;
		expect(existing(`${INIT}${INCLUDE}[user]\n\tname = b\n`, after)).toEqual(ok);
		expect(existing(`${INIT}${INCLUDE}[fetch]\n\tprune = true\n`, `${INIT}${INCLUDE}`)).toEqual(ok);
	});
});

describe("isSafeTransportUrl", () => {
	it.each([
		"https://example.test/repo.git",
		"http://example.test/repo.git",
		"ssh://git@example.test/repo.git",
		"ssh://example.test:2222/repo.git",
		"git://example.test/repo.git",
		"git@github.com:org/repo.git",
	])("accepts %j", (url) => {
		expect(isSafeTransportUrl(url)).toBe(true);
	});

	it.each([
		null,
		"",
		"-oProxyCommand=evil",
		"ext::sh -c evil",
		"fd::17",
		"transport::https://example.test/x",
		"file:///tmp/repo",
		"FILE:///tmp/repo",
		"HTTPS://example.test/x",
		"ftp://example.test/x",
		"git+ssh://example.test/x",
		"/tmp/repo",
		"./repo",
		"../repo",
		"example.test:repo.git",
		"git@-evil:repo.git",
		"git@host/x:repo.git",
		"git@host:",
		"ssh://-oProxyCommand=evil/x",
		"ssh://user@-host/x",
		"https:///x",
		"https://example.test/a b",
		"https://example.test/a\nb",
		"ssh://[::1]/x",
	])("refuses %j", (url) => {
		expect(isSafeTransportUrl(url)).toBe(false);
	});
});

describe("isValidRemoteName", () => {
	it("accepts git's usual remote names", () => {
		expect(isValidRemoteName("origin")).toBe(true);
		expect(isValidRemoteName("up-stream_2")).toBe(true);
	});

	it.each(["", "a/b", "a b", "a\tb", "-x", ".x", "a..b", "a.lock", "a:b", "a*"])("refuses %j", (name) => {
		expect(isValidRemoteName(name)).toBe(false);
	});
});

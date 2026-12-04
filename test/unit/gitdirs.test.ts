import { describe, expect, it } from "vitest";
import {
	checkRedirectLexical,
	effectiveHooksPaths,
	findGitDirs,
	type GitDirFs,
	GitRedirectError,
	gitDirKind,
	type HooksPathFs,
	hooksPathOf,
	isProtectedGitPath,
	isProtectedWorkingTreeName,
	isProtectedWritePath,
	MAX_INCLUDE_DEPTH,
	redirectTarget,
	trustedHooksPathValues,
	verifyGitRedirect,
} from "../../src/paths/gitdirs.ts";
import type { EntryType } from "../../src/paths/index.ts";

/**
 * A tree in memory: a path ending in `/` is a directory, `@` marks a symlink, anything else a file. `failing` maps a
 * path to the error code its readdir and lstat throw, and `links` a symlink's path to its target.
 */
function memoryFs(
	paths: readonly string[],
	failing: ReadonlyMap<string, string> = new Map(),
	links: ReadonlyMap<string, string> = new Map(),
): GitDirFs & HooksPathFs & { listed: string[] } {
	const entries = new Map<string, Map<string, EntryType>>();
	const add = (dir: string, name: string, type: EntryType) => {
		const known = entries.get(dir) ?? new Map<string, EntryType>();
		if (!known.has(name) || type === "dir") known.set(name, type);
		entries.set(dir, known);
	};
	for (const raw of [...paths, ...[...links.keys()].map((link) => `${link}@`)]) {
		const isDir = raw.endsWith("/");
		const isLink = raw.endsWith("@");
		const path = raw.replace(/[/@]$/, "");
		const parts = path.split("/").filter(Boolean);
		for (let i = 0; i < parts.length; i++) {
			const dir = `/${parts.slice(0, i).join("/")}`;
			const last = i === parts.length - 1;
			add(dir, parts[i] as string, last ? (isDir ? "dir" : isLink ? "symlink" : "file") : "dir");
			if (last && isDir && !entries.has(path)) entries.set(path, new Map());
		}
	}
	const listed: string[] = [];
	return {
		listed,
		readdir(path) {
			const code = failing.get(path);
			if (code) throw Object.assign(new Error(`${code} ${path}`), { code });
			const known = entries.get(path);
			if (!known) throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" });
			listed.push(path);
			return [...known].map(([name, type]) => ({ name, type }));
		},
		lstatType(path) {
			const code = failing.get(path);
			if (code) throw Object.assign(new Error(`${code} ${path}`), { code });
			if (path === "/") return "dir";
			const at = path.lastIndexOf("/");
			const type = entries.get(path.slice(0, at) || "/")?.get(path.slice(at + 1));
			if (!type) throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" });
			return type;
		},
		readlink(path) {
			const target = links.get(path);
			if (target === undefined) throw Object.assign(new Error(`EINVAL ${path}`), { code: "EINVAL" });
			return target;
		},
	};
}

/** A tree with nothing in it, so every hooks path resolves to itself. */
const noLinks = memoryFs([]);

const repo = (dir: string): string[] => [`${dir}/HEAD`, `${dir}/objects/`, `${dir}/refs/`, `${dir}/config`];

describe("gitDirKind", () => {
	it("recognizes a repository by HEAD, objects, and refs", () => {
		expect(gitDirKind(["HEAD", "objects", "refs", "config"], false)).toBe("repository");
	});

	it("recognizes a linked worktree's git directory by HEAD and commondir", () => {
		expect(gitDirKind(["HEAD", "commondir", "gitdir", "index", "refs"], false)).toBe("worktree");
	});

	it("does not recognize a directory missing a marker", () => {
		expect(gitDirKind(["HEAD", "objects"], false)).toBeUndefined();
		expect(gitDirKind(["objects", "refs", "commondir"], false)).toBeUndefined();
		expect(gitDirKind([], false)).toBeUndefined();
	});

	it("matches markers in any case only when the volume is case-insensitive", () => {
		expect(gitDirKind(["head", "OBJECTS", "Refs"], false)).toBeUndefined();
		expect(gitDirKind(["head", "OBJECTS", "Refs"], true)).toBe("repository");
		expect(gitDirKind(["Head", "CommonDir"], true)).toBe("worktree");
	});
});

describe("findGitDirs", () => {
	const options = { caseInsensitive: false };

	it("finds a working tree's .git, its submodule git directories, and its worktree git directories", () => {
		const fs = memoryFs([
			"/w/repo/src/a.ts",
			...repo("/w/repo/.git"),
			...repo("/w/repo/.git/modules/lib"),
			...repo("/w/repo/.git/modules/libs/nested"),
			...repo("/w/repo/.git/modules/lib/modules/inner"),
			"/w/repo/.git/worktrees/wt/HEAD",
			"/w/repo/.git/worktrees/wt/commondir",
			"/w/repo/.git/worktrees/wt/gitdir",
		]);
		expect(findGitDirs("/w", fs, options)).toEqual([
			"/w/repo/.git",
			"/w/repo/.git/modules/lib",
			"/w/repo/.git/modules/lib/modules/inner",
			"/w/repo/.git/modules/libs/nested",
			"/w/repo/.git/worktrees/wt",
		]);
	});

	it("finds a bare repository and a dotfiles git directory by structure, whatever their names", () => {
		const fs = memoryFs([...repo("/h/srv/project.git"), ...repo("/h/.dotfiles"), "/h/.dotfiles/info/sparse-checkout"]);
		expect(findGitDirs("/h", fs, options)).toEqual(["/h/.dotfiles", "/h/srv/project.git"]);
	});

	it("finds the root itself when it is a git directory", () => {
		expect(findGitDirs("/h/.dotfiles", memoryFs(repo("/h/.dotfiles")), options)).toEqual(["/h/.dotfiles"]);
	});

	it("does not follow a symlink, so a link to a git directory is not one", () => {
		const fs = memoryFs([...repo("/elsewhere/.git"), "/w/link@"]);
		expect(findGitDirs("/w", fs, options)).toEqual([]);
	});

	it("does not enter node_modules, a pruned directory, or a git directory's objects", () => {
		const fs = memoryFs([
			...repo("/w/node_modules/pkg/.git"),
			...repo("/w/cache/x/.git"),
			...repo("/w/.git"),
			...repo("/w/.git/objects/pack/fake"),
		]);
		expect(findGitDirs("/w", fs, { caseInsensitive: false, pruned: ["/w/cache"] })).toEqual(["/w/.git"]);
		expect(fs.listed).not.toContain("/w/.git/objects");
	});

	it("matches the markers in any case on a case-insensitive volume", () => {
		const fs = memoryFs(["/w/r/.GIT/head", "/w/r/.GIT/Objects/", "/w/r/.GIT/REFS/"]);
		expect(findGitDirs("/w", fs, { caseInsensitive: false })).toEqual([]);
		expect(findGitDirs("/w", fs, { caseInsensitive: true })).toEqual(["/w/r/.GIT"]);
	});

	it("returns nothing for a root that is missing", () => {
		expect(findGitDirs("/nowhere", memoryFs([]), options)).toEqual([]);
		expect(findGitDirs("/w/gone/deeper", memoryFs(["/w/x"]), options)).toEqual([]);
	});

	it("refuses a root with a symlink above its last component, without listing anything", () => {
		const fs = memoryFs([...repo("/elsewhere/r/.git"), "/w/link@"]);
		expect(() => findGitDirs("/w/link/r", fs, options)).toThrow(/\/w\/link is a symlink/);
		expect(() => findGitDirs("/w/link/r/.git", fs, options)).toThrow(/\/w\/link is a symlink/);
		expect(fs.listed).toEqual([]);
	});

	it("refuses a root below a file, and one that is relative or not canonical", () => {
		const fs = memoryFs(["/w/file", ...repo("/w/r/.git")]);
		expect(() => findGitDirs("/w/file/r", fs, options)).toThrow(/\/w\/file is not a directory/);
		expect(() => findGitDirs("w/r", fs, options)).toThrow(/absolute canonical/);
		expect(() => findGitDirs("/w/x/../r", fs, options)).toThrow(/absolute canonical/);
		expect(() => findGitDirs("/w/./r", fs, options)).toThrow(/absolute canonical/);
		expect(fs.listed).toEqual([]);
	});

	it("refuses a root that is a symlink or a file, without listing it", () => {
		const fs = memoryFs([...repo("/elsewhere/.git"), "/w/link@", "/w/file"]);
		expect(() => findGitDirs("/w/link", fs, options)).toThrow(/not a directory/);
		expect(() => findGitDirs("/w/file", fs, options)).toThrow(/not a directory/);
		expect(fs.listed).toEqual([]);
	});

	it("propagates an error other than ENOENT from a listing or an lstat", () => {
		const tree = [...repo("/w/a/.git"), "/w/b/x"];
		expect(() => findGitDirs("/w", memoryFs(tree, new Map([["/w/b", "EACCES"]])), options)).toThrow(/EACCES/);
		expect(() => findGitDirs("/w", memoryFs(tree, new Map([["/w", "EIO"]])), options)).toThrow(/EIO/);
	});

	it("skips a directory that vanished during the walk", () => {
		const tree = [...repo("/w/a/.git"), "/w/b/x"];
		expect(findGitDirs("/w", memoryFs(tree, new Map([["/w/b", "ENOENT"]])), options)).toEqual(["/w/a/.git"]);
	});
});

describe("isProtectedGitPath", () => {
	const gitDirs = [
		"/w/r/.git",
		"/w/r/.git/modules/lib",
		"/w/r/.git/modules/libs/nested",
		"/w/r/.git/worktrees/wt",
		"/h/.dotfiles",
	];
	const at = (path: string, caseInsensitive = false) => isProtectedGitPath(path, gitDirs, caseInsensitive);

	it.each([
		"/w/r/.git/hooks",
		"/w/r/.git/hooks/pre-commit",
		"/w/r/.git/config.worktree",
		"/w/r/.git/commondir",
		"/w/r/.git/worktrees/wt/config.worktree",
		"/w/r/.git/worktrees/wt/commondir",
		"/w/r/.git/worktrees/wt/gitdir",
		"/w/r/.git/worktrees/other/gitdir",
		"/w/r/.git/modules/lib/hooks/post-checkout",
		"/w/r/.git/modules/lib/config",
		"/w/r/.git/modules/libs/nested/config",
		"/w/r/.git/modules/libs/nested/hooks",
		"/w/r/.git/modules/absent/config",
		"/h/.dotfiles/hooks/pre-push",
	])("protects %s", (path) => {
		expect(at(path)).toBe(true);
	});

	it.each([
		"/w/r/.git/config",
		"/w/r/.git/HEAD",
		"/w/r/.git/index",
		"/w/r/.git/objects/ab/cdef",
		"/w/r/.git/refs/heads/main",
		"/w/r/.git/modules/lib/HEAD",
		"/w/r/.git/worktrees/wt/HEAD",
		"/w/r/.git/worktrees/wt/index",
		"/w/r/src/hooks/x",
		"/h/.dotfiles/config",
	])("leaves %s to the allowlist or to ordinary writes", (path) => {
		expect(at(path)).toBe(false);
	});

	it("matches entry names in any case only on a case-insensitive volume", () => {
		expect(at("/w/r/.git/HOOKS/pre-commit")).toBe(false);
		expect(at("/w/r/.git/HOOKS/pre-commit", true)).toBe(true);
		expect(at("/w/r/.git/modules/lib/CONFIG", true)).toBe(true);
		expect(at("/W/R/.GIT/hooks/x", true)).toBe(true);
	});
});

describe("isProtectedWorkingTreeName", () => {
	it.each([".envrc", ".husky", "AGENTS.md", ".pi", ".mcp.json", ".gitmodules"])("protects %s", (name) => {
		expect(isProtectedWorkingTreeName(name, false)).toBe(true);
	});

	it("matches in any case only on a case-insensitive volume", () => {
		expect(isProtectedWorkingTreeName("agents.md", false)).toBe(false);
		expect(isProtectedWorkingTreeName("agents.md", true)).toBe(true);
		expect(isProtectedWorkingTreeName(".ENVRC", true)).toBe(true);
	});

	it("leaves other names alone", () => {
		expect(isProtectedWorkingTreeName("README.md", true)).toBe(false);
		expect(isProtectedWorkingTreeName(".env.example", true)).toBe(false);
	});
});

describe("isProtectedWritePath", () => {
	const ctx = {
		gitDirs: ["/w/r/.git"],
		hooksPaths: ["/w/r/.githooks"],
		caseInsensitive: false,
	};

	it.each([
		["a protected name at the root", "/w/r/.envrc"],
		["a protected name deep in the tree", "/w/r/packages/a/.npmrc"],
		["a file inside a protected directory", "/w/r/.pi/extensions/x.ts"],
		["a file inside the effective hooks directory", "/w/r/.githooks/pre-commit"],
		["the hooks directory itself", "/w/r/.githooks"],
		["a git directory's hook", "/w/r/.git/hooks/pre-commit"],
	])("protects %s", (_what, path) => {
		expect(isProtectedWritePath(path, "/w/r", ctx, "file")).toBe(true);
	});

	it("protects a .git that is a file, which redirects a git directory, but not a .git directory", () => {
		expect(isProtectedWritePath("/w/r/lib/.git", "/w/r", ctx, "file")).toBe(true);
		expect(isProtectedWritePath("/w/r/lib/.git", "/w/r", ctx, "symlink")).toBe(true);
		expect(isProtectedWritePath("/w/r/lib/.git", "/w/r", ctx, "dir")).toBe(false);
	});

	it("protects a name right under the root /, whose relative path starts after its single slash", () => {
		expect(isProtectedWritePath("/.husky/sub", "/", ctx, "dir")).toBe(true);
		expect(isProtectedWritePath("/.envrc", "/", ctx, "file")).toBe(true);
		expect(isProtectedWritePath("/husky/sub", "/", ctx, "dir")).toBe(false);
	});

	it("does not count names above the root", () => {
		expect(isProtectedWritePath("/h/.claude/projects/p/src/a.ts", "/h/.claude/projects/p", ctx, "file")).toBe(false);
	});

	it("leaves ordinary files alone", () => {
		expect(isProtectedWritePath("/w/r/src/a.ts", "/w/r", ctx, "file")).toBe(false);
		expect(isProtectedWritePath("/w/r/.git/objects/ab/cd", "/w/r", ctx, "file")).toBe(false);
	});

	it("folds case for names and the hooks directory only on a case-insensitive volume", () => {
		expect(isProtectedWritePath("/w/r/.PI/x", "/w/r", ctx, "file")).toBe(false);
		expect(isProtectedWritePath("/w/r/.PI/x", "/w/r", { ...ctx, caseInsensitive: true }, "file")).toBe(true);
		expect(isProtectedWritePath("/w/r/.GITHOOKS/x", "/w/r", { ...ctx, caseInsensitive: true }, "file")).toBe(true);
		expect(isProtectedWritePath("/w/r/lib/.GIT", "/w/r", { ...ctx, caseInsensitive: true }, "file")).toBe(true);
	});
});

describe("hooksPathOf and effectiveHooksPaths", () => {
	it("reads the last core.hooksPath of a config", () => {
		expect(hooksPathOf("[core]\n\thooksPath = a\n[core]\n\tHooksPath = b\n")).toBe("b");
		expect(hooksPathOf("[core]\n\tbare = false\n")).toBeUndefined();
	});

	it("ignores a hooksPath in a subsection, which git does not read", () => {
		expect(hooksPathOf('[core "x"]\n\thooksPath = a\n')).toBeUndefined();
	});

	it.each([
		["include.path", "[include]\n\tpath = ~/.gitconfig.local\n"],
		["includeIf.<condition>.path", '[includeIf "gitdir:/w/"]\n\tpath = hooks.cfg\n'],
	])("throws on a config holding %s, which ikeda does not follow", (_what, text) => {
		expect(() => hooksPathOf(text)).toThrow(/cannot follow/);
		expect(() => effectiveHooksPaths([text, "[core]\n\thooksPath = /x\n"], options, noLinks)).toThrow(/cannot follow/);
	});

	const options = { worktree: "/w/r", gitDir: "/w/r/.git", home: "/h" };

	it("takes the last value across the configs in git's order", () => {
		const system = "[core]\n\thooksPath = /etc/hooks\n";
		const global = "[core]\n\thooksPath = ~/hooks\n";
		const local = "[core]\n\thooksPath = .githooks\n";
		expect(effectiveHooksPaths([system], options, noLinks)).toEqual(["/etc/hooks"]);
		expect(effectiveHooksPaths([system, global], options, noLinks)).toEqual(["/h/hooks"]);
		expect(effectiveHooksPaths([system, global, local], options, noLinks)).toEqual([
			"/w/r/.githooks",
			"/w/r/.git/.githooks",
		]);
		expect(effectiveHooksPaths([local, "[user]\n\tname = x\n"], options, noLinks)).toEqual([
			"/w/r/.githooks",
			"/w/r/.git/.githooks",
		]);
	});

	it("resolves a relative value against the working tree and the git directory, where receive-side hooks run", () => {
		expect(effectiveHooksPaths(["[core]\n\thooksPath = hooks\n"], options, noLinks)).toEqual([
			"/w/r/hooks",
			"/w/r/.git/hooks",
		]);
	});

	it("resolves a relative value against the git directory alone in a bare repository", () => {
		const bare = { worktree: undefined, gitDir: "/srv/p.git", home: "/h" };
		expect(effectiveHooksPaths(["[core]\n\thooksPath = hooks\n"], bare, noLinks)).toEqual(["/srv/p.git/hooks"]);
	});

	it("is empty when no config sets it", () => {
		expect(effectiveHooksPaths(["[core]\n\tbare = false\n", ""], options, noLinks)).toEqual([]);
	});

	it("resolves an empty value to both bases themselves, as git does", () => {
		expect(effectiveHooksPaths(["[core]\n\thooksPath = a\n", "[core]\n\thooksPath =\n"], options, noLinks)).toEqual([
			"/w/r",
			"/w/r/.git",
		]);
	});

	it("normalizes .. in a relative value, and gives one directory when both bases resolve to it", () => {
		expect(effectiveHooksPaths(["[core]\n\thooksPath = tools/../hooks/\n"], options, noLinks)).toEqual([
			"/w/r/hooks",
			"/w/r/.git/hooks",
		]);
		expect(effectiveHooksPaths(["[core]\n\thooksPath = /abs/../hooks\n"], options, noLinks)).toEqual(["/hooks"]);
	});

	it("skips a value without =, which git refuses", () => {
		expect(effectiveHooksPaths(["[core]\n\thooksPath = /a\n\thooksPath\n"], options, noLinks)).toEqual(["/a"]);
	});

	it("throws on a value naming another user's home or git's install prefix, which it cannot resolve", () => {
		expect(() => effectiveHooksPaths(["[core]\n\thooksPath = ~other/hooks\n"], options, noLinks)).toThrow(
			/cannot resolve/,
		);
		expect(() => effectiveHooksPaths(["[core]\n\thooksPath = %(prefix)/hooks\n"], options, noLinks)).toThrow(
			/cannot resolve/,
		);
	});

	it("throws on a config that does not parse", () => {
		expect(() => effectiveHooksPaths(["[core\n"], options, noLinks)).toThrow();
	});

	it("gives a symlinked hooks directory and its real target", () => {
		const fs = memoryFs(
			["/w/r/.git/", "/w/shared/hooks/"],
			new Map(),
			new Map([["/w/r/.githooks", "../shared/hooks"]]),
		);
		expect(effectiveHooksPaths(["[core]\n\thooksPath = .githooks\n"], options, fs)).toEqual([
			"/w/r/.githooks",
			"/w/shared/hooks",
			"/w/r/.git/.githooks",
		]);
	});

	it("takes a .. after a symlink from the symlink's target, as the kernel does", () => {
		const fs = memoryFs(
			["/w/r/.git/", "/elsewhere/deep/bin/", "/elsewhere/deep/hooks/"],
			new Map(),
			new Map([["/w/r/tools", "/elsewhere/deep/bin"]]),
		);
		expect(effectiveHooksPaths(["[core]\n\thooksPath = tools/../hooks\n"], options, fs)).toEqual([
			"/w/r/hooks",
			"/elsewhere/deep/hooks",
			"/w/r/.git/hooks",
		]);
	});

	it("resolves a symlink in the home directory or a base, and one in an absolute value", () => {
		const fs = memoryFs(
			["/real/home/hooks/", "/srv/real.git/", "/opt/hooks/"],
			new Map(),
			new Map([
				["/h", "/real/home"],
				["/srv/p.git", "real.git"],
				["/etc/hooks", "../opt/hooks"],
			]),
		);
		expect(effectiveHooksPaths(["[core]\n\thooksPath = ~/hooks\n"], options, fs)).toEqual([
			"/h/hooks",
			"/real/home/hooks",
		]);
		const bare = { worktree: undefined, gitDir: "/srv/p.git", home: "/h" };
		expect(effectiveHooksPaths(["[core]\n\thooksPath = hooks\n"], bare, fs)).toEqual([
			"/srv/p.git/hooks",
			"/srv/real.git/hooks",
		]);
		expect(effectiveHooksPaths(["[core]\n\thooksPath = /etc/hooks\n"], options, fs)).toEqual([
			"/etc/hooks",
			"/opt/hooks",
		]);
	});

	it("throws on a symlink loop and on a file system error other than ENOENT", () => {
		const loop = memoryFs(
			[],
			new Map(),
			new Map([
				["/w/r/a", "b"],
				["/w/r/b", "a"],
			]),
		);
		expect(() => effectiveHooksPaths(["[core]\n\thooksPath = a\n"], options, loop)).toThrow(/symlinks/);
		const failing = memoryFs(["/w/r/"], new Map([["/w/r", "EACCES"]]));
		expect(() => effectiveHooksPaths(["[core]\n\thooksPath = hooks\n"], options, failing)).toThrow(/EACCES/);
	});
});

describe("trustedHooksPathValues", () => {
	/**
	 * Config files in memory: a missing one throws ENOENT, as git finds it absent. `links` maps a symlink's path to its
	 * target, and `dirs` adds directories that hold no config.
	 */
	const files = (texts: Record<string, string>, links: Record<string, string> = {}, dirs: string[] = []) => ({
		...memoryFs([...Object.keys(texts), ...dirs.map((dir) => `${dir}/`)], new Map(), new Map(Object.entries(links))),
		readFile: (path: string) => {
			const text = texts[path];
			if (text === undefined) throw Object.assign(new Error(`no ${path}`), { code: "ENOENT" });
			return text;
		},
	});
	const trusted = { home: "/h", untrusted: ["/w"], caseInsensitive: false };

	it("follows include.path and every includeIf whatever its condition, from ~/, absolute, and relative paths", () => {
		const fs = files({
			"/etc/gitconfig": "[core]\n\thooksPath = /etc/hooks\n",
			"/h/.gitconfig": '[include]\n\tpath = ~/.gitconfig.local\n[includeIf "gitdir:/w/oss/"]\n\tpath = oss.cfg\n',
			"/h/.gitconfig.local": "[core]\n\thooksPath = ~/hooks\n[include]\n\tpath = /opt/shared.cfg\n",
			"/h/oss.cfg": "[core]\n\thooksPath = .githooks\n",
			"/opt/shared.cfg": "[user]\n\tname = x\n",
		});
		expect(trustedHooksPathValues(["/etc/gitconfig", "/h/.gitconfig", "/h/missing"], fs, trusted)).toEqual([
			"/etc/hooks",
			"~/hooks",
			".githooks",
		]);
	});

	it("throws on a config file or include where commands may write", () => {
		expect(() => trustedHooksPathValues(["/w/repo/.gitconfig"], files({}), trusted)).toThrow(/cannot trust/);
		const fs = files({ "/h/.gitconfig": "[include]\n\tpath = /w/repo/shared.cfg\n" });
		expect(() => trustedHooksPathValues(["/h/.gitconfig"], fs, trusted)).toThrow(/cannot trust/);
	});

	it("resolves a symlinked config or include before checking it, and throws when it resolves where commands may write", () => {
		const include = files(
			{ "/h/.gitconfig": "[include]\n\tpath = ~/linked.cfg\n", "/w/repo/shared.cfg": "[core]\n\thooksPath = /x\n" },
			{ "/h/linked.cfg": "/w/repo/shared.cfg" },
		);
		expect(() => trustedHooksPathValues(["/h/.gitconfig"], include, trusted)).toThrow(
			/\/h\/linked\.cfg, which resolves to \/w\/repo\/shared\.cfg, where a command may write/,
		);
		const top = files({ "/w/dots/gitconfig": "[user]\n\tname = x\n" }, { "/h/.gitconfig": "/w/dots/gitconfig" });
		expect(() => trustedHooksPathValues(["/h/.gitconfig"], top, trusted)).toThrow(/cannot trust/);
		// A link resolving outside the writable roots is read from its target.
		const safe = files(
			{ "/h/.gitconfig": "[include]\n\tpath = ~/linked.cfg\n", "/opt/real.cfg": "[core]\n\thooksPath = /opt/hooks\n" },
			{ "/h/linked.cfg": "/opt/real.cfg" },
		);
		expect(trustedHooksPathValues(["/h/.gitconfig"], safe, trusted)).toEqual(["/opt/hooks"]);
	});

	it("resolves a .. after a symlink in an include from the symlink's target, as the kernel does when git opens it", () => {
		// ~/link/../shared.cfg: the kernel goes to /opt/conf/sub, then up to /opt/conf. Folding first would read ~/shared.cfg.
		const physical = files(
			{
				"/h/.gitconfig": "[include]\n\tpath = link/../shared.cfg\n",
				"/opt/conf/shared.cfg": "[core]\n\thooksPath = /opt/hooks\n",
				"/h/shared.cfg": "[core]\n\thooksPath = /h/lexical-hooks\n",
			},
			{ "/h/link": "/opt/conf/sub" },
			["/opt/conf/sub"],
		);
		expect(trustedHooksPathValues(["/h/.gitconfig"], physical, trusted)).toEqual(["/opt/hooks"]);
		// The same include, where the symlink's target lies where commands may write: the lexical path looks trusted.
		const planted = files(
			{
				"/h/.gitconfig": "[include]\n\tpath = link/../shared.cfg\n",
				"/w/repo/shared.cfg": "[core]\n\thooksPath = /x\n",
				"/h/shared.cfg": "[user]\n\tname = x\n",
			},
			{ "/h/link": "/w/repo/sub" },
			["/w/repo/sub"],
		);
		expect(() => trustedHooksPathValues(["/h/.gitconfig"], planted, trusted)).toThrow(
			/link\/\.\.\/shared\.cfg, which resolves to \/w\/repo\/shared\.cfg, where a command may write/,
		);
		// A walk that passes through a writable root on its way out, where a command could retarget what it passes.
		const through = files(
			{ "/h/.gitconfig": "[include]\n\tpath = /w/repo/sub/../../../opt/x.cfg\n", "/opt/x.cfg": "[user]\n" },
			{},
			["/w/repo/sub"],
		);
		expect(() => trustedHooksPathValues(["/h/.gitconfig"], through, trusted)).toThrow(/goes through \/w, where/);
	});

	it("reads nothing from an include through a missing directory, which the kernel never folds away", () => {
		// ~/missing/../other.cfg: git's open fails with ENOENT at ~/missing, so ~/other.cfg is not read.
		const fs = files({
			"/h/.gitconfig": "[include]\n\tpath = missing/../other.cfg\n[core]\n\thooksPath = /etc/hooks\n",
			"/h/other.cfg": "[core]\n\thooksPath = /h/lexical-hooks\n",
		});
		expect(trustedHooksPathValues(["/h/.gitconfig"], fs, trusted)).toEqual(["/etc/hooks"]);
		// Through a file instead of a directory, git's open fails with ENOTDIR.
		const notDir = files({
			"/h/.gitconfig": "[include]\n\tpath = other.cfg/../other.cfg\n",
			"/h/other.cfg": "[core]\n\thooksPath = /h/lexical-hooks\n",
		});
		expect(trustedHooksPathValues(["/h/.gitconfig"], notDir, trusted)).toEqual([]);
		// A trailing / or /. asks for a directory, so a regular file there fails with ENOTDIR too.
		for (const include of ["other.cfg/", "other.cfg/."]) {
			const trailing = files({
				"/h/.gitconfig": `[include]\n\tpath = ${include}\n`,
				"/h/other.cfg": "[core]\n\thooksPath = /h/lexical-hooks\n",
			});
			expect(trustedHooksPathValues(["/h/.gitconfig"], trailing, trusted)).toEqual([]);
			// The same trailing / or /. in a symlink's target asks for a directory too.
			const linked = files(
				{
					"/h/.gitconfig": "[include]\n\tpath = linked.cfg\n",
					"/h/other.cfg": "[core]\n\thooksPath = /h/lexical-hooks\n",
				},
				{ "/h/linked.cfg": include },
			);
			expect(trustedHooksPathValues(["/h/.gitconfig"], linked, trusted)).toEqual([]);
		}
		// A missing directory where commands may write still throws: a command could make it.
		const planted = files({ "/h/.gitconfig": "[include]\n\tpath = /w/missing/../../h/other.cfg\n" });
		expect(() => trustedHooksPathValues(["/h/.gitconfig"], planted, trusted)).toThrow(/goes through \/w, where/);
	});

	it("throws on an include it cannot resolve, and on includes deeper than git follows", () => {
		const other = files({ "/h/.gitconfig": "[include]\n\tpath = ~other/cfg\n" });
		expect(() => trustedHooksPathValues(["/h/.gitconfig"], other, trusted)).toThrow(/cannot follow/);
		const loop = files({ "/h/.gitconfig": "[include]\n\tpath = ~/.gitconfig\n" });
		expect(() => trustedHooksPathValues(["/h/.gitconfig"], loop, trusted)).toThrow(
			new RegExp(`deeper than ${MAX_INCLUDE_DEPTH}`),
		);
	});

	it("gives every inherited value to effectiveHooksPaths when the repository sets none, and none when it does", () => {
		const options = { worktree: "/w/r", gitDir: "/w/r/.git", home: "/h", inherited: ["/etc/hooks", "~/hooks"] };
		expect(effectiveHooksPaths(["[user]\n\tname = x\n"], options, noLinks)).toEqual(["/etc/hooks", "/h/hooks"]);
		expect(effectiveHooksPaths(["[core]\n\thooksPath = /own\n"], options, noLinks)).toEqual(["/own"]);
	});
});

describe("redirectTarget and checkRedirectLexical", () => {
	it("reads a .git file relative to its directory", () => {
		expect(redirectTarget("dotgit", "/w/r/lib/.git", "gitdir: ../.git/modules/lib\n")).toBe("/w/r/.git/modules/lib");
		expect(redirectTarget("dotgit", "/w/wt/.git", "gitdir: /w/r/.git/worktrees/wt\r\n")).toBe("/w/r/.git/worktrees/wt");
	});

	it("reads commondir relative to the git directory holding it", () => {
		expect(redirectTarget("commondir", "/w/r/.git/worktrees/wt/commondir", "../..\n")).toBe("/w/r/.git");
	});

	it("reads a worktree's gitdir, absolute or relative to its admin directory", () => {
		expect(redirectTarget("gitdir", "/w/r/.git/worktrees/wt/gitdir", "/w/wt/.git\n")).toBe("/w/wt/.git");
		expect(redirectTarget("gitdir", "/w/r/.git/worktrees/wt/gitdir", "../../../../wt/.git\n")).toBe("/w/wt/.git");
	});

	it.each([
		["a .git file without the gitdir prefix", "dotgit", "../.git/modules/lib\n"],
		["a .git file with an empty path", "dotgit", "gitdir: \n"],
		["an empty commondir", "commondir", "\n"],
		["a path with a NUL", "commondir", "../\0..\n"],
		["a path spanning two lines", "gitdir", "/w/wt/.git\n/elsewhere\n"],
	] as const)("refuses %s", (_what, kind, content) => {
		expect(() => redirectTarget(kind, "/w/r/x/.git", content)).toThrow(GitRedirectError);
	});

	it("accepts a target inside the repository", () => {
		const repository = ["/w/r", "/w/r/.git"];
		expect(checkRedirectLexical("dotgit", "/w/r/lib/.git", "gitdir: ../.git/modules/lib\n", repository)).toBe(
			"/w/r/.git/modules/lib",
		);
		expect(checkRedirectLexical("commondir", "/w/r/.git/worktrees/wt/commondir", "../..\n", repository)).toBe(
			"/w/r/.git",
		);
	});

	it("refuses a target outside the repository, .. escapes included", () => {
		const repository = ["/w/r"];
		expect(() => checkRedirectLexical("dotgit", "/w/r/lib/.git", "gitdir: /h/.dotfiles\n", repository)).toThrow(
			GitRedirectError,
		);
		expect(() =>
			checkRedirectLexical("commondir", "/w/r/.git/worktrees/wt/commondir", "../../../../h\n", repository),
		).toThrow(/outside/);
		expect(() => checkRedirectLexical("dotgit", "/w/r/lib/.git", "gitdir: /w/rr/.git\n", repository)).toThrow(
			GitRedirectError,
		);
	});

	it("compares with the repository's exact case", () => {
		expect(() => checkRedirectLexical("dotgit", "/w/r/lib/.git", "gitdir: /W/R/.git/modules/lib\n", ["/w/r"])).toThrow(
			GitRedirectError,
		);
	});
});

describe("verifyGitRedirect", () => {
	const tree = [
		...repo("/w/r/.git"),
		...repo("/w/r/.git/modules/lib"),
		"/w/r/.git/worktrees/wt/HEAD",
		"/w/r/.git/worktrees/wt/commondir",
		"/w/r/lib/.git",
		"/w/wt/.git",
		...repo("/h/.dotfiles"),
		"/w/r/escape@",
		"/w/r/.git/modules/link@",
		"/w/r/notdir",
	];
	const fs = memoryFs(tree);
	const repository = ["/w/r", "/w/r/.git"];

	it("accepts a .git file, a commondir, and a worktree gitdir inside the repository", () => {
		expect(verifyGitRedirect("dotgit", "/w/r/lib/.git", "gitdir: ../.git/modules/lib\n", repository, fs)).toBe(
			"/w/r/.git/modules/lib",
		);
		expect(verifyGitRedirect("commondir", "/w/r/.git/worktrees/wt/commondir", "../..\n", repository, fs)).toBe(
			"/w/r/.git",
		);
		expect(verifyGitRedirect("gitdir", "/w/r/.git/worktrees/wt/gitdir", "/w/wt/.git\n", ["/w/wt"], fs)).toBe(
			"/w/wt/.git",
		);
	});

	it("refuses a symlink in the target, which a lexical check cannot see", () => {
		const content = "gitdir: ../escape/.git\n";
		expect(checkRedirectLexical("dotgit", "/w/r/lib/.git", content, repository)).toBe("/w/r/escape/.git");
		expect(() => verifyGitRedirect("dotgit", "/w/r/lib/.git", content, repository, fs)).toThrow(
			/symlink \/w\/r\/escape/,
		);
	});

	it("refuses a .. after a symlink instead of folding it lexically", () => {
		const content = "gitdir: ../.git/modules/link/../lib\n";
		expect(checkRedirectLexical("dotgit", "/w/r/lib/.git", content, repository)).toBe("/w/r/.git/modules/lib");
		expect(() => verifyGitRedirect("dotgit", "/w/r/lib/.git", content, repository, fs)).toThrow(GitRedirectError);
	});

	it("refuses a symlink as the target itself", () => {
		expect(() =>
			verifyGitRedirect("dotgit", "/w/r/lib/.git", "gitdir: /w/r/.git/modules/link\n", repository, fs),
		).toThrow(/symlink/);
	});

	it("refuses a target outside the repository, .. escapes included", () => {
		expect(() => verifyGitRedirect("dotgit", "/w/r/lib/.git", "gitdir: /h/.dotfiles\n", repository, fs)).toThrow(
			/outside/,
		);
		expect(() =>
			verifyGitRedirect(
				"commondir",
				"/w/r/.git/worktrees/wt/commondir",
				"../../../../../h/.dotfiles\n",
				repository,
				fs,
			),
		).toThrow(/outside/);
	});

	it("refuses a target of the wrong type, a missing one, and a file on the way", () => {
		expect(() => verifyGitRedirect("dotgit", "/w/r/x/.git", "gitdir: /w/r/notdir\n", repository, fs)).toThrow(
			/directory/,
		);
		expect(() => verifyGitRedirect("gitdir", "/w/r/.git/worktrees/wt/gitdir", "/w/r/.git\n", repository, fs)).toThrow(
			/regular file/,
		);
		expect(() => verifyGitRedirect("gitdir", "/w/r/.git/worktrees/wt/gitdir", "/w/r/..\n", ["/w"], fs)).toThrow(
			/regular file/,
		);
		expect(() => verifyGitRedirect("dotgit", "/w/r/x/.git", "gitdir: /w/r/absent\n", repository, fs)).toThrow(
			/does not exist/,
		);
		expect(() => verifyGitRedirect("dotgit", "/w/r/x/.git", "gitdir: /w/r/notdir/x\n", repository, fs)).toThrow(
			/not a directory/,
		);
	});

	it("refuses a malformed redirect file", () => {
		expect(() => verifyGitRedirect("dotgit", "/w/r/lib/.git", "../.git/modules/lib\n", repository, fs)).toThrow(
			GitRedirectError,
		);
	});

	it("compares with the repository's exact case", () => {
		expect(() => verifyGitRedirect("dotgit", "/w/r/lib/.git", "gitdir: ../.git/modules/lib\n", ["/W/R"], fs)).toThrow(
			/outside/,
		);
	});

	it("propagates a file system error other than ENOENT", () => {
		const failing = memoryFs(tree, new Map([["/w/r/.git", "EACCES"]]));
		expect(() =>
			verifyGitRedirect("commondir", "/w/r/.git/worktrees/wt/commondir", "../..\n", repository, failing),
		).toThrow(/EACCES/);
	});
});

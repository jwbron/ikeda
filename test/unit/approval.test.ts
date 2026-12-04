// The human approval lane (docs/plan.md P3b `approval/lane.ts`): which paths may go to the human and which have no lane,
// the request `sandbox_escalate` takes, the exact edits it applies, the escaping of what a dialog shows, and the
// protected profile one approved command runs in, and the check of an approved directory's entries (`protectedTreeCheck`)
// over a tree in memory, so a name that is not valid UTF-8 can be tested on every platform. Pure: a fake home, no file
// system.
import { describe, expect, it } from "vitest";
import {
	applyExactEdits,
	canUseProtectedLane,
	dialogText,
	type LaneContext,
	type LaneInput,
	laneContext,
	protectedRequest,
	quotedBlock,
	quotedList,
} from "../../src/approval/lane.ts";
import { type ListContext, sandboxPaths } from "../../src/paths/lists.ts";
import { type ProfileContext, ProfileError, protectedProfile, widenedProfile } from "../../src/sandbox/profiles.ts";
import { type ProtectedTreeFs, protectedTreeCheck } from "../../src/sandbox/session.ts";

const conformance = { tags: ["conformance"] };

const HOME = "/h";
const PROJECT = "/h/proj";
const lists: ListContext = {
	home: HOME,
	platform: "linux",
	stateDir: "/h/.local/state/ikeda",
	piAgentDir: "/h/.pi/agent",
	env: { PATH: "/usr/bin:/h/bin:/", XDG_RUNTIME_DIR: "/run/user/1000" },
	piTmpDir: "/var/tmp/ikeda-1000/pi.abc",
	piTmpRoot: "/var/tmp/ikeda-1000",
	uid: 1000,
};
const sandbox = sandboxPaths(HOME, "sess");

function ctx(over: Partial<LaneInput> = {}): LaneContext {
	return laneContext({
		lists,
		roots: [PROJECT, sandbox.sessionTmp, sandbox.userCache, sandbox.userState, "/tmp/scratch"],
		credentialFiles: ["/h/proj/.vscode/gh-token", "/h/.secrets/linear"],
		appDataAllow: [],
		denyWrite: ["~/proj/.claude/locked.json"],
		denyRead: ["~/proj/.vscode/private.json"],
		// A secret-named symlink the index found, and its target.
		secrets: ["/h/proj/.husky/.env", "/h/proj/.husky/pre-push"],
		sandbox,
		addonDir: "/h/proj/src/fs/addon",
		ghShimPaths: ["/h/proj/src/broker/shim", "/h/proj/src/git/config-allow.ts"],
		launcherPaths: [
			"/h/proj/launcher",
			"/h/proj/pins.json",
			"/h/proj/src/startup/secret-names.ts",
			"/h/proj/src/policy/jsonc.ts",
		],
		markers: sandbox.markers,
		pythonTree: "/opt/python",
		gitDirs: ["/h/proj/.git", "/h/proj/vendor/lib.git"],
		caseInsensitive: false,
		resolve: (path) => path,
		...over,
	});
}

const allowed = (path: string, c = ctx()) => canUseProtectedLane(path, c);

describe("canUseProtectedLane", () => {
	it.each([
		"/h/proj/AGENTS.md",
		"/h/proj/CLAUDE.md",
		"/h/proj/.pi/settings.json",
		"/h/proj/.pi",
		"/h/proj/.husky/pre-commit",
		"/h/proj/sub/dir/.envrc",
		"/h/proj/.vscode/settings.json",
		"/h/proj/.mcp.json",
		"/tmp/scratch/.envrc",
	])("gives the working-tree protected path %s a lane", conformance, (path) => {
		expect(allowed(path)).toEqual({ allowed: true });
	});

	it.each([
		"/h/.zshrc",
		"/h/.bashrc",
		"/h/.profile",
		"/h/.gitconfig",
		"/h/.config/git/config",
		"/h/.config/fish/config.fish",
		"/h/Library/LaunchAgents/x.plist",
		"/h/bin/tool",
	])("gives the home write-list entry %s a lane", conformance, (path) => {
		expect(allowed(path)).toEqual({ allowed: true });
	});

	it.each([
		["/h/.ssh/authorized_keys", /has no human lane/],
		["/h/.ssh", /has no human lane/],
		["/h/.rustup/settings.toml", /has no human lane/],
		["/h/.pi/agent/auth.json", /has no human lane/],
		["/h/.pi/agent", /has no human lane/],
		["/h/.local/state/ikeda/pi/1.8.0/bin/pi", /has no human lane/],
		["/h/.config/ikeda/policy.jsonc", /has no human lane/],
		["/h/proj/.vscode/gh-token", /has no human lane/],
		["/h/.secrets/linear", /has no human lane/],
		["/h/.aws/credentials", /has no human lane/],
		["/h/.npmrc", /has no human lane/],
		["/h/.docker/config.json", /has no human lane/],
		["/h/.config/git/credentials", /has no human lane/],
		["/h/.config/git", /has no human lane/],
		["/h/.zsh_history", /has no human lane/],
		["/h/proj/src/fs/addon/openat.c", /has no human lane/],
		["/h/proj/src/broker/shim/gh", /has no human lane/],
		["/h/proj/src/broker/shim", /has no human lane/],
		["/h/proj/src/broker", /overlaps \/h\/proj\/src\/broker\/shim, which has no human lane/],
		["/h/proj/launcher/ikeda-pi.sh", /has no human lane/],
		["/h/proj/launcher", /has no human lane/],
		["/h/proj/pins.json", /has no human lane/],
		["/h/proj/src/startup/secret-names.ts", /has no human lane/],
		["/h/proj/src/policy/jsonc.ts", /has no human lane/],
		["/h/proj/src/git/config-allow.ts", /has no human lane/],
		["/h/proj/src/git", /overlaps \/h\/proj\/src\/git\/config-allow\.ts, which has no human lane/],
		["/opt/python/bin/python3", /has no human lane/],
		[`${sandbox.markers}/sess/m`, /has no human lane/],
		[`${sandbox.sessionTmp}/.pi`, /has no human lane/],
		[`${sandbox.userCache}/cargo/config`, /has no human lane/],
		["/var/tmp/ikeda-1000/pi.abc/.envrc", /has no human lane/],
		["/h/proj/.claude/locked.json", /has no human lane/],
		["/h/proj/.husky/pre-push", /has no human lane/],
		["/h/proj/.husky", /overlaps \/h\/proj\/\.husky\/\.env, which has no human lane/],
		["/h/proj/.vscode/private.json", /has no human lane/],
		["/h/proj/.pi/**", /glob character/],
		["/h/proj/.pi/*", /glob character/],
		["/h/proj/AGENTS.m?", /glob character/],
		["/h/proj/.pi/[a]", /glob character/],
		["/h/proj/.pi/{a,b}", /glob character/],
		["/tmp/elsewhere/.envrc", /has no human lane/],
		["/h/proj/.env", /named like a secret/],
		["/h/proj/.vscode/id_rsa", /named like a secret/],
		["/h/proj/.git/hooks/pre-commit", /git directory/],
		["/h/proj/.git/config", /git directory/],
		["/h/proj/vendor/lib.git/hooks/post-merge", /git directory/],
		["/h/proj/src/index.ts", /not a protected path with a human lane/],
		["/h/.pi/settings.json", /not a protected path with a human lane/],
		["/usr/local/etc/x", /not a protected path with a human lane/],
		["/", /the home directory/],
		["/h", /the home directory/],
		["/h/", /the home directory/],
		["relative/AGENTS.md", /not an absolute path/],
	])("refuses %s with no lane", conformance, (path, reason) => {
		const verdict = allowed(path);
		expect(verdict.allowed).toBe(false);
		if (!verdict.allowed) expect(verdict.reason).toMatch(reason);
	});

	it("refuses a protected directory that holds a git directory", () => {
		const verdict = allowed("/h/proj/.pi", ctx({ gitDirs: ["/h/proj/.pi/bare"] }));
		expect(verdict.allowed).toBe(false);
		if (!verdict.allowed) expect(verdict.reason).toMatch(/holds the git directory \/h\/proj\/\.pi\/bare/);
	});

	it("never takes / as a lane though it is on PATH", () => {
		expect(allowed("/etc/passwd").allowed).toBe(false);
	});

	it("refuses a protected name whose symlink resolves into a path with no lane", conformance, () => {
		const c = ctx({ resolve: (path) => (path === "/h/proj/AGENTS.md" ? "/h/.ssh/authorized_keys" : path) });
		const verdict = allowed("/h/proj/AGENTS.md", c);
		expect(verdict.allowed).toBe(false);
		if (!verdict.allowed) expect(verdict.reason).toMatch(/resolves to \/h\/\.ssh\/authorized_keys/);
	});

	it("refuses a protected name whose symlink resolves to a path holding a glob character", conformance, () => {
		const c = ctx({ resolve: (path) => (path === "/h/proj/.pi" ? "/h/proj/.pi/**" : path) });
		const verdict = allowed("/h/proj/.pi", c);
		expect(verdict.allowed).toBe(false);
		if (!verdict.allowed) expect(verdict.reason).toMatch(/resolves to \/h\/proj\/\.pi\/\*\*: .*glob character/);
	});

	it(
		"refuses the target of an indexed secret symlink and gives the same path a lane without the index",
		conformance,
		() => {
			expect(allowed("/h/proj/.husky/pre-push").allowed).toBe(false);
			expect(allowed("/h/proj/.husky/pre-push", ctx({ secrets: [] }))).toEqual({ allowed: true });
		},
	);

	it("refuses a policy denyRead path and gives the same path a lane without it", conformance, () => {
		expect(allowed("/h/proj/.vscode/private.json").allowed).toBe(false);
		expect(allowed("/h/proj/.vscode/private.json", ctx({ denyRead: [] }))).toEqual({ allowed: true });
	});

	it("refuses a protected name whose symlink resolves to an ordinary file", () => {
		const c = ctx({ resolve: (path) => (path === "/h/proj/AGENTS.md" ? "/h/proj/notes.md" : path) });
		expect(allowed("/h/proj/AGENTS.md", c).allowed).toBe(false);
	});

	it("folds case for the paths with no lane on a case-insensitive volume", () => {
		const c = ctx({ caseInsensitive: true });
		expect(allowed("/h/.SSH/authorized_keys", c).allowed).toBe(false);
		expect(allowed("/h/proj/.GIT/hooks/x", c).allowed).toBe(false);
		expect(allowed("/h/proj/agents.md", c)).toEqual({ allowed: true });
	});
});

describe("protectedRequest", () => {
	const params = { kind: "protected" as const, reason: "update the agent notes" };

	it("resolves a relative path from the working directory and ~ from the home directory", () => {
		expect(protectedRequest({ ...params, operation: "write", path: "AGENTS.md", content: "x" }, PROJECT, HOME)).toEqual(
			{
				operation: "write",
				path: "/h/proj/AGENTS.md",
				content: "x",
				reason: "update the agent notes",
			},
		);
		expect(
			protectedRequest({ ...params, operation: "bash", command: "true", paths: ["~/.zshrc", ".pi/"] }, PROJECT, HOME),
		).toEqual({ operation: "bash", command: "true", paths: ["/h/.zshrc", "/h/proj/.pi"], reason: params.reason });
	});

	it.each([
		[{ operation: "write" as const, path: "AGENTS.md" }, /needs content/],
		[{ operation: "write" as const, path: "AGENTS.md", content: "x", edits: [] }, /not edits/],
		[{ operation: "edit" as const, path: "AGENTS.md" }, /needs edits/],
		[{ operation: "edit" as const, edits: [{ oldText: "a", newText: "b" }] }, /needs a path/],
		[{ operation: "bash" as const, command: "true" }, /needs the protected paths/],
		[{ operation: "bash" as const, paths: ["x"] }, /needs a command/],
		[{ operation: "bash" as const, command: "true", paths: ["x"], path: "y" }, /not path/],
	])("refuses %j", (extra, message) => {
		expect(() => protectedRequest({ ...params, ...extra }, PROJECT, HOME)).toThrow(message);
	});

	it.each([["foo/*/../AGENTS.md"], ["~/.pi/[x]/../settings.json"], ["a?/../AGENTS.md"], ["{a,b}/.."]])(
		"refuses %s as submitted, before normalization drops the component holding the glob character",
		conformance,
		(path) => {
			expect(() => protectedRequest({ ...params, operation: "write", path, content: "x" }, PROJECT, HOME)).toThrow(
				/glob character/,
			);
			expect(() =>
				protectedRequest({ ...params, operation: "bash", command: "true", paths: ["AGENTS.md", path] }, PROJECT, HOME),
			).toThrow(/glob character/);
		},
	);

	it("needs a reason", () => {
		expect(() =>
			protectedRequest({ ...params, reason: " ", operation: "write", path: "a", content: "" }, PROJECT, HOME),
		).toThrow(/reason/);
	});
});

describe("dialogText and quotedBlock", () => {
	it("writes ESC, CR, TAB, LF, other control characters, and bidi marks visibly", conformance, () => {
		expect(dialogText("a\x1b[2J\rb\tc\nd\x00\x7f\x9b\u202e")).toBe("a\\x1b[2J\\rb\\tc\\nd\\x00\\x7f\\x9b\\u{202e}");
		expect(dialogText("plain ~/.zshrc")).toBe("plain ~/.zshrc");
	});

	it("writes a literal backslash as \\\\, so the two characters \\t never read as an escaped tab", conformance, () => {
		expect(dialogText("a\\tb")).toBe("a\\\\tb");
		expect(dialogText("a\tb")).toBe("a\\tb");
		expect(dialogText("a\\tb")).not.toBe(dialogText("a\tb"));
		expect(dialogText("C:\\x1b")).toBe("C:\\\\x1b");
	});

	it("writes the Arabic letter mark U+061C visibly", conformance, () => {
		expect(dialogText("abc\u061cdef")).toBe("abc\\u{61c}def");
	});

	it("shows each value of a list on its own escaped line, so a newline in one name is not a second name", () => {
		const list = quotedList("Writable protected paths", ["/p/AGENTS.md\n/p/.envrc", "/p/.pi"]);
		expect(list).toBe(
			[
				"Writable protected paths (untrusted, control characters escaped):",
				"  | /p/AGENTS.md\\n/p/.envrc",
				"  | /p/.pi",
			].join("\n"),
		);
		expect(list.split("\n")).toHaveLength(3);
	});

	it("sets each line of an untrusted block apart behind a prefix, so none passes for the dialog's own text", () => {
		expect(quotedBlock("Command", "echo hi\r\nikeda: approved\x1b[8m")).toBe(
			["Command (untrusted, control characters escaped):", "  | echo hi\\r", "  | ikeda: approved\\x1b[8m"].join("\n"),
		);
	});
});

describe("applyExactEdits", () => {
	it("replaces each oldText that occurs exactly once", () => {
		expect(
			applyExactEdits("a one\nb two\n", [
				{ oldText: "two", newText: "2" },
				{ oldText: "one", newText: "1" },
			]),
		).toBe("a 1\nb 2\n");
	});

	it.each([
		[[{ oldText: "zzz", newText: "" }], /does not occur/],
		[[{ oldText: "a", newText: "" }], /more than once/],
		[[{ oldText: "", newText: "x" }], /empty oldText/],
		[
			[
				{ oldText: "a b", newText: "" },
				{ oldText: "b c", newText: "" },
			],
			/overlap/,
		],
	])("refuses %j", (edits, message) => {
		expect(() => applyExactEdits("a b c a", edits)).toThrow(message);
	});
});

describe("protectedProfile", () => {
	const profileCtx: ProfileContext = {
		home: HOME,
		roots: [PROJECT, sandbox.sessionTmp],
		denyRead: ["/h/.ssh"],
		allowRead: [],
		denyWrite: ["/h/proj/AGENTS.md", "/h/proj/.pi", "/h/proj/.git/hooks", "/h/proj/.envrc"],
		allowedDomains: [],
		deniedDomains: [],
		gitConfigs: ["/h/proj/.git/config"],
		writeList: ["/h/.zshrc"],
		caseInsensitive: false,
	};

	it("drops the denies at the approved paths only and keeps every other deny", conformance, () => {
		const profile = protectedProfile(profileCtx, ["/h/proj/AGENTS.md"]);
		expect(profile.kind).toBe("protected");
		expect(profile.denyWrite).toEqual(["/h/proj/.pi", "/h/proj/.git/hooks", "/h/proj/.envrc", "/h/proj/.git/config"]);
		expect(profile.allowWrite).toEqual([PROJECT, sandbox.sessionTmp]);
		expect(profile.denyRead).toEqual(["/h/.ssh"]);
	});

	it("drops the denies under an approved directory", () => {
		const ctxPi = { ...profileCtx, denyWrite: ["/h/proj/.pi/a", "/h/proj/.pix"], gitConfigs: [] };
		expect(protectedProfile(ctxPi, ["/h/proj/.pi"]).denyWrite).toEqual(["/h/proj/.pix"]);
	});

	it("keeps a deny inside a git directory under an approved directory", () => {
		const ctxWithGit = { ...profileCtx, denyWrite: ["/h/proj/.pi/a", "/h/proj/.pi/x/.git/hooks"], gitConfigs: [] };
		expect(protectedProfile(ctxWithGit, ["/h/proj/.pi"]).denyWrite).toEqual(["/h/proj/.pi/x/.git/hooks"]);
	});

	it("keeps every existing .git/config read-only, as the background and widened profiles do", conformance, () => {
		const configs = { ...profileCtx, gitConfigs: ["/h/proj/.git/config", "/h/proj/.pi/x/.git/config"] };
		const profile = protectedProfile(configs, ["/h/proj/.pi"]);
		expect(profile.denyWrite).toContain("/h/proj/.git/config");
		expect(profile.denyWrite).toContain("/h/proj/.pi/x/.git/config");
	});

	it.each([["/h/proj/.pi/**"], ["/h/proj/.pi/*"], ["/h/proj/AGENTS.m?"], ["/h/proj/[a]"]])(
		"refuses %s, which holds a glob character srt would expand or strip",
		conformance,
		(path) => {
			expect(() => protectedProfile(profileCtx, [path])).toThrow(/glob character/);
			expect(() => widenedProfile(profileCtx, [path])).toThrow(/glob character/);
		},
	);

	it("makes an approved path outside the writable roots writable", () => {
		expect(protectedProfile(profileCtx, ["/h/.zshrc"]).allowWrite).toEqual([PROJECT, sandbox.sessionTmp, "/h/.zshrc"]);
	});

	it.each([["/"], ["/h"], ["relative"]])("refuses %s", (path) => {
		expect(() => protectedProfile(profileCtx, [path])).toThrow(ProfileError);
	});
});

describe("protectedTreeCheck", () => {
	type Entry = { type: "dir"; names: Buffer[] } | { type: "file" } | { type: "symlink"; target: Buffer } | Error;
	/** A tree in memory: each path's entry, and an lstat that throws for an Error entry. */
	function treeFs(entries: Record<string, Entry>): ProtectedTreeFs {
		const entry = (path: string): Entry => {
			const found = entries[path];
			if (found === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
			return found;
		};
		return {
			list: (dir) => {
				const found = entry(dir);
				if (found instanceof Error || found.type !== "dir") throw new Error(`ENOTDIR: ${dir}`);
				return found.names;
			},
			lstat: (path) => {
				const found = entry(path);
				if (found instanceof Error) throw found;
				return {
					isDirectory: () => found.type === "dir",
					isFile: () => found.type === "file",
					isSymbolicLink: () => found.type === "symlink",
					nlink: 1,
				};
			},
			readlink: (path) => {
				const found = entry(path);
				if (found instanceof Error || found.type !== "symlink") throw new Error(`EINVAL: ${path}`);
				return found.target;
			},
		};
	}
	const names = (...list: Array<string | Buffer>) =>
		list.map((name) => (typeof name === "string" ? Buffer.from(name) : name));
	const dirs = (paths: string[]): Record<string, Entry> =>
		Object.fromEntries(paths.map((path) => [path, { type: "dir", names: [] } as Entry]));

	it("accepts a directory of plain files and a symlink to a path with a lane", () => {
		const fs = treeFs({
			...dirs(["/", "/h", "/h/proj"]),
			"/h/proj/.pi": { type: "dir", names: names("settings.json", "link") },
			"/h/proj/.pi/settings.json": { type: "file" },
			"/h/proj/.pi/link": { type: "symlink", target: Buffer.from("settings.json") },
		});
		expect(() => protectedTreeCheck("/h/proj/.pi", ctx(), fs)).not.toThrow();
	});

	it("refuses a name that is not valid UTF-8, which a string lookup would not find", conformance, () => {
		const fs = treeFs({
			"/h/proj/.pi": { type: "dir", names: names("settings.json", Buffer.from([0x61, 0xff, 0x62])) },
			"/h/proj/.pi/settings.json": { type: "file" },
		});
		expect(() => protectedTreeCheck("/h/proj/.pi", ctx(), fs)).toThrow(
			/a name in \/h\/proj\/\.pi in an approved directory .* is not valid UTF-8/,
		);
	});

	it("refuses a symlink whose target is not valid UTF-8", conformance, () => {
		const fs = treeFs({
			"/h/proj/.pi": { type: "dir", names: names("link") },
			"/h/proj/.pi/link": { type: "symlink", target: Buffer.from([0x2f, 0x68, 0xc3]) },
		});
		expect(() => protectedTreeCheck("/h/proj/.pi", ctx(), fs)).toThrow(
			/the target of the symlink \/h\/proj\/\.pi\/link in an approved directory is not valid UTF-8/,
		);
	});

	it("refuses an entry whose lstat fails rather than skipping it", conformance, () => {
		const fs = treeFs({
			"/h/proj/.pi": { type: "dir", names: names("hidden") },
			"/h/proj/.pi/hidden": Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
		});
		expect(() => protectedTreeCheck("/h/proj/.pi", ctx(), fs)).toThrow(ProfileError);
		expect(() => protectedTreeCheck("/h/proj/.pi", ctx(), fs)).toThrow(
			/\/h\/proj\/\.pi\/hidden in an approved directory cannot be checked \(EACCES/,
		);
	});

	it("refuses a symlink whose `..` after another symlink leads to a path with no lane", conformance, () => {
		const fs = treeFs({
			...dirs(["/", "/h", "/h/proj", "/h/.ssh", "/h/.ssh/keys", "/h/.ssh/.pi"]),
			"/h/proj/.pi": { type: "dir", names: names("link") },
			// As written this folds to /h/proj/.pi/x, but the kernel follows hop to /h/.ssh/keys and steps back from there.
			"/h/proj/.pi/link": { type: "symlink", target: Buffer.from("../hop/../.pi/x") },
			"/h/proj/hop": { type: "symlink", target: Buffer.from("/h/.ssh/keys") },
			"/h/.ssh/.pi/x": { type: "file" },
		});
		expect(canUseProtectedLane("/h/proj/.pi/x", ctx())).toEqual({ allowed: true });
		expect(() => protectedTreeCheck("/h/proj/.pi", ctx(), fs)).toThrow(
			/the symlink \/h\/proj\/\.pi\/link in an approved directory points to \/h\/proj\/\.pi\/\.\.\/hop\/\.\.\/\.pi\/x: \/h\/\.ssh\/\.pi\/x .*has no human lane/,
		);
	});

	it(
		"refuses a dangling symlink rather than folding its missing target lexically into a path with a lane",
		conformance,
		() => {
			const fs = treeFs({
				...dirs(["/", "/h", "/h/proj", "/h/.ssh"]),
				"/h/proj/.pi": { type: "dir", names: names("link") },
				// /h/.ssh/gone does not exist, so a lexical fold of the rest would land on /h/proj/.pi/x, which has a lane.
				"/h/proj/.pi/link": { type: "symlink", target: Buffer.from("/h/.ssh/gone/../../proj/.pi/x") },
			});
			expect(canUseProtectedLane("/h/proj/.pi/x", ctx())).toEqual({ allowed: true });
			expect(() => protectedTreeCheck("/h/proj/.pi", ctx(), fs)).toThrow(ProfileError);
			expect(() => protectedTreeCheck("/h/proj/.pi", ctx(), fs)).toThrow(
				/the symlink \/h\/proj\/\.pi\/link in an approved directory points to \/h\/\.ssh\/gone\/\.\.\/\.\.\/proj\/\.pi\/x, which cannot be resolved \(\/h\/\.ssh\/gone does not exist\)/,
			);
		},
	);

	it("refuses a dangling symlink whose target is missing in a directory with a lane", conformance, () => {
		const fs = treeFs({
			...dirs(["/", "/h", "/h/proj"]),
			"/h/proj/.pi": { type: "dir", names: names("link") },
			"/h/proj/.pi/link": { type: "symlink", target: Buffer.from("missing.json") },
		});
		expect(canUseProtectedLane("/h/proj/.pi/missing.json", ctx())).toEqual({ allowed: true });
		expect(() => protectedTreeCheck("/h/proj/.pi", ctx(), fs)).toThrow(
			/points to \/h\/proj\/\.pi\/missing\.json, which cannot be resolved \(\/h\/proj\/\.pi\/missing\.json does not exist\)/,
		);
	});

	it(
		"refuses a dangling symlink whose target ends in `/` or `/.` on a regular file, which fails with ENOTDIR",
		conformance,
		() => {
			for (const target of ["settings.json/", "settings.json/."]) {
				const fs = treeFs({
					...dirs(["/", "/h", "/h/proj"]),
					"/h/proj/.pi": { type: "dir", names: names("settings.json", "link") },
					"/h/proj/.pi/settings.json": { type: "file" },
					"/h/proj/.pi/link": { type: "symlink", target: Buffer.from(target) },
				});
				expect(canUseProtectedLane("/h/proj/.pi/settings.json", ctx())).toEqual({ allowed: true });
				expect(() => protectedTreeCheck("/h/proj/.pi", ctx(), fs)).toThrow(ProfileError);
				expect(() => protectedTreeCheck("/h/proj/.pi", ctx(), fs)).toThrow(
					/points to \/h\/proj\/\.pi\/settings\.json\/\.?, which cannot be resolved \(ENOTDIR: a component of it is not a directory\)/,
				);
			}
		},
	);

	it("refuses a symlink whose target goes through a symlink that cannot be read", conformance, () => {
		const fs = treeFs({
			...dirs(["/", "/h", "/h/proj"]),
			"/h/proj/.pi": { type: "dir", names: names("link") },
			"/h/proj/.pi/link": { type: "symlink", target: Buffer.from("../hop/x") },
			"/h/proj/hop": { type: "symlink", target: Buffer.from("/h/proj/.pi") },
		});
		const unreadable: ProtectedTreeFs = {
			...fs,
			readlink: (path) => {
				if (path === "/h/proj/hop") throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
				return fs.readlink(path);
			},
		};
		expect(() => protectedTreeCheck("/h/proj/.pi", ctx(), unreadable)).toThrow(ProfileError);
		expect(() => protectedTreeCheck("/h/proj/.pi", ctx(), unreadable)).toThrow(
			/points to \/h\/proj\/\.pi\/\.\.\/hop\/x, which cannot be resolved \(EACCES: permission denied\)/,
		);
	});

	it("refuses a symlink whose own readlink fails", conformance, () => {
		const fs = treeFs({
			...dirs(["/", "/h", "/h/proj"]),
			"/h/proj/.pi": { type: "dir", names: names("link") },
			"/h/proj/.pi/link": { type: "symlink", target: Buffer.from("settings.json") },
		});
		const unreadable: ProtectedTreeFs = {
			...fs,
			readlink: () => {
				throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
			},
		};
		expect(() => protectedTreeCheck("/h/proj/.pi", ctx(), unreadable)).toThrow(
			/the symlink \/h\/proj\/\.pi\/link in an approved directory cannot be read \(EIO: i\/o error\)/,
		);
	});
});

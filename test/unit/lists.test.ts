// One test per list entry (docs/plan.md P2a `paths/lists.ts`): each entry lands where its list says, for a context
// with a fixed home, and each read pattern matches its example name.
import { describe, expect, it } from "vitest";
import {
	APP_DATA_LINUX,
	APP_DATA_MACOS,
	appData,
	BROWSER_PROFILES,
	GIT_DIR_NAMES,
	HOME_WRITE_LANE,
	HOME_WRITE_NO_LANE,
	hasGlob,
	homeWriteLane,
	homeWriteNoLane,
	type ListContext,
	matchesReadPattern,
	pathProblems,
	READ_LIST_HOME,
	READ_PATTERNS,
	readList,
	SHARED_TMP,
	SHELL_HISTORIES,
	sandboxPaths,
	trimTrailingSlashes,
	WORKING_TREE_NAMES,
	within,
	withinDeny,
} from "../../src/paths/lists.ts";

const home = "/home/u";
const ctx = (over: Partial<ListContext> = {}): ListContext => ({
	home,
	platform: "linux",
	stateDir: `${home}/.local/state/ikeda`,
	piAgentDir: `${home}/.pi/agent`,
	env: { PATH: "/usr/bin:/home/u/bin:relative/bin", XDG_RUNTIME_DIR: "/run/user/1000" },
	piTmpDir: "/var/tmp/ikeda-1000/pi.x",
	piTmpRoot: "/var/tmp/ikeda-1000",
	uid: 1000,
	...over,
});

describe("the read list", () => {
	const list = readList(ctx());
	it.each([...READ_LIST_HOME])("denies ~/%s", (entry) => expect(list).toContain(`${home}/${entry}`));
	it.each([...BROWSER_PROFILES])("denies the browser profile ~/%s", (entry) =>
		expect(list).toContain(`${home}/${entry}`),
	);
	it.each([...SHELL_HISTORIES])("denies the history ~/%s", (entry) => expect(list).toContain(`${home}/${entry}`));
	it("denies pi's whole agent directory, models.json and settings included", () =>
		expect(list).toContain(`${home}/.pi/agent`));
	it.each([".config/pnpm", ".config/uv", ".config/go"])("denies the tool configuration ~/%s", (entry) =>
		expect(list).toContain(`${home}/${entry}`),
	);
	it("denies pnpm's macos configuration directory", () =>
		expect(readList(ctx({ platform: "darwin" }))).toContain(`${home}/Library/Preferences/pnpm`));
	it.each([...SHARED_TMP])("denies the shared %s", (entry) => expect(list).toContain(entry));
	it("denies ikeda's state and config directories", () => {
		expect(list).toContain(`${home}/.local/state/ikeda`);
		expect(list).toContain(`${home}/.config/ikeda`);
	});
	it("denies the linux XDG_RUNTIME_DIR, or /run/user/<uid> when unset", () => {
		expect(list).toContain("/run/user/1000");
		expect(readList(ctx({ env: {}, uid: 42 }))).toContain("/run/user/42");
	});
	it("denies pi's temp directory, where srt writes its CA key", () => {
		expect(list).toContain("/var/tmp/ikeda-1000/pi.x");
	});
	it("denies the launcher's per-user temp root, which holds every pi's temp directory", () => {
		expect(list).toContain("/var/tmp/ikeda-1000");
	});
	it("denies the macos per-user temp and cache directories", () => {
		const mac = readList(ctx({ platform: "darwin", env: { TMPDIR: "/var/folders/ab/cd/T/" } }));
		expect(mac).toContain("/var/folders/ab/cd/T");
		expect(mac).toContain("/var/folders/ab/cd/C");
		expect(mac).not.toContain("/run/user/1000");
	});
	it("holds no glob character", () => expect(list.filter(hasGlob)).toEqual([]));
});

describe("app data", () => {
	it.each([...APP_DATA_LINUX])("denies ~/%s on linux", (entry) =>
		expect(appData(ctx(), []).deny).toContain(`${home}/${entry}`),
	);
	it.each([...APP_DATA_MACOS])("denies ~/%s on macos", (entry) =>
		expect(appData(ctx({ platform: "darwin" }), []).deny).toContain(`${home}/${entry}`),
	);
	it("re-allows appDataAllow entries inside a denied tree, and nothing outside one", () => {
		const { allow } = appData(ctx(), ["~/.config/Code/User/globalStorage/ext", "~/.config/other", "~/.config/Slack"]);
		expect(allow).toEqual([`${home}/.config/Code/User/globalStorage/ext`]);
	});
	it("never re-allows a whole denied tree written with a trailing slash", { tags: ["conformance"] }, () => {
		const { allow } = appData(ctx(), [
			"~/.config/Slack/",
			"~/.config/Slack//",
			"~/.config/Code/User/globalStorage/ext/",
		]);
		expect(allow).toEqual([`${home}/.config/Code/User/globalStorage/ext`]);
	});
});

describe("path containment", () => {
	it("drops trailing slashes but keeps /", () => {
		expect(["/h/ikeda/", "/h/ikeda///", "/h/ikeda", "/", "///", ""].map(trimTrailingSlashes)).toEqual([
			"/h/ikeda",
			"/h/ikeda",
			"/h/ikeda",
			"/",
			"/",
			"",
		]);
	});
	it("treats a root or path with trailing slashes as the same directory", { tags: ["conformance"] }, () => {
		expect(within("/h/ikeda/src/fs/addon", "/h/ikeda/")).toBe(true);
		expect(within("/h/ikeda/", "/h/ikeda")).toBe(true);
		expect(within("/h/ikeda", "/h/ikeda///")).toBe(true);
		expect(within("/h/ikedax", "/h/ikeda/")).toBe(false);
		expect(within("/h", "/")).toBe(true);
	});
	it("folds case for a deny check only on a case-insensitive volume", () => {
		expect(withinDeny("/h/repo/AGENTS.md", "/h/REPO/", true)).toBe(true);
		expect(withinDeny("/h/repo/AGENTS.md", "/h/REPO", false)).toBe(false);
	});
});

describe("the home write lists", () => {
	const lane = homeWriteLane(ctx());
	it.each([...HOME_WRITE_LANE])("puts ~/%s in the human lane", (entry) => expect(lane).toContain(`${home}/${entry}`));
	it("refuses every relative PATH entry, empty and . included, naming it", { tags: ["conformance"] }, () => {
		expect(pathProblems({ PATH: "/usr/bin:/bin" })).toEqual([]);
		for (const [PATH, entry] of [
			["/usr/bin::/bin", '""'],
			["/usr/bin:", '""'],
			[":/usr/bin", '""'],
			["/usr/bin:.", '"."'],
			["./:/bin", '"./"'],
			["/bin:tools/bin", '"tools/bin"'],
			["node_modules/.bin:/bin", '"node_modules/.bin"'],
		])
			expect(pathProblems({ PATH })[0]).toContain(`PATH holds the relative entry ${entry}`);
	});
	it("puts every absolute PATH directory in the human lane, and skips relative ones", () => {
		expect(lane).toContain("/usr/bin");
		expect(lane).toContain("/home/u/bin");
		expect(lane.some((path) => path.includes("relative"))).toBe(false);
	});
	const noLane = homeWriteNoLane(ctx(), ["/home/u/.secrets/gh-token"]);
	it.each([...HOME_WRITE_NO_LANE])("puts ~/%s in the no-lane list", (entry) =>
		expect(noLane).toContain(`${home}/${entry}`),
	);
	it("puts ~/.rustup in the no-lane list, so no toolchain is installed on the host", () =>
		expect(noLane).toContain(`${home}/.rustup`));
	it("puts pi's agent directory, credential files, and ikeda's directories in the no-lane list", () => {
		expect(noLane).toEqual(
			expect.arrayContaining([
				`${home}/.pi/agent`,
				"/home/u/.secrets/gh-token",
				`${home}/.local/state/ikeda`,
				`${home}/.config/ikeda`,
			]),
		);
	});
	it("puts the launcher's per-user temp root in the no-lane list, so no widening reaches it", () =>
		expect(noLane).toContain("/var/tmp/ikeda-1000"));
});

describe("the at-any-depth names", () => {
	it.each([...WORKING_TREE_NAMES])("lists %s as a working-tree name", (name) => {
		expect(WORKING_TREE_NAMES).toContain(name);
		expect(hasGlob(name)).toBe(false);
	});
	it.each([...GIT_DIR_NAMES])("lists %s inside a git directory", (name) => expect(GIT_DIR_NAMES).toContain(name));
});

describe("the read patterns", () => {
	const examples: Record<(typeof READ_PATTERNS)[number], string> = {
		".env": ".env",
		".env.local": ".env.local",
		".env.*.local": ".env.production.local",
		"*.p12": "client.p12",
		"*.pfx": "client.pfx",
		"id_rsa*": "id_rsa.pub",
		"id_ed25519*": "id_ed25519",
		"*.tfstate": "terraform.tfstate",
		"*.tfstate.backup": "terraform.tfstate.backup",
		"service-account*.json": "service-account-ci.json",
	};
	it.each([...READ_PATTERNS])("matches %s", (pattern) => expect(matchesReadPattern(examples[pattern])).toBe(true));
	it.each(["id_rsa.example", ".env.sample", "service-account.json.template"])("exempts %s", (name) =>
		expect(matchesReadPattern(name)).toBe(false),
	);
	it.each([".envrc", "env", "README.md", "id_rs", ".env.local.bak"])("does not match %s", (name) =>
		expect(matchesReadPattern(name)).toBe(false),
	);
});

describe("the sandbox root", () => {
	it("puts the session temp directory, caches, and state under ~/.ikeda-sandbox", () => {
		expect(sandboxPaths(home, "s1")).toEqual({
			root: `${home}/.ikeda-sandbox`,
			sessionTmp: `${home}/.ikeda-sandbox/sessions/s1/tmp`,
			userCache: `${home}/.ikeda-sandbox/toolchains`,
			userState: `${home}/.ikeda-sandbox/state`,
			sessions: `${home}/.ikeda-sandbox/sessions`,
			sessionDir: `${home}/.ikeda-sandbox/sessions/s1`,
			anchors: `${home}/.ikeda-sandbox/anchor`,
			anchor: `${home}/.ikeda-sandbox/anchor/s1`,
			markers: `${home}/.ikeda-sandbox/markers`,
			markerDir: `${home}/.ikeda-sandbox/markers/s1`,
			scripts: `${home}/.ikeda-sandbox/scripts`,
		});
	});
});

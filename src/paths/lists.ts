// The protected-path lists as data (docs/plan.md P2a "The read list", "The home write list", and P3a's at-any-depth
// names; docs/design.md "Protected paths and the post-command scan"). Every entry here has its own test. Paths are
// relative to the home directory unless they start with `/`. Functions below turn them into absolute paths for one
// context. Nothing here touches the disk.
import { posix } from "node:path";

/** The sandbox root and the directories under it (docs/plan.md "Conventions", Paths). */
export interface SandboxPaths {
	root: string;
	sessionTmp: string;
	userCache: string;
	userState: string;
	/** Every session's directory lives here. Read-denied, with this session's own re-allowed. */
	sessions: string;
	sessionDir: string;
	/**
	 * An empty directory outside every writable root that pi's process changes into at startup, because srt anchors
	 * its mandatory denies and their placeholders at `process.cwd()` (srt dist/sandbox/linux-sandbox-utils.js:319).
	 * Outside every writable root srt makes no placeholder there (:2289).
	 */
	anchor: string;
	/** Where every session's anchor lives. */
	anchors: string;
	/**
	 * Where every session's macos command markers live (`sandbox/macos-reaper.ts`): readable, and writable by no profile,
	 * so no sandboxed process can remove the files the host finds its processes by.
	 */
	markers: string;
	/** This session's marker directory. */
	markerDir: string;
	/**
	 * Where every session's judged scripts' pinned copies live (`sandbox/escalate.ts` `writePinnedScript`): readable,
	 * write-denied in every profile (`DenyContext.scripts`), and with no human lane.
	 */
	scripts: string;
}

export const SANDBOX_ROOT = ".ikeda-sandbox";

export function sandboxPaths(home: string, sessionId: string): SandboxPaths {
	const root = posix.join(home, SANDBOX_ROOT);
	const sessions = posix.join(root, "sessions");
	const sessionDir = posix.join(sessions, sessionId);
	return {
		root,
		sessionTmp: posix.join(sessionDir, "tmp"),
		userCache: posix.join(root, "toolchains"),
		userState: posix.join(root, "state"),
		sessions,
		sessionDir,
		anchors: posix.join(root, "anchor"),
		anchor: posix.join(root, "anchor", sessionId),
		markers: posix.join(root, "markers"),
		markerDir: posix.join(root, "markers", sessionId),
		scripts: posix.join(root, "scripts"),
	};
}

/** Credential stores and secrets, both platforms. */
export const READ_LIST_HOME = [
	".ssh",
	".gnupg",
	".aws",
	".config/gcloud",
	".config/gh",
	".config/age",
	".config/sops",
	".git-credentials",
	".config/git/credentials",
	".netrc",
	".npmrc",
	".yarnrc",
	".pypirc",
	".cargo/credentials",
	".cargo/credentials.toml",
	".docker/config.json",
	".kube",
	".terraform.d",
	".terraformrc",
	".vault-token",
	".config/rclone",
	".config/op",
	// Package manager configuration that can hold registry tokens, and go's env file and telemetry (G-0.12 review).
	".config/pnpm",
	"Library/Preferences/pnpm",
	".config/uv",
	".config/go",
	".local/share/keyrings",
	"Library/Keychains",
	// Other agents' credential files.
	".claude/.credentials.json",
	".codex/auth.json",
] as const;

/** Browser profile directories (Chrome, Chromium, Firefox, Safari, Brave, Arc) on either platform. */
export const BROWSER_PROFILES = [
	".config/google-chrome",
	".config/chromium",
	".mozilla",
	".config/BraveSoftware",
	"Library/Safari",
	"Library/Application Support/Google/Chrome",
	"Library/Application Support/Chromium",
	"Library/Application Support/Firefox",
	"Library/Application Support/BraveSoftware",
	"Library/Application Support/Arc",
] as const;

/** Shell and REPL histories. */
export const SHELL_HISTORIES = [
	".bash_history",
	".zsh_history",
	".zhistory",
	".histfile",
	".sh_history",
	".local/share/fish/fish_history",
	".python_history",
	".node_repl_history",
	".psql_history",
	".mysql_history",
	".sqlite_history",
	".lesshst",
] as const;

/** App data trees, denied whole minus `appDataAllow`. */
export const APP_DATA_LINUX = [
	".config/Slack",
	".config/discord",
	".config/Code/User/globalStorage",
	".config/Cursor/User/globalStorage",
	".config/1Password",
	".config/Microsoft",
] as const;

export const APP_DATA_MACOS = [
	"Library/Application Support",
	"Library/Containers",
	"Library/Group Containers",
	"Library/Cookies",
] as const;

/** Shared temp directories, absolute. srt mounts no private /tmp (F-0.1). */
export const SHARED_TMP = ["/tmp", "/private/tmp"] as const;

/** The home write list with the human lane (P3b). */
export const HOME_WRITE_LANE = [
	".zshrc",
	".zshenv",
	".zprofile",
	".zlogin",
	".bashrc",
	".bash_profile",
	".profile",
	".config/fish",
	".config/environment.d",
	".config/systemd/user",
	".config/autostart",
	".local/share/applications",
	"Library/LaunchAgents",
	".gitconfig",
	".config/git",
	".npmrc",
	".yarnrc",
	".yarnrc.yml",
	".config/pip",
	// Python user site directories.
	".local/lib",
	"Library/Python",
	".docker/config.json",
	".npm",
	".cache",
	"Library/Caches",
] as const;

/** The home write list without a lane: `.ssh`, plus pi's agent directory, credential files, and ikeda's dirs. */
export const HOME_WRITE_NO_LANE = [".ssh", ".rustup"] as const;

/**
 * Files inside the shared toolchain caches (relative to `${userCache}`, see `CACHE_DIRS` in `sandbox/bash.ts`) that
 * change how a tool behaves or hold its credentials. The caches stay shared across sessions, these stay write-denied.
 */
export const CACHE_CONFIG = [
	"cargo/config.toml",
	"cargo/config",
	"cargo/credentials",
	"cargo/credentials.toml",
	"go/env",
	"npm/.npmrc",
	"npm/npmrc",
	"pnpm-store/.npmrc",
	"pnpm-store/rc",
	"pip/pip.conf",
	"xdg/pip/pip.conf",
	"gradle/gradle.properties",
	"gradle/init.gradle",
	"gradle/init.gradle.kts",
	"gradle/init.d",
] as const;

/**
 * Entries of `CACHE_CONFIG` made as links to another entry, relative to the link's directory. cargo warns on every run
 * when `config` and `config.toml` are both files, and not when one links to the other. srt binds a deny on a link at
 * its target, so the link itself can be replaced from inside the sandbox. The real files are therefore the legacy
 * names, which cargo uses whenever they exist (checked with cargo 1.100.0), and the `.toml` names are the links: a
 * replaced link is ignored.
 */
export const CACHE_LINKS = {
	"cargo/config.toml": "config",
	"cargo/credentials.toml": "credentials",
} as const;

/** Names in working trees at any depth (P3a's list). Denied when they exist, never stubbed when absent. */
export const WORKING_TREE_NAMES = [
	".husky",
	".pre-commit-config.yaml",
	"lefthook.yml",
	".lefthook.yml",
	".envrc",
	".npmrc",
	".yarnrc",
	".yarnrc.yml",
	".vscode",
	".idea",
	".devcontainer",
	".exrc",
	".nvim.lua",
	"mise.toml",
	".mise.toml",
	".pi",
	".ikeda",
	".claude",
	".agents",
	".codex",
	".cursor",
	".opencode",
	"AGENTS.md",
	"CLAUDE.md",
	".mcp.json",
	// srt's own mandatory names (srt dist/sandbox/sandbox-utils.js:12), which srt found only under its anchor.
	".gitconfig",
	".gitmodules",
	".bashrc",
	".bash_profile",
	".zshrc",
	".zprofile",
	".profile",
	".ripgreprc",
] as const;

/** Entries inside a git directory (a directory holding HEAD, objects, and refs) that are denied when they exist. */
export const GIT_DIR_NAMES = ["hooks", "config.worktree", "commondir"] as const;
/** Entries inside each `worktrees/<name>` and `modules/<name>` of a git directory. */
export const GIT_WORKTREE_NAMES = ["config.worktree", "commondir", "gitdir"] as const;
export const GIT_MODULE_NAMES = ["hooks", "config"] as const;

/** Directories the at-any-depth search does not enter (P3a prunes the same). */
export const PRUNED_DIRS = ["node_modules"] as const;

/**
 * The read patterns from the home directory, as name tests. Each is the final component's pattern: `~/**\/.env`
 * matches a file named `.env` at any depth. Names ending in an exempt suffix never match.
 */
export const READ_PATTERNS = [
	".env",
	".env.local",
	".env.*.local",
	"*.p12",
	"*.pfx",
	"id_rsa*",
	"id_ed25519*",
	"*.tfstate",
	"*.tfstate.backup",
	"service-account*.json",
] as const;

export const EXEMPT_SUFFIXES = [".example", ".sample", ".template"] as const;

const patternRegex = (pattern: string): RegExp =>
	new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`, "s");

const PATTERN_REGEXES = READ_PATTERNS.map(patternRegex);

/**
 * Whether a file name matches a read pattern and is not exempt. With `caseInsensitive` the name is compared in lower
 * case, as a case-insensitive volume (macos's default APFS) resolves it: `.ENV` opens `.env` there. Every read pattern
 * and exempt suffix is lower case.
 */
export function matchesReadPattern(name: string, caseInsensitive = false): boolean {
	const folded = caseInsensitive ? name.toLowerCase() : name;
	if (EXEMPT_SUFFIXES.some((suffix) => folded.endsWith(suffix))) return false;
	return PATTERN_REGEXES.some((regex) => regex.test(folded));
}

/** The characters srt treats as a glob. A path holding one would make srt walk its base at every wrap (G-0.13). */
export const GLOB_CHARS = /[*?[\]{}]/;

export const hasGlob = (path: string): boolean => GLOB_CHARS.test(path);

export interface ListContext {
	home: string;
	platform: string;
	/** ikeda's state directory. */
	stateDir: string;
	/** pi's agent directory (`~/.pi/agent` unless pi was told otherwise). */
	piAgentDir: string;
	/** pi's own environment, for `XDG_RUNTIME_DIR`, `PATH`, and the macos per-user directories. */
	env: Readonly<Record<string, string | undefined>>;
	/** pi's temp directory, where srt writes its TLS CA key (srt dist/sandbox/mitm-ca.js:421). */
	piTmpDir: string;
	/** The launcher's per-user root of every pi's temp directory (`paths/state.ts` `piTmpRoot`). */
	piTmpRoot: string;
	uid: number;
}

const inHome = (ctx: ListContext, path: string): string =>
	path.startsWith("/") ? posix.normalize(path) : posix.join(ctx.home, path);

export const ikedaConfigDir = (home: string): string => posix.join(home, ".config/ikeda");

/** The macos per-user temp and cache directories, derived from pi's temp directory (`.../T`, sibling `.../C`). */
function darwinUserDirs(ctx: ListContext): string[] {
	if (ctx.platform !== "darwin") return [];
	const tmp = ctx.env.TMPDIR ?? "";
	if (!/^\/(private\/)?var\/folders\//.test(tmp)) return [];
	const temp = posix.normalize(tmp).replace(/\/+$/, "");
	return [temp, posix.join(posix.dirname(temp), "C")];
}

/** The read list for this context, absolute, before the index adds pattern matches. */
export function readList(ctx: ListContext): string[] {
	const runtime = ctx.platform === "linux" ? [ctx.env.XDG_RUNTIME_DIR ?? `/run/user/${ctx.uid}`] : [];
	return unique([
		...READ_LIST_HOME.map((path) => inHome(ctx, path)),
		...BROWSER_PROFILES.map((path) => inHome(ctx, path)),
		...SHELL_HISTORIES.map((path) => inHome(ctx, path)),
		// The whole agent directory: auth.json and sessions, and models.json, which can hold provider keys.
		ctx.piAgentDir,
		ctx.stateDir,
		ikedaConfigDir(ctx.home),
		...SHARED_TMP,
		...darwinUserDirs(ctx),
		...runtime,
		posix.normalize(ctx.piTmpRoot),
		posix.normalize(ctx.piTmpDir),
	]);
}

/** The app data trees to deny and the `appDataAllow` paths re-allowed inside them. */
export function appData(ctx: ListContext, appDataAllow: readonly string[]): { deny: string[]; allow: string[] } {
	const trees = (ctx.platform === "darwin" ? APP_DATA_MACOS : APP_DATA_LINUX).map((path) => inHome(ctx, path));
	const allow = appDataAllow
		.map((path) => trimTrailingSlashes(path.startsWith("~/") ? posix.join(ctx.home, path.slice(2)) : inHome(ctx, path)))
		.filter((path) => trees.some((tree) => within(path, tree) && path !== tree));
	return { deny: trees, allow: unique(allow) };
}

/** Absolute directories on pi's `PATH`. Relative entries close startup (`pathProblems`). */
export const pathDirectories = (env: Readonly<Record<string, string | undefined>>): string[] =>
	unique(
		(env.PATH ?? "")
			.split(":")
			.filter((dir) => dir.startsWith("/"))
			.map((dir) => posix.normalize(dir)),
	);

/**
 * A relative `PATH` entry (an empty one and `.` included) names a directory under whatever directory a host process
 * runs in, so a file the sandbox writes anywhere in the project could run on the host. The session closes at startup
 * instead, naming each entry.
 */
export function pathProblems(env: Readonly<Record<string, string | undefined>>): string[] {
	if (env.PATH === undefined) return [];
	return unique(env.PATH.split(":").filter((entry) => !entry.startsWith("/"))).map(
		(entry) =>
			`PATH holds the relative entry ${JSON.stringify(entry)}, which would let a file written in the project run on ` +
			"the host. Remove it from PATH and start again.",
	);
}

/** The home write list with a human lane, absolute, `PATH` directories included. */
export function homeWriteLane(ctx: ListContext): string[] {
	return unique([...HOME_WRITE_LANE.map((path) => inHome(ctx, path)), ...pathDirectories(ctx.env)]);
}

/** The write list with no lane: `.ssh`, `.rustup` (a `rust-toolchain.toml` would install there), pi's agent directory, every `{ file }` credential, ikeda's state, config, and the launcher's temp root. */
export function homeWriteNoLane(ctx: ListContext, credentialFiles: readonly string[]): string[] {
	return unique([
		...HOME_WRITE_NO_LANE.map((path) => inHome(ctx, path)),
		ctx.piAgentDir,
		...credentialFiles,
		ctx.stateDir,
		ikedaConfigDir(ctx.home),
		posix.normalize(ctx.piTmpRoot),
	]);
}

/** A path without its trailing slashes, `/` kept: `/h/ikeda/` and `/h/ikeda` name one directory. */
export const trimTrailingSlashes = (path: string): string =>
	path.length > 1 && path.endsWith("/") ? path.replace(/\/+$/, "") || "/" : path;

/** A policy entry as a path: `~` and `~/` expand to the home directory, then normalized with no trailing slash. */
export const expandPath = (home: string, path: string): string =>
	trimTrailingSlashes(
		path === "~" ? home : path.startsWith("~/") ? posix.join(home, path.slice(2)) : posix.normalize(path),
	);

/** Whether `path` is `root` or lies under it. A trailing slash on either side changes nothing. */
export function within(path: string, root: string): boolean {
	const inner = trimTrailingSlashes(path);
	const outer = trimTrailingSlashes(root);
	return inner === outer || inner.startsWith(outer === "/" ? "/" : `${outer}/`);
}

/**
 * `within` for a check that only denies more when it matches: a deny list, the writable roots a deny is kept under, a
 * widening's overlap with the write list. On a case-insensitive volume a path in any case names the same file, so both
 * sides are compared in lower case. An allow list matched this way would widen.
 */
export const withinDeny = (path: string, deny: string, caseInsensitive: boolean): boolean =>
	caseInsensitive ? within(path.toLowerCase(), deny.toLowerCase()) : within(path, deny);

export const unique = (paths: readonly string[]): string[] => [...new Set(paths)];

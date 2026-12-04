// The concrete deny lists handed to srt at each wrap (docs/plan.md P2a `paths/denies.ts`). Every entry is an absolute
// path with no glob character, because srt expands a glob with a walk of its base at every wrap (G-0.13).
//
// Read denies: the read list, the app data trees, the index's pattern matches and unlistable directories, the user's
// and project's `denyRead`, srt's TLS CA directory, and the home directories srt would otherwise bind writable as a
// convenience (srt drops `~/.npm/_logs` and `~/.claude/debug` from its default write set when a `denyRead` names them,
// srt dist/sandbox/sandbox-utils.js:548). Only paths that exist are passed: an absent read deny protects nothing and
// would make srt create a mount point on the host.
//
// Write denies: the home write lists, the existing at-any-depth protected names, the user's and project's `denyWrite`,
// and `/tmp/claude` (srt always binds it writable when it exists, "never left out", srt dist/sandbox/sandbox-utils.js:533).
// Only paths inside a writable root matter, since srt already makes everything else read-only. An absent path is passed
// only inside a git directory (an absent `hooks`): srt's placeholder for any other would sit in the working tree or
// the home directory for as long as any sandbox runs, the file worker's included (G-0.13 review, P2b review). P3a's
// scan catches a new protected file instead.
//
// Also: other sessions' directories (read), the configuration inside the shared toolchain caches (`CACHE_CONFIG`),
// ikeda's `gh` shim directory and the modules it imports (write, in every profile whenever they exist, `broker/gh.ts`), its macos openat addon directory (write, `fs/macos-openat.ts`),
// the macos command markers (write, on macos in every profile, `sandbox/macos-reaper.ts`), the macos host python3's runtime tree (write, the same way), and every git
// directory's hooks (absent included), which srt used to deny at its anchor (`sandbox/prewrap.ts`). From P3a each repository's `config` is
// writable by foreground commands, whose changes the post-command scan checks against `git/config-allow.ts`, and
// `gitConfigs` lists them for the background profile, which keeps them read-only (`sandbox/profiles.ts`).
import { posix } from "node:path";
import type { WalkResult } from "./index.ts";
import {
	appData,
	CACHE_CONFIG,
	expandPath,
	hasGlob,
	homeWriteLane,
	homeWriteNoLane,
	type ListContext,
	readList,
	type SandboxPaths,
	unique,
	within,
	withinDeny,
} from "./lists.ts";

export const SRT_CONVENIENCE_DIRS = [".npm/_logs", ".claude/debug"] as const;
export const SRT_SHARED_TMP = ["/tmp/claude", "/private/tmp/claude"] as const;

export interface DenyContext {
	lists: ListContext;
	writableRoots: readonly string[];
	appDataAllow: readonly string[];
	denyRead: readonly string[];
	denyWrite: readonly string[];
	credentialFiles: readonly string[];
	/** srt's ephemeral CA directory, when srt made one. */
	caDir: string | undefined;
	index: WalkResult;
	/** Whether something is at a path (lstat, a dangling symlink counts). */
	exists: (path: string) => boolean;
	sandbox: SandboxPaths;
	/**
	 * Git directories whose `hooks` are denied whether or not they exist, and whose existing `config` the background
	 * profile denies: the project's own and every one the index found. srt denied these at its anchor, which is no
	 * longer the project (`SandboxPaths.anchor`).
	 */
	gitDirs: readonly string[];
	/**
	 * ikeda's macos openat addon directory (`src/fs/addon`, canonical), whose binary and hashes.json the file worker
	 * loads on the host. A write list entry in every profile, so it stays write-denied when the ikeda checkout itself
	 * is the writable project, and no widening can reach it.
	 */
	addonDir: string;
	/**
	 * ikeda's `gh` shim directory (`src/broker/shim`, first on every bash command's PATH) and every module the shim
	 * imports (`src/git/config-allow.ts`), as named and canonical (`broker/gh.ts` `GH_SHIM_PATHS`). Write list entries,
	 * so no widening can reach them, and write-denied in every profile whenever they exist, whatever the writable roots
	 * are, like `scripts`: no sandboxed process can change the code the shim runs when the ikeda checkout itself is the
	 * writable project, or when a writable root names the `gh` executable itself.
	 */
	ghShimPaths: readonly string[];
	/**
	 * ikeda's macos command marker directory for every session (`SandboxPaths.markers`, canonical), whose files the
	 * host's reaper finds each command's processes by (`sandbox/macos-reaper.ts`). A write-list entry everywhere, and
	 * on macos write-denied in every profile whether or not a writable root covers it, so no sandboxed process can
	 * remove or replace a marker file.
	 */
	markers: string;
	/**
	 * The macos host python3's runtime tree (`sandbox/macos-reaper.ts` `PythonRuntime.tree`, canonical), which the reaper,
	 * the liveness listing, and the canary run unsandboxed or as the probe. A write-list entry, so no widening can
	 * reach it, and on macos write-denied in every profile like the markers. Undefined off macos or without a python3.
	 */
	pythonTree: string | undefined;
	/**
	 * The judged scripts' pinned copies directory (`SandboxPaths.scripts`), as named and canonical. Write-denied in every
	 * profile whenever it exists, whatever the writable roots are, so no command can replace a pinned copy between its
	 * check and its run (a root spelled `~/.ikeda-sandbox/**`, which srt reads as the directory, covers it too).
	 */
	scripts: readonly string[];
}

export interface Denies {
	denyRead: string[];
	allowRead: string[];
	denyWrite: string[];
	/**
	 * Every write-list entry before the filter to the writable roots: what a widening may never be, hold, or lie in.
	 */
	writeList: string[];
	/** Every existing git directory's `config` under the writable roots, read-only to the background profile only. */
	gitConfigs: string[];
}

export class GlobInListError extends Error {}

/** Throws when any entry would make srt walk a directory at every wrap. */
export function assertNoGlobs(lists: Record<string, readonly string[]>): void {
	for (const [name, paths] of Object.entries(lists)) {
		const globbed = paths.filter(hasGlob);
		if (globbed.length > 0)
			throw new GlobInListError(
				`${name} holds glob characters, which srt would expand at every wrap: ${globbed.join(", ")}`,
			);
	}
}

export function computeDenies(ctx: DenyContext): Denies {
	const { home } = ctx.lists;
	const policyRead = ctx.denyRead.map((path) => expandPath(home, path));
	const policyWrite = ctx.denyWrite.map((path) => expandPath(home, path));
	assertNoGlobs({ denyRead: policyRead, denyWrite: policyWrite, appDataAllow: [...ctx.appDataAllow] });

	const apps = appData(ctx.lists, ctx.appDataAllow);
	const readCandidates = unique([
		...readList(ctx.lists),
		...apps.deny,
		...ctx.credentialFiles,
		...ctx.index.secrets,
		...ctx.index.unlistable,
		...policyRead,
		...(ctx.caDir ? [ctx.caDir] : []),
		...SRT_CONVENIENCE_DIRS.map((dir) => posix.join(home, dir)),
		// Other sessions' temp directories. This session's own is re-allowed below.
		ctx.sandbox.sessions,
	]);
	// On macos a deny is a Seatbelt rule and never a placeholder on the host, so srt's convenience directories are
	// read-denied whether or not they exist: srt then leaves them out of its default writes (srt
	// dist/sandbox/sandbox-utils.js:548), where absent they would stay creatable and writable.
	const darwin = ctx.lists.platform === "darwin";
	const convenience = new Set<string>(SRT_CONVENIENCE_DIRS.map((dir) => posix.join(home, dir)));
	// A read deny that is an ancestor of a writable root would hide the root's parents only, since srt binds the
	// root back over its tmpfs (srt dist/sandbox/linux-sandbox-utils.js:1600). That is intended for /tmp.
	const denyRead = readCandidates.filter((path) => ctx.exists(path) || (darwin && convenience.has(path)));
	// This session's own temp directory is a writable root, which srt binds back writable over the tmpfs it mounts on
	// the denied sessions directory on linux. Re-allowing it as a read would bind it read-only over that. On macos a
	// writable root under a read deny stays unreadable (Seatbelt has no bind), so there it is re-allowed for reads.
	const allowRead = [...apps.allow.filter(ctx.exists), ...(darwin ? [ctx.sandbox.sessionTmp] : [])];

	// A root is written as configured, a protected name as the walk found it on disk. On macos's case-insensitive volume
	// `/h/REPO` is the directory `/h/repo`, so the comparison folds case there: it only keeps more denies.
	const caseInsensitive = darwin;
	const underWritable = (path: string) => ctx.writableRoots.some((root) => withinDeny(path, root, caseInsensitive));
	const writeList = unique([
		...homeWriteLane(ctx.lists),
		...homeWriteNoLane(ctx.lists, ctx.credentialFiles),
		ctx.addonDir,
		...ctx.ghShimPaths,
		ctx.markers,
		...(ctx.pythonTree ? [ctx.pythonTree] : []),
		...policyWrite,
		...CACHE_CONFIG.map((path) => posix.join(ctx.sandbox.userCache, path)),
	]);
	const gitDirs = unique([...ctx.gitDirs, ...ctx.index.gitDirs]);
	// An absent deny makes srt place a placeholder at the path, which stays until no sandbox runs, so for the whole
	// session while the file worker lives. Only placeholders inside a git directory, which git ignores, are acceptable:
	// an absent `hooks` there is still denied, since a command must not create it. Every other absent write deny is
	// left to P3a's scan (and the file worker's own check, which refuses it for file tools).
	const inGitDir = (path: string) =>
		path.split("/").includes(".git") || gitDirs.some((dir) => within(path, dir) && path !== dir);
	const writeAnyway = unique([...writeList, ...gitDirs.map((dir) => posix.join(dir, "hooks"))])
		.filter(underWritable)
		.filter((path) => ctx.exists(path) || inGitDir(path));
	const denyWrite = unique([
		...writeAnyway,
		...ctx.index.protectedNames.filter((path) => underWritable(path) && ctx.exists(path)),
		// srt always allows writes to these, and on macos an absent one could be created, so there it is denied anyway.
		...SRT_SHARED_TMP.filter((path) => darwin || ctx.exists(path)),
		// A Seatbelt deny leaves no placeholder, so on macos the markers and the host python3 are denied wherever they are.
		...(darwin ? [ctx.markers, ...(ctx.pythonTree ? [ctx.pythonTree] : [])] : []),
		...ctx.scripts.filter((path) => ctx.exists(path)),
		...ctx.ghShimPaths.filter((path) => ctx.exists(path)),
	]);
	const gitConfigs = unique([...ctx.index.gitConfigs, ...gitDirs.map((dir) => posix.join(dir, "config"))]).filter(
		(path) => underWritable(path) && ctx.exists(path),
	);
	const result = { denyRead, allowRead, denyWrite, gitConfigs };
	assertNoGlobs(result);
	return { ...result, writeList };
}

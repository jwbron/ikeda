// The sandbox profiles (docs/plan.md P2a `sandbox/profiles.ts`, design "Shell commands inside srt"). Pure: each takes
// a context whose lists were already computed (`paths/denies.ts`) and returns the profile one wrap uses. srt's per-wrap
// configuration replaces its settings field by field, so a profile always carries every list (G-0.6 review).
//
// On linux srt always adds the pid namespace and die-with-parent, which `sandbox/srt.ts` asserts at startup. Every
// profile leaves `allowAllUnixSockets` false and `enableWeakerNestedSandbox` off, which are session settings in srt and
// are fixed in `sandbox/srt.ts`. `allowLocalBinding` is ignored on linux (G-0.15) and stays off on macos until the human
// decides loopback parity.
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { isProtectedWritePath, type ProtectedContext } from "../paths/gitdirs.ts";
import { expandPath, hasGlob, trimTrailingSlashes, unique, within, withinDeny } from "../paths/lists.ts";
import type { MarkerReads } from "./cleanup.ts";

export type ProfileKind = "narrow" | "background" | "widened" | "protected";

export interface Profile {
	kind: ProfileKind;
	allowWrite: string[];
	denyWrite: string[];
	denyRead: string[];
	allowRead: string[];
	allowedDomains: string[];
	/**
	 * The policy's denied hosts, on every wrap so no wrap names an empty list. srt 0.0.83's proxy checks only the
	 * session's list, which `SrtBackend.start` sets from the same policy.
	 */
	deniedDomains: string[];
}

export interface ProfileContext {
	home: string;
	/** The writable roots, from `writableRoots`. */
	roots: string[];
	denyRead: string[];
	allowRead: string[];
	denyWrite: string[];
	allowedDomains: string[];
	deniedDomains: string[];
	/**
	 * Every existing `.git/config` under the writable roots, denied to the background and widened profiles: background
	 * processes run between scans, and the post-command scan checks a narrow command's change (P3a).
	 */
	gitConfigs: string[];
	/** Every write-list entry and ikeda's own directories, from `computeDenies`: what a widening may not overlap. */
	writeList: string[];
	/** Whether the volume resolves names case-insensitively (macos), where `~/.CONFIG/git` is `~/.config/git`. */
	caseInsensitive: boolean;
}

export interface RootsInput {
	home: string;
	/** The project root from the policy loader: the nearer of the git root and the workspace holding the launch dir. */
	projectRoot: string;
	/** Whether the project root is a git repository (it holds `.git`) or a workspace the policy names. */
	projectKind: "git" | "workspace" | "none";
	/** The common git directory when the project root is a linked worktree. */
	commonGitDir: string | undefined;
	/**
	 * Whether this process is a subagent, whose linked worktree's common git directory is never writable whole: only its
	 * `objects` and the subagent's own worktree record (`ownWorktreeRecord`) are, so it commits on its own detached HEAD
	 * and never writes the shared refs, `HEAD`, `packed-refs`, `index`, or another worktree's record, present or absent.
	 */
	isChild: boolean;
	/** A subagent's own record in its common git directory (`<commonGitDir>/worktrees/<name>`), when it is known. */
	ownWorktreeRecord: string | undefined;
	/**
	 * ikeda's sessions directory (`SandboxPaths.sessions`), as named and canonical. An `allowWrite` entry that is, holds,
	 * or lies in it is refused: no policy makes the sessions directory or another session's directory writable.
	 */
	sessionsDirs: readonly string[];
	/** An `allowWrite` entry's canonical path (symlinks resolved), compared with `sessionsDirs` beside its own spelling. */
	canonical: (path: string) => string;
	sessionTmp: string;
	userCache: string;
	userState: string;
	allowWrite: readonly string[];
	/** Whether the volume resolves names case-insensitively (macos), where `/USERS/u` is the home directory `/Users/u`. */
	caseInsensitive: boolean;
}

export class ProfileError extends Error {}

/**
 * A path a profile may never make writable: the root, the home directory, or an ancestor of it. A trailing slash
 * changes nothing, and with `caseInsensitive` neither does case.
 */
export const tooBroad = (path: string, home: string, caseInsensitive: boolean): boolean =>
	trimTrailingSlashes(path) === "/" || withinDeny(home, path, caseInsensitive);

/**
 * The writable roots: the project root when it is a git repository or a workspace, the common git directory of a
 * linked worktree (in a subagent only its `objects` and its own worktree record, `RootsInput.isChild`), the session
 * temp directory, the toolchain caches, the tool state, and `allowWrite`. The project root is never `/` or the home
 * directory: launched there, writes go through widening. Throws a ProfileError for an `allowWrite` entry that holds a
 * glob character (srt expands one, so no overlap check would see the paths it reaches), that is relative after `~/`
 * expansion (srt would resolve it against the working directory, so a `process.chdir` would change what it names), that
 * is too broad, that is, holds, or lies in ikeda's sessions directory, as named or canonical, or, in a writer subagent,
 * that overlaps its common git directory anywhere but at or inside `objects` or its own worktree record
 * (`childGitOverlaps`): an entry that is exactly `<commonGitDir>/objects` or `<commonGitDir>/worktrees/<own>`, or lies
 * inside one, is allowed.
 */
export function writableRoots(input: RootsInput): string[] {
	const ci = input.caseInsensitive;
	const projectRoot = trimTrailingSlashes(input.projectRoot);
	const commonGitDir = input.commonGitDir && trimTrailingSlashes(input.commonGitDir);
	const project = input.projectKind !== "none" && !tooBroad(projectRoot, input.home, ci) ? [projectRoot] : [];
	const common =
		commonGitDir && !tooBroad(commonGitDir, input.home, ci)
			? input.isChild
				? childGitRoots(commonGitDir, input.ownWorktreeRecord)
				: [commonGitDir]
			: [];
	const globbed = input.allowWrite.filter(hasGlob);
	if (globbed.length > 0) throw new ProfileError(`allowWrite may not hold a glob character: ${globbed.join(", ")}`);
	const extra = input.allowWrite.map((path) => expandPath(input.home, path));
	const relative = extra.filter((path) => !path.startsWith("/"));
	if (relative.length > 0) throw new ProfileError(`allowWrite paths must be absolute: ${relative.join(", ")}`);
	const broad = extra.filter((path) => tooBroad(path, input.home, ci));
	if (broad.length > 0) throw new ProfileError(`allowWrite may not name / or the home directory: ${broad.join(", ")}`);
	const sessions = input.sessionsDirs.map((path) => trimTrailingSlashes(path));
	const inSessions = extra.filter((path) =>
		unique([path, input.canonical(path)]).some((spelling) => overlapsWriteList(spelling, sessions, ci) !== undefined),
	);
	if (inSessions.length > 0)
		throw new ProfileError(
			`allowWrite may not name, hold, or lie in ikeda's sessions directory ${sessions[0] ?? ""}: ${inSessions.join(", ")}`,
		);
	if (input.isChild && commonGitDir) {
		const inGit = extra.filter((path) => childGitOverlaps(path, commonGitDir, input));
		if (inGit.length > 0)
			throw new ProfileError(
				`a subagent's allowWrite may not overlap its common git directory ${commonGitDir} outside objects and its own worktree record: ${inGit.join(", ")}`,
			);
	}
	return unique([...project, ...common, input.sessionTmp, input.userCache, input.userState, ...extra]);
}

/**
 * A subagent's writable part of its linked worktree's common git directory: `objects`, where its commits go, and its
 * own worktree record when it is one exactly at `<commonGitDir>/worktrees/<name>`, where its HEAD and index are.
 */
function childGitRoots(commonGitDir: string, ownWorktreeRecord: string | undefined): string[] {
	const record = ownWorktreeRecord && trimTrailingSlashes(ownWorktreeRecord);
	const own =
		record !== undefined &&
		posix.dirname(record) === posix.join(commonGitDir, "worktrees") &&
		![".", ".."].includes(posix.basename(record)) &&
		!hasGlob(record)
			? [record]
			: [];
	return [posix.join(commonGitDir, "objects"), ...own];
}

/**
 * Whether a writer subagent's `allowWrite` entry, as named or canonical, is, holds, or lies in its common git
 * directory, as named or canonical, without lying inside that directory's `objects` or the subagent's own worktree
 * record (`childGitRoots`): such an entry would make the shared refs, `HEAD`, `index`, or a sibling's record writable.
 */
function childGitOverlaps(path: string, commonGitDir: string, input: RootsInput): boolean {
	const ci = input.caseInsensitive;
	const [, own] = childGitRoots(commonGitDir, input.ownWorktreeRecord);
	const ownName = own !== undefined ? posix.basename(own) : undefined;
	return unique([path, input.canonical(path)]).some((spelling) =>
		unique([commonGitDir, trimTrailingSlashes(input.canonical(commonGitDir))]).some((common) => {
			if (!withinDeny(spelling, common, ci) && !withinDeny(common, spelling, ci)) return false;
			const allowed = [
				posix.join(common, "objects"),
				...(ownName !== undefined ? [posix.join(common, "worktrees", ownName)] : []),
			];
			return !allowed.some((root) => withinDeny(spelling, root, ci));
		}),
	);
}

const base = (ctx: ProfileContext, kind: ProfileKind, allowWrite: string[], denyWrite: string[]): Profile => ({
	kind,
	allowWrite: unique(allowWrite),
	denyWrite: unique(denyWrite),
	denyRead: unique(ctx.denyRead),
	allowRead: unique(ctx.allowRead),
	allowedDomains: unique(ctx.allowedDomains),
	deniedDomains: unique(ctx.deniedDomains),
});

/**
 * Foreground commands: write only the writable roots, read everything but the read list. `.git/config` is writable,
 * and the post-command scan reverts a change outside `git/config-allow.ts` (P3a).
 */
export const narrowProfile = (ctx: ProfileContext): Profile => base(ctx, "narrow", ctx.roots, ctx.denyWrite);

/** Long-running processes: as narrow, and every existing `.git/config` read-only, since they run between scans. */
export const backgroundProfile = (ctx: ProfileContext): Profile =>
	base(ctx, "background", ctx.roots, [...ctx.denyWrite, ...ctx.gitConfigs]);

/**
 * Throws a ProfileError when a path a profile would make writable holds a glob character: srt expands one, and strips a
 * trailing `/**` or `/*` from an `allowWrite` entry, so the wrap would not get the one path that was checked.
 */
function refuseGlobs(kind: ProfileKind, paths: readonly string[]): void {
	const globbed = paths.filter(hasGlob);
	if (globbed.length > 0)
		throw new ProfileError(`a ${kind} profile may not add ${globbed.join(", ")}, which holds a glob character`);
}

/**
 * The paths of a widening, absolute and without trailing slashes, after the checks: never `/`, home or its ancestors,
 * relative, or holding a glob character.
 */
export function widenPaths(home: string, paths: readonly string[], caseInsensitive: boolean): string[] {
	refuseGlobs("widened", paths);
	const extra = paths.map((path) => expandPath(home, path));
	refuseGlobs("widened", extra);
	const broad = extra.filter((path) => tooBroad(path, home, caseInsensitive) || !path.startsWith("/"));
	if (broad.length > 0) throw new ProfileError(`a widened profile may not add ${broad.join(", ")}`);
	return extra;
}

/**
 * The first write-list entry a widened path is, holds, or lies in, or undefined. A trailing slash changes nothing, and
 * with `caseInsensitive` neither does case.
 */
export const overlapsWriteList = (
	path: string,
	writeList: readonly string[],
	caseInsensitive: boolean,
): string | undefined =>
	writeList.find((entry) => withinDeny(entry, path, caseInsensitive) || withinDeny(path, entry, caseInsensitive));

/**
 * Whether a widened path is or lies in a protected path: a component that is `.git` or a protected working-tree name
 * (`isProtectedWritePath` from `/`), a git directory in `ctx.gitDirs` or anything in one, or an effective hooks
 * directory. The post-command scan protects only what lies under a writable root, so a widened root there would leave
 * the protected path itself unchecked. With `caseInsensitive` case changes nothing.
 */
export function protectedWidening(path: string, ctx: ProtectedContext): boolean {
	const ci = ctx.caseInsensitive;
	const parts = trimTrailingSlashes(path).split("/");
	if (parts.some((part) => (ci ? part.toLowerCase() : part) === ".git")) return true;
	if (ctx.gitDirs.some((dir) => withinDeny(path, dir, ci))) return true;
	return isProtectedWritePath(path, "/", ctx, "dir");
}

/**
 * One approved command: the narrow profile plus specific paths. Never `/`, the home directory, or an ancestor of it,
 * never a path holding a glob character (`widenPaths`), never a path that is, holds, or lies in a write-list entry (a persistence surface), and never a path whose name makes
 * it protected (`protectedWidening`, by name only here: the session checks the file system too). The caller passes denies
 * computed with the widened paths among the writable roots, so protected names under them stay denied. Together these
 * keep widening from opening a protected path. Every existing `.git/config` stays read-only, as in the background
 * profile: the narrow profile alone may change one, for the post-command scan to check.
 */
export function widenedProfile(ctx: ProfileContext, paths: readonly string[]): Profile {
	const extra = widenPaths(ctx.home, paths, ctx.caseInsensitive);
	for (const path of extra) {
		const entry = overlapsWriteList(path, ctx.writeList, ctx.caseInsensitive);
		if (entry !== undefined)
			throw new ProfileError(`a widened profile may not add ${path}, which overlaps the write-list entry ${entry}`);
		if (protectedWidening(path, { gitDirs: [], hooksPaths: [], caseInsensitive: ctx.caseInsensitive }))
			throw new ProfileError(`a widened profile may not add ${path}, which is or lies in a protected path`);
	}
	return base(ctx, "widened", [...ctx.roots, ...extra], [...ctx.denyWrite, ...ctx.gitConfigs]);
}

/**
 * One command the human approved through the protected lane (`approval/lane.ts`): the narrow profile with exactly the
 * approved paths writable. Every write deny at or under an approved path is dropped, and an approved path outside the
 * writable roots joins `allowWrite`. Every other deny stays, so a path with no lane stays denied, and every existing
 * `.git/config` stays read-only, as in the background and widened profiles. A path holding a glob character is
 * refused. The caller has checked each path with `canUseProtectedLane`, that no remaining deny holds one, and that one
 * outside the writable roots is an existing regular file (`SandboxSession.validateProtected`).
 */
export function protectedProfile(ctx: ProfileContext, approved: readonly string[]): Profile {
	refuseGlobs("protected", approved);
	const paths = approved.map((path) => trimTrailingSlashes(path));
	const broad = paths.filter((path) => !path.startsWith("/") || tooBroad(path, ctx.home, ctx.caseInsensitive));
	if (broad.length > 0 || paths.length === 0)
		throw new ProfileError(`a protected profile may not add ${broad.join(", ") || "no path"}`);
	const outside = paths.filter((path) => !ctx.roots.some((root) => within(path, root)));
	// A deny inside a git directory stays: the lane never reaches one.
	const inGit = (deny: string) =>
		deny.split("/").some((part) => (ctx.caseInsensitive ? part.toLowerCase() : part) === ".git");
	const denyWrite = ctx.denyWrite.filter((deny) => inGit(deny) || !paths.some((path) => within(deny, path)));
	return base(ctx, "protected", [...ctx.roots, ...outside], [...denyWrite, ...ctx.gitConfigs]);
}

/** A profile with a command's marker reads: on macos its own marker denied, its sibling re-allowed (`cleanup.ts`). */
export const withMarkerReads = (profile: Profile, reads: MarkerReads): Profile =>
	reads.deny.length === 0 && reads.allow.length === 0
		? profile
		: {
				...profile,
				denyRead: unique([...profile.denyRead, ...reads.deny]),
				allowRead: unique([...profile.allowRead, ...reads.allow]),
			};

/** A stable hash of a profile, recorded with each wrap. */
export function profileHash(profile: Profile): string {
	const canonical = JSON.stringify({
		kind: profile.kind,
		allowWrite: [...profile.allowWrite].sort(),
		denyWrite: [...profile.denyWrite].sort(),
		denyRead: [...profile.denyRead].sort(),
		allowRead: [...profile.allowRead].sort(),
		allowedDomains: [...profile.allowedDomains].sort(),
		deniedDomains: [...profile.deniedDomains].sort(),
	});
	return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

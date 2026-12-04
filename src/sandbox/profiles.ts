// The sandbox profiles (docs/plan.md P2a `sandbox/profiles.ts`, design "Shell commands inside srt"). Pure: each takes
// a context whose lists were already computed (`paths/denies.ts`) and returns the profile one wrap uses. srt's per-wrap
// configuration replaces its settings field by field, so a profile always carries every list (G-0.6 review).
//
// On linux srt always adds the pid namespace and die-with-parent, which `sandbox/srt.ts` asserts at startup. Every
// profile leaves `allowAllUnixSockets` false and `enableWeakerNestedSandbox` off, which are session settings in srt and
// are fixed in `sandbox/srt.ts`. `allowLocalBinding` is ignored on linux (G-0.15) and stays off on macos until the human
// decides loopback parity.
import { createHash } from "node:crypto";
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
 * linked worktree, the session temp directory, the toolchain caches, the tool state, and `allowWrite`. The project
 * root is never `/` or the home directory: launched there, writes go through widening.
 */
export function writableRoots(input: RootsInput): string[] {
	const ci = input.caseInsensitive;
	const projectRoot = trimTrailingSlashes(input.projectRoot);
	const commonGitDir = input.commonGitDir && trimTrailingSlashes(input.commonGitDir);
	const project = input.projectKind !== "none" && !tooBroad(projectRoot, input.home, ci) ? [projectRoot] : [];
	const common = commonGitDir && !tooBroad(commonGitDir, input.home, ci) ? [commonGitDir] : [];
	const extra = input.allowWrite.map((path) => expandPath(input.home, path));
	const broad = extra.filter((path) => tooBroad(path, input.home, ci));
	if (broad.length > 0) throw new ProfileError(`allowWrite may not name / or the home directory: ${broad.join(", ")}`);
	return unique([...project, ...common, input.sessionTmp, input.userCache, input.userState, ...extra]);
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

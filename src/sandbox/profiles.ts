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
import { unique, within } from "../paths/lists.ts";

export type ProfileKind = "narrow" | "background" | "widened";

export interface Profile {
	kind: ProfileKind;
	allowWrite: string[];
	denyWrite: string[];
	denyRead: string[];
	allowRead: string[];
	allowedDomains: string[];
}

export interface ProfileContext {
	home: string;
	/** The writable roots, from `writableRoots`. */
	roots: string[];
	denyRead: string[];
	allowRead: string[];
	denyWrite: string[];
	allowedDomains: string[];
	/** Every existing `.git/config` under the writable roots, denied to the background profile. */
	gitConfigs: string[];
	/** Every write-list entry and ikeda's own directories, from `computeDenies`: what a widening may not overlap. */
	writeList: string[];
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
}

export class ProfileError extends Error {}

const expand = (home: string, path: string): string =>
	path === "~" ? home : path.startsWith("~/") ? posix.join(home, path.slice(2)) : posix.normalize(path);

/** A path a profile may never make writable: the root, the home directory, or an ancestor of it. */
export const tooBroad = (path: string, home: string): boolean => path === "/" || within(home, path);

/**
 * The writable roots: the project root when it is a git repository or a workspace, the common git directory of a
 * linked worktree, the session temp directory, the toolchain caches, the tool state, and `allowWrite`. The project
 * root is never `/` or the home directory: launched there, writes go through widening.
 */
export function writableRoots(input: RootsInput): string[] {
	const project = input.projectKind !== "none" && !tooBroad(input.projectRoot, input.home) ? [input.projectRoot] : [];
	const common = input.commonGitDir && !tooBroad(input.commonGitDir, input.home) ? [input.commonGitDir] : [];
	const extra = input.allowWrite.map((path) => expand(input.home, path));
	const broad = extra.filter((path) => tooBroad(path, input.home));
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
});

/** Foreground commands: write only the writable roots, read everything but the read list. */
export const narrowProfile = (ctx: ProfileContext): Profile => base(ctx, "narrow", ctx.roots, ctx.denyWrite);

/** Long-running processes: as narrow, and every existing `.git/config` read-only, since they run between scans. */
export const backgroundProfile = (ctx: ProfileContext): Profile =>
	base(ctx, "background", ctx.roots, [...ctx.denyWrite, ...ctx.gitConfigs]);

/** The paths of a widening, absolute, after the checks: never `/`, home or its ancestors, or relative. */
export function widenPaths(home: string, paths: readonly string[]): string[] {
	const extra = paths.map((path) => expand(home, path));
	const broad = extra.filter((path) => tooBroad(path, home) || !path.startsWith("/"));
	if (broad.length > 0) throw new ProfileError(`a widened profile may not add ${broad.join(", ")}`);
	return extra;
}

/** The first write-list entry a widened path is, holds, or lies in, or undefined. */
export const overlapsWriteList = (path: string, writeList: readonly string[]): string | undefined =>
	writeList.find((entry) => within(entry, path) || within(path, entry));

/**
 * One approved command: the narrow profile plus specific paths. Never `/`, the home directory, or an ancestor of it,
 * and never a path that is, holds, or lies in a write-list entry (a persistence surface). The caller passes denies
 * computed with the widened paths among the writable roots, so protected names under them stay denied. Together these
 * keep widening from opening a protected path.
 */
export function widenedProfile(ctx: ProfileContext, paths: readonly string[]): Profile {
	const extra = widenPaths(ctx.home, paths);
	for (const path of extra) {
		const entry = overlapsWriteList(path, ctx.writeList);
		if (entry !== undefined)
			throw new ProfileError(`a widened profile may not add ${path}, which overlaps the write-list entry ${entry}`);
	}
	return base(ctx, "widened", [...ctx.roots, ...extra], ctx.denyWrite);
}

/** A stable hash of a profile, recorded with each wrap. */
export function profileHash(profile: Profile): string {
	const canonical = JSON.stringify({
		kind: profile.kind,
		allowWrite: [...profile.allowWrite].sort(),
		denyWrite: [...profile.denyWrite].sort(),
		denyRead: [...profile.denyRead].sort(),
		allowRead: [...profile.allowRead].sort(),
		allowedDomains: [...profile.allowedDomains].sort(),
	});
	return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

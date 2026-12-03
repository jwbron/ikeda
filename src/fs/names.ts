// The denied-name matcher and the file worker's path policy (docs/plan.md P2b `fs/names.ts`, design "File tools inside
// srt", "Protected paths and the post-command scan"). Pure: every function takes canonical absolute paths (symlinks
// already resolved by the worker) and lists computed on the host, and touches nothing.
//
// The worker's kernel profile is fixed when it starts, so a secret or protected file created later is not in it. The
// worker therefore checks every canonical path itself: reads against the read list and the read patterns by name,
// writes against the writable roots, the write denies, the at-any-depth protected names, and the git-directory rules.
// grep and find also refuse denied names as explicit paths and skip them inside their walks (G-0.8 review), using the
// exclusion globs below.
import { GIT_DIR_NAMES, matchesReadPattern, READ_PATTERNS, WORKING_TREE_NAMES, within } from "../paths/lists.ts";
import type { FsPolicy } from "./protocol.ts";

export type { FsPolicy };

/**
 * The worker's own refusal. It carries no `code`, so pi's edit, which reports an access error with a code as just its
 * code, shows the reason instead.
 */
export class Refused extends Error {
	constructor(message: string) {
		super(`ikeda refused: ${message}`);
	}
}

const PROTECTED = new Set<string>(WORKING_TREE_NAMES);
const GIT_DIR_ENTRIES = new Set<string>([...GIT_DIR_NAMES, "config"]);

const components = (path: string): string[] => path.split("/").filter((part) => part.length > 0);

/**
 * Whether a canonical path is read-denied. srt mounts an empty directory over a denied directory and binds re-allowed
 * paths back inside it, so a path is denied when some deny holds it and no re-allow nested inside that deny holds it.
 * Any component matching a read pattern (`.env`, `id_rsa*`, ...) is denied by name, created when it may.
 */
export function readDenial(path: string, policy: FsPolicy): string | undefined {
	const name = components(path).find((part) => matchesReadPattern(part));
	if (name !== undefined) return `${path} is a secret by name (${name})`;
	for (const deny of policy.readDeny) {
		if (!within(path, deny)) continue;
		const reopened = policy.readAllow.some((allow) => within(allow, deny) && allow !== deny && within(path, allow));
		if (!reopened) return `${path} is on the read list (${deny})`;
	}
	return undefined;
}

/** The git-directory rules for a path inside a git directory, given the components after it. */
function gitDenial(after: readonly string[]): string | undefined {
	const [first, second, third] = after;
	if (first === undefined) return undefined;
	if (after.length === 1 && GIT_DIR_ENTRIES.has(first)) return first;
	if (first === "hooks") return "hooks";
	if (
		first === "worktrees" &&
		third !== undefined &&
		after.length === 3 &&
		["config.worktree", "commondir", "gitdir"].includes(third)
	)
		return `worktrees/${second}/${third}`;
	if (first === "modules") {
		// A module's git directory sits at any depth under modules/, and its hooks and config are protected.
		const index = after.findIndex((part, i) => i > 1 && (part === "hooks" || part === "config"));
		if (index > 1 && (after[index] === "hooks" || index === after.length - 1))
			return after.slice(0, index + 1).join("/");
	}
	return undefined;
}

/**
 * Whether a canonical path is write-denied: outside every writable root, inside a write deny, holding a protected name
 * below its root, inside a protected part of a git directory, or read-denied (a write or edit of a secret).
 */
export function writeDenial(path: string, policy: FsPolicy): string | undefined {
	const root = policy.writeRoots.filter((r) => within(path, r)).sort((a, b) => b.length - a.length)[0];
	if (root === undefined) return `${path} is outside the writable directories`;
	if (path === root) return `${path} is a writable root itself`;
	const deny = policy.writeDeny.find((entry) => within(path, entry));
	if (deny !== undefined) return `${path} is write-protected (${deny})`;
	const below = components(path.slice(root.length));
	const name = below.find((part) => PROTECTED.has(part));
	if (name !== undefined) return `${path} is a protected name (${name})`;
	const dotGit = below.indexOf(".git");
	if (dotGit >= 0) {
		const hit = gitDenial(below.slice(dotGit + 1));
		if (hit !== undefined) return `${path} is a protected part of a git directory (.git/${hit})`;
	}
	for (const dir of policy.gitDirs) {
		if (!within(path, dir) || path === dir) continue;
		const hit = gitDenial(components(path.slice(dir.length)));
		if (hit !== undefined) return `${path} is a protected part of a git directory (${dir}/${hit})`;
	}
	return readDenial(path, policy);
}

/**
 * The names a grep or find walk leaves out at any depth: every read pattern. rg's `--glob '!<name>'` and fd's
 * `--exclude <name>` both match a name without a slash at any depth. Read patterns with an exempt suffix
 * (`id_rsa.example`) are left out too, which errs toward hiding. Concrete read denies inside a walk are kernel-denied
 * when they existed at the worker's start, and the worker drops any result `readDenial` refuses.
 */
export const WALK_EXCLUDES: readonly string[] = READ_PATTERNS;

/** Whether a walk result must be dropped: its canonical path is read-denied. */
export const hiddenFromWalk = (path: string, policy: FsPolicy): boolean => readDenial(path, policy) !== undefined;

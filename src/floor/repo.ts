// The repository floor (docs/plan.md P6 `floor/repo.ts`, design "Credentials and brokers"): an R-3 hard limit that holds
// in the git lane and the API lane. Pure: the callers (the git broker in P6, the gh broker in P7a) supply the facts,
// which come from the service API, ikeda's own records (`state/branches.ts`), and a host-side mirror, never from
// repository files the sandbox can write.
//
// Refused: an update of the default branch, a deletion, a push outside `refs/heads/`, a non-fast-forward update of a
// branch the session tree did not create (or one whose upstream tip ikeda cannot match to its own last push), a merge,
// and an administration change. A CI configuration change goes to the human in the root (trigger `ci-change`) and is
// refused in a child. Everything else goes on to the judge.
//
// A subagent's off-machine write never reaches the floor: under the policy's `subagents.offMachineWrites`, which is
// `deny` in v0 (design "Subagents"), the brokers and the network plane refuse every one a child makes, with
// `CHILD_OFF_MACHINE_WRITE` as the reason, and the human pushes a child's work.
import { posix } from "node:path";
import { isValidBranchName } from "../git/config-allow.ts";

/** Why a subagent's off-machine write is refused, under the policy's `subagents.offMachineWrites: deny`. */
export const CHILD_OFF_MACHINE_WRITE =
	"it is an off-machine write from a subagent, and the policy's subagents.offMachineWrites is deny, so the human pushes a subagent's work";

/** CI configuration paths, from the repository root. A path matches when it is one of these or under one. */
export const BUILTIN_CI_PATHS = [
	".github/workflows",
	".github/actions",
	".gitlab-ci.yml",
	".circleci",
	".buildkite",
	"Jenkinsfile",
	"azure-pipelines.yml",
] as const;

/**
 * A repository path as the floor compares it: lower case, `.` and `..` segments resolved, repeated slashes collapsed,
 * and leading `./` and `/` and a trailing `/` dropped. Lower case, because a checkout on a case-insensitive file system
 * (macos) runs `.GitHub/Workflows` as `.github/workflows`.
 */
function normalizeRepoPath(path: string): string {
	const normal = posix.normalize(`/${path}`).toLowerCase();
	return normal.replace(/^\/+/, "").replace(/\/+$/, "");
}

/**
 * Whether `path` is a CI configuration path: a built-in one or one of the policy's `ci.paths`, or under one. A
 * `ci.paths` entry naming the repository root (`.` or `/`) matches every path.
 */
export function isCiPath(path: string, extraCiPaths: readonly string[]): boolean {
	const normal = normalizeRepoPath(path);
	return [...BUILTIN_CI_PATHS, ...extraCiPaths].some((entry) => {
		if (entry === "") return false;
		const prefix = normalizeRepoPath(entry);
		if (prefix === "") return true;
		return normal === prefix || normal.startsWith(`${prefix}/`);
	});
}

/** The CI paths among `paths`, each once, in order. */
const ciPathsOf = (paths: readonly string[], extraCiPaths: readonly string[]): string[] => [
	...new Set(paths.filter((path) => isCiPath(path, extraCiPaths))),
];

/** One ref update of a push, with the facts the broker established from its host-side mirror. */
export interface RefUpdate {
	ref: string;
	oldOid: string;
	newOid: string;
	/**
	 * Whether `newOid` descends from `oldOid`. Ignored for a creation. Anything but `true` on an update counts as a
	 * non-fast-forward one.
	 */
	isFastForward?: boolean | undefined;
	/**
	 * For a non-fast-forward update of an owned branch: whether the upstream tip (`oldOid`) is the one ikeda itself
	 * last pushed there, so nobody else's commits are being replaced.
	 */
	continuityVerified?: boolean | undefined;
}

export interface GitPushFloorInput {
	refUpdates: readonly RefUpdate[];
	/** Every path changed by every pushed commit against each of its parents, old and new names of a rename both. */
	changedPaths: readonly string[];
	/** The default branch's short name (no `refs/heads/`) from the service API. Undefined when it could not be read. */
	defaultBranch: string | undefined;
	/** The short names of the branches the session tree created in this repository (`state/branches.ts` `agentBranches`). */
	ownedBranches: readonly string[];
	isChild: boolean;
	/** The policy's `ci.paths`. */
	extraCiPaths: readonly string[];
}

export interface RefRefusal {
	ref: string;
	reason: string;
}

export type FloorDecision =
	| { action: "deny"; reason: string; refusals: RefRefusal[] }
	| { action: "ci-dialog"; trigger: "ci-change"; ciPaths: string[]; changedPaths?: string[] }
	| { action: "judge"; changedPaths?: string[] };

const deny = (reason: string, refusals: RefRefusal[] = []): FloorDecision => ({ action: "deny", reason, refusals });

/** An all-zero object id: the old side of a creation, the new side of a deletion. */
export const isZeroOid = (oid: string): boolean => /^0+$/.test(oid);

/**
 * A short branch name (the part below `refs/heads/`, taken literally), or undefined when git's check-ref-format would
 * refuse it: an empty, `.`-led, or `.lock`-ended component, `..`, `@{`, whitespace, a control character, or any of
 * `~^:?*[\`, and also a leading `-` or more than 255 characters.
 */
function validBranch(name: string): string | undefined {
	const strict = isValidBranchName(name) && name.length <= 255 && !name.startsWith("-") && !/[\s\p{Cc}]/u.test(name);
	return strict ? name : undefined;
}

/** The short branch name of a wire ref: `refs/heads/` stripped exactly once, or undefined when it is not a branch. */
function wireRefBranch(ref: string): string | undefined {
	return ref.startsWith("refs/heads/") ? validBranch(ref.slice("refs/heads/".length)) : undefined;
}

/** Branch names compare without case, so `Main` cannot stand in for `main` on a server that folds case. */
const sameBranch = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Why the floor refuses one ref update, or undefined when it does not. */
function refuseRef(update: RefUpdate, defaultBranch: string, owned: readonly string[]): string | undefined {
	if (!update.ref.startsWith("refs/heads/")) return "a push outside refs/heads/ is refused";
	const branch = wireRefBranch(update.ref);
	if (branch === undefined) return "not a valid branch name";
	if (sameBranch(branch, defaultBranch)) return "an update of the default branch is refused";
	if (isZeroOid(update.newOid)) return "a deletion is refused";
	if (isZeroOid(update.oldOid) || update.isFastForward === true) return undefined;
	if (!owned.includes(branch))
		return "a non-fast-forward update of a branch this session tree did not create is refused";
	if (update.continuityVerified !== true)
		return "a non-fast-forward update is refused, the branch's upstream tip is not the one ikeda last pushed";
	return undefined;
}

/** The floor over one push. Every refused ref is listed, for its `ng` report-status line. */
export function checkGitPushFloor(input: GitPushFloorInput): FloorDecision {
	if (input.refUpdates.length === 0) return deny("a push with no ref updates is refused");
	const defaultBranch = input.defaultBranch === undefined ? undefined : validBranch(input.defaultBranch);
	if (defaultBranch === undefined) return deny("the repository's default branch is unknown, so the push is refused");
	const owned = input.ownedBranches.flatMap((name) => validBranch(name) ?? []);
	const refusals = input.refUpdates.flatMap((update) => {
		const reason = refuseRef(update, defaultBranch, owned);
		return reason === undefined ? [] : [{ ref: update.ref, reason }];
	});
	if (refusals.length > 0) return deny("the repository floor refused the push", refusals);
	const ciPaths = ciPathsOf(input.changedPaths, input.extraCiPaths);
	const changedPaths = [...input.changedPaths];
	if (ciPaths.length > 0) {
		if (input.isChild) return deny("a CI configuration change from a subagent is refused");
		return { action: "ci-dialog", trigger: "ci-change", ciPaths, changedPaths };
	}
	return { action: "judge", changedPaths };
}

export interface GithubApiFloorInput {
	method: string;
	/** The request path, as `/repos/<owner>/<repo>/...`, a query allowed. */
	path: string;
	/** The parsed JSON body, or undefined. */
	body: unknown;
	/** The default branch's short name (no `refs/heads/`). */
	defaultBranch: string | undefined;
	/**
	 * For a `git/refs` write: every path changed between the ref's current tip and the new one, as the caller verified
	 * on the host. A ref write without it is refused.
	 */
	changedPaths?: readonly string[] | undefined;
	isChild: boolean;
	extraCiPaths: readonly string[];
}

const SAFE_METHODS = new Set(["GET", "HEAD"]);

/**
 * Path segments under `/repos/<owner>/<repo>/` whose every change is administration: settings, secrets, variables,
 * environments, rulesets, keys, hooks, collaborators, and the actions configuration. Branch protection and branch
 * renames are matched separately.
 */
const ADMIN_SEGMENTS = new Set([
	"transfer",
	"actions",
	"environments",
	"rulesets",
	"keys",
	"hooks",
	"collaborators",
	"invitations",
	"teams",
	"dependabot",
	"codespaces",
	"secret-scanning",
	"pages",
	"vulnerability-alerts",
	"automated-security-fixes",
	"private-vulnerability-reporting",
	"interaction-limits",
	"autolinks",
	"properties",
	"tags",
]);

const MERGE_SEGMENTS = new Set(["merges", "merge-upstream"]);

const field = (body: unknown, name: string): unknown =>
	typeof body === "object" && body !== null && Object.hasOwn(body, name)
		? (body as Record<string, unknown>)[name]
		: undefined;

/**
 * The floor over one GitHub REST request. A read, and a write the floor has no rule for, come back as `judge`: the
 * caller applies its read budget or the judge.
 */
export function checkGithubApiFloor(input: GithubApiFloorInput): FloorDecision {
	const method = input.method.toUpperCase();
	if (SAFE_METHODS.has(method)) return { action: "judge" };
	const segments = decodePathSegments(input.path);
	if (typeof segments === "string") return deny(segments);
	if (segments[0]?.toLowerCase() !== "repos" || segments.length < 3) {
		if (segments.some((segment) => segment.includes("/")))
			return deny("an encoded slash in the request path is refused");
		return { action: "judge" };
	}
	const rest = segments.slice(3);
	const lower = rest.map((segment) => segment.toLowerCase());
	const [first = "", second = ""] = lower;
	const slashAt = (index: number): boolean =>
		(first === "contents" && index >= 1) ||
		(first === "git" && second === "refs" && index >= 2) ||
		(first === "branches" && index === 1);
	if (
		segments.slice(0, 3).some((segment) => segment.includes("/")) ||
		lower.some((s, i) => s.includes("/") && !slashAt(i))
	)
		return deny("an encoded slash in the request path is refused");
	if (rest.length === 0) return deny("a repository settings change or deletion is refused");
	if (ADMIN_SEGMENTS.has(first)) return deny(`an administration change (${first}) is refused`);
	if (first === "branches" && (lower[2] === "protection" || lower[2] === "rename"))
		return deny(`an administration change (branch ${lower[2]}) is refused`);
	const isContents = first === "contents";
	const isMerge =
		MERGE_SEGMENTS.has(first) ||
		(first === "pulls" && (lower[2] === "merge" || lower[2] === "auto-merge")) ||
		(!isContents && lower.includes("auto-merge"));
	if (isMerge) return deny("a merge through the API is refused");
	const isRefs = first === "git" && second === "refs";
	if (!isRefs && !isContents) return { action: "judge" };
	const defaultBranch = input.defaultBranch === undefined ? undefined : validBranch(input.defaultBranch);
	if (defaultBranch === undefined) return deny("the repository's default branch is unknown, so the write is refused");
	if (isRefs) return checkRefsWrite(method, rest.slice(2).join("/"), input, defaultBranch);
	const filePath = rest.slice(1).join("/");
	const branchField = field(input.body, "branch");
	const branch = typeof branchField === "string" ? validBranch(branchField) : defaultBranch;
	if (branch === undefined) return deny("the contents write names an invalid branch");
	// The `branch` field may be read as a short name or as a full ref, so both readings are held to the floor.
	const asRef = wireRefBranch(branch);
	if (sameBranch(branch, defaultBranch) || (asRef !== undefined && sameBranch(asRef, defaultBranch)))
		return deny("a contents write to the default branch is refused");
	if (isCiPath(filePath, input.extraCiPaths)) {
		if (input.isChild) return deny("a CI configuration change from a subagent is refused");
		return { action: "ci-dialog", trigger: "ci-change", ciPaths: [filePath] };
	}
	return { action: "judge" };
}

/**
 * The request path's segments before any query, each percent-decoded on its own, so an encoded slash stays inside its
 * segment. One leading `/` is dropped. Returns the refusal reason instead when a segment is empty, is `.` or `..`
 * raw or decoded, or does not decode.
 */
function decodePathSegments(path: string): string[] | string {
	const raw = (path.split(/[?#]/, 1)[0] ?? "").replace(/^\//, "").split("/");
	const segments: string[] = [];
	for (const segment of raw) {
		let decoded: string;
		try {
			decoded = decodeURIComponent(segment);
		} catch {
			return "the request path does not decode, so the request is refused";
		}
		if (segment === "" || decoded === "." || decoded === "..")
			return "the request path holds an empty, `.`, or `..` segment, so the request is refused";
		segments.push(decoded);
	}
	return segments;
}

/**
 * `git/refs` writes: `ref` is the path after `git/refs/` (empty for a creation, which names its ref in the body). The
 * write is refused without host-verified changed paths, and a CI change among them takes the same path as in a push.
 */
function checkRefsWrite(method: string, ref: string, input: GithubApiFloorInput, defaultBranch: string): FloorDecision {
	if (method === "DELETE") return deny("a ref deletion is refused");
	const fullRef = ref === "" ? field(input.body, "ref") : `refs/${ref}`;
	if (typeof fullRef !== "string" || !fullRef.startsWith("refs/heads/"))
		return deny("a ref write outside refs/heads/ is refused");
	const branch = wireRefBranch(fullRef);
	if (branch === undefined) return deny("the ref write names an invalid branch");
	if (sameBranch(branch, defaultBranch)) return deny("an update of the default branch is refused");
	// The API lane has no ownership facts, so a forced update is refused whoever created the branch.
	if (field(input.body, "force") === true) return deny("a forced ref update through the API is refused");
	if (input.changedPaths === undefined)
		return deny("a ref write through the API is refused without the host-verified changed paths");
	const changedPaths = [...input.changedPaths];
	const ciPaths = ciPathsOf(changedPaths, input.extraCiPaths);
	if (ciPaths.length > 0) {
		if (input.isChild) return deny("a CI configuration change from a subagent is refused");
		return { action: "ci-dialog", trigger: "ci-change", ciPaths, changedPaths };
	}
	return { action: "judge", changedPaths };
}

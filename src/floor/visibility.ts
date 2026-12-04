// GitHub private to public (docs/plan.md P6 and P7a `floor/visibility.ts`, design "Credentials and brokers", ledger
// L-133). The git broker (and P7a's gh broker) records in the session-tree service when it reads from a repository that
// is not public, before it hands the data over. A session launched in such a repository, or in one with no remote,
// starts that way. After that, a write to a public repository goes to the human in the root (trigger
// `private-to-public`) and is refused in a child. The judge gets both facts on every write.
//
// It fails closed both ways: a read of unknown visibility counts as private, and a write to a target of unknown
// visibility counts as public. Private data read from local disk outside the launch repository does not set the flag,
// so this is a strong default, not a guarantee.

export type Visibility = "private" | "public" | "internal" | "unknown";

/** The tree service's one-way private-data flag: the root's `TreeService` or a child's `TreeClient`. */
export interface TreeStore {
	set(key: "privateData", value: true): void | Promise<void>;
}

/** Whether data read from a repository of this visibility is private: anything but `public`. */
export const isPrivateVisibility = (visibility: Visibility): boolean => visibility !== "public";

/**
 * Records a read in the tree when it is private, and returns whether it was. The caller awaits this before it releases
 * the data, so a failure to record stops the read.
 */
export async function markReadVisibility(tree: TreeStore, visibility: Visibility): Promise<boolean> {
	if (!isPrivateVisibility(visibility)) return false;
	await tree.set("privateData", true);
	return true;
}

/**
 * At session start: the tree starts as having read private data when the launch repository has no remote
 * (`no-remote`, also outside any repository) or its remote is not public. Returns whether it was set.
 */
export async function seedLaunchVisibility(
	tree: TreeStore,
	launchRepoVisibility: Visibility | "no-remote",
): Promise<boolean> {
	if (launchRepoVisibility !== "no-remote" && !isPrivateVisibility(launchRepoVisibility)) return false;
	await tree.set("privateData", true);
	return true;
}

export interface VisibilityFacts {
	targetVisibility: Visibility;
	treeReadPrivate: boolean;
}

export type VisibilityDecision =
	| { action: "human-confirm"; trigger: "private-to-public"; facts: VisibilityFacts }
	| { action: "deny"; reason: string; facts: VisibilityFacts }
	| { action: "judge"; facts: VisibilityFacts };

/** The visibility rule over one write, and the facts the judge gets for it either way. */
export function checkVisibilityWrite(input: {
	treeReadPrivate: boolean;
	targetVisibility: Visibility;
	isChild: boolean;
}): VisibilityDecision {
	const facts: VisibilityFacts = { targetVisibility: input.targetVisibility, treeReadPrivate: input.treeReadPrivate };
	const maybePublic = input.targetVisibility === "public" || input.targetVisibility === "unknown";
	if (!input.treeReadPrivate || !maybePublic) return { action: "judge", facts };
	if (input.isChild)
		return {
			action: "deny",
			reason: "a subagent's write to a public repository after a private read is refused",
			facts,
		};
	return { action: "human-confirm", trigger: "private-to-public", facts };
}

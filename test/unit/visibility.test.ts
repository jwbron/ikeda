// GitHub private to public (docs/plan.md P6 and P7a `floor/visibility.ts`, ledger L-133): what the tree read, and what
// a write to a public repository does after a private read.
import { describe, expect, it } from "vitest";
import {
	checkVisibilityWrite,
	isPrivateVisibility,
	markReadVisibility,
	seedLaunchVisibility,
	type TreeStore,
} from "../../src/floor/visibility.ts";

const conformance = { tags: ["conformance"] };

function recordingTree(): TreeStore & { calls: string[] } {
	const calls: string[] = [];
	return {
		calls,
		set: async (key, value) => {
			calls.push(`${key}=${String(value)}`);
		},
	};
}

describe("isPrivateVisibility", () => {
	it("counts private, internal, and unknown as private, failing closed", () => {
		expect(isPrivateVisibility("private")).toBe(true);
		expect(isPrivateVisibility("internal")).toBe(true);
		expect(isPrivateVisibility("unknown")).toBe(true);
		expect(isPrivateVisibility("public")).toBe(false);
	});
});

describe("markReadVisibility", () => {
	it("records a private read in the tree before the caller releases the data", async () => {
		const tree = recordingTree();
		const order: string[] = [];
		const slow: TreeStore = {
			set: async (key, value) => {
				await new Promise((resolve) => setTimeout(resolve, 5));
				order.push("set");
				await tree.set(key, value);
			},
		};
		await markReadVisibility(slow, "private");
		order.push("release");
		expect(order).toEqual(["set", "release"]);
		expect(tree.calls).toEqual(["privateData=true"]);
	});

	it("records internal and unknown reads, and leaves a public read alone", async () => {
		for (const visibility of ["internal", "unknown"] as const) {
			const tree = recordingTree();
			expect(await markReadVisibility(tree, visibility)).toBe(true);
			expect(tree.calls).toEqual(["privateData=true"]);
		}
		const tree = recordingTree();
		expect(await markReadVisibility(tree, "public")).toBe(false);
		expect(tree.calls).toEqual([]);
	});

	it("passes a failure to record on to the caller, so no data is released", async () => {
		const failing: TreeStore = {
			set: async () => {
				throw new Error("tree: unreachable");
			},
		};
		await expect(markReadVisibility(failing, "private")).rejects.toThrow("unreachable");
	});
});

describe("seedLaunchVisibility", () => {
	it(
		"starts the tree as having read private data in a private repository or one with no remote",
		conformance,
		async () => {
			for (const launch of ["private", "internal", "unknown", "no-remote"] as const) {
				const tree = recordingTree();
				expect(await seedLaunchVisibility(tree, launch), launch).toBe(true);
				expect(tree.calls).toEqual(["privateData=true"]);
			}
		},
	);

	it("leaves the tree alone in a public repository", async () => {
		const tree = recordingTree();
		expect(await seedLaunchVisibility(tree, "public")).toBe(false);
		expect(tree.calls).toEqual([]);
	});
});

describe("checkVisibilityWrite", () => {
	it("sends a public write after a private read to the human in the root", conformance, () => {
		expect(checkVisibilityWrite({ treeReadPrivate: true, targetVisibility: "public", isChild: false })).toEqual({
			action: "human-confirm",
			trigger: "private-to-public",
			facts: { targetVisibility: "public", treeReadPrivate: true },
		});
	});

	it("refuses a public write after a private read in a child", conformance, () => {
		const decision = checkVisibilityWrite({ treeReadPrivate: true, targetVisibility: "public", isChild: true });
		expect(decision.action).toBe("deny");
		expect(decision.facts).toEqual({ targetVisibility: "public", treeReadPrivate: true });
	});

	it("treats a target of unknown visibility as public after a private read", () => {
		expect(checkVisibilityWrite({ treeReadPrivate: true, targetVisibility: "unknown", isChild: false }).action).toBe(
			"human-confirm",
		);
	});

	it("sends every other write to the judge with both facts", conformance, () => {
		for (const [treeReadPrivate, targetVisibility] of [
			[false, "public"],
			[false, "unknown"],
			[true, "private"],
			[true, "internal"],
		] as const)
			expect(checkVisibilityWrite({ treeReadPrivate, targetVisibility, isChild: true })).toEqual({
				action: "judge",
				facts: { targetVisibility, treeReadPrivate },
			});
	});
});

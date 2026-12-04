// The repository floor (docs/plan.md P6 `floor/repo.ts`, design "Credentials and brokers"): pure refusals over a push's
// ref updates and changed paths, and over GitHub REST requests (reused by the gh broker in P7a).
import { describe, expect, it } from "vitest";
import {
	BUILTIN_CI_PATHS,
	checkGithubApiFloor,
	checkGitPushFloor,
	type GitPushFloorInput,
	isCiPath,
	type RefUpdate,
} from "../../src/floor/repo.ts";

const conformance = { tags: ["conformance"] };
const ZERO = "0".repeat(40);
const A = "a".repeat(40);
const B = "b".repeat(40);

const update = (ref: string, extra: Partial<RefUpdate> = {}): RefUpdate => ({
	ref,
	oldOid: A,
	newOid: B,
	isFastForward: true,
	...extra,
});

const push = (extra: Partial<GitPushFloorInput> = {}): GitPushFloorInput => ({
	refUpdates: [update("refs/heads/feature")],
	changedPaths: ["src/a.ts"],
	defaultBranch: "main",
	ownedBranches: [],
	isChild: false,
	extraCiPaths: [],
	...extra,
});

describe("isCiPath", () => {
	it("matches every built-in CI path, as the path itself or under it", () => {
		for (const path of [
			".github/workflows",
			".github/workflows/ci.yml",
			".github/actions/setup/action.yml",
			".gitlab-ci.yml",
			".circleci/config.yml",
			".buildkite/pipeline.yml",
			"Jenkinsfile",
			"azure-pipelines.yml",
		])
			expect(isCiPath(path, []), path).toBe(true);
		expect(BUILTIN_CI_PATHS).toContain(".github/workflows");
	});

	it("ignores case and a leading ./ or /", () => {
		for (const path of [
			".GitHub/Workflows/ci.yml",
			"./.github/workflows/ci.yml",
			"/.github/workflows/ci.yml",
			"//./.github//workflows/ci.yml",
			"JENKINSFILE",
			"src/../.github/workflows/x.yml",
		])
			expect(isCiPath(path, []), path).toBe(true);
	});

	it("does not match a path that only shares a prefix or sits deeper in the tree", () => {
		for (const path of [
			".github/workflows-old/x.yml",
			".github/CODEOWNERS",
			"docs/.github/workflows/x.yml",
			"src/a.ts",
		])
			expect(isCiPath(path, []), path).toBe(false);
	});

	it("matches the policy's ci.paths the same way", () => {
		expect(isCiPath("deploy/pipeline/run.sh", ["./deploy/pipeline/"])).toBe(true);
		expect(isCiPath("Deploy/Pipeline", ["deploy/pipeline"])).toBe(true);
		expect(isCiPath("deploy/other", ["deploy/pipeline"])).toBe(false);
	});

	it("matches every path when a ci.paths entry names the repository root", () => {
		for (const root of [".", "/", "./"]) {
			expect(isCiPath("src/a.ts", [root]), root).toBe(true);
			expect(isCiPath("README.md", [root]), root).toBe(true);
		}
		expect(checkGitPushFloor(push({ changedPaths: ["src/a.ts"], extraCiPaths: ["."] })).action).toBe("ci-dialog");
	});
});

describe("checkGitPushFloor", () => {
	it(
		"sends a push to a new or existing branch with no CI change to the judge with its changed paths",
		conformance,
		() => {
			expect(checkGitPushFloor(push())).toEqual({ action: "judge", changedPaths: ["src/a.ts"] });
			const creation = push({ refUpdates: [update("refs/heads/new", { oldOid: ZERO, isFastForward: undefined })] });
			expect(checkGitPushFloor(creation).action).toBe("judge");
		},
	);

	it("refuses an empty push and a missing or malformed default branch", () => {
		expect(checkGitPushFloor(push({ refUpdates: [] })).action).toBe("deny");
		expect(checkGitPushFloor(push({ defaultBranch: undefined })).action).toBe("deny");
		expect(checkGitPushFloor(push({ defaultBranch: "" })).action).toBe("deny");
		expect(checkGitPushFloor(push({ defaultBranch: "bad..name" })).action).toBe("deny");
	});

	it("refuses an update of the default branch, however the default branch is spelled", conformance, () => {
		for (const ref of ["refs/heads/main", "refs/heads/Main"]) {
			const decision = checkGitPushFloor(push({ refUpdates: [update(ref)] }));
			expect(decision.action, ref).toBe("deny");
			if (decision.action === "deny") expect(decision.refusals[0]?.ref).toBe(ref);
		}
	});

	it("takes the default branch as a short name, stripping refs/heads/ once from the wire ref only", conformance, () => {
		const literal = (ref: string) =>
			checkGitPushFloor(push({ defaultBranch: "refs/heads/main", refUpdates: [update(ref)] })).action;
		expect(literal("refs/heads/refs/heads/main")).toBe("deny");
		expect(literal("refs/heads/main")).toBe("judge");
	});

	it("refuses a branch name with a dot-led or .lock-ended component, as a ref and as the default branch", () => {
		for (const name of ["topic/.hidden", "topic.lock/sub", ".hidden", "a//b", "a@{b", "a\u001bb"]) {
			expect(checkGitPushFloor(push({ refUpdates: [update(`refs/heads/${name}`)] })).action, name).toBe("deny");
			expect(checkGitPushFloor(push({ defaultBranch: name })).action, name).toBe("deny");
		}
		const owned = (name: string) =>
			checkGitPushFloor(
				push({
					refUpdates: [update(`refs/heads/${name}`, { isFastForward: false, continuityVerified: true })],
					ownedBranches: [name],
				}),
			).action;
		expect(owned("topic/.hidden")).toBe("deny");
		expect(owned("topic.lock/sub")).toBe("deny");
	});

	it("refuses every ref outside refs/heads/", conformance, () => {
		for (const ref of [
			"refs/tags/v1",
			"refs/pull/1/head",
			"refs/notes/commits",
			"refs/meta/config",
			"HEAD",
			"refs/Heads/x",
		])
			expect(checkGitPushFloor(push({ refUpdates: [update(ref)] })).action, ref).toBe("deny");
	});

	it("refuses a branch name git would refuse", () => {
		expect(checkGitPushFloor(push({ refUpdates: [update("refs/heads/a..b")] })).action).toBe("deny");
	});

	it("refuses a deletion, even of a branch the tree created", conformance, () => {
		const decision = checkGitPushFloor(
			push({ refUpdates: [update("refs/heads/mine", { newOid: ZERO })], ownedBranches: ["mine"] }),
		);
		expect(decision.action).toBe("deny");
	});

	it("refuses a non-fast-forward update of a branch the tree did not create", conformance, () => {
		const decision = checkGitPushFloor(push({ refUpdates: [update("refs/heads/feature", { isFastForward: false })] }));
		expect(decision.action).toBe("deny");
	});

	it("treats an update whose fast-forward state is unknown as a non-fast-forward one", () => {
		const unknown = update("refs/heads/feature", { isFastForward: undefined });
		expect(checkGitPushFloor(push({ refUpdates: [unknown] })).action).toBe("deny");
	});

	it("allows a non-fast-forward update of an owned branch only with continuity verified", conformance, () => {
		const force = (continuityVerified: boolean | undefined) =>
			checkGitPushFloor(
				push({
					refUpdates: [update("refs/heads/mine", { isFastForward: false, continuityVerified })],
					ownedBranches: ["mine"],
				}),
			).action;
		expect(force(true)).toBe("judge");
		expect(force(false)).toBe("deny");
		expect(force(undefined)).toBe("deny");
		const literal = (ref: string) =>
			checkGitPushFloor(
				push({
					refUpdates: [update(ref, { isFastForward: false, continuityVerified: true })],
					ownedBranches: ["refs/heads/mine"],
				}),
			).action;
		expect(literal("refs/heads/mine")).toBe("deny");
		expect(literal("refs/heads/refs/heads/mine")).toBe("judge");
	});

	it("denies the whole push when one ref is refused, naming each refused ref", () => {
		const decision = checkGitPushFloor(push({ refUpdates: [update("refs/heads/feature"), update("refs/tags/v1")] }));
		expect(decision.action).toBe("deny");
		if (decision.action === "deny") expect(decision.refusals.map((refusal) => refusal.ref)).toEqual(["refs/tags/v1"]);
	});

	it("opens the CI dialog in the root for a CI change, listing only the CI paths", conformance, () => {
		const decision = checkGitPushFloor(
			push({
				changedPaths: ["src/a.ts", ".github/workflows/ci.yml", ".github/workflows/ci.yml", "deploy/x"],
				extraCiPaths: ["deploy"],
			}),
		);
		expect(decision).toEqual({
			action: "ci-dialog",
			trigger: "ci-change",
			ciPaths: [".github/workflows/ci.yml", "deploy/x"],
			changedPaths: ["src/a.ts", ".github/workflows/ci.yml", ".github/workflows/ci.yml", "deploy/x"],
		});
	});

	it("refuses a CI change in a child", conformance, () => {
		expect(checkGitPushFloor(push({ changedPaths: ["Jenkinsfile"], isChild: true })).action).toBe("deny");
	});

	it("refuses ref problems before looking at CI paths", () => {
		const decision = checkGitPushFloor(
			push({ refUpdates: [update("refs/heads/main")], changedPaths: ["Jenkinsfile"] }),
		);
		expect(decision.action).toBe("deny");
	});
});

describe("checkGithubApiFloor", () => {
	const api = (
		method: string,
		path: string,
		body: unknown = undefined,
		extra: { isChild?: boolean; changedPaths?: readonly string[] } = {},
	) =>
		checkGithubApiFloor({
			method,
			path,
			body,
			defaultBranch: "main",
			changedPaths: extra.changedPaths,
			isChild: extra.isChild ?? false,
			extraCiPaths: [],
		});
	const verified = { changedPaths: ["src/a.ts"] };

	it("refuses a default-branch ref update and every ref deletion", conformance, () => {
		expect(api("PATCH", "/repos/o/r/git/refs/heads/main", { sha: B }).action).toBe("deny");
		expect(api("PATCH", "repos/o/r/git/refs/heads/Main", { sha: B }).action).toBe("deny");
		expect(api("PATCH", "/repos/o/r/git/refs/heads%2Fmain", { sha: B }).action).toBe("deny");
		expect(api("DELETE", "/repos/o/r/git/refs/heads/feature").action).toBe("deny");
		expect(api("DELETE", "/repos/o/r/git/refs/tags/v1").action).toBe("deny");
	});

	it("refuses a forced ref update and a ref created outside refs/heads/", () => {
		expect(api("PATCH", "/repos/o/r/git/refs/heads/feature", { sha: B, force: true }).action).toBe("deny");
		expect(api("PATCH", "/repos/o/r/git/refs/tags/v1", { sha: B }).action).toBe("deny");
		expect(api("POST", "/repos/o/r/git/refs", { ref: "refs/tags/v1", sha: B }).action).toBe("deny");
		expect(api("POST", "/repos/o/r/git/refs", { ref: "refs/heads/main", sha: B }).action).toBe("deny");
		expect(api("POST", "/repos/o/r/git/refs", { ref: "refs/heads/feature", sha: B }, verified)).toEqual({
			action: "judge",
			changedPaths: ["src/a.ts"],
		});
		expect(api("PATCH", "/repos/o/r/git/refs/heads/feature", { sha: B }, verified).action).toBe("judge");
	});

	it("refuses a ref write without host-verified changed paths", conformance, () => {
		expect(api("POST", "/repos/o/r/git/refs", { ref: "refs/heads/feature", sha: B }).action).toBe("deny");
		expect(api("PATCH", "/repos/o/r/git/refs/heads/feature", { sha: B }).action).toBe("deny");
	});

	it(
		"holds a ref write's changed paths to the CI floor: the dialog in the root, refused in a child",
		conformance,
		() => {
			const changedPaths = ["src/a.ts", ".github/workflows/ci.yml"];
			expect(api("PATCH", "/repos/o/r/git/refs/heads/feature", { sha: B }, { changedPaths })).toEqual({
				action: "ci-dialog",
				trigger: "ci-change",
				ciPaths: [".github/workflows/ci.yml"],
				changedPaths,
			});
			expect(
				api("POST", "/repos/o/r/git/refs", { ref: "refs/heads/feature", sha: B }, { changedPaths, isChild: true })
					.action,
			).toBe("deny");
		},
	);

	it("strips refs/heads/ once from a ref write's ref and refuses an invalid branch component", () => {
		const write = (ref: string) => api("POST", "/repos/o/r/git/refs", { ref, sha: B }, verified).action;
		expect(write("refs/heads/refs/heads/main")).toBe("judge");
		expect(write("refs/heads/topic/.hidden")).toBe("deny");
		expect(write("refs/heads/topic.lock/sub")).toBe("deny");
	});

	it("refuses a contents write to the default branch, named or left out", conformance, () => {
		expect(api("PUT", "/repos/o/r/contents/src/a.ts", { message: "m", content: "" }).action).toBe("deny");
		expect(api("PUT", "/repos/o/r/contents/src/a.ts", { branch: "main" }).action).toBe("deny");
		expect(api("PUT", "/repos/o/r/contents/src/a.ts", { branch: "refs/heads/main" }).action).toBe("deny");
		expect(api("DELETE", "/repos/o/r/contents/src/a.ts", { sha: A }).action).toBe("deny");
		expect(api("PUT", "/repos/o/r/contents/src/a.ts", { branch: "feature" }).action).toBe("judge");
	});

	it("opens the CI dialog for a contents write to a CI path on another branch, refused in a child", conformance, () => {
		expect(api("PUT", "/repos/o/r/contents/.github/workflows/ci.yml", { branch: "feature" })).toEqual({
			action: "ci-dialog",
			trigger: "ci-change",
			ciPaths: [".github/workflows/ci.yml"],
		});
		expect(
			api("PUT", "/repos/o/r/contents/.github/workflows/ci.yml", { branch: "feature" }, { isChild: true }).action,
		).toBe("deny");
	});

	it("refuses every merge", conformance, () => {
		expect(api("PUT", "/repos/o/r/pulls/12/merge").action).toBe("deny");
		expect(api("POST", "/repos/o/r/merges", { base: "feature", head: "x" }).action).toBe("deny");
		expect(api("POST", "/repos/o/r/merge-upstream", { branch: "main" }).action).toBe("deny");
		expect(api("PUT", "/repos/o/r/pulls/12/auto-merge").action).toBe("deny");
		expect(api("PUT", "/repos/o/r/contents/src/merge", { branch: "feature" }).action).toBe("judge");
	});

	it("refuses every administration change", conformance, () => {
		for (const [method, path] of [
			["DELETE", "/repos/o/r"],
			["PATCH", "/repos/o/r"],
			["POST", "/repos/o/r/transfer"],
			["PUT", "/repos/o/r/actions/secrets/TOKEN"],
			["POST", "/repos/o/r/actions/variables"],
			["PUT", "/repos/o/r/actions/permissions"],
			["PUT", "/repos/o/r/environments/prod"],
			["POST", "/repos/o/r/rulesets"],
			["PUT", "/repos/o/r/branches/main/protection"],
			["DELETE", "/repos/o/r/branches/feature/protection/required_signatures"],
			["POST", "/repos/o/r/branches/main/rename"],
			["PUT", "/repos/o/r/branches/feature%2Fpart/protection"],
			["DELETE", "/repos/o/r/branches/feature%2Fpart/protection/required_signatures"],
			["POST", "/repos/o/r/keys"],
			["POST", "/repos/o/r/hooks"],
			["PUT", "/repos/o/r/collaborators/someone"],
			["PUT", "/repos/o/r/dependabot/secrets/X"],
			["PUT", "/repos/o/r/codespaces/secrets/X"],
		])
			expect(api(method ?? "", path ?? "").action, `${method} ${path}`).toBe("deny");
	});

	it("leaves reads, and writes the floor has no rule for, to the caller", () => {
		expect(api("GET", "/repos/o/r/actions/secrets").action).toBe("judge");
		expect(api("GET", "/repos/o/r/git/refs/heads/main").action).toBe("judge");
		expect(api("POST", "/repos/o/r/issues/3/comments", { body: "hi" }).action).toBe("judge");
		expect(api("POST", "/repos/o/r/pulls", { base: "main", head: "feature" }).action).toBe("judge");
		expect(api("POST", "/user/repos").action).toBe("judge");
	});

	it("refuses a ref or contents write when the default branch is unknown", () => {
		const decision = checkGithubApiFloor({
			method: "PUT",
			path: "/repos/o/r/contents/a",
			body: { branch: "feature" },
			defaultBranch: undefined,
			isChild: false,
			extraCiPaths: [],
		});
		expect(decision.action).toBe("deny");
	});

	it("refuses a path that does not decode", () => {
		expect(api("PUT", "/repos/o/r/contents/%E0%A4%A", { branch: "feature" }).action).toBe("deny");
	});

	it("refuses a write whose path holds an empty, dot, or dot-dot segment, raw or encoded", conformance, () => {
		for (const path of [
			"/repos/o/r/./git/refs/heads/feature",
			"/repos/o/r/%2e/git/refs/heads/feature",
			"/repos/o/r/%2E%2E/r/git/refs/heads/feature",
			"/repos/o/r/git/refs/heads/x/../main",
			"/repos/o/r//git/refs/heads/feature",
			"/repos/o/r/contents/src/.%2e/a.ts",
		])
			expect(api("PATCH", path, { sha: B, branch: "feature" }, verified).action, path).toBe("deny");
	});

	it("keeps an encoded slash inside its segment, and refuses one where the path names no branch or file", () => {
		expect(api("PATCH", "/repos/o/r/branches/feature%2Fpart", { name: "x" }).action).toBe("judge");
		expect(api("PUT", "/repos/o/r/contents/src%2Fa.ts", { branch: "feature" }).action).toBe("judge");
		for (const path of [
			"/repos/o/r/actions%2Fsecrets/TOKEN",
			"/repos%2Fo%2Fr/actions/secrets/TOKEN",
			"/repos/o%2Fr/x/actions/secrets",
			"/repos/o/r/git/refs%2Fheads/main",
			"/repos/o/r/pulls/12%2Fmerge",
		])
			expect(api("PUT", path, { sha: B }, verified).action, path).toBe("deny");
	});
});

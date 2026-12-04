// The git broker's human and judge in pi (docs/plan.md P6, design "Credentials and brokers", "When the human is asked"):
// the `GitPushReview` that `broker/git.ts` asks about a push, answered through the process's `JudgeGate`. A `ci-change`
// or `private-to-public` dialog is the gate's one-action dialog, denied without a UI. The judge sees the push as an
// off-machine write, never cached, with the repository, the ref updates, the changed paths, and the target's
// visibility as facts, and follows the mode like every judged action.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GitPushReview, GitPushSummary } from "../broker/git.ts";
import type { Visibility } from "../floor/visibility.ts";
import type { JudgeFacts } from "../judge/prompt.ts";
import type { JudgedRequest, JudgeGate } from "./judge.ts";
import { NETWORK_VERDICT_GRACE_MS } from "./network.ts";

/** The tool name the judge, the dialogs, and the audit log see for a push. */
export const GIT_PUSH_TOOL = "git_push";

/** A visibility as the judge's facts name it: an internal repository is private to the outside. */
export const judgeVisibility = (visibility: Visibility): JudgeFacts["targetVisibility"] =>
	visibility === "internal" ? "private" : visibility;

/** One push as the gate judges it. Everything in it came from the sandbox's git, so all of it is untrusted. */
export function judgedPush(push: GitPushSummary): JudgedRequest {
	return {
		action: {
			tool: GIT_PUSH_TOOL,
			arguments: {
				repository: push.repository,
				refs: push.refs.map((ref) => ({ ref: ref.ref, oldOid: ref.oldOid, newOid: ref.newOid })),
				changedPaths: push.changedPaths,
				...(push.ciPaths.length > 0 ? { ciPaths: push.ciPaths } : {}),
			},
		},
		offMachineWrite: true,
		targetVisibility: judgeVisibility(push.targetVisibility),
		target: { command: `git push ${push.repository}`, paths: push.changedPaths },
	};
}

export interface GitReviewDeps {
	gate: () => JudgeGate | undefined;
	ctx: () => ExtensionContext | undefined;
	/** The policy's `judge.timeoutMs`. */
	timeoutMs: () => number;
}

export function gitPushReview(deps: GitReviewDeps): GitPushReview {
	return {
		confirm: async (trigger, push, signal) => {
			const gate = deps.gate();
			const ctx = deps.ctx();
			if (!gate || !ctx || signal?.aborted) return false;
			try {
				return (await gate.human(trigger, judgedPush(push), ctx, signal)).allowed && !signal?.aborted;
			} catch {
				return false;
			}
		},
		judge: async (push, _facts, signal) => {
			const gate = deps.gate();
			const ctx = deps.ctx();
			if (!gate || !ctx) return { allowed: false, reason: "ikeda refused the push: the judge is not ready yet" };
			if (signal?.aborted) return { allowed: false, reason: "ikeda refused the push: the request ended" };
			try {
				const timeout = AbortSignal.timeout(deps.timeoutMs() + NETWORK_VERDICT_GRACE_MS);
				const deadline = signal ? AbortSignal.any([timeout, signal]) : timeout;
				const decision = await gate.decide(judgedPush(push), ctx, deadline);
				if (signal?.aborted) return { allowed: false, reason: "ikeda refused the push: the request ended" };
				return { allowed: decision.allowed, reason: decision.reason };
			} catch {
				return { allowed: false, reason: "ikeda refused the push: the judge failed" };
			}
		},
	};
}

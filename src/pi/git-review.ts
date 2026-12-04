// The git and gh brokers' human and judge in pi (docs/plan.md P6 and P7a, design "Credentials and brokers", "When the
// human is asked"): the `GitPushReview` that `broker/git.ts` asks about a push and the `GhWriteReview` that
// `broker/gh.ts` asks about a write, answered through the process's `JudgeGate`. A `ci-change` or `private-to-public`
// dialog is the gate's one-action dialog, denied without a UI. The judge sees a push or a write as an off-machine write,
// never cached, with the repository, what it changes, and the target's visibility as facts, and follows the mode like
// every judged action. A gh write's allow carries the gate's freshness check, which the broker asks right before the
// write is sent, so a mode change or the session's close during its last lookups sends nothing.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GhJudgedWrite, GhWriteReview, GhWriteVerdict } from "../broker/gh.ts";
import type { GitPushReview, GitPushSummary } from "../broker/git.ts";
import type { Visibility } from "../floor/visibility.ts";
import type { JudgeFacts } from "../judge/prompt.ts";
import type { JudgedRequest, JudgeGate } from "./judge.ts";
import { NETWORK_VERDICT_GRACE_MS } from "./network.ts";

/** The tool name the judge, the dialogs, and the audit log see for a push. */
export const GIT_PUSH_TOOL = "git_push";
/** The tool name the judge, the dialogs, and the audit log see for a gh broker write. */
export const GH_WRITE_TOOL = "gh_write";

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

/** One gh broker write as the gate judges it. Everything in it came from the sandbox's `gh`, so all of it is untrusted. */
export function judgedGhWrite(write: GhJudgedWrite): JudgedRequest {
	return {
		action: {
			tool: GH_WRITE_TOOL,
			command: `gh ${write.op}`,
			arguments: { repository: write.targetRepo, method: write.method, path: write.path, body: { ...write.body } },
		},
		offMachineWrite: true,
		targetVisibility: judgeVisibility(write.targetVisibility),
		target: { command: `gh ${write.op} ${write.targetRepo}` },
	};
}

export interface GitReviewDeps {
	gate: () => JudgeGate | undefined;
	ctx: () => ExtensionContext | undefined;
	/** The policy's `judge.timeoutMs`. */
	timeoutMs: () => number;
}

/** The human's answer about one judged request: false without a UI, on abort, and on any failure. */
async function confirmed(
	deps: GitReviewDeps,
	trigger: "ci-change" | "private-to-public",
	request: JudgedRequest,
	signal: AbortSignal | undefined,
): Promise<boolean> {
	const gate = deps.gate();
	const ctx = deps.ctx();
	if (!gate || !ctx || signal?.aborted) return false;
	try {
		return (await gate.human(trigger, request, ctx, signal)).allowed && !signal?.aborted;
	} catch {
		return false;
	}
}

/**
 * The judge's verdict on one judged request, within the policy's timeout: a deny on abort and on any failure. An allow
 * carries `isFresh`, the gate's `staleReason` for it, which the caller asks again right before the action is sent.
 */
async function judged(
	deps: GitReviewDeps,
	what: string,
	request: JudgedRequest,
	signal: AbortSignal | undefined,
): Promise<GhWriteVerdict> {
	const gate = deps.gate();
	const ctx = deps.ctx();
	if (!gate || !ctx) return { allowed: false, reason: `ikeda refused the ${what}: the judge is not ready yet` };
	if (signal?.aborted) return { allowed: false, reason: `ikeda refused the ${what}: the request ended` };
	try {
		const timeout = AbortSignal.timeout(deps.timeoutMs() + NETWORK_VERDICT_GRACE_MS);
		const deadline = signal ? AbortSignal.any([timeout, signal]) : timeout;
		const decision = await gate.decide(request, ctx, deadline);
		if (signal?.aborted) return { allowed: false, reason: `ikeda refused the ${what}: the request ended` };
		if (!decision.allowed) return { allowed: false, reason: decision.reason };
		return { allowed: true, reason: decision.reason, isFresh: () => gate.staleReason(decision) };
	} catch {
		return { allowed: false, reason: `ikeda refused the ${what}: the judge failed` };
	}
}

export function gitPushReview(deps: GitReviewDeps): GitPushReview {
	return {
		confirm: (trigger, push, signal) => confirmed(deps, trigger, judgedPush(push), signal),
		judge: (push, _facts, signal) => judged(deps, "push", judgedPush(push), signal),
	};
}

export function ghWriteReview(deps: GitReviewDeps): GhWriteReview {
	return {
		confirm: (trigger, write, signal) => confirmed(deps, trigger, judgedGhWrite(write), signal),
		judge: (write, signal) => judged(deps, "gh write", judgedGhWrite(write), signal),
	};
}

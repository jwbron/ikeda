// The network plane's judge in pi (docs/plan.md P5, design "Network", "Modes and escalation"): the `NetworkJudge` that
// `net/decider.ts` asks about a first contact or a judged request, from srt's proxy or from the foreign-tool egress gate
// (`gate/egress.ts`), answered through the process's `JudgeGate`, so it follows the mode.
//
// `auto` asks the judge, `strict` asks the human (trigger `strict-mode`, denied without a UI), and `sandbox-only`
// denies without a model call. There the policy's registries and git hosts pass their first contact only, so their
// unjudged GETs within the budgets still pass the decider, and every request the decider sends to judgment (any other
// method, a GET with credentials, over 2 KB of URL, or past a budget) is denied like any other host's. Each verdict waits at most the judge's timeout plus
// `NETWORK_VERDICT_GRACE_MS`, the caller's deadline for the gate. Only a model's or the cache's deny counts as a
// verdict on the host: every other deny (the mode, the human, a stale allow, no gate or UI context yet) is reported as
// `unavailable`, so the decider does not record the first contact as denied and asks again later. A child rereads its
// mode from the root first (`refreshMode`), and a mode that cannot be read denies as `unavailable` before anything
// else, the policy's registries and git hosts included: an unknown mode is never taken as `sandbox-only`. Once the
// session closed (`sessionSignal`), every verdict is denied as `unavailable`, and one in flight is aborted.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { NetworkJudge, NetworkJudgeRequest, NetworkVerdict } from "../net/decider.ts";
import { canonicalHost } from "../net/host.ts";
import type { Mode } from "../state/modes.ts";
import type { GateDecision, JudgedRequest, JudgeGate } from "./judge.ts";

/** What a network verdict may take beyond the judge's own timeout (docs/plan.md P5). */
export const NETWORK_VERDICT_GRACE_MS = 5000;

/** The tool name the judge and the audit log see for a network action. */
export const NETWORK_TOOL = "network";

export interface NetworkJudgeDeps {
	/** The process's judge gate, once startup built it. */
	gate: () => JudgeGate | undefined;
	/** The latest extension context, for the human's dialogs. */
	ctx: () => ExtensionContext | undefined;
	mode: () => Mode;
	/** The policy's `judge.timeoutMs`. */
	timeoutMs: () => number;
	/** The policy's `network.registries` and `network.gitHosts`, whose first contact passes in `sandbox-only`. */
	readHosts: () => readonly string[];
	/**
	 * Rereads the mode before each verdict, as a child does from the root (P8). Returns why the mode could not be read,
	 * which denies the request as unavailable.
	 */
	refreshMode?: () => Promise<string | undefined>;
	/** Aborted when the session closes: a verdict asked for then is denied, and one in flight is aborted. */
	sessionSignal?: AbortSignal;
}

/** A network action as the gate judges it: the host, the request, and what opened it, all untrusted. */
export function judgedNetworkRequest(request: NetworkJudgeRequest): JudgedRequest {
	const target = request.origin.command === undefined ? {} : { command: request.origin.command };
	if (request.kind === "firstContact")
		return {
			action: {
				tool: NETWORK_TOOL,
				...target,
				arguments: {
					firstContact: request.host,
					...(request.port === undefined ? {} : { port: request.port }),
					...(request.origin.tool === undefined ? {} : { foreignTool: request.origin.tool }),
				},
			},
			offMachineWrite: false,
			target,
		};
	return {
		action: {
			tool: NETWORK_TOOL,
			...target,
			arguments: {
				method: request.method,
				url: request.url,
				headers: request.headers,
				why: request.why,
				...(request.bodyEncoding === undefined ? {} : { bodyEncoding: request.bodyEncoding }),
				...(request.origin.tool === undefined ? {} : { foreignTool: request.origin.tool }),
			},
			...(request.body === undefined ? {} : { bodies: [request.body] }),
		},
		offMachineWrite: request.offMachineWrite,
		target,
	};
}

/** A gate decision as the decider reads it: only a model's or the cache's deny is a verdict on the host. */
export function networkVerdict(decision: GateDecision): NetworkVerdict {
	if (decision.allowed) return { decision: "allow", reason: decision.reason, source: "model" };
	const source = decision.source === "model" || decision.source === "cache" ? decision.source : "unavailable";
	return { decision: "deny", reason: decision.reason, source };
}

/** The network plane's judge, through the process's judge gate. */
export function networkJudge(deps: NetworkJudgeDeps): NetworkJudge {
	return async (request) => {
		const unavailable = await deps.refreshMode?.();
		if (unavailable !== undefined)
			return { decision: "deny", reason: `ikeda refused ${request.host}: ${unavailable}`, source: "unavailable" };
		if (deps.sessionSignal?.aborted)
			return {
				decision: "deny",
				reason: `ikeda refused ${request.host}: the session is closed`,
				source: "unavailable",
			};
		if (deps.mode() === "sandbox-only" && request.kind === "firstContact") {
			const host = canonicalHost(request.host);
			if (host !== undefined && deps.readHosts().some((listed) => canonicalHost(listed) === host))
				return { decision: "allow", reason: "a registry or git host the policy lists", source: "policy" };
		}
		const gate = deps.gate();
		const ctx = deps.ctx();
		if (!gate || !ctx)
			return {
				decision: "deny",
				reason: `ikeda refused ${request.host}: the judge is not ready yet`,
				source: "unavailable",
			};
		const timeout = AbortSignal.timeout(deps.timeoutMs() + NETWORK_VERDICT_GRACE_MS);
		const deadline = deps.sessionSignal ? AbortSignal.any([timeout, deps.sessionSignal]) : timeout;
		return networkVerdict(await gate.decide(judgedNetworkRequest(request), ctx, deadline));
	};
}

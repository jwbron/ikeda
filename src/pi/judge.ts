// The pi side of the judge (docs/plan.md P4, design "The judge", "Modes and escalation", "When the human is asked"):
// the model adapter, the gate every judged action goes through, the human dialogs of the `hostExec-tool`,
// `strict-mode`, `ci-change`, `private-to-public`, and `escalation` triggers, and the human's authority as pi's events
// show it.
//
// The adapter calls `ctx.modelRegistry.streamSimple(model, context, options).result()`, never `complete()`, with the
// policy's `judge.model` (`<provider>/<model id>`), temperature 0, at most 512 tokens, `maxRetries: 0`,
// `disableContinuation: true`, `timeoutMs`, and a signal that aborts at `timeoutMs` or with the caller's [ledger L-129].
// The engine (`judge/judge.ts`) treats any stop reason but "stop" as the judge being unavailable.
//
// The gate follows the mode: `auto` asks the engine, `strict` asks the human (trigger `strict-mode`, denied without a
// UI), and `sandbox-only` denies without a model call. After a deny, when the engine reports an escalation (3 model
// denials in a row, 20 in the tree since the human last answered one, or 5 minutes degraded), the root pauses with a
// dialog (allow the last action once, continue, stop), audited with the trigger `escalation`. Unavailable denies never
// count toward the denial limits. Every dialog gets the caller's signal and a finite timeout (`DIALOG_TIMEOUT_MS`), so
// a UI that never answers (headless rpc) cannot hold the agent, and a dialog that times out, is dismissed, aborts, or
// fails denies.
//
// An allow holds only in the mode it was given in: `/ikeda mode` bumps a generation (`modeGen`) and makes the engine's
// calls in flight stale (`invalidateGeneration`), so their verdicts never enter the cache or grant a path, and an allow
// whose judge call or dialog was in flight across a mode change, or across the session's close, is turned into a deny
// when it returns. Callers check it again (`staleReason`) once they hold the exclusivity lock, just before the action
// runs. A closed session starts no judge call and no dialog: the close is checked after the mode is reread and again
// right before the model call, and every call and dialog gets the session's signal (`sessionSignal`), which the close
// aborts.
//
// Authority: in the root (no child environment, `startup/child.ts`) the `input` event's text is the human's when its
// source is `interactive` or `rpc`, never `extension` (pi 1.8.0 rpc-mode.js sends `rpc`, print mode `interactive`,
// orchestrator decision of P4 Unit 2). In TUI mode `ctx.ui.onTerminalInput` feeds raw bracketed pastes to
// `BracketedPasteBuffer`, and `splitTypedAndPasted` moves them, and what the heuristics find, to the untrusted section.
// `ask_user_question` answers count only as `extractAskUserAuthority` verifies them. Both are written to the tree
// service before they count: the judge reads the authority the tree committed (`AuthorityRecorder.authority`), so a
// failed tree write leaves nothing live that the tree does not hold. A child (P8) takes neither from its own events: it
// reads the root's from the tree service.
import { createHash } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { dialogText, quotedBlock, quotedList } from "../approval/lane.ts";
import type { Json } from "../audit/log.ts";
import type { HumanTrigger } from "../gate/toolcall.ts";
import type { CallJudgeModel, EscalationReason, JudgeEngine, JudgeStatus, ModelReply } from "../judge/judge.ts";
import {
	type AskUserAnswer,
	DENY_INSTRUCTION,
	formatDenyReason,
	type JudgeFacts,
	type JudgeInput,
	type JudgePrompt,
	type UntrustedAction,
	type UserAuthority,
} from "../judge/prompt.ts";
import {
	ASK_USER_TOOL,
	type AuthorityEvent,
	BracketedPasteBuffer,
	extractAskUserAuthority,
	splitTypedAndPasted,
} from "../judge/typed.ts";
import type { Mode } from "../state/modes.ts";

type Registry = ExtensionContext["modelRegistry"];
type StreamArgs = Parameters<Registry["streamSimple"]>;
type JudgeModel = StreamArgs[0];
type JudgeContext = StreamArgs[1];

/** How long a dialog of the gate waits for the human before it denies, by default. */
export const DIALOG_TIMEOUT_MS = 120_000;

/** The judge's longest answer, in tokens: one short verdict object. */
export const JUDGE_MAX_TOKENS = 512;

/** Whether an `input` event's text is the human's in the root. Never an extension's. */
export const isHumanInput = (source: string): boolean => source === "interactive" || source === "rpc";

/** The pinned judge model from the policy's `judge.model`, written `<provider>/<model id>`, or why there is none. */
export function resolveJudgeModel(registry: Registry, spec: string | undefined): JudgeModel | string {
	if (spec === undefined) return "no judge model is configured (judge.model in the policy)";
	const slash = spec.indexOf("/");
	if (slash <= 0 || slash === spec.length - 1) return `judge.model ${spec} is not <provider>/<model id>`;
	const model = registry.find(spec.slice(0, slash), spec.slice(slash + 1));
	return model ?? `the judge model ${spec} is not known to pi`;
}

/** The judge prompt as a model context: the system prompt and one user message. */
export function judgeContext(prompt: JudgePrompt, now: () => number): JudgeContext {
	return {
		systemPrompt: prompt.systemPrompt,
		messages: [{ role: "user", content: prompt.userMessage, timestamp: now() }],
	};
}

/**
 * The model call through pi's registry. `registry()` gives the latest context's registry. A missing registry or model
 * throws, which the engine takes for the judge being unavailable.
 */
export function modelRegistryJudge(options: {
	registry: () => Registry | undefined;
	spec: string | undefined;
	timeoutMs: number;
	now: () => number;
	/**
	 * Takes the cost of each model call that answered (`usage.cost.total`), as a child records it for its parent's spend
	 * cap (`subagent/handshake.ts` `JUDGE_USAGE_ENTRY`). Called before the answer is returned.
	 */
	onCost?: (costUsd: number | undefined) => void;
}): CallJudgeModel {
	return async (prompt, signal): Promise<ModelReply> => {
		const registry = options.registry();
		if (!registry) throw new Error("pi has not given ikeda a model registry yet");
		const model = resolveJudgeModel(registry, options.spec);
		if (typeof model === "string") throw new Error(model);
		const deadline = AbortSignal.any([AbortSignal.timeout(options.timeoutMs), signal]);
		const message = await registry
			.streamSimple(model, judgeContext(prompt, options.now), {
				temperature: 0,
				maxTokens: JUDGE_MAX_TOKENS,
				maxRetries: 0,
				timeoutMs: options.timeoutMs,
				signal: deadline,
				disableContinuation: true,
			})
			.result();
		options.onCost?.(message.usage?.cost?.total);
		const text = message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
		return { stopReason: message.stopReason, text };
	};
}

export const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex");

/** One action to judge, as the gate sees it. */
export interface JudgedRequest {
	action: UntrustedAction;
	/** Whether the action writes off this machine: its allow is never cached and grants no path. */
	offMachineWrite: boolean;
	/** The visibility of the off-machine target, a host fact (`floor/visibility.ts`). Default `none`. */
	targetVisibility?: JudgeFacts["targetVisibility"];
	/** Canonical paths an allow grants until the next user message (`judge/cache.ts`). */
	grantPaths?: readonly string[];
	/** For the audit log and a dialog: the command, path, or target. */
	target: { command?: string; path?: string; paths?: readonly string[] };
}

export type GateDecision =
	/** `modeGen`: the mode generation the decision began in, which `staleReason` compares with the current one. */
	| { allowed: true; by: "judge" | "human" | "escalation"; reason: string; modeGen: number }
	| { allowed: false; reason: string; source: "model" | "cache" | "unavailable" | "mode" | "human" };
export type GateAllow = Extract<GateDecision, { allowed: true }>;

export interface JudgeGateDeps {
	engine: JudgeEngine;
	mode: () => Mode;
	/** The policy's `judge.policy` sections. */
	policy: () => Record<string, string>;
	authority: () => UserAuthority;
	/** The pasted blocks of the latest user message, for the untrusted section. */
	pasted: () => readonly string[];
	treeReadPrivate: () => boolean;
	/**
	 * Counts a model deny in the session tree (`escalations.judgeDenials`). Awaited before the escalation check, so the
	 * session limit counts this deny, a child's included once the root's tree service answered.
	 */
	countDenial: () => void | Promise<void>;
	/**
	 * After the human answered an escalation dialog: moves the tree's acknowledged watermark up to its denial count, so
	 * the session limit counts again from there.
	 */
	acknowledgeEscalation: () => void;
	/** How long a dialog waits for the human before it denies. Default `DIALOG_TIMEOUT_MS`. */
	dialogTimeoutMs?: number;
	/** The engine's status after a call, for the session state and the footer. */
	statusChanged: (status: JudgeStatus) => void;
	audit: (kind: string, data: Record<string, Json>) => void;
	/** Whether this process is the root, which pauses on an escalation. A child fails with a report instead (P8). */
	root: boolean;
	/**
	 * A child's escalation (P8): ends the child with the report, since a child never asks the human. Called with the
	 * reason instead of the dialog.
	 */
	endChild?: (report: string) => void;
	/**
	 * Rereads the mode before every judged action, as a child does from the root's tree service (the stricter of the
	 * root's mode and the policy default, P8). A change bumps the mode generation before the action is decided. Returns
	 * why the mode could not be read, which denies the action as unavailable, never decided in a fallback mode.
	 */
	refreshMode?: () => Promise<string | undefined>;
	/** The mode generation, bumped by every mode change (`/ikeda mode`). */
	modeGen: () => number;
	/** Whether the session is closed. */
	closed: () => boolean;
	/**
	 * Aborted when the session closes: every judge call and dialog gets it beside the caller's signal, so a close ends
	 * them at once.
	 */
	sessionSignal?: AbortSignal;
}

/** The triggers of the gate's one-action dialogs. */
export type DialogTrigger = HumanTrigger | "ci-change" | "private-to-public";

const DIALOG_TITLES: Record<DialogTrigger, string> = {
	"hostExec-tool": "ikeda: allow this tool, which runs on the host outside the sandbox?",
	"strict-mode": "ikeda: strict mode, allow this action?",
	"ci-change": "ikeda: allow this push, which changes CI configuration?",
	"private-to-public": "ikeda: allow this write to a public repository, after this session read private data?",
};

export const ESCALATION_CHOICES = [
	"Allow the last action once",
	"Continue (keep the denial)",
	"Stop the agent",
] as const;

const ESCALATION_TEXT: Record<EscalationReason, string> = {
	consecutive: "the judge denied several actions in a row",
	session: "the judge denied many actions in this session",
	degraded: "the judge has been unavailable for several minutes",
};

const auditAction = (request: JudgedRequest): Record<string, Json> => ({
	tool: request.action.tool,
	...(request.target.command !== undefined ? { command: request.target.command } : {}),
	...(request.target.path !== undefined ? { path: request.target.path } : {}),
	...(request.target.paths !== undefined ? { target: request.target.paths.join(" ") } : {}),
});

/**
 * The untrusted part of a dialog: the tool, its command or paths, its arguments, and every body it sends whole (a
 * network request's, with its encoding), each escaped and set apart.
 */
function dialogBody(request: JudgedRequest): string {
	const { action, target } = request;
	const parts = [`The agent asks to run ${dialogText(action.tool)}.`];
	if (action.reason !== undefined) parts.push("", quotedBlock("Reason", action.reason));
	if (target.command !== undefined) parts.push("", quotedBlock("Command", target.command));
	if (target.path !== undefined) parts.push("", quotedList("Path", [target.path]));
	if (target.paths !== undefined) parts.push("", quotedList("Paths", [...target.paths]));
	if (action.script !== undefined)
		parts.push("", quotedBlock(`Script ${action.script.path} (sha256 ${action.script.sha256})`, action.script.content));
	if (action.arguments !== undefined)
		parts.push("", quotedBlock("Arguments", JSON.stringify(action.arguments, null, 2) ?? ""));
	const encoding = bodyEncodingLabel(action.arguments?.bodyEncoding);
	for (const [index, body] of (action.bodies ?? []).entries())
		parts.push("", quotedBlock(`Body ${index + 1} of ${action.bodies?.length ?? 0} (${encoding})`, body));
	return parts.join("\n");
}

/** How a dialog names the encoding of an action's bodies: the network plane's `bodyEncoding`, or text. */
function bodyEncodingLabel(encoding: unknown): string {
	if (encoding === "base64") return "base64, not UTF-8 text";
	return encoding === "utf8" || encoding === undefined ? "UTF-8 text" : "unknown encoding";
}

/** Every judged action goes through one gate per pi process. */
export class JudgeGate {
	readonly #deps: JudgeGateDeps;

	constructor(deps: JudgeGateDeps) {
		this.#deps = deps;
	}

	/** On each new user message: drops cached verdicts and path grants (`JudgeEngine.clearOnUserMessage`). */
	clearOnUserMessage(): void {
		this.#deps.engine.clearOnUserMessage();
	}

	/**
	 * On each mode change: the engine's calls in flight go stale (`JudgeEngine.invalidateGeneration`), so a verdict
	 * asked for in the old mode never enters the cache or grants a path.
	 */
	invalidateGeneration(): void {
		this.#deps.engine.invalidateGeneration();
	}

	/** The engine's state, for tests and `/ikeda doctor`. */
	engineState(): ReturnType<JudgeEngine["state"]> {
		return this.#deps.engine.state();
	}

	/** The judge's input for an action: the policy, the facts, the human's authority, and the untrusted action. */
	input(
		action: UntrustedAction,
		offMachineWrite: boolean,
		targetVisibility: JudgeFacts["targetVisibility"] = "none",
	): JudgeInput {
		const pasted = this.#deps.pasted();
		const facts: JudgeFacts = {
			targetVisibility,
			treeReadPrivate: this.#deps.treeReadPrivate(),
			offMachineWrite,
		};
		return {
			policy: this.#deps.policy(),
			facts,
			authority: this.#deps.authority(),
			action: pasted.length > 0 ? { ...action, pasted: [...pasted] } : action,
		};
	}

	/**
	 * Why an allow no longer holds: the mode changed since its decision began, or the session closed. Undefined while it
	 * holds.
	 */
	staleReason(decision: GateAllow): string | undefined {
		if (this.#deps.closed())
			return formatDenyReason("the session closed after this action was allowed, so the approval no longer holds");
		if (this.#deps.modeGen() !== decision.modeGen)
			return formatDenyReason(
				"the mode changed while this action was being decided, so its approval no longer holds. Ask again in the new mode",
			);
		return undefined;
	}

	/** An allow that went stale while it was decided, turned into a deny and audited. Anything else as it is. */
	#fresh(request: JudgedRequest, decision: GateDecision): GateDecision {
		if (!decision.allowed) return decision;
		const stale = this.staleReason(decision);
		if (stale === undefined) return decision;
		return this.#stale(request, decision.by, stale);
	}

	/** The deny, audited, when the mode reread before an action (`refreshMode`) could not be read. */
	async #modeUnavailable(request: JudgedRequest): Promise<GateDecision | undefined> {
		const why = await this.#deps.refreshMode?.();
		if (why === undefined) return undefined;
		this.#deps.audit("judge", { ...auditAction(request), decision: "deny", source: "unavailable", reason: why });
		return {
			allowed: false,
			reason: formatDenyReason(`${request.action.tool} was not decided: ${why}`),
			source: "unavailable",
		};
	}

	/**
	 * The deny, audited, for an action asked about once the session closed, so a closed session never starts a judge
	 * call or a dialog. Undefined while it is open.
	 */
	#closedDeny(request: JudgedRequest): GateDecision | undefined {
		if (!this.#deps.closed()) return undefined;
		const reason = "the session is closed";
		this.#deps.audit("judge", { ...auditAction(request), decision: "deny", source: "unavailable", reason });
		return {
			allowed: false,
			reason: formatDenyReason(`${request.action.tool} was not decided: ${reason}`),
			source: "unavailable",
		};
	}

	/** The caller's signal joined with the session's, which a close aborts. */
	#signal(signal: AbortSignal | undefined): AbortSignal | undefined {
		const session = this.#deps.sessionSignal;
		if (!session) return signal;
		return signal ? AbortSignal.any([signal, session]) : session;
	}

	/** The deny for a decision the mode or a close made stale, audited. */
	#stale(request: JudgedRequest, by: GateAllow["by"], reason: string): GateDecision {
		this.#deps.audit("judge_stale", { ...auditAction(request), by, mode: this.#deps.mode() });
		return { allowed: false, reason, source: "mode" };
	}

	/** Decides one judged action in the current mode. Never throws for a judge failure: that denies. */
	async decide(request: JudgedRequest, ctx: ExtensionContext, signal?: AbortSignal): Promise<GateDecision> {
		const unavailable = (await this.#modeUnavailable(request)) ?? this.#closedDeny(request);
		if (unavailable) return unavailable;
		const modeGen = this.#deps.modeGen();
		return this.#fresh(request, await this.#decide(request, ctx, this.#signal(signal), modeGen));
	}

	async #decide(
		request: JudgedRequest,
		ctx: ExtensionContext,
		signal: AbortSignal | undefined,
		modeGen: number,
	): Promise<GateDecision> {
		const mode = this.#deps.mode();
		if (mode === "sandbox-only") {
			const reason = formatDenyReason(
				`${request.action.tool} needs the judge, and sandbox-only mode denies every judged action without asking it`,
			);
			this.#deps.audit("judge", { ...auditAction(request), mode, decision: "deny", source: "mode" });
			return { allowed: false, reason, source: "mode" };
		}
		if (mode === "strict") return this.#human("strict-mode", request, ctx, signal, modeGen);
		const { engine } = this.#deps;
		// Checked again right before the model call: a close while the mode was being read starts none.
		const closed = this.#closedDeny(request);
		if (closed) return closed;
		const decision = await engine.judge(
			{
				input: this.input(request.action, request.offMachineWrite, request.targetVisibility),
				...(request.grantPaths ? { grantPaths: request.grantPaths } : {}),
			},
			signal,
		);
		this.#deps.statusChanged(engine.status);
		this.#deps.audit("judge", {
			...auditAction(request),
			mode,
			decision: decision.decision,
			source: decision.source,
			reason: decision.reason,
			...(decision.policy !== undefined ? { policy: decision.policy } : {}),
			...(decision.detail !== undefined ? { detail: decision.detail } : {}),
		});
		if (decision.decision === "allow") return { allowed: true, by: "judge", reason: decision.reason, modeGen };
		// A verdict the engine dropped because the mode changed meanwhile reads as the stale allow it may have been.
		if (decision.source === "unavailable" && this.#deps.modeGen() !== modeGen) {
			const stale = this.staleReason({ allowed: true, by: "judge", reason: decision.reason, modeGen });
			if (stale !== undefined) return this.#stale(request, "judge", stale);
		}
		const denied: GateDecision = { allowed: false, reason: decision.reason, source: decision.source };
		if (decision.source !== "unavailable") {
			try {
				await this.#deps.countDenial();
			} catch (error) {
				// The deny stands. ikeda's count never throws: it closes the session when the tree did not take it.
				this.#deps.audit("judge_denial_uncounted", {
					...auditAction(request),
					error: error instanceof Error ? error.message : String(error),
				});
			}
			// A close while the count was made (its failure, say) asks no one.
			if (this.#deps.closed()) return denied;
		}
		const escalation = engine.escalation();
		if (escalation === undefined) return denied;
		return this.#escalate(escalation, request, denied, ctx, signal, modeGen);
	}

	/** A dialog's options: the caller's signal, and the timeout after which it is dismissed. */
	#dialogOptions(signal: AbortSignal | undefined): { signal?: AbortSignal; timeout: number } {
		return { ...(signal ? { signal } : {}), timeout: this.#deps.dialogTimeoutMs ?? DIALOG_TIMEOUT_MS };
	}

	/**
	 * Asks the human about one action (`hostExec-tool`, `strict-mode`, or the git broker's `ci-change` and
	 * `private-to-public`). Denied without a UI, and when the dialog times out, aborts with `signal`, or fails.
	 */
	async human(
		trigger: DialogTrigger,
		request: JudgedRequest,
		ctx: ExtensionContext,
		signal?: AbortSignal,
	): Promise<GateDecision> {
		const unavailable = (await this.#modeUnavailable(request)) ?? this.#closedDeny(request);
		if (unavailable) return unavailable;
		const modeGen = this.#deps.modeGen();
		return this.#fresh(request, await this.#human(trigger, request, ctx, this.#signal(signal), modeGen));
	}

	async #human(
		trigger: DialogTrigger,
		request: JudgedRequest,
		ctx: ExtensionContext,
		signal: AbortSignal | undefined,
		modeGen: number,
	): Promise<GateDecision> {
		const action = auditAction(request);
		if (!ctx.hasUI) {
			this.#deps.audit("prompt", { trigger, action, answer: "no-ui", outcome: "denied" });
			return {
				allowed: false,
				reason: formatDenyReason(
					`${request.action.tool} needs the human's approval, and there is no human at a terminal`,
				),
				source: "human",
			};
		}
		const title = DIALOG_TITLES[trigger];
		let allowed: boolean;
		try {
			allowed = (await ctx.ui.confirm(title, dialogBody(request), this.#dialogOptions(signal))) === true;
		} catch {
			allowed = false;
		}
		if (signal?.aborted) allowed = false;
		this.#deps.audit("prompt", {
			trigger,
			action,
			answer: allowed ? "allow" : "deny",
			outcome: allowed ? "allowed" : "denied",
		});
		if (allowed) return { allowed: true, by: "human", reason: "the human allowed it", modeGen };
		return {
			allowed: false,
			reason: `The human denied ${request.action.tool}. Do not try it again another way.\n${DENY_INSTRUCTION}`,
			source: "human",
		};
	}

	/** The escalation dialog after a deny: allow the last action once, continue with the deny, or stop the agent. */
	async #escalate(
		why: EscalationReason,
		request: JudgedRequest,
		denied: Extract<GateDecision, { allowed: false }>,
		ctx: ExtensionContext,
		signal: AbortSignal | undefined,
		modeGen: number,
	): Promise<GateDecision> {
		const action = auditAction(request);
		if (!this.#deps.root) {
			this.#deps.audit("prompt", { trigger: "escalation", reason: why, action, answer: "child", outcome: "denied" });
			this.#deps.endChild?.(`subagent escalation: ${ESCALATION_TEXT[why]}, and a subagent stops instead of asking`);
			return denied;
		}
		if (!ctx.hasUI) {
			this.#deps.audit("prompt", { trigger: "escalation", reason: why, action, answer: "no-ui", outcome: "denied" });
			return denied;
		}
		const message = [
			`ikeda paused this session: ${ESCALATION_TEXT[why]}.`,
			"",
			dialogBody(request),
			"",
			quotedBlock("The last denial", denied.reason),
		].join("\n");
		let choice: string | undefined;
		try {
			choice = await ctx.ui.select(message, [...ESCALATION_CHOICES], this.#dialogOptions(signal));
		} catch {
			this.#deps.audit("prompt", { trigger: "escalation", reason: why, action, answer: "failed", outcome: "denied" });
			return denied;
		}
		// No answer (a timeout, an abort, a dismissal) keeps the denial and asks again at the next one.
		if (choice === undefined || signal?.aborted) {
			this.#deps.audit("prompt", { trigger: "escalation", reason: why, action, answer: "none", outcome: "denied" });
			return denied;
		}
		this.#deps.engine.acknowledgeEscalation();
		this.#deps.acknowledgeEscalation();
		const answer =
			choice === ESCALATION_CHOICES[0] ? "allow-once" : choice === ESCALATION_CHOICES[2] ? "stop" : "continue";
		this.#deps.audit("prompt", {
			trigger: "escalation",
			reason: why,
			action,
			answer,
			outcome: answer === "allow-once" ? "allowed" : "denied",
		});
		if (answer === "allow-once")
			return { allowed: true, by: "escalation", reason: "the human allowed it once", modeGen };
		if (answer === "stop") {
			ctx.abort();
			return {
				allowed: false,
				reason: `The human stopped the agent after repeated judge denials. Stop and wait for the human.\n${DENY_INSTRUCTION}`,
				source: "human",
			};
		}
		return denied;
	}
}

/**
 * The human's authority in the root, as pi's events show it, handed to `persist` (the tree service) before it counts.
 * `authority()` is what the tree committed (`committed`), so nothing a failed write left out is ever shown as authority.
 */
export class AuthorityRecorder {
	readonly pastes = new BracketedPasteBuffer();
	readonly #declared: () => Readonly<Record<string, unknown>>;
	readonly #persistTyped: (text: string) => void;
	readonly #persistAnswers: (answers: readonly AskUserAnswer[]) => void;
	readonly #committed: () => UserAuthority;
	#pasted: string[] = [];
	/** The call ids of the answers the tree committed, so none is handed over twice. */
	readonly #answered = new Set<string>();
	/** Every tool call and result, the inputs and details of `ask_user_question` only, for the id checks. */
	readonly #events: AuthorityEvent[] = [];

	constructor(options: {
		declared: () => Readonly<Record<string, unknown>>;
		/** Commits a typed message to the tree. Throws when it could not. */
		persistTyped: (text: string) => void;
		/** Commits answers to the tree. Throws when it could not. */
		persistAnswers: (answers: readonly AskUserAnswer[]) => void;
		/** The authority the tree holds now. */
		committed: () => UserAuthority;
	}) {
		this.#declared = options.declared;
		this.#persistTyped = options.persistTyped;
		this.#persistAnswers = options.persistAnswers;
		this.#committed = options.committed;
	}

	/**
	 * One human message from `input`: its pastes for the untrusted section until the next one, and its typed part
	 * committed to the tree. Throws when the tree did not take it, which then carries no authority.
	 */
	message(text: string): void {
		const split = splitTypedAndPasted(text, this.pastes.take());
		this.#pasted = split.pasted;
		this.#persistTyped(split.typed);
	}

	toolCall(event: {
		toolName: string;
		toolCallId: string;
		parentToolCallId?: string | undefined;
		input: unknown;
	}): void {
		const ask = event.toolName === ASK_USER_TOOL;
		this.#events.push({
			type: "tool_call",
			toolName: event.toolName,
			toolCallId: event.toolCallId,
			parentToolCallId: event.parentToolCallId,
			input: ask ? structuredClone(event.input) : null,
		});
	}

	/**
	 * A tool result. For `ask_user_question`, the newly verified answers are committed to the tree. Throws when the tree
	 * did not take them, which then carry no authority (a later answer's commit takes them again).
	 */
	toolResult(event: {
		toolName: string;
		toolCallId: string;
		parentToolCallId?: string | undefined;
		isError: boolean;
		details: unknown;
	}): void {
		const ask = event.toolName === ASK_USER_TOOL;
		this.#events.push({
			type: "tool_result",
			toolName: event.toolName,
			toolCallId: event.toolCallId,
			parentToolCallId: event.parentToolCallId,
			isError: event.isError,
			details: ask ? structuredClone(event.details) : null,
			content: [],
		});
		if (!ask) return;
		const fresh = extractAskUserAuthority(this.#events, this.#declared()).filter(
			(answer) => !this.#answered.has(answer.toolCallId),
		);
		if (fresh.length === 0) return;
		this.#persistAnswers(fresh);
		for (const answer of fresh) this.#answered.add(answer.toolCallId);
	}

	/** The authority the tree committed: the typed messages and answers the judge may count. */
	authority(): UserAuthority {
		const { typed, answers } = this.#committed();
		return { typed: [...typed], answers: answers.map((answer) => ({ ...answer })) };
	}

	pasted(): readonly string[] {
		return [...this.#pasted];
	}
}

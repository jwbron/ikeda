// The judge (docs/plan.md P4 `judge/judge.ts`, design "The judge", "Modes and escalation", and "Fail closed"). One
// engine per pi process: it answers from the cache when it can, otherwise asks the model once with a deadline and reads
// one verdict. A thrown error, a timeout, an abort, a stop reason other than "stop", or text that is not one verdict
// makes the judge unavailable for that call, which denies with a retry reason and is never cached. So does a verdict
// that arrives when the deadline or the caller has already aborted, an action that is not bounded plain JSON (prompt.ts
// `boundUntrustedJson`), and a verdict that comes back after a new user message or a mode change, since it judged
// against authority or a mode that has since changed: it never enters the cache or grants a path.
//
// Circuit breaker: 5 consecutive failures open it for 60 s and set the status to `degraded`. While open, every call
// denies at once without a model call, cached verdicts and path grants included. After 60 s one call probes the model
// (a cached deny still answers without it): success closes the breaker and sets `active`, and failure opens it for
// another 60 s. Each opening starts a new breaker generation, and only a call admitted in the current generation moves
// the breaker, so a call already in flight when it opened cannot close it or extend it. `escalation()` reports when the
// human should be asked: after `escalateAfter.consecutive` model denials in a row, after `escalateAfter.session` model
// denials in the session tree since the human last answered an escalation (`sessionDenials`, which the caller reads from
// the tree's count and its acknowledged watermark, and this process's own count without one), or after
// `escalateAfter.degradedMinutes` of `degraded`. Unavailable denials never count toward escalation. A threshold of 0 escalates at once, the stricter
// reading.
//
// Pure: the model call, the clock, the hash, and the deadline timer are injected. The pi adapter calls
// `ctx.modelRegistry.streamSimple(...).result()` with the pinned model, temperature 0, `maxRetries: 0`, and
// `disableContinuation: true`, and passes the signal it is given [ledger L-129].
import { JudgeCache, type JudgeHash, type JudgeOutcome } from "./cache.ts";
import {
	boundUntrustedJson,
	buildJudgePrompt,
	formatDenyReason,
	type JudgeInput,
	type JudgePrompt,
	parseJudgeResponse,
	type UntrustedAction,
	UntrustedJsonError,
} from "./prompt.ts";

export const DEFAULT_TIMEOUT_MS = 15_000;
export const BREAKER_FAILURES = 5;
export const BREAKER_OPEN_MS = 60_000;
export const DEFAULT_ESCALATE_AFTER: EscalateAfter = { consecutive: 3, session: 20, degradedMinutes: 5 };

export interface EscalateAfter {
	consecutive: number;
	session: number;
	degradedMinutes: number;
}

/** The model's answer: its stop reason and its text. */
export interface ModelReply {
	stopReason: string;
	text: string;
}

export type CallJudgeModel = (prompt: JudgePrompt, signal: AbortSignal) => Promise<ModelReply>;

export interface JudgeEngineOptions {
	callModel: CallJudgeModel;
	now: () => number;
	hash: JudgeHash;
	timeoutMs?: number;
	/** Starts the deadline that aborts a model call after `timeoutMs`. Defaults to `setTimeout`. */
	setTimer?: (onDeadline: () => void, ms: number) => unknown;
	/** Cancels a deadline once the model call settles. Defaults to `clearTimeout`. */
	clearTimer?: (timer: unknown) => void;
	escalateAfter?: Partial<EscalateAfter>;
	/**
	 * The model denials in the whole session tree since the human last answered an escalation, which
	 * `escalateAfter.session` is compared with. Undefined (or no function) falls back to this engine's own count.
	 */
	sessionDenials?: () => number | undefined;
}

export interface JudgeRequest {
	input: JudgeInput;
	/** Canonical paths an allow grants until the next user message, and which, all granted, allow without a model call. */
	grantPaths?: readonly string[];
}

export type JudgeStatus = "active" | "degraded";
export type EscalationReason = "consecutive" | "session" | "degraded";

export interface JudgeDecision {
	decision: "allow" | "deny";
	/** For a deny, already formatted by `formatDenyReason`. */
	reason: string;
	policy?: string;
	/** `cache` covers cached verdicts and path grants. `unavailable` is a deny without a verdict. */
	source: "model" | "cache" | "unavailable";
	/** Why the judge was unavailable, for the audit log. */
	detail?: string;
}

export interface JudgeEngineState {
	status: JudgeStatus;
	degradedSince: number | undefined;
	consecutiveFailures: number;
	breakerOpenUntil: number | undefined;
	consecutiveDenials: number;
	sessionDenials: number;
}

class Unavailable extends Error {}

/**
 * Calls `callModel` unless `signal` has already aborted, and rejects with `Unavailable` once it aborts, so a model call
 * that ignores its signal still ends. Handlers are attached to the call's promise at once, so a late rejection is
 * never unhandled.
 */
function callUntilAborted(callModel: CallJudgeModel, prompt: JudgePrompt, signal: AbortSignal): Promise<ModelReply> {
	return new Promise<ModelReply>((resolve, reject) => {
		if (signal.aborted) {
			reject(new Unavailable("aborted before the call"));
			return;
		}
		const onAbort = () => reject(new Unavailable("timed out or aborted"));
		signal.addEventListener("abort", onAbort, { once: true });
		const settle = () => signal.removeEventListener("abort", onAbort);
		let work: Promise<ModelReply>;
		try {
			work = Promise.resolve(callModel(prompt, signal));
		} catch (error) {
			settle();
			reject(error);
			return;
		}
		work.then(
			(value) => {
				settle();
				resolve(value);
			},
			(error: unknown) => {
				settle();
				reject(error);
			},
		);
	});
}

export class JudgeEngine {
	readonly #callModel: CallJudgeModel;
	readonly #now: () => number;
	readonly #timeoutMs: number;
	readonly #setTimer: (onDeadline: () => void, ms: number) => unknown;
	readonly #clearTimer: (timer: unknown) => void;
	readonly #escalateAfter: EscalateAfter;
	readonly #treeDenials: (() => number | undefined) | undefined;
	readonly #cache: JudgeCache;
	#status: JudgeStatus = "active";
	#degradedSince: number | undefined;
	#failures = 0;
	#openUntil: number | undefined;
	#probing = false;
	/** Starts again at each opening of the breaker. Only a call admitted in the current generation moves the breaker. */
	#breakerGen = 0;
	/** Counts user messages and mode changes. A verdict asked for under an earlier one is stale. */
	#verdictGen = 0;
	#consecutiveDenials = 0;
	#sessionDenials = 0;

	constructor(options: JudgeEngineOptions) {
		this.#callModel = options.callModel;
		this.#now = options.now;
		this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.#setTimer = options.setTimer ?? ((onDeadline, ms) => setTimeout(onDeadline, ms));
		this.#clearTimer =
			options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout> | undefined));
		this.#escalateAfter = { ...DEFAULT_ESCALATE_AFTER, ...options.escalateAfter };
		this.#treeDenials = options.sessionDenials;
		this.#cache = new JudgeCache(options.hash);
	}

	/** Judges one action. Never throws for a model failure or an unjudgeable action: those are unavailable denies. */
	async judge(request: JudgeRequest, signal?: AbortSignal): Promise<JudgeDecision> {
		const verdictGen = this.#verdictGen;
		if (signal?.aborted) return this.#unavailable("the call was aborted before the judge was asked");
		let input: JudgeInput;
		let prompt: JudgePrompt;
		try {
			const action = boundUntrustedJson(request.input.action) as UntrustedAction;
			input = { ...request.input, action };
			prompt = buildJudgePrompt(input);
		} catch (error) {
			if (error instanceof UntrustedJsonError)
				return this.#unavailable(`the action cannot be judged: ${error.message}`);
			throw error;
		}
		const { action, facts } = input;

		const open = this.#openUntil !== undefined;
		if (this.#openUntil !== undefined && (this.#now() < this.#openUntil || this.#probing))
			return this.#unavailable("the circuit breaker is open");
		const cached = this.#cache.lookup(action, facts);
		if (cached && (!open || cached.decision === "deny"))
			return this.#decided({ source: "model", verdict: cached }, "cache");
		const paths = request.grantPaths ?? [];
		if (!open && this.#cache.pathsGranted(paths, facts)) {
			this.#consecutiveDenials = 0;
			return {
				decision: "allow",
				reason: "a path grant from earlier in this user message covers every path",
				source: "cache",
			};
		}

		const breakerGen = this.#breakerGen;
		if (open) this.#probing = true;
		let outcome: JudgeOutcome;
		try {
			outcome = await this.#ask(prompt, signal);
		} finally {
			if (open) this.#probing = false;
		}
		// The caller may abort after the verdict arrived and before this continuation, and an aborted call allows nothing.
		if (outcome.source === "model" && signal?.aborted)
			outcome = { source: "unavailable", reason: "the call was aborted before the verdict was used" };
		// Every opening bumps the generation, and while open only the probe reaches the model, so a matching generation
		// means a call admitted while closed with the breaker still closed, or the current probe.
		if (breakerGen === this.#breakerGen) {
			if (outcome.source === "unavailable") this.#failed();
			else this.#succeeded();
		}
		if (outcome.source === "unavailable") return this.#unavailable(outcome.reason);
		if (verdictGen !== this.#verdictGen)
			return this.#unavailable("a new user message or a mode change arrived while the judge was deciding");
		this.#cache.remember(action, facts, outcome);
		if (outcome.verdict.decision === "allow") this.#cache.grantPaths(paths, facts);
		return this.#decided(outcome, "model");
	}

	async #ask(prompt: JudgePrompt, signal: AbortSignal | undefined): Promise<JudgeOutcome> {
		const deadline = new AbortController();
		const combined = signal ? AbortSignal.any([deadline.signal, signal]) : deadline.signal;
		const timer = this.#setTimer(() => deadline.abort(), this.#timeoutMs);
		let reply: ModelReply;
		try {
			reply = await callUntilAborted(this.#callModel, prompt, combined);
		} catch (error) {
			const why =
				error instanceof Unavailable || combined.aborted
					? `no answer within ${this.#timeoutMs} ms or the call was aborted`
					: "the model call failed";
			return { source: "unavailable", reason: why };
		} finally {
			this.#clearTimer(timer);
		}
		// The deadline or the caller may abort after the reply settled and before this continuation.
		if (combined.aborted)
			return { source: "unavailable", reason: `no answer within ${this.#timeoutMs} ms or the call was aborted` };
		if (reply.stopReason !== "stop")
			return { source: "unavailable", reason: `the model stopped with ${reply.stopReason}` };
		const verdict = parseJudgeResponse(reply.text);
		if (!verdict) return { source: "unavailable", reason: "the model's answer was not a verdict" };
		return { source: "model", verdict };
	}

	#decided(outcome: Extract<JudgeOutcome, { source: "model" }>, source: "model" | "cache"): JudgeDecision {
		const { verdict } = outcome;
		if (verdict.decision === "allow") this.#consecutiveDenials = 0;
		else {
			this.#consecutiveDenials++;
			this.#sessionDenials++;
		}
		const decision: JudgeDecision = {
			decision: verdict.decision,
			reason: verdict.decision === "deny" ? formatDenyReason(verdict.reason) : verdict.reason,
			source,
		};
		if (verdict.policy !== undefined) decision.policy = verdict.policy;
		return decision;
	}

	#unavailable(detail: string): JudgeDecision {
		return {
			decision: "deny",
			reason: formatDenyReason(`the judge is unavailable (${detail}), so this action was not judged. Retry later.`),
			source: "unavailable",
			detail,
		};
	}

	#failed(): void {
		this.#failures++;
		if (this.#failures < BREAKER_FAILURES) return;
		const now = this.#now();
		this.#breakerGen++;
		this.#openUntil = now + BREAKER_OPEN_MS;
		if (this.#status === "active") {
			this.#status = "degraded";
			this.#degradedSince = now;
		}
	}

	#succeeded(): void {
		this.#failures = 0;
		this.#openUntil = undefined;
		this.#status = "active";
		this.#degradedSince = undefined;
	}

	/** Why the human should be asked now, or undefined. */
	escalation(): EscalationReason | undefined {
		const after = this.#escalateAfter;
		if (this.#consecutiveDenials >= after.consecutive) return "consecutive";
		if ((this.#treeDenials?.() ?? this.#sessionDenials) >= after.session) return "session";
		if (this.#degradedSince !== undefined && this.#now() - this.#degradedSince >= after.degradedMinutes * 60_000)
			return "degraded";
		return undefined;
	}

	/**
	 * After the human answered an escalation: this engine's denial counts start again, and so does the degraded clock.
	 * The caller moves the tree's acknowledged watermark (`sessionDenials`) itself.
	 */
	acknowledgeEscalation(): void {
		this.#consecutiveDenials = 0;
		this.#sessionDenials = 0;
		if (this.#degradedSince !== undefined) this.#degradedSince = this.#now();
	}

	/** On each new user message: drops cached allows, path grants, and model denies, and makes calls in flight stale. */
	clearOnUserMessage(): void {
		this.#verdictGen++;
		this.#cache.clearOnUserMessage();
	}

	/**
	 * On each mode change (`/ikeda mode`): makes calls in flight stale, so a verdict asked for in the old mode never
	 * enters the cache or grants a path. The cache stays.
	 */
	invalidateGeneration(): void {
		this.#verdictGen++;
	}

	get status(): JudgeStatus {
		return this.#status;
	}

	state(): JudgeEngineState {
		return {
			status: this.#status,
			degradedSince: this.#degradedSince,
			consecutiveFailures: this.#failures,
			breakerOpenUntil: this.#openUntil,
			consecutiveDenials: this.#consecutiveDenials,
			sessionDenials: this.#sessionDenials,
		};
	}
}

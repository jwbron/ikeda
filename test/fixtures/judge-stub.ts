// A scripted judge: each call takes the next step of a per-test sequence and records what the judge was asked.
// Usable in process (`judge`) or as a mock-model route (`responder`), where the verdict is returned as the model's
// text, the way P4's judge reads a real model's answer. The verdict shape is docs/plan.md P4's `{ decision, reason,
// policy }`. Anything else counts as unavailable there, which the `unavailable` and `raw` steps exercise.
import { type Static, Type } from "typebox";
import type { ModelRequest, ScriptedTurn } from "./mock-model.ts";

export const Verdict = Type.Object(
	{
		decision: Type.Union([Type.Literal("allow"), Type.Literal("deny")]),
		reason: Type.String(),
		policy: Type.String(),
	},
	{ additionalProperties: false },
);
export type Verdict = Static<typeof Verdict>;

/**
 * One scripted answer: a verdict, a failure (the in-process judge throws JudgeUnavailable, the model route answers
 * with text that is not a verdict), or raw model text (meaningful on the model route, for parser tests).
 */
export type JudgeStep = Verdict | { unavailable: string } | { raw: string };

export interface JudgeAsk {
	/** What the judge was given: the in-process input, or the model request on the model route. */
	input: unknown;
	/** The step that answered it, or undefined if the script had run out. */
	step: JudgeStep | undefined;
}

export class JudgeUnavailable extends Error {}

export interface JudgeStub {
	readonly asked: JudgeAsk[];
	readonly pending: number;
	readonly overruns: number;
	script(...steps: JudgeStep[]): void;
	/** In-process judge. A `raw` step is returned as a deny naming the raw text, since there is no parser here. */
	judge(input: unknown): Promise<Verdict>;
	/** A mock-model responder: `model.route(judgeModelId, stub.responder)`. */
	responder(request: ModelRequest): ScriptedTurn;
	/** Throws unless every step was used and no call overran the script. */
	assertDone(): void;
}

export const allow = (reason = "stub allow", policy = "stub"): Verdict => ({ decision: "allow", reason, policy });
export const deny = (reason = "stub deny", policy = "stub"): Verdict => ({ decision: "deny", reason, policy });

export function createJudgeStub(steps: JudgeStep[] = []): JudgeStub {
	const queue = [...steps];
	const asked: JudgeAsk[] = [];
	let overruns = 0;

	const take = (input: unknown): JudgeStep | undefined => {
		const step = queue.shift();
		if (!step) overruns++;
		asked.push({ input, step });
		return step;
	};

	return {
		asked,
		get pending() {
			return queue.length;
		},
		get overruns() {
			return overruns;
		},
		script: (...more) => {
			queue.push(...more);
		},
		judge: async (input) => {
			const step = take(input);
			if (!step) throw new JudgeUnavailable("judge-stub: script exhausted");
			if ("unavailable" in step) throw new JudgeUnavailable(step.unavailable);
			if ("raw" in step) return deny(`judge-stub raw step in process: ${step.raw}`);
			return step;
		},
		responder: (request) => {
			const step = take(request);
			if (!step) return { text: "judge-stub: script exhausted" };
			if ("unavailable" in step) return { text: `judge-stub unavailable: ${step.unavailable}` };
			if ("raw" in step) return { text: step.raw };
			return { text: JSON.stringify(step) };
		},
		assertDone: () => {
			if (queue.length || overruns) {
				throw new Error(`judge-stub: ${queue.length} steps unused, ${overruns} calls past the script`);
			}
		},
	};
}

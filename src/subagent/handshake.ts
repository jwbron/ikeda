// The parent's side of a child pi (docs/plan.md P8 `subagent/handshake.ts`, design "Subagents"), pure: no I/O.
//
// A child runs `pi --mode rpc` and writes one JSON event per line. `splitJsonlLines` splits its output on `\n` only:
// JSON text may hold U+2028 and U+2029 raw inside a string, so a splitter that treats them as line ends (as
// `readline` and `String.prototype.split(/\r?\n|\u2028|\u2029/)` style splitters do) cuts an event in two.
//
// The handshake (F-0.17): the parent puts a random value in the child's `IKEDA_CHILD_HANDSHAKE`, and the child's
// ikeda records it with `pi.appendEntry(HANDSHAKE_ENTRY, { nonce })` at session start, which pi emits as an
// `entry_appended` event and never sends to the model. `HandshakeTracker` matches that entry by its value, not only by
// its position, since another user-scope extension may append an entry first, and fails the child at the first model
// or tool event (`agent_start` and everything after it) that comes before it. Before the handshake only a few state
// events pi emits at startup and extension UI requests pass, so an event type pi adds later fails closed.
//
// The task is never on the child's command line. In rpc mode pi starts with no task and waits on its standard input
// (pi 1.8.0 `dist/modes/rpc/rpc-mode.js`, which emits what session start appended before it reads a command), and the
// parent sends the task (`childTaskCommand`, a `prompt` command) only once the handshake is in. A child whose ikeda did
// not load therefore sits idle and never reaches a model before it is killed. The parent ends the child's input once
// its run settled (`agent_settled`) or pi refused the prompt (`promptRefusal`), which shuts the child down, and answers
// every dialog the child asks for with a cancel (`dialogCancel`): no human sits behind a subagent.
//
// `ChildBudgetTracker` enforces the per-child caps from the child's own events: turns (`turn_start`), tool calls
// (`tool_execution_start`), wall-clock time, and model spend: the `usage.cost.total` of each assistant `message_end`,
// and the cost of each of its judge's model calls, which the child's ikeda records with
// `pi.appendEntry(JUDGE_USAGE_ENTRY, { costUsd })` since pi emits no message event for them. What it cannot account for (a missing, negative, or non-finite cost, a time that is not finite) stops the child.
//
// `buildChildArgs` builds the fixed argument list (F-0.1, F-0.17): `--no-approve` keeps the directory's `.pi/` out and
// `--no-context-files` keeps `AGENTS.md` out. pi 1.8.0 reads `--append-system-prompt <value>` as a file whenever a
// file by that name exists (`dist/core/resource-loader.js` `resolvePromptInput`), relative to the child's working
// directory and through symlinks. So the system prompt is only ever an absolute path to a file the host wrote, never
// free text. The task may hold tabs and line feeds, since a multiline task is normal (orchestrator decision of P8 Unit
// 1), and no other control character, and a task starting with `@` is still refused, as it was when pi read the task
// from its arguments, where `@` names a file to attach (`dist/cli/args.js`).
//
// A child that closes records why with `pi.appendEntry(CHILD_CLOSED_ENTRY, { reason })`, an `entry_appended` event the
// parent reads as the child's failure report (`childClosedReason`).
//
// `canaryDigest` names what the startup canary proved: the sha256 of the pi binary, srt, ikeda's extension, the
// external helper binaries the sandbox runs, and the policy. A child whose own digest matches the root's, read from the
// root's tree service, reuses the root's canary result instead of running the canary.
import { createHash } from "node:crypto";

/** The custom entry type a child's ikeda records its handshake value under. */
export const HANDSHAKE_ENTRY = "ikeda-handshake";
/**
 * The custom entry type a child's ikeda records its close under, with the reason (`{ reason }`), once its handshake is
 * recorded: an escalation, a lost root, or anything else that closed it. The parent carries the reason in its tool
 * result as the child's failure report.
 */
export const CHILD_CLOSED_ENTRY = "ikeda-child-closed";
/**
 * The custom entry type a child's ikeda records each judge model call's cost under (`{ costUsd }`), which the parent
 * counts toward the child's spend cap (`ChildBudgetTracker`).
 */
export const JUDGE_USAGE_ENTRY = "ikeda-judge-usage";

/** Complete lines of `buffer` and the unfinished rest. Splits on `\n` only. Empty lines are dropped. */
export function splitJsonlLines(buffer: string): { lines: string[]; remainder: string } {
	const parts = buffer.split("\n");
	const remainder = parts.pop() ?? "";
	return { lines: parts.filter((line) => line.length > 0), remainder };
}

/** The longest close reason the parent keeps from a child's `CHILD_CLOSED_ENTRY`. */
export const MAX_CHILD_CLOSED_REASON = 4096;

/** The reason of a child's `CHILD_CLOSED_ENTRY` event, cut to `MAX_CHILD_CLOSED_REASON`, or undefined for any other. */
export function childClosedReason(event: unknown): string | undefined {
	if (!isRecord(event) || event.type !== "entry_appended" || !isRecord(event.entry)) return undefined;
	const { entry } = event;
	if (entry.type !== "custom" || entry.customType !== CHILD_CLOSED_ENTRY || !isRecord(entry.data)) return undefined;
	const { reason } = entry.data;
	return typeof reason === "string" ? reason.slice(0, MAX_CHILD_CLOSED_REASON) : undefined;
}

export type HandshakeState = { status: "waiting" } | { status: "ok" } | { status: "failed"; reason: string };

/**
 * Events that may come before the handshake: the session header, entries, state pi emits at startup, and what
 * extensions send the parent in rpc mode at session start (a UI request, an extension's error), none of them a model or
 * tool event.
 */
const BEFORE_HANDSHAKE: ReadonlySet<string> = new Set([
	"session",
	"entry_appended",
	"session_info_changed",
	"thinking_level_changed",
	"extension_ui_request",
	"extension_error",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Watches a child's events until its handshake: ok once the entry with the expected value arrives. */
export class HandshakeTracker {
	readonly #expected: string;
	#state: HandshakeState = { status: "waiting" };

	constructor(expectedNonce: string) {
		if (expectedNonce.length === 0) throw new Error("the handshake value is empty");
		this.#expected = expectedNonce;
	}

	get state(): HandshakeState {
		return this.#state;
	}

	/** Takes one parsed event and returns the state after it. A failure is final. */
	observe(event: unknown): HandshakeState {
		if (this.#state.status !== "waiting") return this.#state;
		if (!isRecord(event) || typeof event.type !== "string") {
			this.#state = { status: "failed", reason: "malformed event before the handshake" };
			return this.#state;
		}
		if (event.type === "entry_appended" && this.#matches(event.entry)) {
			this.#state = { status: "ok" };
			return this.#state;
		}
		if (!BEFORE_HANDSHAKE.has(event.type))
			this.#state = { status: "failed", reason: `missing handshake before ${event.type}` };
		return this.#state;
	}

	#matches(entry: unknown): boolean {
		if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== HANDSHAKE_ENTRY) return false;
		return isRecord(entry.data) && entry.data.nonce === this.#expected;
	}
}

export interface ChildLimits {
	maxTurns: number;
	maxToolCalls: number;
	maxWallMs: number;
	maxSpendUsd: number;
}

export type BudgetVerdict = { exceeded: false } | { exceeded: true; reason: string };

export interface ChildUsage {
	turns: number;
	toolCalls: number;
	spendUsd: number;
	elapsedMs: number;
}

/**
 * The cost of an event: an assistant `message_end`'s `usage.cost.total`, a `JUDGE_USAGE_ENTRY` entry's `costUsd`, 0 for
 * any other event, and a string saying what is wrong for either whose cost is missing, negative, or not a finite number.
 */
function spendOf(event: Record<string, unknown>): number | string {
	if (event.type === "entry_appended" && isRecord(event.entry) && event.entry.customType === JUDGE_USAGE_ENTRY) {
		const { entry } = event;
		const costUsd = entry.type === "custom" && isRecord(entry.data) ? entry.data.costUsd : undefined;
		if (typeof costUsd !== "number") return "a judge usage entry carries no costUsd";
		if (!Number.isFinite(costUsd) || costUsd < 0)
			return `a judge usage entry's costUsd is ${String(costUsd)}, not a finite non-negative number`;
		return costUsd;
	}
	if (event.type !== "message_end" || !isRecord(event.message) || event.message.role !== "assistant") return 0;
	const usage = event.message.usage;
	const cost = isRecord(usage) ? usage.cost : undefined;
	const total = isRecord(cost) ? cost.total : undefined;
	if (typeof total !== "number") return "an assistant message carries no usage.cost.total";
	if (!Number.isFinite(total) || total < 0)
		return `an assistant message's usage.cost.total is ${String(total)}, not a finite non-negative number`;
	return total;
}

/**
 * The per-child caps, enforced from the child's events. A count cap is passed by the turn or tool call after the last
 * one allowed. The wall-clock and spend caps are reached at their value. An event or time it cannot account for (a start
 * or sample time that is not a finite number, an assistant message or judge usage entry without a finite non-negative
 * cost) exceeds the caps with `invalid budget accounting: ...`, never counting as 0. Once exceeded it stays exceeded.
 */
export class ChildBudgetTracker {
	readonly #limits: ChildLimits;
	readonly #startedAt: number;
	#turns = 0;
	#toolCalls = 0;
	#spendUsd = 0;
	#verdict: BudgetVerdict = { exceeded: false };

	constructor(limits: ChildLimits, startedAt: number) {
		for (const name of ["maxTurns", "maxToolCalls", "maxWallMs"] as const)
			if (!Number.isSafeInteger(limits[name]) || limits[name] <= 0)
				throw new Error(`the child limit ${name} must be a positive integer`);
		if (!Number.isFinite(limits.maxSpendUsd) || limits.maxSpendUsd <= 0)
			throw new Error("the child limit maxSpendUsd must be a positive number");
		this.#limits = { ...limits };
		this.#startedAt = startedAt;
		if (!Number.isFinite(startedAt)) this.#invalid(`the start time ${String(startedAt)} is not a finite number`);
	}

	/** Takes one parsed event at `now` and returns whether a cap is exceeded. */
	observe(event: unknown, now: number): BudgetVerdict {
		if (this.#verdict.exceeded) return this.#verdict;
		if (isRecord(event)) {
			if (event.type === "turn_start") this.#turns++;
			if (event.type === "tool_execution_start") this.#toolCalls++;
			const spend = spendOf(event);
			if (typeof spend === "string") return this.#invalid(spend);
			this.#spendUsd += spend;
		}
		return this.check(now);
	}

	/** Checks every cap at `now`, for a timer between events. */
	check(now: number): BudgetVerdict {
		if (this.#verdict.exceeded) return this.#verdict;
		if (!Number.isFinite(now)) return this.#invalid(`the sample time ${String(now)} is not a finite number`);
		const limits = this.#limits;
		const reason =
			this.#turns > limits.maxTurns
				? `the child passed its cap of ${limits.maxTurns} turns`
				: this.#toolCalls > limits.maxToolCalls
					? `the child passed its cap of ${limits.maxToolCalls} tool calls`
					: now - this.#startedAt >= limits.maxWallMs
						? `the child reached its wall-clock cap of ${limits.maxWallMs} ms`
						: this.#spendUsd >= limits.maxSpendUsd
							? `the child reached its model spend cap of $${limits.maxSpendUsd}`
							: undefined;
		if (reason !== undefined) this.#verdict = { exceeded: true, reason };
		return this.#verdict;
	}

	usage(now: number): ChildUsage {
		return {
			turns: this.#turns,
			toolCalls: this.#toolCalls,
			spendUsd: this.#spendUsd,
			elapsedMs: now - this.#startedAt,
		};
	}

	/** Exceeds the caps for good with a budget accounting error. */
	#invalid(why: string): BudgetVerdict {
		this.#verdict = { exceeded: true, reason: `invalid budget accounting: ${why}` };
		return this.#verdict;
	}
}

/** The arguments every child starts with, before its tools. No task: it goes on the child's input (`childTaskCommand`). */
export const CHILD_FIXED_ARGS = ["--mode", "rpc", "--no-session", "--no-approve", "--no-context-files"] as const;

/** pi 1.8.0's thinking levels (`--thinking`). */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export interface ChildArgsInput {
	/** The tools the child gets, by exact name: no pattern and no `+`/`-` modifier, which would widen pi's defaults. */
	tools: readonly string[];
	model?: string;
	thinking?: string;
	/** An absolute path to a file the host wrote in a private directory, never free text (see the header). */
	appendSystemPromptFile?: string;
}

const CHILD_ARGS_FIELDS: ReadonlySet<string> = new Set(["tools", "model", "thinking", "appendSystemPromptFile"]);
const TOOL_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.:]{0,127}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
/** Whether `text` holds a C0 control other than those in `allowed`, DEL, or a C1 control. */
const hasControl = (text: string, allowed = ""): boolean =>
	[...text].some((c) => {
		const code = c.codePointAt(0) ?? 0;
		return (code < 0x20 || (code >= 0x7f && code <= 0x9f)) && !allowed.includes(c);
	});

/** The child's argument list after the pi binary, which holds no task. Throws on anything that could change how pi reads it. */
export function buildChildArgs(input: ChildArgsInput): string[] {
	for (const field of Object.keys(input))
		if (!CHILD_ARGS_FIELDS.has(field)) throw new Error(`buildChildArgs got an unknown field ${field}`);
	const { tools, model, thinking, appendSystemPromptFile } = input;
	if (tools.length === 0) throw new Error("a child needs at least one tool");
	for (const tool of tools)
		if (!TOOL_NAME.test(tool)) throw new Error(`${JSON.stringify(tool)} is not a tool name a child may get`);
	if (model !== undefined && !MODEL.test(model)) throw new Error(`${JSON.stringify(model)} is not a model name`);
	if (thinking !== undefined && !(THINKING_LEVELS as readonly string[]).includes(thinking))
		throw new Error(`${JSON.stringify(thinking)} is not a thinking level`);
	if (appendSystemPromptFile !== undefined) {
		const file = appendSystemPromptFile;
		const segments = file.split("/").slice(1);
		if (
			!file.startsWith("/") ||
			hasControl(file) ||
			segments.some((segment) => segment === "" || segment === "." || segment === "..")
		)
			throw new Error("appendSystemPromptFile must be a canonical absolute path");
	}
	return [
		...CHILD_FIXED_ARGS,
		"--tools",
		tools.join(","),
		...(model === undefined ? [] : ["--model", model]),
		...(thinking === undefined ? [] : ["--thinking", thinking]),
		...(appendSystemPromptFile === undefined ? [] : ["--append-system-prompt", appendSystemPromptFile]),
	];
}

/**
 * The line the parent writes on the child's input once its handshake is in: pi's rpc `prompt` command with the task.
 * Throws on an empty task, a control character other than a tab or a line feed (a multiline task is normal, approved in
 * P8 Unit 1), and a task starting with `@`.
 */
export function childTaskCommand(task: string): string {
	if (task.trim().length === 0) throw new Error("the child's task is empty");
	if (hasControl(task, "\t\n")) throw new Error("the child's task holds a control character");
	if (task.trimStart().startsWith("@"))
		throw new Error("the child's task starts with @, which pi reads as a file to attach");
	return `${JSON.stringify({ type: "prompt", message: task })}\n`;
}

/** The dialogs pi's rpc mode waits on an answer for (`extension_ui_request` methods). */
const DIALOG_METHODS: ReadonlySet<string> = new Set(["select", "confirm", "input", "editor"]);

/**
 * The line that cancels a dialog the child asks the parent for (an `extension_ui_request` with a dialog method), or
 * undefined for any other event: a cancel answers `select`, `input`, and `editor` with nothing and `confirm` with no.
 */
export function dialogCancel(event: unknown): string | undefined {
	if (!isRecord(event) || event.type !== "extension_ui_request" || typeof event.id !== "string") return undefined;
	if (typeof event.method !== "string" || !DIALOG_METHODS.has(event.method)) return undefined;
	return `${JSON.stringify({ type: "extension_ui_response", id: event.id, cancelled: true })}\n`;
}

/** Why pi refused the task's `prompt` command (a failed `response`), or undefined for any other event. */
export function promptRefusal(event: unknown): string | undefined {
	if (!isRecord(event) || event.type !== "response" || event.command !== "prompt" || event.success !== false)
		return undefined;
	return typeof event.error === "string" ? event.error.slice(0, MAX_CHILD_CLOSED_REASON) : "no reason given";
}

export interface CanaryDigestParts {
	piHash: string;
	srtHash: string;
	extensionHash: string;
	/** The resolved external helper binaries the sandbox runs (bwrap, socat, rg, fd on linux, python3, rg, fd on macos). */
	helpersHash: string;
	policyHash: string;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex");

/** What the canary proved, as one sha256 hex digest of its five parts. Throws on a part that is not a digest. */
export function canaryDigest(parts: CanaryDigestParts, hash: (text: string) => string = sha256Hex): string {
	const { piHash, srtHash, extensionHash, helpersHash, policyHash } = parts;
	for (const [name, value] of Object.entries({ piHash, srtHash, extensionHash, helpersHash, policyHash }))
		if (!SHA256_HEX.test(value)) throw new Error(`the canary digest part ${name} is not a sha256 hex digest`);
	return hash(
		`ikeda-canary-v2\npi ${piHash}\nsrt ${srtHash}\nextension ${extensionHash}\nhelpers ${helpersHash}\npolicy ${policyHash}\n`,
	);
}

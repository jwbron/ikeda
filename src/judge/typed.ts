// The human's authority (docs/plan.md P4 `judge/typed.ts`, design "The judge"): which part of a typed message the
// human wrote, and which `ask_user_question` answers are the human's.
//
// Pastes. In TUI mode `ctx.ui.onTerminalInput` sees raw terminal input before pi's editor strips the bracketed-paste
// markers, so `BracketedPasteBuffer` frames pastes as the editor does and `splitTypedAndPasted` moves the exact text of
// each one, however short, out of the typed message into the untrusted `pasted` list. When a paste cannot be framed or
// found for certain (it was cut for length, the turn held too many, it was still open, it held a second start marker,
// or its text is not in the message, say because it was edited after pasting, or it is found only trimmed while its
// trimmed text occurs elsewhere too, or the turn's pastes occur more than 256 times), the whole message is pasted. Then the
// F-0.16 heuristics run over what is left, for RPC mode: fenced code blocks and quoted lines are pasted, and more than
// 40 non-blank lines in the rest, counted across paragraphs, make the whole message pasted.
//
// Answers. An `ask_user_question` result counts only when it answers a top-level `ask_user_question` call seen earlier
// whose id no other call and no other result used, is not an error, cancellation, or failure, carries structured
// answers, and the tool is declared in `policy.tools` [ledger L-129]. Only the human's answer values count, never the agent's
// question text. Text in any other tool's result never counts, even when it quotes an answer.
//
// Pure: no I/O.
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { type AskUserAnswer, wellFormed } from "./prompt.ts";

export const PASTE_START = "\x1b[200~";
export const PASTE_END = "\x1b[201~";
export const PASTED_PLACEHOLDER = "[pasted block omitted]";
/** More non-blank lines than this, outside fenced blocks and quoted lines, make the whole message pasted. */
export const MAX_TYPED_LINES = 40;
export const ASK_USER_TOOL = "ask_user_question";

/** Why a captured paste cannot be matched to the message for certain, which makes the whole message untrusted. */
export type AmbiguousPasteReason = "oversized" | "overflow" | "unterminated" | "nested-start";

/** A captured bracketed paste: its whole text, or why it cannot be matched for certain. */
export type CapturedPaste = { kind: "exact"; text: string } | { kind: "ambiguous"; reason: AmbiguousPasteReason };

export interface TypedSplit {
	/** The human's typed text, each pasted block replaced by `PASTED_PLACEHOLDER`. */
	typed: string;
	/** The pasted blocks, for the untrusted section. */
	pasted: string[];
}

/** Line ends as the editor writes them: CRLF and a lone CR both become LF. */
const normalizeNewlines = (text: string): string => text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

// modeled on @earendil-works/pi-tui 1.8.0 dist/components/editor.js `handlePaste` and `normalizeText`: the text the
// editor inserts for a paste, so a captured payload matches the submitted message exactly.
function editorPasteText(raw: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: a CSI-u sequence starts with ESC, as in the editor
	const decoded = raw.replace(/\x1b\[(\d+);5u/g, (match, code: string) => {
		const point = Number(code);
		if (point >= 97 && point <= 122) return String.fromCharCode(point - 96);
		if (point >= 65 && point <= 90) return String.fromCharCode(point - 64);
		return match;
	});
	const normalized = normalizeNewlines(decoded).replace(/\t/g, "    ");
	let out = "";
	for (const char of normalized) if (char === "\n" || char.charCodeAt(0) >= 32) out += char;
	return out;
}

interface Span {
	start: number;
	end: number;
}

/** The most spans all pastes of one message may take. More makes the whole message pasted. */
export const MAX_PASTE_SPANS = 256;

const contained = (start: number, end: number, spans: readonly Span[]): boolean =>
	spans.some((span) => span.start <= start && end <= span.end);

/**
 * Where a paste sits in `text`, at most `room` spans, or undefined when it cannot be placed for certain. Every
 * occurrence of the editor's text counts, overlapping ones included. As pi trims the submitted message, so does the
 * paste's leading-trimmed text at the start of the message, its trailing-trimmed text at the end, and its trimmed text
 * when that is the whole message. Undefined when there is no span, more than `room`, or the paste is found only
 * trimmed while that trimmed text also occurs outside every span, so which occurrence the editor held is unknown.
 */
function pasteSpans(text: string, paste: string, room: number): Span[] | undefined {
	const spans: Span[] = [];
	const add = (start: number, end: number): boolean => {
		if (spans.length >= room) return false;
		spans.push({ start, end });
		return true;
	};
	for (let from = text.indexOf(paste); from !== -1; from = text.indexOf(paste, from + 1))
		if (!add(from, from + paste.length)) return undefined;
	const exactFound = spans.length > 0;
	const trimmed: string[] = [];
	const leading = paste.trimStart();
	if (leading !== paste && leading !== "" && text.startsWith(leading)) {
		if (!add(0, leading.length)) return undefined;
		trimmed.push(leading);
	}
	const trailing = paste.trimEnd();
	if (trailing !== paste && trailing !== "" && text.endsWith(trailing)) {
		if (!add(text.length - trailing.length, text.length)) return undefined;
		trimmed.push(trailing);
	}
	const both = paste.trim();
	if (both !== paste && both !== "" && text === both) {
		if (!add(0, text.length)) return undefined;
		trimmed.push(both);
	}
	if (spans.length === 0) return undefined;
	if (!exactFound)
		for (const candidate of trimmed)
			for (let from = text.indexOf(candidate); from !== -1; from = text.indexOf(candidate, from + 1))
				if (!contained(from, from + candidate.length, spans)) return undefined;
	return spans;
}

/** Cuts the spans out of `text`, overlapping spans as one block, each block replaced by `PASTED_PLACEHOLDER`. */
function cutSpans(text: string, spans: Span[], pasted: string[]): string {
	const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
	const merged: Span[] = [];
	for (const span of sorted) {
		const last = merged.at(-1);
		if (last && span.start < last.end) last.end = Math.max(last.end, span.end);
		else merged.push({ ...span });
	}
	let out = "";
	let at = 0;
	for (const span of merged) {
		out += text.slice(at, span.start) + PASTED_PLACEHOLDER;
		pasted.push(text.slice(span.start, span.end));
		at = span.end;
	}
	return out + text.slice(at);
}

const wholeMessagePasted = (text: string): TypedSplit =>
	text === "" ? { typed: "", pasted: [] } : { typed: PASTED_PLACEHOLDER, pasted: [text] };

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const QUOTED = /^\s*>/;

/**
 * The F-0.16 heuristics: fenced code blocks and quoted lines are pasted, and more than `MAX_TYPED_LINES` non-blank
 * lines in the rest, blank lines between paragraphs notwithstanding, make the whole text pasted.
 */
function heuristicSplit(text: string): TypedSplit {
	const lines = text.split("\n");
	const kept: string[] = [];
	const pasted: string[] = [];
	let nonBlank = 0;
	let i = 0;
	const take = (from: number, to: number) => {
		pasted.push(lines.slice(from, to).join("\n"));
		kept.push(PASTED_PLACEHOLDER);
	};
	while (i < lines.length) {
		const line = lines[i] ?? "";
		const fence = FENCE_OPEN.exec(line)?.[1];
		if (fence) {
			const char = fence[0] ?? "`";
			let end = i + 1;
			while (end < lines.length) {
				const close = new RegExp(`^ {0,3}\\${char}{${fence.length},}\\s*$`).test(lines[end] ?? "");
				end++;
				if (close) break;
			}
			take(i, end);
			i = end;
			continue;
		}
		if (QUOTED.test(line)) {
			let end = i + 1;
			while (end < lines.length && QUOTED.test(lines[end] ?? "")) end++;
			take(i, end);
			i = end;
			continue;
		}
		if (line.trim() !== "") nonBlank++;
		kept.push(line);
		i++;
	}
	if (nonBlank > MAX_TYPED_LINES) return wholeMessagePasted(text);
	return { typed: kept.join("\n"), pasted };
}

/**
 * Splits one message from pi's `input` event into the human's typed text and pasted blocks. `pastes` are the
 * bracketed pastes captured in that turn (TUI mode only). Line ends are normalized first, as the editor does. Every
 * captured paste must be found in the message, or the whole message is pasted. Then the heuristics run.
 */
export function splitTypedAndPasted(rawText: string, pastes: readonly CapturedPaste[] = []): TypedSplit {
	const text = normalizeNewlines(rawText);
	const spans: Span[] = [];
	for (const paste of pastes) {
		if (paste.kind === "ambiguous") return wholeMessagePasted(text);
		const shown = editorPasteText(paste.text);
		if (shown.trim() === "") continue;
		const found = pasteSpans(text, shown, MAX_PASTE_SPANS - spans.length);
		if (found === undefined) return wholeMessagePasted(text);
		for (const span of found) spans.push(span);
	}
	const pasted: string[] = [];
	const rest = heuristicSplit(cutSpans(text, spans, pasted));
	return { typed: rest.typed, pasted: [...pasted, ...rest.pasted] };
}

/** The longest suffix of `data` from `from` on that is a proper prefix of `marker`, so a split marker is found. */
function markerPrefixSuffix(data: string, from: number, marker: string): string {
	for (let k = Math.min(marker.length - 1, data.length - from); k > 0; k--) {
		const tail = data.slice(data.length - k);
		if (marker.startsWith(tail)) return tail;
	}
	return "";
}

export interface BracketedPasteLimits {
	/** Characters kept per paste. A longer paste is `oversized`. */
	maxPasteChars: number;
	/** Pastes kept per turn. One more is an `overflow`. */
	maxPastes: number;
}

export const DEFAULT_PASTE_LIMITS: BracketedPasteLimits = { maxPasteChars: 65536, maxPastes: 256 };

// modeled on @earendil-works/pi-tui 1.8.0 dist/stdin-buffer.js and dist/components/editor.js `handleInput`: a start
// marker opens a paste, which runs to the first end marker after it, with only that outer start marker stripped.
/**
 * Collects bracketed-paste payloads from raw terminal input chunks, as `ctx.ui.onTerminalInput` delivers them. A paste
 * runs from a start marker to the first end marker. A second start marker inside it does not start another paste, and
 * makes the paste `nested-start`, since the editor's framing then depends on how the input was chunked. Markers split
 * across chunks are found. Memory stays within the limits however much is pasted, as a chunk is cut to the room left
 * before it is kept. `take()` returns the turn's pastes and starts the next turn.
 */
export class BracketedPasteBuffer {
	readonly #limits: BracketedPasteLimits;
	#pending = "";
	#inPaste = false;
	#current = "";
	#oversized = false;
	#nestedStart = false;
	#pastes: CapturedPaste[] = [];
	#overflow = false;

	constructor(limits: Partial<BracketedPasteLimits> = {}) {
		this.#limits = { ...DEFAULT_PASTE_LIMITS, ...limits };
	}

	push(chunk: string): void {
		const data = this.#pending + chunk;
		this.#pending = "";
		let at = 0;
		while (at < data.length) {
			if (!this.#inPaste) {
				const start = data.indexOf(PASTE_START, at);
				if (start === -1) {
					this.#pending = markerPrefixSuffix(data, at, PASTE_START);
					return;
				}
				this.#begin();
				at = start + PASTE_START.length;
				continue;
			}
			const end = data.indexOf(PASTE_END, at);
			const inner = data.indexOf(PASTE_START, at);
			if (inner !== -1 && (end === -1 || inner < end)) this.#nestedStart = true;
			if (end === -1) {
				const endPart = markerPrefixSuffix(data, at, PASTE_END);
				const startPart = markerPrefixSuffix(data, at, PASTE_START);
				const keep = endPart.length >= startPart.length ? endPart : startPart;
				this.#append(data, at, data.length - keep.length);
				this.#pending = keep;
				return;
			}
			this.#append(data, at, end);
			this.#finish();
			at = end + PASTE_END.length;
		}
	}

	/**
	 * The pastes completed since the last call. A paste still open stays open for the next call, and this call reports
	 * it as `unterminated`.
	 */
	take(): CapturedPaste[] {
		const pastes = this.#pastes;
		if (this.#overflow) pastes.push({ kind: "ambiguous", reason: "overflow" });
		if (this.#inPaste) pastes.push({ kind: "ambiguous", reason: "unterminated" });
		this.#pastes = [];
		this.#overflow = false;
		return pastes;
	}

	#begin(): void {
		this.#inPaste = true;
		this.#current = "";
		this.#oversized = false;
		this.#nestedStart = false;
	}

	#append(data: string, from: number, to: number): void {
		if (this.#oversized || to <= from) return;
		const room = this.#limits.maxPasteChars - this.#current.length;
		if (to - from > room) {
			this.#oversized = true;
			this.#current = "";
			return;
		}
		this.#current += data.slice(from, to);
	}

	#finish(): void {
		this.#inPaste = false;
		let paste: CapturedPaste | undefined;
		if (this.#oversized) paste = { kind: "ambiguous", reason: "oversized" };
		else if (this.#nestedStart) paste = { kind: "ambiguous", reason: "nested-start" };
		else if (this.#current !== "") paste = { kind: "exact", text: this.#current };
		this.#current = "";
		this.#oversized = false;
		this.#nestedStart = false;
		if (!paste) return;
		if (this.#pastes.length >= this.#limits.maxPastes) this.#overflow = true;
		else this.#pastes.push(paste);
	}
}

/** The events `extractAskUserAuthority` reads, as pi's `tool_call` and `tool_result` events carry them. */
export type AuthorityEvent =
	| {
			type: "tool_call";
			toolName: string;
			toolCallId: string;
			parentToolCallId?: string | undefined;
			input: unknown;
	  }
	| {
			type: "tool_result";
			toolName: string;
			toolCallId: string;
			parentToolCallId?: string | undefined;
			isError: boolean;
			details: unknown;
			content: readonly unknown[];
	  };

// modeled on @juicesharp/rpiv-ask-user-question 2.16.0 tool/types.ts `QuestionnaireResult` and `QuestionAnswer`: the
// structured `details` of a result. `question` and `preview` are the agent's words and are not read.
const AskUserAnswerDetailsSchema = Type.Object({
	questionIndex: Type.Integer({ minimum: 0 }),
	kind: Type.Union([Type.Literal("option"), Type.Literal("custom"), Type.Literal("multi")]),
	answer: Type.Union([Type.String(), Type.Null()]),
	selected: Type.Optional(Type.Array(Type.String())),
	notes: Type.Optional(Type.String()),
});
const AskUserResultDetailsSchema = Type.Object({
	answers: Type.Array(AskUserAnswerDetailsSchema, { minItems: 1 }),
	cancelled: Type.Optional(Type.Boolean()),
	globalNote: Type.Optional(Type.String()),
});
type AskUserResultDetails = Static<typeof AskUserResultDetailsSchema>;

/** The human's answer values from a result's details, or undefined when it carries no structured answer. */
function humanAnswers(details: unknown): string | undefined {
	if (details === null || typeof details !== "object" || Object.hasOwn(details, "error")) return undefined;
	if (!Value.Check(AskUserResultDetailsSchema, details)) return undefined;
	const checked: AskUserResultDetails = details;
	if (checked.cancelled === true) return undefined;
	const answers = checked.answers.map((entry) => {
		const values: { questionIndex: number; answer: string | null; selected?: string[]; notes?: string } = {
			questionIndex: entry.questionIndex,
			answer: entry.answer,
		};
		if (entry.selected !== undefined) values.selected = [...entry.selected];
		if (entry.notes !== undefined) values.notes = entry.notes;
		return values;
	});
	return wellFormedJson(checked.globalNote === undefined ? { answers } : { answers, globalNote: checked.globalNote });
}

/**
 * `JSON.stringify(value)` with each lone surrogate, in a string or an object key, made U+FFFD (`wellFormed`) before it
 * is encoded, where `JSON.stringify` alone would escape it as `\udXXX`. Of two keys that become the same, the later
 * wins, as `JSON.parse` reads a repeated key.
 */
function wellFormedJson(value: unknown): string {
	return JSON.stringify(value, (_key, field: unknown) => {
		if (typeof field === "string") return wellFormed(field);
		if (field === null || typeof field !== "object" || Array.isArray(field)) return field;
		const keys = Object.keys(field);
		if (keys.every((key) => wellFormed(key) === key)) return field;
		const copy: Record<string, unknown> = Object.create(null);
		for (const key of keys)
			Object.defineProperty(copy, wellFormed(key), {
				value: (field as Record<string, unknown>)[key],
				enumerable: true,
				writable: true,
				configurable: true,
			});
		return copy;
	});
}

/**
 * The human's answers to `ask_user_question`, in event order. `declaredTools` is the user policy's `tools` map, and
 * nothing counts unless it declares `ask_user_question`. A result counts only when it is the first result for a
 * top-level `ask_user_question` call seen before it, no other call (of any tool) and no other result used that call's
 * id anywhere in `events`, the result is not an error, and its details carry structured answers with no cancellation or
 * error. The answer holds only the human's values (each answer, selection, and note, by question index), as JSON, and
 * the question the call's input, as JSON. Both write a lone surrogate as U+FFFD (`wellFormedJson`).
 */
export function extractAskUserAuthority(
	events: readonly AuthorityEvent[],
	declaredTools: Readonly<Record<string, unknown>>,
): AskUserAnswer[] {
	if (!Object.hasOwn(declaredTools, ASK_USER_TOOL) || typeof declaredTools[ASK_USER_TOOL] !== "string") return [];
	const calls = new Set<string>();
	const results = new Set<string>();
	const reused = new Set<string>();
	for (const event of events) {
		const seen = event.type === "tool_call" ? calls : results;
		if (seen.has(event.toolCallId)) reused.add(event.toolCallId);
		seen.add(event.toolCallId);
	}
	const asked = new Map<string, unknown>();
	const answers: AskUserAnswer[] = [];
	for (const event of events) {
		if (reused.has(event.toolCallId)) continue;
		if (event.type === "tool_call") {
			if (event.toolName === ASK_USER_TOOL && event.parentToolCallId === undefined)
				asked.set(event.toolCallId, event.input);
			continue;
		}
		if (event.toolName !== ASK_USER_TOOL || event.parentToolCallId !== undefined) continue;
		if (!asked.has(event.toolCallId)) continue;
		const input = asked.get(event.toolCallId);
		asked.delete(event.toolCallId);
		if (event.isError !== false) continue;
		const answer = humanAnswers(event.details);
		if (answer === undefined) continue;
		answers.push({ toolCallId: event.toolCallId, question: wellFormedJson(input ?? null), answer });
	}
	return answers;
}

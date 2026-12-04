// The human approval lane (docs/plan.md P3b `approval/lane.ts`, design "Protected paths and the post-command scan"). A
// write to a persistence surface with a lane (a protected working-tree name under a writable root, or an entry of the
// home write list with a lane) goes to a dialog showing the exact diff or command, in every mode, and is refused when no
// UI is present. Credential stores and secrets, `~/.ssh`, `~/.rustup`, pi's agent directory, ikeda's own state, config,
// session, anchor, marker, and pinned-script directories, every `{ file }` credential source, every secret the index found (a symlink's
// target included), the openat addon, the `gh` shim and the modules it imports, the subagent launcher and what it reads, the host python3's tree, the shared cache configuration, the policy's `denyRead`
// and `denyWrite`, git directories, and `/`, the home directory, and their ancestors have no lane: those are refused
// before any dialog or read. A path holding a glob character is refused too, since srt would expand it (or strip a
// trailing `/**`) rather than take it as one path. Every untrusted string a dialog shows goes through `dialogText`,
// `quotedBlock`, or `quotedList`, so a control sequence cannot redraw or hide part of the dialog. Pure: the session
// hands in its lists and a resolver.
import { posix } from "node:path";
import { type Static, Type } from "typebox";
import { isProtectedWorkingTreeName } from "../paths/gitdirs.ts";
import {
	appData,
	CACHE_CONFIG,
	expandPath,
	hasGlob,
	homeWriteLane,
	homeWriteNoLane,
	type ListContext,
	matchesReadPattern,
	readList,
	type SandboxPaths,
	trimTrailingSlashes,
	unique,
	within,
	withinDeny,
} from "../paths/lists.ts";

/** What the lane decides a path against. Every path is absolute, as written and canonical where they differ. */
export interface LaneContext {
	home: string;
	/** The writable roots, under which a protected working-tree name has a lane. */
	roots: readonly string[];
	/** The home write-list entries with a lane (`homeWriteLane`), `/`, home, and their ancestors left out. */
	homeLane: readonly string[];
	/** Paths with no lane: a path that is, lies in, or holds one is refused. */
	noLane: readonly string[];
	/**
	 * Paths with no lane except under a writable root or the home directory inside them (the shared `/tmp` and the
	 * per-user temp directories of the read list, under which the session's own roots may lie). A path that holds one is
	 * refused either way.
	 */
	noLaneOutsideRoots: readonly string[];
	/** Every git directory known (`paths/index.ts` and the project's own), none of which has a lane. */
	gitDirs: readonly string[];
	caseInsensitive: boolean;
	/** The path with the symlinks of its existing part resolved, its last component included. */
	resolve: (path: string) => string;
}

export type LaneVerdict = { allowed: true } | { allowed: false; reason: string };

/** A path the lane refuses, before any dialog. */
export class LaneRefusal extends Error {
	override name = "LaneRefusal";
}

export interface LaneInput {
	lists: ListContext;
	/** The writable roots, as configured and canonical. */
	roots: readonly string[];
	credentialFiles: readonly string[];
	appDataAllow: readonly string[];
	/** The policy's `denyWrite`, as written (`~` expanded here). */
	denyWrite: readonly string[];
	/** The policy's `denyRead`, as written (`~` expanded here). */
	denyRead: readonly string[];
	/** The secrets the index found (`paths/index.ts`): secret-named files, and each secret-named symlink's target. */
	secrets: readonly string[];
	sandbox: SandboxPaths;
	addonDir: string;
	/** The `gh` shim's directory and every module the shim imports (`broker/gh.ts` `GH_SHIM_PATHS`), as named and canonical. */
	ghShimPaths: readonly string[];
	/** The subagent launcher and what it reads before ikeda loads (`sandbox/subagent-proc.ts` `LAUNCHER_PATHS`), as named and canonical. */
	launcherPaths: readonly string[];
	markers: string;
	pythonTree: string | undefined;
	gitDirs: readonly string[];
	caseInsensitive: boolean;
	resolve: (path: string) => string;
}

/** The read-list entries a writable root may lie under: shared and per-user temp directories. */
const SHARED_PARENTS = /^\/(?:tmp|private\/tmp|private\/var\/folders|var\/folders|run\/user)(?:\/|$)/;

/** The lane's context from the session's lists. Every entry is taken as written and resolved. */
export function laneContext(input: LaneInput): LaneContext {
	const { lists } = input;
	const both = (paths: readonly string[]) =>
		unique(paths.flatMap((path) => [trimTrailingSlashes(path), trimTrailingSlashes(input.resolve(path))]));
	const home = trimTrailingSlashes(lists.home);
	const ci = input.caseInsensitive;
	const broad = (path: string) => path === "/" || withinDeny(home, path, ci);
	const reads = readList(lists);
	const soft = reads.filter((path) => SHARED_PARENTS.test(path));
	const hard = [
		...reads.filter((path) => !SHARED_PARENTS.test(path)),
		...appData(lists, input.appDataAllow).deny,
		...homeWriteNoLane(lists, input.credentialFiles),
		...input.credentialFiles,
		...CACHE_CONFIG.map((path) => posix.join(input.sandbox.userCache, path)),
		...input.denyWrite.map((path) => expandPath(home, path)),
		...input.denyRead.map((path) => expandPath(home, path)),
		...input.secrets,
		input.sandbox.sessions,
		input.sandbox.anchors,
		input.sandbox.markers,
		input.sandbox.scripts,
		input.markers,
		input.addonDir,
		...input.ghShimPaths,
		...input.launcherPaths,
		...(input.pythonTree ? [input.pythonTree] : []),
	];
	return {
		home,
		roots: both(input.roots),
		homeLane: both(homeWriteLane(lists)).filter((path) => !broad(path)),
		noLane: both(hard),
		noLaneOutsideRoots: both(soft),
		gitDirs: both(input.gitDirs),
		caseInsensitive: ci,
		resolve: input.resolve,
	};
}

/** The no-lane entry `path` is, lies in, or holds, or undefined. */
function noLaneEntry(path: string, ctx: LaneContext): string | undefined {
	const ci = ctx.caseInsensitive;
	const overlaps = (entry: string) => withinDeny(path, entry, ci) || withinDeny(entry, path, ci);
	const hard = ctx.noLane.find(overlaps);
	if (hard !== undefined) return hard;
	return ctx.noLaneOutsideRoots.find((entry) => {
		if (withinDeny(entry, path, ci)) return true;
		if (!withinDeny(path, entry, ci)) return false;
		// A writable root or the home directory inside the shared directory carves its own subtree out.
		return ![...ctx.roots, ctx.home].some((root) => root !== entry && within(root, entry) && within(path, root));
	});
}

/**
 * The entry with no lane or with a lane (`homeLane`) that `path` is or lies in, or undefined: what a widening
 * (`sandbox/escalate.ts`) may not make writable. A path that only holds such an entry is left to the widened profile's
 * own checks (`sandbox/profiles.ts` `widenedProfile`), which refuse a write-list entry and keep the rest denied under it.
 */
export function protectedContaining(path: string, ctx: LaneContext): string | undefined {
	const ci = ctx.caseInsensitive;
	const hard = ctx.noLane.find((entry) => withinDeny(path, entry, ci));
	if (hard !== undefined) return hard;
	const soft = ctx.noLaneOutsideRoots.find(
		(entry) =>
			withinDeny(path, entry, ci) &&
			![...ctx.roots, ctx.home].some((root) => root !== entry && within(root, entry) && within(path, root)),
	);
	if (soft !== undefined) return soft;
	return ctx.homeLane.find((entry) => withinDeny(path, entry, ci));
}

/** Whether `path` is a protected working-tree name, or lies in one, below a writable root. */
function workingTreeLane(path: string, ctx: LaneContext): boolean {
	return ctx.roots.some((root) => {
		if (!within(path, root) || path === trimTrailingSlashes(root)) return false;
		const below = path.slice(trimTrailingSlashes(root) === "/" ? 1 : trimTrailingSlashes(root).length + 1);
		return below.split("/").some((part) => isProtectedWorkingTreeName(part, ctx.caseInsensitive));
	});
}

/** Why `path` has no lane (it is in a git directory, a secret, or no persistence surface), or undefined. */
function laneProblem(path: string, ctx: LaneContext): string | undefined {
	const ci = ctx.caseInsensitive;
	const entry = noLaneEntry(path, ctx);
	if (entry !== undefined)
		return entry === path ? `${path} has no human lane` : `${path} overlaps ${entry}, which has no human lane`;
	if (matchesReadPattern(posix.basename(path), ci)) return `${path} is named like a secret, which has no human lane`;
	const parts = path.split("/");
	if (
		parts.some((part) => (ci ? part.toLowerCase() : part) === ".git") ||
		ctx.gitDirs.some((dir) => withinDeny(path, dir, ci))
	)
		return `${path} is in a git directory, which has no human lane`;
	const held = ctx.gitDirs.find((dir) => withinDeny(dir, path, ci));
	if (held !== undefined) return `${path} holds the git directory ${held}, which has no human lane`;
	if (workingTreeLane(path, ctx) || ctx.homeLane.some((lane) => within(path, lane))) return undefined;
	return `${path} is not a protected path with a human lane (an agent or editor configuration, a hook configuration, or a shell or tool startup file)`;
}

const globReason = (path: string): string =>
	`${path} holds a glob character (* ? [ ] { }), which srt would expand rather than take as one path, so it has no human lane`;

/**
 * Whether a write to `path` may go to the human: only a persistence surface with a lane, as written and once its
 * symlinks are resolved. Never prompts. `path` must be absolute.
 */
export function canUseProtectedLane(path: string, ctx: LaneContext): LaneVerdict {
	if (!path.startsWith("/")) return { allowed: false, reason: `${path} is not an absolute path` };
	if (hasGlob(path)) return { allowed: false, reason: globReason(path) };
	const lexical = trimTrailingSlashes(posix.normalize(path));
	if (lexical === "/" || withinDeny(ctx.home, lexical, ctx.caseInsensitive))
		return { allowed: false, reason: `${lexical} is / or the home directory or holds it, which has no human lane` };
	const problem = laneProblem(lexical, ctx);
	if (problem !== undefined) return { allowed: false, reason: problem };
	const resolved = trimTrailingSlashes(ctx.resolve(lexical));
	if (hasGlob(resolved))
		return { allowed: false, reason: `${lexical} resolves to ${resolved}: ${globReason(resolved)}` };
	if (resolved !== lexical) {
		const viaLink = laneProblem(resolved, ctx);
		if (viaLink !== undefined) return { allowed: false, reason: `${lexical} resolves to ${resolved}: ${viaLink}` };
	}
	return { allowed: true };
}

/** `sandbox_escalate`'s parameters. Only `kind: "protected"` exists so far. */
export const ProtectedEscalationSchema = Type.Object(
	{
		kind: Type.Literal("protected", { description: 'Always "protected": a write to a protected path.' }),
		operation: Type.Union([Type.Literal("write"), Type.Literal("edit"), Type.Literal("bash")], {
			description:
				'"write" replaces or creates the file at path with content, "edit" applies edits to it, and "bash" runs command once with paths writable.',
		}),
		reason: Type.String({ description: "Why the change is needed, shown to the human." }),
		path: Type.Optional(Type.String({ description: "For write and edit: the protected file." })),
		content: Type.Optional(Type.String({ description: "For write: the whole new content." })),
		edits: Type.Optional(
			Type.Array(Type.Object({ oldText: Type.String(), newText: Type.String() }, { additionalProperties: false }), {
				description: "For edit: exact replacements, each oldText matching the file exactly once.",
			}),
		),
		command: Type.Optional(Type.String({ description: "For bash: the one command to run." })),
		paths: Type.Optional(
			Type.Array(Type.String(), { description: "For bash: the protected paths the command may write." }),
		),
	},
	{ additionalProperties: false },
);
export type ProtectedEscalationParams = Static<typeof ProtectedEscalationSchema>;

export interface ExactEdit {
	oldText: string;
	newText: string;
}

/** One request, checked and with its paths absolute. */
export type ProtectedRequest =
	| { operation: "write"; path: string; content: string; reason: string }
	| { operation: "edit"; path: string; edits: ExactEdit[]; reason: string }
	| { operation: "bash"; command: string; paths: string[]; reason: string };

/** A path from the agent made absolute: `~` and `~/` expand to the home directory, a relative one is from `cwd`. */
const absolute = (path: string, cwd: string, home: string): string =>
	path === "~" || path.startsWith("~/") ? expandPath(home, path) : trimTrailingSlashes(posix.resolve(cwd, path));

/**
 * The request in `params`, or a thrown error naming what is missing or does not belong to the operation. A path holding
 * a glob character is refused as submitted, before normalization could drop the component holding it (`a/*\/../b`).
 */
export function protectedRequest(params: ProtectedEscalationParams, cwd: string, home: string): ProtectedRequest {
	if (params.kind !== "protected") throw new Error(`sandbox_escalate supports only kind "protected"`);
	const reason = params.reason.trim();
	if (reason.length === 0) throw new Error("sandbox_escalate needs a reason for the human");
	for (const raw of [...(params.path === undefined ? [] : [params.path]), ...(params.paths ?? [])])
		if (hasGlob(raw)) throw new LaneRefusal(globReason(raw));
	if (params.operation === "bash") {
		if (params.path !== undefined || params.content !== undefined || params.edits !== undefined)
			throw new Error("a bash escalation takes command and paths, not path, content, or edits");
		if (!params.command?.trim()) throw new Error("a bash escalation needs a command");
		const paths = unique((params.paths ?? []).map((path) => absolute(path, cwd, home)));
		if (paths.length === 0) throw new Error("a bash escalation needs the protected paths the command writes");
		return { operation: "bash", command: params.command, paths, reason };
	}
	if (params.command !== undefined || params.paths !== undefined)
		throw new Error(`a ${params.operation} escalation takes path, not command or paths`);
	if (!params.path?.trim()) throw new Error(`a ${params.operation} escalation needs a path`);
	const path = absolute(params.path, cwd, home);
	if (params.operation === "write") {
		if (params.edits !== undefined) throw new Error("a write escalation takes content, not edits");
		if (params.content === undefined) throw new Error("a write escalation needs content");
		return { operation: "write", path, content: params.content, reason };
	}
	if (params.content !== undefined) throw new Error("an edit escalation takes edits, not content");
	if (!params.edits || params.edits.length === 0) throw new Error("an edit escalation needs edits");
	return { operation: "edit", path, edits: params.edits.map(({ oldText, newText }) => ({ oldText, newText })), reason };
}

/**
 * `edits` applied to `text`: each `oldText` must occur exactly once in `text`, and no two may overlap. Throws otherwise,
 * so what the human approves is exactly what is written.
 */
export function applyExactEdits(text: string, edits: readonly ExactEdit[]): string {
	const spans = edits.map((edit, i) => {
		if (edit.oldText.length === 0) throw new Error(`edit ${i + 1} has an empty oldText`);
		const at = text.indexOf(edit.oldText);
		if (at < 0) throw new Error(`edit ${i + 1}'s oldText does not occur in the file`);
		if (text.indexOf(edit.oldText, at + 1) >= 0) throw new Error(`edit ${i + 1}'s oldText occurs more than once`);
		return { at, end: at + edit.oldText.length, newText: edit.newText, i };
	});
	spans.sort((a, b) => a.at - b.at);
	for (let k = 1; k < spans.length; k++) {
		const prev = spans[k - 1];
		const next = spans[k];
		if (prev && next && next.at < prev.end) throw new Error(`edits ${prev.i + 1} and ${next.i + 1} overlap`);
	}
	let out = "";
	let from = 0;
	for (const span of spans) {
		out += text.slice(from, span.at) + span.newText;
		from = span.end;
	}
	return out + text.slice(from);
}

/** Whether a code point is a control character (C0, DEL, C1) or a bidirectional or line-separator mark. */
const unsafeInDialog = (code: number): boolean =>
	code <= 0x1f ||
	(code >= 0x7f && code <= 0x9f) ||
	code === 0x061c ||
	code === 0x200e ||
	code === 0x200f ||
	(code >= 0x202a && code <= 0x202e) ||
	(code >= 0x2066 && code <= 0x2069) ||
	code === 0x2028 ||
	code === 0x2029;

const NAMED_ESCAPES: Record<number, string> = { 9: "\\t", 10: "\\n", 13: "\\r", 27: "\\x1b" };

/**
 * `text` with every control character, DEL, C1 character, and bidirectional or line-separator mark written visibly
 * (`\t`, `\r`, `\n`, `\x1b`, `\xHH`, or `\u{HHHH}`), so an untrusted string cannot move the cursor, clear or recolor
 * the screen, or hide text in a dialog. A literal backslash is written `\\`, so the two characters `\t` never read as an
 * escaped tab.
 */
export function dialogText(text: string): string {
	let out = "";
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		if (char === "\\") out += "\\\\";
		else if (!unsafeInDialog(code)) out += char;
		else
			out +=
				NAMED_ESCAPES[code] ??
				(code <= 0xff ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u{${code.toString(16)}}`);
	}
	return out;
}

/**
 * An untrusted multi-line string for a dialog, visibly set apart: a label line, then each line of `text` escaped with
 * `dialogText` behind a `| ` prefix, so no line of it can pass for the dialog's own text.
 */
export function quotedBlock(label: string, text: string): string {
	return quotedList(label, text.split("\n"));
}

/**
 * Untrusted values for a dialog, one per line behind a `| ` prefix under a label line, each escaped whole with
 * `dialogText`, so a newline inside one value (a file name) shows as `\n` and cannot pass for a second value.
 */
export function quotedList(label: string, values: readonly string[]): string {
	return [
		`${label} (untrusted, control characters escaped):`,
		...values.map((value) => `  | ${dialogText(value)}`),
	].join("\n");
}

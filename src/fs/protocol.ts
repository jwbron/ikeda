// The file worker's protocol (docs/plan.md P2b, design "File tools inside srt"): one JSON object per line on the
// worker's stdin and stdout, split on "\n" only (JSON escapes every raw newline, and U+2028 stays inside a line). The
// host sends the configuration first, then requests. The worker answers each request once, answers pings, and sends
// `ready` after the configuration. Every type here comes from these schemas, and each side checks what it reads.
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

const strings = Type.Array(Type.String());

/** What the worker checks canonical paths against (`names.ts`). Every path is absolute and normalized. */
export const FsPolicySchema = Type.Object({
	/** Read denies, whether or not they exist: the read list, app data, credential files, index matches, policy. */
	readDeny: strings,
	/**
	 * Read denies no `readAllow` entry re-allows: the policy's own `denyRead`, which beats every re-allow, also one that
	 * is or lies in it. Each is in `readDeny` too.
	 */
	readDenyExplicit: Type.Optional(strings),
	/** Paths re-allowed inside a read deny: the writable roots and `appDataAllow`, as srt binds them back. */
	readAllow: strings,
	/** The writable roots. A write must land inside one. */
	writeRoots: strings,
	/** Write denies inside the writable roots: the write lists, policy, git hooks and config, cache configuration. */
	writeDeny: strings,
	/** Git directories under the writable roots that are not named `.git` (bare, dotfiles, submodule modules). */
	gitDirs: strings,
	/**
	 * Whether the deny checks compare names case-insensitively, as macos's default APFS volume resolves them. Unset means
	 * this process's platform decides (`darwin`). The allow lists (`readAllow`, `writeRoots`) always match exactly.
	 */
	caseInsensitive: Type.Optional(Type.Boolean()),
	/**
	 * When set, the one canonical path this worker may write: every other path, a sibling in the same directory
	 * included, is refused, as are the checks above for this one. A one-off widened worker gets the file the judge or the
	 * human approved (`SandboxSession.widenedFileCall`).
	 */
	exactWritePath: Type.Optional(Type.String()),
});
export type FsPolicy = Static<typeof FsPolicySchema>;

export const WorkerConfigSchema = Type.Object({
	type: Type.Literal("config"),
	policy: FsPolicySchema,
	home: Type.String(),
	/** rg and fd as found on the host's PATH, absolute, or absent. */
	rg: Type.Optional(Type.String()),
	fd: Type.Optional(Type.String()),
	/** Test mode: requests may name pause points. Never set in production. */
	test: Type.Optional(Type.Boolean()),
});
export type WorkerConfig = Static<typeof WorkerConfigSchema>;

export const TOOL_NAMES = ["read", "write", "edit", "grep", "find", "ls"] as const;
export const ToolNameSchema = Type.Union([
	Type.Literal("read"),
	Type.Literal("write"),
	Type.Literal("edit"),
	Type.Literal("grep"),
	Type.Literal("find"),
	Type.Literal("ls"),
]);
export type ToolName = Static<typeof ToolNameSchema>;

/** The parts of pi's model the read tool looks at (image input and resize limits). */
export const ModelInfoSchema = Type.Object({
	id: Type.String(),
	input: strings,
	inputLimits: Type.Optional(Type.Unknown()),
});
export type ModelInfo = Static<typeof ModelInfoSchema>;

export const CallSchema = Type.Object({
	type: Type.Literal("call"),
	id: Type.Integer(),
	tool: ToolNameSchema,
	params: Type.Record(Type.String(), Type.Unknown()),
	cwd: Type.String(),
	model: Type.Optional(ModelInfoSchema),
	/** pi's `images.autoResize` setting, which pi gives its own read tool. */
	autoResizeImages: Type.Optional(Type.Boolean()),
	/** Test mode only: pause points, comma separated, where the call stops until resumed. */
	pauseAt: Type.Optional(Type.String()),
});
export type Call = Static<typeof CallSchema>;

export const HostMessageSchema = Type.Union([
	WorkerConfigSchema,
	CallSchema,
	Type.Object({ type: Type.Literal("cancel"), id: Type.Integer() }),
	Type.Object({ type: Type.Literal("ping"), seq: Type.Integer() }),
	Type.Object({ type: Type.Literal("resume"), id: Type.Integer() }),
	/** A new policy after an index rebuild. The worker uses it for every check from then on, and acknowledges it. */
	Type.Object({ type: Type.Literal("policy"), seq: Type.Integer(), policy: FsPolicySchema }),
]);
export type HostMessage = Static<typeof HostMessageSchema>;

export const WorkerMessageSchema = Type.Union([
	Type.Object({ type: Type.Literal("ready"), pid: Type.Integer() }),
	Type.Object({ type: Type.Literal("pong"), seq: Type.Integer() }),
	Type.Object({ type: Type.Literal("policy-applied"), seq: Type.Integer() }),
	Type.Object({ type: Type.Literal("result"), id: Type.Integer(), result: Type.Unknown() }),
	Type.Object({
		type: Type.Literal("error"),
		id: Type.Integer(),
		message: Type.String(),
		/** The worker's own refusal, as opposed to an error pi's tool would also have given. */
		refused: Type.Boolean(),
	}),
	Type.Object({ type: Type.Literal("paused"), id: Type.Integer(), point: Type.String() }),
	/** A protocol problem the worker could not tie to a request. The host closes the session on it. */
	Type.Object({ type: Type.Literal("fatal"), message: Type.String() }),
]);
export type WorkerMessage = Static<typeof WorkerMessageSchema>;

/** Splits a stream of text into lines on "\n" only. Feed chunks, get whole lines. */
export class LineSplitter {
	private buffer = "";
	push(chunk: string): string[] {
		this.buffer += chunk;
		const parts = this.buffer.split("\n");
		this.buffer = parts.pop() ?? "";
		return parts.filter((line) => line.length > 0);
	}
}

/** Parses and checks one line. Throws on anything that is not a message of the schema. */
export function parseLine<T>(line: string, check: (value: unknown) => value is T, what: string): T {
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		throw new Error(`the ${what} sent a line that is not JSON`);
	}
	if (!check(value)) throw new Error(`the ${what} sent a message outside the protocol`);
	return value;
}

export const isHostMessage = (value: unknown): value is HostMessage => Value.Check(HostMessageSchema, value);
export const isWorkerMessage = (value: unknown): value is WorkerMessage => Value.Check(WorkerMessageSchema, value);

export const encode = (message: HostMessage | WorkerMessage): string => `${JSON.stringify(message)}\n`;

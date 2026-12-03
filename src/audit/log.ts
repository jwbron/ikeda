// The audit log (docs/plan.md P1): JSON lines in the state directory, rotated at 50 MB, rotated files kept 30 days.
// Values equal to a resolved credential are dropped, and a credential inside a longer string is cut out of it, so the
// log never holds one. Every human prompt is logged with its trigger and the action that caused it. File effects are
// injected.
import { posix } from "node:path";
import { type Static, Type } from "typebox";

export const ROTATE_BYTES = 50 * 1024 * 1024;
export const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
export const DROPPED = "[credential dropped]";
/** Credentials shorter than this are dropped only on an exact match, so short values do not shred unrelated text. */
const MIN_SUBSTRING = 8;

export const PromptTriggerSchema = Type.Union([
	Type.Literal("protected-write"),
	Type.Literal("ci-change"),
	Type.Literal("private-to-public"),
	Type.Literal("hostExec-tool"),
	Type.Literal("escalation"),
	Type.Literal("strict-mode"),
	Type.Literal("user-bash-widen"),
]);
export type PromptTrigger = Static<typeof PromptTriggerSchema>;

/** The action that caused a prompt: the tool, the command or path, and the target. */
export const PromptActionSchema = Type.Object(
	{
		tool: Type.String(),
		command: Type.Optional(Type.String()),
		path: Type.Optional(Type.String()),
		target: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);
export type PromptAction = Static<typeof PromptActionSchema>;

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export interface AuditFs {
	mkdir(path: string, mode: number): void;
	append(path: string, text: string): void;
	/** The file's size in bytes, or undefined when it does not exist. */
	size(path: string): number | undefined;
	rename(from: string, to: string): void;
	list(dir: string): string[];
	mtimeMs(path: string): number;
	remove(path: string): void;
}

export interface AuditLog {
	readonly path: string;
	write(kind: string, fields: Record<string, Json>): void;
	prompt(trigger: PromptTrigger, action: PromptAction, answer?: string): void;
}

/** Drops credential values from a JSON value. */
export function redact(value: Json, secrets: readonly string[]): Json {
	if (typeof value === "string") {
		if (secrets.includes(value)) return DROPPED;
		let out = value;
		for (const secret of secrets) if (secret.length >= MIN_SUBSTRING) out = out.split(secret).join(DROPPED);
		return out;
	}
	if (Array.isArray(value)) return value.map((item) => redact(item, secrets));
	if (value !== null && typeof value === "object")
		return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, redact(inner, secrets)]));
	return value;
}

const CURRENT = "audit.jsonl";
const ROTATED = /^audit-.+\.jsonl$/;

export function createAuditLog(options: {
	stateDir: string;
	fs: AuditFs;
	now: () => number;
	/** This process's pid, part of each rotated file's name. */
	pid: number;
	/** The resolved credential values, read at each write since brokers resolve them later in the session. */
	secrets: () => readonly string[];
}): AuditLog {
	const { fs, now, secrets } = options;
	const dir = posix.join(options.stateDir, "audit");
	const path = posix.join(dir, CURRENT);
	fs.mkdir(dir, 0o700);
	// Rotated names carry the pid and a per-process counter, so two rotations in the same millisecond, in one process
	// or two, never collide.
	let rotations = 0;

	const prune = () => {
		const cutoff = now() - KEEP_MS;
		for (const name of fs.list(dir))
			if (ROTATED.test(name) && fs.mtimeMs(posix.join(dir, name)) < cutoff) fs.remove(posix.join(dir, name));
	};
	prune();

	const write = (kind: string, fields: Record<string, Json>) => {
		const line = `${JSON.stringify(redact({ ts: new Date(now()).toISOString(), kind, ...fields }, secrets()))}\n`;
		const size = fs.size(path);
		if (size !== undefined && size > 0 && size + Buffer.byteLength(line) > ROTATE_BYTES) {
			const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
			rotations++;
			fs.rename(path, posix.join(dir, `audit-${stamp}-${options.pid}-${rotations}.jsonl`));
			prune();
		}
		fs.append(path, line);
	};

	return {
		path,
		write,
		prompt(trigger, action, answer) {
			const entry: Record<string, Json> = { trigger, action: { ...action } };
			if (answer !== undefined) entry.answer = answer;
			write("prompt", entry);
		},
	};
}

// modeled on @earendil-works/pi-coding-agent 1.8.0 examples/extensions/subagent
//
// The `subagent` tool's core (docs/plan.md P8, design "Subagents"): one, several in parallel, or a chain of child pi
// processes, each started through the launcher in rpc mode with the fixed argument list (`handshake.ts`
// `buildChildArgs`), no task, and only the tools its task names. The pi wiring (`src/pi/subagent.ts`) registers the tool and injects every effect: the
// process spawn (`src/sandbox/subagent-proc.ts`), the root's tree tokens, the writer worktrees, and the system prompt
// files.
//
// Refused before anything starts: a spawn from a subagent (a child holds no way to give a grandchild its own tree token,
// so v0 refuses it, a tightening of `subagents.maxDepth`), a spawn at or past `subagents.maxDepth`, and a call whose
// children would take more than `subagents.maxConcurrent` places with the children already running, across calls. A
// parallel call takes its places all at once or not at all, and a chain takes one.
//
// Each child gets a tree token the root issued for it (`IKEDA_TREE_TOKEN`), attached to its pid as soon as it is spawned
// and withdrawn once it ended, the root's tree socket (`IKEDA_TREE_SOCKET`), a fresh handshake value
// (`IKEDA_CHILD_HANDSHAKE`), and its depth (`IKEDA_CHILD_DEPTH`). A system prompt goes into a private file the child
// reads (`--append-system-prompt`), removed once the child ended. A writer child runs in a worktree the host made for it
// under `${sessionTmp}/worktrees` (`scan/worktree.ts`), whose work is saved on `refs/ikeda/salvage/<child>` before it is
// removed, never committed for the child, and the result says so loudly either way. Any other child runs in the launch
// directory. Worktrees are made and removed only while no child of this process is alive and no child starts meanwhile,
// since a child's sandbox can write the repository's git directory, which host git reads.
//
// The child's output is split on `\n` only (`splitJsonlLines`). The handshake (`HandshakeTracker`) must arrive before
// `agent_start` and within `HANDSHAKE_TIMEOUT_MS`, or the child is killed at once. Only once it is in does the task go on
// the child's input (`childTaskCommand`), so a child whose ikeda did not load never has a task to send a model before
// it is killed. Its input ends once its run settled or pi refused the task, which shuts it down, and every dialog it
// asks for is cancelled (`dialogCancel`). The per-child caps
// (`ChildBudgetTracker`) are checked at every event and every `BUDGET_CHECK_MS`, and a child past one is killed with the
// reason in the result. A child that closes (an escalation, a lost root) records why (`CHILD_CLOSED_ENTRY`), and that
// report is the result. A child whose handshake is in is killed gracefully, so its ikeda shuts down first, and any other
// at once (`ChildKillMode`). Every child still running is killed by `killAll`, which the root's close, its shutdown, and
// so its `/reload` call, and which resolves only once every call running ended, its writer worktrees saved: a worktree
// is saved through the `ChildWorktrees` that made it, never one looked up after the session closed.
//
// Before each spawn the launcher command is checked (`launcherProblem`): one that lies in a writable root no write deny
// covers is refused, and so is every spawn while ikeda's own code overlaps a writable root, since a sandboxed command
// could have changed what the child runs before or as its ikeda loads.
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import {
	buildChildArgs,
	ChildBudgetTracker,
	type ChildLimits,
	childClosedReason,
	childTaskCommand,
	dialogCancel,
	HandshakeTracker,
	promptRefusal,
	splitJsonlLines,
	THINKING_LEVELS,
} from "./handshake.ts";

export const SUBAGENT_TOOL = "subagent";

/** The caps a child gets when its task names none. */
export const DEFAULT_CHILD_LIMITS: Readonly<ChildLimits> = {
	maxTurns: 30,
	maxToolCalls: 200,
	maxWallMs: 15 * 60_000,
	maxSpendUsd: 2,
};
/** The highest caps a task may ask for. */
export const MAX_CHILD_LIMITS: Readonly<ChildLimits> = {
	maxTurns: 200,
	maxToolCalls: 2000,
	maxWallMs: 2 * 60 * 60_000,
	maxSpendUsd: 20,
};
/** The most children one parallel call or one chain names. */
export const MAX_CHILDREN_PER_CALL = 16;
/** How long a child has to record its handshake after it was spawned. */
export const HANDSHAKE_TIMEOUT_MS = 30_000;
/** How often the caps are checked between a child's events (the wall-clock cap). */
export const BUDGET_CHECK_MS = 1000;
/** The longest line a child may write, in UTF-16 code units. A longer one kills it. */
export const MAX_CHILD_LINE_CHARS = 8 * 1024 * 1024;
/** The most of a child's standard error a failure report shows. */
export const MAX_CHILD_STDERR_BYTES = 8 * 1024;
/** The most of a child's final text the result carries. */
export const MAX_CHILD_OUTPUT_BYTES = 50 * 1024;
/** The placeholder a chain step's task holds for the previous step's final text. */
export const PREVIOUS_PLACEHOLDER = "{previous}";
/**
 * The longest task, in UTF-16 code units: the schema's limit, checked again on a chain step's task once the previous
 * output is put in.
 */
export const MAX_TASK_CHARS = 32 * 1024;

const limit = (name: keyof ChildLimits, integer: boolean, description: string) =>
	integer
		? Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_CHILD_LIMITS[name], description }))
		: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: MAX_CHILD_LIMITS[name], description }));

export const SubagentTaskSchema = Type.Object(
	{
		task: Type.String({ minLength: 1, maxLength: MAX_TASK_CHARS, description: "The task the subagent does" }),
		tools: Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
			minItems: 1,
			maxItems: 64,
			description: "The exact tool names the subagent gets, only those its task needs (no patterns)",
		}),
		writer: Type.Optional(
			Type.Boolean({
				description:
					"Runs the subagent in its own git worktree. Its uncommitted work is saved on refs/ikeda/salvage/<id> and the worktree removed when it ends",
			}),
		),
		model: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "The model, as pi's --model" })),
		thinking: Type.Optional(Type.Union(THINKING_LEVELS.map((level) => Type.Literal(level)))),
		systemPrompt: Type.Optional(
			Type.String({ minLength: 1, maxLength: 64 * 1024, description: "Text appended to the subagent's system prompt" }),
		),
		maxTurns: limit("maxTurns", true, `Turns before the subagent is stopped. Default ${DEFAULT_CHILD_LIMITS.maxTurns}`),
		maxToolCalls: limit(
			"maxToolCalls",
			true,
			`Tool calls before the subagent is stopped. Default ${DEFAULT_CHILD_LIMITS.maxToolCalls}`,
		),
		maxWallMs: limit(
			"maxWallMs",
			true,
			`Milliseconds before the subagent is stopped. Default ${DEFAULT_CHILD_LIMITS.maxWallMs}`,
		),
		maxSpendUsd: limit(
			"maxSpendUsd",
			false,
			`Model spend before the subagent is stopped. Default ${DEFAULT_CHILD_LIMITS.maxSpendUsd}`,
		),
	},
	{ additionalProperties: false },
);
export type SubagentTask = Static<typeof SubagentTaskSchema>;

const TaskList = (description: string) =>
	Type.Optional(Type.Array(SubagentTaskSchema, { minItems: 1, maxItems: MAX_CHILDREN_PER_CALL, description }));

export const SubagentParamsSchema = Type.Object(
	{
		single: Type.Optional(SubagentTaskSchema),
		parallel: TaskList("Subagents run at once, each on its own task"),
		chain: TaskList(
			`Subagents run one after another, ${PREVIOUS_PLACEHOLDER} in a task replaced by the previous output`,
		),
	},
	{ additionalProperties: false },
);
export type SubagentParams = Static<typeof SubagentParamsSchema>;

/**
 * How a child is killed: `graceful` lets its ikeda shut down first (SIGTERM, then SIGKILL once a grace passed),
 * `immediate` kills it and its process group at once (SIGKILL). Only a child whose handshake is in gets a graceful kill.
 */
export type ChildKillMode = "graceful" | "immediate";

/** One spawned child process, as the runner watches it. */
export interface ChildProcess {
	/** The child's pid, undefined when it could not be spawned. */
	readonly pid: number | undefined;
	/** Resolves once the child exited and its output ended. Never rejects. */
	readonly exited: Promise<{ code: number | null; signal: string | null; error?: string }>;
	/** Kills the child and its process group, gracefully unless `mode` is `immediate`. */
	kill(mode?: ChildKillMode): void;
	/** Writes `line` on the child's input. Does nothing once its input ended or the child is gone. */
	send(line: string): void;
	/** Ends the child's input, which shuts a child pi in rpc mode down. */
	endInput(): void;
}

export interface ChildSpawnSpec {
	command: string;
	args: readonly string[];
	env: Readonly<Record<string, string>>;
	cwd: string;
	onStdout: (chunk: string) => void;
	onStderr: (chunk: string) => void;
}

/** Spawns a child process (`src/sandbox/subagent-proc.ts` `spawnChildProcess`). Never throws. */
export type SpawnChild = (spec: ChildSpawnSpec) => ChildProcess;

/** The root's tree service as the runner gives its children their tokens (`state/tree.ts` `TreeService`). */
export interface ChildTokens {
	issue(childId: string): string;
	attach(token: string, pid: number): void;
	revoke(childId: string): void;
	/** The root's tree socket. */
	socketPath: string;
}

/** A writer child's worktree, as `scan/worktree.ts` makes and removes it. */
export interface ChildWorktreeHandle {
	worktreePath: string;
	baseOid: string;
}
export type SalvageOutcome = { salvaged: true; ref: string; commitOid: string } | { salvaged: false; message: string };

/** The host's worktrees for writer children (`SandboxSession` `createChildWorktree` and `salvageChildWorktree`). */
export interface ChildWorktrees {
	create(childId: string): Promise<ChildWorktreeHandle>;
	salvageAndRemove(childId: string, worktree: ChildWorktreeHandle): Promise<SalvageOutcome>;
}

/** Private files for system prompts. */
export interface PromptFiles {
	/** Writes `text` to a new mode 0600 file in a private directory and returns its canonical absolute path. */
	write(text: string): string;
	/** Removes a file `write` returned, and its directory. */
	remove(path: string): void;
}

export interface SubagentRunnerDeps {
	/** This process's depth: 0 for the root. */
	depth: number;
	/** Whether this process is a subagent, which starts none in v0. */
	isChild: boolean;
	/** The policy's `subagents.maxDepth` and `subagents.maxConcurrent`, or undefined before the policy loaded. */
	policy: () => { maxDepth: number; maxConcurrent: number } | undefined;
	/** The root's tree service, or undefined when it is not running (a closed session). */
	tokens: () => ChildTokens | undefined;
	/** What starts a child: the launcher (`launcher/ikeda-pi.sh`) and any arguments before the child's own. */
	launcher: { command: string; args: readonly string[] };
	/**
	 * Why the launcher command may not run now, or undefined: it lies in a writable root that no write deny covers
	 * (`SandboxSession.launcherWriteProblem`), where a sandboxed command could have changed it. Checked before each spawn.
	 */
	launcherProblem: (command: string) => Promise<string | undefined>;
	spawn: SpawnChild;
	/** The environment the child is started with, before the child names are set. */
	env: () => Readonly<Record<string, string | undefined>>;
	/** Where a child that is not a writer runs: the launch directory. */
	cwd: () => string;
	worktrees: () => ChildWorktrees | undefined;
	promptFiles: PromptFiles;
	/** `bytes` random bytes as lower-case hex. */
	randomHex: (bytes: number) => string;
	now: () => number;
	audit: (kind: string, data: Record<string, string | number | boolean | null>) => void;
	handshakeTimeoutMs?: number;
	budgetCheckMs?: number;
}

/** What one child did. */
export interface ChildResult {
	childId: string;
	ok: boolean;
	/** The final text when ok, the failure report otherwise. */
	text: string;
	/** What became of a writer child's work. */
	salvage?: string;
}

/** The names the runner sets in a child's environment, and the launch nonce, removed from the parent's first. */
const CHILD_NAMES: ReadonlySet<string> = new Set([
	"IKEDA_CHILD_HANDSHAKE",
	"IKEDA_TREE_SOCKET",
	"IKEDA_TREE_TOKEN",
	"IKEDA_CHILD_DEPTH",
	"IKEDA_CANARY_DIGEST",
	"IKEDA_LAUNCH_NONCE",
]);

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** `text` cut to at most `maxBytes` UTF-8 bytes, saying how much was left out. */
export function cutText(text: string, maxBytes: number): string {
	const bytes = Buffer.byteLength(text);
	if (bytes <= maxBytes) return text;
	let cut = text.slice(0, maxBytes);
	while (Buffer.byteLength(cut) > maxBytes) cut = cut.slice(0, -1);
	return `${cut}\n[ikeda cut ${bytes - Buffer.byteLength(cut)} bytes]`;
}

/** The last `maxBytes` UTF-8 bytes of `text`, at most. */
function tailText(text: string, maxBytes: number): string {
	let tail = text.slice(-maxBytes);
	while (Buffer.byteLength(tail) > maxBytes) tail = tail.slice(1);
	return tail;
}

interface AssistantEnd {
	text: string;
	stopReason: unknown;
	errorMessage: unknown;
}

/** The text of an assistant `message_end` event, or undefined for any other event. */
function assistantEnd(event: unknown): AssistantEnd | undefined {
	if (!isRecord(event) || event.type !== "message_end" || !isRecord(event.message)) return undefined;
	const { message: ended } = event;
	if (ended.role !== "assistant") return undefined;
	const parts = Array.isArray(ended.content) ? ended.content : [];
	const text = parts
		.filter((part) => isRecord(part) && part.type === "text" && typeof part.text === "string")
		.map((part) => String((part as { text: string }).text))
		.join("\n");
	return { text, stopReason: ended.stopReason, errorMessage: ended.errorMessage };
}

/** A child's caps: its task's, else the defaults. */
const limitsOf = (task: SubagentTask): ChildLimits => ({
	maxTurns: task.maxTurns ?? DEFAULT_CHILD_LIMITS.maxTurns,
	maxToolCalls: task.maxToolCalls ?? DEFAULT_CHILD_LIMITS.maxToolCalls,
	maxWallMs: task.maxWallMs ?? DEFAULT_CHILD_LIMITS.maxWallMs,
	maxSpendUsd: task.maxSpendUsd ?? DEFAULT_CHILD_LIMITS.maxSpendUsd,
});

/**
 * A child made ready to spawn: its id, arguments, and working directory, and the worktree and file to clean up. The
 * worktree's `ChildWorktrees` is the one that made it, kept so its salvage needs nothing the session's close hides.
 */
interface Prepared {
	childId: string;
	task: SubagentTask;
	args: string[];
	/** The task's line for the child's input, sent once its handshake is in (`childTaskCommand`). */
	taskCommand: string;
	cwd: string;
	worktree?: { handle: ChildWorktreeHandle; worktrees: ChildWorktrees };
	promptFile?: string;
}

/** A refusal of the whole call, before any child started. */
export class SubagentRefusal extends Error {
	override name = "SubagentRefusal";
}

/** The tool's text for a call's results, and whether every child succeeded. */
export function formatResults(results: readonly ChildResult[]): { text: string; ok: boolean } {
	const ok = results.every((result) => result.ok);
	const body = (result: ChildResult) => [result.text, ...(result.salvage === undefined ? [] : [result.salvage])];
	const [only] = results;
	if (results.length === 1 && only) return { text: body(only).join("\n\n"), ok };
	const text = results
		.map((result, index) =>
			[`## subagent ${index + 1} (${result.childId}): ${result.ok ? "done" : "FAILED"}`, ...body(result)].join("\n\n"),
		)
		.join("\n\n");
	return { text, ok };
}

export class SubagentRunner {
	readonly #deps: SubagentRunnerDeps;
	/** The places taken by calls running now (`subagents.maxConcurrent`). */
	#reserved = 0;
	/** The stop of every child process spawned and not yet exited, by child id. */
	readonly #alive = new Map<string, { stop: (reason: string) => void; exited: Promise<unknown> }>();
	/** Children between their start and their exit, spawned or about to be. */
	#liveChildren = 0;
	/** Worktree operations running or waiting. While any is, no child starts. */
	#worktreeOps = 0;
	#worktreeBusy = false;
	readonly #waiters: Array<() => void> = [];
	/** Why every child was killed for good: no child starts after it. */
	#stopped: string | undefined;
	/** Every call running now, its worktrees' salvage included, which `killAll` waits for. */
	readonly #runs = new Set<Promise<unknown>>();

	constructor(deps: SubagentRunnerDeps) {
		this.#deps = deps;
	}

	/** How many child processes are spawned and not yet exited. */
	get active(): number {
		return this.#alive.size;
	}

	/**
	 * Kills every child alive now and waits for each to exit, then for every call running to end, so every writer
	 * worktree is saved and removed (or kept) before it resolves. No child starts after it.
	 */
	async killAll(reason: string): Promise<void> {
		this.#stopped ??= reason;
		const exits = [...this.#alive.values()].map((child) => {
			child.stop(`it was killed because ${reason}`);
			return child.exited;
		});
		await Promise.all(exits);
		await Promise.all([...this.#runs]);
	}

	/** Runs the tool's call: one child, several in parallel, or a chain. Throws a `SubagentRefusal` before any starts. */
	async run(params: unknown, signal?: AbortSignal): Promise<ChildResult[]> {
		if (!Value.Check(SubagentParamsSchema, params))
			throw new SubagentRefusal("the subagent call does not match its schema");
		const given = (["single", "parallel", "chain"] as const).filter((mode) => params[mode] !== undefined);
		const [mode] = given;
		if (mode === undefined || given.length > 1)
			throw new SubagentRefusal("give exactly one of single, parallel, or chain");
		const places = mode === "parallel" ? (params.parallel?.length ?? 0) : 1;
		this.#admit(places);
		this.#reserved += places;
		const running = (async () => {
			if (mode === "single" && params.single) return [await this.#one(params.single, signal)];
			if (mode === "parallel" && params.parallel) return await this.#parallel(params.parallel, signal);
			return await this.#chain(params.chain ?? [], signal);
		})();
		const tracked = running.then(
			() => undefined,
			() => undefined,
		);
		this.#runs.add(tracked);
		try {
			return await running;
		} finally {
			this.#reserved -= places;
			this.#runs.delete(tracked);
		}
	}

	/** Refuses a call that may not start `places` more children now. */
	#admit(places: number): void {
		const deps = this.#deps;
		if (this.#stopped !== undefined)
			throw new SubagentRefusal(`no subagent starts: every subagent was stopped because ${this.#stopped}`);
		if (deps.isChild)
			throw new SubagentRefusal("a subagent cannot start subagents: in v0 only the root session starts them");
		const policy = deps.policy();
		if (!policy) throw new SubagentRefusal("no subagent starts before the policy is loaded");
		if (deps.depth >= policy.maxDepth)
			throw new SubagentRefusal(
				`a subagent at depth ${deps.depth + 1} is past the policy's subagents.maxDepth of ${policy.maxDepth}`,
			);
		if (this.#reserved + places > policy.maxConcurrent)
			throw new SubagentRefusal(
				`${places} more subagent${places === 1 ? "" : "s"} would pass the policy's subagents.maxConcurrent of ${policy.maxConcurrent}, with ${this.#reserved} running`,
			);
	}

	async #one(task: SubagentTask, signal: AbortSignal | undefined): Promise<ChildResult> {
		const prepared = await this.#prepare(task);
		if ("failed" in prepared) return prepared.failed;
		const [result] = await this.#runPrepared([prepared], signal);
		if (!result) throw new Error("the subagent left no result");
		return result;
	}

	/** Every worktree first, then every child at once, then every cleanup, so no worktree waits on a sibling child. */
	async #parallel(tasks: readonly SubagentTask[], signal: AbortSignal | undefined): Promise<ChildResult[]> {
		const prepared: Array<Prepared | { failed: ChildResult }> = [];
		for (const task of tasks) prepared.push(await this.#prepare(task));
		const ready = prepared.filter((entry): entry is Prepared => !("failed" in entry));
		const results = new Map((await this.#runPrepared(ready, signal)).map((result) => [result.childId, result]));
		return prepared.map((entry) => ("failed" in entry ? entry.failed : (results.get(entry.childId) as ChildResult)));
	}

	async #chain(tasks: readonly SubagentTask[], signal: AbortSignal | undefined): Promise<ChildResult[]> {
		const results: ChildResult[] = [];
		let previous = "";
		for (const step of tasks) {
			// A function replacer, so a `$` pattern in the previous output (`$&`, `$$`, `$1`) is put in as it is. The step's
			// task is checked again once it holds the output (`#prepare`).
			const output = previous;
			const task = step.task.replaceAll(PREVIOUS_PLACEHOLDER, () => output);
			const result = await this.#one({ ...step, task }, signal);
			results.push(result);
			if (!result.ok) break;
			previous = result.text;
		}
		return results;
	}

	/** Spawns and watches prepared children at once, then cleans each up, putting what became of its work on its result. */
	async #runPrepared(prepared: readonly Prepared[], signal: AbortSignal | undefined): Promise<ChildResult[]> {
		let results: ChildResult[] = [];
		try {
			results = await Promise.all(prepared.map((entry) => this.#spawnAndWatch(entry, signal)));
		} finally {
			const notes = await this.#cleanUp(prepared);
			results = results.map((result, index) => {
				const salvage = notes[index];
				return salvage === undefined ? result : { ...result, salvage };
			});
		}
		return results;
	}

	/** Checks a child's arguments, then makes its worktree and prompt file. A failure is the child's result. */
	async #prepare(task: SubagentTask): Promise<Prepared | { failed: ChildResult }> {
		const deps = this.#deps;
		const childId = `sa-${deps.randomHex(8)}`;
		const fail = (why: string, salvage?: string): { failed: ChildResult } => {
			deps.audit("subagent_refused", { child: childId, reason: why });
			const text = `subagent ${childId} did not start: ${why}`;
			return { failed: { childId, ok: false, text, ...(salvage === undefined ? {} : { salvage }) } };
		};
		const argsOf = (appendSystemPromptFile?: string) =>
			buildChildArgs({
				tools: task.tools,
				...(task.model === undefined ? {} : { model: task.model }),
				...(task.thinking === undefined ? {} : { thinking: task.thinking }),
				...(appendSystemPromptFile === undefined ? {} : { appendSystemPromptFile }),
			});
		if (this.#stopped !== undefined) return fail(`every subagent was stopped because ${this.#stopped}`);
		// The schema checked the task as the model wrote it. A chain step's holds the previous output too.
		if (task.task.length > MAX_TASK_CHARS)
			return fail(`the task is ${task.task.length} characters long, over the limit of ${MAX_TASK_CHARS}`);
		let taskCommand: string;
		try {
			argsOf();
			taskCommand = childTaskCommand(task.task);
		} catch (error) {
			return fail(message(error));
		}
		const prepared: Prepared = { childId, task, args: [], taskCommand, cwd: deps.cwd() };
		try {
			if (task.writer === true) {
				const worktrees = deps.worktrees();
				if (!worktrees) throw new Error("the session cannot make worktrees now");
				const handle = await this.#withWorktreeGate(async () => {
					if (this.#stopped !== undefined) throw new Error(`every subagent was stopped because ${this.#stopped}`);
					return worktrees.create(childId);
				});
				prepared.worktree = { handle, worktrees };
				prepared.cwd = handle.worktreePath;
			}
			if (task.systemPrompt !== undefined) prepared.promptFile = deps.promptFiles.write(task.systemPrompt);
			prepared.args = argsOf(prepared.promptFile);
		} catch (error) {
			const [salvage] = await this.#cleanUp([prepared]);
			return fail(message(error), salvage);
		}
		return prepared;
	}

	/**
	 * Removes each prepared child's prompt file, and saves and removes its worktree. Returns, per child, what became of
	 * its work: loudly, whether it was saved, there was nothing to save, or the worktree had to be kept.
	 */
	async #cleanUp(prepared: readonly Prepared[]): Promise<Array<string | undefined>> {
		const deps = this.#deps;
		const notes: Array<string | undefined> = [];
		for (const entry of prepared) {
			if (entry.promptFile !== undefined) {
				try {
					deps.promptFiles.remove(entry.promptFile);
				} catch (error) {
					deps.audit("subagent_prompt_left", { child: entry.childId, error: message(error) });
				}
			}
			const { worktree } = entry;
			if (worktree === undefined) {
				notes.push(undefined);
				continue;
			}
			const { handle, worktrees } = worktree;
			let note: string;
			try {
				const outcome = await this.#withWorktreeGate(() => worktrees.salvageAndRemove(entry.childId, handle));
				note = outcome.salvaged
					? `SALVAGED: subagent ${entry.childId}'s uncommitted work was saved on ${outcome.ref} (commit ${outcome.commitOid}), no branch was changed, and its worktree was removed`
					: `NOTHING TO SALVAGE: subagent ${entry.childId}'s worktree held ${outcome.message}, so nothing was saved, and its worktree was removed`;
			} catch (error) {
				note = `SALVAGE FAILED: subagent ${entry.childId}'s worktree ${handle.worktreePath} was kept: ${message(error)}`;
			}
			deps.audit("subagent_salvage", { child: entry.childId, note });
			notes.push(note);
		}
		return notes;
	}

	/** Spawns a prepared child with its own tree token, watches it to its end, and withdraws the token. */
	async #spawnAndWatch(prepared: Prepared, signal: AbortSignal | undefined): Promise<ChildResult> {
		const deps = this.#deps;
		const { childId } = prepared;
		const failed = (why: string): ChildResult => ({ childId, ok: false, text: `subagent ${childId} failed: ${why}` });
		if (signal?.aborted) return failed("the call was aborted before it started");
		await this.#enterSpawn();
		try {
			if (this.#stopped !== undefined) return failed(`every subagent was stopped because ${this.#stopped}`);
			let launcherProblem: string | undefined;
			try {
				launcherProblem = await deps.launcherProblem(deps.launcher.command);
			} catch (error) {
				launcherProblem = `it could not be checked: ${message(error)}`;
			}
			if (launcherProblem !== undefined)
				return failed(
					`it was not started because its launcher ${deps.launcher.command} is not protected: ${launcherProblem}`,
				);
			if (this.#stopped !== undefined) return failed(`every subagent was stopped because ${this.#stopped}`);
			const tokens = deps.tokens();
			if (!tokens) return failed("the session tree is not running");
			let token: string;
			try {
				token = tokens.issue(childId);
			} catch (error) {
				return failed(`its tree token could not be issued: ${message(error)}`);
			}
			try {
				return await this.#watch(prepared, signal, tokens, token);
			} finally {
				try {
					tokens.revoke(childId);
				} catch (error) {
					deps.audit("subagent_token_left", { child: childId, error: message(error) });
				}
			}
		} finally {
			this.#leaveSpawn();
		}
	}

	/** Runs one child process to its end, enforcing its handshake and its caps (see the header). */
	async #watch(
		prepared: Prepared,
		signal: AbortSignal | undefined,
		tokens: ChildTokens,
		token: string,
	): Promise<ChildResult> {
		const deps = this.#deps;
		const { childId, task } = prepared;
		const failed = (why: string): ChildResult => ({ childId, ok: false, text: `subagent ${childId} failed: ${why}` });
		const nonce = deps.randomHex(24);
		const handshake = new HandshakeTracker(nonce);
		const budget = new ChildBudgetTracker(limitsOf(task), deps.now());
		const env: Record<string, string> = {};
		for (const [name, value] of Object.entries(deps.env()))
			if (value !== undefined && !CHILD_NAMES.has(name)) env[name] = value;
		env.IKEDA_CHILD_HANDSHAKE = nonce;
		env.IKEDA_TREE_SOCKET = tokens.socketPath;
		env.IKEDA_TREE_TOKEN = token;
		env.IKEDA_CHILD_DEPTH = String(deps.depth + 1);

		let proc: ChildProcess | undefined;
		/** Why the parent killed the child, the first reason only. */
		let stopped: string | undefined;
		let closedReport: string | undefined;
		/** Why pi refused the task's prompt command. */
		let refusedTask: string | undefined;
		let final: AssistantEnd | undefined;
		/** Whether the task went on the child's input, and whether its input ended. */
		let taskSent = false;
		let inputEnded = false;
		let stderr = "";
		let buffer = "";
		/** A child whose handshake is not in may not be ikeda's, so it is killed at once, before it can run on. */
		const killMode = (): ChildKillMode => (handshake.state.status === "ok" ? "graceful" : "immediate");
		const stop = (why: string) => {
			if (stopped !== undefined) return;
			stopped = why;
			deps.audit("subagent_stopped", { child: childId, reason: why });
			proc?.kill(killMode());
		};
		/** Sends the task once the handshake is in and the child is spawned and not stopped, never before. */
		const sendTask = () => {
			if (taskSent || !proc || stopped !== undefined || handshake.state.status !== "ok") return;
			taskSent = true;
			proc.send(prepared.taskCommand);
		};
		const endInput = () => {
			if (inputEnded || !proc) return;
			inputEnded = true;
			proc.endInput();
		};
		const observe = (line: string) => {
			let event: unknown;
			try {
				event = JSON.parse(line);
			} catch {
				event = undefined;
			}
			const before = handshake.state.status;
			const state = handshake.observe(event);
			if (state.status === "failed") return stop(`it was killed at once, before any model call: ${state.reason}`);
			if (before !== "ok" && state.status === "ok") sendTask();
			// Once the handshake is in, a line that is not JSON is left out rather than counted.
			if (before === "ok" && event === undefined) return;
			const verdict = budget.observe(event, deps.now());
			if (verdict.exceeded) return stop(`it was stopped because ${verdict.reason}`);
			closedReport ??= childClosedReason(event);
			final = assistantEnd(event) ?? final;
			// No human sits behind a subagent: whatever it asks is cancelled, which denies it.
			const cancel = dialogCancel(event);
			if (cancel !== undefined && !inputEnded) proc?.send(cancel);
			const refusal = promptRefusal(event);
			if (refusal !== undefined) {
				refusedTask ??= refusal;
				endInput();
			}
			if (taskSent && isRecord(event) && event.type === "agent_settled") endInput();
		};
		const onStdout = (chunk: string) => {
			if (stopped !== undefined) return;
			const { lines, remainder } = splitJsonlLines(buffer + chunk);
			buffer = remainder;
			for (const line of lines) {
				if (stopped !== undefined) return;
				observe(line);
			}
			if (buffer.length > MAX_CHILD_LINE_CHARS)
				stop(`it was killed because it wrote a line longer than ${MAX_CHILD_LINE_CHARS} characters`);
		};
		const onStderr = (chunk: string) => {
			stderr = tailText(stderr + chunk, MAX_CHILD_STDERR_BYTES);
		};

		proc = deps.spawn({
			command: deps.launcher.command,
			args: [...deps.launcher.args, ...prepared.args],
			env,
			cwd: prepared.cwd,
			onStdout,
			onStderr,
		});
		const { pid } = proc;
		if (pid === undefined) {
			const exit = await proc.exited;
			return failed(`it could not be spawned: ${exit.error ?? "it got no pid"}`);
		}
		// At once, so the child's first hello finds its token attached to it.
		try {
			tokens.attach(token, pid);
		} catch (error) {
			stop(`it was killed because its tree token could not be attached: ${message(error)}`);
		}
		deps.audit("subagent_started", { child: childId, pid, writer: task.writer === true, tools: task.tools.join(",") });
		this.#alive.set(childId, { stop, exited: proc.exited });
		if (stopped !== undefined) proc.kill(killMode());
		if (this.#stopped !== undefined) stop(`it was killed because ${this.#stopped}`);
		// A handshake the child wrote before the spawn returned.
		sendTask();
		const timeoutMs = deps.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
		const handshakeTimer = setTimeout(() => {
			if (handshake.state.status === "waiting")
				stop(`it was killed because it recorded no handshake within ${timeoutMs} ms`);
		}, timeoutMs);
		const budgetTimer = setInterval(() => {
			const verdict = budget.check(deps.now());
			if (verdict.exceeded) stop(`it was stopped because ${verdict.reason}`);
		}, deps.budgetCheckMs ?? BUDGET_CHECK_MS);
		const onAbort = () => stop("it was stopped because the call was aborted");
		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) onAbort();
		let exit: Awaited<ChildProcess["exited"]>;
		try {
			exit = await proc.exited;
		} finally {
			clearTimeout(handshakeTimer);
			clearInterval(budgetTimer);
			signal?.removeEventListener("abort", onAbort);
			this.#alive.delete(childId);
		}
		if (stopped === undefined && buffer.length > 0) observe(buffer);
		const usage = budget.usage(deps.now());
		deps.audit("subagent_ended", {
			child: childId,
			code: exit.code,
			signal: exit.signal,
			turns: usage.turns,
			toolCalls: usage.toolCalls,
			spendUsd: usage.spendUsd,
			elapsedMs: usage.elapsedMs,
		});
		const evidence = stderr.trim().length > 0 ? `\n\nIts standard error ended with:\n${stderr.trim()}` : "";
		if (stopped !== undefined) return failed(stopped);
		if (closedReport !== undefined) return failed(`it closed: ${closedReport}`);
		if (handshake.state.status !== "ok") return failed("it ended without recording its handshake");
		if (refusedTask !== undefined) return failed(`pi refused its task: ${refusedTask}${evidence}`);
		if (exit.error !== undefined) return failed(`it failed: ${exit.error}${evidence}`);
		if (exit.signal !== null) return failed(`it was ended by ${exit.signal}${evidence}`);
		if (exit.code !== 0) return failed(`it exited with code ${String(exit.code)}${evidence}`);
		if (final === undefined) return failed(`it ended without a final answer${evidence}`);
		if (final.stopReason === "error" || final.stopReason === "aborted")
			return failed(
				`its last turn ended with ${String(final.stopReason)}${typeof final.errorMessage === "string" ? `: ${final.errorMessage}` : ""}`,
			);
		return {
			childId,
			ok: true,
			text: cutText(final.text.length > 0 ? final.text : "(no output)", MAX_CHILD_OUTPUT_BYTES),
		};
	}

	/** Waits while a worktree operation runs or waits, then counts a child live. Paired with `#leaveSpawn`. */
	async #enterSpawn(): Promise<void> {
		while (this.#worktreeOps > 0) await new Promise<void>((resolve) => this.#waiters.push(resolve));
		this.#liveChildren++;
	}

	#leaveSpawn(): void {
		this.#liveChildren--;
		this.#wake();
	}

	#wake(): void {
		for (const wake of this.#waiters.splice(0)) wake();
	}

	/** Runs `work` while no child of this process is live, none starts, and no other worktree operation runs. */
	async #withWorktreeGate<T>(work: () => Promise<T>): Promise<T> {
		this.#worktreeOps++;
		try {
			while (this.#liveChildren > 0 || this.#worktreeBusy)
				await new Promise<void>((resolve) => this.#waiters.push(resolve));
			this.#worktreeBusy = true;
			try {
				return await work();
			} finally {
				this.#worktreeBusy = false;
			}
		} finally {
			this.#worktreeOps--;
			this.#wake();
		}
	}
}

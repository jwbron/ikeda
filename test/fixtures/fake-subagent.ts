// A subagent child process a test drives (`subagent/tool.ts` `ChildProcess`): it writes the events a child pi writes
// in rpc mode, as lines, records what the parent writes on its input and when that input ended, exits when told, and
// records each kill, after which it writes nothing more.
import { CHILD_CLOSED_ENTRY, HANDSHAKE_ENTRY } from "../../src/subagent/handshake.ts";
import type { ChildKillMode, ChildProcess, ChildSpawnSpec } from "../../src/subagent/tool.ts";

/** A child process the test drives: its output, its exit, and whether it was killed. */
export class FakeChild implements ChildProcess {
	readonly pid: number | undefined;
	readonly spec: ChildSpawnSpec;
	readonly exited: Promise<{ code: number | null; signal: string | null; error?: string }>;
	killed = 0;
	/** The mode of each kill, in order. */
	readonly killModes: ChildKillMode[] = [];
	/** Every line the parent wrote on the child's input, in order. */
	readonly input: string[] = [];
	/** Whether the parent ended the child's input. */
	inputEnded = false;
	private finish: (exit: { code: number | null; signal: string | null }) => void = () => undefined;
	private done = false;

	constructor(spec: ChildSpawnSpec, pid: number | undefined) {
		this.spec = spec;
		this.pid = pid;
		this.exited = new Promise((resolve) => {
			this.finish = (exit) => {
				if (this.done) return;
				this.done = true;
				resolve(exit);
			};
		});
	}

	get nonce(): string {
		return this.spec.env.IKEDA_CHILD_HANDSHAKE ?? "";
	}

	/** The commands the parent sent, parsed. */
	get commands(): Array<Record<string, unknown>> {
		return this.input.map((line) => JSON.parse(line) as Record<string, unknown>);
	}

	/** The task the parent sent in its `prompt` command, or undefined before it sent one. */
	get task(): string | undefined {
		const prompt = this.commands.find((command) => command.type === "prompt");
		return typeof prompt?.message === "string" ? prompt.message : undefined;
	}

	send(line: string): void {
		if (this.inputEnded || this.done) return;
		this.input.push(line);
	}

	endInput(): void {
		this.inputEnded = true;
	}

	/** Writes events, each on its own line, unless the child was killed. */
	write(...events: unknown[]): void {
		if (this.killed > 0) return;
		this.spec.onStdout(events.map((event) => `${JSON.stringify(event)}\n`).join(""));
	}

	raw(text: string): void {
		if (this.killed === 0) this.spec.onStdout(text);
	}

	handshake(nonce = this.nonce): void {
		this.write(
			{ type: "session", version: 3, id: "s", timestamp: "t", cwd: "/w" },
			{ type: "entry_appended", entry: { type: "custom", customType: HANDSHAKE_ENTRY, data: { nonce } } },
		);
	}

	answer(text: string, cost = 0.01): void {
		this.write(
			{ type: "agent_start" },
			{ type: "turn_start" },
			{
				type: "message_end",
				message: {
					role: "assistant",
					content: [{ type: "text", text }],
					stopReason: "stop",
					usage: { cost: { total: cost } },
				},
			},
			{ type: "agent_end" },
			{ type: "agent_settled", aborted: false },
		);
	}

	exit(code = 0): void {
		this.finish({ code, signal: null });
	}

	kill(mode: ChildKillMode = "graceful"): void {
		this.killed++;
		this.killModes.push(mode);
		this.finish({ code: null, signal: "SIGKILL" });
	}

	/** Closes as an escalating child does: its close report entry, then a clean exit. */
	closeWith(reason: string): void {
		this.write(
			{ type: "entry_appended", entry: { type: "custom", customType: CHILD_CLOSED_ENTRY, data: { reason } } },
			{ type: "agent_end" },
		);
		this.exit(0);
	}
}

/** A spawn that hands out `FakeChild`s with increasing pids, and resolves `next()` with each in turn. */
export function fakeSpawn(firstPid = 4000): {
	spawn: (spec: ChildSpawnSpec) => FakeChild;
	children: FakeChild[];
	next(): Promise<FakeChild>;
} {
	const children: FakeChild[] = [];
	const waiting: Array<(child: FakeChild) => void> = [];
	let taken = 0;
	let pid = firstPid;
	return {
		children,
		spawn: (spec) => {
			const child = new FakeChild(spec, ++pid);
			children.push(child);
			const wake = waiting.shift();
			if (wake) queueMicrotask(() => wake(child));
			return child;
		},
		next: () =>
			new Promise((resolve) => {
				const spawned = children[taken++];
				if (spawned) resolve(spawned);
				else waiting.push(resolve);
			}),
	};
}

// The `subagent` tool's pi wiring (docs/plan.md P8, design "Subagents"): ikeda registers its own `subagent` tool and
// builds its runner (`subagent/tool.ts`) with the host's effects: children start through the launcher
// (`launcher/ikeda-pi.sh`, `IkedaDeps.subagentLauncher` in tests) as processes of their own (`sandbox/subagent-proc.ts`),
// their tree tokens come from the root's tree service, a writer child's worktree is made and saved by the sandbox
// session (`SandboxSession.createChildWorktree` and `salvageChildWorktree`), the launcher and ikeda's own code are checked
// against the session's writable roots and write denies before each spawn (`SandboxSession.launcherWriteProblem`), and a system
// prompt goes into a mode 0600 file in a mode 0700 directory under pi's private temp directory. The tool refuses while the session is closed. A
// child that failed, or a call the runner refused, is the tool's error result, its text the failure report.
import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Json } from "../audit/log.ts";
import type { LoadedPolicy } from "../policy/load.ts";
import type { SandboxSession } from "../sandbox/session.ts";
import { spawnChildProcess } from "../sandbox/subagent-proc.ts";
import type { SessionState } from "../state/session.ts";
import {
	formatResults,
	type PromptFiles,
	type SpawnChild,
	SUBAGENT_TOOL,
	SubagentParamsSchema,
	SubagentRefusal,
	SubagentRunner,
} from "../subagent/tool.ts";

/** The prompt file's name in its private directory. */
const PROMPT_FILE = "system-prompt.md";

/** System prompt files in private directories under `parent` (pi's own temp directory). */
export function hostPromptFiles(parent: string): PromptFiles {
	return {
		write: (text) => {
			const dir = realpathSync(mkdtempSync(join(parent, "ikeda-subagent-")));
			const path = join(dir, PROMPT_FILE);
			writeFileSync(path, text, { flag: "wx", mode: 0o600 });
			return path;
		},
		remove: (path) => {
			const dir = dirname(path);
			if (!dir.startsWith(join(realpathSync(parent), "ikeda-subagent-")))
				throw new Error(`${path} is not a subagent prompt file`);
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** What the wiring needs from the runtime and the process. */
export interface SubagentWiring {
	state(): SessionState;
	ready: Promise<unknown>;
	sandbox(): SandboxSession | undefined;
	policy(): LoadedPolicy | undefined;
	audit(kind: string, data: Record<string, Json>): void;
	/** This process's depth: 0 for the root, the child's for a subagent. */
	depth: number;
	isChild: boolean;
	/** The launcher, or what tests start a child with. */
	launcher: { command: string; args: readonly string[] };
	spawn?: SpawnChild;
	/** pi's environment, which the child is started with. */
	env: Readonly<Record<string, string | undefined>>;
	/** The launch directory, where a child that is not a writer runs. */
	cwd: string;
	/** Where system prompt files go. Default: pi's own temp directory. */
	promptDir?: string;
	now: () => number;
	/** Shorter handshake and cap checks. Tests only. */
	timings?: { handshakeTimeoutMs?: number; budgetCheckMs?: number };
}

const refusedText = (state: SessionState): string =>
	`ikeda refused the subagent call because the session is ${state.status}${"reason" in state ? `: ${state.reason}` : ""}. ` +
	"Report this to the human word for word and do not try to work around it.";

const DESCRIPTION = [
	"Delegates tasks to subagents: child pi sessions under the same sandbox and policy, each with only the tools it names.",
	"Modes: single (one task), parallel (tasks at once), chain (one after another, {previous} in a task replaced by the previous output).",
	"A writer subagent runs in its own git worktree, and its uncommitted work is saved on refs/ikeda/salvage/<id>, never committed to a branch.",
	"Subagents never push, open or comment on pull requests, or send any off-machine write: the human pushes their work.",
	"A subagent that the judge stops escalates by ending, and its report is this tool's result.",
].join(" ");

/** Registers ikeda's `subagent` tool and returns its runner, whose `killAll` the runtime calls on a close or shutdown. */
export function registerSubagentTool(pi: ExtensionAPI, wiring: SubagentWiring): SubagentRunner {
	const runner = new SubagentRunner({
		depth: wiring.depth,
		isChild: wiring.isChild,
		policy: () => {
			const subagents = wiring.policy()?.effective.subagents;
			return subagents ? { maxDepth: subagents.maxDepth, maxConcurrent: subagents.maxConcurrent } : undefined;
		},
		tokens: () => {
			const session = wiring.sandbox();
			// A child's tree is the root's, whose tokens it cannot issue.
			if (!session || session.sharedTree.remote) return undefined;
			const { tree } = session;
			return {
				issue: (childId) => tree.issue(childId),
				attach: (token, pid) => tree.attach(token, pid),
				revoke: (childId) => tree.revoke(childId),
				socketPath: tree.socketPath,
			};
		},
		launcher: wiring.launcher,
		launcherProblem: async (command) => {
			const session = wiring.sandbox();
			if (!session) return "the session is closed, so the launcher cannot be checked";
			return session.launcherWriteProblem(command);
		},
		spawn: wiring.spawn ?? ((spec) => spawnChildProcess(spec)),
		env: () => wiring.env,
		cwd: () => wiring.cwd,
		// The session is taken now, while it is open, so a worktree made here is saved through it after a close too.
		worktrees: () => {
			const session = wiring.sandbox();
			if (!session) return undefined;
			return {
				create: (childId) => session.createChildWorktree(childId),
				salvageAndRemove: (childId, worktree) => session.salvageChildWorktree(childId, worktree),
			};
		},
		promptFiles: hostPromptFiles(wiring.promptDir ?? tmpdir()),
		randomHex: (bytes) => randomBytes(bytes).toString("hex"),
		now: wiring.now,
		audit: (kind, data) => wiring.audit(kind, data),
		...(wiring.timings?.handshakeTimeoutMs === undefined
			? {}
			: { handshakeTimeoutMs: wiring.timings.handshakeTimeoutMs }),
		...(wiring.timings?.budgetCheckMs === undefined ? {} : { budgetCheckMs: wiring.timings.budgetCheckMs }),
	});

	pi.registerTool({
		name: SUBAGENT_TOOL,
		label: "subagent",
		description: DESCRIPTION,
		parameters: SubagentParamsSchema,
		async execute(_toolCallId, params, signal) {
			await wiring.ready;
			const state = wiring.state();
			if (state.status === "closed" || !wiring.sandbox()) throw new Error(refusedText(state));
			let results: Awaited<ReturnType<SubagentRunner["run"]>>;
			try {
				// Decided on a copy: another extension may hold the input object and change it later (F-0.1).
				results = await runner.run(structuredClone(params), signal);
			} catch (error) {
				if (error instanceof SubagentRefusal) throw new Error(`ikeda refused the subagent call: ${error.message}`);
				throw error;
			}
			const { text, ok } = formatResults(results);
			if (!ok) throw new Error(text);
			return { content: [{ type: "text", text }], details: { results } };
		},
	});
	return runner;
}

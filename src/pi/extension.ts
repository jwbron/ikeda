// ikeda's pi wiring (docs/design.md "pi integration and the launcher", "Fail closed"). At load it takes the launch
// nonce, registers the sandboxed tools, and starts the startup checks, the sandbox and its canary among them.
// before_agent_start and every tool_call wait for them. The session is active only when every check passed. The footer
// shows the session state, and the mode when it is not `auto`. While the session is closed every tool call is blocked.
// A close during the session aborts every running sandboxed command. The logic lives in pure modules and `src/sandbox`,
// this file only connects them to pi's events.
//
// The judge (P4, `src/pi/judge.ts`): one engine and gate per process, built once the policy is known. A foreign tool's
// call goes through `gate/toolcall.ts` in `tool_call`, and every `readOnly` call allowed, by its budget or by the judge
// or the human past it, is charged to the tree. The human's messages come from `input` in the root, each clearing the
// judge's cache, and `ask_user_question` answers from the root's `tool_call` and `tool_result` (a child takes neither
// from its own events), both committed to the tree service before the judge counts them: the judge reads its authority
// from the tree. The session denial limit counts the tree's model denials (`escalations.judgeDenials`) past the
// watermark the human's last answer to an escalation set (`escalations.judgeDenialsAcknowledged`). A judge whose
// breaker opened makes the session `degraded`, and one that answers again makes it `active`. Every mode change bumps
// the mode generation, which makes allows still in flight stale (`JudgeGate.staleReason`).
//
// A foreign tool that passed the gate holds the widening exclusivity lock shared (`sandbox/escalate.ts`) from its
// `tool_call` to its `tool_result`, so none starts while a widened command runs and a widened command waits for the
// ones running. The session, the call's abort, a judged allow's freshness, and the mode generation are checked again
// once the lock is held, and only then are the call's tree charges made, its `readOnly` budget and the egress gate's
// tree cap together in one atomic step (`chargeIfWithin`), so a call aborted or refused before the charge is
// committed spends nothing. All four are checked again once the charge is made, which in a child waits on the root's
// tree service, and a call that fails them then is blocked with its charge kept. The hold is also released at the
// call's `tool_execution_end`, at `agent_end`, and when the session closes or shuts down, since a call blocked or
// aborted after `tool_call` gets no `tool_result`. A call another tool made (`parentToolCallId`, recorded with the lock until its execution ends) joins
// an ancestor's shared hold at once, ikeda's own tools included, and its widening is refused, since either would
// otherwise wait for that ancestor forever.
//
// The network plane (P5): the sandbox's network decider asks `src/pi/network.ts`'s judge, which goes through this
// process's gate, so a first contact or a judged request follows the mode. A declared `readOnly` or `judged` foreign
// tool also goes through the egress gate (`gate/egress.ts`) before its class is applied: the destinations in its
// arguments pass first contact, the address check (resolved on the host, `IkedaDeps.lookupHost`), and the tree cap
// shared with sandboxed traffic. Every call of a `builtin:mcp` tool, whatever its class and however it is declared, has
// the server it selects (`gate/ownership.ts` `mcpServerOf`) looked up in the MCP snapshot taken at session start, as pi
// loads its MCP config then (`mcp-endpoints.ts` `mcpEndpointsSnapshot`): the user's own pi MCP config
// (`IkedaDeps.userMcpConfig`), with every server a project MCP config (`IkedaDeps.projectMcpConfig`) names marked as
// overridden. A server whose endpoint cannot be established that way refuses the call, and a remote server's endpoint
// goes through the egress gate with the call's own destinations, or alone for a `local` or `hostExec` call
// (`checkMcpEndpoint`), before the class is applied. A refusal blocks the call at once. Once the egress checks end, the
// session and the call's abort are checked again, and a verdict made in a mode that changed meanwhile is made again,
// before the judge or the human is asked. A call the egress gate sends to the judge is judged in the mode (a `readOnly`
// call within its budget included). The egress gate's tree-cap charges are made only once the call is admitted.
// ikeda registers pi's `codemode` itself with `models: false`, which replaces the built-in one (`replaceable`), so
// scripts reach no model outside `tool_call` (ledger L-130).
//
// A child (P8, design "Subagents"): a pi started with the child environment (`startup/child.ts`), taken out of
// process.env at load. At its first `session_start` it records the handshake value with `pi.appendEntry`, before
// anything is awaited (`subagent/handshake.ts`, F-0.17). Its startup checks that the root's tree socket lies in a
// private directory under the launcher's temp root (`treeSocketProblem`), says hello to the root's tree service, which
// must answer as one (`ROOT_HELLO`), and starts the heartbeat that closes it once the root has been unreachable for 5 s
// (`subagent/heartbeat.ts`). Before its sandbox is built it reads the root's project policy from the root and runs
// under its own policy narrowed by it (`narrowByRootProject`), and a root that does not answer with one closes it. It
// reuses the root's canary result when its canary digest is the one it reads from the root. Its mode is the stricter
// of the root's, read from the root's tree service, and the policy default, reread before each tool call, each judged
// action, and each network verdict. A mode that cannot be read is unavailable: the tool call, the judged action, or
// the network verdict is denied, never decided in a fallback mode. A call of a foreign tool declared `judged` is an
// off-machine write, which the policy's `subagents.offMachineWrites: deny` refuses in a child before its destinations
// are checked or the judge is asked. An escalation ends it with the report instead of a dialog. A closed child sends no model request: a close aborts the run in progress, and a run that starts while it
// is closed is aborted in `before_agent_start`, before its first request. Every close stops its heartbeat, and records
// the close's reason with `pi.appendEntry` (`CHILD_CLOSED_ENTRY`), which the parent carries in its tool result. Its
// budgets, first contacts, private-data state, reverts, escalation counts, and the root's authority live in the root's
// tree service, reached over its tree client (`state/remote-tree.ts` `RemoteTree`): it starts no tree service of its
// own, and its judge reads the root's typed text and answers, refreshed with the root's mode before each judged action.
//
// The `subagent` tool (P8, `src/pi/subagent.ts`): a root spawns children through it. Every close, the shutdown, and so
// a `/reload` (whose `session_shutdown` pi awaits before it builds the new runtime) kill every child still running.

import { realpathSync } from "node:fs";
import { join } from "node:path";
import { createCodemodeExtension, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AuditLog, Json } from "../audit/log.ts";
import { CHILD_OFF_MACHINE_WRITE } from "../floor/repo.ts";
import { checkMcpEndpoint, decideEgress, type EgressVerdict } from "../gate/egress.ts";
import { builtinProblems, CODEMODE_TOOL, type IsOwn, MCP_SOURCE_PATH, mcpServerOf } from "../gate/ownership.ts";
import {
	decideForeignToolCall,
	judgedInMode,
	readOnlyBudget,
	readOnlyBudgetKey,
	type ToolCallVerdict,
} from "../gate/toolcall.ts";
import { JudgeEngine } from "../judge/judge.ts";
import type { JudgeInput, UntrustedAction } from "../judge/prompt.ts";
import { NetworkDecider, SESSION_BYTES_KEY, UNLIMITED_CHARGE } from "../net/decider.ts";
import { type LoadedPolicy, narrowByRootProject } from "../policy/load.ts";
import type { SandboxSession } from "../sandbox/session.ts";
import type { Quarantine } from "../scan/quarantine.ts";
import type { ScanReport } from "../scan/scan.ts";
import { type ChildEnv, takeChildEnv, treeSocketProblem } from "../startup/child.ts";
import { takeNonce } from "../startup/ready.ts";
import { isMode, type Mode, stricterOf } from "../state/modes.ts";
import { RemoteTree, type SharedTree } from "../state/remote-tree.ts";
import { footer, reduceSession, type SessionState } from "../state/session.ts";
import {
	type BudgetCharge,
	checkRootHello,
	createTreeClient,
	JUDGE_DENIALS,
	JUDGE_DENIALS_ACKNOWLEDGED,
	parseRootCanaryDigest,
	parseRootProjectPolicy,
	type TreeClient,
	type TreeService,
} from "../state/tree.ts";
import { CHILD_CLOSED_ENTRY, HANDSHAKE_ENTRY, JUDGE_USAGE_ENTRY } from "../subagent/handshake.ts";
import { firstHello, TreeHeartbeat } from "../subagent/heartbeat.ts";
import type { SubagentRunner } from "../subagent/tool.ts";
import { registerCommands } from "./commands.ts";
import type { IkedaDeps } from "./deps.ts";
import { registerFileTools } from "./fs-tools.ts";
import { ghWriteReview, gitPushReview } from "./git-review.ts";
import {
	AuthorityRecorder,
	type GateDecision,
	isHumanInput,
	JudgeGate,
	modelRegistryJudge,
	sha256Hex,
} from "./judge.ts";
import { type McpServerEndpoint, mcpEndpointsSnapshot, PROJECT_MCP_CONFIGS } from "./mcp-endpoints.ts";
import { networkJudge } from "./network.ts";
import { registerSandboxTools } from "./sandbox.ts";
import { signalGuard } from "./signals.ts";
import { runStartup, type StartupResult } from "./startup.ts";
import { registerSubagentTool } from "./subagent.ts";

export const STATUS_KEY = "ikeda";

/** The live runtime, shared by the event handlers and the commands. */
export interface Runtime {
	deps: IkedaDeps;
	ready: Promise<StartupResult>;
	state(): SessionState;
	mode(): Mode;
	/** Sets the mode. A change bumps the mode generation, which makes allows still in flight stale. */
	setMode(mode: Mode): void;
	sandbox(): SandboxSession | undefined;
	/** Closes the session for good, aborting every running sandboxed command. */
	close(reason: string): void;
	/** The footer text: the session state, and the scan's latest reverts. */
	footerText(): string;
	/** Shows the scan's reverts in the footer. */
	noticeReverts(report: ScanReport): void;
	/** The session's quarantine (`/ikeda restore`), whatever the session state, once the sandbox was built. */
	quarantine(): { list: Quarantine["list"]; restore: (id: string) => Promise<string[]> } | undefined;
	audit(kind: string, data: Record<string, Json>): void;
	/** The judge gate, once startup has finished. */
	judge(): JudgeGate | undefined;
	/** The judge's input for an action now: the policy, the facts, the human's authority, and the untrusted action. */
	judgeInput(action: UntrustedAction, offMachineWrite?: boolean): JudgeInput;
	/**
	 * Kills every subagent still running, aborts every running command, and stops the sandbox, whatever the state. On
	 * `quit` pi's own temp directory goes too, since pi exits (a reload, new, resume, or fork keeps the process and its
	 * TMPDIR).
	 */
	shutdown(reason?: string): Promise<void>;
	/** The `subagent` tool's runner: the children this process spawned. */
	subagents(): SubagentRunner | undefined;
}

/** Whether a tool's source path is ikeda's own extension: the same path, or the same file once resolved. */
export function ownExtension(extensionPath: string): IsOwn {
	const resolve = (path: string): string | undefined => {
		if (path.startsWith("<") || path.startsWith("builtin:")) return undefined;
		try {
			return realpathSync(path);
		} catch {
			return undefined;
		}
	};
	const own = resolve(extensionPath);
	return (path) => path === extensionPath || (own !== undefined && resolve(path) === own);
}

export const blockReason = (state: SessionState): string =>
	`ikeda blocked this tool call because the session is ${state.status}: ${"reason" in state ? state.reason : ""}. ` +
	"Report this to the human word for word and do not try to work around it.";

export function installIkeda(pi: ExtensionAPI, deps: IkedaDeps): Runtime {
	// Taken before anything else runs, so the value leaves process.env as early as possible (see startup/ready.ts).
	const nonce = takeNonce(deps.env);
	// A child's names go next, before the environment check reads the environment (`startup/child.ts`). A malformed child
	// environment is still a child's, which closes.
	let child: ChildEnv | undefined;
	let childEnvProblem: string | undefined;
	try {
		child = takeChildEnv(deps.env);
	} catch (error) {
		childEnvProblem = error instanceof Error ? error.message : String(error);
	}
	const root = child === undefined && childEnvProblem === undefined;
	let result: StartupResult | undefined;
	let state: SessionState = { status: "closed", reason: "startup checks have not finished" };
	let mode: Mode = "auto";
	/** Bumped by every mode change, so an allow decided across one is stale (`JudgeGate.staleReason`). */
	let modeGen = 0;
	/** The release of each foreign tool call's shared exclusivity hold, by tool call id. */
	const foreignHolds = new Map<string, () => void>();
	const releaseForeign = (toolCallId: string) => {
		foreignHolds.get(toolCallId)?.();
		foreignHolds.delete(toolCallId);
	};
	const releaseAllForeign = () => {
		for (const release of foreignHolds.values()) release();
		foreignHolds.clear();
	};
	let sandbox: SandboxSession | undefined;
	let lastCtx: ExtensionContext | undefined;
	let started = false;
	/** The scan's latest reverts, shown after the state in the footer. */
	let revertNotice: string | undefined;
	let revertTotal = 0;
	const footerText = () =>
		[footer(state), ...(mode === "auto" ? [] : [`mode: ${mode}`]), ...(revertNotice ? [revertNotice] : [])].join(" | ");
	/** Closes requested before startup finished, applied once it has. */
	const early: string[] = [];

	const audit = (kind: string, data: Record<string, Json>) => {
		try {
			result?.audit?.write(kind, data);
		} catch {
			// The audit log is best effort once running. A failure to open it closed the session at startup.
		}
	};

	/** Stops the process killer once every command's and the file worker's kill has finished (`stopProcesses`). */
	const stopProcesses = () => {
		sandbox?.stopProcesses().catch((error: unknown) => {
			audit("process_cleanup_stop_failed", { error: error instanceof Error ? error.message : String(error) });
		});
	};

	const closeChannels = () => {
		sandbox?.closeChannels().catch((error: unknown) => {
			audit("channels_close_failed", { error: error instanceof Error ? error.message : String(error) });
		});
	};

	/**
	 * After a close: a scheduled full walk and the commands waiting for their turn are cancelled first, so they do not
	 * hold the drain. Once the started commands have ended (a killed foreground command through its post-command scan),
	 * the scan stops, its walk worker terminated. The quarantine stays for `/ikeda restore`.
	 */
	const stopScan = () => {
		const closing = sandbox;
		if (!closing) return;
		closing.scan.cancelPendingWalks();
		closing.runner
			.drain()
			.then(() => closing.scan.stop())
			.catch((error: unknown) => {
				audit("scan_stop_failed", { error: error instanceof Error ? error.message : String(error) });
			});
	};

	const noticeReverts = (report: ScanReport) => {
		revertTotal += report.reverts.length;
		const last = report.reverts[report.reverts.length - 1];
		if (!last) return;
		revertNotice = `reverted ${revertTotal} protected change${revertTotal === 1 ? "" : "s"}, last ${last.path} (/ikeda restore)`;
		try {
			lastCtx?.ui.setStatus(STATUS_KEY, footerText());
		} catch {
			// The footer is best effort. The tool result or the audit log names the revert too.
		}
	};

	const showStatus = () => {
		try {
			lastCtx?.ui.setStatus(STATUS_KEY, footerText());
		} catch {
			// The footer is best effort.
		}
	};

	let gate: JudgeGate | undefined;
	/**
	 * Aborted by the first close or the shutdown: every judge call, dialog, and network verdict of this session ends
	 * with it.
	 */
	const sessionAbort = new AbortController();

	/** Makes `next` the mode. A change bumps the mode generation, which makes allows still in flight stale. */
	const applyMode = (next: Mode) => {
		if (next !== mode) {
			modeGen++;
			// The engine's calls in flight go stale too, so none of their verdicts is cached or grants a path.
			gate?.invalidateGeneration();
		}
		mode = next;
		showStatus();
	};

	/** The policy's default mode, which a child's mode is never looser than. */
	let policyMode: Mode = "sandbox-only";
	/** A child's client of the root's tree service, once the root answered its first hello. */
	let rootTree: TreeClient | undefined;
	/** A child's session tree: the root's tree service over `rootTree` (`state/remote-tree.ts`). */
	let remoteTree: RemoteTree | undefined;
	let heartbeat: TreeHeartbeat | undefined;
	const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));
	/** Numbers each of a child's mode reads in the order they start, so an answer older than the one applied is dropped. */
	let modeRefreshSeq = 0;
	/** The number of the mode read whose answer is the mode now. */
	let modeAppliedSeq = 0;
	/**
	 * A child's mode, reread before each judged action: the stricter of the root's mode, from the root's tree service,
	 * and the policy default. Returns why the root's mode could not be read, which makes the mode unavailable: the caller
	 * denies the action, and the mode is left as it was, never taken as `sandbox-only`, where the policy's registries and
	 * git hosts pass their first contact. Reads may overlap: an answer to a read started before the one whose answer was
	 * applied is dropped (`modeRefreshSeq`), so a stale mode never replaces a newer one.
	 */
	const refreshChildMode = async (): Promise<string | undefined> => {
		const seq = ++modeRefreshSeq;
		let value: unknown;
		try {
			if (!rootTree || !remoteTree) throw new Error("this subagent has no link to its root");
			// The root's authority and private-data flag come along, so the judge decides with the root's, never its own.
			[value] = await Promise.all([rootTree.get("mode"), remoteTree.refresh()]);
		} catch (error) {
			audit("root_mode_unreadable", { error: describeError(error) });
			return `the root's mode could not be read (${describeError(error)}), so this subagent's mode is unavailable`;
		}
		if (typeof value !== "string" || !isMode(value)) {
			audit("root_mode_unreadable", { error: "the root's tree service did not answer with a mode" });
			return "the root's tree service did not answer with a mode, so this subagent's mode is unavailable";
		}
		if (seq < modeAppliedSeq) return undefined;
		modeAppliedSeq = seq;
		applyMode(stricterOf(value, policyMode));
		return undefined;
	};
	/**
	 * A child's link to the root: the socket's place (`startup/child.ts` `treeSocketProblem`), its first hello
	 * (`subagent/heartbeat.ts` `firstHello`), which only the root's tree service answers as it does, then the heartbeat,
	 * which closes the session once the root has been unreachable for 5 s. Throws with why the link failed.
	 */
	const connectRoot = async (link: ChildEnv): Promise<TreeClient> => {
		const misplaced = treeSocketProblem(link.treeSocket, deps.piTmpRoot);
		if (misplaced !== undefined) throw new Error(`this subagent does not trust its root: ${misplaced}`);
		const client = (deps.treeClient ?? createTreeClient)(link.treeSocket, link.treeToken, deps.pid);
		try {
			checkRootHello(await firstHello(() => client.hello()));
		} catch (error) {
			throw new Error(`the root's tree service did not answer this subagent: ${describeError(error)}`);
		}
		rootTree = client;
		remoteTree = new RemoteTree(client);
		heartbeat = new TreeHeartbeat({
			hello: async () => checkRootHello(await client.hello()),
			onLost: (reason) => close(reason),
			...(deps.childHeartbeat ?? {}),
		});
		heartbeat.start();
		return client;
	};
	/**
	 * A child's startup link (`ChildLink`): connects to the root, then reads the root's project policy from it and
	 * returns `policy` narrowed by it. Throws, which closes the session, when either fails.
	 */
	const linkChild = async (link: ChildEnv, policy: LoadedPolicy): Promise<LoadedPolicy> => {
		const client = await connectRoot(link);
		try {
			return narrowByRootProject(policy, parseRootProjectPolicy(await client.get("projectPolicy")));
		} catch (error) {
			throw new Error(`the root's project policy could not be applied to this subagent: ${describeError(error)}`);
		}
	};
	/** Whether a child's canary digest for `policy` is the one the root's tree service holds, so it reuses that canary. */
	const canaryMatches = async (policy: LoadedPolicy, log: AuditLog | undefined): Promise<boolean> => {
		if (!deps.canaryDigest || !rootTree) return false;
		let reused = false;
		try {
			const rootDigest = parseRootCanaryDigest(await rootTree.get("canaryDigest"));
			const own = rootDigest === undefined ? undefined : deps.canaryDigest(policy);
			reused = own !== undefined && own === rootDigest;
		} catch (error) {
			log?.write("canary_digest_failed", { error: describeError(error) });
		}
		log?.write("child_canary", { reused });
		return reused;
	};

	const treeOrThrow = (): TreeService => {
		if (!sandbox) throw new Error("the session tree is not running");
		return sandbox.tree;
	};
	const auditTreeWrite = (key: string, error: unknown) =>
		audit("tree_write_failed", { key, error: error instanceof Error ? error.message : String(error) });
	/** The session tree this process shares (`SandboxSession.sharedTree`), the root's own or, in a child, the root's. */
	const sharedTree = (): SharedTree | undefined => sandbox?.sharedTree;
	const authority = new AuthorityRecorder({
		declared: () => result?.policy?.effective.tools ?? {},
		persistTyped: (text) => treeOrThrow().recordTyped(text),
		persistAnswers: (answers) => treeOrThrow().recordAskUserAnswers(answers),
		// The root's authority: its own tree's now, and in a child the root's as of the refresh before the judged action.
		committed: () => sharedTree()?.authority() ?? { typed: [], answers: [] },
	});

	/** A model-denial counter of the tree (`SharedTree.counter`), or undefined without a tree. */
	const treeCounter = (key: string): number | undefined => sharedTree()?.counter(key);
	/** The tree's model denials past the watermark of the human's last answer to an escalation. */
	const unacknowledgedDenials = (): number | undefined => {
		const denials = treeCounter(JUDGE_DENIALS);
		if (denials === undefined) return undefined;
		return Math.max(0, denials - (treeCounter(JUDGE_DENIALS_ACKNOWLEDGED) ?? 0));
	};

	/** The judge's breaker moves the session between `active` and `degraded`. A closed session stays closed. */
	const judgeStatus = (status: "active" | "degraded") => {
		const before = state;
		if (status === "degraded" && state.status === "active")
			state = reduceSession(state, {
				type: "degrade",
				reason: "the judge is unavailable, so judged actions are denied",
			});
		else if (status === "active" && state.status === "degraded") state = reduceSession(state, { type: "recover" });
		if (state !== before) {
			audit("session_state", { status: state.status, reason: "reason" in state ? state.reason : "" });
			showStatus();
		}
	};

	const buildGate = (): JudgeGate => {
		const judgePolicy = result?.policy?.effective.judge;
		const timeoutMs = judgePolicy?.timeoutMs ?? 15_000;
		const engine = new JudgeEngine({
			callModel:
				deps.judgeModel ??
				modelRegistryJudge({
					registry: () => lastCtx?.modelRegistry,
					spec: judgePolicy?.model,
					timeoutMs,
					now: deps.now,
					// A child's judge spends from its spend cap, which its parent counts from its events.
					...(root ? {} : { onCost: recordJudgeCost }),
				}),
			now: deps.now,
			hash: sha256Hex,
			timeoutMs,
			...(judgePolicy ? { escalateAfter: judgePolicy.escalateAfter } : {}),
			sessionDenials: unacknowledgedDenials,
		});
		return new JudgeGate({
			engine,
			mode: () => mode,
			policy: () => ({ ...(judgePolicy?.policy ?? {}) }),
			authority: () => authority.authority(),
			pasted: () => authority.pasted(),
			treeReadPrivate: () => sandbox?.treeReadPrivate() ?? true,
			countDenial: async () => {
				// Awaited before the escalation check, so a child's count is the root's tree service's answer. A count that
				// could not be made closes the session, since the session denial limit could not be enforced.
				try {
					await sharedTree()?.add(JUDGE_DENIALS, 1);
				} catch (error) {
					auditTreeWrite(JUDGE_DENIALS, error);
					close(
						`the judge's denial could not be counted in the session tree (${describeError(error)}), so the session denial limit cannot be enforced`,
					);
				}
			},
			acknowledgeEscalation: () => {
				// A child never asks the human, so only the root acknowledges.
				if (!root) return;
				try {
					sandbox?.tree.acknowledgeJudgeDenials();
				} catch (error) {
					// The watermark stays, so the next denial asks the human again.
					auditTreeWrite(JUDGE_DENIALS_ACKNOWLEDGED, error);
				}
			},
			statusChanged: judgeStatus,
			audit,
			root,
			...(root ? {} : { refreshMode: refreshChildMode, endChild: (report: string) => close(report) }),
			modeGen: () => modeGen,
			closed: () => state.status === "closed" || sessionAbort.signal.aborted,
			sessionSignal: sessionAbort.signal,
		});
	};

	/** The network plane's judge (`src/pi/network.ts`), through the gate once startup built it. */
	const judgeNetwork = networkJudge({
		gate: () => gate,
		ctx: () => lastCtx,
		mode: () => mode,
		timeoutMs: () => result?.policy?.effective.judge.timeoutMs ?? 15_000,
		readHosts: () => {
			const network = result?.policy?.effective.network;
			return network ? [...network.registries, ...network.gitHosts] : [];
		},
		// A child decides every verdict in the mode the root has now.
		...(root ? {} : { refreshMode: refreshChildMode }),
		sessionSignal: sessionAbort.signal,
	});

	/** The git broker's pushes (`broker/git.ts`): its dialogs and its judge, through this process's gate. */
	const gitReview = gitPushReview({
		gate: () => gate,
		ctx: () => lastCtx,
		timeoutMs: () => result?.policy?.effective.judge.timeoutMs ?? 15_000,
	});
	/** The gh broker's writes (`broker/gh.ts`): its dialogs and its judge, through this process's gate. */
	const ghReview = ghWriteReview({
		gate: () => gate,
		ctx: () => lastCtx,
		timeoutMs: () => result?.policy?.effective.judge.timeoutMs ?? 15_000,
	});

	/** Aborts a child's run in progress, so a closed child sends no further model request. */
	const abortChildRun = () => {
		if (root) return;
		try {
			lastCtx?.abort();
		} catch {
			// No run, or a context of an earlier session: `before_agent_start` aborts the next run.
		}
	};

	/** The children this process spawned through the `subagent` tool, once it is registered. */
	let subagents: SubagentRunner | undefined;
	/** Kills every child still running, audited when one could not be. */
	const killSubagents = (reason: string): Promise<void> =>
		subagents?.killAll(reason).catch((error: unknown) => {
			audit("subagent_kill_failed", { error: describeError(error) });
		}) ?? Promise.resolve();

	/** A child's close reason, recorded once for the parent (`CHILD_CLOSED_ENTRY`), after its handshake. */
	let closeReported = false;
	let handshakeSent = false;
	const reportChildClose = () => {
		if (root || closeReported || !handshakeSent || state.status !== "closed") return;
		closeReported = true;
		try {
			pi.appendEntry(CHILD_CLOSED_ENTRY, { reason: state.reason });
		} catch (error) {
			audit("child_close_unreported", { error: describeError(error) });
		}
	};

	/**
	 * A child's judge model call's cost, recorded for the parent (`JUDGE_USAGE_ENTRY`), which counts it toward the child's
	 * spend cap. A cost that could not be recorded closes the child, since its spend cap could not be enforced.
	 */
	const recordJudgeCost = (costUsd: number | undefined) => {
		try {
			pi.appendEntry(JUDGE_USAGE_ENTRY, { costUsd });
		} catch (error) {
			close(
				`the cost of a judge call could not be recorded for the parent (${describeError(error)}), so this subagent's spend cap cannot be enforced`,
			);
		}
	};

	const close = (reason: string) => {
		// At once, before anything else: no judge call, dialog, or network verdict starts or goes on after a close.
		sessionAbort.abort();
		// No child of a closed session goes on.
		void killSubagents(reason);
		if (!started) {
			early.push(reason);
			return;
		}
		// Whatever closed the session before, its heartbeat stops and a child's run ends.
		heartbeat?.stop();
		abortChildRun();
		const before = state;
		state = reduceSession(state, { type: "close", reason });
		if (before.status === "closed") return;
		audit("session_closed", { reason });
		reportChildClose();
		releaseAllForeign();
		sandbox?.runner.close();
		void sandbox?.files.close();
		// No more rebuilds at user turns or on the timer: nothing will wrap again.
		sandbox?.index.stop();
		stopScan();
		// No command will start again, so the process killer stops once the running ones and the file worker are killed.
		stopProcesses();
		// Nothing will reach the broker channel or the tree service again either, so neither waits for the shutdown.
		closeChannels();
		try {
			lastCtx?.ui.setStatus(STATUS_KEY, footerText());
		} catch {
			// The footer is best effort.
		}
	};

	/**
	 * What the root's tree service gives its children (P8): the root's validated project policy, which every child lays
	 * over its own, and the root's canary digest, once its canary passed, when it can be established.
	 */
	const recordForChildren = (tree: TreeService, policy: LoadedPolicy) => {
		try {
			tree.setProjectPolicy({ projectRoot: policy.projectRoot, project: policy.project });
		} catch (error) {
			close(`the session tree could not record the project policy: ${describeError(error)}`);
			return;
		}
		try {
			const digest = deps.canaryDigest?.(policy);
			if (digest !== undefined) tree.setCanaryDigest(digest);
		} catch (error) {
			// Children run their own canary.
			audit("canary_digest_failed", { error: describeError(error) });
		}
	};

	// Never rejects: an unexpected startup error closes the session instead.
	const ready = Promise.resolve()
		.then(() =>
			runStartup(
				// The broker channel's token and the brokers' credentials never reach the audit log, even if a command spells
				// one out.
				{
					...deps,
					auditSecrets: () => [...(sandbox?.channel ? [sandbox.channel.token] : []), ...(sandbox?.secrets() ?? [])],
				},
				nonce,
				deps.sandbox &&
					(async (checks) => {
						const factory = deps.sandbox;
						if (!factory) return [];
						if (childEnvProblem !== undefined) return [childEnvProblem];
						const canaryReused = child !== undefined && (await canaryMatches(checks.policy, checks.audit));
						sandbox = factory({
							policy: checks.policy,
							close,
							audit: (kind, data) => checks.audit?.write(kind, data),
							noticeReverts,
							networkJudge: judgeNetwork,
							// A child lets nothing pass unjudged while its mode cannot be read from the root.
							...(root ? {} : { networkReady: refreshChildMode }),
							...(child && remoteTree ? { rootTree: { tree: remoteTree, socketPath: child.treeSocket } } : {}),
							gitReview,
							ghReview,
							isChild: !root,
							canaryReused,
						});
						return sandbox.start();
					}),
				child && ((policy) => linkChild(child, policy)),
			),
		)
		.catch(
			(error: unknown): StartupResult => ({
				state: {
					status: "closed",
					reason: `startup failed: ${error instanceof Error ? error.message : String(error)}`,
				},
				reasons: [],
				pinned: undefined,
				policy: undefined,
				audit: undefined,
				readyFile: undefined,
			}),
		)
		.then(async (done) => {
			result = done;
			state = done.state;
			started = true;
			policyMode = done.policy?.effective.mode ?? "sandbox-only";
			mode = policyMode;
			gate = buildGate();
			// A child starts in the stricter of the root's mode and the policy default, and not at all without the root's.
			if (!root && state.status !== "closed") {
				const unavailable = await refreshChildMode();
				if (unavailable !== undefined) close(unavailable);
			}
			try {
				// The root's tree holds the root's mode for children (P8). A closed session's tree is gone.
				if (root && state.status !== "closed") sandbox?.tree.setMode(mode);
			} catch (error) {
				close(`the session tree could not record the mode: ${error instanceof Error ? error.message : String(error)}`);
			}
			if (root && state.status !== "closed" && sandbox && done.policy) recordForChildren(sandbox.tree, done.policy);
			// A close requested during startup (by the canary's runner, say) still closes.
			for (const reason of early) close(reason);
			if (state.status === "closed") {
				// A child's heartbeat may have started before a later startup step failed.
				heartbeat?.stop();
				sandbox?.runner.close();
				void sandbox?.files.close();
				sandbox?.index.stop();
				stopScan();
				stopProcesses();
				closeChannels();
				done.state = state;
			}
			return done;
		});

	const runtime: Runtime = {
		deps,
		ready,
		state: () => state,
		mode: () => mode,
		setMode: (next) => {
			// The tree first, so a mode the tree did not take is not shown as current. A child's mode is the root's.
			if (root && state.status !== "closed") sandbox?.tree.setMode(next);
			applyMode(next);
		},
		sandbox: () => (state.status === "closed" ? undefined : sandbox),
		close,
		audit,
		judge: () => gate,
		judgeInput: (action, offMachineWrite = false) => (gate ?? buildGate()).input(action, offMachineWrite),
		footerText,
		noticeReverts,
		subagents: () => subagents,
		quarantine: () => {
			const scan = sandbox?.scan;
			if (!scan) return undefined;
			return { list: () => scan.quarantine.list(), restore: (id) => scan.restore(id) };
		},
		shutdown: async (reason) => {
			// At once, as a close does: no judge call, dialog, or network verdict outlives the session's shutdown.
			sessionAbort.abort();
			detachSignals?.();
			// The root's writers stop and every foreign tool call's shared hold goes before the children's kill is awaited:
			// a writer child's salvage holds the exclusivity lock alone, which a shared hold left in place would make wait
			// forever. No new command is admitted, and every started one is aborted.
			const quiesce = () => {
				sandbox?.runner.close();
				releaseAllForeign();
			};
			quiesce();
			// Every child is gone before the shutdown ends, so a `/reload`'s new runtime, which pi builds only after it,
			// starts with none of this runtime's children running (ledger L-099).
			const killed = killSubagents(`the session shut down (${reason ?? "shutdown"})`);
			await ready;
			// Again for a session startup made meanwhile.
			quiesce();
			await killed;
			heartbeat?.stop();
			// Only once every child's salvage ended: `stop` waits for the started commands (a killed foreground command
			// through its post-command scan), stops the scan, tears the sandbox down, and removes the session's temp
			// directory, where the writer worktrees are.
			const settled = await sandbox?.stop({ quit: reason === "quit" });
			const lines = [
				...(settled?.moved ?? []).map(
					({ to }) => `ikeda: moved ${to} out of its anchor directory into the launch directory`,
				),
				...(settled?.left ?? []).map((path) => `ikeda: left ${path} in its anchor directory, which was kept`),
			];
			if (lines.length > 0) {
				try {
					lastCtx?.ui.notify(lines.join("\n"), "info");
				} catch {
					// Best effort. The files are in place either way.
				}
			}
		},
	};

	// A SIGTERM, SIGINT, or SIGHUP that pi's mode does not handle runs this runtime's shutdown, then ends the process
	// (`signals.ts`). A close first, so a startup still running gives up at its next command instead of holding the
	// shutdown.
	const guard = deps.signals && signalGuard(deps.signals);
	const detachSignals = guard?.attach(async () => {
		sandbox?.runner.close();
		void sandbox?.files.close();
		await runtime.shutdown("quit");
	});

	const showFooter = async (ctx: ExtensionContext) => {
		lastCtx = ctx;
		await ready;
		ctx.ui.setStatus(STATUS_KEY, footerText());
	};

	const isOwn = ownExtension(deps.extensionPath);

	/** Closes the session when a built-in tool name belongs to anything but ikeda (`gate/ownership.ts`). */
	const checkBuiltins = (): void => {
		const problems = builtinProblems(pi.getAllTools(), isOwn);
		if (problems.length > 0) close(`tool ownership: ${problems.join("; ")}`);
	};

	// Raw terminal input in TUI mode, for the bracketed pastes the editor strips (`judge/typed.ts`).
	let stopTerminalInput: (() => void) | undefined;
	const watchPastes = (ctx: ExtensionContext) => {
		stopTerminalInput?.();
		stopTerminalInput = undefined;
		if (!root || ctx.mode !== "tui") return;
		stopTerminalInput = ctx.ui.onTerminalInput((data) => {
			authority.pastes.push(data);
			return undefined;
		});
	};

	/** The MCP servers a session's MCP calls are checked against, or why they could not be read. */
	type McpSnapshot = { endpoints: ReadonlyMap<string, McpServerEndpoint> } | { error: string };
	/** This session's MCP snapshot, taken at session start (`takeMcpSnapshot`). */
	let mcpSnapshot: McpSnapshot | undefined;
	/**
	 * The session's MCP snapshot from the user's pi MCP config text read at session start and the project MCP configs of
	 * `projectDirs` (`mcp-endpoints.ts` `mcpEndpointsSnapshot`), or the error that left it unknown.
	 */
	const takeMcpSnapshot = (
		userConfig: { text: string | undefined } | { error: string },
		projectDirs: readonly (string | undefined)[],
	): McpSnapshot => {
		if ("error" in userConfig) return userConfig;
		try {
			const dirs = [...new Set(projectDirs.filter((dir): dir is string => dir !== undefined))];
			const projectConfigs = dirs.flatMap((dir) =>
				PROJECT_MCP_CONFIGS.map((name) => {
					const path = join(dir, name);
					return { path, text: deps.projectMcpConfig(dir, name) };
				}),
			);
			return { endpoints: mcpEndpointsSnapshot(userConfig.text, projectConfigs) };
		} catch (error) {
			return { error: describeError(error) };
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		// A child proves its ikeda loaded before anything else: an entry the parent sees before `agent_start` and pi never
		// sends to the model (`subagent/handshake.ts`, F-0.17).
		if (child && !handshakeSent) {
			handshakeSent = true;
			pi.appendEntry(HANDSHAKE_ENTRY, { nonce: child.handshake });
		}
		guard?.setMode(ctx.mode);
		watchPastes(ctx);
		// pi's MCP extension reads the user's MCP config once, at session start, so ikeda reads it now, before anything is
		// awaited, and never again this session: an edit to it mid-session cannot change the endpoint ikeda checks.
		mcpSnapshot = undefined;
		let userMcpConfig: { text: string | undefined } | { error: string };
		try {
			userMcpConfig = { text: deps.userMcpConfig() };
		} catch (error) {
			userMcpConfig = { error: `the user's pi MCP config could not be read (${describeError(error)})` };
		}
		await ready;
		mcpSnapshot = takeMcpSnapshot(userMcpConfig, [ctx.cwd, deps.cwd, result?.policy?.projectRoot]);
		// Startup's ownership check: every extension has registered its tools by now.
		checkBuiltins();
		// A child that closed during its startup reports why now, after its handshake.
		reportChildClose();
		await showFooter(ctx);
	});

	// The index is rebuilt at each user turn (docs/plan.md P2a `paths/index.ts`), and the turn's first wrap and file
	// tool call wait for it (P2b real pi test, "Secret file created mid-session"). A run starts at before_agent_start,
	// also when no input came first (a custom message with triggerTurn), so that rebuilds too, unless the input of the
	// same prompt already did: one prompt walks once. `!` commands rebuild before their wrap (`sandbox.ts`).
	let inputPrompt: string | undefined;
	pi.on("input", async (event) => {
		sandbox?.index.rebuildForTurn();
		inputPrompt = event.streamingBehavior === undefined ? event.text : undefined;
		// The human's words, in the root only: a new user message, so the judge's cached verdicts and grants go too.
		if (root && isHumanInput(event.source)) {
			// The tree that commits the message is built at startup.
			await ready;
			try {
				authority.message(event.text);
			} catch (error) {
				// Not committed, so the message carries no authority.
				auditTreeWrite("typedText", error);
			}
			gate?.clearOnUserMessage();
		}
		return undefined;
	});

	pi.on("before_agent_start", async (event, ctx) => {
		const sameAsInput = event.messageType === "user" && inputPrompt !== undefined && event.prompt === inputPrompt;
		inputPrompt = undefined;
		if (!sameAsInput) sandbox?.index.rebuildForTurn();
		await showFooter(ctx);
		// A closed child sends no model request: pi stops a run aborted while it starts before its first request.
		if (!root && state.status === "closed") {
			audit("child_run_aborted", { reason: "reason" in state ? state.reason : "" });
			ctx.abort();
		}
	});

	pi.on("session_shutdown", async (event) => {
		stopTerminalInput?.();
		stopTerminalInput = undefined;
		await runtime.shutdown(event.reason);
	});

	pi.on("tool_result", async (event) => {
		releaseForeign(event.toolCallId);
		if (root) {
			try {
				authority.toolResult(event);
			} catch (error) {
				// Not committed, so the answers carry no authority.
				auditTreeWrite("askUserAnswers", error);
			}
		}
		return undefined;
	});

	// A call blocked or aborted after its `tool_call` gets no `tool_result`, so its hold goes here or at the run's end.
	pi.on("tool_execution_end", async (event) => {
		releaseForeign(event.toolCallId);
		sandbox?.exclusivity.unnest(event.toolCallId);
	});
	pi.on("agent_end", async () => {
		releaseAllForeign();
		sandbox?.exclusivity.unnestAll();
	});

	/**
	 * The tree's bytes so far for a counter, read now (from the root's tree service in a child), or infinity when there is
	 * no tree to charge or it could not be read, which sends the call to the judge.
	 */
	const treeCount = async (key: string): Promise<number> => {
		const tree = runtime.sandbox()?.sharedTree;
		if (!tree) return Number.POSITIVE_INFINITY;
		try {
			const value = await tree.get(key);
			return typeof value === "number" ? value : Number.POSITIVE_INFINITY;
		} catch (error) {
			audit("tree_read_failed", { key, error: describeError(error) });
			return Number.POSITIVE_INFINITY;
		}
	};

	const declaredTools = (): Readonly<Record<string, unknown>> => result?.policy?.effective.tools ?? {};

	type Block = { block: true; reason: string };
	/**
	 * What a call that passed the gate needs to run: the mode generation its verdict was made in (none for `local`, which
	 * no mode changes), whether its approval went stale (always fresh without a judged allow), and the tree charges made
	 * together, atomically, once it is admitted: a `readOnly` call's argument bytes, within its budget unless the judge or
	 * the human allowed it past it, and the egress gate's pending tree-cap charges.
	 */
	type Admission = {
		modeGen?: number;
		stale: () => string | undefined;
		charges: readonly BudgetCharge[];
	};
	const refuse = (event: { toolName: string; toolCallId: string }, reason: string): Block => {
		audit("tool_refused", { tool: event.toolName, toolCallId: event.toolCallId, reason });
		return { block: true, reason };
	};
	const modeChanged = (event: { toolName: string; toolCallId: string }): Block =>
		refuse(
			event,
			`ikeda refused ${event.toolName}: the mode changed while it waited, so its verdict no longer holds. Calling it again decides it in the new mode.`,
		);

	/**
	 * A tool call's verdict acted on: the block, or to let it run, what its admission needs (`Admission`), the egress
	 * gate's `pendingCharges` included. `gen` is the mode generation the verdict was made in.
	 */
	const applyVerdict = async (
		verdict: ToolCallVerdict,
		event: { toolName: string; toolCallId: string; input: unknown },
		ctx: ExtensionContext,
		pendingCharges: readonly BudgetCharge[],
		gen: number,
	): Promise<Block | Admission> => {
		const block = (reason: string) => refuse(event, reason);
		const fresh = () => undefined;
		switch (verdict.action) {
			case "allow":
				return { stale: fresh, charges: pendingCharges };
			case "charge":
				return {
					modeGen: gen,
					stale: fresh,
					charges: [
						{ key: verdict.key, amount: verdict.bytes, limit: readOnlyBudget(declaredTools()) },
						...pendingCharges,
					],
				};
			case "refuse":
				return block(verdict.reason);
			case "close":
				close(`tool ownership: ${verdict.reason}`);
				return block(blockReason(runtime.state()));
			case "judge":
			case "human": {
				const current = gate;
				if (!current) return block(blockReason(runtime.state()));
				const args = (event.input ?? {}) as Record<string, unknown>;
				const request = {
					action: { tool: event.toolName, arguments: structuredClone(args) },
					offMachineWrite: true,
					target: {},
				};
				const decision: GateDecision =
					verdict.action === "judge"
						? await current.decide(request, ctx, ctx.signal)
						: await current.human(verdict.trigger, request, ctx, ctx.signal);
				if (!decision.allowed) return block(decision.reason);
				// A `readOnly` call allowed past its budget is charged too, so a smaller one after it is judged as well.
				const { charge } = verdict;
				return {
					modeGen: gen,
					stale: () => current.staleReason(decision),
					charges: [
						...(charge ? [{ key: charge.key, amount: charge.bytes, limit: UNLIMITED_CHARGE }] : []),
						...pendingCharges,
					],
				};
			}
		}
	};

	/** What the tree charges of an admission that would pass their limits ran out of. */
	const spentWhile = (over: readonly string[]): string =>
		over
			.map((key) =>
				key === SESSION_BYTES_KEY ? "the session's budget of client-chosen bytes" : "its readOnly argument budget",
			)
			.join(" and ");

	/**
	 * Makes an admitted call's tree charges (`Admission.charges`) in one atomic step of the tree service
	 * (`chargeIfWithin`), or none of them: a charge with a limit that other calls used up while this one waited refuses
	 * it, and calling it again sends it to the judge.
	 */
	const commitCharges = async (
		event: { toolName: string; toolCallId: string },
		admission: Admission,
	): Promise<Block | undefined> => {
		if (admission.charges.length === 0) return undefined;
		const tree = runtime.sandbox()?.sharedTree;
		if (!tree) return refuse(event, blockReason(runtime.state()));
		let over: string[];
		try {
			over = await tree.chargeIfWithin(admission.charges);
		} catch (error) {
			return refuse(
				event,
				`ikeda refused ${event.toolName}: its argument budget could not be recorded (${error instanceof Error ? error.message : String(error)}). Report this to the user word for word.`,
			);
		}
		if (over.length === 0) return undefined;
		return refuse(
			event,
			`ikeda refused ${event.toolName}: other calls used up ${spentWhile(over)} while it waited. Calling it again sends it to the judge.`,
		);
	};

	/**
	 * Lets a tool call that passed the gate run. A foreign one first takes the exclusivity lock shared for its tool call
	 * id, held until its `tool_result` (a call nested in one holding the lock joins that hold, `ExclusivityLock`), and is
	 * blocked when the session closed or began its shutdown, the call was aborted, its approval went stale, or the mode
	 * changed while it waited. Only then are its tree charges made, so a call refused or aborted meanwhile spends none.
	 * ikeda's own tools take the lock themselves.
	 */
	const admitToolCall = async (
		event: { toolName: string; toolCallId: string },
		ctx: ExtensionContext,
		admission: Admission,
	): Promise<Block | undefined> => {
		const tool = pi.getAllTools().find((candidate) => candidate.name === event.toolName);
		// ikeda's codemode is gated as a foreign tool, so it holds the lock as one too.
		if (!tool || (isOwn(tool.sourceInfo.path) && tool.name !== CODEMODE_TOOL)) return commitCharges(event, admission);
		const recheck = (): Block | undefined => {
			if (runtime.state().status === "closed") return refuse(event, blockReason(runtime.state()));
			const why = admission.stale();
			if (why !== undefined) return refuse(event, why);
			return admission.modeGen !== undefined && admission.modeGen !== modeGen ? modeChanged(event) : undefined;
		};
		const session = runtime.sandbox();
		if (!session) return refuse(event, blockReason(runtime.state()));
		const aborted = () =>
			refuse(event, `ikeda stopped ${event.toolName}: it was aborted while it waited for a widened command`);
		const shuttingDown = () => refuse(event, `ikeda stopped ${event.toolName}: the session is shutting down`);
		// The session's shutdown aborts the wait too: a hold granted after its quiesce would keep a writer child's salvage,
		// which holds the lock alone, waiting.
		const holdSignal = ctx.signal ? AbortSignal.any([sessionAbort.signal, ctx.signal]) : sessionAbort.signal;
		let unlock: () => void;
		try {
			unlock = await session.exclusivity.acquireShared(holdSignal, event.toolCallId);
		} catch {
			return sessionAbort.signal.aborted ? shuttingDown() : aborted();
		}
		// An abort after the lock was granted and before this ran: the call is stopped before anything is charged. This is
		// ikeda's last moment to check: `tool_call` is the latest pi hook that can refuse a foreign tool before pi
		// dispatches it. After this handler returns, pi may still run later extensions' `tool_call` handlers, which may
		// block the call, or abort the call while it prepares parallel calls, before it dispatches anything: the charges
		// then stand for a call that never ran, which overcounts and so fails safe. A charge is never made after a call
		// ran, so nothing is undercounted.
		let blocked =
			runtime.sandbox() !== session
				? refuse(event, blockReason(runtime.state()))
				: ctx.signal?.aborted
					? aborted()
					: (recheck() ?? (await commitCharges(event, admission)));
		// A child's charge waits on the root's tree service: a close, an abort, a stale approval, or a mode change meanwhile
		// still blocks the call, its charge kept (an overcount, which fails safe). A child rereads the root's mode first, so
		// a change of the root's mode while the charge waited is seen too, and a mode it cannot read blocks the call.
		if (!blocked && !root && admission.modeGen !== undefined) {
			const unavailable = await refreshChildMode();
			if (unavailable !== undefined) blocked = refuse(event, `ikeda refused ${event.toolName}: ${unavailable}`);
		}
		if (!blocked)
			blocked =
				recheck() ??
				(ctx.signal?.aborted
					? refuse(event, `ikeda stopped ${event.toolName}: it was aborted while its tree charges were made`)
					: undefined);
		if (blocked) {
			unlock();
			return blocked;
		}
		// A shutdown that started meanwhile already released every recorded hold (`releaseAllForeign`), so this one is
		// released at once instead of recorded.
		if (sessionAbort.signal.aborted) {
			unlock();
			return shuttingDown();
		}
		releaseForeign(event.toolCallId);
		foreignHolds.set(event.toolCallId, unlock);
		return undefined;
	};

	/** The egress gate's network decider, one per sandbox session, sharing the tree with srt's proxy. */
	let egressPlane: { session: SandboxSession; decider: NetworkDecider } | undefined;
	const egressDecider = (session: SandboxSession): NetworkDecider => {
		if (egressPlane?.session !== session)
			egressPlane = { session, decider: new NetworkDecider(session.networkPlane()) };
		return egressPlane.decider;
	};

	/**
	 * The endpoint URL of the MCP server a call of `toolName` selects (`gate/ownership.ts` `mcpServerOf`), from the
	 * session's MCP snapshot (`mcpSnapshot`): none for a tool of no MCP server or a stdio server, and a refusal when the
	 * call selects no one server, or the server's endpoint cannot be established from the user's own pi MCP config.
	 */
	const mcpEndpointOf = (toolName: string, args: unknown): { url?: string } | { refusal: string } => {
		const tool = pi.getAllTools().find((candidate) => candidate.name === toolName);
		if (tool?.sourceInfo.path !== MCP_SOURCE_PATH) return {};
		const refusal = (why: string) => ({
			refusal: `ikeda refused ${toolName}: ${why}, so the endpoint it reaches cannot be checked. Report this to the user word for word, and do not try to work around it.`,
		});
		const server = mcpServerOf(tool, args);
		if (server === undefined) return refusal("it does not select exactly one MCP server");
		if (mcpSnapshot === undefined) return refusal("the MCP configs were not read at this session's start");
		if ("error" in mcpSnapshot)
			return refusal(`the MCP configs could not be read at session start (${mcpSnapshot.error})`);
		const endpoint = mcpSnapshot.endpoints.get(server);
		const named = `its MCP server ${JSON.stringify(server)}`;
		if (endpoint === undefined) return refusal(`${named} is not in the user's own pi MCP config`);
		if (endpoint.kind === "invalid") return refusal(`${named} has an entry ikeda cannot trust (${endpoint.reason})`);
		if (endpoint.kind === "overriddenByProject")
			return refusal(`${named} is named by the project's MCP config ${endpoint.config}, not only by the user's`);
		return endpoint.kind === "remote" ? { url: endpoint.url } : {};
	};

	/** The egress gate's verdict on a declared `readOnly` or `judged` foreign tool call (`gate/egress.ts`). */
	const checkEgress = async (
		event: { toolName: string; input: unknown },
		toolClass: "readOnly" | "judged",
		mcpEndpoint: string | undefined,
	): Promise<EgressVerdict> => {
		const session = runtime.sandbox();
		const network = result?.policy?.effective.network;
		if (!session || !network) return { action: "refuse", reason: blockReason(runtime.state()) };
		const decider = egressDecider(session);
		return decideEgress(
			{
				toolName: event.toolName,
				toolClass,
				args: event.input,
				...(mcpEndpoint === undefined ? {} : { mcpEndpoint }),
				deniedDomains: network.deniedDomains,
				sessionBytes: network.budgets.sessionBytes,
			},
			{
				ask: (host, port, origin) => decider.ask(host, port, origin),
				lookup: (host) => deps.lookupHost(host),
				hostIps: () => deps.hostIps(),
				tree: session.sharedTree,
			},
		);
	};

	/**
	 * The refusal of a remote MCP server's endpoint for a call the egress gate does not check (`local` or `hostExec`),
	 * from `gate/egress.ts` `checkMcpEndpoint`: its URL, its host, and every address it resolves to.
	 */
	const mcpEndpointRefusal = async (toolName: string, mcpEndpoint: string): Promise<string | undefined> => {
		const network = result?.policy?.effective.network;
		if (!network) return blockReason(runtime.state());
		const refused = await checkMcpEndpoint(
			{ toolName, mcpEndpoint, deniedDomains: network.deniedDomains },
			{ lookup: (host) => deps.lookupHost(host), hostIps: () => deps.hostIps() },
		);
		return refused?.reason;
	};

	/** The class the egress gate checks a verdict's call as: a `readOnly` or `judged` one, never `hostExec`. */
	const egressClassOf = (verdict: ToolCallVerdict): "readOnly" | "judged" | undefined =>
		verdict.action === "charge"
			? "readOnly"
			: (verdict.action === "judge" || verdict.action === "human") && verdict.toolClass !== "hostExec"
				? verdict.toolClass
				: undefined;

	/**
	 * A verdict with the egress gate's verdict applied: a refusal blocks. A call the egress gate sends to the judge is
	 * judged in the mode, a `readOnly` call within its budget included. Either way the egress gate's pending tree-cap
	 * charges go on to the admission. `checked` is the class the egress gate checked, which must be the verdict's.
	 */
	const applyEgress = (
		verdict: ToolCallVerdict,
		checked: "readOnly" | "judged" | undefined,
		egress: EgressVerdict | undefined,
		event: { toolName: string; toolCallId: string },
	): Block | { verdict: ToolCallVerdict; pendingCharges: readonly BudgetCharge[] } => {
		const toolClass = egressClassOf(verdict);
		if (toolClass === undefined) return { verdict, pendingCharges: [] };
		if (toolClass !== checked || egress === undefined) return modeChanged(event);
		if (egress.action === "refuse") return refuse(event, egress.reason);
		if (egress.action === "allow") return { verdict, pendingCharges: egress.pendingCharges };
		audit("egress_judged", { tool: event.toolName, toolCallId: event.toolCallId, reason: egress.reason });
		if (verdict.action !== "charge") return { verdict, pendingCharges: egress.pendingCharges };
		const judged = judgedInMode(event.toolName, "readOnly", mode);
		if (judged.action === "refuse") return refuse(event, judged.reason);
		return {
			verdict: { ...judged, charge: { key: verdict.key, bytes: verdict.bytes } },
			pendingCharges: egress.pendingCharges,
		};
	};

	/**
	 * In a child, the refusal of a call of a foreign tool declared `judged`, which the gate would judge (or ask the human
	 * about) as an off-machine write: the policy's `subagents.offMachineWrites` is `deny` (`floor/repo.ts`
	 * `CHILD_OFF_MACHINE_WRITE`). A `readOnly` call past its budget is still judged.
	 */
	const childOffMachineWrite = (verdict: ToolCallVerdict, toolName: string): string | undefined =>
		!root && (verdict.action === "judge" || verdict.action === "human") && verdict.toolClass === "judged"
			? `ikeda refused ${toolName}: it is declared judged, and ${CHILD_OFF_MACHINE_WRITE}. Report this to the user word for word, and do not try to work around it.`
			: undefined;

	/**
	 * The gate's decision on a foreign tool call while the session is open: the block, or undefined to let it run. The
	 * egress gate's checks wait on the judge, the resolver, and the tree, so once they end the session and the call are
	 * checked again, and a verdict made in a mode that changed meanwhile is made again in the new one before anything
	 * asks the judge or the human.
	 */
	const gateToolCall = async (
		event: { toolName: string; toolCallId: string; input: unknown },
		ctx: ExtensionContext,
	): Promise<Block | "close" | undefined> => {
		// The tree's count is read first, so the verdict and its mode generation are taken together, with nothing awaited.
		const decide = async (): Promise<{ gen: number; verdict: ToolCallVerdict }> => {
			const usedBytes = await treeCount(readOnlyBudgetKey(event.toolName));
			const verdict = decideForeignToolCall({
				toolName: event.toolName,
				tools: pi.getAllTools(),
				isOwn,
				declared: declaredTools(),
				mode,
				args: event.input,
				usedBytes,
			});
			return { gen: modeGen, verdict };
		};
		let { gen, verdict } = await decide();
		if (verdict.action === "close") {
			close(`tool ownership: ${verdict.reason}`);
			return "close";
		}
		// A child's `judged` call is an off-machine write, refused before its destinations are checked or anyone is asked.
		const childWrite = childOffMachineWrite(verdict, event.toolName);
		if (childWrite !== undefined) return refuse(event, childWrite);
		// Every call of a `builtin:mcp` tool the ownership gate did not refuse, whatever its class.
		const mcp: { url?: string } | { refusal: string } =
			verdict.action === "refuse" ? {} : mcpEndpointOf(event.toolName, event.input);
		if ("refusal" in mcp) return refuse(event, mcp.refusal);
		// A remote MCP server's endpoint is checked for every call, whatever its class, before the class is applied (and
		// so before a `hostExec` call's human is asked): with the call's destinations by the egress gate for a `readOnly`
		// or `judged` call, alone for any other.
		const checked = egressClassOf(verdict);
		let egress: EgressVerdict | undefined;
		if (checked !== undefined || mcp.url !== undefined) {
			if (checked !== undefined) egress = await checkEgress(event, checked, mcp.url);
			else if (mcp.url !== undefined) {
				const refused = await mcpEndpointRefusal(event.toolName, mcp.url);
				if (refused !== undefined) return refuse(event, refused);
			}
			if (runtime.state().status === "closed") return refuse(event, blockReason(runtime.state()));
			if (ctx.signal?.aborted)
				return refuse(event, `ikeda stopped ${event.toolName}: it was aborted while ikeda checked its destinations`);
			if (gen !== modeGen) {
				({ gen, verdict } = await decide());
				if (verdict.action === "close") {
					close(`tool ownership: ${verdict.reason}`);
					return "close";
				}
				const rechecked = childOffMachineWrite(verdict, event.toolName);
				if (rechecked !== undefined) return refuse(event, rechecked);
			}
		}
		const egressed = applyEgress(verdict, checked, egress, event);
		if ("block" in egressed) return egressed;
		const applied = await applyVerdict(egressed.verdict, event, ctx, egressed.pendingCharges, gen);
		if ("block" in applied) return applied;
		return admitToolCall(event, ctx, applied);
	};

	pi.on("tool_call", async (event, ctx) => {
		lastCtx = ctx;
		// The root's own `ask_user_question` calls only: a child takes no authority from its own events.
		if (root) authority.toolCall(event);
		await ready;
		// A nested call (`ctx.executeTool`) is judged by its ancestors' holds of the exclusivity lock (`ExclusivityLock`).
		if (event.parentToolCallId !== undefined) sandbox?.exclusivity.nest(event.toolCallId, event.parentToolCallId);
		// A child decides every call in the mode the root has now, and refuses it while that mode is unavailable.
		if (!root && runtime.state().status !== "closed") {
			const unavailable = await refreshChildMode();
			if (unavailable !== undefined)
				return refuse(
					event,
					`ikeda refused ${event.toolName}: ${unavailable}. Report this to the user word for word and do not try to work around it.`,
				);
		}
		if (runtime.state().status !== "closed") {
			const gated = await gateToolCall(event, ctx);
			if (gated !== "close") return gated;
		}
		const current = runtime.state();
		const reason = "reason" in current ? current.reason : "";
		audit("tool_blocked", { tool: event.toolName, toolCallId: event.toolCallId, reason });
		try {
			ctx.ui.setStatus(STATUS_KEY, footerText());
		} catch {
			// The footer is best effort. The block below is what matters.
		}
		return { block: true, reason: blockReason(current) };
	});

	// Replaces pi's built-in codemode, whose scripts could call models outside `tool_call` (ledger L-130).
	void createCodemodeExtension({ models: false })(pi);
	registerSandboxTools(pi, runtime, deps.cwd);
	registerFileTools(pi, runtime, deps.cwd);
	registerCommands(pi, runtime);
	subagents = registerSubagentTool(pi, {
		state: () => state,
		ready,
		sandbox: () => runtime.sandbox(),
		policy: () => result?.policy,
		audit,
		depth: child?.depth ?? 0,
		isChild: !root,
		launcher: deps.subagentLauncher ?? { command: deps.launcherPath, args: [] },
		...(deps.subagentSpawn ? { spawn: deps.subagentSpawn } : {}),
		env: deps.env,
		cwd: deps.cwd,
		now: deps.now,
		...(deps.subagentTimings ? { timings: deps.subagentTimings } : {}),
	});
	return runtime;
}

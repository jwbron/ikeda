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
// ones running. The session is checked again, and a judged allow's freshness, once the lock is held, and only then is
// a `readOnly` call charged to its budget. The hold is also released at the call's `tool_execution_end`, at
// `agent_end`, and when the session closes or shuts down, since a call blocked or aborted after `tool_call` gets no
// `tool_result`. A call another tool made (`parentToolCallId`, recorded with the lock until its execution ends) joins
// an ancestor's shared hold at once, ikeda's own tools included, and its widening is refused, since either would
// otherwise wait for that ancestor forever.

import { realpathSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Json } from "../audit/log.ts";
import { builtinProblems, type IsOwn } from "../gate/ownership.ts";
import {
	decideForeignToolCall,
	type ReadOnlyCharge,
	readOnlyBudgetKey,
	type ToolCallVerdict,
} from "../gate/toolcall.ts";
import { JudgeEngine } from "../judge/judge.ts";
import type { JudgeInput, UntrustedAction } from "../judge/prompt.ts";
import type { SandboxSession } from "../sandbox/session.ts";
import type { Quarantine } from "../scan/quarantine.ts";
import type { ScanReport } from "../scan/scan.ts";
import { takeNonce } from "../startup/ready.ts";
import type { Mode } from "../state/modes.ts";
import { footer, reduceSession, type SessionState } from "../state/session.ts";
import { JUDGE_DENIALS, JUDGE_DENIALS_ACKNOWLEDGED, readKey, type TreeService } from "../state/tree.ts";
import { registerCommands } from "./commands.ts";
import type { IkedaDeps } from "./deps.ts";
import { registerFileTools } from "./fs-tools.ts";
import {
	AuthorityRecorder,
	type GateDecision,
	isHumanInput,
	isRootProcess,
	JudgeGate,
	modelRegistryJudge,
	sha256Hex,
} from "./judge.ts";
import { registerSandboxTools } from "./sandbox.ts";
import { signalGuard } from "./signals.ts";
import { runStartup, type StartupResult } from "./startup.ts";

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
	 * Aborts every running command and stops the sandbox, whatever the state. On `quit` pi's own temp directory goes
	 * too, since pi exits (a reload, new, resume, or fork keeps the process and its TMPDIR).
	 */
	shutdown(reason?: string): Promise<void>;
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

	const root = isRootProcess(deps.env);
	let gate: JudgeGate | undefined;
	const treeOrThrow = (): TreeService => {
		if (!sandbox) throw new Error("the session tree is not running");
		return sandbox.tree;
	};
	const auditTreeWrite = (key: string, error: unknown) =>
		audit("tree_write_failed", { key, error: error instanceof Error ? error.message : String(error) });
	const authority = new AuthorityRecorder({
		declared: () => result?.policy?.effective.tools ?? {},
		persistTyped: (text) => treeOrThrow().recordTyped(text),
		persistAnswers: (answers) => treeOrThrow().recordAskUserAnswers(answers),
		committed: () => {
			const tree = sandbox?.tree.snapshot();
			return { typed: tree?.typedText ?? [], answers: tree?.askUserAnswers ?? [] };
		},
	});

	/** A tree counter now, or undefined without a tree. */
	const treeCounter = (key: string): number | undefined => {
		const tree = sandbox?.tree;
		if (!tree) return undefined;
		const value = readKey(tree.snapshot(), key);
		return typeof value === "number" ? value : undefined;
	};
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
			treeReadPrivate: () => sandbox?.tree.snapshot().privateData ?? true,
			countDenial: () => {
				try {
					sandbox?.tree.add(JUDGE_DENIALS, 1);
				} catch (error) {
					auditTreeWrite(JUDGE_DENIALS, error);
				}
			},
			acknowledgeEscalation: () => {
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
			modeGen: () => modeGen,
			closed: () => state.status === "closed",
		});
	};

	const close = (reason: string) => {
		if (!started) {
			early.push(reason);
			return;
		}
		const before = state;
		state = reduceSession(state, { type: "close", reason });
		if (before.status === "closed") return;
		audit("session_closed", { reason });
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

	// Never rejects: an unexpected startup error closes the session instead.
	const ready = Promise.resolve()
		.then(() =>
			runStartup(
				// The broker channel's token never reaches the audit log, even if a command spells it out.
				{ ...deps, auditSecrets: () => (sandbox?.channel ? [sandbox.channel.token] : []) },
				nonce,
				deps.sandbox &&
					(async (checks) => {
						const factory = deps.sandbox;
						if (!factory) return [];
						sandbox = factory({
							policy: checks.policy,
							close,
							audit: (kind, data) => checks.audit?.write(kind, data),
							noticeReverts,
						});
						return sandbox.start();
					}),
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
		.then((done) => {
			result = done;
			state = done.state;
			started = true;
			mode = done.policy?.effective.mode ?? "sandbox-only";
			gate = buildGate();
			try {
				// The tree holds the root's mode for children (P8). A closed session's tree is gone.
				if (state.status !== "closed") sandbox?.tree.setMode(mode);
			} catch (error) {
				close(`the session tree could not record the mode: ${error instanceof Error ? error.message : String(error)}`);
			}
			// A close requested during startup (by the canary's runner, say) still closes.
			for (const reason of early) close(reason);
			if (state.status === "closed") {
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
			// The tree first, so a mode the tree did not take is not shown as current.
			if (state.status !== "closed") sandbox?.tree.setMode(next);
			if (next !== mode) {
				modeGen++;
				// The engine's calls in flight go stale too, so none of their verdicts is cached or grants a path.
				gate?.invalidateGeneration();
			}
			mode = next;
			showStatus();
		},
		sandbox: () => (state.status === "closed" ? undefined : sandbox),
		close,
		audit,
		judge: () => gate,
		judgeInput: (action, offMachineWrite = false) => (gate ?? buildGate()).input(action, offMachineWrite),
		footerText,
		noticeReverts,
		quarantine: () => {
			const scan = sandbox?.scan;
			if (!scan) return undefined;
			return { list: () => scan.quarantine.list(), restore: (id) => scan.restore(id) };
		},
		shutdown: async (reason) => {
			detachSignals?.();
			await ready;
			releaseAllForeign();
			// No new command is admitted, and `stop` waits for the started ones (a killed foreground command through its
			// post-command scan) before it stops the scan and tears the sandbox down.
			sandbox?.runner.close();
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

	pi.on("session_start", async (_event, ctx) => {
		guard?.setMode(ctx.mode);
		watchPastes(ctx);
		await ready;
		// Startup's ownership check: every extension has registered its tools by now.
		checkBuiltins();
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

	/** The tree's bytes so far for a counter, or infinity when there is no tree to charge. */
	const treeCount = (key: string): number => {
		const tree = runtime.sandbox()?.tree;
		if (!tree) return Number.POSITIVE_INFINITY;
		const value = readKey(tree.snapshot(), key);
		return typeof value === "number" ? value : Number.POSITIVE_INFINITY;
	};

	type Block = { block: true; reason: string };
	/**
	 * What a call that passed the gate needs to run: whether its approval went stale (always fresh without a judged
	 * allow), and for a `readOnly` call the bytes to charge once it is admitted, with, for one within its budget, whether
	 * the budget still covers it then.
	 */
	type Admission = { stale: () => string | undefined; charge?: ReadOnlyCharge; withinBudget?: () => boolean };
	const refuse = (event: { toolName: string; toolCallId: string }, reason: string): Block => {
		audit("tool_refused", { tool: event.toolName, toolCallId: event.toolCallId, reason });
		return { block: true, reason };
	};

	/**
	 * A tool call's verdict acted on: the block, or to let it run, what its admission needs (`Admission`). `decide` gives
	 * the verdict again with the tree's count as it is then.
	 */
	const applyVerdict = async (
		verdict: ToolCallVerdict,
		event: { toolName: string; toolCallId: string; input: unknown },
		ctx: ExtensionContext,
		decide: () => ToolCallVerdict,
	): Promise<Block | Admission> => {
		const block = (reason: string) => refuse(event, reason);
		const fresh = { stale: () => undefined };
		switch (verdict.action) {
			case "allow":
				return fresh;
			case "charge":
				return {
					...fresh,
					charge: { key: verdict.key, bytes: verdict.bytes },
					withinBudget: () => decide().action === "charge",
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
				return {
					stale: () => current.staleReason(decision),
					...(verdict.charge ? { charge: verdict.charge } : {}),
				};
			}
		}
	};

	/**
	 * Charges a `readOnly` call's bytes to the tree, once it is admitted: one within its budget only while the budget
	 * still covers it, since other calls may have spent it meanwhile.
	 */
	const chargeBudget = (event: { toolName: string; toolCallId: string }, admission: Admission): Block | undefined => {
		const { charge } = admission;
		if (!charge) return undefined;
		if (admission.withinBudget && !admission.withinBudget())
			return refuse(
				event,
				`ikeda refused ${event.toolName}: other calls used up its readOnly argument budget while it waited. Calling it again sends it to the judge.`,
			);
		const tree = runtime.sandbox()?.tree;
		if (!tree) return refuse(event, blockReason(runtime.state()));
		try {
			tree.add(charge.key, charge.bytes);
		} catch (error) {
			return refuse(
				event,
				`ikeda refused ${event.toolName}: its argument budget could not be recorded (${error instanceof Error ? error.message : String(error)}). Report this to the user word for word.`,
			);
		}
		return undefined;
	};

	/**
	 * Lets a tool call that passed the gate run. A foreign one first takes the exclusivity lock shared for its tool call
	 * id, held until its `tool_result` (a call nested in one holding the lock joins that hold, `ExclusivityLock`), and is
	 * blocked when the session closed or its approval went stale while it waited. Only then is a `readOnly` call's budget
	 * charged, so a call refused or aborted meanwhile spends none. ikeda's own tools take the lock themselves.
	 */
	const admitToolCall = async (
		event: { toolName: string; toolCallId: string },
		ctx: ExtensionContext,
		admission: Admission,
	): Promise<Block | undefined> => {
		const tool = pi.getAllTools().find((candidate) => candidate.name === event.toolName);
		if (!tool || isOwn(tool.sourceInfo.path)) return chargeBudget(event, admission);
		const recheck = (): Block | undefined => {
			if (runtime.state().status === "closed") return refuse(event, blockReason(runtime.state()));
			const why = admission.stale();
			return why === undefined ? undefined : refuse(event, why);
		};
		const session = runtime.sandbox();
		if (!session) return refuse(event, blockReason(runtime.state()));
		const aborted = () =>
			refuse(event, `ikeda stopped ${event.toolName}: it was aborted while it waited for a widened command`);
		let unlock: () => void;
		try {
			unlock = await session.exclusivity.acquireShared(ctx.signal, event.toolCallId);
		} catch {
			return aborted();
		}
		// An abort after the lock was granted and before this ran: the call is stopped before any budget is charged.
		const blocked =
			runtime.sandbox() !== session
				? refuse(event, blockReason(runtime.state()))
				: ctx.signal?.aborted
					? aborted()
					: (recheck() ?? chargeBudget(event, admission));
		if (blocked) {
			unlock();
			return blocked;
		}
		releaseForeign(event.toolCallId);
		foreignHolds.set(event.toolCallId, unlock);
		return undefined;
	};

	pi.on("tool_call", async (event, ctx) => {
		lastCtx = ctx;
		// The root's own `ask_user_question` calls only: a child takes no authority from its own events.
		if (root) authority.toolCall(event);
		await ready;
		// A nested call (`ctx.executeTool`) is judged by its ancestors' holds of the exclusivity lock (`ExclusivityLock`).
		if (event.parentToolCallId !== undefined) sandbox?.exclusivity.nest(event.toolCallId, event.parentToolCallId);
		if (runtime.state().status !== "closed") {
			const decide = () =>
				decideForeignToolCall({
					toolName: event.toolName,
					tools: pi.getAllTools(),
					isOwn,
					declared: result?.policy?.effective.tools ?? {},
					mode,
					args: event.input,
					usedBytes: treeCount(readOnlyBudgetKey(event.toolName)),
				});
			const verdict = decide();
			if (verdict.action !== "close") {
				const applied = await applyVerdict(verdict, event, ctx, decide);
				return "block" in applied ? applied : admitToolCall(event, ctx, applied);
			}
			close(`tool ownership: ${verdict.reason}`);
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

	registerSandboxTools(pi, runtime, deps.cwd);
	registerFileTools(pi, runtime, deps.cwd);
	registerCommands(pi, runtime);
	return runtime;
}

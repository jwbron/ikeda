// The host side of the file worker (docs/plan.md P2b `fs/client.ts`, design "File tools inside srt", "Fail closed").
// pi's process never touches a file for a file tool: `src/pi/fs-tools.ts` forwards each call here, and this module
// sends it to the worker inside srt and returns the worker's answer.
//
// The worker is wrapped like a bash command (the narrow profile, the full lists, the sandbox environment with its own
// marker) and holds its srt cleanup count for its life. Its count goes back once, after its processes are killed, and
// is held for good when a kill fails (G-0.9). A worker that exits, breaks the protocol, or stops answering pings (a
// blocked system call wedges its event loop) is killed and counts as a crash. The first crash restarts it, and the
// second closes the session. There is no fallback to pi's own tools, which would run on the host. The session's worker
// starts and restarts holding the widening exclusivity lock shared (P4), so none begins while a widened command runs.
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { Json } from "../audit/log.ts";
import {
	type CleanupLedger,
	type KillRecord,
	type MarkerReads,
	NO_MARKER_READS,
	type WrapRelease,
} from "../sandbox/cleanup.ts";
import type { ExclusivityLock } from "../sandbox/escalate.ts";
import { type Profile, withMarkerReads } from "../sandbox/profiles.ts";
import type { SandboxBackend } from "../sandbox/srt.ts";
import {
	encode,
	type FsPolicy,
	type HostMessage,
	isWorkerMessage,
	LineSplitter,
	type ModelInfo,
	parseLine,
	type ToolName,
	type WorkerConfig,
	type WorkerMessage,
} from "./protocol.ts";

export const WORKER_SCRIPT = fileURLToPath(new URL("./worker.ts", import.meta.url));

export interface FileWorkerDeps {
	backend: SandboxBackend;
	ledger: CleanupLedger;
	/** The narrow profile for the next wrap. */
	profile: () => Promise<Profile>;
	/** The worker's configuration: its policy, the home directory, rg and fd. */
	config: () => Promise<Omit<WorkerConfig, "type">>;
	/** The sandbox environment for a marker (`sandbox/bash.ts` `sandboxEnv`). */
	env: (marker: string) => Record<string, string>;
	/** A directory under the session temp directory for pi's agent directory inside the worker. */
	agentDir: string;
	killTree: (record: KillRecord) => Promise<boolean>;
	/** The reads the worker's wrap carries so its processes can be found by its marker (macos). */
	markerReads?: (marker: string) => MarkerReads;
	close: (reason: string) => void;
	audit: (kind: string, data: Record<string, Json>) => void;
	nodePath: string;
	spawn: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
	/** Ping interval and the silence after which the worker counts as hung. Defaults: 2 s and 15 s. */
	pingMs?: number;
	hangMs?: number;
	/** How long a start may take before it counts as failed. Default: 60 s. */
	startMs?: number;
	/** Test mode: pause points. Never in production. */
	test?: boolean;
	script?: string;
	/**
	 * The widening exclusivity lock (`sandbox/escalate.ts`), held shared from a start's wrap to its ready message, so no
	 * start or restart begins while a widened command runs. A one-off widened worker, started inside an exclusive hold,
	 * has none.
	 */
	lock?: ExclusivityLock;
}

/** The error a call gets when the worker refused or failed, worded as pi's own tool would word it where it can. */
export class FileToolError extends Error {
	readonly refused: boolean;
	constructor(message: string, refused: boolean) {
		super(message);
		this.refused = refused;
	}
}

export const WORKER_GONE =
	"ikeda: the file worker stopped during this call, so it may or may not have taken effect. Check before retrying.";
export const FILES_CLOSED = "ikeda: the session is closed, so this file tool did not run";

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

interface Pending {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	onPause?: (point: string, resume: () => void) => void;
}

/** One running worker process. */
class Instance {
	readonly marker: string;
	readonly pending = new Map<number, Pending>();
	child: ChildProcess | undefined;
	release: WrapRelease | undefined;
	pid = 0;
	lastPong = Date.now();
	exited = false;
	stopping = false;
	/** Policy updates sent and not yet acknowledged, by sequence number. */
	readonly policyAcks = new Map<number, () => void>();
	/** Set once `kill` began, so an instance is killed and released once. */
	killing = false;
	/** The one kill of this instance, which every caller of `kill` joins. */
	killed: Promise<void> | undefined;
	/** Fails a start still waiting for the worker's ready message, so a kill ends the start at once. */
	abortStart: ((error: Error) => void) | undefined;
	stderr = "";
	constructor(marker: string) {
		this.marker = marker;
	}
}

export interface CallOptions {
	model?: ModelInfo;
	autoResizeImages?: boolean;
	signal?: AbortSignal;
	/** Test mode only. */
	pauseAt?: string;
	/** Test mode only: called at each pause point, with the function that lets the call go on. */
	onPause?: (point: string, resume: () => void) => void;
}

export class FileWorker {
	private readonly deps: FileWorkerDeps;
	private current: Promise<Instance> | undefined;
	private live: Instance | undefined;
	private crashes = 0;
	private closed = false;
	private nextId = 1;
	private pingTimer: ReturnType<typeof setInterval> | undefined;
	private pingSeq = 0;
	private policySeq = 0;
	/** The teardown `close` started, which later calls join. */
	private closing: Promise<void> | undefined;

	constructor(deps: FileWorkerDeps) {
		this.deps = deps;
	}

	/** Crashes so far. */
	get crashCount(): number {
		return this.crashes;
	}

	/** The running worker's pid inside its sandbox and its marker, for tests. */
	get running(): { pid: number; marker: string; hostPid: number | undefined } | undefined {
		const live = this.live;
		return live && !live.exited ? { pid: live.pid, marker: live.marker, hostPid: live.child?.pid } : undefined;
	}

	/** Starts the worker. Throws when it cannot start. */
	async start(): Promise<void> {
		if (this.closed) throw new Error(FILES_CLOSED);
		this.current = this.spawnInstance();
		await this.current;
		const ping = this.deps.pingMs ?? 2000;
		this.pingTimer = setInterval(() => this.heartbeat(), ping);
		this.pingTimer.unref();
	}

	/**
	 * Runs one tool call in the worker. Rejects with the worker's error text, or when the worker is gone. `beforeSend`
	 * runs once the worker is there, synchronously just before the request is written to it, and a throw from it refuses
	 * the call with nothing sent.
	 */
	async call(
		tool: ToolName,
		params: Record<string, unknown>,
		cwd: string,
		options: CallOptions = {},
		beforeSend?: () => void,
	): Promise<unknown> {
		if (this.closed || !this.current) throw new Error(FILES_CLOSED);
		options.signal?.throwIfAborted();
		const instance = await this.current;
		if (this.closed) throw new Error(FILES_CLOSED);
		if (instance.exited) throw new Error(WORKER_GONE);
		// The wait for the worker (a restart queued behind a widening) may outlast the call: nothing is sent once it aborted.
		options.signal?.throwIfAborted();
		beforeSend?.();
		const id = this.nextId++;
		return new Promise<unknown>((resolve, reject) => {
			const onAbort = () => this.write(instance, { type: "cancel", id });
			options.signal?.addEventListener("abort", onAbort, { once: true });
			const done = () => options.signal?.removeEventListener("abort", onAbort);
			instance.pending.set(id, {
				resolve: (value) => {
					done();
					resolve(value);
				},
				reject: (error) => {
					done();
					reject(error);
				},
				...(options.onPause ? { onPause: options.onPause } : {}),
			});
			this.write(instance, {
				type: "call",
				id,
				tool,
				params,
				cwd,
				...(options.model ? { model: options.model } : {}),
				...(options.autoResizeImages === undefined ? {} : { autoResizeImages: options.autoResizeImages }),
				...(options.pauseAt && this.deps.test ? { pauseAt: options.pauseAt } : {}),
			});
		});
	}

	/**
	 * Sends a new policy (after an index rebuild changed it) and waits for the worker to apply it. Calls sent after it
	 * are checked against it, and calls already running use it for their remaining checks. A worker that does not
	 * acknowledge it within the hang deadline closes the session. A worker that dies first needs nothing: its
	 * replacement reads the current policy when it starts.
	 */
	async updatePolicy(policy: FsPolicy): Promise<void> {
		if (this.closed || !this.current) return;
		let instance: Instance;
		try {
			instance = await this.current;
		} catch {
			return;
		}
		if (this.closed || instance.exited || instance.killing) return;
		const seq = ++this.policySeq;
		const hang = this.deps.hangMs ?? 15000;
		const applied = await new Promise<boolean>((resolve) => {
			const timer = setTimeout(() => resolve(false), hang);
			instance.policyAcks.set(seq, () => {
				clearTimeout(timer);
				resolve(true);
			});
			this.write(instance, { type: "policy", seq, policy });
		});
		instance.policyAcks.delete(seq);
		if (applied || this.closed || instance.killing) return;
		this.deps.audit("file_worker_policy_unapplied", { seq });
		this.closed = true;
		this.stopTimer();
		void this.kill(instance, FILES_CLOSED);
		this.deps.close(`the file worker did not apply a new policy within ${hang} ms`);
	}

	/**
	 * Refuses every later call and kills the worker, a start under way included. Used when the session closes. Resolves
	 * once every kill has finished, so what the kill needs (the macos reaper) can stop after it. Every call joins one
	 * teardown.
	 */
	close(): Promise<void> {
		this.closed = true;
		this.stopTimer();
		this.closing ??= this.teardown();
		return this.closing;
	}

	/** Stops the worker in order: stdin closed, then its processes killed and its count given back. */
	async stop(): Promise<void> {
		this.closed = true;
		this.stopTimer();
		const live = this.live;
		if (live && !live.exited && !live.killing && !this.closing) {
			live.stopping = true;
			live.child?.stdin?.end();
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, 2000);
				live.child?.once("exit", () => {
					clearTimeout(timer);
					resolve();
				});
				if (live.exited) resolve();
			});
		}
		await this.close();
	}

	/** Kills the running worker, then waits for a start under way, which the close ends, and kills what it left. */
	private async teardown(): Promise<void> {
		const live = this.live;
		if (live) await this.kill(live, FILES_CLOSED);
		try {
			await this.current;
		} catch {
			// A start the close ended, or one that failed: either way it killed its own instance.
		}
		if (this.live && this.live !== live) await this.kill(this.live, FILES_CLOSED);
	}

	/** Kills the running worker as a crash would. Tests only. */
	crashForTest(): void {
		const live = this.live;
		if (live?.child?.pid !== undefined) void this.kill(live, WORKER_GONE, true);
	}

	private stopTimer(): void {
		if (this.pingTimer) clearInterval(this.pingTimer);
		this.pingTimer = undefined;
	}

	private write(instance: Instance, message: HostMessage): void {
		if (instance.exited) return;
		try {
			instance.child?.stdin?.write(encode(message));
		} catch {
			// The exit handler deals with a dead pipe.
		}
	}

	private heartbeat(): void {
		const live = this.live;
		if (!live || live.exited || this.closed) return;
		const hang = this.deps.hangMs ?? 15000;
		if (Date.now() - live.lastPong > hang) {
			this.deps.audit("file_worker_hung", { silentMs: Date.now() - live.lastPong });
			void this.kill(live, WORKER_GONE, true);
			return;
		}
		this.write(live, { type: "ping", seq: ++this.pingSeq });
	}

	private spawnInstance(): Promise<Instance> {
		const { lock } = this.deps;
		// A call waiting for this start may hold the lock shared, so the start joins an active shared hold (`sharedJoining`).
		return lock ? lock.sharedJoining(() => this.spawnUnlocked()) : this.spawnUnlocked();
	}

	private async spawnUnlocked(): Promise<Instance> {
		const { deps } = this;
		const instance = new Instance(randomBytes(16).toString("hex"));
		const id = `file-worker-${randomBytes(4).toString("hex")}`;
		const [profile, config] = await Promise.all([deps.profile(), deps.config()]);
		if (this.closed) throw new Error(FILES_CLOSED);
		if (!deps.backend.alive()) throw new Error("the srt SandboxManager is gone");
		const command = `exec ${quote(deps.nodePath)} --no-warnings ${quote(deps.script ?? WORKER_SCRIPT)}`;
		const wrapProfile = withMarkerReads(profile, deps.markerReads?.(instance.marker) ?? NO_MARKER_READS);
		const wrapped = await deps.backend.wrap(command, wrapProfile, undefined, id);
		// From here the wrap counts, and `kill` gives it back exactly once, or holds it.
		instance.release = deps.ledger.counted(id);
		this.live = instance;
		// A close during the wrap: the wrap never runs, and its count goes back through the kill.
		if (this.closed) {
			await this.kill(instance, FILES_CLOSED);
			throw new Error(FILES_CLOSED);
		}
		const env = { ...deps.env(instance.marker), PI_OFFLINE: "1", PI_CODING_AGENT_DIR: deps.agentDir };
		const child = deps.spawn("/bin/bash", ["-c", wrapped], { env, stdio: ["pipe", "pipe", "pipe"] });
		instance.child = child;
		const lines = new LineSplitter();
		let ready: (() => void) | undefined;
		let failed: ((error: Error) => void) | undefined;
		const started = new Promise<void>((resolve, reject) => {
			ready = resolve;
			failed = reject;
		});
		instance.abortStart = failed;
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (data: string) => {
			instance.stderr = (instance.stderr + data).slice(-4000);
		});
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			for (const line of lines.push(chunk)) {
				let message: WorkerMessage;
				try {
					message = parseLine(line, isWorkerMessage, "file worker");
				} catch (error) {
					void this.kill(instance, WORKER_GONE, true, error instanceof Error ? error.message : String(error));
					return;
				}
				this.onMessage(instance, message, ready);
			}
		});
		child.on("error", (error) => failed?.(error));
		child.on("exit", (code, signal) => {
			instance.exited = true;
			failed?.(new Error(`the file worker exited (${code ?? signal}) before it was ready: ${instance.stderr.trim()}`));
			if (!instance.stopping && !instance.killing && !this.closed)
				void this.kill(instance, WORKER_GONE, true, `exit ${code ?? signal}`);
			else this.failPending(instance, instance.stopping ? FILES_CLOSED : WORKER_GONE);
		});
		this.write(instance, { type: "config", ...config });
		const startMs = deps.startMs ?? 60000;
		const timer = setTimeout(() => failed?.(new Error(`the file worker did not start within ${startMs} ms`)), startMs);
		try {
			await started;
		} catch (error) {
			instance.stopping = true;
			await this.kill(instance, FILES_CLOSED);
			throw error;
		} finally {
			clearTimeout(timer);
		}
		// A close or stop while this start was under way: nothing may keep running.
		if (this.closed) {
			instance.stopping = true;
			await this.kill(instance, FILES_CLOSED);
			throw new Error(FILES_CLOSED);
		}
		instance.lastPong = Date.now();
		deps.audit("file_worker_started", { pid: instance.pid, wrap: id });
		return instance;
	}

	private onMessage(instance: Instance, message: WorkerMessage, ready: (() => void) | undefined): void {
		switch (message.type) {
			case "ready":
				instance.pid = message.pid;
				ready?.();
				return;
			case "pong":
				instance.lastPong = Date.now();
				return;
			case "policy-applied":
				instance.policyAcks.get(message.seq)?.();
				return;
			case "paused":
				instance.pending
					.get(message.id)
					?.onPause?.(message.point, () => this.write(instance, { type: "resume", id: message.id }));
				return;
			case "result": {
				const pending = instance.pending.get(message.id);
				instance.pending.delete(message.id);
				pending?.resolve(message.result);
				return;
			}
			case "error": {
				const pending = instance.pending.get(message.id);
				instance.pending.delete(message.id);
				pending?.reject(new FileToolError(message.message, message.refused));
				return;
			}
			case "fatal":
				void this.kill(instance, WORKER_GONE, true, message.message);
				return;
		}
	}

	private failPending(instance: Instance, text: string): void {
		for (const pending of instance.pending.values()) pending.reject(new Error(text));
		instance.pending.clear();
		// A dead worker applies nothing more, and its replacement starts with the current policy.
		for (const ack of instance.policyAcks.values()) ack();
		instance.policyAcks.clear();
	}

	/**
	 * Kills an instance's processes, then gives its count back, or holds the count and closes the session when a kill
	 * fails. A crash (`crashed`) restarts the worker the first time and closes the session the second. An instance is
	 * killed once, and every caller gets that one kill, which resolves when it has finished.
	 */
	private kill(instance: Instance, text: string, crashed = false, why?: string): Promise<void> {
		if (!instance.killed) {
			instance.killing = true;
			instance.killed = this.killOnce(instance, text, crashed, why);
		}
		return instance.killed;
	}

	private async killOnce(instance: Instance, text: string, crashed: boolean, why: string | undefined): Promise<void> {
		this.failPending(instance, text);
		instance.abortStart?.(new Error(text));
		try {
			instance.child?.kill("SIGKILL");
		} catch {
			// Already gone.
		}
		let failure: string | undefined;
		try {
			if (!(await this.deps.killTree({ marker: instance.marker })))
				failure = "a file worker process survived three kill attempts";
		} catch (error) {
			failure = `the file worker could not be killed: ${error instanceof Error ? error.message : String(error)}`;
		}
		instance.exited = true;
		if (failure === undefined) instance.release?.release();
		else this.deps.close(failure);
		if (!crashed || this.closed) return;
		this.crashes++;
		this.deps.audit("file_worker_crashed", { crashes: this.crashes, why: why ?? "", stderr: instance.stderr.trim() });
		if (this.crashes >= 2) {
			this.closed = true;
			this.stopTimer();
			this.deps.close(`the file worker failed twice (${why ?? "killed"})`);
			return;
		}
		this.current = this.spawnInstance();
		this.current.catch((error: unknown) => {
			// A stop or close during the restart is not a failure of the restart.
			if (this.closed) return;
			this.closed = true;
			this.stopTimer();
			this.deps.close(`the file worker could not restart: ${error instanceof Error ? error.message : String(error)}`);
		});
	}
}

// A sandbox for the plugin layer: the real SandboxSession, runner, ledger, lists, and index, over a fake backend whose
// wrap returns the command unchanged. Commands therefore run on the host, so plugin tests run only harmless ones
// (echo, printf, exit) and skip the canary. The srt layer covers the real sandbox.
import { userInfo } from "node:os";
import { join } from "node:path";
import { sandboxPolicy } from "../../src/pi/deps.ts";
import { localExec } from "../../src/pi/sandbox.ts";
import type { ViolationLog } from "../../src/sandbox/denials.ts";
import type { Profile } from "../../src/sandbox/profiles.ts";
import { SandboxSession, type SandboxSessionDeps } from "../../src/sandbox/session.ts";
import type { NetworkSettings, SandboxBackend } from "../../src/sandbox/srt.ts";
import type { HarnessOptions } from "./harness.ts";

export class FakeBackend implements SandboxBackend {
	started: NetworkSettings | undefined;
	wraps: string[] = [];
	/** The profile each tool call's wrap got, by command id. */
	profiles = new Map<string, Profile>();
	cleanups = 0;
	lost = false;
	/** While true, wraps of tool calls wait in `queued` until `releaseWraps()`. The startup probe never waits. */
	hold = false;
	/** When set, wraps of tool calls reject with this error, as srt's does when bwrap cannot be set up. */
	reject: Error | undefined;
	queued: string[] = [];
	private waiting: Array<() => void> = [];
	async start(network: NetworkSettings): Promise<void> {
		this.started = network;
	}
	async wrap(command: string, profile: Profile, signal: AbortSignal | undefined, commandId: string): Promise<string> {
		signal?.throwIfAborted();
		const probe = commandId.startsWith("probe-");
		if (!probe && this.reject) throw this.reject;
		if (!probe && this.hold) {
			this.queued.push(commandId);
			// srt's wrap gives its count back and rejects when aborted while it works.
			await new Promise<void>((resolve, reject) => {
				this.waiting.push(resolve);
				signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
			});
		}
		this.wraps.push(commandId);
		this.profiles.set(commandId, profile);
		// The flags the startup probe looks for, in a comment the shell ignores.
		return `${command} # --unshare-pid --die-with-parent --unshare-net apply-seccomp --proc /proc`;
	}
	/** Lets every held wrap finish. */
	releaseWraps(): void {
		this.hold = false;
		for (const resolve of this.waiting.splice(0)) resolve();
	}
	/** Resolves once a tool call's wrap is waiting. */
	async whenQueued(count = 1): Promise<void> {
		while (this.queued.length < count) await new Promise((resolve) => setTimeout(resolve, 5));
	}
	cleanup(): void {
		this.cleanups++;
	}
	/** srt's violation log as a test fills it: lines by command id, or for every id with a prefix (`user-*`). */
	violations = new Map<string, string[]>();
	violationLog(): ViolationLog {
		return {
			getViolationsForCommand: (id) =>
				[...this.violations]
					.filter(([key]) => key === id || (key.endsWith("*") && id.startsWith(key.slice(0, -1))))
					.flatMap(([, lines]) => lines.map((line) => ({ line }))),
		};
	}
	alive(): boolean {
		return !this.lost;
	}
	caDir(): string | undefined {
		return undefined;
	}
	/** How many times the broker channel was revoked. */
	revocations = 0;
	revokeBrokers(): void {
		this.revocations++;
	}
	async stop(): Promise<void> {}
}

/** A harness sandbox option with a fake backend. The backend is returned for assertions. */
export function fakeSandbox(
	options: {
		fileWorker?: boolean;
		workerSettings?: SandboxSessionDeps["fileWorker"];
		lostCheckMs?: number;
		walk?: SandboxSessionDeps["walk"];
		killer?: SandboxSessionDeps["killer"];
		/** Any other session deps, laid over the defaults (the platform and the residue sweep's, for instance). */
		over?: Partial<SandboxSessionDeps>;
	} = {},
): {
	backend: FakeBackend;
	sandbox: NonNullable<HarnessOptions["sandbox"]>;
} {
	const backend = new FakeBackend();
	return {
		backend,
		sandbox: (request, where) => {
			let cwd = where.cwd;
			return new SandboxSession({
				backend,
				localExec: localExec(),
				policy: sandboxPolicy(request.policy),
				home: where.home,
				platform: process.platform,
				uid: userInfo().uid,
				stateDir: where.stateDir,
				piAgentDir: join(where.home, ".pi/agent"),
				piTmpDir: join(where.home, "pi-tmp"),
				piTmpRoot: join(where.home, "pi-tmp-root"),
				pid: process.pid,
				nodePath: process.execPath,
				env: where.env,
				launchDir: where.cwd,
				srtEnv: {},
				// The plugin layer never moves the test process. The anchor move is checked in the srt layer.
				chdir: (dir) => {
					cwd = dir;
				},
				cwd: () => cwd,
				close: request.close,
				audit: request.audit,
				networkJudge: request.networkJudge,
				...(request.networkReady ? { networkReady: request.networkReady } : {}),
				...(request.noticeReverts ? { reverted: request.noticeReverts } : {}),
				...(request.canaryReused === undefined ? {} : { canaryReused: request.canaryReused }),
				...(request.isChild === undefined ? {} : { isChild: request.isChild }),
				...(request.rootTree ? { rootTree: request.rootTree } : {}),
				processTable: { withMarker: () => [], kill: () => undefined, pause: async () => undefined },
				skipCanary: true,
				// The worker runs unsandboxed here (the fake wrap returns the command as is). Tests that call a file tool
				// ask for it.
				skipFileWorker: !options.fileWorker,
				...(options.workerSettings ? { fileWorker: options.workerSettings } : {}),
				...(options.lostCheckMs === undefined ? {} : { lostCheckMs: options.lostCheckMs }),
				...(options.walk ? { walk: options.walk } : {}),
				...(options.killer ? { killer: options.killer } : {}),
				...options.over,
			});
		},
	};
}

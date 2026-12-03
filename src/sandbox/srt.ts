// srt as ikeda uses it (docs/plan.md P2a `sandbox/srt.ts`, design "Shell commands inside srt"). One SandboxManager per
// process: srt keeps it in module state, so this module keeps one owner and a new owner (a reloaded runtime) resets
// the old one first.
//
// At start a missing `apply-seccomp` is fatal: srt reports it only as a dependency warning and then wraps without the
// unix-socket block (F-0.1, G-0.10). `network.allowedDomains` is always set, since on linux srt creates the network
// namespace only then (F-0.1 review). In P2a the allowed hosts are the registries and git hosts, for reads only
// (`network.ts`). After start a probe wrap asserts that srt still adds the pid namespace, die-with-parent, the network
// namespace, and the seccomp helper, since each is needed on some path and a future srt could make them optional
// (G-0.9, G-0.10).
import { dirname } from "node:path";
import { type SandboxAskCallback, SandboxManager, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { askHost, fetchOnly } from "./network.ts";
import type { Profile } from "./profiles.ts";

/** What the rest of ikeda needs from a sandbox. The plugin tests substitute a fake. */
export interface SandboxBackend {
	/** Starts the sandbox. Throws on anything that makes it untrustworthy. */
	start(network: NetworkSettings): Promise<void>;
	/** Wraps one command. A wrap that resolves counted once in srt's cleanup count. */
	wrap(command: string, profile: Profile, signal: AbortSignal | undefined, commandId: string): Promise<string>;
	/** srt's per-command cleanup. Called through `cleanup.ts`'s ledger only. */
	cleanup(): void;
	/** Whether this backend still owns a live SandboxManager. */
	alive(): boolean;
	/** srt's ephemeral CA directory (its private key lives there), once started. */
	caDir(): string | undefined;
	stop(): Promise<void>;
}

export interface NetworkSettings {
	/** Hosts reachable for reads: the registries and git hosts. */
	allowedDomains: string[];
	deniedDomains: string[];
}

/** The flags every linux wrap must carry, with why. */
export const REQUIRED_WRAP_PARTS: ReadonlyArray<[string, string]> = [
	["--unshare-pid", "the pid namespace, needed to kill a command's tree on return and abort (G-0.9)"],
	["--die-with-parent", "die-with-parent, needed to kill a command's tree on abort (G-0.9)"],
	["--unshare-net", "the network namespace, which keeps the sandbox off the host's network and DNS (G-0.10)"],
	["apply-seccomp", "srt's seccomp helper, which blocks unix sockets, D-Bus, and DNS over systemd-resolved (G-0.10)"],
];

/** Problems with a wrapped command string: a required part missing, or the weaker nested sandbox on. */
export function wrapProblems(wrapped: string, platform: string): string[] {
	if (platform !== "linux") return [];
	const missing = REQUIRED_WRAP_PARTS.filter(([part]) => !wrapped.includes(part)).map(
		([part, why]) => `srt's wrap lacks ${part}: ${why}`,
	);
	// The weaker nested sandbox replaces the fresh /proc with the host's (F-0.1).
	if (!wrapped.includes("--proc /proc")) missing.push("srt's wrap mounts no fresh /proc (enableWeakerNestedSandbox?)");
	return missing;
}

/** Dependency problems that make the sandbox untrustworthy: every error, and a missing seccomp helper. */
export function dependencyProblems(check: { errors: string[]; warnings: string[] }): string[] {
	return [...check.errors, ...check.warnings.filter((warning) => /seccomp/i.test(warning))].map(
		(problem) => `srt dependency: ${problem}`,
	);
}

/** srt's names for what it sets in the command's environment, read from a wrapped command (`--setenv NAME`). */
export const srtSetNames = (wrapped: string): string[] => [
	...new Set([...wrapped.matchAll(/--setenv\s+'?([A-Za-z_][A-Za-z0-9_]*)'?/g)].map((match) => match[1] ?? "")),
];

/**
 * Removes the listener srt's first `initialize` adds for SIGINT and SIGTERM (`registerCleanup` in sandbox-manager.js:
 * `process.once('SIGINT', cleanupHandler)` and `process.once('SIGTERM', cleanupHandler)`). It resets srt and does not
 * exit, and with it present node no longer exits on either signal, so a pi that has not registered its own handler yet
 * kept running with srt's bridge gone (P2b real pi test and its review). It is told apart from a listener pi added
 * meanwhile as the one new function on both signals. srt's reset still runs, through ikeda's shutdown
 * (`src/pi/signals.ts`, `SandboxSession.stop`).
 */
export function detachSrtSignals(termBefore: ReadonlySet<unknown>, intBefore: ReadonlySet<unknown>): number {
	const newInt = new Set(process.listeners("SIGINT").filter((listener) => !intBefore.has(listener)));
	let removed = 0;
	for (const listener of process.listeners("SIGTERM")) {
		if (termBefore.has(listener) || !newInt.has(listener)) continue;
		process.off("SIGTERM", listener);
		process.off("SIGINT", listener);
		removed++;
	}
	return removed;
}

let owner: SrtBackend | undefined;

export interface SrtBackendOptions {
	platform: string;
	/** Session settings laid over ikeda's, for tests only (to simulate a missing seccomp helper, for instance). */
	testOverride?: { network?: Record<string, unknown>; enableWeakerNestedSandbox?: boolean };
}

export class SrtBackend implements SandboxBackend {
	private readonly options: SrtBackendOptions;
	private started = false;

	constructor(options: SrtBackendOptions) {
		this.options = options;
	}

	async start(network: NetworkSettings): Promise<void> {
		const problems = dependencyProblems(SandboxManager.checkDependencies());
		if (problems.length > 0) throw new Error(problems.join("; "));
		if (owner && owner !== this) await owner.stop();
		owner = this;
		const ask: SandboxAskCallback = async ({ host }) => {
			const answer = askHost(host);
			if (answer === true) return true;
			return SandboxManager.askCallbackDenyReason === true ? answer : false;
		};
		const config = {
			network: {
				allowedDomains: network.allowedDomains,
				deniedDomains: network.deniedDomains,
				allowAllUnixSockets: false,
				allowLocalBinding: false,
				tlsTerminate: {},
				refuseOpaqueTunnels: true,
				requireHostMatch: true,
				filterRequest: async (request: Request) => fetchOnly(request.method, request.url),
				...this.options.testOverride?.network,
			},
			filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
			enableWeakerNestedSandbox: this.options.testOverride?.enableWeakerNestedSandbox ?? false,
		} as SandboxRuntimeConfig;
		const term = new Set(process.listeners("SIGTERM"));
		const int = new Set(process.listeners("SIGINT"));
		try {
			await SandboxManager.initialize(config, ask);
		} finally {
			// Also when initialize threw after srt added its listener. A signal in between reaches ikeda's handler too
			// (`signals.ts`), which ignores srt's listener.
			detachSrtSignals(term, int);
		}
		this.started = true;
	}

	async wrap(command: string, profile: Profile, signal: AbortSignal | undefined, commandId: string): Promise<string> {
		if (!this.alive()) throw new Error("the srt SandboxManager is gone");
		const custom = {
			filesystem: {
				allowWrite: profile.allowWrite,
				denyWrite: profile.denyWrite,
				denyRead: profile.denyRead,
				allowRead: profile.allowRead,
			},
			network: { allowedDomains: profile.allowedDomains, deniedDomains: [] },
		} as Partial<SandboxRuntimeConfig>;
		return SandboxManager.wrapWithSandbox(command, undefined, custom, signal, { commandId });
	}

	cleanup(): void {
		SandboxManager.cleanupAfterCommand();
	}

	alive(): boolean {
		// reset() keeps the config but tears the proxy down, so a missing proxy port marks a lost manager.
		return (
			this.started &&
			owner === this &&
			SandboxManager.isSandboxingEnabled() &&
			SandboxManager.getProxyPort() !== undefined
		);
	}

	caDir(): string | undefined {
		const key = SandboxManager.getMitmCA()?.keyPath;
		return key ? dirname(key) : undefined;
	}

	async stop(): Promise<void> {
		if (owner === this) {
			owner = undefined;
			await SandboxManager.reset();
		}
		this.started = false;
	}
}

/** Drops the SandboxManager out from under its owner, as a crash in srt would. Tests only. */
export async function forceLoseSandboxManager(): Promise<void> {
	await SandboxManager.reset();
}

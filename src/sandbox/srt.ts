// srt as ikeda uses it (docs/plan.md P2a `sandbox/srt.ts`, design "Shell commands inside srt"). One SandboxManager per
// process: srt keeps it in module state, so this module keeps one owner and a new owner (a reloaded runtime) resets
// the old one first.
//
// At start a missing `apply-seccomp` is fatal: srt reports it only as a dependency warning and then wraps without the
// unix-socket block (F-0.1, G-0.10). `network.allowedDomains` is always set, since on linux srt creates the network
// namespace only then (F-0.1 review). After start a probe wrap asserts that srt still adds the pid namespace,
// die-with-parent, the network namespace, and the seccomp helper, since each is needed on some path and a future srt
// could make them optional (G-0.9, G-0.10).
//
// The network (P5, design "Network"): with a network plane (`NetworkSettings.plane`), srt's ask callback and request
// decider are `net/decider.ts`'s `NetworkDecider`, over the broker channel's live names, and srt's resolved-address
// check also refuses ikeda's private and carrier-grade NAT ranges (`DENIED_RESOLVED_ADDRESSES`). Without one, the P2a
// rules of `network.ts` apply: the registries and git hosts for reads only, every other host refused. Either way srt
// terminates TLS, refuses opaque tunnels, refuses a Host or TLS server name that differs from the connect target, and
// resolves through `brokerResolve`, which answers the broker channel's names with loopback and refuses any other name
// whose DNS answer is loopback.
import { lookup as dnsLookup } from "node:dns";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type SandboxAskCallback, SandboxManager, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { DENIED_RESOLVED_ADDRESSES } from "../net/addresses.ts";
import { NetworkDecider, type NetworkDeciderDeps, type NetworkRequestInfo } from "../net/decider.ts";
import type { ViolationLog } from "./denials.ts";
import { editMacosWrap, parseMacosWrap } from "./macos-profile.ts";
import { askHost, BrokerAccess, brokerDomains, brokerResolve, decideRequest, type Lookup } from "./network.ts";
import type { Profile } from "./profiles.ts";

/** srt's installed package directory (its `main` is `dist/index.js`), whose files the canary digest covers (P8). */
export const srtPackageRoot = (): string =>
	dirname(dirname(fileURLToPath(import.meta.resolve("@anthropic-ai/sandbox-runtime"))));

/** srt's names for the architectures it ships an `apply-seccomp` helper for. */
const SRT_SECCOMP_ARCHES: Readonly<Record<string, string>> = { x64: "x64", arm64: "arm64" };

// modeled on @anthropic-ai/sandbox-runtime 0.0.83 dist/sandbox/generate-seccomp-filter.js `getApplySeccompBinaryPath`
/**
 * Where srt finds its `apply-seccomp` helper on linux within its own package `packageRoot`, for the node architecture
 * `arch`: the first that exists of `dist/sandbox/vendor/seccomp/<arch>/apply-seccomp` (srt bundled),
 * `vendor/seccomp/<arch>/apply-seccomp` (its package root), and `dist/vendor/seccomp/<arch>/apply-seccomp`, as srt
 * looks from its `dist/sandbox` directory (ikeda sets no explicit `seccomp.applyPath`). Undefined when none exists or
 * srt ships none for `arch`: srt then asks `npm root -g` and looks in global npm installs, which ikeda does not guess
 * at, so a caller that needs the helper's identity (the canary digest) leaves it unknown.
 */
export function srtApplySeccompPath(
	packageRoot: string,
	arch: string,
	exists: (path: string) => boolean,
): string | undefined {
	const vendorArch = SRT_SECCOMP_ARCHES[arch];
	if (vendorArch === undefined) return undefined;
	const relative = join("vendor", "seccomp", vendorArch, "apply-seccomp");
	const base = join(packageRoot, "dist", "sandbox");
	return [join(base, relative), join(base, "..", "..", relative), join(base, "..", relative)].find(exists);
}

/** What the rest of ikeda needs from a sandbox. The plugin tests substitute a fake. */
export interface SandboxBackend {
	/** Starts the sandbox. Throws on anything that makes it untrustworthy. */
	start(network: NetworkSettings): Promise<void>;
	/** Wraps one command. A wrap that resolves counted once in srt's cleanup count. */
	wrap(command: string, profile: Profile, signal: AbortSignal | undefined, commandId: string): Promise<string>;
	/** srt's violation log (`denials.ts`), where it has one: srt fills it from the system log on macos. */
	violationLog?(): ViolationLog;
	/** srt's per-command cleanup. Called through `cleanup.ts`'s ledger only. */
	cleanup(): void;
	/** Whether this backend still owns a live SandboxManager. */
	alive(): boolean;
	/** srt's ephemeral CA directory (its private key lives there), once started. */
	caDir(): string | undefined;
	/**
	 * Stops srt's proxy from resolving or forwarding to the broker channel, at once and for good. Called before the
	 * channel releases its loopback port.
	 */
	revokeBrokers(): void;
	stop(): Promise<void>;
}

export interface NetworkSettings {
	/** Hosts reachable for reads: the registries and git hosts. */
	allowedDomains: string[];
	deniedDomains: string[];
	/**
	 * The broker channel (`broker/channel.ts`): its reserved names, resolved to host loopback through srt's
	 * `network.resolve` seam, and its port. Its names on that port join `allowedDomains`, and `127.0.0.1:<port>` joins
	 * them too, since srt's resolved-address check refuses loopback unless an IP-literal entry allows it (G-0.7). A
	 * request that names the IP literal itself is refused by the request decider (`decideRequest`).
	 */
	brokers?: { hosts: string[]; port: number };
	/**
	 * The open network (P5): what srt's ask callback and request decider (`NetworkDecider`) decide with, the broker
	 * channel's live names aside. Without it, the P2a rules (`askHost`, `decideRequest`).
	 */
	plane?: NetworkPlane;
}

/** What the network decider needs from the session: the policy, the tree, the judge, and the foreground command. */
export type NetworkPlane = Omit<NetworkDeciderDeps, "brokers">;

/** The allow list srt starts with: the policy's hosts, and the broker channel's names and loopback port. */
export function startDomains(network: NetworkSettings): string[] {
	const { brokers } = network;
	return [
		...network.allowedDomains,
		...(brokers ? [...brokerDomains(brokers.hosts, brokers.port), `127.0.0.1:${brokers.port}`] : []),
	];
}

const hostLookup: Lookup = (hostname, options, callback) => {
	const family = options.family ?? 0;
	if (options.all) dnsLookup(hostname, { family, all: true }, (error, addresses) => callback(error, addresses));
	else dnsLookup(hostname, { family, all: false }, (error, address, found) => callback(error, address, found));
};

/** The flags every linux wrap must carry, with why. */
export const REQUIRED_WRAP_PARTS: ReadonlyArray<[string, string]> = [
	["--unshare-pid", "the pid namespace, needed to kill a command's tree on return and abort (G-0.9)"],
	["--die-with-parent", "die-with-parent, needed to kill a command's tree on abort (G-0.9)"],
	["--unshare-net", "the network namespace, which keeps the sandbox off the host's network and DNS (G-0.10)"],
	["apply-seccomp", "srt's seccomp helper, which blocks unix sockets, D-Bus, and DNS over systemd-resolved (G-0.10)"],
];

/**
 * Problems with a wrapped linux command string: a required part missing, or the weaker nested sandbox on. A macos wrap
 * is checked at every wrap instead (`SrtBackend.wrap`, `macos-profile.ts` `assertMacosWrap`).
 */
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

/**
 * srt's names for what it sets in the command's environment, read from a wrapped command: bwrap's `--setenv NAME` on
 * linux, and on macos the `NAME=VALUE` arguments srt hands `env` before `/usr/bin/sandbox-exec`, parsed strictly, so
 * nothing in the command itself counts (`macos-profile.ts`). A macos wrap that does not parse names nothing.
 */
export function srtSetNames(wrapped: string, platform = "linux"): string[] {
	if (platform === "darwin") {
		try {
			return parseMacosWrap(wrapped).setNames;
		} catch {
			return [];
		}
	}
	return [...new Set([...wrapped.matchAll(/--setenv\s+'?([A-Za-z_][A-Za-z0-9_]*)'?/g)].map((match) => match[1] ?? ""))];
}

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

/**
 * srt's host ends of its proxy bridges on linux (`<tmpdir>/claude-http-<id>.sock`, and the SOCKS one when separate).
 * srt binds them into the sandbox before its filesystem section (srt dist/sandbox/linux-sandbox-utils.js:2979), so a
 * read deny on srt's temp directory (`/tmp`, or pi's private TMPDIR, both on ikeda's read list) mounts a tmpfs over
 * them and no command reaches the proxy. Re-allowed by name, srt binds them back read-only after the tmpfs (:1664),
 * and a unix socket on a read-only mount still accepts connections. Nothing else in that directory is re-allowed.
 */
export function bridgeSockets(): string[] {
	return [
		...new Set(
			[SandboxManager.getLinuxHttpSocketPath(), SandboxManager.getLinuxSocksSocketPath()].filter(
				(path): path is string => typeof path === "string" && path.length > 0,
			),
		),
	];
}

/**
 * Host variables srt composes into a wrapped command from pi's own environment, which it drops when they are denied
 * credentials. srt 0.0.83 joins `process.env.JAVA_TOOL_OPTIONS` into the `JAVA_TOOL_OPTIONS` it sets for its JVM proxy
 * agent and IPv4 flag (srt dist/sandbox/macos-sandbox-utils.js `wrapCommandWithSandboxMacOS`, linux-sandbox-utils.js,
 * java-proxy-agent.js `buildJavaToolOptions`), on both platforms and whatever the command's own environment, so a host
 * value would reach every command. Denied, the inherited part is dropped, the variable is unset, and srt's own flags
 * stay. Per wrap only: a session-level `credentials` block would also turn on srt's proxy credential injection.
 */
export const SRT_HOST_ENV_DENY = ["JAVA_TOOL_OPTIONS"] as const;

/** srt's per-wrap configuration for a profile, with srt's bridge sockets re-allowed for reads (`bridgeSockets`). */
export function wrapConfig(profile: Profile, bridges: readonly string[]): Partial<SandboxRuntimeConfig> {
	return {
		filesystem: {
			allowWrite: profile.allowWrite,
			denyWrite: profile.denyWrite,
			denyRead: profile.denyRead,
			allowRead: [...profile.allowRead, ...bridges],
		},
		network: { allowedDomains: profile.allowedDomains, deniedDomains: profile.deniedDomains },
		credentials: { envVars: SRT_HOST_ENV_DENY.map((name) => ({ name, mode: "deny" as const })) },
	} as Partial<SandboxRuntimeConfig>;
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
	private brokers: BrokerAccess | undefined;

	constructor(options: SrtBackendOptions) {
		this.options = options;
	}

	async start(network: NetworkSettings): Promise<void> {
		const problems = dependencyProblems(SandboxManager.checkDependencies());
		if (problems.length > 0) throw new Error(problems.join("; "));
		if (owner && owner !== this) await owner.stop();
		owner = this;
		this.brokers?.revoke();
		const brokers = network.brokers ? new BrokerAccess(network.brokers.hosts, network.brokers.port) : undefined;
		this.brokers = brokers;
		const decider = network.plane
			? new NetworkDecider({ ...network.plane, ...(brokers ? { brokers } : {}) })
			: undefined;
		const ask: SandboxAskCallback = async ({ host, port }) => {
			const answer = decider ? await decider.ask(host, port) : askHost(host);
			if (answer === true) return true;
			return SandboxManager.askCallbackDenyReason === true ? answer : false;
		};
		const config = {
			network: {
				allowedDomains: startDomains(network),
				deniedDomains: network.deniedDomains,
				deniedResolvedAddresses: [...DENIED_RESOLVED_ADDRESSES],
				allowAllUnixSockets: false,
				allowLocalBinding: false,
				tlsTerminate: {},
				refuseOpaqueTunnels: true,
				requireHostMatch: true,
				filterRequest: async (request: Request, info?: NetworkRequestInfo) =>
					decider
						? decider.decide(request, info)
						: decideRequest(request.method, request.url, brokers?.listeners() ?? []),
				// Not in srt's published types (G-0.7 review): srt 0.0.83 hands it to its resolved-address guard.
				resolve: brokerResolve(() => brokers?.hosts() ?? [], hostLookup),
				...this.options.testOverride?.network,
			},
			filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
			enableWeakerNestedSandbox: this.options.testOverride?.enableWeakerNestedSandbox ?? false,
		} as SandboxRuntimeConfig;
		const term = new Set(process.listeners("SIGTERM"));
		const int = new Set(process.listeners("SIGINT"));
		try {
			// On macos srt's log monitor fills its violation log from the system log (`denials.ts`).
			await SandboxManager.initialize(config, ask, this.options.platform === "darwin");
		} finally {
			// Also when initialize threw after srt added its listener. A signal in between reaches ikeda's handler too
			// (`signals.ts`), which ignores srt's listener.
			detachSrtSignals(term, int);
		}
		this.started = true;
	}

	async wrap(command: string, profile: Profile, signal: AbortSignal | undefined, commandId: string): Promise<string> {
		if (!this.alive()) throw new Error("the srt SandboxManager is gone");
		const custom = wrapConfig(profile, bridgeSockets());
		const wrapped = await SandboxManager.wrapWithSandbox(command, undefined, custom, signal, { commandId });
		if (this.options.platform !== "darwin") return wrapped;
		try {
			const proxyPorts = [SandboxManager.getProxyPort(), SandboxManager.getSocksProxyPort()].filter(
				(port): port is number => port !== undefined,
			);
			return editMacosWrap(wrapped, { proxyPorts });
		} catch (error) {
			// The wrap counted in srt, and a wrap that throws gives its count back itself (G-0.9 S3).
			this.cleanup();
			throw new Error(`srt's macos profile failed ikeda's edit: ${error instanceof Error ? error.message : error}`);
		}
	}

	/** srt's violation log (`denials.ts`). */
	violationLog(): ViolationLog {
		return SandboxManager.getSandboxViolationStore();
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

	revokeBrokers(): void {
		this.brokers?.revoke();
	}

	async stop(): Promise<void> {
		this.revokeBrokers();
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

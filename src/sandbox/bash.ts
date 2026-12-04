// Every shell command inside srt (docs/plan.md P2a `sandbox/bash.ts`, design "Shell commands inside srt", G-0.6).
//
// pi's bash tool is rebuilt per call in `src/pi/sandbox.ts` with `exposeSessionEnvironment: false` and operations
// whose `exec` is `SandboxRunner.exec`, bound to that call's id. The wrap happens there because pi's spawn hook is
// synchronous and srt's wrap is not (G-0.6). Each wrap passes the full profile, since srt's per-wrap configuration
// replaces its settings field by field, and is recorded as `{ toolCallId, profileHash }`. A bash result with no record
// closes the session (`src/pi/sandbox.ts`).
//
// srt's cleanup runs exactly once for each wrap that counted, in a `finally` around the exec, also when the command
// is never spawned, never for a wrap that threw, and never an extra time (G-0.9, `cleanup.ts`).
//
// srt hands the command pi's whole environment unless given one (G-0.10 review), so the exec always passes exactly
// the allowlist below. srt adds its own proxy and trust variables inside the sandbox with bwrap's `--setenv`.
//
// Every foreground command (the narrow and widened profiles) runs between the post-command scan's snapshot and its scan
// (`scan/scan.ts`, P3a): the snapshot before its profile, so the profile denies what the snapshot found, and the scan
// right after `killCommandTree` finished, so no sandboxed process races the reverts. The scan admits one foreground
// command at a time, so parallel tool calls each wait for the one before to be reviewed. The report goes on the wrap
// record. A command whose profile or wrap failed before it was handed to the shell never ran, so it lets the next one
// in without a review (`cancel`), and so does one whose working directory the runner found missing just before it would
// hand it over (pi's exec refuses that before it spawns). Any failure once the command was handed over may have come
// after the spawn, so that command is reviewed. A widened command's paths are checked once, before its snapshot, and the
// same checked paths go to the scan and to its profile, which refuses them when they no longer pass. A background
// command runs between scans, so its profile denies every repository's `.git/config` as it is at its wrap
// (`SandboxSession.profile`).
//
// The widening exclusivity lock (P4, `sandbox/escalate.ts`): a widened command holds it alone from before its checks to
// after its review, and every other command holds it shared, so no other command starts while a widened one runs. A
// widened command may also carry a preflight (its allow still fresh, and a named script's and its pinned copy's hashes
// unchanged), run holding the lock, after its wrap and just before the command is handed to the shell, which refuses the
// command when it throws.

import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { posix } from "node:path";
import type { Json } from "../audit/log.ts";
import { isProtectedWorkingTreeName } from "../paths/gitdirs.ts";
import type { SandboxPaths } from "../paths/lists.ts";
import type { ScanReport } from "../scan/scan.ts";
import { isSecretName } from "../startup/secret-names.ts";
import { type CleanupLedger, type KillRecord, MARKER_NAME, type MarkerReads, NO_MARKER_READS } from "./cleanup.ts";
import type { ExclusivityLock } from "./escalate.ts";
import { type Profile, ProfileError, type ProfileKind, profileHash, withMarkerReads } from "./profiles.ts";
import type { SandboxBackend } from "./srt.ts";

/** Names passed through from pi's environment when set, besides `LC_*` and the policy's `envAllow`. */
export const PASSED_NAMES = ["PATH", "HOME", "USER", "LANG", "TERM", "SHELL", "TZ", "EDITOR", "PAGER"] as const;

/** Toolchain cache variables, each a directory under `${userCache}`. */
export const CACHE_DIRS: Readonly<Record<string, string>> = {
	XDG_CACHE_HOME: "xdg",
	npm_config_cache: "npm",
	pnpm_config_store_dir: "pnpm-store",
	YARN_CACHE_FOLDER: "yarn",
	GOMODCACHE: "go/mod",
	GOCACHE: "go/build",
	CARGO_HOME: "cargo",
	PIP_CACHE_DIR: "pip",
	UV_CACHE_DIR: "uv",
	GRADLE_USER_HOME: "gradle",
	// go's default GOPATH is ~/go, and its env file is under ~/.config/go, both outside the writable roots. GOENV is
	// a file, write-denied (`CACHE_CONFIG` in `paths/lists.ts`), so `go env -w` cannot change later builds.
	GOPATH: "go/path",
	GOENV: "go/env",
};

/** The sandbox's XDG_RUNTIME_DIR: a mode 0700 directory under the session temp directory. */
export const sessionRuntimeDir = (sessionTmp: string): string => posix.join(sessionTmp, "runtime");

/**
 * The broker variables (docs/plan.md P2c `broker/channel.ts`, P7a `brokers/gh.ts`): this pi process's capability for
 * its broker channel, the channel's URL, and the gh broker's URL, which the `gh` shim posts to. ikeda sets them itself
 * in bash commands' environment, so none comes from the host environment (a host variable of the same name is not
 * passed), and the token's secret-looking name is allowed here by exact name only. The file worker does not get them.
 */
export const BROKER_ENV_NAMES = ["IKEDA_BROKER_TOKEN", "IKEDA_BROKER_URL", "IKEDA_GH_BROKER_URL"] as const;

/**
 * The git broker's variables (docs/plan.md P6 `brokers/git.ts`): git's environment configuration (`GIT_CONFIG_COUNT`
 * with its numbered `GIT_CONFIG_KEY_<n>` and `GIT_CONFIG_VALUE_<n>`) and `GIT_TERMINAL_PROMPT=0`. Set by ikeda when
 * the git broker serves this session, and then never taken from the host.
 */
export const GIT_BROKER_ENV_NAMES = ["GIT_CONFIG_COUNT", "GIT_TERMINAL_PROMPT"] as const;
const GIT_CONFIG_ENTRY = /^GIT_CONFIG_(?:KEY|VALUE)_[0-9]+$/;
/** Whether a name is one of git's environment configuration variables, which the git broker's settings replace. */
const isGitConfigName = (name: string): boolean =>
	name === "GIT_CONFIG_COUNT" || name === "GIT_CONFIG_PARAMETERS" || GIT_CONFIG_ENTRY.test(name);

/**
 * The git configuration that sends the sandbox's git to the git broker: for each brokered host, its https, scp-style,
 * and ssh URLs rewritten to `<brokerUrl>/<host>/`, the capability token as an `Authorization` header scoped to the
 * broker's origin alone (never an unscoped `http.extraHeader`, which git would send to every server), and an empty
 * credential helper, so no stored credential is offered.
 */
export function gitBrokerConfig(brokerUrl: string, hosts: readonly string[], token: string): [string, string][] {
	const base = brokerUrl.replace(/\/+$/, "");
	const entries: [string, string][] = [];
	for (const host of [...new Set(hosts.map((name) => name.toLowerCase()))]) {
		const key = `url.${base}/${host}/.insteadOf`;
		entries.push([key, `https://${host}/`], [key, `git@${host}:`], [key, `ssh://git@${host}/`]);
	}
	entries.push([`http.${base}/.extraHeader`, `Authorization: Bearer ${token}`], ["credential.helper", ""]);
	return entries;
}

/** Configuration entries as git's environment configuration variables. */
export function gitConfigEnv(entries: readonly (readonly [string, string])[]): Record<string, string> {
	const env: Record<string, string> = { GIT_CONFIG_COUNT: String(entries.length) };
	for (const [index, [key, value]] of entries.entries()) {
		env[`GIT_CONFIG_KEY_${index}`] = key;
		env[`GIT_CONFIG_VALUE_${index}`] = value;
	}
	return env;
}

/** Names ikeda itself sets in the sandbox environment. */
export const SET_NAMES = [
	...BROKER_ENV_NAMES,
	...GIT_BROKER_ENV_NAMES,
	MARKER_NAME,
	"NODE_USE_ENV_PROXY",
	"TMPDIR",
	"TMP",
	"TEMP",
	"XDG_STATE_HOME",
	"XDG_DATA_HOME",
	"XDG_RUNTIME_DIR",
	"MAVEN_OPTS",
	"GOTELEMETRY",
	...Object.keys(CACHE_DIRS),
] as const;

/**
 * The names of `envAllow` that may pass. A secret-pattern name never enters the sandbox, whatever the policy says
 * (a tightening over the plan's list: R-5 keeps credentials out of the sandbox).
 */
export const passableEnvAllow = (envAllow: readonly string[]): string[] =>
	envAllow.filter((name) => !isSecretName(name));

/** The sandbox environment: exactly the allowlist, the marker, and ikeda's settings. */
export function sandboxEnv(
	host: Readonly<Record<string, string | undefined>>,
	options: {
		envAllow: readonly string[];
		paths: SandboxPaths;
		marker: string;
		/**
		 * The broker channel's token and URL, for bash commands, when the git broker serves the session, its URL and the
		 * hosts it brokers (`gitBrokerConfig`), and when the gh broker does, the URL the `gh` shim posts to.
		 */
		broker?: {
			token: string;
			url: string;
			git?: { url: string; hosts: readonly string[] };
			gh?: { url: string };
		};
		/**
		 * The `gh` shim's directory (`broker/gh.ts` `GH_SHIM_DIR`), put first on PATH for bash commands, so `gh` is always
		 * the shim and never a host `gh`.
		 */
		ghShimDir?: string;
	},
): Record<string, string> {
	const env: Record<string, string> = {};
	const pass = new Set<string>([...PASSED_NAMES, ...passableEnvAllow(options.envAllow)]);
	const git = options.broker?.git;
	for (const [name, value] of Object.entries(host)) {
		if (value === undefined || (BROKER_ENV_NAMES as readonly string[]).includes(name)) continue;
		if (git && (isGitConfigName(name) || name === "GIT_TERMINAL_PROMPT")) continue;
		if (pass.has(name) || (name.startsWith("LC_") && !isSecretName(name))) env[name] = value;
	}
	const { sessionTmp, userCache, userState } = options.paths;
	env[MARKER_NAME] = options.marker;
	// node's fetch ignores the proxy variables without it (G-0.7), and srt sets it on windows only.
	env.NODE_USE_ENV_PROXY = "1";
	env.TMPDIR = sessionTmp;
	env.TMP = sessionTmp;
	env.TEMP = sessionTmp;
	env.XDG_STATE_HOME = userState;
	env.XDG_DATA_HOME = posix.join(userState, "data");
	// Per session, never the host's or another session's (G-0.11, G-0.12 orchestrator decision).
	env.XDG_RUNTIME_DIR = sessionRuntimeDir(sessionTmp);
	for (const [name, dir] of Object.entries(CACHE_DIRS)) env[name] = posix.join(userCache, dir);
	env.MAVEN_OPTS = `-Dmaven.repo.local=${posix.join(userCache, "m2")}`;
	env.GOTELEMETRY = "off";
	if (options.ghShimDir !== undefined)
		env.PATH = env.PATH === undefined || env.PATH === "" ? options.ghShimDir : `${options.ghShimDir}:${env.PATH}`;
	if (options.broker) {
		env.IKEDA_BROKER_TOKEN = options.broker.token;
		env.IKEDA_BROKER_URL = options.broker.url;
		if (options.broker.gh) env.IKEDA_GH_BROKER_URL = options.broker.gh.url;
	}
	if (git && options.broker) {
		Object.assign(env, gitConfigEnv(gitBrokerConfig(git.url, git.hosts, options.broker.token)));
		env.GIT_TERMINAL_PROMPT = "0";
	}
	return env;
}

/** The names the sandbox may show: what `sandboxEnv` can produce, plus what srt sets and what a shell sets itself. */
export const SHELL_SET_NAMES = ["PWD", "OLDPWD", "SHLVL", "_"] as const;

export function allowedNames(envAllow: readonly string[], srtSet: readonly string[]): (name: string) => boolean {
	const fixed = new Set<string>([
		...PASSED_NAMES,
		...passableEnvAllow(envAllow),
		...SET_NAMES,
		...srtSet,
		...SHELL_SET_NAMES,
	]);
	return (name) => fixed.has(name) || name.startsWith("LC_") || GIT_CONFIG_ENTRY.test(name);
}

export interface ExecOptions {
	onData: (data: Buffer) => void;
	signal?: AbortSignal;
	timeout?: number;
	env?: NodeJS.ProcessEnv;
}

/** pi's local shell execution (`createLocalBashOperations().exec`), injected from `src/pi`. */
export type LocalExec = (command: string, cwd: string, options: ExecOptions) => Promise<{ exitCode: number | null }>;

export interface WrapRecord {
	toolCallId: string;
	profileHash: string;
	kind: ProfileKind;
	/** srt's names for the variables it set in this wrap (`--setenv`). */
	srtSet: string[];
	exitCode?: number | null;
	/** What the post-command scan reverted or kept after this command, when it ran the scan. */
	scan?: ScanReport;
}

/** The post-command scan around each foreground command (`scan/scan.ts` `PostCommandScan`). */
export interface CommandScan {
	/**
	 * Before the command's profile: waits until the foreground command before it was reviewed, then takes a snapshot. A
	 * widened command passes its paths, which the scan walks as writable roots, as its wrap does. Rejects when `signal`
	 * aborts while it waits.
	 */
	begin(id: string, widen?: readonly string[], signal?: AbortSignal): Promise<void>;
	/** The write denies the command's wrap carries. */
	covered(id: string, denyWrite: readonly string[]): void;
	/** The paths the human approved this command to write (`approval/lane.ts`): kept by its review, not reverted. */
	approve(id: string, paths: readonly string[]): void;
	/** After the kill: reviews the command, returns its report, and admits the next one. Never rejects. */
	end(id: string, clean: boolean): Promise<ScanReport | undefined>;
	/** For a command that never ran (its profile or wrap failed first): admits the next one without a review. */
	cancel(id: string): void;
}

export interface RunnerDeps {
	backend: SandboxBackend;
	ledger: CleanupLedger;
	localExec: LocalExec;
	/**
	 * A widening's paths after every check its profile makes (`SandboxSession.validateWidening`), or a ProfileError. The
	 * runner passes exactly these to the scan's snapshot and to the profile.
	 */
	validateWidening: (widen: readonly string[]) => Promise<string[]>;
	/**
	 * The paths of one protected command after the lane's checks (`SandboxSession.validateProtected`): each as named, with
	 * its parent's symlinks resolved, and canonical, or a ProfileError. The dialog showed the set it returned before the
	 * command reached the runner. The runner calls it again once the scan admitted the command, refuses the command when
	 * the set differs from the approved one (a symlink changed since the dialog), and passes the approved set to the
	 * profile and the scan. Absent, a protected command is refused.
	 */
	validateProtected?: (paths: readonly string[]) => Promise<string[]>;
	/**
	 * The current profile of a kind. Waits for the first index build. Runs the host-side prewrap. A widened profile takes
	 * the paths `validateWidening` returned, and throws a ProfileError when they no longer pass its checks. Rejects when
	 * `signal` aborts during a widened profile's walk.
	 */
	profile: (kind: ProfileKind, widen?: readonly string[], signal?: AbortSignal) => Promise<Profile>;
	env: (marker: string) => Record<string, string>;
	killTree: (record: KillRecord) => Promise<boolean>;
	/** Closes the session. */
	close: (reason: string) => void;
	audit: (kind: string, data: Record<string, Json>) => void;
	/** srt's names for its own variables, read from a wrapped command. */
	srtSetNames: (wrapped: string) => string[];
	newMarker?: () => string;
	/**
	 * The reads a command's wrap carries so its processes can be found by its marker, made on the host before the wrap
	 * (`cleanup.ts` `CommandKiller.markerReads`, macos only). Throws when they cannot be made, which closes the session.
	 */
	markerReads?: (marker: string) => MarkerReads;
	/** The post-command scan, for the narrow and widened profiles. */
	scan?: CommandScan;
	/** Whether a command's working directory is a directory, checked just before it is handed over. Default: node's stat. */
	isDirectory?: (path: string) => boolean;
	/** The widening exclusivity lock: widened commands hold it alone, every other command shared. */
	lock?: ExclusivityLock;
}

const nodeIsDirectory = (path: string): boolean => {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
};

/** pi's message for a working directory that does not exist, which it gives before it spawns. */
export const missingCwdMessage = (cwd: string): string =>
	`Working directory does not exist: ${cwd}\nCannot execute bash commands.`;

const isAbort = (error: unknown, signal: AbortSignal | undefined): boolean =>
	signal?.aborted === true || (error instanceof Error && error.name === "AbortError");

export const CLOSED_MESSAGE = "ikeda: the session is closed, so this command did not run";

export class SandboxRunner {
	readonly records = new Map<string, WrapRecord>();
	private readonly deps: RunnerDeps;
	private readonly running = new Set<AbortController>();
	/** Each started command until its scan ended, for `drain`. */
	private readonly unfinished = new Set<Promise<void>>();
	/**
	 * The foreground commands handed to the shell whose processes are not all killed yet, by id: at most one, since the
	 * scan admits one.
	 */
	private readonly foreground = new Map<string, string>();
	private closed = false;

	constructor(deps: RunnerDeps) {
		this.deps = deps;
	}

	/** Commands started and not finished, queued ones included. */
	get active(): number {
		return this.running.size;
	}

	/**
	 * The foreground command running now, which the network plane shows the judge with a first contact (L-027). A
	 * background command never counts (deferred, L-128).
	 */
	activeCommand(): string | undefined {
		return [...this.foreground.values()].at(-1);
	}

	/** Aborts every command, running or queued, which kills its tree (G-0.9). Used when the session closes. */
	abortAll(): void {
		for (const controller of this.running) controller.abort();
	}

	/** Whether the runner was closed, as the session's close and stop do first. */
	isClosed(): boolean {
		return this.closed;
	}

	/** Refuses every later command and aborts every started one. A command queued at the close never runs. */
	close(): void {
		this.closed = true;
		this.abortAll();
	}

	/** Resolves once every started command has ended, a foreground one's post-command scan included. */
	async drain(): Promise<void> {
		while (this.unfinished.size > 0) await Promise.all([...this.unfinished]);
	}

	/** Throws once the runner was closed, as the session's close does: nothing sandboxed starts after it. */
	refuseIfClosed(): void {
		if (this.closed) throw new Error(CLOSED_MESSAGE);
	}

	/**
	 * Runs one command in a fresh wrap. `id` is the tool call id, or a generated one for `!` commands. A widened command
	 * holds the exclusivity lock alone, any other shared, each for `id`, so a call nested in one holding the lock shared
	 * joins that hold, or for a widened command is refused at once (`ExclusivityLock`). `preflight` runs after the wrap,
	 * just before the command is handed to the shell, and refuses the command when it throws.
	 */
	async exec(
		id: string,
		command: string,
		cwd: string,
		options: ExecOptions,
		kind: ProfileKind = "narrow",
		widen?: readonly string[],
		preflight?: () => void,
	): Promise<{ exitCode: number | null }> {
		this.refuseIfClosed();
		const lock = this.deps.lock;
		const run = () => this.run(id, command, cwd, options, kind, widen, preflight);
		if (!lock) return run();
		try {
			return await (kind === "widened"
				? lock.exclusive(run, options.signal, id)
				: lock.shared(run, options.signal, id));
		} catch (error) {
			if (this.closed && isAbort(error, options.signal)) throw new Error(CLOSED_MESSAGE);
			throw error;
		}
	}

	private async run(
		id: string,
		command: string,
		cwd: string,
		options: ExecOptions,
		kind: ProfileKind,
		widen: readonly string[] | undefined,
		preflight: (() => void) | undefined,
	): Promise<{ exitCode: number | null }> {
		const { deps } = this;
		this.refuseIfClosed();
		// Registered before the first await, so a close while the command waits for its profile or wrap aborts it.
		const own = new AbortController();
		this.running.add(own);
		let ended = () => {};
		const unfinished = new Promise<void>((resolve) => {
			ended = resolve;
		});
		this.unfinished.add(unfinished);
		const signal = options.signal ? AbortSignal.any([options.signal, own.signal]) : own.signal;
		let release: ReturnType<CleanupLedger["counted"]> | undefined;
		let marker: string | undefined;
		let record: WrapRecord | undefined;
		const scan = kind === "background" ? undefined : deps.scan;
		let scanning = false;
		/** Whether the command was handed to the shell, after which only a review may let the next one in. */
		let spawned = false;
		try {
			// A widening's paths are checked once, here, and the scan and the profile both get exactly what passed.
			let checked: string[] | undefined;
			const validated = async (check: () => Promise<string[]>): Promise<string[]> => {
				try {
					return await check();
				} catch (error) {
					if (!(error instanceof ProfileError))
						deps.close(`sandbox profile unavailable: ${error instanceof Error ? error.message : String(error)}`);
					throw error;
				}
			};
			if (kind === "protected" && !deps.validateProtected)
				throw new ProfileError("ikeda has no protected lane for this runner");
			if (kind === "widened") {
				checked = await validated(() => deps.validateWidening(widen ?? []));
				this.refuseIfClosed();
			}
			if (scan) {
				try {
					// A protected command's approved paths are not roots to walk: its review keeps changes to them.
					await scan.begin(id, kind === "widened" ? checked : undefined, signal);
				} catch (error) {
					// A command waiting for the one before it when the session closed never runs.
					if (this.closed && error instanceof Error && error.name === "AbortError") throw new Error(CLOSED_MESSAGE);
					throw error;
				}
				scanning = true;
				this.refuseIfClosed();
			}
			if (kind === "protected" && deps.validateProtected) {
				// Checked again once admitted, so no change between the dialog and the wrap slips through: the approved set
				// itself goes to the profile and the scan, and a set that no longer matches it refuses the command.
				const approved = [...new Set(widen ?? [])].sort();
				const validate = deps.validateProtected;
				const now = [...new Set(await validated(() => validate(approved)))].sort();
				if (now.length !== approved.length || now.some((path, i) => path !== approved[i]))
					throw new ProfileError(
						`the approved paths changed since the human approved them (${approved.join(", ")} now check as ${now.join(", ")}), so the command did not run`,
					);
				checked = approved;
				this.refuseIfClosed();
			}
			let profile: Profile;
			try {
				profile = await deps.profile(kind, checked, signal);
			} catch (error) {
				// A refused widening is the caller's mistake, not a broken sandbox. An aborted walk is neither.
				const aborted = isAbort(error, signal);
				if (!(error instanceof ProfileError) && !aborted)
					deps.close(`sandbox profile unavailable: ${error instanceof Error ? error.message : String(error)}`);
				if (aborted && this.closed) throw new Error(CLOSED_MESSAGE);
				throw error;
			}
			this.refuseIfClosed();
			if (scanning) {
				scan?.covered(id, profile.denyWrite);
				if (kind === "protected") scan?.approve(id, checked ?? []);
			}
			if (!deps.backend.alive()) {
				deps.close("the srt SandboxManager was lost");
				throw new Error("ikeda: the sandbox is gone, so the session is closed");
			}
			// The marker is made before the wrap, whose profile may read-deny its file (macos). It goes into the
			// command's environment and to the kill only once the command is handed over.
			const commandMarker = (deps.newMarker ?? (() => randomBytes(16).toString("hex")))();
			let wrapProfile: Profile;
			try {
				wrapProfile = withMarkerReads(profile, deps.markerReads?.(commandMarker) ?? NO_MARKER_READS);
			} catch (error) {
				deps.close(`a command's marker could not be made: ${error instanceof Error ? error.message : String(error)}`);
				throw error;
			}
			let wrapped: string;
			try {
				wrapped = await deps.backend.wrap(command, wrapProfile, signal, id);
			} catch (error) {
				// A wrap that threw gave its count back itself (G-0.9 S3), so there is nothing to clean up.
				if (!isAbort(error, signal) && !this.closed)
					deps.close(`srt could not wrap a command: ${error instanceof Error ? error.message : String(error)}`);
				if (this.closed) throw new Error(CLOSED_MESSAGE);
				throw error;
			}
			// From here the wrap counts, and the finally below gives the count back exactly once (or holds it).
			release = deps.ledger.counted(id);
			// A wrap that finished after the close is never run. Its count goes back like any never-run wrap's.
			this.refuseIfClosed();
			signal.throwIfAborted();
			// A working directory found missing here is a command that never launched. One that goes missing after this
			// check makes pi's exec throw before its spawn too, but the runner cannot tell that from a later failure.
			if (!(deps.isDirectory ?? nodeIsDirectory)(cwd)) throw new Error(missingCwdMessage(cwd));
			preflight?.();
			record = { toolCallId: id, profileHash: profileHash(profile), kind, srtSet: deps.srtSetNames(wrapped) };
			this.records.set(id, record);
			marker = commandMarker;
			spawned = true;
			if (kind !== "background") this.foreground.set(id, command);
			const result = await deps.localExec(wrapped, cwd, { ...options, signal, env: deps.env(marker) });
			record.exitCode = result.exitCode;
			return result;
		} finally {
			this.running.delete(own);
			try {
				let clean = true;
				try {
					clean = release ? await this.finish(id, release, marker, record, kind) : true;
				} finally {
					// Only once its survivors were killed: until then one may still open a connection in its name.
					this.foreground.delete(id);
				}
				if (scanning && !spawned) scan?.cancel(id);
				else if (scanning) {
					const report = await scan?.end(id, clean);
					if (record && report) record.scan = report;
				}
			} finally {
				this.unfinished.delete(unfinished);
				ended();
			}
		}
	}

	/**
	 * After a counted wrap: kill what is left of the command, then give the count back. When the kill fails or throws,
	 * the count is held for good (srt's cleanup would remove mount points a survivor may still use) and the session
	 * closes. The wrap is audited either way. Returns whether no process of the command is left.
	 */
	private async finish(
		id: string,
		release: ReturnType<CleanupLedger["counted"]>,
		marker: string | undefined,
		record: WrapRecord | undefined,
		kind: ProfileKind,
	): Promise<boolean> {
		const { deps } = this;
		let failure: string | undefined;
		if (marker !== undefined) {
			try {
				if (!(await deps.killTree({ marker }))) failure = `a sandboxed process of ${id} survived three kill attempts`;
			} catch (error) {
				failure = `the process tree of ${id} could not be killed: ${error instanceof Error ? error.message : String(error)}`;
			}
		}
		if (failure === undefined) release.release();
		else deps.close(failure);
		if (record)
			deps.audit("wrap", {
				toolCallId: id,
				profileHash: record.profileHash,
				profile: kind,
				exitCode: record.exitCode ?? null,
			});
		return failure === undefined;
	}
}

/** Output that suggests the sandbox refused something. */
const REFUSAL =
	/Read-only file system|Permission denied|Operation not permitted|blocked-by-sandbox-runtime|ikeda refused/;

export const PARTIAL_EFFECTS_HINT =
	"ikeda: the sandbox refused part of this command, which may have had partial effects before the refusal. " +
	"Check what it changed before rerunning it. Writes outside the allowed directories need widening, which arrives with the judge.";

/** The hint to append to a failed command's output, or undefined when nothing suggests a refusal. */
export function refusalHint(output: string, exitCode: number | null): string | undefined {
	return exitCode !== 0 && REFUSAL.test(output) ? PARTIAL_EFFECTS_HINT : undefined;
}

/** git's message for a file it could not update in the working tree, with the file's path. */
const GIT_FILE_FAILURE =
	/(?:unable to (?:unlink(?: old)?|create(?: file)?|write(?: file)?|open)|cannot create|failed to (?:unlink|create))\s+'?([^':\n]+?)'?(?::|\s|$)/gi;

/**
 * The hint for a git command that failed on a kernel-denied tracked protected file (a `pull` touching `AGENTS.md`):
 * updating one goes through the human (design "Protected paths and the post-command scan"). Undefined unless the
 * command runs git, failed with a refusal, and git names a path holding a protected working-tree name.
 */
export function gitProtectedHint(command: string, output: string, exitCode: number | null): string | undefined {
	if (exitCode === 0 || !/(?:^|[\s;&|(])git\s/.test(command) || !REFUSAL.test(output)) return undefined;
	const paths = [...output.matchAll(GIT_FILE_FAILURE)].map((match) => match[1] ?? "");
	const hit = paths.find((path) => path.split("/").some((part) => isProtectedWorkingTreeName(part, true)));
	if (hit === undefined) return undefined;
	return (
		`ikeda: git could not update ${hit}, a protected file the sandbox keeps read-only. Updating a tracked protected ` +
		"file goes through the human: ask the human to run this git command outside the sandbox, and do not try to work around it."
	);
}

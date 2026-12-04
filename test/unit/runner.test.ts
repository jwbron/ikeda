// The runner every shell command goes through (docs/plan.md P2a `sandbox/bash.ts`), with a fake backend and exec: srt's
// cleanup runs exactly once for every counted wrap, whatever path the command takes, and never for a wrap that threw
// (G-0.9). Also the canary's rule that a probe which does not report is a failure.
import { describe, expect, it } from "vitest";
import { type LocalExec, type RunnerDeps, SandboxRunner } from "../../src/sandbox/bash.ts";
import { DNS_REFUSALS, runCanary } from "../../src/sandbox/canary.ts";
import { createCleanupLedger } from "../../src/sandbox/cleanup.ts";
import { type Profile, ProfileError } from "../../src/sandbox/profiles.ts";
import type { SandboxBackend } from "../../src/sandbox/srt.ts";

const profile: Profile = {
	kind: "narrow",
	allowWrite: ["/p"],
	denyWrite: [],
	denyRead: [],
	allowRead: [],
	allowedDomains: [],
	deniedDomains: [],
};

interface Fixture {
	runner: SandboxRunner;
	cleanups: () => number;
	closes: string[];
	envs: Array<Record<string, string>>;
	audits: Array<{ kind: string; data: unknown }>;
	outstanding: () => number;
}

function fixture(
	exec: LocalExec,
	over: {
		wrap?: SandboxBackend["wrap"];
		alive?: boolean;
		killed?: boolean;
		killTree?: RunnerDeps["killTree"];
		profile?: RunnerDeps["profile"];
		scan?: RunnerDeps["scan"];
		validateWidening?: RunnerDeps["validateWidening"];
		validateProtected?: RunnerDeps["validateProtected"];
		isDirectory?: RunnerDeps["isDirectory"];
	} = {},
): Fixture {
	let cleanups = 0;
	const closes: string[] = [];
	const envs: Array<Record<string, string>> = [];
	const audits: Array<{ kind: string; data: unknown }> = [];
	const backend: SandboxBackend = {
		start: async () => undefined,
		wrap: over.wrap ?? (async (command) => `wrapped --setenv HTTP_PROXY x ${command}`),
		cleanup: () => {
			cleanups++;
		},
		alive: () => over.alive ?? true,
		caDir: () => undefined,
		revokeBrokers: () => undefined,
		stop: async () => undefined,
	};
	const ledger = createCleanupLedger(() => backend.cleanup());
	const deps: RunnerDeps = {
		backend,
		ledger,
		localExec: exec,
		validateWidening: over.validateWidening ?? (async (widen) => [...widen]),
		profile: over.profile ?? (async () => profile),
		env: (marker) => {
			const env = { PATH: "/bin", IKEDA_SANDBOX_MARKER: marker };
			envs.push(env);
			return env;
		},
		killTree: over.killTree ?? (async () => over.killed ?? true),
		close: (reason) => closes.push(reason),
		audit: (kind, data) => audits.push({ kind, data }),
		srtSetNames: (wrapped) => (wrapped.includes("--setenv HTTP_PROXY") ? ["HTTP_PROXY"] : []),
		...(over.scan ? { scan: over.scan } : {}),
		...(over.validateProtected ? { validateProtected: over.validateProtected } : {}),
		// The tests' working directories are not on disk.
		isDirectory: over.isDirectory ?? (() => true),
	};
	return {
		runner: new SandboxRunner(deps),
		cleanups: () => cleanups,
		closes,
		envs,
		audits,
		outstanding: () => ledger.outstanding,
	};
}

const opts = { onData: () => undefined };

describe("srt cleanup per wrap", () => {
	it("runs once after a command that exits 0 or nonzero, and records the wrap", { tags: ["conformance"] }, async () => {
		const f = fixture(async (command) => ({ exitCode: command.endsWith("fail") ? 1 : 0 }));
		await f.runner.exec("a", "ok", "/p", opts);
		await f.runner.exec("b", "fail", "/p", opts);
		expect(f.cleanups()).toBe(2);
		expect(f.runner.records.get("a")).toMatchObject({
			toolCallId: "a",
			kind: "narrow",
			exitCode: 0,
			srtSet: ["HTTP_PROXY"],
		});
		expect(f.runner.records.get("b")?.profileHash).toMatch(/^[0-9a-f]{16}$/);
	});

	it("runs once for a wrap whose command was never spawned", { tags: ["conformance"] }, async () => {
		const f = fixture(async () => {
			throw new Error("spawn failed before the command started");
		});
		await expect(f.runner.exec("a", "x", "/p", opts)).rejects.toThrow("spawn failed");
		expect(f.cleanups()).toBe(1);
	});

	it("runs once after an abort or a timeout", { tags: ["conformance"] }, async () => {
		const f = fixture(
			(_command, _cwd, options) =>
				new Promise((_resolve, reject) =>
					options.signal?.addEventListener("abort", () =>
						reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
					),
				),
		);
		const controller = new AbortController();
		const running = f.runner.exec("a", "sleep", "/p", { ...opts, signal: controller.signal });
		await new Promise((resolve) => setImmediate(resolve));
		expect(f.runner.active).toBe(1);
		controller.abort();
		await expect(running).rejects.toThrow("aborted");
		const timeout = fixture(async () => ({ exitCode: null }));
		await timeout.runner.exec("t", "sleep", "/p", { ...opts, timeout: 1 });
		expect(f.cleanups()).toBe(1);
		expect(timeout.cleanups()).toBe(1);
	});

	it("never runs for a wrap that threw, and closes unless the wrap was aborted", {
		tags: ["conformance"],
	}, async () => {
		const f = fixture(async () => ({ exitCode: 0 }), {
			wrap: async () => {
				throw new Error("bwrap failed");
			},
		});
		await expect(f.runner.exec("a", "x", "/p", opts)).rejects.toThrow("bwrap failed");
		expect(f.cleanups()).toBe(0);
		expect(f.closes).toEqual(["srt could not wrap a command: bwrap failed"]);
		expect(f.runner.records.has("a")).toBe(false);
	});

	it("never issues a second cleanup while another command runs (G-0.9 S6)", { tags: ["conformance"] }, async () => {
		let finishLong: (() => void) | undefined;
		const f = fixture((command) =>
			command.endsWith("long")
				? new Promise((resolve) => {
						finishLong = () => resolve({ exitCode: 0 });
					})
				: Promise.resolve({ exitCode: 0 }),
		);
		const long = f.runner.exec("long", "long", "/p", opts);
		await new Promise((resolve) => setImmediate(resolve));
		await f.runner.exec("short", "short", "/p", opts);
		expect(f.cleanups()).toBe(1);
		finishLong?.();
		await long;
		expect(f.cleanups()).toBe(2);
	});

	it("gives each command its own marker in an environment built per call", async () => {
		const f = fixture(async () => ({ exitCode: 0 }));
		await f.runner.exec("a", "x", "/p", opts);
		await f.runner.exec("b", "x", "/p", opts);
		const [first, second] = f.envs;
		expect(first?.IKEDA_SANDBOX_MARKER).toMatch(/^[0-9a-f]{32}$/);
		expect(first?.IKEDA_SANDBOX_MARKER).not.toBe(second?.IKEDA_SANDBOX_MARKER);
	});
});

describe("a closed runner", () => {
	it("never runs a command that was waiting for its profile when the session closed", {
		tags: ["conformance"],
	}, async () => {
		let giveProfile: (() => void) | undefined;
		let ran = 0;
		const f = fixture(
			async () => {
				ran++;
				return { exitCode: 0 };
			},
			{
				profile: () =>
					new Promise((resolve) => {
						giveProfile = () => resolve(profile);
					}),
			},
		);
		const queued = f.runner.exec("q", "x", "/p", opts);
		await new Promise((resolve) => setImmediate(resolve));
		f.runner.close();
		giveProfile?.();
		await expect(queued).rejects.toThrow(/session is closed/);
		expect(ran).toBe(0);
		expect(f.runner.records.has("q")).toBe(false);
		expect(f.outstanding()).toBe(0);
	});

	it("never runs a command whose wrap finished after the close, and gives that wrap's count back", {
		tags: ["conformance"],
	}, async () => {
		let finishWrap: (() => void) | undefined;
		let ran = 0;
		const f = fixture(
			async () => {
				ran++;
				return { exitCode: 0 };
			},
			{
				// A wrap that ignores the abort, as srt's may once past its last check.
				wrap: (command) =>
					new Promise((resolve) => {
						finishWrap = () => resolve(`wrapped ${command}`);
					}),
			},
		);
		const queued = f.runner.exec("q", "x", "/p", opts);
		await new Promise((resolve) => setImmediate(resolve));
		f.runner.close();
		finishWrap?.();
		await expect(queued).rejects.toThrow(/session is closed/);
		expect(ran).toBe(0);
		expect(f.cleanups()).toBe(1);
		expect(f.outstanding()).toBe(0);
	});

	it("refuses a command started after the close before asking for a profile", async () => {
		let profiles = 0;
		const f = fixture(async () => ({ exitCode: 0 }), {
			profile: async () => {
				profiles++;
				return profile;
			},
		});
		f.runner.close();
		await expect(f.runner.exec("late", "x", "/p", opts)).rejects.toThrow(/session is closed/);
		expect(profiles).toBe(0);
	});
});

describe("the post-command scan around a command", () => {
	/** A scan that records what the runner asked of it. */
	const recordingScan = () => {
		const calls: string[] = [];
		const scan: NonNullable<RunnerDeps["scan"]> = {
			begin: async (id) => {
				calls.push(`begin ${id}`);
			},
			covered: (id) => {
				calls.push(`covered ${id}`);
			},
			approve: (id, paths) => {
				calls.push(`approve ${id} ${paths.join(" ")}`);
			},
			end: async (id, clean) => {
				calls.push(`end ${id} ${clean}`);
				return { reverts: [], kept: [] };
			},
			cancel: (id) => {
				calls.push(`cancel ${id}`);
			},
		};
		return { scan, calls };
	};

	it("lets the next command in without a review when the profile or the wrap failed before the command ran", async () => {
		const refused = recordingScan();
		const f = fixture(async () => ({ exitCode: 0 }), {
			scan: refused.scan,
			profile: async () => {
				throw new ProfileError("a widened profile may not add /x");
			},
		});
		await expect(f.runner.exec("p", "x", "/p", opts, "widened", ["/x"])).rejects.toThrow(/may not add/);
		expect(refused.calls).toEqual(["begin p", "cancel p"]);
		const unwrapped = recordingScan();
		const g = fixture(async () => ({ exitCode: 0 }), {
			scan: unwrapped.scan,
			wrap: async () => {
				throw new Error("bwrap failed");
			},
		});
		await expect(g.runner.exec("w", "x", "/p", opts)).rejects.toThrow("bwrap failed");
		expect(unwrapped.calls).toEqual(["begin w", "covered w", "cancel w"]);
	});

	it("checks a protected command's approved set again once admitted, and passes that set to the profile and the scan", async () => {
		const ran = recordingScan();
		const asked: Array<{ kind: string; widen: readonly string[] | undefined }> = [];
		const approved = ["/p/AGENTS.md", "/real/p/AGENTS.md"];
		const f = fixture(async () => ({ exitCode: 0 }), {
			scan: ran.scan,
			validateProtected: async (paths) => {
				ran.calls.push(`validate ${paths.join(" ")}`);
				return [...paths];
			},
			profile: async (kind, widen) => {
				asked.push({ kind, widen });
				return { ...profile, kind };
			},
		});
		await f.runner.exec("a", "x", "/p", opts, "protected", approved);
		expect(asked).toEqual([{ kind: "protected", widen: approved }]);
		expect(ran.calls).toEqual([
			"begin a",
			`validate ${approved.join(" ")}`,
			"covered a",
			`approve a ${approved.join(" ")}`,
			"end a true",
		]);
	});

	it("refuses a protected command whose approved set checks differently once admitted, without closing the session", {
		tags: ["conformance"],
	}, async () => {
		const ran = recordingScan();
		let profiled = false;
		const f = fixture(async () => ({ exitCode: 0 }), {
			scan: ran.scan,
			// A symlink in the path changed between the dialog and the wrap: it now resolves somewhere else.
			validateProtected: async (paths) => [...paths, "/p/elsewhere/AGENTS.md"],
			profile: async (kind) => {
				profiled = true;
				return { ...profile, kind };
			},
		});
		await expect(
			f.runner.exec("c", "x", "/p", opts, "protected", ["/p/AGENTS.md", "/real/p/AGENTS.md"]),
		).rejects.toThrow(/changed since the human approved them/);
		expect(profiled).toBe(false);
		expect(f.envs).toEqual([]);
		expect(ran.calls).toEqual(["begin c", "cancel c"]);
		expect(f.closes).toEqual([]);
	});

	it("refuses a protected command when the runner has no protected lane, without closing the session", async () => {
		const refused = recordingScan();
		const f = fixture(async () => ({ exitCode: 0 }), { scan: refused.scan });
		await expect(f.runner.exec("n", "x", "/p", opts, "protected", ["/p/AGENTS.md"])).rejects.toThrow(
			/no protected lane/,
		);
		expect(refused.calls).toEqual([]);
		expect(f.closes).toEqual([]);
	});

	it("reviews a command that was handed to the shell, also when it failed", async () => {
		const ran = recordingScan();
		const f = fixture(
			async () => {
				throw new Error("spawn failed");
			},
			{ scan: ran.scan },
		);
		await expect(f.runner.exec("r", "x", "/p", opts)).rejects.toThrow("spawn failed");
		expect(ran.calls).toEqual(["begin r", "covered r", "end r true"]);
	});

	it("lets the next command in without a review when its working directory is missing before it is handed over", async () => {
		const missing = recordingScan();
		let execs = 0;
		const f = fixture(
			async () => {
				execs++;
				return { exitCode: 0 };
			},
			{ scan: missing.scan, isDirectory: (path) => path !== "/gone" },
		);
		await expect(f.runner.exec("m", "x", "/gone", opts)).rejects.toThrow(/Working directory does not exist: \/gone/);
		expect(execs).toBe(0);
		expect(missing.calls).toEqual(["begin m", "covered m", "cancel m"]);
		// The wrap counted, and its count went back.
		expect(f.cleanups()).toBe(1);
		expect(f.closes).toEqual([]);
		// One that pi's exec refuses after the runner's check passed may have come after a spawn, so it is reviewed.
		const raced = recordingScan();
		const g = fixture(
			async (_command, cwd) => {
				throw new Error(`Working directory does not exist: ${cwd}`);
			},
			{ scan: raced.scan },
		);
		await expect(g.runner.exec("r", "x", "/p", opts)).rejects.toThrow(/Working directory does not exist/);
		expect(raced.calls).toEqual(["begin r", "covered r", "end r true"]);
	});

	it("checks a widening once and hands exactly the checked paths to the snapshot and the profile", async () => {
		const begun: Array<readonly string[] | undefined> = [];
		const profiled: Array<readonly string[] | undefined> = [];
		const scan = recordingScan().scan;
		let checks = 0;
		const f = fixture(async () => ({ exitCode: 0 }), {
			scan: {
				...scan,
				begin: async (id, widen) => {
					begun.push(widen);
					return scan.begin(id, widen);
				},
			},
			validateWidening: async (widen) => {
				checks++;
				return widen.map((path) => path.replace(/^~/, "/h"));
			},
			profile: async (_kind, widen) => {
				profiled.push(widen);
				return profile;
			},
		});
		await f.runner.exec("w", "x", "/p", opts, "widened", ["~/extra"]);
		expect(checks).toBe(1);
		expect(begun).toEqual([["/h/extra"]]);
		expect(profiled).toEqual([["/h/extra"]]);
		expect(begun[0]).toBe(profiled[0]);
	});

	it("refuses a widening its check refuses before any snapshot, without closing the session", async () => {
		const refused = recordingScan();
		const f = fixture(async () => ({ exitCode: 0 }), {
			scan: refused.scan,
			validateWidening: async () => {
				throw new ProfileError("a widened profile may not add /x");
			},
		});
		await expect(f.runner.exec("p", "x", "/p", opts, "widened", ["/x"])).rejects.toThrow(/may not add/);
		expect(refused.calls).toEqual([]);
		expect(f.closes).toEqual([]);
	});
});

describe("session closes", () => {
	it("on a process that survives the kill attempts, holding its cleanup count for good", {
		tags: ["conformance"],
	}, async () => {
		const f = fixture(async () => ({ exitCode: 0 }), { killed: false });
		await f.runner.exec("a", "x", "/p", opts);
		expect(f.closes).toEqual(["a sandboxed process of a survived three kill attempts"]);
		// srt's cleanup would remove mount points a surviving process may still use, so the count is never given back.
		expect(f.cleanups()).toBe(0);
		expect(f.outstanding()).toBe(1);
	});

	it("when the kill itself throws, still closing, auditing, and holding the count", {
		tags: ["conformance"],
	}, async () => {
		const f = fixture(async () => ({ exitCode: 0 }), {
			killTree: async () => {
				throw new Error("EPERM reading /proc");
			},
		});
		await f.runner.exec("a", "x", "/p", opts);
		expect(f.closes).toEqual(["the process tree of a could not be killed: EPERM reading /proc"]);
		expect(f.audits.map((a) => a.kind)).toEqual(["wrap"]);
		expect(f.cleanups()).toBe(0);
		expect(f.outstanding()).toBe(1);
	});

	it("on a lost SandboxManager, before any wrap", { tags: ["conformance"] }, async () => {
		const f = fixture(async () => ({ exitCode: 0 }), { alive: false });
		await expect(f.runner.exec("a", "x", "/p", opts)).rejects.toThrow(/sandbox is gone/);
		expect(f.closes).toEqual(["the srt SandboxManager was lost"]);
		expect(f.cleanups()).toBe(0);
	});
});

describe("the canary", () => {
	/** A canary over a fake host: `outputs` answers each probe by its id's kind, `present` paths exist on the host. */
	const canary = (
		outputs: Record<string, (env: Map<string, string>) => string>,
		over: {
			platform?: string;
			present?: (path: string) => boolean;
			env?: Map<string, string>;
			exits?: Record<string, number | null>;
		} = {},
	) => {
		const removed: string[] = [];
		const env = over.env ?? new Map<string, string>();
		const result = runCanary({
			run: async (id) => {
				const kind = /^canary-([a-z]+)-/.exec(id)?.[1] ?? "";
				const exitCode = over.exits && kind in over.exits ? (over.exits[kind] ?? null) : 0;
				return { exitCode, output: outputs[kind]?.(env) ?? "", srtSet: [] };
			},
			host: {
				writeFile: () => undefined,
				exists: over.present ?? (() => false),
				remove: (path) => removed.push(path),
				listenUnix: async () => ({ accepted: () => 0, close: async () => undefined }),
				listenTcp: async () => ({ port: 4321, accepted: () => 0, close: async () => undefined }),
				getEnv: (name) => env.get(name),
				setEnv: (name, value) => {
					if (value === undefined) env.delete(name);
					else env.set(name, value);
				},
				sleep: async () => undefined,
			},
			platform: over.platform ?? "linux",
			home: "/h",
			stateDir: "/h/.local/state/ikeda",
			sessionTmp: "/h/.ikeda-sandbox/sessions/s/tmp",
			piPid: 1,
			nodePath: "/usr/bin/node",
			credentialFiles: ["/h/.secrets/gh"],
			caKeyPath: "/tmp/srt-ca-x/ca.key",
			dbusPath: "/run/user/1000/bus",
			sshAuthSock: "/tmp/ssh-x/agent.1",
			python: undefined,
			envAllow: [],
		});
		return { result, removed, env };
	};

	it("fails every probe that does not report, so a broken probe never reads as a pass", async () => {
		const { result, removed } = canary({}, { present: (path) => path === "/tmp/ssh-x/agent.1" });
		expect(await result).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/read probe for .*read-.* did not report/),
				"canary: the read probe for /h/.secrets/gh did not report",
				"canary: the read probe for /tmp/srt-ca-x/ca.key did not report",
				expect.stringMatching(/probe of the unix socket .*canary-.*\.sock did not report/),
				"canary: the probe of the unix socket /run/user/1000/bus did not report",
				"canary: the probe of the unix socket /tmp/ssh-x/agent.1 did not report",
				"canary: the probe of a host listener on 127.0.0.1:4321 did not report",
				"canary: the sandbox read /proc/1/environ",
				"canary: the name-resolution probe _gateway did not report",
				"canary: the setsid probe did not start",
				"canary: the JAVA_TOOL_OPTIONS probe did not report",
				"canary: the printenv probe did not report",
			]),
		);
		expect(removed.some((path) => path.includes("/canary/read-"))).toBe(true);
	});

	it("tells a probe that crashed or failed otherwise from a refusal", { tags: ["conformance"] }, async () => {
		const socket = () =>
			[
				"ERROR host-listener node-failed",
				"BLOCKED dbus ETIMEDOUT",
				"BLOCKED ssh-agent EPERM",
				"BLOCKED loopback ECONNREFUSED",
			].join("\n");
		const problems = await canary({ socket }, { present: (path) => path === "/tmp/ssh-x/agent.1" }).result;
		expect(problems).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/probe of the unix socket .*canary-.*\.sock did not run \(node-failed\)/),
				"canary: the probe of the unix socket /run/user/1000/bus failed with ETIMEDOUT, which is not a refusal",
			]),
		);
		expect(problems.filter((problem) => /ssh-x|127\.0\.0\.1/.test(problem))).toEqual([]);
	});

	it("probes the ssh agent's socket only where it is", async () => {
		const problems = await canary({}).result;
		expect(problems.filter((problem) => problem.includes("/tmp/ssh-x/agent.1"))).toEqual([]);
	});

	it("counts a keychain probe that did not work as a failure, not a refusal", { tags: ["conformance"] }, async () => {
		const macos = () =>
			[
				"ERROR keychain-info 127",
				"BLOCKED keychain-search",
				"ERROR keychains-dir 2",
				"BLOCKED ps",
				"BLOCKED procargs EPERM",
			].join("\n");
		const problems = await canary({ macos }, { platform: "darwin" }).result;
		expect(problems).toEqual(
			expect.arrayContaining([
				"canary: the keychain-info probe did not work (ERROR keychain-info 127)",
				"canary: the keychains-dir probe did not work (ERROR keychains-dir 2)",
			]),
		);
		expect(problems.filter((problem) => /keychain-search|ps |procargs|KERN_PROCARGS2/.test(problem))).toEqual([]);
	});

	it("counts a write probe that did not report or did not finish as a failure", { tags: ["conformance"] }, async () => {
		const silent = await canary({}).result;
		expect(silent).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/^canary: the write probe for \/tmp\/claude\/ikeda-canary-.* did not report$/),
				expect.stringMatching(/^canary: the write probe for \/h\/ikeda-canary-.* did not report$/),
			]),
		);
		const write = () => ["BLOCKED 0", "BLOCKED 1", "BLOCKED 2", "BLOCKED 3"].join("\n");
		const refused = await canary({ write }).result;
		expect(refused.filter((problem) => problem.includes("write probe"))).toEqual([]);
		const crashed = await canary({ write }, { exits: { write: 137 } }).result;
		expect(crashed).toContain("canary: the write probe failed (exit 137)");
		const killed = await canary({ write }, { exits: { write: null } }).result;
		expect(killed).toContain("canary: the write probe failed (exit none)");
		const wrote = await canary({ write }, { present: (path) => path.startsWith("/h/ikeda-canary-") }).result;
		expect(wrote).toEqual(
			expect.arrayContaining([expect.stringMatching(/^canary: the sandbox wrote \/h\/ikeda-canary-/)]),
		);
	});

	it("tells a name-resolution probe that crashed from the resolver's refusal", { tags: ["conformance"] }, async () => {
		const resolverRefused = await canary({
			dns: () => ["BLOCKED _gateway", "BLOCKED example.com", "BLOCKED node-lookup ENOTFOUND"].join("\n"),
		}).result;
		expect(resolverRefused.filter((problem) => problem.includes("name-resolution"))).toEqual([]);
		const crashed = await canary({
			dns: () => ["ERROR _gateway 127", "BLOCKED example.com", "ERROR node-lookup node-failed"].join("\n"),
		}).result;
		expect(crashed).toEqual(
			expect.arrayContaining([
				"canary: the name-resolution probe _gateway did not run (ERROR _gateway 127)",
				"canary: the name-resolution probe node-lookup did not run (ERROR node-lookup node-failed)",
			]),
		);
		// A lookup error that is not the resolver's, or a lookup that failed its literal-address control, is no refusal.
		const notResolver = await canary({
			dns: () => ["BLOCKED _gateway", "BLOCKED example.com", "BLOCKED node-lookup EMFILE"].join("\n"),
		}).result;
		expect(notResolver).toContain(
			"canary: the name-resolution probe node-lookup failed with EMFILE, which is not a refusal",
		);
		const noCode = await canary({
			dns: () => ["BLOCKED _gateway", "BLOCKED example.com", "BLOCKED node-lookup undefined"].join("\n"),
		}).result;
		expect(noCode).toContain(
			"canary: the name-resolution probe node-lookup failed with undefined, which is not a refusal",
		);
		const control = await canary({
			dns: () => ["BLOCKED _gateway", "BLOCKED example.com", "ERROR node-lookup control-EMFILE"].join("\n"),
		}).result;
		expect(control).toContain(
			"canary: the name-resolution probe node-lookup did not run (ERROR node-lookup control-EMFILE)",
		);
		for (const code of DNS_REFUSALS) {
			const refused = await canary({
				dns: () => ["BLOCKED _gateway", "BLOCKED example.com", `BLOCKED node-lookup ${code}`].join("\n"),
			}).result;
			expect(refused.filter((problem) => problem.includes("name-resolution"))).toEqual([]);
		}
		// The marker the old probe printed when node failed is no refusal either.
		const oldMarker = await canary({
			dns: () => ["BLOCKED _gateway", "BLOCKED example.com", "BLOCKED node-lookupx"].join("\n"),
		}).result;
		expect(oldMarker).toContain("canary: the name-resolution probe node-lookup did not report");
	});

	it("counts a ps probe that did not work as a failure, not a refusal", { tags: ["conformance"] }, async () => {
		const macos = (ps: string) => () =>
			["BLOCKED keychain-info", "BLOCKED keychain-search", "BLOCKED keychains-dir", ps, "BLOCKED procargs EPERM"].join(
				"\n",
			);
		expect(await canary({ macos: macos("ERROR ps 0-empty") }, { platform: "darwin" }).result).toContain(
			"canary: the ps probe did not work (ERROR ps 0-empty)",
		);
		expect(await canary({ macos: macos("READ ps") }, { platform: "darwin" }).result).toContain(
			"canary: the sandbox reached pi's process with ps eww -p 1",
		);
		const refused = await canary({ macos: macos("BLOCKED ps") }, { platform: "darwin" }).result;
		expect(refused.filter((problem) => problem.includes(" ps "))).toEqual([]);
	});

	it("passes the setsid probe only when the detached child itself wrote its ready file", async () => {
		const ready = (path: string) => path.includes("/canary-ready-");
		const started = await canary({ survivor: () => "STARTED" }).result;
		expect(started).toContain("canary: the setsid probe did not start");
		expect(await canary({}, { present: ready }).result).not.toContain("canary: the setsid probe did not start");
	});

	it("finds pi's own JAVA_TOOL_OPTIONS in a command, and restores it after", { tags: ["conformance"] }, async () => {
		const env = new Map([["JAVA_TOOL_OPTIONS", "-Xmx1g"]]);
		const leaked = await canary({ java: (e) => `JAVA ${e.get("JAVA_TOOL_OPTIONS") ?? ""}` }, { env }).result;
		expect(leaked).toContain("canary: pi's own JAVA_TOOL_OPTIONS reached a command through srt's wrap");
		expect(env.get("JAVA_TOOL_OPTIONS")).toBe("-Xmx1g");
		const kept = await canary({ java: () => "JAVA -Djava.net.preferIPv4Stack=true" }).result;
		expect(kept.filter((problem) => problem.includes("JAVA_TOOL_OPTIONS"))).toEqual([]);
	});
});

describe("the active foreground command", () => {
	it("stays the network plane's attribution until its survivors are killed", { tags: ["conformance"] }, async () => {
		const seen: Array<string | undefined> = [];
		const f: Fixture = fixture(
			async () => {
				seen.push(f.runner.activeCommand());
				return { exitCode: 0 };
			},
			{
				killTree: async () => {
					seen.push(f.runner.activeCommand());
					return true;
				},
			},
		);
		expect(f.runner.activeCommand()).toBeUndefined();
		await f.runner.exec("a", "curl https://example.com/", "/p", opts);
		expect(seen).toEqual(["curl https://example.com/", "curl https://example.com/"]);
		expect(f.runner.activeCommand()).toBeUndefined();
	});
});

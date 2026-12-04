// The runner every shell command goes through (docs/plan.md P2a `sandbox/bash.ts`), with a fake backend and exec: srt's
// cleanup runs exactly once for every counted wrap, whatever path the command takes, and never for a wrap that threw
// (G-0.9). Also the canary's rule that a probe which does not report is a failure.
import { describe, expect, it } from "vitest";
import { type LocalExec, type RunnerDeps, SandboxRunner } from "../../src/sandbox/bash.ts";
import { runCanary } from "../../src/sandbox/canary.ts";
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
	it("fails every probe that does not report, so a broken probe never reads as a pass", async () => {
		const removed: string[] = [];
		const problems = await runCanary({
			run: async () => ({ exitCode: 0, output: "", srtSet: [] }),
			host: {
				writeFile: () => undefined,
				exists: () => false,
				remove: (path) => removed.push(path),
				listenUnix: async () => ({ accepted: () => 0, close: async () => undefined }),
				sleep: async () => undefined,
			},
			platform: "linux",
			home: "/h",
			stateDir: "/h/.local/state/ikeda",
			sessionTmp: "/h/.ikeda-sandbox/sessions/s/tmp",
			piPid: 1,
			nodePath: "/usr/bin/node",
			credentialFiles: ["/h/.secrets/gh"],
			caKeyPath: "/tmp/srt-ca-x/ca.key",
			dbusPath: "/run/user/1000/bus",
			envAllow: [],
		});
		expect(problems).toEqual(
			expect.arrayContaining([
				expect.stringMatching(/read probe for .*read-.* did not report/),
				"canary: the read probe for /h/.secrets/gh did not report",
				"canary: the read probe for /tmp/srt-ca-x/ca.key did not report",
				expect.stringMatching(/unix-socket probe for .*canary-.*\.sock did not report/),
				"canary: the unix-socket probe for /run/user/1000/bus did not report",
				"canary: the sandbox read /proc/1/environ",
				"canary: the name-resolution probe _gateway did not report",
				"canary: the setsid probe did not start",
				"canary: the printenv probe did not report",
			]),
		);
		expect(removed.some((path) => path.includes("/canary/read-"))).toBe(true);
	});
});

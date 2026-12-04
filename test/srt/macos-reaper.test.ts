// G-0.3 on macos (src/sandbox/macos-reaper.ts): the persistent sandbox_check() reaper finds and kills every process
// under one command's Seatbelt profile, background, nohup, double-forked, setsid, and env -i children included, in 100
// of 100 runs, each reap under the human's 150 ms budget, and leaves an unsandboxed process and another command's
// processes alone. The profile is srt's essentials for this question: everything allowed but a read of the command's
// own marker, plus ikeda's process-info rules (`macos-profile.ts`), under which `env -i /bin/sh` must still run.
//
// Also, with srt 0.0.83's own macos profile and ikeda's edit: a command cannot remove, replace, or add a marker file
// when a writable root covers the marker directory, and its processes are still found when a read deny covers it. A
// marker file the host finds removed or replaced fails the reap, a pid whose start time changed is never signalled, a
// process whose SIGSTOP the kernel dropped is stopped again before any SIGKILL, a killed process whose exit is not
// confirmed fails the reap even when a scan finds nothing, and is carried into the next attempt, which an empty scan
// cannot clear until that exit is confirmed, a reaper that ignores SIGTERM is killed at stop, and a reaper whose input
// breaks fails the request in flight and is killed.
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { wrapCommandWithSandboxMacOS } from "@anthropic-ai/sandbox-runtime/dist/sandbox/macos-sandbox-utils.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { editMacosWrap, PROCESS_INFO_DENY } from "../../src/sandbox/macos-profile.ts";
import {
	darwinLiveness,
	findPython3,
	MacosReaper,
	PYTHON_FLAGS,
	REAPER_SOURCE,
} from "../../src/sandbox/macos-reaper.ts";
import { sandboxTestBase } from "./sandbox-harness.ts";

const python = process.platform === "darwin" ? findPython3() : undefined;
const RUNS = 100;
const BUDGET_MS = 150;

/** Starts five children that try to outlive the command, each writing `<dir>/<i>-<kind>` 2 s later, then exits. */
const SPAWN = [
	"S='sleep 2; : > \"$1\"; while :; do sleep 1; done'",
	'sh -c "$S" x "$D/$I-bg" </dev/null >/dev/null 2>&1 &',
	'nohup sh -c "$S" x "$D/$I-nohup" </dev/null >/dev/null 2>&1 &',
	'( sh -c "$S" x "$D/$I-dfork" </dev/null >/dev/null 2>&1 & ) &',
	`/usr/bin/perl -MPOSIX -e 'fork and exit; POSIX::setsid(); exec @ARGV' sh -c "$S" x "$D/$I-setsid" </dev/null >/dev/null 2>&1 &`,
	'env -i /bin/sh -c "$S" x "$D/$I-envi" </dev/null >/dev/null 2>&1 &',
	"exit 0",
].join("\n");

const profileDenying = (path: string): string =>
	`(version 1)\n(allow default)\n(deny file-read* (literal ${JSON.stringify(path)}))\n${PROCESS_INFO_DENY}\n`;

const sandboxed = (deny: string, command: string, env: Record<string, string>, detached = false): ChildProcess =>
	spawn("/usr/bin/sandbox-exec", ["-p", profileDenying(deny), "/bin/bash", "-c", command], {
		env: { PATH: "/usr/bin:/bin", ...env },
		stdio: "ignore",
		detached,
	});

/** Best effort: SIGKILL to the process group of a child spawned `detached`, its background children included. */
const killGroup = (child: ChildProcess): void => {
	if (child.pid === undefined) return;
	try {
		process.kill(-child.pid, "SIGKILL");
	} catch {
		// The group is already gone.
	}
};

const exited = (child: ChildProcess): Promise<number | null> =>
	new Promise((resolve) => child.once("exit", (code) => resolve(code)));

const alive = (pid: number | undefined): boolean => {
	if (pid === undefined) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

describe.skipIf(!python)("the macos reaper (G-0.3)", () => {
	let base = "";
	let reaper: MacosReaper;
	const reaps: Array<{ killed: number; ms: number; rounds: number }> = [];

	beforeAll(async () => {
		base = sandboxTestBase();
		reaper = new MacosReaper({
			python,
			markerDir: join(base, "markers"),
			onReap: (_marker, reply) => reaps.push({ killed: reply.killed.length, ms: reply.ms, rounds: reply.rounds }),
		});
		await reaper.start();
	});

	afterAll(async () => {
		await reaper?.stop();
		if (base) rmSync(base, { recursive: true, force: true });
	});

	it(`kills every child of a command in ${RUNS} of ${RUNS} runs, each reap under ${BUDGET_MS} ms`, {
		tags: ["conformance"],
		timeout: 180_000,
	}, async () => {
		const survivors = join(base, "survivors");
		mkdirSync(survivors);
		const results: boolean[] = [];
		const timings: number[] = [];
		for (let i = 0; i < RUNS; i++) {
			const marker = `run${String(i).padStart(4, "0")}marker`;
			const [deny] = reaper.markerReads(marker).deny;
			const child = sandboxed(deny as string, SPAWN, { D: survivors, I: String(i) });
			expect(await exited(child)).toBe(0);
			const t0 = performance.now();
			results.push(await reaper.killCommandTree({ marker }));
			timings.push(performance.now() - t0);
		}
		await new Promise((resolve) => setTimeout(resolve, 2500));
		expect(results.filter((clean) => !clean)).toEqual([]);
		expect(readdirSync(survivors)).toEqual([]);
		expect(reaps.filter((reap) => reap.killed < 5)).toEqual([]);
		const sorted = [...timings].sort((a, b) => a - b);
		const p95 = sorted[Math.floor(RUNS * 0.95)] ?? Number.NaN;
		expect(Math.max(...timings), `p50 ${sorted[RUNS / 2]?.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms`).toBeLessThan(
			BUDGET_MS,
		);
	});

	it("leaves an unsandboxed process and another command's processes alone", async () => {
		const host = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
		const [otherDeny] = reaper.markerReads("othercommandmarker").deny;
		const other = sandboxed(otherDeny as string, "exec /bin/sleep 30", {});
		const otherExited = exited(other);
		reaper.markerReads("thiscommandmarker");
		await new Promise((resolve) => setTimeout(resolve, 200));
		try {
			expect(await reaper.killCommandTree({ marker: "thiscommandmarker" })).toBe(true);
			expect(alive(host.pid)).toBe(true);
			expect(alive(other.pid)).toBe(true);
			expect(await reaper.killCommandTree({ marker: "othercommandmarker" })).toBe(true);
			await otherExited;
			expect(alive(other.pid)).toBe(false);
		} finally {
			host.kill("SIGKILL");
			other.kill("SIGKILL");
		}
	});

	it("refuses a marker that is not a plain name", () => {
		expect(() => reaper.markerReads("../escape-marker")).toThrow(/not a command marker/);
	});

	it("fails every kill once the reaper is gone, so the session closes", async () => {
		const gone = new MacosReaper({ python, markerDir: join(base, "gone") });
		await gone.start();
		gone.markerReads("gonecommandmarker");
		await gone.stop();
		await expect(gone.killCommandTree({ marker: "gonecommandmarker" })).rejects.toThrow(/stopped|exited/);
	});
});

describe.skipIf(!python)("the marker files under srt's own macos profile", () => {
	let base = "";
	let reaper: MacosReaper;

	beforeAll(async () => {
		base = sandboxTestBase();
		reaper = new MacosReaper({ python, markerDir: join(base, "markers", "session1") });
		await reaper.start();
	});

	afterAll(async () => {
		await reaper?.stop();
		if (base) rmSync(base, { recursive: true, force: true });
	});

	/** srt's macos wrap of `command` with ikeda's edit, the marker reads, and `base` writable. */
	const srtWrap = (command: string, marker: string, denyRead: string[]): string => {
		const reads = reaper.markerReads(marker);
		const markers = join(base, "markers");
		return editMacosWrap(
			wrapCommandWithSandboxMacOS({
				command,
				commandId: marker,
				needsNetworkRestriction: true,
				readConfig: { denyOnly: [...denyRead, ...reads.deny], allowWithinDeny: reads.allow },
				// As `denies.ts` writes it on macos: the markers write-denied though the writable root covers them.
				writeConfig: { allowOnly: [base], denyWithinAllow: [markers] },
				binShell: "bash",
			}),
			{ proxyPorts: [] },
		);
	};

	const runWrapped = (wrapped: string, env: Record<string, string>) =>
		spawnSync("/bin/bash", ["-c", wrapped], { env: { PATH: "/usr/bin:/bin", ...env }, encoding: "utf8" });

	const TAMPER = [
		'cat "$ALLOW" >/dev/null 2>&1 && echo READ-ALLOW',
		'cat "$DENY" >/dev/null 2>&1 && echo READ-DENY',
		'rm -f "$DENY" 2>/dev/null; rm -f "$ALLOW" 2>/dev/null',
		'mv "$ALLOW" "$ALLOW.moved" 2>/dev/null; echo x > "$ALLOW" 2>/dev/null; echo x > "$DENY" 2>/dev/null',
		'touch "$MARKERS/added" 2>/dev/null; mkdir "$MARKERS/session2" 2>/dev/null; ln -s /tmp "$MARKERS/link" 2>/dev/null',
		'echo ok > "$BASE/writable" && echo WROTE-ROOT',
		'nohup sh -c "sleep 2; : > $BASE/survived-$MARK" </dev/null >/dev/null 2>&1 &',
		"exit 0",
	].join("\n");

	it.each([
		["a writable root covering the marker directory", false],
		["a read deny covering the marker directory", true],
	])(
		"hold with %s: no command changes a marker, and its processes are found",
		{
			tags: ["conformance"],
			timeout: 30_000,
		},
		async (_what, denyMarkers) => {
			const marker = denyMarkers ? "readdeniedmarker" : "writablerootmarker";
			const markers = join(base, "markers");
			const { deny, allow } = reaper.markerFiles(marker);
			const wrapped = srtWrap(TAMPER, marker, denyMarkers ? [markers] : []);
			const result = runWrapped(wrapped, { DENY: deny, ALLOW: allow, MARKERS: markers, BASE: base, MARK: marker });
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout).toContain("READ-ALLOW");
			expect(result.stdout).not.toContain("READ-DENY");
			expect(result.stdout).toContain("WROTE-ROOT");
			expect(readdirSync(join(markers, "session1")).sort()).toEqual(
				expect.arrayContaining([`${marker}.allow`, `${marker}.deny`]),
			);
			expect(readdirSync(markers)).toEqual(["session1"]);
			expect(existsSync(`${allow}.moved`)).toBe(false);
			// The files are the ones the reaper made, and the nohup child is found and killed through them.
			expect(await reaper.killCommandTree({ marker })).toBe(true);
			await new Promise((resolve) => setTimeout(resolve, 2500));
			expect(existsSync(join(base, `survived-${marker}`))).toBe(false);
		},
	);

	it.each([
		["removed", (path: string) => rmSync(path)],
		[
			"replaced",
			(path: string) => {
				rmSync(path);
				writeFileSync(path, "");
			},
		],
		[
			"replaced by a directory",
			(path: string) => {
				rmSync(path);
				mkdirSync(path);
			},
		],
	])("fails the reap when the host finds a marker file %s", { tags: ["conformance"] }, async (what, spoil) => {
		for (const side of ["deny", "allow"] as const) {
			const marker = `spoiled${side}${what.replaceAll(" ", "")}`;
			reaper.markerReads(marker);
			const path = reaper.markerFiles(marker)[side];
			spoil(path);
			await expect(reaper.killCommandTree({ marker })).rejects.toThrow(/missing or replaced/);
			rmSync(path, { recursive: true, force: true });
		}
	});
});

describe.skipIf(!python)("the reaper's process identity", () => {
	/** Runs the reaper's source with a check appended, as `python3 -I -S -c`. */
	const check = (code: string, args: string[]) =>
		execFileSync(python as string, [...PYTHON_FLAGS, "-c", `${REAPER_SOURCE}\n${code}`, "check", ...args], {
			env: {},
			encoding: "utf8",
		});

	it("never signals a process whose start time differs from the one it found, even one under the profile", {
		tags: ["conformance"],
	}, async () => {
		const base = sandboxTestBase();
		try {
			const deny = join(base, "pid.deny");
			const allow = join(base, "pid.allow");
			writeFileSync(deny, "");
			writeFileSync(allow, "");
			const child = sandboxed(deny, "exec /bin/sleep 30", {});
			const gone = exited(child);
			await new Promise((resolve) => setTimeout(resolve, 300));
			const out = check(
				[
					"deny, allow, pid = os.fsencode(sys.argv[2]), os.fsencode(sys.argv[3]), int(sys.argv[4])",
					"found = [ident for ident in scan(deny, allow) if ident[0] == pid]",
					"assert len(found) == 1 and found[0][1] is not None, found",
					"ident = found[0]",
					"signal_current((pid, ident[1] - 1, ident[2]), signal.SIGKILL, deny, allow)",
					"signal_current((pid, ident[1], ident[2] + 1), signal.SIGKILL, deny, allow)",
					"signal_current((pid, None, None), signal.SIGKILL, deny, allow)",
					"time.sleep(0.2)",
					"os.kill(pid, 0)",
					'print("STALE-SPARED")',
					"signal_current(ident, signal.SIGKILL, deny, allow)",
					'print("CURRENT-KILLED")',
				].join("\n"),
				[deny, allow, String(child.pid)],
			);
			expect(out).toContain("STALE-SPARED");
			expect(out).toContain("CURRENT-KILLED");
			await gone;
			expect(alive(child.pid)).toBe(false);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	it("stops a process again when the kernel dropped its SIGSTOP, before any SIGKILL", {
		tags: ["conformance"],
	}, async () => {
		const base = sandboxTestBase();
		let child: ChildProcess | undefined;
		try {
			const deny = join(base, "drop.deny");
			const allow = join(base, "drop.allow");
			writeFileSync(deny, "");
			writeFileSync(allow, "");
			child = sandboxed(deny, "/bin/sleep 30 & exec /bin/sleep 30", {}, true);
			const gone = exited(child);
			await new Promise((resolve) => setTimeout(resolve, 300));
			// The first SIGSTOP to each process is not sent, as the kernel drops one that lands during execve. The first
			// SIGKILL to each process records whether it was stopped when it was sent.
			const out = check(
				[
					"deny, allow = os.fsencode(sys.argv[2]), os.fsencode(sys.argv[3])",
					"send, dropped, at_kill = os.kill, set(), {}",
					"def drop_first_stop(pid, sig):",
					"    if sig == signal.SIGSTOP and pid not in dropped:",
					"        dropped.add(pid)",
					"        return",
					"    if sig == signal.SIGKILL:",
					"        info = BSDInfo()",
					"        lib.proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, ctypes.byref(info), ctypes.sizeof(info))",
					"        at_kill.setdefault(pid, info.pbi_status)",
					"    send(pid, sig)",
					"os.kill = drop_first_stop",
					"reply = reap(deny, allow)",
					'print(json.dumps({"dropped": len(dropped), "atKill": list(at_kill.values()), "killed": len(reply["killed"]), "survivors": reply["survivors"]}))',
				].join("\n"),
				[deny, allow],
			);
			const reply = JSON.parse(out) as { dropped: number; atKill: number[]; killed: number; survivors: number[] };
			expect(reply.dropped).toBe(2);
			expect(reply.killed).toBe(2);
			expect(reply.survivors).toEqual([]);
			// SSTOP is 4 in <sys/proc.h>.
			expect(reply.atKill).toEqual([4, 4]);
			await gone;
		} finally {
			if (child) killGroup(child);
			rmSync(base, { recursive: true, force: true });
		}
	});

	it("does not report a reap clean while a killed process's exit is unconfirmed, though a scan finds nothing", {
		tags: ["conformance"],
	}, async () => {
		const base = sandboxTestBase();
		const children: ChildProcess[] = [];
		try {
			const files = ["never", "later"].map((name) => ({
				deny: join(base, `${name}.deny`),
				allow: join(base, `${name}.allow`),
			}));
			for (const { deny, allow } of files) {
				writeFileSync(deny, "");
				writeFileSync(allow, "");
				children.push(sandboxed(deny, "exec /bin/sleep 30", {}, true));
			}
			const gone = children.map(exited);
			await new Promise((resolve) => setTimeout(resolve, 300));
			// Each process's exit stays unconfirmed for its first `hold` waits after the kill. Each wait returns only once
			// the process has really exited, so every scan after the kill finds nothing.
			const out = check(
				[
					"real_exit_confirmed, real_wait_gone, real_scan = exit_confirmed, wait_gone, scan",
					'held = {"waits": 0, "hold": 0}',
					"events = []",
					"def held_exit_confirmed(ident):",
					'    return held["waits"] > held["hold"] and real_exit_confirmed(ident)',
					"def logged_wait_gone(idents, limit):",
					'    held["waits"] += 1',
					"    unresolved = real_wait_gone(idents, limit)",
					"    end = time.perf_counter() + 5",
					"    while not all(real_exit_confirmed(i) for i in idents if i[1] is not None) and time.perf_counter() < end:",
					"        time.sleep(0.001)",
					'    events.append(["wait", sorted(i[0] for i in unresolved)])',
					"    return unresolved",
					"def logged_scan(deny, allow):",
					"    found = real_scan(deny, allow)",
					'    events.append(["scan", sorted(i[0] for i in found)])',
					"    return found",
					"exit_confirmed, wait_gone, scan = held_exit_confirmed, logged_wait_gone, logged_scan",
					"out = {}",
					'for name, hold, deny, allow in (("never", 99, sys.argv[2], sys.argv[3]), ("later", 2, sys.argv[4], sys.argv[5])):',
					'    held["waits"], held["hold"] = 0, hold',
					"    del events[:]",
					"    reply = reap(os.fsencode(deny), os.fsencode(allow))",
					'    settle = events[next(i for i, e in enumerate(events) if e[0] == "wait"):]',
					'    out[name] = {"killed": reply["killed"], "survivors": reply["survivors"], "settle": settle}',
					"print(json.dumps(out))",
				].join("\n"),
				files.flatMap(({ deny, allow }) => [deny, allow]),
			);
			type Reap = { killed: number[]; survivors: number[]; settle: Array<[string, number[]]> };
			const reply = JSON.parse(out) as { never: Reap; later: Reap };
			const [never, later] = children.map((child) => child.pid as number);
			// Never confirmed: every wait leaves it unresolved and every scan is empty, and the reap still fails.
			expect(reply.never.killed).toEqual([never]);
			expect(reply.never.survivors).toEqual([never]);
			expect(reply.never.settle).toEqual([
				["wait", [never]],
				["scan", []],
				["wait", [never]],
				["scan", []],
				["wait", [never]],
				["scan", []],
				["wait", [never]],
				["scan", []],
			]);
			// Confirmed on the third wait: the reap goes on past two empty scans and is clean only after the scan that
			// follows the confirmation.
			expect(reply.later.killed).toEqual([later]);
			expect(reply.later.survivors).toEqual([]);
			expect(reply.later.settle).toEqual([
				["wait", [later]],
				["scan", []],
				["wait", [later]],
				["scan", []],
				["wait", []],
				["scan", []],
			]);
			await Promise.all(gone);
		} finally {
			for (const child of children) killGroup(child);
			rmSync(base, { recursive: true, force: true });
		}
	});

	/**
	 * A python3 stand-in for `MacosReaper` that serves the reaper's source with each process's exit held unconfirmed for
	 * the first `hold` waits after a kill, counted across attempts, and logs each attempt, wait, and scan to `<log>`.
	 */
	const heldReaper = (base: string, hold: number) => {
		const hooks = join(base, `hooks-${hold}.py`);
		const log = join(base, `events-${hold}.jsonl`);
		writeFileSync(
			hooks,
			[
				"real_exit_confirmed, real_wait_gone, real_scan, real_reap = exit_confirmed, wait_gone, scan, reap",
				`held = {"waits": 0, "hold": ${hold}}`,
				"def log(event):",
				`    with open(${JSON.stringify(log)}, "a") as out:`,
				"        out.write(json.dumps(event) + chr(10))",
				"def held_exit_confirmed(ident):",
				'    return held["waits"] > held["hold"] and real_exit_confirmed(ident)',
				"def logged_wait_gone(idents, limit):",
				'    held["waits"] += 1',
				"    unresolved = real_wait_gone(idents, limit)",
				"    end = time.perf_counter() + 5",
				"    while not all(real_exit_confirmed(i) for i in idents if i[1] is not None) and time.perf_counter() < end:",
				"        time.sleep(0.001)",
				'    log(["wait", sorted(i[0] for i in unresolved)])',
				"    return unresolved",
				"def logged_scan(deny, allow):",
				"    found = real_scan(deny, allow)",
				'    log(["scan", sorted(i[0] for i in found)])',
				"    return found",
				"def logged_reap(deny, allow, carry=()):",
				'    log(["reap", sorted(i[0] for i in carry)])',
				"    return real_reap(deny, allow, carry)",
				"exit_confirmed, wait_gone, scan, reap = held_exit_confirmed, logged_wait_gone, logged_scan, logged_reap",
			].join("\n"),
		);
		// MacosReaper runs `<python> -I -S -c <source> serve`. The stand-in runs the source with an argument that starts
		// nothing, then the hooks, then serve.
		const stand = join(base, `python3-${hold}`);
		writeFileSync(stand, `#!/bin/sh\nexec '${python}' -I -S -c "$4\nexec(open('${hooks}').read())\nserve()" hooked\n`);
		chmodSync(stand, 0o755);
		const replies: Array<{ survivors: number[]; unresolved: number[][] }> = [];
		const reaper = new MacosReaper({
			python: stand,
			markerDir: join(base, `markers-${hold}`),
			pause: () => Promise.resolve(),
			onReap: (_marker, reply) => replies.push({ survivors: reply.survivors, unresolved: reply.unresolved }),
		});
		/** The logged events of each attempt, one array per reap request. */
		const attempts = (): Array<Array<[string, number[]]>> => {
			const out: Array<Array<[string, number[]]>> = [];
			for (const line of readFileSync(log, "utf8").trim().split("\n")) {
				const event = JSON.parse(line) as [string, number[]];
				if (event[0] === "reap") out.push([]);
				out.at(-1)?.push(event);
			}
			return out;
		};
		return { reaper, replies, attempts };
	};

	it("carries a killed process whose exit is unconfirmed into the next attempt, which an empty scan cannot clear", {
		tags: ["conformance"],
		timeout: 30_000,
	}, async () => {
		const base = sandboxTestBase();
		const children: ChildProcess[] = [];
		const reapers: MacosReaper[] = [];
		try {
			// The first attempt has four waits, so a hold of 5 is confirmed on the second wait of the second attempt, and a
			// hold of 99 is never confirmed.
			const out: Record<string, { clean: boolean; pid: number } & ReturnType<typeof heldReaper>> = {};
			for (const [name, hold] of [
				["later", 5],
				["never", 99],
			] as const) {
				const held = heldReaper(base, hold);
				reapers.push(held.reaper);
				await held.reaper.start();
				const marker = `carried${name}marker`;
				const [deny] = held.reaper.markerReads(marker).deny;
				const child = sandboxed(deny as string, "exec /bin/sleep 30", {}, true);
				children.push(child);
				const gone = exited(child);
				await new Promise((resolve) => setTimeout(resolve, 300));
				const clean = await held.reaper.killCommandTree({ marker });
				await gone;
				out[name] = { clean, pid: child.pid as number, ...held };
			}
			const { later, never } = out as Record<"later" | "never", (typeof out)[string]>;
			// Attempt 1's stop rounds scan the process until two rounds in a row find it stopped, so only its settle, from
			// the first wait on, is fixed.
			const settleOfFirst = (attempts: Array<Array<[string, number[]]>>) => {
				const [first, ...retries] = attempts;
				expect(first?.[0]).toEqual(["reap", []]);
				return [first?.slice(first.findIndex((event) => event[0] === "wait")), ...retries];
			};
			const firstAttempt = (pid: number) => [
				["wait", [pid]],
				["scan", []],
				["wait", [pid]],
				["scan", []],
				["wait", [pid]],
				["scan", []],
				["wait", [pid]],
				["scan", []],
			];
			// Attempt 1 kills the process, cannot confirm its exit though every scan after the kill is empty, fails, and
			// carries the process's identity. Attempt 2 finds nothing in any scan, yet waits on the carried process and is
			// clean only on the scan after its exit is confirmed.
			expect(later.clean).toBe(true);
			expect(later.replies.map((reply) => reply.survivors)).toEqual([[later.pid], []]);
			expect(later.replies[0]?.unresolved.map((ident) => ident[0])).toEqual([later.pid]);
			expect(later.replies[1]?.unresolved).toEqual([]);
			expect(settleOfFirst(later.attempts())).toEqual([
				firstAttempt(later.pid),
				[
					["reap", [later.pid]],
					["scan", []],
					["scan", []],
					["wait", [later.pid]],
					["scan", []],
					["wait", []],
					["scan", []],
				],
			]);
			// Never confirmed: attempts 2 and 3 find nothing in any scan and still fail, so the session closes.
			const emptyRetry = (pid: number) => [
				["reap", [pid]],
				["scan", []],
				["scan", []],
				["wait", [pid]],
				["scan", []],
				["wait", [pid]],
				["scan", []],
				["wait", [pid]],
				["scan", []],
				["wait", [pid]],
				["scan", []],
			];
			expect(never.clean).toBe(false);
			expect(never.replies.map((reply) => reply.survivors)).toEqual([[never.pid], [never.pid], [never.pid]]);
			expect(settleOfFirst(never.attempts())).toEqual([
				firstAttempt(never.pid),
				emptyRetry(never.pid),
				emptyRetry(never.pid),
			]);
		} finally {
			for (const reaper of reapers) await reaper.stop();
			for (const child of children) killGroup(child);
			rmSync(base, { recursive: true, force: true });
		}
	});
});

describe.skipIf(process.platform !== "darwin")("stopping the reaper", () => {
	it("kills a reaper that does not exit on SIGTERM, then removes the markers", { timeout: 15_000 }, async () => {
		const base = sandboxTestBase();
		try {
			// A stand-in for python3 that answers the start's info request and ignores SIGTERM.
			const stubborn = join(base, "python3");
			writeFileSync(
				stubborn,
				`#!/bin/sh\ntrap '' TERM\nread line\necho '{"sandboxed":false,"pids":1}'\nwhile :; do read line || sleep 0.05; done\n`,
			);
			chmodSync(stubborn, 0o755);
			const markerDir = join(base, "markers", "s");
			const reaper = new MacosReaper({ python: stubborn, markerDir, stopMs: 200 });
			await reaper.start();
			reaper.markerReads("stubbornmarker");
			const t0 = performance.now();
			await Promise.all([reaper.stop(), reaper.stop()]);
			expect(performance.now() - t0).toBeLessThan(5000);
			expect(existsSync(markerDir)).toBe(false);
			await expect(reaper.start()).rejects.toThrow(/stopped/);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});
});

describe("a reaper whose input breaks", () => {
	it("rejects the request in flight and kills the reaper, so the session closes", { timeout: 15_000 }, async () => {
		const base = sandboxTestBase();
		const uncaught: unknown[] = [];
		const onUncaught = (error: unknown) => uncaught.push(error);
		process.on("uncaughtException", onUncaught);
		try {
			// A stand-in for python3 that writes its pid, answers the start's info request, then closes its stdin and stays
			// alive (`exec` keeps the pid).
			const closer = join(base, "python3");
			const pidFile = join(base, "closer.pid");
			writeFileSync(
				closer,
				`#!/bin/sh\necho $$ > '${pidFile}'\nread line\necho '{"sandboxed":false,"pids":1}'\nexec 0<&-\nexec sleep 30\n`,
			);
			chmodSync(closer, 0o755);
			const reaper = new MacosReaper({ python: closer, markerDir: join(base, "markers", "s"), timeoutMs: 10_000 });
			await reaper.start();
			reaper.markerReads("brokenpipemarker");
			await new Promise((resolve) => setTimeout(resolve, 100));
			const t0 = performance.now();
			await expect(reaper.killCommandTree({ marker: "brokenpipemarker" })).rejects.toThrow(/input failed.*EPIPE/);
			expect(performance.now() - t0).toBeLessThan(5000);
			await expect(reaper.killCommandTree({ marker: "brokenpipemarker" })).rejects.toThrow(/input failed/);
			// The broken pipe itself killed the helper: it is gone (exited and reaped) before stop() is ever called.
			const pid = Number(readFileSync(pidFile, "utf8").trim());
			expect(pid).toBeGreaterThan(1);
			const alive = () => {
				try {
					process.kill(pid, 0);
					return true;
				} catch (error) {
					return (error as NodeJS.ErrnoException).code !== "ESRCH";
				}
			};
			for (let waited = 0; alive() && waited < 3000; waited += 10)
				await new Promise((resolve) => setTimeout(resolve, 10));
			expect(alive()).toBe(false);
			const t1 = performance.now();
			await reaper.stop();
			expect(performance.now() - t1).toBeLessThan(900);
			expect(uncaught).toEqual([]);
		} finally {
			process.off("uncaughtException", onUncaught);
			rmSync(base, { recursive: true, force: true });
		}
	});
});

describe.skipIf(!python)("macos process liveness for the residue sweep", () => {
	it("lists this process's working directory and TMPDIR, and refuses a listing that misses this process", () => {
		const live = darwinLiveness(python, process.pid, process.cwd());
		expect(live?.cwds.has(spawnSync("/bin/pwd", ["-P"], { encoding: "utf8" }).stdout.trim())).toBe(true);
		if (process.env.TMPDIR) expect(live?.tmpDirs.size).toBeGreaterThan(0);
		expect(darwinLiveness(python, 2 ** 22 + 1, process.cwd())).toBeUndefined();
		expect(darwinLiveness(undefined, process.pid, process.cwd())).toBeUndefined();
	});
});

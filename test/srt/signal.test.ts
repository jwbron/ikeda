// One SIGTERM or SIGINT ends an ikeda pi promptly (docs/evidence P2b-real-pi.md, "Findings", and its review): a real
// pi from node_modules with ikeda and a real srt, under a fake home outside `/tmp`, with stdin a pipe that never
// closes. In print mode pi reads that pipe to its end before it registers its own handler, so ikeda's handler ends it.
// In rpc mode pi's own does.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stateDir as ikedaStateDir } from "../../src/paths/state.ts";
import { createFakeHome, type FakeHome } from "../fixtures/fake-home.ts";
import { MOCK_MODEL, MOCK_PROVIDER, type MockModel, startMockModel } from "../fixtures/mock-model.ts";
import { IKEDA_EXTENSION, PI_CLI } from "./harness.ts";
import { sandboxTestBase } from "./sandbox-harness.ts";

const conformance = { tags: ["conformance"], timeout: 90_000 };

let cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const step of cleanup.reverse()) await step();
	cleanup = [];
});

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

/**
 * Live processes, other than `except`, whose command line or environment names `path`: on linux from /proc, on macos
 * from `ps -E`, which appends each process's environment to its command line.
 */
function processesNaming(path: string, except: number[]): Array<{ pid: number; cmd: string }> {
	const found: Array<{ pid: number; cmd: string }> = [];
	if (process.platform === "darwin") {
		const listing = execFileSync("ps", ["-axwwEo", "pid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
		for (const line of listing.split("\n")) {
			const [, pidText, cmd] = /^\s*(\d+) (.*)$/.exec(line) ?? [];
			if (pidText === undefined || cmd === undefined) continue;
			const pid = Number(pidText);
			if (except.includes(pid) || pid === process.pid) continue;
			if (cmd.includes(path)) found.push({ pid, cmd });
		}
		return found;
	}
	for (const entry of readdirSync("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		const pid = Number(entry);
		if (except.includes(pid) || pid === process.pid) continue;
		try {
			const cmd = readFileSync(`/proc/${entry}/cmdline`, "utf8").replaceAll("\0", " ");
			const environ = readFileSync(`/proc/${entry}/environ`, "utf8");
			if (cmd.includes(path) || environ.includes(path)) found.push({ pid, cmd });
		} catch {
			// Gone meanwhile, or another user's.
		}
	}
	return found;
}

const until = async (check: () => boolean, ms: number): Promise<boolean> => {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) return false;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return true;
};

interface Started {
	pi: ChildProcess;
	home: FakeHome;
	base: string;
	auditLog: string;
	exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; at: number }>;
}

/**
 * Starts pi leading its own process group and waits for ikeda's startup audit entry. Before session_start: `sleep 60 |
 * pi <args>`, so print mode never gets past reading stdin. Running: after session_start, with the model's one call a
 * bash command that marks a file and sleeps inside srt, and the test waits for the mark.
 */
async function startPi(mode: "print" | "rpc", phase: "before" | "running" = "before"): Promise<Started> {
	const base = sandboxTestBase();
	cleanup.push(() => rmSync(base, { recursive: true, force: true }));
	const running = phase === "running";
	const model: MockModel = await startMockModel(
		running
			? [{ text: "running", toolCalls: [{ name: "bash", arguments: { command: "touch running.mark; sleep 30" } }] }]
			: [{ text: "hi" }],
	);
	cleanup.push(() => model.close());
	const home = createFakeHome({ base });
	mkdirSync(join(home.project, ".git"), { recursive: true });
	writeFileSync(join(home.home, ".pi/agent/models.json"), JSON.stringify(model.piModels(), null, "\t"));
	const stateDir = ikedaStateDir(home.home, process.platform);
	mkdirSync(stateDir, { recursive: true });
	const tmp = join(base, "t");
	mkdirSync(tmp, { mode: 0o700 });
	const modeArgs = mode === "print" ? ["--mode", "json", "-p", "run"] : ["--mode", "rpc"];
	const args = [
		PI_CLI,
		"--offline",
		"--no-session",
		"--no-extensions",
		"--extension",
		IKEDA_EXTENSION,
		"--no-skills",
		"--no-prompt-templates",
		"--no-themes",
		"--no-mcp",
		"--no-context-files",
		"--provider",
		MOCK_PROVIDER,
		"--model",
		MOCK_MODEL,
		...modeArgs,
	];
	// `sleep 60 | pi ...`: pi's stdin is the read end of a pipe whose writer never writes and never closes it.
	const sleep = running ? undefined : spawn("sleep", ["60"], { stdio: ["ignore", "pipe", "ignore"], detached: true });
	cleanup.push(() => {
		sleep?.kill("SIGKILL");
	});
	const stdin = sleep ? sleep.stdout : mode === "rpc" ? "pipe" : "ignore";
	const pi = spawn(process.execPath, args, {
		cwd: home.project,
		env: { ...home.env(), TMPDIR: tmp, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" },
		stdio: [stdin, "ignore", "pipe"],
		detached: true,
	});
	let stderr = "";
	pi.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
	});
	const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; at: number }>((resolve) =>
		pi.once("exit", (code, signal) => resolve({ code, signal, at: Date.now() })),
	);
	cleanup.push(() => {
		try {
			if (pi.pid !== undefined) process.kill(-pi.pid, "SIGKILL");
		} catch {
			// The group is gone already.
		}
	});
	const auditLog = join(stateDir, "audit/audit.jsonl");
	const ready = await until(
		() => existsSync(auditLog) && readFileSync(auditLog, "utf8").includes('"kind":"startup"'),
		30_000,
	);
	expect(ready, stderr).toBe(true);
	expect(readFileSync(auditLog, "utf8"), stderr).toContain('"kind":"startup","status":"active"');
	if (running) {
		// rpc mode reads its prompt from stdin, which stays open.
		if (mode === "rpc") pi.stdin?.write(`${JSON.stringify({ type: "prompt", message: "run" })}\n`);
		const marked = await until(() => existsSync(join(home.project, "running.mark")), 30_000);
		expect(marked, stderr).toBe(true);
	}
	return { pi, home, base, auditLog, exited };
}

/** Sends one signal and asserts pi exits with `code` within 5 s, leaving no process, session directory, or socket. */
async function signalAndCheck(started: Started, signal: NodeJS.Signals, code: number, label: string): Promise<void> {
	const { pi, home, base, exited } = started;
	const pid = pi.pid as number;
	// srt's host bridges run while the session is active.
	expect(processesNaming(base, [pid]).length).toBeGreaterThan(0);
	const sent = Date.now();
	process.kill(pid, signal);
	const ended = await Promise.race([
		exited,
		new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 5000)),
	]);
	expect(ended, `pi ${pid} still running 5 s after one ${signal}`).toBeDefined();
	expect(ended, JSON.stringify(ended)).toMatchObject({ code });
	console.log(`signal: ${label} exited ${(ended?.at ?? 0) - sent} ms after one ${signal}`);
	expect((ended?.at ?? Number.POSITIVE_INFINITY) - sent).toBeLessThan(5000);
	expect(processesNaming(base, [])).toEqual([]);
	expect(alive(pid)).toBe(false);
	// ikeda's cleanup ran: its session directory and anchor are gone, and srt's sockets with srt's reset.
	const sandboxDir = join(home.home, ".ikeda-sandbox");
	for (const dir of ["sessions", "anchor"]) {
		const path = join(sandboxDir, dir);
		expect(existsSync(path) ? readdirSync(path) : [], dir).toEqual([]);
	}
	const sockets = readdirSync(join(base, "t"), { recursive: true }).filter((name) => String(name).endsWith(".sock"));
	expect(sockets).toEqual([]);
}

describe("one signal before session_start", () => {
	for (const [mode, signal, code] of [
		["print", "SIGTERM", 143],
		["rpc", "SIGTERM", 143],
		["print", "SIGINT", 130],
	] as const) {
		it(
			`${signal} ends pi in ${mode} mode with stdin a pipe that never closes, leaving nothing`,
			conformance,
			async () => {
				await signalAndCheck(await startPi(mode), signal, code, `${mode} mode before session_start`);
			},
		);
	}
});

describe("one signal while a command runs, after session_start", () => {
	for (const [mode, signal, code] of [
		["print", "SIGINT", 130],
		["print", "SIGHUP", 129],
		["rpc", "SIGINT", 130],
		["rpc", "SIGHUP", 129],
	] as const) {
		it(
			`${signal} ends pi in ${mode} mode with srt reset and ikeda's cleanup, leaving nothing`,
			conformance,
			async () => {
				await signalAndCheck(await startPi(mode, "running"), signal, code, `${mode} mode while running`);
			},
		);
	}
});

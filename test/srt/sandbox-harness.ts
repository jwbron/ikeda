// The srt-layer sandbox for the in-memory pi harness: a real srt (SrtBackend) under a fake home made outside `/tmp`
// (the read list hides the shared `/tmp`), with this process's HOME and working directory pointed at the fake home and
// project for the duration, as when pi is launched there. srt expands `~` from HOME, and the session moves the
// process into its anchor at start (`sandbox/prewrap.ts`), so dispose restores the working directory. Nothing here
// reads or writes the real home. srt keeps one SandboxManager per process and its host socat bridges are children of
// this process, which a dying test worker would orphan: dispose always stops srt, and every srt test file also calls
// `resetSrt` after all its tests, so a failed or timed-out test leaves no bridge behind.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { sandboxPolicy } from "../../src/pi/deps.ts";
import { localExec } from "../../src/pi/sandbox.ts";
import { SandboxSession, type SandboxSessionDeps } from "../../src/sandbox/session.ts";
import { type SandboxBackend, SrtBackend, type SrtBackendOptions } from "../../src/sandbox/srt.ts";
import { createFakeHome, type FakeHome } from "../fixtures/fake-home.ts";
import { type Harness, type HarnessOptions, type SandboxWhere, startHarness } from "../plugin/harness.ts";

/** A base directory outside `/tmp`, so fixtures are hidden only by their own deny. */
export function sandboxTestBase(): string {
	const base = "/var/tmp";
	mkdirSync(base, { recursive: true });
	return realpathSync(mkdtempSync(join(base, "ikeda-srt-test-")));
}

export interface SrtHarness extends Harness {
	fake: FakeHome;
	base: string;
	/** The fake project, a git repository root inside the fake home. */
	project: string;
}

export interface SrtHarnessOptions extends HarnessOptions {
	backend?: SrtBackendOptions["testOverride"];
	/** Changes to the session deps (an injected process table, for instance), or a function of where pi runs. */
	session?: Partial<SandboxSessionDeps> | ((where: SandboxWhere) => Partial<SandboxSessionDeps>);
	/** Variables added to the default environment. */
	envExtra?: Record<string, string>;
	/** The user policy file's text, written to the fake home before start. */
	policy?: string | ((home: string) => string);
	/** Launch pi in the fake home itself instead of the fake project. */
	atHome?: boolean;
	/** Builds the backend, to wrap the real one (for timings, for instance). */
	makeBackend?: (options: SrtBackendOptions) => SandboxBackend;
	/** A path under the test base to make the fake home in, for a long HOME. */
	homeParent?: string;
	/**
	 * pi's TMPDIR, made under the test base unless absolute: set in this process's environment for the harness's
	 * life, since srt reads `os.tmpdir()` for its sockets and CA. Default: this process's own.
	 */
	piTmpDir?: string | ((where: { base: string; home: string }) => string);
}

/** Stops srt's SandboxManager in this process, its socat bridges included. For each srt test file's afterAll. */
export async function resetSrt(): Promise<void> {
	await SandboxManager.reset();
}

/** The pids of this process's children running `name` (linux, from /proc). */
export function childrenNamed(name: string, parent = process.pid): number[] {
	const found: number[] = [];
	for (const entry of readdirSync("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		try {
			const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
			// pid (comm) state ppid ...: comm may hold spaces, so split after its closing parenthesis.
			const comm = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
			const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
			if (comm === name && ppid === parent) found.push(Number(entry));
		} catch {
			// Gone meanwhile.
		}
	}
	return found;
}

const saved = {
	home: process.env.HOME,
	cwd: process.cwd(),
	tmp: process.env.CLAUDE_CODE_TMPDIR,
	tmpdir: process.env.TMPDIR,
};

/** Starts pi in memory with ikeda and a real srt sandbox, under a fresh fake home. */
export async function startSrtHarness(options: SrtHarnessOptions = {}): Promise<SrtHarness> {
	const base = sandboxTestBase();
	const homeBase = options.homeParent ? join(base, options.homeParent) : base;
	mkdirSync(homeBase, { recursive: true });
	const fake = createFakeHome({ base: homeBase });
	const piTmpRoot = join(base, "pi-tmp-root");
	let piTmpDir = tmpdir();
	if (options.piTmpDir !== undefined) {
		const dir = typeof options.piTmpDir === "string" ? options.piTmpDir : options.piTmpDir({ base, home: fake.home });
		piTmpDir = dir.startsWith("/") ? dir : join(base, dir);
		mkdirSync(piTmpDir, { recursive: true, mode: 0o700 });
		process.env.TMPDIR = piTmpDir;
	}
	const project = options.atHome ? fake.home : fake.project;
	mkdirSync(join(project, ".git"), { recursive: true });
	if (options.policy !== undefined)
		writeFileSync(
			fake.path(".config/ikeda/policy.jsonc"),
			typeof options.policy === "string" ? options.policy : options.policy(fake.home),
		);
	process.env.HOME = fake.home;
	process.chdir(project);
	const env: Record<string, string | undefined> = options.env ?? {
		...fake.env({ PATH: process.env.PATH, LANG: "C.UTF-8", USER: userInfo().username }),
		...options.envExtra,
	};
	const sandbox = (request: Parameters<NonNullable<HarnessOptions["sandbox"]>>[0], where: SandboxWhere) =>
		new SandboxSession({
			backend: (options.makeBackend ?? ((o: SrtBackendOptions) => new SrtBackend(o)))({
				platform: process.platform,
				...(options.backend ? { testOverride: options.backend } : {}),
			}),
			localExec: localExec(),
			policy: sandboxPolicy(request.policy),
			home: where.home,
			platform: process.platform,
			uid: userInfo().uid,
			stateDir: where.stateDir,
			piAgentDir: join(where.home, ".pi/agent"),
			piTmpDir,
			piTmpRoot,
			pid: process.pid,
			nodePath: process.execPath,
			env: where.env,
			launchDir: where.cwd,
			srtEnv: process.env,
			close: request.close,
			audit: request.audit,
			networkJudge: request.networkJudge,
			...(request.noticeReverts ? { reverted: request.noticeReverts } : {}),
			...(typeof options.session === "function" ? options.session(where) : options.session),
		});
	const harness = await startHarness({
		...options,
		env,
		home: fake.home,
		project,
		base,
		sandbox,
	});
	return {
		...harness,
		fake,
		base,
		project,
		async dispose() {
			try {
				await harness.dispose();
			} finally {
				await resetSrt();
			}
			process.chdir(saved.cwd);
			if (saved.tmpdir === undefined) delete process.env.TMPDIR;
			else process.env.TMPDIR = saved.tmpdir;
			if (saved.home === undefined) delete process.env.HOME;
			else process.env.HOME = saved.home;
			if (saved.tmp === undefined) {
				delete process.env.CLAUDE_CODE_TMPDIR;
				delete process.env.CLAUDE_TMPDIR;
			}
			rmSync(base, { recursive: true, force: true });
		},
	};
}

// The srt-layer sandbox for the in-memory pi harness: a real srt (SrtBackend) under a fake home made outside `/tmp`
// (the read list hides the shared `/tmp`), with this process's HOME and working directory pointed at the fake home and
// project for the duration, as when pi is launched there. srt expands `~` from HOME, and the session moves the
// process into its anchor at start (`sandbox/prewrap.ts`), so dispose restores the working directory. Nothing here
// reads or writes the real home.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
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
}

const saved = { home: process.env.HOME, cwd: process.cwd(), tmp: process.env.CLAUDE_CODE_TMPDIR };

/** Starts pi in memory with ikeda and a real srt sandbox, under a fresh fake home. */
export async function startSrtHarness(options: SrtHarnessOptions = {}): Promise<SrtHarness> {
	const base = sandboxTestBase();
	const fake = createFakeHome({ base });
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
			piTmpDir: tmpdir(),
			pid: process.pid,
			nodePath: process.execPath,
			env: where.env,
			launchDir: where.cwd,
			srtEnv: process.env,
			close: request.close,
			audit: request.audit,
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
			await harness.dispose();
			process.chdir(saved.cwd);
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

// Starts a real pi (the pinned one in node_modules) in JSON mode with the ikeda extension, pointed at the mock model,
// under a fake HOME (so ikeda's state directory and pi's agent directory are temp directories inside it), and returns
// the session events. pi runs with --offline and only the mock provider configured, so it never reaches the network.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stateDir as ikedaStateDir } from "../../src/paths/state.ts";
import { createFakeHome, type FakeHome } from "../fixtures/fake-home.ts";
import { MOCK_MODEL, MOCK_PROVIDER, type MockModel, startMockModel, type Turn } from "../fixtures/mock-model.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
/** pi's CLI entry (its `bin`) from the repository's pinned install, never a spike's copy. */
export const PI_CLI = join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
export const IKEDA_EXTENSION = join(repoRoot, "extensions", "ikeda.ts");

export type PiEvent = { type: string } & Record<string, unknown>;

export interface HarnessOptions {
	prompt: string;
	/** Scripted assistant turns. Ignored when `model` is given (script that model directly). */
	turns?: Turn[];
	/** Reuse a running mock model (to route a judge model on it, for instance). Not closed by the harness. */
	model?: MockModel;
	/** Reuse a fake home. Not cleaned up by the harness. */
	home?: FakeHome;
	/** Working directory for pi. Default: the fake home's project directory. */
	cwd?: string;
	/** Extra pi arguments, placed before the prompt. */
	args?: string[];
	/** Extra environment, applied over the fake home's. */
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
	/**
	 * Start pi through the launcher instead of directly. Not available yet.
	 * TODO(P1 launcher): when `launcher/ikeda-pi.sh` lands, install the pinned pi at `<state>/pi/<version>/bin/pi`
	 * under the fake home and exec the launcher here, so the srt tests cover the nonce and ready-file check too.
	 */
	launcher?: boolean;
}

export interface HarnessRun {
	events: PiEvent[];
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	stderr: string;
	model: MockModel;
	home: FakeHome;
	/** ikeda's state directory under the fake home. */
	stateDir: string;
	/** Events of one type. */
	ofType(type: string): PiEvent[];
	/** Closes the mock model and removes the fake home, unless the caller passed them in. */
	cleanup(): Promise<void>;
}

export async function runPi(options: HarnessOptions): Promise<HarnessRun> {
	if (options.launcher) throw new Error("harness: the launcher is not built yet (P1 launcher/ikeda-pi.sh)");
	const ownModel = !options.model;
	const ownHome = !options.home;
	const model = options.model ?? (await startMockModel(options.turns ?? []));
	const home = options.home ?? createFakeHome();
	const agentDir = join(home.home, ".pi", "agent");
	const stateDir = ikedaStateDir(home.home, process.platform);
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(join(agentDir, "models.json"), JSON.stringify(model.piModels(), null, "\t"));

	const args = [
		PI_CLI,
		"--mode",
		"json",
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
		"--no-approve",
		"--provider",
		MOCK_PROVIDER,
		"--model",
		MOCK_MODEL,
		...(options.args ?? []),
		"--",
		options.prompt,
	];
	const env = {
		...home.env(),
		PI_OFFLINE: "1",
		PI_SKIP_VERSION_CHECK: "1",
		...options.env,
	};
	// pi leads its own process group, so a timeout or an early exit can stop everything it started (srt's socat
	// bridges and bwrap included), which would otherwise outlive it as orphans.
	const child = spawn(process.execPath, args, {
		cwd: options.cwd ?? home.project,
		env,
		stdio: ["ignore", "pipe", "pipe"],
		detached: true,
	});
	const killGroup = () => {
		try {
			if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
		} catch {
			// The group is gone already.
		}
	};
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		stdout += chunk;
	});
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
	});
	const timeoutMs = options.timeoutMs ?? 30_000;
	const timer = setTimeout(killGroup, timeoutMs);
	const [exitCode, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (code, sig) => resolve([code, sig]));
	});
	clearTimeout(timer);
	killGroup();

	// pi's JSON stream is split on LF only (docs/json.md: readline also splits on U+2028 and U+2029).
	const events = stdout
		.split("\n")
		.map((line) => line.replace(/\r$/, ""))
		.filter((line) => line.length > 0)
		.map((line) => JSON.parse(line) as PiEvent);

	return {
		events,
		exitCode,
		signal,
		stderr,
		model,
		home,
		stateDir,
		ofType: (type) => events.filter((event) => event.type === type),
		cleanup: async () => {
			if (ownModel) await model.close();
			if (ownHome) home.cleanup();
		},
	};
}

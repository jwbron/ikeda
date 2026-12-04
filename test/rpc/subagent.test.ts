// The `subagent` tool's runner with real processes (docs/plan.md P8, design "Subagents", "Fail closed"): real pi
// children with ikeda's wiring (`test/fixtures/child-extension.ts`) started by `sandbox/subagent-proc.ts` against a real
// root tree service. A child that reaches its root answers and its token is withdrawn after, a pi without ikeda's
// handshake is never sent its task, sits idle in rpc mode, and is killed at its handshake timeout with no request ever
// reaching the model, a child past its turn or wall-clock cap is stopped and says why, a child whose
// root stops answering closes and its report is the result, a writer child's uncommitted work lands on its salvage ref
// from a worktree no hook ran in, ten children share one budget and one revert count on the root's tree service, and
// a kill takes the child's whole process group: at once when immediate, and after the child's own SIGTERM cleanup or a
// grace when graceful.
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { spawnChildProcess } from "../../src/sandbox/subagent-proc.ts";
import { createChildWorktree, salvageAndRemoveWorktree, type WorktreeGit } from "../../src/scan/worktree.ts";
import { nodeStateFs } from "../../src/state/files.ts";
import { RemoteTree } from "../../src/state/remote-tree.ts";
import { createTreeClient, TreeService } from "../../src/state/tree.ts";
import { SubagentRunner, type SubagentRunnerDeps } from "../../src/subagent/tool.ts";
import { createFakeHome, type FakeHome } from "../fixtures/fake-home.ts";
import { MOCK_MODEL, MOCK_PROVIDER, type MockModel, startMockModel, type Turn } from "../fixtures/mock-model.ts";

const conformance = { tags: ["conformance"], timeout: 60_000 };
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const PI_CLI = join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
const PROBE = join(repoRoot, "test", "fixtures", "child-extension.ts");

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A private temp root, short enough for a unix socket path, standing in for the launcher's (`piTmpRoot`). */
function tempRoot(): string {
	const root = realpathSync(mkdtempSync(join(process.platform === "darwin" ? "/private/tmp" : tmpdir(), "ikeda-sa-")));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

const processAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

/** The root's tree service in `<root>/pi.r/ikeda-tree-root/`, holding a project policy that narrows nothing. */
async function startRoot(root: string): Promise<TreeService> {
	const piTmpDir = join(root, "pi.r");
	mkdirSync(piTmpDir, { mode: 0o700 });
	const service = new TreeService({
		stateDir: join(root, "state"),
		socketParent: piTmpDir,
		sessionId: "root",
		fs: nodeStateFs,
		alive: processAlive,
		platform: process.platform,
	});
	await service.start();
	cleanups.push(() => service.stop());
	service.setProjectPolicy({
		projectRoot: "/root-project",
		project: { denyRead: [], denyWrite: [], ci: { paths: [] }, allowWrite: { remove: [] } },
	});
	return service;
}

interface Setup {
	root: string;
	service: TreeService;
	home: FakeHome;
	model: MockModel;
	audits: Array<{ kind: string; data: Record<string, unknown> }>;
	runner(over?: Partial<SubagentRunnerDeps>): SubagentRunner;
}

/** A root tree service, a fake home with the mock model, and a runner that starts real pi children with the probe. */
async function setup(turns: Turn[], env: Record<string, string> = {}): Promise<Setup> {
	const root = tempRoot();
	const service = await startRoot(root);
	const home = createFakeHome();
	cleanups.push(() => home.cleanup());
	const model = await startMockModel(turns);
	cleanups.push(() => model.close());
	const agentDir = join(home.home, ".pi", "agent");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(agentDir, "models.json"), JSON.stringify(model.piModels(), null, "\t"));
	const audits: Setup["audits"] = [];
	let hex = 0;
	const runner = (over: Partial<SubagentRunnerDeps> = {}) => {
		const made = new SubagentRunner({
			depth: 0,
			isChild: false,
			policy: () => ({ maxDepth: 2, maxConcurrent: 4 }),
			tokens: () => ({
				issue: (childId) => service.issue(childId),
				attach: (token, pid) => service.attach(token, pid),
				revoke: (childId) => service.revoke(childId),
				socketPath: service.socketPath,
			}),
			launcher: {
				command: process.execPath,
				args: [
					PI_CLI,
					"--offline",
					"--no-extensions",
					"--extension",
					PROBE,
					"--no-skills",
					"--no-themes",
					"--no-mcp",
					"--provider",
					MOCK_PROVIDER,
				],
			},
			launcherProblem: async () => undefined,
			spawn: (spec) => spawnChildProcess(spec),
			env: () => ({
				...home.env(),
				PI_OFFLINE: "1",
				PI_SKIP_VERSION_CHECK: "1",
				IKEDA_TEST_PI_TMP_ROOT: root,
				...env,
			}),
			cwd: () => home.project,
			worktrees: () => undefined,
			promptFiles: {
				write: () => {
					throw new Error("no prompt files here");
				},
				remove: () => undefined,
			},
			randomHex: (bytes) => `${(++hex).toString(16)}`.padStart(bytes * 2, "0"),
			now: Date.now,
			audit: (kind, data) => audits.push({ kind, data }),
			budgetCheckMs: 50,
			...over,
		});
		cleanups.push(() => made.killAll("the test ended"));
		return made;
	};
	return { root, service, home, model, audits, runner };
}

const task = (text: string, extra: Record<string, unknown> = {}) => ({
	task: text,
	tools: ["read"],
	model: MOCK_MODEL,
	...extra,
});

/** The tree service's answer to a hello with `token` from this process, which is never a child. */
const helloWith = (service: TreeService, token: string) =>
	service.answer(JSON.stringify({ id: 1, token, pid: process.pid, method: "hello" }));

describe("a real subagent", () => {
	it("reaches its root, answers, and its token is withdrawn once it ended", conformance, async () => {
		const s = await setup([{ text: "the answer is 42" }]);
		let token = "";
		const runner = s.runner({
			spawn: (spec) => {
				token = spec.env.IKEDA_TREE_TOKEN ?? "";
				return spawnChildProcess(spec);
			},
		});
		const results = await runner.run({ single: task("what is the answer") });
		expect(results).toEqual([expect.objectContaining({ ok: true, text: "the answer is 42" })]);
		// The child's task reached the model, its handshake value did not.
		expect(s.model.requests.length).toBeGreaterThan(0);
		expect(token).not.toBe("");
		expect(helloWith(s.service, token)).toMatchObject({ ok: false, error: "unknown token" });
		expect(s.audits.map((entry) => entry.kind)).toEqual(expect.arrayContaining(["subagent_started", "subagent_ended"]));
	});

	it(
		"is never sent its task, and makes no model request, when it is a pi without ikeda's handshake",
		conformance,
		async () => {
			const s = await setup([{ text: "i should never be the result" }]);
			let input = "";
			const runner = s.runner({
				// Long enough for pi to start and settle idle in rpc mode, waiting on its input.
				handshakeTimeoutMs: 3000,
				spawn: (spec) => {
					const child = spawnChildProcess(spec);
					const send = child.send;
					return {
						...child,
						send: (line: string) => {
							input += line;
							send(line);
						},
					};
				},
				launcher: {
					command: process.execPath,
					args: [
						PI_CLI,
						"--offline",
						"--no-extensions",
						"--no-skills",
						"--no-themes",
						"--no-mcp",
						"--provider",
						MOCK_PROVIDER,
					],
				},
			});
			const [result] = await runner.run({ single: task("say hi") });
			expect(result).toMatchObject({
				ok: false,
				text: expect.stringMatching(/it was killed because it recorded no handshake within 3000 ms$/),
			});
			expect(s.audits.find((entry) => entry.kind === "subagent_ended")?.data).toMatchObject({ signal: "SIGKILL" });
			// Nothing went on its input, so it had no task to send: no request of the child ever reached the model.
			expect(input).toBe("");
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(s.model.requests).toEqual([]);
			expect(s.model.pending).toBe(1);
		},
	);

	it("is stopped past its turn cap and says why", conformance, async () => {
		const s = await setup([
			{ toolCalls: [{ name: "read", arguments: { path: "a.txt" } }] },
			{ toolCalls: [{ name: "read", arguments: { path: "b.txt" } }] },
			{ text: "never reached" },
		]);
		const [result] = await s.runner().run({ single: task("read the files", { maxTurns: 1 }) });
		expect(result).toMatchObject({
			ok: false,
			text: expect.stringMatching(/it was stopped because the child passed its cap of 1 turns$/),
		});
	});

	it("is stopped at its wall-clock cap and says why", conformance, async () => {
		const s = await setup([{ text: "slow", delayMs: 10_000 }]);
		const started = Date.now();
		const [result] = await s.runner().run({ single: task("take your time", { maxWallMs: 1500 }) });
		expect(result).toMatchObject({
			ok: false,
			text: expect.stringMatching(/it was stopped because the child reached its wall-clock cap of 1500 ms$/),
		});
		expect(Date.now() - started).toBeLessThan(9000);
	});

	it("closes when its root stops answering, and its report is the result", conformance, async () => {
		let service: TreeService | undefined;
		const s = await setup(
			[
				() => {
					// The root goes away while the child waits for its model.
					void service?.stop();
					return { text: "too late", delayMs: 10_000 };
				},
			],
			{ IKEDA_TEST_SHORT_HEARTBEAT: "1" },
		);
		service = s.service;
		const started = Date.now();
		const [result] = await s.runner().run({ single: task("wait for the model") });
		expect(result).toMatchObject({
			ok: false,
			text: expect.stringMatching(
				/failed: it closed: the root's tree service was unreachable for 0.5 s.*so this subagent closed/,
			),
		});
		expect(Date.now() - started).toBeLessThan(9000);
	});
});

describe("a real writer subagent", () => {
	const gitPath = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
	const host: WorktreeGit = { git: gitPath, path: "/usr/bin:/bin" };

	it(
		"works in a worktree no hook ran in, and its uncommitted work lands on refs/ikeda/salvage/<child>",
		conformance,
		async () => {
			const s = await setup([]);
			const repo = join(s.root, "repo");
			const markers = join(s.root, "markers");
			const sessionTmp = join(s.root, "session", "tmp");
			mkdirSync(repo);
			mkdirSync(markers);
			mkdirSync(sessionTmp, { recursive: true, mode: 0o700 });
			chmodSync(join(s.root, "session"), 0o700);
			const git = (...args: string[]) =>
				execFileSync(gitPath, ["-c", "core.hooksPath=/dev/null", ...args], {
					cwd: repo,
					env: {
						PATH: "/usr/bin:/bin",
						HOME: s.root,
						GIT_CONFIG_NOSYSTEM: "1",
						GIT_AUTHOR_NAME: "t",
						GIT_AUTHOR_EMAIL: "t@example.invalid",
						GIT_COMMITTER_NAME: "t",
						GIT_COMMITTER_EMAIL: "t@example.invalid",
					},
				})
					.toString()
					.trim();
			git("init", "-q", "-b", "main");
			writeFileSync(join(repo, "a.txt"), "one\n");
			git("add", "a.txt");
			git("commit", "-qm", "first");
			for (const hook of ["post-checkout", "reference-transaction", "post-index-change"]) {
				const path = join(repo, ".git/hooks", hook);
				writeFileSync(path, `#!/bin/sh\ntouch '${markers}/${hook}'\n`);
				chmodSync(path, 0o755);
			}
			// A child that records its handshake, waits for its task on its input, leaves uncommitted work in its working
			// directory, and answers.
			const script = [
				`printf '{"type":"entry_appended","entry":{"type":"custom","customType":"ikeda-handshake","data":{"nonce":"%s"}}}\\n' "$IKEDA_CHILD_HANDSHAKE"`,
				"IFS= read -r task",
				`case "$task" in *'"type":"prompt"'*) ;; *) exit 3 ;; esac`,
				`printf '%s\\n' '{"type":"agent_start"}' '{"type":"turn_start"}'`,
				"printf 'work in progress\\n' > notes.txt && printf 'two\\n' >> a.txt",
				`printf '%s\\n' '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"left notes"}],"stopReason":"stop","usage":{"cost":{"total":0}}}}'`,
			].join("\n");
			let worktreeHooks: boolean | undefined;
			const runner = s.runner({
				launcher: { command: "/bin/sh", args: ["-c", script, "fake-child"] },
				worktrees: () => ({
					create: async (childId) => {
						const made = await createChildWorktree(
							{ repoRoot: repo, baseDir: join(sessionTmp, "worktrees"), childId },
							host,
						);
						worktreeHooks = existsSync(join(repo, ".git/worktrees", childId, "hooks"));
						return made;
					},
					salvageAndRemove: (childId, worktree) =>
						salvageAndRemoveWorktree({ repoRoot: repo, childId, worktree }, host),
				}),
			});
			const [result] = await runner.run({ single: task("write notes", { writer: true }) });
			const childId = result?.childId ?? "";
			const ref = `refs/ikeda/salvage/${childId}`;
			expect(result).toMatchObject({
				ok: true,
				text: "left notes",
				salvage: expect.stringContaining(`SALVAGED: subagent ${childId}`),
			});
			expect(result?.salvage).toContain(ref);
			expect(git("show", `${ref}:notes.txt`)).toBe("work in progress");
			expect(git("show", `${ref}:a.txt`)).toBe("one\ntwo");
			// No branch changed, the worktree is gone, and no hook ran while it was made or removed.
			expect(git("rev-parse", "main")).toBe(git("rev-parse", `${ref}~1`));
			expect(existsSync(join(sessionTmp, "worktrees", childId))).toBe(false);
			expect(worktreeHooks).toBe(false);
			expect(readdirSync(markers)).toEqual([]);
		},
	);
});

describe("the root's tree service shared by ten children", () => {
	it("holds one budget and one revert count, charged atomically across them", conformance, async () => {
		const root = tempRoot();
		const service = await startRoot(root);
		const children = Array.from({ length: 10 }, (_, index) => {
			const token = service.issue(`child-${index}`);
			service.attach(token, process.pid);
			return new RemoteTree(createTreeClient(service.socketPath, token, process.pid));
		});
		const charges = await Promise.all(
			children.map((tree) => tree.chargeIfWithin([{ key: "budgets.netSession", amount: 100, limit: 550 }])),
		);
		const reverts = await Promise.all(children.map((tree) => tree.add("reverts", 1)));
		expect(charges.filter((over) => over.length === 0)).toHaveLength(5);
		expect(charges.filter((over) => over.length > 0)).toHaveLength(5);
		expect(service.snapshot().budgets.netSession).toBe(500);
		expect([...reverts].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
		expect(service.snapshot().reverts).toBe(10);
		// One private-data flag: set by one child, seen by every other at its next refresh.
		await children[3]?.set("privateData", true);
		await Promise.all(children.map((tree) => tree.refresh()));
		expect(children.every((tree) => tree.privateData())).toBe(true);
		// One first-contact map: the first child to record a host decides it for all.
		await children[0]?.set("firstContact.example.com", "denied");
		await expect(children[1]?.set("firstContact.example.com", "allowed")).rejects.toThrow(/already denied/);
	});
});

describe("spawnChildProcess", () => {
	/** Spawns `script` under `/bin/sh` and resolves once it wrote `started`. */
	const startScript = async (script: string, killGraceMs: number) => {
		let out = "";
		const child = spawnChildProcess(
			{
				command: "/bin/sh",
				args: ["-c", script],
				env: { PATH: "/usr/bin:/bin" },
				cwd: "/",
				onStdout: (chunk) => {
					out += chunk;
				},
				onStderr: () => undefined,
			},
			{ killGraceMs },
		);
		while (!out.includes("started")) await new Promise((resolve) => setTimeout(resolve, 10));
		return child;
	};

	it("kills the child's whole process group at once when asked for an immediate kill", conformance, async () => {
		const marker = join(tempRoot(), "survivor");
		const child = await startScript(`(sleep 2; touch '${marker}') & echo started; sleep 30`, 60_000);
		child.kill("immediate");
		const exit = await child.exited;
		expect(exit.signal === "SIGKILL" || (exit.code === 137 && exit.signal === null)).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 2500));
		expect(existsSync(marker)).toBe(false);
	});

	it("escalates a graceful kill to SIGKILL on the whole group once its grace passed", conformance, async () => {
		const marker = join(tempRoot(), "survivor");
		// The child and everything it starts ignore SIGTERM, so only the escalation ends them.
		const child = await startScript(`trap '' TERM; (sleep 2; touch '${marker}') & echo started; sleep 30`, 300);
		const started = Date.now();
		child.kill();
		const exit = await child.exited;
		expect(exit.signal === "SIGKILL" || (exit.code === 137 && exit.signal === null)).toBe(true);
		expect(Date.now() - started).toBeGreaterThanOrEqual(250);
		await new Promise((resolve) => setTimeout(resolve, 2500));
		expect(existsSync(marker)).toBe(false);
	});

	it(
		"lets a gracefully killed child run its SIGTERM cleanup and exit, and kills what it left in its group",
		conformance,
		async () => {
			const root = tempRoot();
			const cleaned = join(root, "cleaned");
			const survivor = join(root, "survivor");
			// The cleanup runs on SIGTERM. The background process ignores SIGTERM and closed its output, so only the kill of
			// the group at the child's exit ends it.
			const child = await startScript(
				`(trap '' TERM; sleep 2; touch '${survivor}') >/dev/null 2>&1 & trap 'touch "${cleaned}"; exit 0' TERM; echo started; sleep 30 & wait`,
				60_000,
			);
			const started = Date.now();
			child.kill();
			expect(await child.exited).toMatchObject({ code: 0, signal: null });
			expect(Date.now() - started).toBeLessThan(5000);
			expect(existsSync(cleaned)).toBe(true);
			await new Promise((resolve) => setTimeout(resolve, 2500));
			expect(existsSync(survivor)).toBe(false);
		},
	);

	it("reports a command that cannot be spawned with no pid", async () => {
		const child = spawnChildProcess({
			command: "/nonexistent/launcher",
			args: [],
			env: {},
			cwd: "/",
			onStdout: () => undefined,
			onStderr: () => undefined,
		});
		expect(child.pid).toBeUndefined();
		expect((await child.exited).error).toMatch(/ENOENT/);
	});
});

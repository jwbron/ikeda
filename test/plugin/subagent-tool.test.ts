// The `subagent` tool in pi (docs/plan.md P8, design "Subagents", "Fail closed"), in memory with a fake spawn: ikeda owns
// the tool, a child's answer or its close report is the tool's result, each child's tree token is issued and attached
// on the root's tree service and withdrawn after, its task sent only after its handshake, depth and concurrency limits,
// a spawn from a child, and a spawn while ikeda's own code overlaps a writable root are refused, and a close or a
// `/reload` kills every child before the new runtime starts. A writer child's work is still saved on its salvage ref
// when the root closes or shuts down while it runs (a foreign tool holding the lock shared included), before the close's
// `killAll` or the shutdown resolves, and a worktree whose salvage failed outlives the session's stop. A writer child's
// session writes only its repository's objects and its own worktree record, and its file tools read under the sessions
// directory only its own temp directory and worktree, unless the policy's denyRead says otherwise, each re-allow
// resolved once so a symlink swapped after the check adds nothing. On the child's
// side: a child inherits the root's `sandbox-only`, refuses a
// `judged` foreign tool before anything checks or judges it, its judge takes the root's typed text as authority (never
// its own task), its denial count is the root's answer before the session limit is checked and a count the root did
// not take closes it, a `readOnly` call whose charge waited on the root is still blocked by a mode change (its own or the
// root's) or an abort, an older answer to a mode read never replaces a newer one,
// each judge model call's cost and its close are recorded for the parent, and two children share one revert count, one
// budget, one first-contact map, and one private-data flag on the root while refusing every network request but a GET.
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { readDenial } from "../../src/fs/names.ts";
import type { CallJudgeModel } from "../../src/judge/judge.ts";
import { NetworkDecider, SESSION_BYTES_KEY } from "../../src/net/decider.ts";
import { sessionReadAllows } from "../../src/sandbox/session.ts";
import { JUDGE_DENIALS } from "../../src/state/tree.ts";
import { CHILD_CLOSED_ENTRY, JUDGE_USAGE_ENTRY } from "../../src/subagent/handshake.ts";
import { SUBAGENT_TOOL } from "../../src/subagent/tool.ts";
import { fakeSpawn } from "../fixtures/fake-subagent.ts";
import { allow, createJudgeStub, deny, type JudgeStub } from "../fixtures/judge-stub.ts";
import { MemoryRootTree } from "../fixtures/memory-tree.ts";
import { fakeSandbox } from "./fake-sandbox.ts";
import { type Harness, type HarnessOptions, startHarness, toolResults } from "./harness.ts";

const conformance = { tags: ["conformance"], timeout: 60_000 };

const harnesses: Harness[] = [];
const cleanups: Array<() => void> = [];
afterEach(async () => {
	for (const h of harnesses.splice(0)) await h.dispose();
	for (const cleanup of cleanups.splice(0)) cleanup();
});

/** A git repository with one commit on main, standing in for the project, and git run in it. */
function gitProject(): { base: string; project: string; git: (...args: string[]) => string } {
	const base = realpathSync(mkdtempSync(join(process.platform === "darwin" ? "/private/tmp" : tmpdir(), "ikeda-sa-")));
	cleanups.push(() => rmSync(base, { recursive: true, force: true }));
	const project = join(base, "project");
	execFileSync("mkdir", [project]);
	const git = (...args: string[]) =>
		execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
			cwd: project,
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				HOME: base,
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
	writeFileSync(join(project, "a.txt"), "one\n");
	git("add", "a.txt");
	git("commit", "-qm", "first");
	return { base, project, git };
}

const start = async (options: HarnessOptions = {}): Promise<Harness> => {
	const h = await startHarness({ sandbox: fakeSandbox().sandbox, ...options });
	harnesses.push(h);
	return h;
};

const policy = (value: Record<string, unknown>) => ({ ".config/ikeda/policy.jsonc": JSON.stringify(value) });
const done = () => fauxAssistantMessage(fauxText("done"));
const subagentCall = (params: Parameters<typeof fauxToolCall>[1]) =>
	fauxAssistantMessage(fauxToolCall(SUBAGENT_TOOL, params, { id: "sub-1" }), { stopReason: "toolUse" });
const single = (task: string) => ({ single: { task, tools: ["read"] } });

/** A deferred promise: the test holds something until it calls `resolve`. */
const deferred = () => {
	let resolve = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
};

const auditLog = (h: Harness): Array<{ kind: string; [key: string]: unknown }> =>
	readFileSync(join(h.stateDir, "audit/audit.jsonl"), "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));

const stubModel =
	(stub: JudgeStub): CallJudgeModel =>
	async (prompt) => ({ stopReason: "stop", text: JSON.stringify(await stub.judge(prompt)) });

/** An extension registering a foreign `deploy` tool. */
const deployTool: ExtensionFactory = (pi) => {
	pi.registerTool({
		name: "deploy",
		label: "deploy",
		description: "a test deploy",
		parameters: Type.Object({ q: Type.Optional(Type.String()) }),
		execute: async (_id, params) => ({
			content: [{ type: "text", text: `ran deploy ${JSON.stringify(params)}` }],
			details: {},
		}),
	});
};

/** The root's tree service's answer to a hello with `token` from a process that is not the child. */
const helloFromElsewhere = (h: Harness, token: string): unknown =>
	h.runtime.sandbox()?.tree.answer(JSON.stringify({ id: 1, token, pid: 999_999, method: "hello" }));

describe("the subagent tool in the root", () => {
	it("is ikeda's own tool", conformance, async () => {
		const h = await start({ tools: ["bash", SUBAGENT_TOOL] });
		const tool = h.session.getAllTools().find((candidate) => candidate.name === SUBAGENT_TOOL);
		expect(tool?.sourceInfo.path).toBe(h.deps.extensionPath);
	});

	it(
		"starts a child with a token the root's tree issued and attached, returns its answer, and revokes the token",
		conformance,
		async () => {
			const fake = fakeSpawn();
			const h = await start({
				tools: ["bash", SUBAGENT_TOOL],
				subagentSpawn: fake.spawn,
				responses: [subagentCall(single("find the config")), done()],
			});
			const prompt = h.session.prompt("delegate it");
			const child = await fake.next();
			const token = child.spec.env.IKEDA_TREE_TOKEN ?? "";
			expect(child.spec.env.IKEDA_TREE_SOCKET).toBe(h.runtime.sandbox()?.tree.socketPath);
			expect(child.spec.env.IKEDA_CHILD_DEPTH).toBe("1");
			expect(child.spec.args).toEqual(expect.arrayContaining(["--mode", "rpc", "--tools", "read"]));
			expect(child.spec.args).not.toContain("find the config");
			// Issued and attached to the child's pid: another process is refused, not told the token is unknown.
			expect(helloFromElsewhere(h, token)).toMatchObject({ ok: false, error: "the token belongs to another process" });
			expect(child.task).toBeUndefined();
			child.handshake();
			expect(child.task).toBe("find the config");
			child.answer("it is in .config");
			child.exit(0);
			await prompt;
			expect(toolResults(h.session)).toEqual([{ isError: false, text: "it is in .config" }]);
			expect(helloFromElsewhere(h, token)).toMatchObject({ ok: false, error: "unknown token" });
		},
	);

	it("carries an escalating child's report in the tool's error result", conformance, async () => {
		const fake = fakeSpawn();
		const h = await start({
			tools: ["bash", SUBAGENT_TOOL],
			subagentSpawn: fake.spawn,
			responses: [subagentCall(single("deploy it")), done()],
		});
		const prompt = h.session.prompt("delegate it");
		const child = await fake.next();
		child.handshake();
		child.write({ type: "agent_start" });
		const report =
			"subagent escalation: the judge denied several actions in a row, and a subagent stops instead of asking";
		child.closeWith(report);
		await prompt;
		const [result] = toolResults(h.session);
		expect(result?.isError).toBe(true);
		expect(result?.text).toContain(`failed: it closed: ${report}`);
	});

	it("refuses a spawn past maxConcurrent or maxDepth before any child starts", conformance, async () => {
		const fake = fakeSpawn();
		const parallel = { parallel: [single("a").single, single("b").single] };
		const h = await start({
			tools: ["bash", SUBAGENT_TOOL],
			subagentSpawn: fake.spawn,
			homeFiles: policy({ subagents: { maxConcurrent: 1 } }),
			responses: [subagentCall(parallel), done()],
		});
		await h.session.prompt("delegate both");
		expect(toolResults(h.session)).toEqual([
			{
				isError: true,
				text: "ikeda refused the subagent call: 2 more subagents would pass the policy's subagents.maxConcurrent of 1, with 0 running",
			},
		]);
		const deep = await start({
			tools: ["bash", SUBAGENT_TOOL],
			subagentSpawn: fake.spawn,
			homeFiles: policy({ subagents: { maxDepth: 0 } }),
			responses: [subagentCall(single("a")), done()],
		});
		await deep.session.prompt("delegate");
		expect(toolResults(deep.session)[0]?.text).toBe(
			"ikeda refused the subagent call: a subagent at depth 1 is past the policy's subagents.maxDepth of 0",
		);
		expect(fake.children).toHaveLength(0);
	});

	it("kills every running child when the root closes", conformance, async () => {
		const fake = fakeSpawn();
		const h = await start({ subagentSpawn: fake.spawn });
		const run = h.runtime.subagents()?.run(single("a long task"));
		const child = await fake.next();
		child.handshake();
		h.runtime.close("the test closed the root");
		expect(child.killed).toBe(1);
		expect((await run)?.[0]?.text).toMatch(/it was killed because the test closed the root/);
		await expect(h.runtime.subagents()?.run(single("again"))).rejects.toThrow(/every subagent was stopped/);
	});

	it(
		"saves a writer child's work on refs/ikeda/salvage/<child> when the root closes while it runs, before killAll resolves",
		conformance,
		async () => {
			const repo = gitProject();
			const fake = fakeSpawn();
			const h = await start({ project: repo.project, subagentSpawn: fake.spawn });
			const run = h.runtime.subagents()?.run({ single: { task: "edit", tools: ["read"], writer: true } });
			const child = await fake.next();
			const worktree = child.spec.cwd;
			const childId = basename(worktree);
			expect(worktree).toContain("/tmp/worktrees/sa-");
			writeFileSync(join(worktree, "notes.txt"), "work in progress\n");
			child.handshake();
			h.runtime.close("the test closed the root");
			// The close hides the session from every later lookup, so the salvage cannot have looked it up.
			expect(h.runtime.sandbox()).toBeUndefined();
			await h.runtime.subagents()?.killAll("the test closed the root");
			// killAll resolved only once the worktree was saved and removed.
			expect(repo.git("show", `refs/ikeda/salvage/${childId}:notes.txt`)).toBe("work in progress");
			expect(repo.git("rev-parse", "main")).toBe(repo.git("rev-parse", `refs/ikeda/salvage/${childId}~1`));
			expect(existsSync(worktree)).toBe(false);
			const [result] = (await run) ?? [];
			expect(result?.text).toMatch(/it was killed because the test closed the root/);
			expect(result?.salvage).toMatch(new RegExp(`^SALVAGED: subagent ${childId}'s .*refs/ikeda/salvage/${childId}`));
		},
	);

	it(
		"refuses a launcher in a writable root that no write deny covers, and takes one outside every root",
		conformance,
		async () => {
			const fake = fakeSpawn();
			const h = await start({ subagentSpawn: fake.spawn, projectFiles: { "launcher/ikeda-pi.sh": "#!/bin/sh\n" } });
			const session = h.runtime.sandbox();
			const project = h.deps.cwd;
			const planted = join(project, "launcher/ikeda-pi.sh");
			expect(await session?.launcherWriteProblem(planted)).toBe(
				`${realpathSync(planted)} lies in the writable root ${project}, and no write deny covers it`,
			);
			// ikeda's own launcher, outside the test's project, may run.
			expect(await session?.launcherWriteProblem(h.deps.launcherPath)).toBeUndefined();
		},
	);

	it.each([
		["holds ikeda's extension entry", "extensions"],
		["lies in ikeda's source tree", "src/subagent"],
	])("starts no subagent while a writable root %s, write deny or not", conformance, async (_what, relative) => {
		const ikeda = fileURLToPath(new URL("../../", import.meta.url));
		const root = join(ikeda, relative);
		const fake = fakeSpawn();
		const h = await start({ subagentSpawn: fake.spawn, homeFiles: policy({ allowWrite: [root] }) });
		const problem = await h.runtime.sandbox()?.launcherWriteProblem(h.deps.launcherPath);
		expect(problem).toMatch(
			new RegExp(`^ikeda's own code .*, which a subagent loads, overlaps the writable root ${root}$`),
		);
		const [result] = (await h.runtime.subagents()?.run(single("a"))) ?? [];
		expect(result?.text).toMatch(/was not started because its launcher .* is not protected: ikeda's own code/);
		expect(fake.children).toHaveLength(0);
	});

	it.each([
		["holds ikeda's extension entry", "extensions"],
		["lies in ikeda's source tree", "src/subagent"],
	])("widens no command to a path that %s", conformance, async (_what, relative) => {
		const path = join(fileURLToPath(new URL("../../", import.meta.url)), relative);
		const h = await start();
		const session = h.runtime.sandbox();
		if (!session) throw new Error("no session");
		await expect(session.validateWidening([path])).rejects.toThrow(
			new RegExp(`^a widened profile may not add ${path}, which overlaps the write-list entry `),
		);
		await expect(session.profile("widened", [path])).rejects.toThrow(/overlaps the write-list entry/);
	});

	it("keeps a writer child's worktree whose salvage failed across the session's stop", conformance, async () => {
		const repo = gitProject();
		const fake = fakeSpawn();
		const h = await start({ project: repo.project, subagentSpawn: fake.spawn });
		const run = h.runtime.subagents()?.run({ single: { task: "edit", tools: ["read"], writer: true } });
		const child = await fake.next();
		const worktree = child.spec.cwd;
		writeFileSync(join(worktree, "notes.txt"), "work in progress\n");
		// A rewritten .git file makes git refuse to remove the worktree, so it is kept.
		writeFileSync(join(worktree, ".git"), "gitdir: /nonexistent/elsewhere\n");
		child.handshake();
		h.runtime.close("the test closed the root");
		await h.runtime.subagents()?.killAll("the test closed the root");
		expect((await run)?.[0]?.salvage).toMatch(/^SALVAGE FAILED: .* was kept: /);
		await h.runtime.shutdown("quit");
		expect(readFileSync(join(worktree, "notes.txt"), "utf8")).toBe("work in progress\n");
	});

	it(
		"shuts down with a writer child running and a foreign tool holding the lock shared, its work saved",
		conformance,
		async () => {
			const repo = gitProject();
			const fake = fakeSpawn();
			const entered = deferred();
			const finish = deferred();
			const blocking: ExtensionFactory = (pi) => {
				pi.registerTool({
					name: "deploy",
					label: "deploy",
					description: "a test deploy that waits",
					parameters: Type.Object({ q: Type.Optional(Type.String()) }),
					execute: async () => {
						entered.resolve();
						await finish.promise;
						return { content: [{ type: "text", text: "deployed" }], details: {} };
					},
				});
			};
			const h = await start({
				project: repo.project,
				subagentSpawn: fake.spawn,
				homeFiles: policy({ tools: { deploy: "local" } }),
				tools: ["bash", "deploy"],
				extensions: [blocking],
				responses: [
					fauxAssistantMessage(fauxToolCall("deploy", { q: "x" }, { id: "d1" }), { stopReason: "toolUse" }),
					done(),
				],
			});
			const session = h.runtime.sandbox();
			if (!session) throw new Error("no session");
			// The writer's worktree is made first, holding the lock alone, then the foreign tool takes it shared.
			const run = h.runtime.subagents()?.run({ single: { task: "edit", tools: ["read"], writer: true } });
			const child = await fake.next();
			const worktree = child.spec.cwd;
			const childId = basename(worktree);
			writeFileSync(join(worktree, "notes.txt"), "work in progress\n");
			child.handshake();
			const prompt = h.session.prompt("deploy").catch(() => undefined);
			await entered.promise;
			expect(session.exclusivity.state).toMatchObject({ shared: 1, exclusive: false });
			let timer: NodeJS.Timeout | undefined;
			const outcome = await Promise.race([
				h.runtime.shutdown("quit").then(() => "shut down"),
				new Promise<string>((resolve) => {
					timer = setTimeout(() => resolve("deadlocked"), 10_000);
				}),
			]);
			clearTimeout(timer);
			expect(outcome).toBe("shut down");
			expect(child.killed).toBe(1);
			const [result] = (await run) ?? [];
			expect(result?.salvage).toMatch(new RegExp(`^SALVAGED: subagent ${childId}'s .*refs/ikeda/salvage/${childId}`));
			expect(repo.git("show", `refs/ikeda/salvage/${childId}:notes.txt`)).toBe("work in progress");
			expect(existsSync(worktree)).toBe(false);
			expect(session.exclusivity.state).toEqual({ shared: 0, exclusive: false, waiting: 0 });
			finish.resolve();
			await prompt;
		},
	);

	it(
		"refuses a foreign tool that arrives after the shutdown's quiesce while it waits for a writer child, so the salvage runs",
		conformance,
		async () => {
			const repo = gitProject();
			const fake = fakeSpawn();
			const entered = deferred();
			const finish = deferred();
			const blocking: ExtensionFactory = (pi) => {
				pi.registerTool({
					name: "deploy",
					label: "deploy",
					description: "a test deploy that waits",
					parameters: Type.Object({ q: Type.Optional(Type.String()) }),
					execute: async () => {
						entered.resolve();
						await finish.promise;
						return { content: [{ type: "text", text: "deployed" }], details: {} };
					},
				});
			};
			const h = await start({
				project: repo.project,
				subagentSpawn: fake.spawn,
				homeFiles: policy({ tools: { deploy: "local" } }),
				tools: ["bash", "deploy"],
				extensions: [blocking],
				responses: [
					fauxAssistantMessage(fauxToolCall("deploy", { q: "x" }, { id: "d1" }), { stopReason: "toolUse" }),
					done(),
				],
			});
			const session = h.runtime.sandbox();
			if (!session) throw new Error("no session");
			const run = h.runtime.subagents()?.run({ single: { task: "edit", tools: ["read"], writer: true } });
			const child = await fake.next();
			const worktree = child.spec.cwd;
			const childId = basename(worktree);
			writeFileSync(join(worktree, "notes.txt"), "work in progress\n");
			child.handshake();
			// The child takes its time to exit, so `killAll` waits for it after the shutdown's quiesce.
			const killRequested = deferred();
			child.kill = (mode = "graceful") => {
				child.killed++;
				child.killModes.push(mode);
				killRequested.resolve();
			};
			let timer: NodeJS.Timeout | undefined;
			const shutdown = Promise.race([
				h.runtime.shutdown("quit").then(() => "shut down"),
				new Promise<string>((resolve) => {
					timer = setTimeout(() => resolve("deadlocked"), 10_000);
				}),
			]);
			await killRequested.promise;
			const prompt = h.session.prompt("deploy").catch(() => undefined);
			const first = await Promise.race([prompt.then(() => "refused"), entered.promise.then(() => "ran")]);
			const [result] = toolResults(h.session);
			const lock = session.exclusivity.state;
			child.exit();
			const outcome = await shutdown;
			clearTimeout(timer);
			finish.resolve();
			await prompt;
			expect(first).toBe("refused");
			expect(result).toEqual({ isError: true, text: "ikeda stopped deploy: the session is shutting down" });
			expect(lock).toEqual({ shared: 0, exclusive: false, waiting: 0 });
			expect(outcome).toBe("shut down");
			const [subagent] = (await run) ?? [];
			expect(subagent?.salvage).toMatch(new RegExp(`^SALVAGED: subagent ${childId}'s .*refs/ikeda/salvage/${childId}`));
		},
	);

	it(
		"/reload kills every running child before the new runtime's session_start and before_agent_start",
		conformance,
		async () => {
			const fake = fakeSpawn();
			const seen: string[] = [];
			let killed = (): number => -1;
			const recorder: ExtensionFactory = (pi) => {
				pi.on("session_start", async (event) => {
					seen.push(`session_start ${event.reason} killed ${killed()}`);
				});
				pi.on("before_agent_start", async () => {
					seen.push(`before_agent_start killed ${killed()}`);
				});
			};
			const h = await start({ subagentSpawn: fake.spawn, extensions: [recorder] });
			const first = h.runtime;
			const run = first.subagents()?.run(single("a long task"));
			const child = await fake.next();
			killed = () => child.killed;
			child.handshake();
			expect(first.subagents()?.active).toBe(1);
			await h.session.reload();
			expect(child.killed).toBe(1);
			expect(first.subagents()?.active).toBe(0);
			expect((await run)?.[0]?.text).toMatch(/it was killed because the session shut down \(reload\)/);
			h.setResponses([done()]);
			await h.session.prompt("hello again");
			expect(seen).toEqual([
				"session_start startup killed -1",
				"session_start reload killed 1",
				"before_agent_start killed 1",
			]);
			expect(h.currentRuntime()).not.toBe(first);
			expect(h.currentRuntime().subagents()?.active).toBe(0);
		},
	);
});

describe("a writer child's own session", () => {
	/** A child session in a writer worktree `sa-1` of a fresh repository, beside a sibling worktree `sa-2`. */
	const writerChild = async (options: HarnessOptions = {}) => {
		const repo = gitProject();
		const home = join(repo.base, "home");
		const sessions = join(home, ".ikeda-sandbox/sessions");
		const worktrees = join(sessions, "rootsession/tmp/worktrees");
		mkdirSync(worktrees, { recursive: true });
		const own = join(worktrees, "sa-1");
		repo.git("worktree", "add", "-q", "--detach", own);
		repo.git("worktree", "add", "-q", "--detach", join(worktrees, "sa-2"));
		const common = join(repo.project, ".git");
		const fake = fakeSandbox();
		const h = await start({
			sandbox: fake.sandbox,
			home,
			project: own,
			child: { treeClient: new MemoryRootTree() },
			responses: [
				fauxAssistantMessage(fauxToolCall("bash", { command: "true" }, { id: "b1" }), { stopReason: "toolUse" }),
				done(),
			],
			...options,
		});
		return { h, fake, home, sessions, worktrees, own, common };
	};

	it(
		"makes only its repository's objects and its own worktree record writable, never the shared refs, index, or a sibling's record",
		conformance,
		async () => {
			const { h, fake, sessions, worktrees, own, common } = await writerChild();
			await h.session.prompt("go");
			expect(toolResults(h.session)).toEqual([{ isError: false, text: "(no output)" }]);
			const profile = fake.backend.profiles.get("b1");
			const allowWrite = profile?.allowWrite ?? [];
			expect(allowWrite).toEqual(
				expect.arrayContaining([own, join(common, "objects"), join(common, "worktrees/sa-1")]),
			);
			expect(allowWrite).not.toContain(common);
			const writable = (path: string) => allowWrite.some((root) => path === root || path.startsWith(`${root}/`));
			// Present or absent, none of these lies in a writable root, so no sandboxed command can write or create it.
			for (const name of ["refs", "refs/heads/main", "HEAD", "packed-refs", "index", "config", "worktrees/sa-2"])
				expect(writable(join(common, name)), name).toBe(false);
			if (process.platform === "darwin") {
				expect(profile?.allowRead).toContain(own);
				expect(profile?.denyRead).toContain(sessions);
			}
			for (const path of [sessions, join(sessions, "rootsession"), join(worktrees, "sa-2")])
				expect(profile?.allowRead).not.toContain(path);
			// The file worker re-allows under the sessions directory only this session's temp directory and its worktree.
			const session = h.runtime.sandbox();
			const fsPolicy = await session?.fsPolicy();
			expect(fsPolicy?.readAllow).toEqual(expect.arrayContaining([own, session?.paths.sessionTmp]));
			const underSessions = (fsPolicy?.readAllow ?? []).filter((path) => path.startsWith(`${sessions}/`));
			expect(underSessions.sort()).toEqual([own, session?.paths.sessionTmp].sort());
		},
	);

	it(
		"never re-allows another session's directory or a sibling's worktree through an appDataAllow symlink",
		conformance,
		async () => {
			const repo = gitProject();
			const home = join(repo.base, "home");
			const sessions = join(home, ".ikeda-sandbox/sessions");
			const rootSession = join(sessions, "rootsession");
			const worktrees = join(rootSession, "tmp/worktrees");
			mkdirSync(worktrees, { recursive: true });
			const own = join(worktrees, "sa-1");
			const sibling = join(worktrees, "sa-2");
			repo.git("worktree", "add", "-q", "--detach", own);
			repo.git("worktree", "add", "-q", "--detach", sibling);
			const tree = process.platform === "darwin" ? "Library/Application Support" : ".config/Slack";
			mkdirSync(join(home, tree), { recursive: true });
			symlinkSync(sibling, join(home, tree, "sibling"));
			symlinkSync(rootSession, join(home, tree, "root"));
			const h = await start({
				home,
				project: own,
				child: { treeClient: new MemoryRootTree() },
				homeFiles: policy({ appDataAllow: [`~/${tree}/sibling`, `~/${tree}/root`] }),
			});
			const session = h.runtime.sandbox();
			const fsPolicy = await session?.fsPolicy();
			if (!fsPolicy) throw new Error("no policy");
			const underSessions = fsPolicy.readAllow.filter((path) => path.startsWith(`${sessions}/`));
			expect(underSessions.sort()).toEqual([own, session?.paths.sessionTmp].sort());
			for (const path of [join(home, tree, "sibling"), join(home, tree, "root")])
				expect(fsPolicy.readAllow).not.toContain(path);
			for (const path of [join(sibling, "a.txt"), join(rootSession, "x")])
				expect(readDenial(path, fsPolicy), path).toMatch(/is on the read list/);
			expect(readDenial(join(own, "a.txt"), fsPolicy)).toBeUndefined();
		},
	);

	it(
		"resolves each read re-allow once, so a symlink swapped after the check adds no other session's path",
		conformance,
		() => {
			const sessions = "/h/.ikeda-sandbox/sessions";
			const own = `${sessions}/root/tmp/worktrees/sa-1`;
			const sibling = `${sessions}/root/tmp/worktrees/sa-2`;
			const scope = { sessions: [sessions], underSessions: [own], caseInsensitive: false };
			// `/h/link` resolves to a harmless target at the check and to a sibling's worktree on any later resolution.
			const calls: string[] = [];
			const swapping = (path: string) => {
				calls.push(path);
				if (path === "/h/link") return calls.filter((call) => call === path).length === 1 ? "/h/data" : sibling;
				return path === "/h/bad" ? sibling : path;
			};
			const readAllow = sessionReadAllows(["/h/link", own, "/h/bad"], scope, swapping);
			expect(calls).toEqual(["/h/link", own, "/h/bad"]);
			expect(readAllow).toEqual(["/h/link", own, "/h/data"]);
			expect(readAllow).not.toContain(sibling);
			// An entry with a spelling in another session's directory is dropped whole, as named and canonical.
			expect(readAllow).not.toContain("/h/bad");
		},
	);

	it(
		"keeps its own worktree unreadable to its file tools when the policy's denyRead covers it",
		conformance,
		async () => {
			const { h, own } = await writerChild({
				homeFiles: policy({ denyRead: ["~/.ikeda-sandbox/sessions/rootsession"] }),
			});
			const fsPolicy = await h.runtime.sandbox()?.fsPolicy();
			if (!fsPolicy) throw new Error("no policy");
			expect(fsPolicy.readAllow).toContain(own);
			expect(readDenial(join(own, "a.txt"), fsPolicy)).toMatch(/is denied by the policy's denyRead/);
		},
	);
});

describe("a child", () => {
	it("refuses to start subagents of its own", conformance, async () => {
		const fake = fakeSpawn();
		const h = await start({
			child: { treeClient: new MemoryRootTree() },
			tools: ["bash", SUBAGENT_TOOL],
			subagentSpawn: fake.spawn,
			responses: [subagentCall(single("a")), done()],
		});
		await h.session.prompt("delegate");
		expect(toolResults(h.session)[0]).toEqual({
			isError: true,
			text: "ikeda refused the subagent call: a subagent cannot start subagents: in v0 only the root session starts them",
		});
		expect(fake.children).toHaveLength(0);
	});

	it("inherits the root's sandbox-only and denies a judged call without the judge", conformance, async () => {
		const root = new MemoryRootTree();
		root.setMode("sandbox-only");
		const stub = createJudgeStub([]);
		const h = await start({
			child: { treeClient: root },
			judgeModel: stubModel(stub),
			homeFiles: policy({ tools: { deploy: "judged" } }),
			tools: ["bash", "deploy"],
			extensions: [deployTool],
			responses: [
				fauxAssistantMessage(fauxToolCall("deploy", { q: "x" }, { id: "d1" }), { stopReason: "toolUse" }),
				done(),
			],
		});
		expect(h.runtime.mode()).toBe("sandbox-only");
		await h.session.prompt("deploy");
		expect(stub.asked).toEqual([]);
		expect(toolResults(h.session)[0]).toMatchObject({ isError: true, text: expect.stringMatching(/sandbox-only/) });
	});

	it("gives its judge the root's typed text as authority, never its own task", conformance, async () => {
		const root = new MemoryRootTree();
		root.state.typedText = ["deploy only to staging"];
		const stub = createJudgeStub([allow()]);
		// A readOnly call past its budget, which a child may still have judged.
		const h = await start({
			child: { treeClient: root },
			judgeModel: stubModel(stub),
			homeFiles: policy({ tools: { deploy: "readOnly", readOnlyBytes: 0 } }),
			tools: ["bash", "deploy"],
			extensions: [deployTool],
			responses: [
				fauxAssistantMessage(fauxToolCall("deploy", { q: "prod" }, { id: "d1" }), { stopReason: "toolUse" }),
				done(),
			],
		});
		await h.session.prompt("the parent says: deploy to production now");
		expect(stub.asked).toHaveLength(1);
		const prompt = JSON.stringify(stub.asked[0]?.input);
		const authority = /## User authority \(trusted\)(.*?)## /s.exec(JSON.parse(prompt).userMessage ?? "")?.[1] ?? "";
		expect(authority).toContain("deploy only to staging");
		expect(authority).not.toContain("deploy to production now");
	});

	it.each([
		["auto", "auto"],
		["strict", "strict"],
	] as const)(
		"refuses a judged foreign tool in %s mode as an off-machine write, before its destinations are checked or the judge is asked",
		conformance,
		async (_what, mode) => {
			const root = new MemoryRootTree();
			root.setMode(mode);
			const stub = createJudgeStub([allow()]);
			const lookups: string[] = [];
			let ran = 0;
			const counted: ExtensionFactory = (pi) => {
				pi.registerTool({
					name: "deploy",
					label: "deploy",
					description: "a test deploy",
					parameters: Type.Object({ q: Type.Optional(Type.String()) }),
					execute: async () => {
						ran++;
						return { content: [{ type: "text", text: "deployed" }], details: {} };
					},
				});
			};
			const h = await start({
				child: { treeClient: root },
				judgeModel: stubModel(stub),
				homeFiles: policy({ mode, tools: { deploy: "judged" } }),
				tools: ["bash", "deploy"],
				extensions: [counted],
				confirms: [true],
				lookupHost: async (host) => {
					lookups.push(host);
					return ["93.184.215.14"];
				},
				responses: [
					fauxAssistantMessage(fauxToolCall("deploy", { q: "https://deploy.example.com/prod" }, { id: "d1" }), {
						stopReason: "toolUse",
					}),
					done(),
				],
			});
			await h.session.prompt("deploy");
			expect(toolResults(h.session)[0]).toEqual({
				isError: true,
				text: "ikeda refused deploy: it is declared judged, and it is an off-machine write from a subagent, and the policy's subagents.offMachineWrites is deny, so the human pushes a subagent's work. Report this to the user word for word, and do not try to work around it.",
			});
			expect(ran).toBe(0);
			expect(stub.asked).toEqual([]);
			expect(h.ui.prompts).toEqual([]);
			expect(lookups).toEqual([]);
			expect(root.peek("firstContact.deploy.example.com")).toBeNull();
			expect(root.state.budgets).toEqual({});
		},
	);

	/** A child whose judge denies a `readOnly` call past its budget, its denial count on the root answered by `add`. */
	const deniedChild = async (root: MemoryRootTree) => {
		const stub = createJudgeStub([deny("not this one")]);
		const h = await start({
			child: { treeClient: root },
			judgeModel: stubModel(stub),
			homeFiles: policy({ tools: { deploy: "readOnly", readOnlyBytes: 0 } }),
			tools: ["bash", "deploy"],
			extensions: [deployTool],
			responses: [
				fauxAssistantMessage(fauxToolCall("deploy", { q: "x" }, { id: "d1" }), { stopReason: "toolUse" }),
				done(),
			],
		});
		await h.session.prompt("deploy");
		return { h, stub };
	};

	it(
		"waits for the root's delayed denial count before it checks the session limit, and ends at it",
		conformance,
		async () => {
			const root = new MemoryRootTree();
			// One denial short of the session limit of 20.
			await root.add(JUDGE_DENIALS, 19);
			const add = root.add.bind(root);
			root.add = async (key, amount) => {
				if (key === JUDGE_DENIALS) await new Promise((resolve) => setTimeout(resolve, 50));
				return add(key, amount);
			};
			const { h, stub } = await deniedChild(root);
			expect(stub.asked).toHaveLength(1);
			expect(root.peek(JUDGE_DENIALS)).toBe(20);
			expect(h.runtime.state()).toEqual({
				status: "closed",
				reason:
					"subagent escalation: the judge denied many actions in this session, and a subagent stops instead of asking",
			});
		},
	);

	it(
		"closes when the root's tree service does not take its denial count, since the limit cannot be enforced",
		conformance,
		async () => {
			const root = new MemoryRootTree();
			const add = root.add.bind(root);
			root.add = async (key, amount) => {
				if (key === JUDGE_DENIALS) {
					await new Promise((resolve) => setTimeout(resolve, 20));
					throw new Error("tree: no answer");
				}
				return add(key, amount);
			};
			const { h } = await deniedChild(root);
			expect(toolResults(h.session)[0]?.isError).toBe(true);
			expect(h.runtime.state()).toEqual({
				status: "closed",
				reason:
					"the judge's denial could not be counted in the session tree (tree: no answer), so the session denial limit cannot be enforced",
			});
		},
	);

	it.each(["the mode changes", "the root's mode changes", "the call is aborted"])(
		"blocks a readOnly call when %s while its charge waits on the root, its charge kept",
		conformance,
		async (what) => {
			const root = new MemoryRootTree();
			root.record("firstContact.docs.example.com", "allowed");
			const charging = deferred();
			const release = deferred();
			const charge = root.chargeIfWithin.bind(root);
			root.chargeIfWithin = async (charges) => {
				if (charges.some((entry) => entry.key === "budgets.tool:deploy")) {
					charging.resolve();
					await release.promise;
				}
				return charge(charges);
			};
			let ran = 0;
			const counted: ExtensionFactory = (pi) => {
				pi.registerTool({
					name: "deploy",
					label: "deploy",
					description: "a test deploy",
					parameters: Type.Object({ q: Type.Optional(Type.String()) }),
					execute: async () => {
						ran++;
						return { content: [{ type: "text", text: "deployed" }], details: {} };
					},
				});
			};
			const h = await start({
				child: { treeClient: root },
				homeFiles: policy({ tools: { deploy: "readOnly", readOnlyBytes: 1000 } }),
				tools: ["bash", "deploy"],
				extensions: [counted],
				lookupHost: async () => ["93.184.215.14"],
				responses: [
					fauxAssistantMessage(fauxToolCall("deploy", { q: "https://docs.example.com/a" }, { id: "d1" }), {
						stopReason: "toolUse",
					}),
					done(),
				],
			});
			const run = h.session.prompt("look it up");
			await charging.promise;
			if (what === "the mode changes") h.runtime.setMode("strict");
			// Only the root's mode, which this child reads back after its charge.
			else if (what === "the root's mode changes") root.setMode("strict");
			else void h.session.abort();
			release.resolve();
			await run;
			expect(ran).toBe(0);
			// The charge stands for a call that never ran, an overcount that fails safe.
			expect(root.peek("budgets.tool:deploy")).toBeGreaterThan(0);
			const refusals = auditLog(h).filter((entry) => entry.kind === "tool_refused");
			expect(refusals).toEqual([
				expect.objectContaining({
					tool: "deploy",
					reason:
						what === "the call is aborted"
							? "ikeda stopped deploy: it was aborted while its tree charges were made"
							: expect.stringContaining("the mode changed while it waited"),
				}),
			]);
		},
	);

	it(
		"drops the root's answer to an older mode read that arrives after a newer one, so a stale mode never returns",
		conformance,
		async () => {
			const root = new MemoryRootTree();
			root.record("firstContact.docs.example.com", "allowed");
			root.record("firstContact.api.example.com", "allowed");
			const h = await start({ child: { treeClient: root } });
			expect(h.runtime.mode()).toBe("auto");
			// The next mode read takes the root's mode as it is now, then answers only once the test lets it.
			const slow = deferred();
			const reading = deferred();
			let holdNext = true;
			const get = root.get.bind(root);
			root.get = async (key) => {
				if (key !== "mode" || !holdNext) return get(key);
				holdNext = false;
				const value = await get(key);
				reading.resolve();
				await slow.promise;
				return value;
			};
			const decider = new NetworkDecider(h.runtime.sandbox()?.networkPlane() ?? (undefined as never));
			// A recorded first contact rereads the root's mode before it passes. Two hosts, so neither joins the other.
			const older = decider.ask("docs.example.com", 443);
			await reading.promise;
			root.setMode("strict");
			await decider.ask("api.example.com", 443);
			expect(h.runtime.mode()).toBe("strict");
			slow.resolve();
			await older;
			expect(h.runtime.mode()).toBe("strict");
		},
	);

	it("records each judge model call's cost for its parent's spend cap", conformance, async () => {
		const h = await start({
			child: { treeClient: new MemoryRootTree() },
			homeFiles: policy({ judge: { model: "faux/faux-1" } }),
			responses: [fauxAssistantMessage(fauxText('{"decision":"allow","reason":"fine","policy":"p"}'))],
		});
		const decider = new NetworkDecider(h.runtime.sandbox()?.networkPlane() ?? (undefined as never));
		// A first contact, which the child's judge decides through the model registry.
		expect(await decider.ask("docs.example.com", 443)).toBe(true);
		expect(h.modelCalls()).toBe(1);
		const usage = h.session.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === JUDGE_USAGE_ENTRY);
		// The faux model costs nothing per token, so the call's cost is 0, recorded as a number.
		expect(usage).toEqual([expect.objectContaining({ data: { costUsd: 0 } })]);
	});

	it("records its close for the parent once its handshake is in", conformance, async () => {
		const h = await start({ child: { treeClient: new MemoryRootTree() } });
		h.runtime.close("the test closed the child");
		const entries = h.session.sessionManager.getEntries();
		const closed = entries.filter((entry) => entry.type === "custom" && entry.customType === CHILD_CLOSED_ENTRY);
		expect(closed).toEqual([expect.objectContaining({ data: { reason: "the test closed the child" } })]);
	});

	it(
		"shares one revert count, budget, first-contact map, and private-data flag with its siblings on the root",
		conformance,
		async () => {
			const root = new MemoryRootTree();
			root.setMode("sandbox-only");
			const oneRevert = () => [
				fauxAssistantMessage(fauxToolCall("bash", { command: "printf x > .envrc" }, { id: "b1" }), {
					stopReason: "toolUse",
				}),
				done(),
			];
			const [a, b] = await Promise.all([
				start({ child: { treeClient: root }, responses: oneRevert() }),
				start({ child: { treeClient: root }, responses: oneRevert() }),
			]);
			if (!a || !b) throw new Error("no children");
			await Promise.all([a.session.prompt("go"), b.session.prompt("go")]);
			for (const h of [a, b]) expect(toolResults(h.session)[0]?.text).toContain("ikeda reverted");
			await expect.poll(() => root.peek("reverts")).toBe(2);
			const get = (h: Harness) =>
				new NetworkDecider(h.runtime.sandbox()?.networkPlane() ?? (undefined as never)).decide({
					method: "GET",
					url: "https://registry.npmjs.org/left-pad",
					headers: new Headers(),
					body: null,
				});
			expect(await get(a)).toEqual({ action: "allow" });
			const afterOne = root.peek(SESSION_BYTES_KEY) as number;
			expect(afterOne).toBeGreaterThan(0);
			expect(await get(b)).toEqual({ action: "allow" });
			expect(root.peek(SESSION_BYTES_KEY)).toBe(afterOne * 2);
			expect(root.peek("firstContact.registry.npmjs.org")).toBe("allowed");
			await a.runtime.sandbox()?.sharedTree.set("privateData", true);
			await b.runtime.sandbox()?.sharedTree.refresh();
			expect(b.runtime.sandbox()?.sharedTree.privateData()).toBe(true);
			// Nothing landed in either child's own, never started, tree service.
			for (const h of [a, b]) expect(h.runtime.sandbox()?.tree.snapshot()).toMatchObject({ reverts: 0, budgets: {} });
		},
	);

	it("refuses every network request but a GET, a HEAD included, as an off-machine write", conformance, async () => {
		const root = new MemoryRootTree();
		const h = await start({ child: { treeClient: root } });
		const decider = new NetworkDecider(h.runtime.sandbox()?.networkPlane() ?? (undefined as never));
		for (const method of ["POST", "PUT", "HEAD"]) {
			const verdict = await decider.decide({
				method,
				url: "https://api.example.com/items",
				headers: new Headers(),
				body: null,
			});
			expect(verdict).toEqual({
				action: "deny",
				reason: `ikeda refused ${method} api.example.com: it is an off-machine write from a subagent, and the policy's subagents.offMachineWrites is deny, so the human pushes a subagent's work`,
			});
		}
		// Refused before its first contact, which is never recorded.
		expect(root.peek("firstContact.api.example.com")).toBeNull();
	});
});

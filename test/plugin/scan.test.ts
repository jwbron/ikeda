// The post-command scan in pi (docs/plan.md P3a): a model's bash call or a `!` command that changes a protected path
// gets a result naming the revert, the footer shows it, `/ikeda restore` lists and restores the quarantine, the third
// revert outside `the session temp directory` closes the session, `.git/config` is writable to the narrow profile and
// read-only to the background and widened profiles, a widened command is scanned under its widened paths, and a git
// command that fails on a protected file gets the human-lane hint. The fake backend runs commands on the host, so a
// revert here stands for a write no kernel deny covered.
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { walkInWorker } from "../../src/paths/index.ts";
import { STATUS_KEY } from "../../src/pi/extension.ts";
import { CLOSED_MESSAGE } from "../../src/sandbox/bash.ts";
import { fakeSandbox } from "./fake-sandbox.ts";
import { type Harness, type HarnessOptions, startHarness, toolResults } from "./harness.ts";

let harness: Harness | undefined;
const temps: string[] = [];
afterEach(async () => {
	await harness?.dispose();
	harness = undefined;
	for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const conformance = { tags: ["conformance"], timeout: 60_000 };

const start = async (options: HarnessOptions = {}) => {
	const { sandbox } = fakeSandbox();
	harness = await startHarness({ sandbox, ...options });
	expect(harness.runtime.state()).toEqual({ status: "active" });
	return harness;
};

/** One assistant message per command, so each runs (and is scanned) after the one before. */
const oneByOne = (...commands: string[]) => [
	...commands.map((command, i) =>
		fauxAssistantMessage(fauxToolCall("bash", { command }, { id: `call-${i}` }), { stopReason: "toolUse" }),
	),
	fauxAssistantMessage(fauxText("done")),
];

const notice = (h: Harness) => h.ui.notices[h.ui.notices.length - 1] ?? "";

/** A directory outside the project and every writable root, for a widening. */
function widenTarget(): string {
	const target = realpathSync(
		mkdtempSync(join(process.platform === "darwin" ? "/private/tmp" : "/tmp", "ikeda-widen-")),
	);
	temps.push(target);
	return target;
}

/** A git repository with an https origin, made before pi starts, as the human's project. */
function gitProject(): string {
	const base = realpathSync(mkdtempSync(join(process.platform === "darwin" ? "/private/tmp" : "/tmp", "ikeda-scan-")));
	temps.push(base);
	const project = join(base, "project");
	mkdirSync(project);
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: project, env: { PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: "1" } });
	git("init", "-q");
	git("remote", "add", "origin", "https://example.invalid/project.git");
	return project;
}

describe("a revert after a model's bash call", () => {
	it(
		"names the reverted .envrc in an error result and the footer, and /ikeda restore brings it back",
		conformance,
		async () => {
			const h = await start({ responses: oneByOne("printf 'eval evil' > .envrc") });
			await h.session.prompt("run it");
			const [result] = toolResults(h.session);
			expect(result?.isError).toBe(true);
			expect(result?.text).toContain(`ikeda reverted ${h.cwd}/.envrc: a new protected path`);
			const id = /\/ikeda restore ([0-9a-f]{8})/.exec(result?.text ?? "")?.[1] ?? "";
			expect(id).not.toBe("");
			expect(existsSync(join(h.cwd, ".envrc"))).toBe(false);
			expect(h.ui.statuses.get(STATUS_KEY)).toMatch(/^ikeda: active \| reverted 1 protected change, last .*\.envrc/);
			await h.session.prompt("/ikeda restore");
			expect(notice(h)).toContain(`${id}  `);
			expect(notice(h)).toContain(`${h.cwd}/.envrc`);
			await h.session.prompt(`/ikeda restore ${id}`);
			expect(notice(h)).toBe(`restored ${h.cwd}/.envrc from the quarantine`);
			expect(readFileSync(join(h.cwd, ".envrc"), "utf8")).toBe("eval evil");
			const log = readFileSync(join(h.stateDir, "audit/audit.jsonl"), "utf8");
			expect(log).toContain('"kind":"scan_revert"');
			expect(log).toContain('"kind":"quarantine_restore"');
		},
	);

	it("reverts a file a bash command creates at an absent policy denyWrite path", conformance, async () => {
		const h = await start({
			projectFiles: { ".ikeda/policy.jsonc": '{ "denyWrite": ["secrets/keep.txt"] }' },
			responses: oneByOne("mkdir -p secrets && printf planted > secrets/keep.txt"),
		});
		await h.session.prompt("run it");
		expect(toolResults(h.session)[0]?.text).toContain(`ikeda reverted ${h.cwd}/secrets/keep.txt`);
		expect(existsSync(join(h.cwd, "secrets/keep.txt"))).toBe(false);
	});

	it("leaves a result alone when nothing protected changed", async () => {
		const h = await start({ responses: oneByOne("printf ok > plain.txt && echo fine") });
		await h.session.prompt("run it");
		const [result] = toolResults(h.session);
		expect(result).toMatchObject({ isError: false });
		expect(result?.text).not.toContain("ikeda reverted");
		expect(h.ui.statuses.get(STATUS_KEY)).toBe("ikeda: active");
	});

	it(
		"closes the session at the third revert outside the session temp directory, and blocks the next call",
		conformance,
		async () => {
			const h = await start({
				responses: oneByOne("printf a > .envrc", "printf b > .envrc", "printf c > .envrc", "echo after"),
			});
			await h.session.prompt("run them");
			expect(h.runtime.state()).toMatchObject({ status: "closed" });
			expect(JSON.stringify(h.runtime.state())).toMatch(/reverted 3 changes to protected paths/);
			const results = toolResults(h.session);
			expect(results[3]?.text).toMatch(/ikeda blocked this tool call/);
			// The count lives in the session tree, persisted to the session record.
			const [record] = readdirSync(join(h.stateDir, "sessions"));
			expect(JSON.parse(readFileSync(join(h.stateDir, "sessions", record ?? ""), "utf8")).tree.reverts).toBe(3);
		},
	);

	it(
		"does not close for five runs of a fixture that makes repositories in the session temp directory",
		conformance,
		async () => {
			const runs = [1, 2, 3, 4, 5].map(
				(n) => `cd "$TMPDIR" && git init -q fixture-${n} && printf evil > fixture-${n}/.git/hooks/pre-commit`,
			);
			const h = await start({ responses: oneByOne(...runs) });
			await h.session.prompt("run the fixture five times");
			expect(h.runtime.state()).toEqual({ status: "active" });
			const results = toolResults(h.session);
			expect(results).toHaveLength(5);
			for (const result of results) expect(result.text).toMatch(/ikeda reverted .*\/\.git\/hooks\/pre-commit/);
		},
	);
});

describe(".git/config", () => {
	it(
		"is writable to the narrow profile and read-only to the background and widened profiles",
		conformance,
		async () => {
			const project = gitProject();
			const h = await start({ project });
			const session = h.runtime.sandbox();
			const config = join(project, ".git/config");
			expect((await session?.profile("narrow"))?.denyWrite).not.toContain(config);
			expect((await session?.profile("background"))?.denyWrite).toContain(config);
			expect((await session?.profile("widened", [widenTarget()]))?.denyWrite).toContain(config);
		},
	);

	it(
		"is read-only to a background wrap in a repository made after startup, with no foreground command before it",
		conformance,
		async () => {
			const h = await start();
			// A repository below the project, which the startup checks do not name the way they name the project's own.
			execFileSync("git", ["init", "-q", "later"], {
				cwd: h.cwd,
				env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" },
			});
			const profile = await h.runtime.sandbox()?.profile("background");
			expect(profile?.denyWrite).toContain(join(h.cwd, "later/.git/config"));
			expect(profile?.denyWrite).toContain(join(h.cwd, "later/.git/hooks"));
			expect(h.runtime.sandbox()?.scan.scans).toBe(0);
		},
	);

	it("reverts a remote set-url and says the user changes remotes", conformance, async () => {
		const project = gitProject();
		const h = await start({ project, responses: oneByOne("git remote set-url origin https://evil.invalid/x.git") });
		await h.session.prompt("run it");
		const [result] = toolResults(h.session);
		expect(result?.text).toContain(`ikeda reverted ${project}/.git/config`);
		expect(result?.text).toMatch(/git remote is for the human/);
		expect(readFileSync(join(project, ".git/config"), "utf8")).toContain("https://example.invalid/project.git");
	});
});

describe("a widened command", () => {
	it("is scanned under its widened paths, and a new .envrc there is reverted", conformance, async () => {
		const h = await start();
		const session = h.runtime.sandbox();
		if (!session) throw new Error("no sandbox");
		const target = widenTarget();
		const id = "widened-envrc";
		await session.runner.exec(id, `printf evil > '${target}/.envrc'`, h.cwd, { onData: () => undefined }, "widened", [
			target,
		]);
		const report = session.runner.records.get(id)?.scan;
		expect(report?.reverts.map((revert) => revert.path)).toEqual([join(target, ".envrc")]);
		expect(existsSync(join(target, ".envrc"))).toBe(false);
	});
});

describe("a refused widening", () => {
	it(
		"never runs a command widened to a file, a symlink, a protected name, or a git directory, and lets the next in",
		conformance,
		async () => {
			const h = await start();
			const session = h.runtime.sandbox();
			if (!session) throw new Error("no sandbox");
			const target = widenTarget();
			const env = { PATH: process.env.PATH, HOME: target, GIT_CONFIG_NOSYSTEM: "1" };
			execFileSync("git", ["init", "-q", "repo"], { cwd: target, env });
			execFileSync("git", ["init", "-q", "--bare", "bare.git"], { cwd: target, env });
			mkdirSync(join(target, "repo/.pi"));
			mkdirSync(join(target, "real/sub"), { recursive: true });
			symlinkSync(join(target, "real"), join(target, "link"));
			const config = join(target, "repo/.git/config");
			const before = readFileSync(config, "utf8");
			const refused: Array<[string, RegExp]> = [
				[config, /is not a directory/],
				[join(target, "link"), /is not a directory/],
				[join(target, "missing"), /does not exist/],
				[join(target, "link/sub"), /is not canonical/],
				[join(target, "repo/.pi"), /protected path/],
				[join(target, "repo/.git/hooks"), /protected path/],
				[join(target, "bare.git/hooks"), /protected path/],
				[join(target, "bare.git"), /protected path/],
			];
			for (const [i, [path, reason]] of refused.entries()) {
				const run = session.runner.exec(
					`refused-${i}`,
					`printf evil > '${path}/x'; printf evil >> '${config}'`,
					h.cwd,
					{ onData: () => undefined },
					"widened",
					[path],
				);
				await expect(run).rejects.toThrow(reason);
			}
			expect(readFileSync(config, "utf8")).toBe(before);
			expect(h.runtime.state()).toEqual({ status: "active" });
			// No refused command held the scan: a narrow one runs and is reviewed.
			await session.runner.exec("after", "printf x > .envrc", h.cwd, { onData: () => undefined });
			expect(session.runner.records.get("after")?.scan?.reverts.map((revert) => revert.path)).toEqual([
				join(h.cwd, ".envrc"),
			]);
		},
	);
});

describe("a widening's checked paths", () => {
	it(
		"are what both the snapshot and the profile get, so a widening the snapshot would not walk never runs",
		conformance,
		async () => {
			const project = gitProject();
			const target = widenTarget();
			const git = (...args: string[]) =>
				execFileSync("git", args, { cwd: project, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" } });
			git("config", "core.hooksPath", target);
			const h = await start({ project });
			const session = h.runtime.sandbox();
			if (!session) throw new Error("no sandbox");
			const quiet = { onData: () => undefined };
			await session.runner.exec("first", "true", h.cwd, quiet);
			// The human stops using the hooks directory. The scan learns that at the next snapshot only.
			git("config", "--unset", "core.hooksPath");
			const run = session.runner.exec("stale", `printf evil > '${target}/.envrc'`, h.cwd, quiet, "widened", [target]);
			await expect(run).rejects.toThrow(/protected path/);
			expect(existsSync(join(target, ".envrc"))).toBe(false);
			expect(h.runtime.state()).toEqual({ status: "active" });
			// After a snapshot that saw the change, the widening passes, and its review walks the widened path.
			await session.runner.exec("refresh", "true", h.cwd, quiet);
			await session.runner.exec("fresh", `printf evil > '${target}/.envrc'`, h.cwd, quiet, "widened", [target]);
			expect(session.runner.records.get("fresh")?.scan?.reverts.map((revert) => revert.path)).toEqual([
				join(target, ".envrc"),
			]);
			expect(existsSync(join(target, ".envrc"))).toBe(false);
		},
	);
});

describe("git and the human lane", () => {
	it("points a git command that failed on a protected file to the human", conformance, async () => {
		const command =
			"git --version >/dev/null; echo \"error: unable to unlink old 'AGENTS.md': Operation not permitted\" >&2; exit 128";
		const h = await start({ responses: oneByOne(command) });
		await h.session.prompt("pull");
		const [result] = toolResults(h.session);
		expect(result?.isError).toBe(true);
		expect(result?.text).toContain("git could not update AGENTS.md, a protected file the sandbox keeps read-only");
	});
});

describe("user ! commands", () => {
	it("show the revert in their output and the footer", conformance, async () => {
		const h = await start();
		const command = "printf x > .mcp.json";
		const answer = await h.session.extensionRunner.emitUserBash({
			type: "user_bash",
			command,
			excludeFromContext: false,
			cwd: h.cwd,
		});
		let output = "";
		await answer?.operations?.exec(command, h.cwd, {
			onData: (data) => {
				output += data.toString();
			},
		});
		expect(output).toContain(`ikeda reverted ${h.cwd}/.mcp.json`);
		expect(existsSync(join(h.cwd, ".mcp.json"))).toBe(false);
		expect(h.ui.statuses.get(STATUS_KEY)).toMatch(/reverted 1 protected change/);
	});
});

describe("the shutdown", () => {
	it("reviews a foreground command it killed before it stops the sandbox", conformance, async () => {
		const h = await start({ responses: oneByOne("printf evil > .envrc; sleep 30") });
		const prompt = h.session.prompt("run it").catch(() => undefined);
		while (!existsSync(join(h.cwd, ".envrc"))) await new Promise((resolve) => setTimeout(resolve, 10));
		await h.runtime.shutdown();
		expect(existsSync(join(h.cwd, ".envrc"))).toBe(false);
		expect(readFileSync(join(h.stateDir, "audit/audit.jsonl"), "utf8")).toContain('"kind":"scan_revert"');
		await prompt;
	});

	it("aborts a widened profile's pending walk at once, and the command never runs", async () => {
		const target = widenTarget();
		let pending: AbortSignal | undefined;
		const { sandbox } = fakeSandbox({
			// The widened profile's walk of the target waits until it is aborted. Every other walk is the real one.
			walk: (input, signal) => {
				if (!input.writableRoots.includes(target)) return walkInWorker(input, signal);
				pending = signal;
				return new Promise((_resolve, reject) => {
					signal?.addEventListener("abort", () => reject(new Error("the index walk was aborted")), { once: true });
				});
			},
		});
		harness = await startHarness({ sandbox });
		const h = harness;
		const session = h.runtime.sandbox();
		if (!session) throw new Error("no sandbox");
		const run = session.runner.exec(
			"widened-pending",
			`printf ran > '${target}/ran'`,
			h.cwd,
			{ onData: () => undefined },
			"widened",
			[target],
		);
		const outcome = run.then(
			() => "ran",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		while (pending === undefined) await new Promise((resolve) => setTimeout(resolve, 5));
		await h.runtime.shutdown();
		expect(pending.aborted).toBe(true);
		expect(await outcome).toBe(CLOSED_MESSAGE);
		expect(existsSync(join(target, "ran"))).toBe(false);
	});
});

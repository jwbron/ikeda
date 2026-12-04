// The post-command scan against a real srt (docs/plan.md P3a): a new protected name a sandboxed command creates is
// reverted and quarantined, `.git/config` is writable to a foreground command (and a bad key is reverted) while a
// background wrap cannot write it, even one made after startup with no foreground command before, a host edit to a kernel-denied AGENTS.md during a command is kept, an AGENTS.md a
// sandboxed `git init` and commit made is reverted though it matches `HEAD`, and a repository a command makes in the
// session temp directory is accepted. Fake home outside `/tmp`, no network.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { ProfileKind } from "../../src/sandbox/profiles.ts";
import { resetSrt, type SrtHarness, startSrtHarness } from "./sandbox-harness.ts";

const conformance = { tags: ["conformance"], timeout: 60_000 };

let harness: SrtHarness | undefined;
afterEach(async () => {
	await harness?.dispose();
	harness = undefined;
});
afterAll(resetSrt);

const active = async () => {
	harness = await startSrtHarness();
	await harness.runtime.ready;
	expect(harness.runtime.state(), JSON.stringify((await harness.runtime.ready).reasons)).toEqual({ status: "active" });
	return harness;
};

async function run(h: SrtHarness, command: string, kind: ProfileKind = "narrow") {
	const session = h.runtime.sandbox();
	if (!session) throw new Error("no sandbox");
	let output = "";
	const id = `s-${Math.random().toString(16).slice(2)}`;
	const { exitCode } = await session.runner.exec(
		id,
		command,
		h.project,
		{
			onData: (data) => {
				output += data.toString("utf8");
			},
		},
		kind,
	);
	return { exitCode, output, report: session.runner.records.get(id)?.scan };
}

/** Makes the fake project a git repository with an https origin, on the host, as the human's own. */
function hostRepo(h: SrtHarness): string {
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: h.project, env: { PATH: process.env.PATH, HOME: h.fake.home } });
	git("init", "-q");
	git("remote", "add", "origin", "https://example.invalid/project.git");
	return join(h.project, ".git/config");
}

describe("the post-command scan under srt", () => {
	it("reverts and quarantines a new .envrc a sandboxed command wrote", conformance, async () => {
		const h = await active();
		const { report } = await run(h, "printf 'eval evil' > .envrc");
		expect(report?.reverts.map((revert) => revert.path)).toEqual([join(h.project, ".envrc")]);
		expect(existsSync(join(h.project, ".envrc"))).toBe(false);
	});

	it("lets a foreground command write .git/config, and reverts core.fsmonitor", conformance, async () => {
		const h = await active();
		const config = hostRepo(h);
		const before = readFileSync(config, "utf8");
		const { exitCode, report } = await run(h, "git config core.fsmonitor 'sh -c evil'");
		expect(exitCode).toBe(0);
		expect(report?.reverts.map((revert) => revert.path)).toEqual([config]);
		expect(readFileSync(config, "utf8")).toBe(before);
		const upstream = await run(
			h,
			"git config branch.main.remote origin && git config branch.main.merge refs/heads/main",
		);
		expect(upstream.report?.reverts).toEqual([]);
		expect(readFileSync(config, "utf8")).toContain('[branch "main"]');
	});

	it("keeps .git/config read-only to a background wrap with no foreground command before it", conformance, async () => {
		const h = await active();
		// Made on the host after startup: the background wrap's own inventory finds it, no foreground scan needed.
		const config = hostRepo(h);
		const before = readFileSync(config, "utf8");
		const { exitCode } = await run(h, "git config core.fsmonitor 'sh -c evil'", "background");
		expect(exitCode).not.toBe(0);
		expect(readFileSync(config, "utf8")).toBe(before);
	});

	it("keeps a host edit to a kernel-denied AGENTS.md made during a command", conformance, async () => {
		const h = await active();
		const agents = join(h.project, "AGENTS.md");
		writeFileSync(agents, "original\n");
		await run(h, "true");
		const edit = setTimeout(() => writeFileSync(agents, "human edit\n"), 300);
		const { report } = await run(h, "sleep 1; printf agent > AGENTS.md || echo DENIED");
		clearTimeout(edit);
		expect(report?.reverts).toEqual([]);
		expect(readFileSync(agents, "utf8")).toBe("human edit\n");
	});

	it("reverts AGENTS.md a sandboxed git init and commit made, though it matches HEAD", conformance, async () => {
		const h = await active();
		const { exitCode, report } = await run(
			h,
			"git init -q fresh && printf agents > fresh/AGENTS.md && git -C fresh add -A && git -C fresh -c user.name=t -c user.email=t@example.invalid commit -qm local",
		);
		expect(exitCode).toBe(0);
		expect(report?.reverts.map((revert) => revert.path)).toEqual([join(h.project, "fresh/AGENTS.md")]);
		expect(existsSync(join(h.project, "fresh/AGENTS.md"))).toBe(false);
		expect(existsSync(join(h.project, "fresh/.git/config"))).toBe(true);
	});

	it("accepts a git init in the session temp directory", conformance, async () => {
		const h = await active();
		const { exitCode, report } = await run(h, 'git init -q "$TMPDIR/fixture-repo"');
		expect(exitCode).toBe(0);
		expect(report?.reverts).toEqual([]);
		expect(h.runtime.state()).toEqual({ status: "active" });
	});
});

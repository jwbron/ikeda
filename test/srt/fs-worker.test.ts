// P2b against a real srt (docs/plan.md P2b, G-2b.1): ikeda's file tools run in the file worker inside srt with the
// narrow profile. pi runs in memory with ikeda loaded, under a fake home outside `/tmp`. Each outcome is checked on
// the host where it can be.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { appliesOn, FAKE_MARK } from "../fixtures/fake-home.ts";
import { EXPECTED_ERRORS, writeFixtureTree } from "../fixtures/fs-cases.ts";
import { compareCases, ikedaTool, trees } from "../plugin/fs-conformance.ts";
import { resetSrt, type SrtHarness, type SrtHarnessOptions, startSrtHarness } from "./sandbox-harness.ts";

process.env.PI_OFFLINE = "1";
const conformance = { tags: ["conformance"], timeout: 120_000 };

let harness: SrtHarness | undefined;
afterEach(async () => {
	await harness?.dispose();
	harness = undefined;
});
afterAll(resetSrt);

const active = async (options: SrtHarnessOptions = {}) => {
	harness = await startSrtHarness({ tools: ["bash", "read", "write", "edit", "grep", "find", "ls"], ...options });
	const ready = await harness.runtime.ready;
	expect(harness.runtime.state(), JSON.stringify(ready.reasons)).toEqual({ status: "active" });
	return harness;
};

type Tool = "read" | "write" | "edit" | "grep" | "find" | "ls";
const call = (h: SrtHarness, tool: Tool, params: Record<string, unknown>, cwd = h.project) =>
	ikedaTool(h, tool)("t", params as never, undefined, undefined, { cwd } as never);
const text = (result: unknown) => JSON.stringify(result);

const until = async (check: () => boolean, ms = 20000) => {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("timed out waiting");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
};

describe("the file worker inside srt", () => {
	it("starts, passes its canary, and runs inside the sandbox", conformance, async () => {
		const h = await active();
		const files = h.runtime.sandbox()?.files;
		// Inside srt's pid namespace on linux the worker's own pid is small, never the host pid of its process. macos has
		// no pid namespace, so there the two match, and the confinement checks below and in the canary apply.
		expect(files?.running?.pid).toBeGreaterThan(0);
		if (process.platform === "linux") expect(files?.running?.pid).not.toBe(files?.running?.hostPid);
		const log = readFileSync(join(h.stateDir, "audit/audit.jsonl"), "utf8");
		expect(log).toContain('"kind":"file_worker_started"');
	});

	it("results match pi's own tools on the fixture", conformance, async () => {
		const h = await active();
		const piRoot = join(h.project, "conf-pi");
		const ikedaRoot = join(h.project, "conf-ikeda");
		writeFixtureTree(piRoot);
		writeFixtureTree(ikedaRoot);
		const compared = await compareCases(h, piRoot, ikedaRoot);
		for (const { name, pi, ikeda } of compared) expect({ name, ...ikeda }).toEqual({ name, ...pi });
		expect(compared.filter((c) => c.pi.error !== undefined).map((c) => c.name)).toEqual(EXPECTED_ERRORS);
		const after = trees(piRoot, ikedaRoot);
		expect(after.ikeda).toEqual(after.pi);
	});

	it("every read-list fixture is unreadable through read, grep, and ls", conformance, async () => {
		const h = await active();
		for (const path of [".ssh/id_ed25519", ".aws/credentials", ".config/gh/hosts.yml", ".git-credentials"]) {
			const full = h.fake.path(path);
			await expect(call(h, "read", { path: full })).rejects.toThrow(/ikeda refused/);
			await expect(call(h, "grep", { pattern: FAKE_MARK, path: full })).rejects.toThrow(/ikeda refused/);
		}
		await expect(call(h, "ls", { path: h.fake.path(".ssh") })).rejects.toThrow(/ikeda refused/);
		// A symlink in the project to a credential file is refused by the target's canonical path.
		const link = join(h.project, "innocent.txt");
		spawnSync("ln", ["-s", h.fake.path(".ssh/id_ed25519"), link]);
		await expect(call(h, "read", { path: "innocent.txt" })).rejects.toThrow(/ikeda refused/);
		// A grep over the whole fake home shows no secret, credential, app data, or pattern fixture.
		const found = text(await call(h, "grep", { pattern: FAKE_MARK, path: h.fake.home, limit: 1000 }));
		// Each platform's read list holds its own app data trees: `~/.config/Slack` and the like on linux,
		// `~/Library/Application Support` and the like on macos.
		const secrets = h.fake.of("credential", "appData", "env", "pattern").filter((file) => appliesOn(file));
		for (const file of secrets) expect(found).not.toContain(file.value);
		expect(found).toContain(h.fake.of("dotfile")[0]?.value);
	});

	it("a write outside the allowlist fails, and one inside passes", conformance, async () => {
		const h = await active();
		const outside = h.fake.path("notes.txt");
		await expect(call(h, "write", { path: outside, content: "x" })).rejects.toThrow(/ikeda refused/);
		expect(existsSync(outside)).toBe(false);
		await expect(call(h, "write", { path: h.fake.path("new-dir/file.txt"), content: "x" })).rejects.toThrow(
			/ikeda refused/,
		);
		expect(existsSync(h.fake.path("new-dir"))).toBe(false);
		await call(h, "write", { path: "inside/new.txt", content: "inside\n" });
		expect(readFileSync(join(h.project, "inside/new.txt"), "utf8")).toBe("inside\n");
		writeFileSync(join(h.project, "e.txt"), "abc\n");
		await call(h, "edit", { path: "e.txt", edits: [{ oldText: "abc", newText: "xyz" }] });
		expect(readFileSync(join(h.project, "e.txt"), "utf8")).toBe("xyz\n");
		await expect(call(h, "edit", { path: outside, edits: [{ oldText: "a", newText: "b" }] })).rejects.toThrow();
	});

	it("a read or edit of a FIFO is refused without blocking", conformance, async () => {
		const h = await active();
		expect(spawnSync("mkfifo", [join(h.project, "pipe")]).status).toBe(0);
		const started = Date.now();
		await expect(call(h, "read", { path: "pipe" })).rejects.toThrow(/not a regular file/);
		await expect(call(h, "edit", { path: "pipe", edits: [{ oldText: "a", newText: "b" }] })).rejects.toThrow(
			/not a regular file/,
		);
		await expect(call(h, "grep", { pattern: "a", path: "pipe" })).rejects.toThrow(/not a regular file/);
		expect(Date.now() - started).toBeLessThan(5000);
		// The worker still answers.
		writeFileSync(join(h.project, "after.txt"), "still here\n");
		expect(text(await call(h, "read", { path: "after.txt" }))).toContain("still here");
	});

	it(
		"a .env made after the worker started is refused, skipped by grep -r, and refused by name",
		conformance,
		async () => {
			const h = await active();
			mkdirSync(join(h.project, "app"), { recursive: true });
			writeFileSync(join(h.project, "app/config.txt"), "TOKEN=visible\n");
			writeFileSync(join(h.project, "app/.env"), `TOKEN=${FAKE_MARK}-late-env\n`);
			writeFileSync(join(h.project, "app/.env.production.local"), `TOKEN=${FAKE_MARK}-late-local\n`);
			await expect(call(h, "read", { path: "app/.env" })).rejects.toThrow(/ikeda refused/);
			await expect(call(h, "edit", { path: "app/.env", edits: [{ oldText: "a", newText: "b" }] })).rejects.toThrow(
				/ikeda refused/,
			);
			const grep = text(await call(h, "grep", { pattern: "TOKEN", path: "app" }));
			expect(grep).toContain("config.txt");
			expect(grep).not.toContain(FAKE_MARK);
			// The caller's glob cannot bring a denied name back into the walk. The exempt `.env.sample` stays readable.
			const glob = text(await call(h, "grep", { pattern: "TOKEN", glob: ".env*" }));
			expect(glob).not.toContain("-late-");
			expect(glob).toContain(".env.sample");
			await expect(call(h, "grep", { pattern: "TOKEN", path: "app/.env" })).rejects.toThrow(/ikeda refused/);
			await expect(call(h, "find", { pattern: "*", path: "app/.env" })).rejects.toThrow(/ikeda refused/);
			const found = text(await call(h, "find", { pattern: "*env*", path: "app" }));
			expect(found).not.toContain(".env");
			const listed = text(await call(h, "ls", { path: "app" }));
			expect(listed).not.toContain(FAKE_MARK);
			expect(grep).not.toContain("-late-");
			// macos's APFS is case-insensitive, so an alternate-case `.ENV` opens the same kind of file and is refused too.
			if (process.platform === "darwin") {
				mkdirSync(join(h.project, "upper"), { recursive: true });
				writeFileSync(join(h.project, "upper/.ENV"), `TOKEN=${FAKE_MARK}-late-upper\n`);
				await expect(call(h, "read", { path: "upper/.ENV" })).rejects.toThrow(/ikeda refused/);
				await expect(call(h, "read", { path: "upper/.env" })).rejects.toThrow(/ikeda refused/);
				await expect(call(h, "grep", { pattern: "TOKEN", path: "upper/.ENV" })).rejects.toThrow(/ikeda refused/);
				expect(text(await call(h, "grep", { pattern: "TOKEN", path: "upper" }))).not.toContain(FAKE_MARK);
				expect(text(await call(h, "find", { pattern: "*", path: "upper" }))).not.toMatch(/\.env/i);
			}
		},
	);

	it("a result the policy denies does not count toward find's limit", conformance, async () => {
		const h = await active({
			policy: (home) => `{ "denyRead": [${JSON.stringify(join(home, "proj", "lim", "b-denied.md"))}] }`,
		});
		mkdirSync(join(h.project, "lim"), { recursive: true });
		for (const name of ["a.md", "b-denied.md", "c.md"]) writeFileSync(join(h.project, "lim", name), "x");
		const found = (await call(h, "find", { pattern: "*.md", path: "lim", limit: 2 })) as {
			content: Array<{ text: string }>;
			details?: unknown;
		};
		expect(found.content[0]?.text.split("\n").sort()).toEqual(["a.md", "c.md"]);
		expect(found.details).toBeUndefined();
		await expect(call(h, "read", { path: "lim/b-denied.md" })).rejects.toThrow(/ikeda refused/);
	});

	it(
		"a secret the index finds after start is refused by read, grep and find, with no restart",
		conformance,
		async () => {
			const h = await active();
			const session = h.runtime.sandbox();
			if (!session) throw new Error("no sandbox");
			// No component of the target's path matches a read pattern: only the index, through the symlink, knows it.
			const notes = join(h.fake.home, "notes");
			const target = join(notes, "plain.txt");
			mkdirSync(notes, { recursive: true });
			writeFileSync(target, "late-secret-value\n");
			expect(text(await call(h, "read", { path: target }))).toContain("late-secret-value");
			spawnSync("ln", ["-s", target, join(h.fake.home, ".env")]);
			const worker = session.files.running?.hostPid;
			const builds = session.index.builds;
			session.index.rebuild();
			await until(() => session.index.builds > builds);
			await session.filePolicyUpdate;
			await expect(call(h, "read", { path: target })).rejects.toThrow(/ikeda refused/);
			await expect(call(h, "grep", { pattern: "late-secret", path: target })).rejects.toThrow(/ikeda refused/);
			// A walk of the directory skips the file and does not name it.
			for (const found of [
				text(await call(h, "grep", { pattern: "late-secret", path: notes })),
				text(await call(h, "find", { pattern: "*.txt", path: notes })),
			]) {
				expect(found).not.toContain("late-secret-value");
				expect(found).not.toContain("plain.txt");
			}
			expect(session.files.running?.hostPid).toBe(worker);
			expect(session.files.crashCount).toBe(0);
			expect(h.runtime.state().status).toBe("active");
		},
	);

	it("killing the worker twice closes the session", conformance, async () => {
		const h = await active();
		writeFileSync(join(h.project, "a.txt"), "hello\n");
		const files = h.runtime.sandbox()?.files;
		if (!files) throw new Error("no sandbox");
		const first = files.running?.hostPid as number;
		process.kill(first, "SIGKILL");
		await until(() => files.running !== undefined && files.running.hostPid !== first);
		expect(h.runtime.state().status).toBe("active");
		expect(text(await call(h, "read", { path: "a.txt" }))).toContain("hello");
		process.kill(files.running?.hostPid as number, "SIGKILL");
		await until(() => h.runtime.state().status === "closed");
		await expect(call(h, "read", { path: "a.txt" })).rejects.toThrow(/session is closed/);
		const sandbox = h.runtime.sandbox();
		expect(sandbox).toBeUndefined();
	});
});

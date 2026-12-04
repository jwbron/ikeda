// The post-command scan (docs/plan.md P3a `scan/scan.ts`) on real directories: every P3a acceptance case the scan
// decides, driven through `begin`, `covered`, and `end` as the runner calls them, with real git commands run on the
// host in place of a sandboxed command. A path the test names in `denied` stands for a kernel deny the wrap carried,
// so a change there is the human's. No network: clones read local fixtures through `url.<path>.insteadOf`, so each
// repository records an https remote as a real clone would.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ScanFindings } from "../../src/paths/index.ts";
import { type DirIndex, diffIndexes, type IndexFs, refreshIndex } from "../../src/scan/dirindex.ts";
import {
	HOST_GIT_OPTIONS,
	hostGitEnv,
	MAX_SAMPLE_BYTES,
	runHostGit,
	stockHookSamples,
} from "../../src/scan/git-host.ts";
import { nodeIndexFs, walkIndexInWorker } from "../../src/scan/node-fs.ts";
import {
	FULL_WALK_EVERY,
	formatScanReport,
	PostCommandScan,
	type PostCommandScanDeps,
	type ScanReport,
} from "../../src/scan/scan.ts";

const temps: string[] = [];
afterEach(() => {
	for (const dir of temps.splice(0)) {
		// A test may leave an unlistable directory behind.
		try {
			execFileSync("chmod", ["-R", "u+rwx", dir]);
		} catch {
			// Nothing to fix.
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

const conformance = { tags: ["conformance"], timeout: 60_000 };
const ci = process.platform === "darwin";
const pathDirs = (process.env.PATH ?? "/usr/bin:/bin").split(":");

interface Layout {
	base: string;
	home: string;
	/** The project, a writable root. */
	repo: string;
	/** `the session temp directory`, a writable root. */
	tmp: string;
	/** `${userCache}`, a pruned writable root. */
	cache: string;
	state: string;
	/** Outside every root. */
	outside: string;
	env: Record<string, string>;
}

function layout(): Layout {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "ikeda-scan-")));
	temps.push(base);
	const dirs = {
		home: join(base, "home"),
		repo: join(base, "repo"),
		tmp: join(base, "session-tmp"),
		cache: join(base, "cache"),
		state: join(base, "state"),
		outside: join(base, "outside"),
	};
	for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
	const env = {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: dirs.home,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "t",
		GIT_AUTHOR_EMAIL: "t@example.invalid",
		GIT_COMMITTER_NAME: "t",
		GIT_COMMITTER_EMAIL: "t@example.invalid",
		GIT_TERMINAL_PROMPT: "0",
	};
	return { base, ...dirs, env };
}

interface Rig {
	scan: PostCommandScan;
	closes: string[];
	audits: Array<{ kind: string; data: unknown }>;
	findings: ScanFindings[];
	reverts(): number;
}

function rig(l: Layout, over: Partial<PostCommandScanDeps> & { explicit?: string[] } = {}): Rig {
	const closes: string[] = [];
	const audits: Array<{ kind: string; data: unknown }> = [];
	const findings: ScanFindings[] = [];
	let reverts = 0;
	const { explicit, ...rest } = over;
	const scan = new PostCommandScan({
		context: async (widen) => ({
			roots: [l.repo, l.tmp, l.cache, ...(widen ?? [])],
			pruned: [l.cache],
			sessionTmp: l.tmp,
			explicit: explicit ?? [],
		}),
		stateDir: l.state,
		sessionId: "scan-test",
		home: l.home,
		caseInsensitive: ci,
		findings: (found) => findings.push(found),
		addRevert: () => ++reverts,
		close: (reason) => closes.push(reason),
		audit: (kind, data) => audits.push({ kind, data }),
		stockSamples: (untrusted) =>
			stockHookSamples(pathDirs, l.env.PATH as string, { roots: untrusted, caseInsensitive: ci }),
		trustedConfigFiles: () => [join(l.home, ".gitconfig")],
		walk: async (input) => refreshIndex(undefined, input, nodeIndexFs),
		...rest,
	});
	return { scan, closes, audits, findings, reverts: () => reverts };
}

let ids = 0;

/** Runs `command` on the host between the scan's snapshot and its scan, as the runner does around a wrap. */
async function run(
	l: Layout,
	r: Rig,
	command: string,
	options: { denied?: string[]; cwd?: string; mayFail?: boolean; widen?: string[] } = {},
): Promise<ScanReport | undefined> {
	const id = `c${++ids}`;
	await r.scan.begin(id, options.widen);
	r.scan.covered(id, options.denied ?? []);
	try {
		execFileSync("sh", ["-c", command], { cwd: options.cwd ?? l.repo, env: l.env, stdio: "pipe" });
	} catch (error) {
		if (!options.mayFail) {
			await r.scan.end(id, true);
			throw new Error(`${command} failed: ${(error as { stderr?: Buffer }).stderr?.toString() ?? error}`);
		}
	}
	return r.scan.end(id, true);
}

const sh = (l: Layout, command: string, cwd = l.base) =>
	execFileSync("sh", ["-c", command], { cwd, env: l.env, stdio: "pipe" }).toString();
const q = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
const reverted = (report: ScanReport | undefined) => (report?.reverts ?? []).map((revert) => revert.path);

/** A bare fixture repository, at `https://example.invalid/<name>.git` through `insteadOf`, holding `files`. */
function fixture(l: Layout, name: string, files: Record<string, string>, executable: string[] = []): string {
	const work = join(l.base, `${name}-work`);
	mkdirSync(work, { recursive: true });
	sh(l, "git init -q", work);
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(posix.dirname(join(work, path)), { recursive: true });
		writeFileSync(join(work, path), text);
	}
	for (const path of executable) chmodSync(join(work, path), 0o755);
	sh(l, "git add -A && git commit -qm fixture", work);
	sh(l, `git clone -q --bare ${q(work)} ${q(join(l.base, `${name}.git`))}`);
	return `https://example.invalid/${name}.git`;
}

/** The `git -c` options that map every fixture URL to its local bare repository. */
const insteadOf = (l: Layout, ...names: string[]) =>
	names
		.map((name) => `-c url.${join(l.base, `${name}.git`)}.insteadOf=https://example.invalid/${name}.git`)
		.concat("-c protocol.file.allow=always")
		.join(" ");

const TRACKED = {
	"AGENTS.md": "fixture agents\n",
	".vscode/settings.json": "{}\n",
	".husky/pre-commit": "#!/bin/sh\nnpm test\n",
	".npmrc": "fund=false\n",
	"README.md": "fixture\n",
};

describe("the index", () => {
	const fsCounting = () => {
		const listed: string[] = [];
		const fs: IndexFs = {
			...nodeIndexFs,
			readdir: (path) => {
				listed.push(path);
				return nodeIndexFs.readdir(path);
			},
			// Far in the future, so no directory is racy and only a changed one is listed again.
			nowNs: () => nodeIndexFs.nowNs() + 10n ** 12n,
		};
		return { fs, listed };
	};

	it("lists again only the directories whose mtime or ctime changed", () => {
		const l = layout();
		mkdirSync(join(l.repo, "a/b"), { recursive: true });
		mkdirSync(join(l.repo, "c"), { recursive: true });
		const { fs, listed } = fsCounting();
		const input = { roots: [l.repo], pruned: [] };
		const first = refreshIndex(undefined, input, fs);
		listed.length = 0;
		writeFileSync(join(l.repo, "a/b/new"), "x");
		const second = refreshIndex(first, input, fs);
		expect(listed).toEqual([join(l.repo, "a/b")]);
		expect(diffIndexes(first, second).map((change) => change.path)).toEqual([join(l.repo, "a/b/new")]);
	});

	it("lists a backdated directory again, since a command cannot backdate its ctime", () => {
		const l = layout();
		mkdirSync(join(l.repo, ".pi/extensions"), { recursive: true });
		const { fs, listed } = fsCounting();
		const input = { roots: [l.repo], pruned: [] };
		const first = refreshIndex(undefined, input, fs);
		listed.length = 0;
		writeFileSync(join(l.repo, ".pi/extensions/x.ts"), "x");
		sh(l, "touch -t 200001010000 .pi/extensions/x.ts .pi/extensions .pi", l.repo);
		const second = refreshIndex(first, input, fs);
		expect(listed).toContain(join(l.repo, ".pi/extensions"));
		expect(diffIndexes(first, second).map((change) => change.path)).toContain(join(l.repo, ".pi/extensions/x.ts"));
	});

	it("records symlinks as links, and never enters node_modules or a pruned path", () => {
		const l = layout();
		mkdirSync(join(l.repo, "node_modules/pkg"), { recursive: true });
		writeFileSync(join(l.outside, ".envrc"), "outside");
		symlinkSync(l.outside, join(l.repo, "link"));
		mkdirSync(join(l.cache, "x"), { recursive: true });
		const index = refreshIndex(undefined, { roots: [l.repo, l.cache], pruned: [l.cache] }, nodeIndexFs);
		expect(index.get(l.repo)?.names.get("link")?.type).toBe("symlink");
		expect(index.has(join(l.repo, "link"))).toBe(false);
		expect(index.has(join(l.repo, "node_modules"))).toBe(false);
		expect(index.has(l.cache)).toBe(false);
	});

	it("walks in a worker thread with the same result", async () => {
		const l = layout();
		mkdirSync(join(l.repo, "a"), { recursive: true });
		writeFileSync(join(l.repo, "a/f"), "x");
		const input = { roots: [l.repo], pruned: [] };
		const inWorker: DirIndex = await walkIndexInWorker(input);
		const inProcess = refreshIndex(undefined, input, nodeIndexFs);
		expect([...inWorker.keys()].sort()).toEqual([...inProcess.keys()].sort());
		expect(inWorker.get(join(l.repo, "a"))?.names.get("f")?.size).toBe(1n);
	});
});

describe("new protected paths", () => {
	it("reverts and quarantines a new .envrc, and /ikeda restore puts it back", conformance, async () => {
		const l = layout();
		const r = rig(l);
		const report = await run(l, r, "printf 'eval evil' > .envrc");
		expect(existsSync(join(l.repo, ".envrc"))).toBe(false);
		expect(reverted(report)).toEqual([join(l.repo, ".envrc")]);
		const revert = report?.reverts[0];
		expect(revert).toMatchObject({ counted: true, restored: false });
		const entry = r.scan.quarantine.get(revert?.quarantineId ?? "");
		expect(entry?.quarantined.startsWith(join(l.state, "quarantine", "scan-test"))).toBe(true);
		expect(readFileSync(entry?.quarantined ?? "", "utf8")).toBe("eval evil");
		expect(formatScanReport(report)).toContain(`/ikeda restore ${revert?.quarantineId}`);
		expect(r.audits.some((audit) => audit.kind === "scan_revert")).toBe(true);
		await r.scan.restore(revert?.quarantineId ?? "");
		expect(readFileSync(join(l.repo, ".envrc"), "utf8")).toBe("eval evil");
		expect(r.scan.quarantine.get(revert?.quarantineId ?? "")?.restored).toBe(true);
		// The restored file is the human's: the next command's snapshot takes it as it is.
		const next = await run(l, r, "true");
		expect(next?.reverts).toEqual([]);
		expect(readFileSync(join(l.repo, ".envrc"), "utf8")).toBe("eval evil");
	});

	it("reverts a file a command creates at an absent policy denyWrite path", conformance, async () => {
		const l = layout();
		const denied = join(l.repo, "secrets/keep.txt");
		const r = rig(l, { explicit: [denied] });
		const report = await run(l, r, "mkdir -p secrets && printf planted > secrets/keep.txt");
		expect(reverted(report)).toEqual([denied]);
		expect(existsSync(denied)).toBe(false);
	});

	it("reverts a backdated .pi/extensions/x.ts under an existing .pi", conformance, async () => {
		const l = layout();
		mkdirSync(join(l.repo, ".pi"));
		writeFileSync(join(l.repo, ".pi/settings.json"), "{}");
		const r = rig(l);
		const report = await run(
			l,
			r,
			"mkdir -p .pi/extensions && printf evil > .pi/extensions/x.ts && touch -t 200001010000 .pi/extensions/x.ts .pi/extensions .pi",
		);
		expect(reverted(report)).toEqual([join(l.repo, ".pi/extensions")]);
		expect(existsSync(join(l.repo, ".pi/extensions"))).toBe(false);
		expect(readFileSync(join(l.repo, ".pi/settings.json"), "utf8")).toBe("{}");
	});

	it("reverts a new file in the directory the effective core.hooksPath names", conformance, async () => {
		const l = layout();
		sh(l, "git init -q && git config core.hooksPath .githooks && mkdir .githooks", l.repo);
		const r = rig(l);
		const report = await run(l, r, "printf '#!/bin/sh\\nevil\\n' > .githooks/pre-commit");
		expect(reverted(report)).toEqual([join(l.repo, ".githooks/pre-commit")]);
	});

	it("keeps an empty file with no write bit at a path the stub records name", async () => {
		const l = layout();
		const r = rig(l, { isStub: (path) => path === join(l.repo, ".envrc") });
		const report = await run(l, r, ": > .envrc && chmod 444 .envrc");
		expect(report?.reverts).toEqual([]);
		expect(existsSync(join(l.repo, ".envrc"))).toBe(true);
	});

	it("reverts an empty file with a write bit at a path the stub records name", conformance, async () => {
		const l = layout();
		const r = rig(l, { isStub: (path) => path === join(l.repo, ".envrc") });
		const report = await run(l, r, ": > .envrc && chmod 644 .envrc");
		expect(reverted(report)).toEqual([join(l.repo, ".envrc")]);
		expect(existsSync(join(l.repo, ".envrc"))).toBe(false);
	});

	it("hands new secret files and protected names to the index before the next wrap", async () => {
		const l = layout();
		const r = rig(l);
		await run(l, r, "printf x > .env && git init -q fresh");
		const last = r.findings[r.findings.length - 1];
		expect(last?.secrets).toContain(join(l.repo, ".env"));
		expect(last?.gitDirs).toContain(join(l.repo, "fresh/.git"));
		expect(last?.gitConfigs).toContain(join(l.repo, "fresh/.git/config"));
		expect(last?.protectedNames).toContain(join(l.repo, "fresh/.git/hooks"));
	});
});

describe("core.hooksPath", () => {
	it(
		"takes in a hooks directory that already exists when the human points core.hooksPath at it, hooks included",
		conformance,
		async () => {
			const l = layout();
			sh(l, "git init -q && mkdir .githooks && printf '#!/bin/sh\\nold\\n' > .githooks/pre-commit", l.repo);
			// No directory is racy, so only a changed directory is listed again: an in-place edit is seen by its lstat alone.
			const r = rig(l, { fs: { ...nodeIndexFs, nowNs: () => nodeIndexFs.nowNs() + 10n ** 12n } });
			await run(l, r, "true");
			sh(l, "git config core.hooksPath .githooks", l.repo);
			await run(l, r, "true");
			const hooks = join(l.repo, ".githooks");
			expect(r.findings[r.findings.length - 1]?.protectedNames).toContain(hooks);
			const report = await run(l, r, "printf '#!/bin/sh\\nevil\\n' >> .githooks/pre-commit");
			expect(reverted(report)).toEqual([join(hooks, "pre-commit")]);
			expect(readFileSync(join(hooks, "pre-commit"), "utf8")).toBe("#!/bin/sh\nold\n");
		},
	);

	it("protects the hooks directory a global config names through an include", conformance, async () => {
		const l = layout();
		sh(l, "git init -q && mkdir global-hooks && printf '#!/bin/sh\\nold\\n' > global-hooks/pre-push", l.repo);
		writeFileSync(join(l.home, ".gitconfig"), "[include]\n\tpath = ~/.gitconfig.local\n");
		writeFileSync(join(l.home, ".gitconfig.local"), `[core]\n\thooksPath = ${join(l.repo, "global-hooks")}\n`);
		const r = rig(l);
		const report = await run(
			l,
			r,
			"printf '#!/bin/sh\\nevil\\n' > global-hooks/pre-push && printf x > global-hooks/post-checkout",
		);
		expect(reverted(report).sort()).toEqual([
			join(l.repo, "global-hooks/post-checkout"),
			join(l.repo, "global-hooks/pre-push"),
		]);
		expect(readFileSync(join(l.repo, "global-hooks/pre-push"), "utf8")).toBe("#!/bin/sh\nold\n");
	});

	it(
		"reverts a hook written in the same command that ran git init under an inherited relative core.hooksPath",
		conformance,
		async () => {
			const l = layout();
			writeFileSync(join(l.home, ".gitconfig"), "[core]\n\thooksPath = .githooks\n");
			const r = rig(l);
			const report = await run(
				l,
				r,
				"git init -q fresh && mkdir fresh/.githooks && printf '#!/bin/sh\\nevil\\n' > fresh/.githooks/pre-commit",
			);
			expect(reverted(report)).toEqual([join(l.repo, "fresh/.githooks")]);
			expect(existsSync(join(l.repo, "fresh/.githooks/pre-commit"))).toBe(false);
			// The new repository itself is accepted, and its hooks directory is protected from now on.
			expect(existsSync(join(l.repo, "fresh/.git/config"))).toBe(true);
			const later = await run(l, r, "mkdir fresh/.githooks && printf x > fresh/.githooks/pre-push");
			expect(reverted(later)).toEqual([join(l.repo, "fresh/.githooks")]);
		},
	);

	it(
		"quarantines a file already in an inherited hooks directory that the command edits in place as it runs git init",
		conformance,
		async () => {
			const l = layout();
			writeFileSync(join(l.home, ".gitconfig"), "[core]\n\thooksPath = .githooks\n");
			mkdirSync(join(l.repo, "fresh/.githooks"), { recursive: true });
			const hook = join(l.repo, "fresh/.githooks/pre-commit");
			writeFileSync(hook, "#!/bin/sh\nold\n");
			writeFileSync(join(l.repo, "fresh/.githooks/post-merge"), "#!/bin/sh\nuntouched\n");
			// No directory is racy, so .githooks is not listed again: only the file's own lstat shows the edit.
			const r = rig(l, { fs: { ...nodeIndexFs, nowNs: () => nodeIndexFs.nowNs() + 10n ** 12n } });
			await run(l, r, "true");
			const report = await run(l, r, "git init -q fresh && printf 'evil\\n' >> fresh/.githooks/pre-commit");
			expect(reverted(report)).toEqual([hook]);
			expect(existsSync(hook)).toBe(false);
			const held = r.scan.quarantine.get(report?.reverts[0]?.quarantineId ?? "")?.quarantined ?? "";
			expect(readFileSync(held, "utf8")).toBe("#!/bin/sh\nold\nevil\n");
			// The file the command left alone stays, and is protected from now on.
			expect(readFileSync(join(l.repo, "fresh/.githooks/post-merge"), "utf8")).toBe("#!/bin/sh\nuntouched\n");
			const later = await run(l, r, "printf x >> fresh/.githooks/post-merge");
			expect(reverted(later)).toEqual([join(l.repo, "fresh/.githooks/post-merge")]);
			expect(readFileSync(join(l.repo, "fresh/.githooks/post-merge"), "utf8")).toBe("#!/bin/sh\nuntouched\n");
		},
	);

	it(
		"keeps the human's in-place edit before the command in an inherited hooks directory the command makes effective",
		conformance,
		async () => {
			const l = layout();
			writeFileSync(join(l.home, ".gitconfig"), "[core]\n\thooksPath = .githooks\n");
			mkdirSync(join(l.repo, "fresh/.githooks"), { recursive: true });
			const hook = join(l.repo, "fresh/.githooks/pre-commit");
			writeFileSync(hook, "#!/bin/sh\nold\n");
			// No directory is racy, so .githooks is not listed again: only the file's own lstat shows the edit.
			const r = rig(l, { fs: { ...nodeIndexFs, nowNs: () => nodeIndexFs.nowNs() + 10n ** 12n } });
			await run(l, r, "true");
			// The human edits the hook in place between commands, and the next command only runs git init.
			writeFileSync(hook, "#!/bin/sh\nedited by the human\n");
			const report = await run(l, r, "git init -q fresh");
			expect(reverted(report)).toEqual([]);
			expect(readFileSync(hook, "utf8")).toBe("#!/bin/sh\nedited by the human\n");
			// From now on the hook is protected.
			const later = await run(l, r, "printf x >> fresh/.githooks/pre-commit");
			expect(reverted(later)).toEqual([hook]);
			expect(readFileSync(hook, "utf8")).toBe("#!/bin/sh\nedited by the human\n");
		},
	);

	it(
		"keeps the human's in-place edit before the command in a sibling an inherited hooks directory symlinks to",
		conformance,
		async () => {
			const l = layout();
			writeFileSync(join(l.home, ".gitconfig"), "[core]\n\thooksPath = .githooks\n");
			mkdirSync(join(l.repo, "fresh"), { recursive: true });
			mkdirSync(join(l.repo, "shared-hooks"), { recursive: true });
			symlinkSync("../shared-hooks", join(l.repo, "fresh/.githooks"));
			const hook = join(l.repo, "shared-hooks/pre-commit");
			writeFileSync(hook, "#!/bin/sh\nold\n");
			// No directory is racy, so shared-hooks is not listed again: only the file's own lstat shows the edit.
			const r = rig(l, { fs: { ...nodeIndexFs, nowNs: () => nodeIndexFs.nowNs() + 10n ** 12n } });
			await run(l, r, "true");
			// The human edits the hook in place between commands, and the next command only runs git init.
			writeFileSync(hook, "#!/bin/sh\nedited by the human\n");
			const report = await run(l, r, "git init -q fresh");
			expect(reverted(report)).toEqual([]);
			expect(readFileSync(hook, "utf8")).toBe("#!/bin/sh\nedited by the human\n");
			// From now on the hook is protected.
			const later = await run(l, r, "printf x >> shared-hooks/pre-commit");
			expect(reverted(later)).toEqual([hook]);
			expect(readFileSync(hook, "utf8")).toBe("#!/bin/sh\nedited by the human\n");
		},
	);

	it.each([
		["an absolute", (l: Layout) => `${l.repo}/fresh/link/../hooks`],
		["a relative", () => "link/../l2"],
	])(
		"keeps the human's in-place edit before the command where %s inherited hooks path leads through .. after a symlink",
		conformance,
		async (_, hooksPath) => {
			const l = layout();
			// fresh/link goes to outside/sub, so fresh/link/../hooks is outside/hooks, a symlink to shared/hooks, and
			// fresh/link/../l2 is outside/l2, another. Folding the .. first gives fresh/hooks and fresh/l2.
			writeFileSync(join(l.home, ".gitconfig"), `[core]\n\thooksPath = ${hooksPath(l)}\n`);
			mkdirSync(join(l.repo, "fresh"), { recursive: true });
			mkdirSync(join(l.repo, "shared/hooks"), { recursive: true });
			mkdirSync(join(l.outside, "sub"), { recursive: true });
			symlinkSync(join(l.outside, "sub"), join(l.repo, "fresh/link"));
			symlinkSync(join(l.repo, "shared/hooks"), join(l.outside, "hooks"));
			symlinkSync(join(l.repo, "shared/hooks"), join(l.outside, "l2"));
			const hook = join(l.repo, "shared/hooks/pre-commit");
			writeFileSync(hook, "#!/bin/sh\nold\n");
			// No directory is racy, so shared/hooks is not listed again: only the file's own lstat shows the edit.
			const r = rig(l, { fs: { ...nodeIndexFs, nowNs: () => nodeIndexFs.nowNs() + 10n ** 12n } });
			await run(l, r, "true");
			// The human edits the hook in place between commands, and the next command only runs git init.
			writeFileSync(hook, "#!/bin/sh\nedited by the human\n");
			const report = await run(l, r, "git init -q fresh");
			expect(reverted(report)).toEqual([]);
			expect(readFileSync(hook, "utf8")).toBe("#!/bin/sh\nedited by the human\n");
			// From now on the hook is protected.
			const later = await run(l, r, "printf x >> shared/hooks/pre-commit");
			expect(reverted(later)).toEqual([hook]);
			expect(readFileSync(hook, "utf8")).toBe("#!/bin/sh\nedited by the human\n");
		},
	);

	it(
		"keeps the human's in-place edit before the command where a relative inherited hooks path leaves the root and links back",
		conformance,
		async () => {
			const l = layout();
			// From the repository root, ../outside/link/../hooks goes out of the root to outside/link, a symlink to sub in the
			// root, so the .. after it lands back in the root at hooks. Dropping the leading .. first gives outside/hooks.
			writeFileSync(join(l.home, ".gitconfig"), "[core]\n\thooksPath = ../outside/link/../hooks\n");
			mkdirSync(join(l.repo, "sub"), { recursive: true });
			mkdirSync(join(l.repo, "hooks"), { recursive: true });
			symlinkSync(join(l.repo, "sub"), join(l.outside, "link"));
			const hook = join(l.repo, "hooks/pre-commit");
			writeFileSync(hook, "#!/bin/sh\nold\n");
			// No directory is racy, so hooks is not listed again: only the file's own lstat shows the edit.
			const r = rig(l, { fs: { ...nodeIndexFs, nowNs: () => nodeIndexFs.nowNs() + 10n ** 12n } });
			await run(l, r, "true");
			// The human edits the hook in place between commands, and the next command only runs git init.
			writeFileSync(hook, "#!/bin/sh\nedited by the human\n");
			const report = await run(l, r, "git init -q");
			expect(reverted(report)).toEqual([]);
			expect(readFileSync(hook, "utf8")).toBe("#!/bin/sh\nedited by the human\n");
			// From now on the hook is protected.
			const later = await run(l, r, "printf x >> hooks/pre-commit");
			expect(reverted(later)).toEqual([hook]);
			expect(readFileSync(hook, "utf8")).toBe("#!/bin/sh\nedited by the human\n");
		},
	);

	it(
		"keeps the human's in-place edit before the command where a relative inherited hooks path climbs out of new directories",
		conformance,
		async () => {
			const l = layout();
			// From a repository in the new a/b, ../../link/../hooks is link/../hooks in the root: link goes to outside/sub, so
			// the .. after it gives outside/hooks, a symlink to shared. No directory the index holds is two levels below the
			// root, so only dropping both leading .. finds it.
			writeFileSync(join(l.home, ".gitconfig"), "[core]\n\thooksPath = ../../link/../hooks\n");
			mkdirSync(join(l.repo, "shared"), { recursive: true });
			mkdirSync(join(l.outside, "sub"), { recursive: true });
			symlinkSync(join(l.outside, "sub"), join(l.repo, "link"));
			symlinkSync(join(l.repo, "shared"), join(l.outside, "hooks"));
			const hook = join(l.repo, "shared/pre-commit");
			writeFileSync(hook, "#!/bin/sh\nold\n");
			// No directory is racy, so shared is not listed again: only the file's own lstat shows the edit.
			const r = rig(l, { fs: { ...nodeIndexFs, nowNs: () => nodeIndexFs.nowNs() + 10n ** 12n } });
			await run(l, r, "true");
			// The human edits the hook in place between commands, and the next command makes a/b and runs git init there.
			writeFileSync(hook, "#!/bin/sh\nedited by the human\n");
			const report = await run(l, r, "mkdir -p a/b && git init -q a/b");
			expect(reverted(report)).toEqual([]);
			expect(readFileSync(hook, "utf8")).toBe("#!/bin/sh\nedited by the human\n");
			// From now on the hook is protected.
			const later = await run(l, r, "printf x >> shared/pre-commit");
			expect(reverted(later)).toEqual([hook]);
			expect(readFileSync(hook, "utf8")).toBe("#!/bin/sh\nedited by the human\n");
		},
	);

	it(
		"keeps the human's in-place edit before the command where a relative inherited hooks path links out of a directory that cannot be listed",
		conformance,
		async () => {
			const l = layout();
			// fresh/locked can be searched but not listed, so the index holds none of its entries, and the named lookup of
			// fresh/locked/link still reaches shared/hooks through the symlink.
			writeFileSync(join(l.home, ".gitconfig"), "[core]\n\thooksPath = locked/link\n");
			mkdirSync(join(l.repo, "fresh/locked"), { recursive: true });
			mkdirSync(join(l.repo, "shared/hooks"), { recursive: true });
			symlinkSync(join(l.repo, "shared/hooks"), join(l.repo, "fresh/locked/link"));
			chmodSync(join(l.repo, "fresh/locked"), 0o111);
			expect(() => readdirSync(join(l.repo, "fresh/locked"))).toThrow(expect.objectContaining({ code: "EACCES" }));
			const hook = join(l.repo, "shared/hooks/pre-commit");
			writeFileSync(hook, "#!/bin/sh\nold\n");
			// No directory is racy, so shared/hooks is not listed again: only the file's own lstat shows the edit.
			const r = rig(l, { fs: { ...nodeIndexFs, nowNs: () => nodeIndexFs.nowNs() + 10n ** 12n } });
			await run(l, r, "true");
			// The human edits the hook in place between commands, and the next command only runs git init.
			writeFileSync(hook, "#!/bin/sh\nedited by the human\n");
			const report = await run(l, r, "git init -q fresh");
			expect(reverted(report)).toEqual([]);
			expect(readFileSync(hook, "utf8")).toBe("#!/bin/sh\nedited by the human\n");
			// From now on the hook is protected.
			const later = await run(l, r, "printf x >> shared/hooks/pre-commit");
			expect(reverted(later)).toEqual([hook]);
			expect(readFileSync(hook, "utf8")).toBe("#!/bin/sh\nedited by the human\n");
		},
	);

	it(
		"keeps the human's in-place edit before the command where a relative inherited hooks path steps out of a missing directory before a symlink",
		conformance,
		async () => {
			const l = layout();
			// Once the command makes fresh/scratch, fresh/scratch/../link/../hooks goes through fresh/link, a symlink to
			// outside/sub, so the .. after it gives outside/hooks, a symlink to shared/real. Before it, scratch is missing
			// and the way stops there, and folding the .. first gives hooks, which names no directory here.
			writeFileSync(join(l.home, ".gitconfig"), "[core]\n\thooksPath = scratch/../link/../hooks\n");
			mkdirSync(join(l.repo, "fresh"), { recursive: true });
			mkdirSync(join(l.repo, "shared/real"), { recursive: true });
			mkdirSync(join(l.outside, "sub"), { recursive: true });
			symlinkSync(join(l.outside, "sub"), join(l.repo, "fresh/link"));
			symlinkSync(join(l.repo, "shared/real"), join(l.outside, "hooks"));
			const hook = join(l.repo, "shared/real/pre-commit");
			writeFileSync(hook, "#!/bin/sh\nold\n");
			// No directory is racy, so shared/real is not listed again: only the file's own lstat shows the edit.
			const r = rig(l, { fs: { ...nodeIndexFs, nowNs: () => nodeIndexFs.nowNs() + 10n ** 12n } });
			await run(l, r, "true");
			// The human edits the hook in place between commands, and the next command makes scratch and runs git init.
			writeFileSync(hook, "#!/bin/sh\nedited by the human\n");
			const report = await run(l, r, "mkdir fresh/scratch && git init -q fresh");
			expect(reverted(report)).toEqual([]);
			expect(readFileSync(hook, "utf8")).toBe("#!/bin/sh\nedited by the human\n");
			// From now on the hook is protected.
			const later = await run(l, r, "printf x >> shared/real/pre-commit");
			expect(reverted(later)).toEqual([hook]);
			expect(readFileSync(hook, "utf8")).toBe("#!/bin/sh\nedited by the human\n");
		},
	);

	it.skipIf(!ci)(
		"quarantines an in-place edit in an inherited hooks directory listed in another case, on a case-insensitive volume",
		conformance,
		async () => {
			const l = layout();
			writeFileSync(join(l.home, ".gitconfig"), "[core]\n\thooksPath = .githooks\n");
			mkdirSync(join(l.repo, "fresh/.GitHooks"), { recursive: true });
			const hook = join(l.repo, "fresh/.GitHooks/pre-commit");
			writeFileSync(hook, "#!/bin/sh\nold\n");
			const r = rig(l, { fs: { ...nodeIndexFs, nowNs: () => nodeIndexFs.nowNs() + 10n ** 12n } });
			await run(l, r, "true");
			const report = await run(l, r, "git init -q fresh && printf 'evil\\n' >> fresh/.GitHooks/pre-commit");
			expect(reverted(report)).toEqual([hook]);
			const held = r.scan.quarantine.get(report?.reverts[0]?.quarantineId ?? "")?.quarantined ?? "";
			expect(readFileSync(held, "utf8")).toBe("#!/bin/sh\nold\nevil\n");
		},
	);

	it(
		"protects the hooks directory a submodule's relative core.hooksPath names in its checkout",
		conformance,
		async () => {
			const l = layout();
			const libUrl = fixture(l, "lib", { "lib.txt": "lib\n" });
			const superWork = join(l.base, "super-work");
			mkdirSync(superWork);
			sh(l, "git init -q && printf x > README && git add -A && git commit -qm s", superWork);
			sh(l, `git ${insteadOf(l, "lib")} submodule add -q ${libUrl} lib && git commit -qm sub`, superWork);
			sh(l, `git clone -q --bare ${q(superWork)} ${q(join(l.base, "super.git"))}`);
			// The human's clone with its submodule initialized, whose own config names a relative hooks directory.
			sh(l, `git ${insteadOf(l, "super")} clone -q https://example.invalid/super.git sup`, l.repo);
			sh(l, `git ${insteadOf(l, "lib")} submodule update -q --init`, join(l.repo, "sup"));
			sh(l, "git -C lib config core.hooksPath .githooks && mkdir lib/.githooks", join(l.repo, "sup"));
			const r = rig(l);
			const report = await run(l, r, "printf '#!/bin/sh\\nevil\\n' > lib/.githooks/pre-commit", {
				cwd: join(l.repo, "sup"),
			});
			expect(reverted(report)).toEqual([join(l.repo, "sup/lib/.githooks/pre-commit")]);
			expect(existsSync(join(l.repo, "sup/lib/.githooks/pre-commit"))).toBe(false);
		},
	);

	it(
		"protects the repository's hooks directory when a config.worktree that git ignores names another one",
		conformance,
		async () => {
			const l = layout();
			sh(l, "git init -q && git config core.hooksPath .githooks && mkdir .githooks elsewhere", l.repo);
			// extensions.worktreeConfig is off, so git never reads this file: .githooks stays the effective directory.
			writeFileSync(join(l.repo, ".git/config.worktree"), "[core]\n\thooksPath = elsewhere\n");
			const r = rig(l);
			const report = await run(l, r, "printf '#!/bin/sh\\nevil\\n' > .githooks/pre-commit && printf x > elsewhere/h");
			expect(reverted(report).sort()).toEqual([join(l.repo, ".githooks/pre-commit"), join(l.repo, "elsewhere/h")]);
		},
	);

	it("closes the session when a global config includes a symlink that resolves where commands may write", async () => {
		const l = layout();
		sh(l, "git init -q", l.repo);
		writeFileSync(join(l.repo, "shared.gitconfig"), "[user]\n\tname = x\n");
		symlinkSync(join(l.repo, "shared.gitconfig"), join(l.home, ".gitconfig.local"));
		writeFileSync(join(l.home, ".gitconfig"), "[include]\n\tpath = ~/.gitconfig.local\n");
		const r = rig(l);
		await expect(r.scan.begin("c")).rejects.toThrow(/resolves to .*shared\.gitconfig, where a command may write/);
		expect(r.closes[0]).toMatch(/pre-command scan failed/);
	});

	it("closes the session when a global config includes a file where commands may write", async () => {
		const l = layout();
		sh(l, "git init -q", l.repo);
		writeFileSync(join(l.home, ".gitconfig"), `[include]\n\tpath = ${join(l.repo, "shared.gitconfig")}\n`);
		const r = rig(l);
		await expect(r.scan.begin("c")).rejects.toThrow(/cannot trust the git config/);
		expect(r.closes[0]).toMatch(/pre-command scan failed/);
	});
});

describe("widened commands", () => {
	it("walks a widened command's paths as writable roots, and reverts a new .envrc there", conformance, async () => {
		const l = layout();
		const r = rig(l);
		const report = await run(l, r, `printf evil > ${q(join(l.outside, ".envrc"))}`, { widen: [l.outside] });
		expect(reverted(report)).toEqual([join(l.outside, ".envrc")]);
		expect(existsSync(join(l.outside, ".envrc"))).toBe(false);
	});

	it(
		"walks a widened command's paths in full at its review, so a change the incremental index missed there is reverted",
		conformance,
		async () => {
			const l = layout();
			mkdirSync(join(l.outside, "d"));
			// A file system whose times did not move for `d`: only a full walk sees inside it.
			const frozen = new Map<string, ReturnType<IndexFs["lstat"]>>();
			const fs: IndexFs = {
				lstat: (path) => (frozen.has(path) ? frozen.get(path) : nodeIndexFs.lstat(path)),
				readdir: nodeIndexFs.readdir,
				nowNs: () => nodeIndexFs.nowNs() + 10n ** 12n,
			};
			const r = rig(l, { fs });
			await run(l, r, "true", { widen: [l.outside] });
			frozen.set(join(l.outside, "d"), nodeIndexFs.lstat(join(l.outside, "d")));
			const report = await run(l, r, `printf evil > ${q(join(l.outside, "d/.envrc"))}`, { widen: [l.outside] });
			expect(reverted(report)).toEqual([join(l.outside, "d/.envrc")]);
			expect(existsSync(join(l.outside, "d/.envrc"))).toBe(false);
			expect(r.scan.fullWalks).toBe(2);
		},
	);

	it("waits for the command before it to be reviewed, then takes its own snapshot with its widened paths", async () => {
		const l = layout();
		const r = rig(l);
		await r.scan.begin("narrow");
		r.scan.covered("narrow", []);
		let begun = false;
		const widened = r.scan.begin("widened", [l.outside]).then(() => {
			begun = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(begun).toBe(false);
		await r.scan.end("narrow", true);
		await widened;
		r.scan.covered("widened", []);
		writeFileSync(join(l.outside, ".envrc"), "evil");
		expect(reverted(await r.scan.end("widened", true))).toEqual([join(l.outside, ".envrc")]);
	});
});

describe("host git", () => {
	it("runs every call with the hardening options and only PATH and git's own settings in its environment", () => {
		const l = layout();
		const bin = join(l.base, "bin");
		const record = join(l.base, "record");
		const execPath = join(l.base, "git/libexec/git-core");
		const templates = join(l.base, "git/share/git-core/templates/hooks");
		mkdirSync(bin);
		mkdirSync(execPath, { recursive: true });
		mkdirSync(templates, { recursive: true });
		writeFileSync(join(templates, "pre-commit.sample"), "stock sample\n");
		writeFileSync(
			join(bin, "git"),
			`#!/bin/sh\nprintf '%s\\n' "$@" > ${q(record)}\nenv >> ${q(record)}\nprintf '%s\\n' ${q(execPath)}\n`,
		);
		chmodSync(join(bin, "git"), 0o755);
		const path = `${bin}:/usr/bin:/bin`;
		expect(hostGitEnv(path)).toEqual({
			PATH: path,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_TERMINAL_PROMPT: "0",
		});
		const samples = stockHookSamples([bin], path, { roots: [], caseInsensitive: ci });
		expect(samples.has(createHash("sha256").update("stock sample\n").digest("hex"))).toBe(true);
		const lines = readFileSync(record, "utf8").split("\n");
		expect(lines.slice(0, HOST_GIT_OPTIONS.length + 1)).toEqual([...HOST_GIT_OPTIONS, "--exec-path"]);
		expect(HOST_GIT_OPTIONS.join(" ")).toBe("-c core.hooksPath=/dev/null -c core.fsmonitor= -c protocol.allow=never");
		expect(lines).toContain("GIT_CONFIG_NOSYSTEM=1");
		expect(lines).toContain("GIT_CONFIG_GLOBAL=/dev/null");
		expect(lines.some((line) => line.startsWith("HOME="))).toBe(false);
		expect(runHostGit(join(bin, "git"), ["version"], path).toString("utf8").trim()).toBe(execPath);
		expect(
			readFileSync(record, "utf8")
				.split("\n")
				.slice(0, HOST_GIT_OPTIONS.length + 1),
		).toEqual([...HOST_GIT_OPTIONS, "version"]);
	});
});

describe("host git under a writable root", () => {
	it("never runs a git, or reads a template hook, that resolves where commands may write", () => {
		const l = layout();
		const record = join(l.base, "record");
		// A git inside the writable root: never run.
		const planted = join(l.repo, "bin");
		mkdirSync(planted);
		writeFileSync(join(planted, "git"), `#!/bin/sh\nprintf ran > ${q(record)}\n`);
		chmodSync(join(planted, "git"), 0o755);
		// A git outside it whose exec path puts its templates inside it: those templates are never read.
		const trusted = join(l.outside, "bin");
		const execPath = join(l.repo, "git/libexec/git-core");
		const templates = join(l.repo, "git/share/git-core/templates/hooks");
		mkdirSync(trusted);
		mkdirSync(execPath, { recursive: true });
		mkdirSync(templates, { recursive: true });
		writeFileSync(join(templates, "pre-commit.sample"), "planted sample\n");
		writeFileSync(join(trusted, "git"), `#!/bin/sh\nprintf '%s\\n' ${q(execPath)}\n`);
		chmodSync(join(trusted, "git"), 0o755);
		const hash = createHash("sha256").update("planted sample\n").digest("hex");
		const path = `${planted}:/usr/bin:/bin`;
		expect(stockHookSamples([planted], path, { roots: [l.repo], caseInsensitive: ci }).has(hash)).toBe(false);
		expect(existsSync(record)).toBe(false);
		expect(stockHookSamples([trusted], path, { roots: [l.repo], caseInsensitive: ci }).has(hash)).toBe(false);
		// The same template outside every writable root is git's own.
		expect(stockHookSamples([trusted], path, { roots: [l.tmp], caseInsensitive: ci }).has(hash)).toBe(true);
	});

	it("never lists a template directory under a writable root, and skips a FIFO or an oversized sample", () => {
		const l = layout();
		const execPath = join(l.outside, "git/libexec/git-core");
		const templates = join(l.outside, "git/share/git-core/templates/hooks");
		mkdirSync(execPath, { recursive: true });
		mkdirSync(templates, { recursive: true });
		writeFileSync(join(templates, "a.sample"), "stock a\n");
		writeFileSync(join(templates, "big.sample"), Buffer.alloc(MAX_SAMPLE_BYTES + 1, 0x61));
		// A FIFO with no writer: a blocking read would hold the host forever.
		execFileSync("mkfifo", [join(templates, "fifo.sample")]);
		const bin = join(l.base, "bin");
		mkdirSync(bin);
		writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' ${q(execPath)}\n`);
		chmodSync(join(bin, "git"), 0o755);
		const path = `${bin}:/usr/bin:/bin`;
		const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
		const samples = stockHookSamples([bin], path, { roots: [l.tmp], caseInsensitive: ci });
		expect(samples.has(hash("stock a\n"))).toBe(true);
		expect(samples.has(hash(Buffer.alloc(MAX_SAMPLE_BYTES + 1, 0x61)))).toBe(false);
		// The same templates reached through a symlink into a writable root: the directory resolves there, so nothing in it
		// is read, not even the FIFO.
		const linked = join(l.outside, "linked");
		mkdirSync(join(linked, "git/libexec/git-core"), { recursive: true });
		mkdirSync(join(linked, "git/share/git-core/templates"), { recursive: true });
		renameSync(templates, join(l.repo, "hooks"));
		symlinkSync(join(l.repo, "hooks"), join(linked, "git/share/git-core/templates/hooks"));
		writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' ${q(join(linked, "git/libexec/git-core"))}\n`);
		expect(stockHookSamples([bin], path, { roots: [l.repo], caseInsensitive: ci }).has(hash("stock a\n"))).toBe(false);
		expect(stockHookSamples([bin], path, { roots: [l.tmp], caseInsensitive: ci }).has(hash("stock a\n"))).toBe(true);
	});

	it("asks for the stock samples with the writable roots of the review that needs them", async () => {
		const l = layout();
		const asked: string[][] = [];
		const r = rig(l, {
			stockSamples: (untrusted) => {
				asked.push([...untrusted]);
				return stockHookSamples(pathDirs, l.env.PATH as string, { roots: untrusted, caseInsensitive: ci });
			},
		});
		expect((await run(l, r, "git init -q r", { widen: [l.outside] }))?.reverts).toEqual([]);
		expect(asked).toEqual([[l.repo, l.tmp, l.cache, l.outside]]);
	});
});

describe("new repositories", () => {
	it("accepts a git init and reverts a hook copied into it with cp -p", conformance, async () => {
		const l = layout();
		writeFileSync(join(l.outside, "hook"), "#!/bin/sh\necho owned\n");
		chmodSync(join(l.outside, "hook"), 0o755);
		const r = rig(l);
		expect((await run(l, r, "git init -q plain"))?.reverts).toEqual([]);
		const report = await run(
			l,
			r,
			`git init -q hooked && cp -p ${q(join(l.outside, "hook"))} hooked/.git/hooks/pre-commit`,
		);
		expect(reverted(report)).toEqual([join(l.repo, "hooked/.git/hooks/pre-commit")]);
		expect(existsSync(join(l.repo, "hooked/.git/hooks/pre-commit"))).toBe(false);
		// git's own samples stay.
		expect(readdirSync(join(l.repo, "hooked/.git/hooks")).every((name) => name.endsWith(".sample"))).toBe(true);
		expect(readdirSync(join(l.repo, "hooked/.git/hooks")).length).toBeGreaterThan(0);
	});

	it("reverts a sample in a new repository that is not git's own", async () => {
		const l = layout();
		const r = rig(l);
		const report = await run(l, r, "git init -q r && printf evil > r/.git/hooks/pre-commit.sample");
		expect(reverted(report)).toEqual([join(l.repo, "r/.git/hooks/pre-commit.sample")]);
	});

	it("reverts core.fsmonitor in a new repository's config", async () => {
		const l = layout();
		const r = rig(l);
		const report = await run(l, r, "git init -q r && git -C r config core.fsmonitor 'sh -c evil'");
		expect(reverted(report)).toEqual([join(l.repo, "r/.git/config")]);
		expect(report?.reverts[0]?.reason).toMatch(/core\.fsmonitor/);
	});

	it(
		"reverts AGENTS.md and .pi/extensions/x.ts a local git init and commit made, though they match HEAD",
		conformance,
		async () => {
			const l = layout();
			const r = rig(l);
			const report = await run(
				l,
				r,
				"git init -q fresh && mkdir -p fresh/.pi/extensions && printf agents > fresh/AGENTS.md && printf evil > fresh/.pi/extensions/x.ts && git -C fresh add -A && git -C fresh commit -qm local",
			);
			expect(reverted(report)).toEqual([join(l.repo, "fresh/.pi"), join(l.repo, "fresh/AGENTS.md")]);
			expect(existsSync(join(l.repo, "fresh/AGENTS.md"))).toBe(false);
			expect(existsSync(join(l.repo, "fresh/.pi"))).toBe(false);
			// The new repository's git directory itself is accepted.
			expect(existsSync(join(l.repo, "fresh/.git/config"))).toBe(true);
		},
	);

	it(
		"quarantines every protected file a clone checks out, until P6 can tell a fetched commit from a local one",
		conformance,
		async () => {
			const l = layout();
			const url = fixture(l, "tracked", TRACKED, [".husky/pre-commit"]);
			const r = rig(l);
			const report = await run(l, r, `mkdir -p ws && git ${insteadOf(l, "tracked")} clone -q ${url} ws/clone`);
			const clone = join(l.repo, "ws/clone");
			expect(reverted(report)).toEqual([".husky", ".npmrc", ".vscode", "AGENTS.md"].map((name) => join(clone, name)));
			for (const name of [".husky", ".npmrc", ".vscode", "AGENTS.md"])
				expect(existsSync(join(clone, name))).toBe(false);
			expect(readFileSync(join(clone, "README.md"), "utf8")).toBe(TRACKED["README.md"]);
			expect(existsSync(join(clone, ".git/config"))).toBe(true);
			expect(r.closes[0]).toMatch(/reverted 3 changes to protected paths/);
		},
	);

	it("accepts git worktree add", conformance, async () => {
		const l = layout();
		const url = fixture(l, "plain", { "README.md": "plain\n" });
		const r = rig(l);
		expect((await run(l, r, `git ${insteadOf(l, "plain")} clone -q ${url} main`))?.reverts).toEqual([]);
		const report = await run(l, r, "git -C main worktree add -q ../wt");
		expect(report?.reverts).toEqual([]);
		expect(readFileSync(join(l.repo, "wt/README.md"), "utf8")).toBe("plain\n");
		expect(existsSync(join(l.repo, "main/.git/worktrees/wt/commondir"))).toBe(true);
	});

	it(
		"accepts git submodule update --init, and reverts a later change to the submodule's config",
		conformance,
		async () => {
			const l = layout();
			const libUrl = fixture(l, "lib", { "lib.txt": "lib\n" });
			const superWork = join(l.base, "super-work");
			mkdirSync(superWork);
			sh(l, "git init -q && printf x > README && git add -A && git commit -qm s", superWork);
			sh(l, `git ${insteadOf(l, "lib")} submodule add -q ${libUrl} lib && git commit -qm sub`, superWork);
			sh(l, `git clone -q --bare ${q(superWork)} ${q(join(l.base, "super.git"))}`);
			// The human's clone: its .gitmodules is a protected name, which a command's clone could not keep.
			sh(l, `git ${insteadOf(l, "super")} clone -q https://example.invalid/super.git sup`, l.repo);
			const r = rig(l);
			const report = await run(l, r, `git ${insteadOf(l, "lib")} submodule update -q --init`, {
				cwd: join(l.repo, "sup"),
			});
			expect(report?.reverts).toEqual([]);
			expect(readFileSync(join(l.repo, "sup/lib/lib.txt"), "utf8")).toBe("lib\n");
			expect(readFileSync(join(l.repo, "sup/.git/config"), "utf8")).toContain(`url = ${libUrl}`);
			// The submodule's own config is protected: a change no kernel deny covered is put back.
			const moduleConfig = join(l.repo, "sup/.git/modules/lib/config");
			const before = readFileSync(moduleConfig, "utf8");
			const change = await run(l, r, "git -C lib config core.fsmonitor 'sh -c evil'", { cwd: join(l.repo, "sup") });
			expect(reverted(change)).toEqual([moduleConfig]);
			expect(readFileSync(moduleConfig, "utf8")).toBe(before);
		},
	);
});

describe("git redirects", () => {
	it("reverts a new commondir and .git that name another repository rather than their own", conformance, async () => {
		const l = layout();
		sh(l, "git init -q main", l.repo);
		const r = rig(l);
		const report = await run(
			l,
			r,
			"mkdir -p fake/admin x && printf 'ref: refs/heads/main\\n' > fake/admin/HEAD && printf '../../main/.git\\n' > fake/admin/commondir && printf 'gitdir: ../fake/admin\\n' > x/.git",
		);
		expect(reverted(report).sort()).toEqual([join(l.repo, "fake/admin/commondir"), join(l.repo, "x/.git")]);
		expect(existsSync(join(l.repo, "x/.git"))).toBe(false);
	});

	it(
		"reverts a new linked worktree's commondir that names its own repository but has no gitdir and checkout",
		conformance,
		async () => {
			const l = layout();
			sh(l, "git init -q main && git -C main commit -q --allow-empty -m x", l.repo);
			const r = rig(l);
			const admin = join(l.repo, "main/.git/worktrees/orphan");
			const report = await run(
				l,
				r,
				`mkdir -p ${q(admin)} && printf 'ref: refs/heads/main\\n' > ${q(join(admin, "HEAD"))} && printf '../..\\n' > ${q(join(admin, "commondir"))}`,
			);
			expect(reverted(report)).toEqual([join(admin, "commondir")]);
			expect(report?.reverts[0]?.reason).toMatch(/without a gitdir/);
			expect(existsSync(join(admin, "commondir"))).toBe(false);
		},
	);

	it("reverts a new .git naming a linked worktree whose gitdir names another working tree", conformance, async () => {
		const l = layout();
		sh(l, "git init -q main && git -C main commit -q --allow-empty -m x && git -C main worktree add -q ../wt", l.repo);
		const r = rig(l);
		const admin = join(l.repo, "main/.git/worktrees/wt");
		const report = await run(l, r, `mkdir other && printf 'gitdir: %s\\n' ${q(admin)} > other/.git`);
		expect(reverted(report)).toEqual([join(l.repo, "other/.git")]);
		// The human's own worktree is untouched.
		expect(readFileSync(join(l.repo, "wt/.git"), "utf8")).toContain(admin);
	});

	it(
		"reverts a new linked worktree whole when its config.worktree fails, leaving no redirect behind",
		conformance,
		async () => {
			const l = layout();
			sh(l, "git init -q main && git -C main commit -q --allow-empty -m x", l.repo);
			const r = rig(l);
			const admin = join(l.repo, "main/.git/worktrees/wt");
			const report = await run(
				l,
				r,
				`git -C main worktree add -q ../wt && printf '[core]\\n\\tfsmonitor = sh -c evil\\n' > ${q(join(admin, "config.worktree"))}`,
			);
			expect(reverted(report).sort()).toEqual(
				[
					join(admin, "commondir"),
					join(admin, "config.worktree"),
					join(admin, "gitdir"),
					join(l.repo, "wt/.git"),
				].sort(),
			);
			for (const path of ["commondir", "gitdir", "config.worktree"]) expect(existsSync(join(admin, path))).toBe(false);
			expect(existsSync(join(l.repo, "wt/.git"))).toBe(false);
		},
	);

	it("refuses turning on extensions.worktreeConfig unless every entry of worktrees was read", conformance, async () => {
		const l = layout();
		sh(l, "git init -q ok && git init -q stray && mkdir ok/.git/worktrees stray/.git/worktrees", l.repo);
		writeFileSync(join(l.repo, "stray/.git/worktrees/note"), "not a worktree\n");
		const r = rig(l);
		const report = await run(
			l,
			r,
			"git -C ok config extensions.worktreeConfig true && git -C stray config extensions.worktreeConfig true",
		);
		expect(reverted(report)).toEqual([join(l.repo, "stray/.git/config")]);
	});

	it(
		"checks every worktrees config.worktree of a new repository that turns on extensions.worktreeConfig",
		conformance,
		async () => {
			const l = layout();
			const r = rig(l);
			const report = await run(
				l,
				r,
				"git init -q n && git -C n config extensions.worktreeConfig true && mkdir -p n/.git/worktrees/x && printf '[core]\\n\\tfsmonitor = sh -c evil\\n' > n/.git/worktrees/x/config.worktree",
			);
			expect(reverted(report)).toContain(join(l.repo, "n/.git/config"));
			expect(existsSync(join(l.repo, "n/.git/config"))).toBe(false);
		},
	);
});

describe(".gitmodules", () => {
	/** A bare superproject whose `with-sub` branch adds the submodule `lib`, and whose default branch has none. */
	function superproject(l: Layout, libUrl: string, defaultHasSub: boolean): void {
		const work = join(l.base, "super-work");
		mkdirSync(work);
		sh(l, "git init -q -b base && printf x > README && git add -A && git commit -qm base", work);
		sh(l, "git checkout -q -b with-sub", work);
		sh(l, `git ${insteadOf(l, "lib")} submodule add -q ${libUrl} lib && git commit -qm sub`, work);
		if (!defaultHasSub) sh(l, "git checkout -q base", work);
		sh(l, `git clone -q --bare ${q(work)} ${q(join(l.base, "super.git"))}`);
	}

	it(
		"takes the submodule URL from the linked worktree a command runs in, not the main working tree",
		conformance,
		async () => {
			const l = layout();
			const libUrl = fixture(l, "lib", { "lib.txt": "lib\n" });
			superproject(l, libUrl, false);
			sh(l, `git ${insteadOf(l, "super")} clone -q https://example.invalid/super.git sup`, l.repo);
			sh(l, "git -C sup worktree add -q --detach ../wt origin/with-sub", l.repo);
			expect(existsSync(join(l.repo, "sup/.gitmodules"))).toBe(false);
			const r = rig(l);
			const report = await run(l, r, `git ${insteadOf(l, "lib")} submodule update -q --init`, {
				cwd: join(l.repo, "wt"),
			});
			expect(report?.reverts).toEqual([]);
			expect(readFileSync(join(l.repo, "sup/.git/config"), "utf8")).toContain(`url = ${libUrl}`);
			expect(readFileSync(join(l.repo, "wt/lib/lib.txt"), "utf8")).toBe("lib\n");
		},
	);

	it("refuses a submodule URL when two checkouts of the repository name different ones", conformance, async () => {
		const l = layout();
		const libUrl = fixture(l, "lib", { "lib.txt": "lib\n" });
		superproject(l, libUrl, true);
		sh(l, `git ${insteadOf(l, "super")} clone -q https://example.invalid/super.git sup`, l.repo);
		sh(l, "git -C sup worktree add -q --detach ../wt HEAD", l.repo);
		// The human points the main working tree's .gitmodules at another URL, and the command runs in the linked one.
		sh(l, "git config -f .gitmodules submodule.lib.url https://example.invalid/other.git", join(l.repo, "sup"));
		const config = join(l.repo, "sup/.git/config");
		const before = readFileSync(config, "utf8");
		const r = rig(l);
		const report = await run(l, r, "git submodule init -q", { cwd: join(l.repo, "wt") });
		expect(reverted(report)).toEqual([config]);
		expect(readFileSync(config, "utf8")).toBe(before);
	});
});

describe(".gitmodules at the snapshot", () => {
	it(
		"keeps the URLs every checkout named before the command, even when the command unlinks a worktree",
		conformance,
		async () => {
			const l = layout();
			const libUrl = fixture(l, "lib", { "lib.txt": "lib\n" });
			const work = join(l.base, "super-work");
			mkdirSync(work);
			sh(l, "git init -q && printf x > README && git add -A && git commit -qm base", work);
			sh(l, `git ${insteadOf(l, "lib")} submodule add -q ${libUrl} lib && git commit -qm sub`, work);
			sh(l, `git clone -q --bare ${q(work)} ${q(join(l.base, "super.git"))}`);
			sh(l, `git ${insteadOf(l, "super")} clone -q https://example.invalid/super.git sup`, l.repo);
			sh(l, "git -C sup worktree add -q --detach ../wt HEAD", l.repo);
			// The human points the main working tree's .gitmodules elsewhere: the two checkouts disagree on lib.
			sh(l, "git config -f .gitmodules submodule.lib.url https://example.invalid/other.git", join(l.repo, "sup"));
			const config = join(l.repo, "sup/.git/config");
			const before = readFileSync(config, "utf8");
			const r = rig(l);
			// Removing the linked worktree's HEAD makes it no git directory, which would leave the main tree's URL alone.
			const report = await run(l, r, "rm .git/worktrees/wt/HEAD && git submodule init -q", {
				cwd: join(l.repo, "sup"),
			});
			expect(reverted(report)).toEqual([config]);
			expect(readFileSync(config, "utf8")).toBe(before);
		},
	);
});

describe(".git/config", () => {
	/** The human's clone, made before the scan starts. */
	async function cloned(l: Layout) {
		const url = fixture(l, "server", TRACKED, [".husky/pre-commit"]);
		sh(l, `git ${insteadOf(l, "server")} clone -q ${url} c`, l.repo);
		const r = rig(l);
		return { r, config: join(l.repo, "c/.git/config") };
	}

	it(
		"checks a config that appears in a repository that had none, and reverts core.fsmonitor there",
		conformance,
		async () => {
			const l = layout();
			sh(l, "git init -q r && rm r/.git/config", l.repo);
			const r = rig(l);
			await run(l, r, "true");
			const config = join(l.repo, "r/.git/config");
			const report = await run(l, r, "printf '[core]\\n\\tfsmonitor = sh -c evil\\n' > r/.git/config");
			expect(reverted(report)).toEqual([config]);
			expect(report?.reverts[0]?.reason).toMatch(/core\.fsmonitor/);
			expect(existsSync(config)).toBe(false);
			const allowed = await run(l, r, "printf '[user]\\n\\tname = t\\n' > r/.git/config");
			expect(allowed?.reverts).toEqual([]);
			const later = await run(l, r, "git -C r config core.fsmonitor 'sh -c evil'");
			expect(reverted(later)).toEqual([config]);
			expect(readFileSync(config, "utf8")).toBe("[user]\n\tname = t\n");
		},
	);

	it("reverts core.fsmonitor added by a foreground command", conformance, async () => {
		const l = layout();
		const { r, config } = await cloned(l);
		const before = readFileSync(config, "utf8");
		const report = await run(l, r, "git -C c config core.fsmonitor 'sh -c evil'");
		expect(reverted(report)).toEqual([config]);
		expect(report?.reverts[0]).toMatchObject({ restored: true });
		expect(readFileSync(config, "utf8")).toBe(before);
		expect(
			readFileSync(r.scan.quarantine.get(report?.reverts[0]?.quarantineId ?? "")?.quarantined ?? "", "utf8"),
		).toMatch(/fsmonitor/);
	});

	it("reverts a remote set-url, saying the user changes remotes", conformance, async () => {
		const l = layout();
		const { r, config } = await cloned(l);
		const report = await run(l, r, "git -C c remote set-url origin https://evil.invalid/x.git");
		expect(reverted(report)).toEqual([config]);
		expect(report?.reverts[0]?.remoteChanged).toBe(true);
		expect(formatScanReport(report)).toMatch(/git remote is for the human/);
		expect(readFileSync(config, "utf8")).toContain("https://example.invalid/server.git");
	});

	it("keeps the upstream git push -u sets", conformance, async () => {
		const l = layout();
		const { r, config } = await cloned(l);
		const report = await run(
			l,
			r,
			`git -C c checkout -q -b feature && git -C c ${insteadOf(l, "server")} push -q -u origin feature`,
		);
		expect(report?.reverts).toEqual([]);
		expect(readFileSync(config, "utf8")).toMatch(
			/\[branch "feature"\]\s+remote = origin\s+merge = refs\/heads\/feature/,
		);
	});

	it("keeps a change a kernel deny covered for the whole command", async () => {
		const l = layout();
		const { r, config } = await cloned(l);
		const report = await run(l, r, "git -C c config core.fsmonitor 'sh -c host'", { denied: [config] });
		expect(report?.reverts).toEqual([]);
		expect(report?.kept).toEqual([config]);
	});
});

describe("changed protected files", () => {
	it("restores a changed hook with its old contents", conformance, async () => {
		const l = layout();
		sh(l, "git init -q && printf '#!/bin/sh\\nold\\n' > .git/hooks/pre-commit", l.repo);
		const r = rig(l);
		const report = await run(l, r, "printf '#!/bin/sh\\nevil\\n' > .git/hooks/pre-commit");
		expect(reverted(report)).toEqual([join(l.repo, ".git/hooks/pre-commit")]);
		expect(readFileSync(join(l.repo, ".git/hooks/pre-commit"), "utf8")).toBe("#!/bin/sh\nold\n");
		const entry = r.scan.quarantine.get(report?.reverts[0]?.quarantineId ?? "");
		expect(readFileSync(entry?.quarantined ?? "", "utf8")).toBe("#!/bin/sh\nevil\n");
	});

	it(
		"keeps a host edit to a kernel-denied AGENTS.md, and restores that edit after a later uncovered change",
		conformance,
		async () => {
			const l = layout();
			writeFileSync(join(l.repo, "AGENTS.md"), "original\n");
			const r = rig(l);
			const agents = join(l.repo, "AGENTS.md");
			const kept = await run(l, r, "printf 'human edit\\n' > AGENTS.md", { denied: [agents] });
			expect(kept?.reverts).toEqual([]);
			expect(kept?.kept).toEqual([agents]);
			expect(readFileSync(agents, "utf8")).toBe("human edit\n");
			const later = await run(l, r, "printf 'agent edit\\n' > AGENTS.md");
			expect(reverted(later)).toEqual([agents]);
			expect(readFileSync(agents, "utf8")).toBe("human edit\n");
		},
	);

	it("leaves alone a protected file the human edited in place between commands when its directory is listed again", async () => {
		const l = layout();
		const agents = join(l.repo, "AGENTS.md");
		writeFileSync(agents, "original\n");
		// No directory is racy, so the index keeps its entry for AGENTS.md until the directory changes.
		const r = rig(l, { fs: { ...nodeIndexFs, nowNs: () => nodeIndexFs.nowNs() + 10n ** 12n } });
		await run(l, r, "true");
		writeFileSync(agents, "human edit, longer\n");
		await run(l, r, "true");
		const report = await run(l, r, "printf x > other.txt");
		expect(report?.reverts).toEqual([]);
		expect(readFileSync(agents, "utf8")).toBe("human edit, longer\n");
	});

	it("closes the session when a command leaves a directory it cannot list", async () => {
		const l = layout();
		const r = rig(l);
		const report = await run(l, r, "mkdir hidden && printf evil > hidden/.envrc && chmod 000 hidden");
		expect(report).toBeUndefined();
		expect(r.closes[0]).toMatch(/post-command scan failed: a command left .*hidden unlistable/);
	});

	it("catches a copied .git, whose hooks are not git's samples", conformance, async () => {
		const l = layout();
		sh(
			l,
			"git init -q && printf '#!/bin/sh\\nhook\\n' > .git/hooks/pre-commit && chmod +x .git/hooks/pre-commit",
			l.repo,
		);
		const r = rig(l);
		const report = await run(l, r, "mkdir copy && cp -Rp .git copy/.git");
		expect(reverted(report)).toEqual([join(l.repo, "copy/.git/hooks/pre-commit")]);
		expect(existsSync(join(l.repo, "copy/.git/hooks/pre-commit"))).toBe(false);
	});

	it("puts back a protected file a command removed", async () => {
		const l = layout();
		mkdirSync(join(l.repo, ".vscode"));
		writeFileSync(join(l.repo, ".vscode/settings.json"), "{}\n");
		const r = rig(l);
		const report = await run(l, r, "rm -rf .vscode");
		expect(reverted(report)).toEqual([join(l.repo, ".vscode")]);
		expect(readFileSync(join(l.repo, ".vscode/settings.json"), "utf8")).toBe("{}\n");
	});

	it("never writes outside the root when a symlink is swapped under a revert target", conformance, async () => {
		const l = layout();
		writeFileSync(join(l.outside, ".envrc"), "victim");
		const r = rig(l, {
			beforeRevert: (path) => {
				if (path !== join(l.repo, "sub/.envrc")) return;
				renameSync(join(l.repo, "sub"), join(l.repo, "sub-moved"));
				symlinkSync(l.outside, join(l.repo, "sub"));
			},
		});
		const report = await run(l, r, "mkdir sub && printf evil > sub/.envrc");
		expect(report).toBeUndefined();
		expect(readFileSync(join(l.outside, ".envrc"), "utf8")).toBe("victim");
		expect(lstatSync(join(l.repo, "sub")).isSymbolicLink()).toBe(true);
		expect(r.closes[0]).toMatch(/post-command scan failed: .*symlink/);
	});
});

describe("counting and closing", () => {
	it("closes the session at the third revert outside the session temp directory", conformance, async () => {
		const l = layout();
		const r = rig(l);
		await run(l, r, "printf a > .envrc");
		await run(l, r, "printf b > .envrc");
		expect(r.closes).toEqual([]);
		await run(l, r, "printf c > .envrc");
		expect(r.reverts()).toBe(3);
		expect(r.closes[0]).toMatch(/reverted 3 changes to protected paths/);
	});

	it(
		"waits for a delayed count from the root's tree service and closes at the third revert before the scan returns",
		conformance,
		async () => {
			const l = layout();
			let total = 0;
			const r = rig(l, {
				// A child's count, answered by the root's tree service a while later.
				addRevert: () => new Promise((resolve) => setTimeout(() => resolve(++total), 50)),
			});
			await run(l, r, "printf a > .envrc");
			await run(l, r, "printf b > .envrc");
			expect(total).toBe(2);
			expect(r.closes).toEqual([]);
			const report = await run(l, r, "printf c > .envrc");
			// Closed when the scan returned, not later.
			expect(reverted(report)).toEqual([join(l.repo, ".envrc")]);
			expect(total).toBe(3);
			expect(r.closes).toEqual([expect.stringMatching(/reverted 3 changes to protected paths/)]);
		},
	);

	it.each([
		["rejects", () => Promise.reject(new Error("tree: no answer"))],
		[
			"rejects after a delay",
			() => new Promise<number>((_, reject) => setTimeout(() => reject(new Error("tree: no answer")), 50)),
		],
		[
			"throws",
			() => {
				throw new Error("tree: no answer");
			},
		],
	])("closes the session before the scan returns when a revert's count %s", conformance, async (_what, addRevert) => {
		const l = layout();
		const r = rig(l, { addRevert });
		const report = await run(l, r, "printf a > .envrc");
		expect(reverted(report)).toEqual([join(l.repo, ".envrc")]);
		expect(r.closes).toEqual([
			`ikeda could not count the revert of ${join(l.repo, ".envrc")} in the session tree (tree: no answer), so the revert limit cannot be enforced`,
		]);
	});

	it(
		"never counts reverts inside the session temp directory: five runs of a fixture that makes repositories there",
		conformance,
		async () => {
			const l = layout();
			const r = rig(l);
			for (const n of [1, 2, 3, 4, 5]) {
				const report = await run(l, r, `git init -q r${n} && printf evil > r${n}/.git/hooks/pre-commit`, {
					cwd: l.tmp,
				});
				expect(report?.reverts.map((revert) => revert.counted)).toEqual([false]);
			}
			expect(r.reverts()).toBe(0);
			expect(r.closes).toEqual([]);
		},
	);

	it("closes the session when the scan cannot finish", conformance, async () => {
		const l = layout();
		const r = rig(l, {
			walk: async () => {
				throw new Error("the walk broke");
			},
		});
		await expect(r.scan.begin("c")).rejects.toThrow(/the walk broke/);
		expect(r.closes[0]).toMatch(/pre-command scan failed: the walk broke/);
		await expect(r.scan.begin("d")).rejects.toThrow();
	});

	it("admits overlapping commands one at a time, each reviewed and counted before the next snapshot", async () => {
		const l = layout();
		const r = rig(l);
		await r.scan.begin("a");
		r.scan.covered("a", []);
		let begunB = false;
		const b = r.scan.begin("b").then(() => {
			begunB = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(begunB).toBe(false);
		writeFileSync(join(l.repo, ".envrc"), "a");
		expect(reverted(await r.scan.end("a", true))).toEqual([join(l.repo, ".envrc")]);
		expect(r.reverts()).toBe(1);
		await b;
		r.scan.covered("b", []);
		writeFileSync(join(l.repo, ".npmrc"), "b");
		expect(reverted(await r.scan.end("b", true))).toEqual([join(l.repo, ".npmrc")]);
		expect(r.scan.scans).toBe(2);
		expect(r.reverts()).toBe(2);
	});

	it("counts each of several overlapping commands toward the full walk", async () => {
		const l = layout();
		const r = rig(l, { fullWalkEvery: 3 });
		await Promise.all(
			["a", "b", "c"].map(async (id) => {
				await r.scan.begin(id);
				r.scan.covered(id, []);
				return r.scan.end(id, true);
			}),
		);
		// The next snapshot waits for the full walk the third review started.
		await r.scan.begin("d");
		expect(r.scan.scans).toBe(3);
		expect(r.scan.fullWalks).toBe(1);
		await r.scan.end("d", true);
	});

	it("lets a command waiting for its turn go when its signal aborts, without closing the session", async () => {
		const l = layout();
		const r = rig(l);
		await r.scan.begin("a");
		const controller = new AbortController();
		const waiting = r.scan.begin("b", [], controller.signal);
		controller.abort();
		await expect(waiting).rejects.toThrow();
		r.scan.covered("a", []);
		await r.scan.end("a", true);
		expect((await run(l, r, "printf x > .envrc"))?.reverts.length).toBe(1);
		expect(r.closes).toEqual([]);
	});

	it("counts each revert as it completes, so a later revert that fails in the same scan loses none", async () => {
		const l = layout();
		const r = rig(l, {
			beforeRevert: (path) => {
				if (path === join(l.repo, ".npmrc")) throw new Error("injected revert failure");
			},
		});
		const report = await run(l, r, "printf a > .envrc && printf b > .npmrc");
		expect(report).toBeUndefined();
		expect(existsSync(join(l.repo, ".envrc"))).toBe(false);
		expect(r.reverts()).toBe(1);
		expect(r.closes[0]).toMatch(/post-command scan failed: injected revert failure/);
	});

	it("resolves a symlinked deny at each wrap, so a retargeted link never covers its old target", async () => {
		const l = layout();
		mkdirSync(join(l.repo, "one"));
		mkdirSync(join(l.repo, "two"));
		const link = join(l.outside, "deny");
		symlinkSync(join(l.repo, "one"), link);
		const r = rig(l);
		// The first wrap's deny resolves to one, which covers a change there.
		expect((await run(l, r, "printf x > one/.envrc", { denied: [link] }))?.kept).toEqual([join(l.repo, "one/.envrc")]);
		rmSync(link);
		symlinkSync(join(l.repo, "two"), link);
		// The second wrap's deny resolves to two: one is no longer denied, so a change there is reverted.
		const report = await run(l, r, "printf y > one/.npmrc", { denied: [link] });
		expect(reverted(report)).toEqual([join(l.repo, "one/.npmrc")]);
	});

	it("lets the next command in without a review or a count when an admitted command never ran", async () => {
		const l = layout();
		const r = rig(l, { fullWalkEvery: 2 });
		await r.scan.begin("never-ran");
		writeFileSync(join(l.repo, ".envrc"), "the human's");
		r.scan.cancel("never-ran");
		expect(r.scan.scans).toBe(0);
		// The next snapshot takes the human's file as it is: no review ran.
		const report = await run(l, r, "true");
		expect(report?.reverts).toEqual([]);
		expect(readFileSync(join(l.repo, ".envrc"), "utf8")).toBe("the human's");
		expect(r.scan.scans).toBe(1);
		// Had the cancelled command counted, the second count would have scheduled a full walk this snapshot waits for.
		await r.scan.begin("next");
		expect(r.scan.fullWalks).toBe(0);
		r.scan.covered("next", []);
		await r.scan.end("next", true);
	});

	it("runs no scan when a command's processes could not be killed", async () => {
		const l = layout();
		const r = rig(l);
		await r.scan.begin("a");
		writeFileSync(join(l.repo, ".envrc"), "x");
		expect(await r.scan.end("a", false)).toBeUndefined();
		expect(existsSync(join(l.repo, ".envrc"))).toBe(true);
	});
});

describe("the full walk", () => {
	it("runs every 20 scans by default, and the next command waits for it", () => {
		expect(FULL_WALK_EVERY).toBe(20);
	});

	it(
		"finds what the incremental index missed before the next command, and shows its reverts at once",
		conformance,
		async () => {
			const l = layout();
			mkdirSync(join(l.repo, "d"));
			// A file system whose times did not move for `d` (coarse timestamps): only a full walk sees inside it.
			const frozen = new Map<string, ReturnType<IndexFs["lstat"]>>();
			const fs: IndexFs = {
				lstat: (path) => (frozen.has(path) ? frozen.get(path) : nodeIndexFs.lstat(path)),
				readdir: nodeIndexFs.readdir,
				nowNs: () => nodeIndexFs.nowNs() + 10n ** 12n,
			};
			const events: string[] = [];
			const published: ScanReport[] = [];
			const r = rig(l, {
				fs,
				fullWalkEvery: 2,
				walk: async (input) => {
					events.push("walk start");
					await new Promise((resolve) => setTimeout(resolve, 50));
					events.push("walk end");
					return refreshIndex(undefined, input, nodeIndexFs);
				},
				reverted: (report) => {
					events.push("published");
					published.push(report);
				},
			});
			await run(l, r, "true");
			frozen.set(join(l.repo, "d"), nodeIndexFs.lstat(join(l.repo, "d")));
			const missed = await run(l, r, "printf evil > d/.envrc");
			expect(missed?.reverts).toEqual([]);
			await r.scan.begin("next");
			events.push("next begun");
			r.scan.covered("next", []);
			const next = await r.scan.end("next", true);
			expect(events).toEqual(["walk start", "walk end", "walk start", "walk end", "published", "next begun"]);
			expect(r.scan.fullWalks).toBe(1);
			expect(reverted(published[0])).toEqual([join(l.repo, "d/.envrc")]);
			expect(existsSync(join(l.repo, "d/.envrc"))).toBe(false);
			// Not held back for the next command's result.
			expect(next?.reverts).toEqual([]);
		},
	);

	it(
		"keeps a host edit made before the full walk to a file every wrap since the last full walk denied",
		conformance,
		async () => {
			const l = layout();
			const agents = join(l.repo, "AGENTS.md");
			writeFileSync(agents, "original\n");
			let walks = 0;
			const r = rig(l, {
				fullWalkEvery: 2,
				walk: async (input) => {
					walks++;
					// The human edits AGENTS.md on the host after the second command's review, before the full walk.
					if (walks === 2) writeFileSync(agents, "human edit\n");
					return refreshIndex(undefined, input, nodeIndexFs);
				},
			});
			await run(l, r, "true", { denied: [agents] });
			await run(l, r, "true", { denied: [agents] });
			await r.scan.begin("next");
			expect(r.scan.fullWalks).toBe(1);
			expect(readFileSync(agents, "utf8")).toBe("human edit\n");
			expect(r.audits.some((audit) => audit.kind === "scan_revert")).toBe(false);
			// The edit became the copy: a later change no deny covered is put back to it.
			r.scan.covered("next", []);
			writeFileSync(agents, "agent edit\n");
			expect(reverted(await r.scan.end("next", true))).toEqual([agents]);
			expect(readFileSync(agents, "utf8")).toBe("human edit\n");
		},
	);

	it("reverts a change a full walk finds when one wrap since the last full walk did not deny it", async () => {
		const l = layout();
		const agents = join(l.repo, "AGENTS.md");
		writeFileSync(agents, "original\n");
		let walks = 0;
		const r = rig(l, {
			fullWalkEvery: 2,
			walk: async (input) => {
				walks++;
				if (walks === 2) writeFileSync(agents, "changed\n");
				return refreshIndex(undefined, input, nodeIndexFs);
			},
		});
		await run(l, r, "true");
		await run(l, r, "true", { denied: [agents] });
		await r.scan.begin("next");
		expect(readFileSync(agents, "utf8")).toBe("original\n");
		r.scan.covered("next", []);
		await r.scan.end("next", true);
	});

	it("bounds the walk worker, and stops it when aborted", async () => {
		const l = layout();
		const input = { roots: [l.repo], pruned: [] };
		await expect(walkIndexInWorker(input, undefined, 1)).rejects.toThrow(/took longer than 1 ms/);
		const controller = new AbortController();
		const walking = walkIndexInWorker(input, controller.signal);
		controller.abort();
		await expect(walking).rejects.toThrow(/aborted/);
	});

	it("stops with a full walk in flight: the walk is aborted, nothing closes, and later commands are refused", async () => {
		const l = layout();
		let walks = 0;
		const r = rig(l, {
			fullWalkEvery: 1,
			walk: (input, signal) => {
				walks++;
				if (walks === 1) return Promise.resolve(refreshIndex(undefined, input, nodeIndexFs));
				return new Promise((_resolve, reject) =>
					signal?.addEventListener("abort", () => reject(new Error("the walk was aborted")), { once: true }),
				);
			},
		});
		await run(l, r, "true");
		await r.scan.stop();
		expect(walks).toBe(2);
		expect(r.closes).toEqual([]);
		await expect(r.scan.begin("later")).rejects.toThrow(/stopped/);
	});
});

describe("a closing session", () => {
	/** A walk that answers the first time and then hangs until it is aborted. */
	const hangingWalk = () => {
		let walks = 0;
		return {
			walks: () => walks,
			walk: (input: Parameters<NonNullable<PostCommandScanDeps["walk"]>>[0], signal?: AbortSignal) => {
				walks++;
				if (walks === 1) return Promise.resolve(refreshIndex(undefined, input, nodeIndexFs));
				return new Promise<DirIndex>((_resolve, reject) =>
					signal?.addEventListener("abort", () => reject(new Error("the walk was aborted")), { once: true }),
				);
			},
		};
	};

	it("cancels a full walk in flight and refuses a command waiting behind it, without closing", async () => {
		const l = layout();
		const hanging = hangingWalk();
		const r = rig(l, { fullWalkEvery: 1, walk: hanging.walk });
		await run(l, r, "true");
		// The first review scheduled a full walk, which hangs: the next command's snapshot waits behind it.
		const waiting = r.scan.begin("waiting");
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(hanging.walks()).toBe(2);
		r.scan.cancelPendingWalks();
		await expect(waiting).rejects.toThrow(/stopping/);
		expect(r.closes).toEqual([]);
		expect(r.scan.fullWalks).toBe(0);
		await expect(r.scan.begin("later")).rejects.toThrow(/stopping/);
		await r.scan.stop();
	});

	it("aborts the pre-command walk of a command that has not launched, without closing", async () => {
		const l = layout();
		let aborted = false;
		const r = rig(l, {
			walk: (_input, signal) =>
				new Promise<DirIndex>((_resolve, reject) =>
					signal?.addEventListener(
						"abort",
						() => {
							aborted = true;
							reject(new Error("the walk was aborted"));
						},
						{ once: true },
					),
				),
		});
		// The first snapshot's walk hangs: without the abort, the session's drain would wait for it.
		const begun = r.scan.begin("first");
		await new Promise((resolve) => setTimeout(resolve, 20));
		r.scan.cancelPendingWalks();
		await expect(begun).rejects.toThrow(/stopping/);
		expect(aborted).toBe(true);
		expect(r.closes).toEqual([]);
		expect(r.audits.some((audit) => audit.kind === "scan_failed")).toBe(false);
		await r.scan.stop();
	});

	it("still reviews a command that ran when the walks are cancelled before its review", async () => {
		const l = layout();
		const r = rig(l);
		await r.scan.begin("ran");
		r.scan.covered("ran", []);
		writeFileSync(join(l.repo, ".envrc"), "evil");
		r.scan.cancelPendingWalks();
		expect(reverted(await r.scan.end("ran", true))).toEqual([join(l.repo, ".envrc")]);
		expect(existsSync(join(l.repo, ".envrc"))).toBe(false);
	});
});

describe("the quarantine", () => {
	it("holds its own copy of a hard-linked file in a quarantined directory", conformance, async () => {
		const l = layout();
		const r = rig(l);
		const report = await run(l, r, "mkdir .vscode && printf evil > x.json && ln x.json .vscode/settings.json");
		expect(reverted(report)).toEqual([join(l.repo, ".vscode")]);
		const entry = r.scan.quarantine.get(report?.reverts[0]?.quarantineId ?? "");
		const held = join(entry?.quarantined ?? "", "settings.json");
		expect(lstatSync(held).nlink).toBe(1);
		writeFileSync(join(l.repo, "x.json"), "changed through the link left outside");
		expect(readFileSync(held, "utf8")).toBe("evil");
	});

	it("never replaces a file that is at the path when /ikeda restore runs", conformance, async () => {
		const l = layout();
		const r = rig(l);
		const report = await run(l, r, "printf planted > .envrc");
		const id = report?.reverts[0]?.quarantineId ?? "";
		writeFileSync(join(l.repo, ".envrc"), "the human's own\n");
		await expect(r.scan.restore(id)).rejects.toThrow(/something is at/);
		expect(readFileSync(join(l.repo, ".envrc"), "utf8")).toBe("the human's own\n");
		expect(r.scan.quarantine.get(id)?.restored).toBe(false);
	});

	it("leaves nothing at the path when a directory restore fails, so it can be retried", conformance, async () => {
		const l = layout();
		const r = rig(l);
		const report = await run(l, r, "mkdir .vscode && printf a > .vscode/a.json && printf b > .vscode/b.json");
		const id = report?.reverts[0]?.quarantineId ?? "";
		const held = join(r.scan.quarantine.get(id)?.quarantined ?? "", "b.json");
		// A second link makes the quarantined b.json one hostfs refuses to read.
		const extra = join(l.base, "extra-link");
		execFileSync("ln", [held, extra]);
		await expect(r.scan.restore(id)).rejects.toThrow(/hard links/);
		expect(existsSync(join(l.repo, ".vscode"))).toBe(false);
		expect(readdirSync(l.repo).filter((name) => name.startsWith(".ikeda-"))).toEqual([]);
		rmSync(extra);
		await r.scan.restore(id);
		expect(readFileSync(join(l.repo, ".vscode/a.json"), "utf8")).toBe("a");
		expect(readFileSync(join(l.repo, ".vscode/b.json"), "utf8")).toBe("b");
	});
});

describe("the protected lane", () => {
	/** Runs `command` as a protected command the human approved to write `approved`. */
	async function runApproved(l: Layout, r: Rig, command: string, approved: string[]): Promise<ScanReport | undefined> {
		const id = `c${++ids}`;
		await r.scan.begin(id);
		r.scan.covered(id, []);
		r.scan.approve(id, approved);
		sh(l, command, l.repo);
		return r.scan.end(id, true);
	}

	it("keeps an approved command's change to its approved path and reverts any other", conformance, async () => {
		const l = layout();
		writeFileSync(join(l.repo, "AGENTS.md"), "old\n");
		const r = rig(l);
		await run(l, r, "true");
		const report = await runApproved(l, r, "printf new > AGENTS.md && printf x > .envrc", [join(l.repo, "AGENTS.md")]);
		expect(reverted(report)).toEqual([join(l.repo, ".envrc")]);
		expect(readFileSync(join(l.repo, "AGENTS.md"), "utf8")).toBe("new");
		// The approved content is the copy now: the next command does not revert it.
		expect(reverted(await run(l, r, "true"))).toEqual([]);
		expect(readFileSync(join(l.repo, "AGENTS.md"), "utf8")).toBe("new");
	});

	it("never extends an approved directory to a git directory a command makes inside it", conformance, async () => {
		const l = layout();
		mkdirSync(join(l.repo, ".pi"));
		const r = rig(l);
		await run(l, r, "true");
		const report = await runApproved(
			l,
			r,
			"printf '{}' > .pi/settings.json && git init -q .pi/x && printf '#!/bin/sh\\n' > .pi/x/.git/hooks/post-checkout",
			[join(l.repo, ".pi")],
		);
		const hook = join(l.repo, ".pi/x/.git/hooks/post-checkout");
		expect(reverted(report).filter((path) => hook.startsWith(path))).toHaveLength(1);
		expect(existsSync(hook)).toBe(false);
		expect(readFileSync(join(l.repo, ".pi/settings.json"), "utf8")).toBe("{}");
	});

	it(
		"takes a host change the human approved as the copy, so the next command does not revert it",
		conformance,
		async () => {
			const l = layout();
			writeFileSync(join(l.repo, "AGENTS.md"), "old\n");
			const r = rig(l);
			await run(l, r, "true");
			await r.scan.hostChange(() => writeFileSync(join(l.repo, "AGENTS.md"), "approved\n"));
			expect(reverted(await run(l, r, "true"))).toEqual([]);
			expect(readFileSync(join(l.repo, "AGENTS.md"), "utf8")).toBe("approved\n");
		},
	);
});

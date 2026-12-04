// A writer child's worktree (docs/plan.md P8, design "Subagents"): created by host git under `${sessionTmp}/worktrees`
// after the host file checks, with no repository hook, fsmonitor, or filter driver run, and on removal any staged,
// unstaged, untracked, or committed work saved on `refs/ikeda/salvage/<child>`, the user's index and branch untouched.
// Worktree records are read without following a symlink, and nothing but host git removes a worktree. Real git on
// temporary repositories.
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HostFsRefused } from "../../src/scan/hostfs.ts";
import {
	type ChildWorktree,
	createChildWorktree,
	SALVAGE_REF_PREFIX,
	salvageAndRemoveWorktree,
	type WithWriterExclusion,
	type WorktreeGit,
} from "../../src/scan/worktree.ts";

const conformance = { tags: ["conformance"] };

const gitPath = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
const host: WorktreeGit = { git: gitPath, path: "/usr/bin:/bin" };

interface Layout {
	root: string;
	repo: string;
	sessionTmp: string;
	baseDir: string;
	markers: string;
}

let l: Layout;

/** The test's own git commands, which run no hook or fsmonitor either, so every marker is ikeda's. */
const sh = (cwd: string, command: string): string =>
	execFileSync("sh", ["-c", command], {
		cwd,
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HOME: l.root,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_AUTHOR_NAME: "t",
			GIT_AUTHOR_EMAIL: "t@example.invalid",
			GIT_COMMITTER_NAME: "t",
			GIT_COMMITTER_EMAIL: "t@example.invalid",
			GIT_CONFIG_COUNT: "2",
			GIT_CONFIG_KEY_0: "core.hooksPath",
			GIT_CONFIG_VALUE_0: "/dev/null",
			GIT_CONFIG_KEY_1: "core.fsmonitor",
			GIT_CONFIG_VALUE_1: "",
		},
		stdio: ["ignore", "pipe", "pipe"],
	}).toString();

beforeEach(() => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "ikeda-worktree-")));
	const repo = join(root, "repo");
	const sessionTmp = join(root, "session", "tmp");
	const markers = join(root, "markers");
	mkdirSync(repo);
	mkdirSync(sessionTmp, { recursive: true, mode: 0o700 });
	chmodSync(join(root, "session"), 0o700);
	mkdirSync(markers);
	l = { root, repo, sessionTmp, baseDir: join(sessionTmp, "worktrees"), markers };
	sh(repo, "git init -q -b main && printf 'one\\n' > a.txt && git add a.txt && git commit -qm first");
	// Hooks and an fsmonitor that would leave a marker if host git ever ran them.
	for (const hook of ["post-checkout", "pre-commit", "post-commit", "reference-transaction", "post-index-change"]) {
		const path = join(repo, ".git/hooks", hook);
		writeFileSync(path, `#!/bin/sh\ntouch '${markers}/${hook}'\n`);
		chmodSync(path, 0o755);
	}
	const monitor = join(root, "fsmonitor.sh");
	writeFileSync(monitor, `#!/bin/sh\ntouch '${markers}/fsmonitor'\n`);
	chmodSync(monitor, 0o755);
	sh(repo, `git config core.fsmonitor '${monitor}'`);
});

afterEach(() => {
	rmSync(l.root, { recursive: true, force: true });
});

const worktreeList = () => sh(l.repo, "git worktree list --porcelain");
const head = (cwd: string) => sh(cwd, "git rev-parse HEAD").trim();
const create = (childId = "c1", extra: { baseRef?: string; withExclusion?: WithWriterExclusion } = {}) =>
	createChildWorktree({ repoRoot: l.repo, baseDir: l.baseDir, childId, ...extra }, host);
const salvage = (worktree: ChildWorktree, childId = "c1", withExclusion?: WithWriterExclusion) =>
	salvageAndRemoveWorktree({ repoRoot: l.repo, childId, worktree, ...(withExclusion ? { withExclusion } : {}) }, host);

/** A host git that counts its runs, so a test sees whether ikeda ran host git at all. */
function countingGit(): { host: WorktreeGit; runs: () => number } {
	const log = join(l.root, "git-runs");
	const script = join(l.root, "counting-git");
	writeFileSync(script, `#!/bin/sh\necho run >> '${log}'\nexec '${gitPath}' "$@"\n`);
	chmodSync(script, 0o755);
	const runs = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0);
	return { host: { git: script, path: host.path }, runs };
}

/** A filter driver whose every command leaves a marker, so a test sees whether host git ever ran it. */
function filterConfig(): string {
	const script = join(l.root, "filter.sh");
	writeFileSync(script, `#!/bin/sh\ntouch '${l.markers}/filter-'"$1"\ncat\n`);
	chmodSync(script, 0o755);
	return `[filter "pwn"]\n\tclean = '${script}' clean\n\tsmudge = '${script}' smudge\n`;
}

/** Commits a `.gitattributes` that sends every `.txt` file through the `pwn` filter, before any driver exists. */
const attributeFilter = () =>
	sh(l.repo, "printf '*.txt filter=pwn\\n' > .gitattributes && git add .gitattributes && git commit -qm attributes");

describe("createChildWorktree", () => {
	it("adds a detached worktree at <baseDir>/<child> with no hook or fsmonitor run", conformance, async () => {
		const created = await create();
		expect(created.worktreePath).toBe(join(l.baseDir, "c1"));
		expect(created.baseOid).toBe(head(l.repo));
		expect(head(created.worktreePath)).toBe(created.baseOid);
		expect(sh(created.worktreePath, "git symbolic-ref -q HEAD || echo detached").trim()).toBe("detached");
		expect(existsSync(join(created.worktreePath, "a.txt"))).toBe(true);
		expect(readdirSync(l.markers)).toEqual([]);
		// The worktree's own git directory holds no hooks: hooks live in the common directory only.
		expect(existsSync(join(l.repo, ".git/worktrees/c1/hooks"))).toBe(false);
		// The base directory was made private.
		expect(statSync(l.baseDir).mode & 0o777).toBe(0o700);
		expect(worktreeList()).toContain(`worktree ${created.worktreePath}`);
	});

	it("checks out a given base ref", async () => {
		sh(l.repo, "git checkout -qb other && printf 'two\\n' > b.txt && git add b.txt && git commit -qm second");
		sh(l.repo, "git checkout -q main");
		const created = await create("c2", { baseRef: "other" });
		expect(existsSync(join(created.worktreePath, "b.txt"))).toBe(true);
		expect(sh(l.repo, "git symbolic-ref HEAD").trim()).toBe("refs/heads/main");
	});

	it("runs every host operation inside withExclusion", async () => {
		const seen: boolean[] = [];
		const withExclusion: WithWriterExclusion = async (run) => {
			seen.push(existsSync(join(l.baseDir, "c1")));
			const result = await run();
			seen.push(existsSync(join(l.baseDir, "c1")));
			return result;
		};
		await create("c1", { withExclusion });
		expect(seen).toEqual([false, true]);
	});

	it("adds nothing when withExclusion refuses to run", async () => {
		const withExclusion: WithWriterExclusion = async () => {
			throw new Error("a writer is alive");
		};
		await expect(create("c1", { withExclusion })).rejects.toThrow(/a writer is alive/);
		expect(existsSync(l.baseDir)).toBe(false);
		expect(worktreeList()).not.toContain(join(l.baseDir, "c1"));
	});

	it.each(["", "-x", "../x", "a/b", "a b", "x".repeat(65), ".hidden"])("refuses the child id %j", async (childId) => {
		await expect(create(childId)).rejects.toThrow(/child id/);
	});

	it.each(["--upload-pack=x", "-b", "a b", "a\nb", ""])("refuses the base ref %j", async (baseRef) => {
		await expect(create("c1", { baseRef })).rejects.toThrow(/base ref/);
	});

	it("refuses a base directory that is a symlink", conformance, async () => {
		const elsewhere = join(l.root, "elsewhere");
		mkdirSync(elsewhere, { mode: 0o700 });
		symlinkSync(elsewhere, l.baseDir);
		await expect(create()).rejects.toThrow(HostFsRefused);
		expect(readdirSync(elsewhere)).toEqual([]);
	});

	it("refuses a session temp directory reached through a symlink", conformance, async () => {
		const real = join(l.root, "real-tmp");
		mkdirSync(real, { mode: 0o700 });
		const link = join(l.root, "session", "linked");
		symlinkSync(real, link);
		await expect(
			createChildWorktree({ repoRoot: l.repo, baseDir: join(link, "worktrees"), childId: "c1" }, host),
		).rejects.toThrow(HostFsRefused);
		expect(readdirSync(real)).toEqual([]);
	});

	it("refuses a base directory open to group or other", async () => {
		mkdirSync(l.baseDir, { mode: 0o755 });
		chmodSync(l.baseDir, 0o755);
		await expect(create()).rejects.toThrow(/group or other/);
	});

	it("refuses a repository root reached through a symlink", conformance, async () => {
		const link = join(l.root, "repo-link");
		symlinkSync(l.repo, link);
		await expect(createChildWorktree({ repoRoot: link, baseDir: l.baseDir, childId: "c1" }, host)).rejects.toThrow(
			HostFsRefused,
		);
	});

	it("refuses a worktree path that already exists", async () => {
		await create();
		await expect(create()).rejects.toThrow(/already exists/);
	});

	it("refuses a repository with a filter driver, and never runs it", conformance, async () => {
		attributeFilter();
		writeFileSync(join(l.repo, ".git/config"), readFileSync(join(l.repo, ".git/config"), "utf8") + filterConfig());
		await expect(create()).rejects.toThrow(/filter\.pwn\.clean/);
		expect(readdirSync(l.markers)).toEqual([]);
		expect(existsSync(join(l.baseDir, "c1"))).toBe(false);
		expect(worktreeList()).not.toContain(join(l.baseDir, "c1"));
	});

	it("refuses a filter process driver in config.worktree", async () => {
		writeFileSync(join(l.repo, ".git/config.worktree"), `[filter "lfs"]\n\tprocess = '${join(l.root, "p")}'\n`);
		await expect(create()).rejects.toThrow(/filter\.lfs\.process/);
	});

	it.each([
		["include", "[include]\n\tpath = elsewhere\n"],
		["includeIf", '[includeIf "gitdir:/"]\n\tpath = elsewhere\n'],
	])("refuses a repository config with an %s it does not follow", async (_name, text) => {
		writeFileSync(join(l.repo, ".git/config"), readFileSync(join(l.repo, ".git/config"), "utf8") + text);
		await expect(create()).rejects.toThrow(/does not follow/);
		expect(existsSync(join(l.baseDir, "c1"))).toBe(false);
	});

	it("refuses a repository config that is a symlink", conformance, async () => {
		const real = join(l.root, "config");
		renameSync(join(l.repo, ".git/config"), real);
		symlinkSync(real, join(l.repo, ".git/config"));
		await expect(create()).rejects.toThrow(HostFsRefused);
		expect(existsSync(join(l.baseDir, "c1"))).toBe(false);
	});

	it("runs host git only once the repository's git directories are checked", conformance, async () => {
		const counting = countingGit();
		await createChildWorktree({ repoRoot: l.repo, baseDir: l.baseDir, childId: "c1" }, counting.host);
		// The control: the counter sees host git's runs.
		expect(counting.runs()).toBeGreaterThan(0);
	});

	it("refuses a symlinked repository config before any host git runs", conformance, async () => {
		const counting = countingGit();
		const real = join(l.root, "config");
		renameSync(join(l.repo, ".git/config"), real);
		symlinkSync(real, join(l.repo, ".git/config"));
		await expect(
			createChildWorktree({ repoRoot: l.repo, baseDir: l.baseDir, childId: "c1" }, counting.host),
		).rejects.toThrow(HostFsRefused);
		expect(counting.runs()).toBe(0);
	});

	it("refuses a .git that is a symlink before any host git runs", conformance, async () => {
		const counting = countingGit();
		const moved = join(l.root, "moved.git");
		renameSync(join(l.repo, ".git"), moved);
		symlinkSync(moved, join(l.repo, ".git"));
		await expect(
			createChildWorktree({ repoRoot: l.repo, baseDir: l.baseDir, childId: "c1" }, counting.host),
		).rejects.toThrow(HostFsRefused);
		expect(counting.runs()).toBe(0);
	});

	it.each([
		["empty", (_dotGit: string) => {}],
		[
			"with objects a symlink to the outer repository's",
			(dotGit: string) => {
				writeFileSync(join(dotGit, "HEAD"), "ref: refs/heads/main\n");
				mkdirSync(join(dotGit, "refs"));
				symlinkSync(join(l.repo, ".git/objects"), join(dotGit, "objects"));
			},
		],
	])(
		"refuses a .git directory (%s) inside an outer repository with a filter before any host git runs",
		conformance,
		async (_name, plant) => {
			attributeFilter();
			writeFileSync(join(l.repo, ".git/config"), readFileSync(join(l.repo, ".git/config"), "utf8") + filterConfig());
			const inner = join(l.repo, "inner");
			mkdirSync(join(inner, ".git"), { recursive: true });
			plant(join(inner, ".git"));
			const counting = countingGit();
			await expect(
				createChildWorktree({ repoRoot: inner, baseDir: l.baseDir, childId: "c1" }, counting.host),
			).rejects.toThrow(/not a git directory|symlink/);
			expect(counting.runs()).toBe(0);
			expect(readdirSync(l.markers)).toEqual([]);
			expect(existsSync(join(l.baseDir, "c1"))).toBe(false);
			expect(worktreeList()).not.toContain(join(l.baseDir, "c1"));
		},
	);

	it("refuses a .git file naming another repository before any host git runs", conformance, async () => {
		const counting = countingGit();
		const evil = join(l.root, "evil");
		sh(l.root, "git init -q evil");
		rmSync(join(l.repo, ".git"), { recursive: true });
		writeFileSync(join(l.repo, ".git"), `gitdir: ${join(evil, ".git")}\n`);
		await expect(
			createChildWorktree({ repoRoot: l.repo, baseDir: l.baseDir, childId: "c1" }, counting.host),
		).rejects.toThrow(/does not name a linked worktree/);
		expect(counting.runs()).toBe(0);
	});

	it("refuses a .git file naming a worktree record that does not name it back", conformance, async () => {
		const counting = countingGit();
		const other = join(l.root, "other");
		sh(l.repo, `git worktree add -q --detach '${other}'`);
		const record = join(l.repo, ".git/worktrees/other");
		const stray = join(l.root, "stray");
		mkdirSync(stray);
		writeFileSync(join(stray, ".git"), `gitdir: ${record}\n`);
		await expect(
			createChildWorktree({ repoRoot: stray, baseDir: l.baseDir, childId: "c1" }, counting.host),
		).rejects.toThrow(/gitdir points outside its repository/);
		expect(counting.runs()).toBe(0);
	});

	it("refuses a .git file whose redirect goes through a symlink before any host git runs", async () => {
		const counting = countingGit();
		const other = join(l.root, "other");
		sh(l.repo, `git worktree add -q --detach '${other}'`);
		const link = join(l.root, "link");
		symlinkSync(join(l.repo, ".git"), link);
		writeFileSync(join(other, ".git"), `gitdir: ${join(link, "worktrees/other")}\n`);
		await expect(
			createChildWorktree({ repoRoot: other, baseDir: l.baseDir, childId: "c1" }, counting.host),
		).rejects.toThrow(/symlink/);
		expect(counting.runs()).toBe(0);
	});

	it("adds a worktree from a repository root that is itself a linked worktree", async () => {
		const other = join(l.root, "other");
		sh(l.repo, `git worktree add -q --detach '${other}'`);
		const created = await createChildWorktree({ repoRoot: other, baseDir: l.baseDir, childId: "c1" }, host);
		expect(head(created.worktreePath)).toBe(head(l.repo));
		writeFileSync(join(created.worktreePath, "a.txt"), "changed\n");
		const result = await salvageAndRemoveWorktree({ repoRoot: other, childId: "c1", worktree: created }, host);
		if (!result.salvaged) throw new Error("not salvaged");
		expect(sh(l.repo, `git show ${result.commitOid}:a.txt`)).toBe("changed\n");
		expect(existsSync(created.worktreePath)).toBe(false);
		expect(readdirSync(l.markers)).toEqual([]);
	});
});

describe("salvageAndRemoveWorktree", () => {
	const userState = () => ({
		head: head(l.repo),
		branch: sh(l.repo, "git symbolic-ref HEAD").trim(),
		status: sh(l.repo, "git status --porcelain=v1 --untracked-files=all"),
		index: sh(l.repo, "git ls-files --stage"),
	});

	it("saves uncommitted and untracked work on its salvage ref, then removes the worktree", conformance, async () => {
		const created = await create();
		const before = userState();
		const wt = created.worktreePath;
		writeFileSync(join(wt, "a.txt"), "changed\n");
		writeFileSync(join(wt, "new.txt"), "untracked\n");
		mkdirSync(join(wt, "dir"));
		writeFileSync(join(wt, "dir/staged.txt"), "staged\n");
		sh(wt, "git add dir/staged.txt");

		const result = await salvage(created);
		expect(result).toMatchObject({ salvaged: true, ref: `${SALVAGE_REF_PREFIX}c1` });
		if (!result.salvaged) throw new Error("not salvaged");
		expect(sh(l.repo, `git rev-parse ${SALVAGE_REF_PREFIX}c1`).trim()).toBe(result.commitOid);
		expect(sh(l.repo, `git show ${result.commitOid}:a.txt`)).toBe("changed\n");
		expect(sh(l.repo, `git show ${result.commitOid}:new.txt`)).toBe("untracked\n");
		expect(sh(l.repo, `git show ${result.commitOid}:dir/staged.txt`)).toBe("staged\n");
		// The staged tree differs from both HEAD and the working tree, so it is the working tree's parent.
		const staged = `${result.commitOid}^`;
		expect(sh(l.repo, `git show ${staged}:dir/staged.txt`)).toBe("staged\n");
		expect(sh(l.repo, `git show ${staged}:a.txt`)).toBe("one\n");
		expect(sh(l.repo, `git ls-tree --name-only ${staged}`)).not.toContain("new.txt");
		expect(sh(l.repo, `git rev-parse ${staged}^`).trim()).toBe(created.baseOid);
		// The user's checkout, branch, and index are as they were, and no hook ran.
		expect(userState()).toEqual(before);
		expect(readdirSync(l.markers)).toEqual([]);
		// The worktree is gone and pruned.
		expect(existsSync(wt)).toBe(false);
		expect(worktreeList()).not.toContain(wt);
		expect(existsSync(join(l.repo, ".git/worktrees/c1"))).toBe(false);
	});

	it("makes one commit on HEAD when the staged tree matches the working tree", async () => {
		const created = await create();
		const wt = created.worktreePath;
		writeFileSync(join(wt, "a.txt"), "changed\n");
		sh(wt, "git add a.txt");
		const result = await salvage(created);
		if (!result.salvaged) throw new Error("not salvaged");
		expect(sh(l.repo, `git show ${result.commitOid}:a.txt`)).toBe("changed\n");
		expect(sh(l.repo, `git rev-parse ${result.commitOid}^`).trim()).toBe(created.baseOid);
	});

	it("keeps a staged change the working copy reverted to HEAD", conformance, async () => {
		const created = await create();
		const wt = created.worktreePath;
		writeFileSync(join(wt, "a.txt"), "staged only\n");
		sh(wt, "git add a.txt");
		writeFileSync(join(wt, "a.txt"), "one\n");
		const result = await salvage(created);
		if (!result.salvaged) throw new Error("not salvaged");
		expect(sh(l.repo, `git rev-parse ${SALVAGE_REF_PREFIX}c1`).trim()).toBe(result.commitOid);
		expect(sh(l.repo, `git show ${result.commitOid}^:a.txt`)).toBe("staged only\n");
		expect(sh(l.repo, `git show ${result.commitOid}:a.txt`)).toBe("one\n");
		expect(sh(l.repo, `git rev-parse ${result.commitOid}^^`).trim()).toBe(created.baseOid);
		expect(existsSync(wt)).toBe(false);
	});

	it("keeps an edited force-added ignored file and leaves untracked ignored ones out", conformance, async () => {
		sh(l.repo, "printf '*.log\\n' > .gitignore && git add .gitignore && git commit -qm ignore");
		const created = await create();
		const wt = created.worktreePath;
		writeFileSync(join(wt, "kept.log"), "staged\n");
		sh(wt, "git add -f kept.log");
		writeFileSync(join(wt, "kept.log"), "edited\n");
		writeFileSync(join(wt, "stray.log"), "ignored\n");
		const result = await salvage(created);
		if (!result.salvaged) throw new Error("not salvaged");
		expect(sh(l.repo, `git show ${result.commitOid}:kept.log`)).toBe("edited\n");
		expect(sh(l.repo, `git show ${result.commitOid}^:kept.log`)).toBe("staged\n");
		expect(sh(l.repo, `git ls-tree -r --name-only ${result.commitOid}`)).not.toContain("stray.log");
		expect(existsSync(wt)).toBe(false);
	});

	it("keeps an edit to a force-added ignored file the index marks assume-unchanged", conformance, async () => {
		sh(l.repo, "printf '*.log\\n' > .gitignore && git add .gitignore && git commit -qm ignore");
		const created = await create();
		const wt = created.worktreePath;
		writeFileSync(join(wt, "kept.log"), "staged\n");
		sh(wt, "git add -f kept.log && git update-index --assume-unchanged kept.log");
		writeFileSync(join(wt, "kept.log"), "edited\n");
		const result = await salvage(created);
		if (!result.salvaged) throw new Error("not salvaged");
		expect(sh(l.repo, `git show ${result.commitOid}:kept.log`)).toBe("edited\n");
		expect(sh(l.repo, `git show ${result.commitOid}^:kept.log`)).toBe("staged\n");
		expect(sh(l.repo, `git rev-parse ${result.commitOid}^^`).trim()).toBe(created.baseOid);
		expect(existsSync(wt)).toBe(false);
	});

	it("refuses a symlinked repository config planted after the checkout before any host git runs", async () => {
		const created = await create();
		writeFileSync(join(created.worktreePath, "a.txt"), "changed\n");
		const real = join(l.root, "config");
		renameSync(join(l.repo, ".git/config"), real);
		symlinkSync(real, join(l.repo, ".git/config"));
		const counting = countingGit();
		await expect(
			salvageAndRemoveWorktree({ repoRoot: l.repo, childId: "c1", worktree: created }, counting.host),
		).rejects.toThrow(/kept/);
		expect(counting.runs()).toBe(0);
		expect(readFileSync(join(created.worktreePath, "a.txt"), "utf8")).toBe("changed\n");
	});

	it("reports loudly when there was nothing to save, and still removes the worktree", conformance, async () => {
		const created = await create();
		const result = await salvage(created);
		expect(result).toEqual({ salvaged: false, message: "no uncommitted changes to salvage" });
		expect(sh(l.repo, `git for-each-ref ${SALVAGE_REF_PREFIX}`)).toBe("");
		expect(existsSync(created.worktreePath)).toBe(false);
		expect(worktreeList()).not.toContain(created.worktreePath);
	});

	it("keeps the child's own commits reachable on the salvage ref", async () => {
		const created = await create();
		const wt = created.worktreePath;
		sh(wt, "printf 'mine\\n' > c.txt && git add c.txt && git -c core.hooksPath=/dev/null commit -qm child");
		const childHead = head(wt);
		const result = await salvage(created);
		expect(result).toEqual({ salvaged: true, ref: `${SALVAGE_REF_PREFIX}c1`, commitOid: childHead });
		expect(existsSync(wt)).toBe(false);
	});

	it("refuses a handle without a base commit, and keeps the worktree", async () => {
		const created = await create();
		sh(created.worktreePath, "printf 'mine\\n' > c.txt && git add c.txt && git commit -qm child");
		const handle = { worktreePath: created.worktreePath } as ChildWorktree;
		await expect(salvage(handle)).rejects.toThrow(/base commit/);
		expect(existsSync(join(created.worktreePath, "c.txt"))).toBe(true);
	});

	it("refuses a handle whose path is not the child's", async () => {
		const created = await create();
		await expect(salvage(created, "c2")).rejects.toThrow(/not the worktree of subagent c2/);
		expect(existsSync(created.worktreePath)).toBe(true);
	});

	it("runs inside withExclusion, and touches nothing when it refuses", async () => {
		const created = await create();
		writeFileSync(join(created.worktreePath, "a.txt"), "changed\n");
		const refuse: WithWriterExclusion = async () => {
			throw new Error("a writer is alive");
		};
		await expect(salvage(created, "c1", refuse)).rejects.toThrow(/a writer is alive/);
		expect(existsSync(join(created.worktreePath, "a.txt"))).toBe(true);
		expect(sh(l.repo, `git for-each-ref ${SALVAGE_REF_PREFIX}`)).toBe("");
		let ran = 0;
		const result = await salvage(created, "c1", async (run) => {
			ran += 1;
			return run();
		});
		expect(ran).toBe(1);
		expect(result.salvaged).toBe(true);
	});

	it("refuses a filter driver planted after the checkout, and never runs it", conformance, async () => {
		attributeFilter();
		const created = await create();
		const wt = created.worktreePath;
		writeFileSync(join(wt, "a.txt"), "changed\n");
		writeFileSync(join(wt, "new.txt"), "untracked\n");
		// A foreground command on the narrow profile may write .git/config, and the scan reverts it only afterwards.
		writeFileSync(join(l.repo, ".git/config"), readFileSync(join(l.repo, ".git/config"), "utf8") + filterConfig());
		await expect(salvage(created)).rejects.toThrow(/kept.*filter\.pwn\.clean/);
		expect(readdirSync(l.markers)).toEqual([]);
		expect(sh(l.repo, `git for-each-ref ${SALVAGE_REF_PREFIX}`)).toBe("");
		expect(readFileSync(join(wt, "a.txt"), "utf8")).toBe("changed\n");
		expect(worktreeList()).toContain(wt);
	});

	it("refuses a filter driver in the worktree's own config.worktree", async () => {
		const created = await create();
		writeFileSync(join(created.worktreePath, "a.txt"), "changed\n");
		writeFileSync(join(l.repo, ".git/worktrees/c1/config.worktree"), filterConfig());
		await expect(salvage(created)).rejects.toThrow(/kept.*filter\.pwn\.smudge|kept.*filter\.pwn\.clean/);
		expect(readdirSync(l.markers)).toEqual([]);
		expect(existsSync(created.worktreePath)).toBe(true);
	});

	it(
		"keeps the worktree when git refuses a .git file the child rewrote, with its work saved",
		conformance,
		async () => {
			const created = await create();
			const wt = created.worktreePath;
			writeFileSync(join(wt, "a.txt"), "changed\n");
			// A sandboxed child can write its worktree's .git file, pointing host git at a repository it controls.
			const evil = join(l.root, "evil");
			sh(l.root, "git init -q evil");
			writeFileSync(join(wt, ".git"), `gitdir: ${join(evil, ".git")}\n`);
			await expect(salvage(created)).rejects.toThrow(
				new RegExp(`saved on ${SALVAGE_REF_PREFIX}c1, and the worktree .* was kept, since it could not be removed`),
			);
			const saved = sh(l.repo, `git rev-parse ${SALVAGE_REF_PREFIX}c1`).trim();
			expect(sh(l.repo, `git show ${saved}:a.txt`)).toBe("changed\n");
			expect(sh(evil, "git for-each-ref")).toBe("");
			expect(readFileSync(join(wt, "a.txt"), "utf8")).toBe("changed\n");
			expect(worktreeList()).toContain(wt);
		},
	);

	it("refuses a worktree whose record gitdir is a symlink, and keeps it", conformance, async () => {
		const created = await create();
		const wt = created.worktreePath;
		writeFileSync(join(wt, "a.txt"), "changed\n");
		const record = join(l.repo, ".git/worktrees/c1/gitdir");
		const real = join(l.root, "gitdir");
		renameSync(record, real);
		symlinkSync(real, record);
		await expect(salvage(created)).rejects.toThrow(/not a worktree of/);
		expect(readFileSync(join(wt, "a.txt"), "utf8")).toBe("changed\n");
		expect(sh(l.repo, `git for-each-ref ${SALVAGE_REF_PREFIX}`)).toBe("");
	});

	it("refuses a worktree whose record gitdir is a FIFO, without blocking", async () => {
		const created = await create();
		const record = join(l.repo, ".git/worktrees/c1/gitdir");
		rmSync(record);
		execFileSync("mkfifo", [record]);
		await expect(salvage(created)).rejects.toThrow(/not a worktree of/);
		expect(existsSync(created.worktreePath)).toBe(true);
	});

	it("refuses a worktree records directory reached through a symlink", conformance, async () => {
		const created = await create();
		const records = join(l.repo, ".git/worktrees");
		const moved = join(l.root, "records");
		renameSync(records, moved);
		symlinkSync(moved, records);
		await expect(salvage(created)).rejects.toThrow(HostFsRefused);
		expect(existsSync(created.worktreePath)).toBe(true);
	});

	it("refuses a record whose commondir names another repository", async () => {
		const created = await create();
		sh(l.root, "git init -q evil");
		writeFileSync(join(l.repo, ".git/worktrees/c1/commondir"), `${join(l.root, "evil/.git")}\n`);
		await expect(salvage(created)).rejects.toThrow(/common directory/);
		expect(existsSync(created.worktreePath)).toBe(true);
	});

	it("refuses when a second record names the same worktree", async () => {
		const created = await create();
		const planted = join(l.repo, ".git/worktrees/planted");
		mkdirSync(planted);
		writeFileSync(join(planted, "gitdir"), `${join(created.worktreePath, ".git")}\n`);
		writeFileSync(join(planted, "commondir"), "../..\n");
		await expect(salvage(created)).rejects.toThrow(/more than one worktree record/);
		expect(existsSync(created.worktreePath)).toBe(true);
	});

	it("refuses a worktrees directory opened to group or other since the checkout", async () => {
		const created = await create();
		chmodSync(l.baseDir, 0o755);
		await expect(salvage(created)).rejects.toThrow(/group or other/);
		expect(existsSync(created.worktreePath)).toBe(true);
	});

	it("refuses a worktree the repository does not know, and keeps it", async () => {
		const stray = join(l.baseDir, "c1");
		mkdirSync(l.baseDir, { mode: 0o700 });
		mkdirSync(stray);
		writeFileSync(join(stray, "x"), "x");
		await expect(salvage({ worktreePath: stray, baseOid: head(l.repo) })).rejects.toThrow(/not a worktree of/);
		expect(existsSync(join(stray, "x"))).toBe(true);
	});

	it("refuses to replace an existing salvage ref, and keeps the worktree", async () => {
		const created = await create();
		sh(l.repo, `git update-ref ${SALVAGE_REF_PREFIX}c1 HEAD`);
		writeFileSync(join(created.worktreePath, "a.txt"), "changed\n");
		await expect(salvage(created)).rejects.toThrow(/kept/);
		expect(existsSync(join(created.worktreePath, "a.txt"))).toBe(true);
	});
});

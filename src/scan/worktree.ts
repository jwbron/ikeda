// A writer child's worktree (docs/plan.md P8, design "Subagents"), made and removed by host git.
//
// Both entry points are async only so that the caller's writer exclusion can wrap them: `withExclusion` (for example
// `(run) => lock.exclusive(run)` with `sandbox/escalate.ts` `ExclusivityLock`) runs every host check and host git call
// of one operation while no sandboxed process that can write `${sessionTmp}` or the repository's git directory is
// alive. Without it, the caller must already hold that exclusion. The checks below are first checks against a writer
// that swaps a path component while host git runs, not a guarantee, so the exclusion is what makes them hold.
//
// `createChildWorktree` adds a detached worktree at `<baseDir>/<childId>`, where `baseDir` is `${sessionTmp}/worktrees`,
// after `scan/hostfs.ts` checks: the repository root and the base directory's parent are reached from `/` without a
// symlink, and the base directory is made (mode 0700) or found private (owned by this user, no group or other bit).
// Before any host git runs, the repository's git directories are found from the file system, never from git
// (`resolveGitDirs`): its `.git` is a directory, or a regular file naming a linked worktree's git directory
// (`<common>/worktrees/<name>`), each redirect (`.git`, `commondir`, and the record's `gitdir`, which must name the
// root's `.git` back) read with bounded no-follow reads and walked by `paths/gitdirs.ts` `verifyGitRedirect`, so no
// symlink and no other repository is followed. Each must hold a git directory's layout with no symlink (`HEAD` a
// regular file, and in the common directory `objects` and `refs` real directories), since git takes a directory without
// it for no repository and looks for one further up. Anything else (a symlink, a submodule's `.git` file, a main `.git`
// directory holding a `commondir`, a `.git` directory without that layout) refuses.
// Every host git call names the checked directories itself (`GIT_DIR`, `GIT_COMMON_DIR`, and `GIT_WORK_TREE`), so git
// never looks for a repository on its own and cannot reach one that was not checked.
// Every host git call carries `HOST_GIT_OPTIONS` and runs with `hostGitEnv` (`scan/git-host.ts`), so no repository hook
// (`post-checkout` and `reference-transaction` included) or fsmonitor runs and no transport is reachable. A filter
// driver is the other command a checkout or an `add` runs, so before either, the config files host git reads there
// (`config` and `config.worktree` of the common directory, and the `config.worktree` of the git directory in use) are
// read with bounded no-follow reads (`hostfs.ts` `safeReadFile`) and parsed (`git/config-allow.ts` `parseGitConfig`),
// and any `filter.<name>.clean`, `smudge`, or `process`, any include ikeda does not follow, or a file that does not
// parse refuses the operation. A linked worktree gets no hooks directory of its own: its git directory
// (`<common>/worktrees/<name>`) holds HEAD, its index, and its records only.
//
// `salvageAndRemoveWorktree` takes the `ChildWorktree` that `createChildWorktree` returned and never commits on the
// child's or the user's branch. It finds the worktree's git directory from the repository's own records
// (`<common>/worktrees/*/gitdir`), never from the worktree's `.git` file, which the sandboxed child can rewrite to point
// host git at a repository it controls. Each record is read with bounded no-follow reads of regular files only, a record
// that is a symlink or holds anything else is skipped, more than one record naming the worktree refuses, and the
// record's `commondir` must name the repository's common directory (`verifyGitRedirect`). Host git then reads the
// worktree through an explicit `GIT_DIR`, `GIT_COMMON_DIR`, and `GIT_WORK_TREE` and takes two snapshots, never writing
// the worktree's own index. Before any host git runs, that index is read with a bounded no-follow read and must carry
// git's index signature. The staged snapshot is `write-tree` of a temporary copy of it (`GIT_INDEX_FILE`), or HEAD's
// tree when there is no index. The working-tree one starts a second temporary index from the staged tree alone
// (`read-tree`), so no flag of the worktree's index (`assume-unchanged`, `skip-worktree`) hides a file's changes, adds
// everything (`add --all`, untracked files included and ignored ones left out, while a file the staged tree holds stays
// tracked, a force-added ignored one included), and writes a tree. A staged tree that differs from both HEAD's and the
// working tree's becomes a commit whose
// parent is HEAD, and a working tree that differs from what is below it becomes a commit on top, so staged, unstaged,
// and untracked work all survive. The last commit goes on `refs/ikeda/salvage/<childId>`. Commits the child made itself
// (HEAD past `baseOid`) are kept the same way, with the ref at HEAD when nothing else changed. With nothing to keep,
// the result says so. The ref is only created, never replaced. Then `worktree remove --force` removes the worktree and
// `worktree prune` its records. Nothing else removes it: when git refuses (as it does for a rewritten `.git` file),
// the worktree is kept and the error says where its work was saved. A salvage that fails keeps the worktree too, so no
// work is lost, and throws naming it.
import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { posix } from "node:path";
import { isIncludeDirective, MAX_CONFIG_BYTES, parseGitConfig } from "../git/config-allow.ts";
import { verifyGitRedirect } from "../paths/gitdirs.ts";
import type { EntryType } from "../paths/index.ts";
import { HOST_GIT_OPTIONS, hostGitEnv } from "./git-host.ts";
import { checkPrivateRealDir, checkRealDir, HostFsRefused, safeMakeDir, safeReadFile } from "./hostfs.ts";

/** Where a child's salvaged work goes: `refs/ikeda/salvage/<childId>`. */
export const SALVAGE_REF_PREFIX = "refs/ikeda/salvage/";
/** The longest one host git call of a worktree may take. */
export const WORKTREE_GIT_TIMEOUT_MS = 120_000;
/** The result's message when the worktree held nothing to save. */
export const NOTHING_TO_SALVAGE = "no uncommitted changes to salvage";
/** The largest worktree record file (`gitdir`, `commondir`) or `.git` file read. */
export const MAX_WORKTREE_RECORD_BYTES = 4096;
/** The largest worktree index copied for the staged snapshot. */
export const MAX_SALVAGE_INDEX_BYTES = 256 * 1024 * 1024;

/** The trusted host git (`scan/git-broker-worker.ts` `findTrustedGit`) and the PATH it runs with. */
export interface WorktreeGit {
	git: string;
	path: string;
}

/**
 * Runs `run` while the caller holds writer exclusion: no sandboxed process that can write `${sessionTmp}` or the
 * repository's git directory is alive until it settles.
 */
export type WithWriterExclusion = <T>(run: () => Promise<T>) => Promise<T>;

const CHILD_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** A revision with no leading `-`, so git never reads it as an option, and no space or control character. */
const BASE_REF = /^[A-Za-z0-9_][A-Za-z0-9._/@{}^~+-]{0,254}$/;
const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
/** The first bytes of every git index file. */
const INDEX_SIGNATURE = Buffer.from("DIRC");
/** The filter driver keys whose value host git runs as a command. */
const FILTER_COMMAND_KEYS = new Set(["clean", "smudge", "process"]);
const SALVAGE_IDENTITY = {
	GIT_AUTHOR_NAME: "ikeda",
	GIT_AUTHOR_EMAIL: "ikeda@localhost",
	GIT_COMMITTER_NAME: "ikeda",
	GIT_COMMITTER_EMAIL: "ikeda@localhost",
};

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const isNoEntry = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
const withoutExclusion: WithWriterExclusion = (run) => run();

/** Runs host git with `HOST_GIT_OPTIONS` and `hostGitEnv` plus `env`, from `/`, and returns stdout. */
function runGit(host: WorktreeGit, args: readonly string[], env: Record<string, string> = {}): string {
	try {
		return execFileSync(host.git, [...HOST_GIT_OPTIONS, ...args], {
			cwd: "/",
			env: { ...hostGitEnv(host.path), ...env },
			stdio: ["ignore", "pipe", "pipe"],
			timeout: WORKTREE_GIT_TIMEOUT_MS,
			maxBuffer: 16 * 1024 * 1024,
		}).toString("utf8");
	} catch (error) {
		const stderr = (error as { stderr?: Buffer }).stderr?.toString("utf8").trim().slice(0, 500);
		const command = args.filter((arg) => !arg.startsWith("/")).slice(0, 3);
		throw new Error(`git ${command.join(" ")} failed${stderr ? `: ${stderr}` : ""}`);
	}
}

function checkChildId(childId: string): void {
	if (!CHILD_ID.test(childId)) throw new Error(`${JSON.stringify(childId)} is not a child id`);
}

const exists = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/**
 * The text of the regular file `relPath` below the canonical directory `dir`, or undefined when it is absent. Read by
 * `safeReadFile`: no symlink anywhere on the way, nothing but a regular file of one link, at most `maxBytes`.
 */
function readHostFile(dir: string, relPath: string, maxBytes: number): string | undefined {
	return readHostBytes(dir, relPath, maxBytes)?.toString("utf8");
}

/** As `readHostFile`, the bytes. */
function readHostBytes(dir: string, relPath: string, maxBytes: number): Buffer | undefined {
	try {
		return safeReadFile(dir, relPath, { maxBytes });
	} catch (error) {
		if (isNoEntry(error)) return undefined;
		throw error;
	}
}

/** A node lstat type, throwing ENOENT as `verifyGitRedirect` expects. */
function lstatType(path: string): EntryType {
	const stat = lstatSync(path);
	if (stat.isDirectory()) return "dir";
	if (stat.isSymbolicLink()) return "symlink";
	if (stat.isFile()) return "file";
	return "other";
}

/** The redirect file `name` in the canonical directory `dir`, read without following a symlink, or undefined. */
const readRedirect = (dir: string, name: string): string | undefined =>
	readHostFile(dir, name, MAX_WORKTREE_RECORD_BYTES);

/** A repository's git directory (the one its root uses) and its common directory, both canonical. */
interface RepositoryGitDirs {
	gitDir: string;
	common: string;
}

/**
 * The environment that names the checked git directories and the work tree to host git, so it never looks for a
 * repository on its own.
 */
const gitDirEnv = (dirs: RepositoryGitDirs, workTree: string): Record<string, string> => ({
	GIT_DIR: dirs.gitDir,
	GIT_COMMON_DIR: dirs.common,
	GIT_WORK_TREE: workTree,
});

/**
 * Refuses the git directory `dir` unless it holds `HEAD` as a regular file and, when it is a common directory, `objects`
 * and `refs` as directories reached without a symlink. Without them git takes `dir` for no repository.
 */
function checkGitLayout(dir: string, isCommon: boolean): void {
	if (lstatSync(posix.join(dir, "HEAD"), { throwIfNoEntry: false })?.isFile() !== true)
		throw new HostFsRefused(`${dir} holds no HEAD file, so it is not a git directory`);
	if (!isCommon) return;
	for (const name of ["objects", "refs"]) {
		const path = posix.join(dir, name);
		if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory() !== true)
			throw new HostFsRefused(`${dir} holds no ${name} directory, so it is not a git directory`);
		checkRealDir(path, `the git directory's ${name}`);
	}
}

/**
 * The git directories of the canonical repository root `repoRoot`, from the file system alone (see the header). Throws
 * when they cannot be found that way, before any host git runs.
 */
function resolveGitDirs(repoRoot: string): RepositoryGitDirs {
	const dotGit = posix.join(repoRoot, ".git");
	const type = lstatSync(dotGit, { throwIfNoEntry: false });
	if (type === undefined) throw new Error(`${repoRoot} is not the root of a git repository`);
	if (type.isDirectory()) {
		if (exists(posix.join(dotGit, "commondir")))
			throw new HostFsRefused(`the git directory ${dotGit} holds a commondir, which a repository's own does not`);
		checkRealDir(dotGit, "the repository's git directory");
		checkGitLayout(dotGit, true);
		return { gitDir: dotGit, common: dotGit };
	}
	if (!type.isFile()) throw new HostFsRefused(`${dotGit} is neither a directory nor a regular file`);
	const fs = { lstatType };
	const gitDir = verifyGitRedirect("dotgit", dotGit, readRedirect(repoRoot, ".git") ?? "", ["/"], fs);
	checkRealDir(gitDir, "the repository's git directory");
	const commondir = readRedirect(gitDir, "commondir");
	if (commondir === undefined) throw new HostFsRefused(`${dotGit} does not name a linked worktree's git directory`);
	const common = verifyGitRedirect("commondir", posix.join(gitDir, "commondir"), commondir, ["/"], fs);
	if (posix.dirname(gitDir) !== posix.join(common, "worktrees"))
		throw new HostFsRefused(`${gitDir} is not a worktree record of ${common}`);
	checkRealDir(common, "the repository's git directory");
	const back = readRedirect(gitDir, "gitdir");
	if (back === undefined || verifyGitRedirect("gitdir", posix.join(gitDir, "gitdir"), back, [repoRoot], fs) !== dotGit)
		throw new HostFsRefused(`the worktree record ${gitDir} does not name ${dotGit} back`);
	checkGitLayout(gitDir, false);
	checkGitLayout(common, true);
	return { gitDir, common };
}

/** The repository config files host git reads with the git directory `gitDir` (see the header). */
const configFilesOf = (common: string, gitDir: string): string[] => [
	...new Set([
		posix.join(common, "config"),
		posix.join(common, "config.worktree"),
		posix.join(gitDir, "config.worktree"),
	]),
];

/**
 * Refuses when a config file host git reads sets a filter driver command (`filter.<name>.clean`, `smudge`, or
 * `process`), holds an include ikeda does not follow, does not parse, or cannot be read without following a symlink.
 */
function refuseFilterCommands(files: readonly string[]): void {
	for (const file of files) {
		const text = readHostFile(posix.dirname(file), posix.basename(file), MAX_CONFIG_BYTES);
		if (text === undefined) continue;
		for (const entry of parseGitConfig(text)) {
			if (isIncludeDirective(entry))
				throw new Error(`the git config ${file} holds the include ${entry.name}, which ikeda does not follow`);
			if (entry.section === "filter" && entry.subsection !== undefined && FILTER_COMMAND_KEYS.has(entry.key))
				throw new Error(`the git config ${file} sets ${entry.name}, a command host git would run`);
		}
	}
}

export interface ChildWorktree {
	worktreePath: string;
	/** The commit the worktree was checked out at. */
	baseOid: string;
}

function createWorktree(
	input: { repoRoot: string; baseDir: string; childId: string; baseRef: string },
	host: WorktreeGit,
): ChildWorktree {
	const { repoRoot, baseDir, childId, baseRef } = input;
	checkRealDir(repoRoot, "the repository root");
	safeMakeDir(posix.dirname(baseDir), posix.basename(baseDir), 0o700);
	checkPrivateRealDir(baseDir, "the worktrees directory");
	const worktreePath = posix.join(baseDir, childId);
	if (exists(worktreePath)) throw new HostFsRefused(`the worktree ${worktreePath} already exists`);
	const dirs = resolveGitDirs(repoRoot);
	refuseFilterCommands(configFilesOf(dirs.common, dirs.gitDir));
	const env = gitDirEnv(dirs, repoRoot);
	const baseOid = runGit(host, ["-C", repoRoot, "rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`], env).trim();
	if (!OID.test(baseOid)) throw new Error(`the base ref ${baseRef} did not resolve to a commit`);
	runGit(host, ["-C", repoRoot, "worktree", "add", "--quiet", "--detach", worktreePath, baseOid], env);
	checkRealDir(worktreePath, "the child's worktree");
	return { worktreePath, baseOid };
}

/**
 * Adds a detached worktree for `childId` under `baseDir` (see the header), under `withExclusion` when given. Rejects
 * on any check that fails.
 */
export async function createChildWorktree(
	input: { repoRoot: string; baseDir: string; childId: string; baseRef?: string; withExclusion?: WithWriterExclusion },
	host: WorktreeGit,
): Promise<ChildWorktree> {
	const { repoRoot, baseDir, childId, baseRef = "HEAD", withExclusion = withoutExclusion } = input;
	checkChildId(childId);
	if (!BASE_REF.test(baseRef)) throw new Error(`${JSON.stringify(baseRef)} is not a base ref`);
	if (!baseDir.startsWith("/") || baseDir === "/")
		throw new HostFsRefused(`the worktrees directory ${baseDir} is not absolute`);
	return withExclusion(async () => createWorktree({ repoRoot, baseDir, childId, baseRef }, host));
}

/** A worktree's git directory and the common directory its `commondir` names. */
type WorktreeRecord = RepositoryGitDirs;

/**
 * The worktree's git directory, from the records of the repository at `repoRoot` with the common directory `common`
 * (see the header). Throws when no record or more than one names `worktreePath`, when the record's `commondir` names
 * another common directory, or when the record does not hold a git directory's layout.
 */
function findWorktreeRecord(repoRoot: string, common: string, worktreePath: string): WorktreeRecord {
	const records = posix.join(common, "worktrees");
	const expected = posix.join(worktreePath, ".git");
	const found: string[] = [];
	if (exists(records)) {
		checkRealDir(records, "the worktree records directory");
		// The listing only names candidates: each read below walks from `/` again.
		for (const name of readdirSync(records)) {
			let gitdir: string | undefined;
			try {
				gitdir = readHostFile(records, `${name}/gitdir`, MAX_WORKTREE_RECORD_BYTES);
			} catch {
				// A record that is a symlink, or holds anything but a regular file, is not one git made.
				continue;
			}
			// Compared as written: the record only has to name the worktree, whose `.git` the child may have replaced.
			if (gitdir !== undefined && posix.resolve(records, name, gitdir.trim()) === expected) found.push(name);
		}
	}
	const [name, ...more] = found;
	if (name === undefined) throw new Error(`${worktreePath} is not a worktree of ${repoRoot}`);
	if (more.length > 0) throw new Error(`more than one worktree record of ${repoRoot} names ${worktreePath}`);
	const gitDir = posix.join(records, name);
	const commondir = readRedirect(gitDir, "commondir");
	let named: string | undefined;
	try {
		named =
			commondir === undefined
				? undefined
				: verifyGitRedirect("commondir", posix.join(gitDir, "commondir"), commondir, [common], { lstatType });
	} catch {
		named = undefined;
	}
	if (named !== common)
		throw new Error(`the worktree record ${gitDir} does not name ${common} as its common directory`);
	checkGitLayout(gitDir, false);
	return { gitDir, common };
}

export type SalvageResult =
	| { salvaged: true; ref: string; commitOid: string }
	| { salvaged: false; message: typeof NOTHING_TO_SALVAGE };

/** Saves the worktree's staged, unstaged, untracked, and committed work on its salvage ref (see the header). */
function salvage(
	host: WorktreeGit,
	input: { repoRoot: string; childId: string; worktree: ChildWorktree },
	repo: RepositoryGitDirs,
	record: WorktreeRecord,
): SalvageResult {
	const { repoRoot, childId } = input;
	const { worktreePath, baseOid } = input.worktree;
	checkRealDir(worktreePath, "the child's worktree");
	refuseFilterCommands(configFilesOf(record.common, record.gitDir));
	const index = readHostBytes(record.gitDir, "index", MAX_SALVAGE_INDEX_BYTES);
	if (index !== undefined && !index.subarray(0, INDEX_SIGNATURE.length).equals(INDEX_SIGNATURE))
		throw new Error(`${posix.join(record.gitDir, "index")} is not a git index`);
	const scratch = mkdtempSync(posix.join(tmpdir(), "ikeda-salvage-"));
	try {
		const env = gitDirEnv(record, worktreePath);
		const stagedIndex = { GIT_INDEX_FILE: posix.join(scratch, "staged-index") };
		const workingIndex = { GIT_INDEX_FILE: posix.join(scratch, "working-index") };
		const git = (args: readonly string[], extra: Record<string, string> = {}) =>
			runGit(host, ["-C", worktreePath, ...args], { ...env, ...extra }).trim();
		const commit = (tree: string, parent: string, what: string): string => {
			const oid = git(
				["commit-tree", tree, "-p", parent, "-m", `ikeda salvage: the ${what} work of subagent ${childId}`],
				SALVAGE_IDENTITY,
			);
			if (!OID.test(oid)) throw new Error("git did not name the salvage commit");
			return oid;
		};
		const head = git(["rev-parse", "--verify", "HEAD^{commit}"]);
		if (!OID.test(head)) throw new Error("git did not name the worktree's HEAD");
		const headTree = git(["rev-parse", `${head}^{tree}`]);
		// With no index, nothing is staged: the staged snapshot is HEAD's tree.
		let stagedTree = headTree;
		if (index !== undefined) {
			writeFileSync(stagedIndex.GIT_INDEX_FILE, index, { flag: "wx", mode: 0o600 });
			stagedTree = git(["write-tree"], stagedIndex);
		}
		if (!OID.test(stagedTree)) throw new Error("git did not name the staged tree");
		// A fresh index from the staged tree carries none of the worktree index's flags, so `add` sees every change.
		git(["read-tree", stagedTree], workingIndex);
		git(["add", "--all", "--", ":/"], workingIndex);
		const workingTree = git(["write-tree"], workingIndex);
		let tip = head;
		let tipTree = headTree;
		if (stagedTree !== headTree && stagedTree !== workingTree) {
			tip = commit(stagedTree, tip, "staged");
			tipTree = stagedTree;
		}
		if (workingTree !== tipTree) tip = commit(workingTree, tip, "uncommitted");
		if (tip === baseOid) return { salvaged: false, message: NOTHING_TO_SALVAGE };
		const ref = `${SALVAGE_REF_PREFIX}${childId}`;
		// The empty old value creates the ref only when it does not exist yet.
		runGit(host, ["-C", repoRoot, "update-ref", "-m", "ikeda salvage", ref, tip, ""], gitDirEnv(repo, repoRoot));
		return { salvaged: true, ref, commitOid: tip };
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

/** Removes the worktree and its records with host git only. Throws, keeping the worktree, when git refuses. */
function removeWorktree(host: WorktreeGit, repoRoot: string, repo: RepositoryGitDirs, worktreePath: string): void {
	checkPrivateRealDir(posix.dirname(worktreePath), "the worktrees directory");
	checkRealDir(worktreePath, "the child's worktree");
	const env = gitDirEnv(repo, repoRoot);
	runGit(host, ["-C", repoRoot, "worktree", "remove", "--force", worktreePath], env);
	runGit(host, ["-C", repoRoot, "worktree", "prune"], env);
	if (exists(worktreePath)) throw new Error(`git left ${worktreePath} in place`);
}

function salvageAndRemove(
	input: { repoRoot: string; childId: string; worktree: ChildWorktree },
	host: WorktreeGit,
): SalvageResult {
	const { repoRoot, childId, worktree } = input;
	checkRealDir(repoRoot, "the repository root");
	checkPrivateRealDir(posix.dirname(worktree.worktreePath), "the worktrees directory");
	const repo = resolveGitDirs(repoRoot);
	const record = findWorktreeRecord(repoRoot, repo.common, worktree.worktreePath);
	let result: SalvageResult;
	try {
		result = salvage(host, input, repo, record);
	} catch (error) {
		throw new Error(
			`the worktree ${worktree.worktreePath} was kept, since its work could not be salvaged: ${message(error)}`,
		);
	}
	try {
		removeWorktree(host, repoRoot, repo, worktree.worktreePath);
	} catch (error) {
		const saved = result.salvaged ? `the work of subagent ${childId} was saved on ${result.ref}, and ` : "";
		throw new Error(
			`${saved}the worktree ${worktree.worktreePath} was kept, since it could not be removed: ${message(error)}`,
		);
	}
	return result;
}

/**
 * Saves the child's work on `refs/ikeda/salvage/<childId>` when there is any, then removes the worktree, under
 * `withExclusion` when given. `worktree` is what `createChildWorktree` returned for `childId`. A salvage or a removal
 * that fails keeps the worktree and rejects.
 */
export async function salvageAndRemoveWorktree(
	input: { repoRoot: string; childId: string; worktree: ChildWorktree; withExclusion?: WithWriterExclusion },
	host: WorktreeGit,
): Promise<SalvageResult> {
	const { repoRoot, childId, worktree, withExclusion = withoutExclusion } = input;
	checkChildId(childId);
	if (!OID.test(worktree.baseOid)) throw new Error(`${JSON.stringify(worktree.baseOid)} is not a base commit`);
	const { worktreePath } = worktree;
	if (!worktreePath.startsWith("/") || posix.join(posix.dirname(worktreePath), childId) !== worktreePath)
		throw new HostFsRefused(`${worktree.worktreePath} is not the worktree of subagent ${childId}`);
	return withExclusion(async () => salvageAndRemove({ repoRoot, childId, worktree }, host));
}

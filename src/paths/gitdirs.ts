// Git directories and the at-any-depth protected write names (docs/plan.md P3a `paths/gitdirs.ts`, design "Protected
// paths and the post-command scan"). A git directory is recognized by structure, never by name, so `.git`, a
// submodule's `.git/modules/<name>`, a bare repository, a linked worktree's `.git/worktrees/<name>`, and the dotfiles
// repository all count: a repository holds `HEAD`, `objects`, and `refs`, and a linked worktree's git directory holds
// `HEAD` and `commondir` (it shares its repository's objects).
//
// The protected names inside a git directory are those of `GIT_DIR_NAMES`, `GIT_WORKTREE_NAMES`, and `GIT_MODULE_NAMES`
// in `lists.ts`. In working trees they are `WORKING_TREE_NAMES` at any depth (anything inside one too), a `.git` that is
// not a directory (it redirects a git directory), and the directory the effective `core.hooksPath` names. On a
// case-insensitive volume (macos's default APFS) every name matches in any case, which only protects more. The
// comparison of a redirect's target with its repository stays exact-case, since folding there would widen what passes.
//
// A redirect file (`.git`, `commondir`, a worktree's `gitdir`) is checked against the file system by
// `verifyGitRedirect`, which walks the path as written from `/` without following any symlink, so neither a symlink in
// the target nor a `..` after one can leave the repository. `checkRedirectLexical` is a pre-check on the text only.
//
// The effective `core.hooksPath` refuses a repository config holding an include, which ikeda does not follow there.
// The system and global configs are read with every include followed, each path resolved one component at a time as
// the kernel does when git opens it, never folded first (`trustedHooksPathValues`), and since an
// `includeIf` condition is not evaluated, each value they set counts when the repository sets none. A relative
// value names two directories: the working tree's root, where most hooks run, and the git directory, where
// receive-side hooks run, and the caller protects both. Each is given twice: folded lexically, and resolved on the file
// system one component at a time from `/`, following each symlink and taking a `..` after one from its target, as the
// kernel does when git runs a hook, so a symlinked hooks directory protects its real target too.
//
// `findGitDirs` walks its root from `/` with `lstat` first and refuses a symlink anywhere in it, so the root must be
// canonical.
//
// Pure apart from the injected file system: the scan reads the files and passes their text. Only ENOENT reads as
// absence, and any other file system error propagates, so the caller fails closed.
import { posix } from "node:path";
import { isIncludeDirective, parseGitConfig } from "../git/config-allow.ts";
import type { EntryType } from "./index.ts";
import {
	GIT_DIR_NAMES,
	GIT_MODULE_NAMES,
	GIT_WORKTREE_NAMES,
	PRUNED_DIRS,
	trimTrailingSlashes,
	WORKING_TREE_NAMES,
	within,
	withinDeny,
} from "./lists.ts";

export const GIT_DIR_MARKERS = ["HEAD", "objects", "refs"] as const;
export const GIT_WORKTREE_MARKERS = ["HEAD", "commondir"] as const;

export type GitDirKind = "repository" | "worktree";

const fold = (name: string, caseInsensitive: boolean): string => (caseInsensitive ? name.toLowerCase() : name);
const hasAll = (names: readonly string[], wanted: readonly string[], caseInsensitive: boolean): boolean => {
	const present = new Set(names.map((name) => fold(name, caseInsensitive)));
	return wanted.every((name) => present.has(fold(name, caseInsensitive)));
};

/** Whether a directory listing is a git directory, and which kind. */
export function gitDirKind(names: readonly string[], caseInsensitive: boolean): GitDirKind | undefined {
	if (hasAll(names, GIT_DIR_MARKERS, caseInsensitive)) return "repository";
	if (hasAll(names, GIT_WORKTREE_MARKERS, caseInsensitive)) return "worktree";
	return undefined;
}

/** The file system `findGitDirs` walks, injected so tests can give it a tree in memory. */
export interface GitDirFs {
	/** Entries of a directory with their types. Throws an error with a `code` when it cannot be listed. */
	readdir(path: string): Array<{ name: string; type: EntryType }>;
	/** The type of a path without following a final symlink. */
	lstatType(path: string): EntryType;
}

export interface FindGitDirsOptions {
	caseInsensitive: boolean;
	/** Directories not entered (ikeda's toolchain caches). `node_modules` is never entered. */
	pruned?: readonly string[];
}

const join = (dir: string, name: string): string => (dir === "/" ? `/${name}` : `${dir}/${name}`);

const isNoEntry = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

/**
 * Every git directory at or under `root`, sorted. `root` must be absolute and canonical: each of its components is
 * checked from `/` with `lstat`, and a symlink or anything but a directory among them throws, while a missing one
 * means the root holds none. Symlinks are not followed, `node_modules` and `pruned` are not entered, and inside a git directory its `objects`
 * is not entered, while `modules` and `worktrees` are. An entry that vanished during the walk (ENOENT) is skipped, and
 * any other error propagates.
 */
export function findGitDirs(root: string, fs: GitDirFs, options: FindGitDirsOptions): string[] {
	const ci = options.caseInsensitive;
	const pruned = options.pruned ?? [];
	const found: string[] = [];
	const top = trimTrailingSlashes(root);
	const refuse = (why: string): never => {
		throw new Error(`ikeda cannot search ${top} for git directories: ${why}`);
	};
	const parts = top.split("/").filter((part) => part !== "");
	if (!top.startsWith("/") || parts.some((part) => part === "." || part === ".."))
		refuse("it is not an absolute canonical path");
	let walked = "";
	for (const part of parts) {
		walked = `${walked}/${part}`;
		let type: EntryType;
		try {
			type = fs.lstatType(walked);
		} catch (error) {
			if (isNoEntry(error)) return [];
			throw error;
		}
		if (type === "symlink") refuse(`${walked} is a symlink, not a directory`);
		if (type !== "dir") refuse(`${walked} is not a directory`);
	}
	const stack = [top];
	while (stack.length > 0) {
		const dir = stack.pop() as string;
		let listing: Array<{ name: string; type: EntryType }>;
		try {
			listing = fs.readdir(dir);
		} catch (error) {
			if (isNoEntry(error)) continue;
			throw error;
		}
		const isGitDir = gitDirKind(
			listing.map((entry) => entry.name),
			ci,
		);
		if (isGitDir) found.push(dir);
		for (const entry of listing) {
			const path = join(dir, entry.name);
			let type = entry.type;
			if (type === "unknown") {
				try {
					type = fs.lstatType(path);
				} catch (error) {
					if (isNoEntry(error)) continue;
					throw error;
				}
			}
			if (type !== "dir") continue;
			if ((PRUNED_DIRS as readonly string[]).includes(entry.name)) continue;
			if (pruned.some((prune) => within(path, prune))) continue;
			if (isGitDir && fold(entry.name, ci) === "objects") continue;
			stack.push(path);
		}
	}
	return found.sort();
}

const foldedSet = (names: readonly string[], ci: boolean) => new Set(names.map((name) => fold(name, ci)));

/** The part of `inner` below `outer` (both without trailing slashes, `inner` strictly inside), `/` as `outer` included. */
const below = (inner: string, outer: string): string => inner.slice(outer === "/" ? 1 : outer.length + 1);

/**
 * Whether `path` is a protected entry of a git directory in `gitDirs` (every git directory under the writable roots):
 * `hooks`, `config.worktree`, `commondir`, `worktrees/<n>/{config.worktree,commondir,gitdir}`,
 * `modules/<n>/{hooks,config}`, and the `config` of a submodule's git directory whose name holds a slash (found as a
 * git directory under another one's `modules`). Anything inside `hooks` counts. A repository's own `config` does not:
 * `git/config-allow.ts` checks it.
 */
export function isProtectedGitPath(path: string, gitDirs: readonly string[], caseInsensitive: boolean): boolean {
	const ci = caseInsensitive;
	const dirNames = foldedSet(GIT_DIR_NAMES, ci);
	const worktreeNames = foldedSet(GIT_WORKTREE_NAMES, ci);
	const moduleNames = foldedSet(GIT_MODULE_NAMES, ci);
	const inside = (inner: string, outer: string) => withinDeny(inner, outer, ci) && fold(inner, ci) !== fold(outer, ci);
	for (const gitDir of gitDirs) {
		if (!inside(path, gitDir)) continue;
		const parts = below(trimTrailingSlashes(path), trimTrailingSlashes(gitDir))
			.split("/")
			.map((part) => fold(part, ci));
		const [first = "", name = "", entry = ""] = parts;
		if (dirNames.has(first)) return true;
		if (parts.length >= 3 && first === fold("worktrees", ci) && name.length > 0 && worktreeNames.has(entry))
			return true;
		if (parts.length >= 3 && first === fold("modules", ci) && name.length > 0 && moduleNames.has(entry)) return true;
		const isModuleGitDir = gitDirs.some((outer) => inside(gitDir, posix.join(outer, "modules")));
		if (isModuleGitDir && moduleNames.has(first)) return true;
	}
	return false;
}

const WORKING_TREE = new Set<string>(WORKING_TREE_NAMES);
const WORKING_TREE_FOLDED = new Set<string>(WORKING_TREE_NAMES.map((name) => name.toLowerCase()));

/** Whether a file name is an at-any-depth protected working-tree name. */
export const isProtectedWorkingTreeName = (name: string, caseInsensitive: boolean): boolean =>
	caseInsensitive ? WORKING_TREE_FOLDED.has(name.toLowerCase()) : WORKING_TREE.has(name);

export interface ProtectedContext {
	/** Every git directory under the writable roots (`findGitDirs`). */
	gitDirs: readonly string[];
	/** The effective `core.hooksPath` directories (`effectiveHooksPaths`), absolute, lexical and resolved. */
	hooksPaths: readonly string[];
	caseInsensitive: boolean;
}

/**
 * Whether a write to `path` (absolute, under the writable root `root`) touches an at-any-depth protected name: a
 * protected git directory entry, a working-tree name anywhere below `root` or anything inside one, a `.git` of any type
 * but a directory, or the effective hooks directory or anything in it. `type` is what is at `path`.
 */
export function isProtectedWritePath(path: string, root: string, ctx: ProtectedContext, type: EntryType): boolean {
	const ci = ctx.caseInsensitive;
	if (isProtectedGitPath(path, ctx.gitDirs, ci)) return true;
	if (ctx.hooksPaths.some((hooks) => withinDeny(path, hooks, ci))) return true;
	const top = trimTrailingSlashes(root);
	const inner = trimTrailingSlashes(path);
	if (!withinDeny(inner, top, ci) || fold(inner, ci) === fold(top, ci)) return false;
	const parts = below(inner, top).split("/");
	if (parts.some((part) => isProtectedWorkingTreeName(part, ci))) return true;
	const last = parts[parts.length - 1] ?? "";
	return fold(last, ci) === ".git" && type !== "dir";
}

/**
 * The last `core.hooksPath` a config text sets (`""` when it resets it), or undefined when it sets none. A value
 * written without `=`, which git refuses, is skipped. Throws when the text does not parse, and when it holds an
 * include (`include.path`, `includeIf.<condition>.path`), which ikeda does not follow, so an included file cannot set
 * a hooks path unseen.
 */
export function hooksPathOf(text: string): string | undefined {
	let found: string | undefined;
	for (const entry of parseGitConfig(text)) {
		if (isIncludeDirective(entry))
			throw new Error(`ikeda cannot follow the git config include ${entry.name} to find core.hooksPath`);
		if (entry.name === "core.hookspath" && entry.value !== null) found = entry.value;
	}
	return found;
}

export interface HooksPathOptions {
	/** The working tree's root, where git runs most hooks, or undefined for a bare repository. */
	worktree: string | undefined;
	/** The git directory, where git runs receive-side hooks (and every hook of a bare repository). */
	gitDir: string;
	home: string;
	/**
	 * Every `core.hooksPath` value the system and global configs set (`trustedHooksPathValues`), each taken as effective
	 * when `configs` set none, since a conditional include there may decide which one git takes.
	 */
	inherited?: readonly string[];
}

/** The file system `trustedHooksPathValues` reads config files with, and resolves their paths through (`HooksPathFs`). */
export interface TrustedConfigFs extends HooksPathFs {
	/** A file's text. Throws an error with the code ENOENT when it does not exist. */
	readFile(path: string): string;
}

export interface TrustedConfigOptions {
	home: string;
	/** Where a command may write (the writable roots): a config file there is not trusted. */
	untrusted: readonly string[];
	caseInsensitive: boolean;
}

/** The deepest chain of includes git follows. */
export const MAX_INCLUDE_DEPTH = 10;

/**
 * Every `core.hooksPath` value the system and global config `files` set, in order, with every include followed:
 * `include.path` and `includeIf.<condition>.path` whatever the condition, so the values are all git could take. As git
 * does, a missing file adds nothing, `~/` is the home directory, and a relative include is relative to the directory of
 * the file holding it as git names that file, components kept in their written order. Each path is resolved as the
 * kernel resolves it when git opens it (`openablePath`: symlinks followed one component at a time, a `..` after one taken
 * from its target, never folded first, and a missing component before the last opening nothing), and only then checked
 * and read, from where it resolves. Throws, so the caller
 * fails closed, on a path whose walk enters `untrusted` anywhere or that resolves there (a command could write what it
 * sets, or retarget a component it passes through), an include naming another user's home (`~user/`) or git's install
 * prefix (`%(prefix)/`), includes deeper than `MAX_INCLUDE_DEPTH`, a file that does not parse, and any read error but
 * ENOENT.
 */
export function trustedHooksPathValues(
	files: readonly string[],
	fs: TrustedConfigFs,
	options: TrustedConfigOptions,
): string[] {
	const values: string[] = [];
	const read = (file: string, depth: number): void => {
		if (depth > MAX_INCLUDE_DEPTH)
			throw new Error(`ikeda cannot follow git config includes deeper than ${MAX_INCLUDE_DEPTH}, at ${file}`);
		const visited: string[] = [];
		const real = openablePath(file, fs, (here) => visited.push(here));
		for (const path of real === undefined ? visited : [real, ...visited])
			if (options.untrusted.some((root) => withinDeny(path, root, options.caseInsensitive)))
				throw new Error(
					`ikeda cannot trust the git config ${file}, which ${path === file ? "lies" : path === real ? `resolves to ${path},` : `goes through ${path},`} where a command may write`,
				);
		// git opens nothing there, as for a missing file.
		if (real === undefined) return;
		let text: string;
		try {
			text = fs.readFile(real);
		} catch (error) {
			if (isNoEntry(error)) return;
			throw error;
		}
		for (const entry of parseGitConfig(text)) {
			if (isIncludeDirective(entry)) {
				if (entry.value === null) continue;
				read(includeTarget(entry.value, file, options.home), depth + 1);
			} else if (entry.name === "core.hookspath" && entry.value !== null) values.push(entry.value);
		}
	};
	for (const file of files) read(file, 0);
	return values;
}

/**
 * The path an include in `file` names, as git builds it before opening it: `~` expanded, a relative value appended to the
 * directory of `file` as written. Nothing is folded, so a `..` after a symlink is left for `openablePath`.
 */
function includeTarget(value: string, file: string, home: string): string {
	if (value === "~" || value.startsWith("~/")) return `${home}${value.slice(1)}`;
	if (value.startsWith("~") || value.startsWith("%(prefix)/"))
		throw new Error(`ikeda cannot follow the git config include ${JSON.stringify(value)} in ${file}`);
	return value.startsWith("/") ? value : `${posix.dirname(file)}/${value}`;
}

/** The file system `effectiveHooksPaths` resolves symlinks with, injected so tests can give it a tree in memory. */
export interface HooksPathFs {
	/** The type of a path without following a final symlink. */
	lstatType(path: string): EntryType;
	/** The target of the symlink at `path`, as written. */
	readlink(path: string): string;
}

/** The most symlinks `physicalPath` follows, as linux's path lookup allows. */
const MAX_SYMLINKS = 40;

/**
 * Where the kernel would take an absolute path, as written (`..` not folded): walked from `/` one component at a time
 * with `lstat`, a symlink replaced by its target (relative to the directory holding it) and a `..` stepping back from
 * where the walk is. The walk stops at the first component that is missing or not a directory, and `rest` holds the
 * components after it, and `dir` says whether the walk ended on a directory. `mustBeDir` says whether the path ends in
 * `/` or `/.`, as written or through a symlink target expanded last (`linked.cfg -> other.cfg/.`), so the kernel asks
 * for a directory there. More than `MAX_SYMLINKS` symlinks throw, and so does any file system error but ENOENT. `visit`
 * is called with every path the walk looks up, in order.
 */
function walkPhysical(
	path: string,
	fs: HooksPathFs,
	visit?: (here: string) => void,
): { walked: string; rest: string[]; dir: boolean; mustBeDir: boolean } {
	if (!path.startsWith("/")) throw new Error(`ikeda cannot resolve ${path}: it is not absolute`);
	const split = (text: string) => text.split("/").filter((part) => part !== "" && part !== ".");
	const pending = split(path).reverse();
	const walked: string[] = [];
	const endsInDir = (text: string) => text.endsWith("/") || text.endsWith("/.");
	let mustBeDir = endsInDir(path);
	let links = 0;
	while (pending.length > 0) {
		const part = pending.pop() as string;
		if (part === "..") {
			walked.pop();
			continue;
		}
		const here = `/${[...walked, part].join("/")}`;
		visit?.(here);
		let type: EntryType;
		try {
			type = fs.lstatType(here);
		} catch (error) {
			if (!isNoEntry(error)) throw error;
			type = "other";
		}
		if (type === "symlink") {
			links++;
			if (links > MAX_SYMLINKS) throw new Error(`ikeda cannot resolve ${path}: more than ${MAX_SYMLINKS} symlinks`);
			const target = fs.readlink(here);
			if (target.startsWith("/")) walked.length = 0;
			if (pending.length === 0 && endsInDir(target)) mustBeDir = true;
			pending.push(...split(target).reverse());
			continue;
		}
		walked.push(part);
		if (type !== "dir") return { walked: `/${walked.join("/")}`, rest: pending.reverse(), dir: false, mustBeDir };
	}
	return { walked: `/${walked.join("/")}`, rest: [], dir: true, mustBeDir };
}

/**
 * Where the kernel would take an absolute path (`walkPhysical`), for a hooks directory that may not exist yet: from the
 * first component that is missing or not a directory on, nothing on the file system can be followed, and the rest is
 * folded lexically.
 */
export function physicalPath(path: string, fs: HooksPathFs): string {
	const { walked, rest } = walkPhysical(path, fs);
	return rest.length === 0 ? walked : posix.resolve(walked, ...rest);
}

/**
 * Where the kernel would take an absolute path (`walkPhysical`) when git opens it, or undefined when the open would fail
 * with ENOENT or ENOTDIR: a component before the last that is missing or not a directory, which the kernel never folds
 * away (`missing/../other.cfg` opens nothing), or a path ending in `/` or `/.` whose target is not a directory
 * (`other.cfg/` opens nothing), as written or through a symlink's target (`linked.cfg -> other.cfg/.`).
 */
export function openablePath(path: string, fs: HooksPathFs, visit?: (here: string) => void): string | undefined {
	const { walked, rest, dir, mustBeDir } = walkPhysical(path, fs, visit);
	if (rest.length > 0) return undefined;
	return dir || !mustBeDir ? walked : undefined;
}

/**
 * The directories the effective `core.hooksPath` names, from config texts in git's reading order (system, global,
 * repository, `config.worktree`), absolute, or none when no config sets it. When `configs` set none, every value in
 * `options.inherited` counts. As git does, `~/` is the home directory, a relative value is relative to where a hook
 * runs, and an empty one is that directory itself. Since hooks run in the working tree's root and receive-side hooks in
 * the git directory, a relative or empty value gives both. Each directory comes lexically normalized and resolved
 * through `fs` (`physicalPath`), once when the two agree. A value naming another user's home (`~user/`) or git's
 * install prefix (`%(prefix)/`), a config holding an include, and one that does not parse throw, so the caller fails
 * closed.
 */
export function effectiveHooksPaths(configs: readonly string[], options: HooksPathOptions, fs: HooksPathFs): string[] {
	let value: string | undefined;
	for (const text of configs) value = hooksPathOf(text) ?? value;
	const values = value === undefined ? (options.inherited ?? []) : [value];
	return [...new Set(values.flatMap((one) => hooksPathDirs(one, options, fs)))];
}

/** The directories one `core.hooksPath` value names, lexical and resolved (`effectiveHooksPaths`). */
function hooksPathDirs(value: string, options: HooksPathOptions, fs: HooksPathFs): string[] {
	let written: string[];
	if (value === "~" || value.startsWith("~/")) written = [`${options.home}/${value.slice(1)}`];
	else if (value.startsWith("~") || value.startsWith("%(prefix)/"))
		throw new Error(`ikeda cannot resolve core.hooksPath ${JSON.stringify(value)}`);
	else {
		const hooks = value;
		const bases = options.worktree === undefined ? [options.gitDir] : [options.worktree, options.gitDir];
		written = bases.map((base) => (hooks.startsWith("/") ? hooks : `${base}/${hooks}`));
	}
	return [...new Set(written.flatMap((path) => [trimTrailingSlashes(posix.resolve(path)), physicalPath(path, fs)]))];
}

/**
 * The files that redirect a git directory: a working tree's `.git` file (`gitdir: <path>`), a linked worktree's or
 * submodule's `commondir`, and a worktree's `gitdir` in `.git/worktrees/<n>`, which names its working tree's `.git`.
 */
export type GitRedirectKind = "dotgit" | "commondir" | "gitdir";

export class GitRedirectError extends Error {}

/** The path a redirect file names, as written: trailing newlines and carriage returns dropped, nothing normalized. */
function redirectText(kind: GitRedirectKind, file: string, content: string): string {
	let text = content.replace(/[\r\n]+$/, "");
	if (kind === "dotgit") {
		if (!text.startsWith("gitdir: ")) throw new GitRedirectError(`${file} does not start with "gitdir: "`);
		text = text.slice("gitdir: ".length);
	}
	if (text.length === 0) throw new GitRedirectError(`${file} names no path`);
	if ([...text].some((c) => (c.codePointAt(0) ?? 0) < 0x20 || c === "\u007f"))
		throw new GitRedirectError(`${file} holds a control character`);
	return text;
}

/**
 * Where a redirect file at `file` points, absolute and lexically normalized. As git reads them, trailing newlines and
 * carriage returns are dropped and a relative path is relative to the directory holding the file. Throws
 * GitRedirectError for a file git would refuse or a path holding a control character (a second line included).
 * Lexical only: `..` is folded without looking at the file system.
 */
export function redirectTarget(kind: GitRedirectKind, file: string, content: string): string {
	return trimTrailingSlashes(posix.resolve(posix.dirname(file), redirectText(kind, file, content)));
}

/**
 * A lexical pre-check of a redirect file: its target when that lies inside one of `repository` (the repository's
 * working tree and git directories), compared with exact case. Throws GitRedirectError when it is malformed or points
 * outside. It does not see symlinks: `verifyGitRedirect` is the check that decides.
 */
export function checkRedirectLexical(
	kind: GitRedirectKind,
	file: string,
	content: string,
	repository: readonly string[],
): string {
	const target = redirectTarget(kind, file, content);
	if (!repository.some((dir) => within(target, dir)))
		throw new GitRedirectError(`${file} points outside its repository, to ${target}`);
	return target;
}

/** What a redirect must name: a git directory, or for a worktree's `gitdir` its working tree's `.git` file. */
const REDIRECT_TARGET_TYPE: Readonly<Record<GitRedirectKind, EntryType>> = {
	dotgit: "dir",
	commondir: "dir",
	gitdir: "file",
};

/**
 * Checks a redirect file against the file system and returns its target. The path as written (relative to the
 * directory holding `file`) is walked from `/` one component at a time with `lstat`, never following a symlink: every
 * component before the last must be a directory, the last must be what the kind names (a directory for `.git` and
 * `commondir`, a regular file for a worktree's `gitdir`), and a `..` steps back over a directory already checked, so
 * it cannot climb out through a symlink. The target must then lie inside one of `repository`, compared with exact
 * case. `repository` must be canonical (no symlink in it), as it is after the walk anyway: a target reached without a
 * symlink can only lie lexically inside a path that has none. Throws GitRedirectError for a malformed file, a symlink
 * on the way, a wrong type, a missing target, or a target outside. Any file system error but ENOENT propagates.
 */
export function verifyGitRedirect(
	kind: GitRedirectKind,
	file: string,
	content: string,
	repository: readonly string[],
	fs: Pick<GitDirFs, "lstatType">,
): string {
	const text = redirectText(kind, file, content);
	const written = text.startsWith("/") ? text : `${posix.dirname(file)}/${text}`;
	if (!written.startsWith("/")) throw new GitRedirectError(`${file} is not under an absolute directory`);
	const parts = written.split("/").filter((part) => part !== "" && part !== ".");
	const walked: string[] = [];
	// The type of what `walked` names: a `..` lands on a directory the walk already checked, or on `/`.
	let targetType: EntryType = "dir";
	for (const [index, part] of parts.entries()) {
		if (part === "..") {
			walked.pop();
			targetType = "dir";
			continue;
		}
		walked.push(part);
		const here = `/${walked.join("/")}`;
		try {
			targetType = fs.lstatType(here);
		} catch (error) {
			if (isNoEntry(error)) throw new GitRedirectError(`${file} names ${here}, which does not exist`);
			throw error;
		}
		if (targetType === "symlink") throw new GitRedirectError(`${file} goes through the symlink ${here}`);
		if (index < parts.length - 1 && targetType !== "dir")
			throw new GitRedirectError(`${file} goes through ${here}, which is not a directory`);
	}
	const wanted = REDIRECT_TARGET_TYPE[kind];
	if (targetType !== wanted)
		throw new GitRedirectError(
			`${file} names a ${targetType} where git expects a ${wanted === "dir" ? "directory" : "regular file"}`,
		);
	const target = `/${walked.join("/")}`;
	if (!repository.some((dir) => within(target, dir)))
		throw new GitRedirectError(`${file} points outside its repository, to ${target}`);
	return target;
}

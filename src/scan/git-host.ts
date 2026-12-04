// The host-side git reads and git config files the post-command scan needs (docs/plan.md P3a `scan/scan.ts`): the
// stock hook samples a new repository may hold, and the system and global git config files whose `core.hooksPath` a
// repository inherits. Every host git call goes through `runHostGit`, which never runs the repository's own hooks or
// fsmonitor (`-c core.hooksPath=/dev/null -c core.fsmonitor=`), refuses every transport (`-c protocol.allow=never`),
// and runs with `hostGitEnv`: PATH and nothing of pi's own, no system or global config, no HOME, and no prompt.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { posix } from "node:path";
import { withinDeny } from "../paths/lists.ts";

/** The environment host git runs with: PATH, no system or global config, no HOME, and no terminal prompt. */
export function hostGitEnv(path: string): Record<string, string> {
	return {
		PATH: path,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
	};
}

/** The options every host git call carries before its own arguments. */
export const HOST_GIT_OPTIONS = [
	"-c",
	"core.hooksPath=/dev/null",
	"-c",
	"core.fsmonitor=",
	"-c",
	"protocol.allow=never",
] as const;

/** Runs `git` (a path, or `git` from PATH) on the host with `HOST_GIT_OPTIONS` and `hostGitEnv`, and returns stdout. */
export function runHostGit(git: string, args: readonly string[], path: string): Buffer {
	return execFileSync(git, [...HOST_GIT_OPTIONS, ...args], {
		env: hostGitEnv(path),
		stdio: ["ignore", "pipe", "ignore"],
		timeout: 10_000,
	});
}

/** Where git's own templates live on linux distributions, checked whatever `git --exec-path` says. */
export const SYSTEM_TEMPLATE_HOOKS = ["/usr/share/git-core/templates/hooks"] as const;

export const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Every `git` on PATH, as found on PATH and with its symlinks resolved. */
function gitsOnPath(pathDirs: readonly string[]): { found: Set<string>; resolved: Set<string> } {
	const found = new Set<string>();
	const resolved = new Set<string>();
	for (const dir of pathDirs) {
		if (!dir.startsWith("/")) continue;
		try {
			const candidate = posix.join(dir, "git");
			if (!statSync(candidate).isFile()) continue;
			found.add(candidate);
			resolved.add(realpathSync(candidate));
		} catch {
			// No git here.
		}
	}
	return { found, resolved };
}

/** Where commands may write: a git or a template hook there is not git's own. */
export interface UntrustedRoots {
	/** The writable roots, canonical. */
	roots: readonly string[];
	caseInsensitive: boolean;
}

/** The largest stock hook sample read. git's own are a few KiB. */
export const MAX_SAMPLE_BYTES = 256 * 1024;

/**
 * A template sample's bytes, or undefined when it is not a regular file of at most `MAX_SAMPLE_BYTES`. Opened without
 * following a symlink and without blocking, so a FIFO or a device there cannot hold the host, and checked on the open
 * descriptor before anything is read.
 */
function readSample(path: string): Buffer | undefined {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > MAX_SAMPLE_BYTES) return undefined;
		// Read at most one byte past the cap, so a file that grew since the fstat is refused too.
		const buffer = Buffer.alloc(MAX_SAMPLE_BYTES + 1);
		let length = 0;
		for (;;) {
			const read = readSync(fd, buffer, length, buffer.length - length, null);
			if (read === 0) break;
			length += read;
			if (length > MAX_SAMPLE_BYTES) return undefined;
		}
		return buffer.subarray(0, length);
	} finally {
		closeSync(fd);
	}
}

/**
 * The sha256 of every `*.sample` hook in the templates of each git on PATH (`<exec-path>/../../share/git-core/templates/
 * hooks`) and in `SYSTEM_TEMPLATE_HOOKS`: the hooks `git init` and `git clone` copy into a new repository. A git that
 * does not run, or a template directory that is missing, adds nothing. A git whose resolved path lies under
 * `untrusted` is never run, and a template directory whose canonical path lies there is never listed: a command could
 * have written either. Each sample is read from the canonical directory by `readSample`, so a symlink, a FIFO, or a
 * file larger than `MAX_SAMPLE_BYTES` adds nothing.
 */
export function stockHookSamples(pathDirs: readonly string[], path: string, untrusted: UntrustedRoots): Set<string> {
	const isUntrusted = (file: string) =>
		untrusted.roots.some((root) => withinDeny(file, root, untrusted.caseInsensitive));
	const hookDirs = new Set<string>(SYSTEM_TEMPLATE_HOOKS);
	for (const git of gitsOnPath(pathDirs).resolved) {
		if (isUntrusted(git)) continue;
		try {
			const execPath = runHostGit(git, ["--exec-path"], path).toString("utf8").trim();
			hookDirs.add(posix.resolve(execPath, "../../share/git-core/templates/hooks"));
		} catch {
			// A git that does not run adds no samples.
		}
	}
	const samples = new Set<string>();
	for (const dir of hookDirs) {
		let canonical: string;
		let names: string[];
		try {
			canonical = realpathSync.native(dir);
			if (isUntrusted(canonical)) continue;
			names = readdirSync(canonical);
		} catch {
			continue;
		}
		for (const name of names) {
			if (!name.endsWith(".sample")) continue;
			try {
				const bytes = readSample(posix.join(canonical, name));
				if (bytes !== undefined) samples.add(sha256(bytes));
			} catch {
				// Unreadable, or a symlink: not a sample ikeda knows.
			}
		}
	}
	return samples;
}

/**
 * The system and global git config files a repository's `core.hooksPath` may come from, more than any one git reads:
 * `/etc/gitconfig`, `<prefix>/etc/gitconfig` for each git on PATH (its directory's parent, as found and resolved),
 * `$XDG_CONFIG_HOME/git/config` (`~/.config/git/config` without it), `~/.gitconfig`, and `GIT_CONFIG_SYSTEM` and
 * `GIT_CONFIG_GLOBAL` when pi's environment sets them. A file that does not exist adds nothing when read.
 */
export function trustedGitConfigFiles(
	pathDirs: readonly string[],
	home: string,
	env: Readonly<Record<string, string | undefined>>,
): string[] {
	const files = new Set<string>(["/etc/gitconfig"]);
	const { found, resolved } = gitsOnPath(pathDirs);
	for (const git of [...found, ...resolved]) files.add(posix.resolve(posix.dirname(git), "../etc/gitconfig"));
	const xdg = env.XDG_CONFIG_HOME;
	files.add(xdg?.startsWith("/") ? posix.join(xdg, "git/config") : posix.join(home, ".config/git/config"));
	files.add(posix.join(home, ".gitconfig"));
	for (const name of ["GIT_CONFIG_SYSTEM", "GIT_CONFIG_GLOBAL"]) {
		const value = env[name];
		if (value?.startsWith("/")) files.add(value);
	}
	return [...files];
}

// Host-side preparation for srt (docs/plan.md P2a `sandbox/prewrap.ts`).
//
// srt finds its mandatory denies at `process.cwd()` and makes a placeholder for each absent one under a writable
// root: `.bashrc`, `.gitconfig`, `.vscode`, `.idea`, `.claude/commands`, `.mcp.json` and more appeared in the project
// during every command (srt dist/sandbox/linux-sandbox-utils.js:319-320 and :2289). So pi's process changes once, at
// session start, into a fresh empty anchor directory of its own outside every writable root (`SandboxPaths.anchor`),
// where srt makes no placeholder and leaves nothing. What pi itself writes there moves to the launch directory at
// shutdown (`settleAnchor`), and the empty anchors of dead sessions are removed at the next start (`staleAnchors`). pi resolves its tools against the session's cwd, never `process.cwd()`. The
// project's own git hooks and config, which srt used to find at its anchor, are passed explicitly instead
// (`paths/denies.ts`), and srt's names at any depth are in the index's list.
//
// srt's default writable extras are handled in `paths/denies.ts` (read or write denies) and in the environment: srt
// takes the sandbox's TMPDIR from `CLAUDE_CODE_TMPDIR` in its own process (srt dist/sandbox/sandbox-utils.js:688), so
// `srtTmpEnvironment` names the values set in pi's environment.

import { posix } from "node:path";

export interface AnchorFs {
	/** Creates the directory (and parents) with mode 0700 when absent. */
	mkdir(path: string): void;
	/** Names in the directory. */
	list(path: string): string[];
}

/** Makes the anchor and returns the problems that stop the session: it must be an empty directory. */
export function prepareAnchor(anchor: string, fs: AnchorFs): string[] {
	try {
		fs.mkdir(anchor);
		const entries = fs.list(anchor);
		return entries.length === 0
			? []
			: [`ikeda's anchor directory ${anchor} is not empty (${entries.join(", ")}), so srt's denies may not hold`];
	} catch (error) {
		return [`cannot prepare ikeda's anchor directory ${anchor}: ${error instanceof Error ? error.message : error}`];
	}
}

export interface SettleFs {
	/** Entries of a directory, each marked when it is a regular file (not following a symlink). */
	list(dir: string): Array<{ name: string; file: boolean }>;
	/** Moves a file, failing with code EEXIST when the destination exists. Never overwrites. */
	moveNoReplace(from: string, to: string): void;
	/** Removes an empty directory, throwing when it is not empty. */
	rmdir(dir: string): void;
}

export interface Settled {
	moved: Array<{ from: string; to: string }>;
	/** Entries that are not regular files, left where they are with the anchor. */
	left: string[];
	removed: boolean;
}

/** `name-1.ext`, `name-2.ext`, ... for a name that is taken. */
const suffixed = (name: string, n: number): string => {
	const dot = name.lastIndexOf(".");
	return dot > 0 ? `${name.slice(0, dot)}-${n}${name.slice(dot)}` : `${name}-${n}`;
};

/**
 * At session shutdown: pi writes `/export`, `/import` copies, and the bug-report zip to `process.cwd()`, the anchor
 * (pi dist core/session-export.js:26, modes/interactive/bug-report.js:141). Each regular file there moves to the launch
 * directory, never overwriting (a taken name gets a suffix). The anchor is removed when nothing else is left.
 */
export function settleAnchor(anchor: string, launchDir: string, fs: SettleFs): Settled {
	const moved: Settled["moved"] = [];
	const left: string[] = [];
	for (const entry of [...fs.list(anchor)].sort((a, b) => a.name.localeCompare(b.name))) {
		const from = posix.join(anchor, entry.name);
		if (!entry.file) {
			left.push(from);
			continue;
		}
		for (let n = 0; ; n++) {
			const to = posix.join(launchDir, n === 0 ? entry.name : suffixed(entry.name, n));
			try {
				fs.moveNoReplace(from, to);
				moved.push({ from, to });
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST" || n >= 1000) throw error;
			}
		}
	}
	if (left.length > 0) return { moved, left, removed: false };
	fs.rmdir(anchor);
	return { moved, left, removed: true };
}

/**
 * The anchors of dead sessions: every directory under `anchors` but this session's and those some live process has
 * as its working directory. When live processes cannot be known, none. The anchors are listed before the live
 * processes are read, so a session that starts in between is live by then and never taken for stale.
 */
export function staleAnchors(
	input: { anchors: string; own: string; live: () => ReadonlySet<string> | undefined },
	list: (dir: string) => string[],
): string[] {
	const names = list(input.anchors);
	const live = input.live();
	if (!live) return [];
	return names
		.map((name) => posix.join(input.anchors, name))
		.filter((dir) => dir !== input.own && !live.has(dir))
		.sort();
}

/** The variables set in pi's own environment so srt hands the sandbox the session temp directory. */
export const srtTmpEnvironment = (sessionTmp: string): Record<string, string> => ({
	CLAUDE_CODE_TMPDIR: sessionTmp,
	CLAUDE_TMPDIR: sessionTmp,
});

/**
 * The longest unix socket name srt makes in pi's TMPDIR: the linux network bridge's
 * `join(tmpdir(), \`claude-socks-${socketId}.sock\`)` with 16 hex digits (srt dist/sandbox/linux-sandbox-utils.js:1202,
 * the http socket at :1199 is one byte shorter). The violation monitor's `srt-obs-XXXXXX/s<8 hex>.sock`
 * (linux-violation-monitor.js:34) and the mux proxy's `srt-mux-<pid>-<n>.sock` (mux-proxy.js:24) are shorter.
 */
export const SRT_LONGEST_SOCKET = "claude-socks-0123456789abcdef.sock";

/** Usable bytes of `sun_path`, its terminating NUL left out: 108 on linux, 104 on macos. */
const SOCKET_PATH_LIMIT: Readonly<Record<string, number>> = { linux: 107, darwin: 103 };

/**
 * A pi TMPDIR too long for srt's sockets. Over the limit srt fails every start with "Failed to create bridge sockets
 * after 5 attempts" (socat truncates the path), so the session closes before srt starts, naming the real cause.
 */
export function socketPathProblems(piTmpDir: string, platform: string): string[] {
	const limit = SOCKET_PATH_LIMIT[platform] ?? SOCKET_PATH_LIMIT.darwin ?? 103;
	const path = posix.join(piTmpDir, SRT_LONGEST_SOCKET);
	const bytes = Buffer.byteLength(path);
	if (bytes <= limit) return [];
	return [
		`pi's TMPDIR ${piTmpDir} is too long for srt's unix sockets: ${path} is ${bytes} bytes, over the ${limit} bytes ` +
			`a unix socket path may hold on ${platform}. Start pi through ikeda's launcher, which gives it a short TMPDIR, or ` +
			"set TMPDIR to a shorter directory of your own.",
	];
}

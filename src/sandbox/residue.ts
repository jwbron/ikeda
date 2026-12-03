// What dead runs leave behind (docs/plan.md P2a `sandbox/prewrap.ts`, the P2a real pi test's residue finding). Each
// launch makes a private TMPDIR `<root>/pi.XXXXXXXX` (launcher/ikeda-pi.sh, `paths/state.ts` `piTmpRoot`), where pi
// keeps its compile caches and srt writes its CA private key (srt dist/sandbox/mitm-ca.js:421, removed only on a clean
// exit), and each session makes `~/.ikeda-sandbox/sessions/<id>`, the sandbox's own temp directory. A clean quit
// removes its own (`SandboxSession.stop`). At startup those of dead runs are removed here.
//
// Liveness is read the way `prewrap.ts` reads it for stale anchors: the candidates are listed first, then the live
// processes, so a run that starts in between is live by the time it is checked. A pi temp directory is live when a
// process has it as TMPDIR. One made in the last minute is kept too, since the launcher makes it a moment before it
// execs pi with that TMPDIR. A session directory is live when a process works in its anchor (pi changes into it before
// it makes the session directory) or has a TMPDIR inside it (a sandboxed command). When live processes cannot be known
// nothing is removed.
import { posix } from "node:path";
import { within } from "../paths/lists.ts";

/** A launcher-made pi temp directory's name (`mktemp -d pi.XXXXXXXX`). */
const PI_TMP_NAME = /^pi\.[A-Za-z0-9]+$/;

/** How long a just-made pi temp directory is kept while no process has it yet. */
export const PI_TMP_GRACE_MS = 60_000;

const clean = (path: string): string => posix.normalize(path).replace(/(.)\/+$/, "$1");

/** pi's TMPDIR when the launcher made it (a pi directory right under the root), else undefined. */
export function ownPiTmpDir(root: string, piTmpDir: string): string | undefined {
	const own = clean(piTmpDir);
	return posix.dirname(own) === clean(root) && PI_TMP_NAME.test(posix.basename(own)) ? own : undefined;
}

export interface StalePiTmpInput {
	root: string;
	/** This pi's TMPDIR. */
	own: string;
	/** The TMPDIR of every live process, or undefined when unknown. Read after the listing. */
	live: () => ReadonlySet<string> | undefined;
	now: number;
	/** A directory's modification time in ms, or undefined when it is gone. */
	mtime: (path: string) => number | undefined;
	/** Names in a directory, or an empty list when it cannot be listed. */
	list: (dir: string) => string[];
}

/**
 * The pi temp directories of dead runs, absolute. None when this pi's TMPDIR is not the launcher's (pi started
 * without it), since then this run cannot tell its own directory from the others.
 */
export function stalePiTmpDirs(input: StalePiTmpInput): string[] {
	const own = ownPiTmpDir(input.root, input.own);
	if (!own) return [];
	const root = clean(input.root);
	const names = input.list(root).filter((name) => PI_TMP_NAME.test(name));
	const live = input.live();
	if (!live) return [];
	const liveDirs = new Set([...live].map(clean));
	return names
		.map((name) => posix.join(root, name))
		.filter((dir) => {
			if (dir === own || liveDirs.has(dir)) return false;
			const mtime = input.mtime(dir);
			return mtime !== undefined && input.now - mtime >= PI_TMP_GRACE_MS;
		})
		.sort();
}

export interface StaleSessionInput {
	sessions: string;
	anchors: string;
	/** This session's directory. */
	own: string;
	list: (dir: string) => string[];
	/** The working directory of every live process, or undefined when unknown. Read after the listing. */
	liveCwds: () => ReadonlySet<string> | undefined;
	/** The TMPDIR of every live process, or undefined when unknown. Read after the listing. */
	liveTmpDirs: () => ReadonlySet<string> | undefined;
}

/** The session directories of dead sessions, absolute. */
export function staleSessionDirs(input: StaleSessionInput): string[] {
	const names = input.list(input.sessions);
	const cwds = input.liveCwds();
	const tmps = input.liveTmpDirs();
	if (!cwds || !tmps) return [];
	const liveCwds = new Set([...cwds].map(clean));
	const liveTmps = [...tmps].map(clean);
	return names
		.map((name) => ({ dir: posix.join(input.sessions, name), anchor: posix.join(input.anchors, name) }))
		.filter(
			({ dir, anchor }) =>
				dir !== clean(input.own) && !liveCwds.has(anchor) && !liveTmps.some((tmp) => within(tmp, dir)),
		)
		.map(({ dir }) => dir)
		.sort();
}

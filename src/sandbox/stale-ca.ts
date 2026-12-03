// Stale srt CA directories from killed runs (G-0.11 review). srt writes its CA private key to
// `mkdtempSync(join(tmpdir(), 'srt-ca-'))` and removes it only on a clean exit (srt dist/sandbox/mitm-ca.js:421, :130).
// The launcher gives each pi its own TMPDIR under `<state>/tmp` (launcher/ikeda-pi.sh), so a killed run leaves its key
// in a sibling of this pi's TMPDIR. At startup the `srt-ca-*` directories in every sibling no live process uses as its
// TMPDIR are removed. Nothing outside `<state>/tmp` is touched, `/tmp` never, and when pi's TMPDIR is not under
// `<state>/tmp` (pi started without the launcher) nothing is removed at all.
import { posix } from "node:path";
import { within } from "../paths/lists.ts";

export interface StaleCaFs {
	/** Names in a directory, or an empty list when it cannot be listed. */
	list(dir: string): string[];
	remove(path: string): void;
}

export interface StaleCaInput {
	stateDir: string;
	/** This pi's TMPDIR. */
	piTmpDir: string;
	/** The TMPDIR of every live process, or undefined when they cannot be known (then nothing is removed). */
	liveTmpDirs: ReadonlySet<string> | undefined;
}

/** The stale CA directories, absolute. */
export function staleCaDirs(input: StaleCaInput, fs: StaleCaFs): string[] {
	const root = posix.join(input.stateDir, "tmp");
	const own = posix.normalize(input.piTmpDir).replace(/\/+$/, "");
	if (!input.liveTmpDirs || !within(own, root) || own === root) return [];
	const live = new Set([...input.liveTmpDirs].map((dir) => posix.normalize(dir).replace(/\/+$/, "")));
	const stale: string[] = [];
	for (const name of fs.list(root)) {
		const dir = posix.join(root, name);
		if (dir === own || live.has(dir)) continue;
		for (const entry of fs.list(dir)) if (entry.startsWith("srt-ca-")) stale.push(posix.join(dir, entry));
	}
	return stale.sort();
}

/** Removes the stale CA directories and returns them, for the audit log. */
export function removeStaleCaDirs(input: StaleCaInput, fs: StaleCaFs): string[] {
	const stale = staleCaDirs(input, fs);
	for (const dir of stale) fs.remove(dir);
	return stale;
}

// modeled on pi-coding-agent 1.7.0 dist/utils/paths.js (normalizePath, resolvePath) and dist/core/tools/path-utils.js
// (resolveToCwd)
//
// How pi's file tools turn a tool argument into an absolute path, on posix: unicode spaces become plain spaces, a
// leading `@` is dropped, `~` and `~/` expand to the home directory, a `file://` URL becomes its path, and a relative
// path resolves against the working directory. Pure: the home directory is passed in. grep and find in the worker need
// this, since pi does not export it, and must resolve exactly as pi's own tools do.
import { posix } from "node:path";
import { fileURLToPath } from "node:url";

const UNICODE_SPACES = /[  -   　]/g;

function normalize(input: string, home: string, toolArgument: boolean): string {
	let normalized = input;
	if (toolArgument) {
		normalized = normalized.replace(UNICODE_SPACES, " ");
		if (normalized.startsWith("@")) normalized = normalized.slice(1);
	}
	if (normalized === "~") return home;
	if (normalized.startsWith("~/")) return posix.join(home, normalized.slice(2));
	if (/^file:\/\//.test(normalized)) return fileURLToPath(normalized);
	return normalized;
}

/** pi's `resolveToCwd`: a tool's path argument as an absolute path. */
export function resolveToCwd(path: string, cwd: string, home: string): string {
	const normalized = normalize(path, home, true);
	const base = normalize(cwd, home, false);
	return posix.isAbsolute(normalized) ? posix.resolve(normalized) : posix.resolve(base, normalized);
}

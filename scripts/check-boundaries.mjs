// Enforces the import boundaries in docs/plan.md P1. Usage: node scripts/check-boundaries.mjs [root]
//
// Spawn areas (src/sandbox, src/fs, src/scan) may run processes. Everything else under src and extensions may not:
// it may not import a process-spawning package, node:module, or a spawn-area module except through a declared edge
// (SPAWN_EDGES), and may not use the escape hatches that load modules out of sight of this check: getBuiltinModule,
// process.binding and its kin, eval, new Function, and import() or require() of anything but a plain string literal.
// Because every file is checked, a module outside the spawn areas cannot reach one indirectly either.
//
// Pure areas (PURE_AREAS, today only src/judge) are an allowlist: a value import must be relative and stay within a
// pure area, or name a package in PURE_PACKAGES. `import type` and `export type` statements are exempt, since
// verbatimModuleSyntax erases them, but `import { type X }` is not (it still loads the module).
//
// pi's extension API (@earendil-works/pi-coding-agent) is imported only by extensions/ikeda.ts and src/pi.
//
// This is a guard against accidents and casual bypass, not a sandbox: a determined author can still reach a module
// through globalThis tricks. Imports are found by pattern, and text in comments counts, which errs toward refusing.
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import { listFiles, report } from "./lib.mjs";

const SPAWN_AREAS = ["src/sandbox/", "src/fs/", "src/scan/"];
const PURE_AREAS = ["src/judge/"];
const PURE_PACKAGES = new Set(["typebox"]);
// Areas outside the spawn areas that may import spawn-area modules. The pi adapter and the entry wire tools to them.
const SPAWN_EDGES = ["extensions/ikeda.ts", "src/pi/"];
const SPAWNING_PACKAGES = new Set(["child_process", "cross-spawn", "execa", "@anthropic-ai/sandbox-runtime", "module"]);
const PI_API = "@earendil-works/pi-coding-agent";
const CODE_FILE = /\.(?:ts|mts|cts|js|mjs|cjs)$/;
/** An executable node script with no extension, as the sandbox's `gh` shim (`src/broker/shim/gh`) is. */
const NODE_SCRIPT = /^#![^\n]*\bnode\b/;

const ESCAPE_HATCHES = [
	{ pattern: /\bgetBuiltinModule\b/, what: "getBuiltinModule" },
	{ pattern: /\bprocess\s*(?:\.\s*(?:binding|_linkedBinding|dlopen)\b|\[)/, what: "process.binding or its kin" },
	{ pattern: /\beval\s*\(/, what: "eval" },
	{ pattern: /\bnew\s+Function\b/, what: "new Function" },
];

/**
 * @typedef {{ specifier: string, typeOnly: boolean }} Import
 * @typedef {{ imports: Import[], nonLiteral: string[] }} Imports
 */

/**
 * Finds every module a source file imports: static imports and re-exports (noting the type-only ones), and calls to
 * import() and require(). A call whose argument is not a plain string literal is listed in `nonLiteral`.
 * @param {string} source
 * @returns {Imports}
 */
export function importsOf(source) {
	/** @type {Import[]} */
	const imports = [];
	/** @type {string[]} */
	const nonLiteral = [];
	const fromClause = /\b(import|export)(\s+type\b)?[^;'"`]*?\bfrom\s*(["'])([^"'\n]+)\3/g;
	for (const match of source.matchAll(fromClause)) imports.push({ specifier: match[4] ?? "", typeOnly: !!match[2] });
	for (const match of source.matchAll(/\bimport\s*(["'])([^"'\n]+)\1/g))
		imports.push({ specifier: match[2] ?? "", typeOnly: false });
	for (const match of source.matchAll(/\b(import|require)\s*\(/g)) {
		const rest = source.slice((match.index ?? 0) + match[0].length);
		const literal = /^\s*(["'])([^"'\n]+)\1\s*[,)]/.exec(rest);
		if (literal) imports.push({ specifier: literal[2] ?? "", typeOnly: false });
		else nonLiteral.push(`${match[1]}(${rest.slice(0, 30).split("\n")[0]}`);
	}
	return { imports, nonLiteral };
}

/**
 * The bare package name: `node:` dropped, a deep path cut to its package.
 * @param {string} specifier
 * @returns {string}
 */
function packageName(specifier) {
	const bare = specifier.startsWith("node:") ? specifier.slice(5) : specifier;
	const parts = bare.split("/");
	return bare.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? bare);
}

/**
 * @param {string} path
 * @param {string[]} areas
 */
const within = (path, areas) => areas.some((area) => (area.endsWith("/") ? path.startsWith(area) : path === area));

/**
 * Checks one file. `path` is relative to the repository root, with forward slashes.
 * @param {string} path
 * @param {string} source
 * @returns {string[]}
 */
export function checkFile(path, source) {
	/** @type {string[]} */
	const problems = [];
	const spawnArea = within(path, SPAWN_AREAS);
	const pure = within(path, PURE_AREAS);
	const { imports, nonLiteral } = importsOf(source);
	if (!spawnArea) {
		for (const call of nonLiteral) problems.push(`${path}: ${call} is not a plain string literal import`);
		for (const { pattern, what } of ESCAPE_HATCHES)
			if (pattern.test(source)) problems.push(`${path}: ${what} is allowed only in src/sandbox, src/fs, and src/scan`);
	}
	for (const { specifier, typeOnly } of imports) {
		const relativeImport = specifier.startsWith(".");
		const target = relativeImport ? posix.normalize(posix.join(posix.dirname(path), specifier)) : "";
		const name = relativeImport ? "" : packageName(specifier);
		if (!relativeImport && name === PI_API && !within(path, ["extensions/ikeda.ts", "src/pi/"]))
			problems.push(`${path}: only extensions/ikeda.ts and src/pi may import ${specifier}`);
		if (pure && !typeOnly) {
			if (relativeImport ? !within(target, PURE_AREAS) : !PURE_PACKAGES.has(name))
				problems.push(`${path}: src/judge may import only within src/judge and typebox, not ${specifier}`);
			continue;
		}
		if (spawnArea) continue;
		if (!relativeImport && SPAWNING_PACKAGES.has(name))
			problems.push(`${path}: only src/sandbox, src/fs, and src/scan may import ${specifier}`);
		if (relativeImport && !typeOnly && within(target, SPAWN_AREAS) && !within(path, SPAWN_EDGES))
			problems.push(`${path}: only extensions/ikeda.ts and src/pi may import the spawn area ${specifier}`);
	}
	return problems;
}

/**
 * Checks every code file under `src` and `extensions` below `root`, extensionless node scripts included.
 * @param {string} root
 * @returns {string[]}
 */
export function checkBoundaries(root) {
	const keep = (/** @type {string} */ name) => CODE_FILE.test(name) || !name.includes(".");
	const files = [...listFiles(root, "src", keep), ...listFiles(root, "extensions", keep)];
	return files.flatMap((path) => {
		const source = readFileSync(join(root, path), "utf8");
		return CODE_FILE.test(path) || NODE_SCRIPT.test(source) ? checkFile(path, source) : [];
	});
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	report("check-boundaries", checkBoundaries(process.argv[2] ?? process.cwd()));
}

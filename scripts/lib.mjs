// Shared helpers for the check scripts. No dependencies beyond node.
import { readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * Lists files below `dir` (recursively) whose names pass `keep`, as paths relative to `root` with forward slashes.
 * A missing `dir` yields an empty list.
 * @param {string} root
 * @param {string} dir
 * @param {(name: string) => boolean} keep
 * @returns {string[]}
 */
export function listFiles(root, dir, keep) {
	/** @type {string[]} */
	const out = [];
	const start = join(root, dir);
	try {
		statSync(start);
	} catch {
		return out;
	}
	/** @param {string} current */
	const walk = (current) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			if (entry.name === "node_modules") continue;
			const full = join(current, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile() && keep(entry.name)) out.push(relative(root, full).split(sep).join("/"));
		}
	};
	walk(start);
	return out.sort();
}

/**
 * Prints each problem to stderr and exits non-zero when there is any.
 * @param {string} name
 * @param {string[]} problems
 */
export function report(name, problems) {
	if (problems.length === 0) {
		console.log(`${name}: ok`);
		return;
	}
	for (const problem of problems) console.error(`${name}: ${problem}`);
	console.error(`${name}: ${problems.length} problem(s)`);
	process.exitCode = 1;
}

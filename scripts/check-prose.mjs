// Fails on em dashes, semicolons outside code, bold (markdown or <strong> and <b>), numbered lists, and unclosed code
// fences in docs/**/*.md and AGENTS.md (docs/plan.md P1, AGENTS.md "Prose style"). A fence may be indented, as inside
// a list item. Usage: node scripts/check-prose.mjs [root]
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { listFiles, report } from "./lib.mjs";

const EM_DASH = /\u2014|&mdash;|&#8212;|&#x2014;/i;
const FENCE = /^[ \t]*(`{3,}|~{3,})/;
const NUMBERED = /^\s*\d+[.)](?:\s|$)/;
const BOLD = /\*\*\S|\S\*\*|__\S[^_]*\S__|<(?:strong|b)(?:\s[^>]*)?>/i;

/**
 * Replaces inline code spans with spaces so the rules below see only prose. A span opened by a run of N backticks
 * closes at the next run of exactly N, per CommonMark. An unclosed run is literal text.
 * @param {string} line
 * @returns {string}
 */
export function stripCodeSpans(line) {
	let out = "";
	let i = 0;
	while (i < line.length) {
		if (line[i] !== "`") {
			out += line[i];
			i++;
			continue;
		}
		let run = 0;
		while (line[i + run] === "`") run++;
		const ticks = "`".repeat(run);
		let close = line.indexOf(ticks, i + run);
		while (close !== -1 && line[close + run] === "`") {
			let skip = close;
			while (line[skip] === "`") skip++;
			close = line.indexOf(ticks, skip);
		}
		if (close === -1) {
			out += ticks;
			i += run;
			continue;
		}
		out += " ".repeat(close + run - i);
		i = close + run;
	}
	return out;
}

/**
 * Checks one markdown document. Returns problems as `<line>: <rule>` with 1-based line numbers.
 * @param {string} text
 * @returns {string[]}
 */
export function checkProse(text) {
	/** @type {string[]} */
	const problems = [];
	/** @type {{ char: string, length: number, at: number } | undefined} */
	let fence;
	const lines = text.split("\n");
	for (const [index, line] of lines.entries()) {
		const at = index + 1;
		if (EM_DASH.test(line)) problems.push(`${at}: em dash`);
		const marker = FENCE.exec(line)?.[1];
		if (fence) {
			if (marker && marker[0] === fence.char && marker.length >= fence.length && line.trim() === marker)
				fence = undefined;
			continue;
		}
		if (marker) {
			fence = { char: marker[0] ?? "`", length: marker.length, at };
			continue;
		}
		const prose = stripCodeSpans(line);
		if (prose.includes(";")) problems.push(`${at}: semicolon outside code`);
		if (BOLD.test(prose)) problems.push(`${at}: bold`);
		if (NUMBERED.test(line)) problems.push(`${at}: numbered list`);
	}
	if (fence) problems.push(`${fence.at}: unclosed code fence`);
	return problems;
}

/**
 * Checks docs/**\/*.md and AGENTS.md below `root`.
 * @param {string} root
 * @returns {string[]}
 */
export function checkProseAt(root) {
	const files = listFiles(root, "docs", (name) => name.endsWith(".md"));
	if (existsSync(join(root, "AGENTS.md"))) files.push("AGENTS.md");
	return files.flatMap((path) =>
		checkProse(readFileSync(join(root, path), "utf8")).map((problem) => `${path}:${problem}`),
	);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	report("check-prose", checkProseAt(process.argv[2] ?? process.cwd()));
}

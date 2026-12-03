// The commit rules from AGENTS.md "Conventions": a subject of 72 characters or less, no attribution trailers, no
// "Generated with", no em dashes. Run by .githooks/commit-msg. Usage: node scripts/check-commit-msg.mjs <message file>
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { report } from "./lib.mjs";

const SCISSORS = /^# -+ >8 -+$/;

/**
 * Checks a commit message as git hands it to the commit-msg hook. Comment lines and everything below the scissors line
 * are ignored, as git's default cleanup drops them.
 * @param {string} message
 * @returns {string[]}
 */
export function checkCommitMessage(message) {
	/** @type {string[]} */
	const problems = [];
	const all = message.split("\n");
	const cut = all.findIndex((line) => SCISSORS.test(line));
	const lines = (cut === -1 ? all : all.slice(0, cut)).filter((line) => !line.startsWith("#"));
	const subject = lines.find((line) => line.trim() !== "");
	if (subject === undefined) problems.push("the message is empty");
	else if ([...subject].length > 72) problems.push(`the subject is ${[...subject].length} characters, the limit is 72`);
	for (const line of lines) {
		if (/^\s*co-authored-by:/i.test(line)) problems.push(`attribution trailer: ${line.trim()}`);
		if (/generated with/i.test(line)) problems.push(`"Generated with" line: ${line.trim()}`);
		if (line.includes("—")) problems.push(`em dash: ${line.trim()}`);
	}
	return problems;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const file = process.argv[2];
	if (file === undefined) report("commit-msg", ["usage: check-commit-msg.mjs <message file>"]);
	else report("commit-msg", checkCommitMessage(readFileSync(file, "utf8")));
}

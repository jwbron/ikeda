// npm audit with an approved exceptions list (audit-exceptions.json), for check:all. Fails on an advisory the list
// does not name, on an entry whose pins no longer match pins.json (expired, recheck it), and on an entry npm audit no
// longer reports (stale, delete it). A failed or unreadable npm audit is a failure, never a pass.
// Usage: node scripts/check-audit.mjs [root] [audit json file, default: run npm audit --json in root]
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { report } from "./lib.mjs";

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
function record(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? /** @type {Record<string, unknown>} */ (value)
		: {};
}

/**
 * Reads the advisories out of parsed `npm audit --json` output as `package advisory-id` keys. Throws when the output
 * is not an audit report (npm prints `{"error": ...}` when the registry is unreachable).
 * @param {unknown} audit
 * @returns {Set<string>}
 */
export function reportedAdvisories(audit) {
	const top = record(audit);
	if ("error" in top) {
		const error = record(top.error);
		const said = [top.message, error.summary, error.detail, error.code].find(
			(text) => typeof text === "string" && text,
		);
		throw new Error(`npm audit failed: ${String(said ?? JSON.stringify(audit))}`);
	}
	if (top.vulnerabilities === undefined || top.metadata === undefined)
		throw new Error("npm audit printed no vulnerabilities report");
	/** @type {Set<string>} */
	const found = new Set();
	for (const [name, entry] of Object.entries(record(top.vulnerabilities))) {
		const via = record(entry).via;
		for (const cause of Array.isArray(via) ? via : []) {
			if (typeof cause === "string") continue; // a dependent of a vulnerable package, reported under that package
			const advisory = record(cause);
			const url = typeof advisory.url === "string" ? advisory.url : "";
			const id = /GHSA(?:-[0-9a-z]{4}){3}$/.exec(url)?.[0] ?? `npm-${String(advisory.source)}`;
			found.add(`${typeof advisory.name === "string" ? advisory.name : name} ${id}`);
		}
	}
	return found;
}

/**
 * Compares parsed npm audit output with the parsed exceptions list and the parsed pins.json.
 * @param {unknown} audit
 * @param {unknown} exceptions
 * @param {unknown} pins
 * @returns {string[]}
 */
export function checkAudit(audit, exceptions, pins) {
	/** @type {string[]} */
	const problems = [];
	const reported = reportedAdvisories(audit);
	const entries = record(exceptions).exceptions;
	if (!Array.isArray(entries)) return ["audit-exceptions.json has no exceptions array"];
	const pinned = record(pins);
	/** @type {Set<string>} */
	const listed = new Set();
	for (const raw of entries) {
		const entry = record(raw);
		const key = `${String(entry.package)} ${String(entry.advisory)}`;
		listed.add(key);
		if (typeof entry.reason !== "string" || entry.reason.trim() === "") problems.push(`exception ${key} has no reason`);
		const expires = Object.entries(record(entry.expires));
		if (expires.length === 0) problems.push(`exception ${key} names no pins in expires`);
		for (const [name, version] of expires) {
			if (pinned[name] !== version)
				problems.push(
					`exception ${key} expired: it was approved for ${name} ${String(version)}, pins.json says ${String(pinned[name] ?? "nothing")}; recheck the advisory and update the entry`,
				);
		}
		if (!reported.has(key))
			problems.push(`exception ${key} is stale: npm audit no longer reports it; delete the entry`);
	}
	for (const key of [...reported].sort()) {
		if (!listed.has(key))
			problems.push(`advisory ${key} is not in audit-exceptions.json; fix it or get an exception approved`);
	}
	return problems;
}

/**
 * Runs `npm audit --json` in root and parses it. npm exits non-zero whenever it finds advisories, so the exit status
 * alone says nothing; a missing npm, empty output, or unparsable output throws.
 * @param {string} root
 * @returns {unknown}
 */
export function runNpmAudit(root) {
	const result = spawnSync("npm", ["audit", "--json"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	if (result.error) throw new Error(`npm audit could not start: ${result.error.message}`);
	try {
		return JSON.parse(result.stdout);
	} catch {
		throw new Error(
			`npm audit exited with ${result.status ?? result.signal} and printed no JSON report: ${result.stderr.trim().slice(0, 500)}`,
		);
	}
}

/**
 * @param {string} root
 * @param {string} [auditFile]
 * @returns {string[]}
 */
export function checkAuditAt(root, auditFile) {
	const read = (/** @type {string} */ path) => JSON.parse(readFileSync(path, "utf8"));
	try {
		const audit = auditFile === undefined ? runNpmAudit(root) : read(auditFile);
		return checkAudit(audit, read(join(root, "audit-exceptions.json")), read(join(root, "pins.json")));
	} catch (error) {
		return [`FAILED, ${error instanceof Error ? error.message : String(error)}`];
	}
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	report("check-audit", checkAuditAt(process.argv[2] ?? process.cwd(), process.argv[3]));
}

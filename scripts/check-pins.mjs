// Fails on a dependency range in package.json, a mismatch with pins.json, or a lifecycle script (docs/plan.md P1).
// Also fails when the installed pi is not the pinned one, or when a pinned package pi itself depends on (typebox,
// which pi supplies to extensions) drifts from the version pi declares.
// Usage: node scripts/check-pins.mjs [root] [pi package.json, default <root>/node_modules/<pi>/package.json]
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { report } from "./lib.mjs";

const PI = "@earendil-works/pi-coding-agent";
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

// Scripts npm runs on its own during install, pack, publish, version, and uninstall.
const LIFECYCLE = new Set([
	"preinstall",
	"install",
	"postinstall",
	"prepublish",
	"preprepare",
	"prepare",
	"postprepare",
	"prepack",
	"pack",
	"postpack",
	"prepublishOnly",
	"publish",
	"postpublish",
	"preversion",
	"version",
	"postversion",
	"preuninstall",
	"uninstall",
	"postuninstall",
	"dependencies",
]);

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
 * Checks a parsed package.json against a parsed pins.json and the installed pi's parsed package.json (undefined when
 * pi is not installed).
 * @param {unknown} pkg
 * @param {unknown} pins
 * @param {unknown} installedPi
 * @returns {string[]}
 */
export function checkPins(pkg, pins, installedPi) {
	/** @type {string[]} */
	const problems = [];
	const manifest = record(pkg);
	for (const field of DEPENDENCY_FIELDS) {
		for (const [name, version] of Object.entries(record(manifest[field]))) {
			if (typeof version !== "string" || !EXACT.test(version))
				problems.push(`package.json ${field}.${name} is ${JSON.stringify(version)}, not an exact version`);
		}
	}
	const pinned = Object.entries(record(pins));
	if (pinned.length === 0) problems.push("pins.json names no packages");
	for (const [name, version] of pinned) {
		const declared = DEPENDENCY_FIELDS.filter((field) => name in record(manifest[field]));
		if (declared.length === 0) problems.push(`pins.json pins ${name}, which package.json does not declare`);
		for (const field of declared) {
			const actual = record(manifest[field])[name];
			if (actual !== version)
				problems.push(`package.json ${field}.${name} is ${JSON.stringify(actual)}, pins.json says ${version}`);
		}
	}
	const piPin = record(pins)[PI];
	if (installedPi === undefined) problems.push(`${PI} is not installed, run npm run setup`);
	else {
		const pi = record(installedPi);
		if (pi.version !== piPin)
			problems.push(`installed ${PI} is ${JSON.stringify(pi.version)}, pins.json says ${piPin}`);
		const piDependencies = record(pi.dependencies);
		for (const [name, version] of pinned) {
			if (name in piDependencies && piDependencies[name] !== version)
				problems.push(`pins.json pins ${name} at ${version}, pi ${piPin} depends on ${piDependencies[name]}`);
		}
	}
	const scripts = record(manifest.scripts);
	for (const name of Object.keys(scripts)) {
		const hookOf = /^(?:pre|post)(.+)$/.exec(name)?.[1];
		if (LIFECYCLE.has(name)) problems.push(`package.json has the lifecycle script ${name}`);
		else if (hookOf !== undefined && hookOf in scripts)
			problems.push(`package.json has ${name}, which npm runs automatically around ${hookOf}`);
	}
	return problems;
}

/**
 * Reads package.json, pins.json, and the installed pi's package.json, and checks them.
 * @param {string} root
 * @param {string} [piManifest]
 * @returns {string[]}
 */
export function checkPinsAt(root, piManifest = join(root, "node_modules", PI, "package.json")) {
	const read = (/** @type {string} */ path) => JSON.parse(readFileSync(path, "utf8"));
	const installedPi = existsSync(piManifest) ? read(piManifest) : undefined;
	return checkPins(read(join(root, "package.json")), read(join(root, "pins.json")), installedPi);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	report("check-pins", checkPinsAt(process.argv[2] ?? process.cwd(), process.argv[3]));
}

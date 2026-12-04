// Host names as srt's proxy dials them (docs/plan.md P2a `sandbox/srt.ts` and P5 `net/decider.ts`, G-0.7). Pure. Kept
// outside the spawn areas so the network plane (`net/`) and the foreign-tool gate (`gate/egress.ts`) share one spelling
// of a host with `sandbox/network.ts`, which re-exports these.
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { withoutZone } from "./addresses.ts";

/** The host as srt will dial it: WHATWG host parsing, brackets removed, `::ffff:` mapped, trailing dot removed. */
export function canonicalHost(raw: string): string | undefined {
	const bracketed = raw.includes(":") && !raw.startsWith("[") ? `[${raw}]` : raw;
	let host: string;
	try {
		host = new URL(`http://${bracketed}/`).hostname;
	} catch {
		return undefined;
	}
	if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(host);
	if (mapped?.[1]) host = mapped[1];
	const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
	if (hex?.[1] && hex[2]) {
		const high = Number.parseInt(hex[1], 16);
		const low = Number.parseInt(hex[2], 16);
		host = `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
	}
	while (host.endsWith(".")) host = host.slice(0, -1);
	return host.toLowerCase();
}

export const isLocalhostName = (host: string): boolean => host === "localhost" || host.endsWith(".localhost");

export const RESERVED_SUFFIX = ".ikeda.internal";

/** Whether a canonical host name is `ikeda.internal` or under it. */
export const isReservedName = (name: string): boolean =>
	name === RESERVED_SUFFIX.slice(1) || name.endsWith(RESERVED_SUFFIX);

/**
 * A DNS host name: dot-separated labels of letters, digits, `-`, and `_`, at most 63 bytes each and 253 in all, no
 * label starting or ending with `-`. A canonical host (`canonicalHost`) that is not one, or an IP literal, is refused
 * by the network plane, whose tree keys (`state/tree.ts`) hold only such names.
 */
const DNS_NAME = /^(?=.{1,253}$)[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)*$/;

export const isDnsName = (host: string): boolean => DNS_NAME.test(host);

/** A `:<port>` suffix's port, 1 to 65535, or undefined when it is not one. */
function portOf(text: string): number | undefined {
	if (!/^\d{1,5}$/.test(text)) return undefined;
	const port = Number(text);
	return port >= 1 && port <= 65535 ? port : undefined;
}

/**
 * A `deniedDomains` entry split into its host pattern and port as srt splits it (`splitDomainPatternPort`): a bracketed
 * IPv6 literal may take a port, an unbracketed one (two or more colons) never does, an IPv6 literal's zone is dropped
 * (`withoutZone`), and a suffix that is not a port is left in the pattern, which then matches nothing.
 */
function splitEntry(entry: string): { pattern: string; port: number | undefined } {
	if (entry.startsWith("[")) {
		const close = entry.indexOf("]");
		if (close < 0) return { pattern: entry, port: undefined };
		const inner = withoutZone(entry.slice(1, close));
		const rest = entry.slice(close + 1);
		if (rest === "") return { pattern: inner, port: undefined };
		const port = rest.startsWith(":") ? portOf(rest.slice(1)) : undefined;
		return port === undefined ? { pattern: entry, port: undefined } : { pattern: inner, port };
	}
	const last = entry.lastIndexOf(":");
	if (last >= 0 && entry.indexOf(":") !== last) return { pattern: withoutZone(entry), port: undefined };
	if (last < 0) return { pattern: entry, port: undefined };
	const port = portOf(entry.slice(last + 1));
	return port === undefined ? { pattern: entry, port: undefined } : { pattern: entry.slice(0, last), port };
}

/** Whether an entry's port allows a match: it has none, it is `port`, or `port` is not known. */
const portMatches = (entryPort: number | undefined, port: number | undefined): boolean =>
	entryPort === undefined || port === undefined || entryPort === port;

/**
 * Whether a canonical host matches a `deniedDomains` entry: the entry's host itself or any name under it. An entry may
 * start with `*.` (srt's spelling, matching the same names), may be srt's deny-all `*`, and may end with `:<port>`,
 * which then matches that port only, and every port when the port is not known.
 */
export function matchesDeniedDomain(host: string, port: number | undefined, entries: readonly string[]): boolean {
	return entries.some((entry) => {
		const { pattern, port: entryPort } = splitEntry(entry);
		if (!portMatches(entryPort, port)) return false;
		if (pattern === "*") return true;
		const name = canonicalHost(pattern.replace(/^\*\./, ""));
		if (name === undefined || name.length === 0) return false;
		return host === name || host.endsWith(`.${name}`);
	});
}

/**
 * Whether an address a name resolved to is named by a `deniedDomains` entry: an IP literal entry for the same address
 * in any spelling, zones ignored on both (as srt's resolved-address guard applies `ipLiteralRules`), or srt's deny-all
 * `*`, on the entry's port when it has one. An address that does not parse matches nothing here (`isDeniedAddress`
 * refuses it).
 */
export function matchesDeniedAddress(address: string, port: number | undefined, entries: readonly string[]): boolean {
	const unbracketed = address.startsWith("[") && address.endsWith("]") ? address.slice(1, -1) : address;
	const ip = canonicalHost(withoutZone(unbracketed));
	if (ip === undefined || isIP(ip) === 0) return false;
	return entries.some((entry) => {
		const { pattern, port: entryPort } = splitEntry(entry);
		if (!portMatches(entryPort, port)) return false;
		if (pattern === "*") return true;
		const literal = canonicalHost(pattern);
		return literal !== undefined && isIP(literal) !== 0 && literal === ip;
	});
}

/** The longest host a tree key holds as itself. */
export const MAX_KEY_HOST_LENGTH = 200;

/**
 * A host as the tree's keys hold it (`firstContact.<host>`, `budgets.netHost:<host>`): itself when it is at most
 * `MAX_KEY_HOST_LENGTH` bytes and starts with a letter or digit, as `state/tree.ts` names must, and otherwise
 * `sha256:` and the first 32 hex digits of its SHA-256, which no host name spells since none holds a colon.
 */
export function hostKeyName(host: string): string {
	if (host.length <= MAX_KEY_HOST_LENGTH && /^[a-z0-9]/.test(host)) return host;
	return `sha256:${createHash("sha256").update(host).digest("hex").slice(0, 32)}`;
}

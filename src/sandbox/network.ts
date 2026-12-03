// The P2a network rules (docs/plan.md P2a `sandbox/srt.ts`, G-0.7). Pure: srt calls these from its proxy.
//
// The ask callback runs for any host no list decided. srt dials an IP literal without its resolved-address check
// (srt dist/sandbox/resolved-address-guard.js:144) and lets `localhost` names reach loopback on purpose (:162), and the
// callback gets the host as the client spelled it, so ikeda canonicalizes it the way srt will dial it and refuses
// every IP literal and every `localhost` name (orchestrator decision in G-0.7's review). In P2a nothing else is asked
// for either: hosts outside the registries and git hosts wait for the network plane (P5).
//
// The request decider lets registries and git hosts serve unauthenticated reads only: GET and HEAD, and git's
// upload-pack (fetch), never receive-pack (push).
import { isIP } from "node:net";

export type AskAnswer = true | { allow: false; reason: string };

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

/** The ask callback's answer for one host in P2a. */
export function askHost(raw: string): AskAnswer {
	const host = canonicalHost(raw);
	if (host === undefined || host.length === 0) return { allow: false, reason: `ikeda refused ${raw}: not a host name` };
	if (isIP(host) !== 0)
		return { allow: false, reason: `ikeda refused ${raw}: IP addresses are not reachable from the sandbox` };
	if (isLocalhostName(host))
		return { allow: false, reason: `ikeda refused ${raw}: localhost names are not reachable from the sandbox` };
	return {
		allow: false,
		reason: `ikeda refused ${raw}: only the configured registries and git hosts are reachable in this version`,
	};
}

export interface RequestDecision {
	action: "allow" | "deny";
	reason?: string;
}

/** Registries and git hosts serve reads only: GET, HEAD, and git's upload-pack, never receive-pack. */
export function fetchOnly(method: string, url: string): RequestDecision {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return { action: "deny", reason: "ikeda refused a request with an unparseable URL" };
	}
	const pushing =
		parsed.pathname.endsWith("/git-receive-pack") || parsed.searchParams.get("service") === "git-receive-pack";
	if (pushing) return { action: "deny", reason: "ikeda refused a git push: pushes go through the git broker" };
	const upper = method.toUpperCase();
	if (upper === "GET" || upper === "HEAD") return { action: "allow" };
	if (upper === "POST" && parsed.pathname.endsWith("/git-upload-pack")) return { action: "allow" };
	return {
		action: "deny",
		reason: `ikeda refused ${upper} ${parsed.host}: registries and git hosts are read-only from the sandbox in this version`,
	};
}

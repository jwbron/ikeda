// The P2a network rules (docs/plan.md P2a `sandbox/srt.ts`, G-0.7). srt calls these from its proxy. Pure, but for
// `BrokerAccess`, the broker channel's revocable names.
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

/** An address list in `dns.lookup`'s `all: true` form. */
export interface LookupAddress {
	address: string;
	family: number;
}

export type LookupCallback = (
	error: NodeJS.ErrnoException | null,
	address: string | LookupAddress[],
	family?: number,
) => void;

export type Lookup = (hostname: string, options: { all?: boolean; family?: number }, callback: LookupCallback) => void;

export const RESERVED_SUFFIX = ".ikeda.internal";

/** Whether an address is loopback: `127.0.0.0/8` or `::1`, in any spelling, `::ffff:` mapped forms included. */
export function isLoopbackAddress(address: string): boolean {
	const host = canonicalHost(address);
	if (host === undefined) return false;
	if (isIP(host) === 4) return host.startsWith("127.");
	return host === "::1";
}

const notFound = (hostname: string): NodeJS.ErrnoException => {
	const error: NodeJS.ErrnoException = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
	error.code = "ENOTFOUND";
	return error;
};

/**
 * srt's `network.resolve` seam (G-0.7, absent from srt's published types): the broker channel's live names (`hosts`,
 * read at every lookup, so a revoked channel stops resolving at once) resolve to host loopback, any other name under
 * `ikeda.internal` does not resolve at all (it never reaches the host's resolver), and everything else goes to
 * `lookup`. A name `lookup` answers with any loopback address does not resolve either, since srt's allow list carries
 * the channel's loopback address and port (`startDomains`), and only the channel's names may reach it.
 */
export function brokerResolve(hosts: () => readonly string[], lookup: Lookup): Lookup {
	return (hostname, options, callback) => {
		const name = hostname.toLowerCase().replace(/\.$/, "");
		if (hosts().some((host) => host.toLowerCase() === name)) {
			if (options.all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
			else callback(null, "127.0.0.1", 4);
			return;
		}
		if (isReservedName(name)) {
			callback(notFound(hostname), options.all ? [] : "");
			return;
		}
		lookup(hostname, options, (error, address, family) => {
			if (error) {
				callback(error, address, family);
				return;
			}
			const addresses = typeof address === "string" ? [address] : address.map((entry) => entry.address);
			if (addresses.some(isLoopbackAddress)) {
				callback(notFound(hostname), options.all ? [] : "");
				return;
			}
			callback(null, address, family);
		});
	};
}

/** Whether a canonical host name is `ikeda.internal` or under it. */
const isReservedName = (name: string): boolean => name === RESERVED_SUFFIX.slice(1) || name.endsWith(RESERVED_SUFFIX);

/** The allow-list entries for the broker channel: its names on its port. */
export const brokerDomains = (hosts: readonly string[], port: number): string[] =>
	hosts.map((host) => `${host}:${port}`);

/**
 * The broker channel as srt's proxy sees it: its names and its port, until `revoke` empties them for good. srt's
 * resolve seam and request decider read it at every lookup and request, so the session revokes it before the channel
 * releases its loopback port, and no request is forwarded to whatever binds the port next.
 */
export class BrokerAccess {
	private live: readonly string[];
	private readonly port: number;

	constructor(hosts: readonly string[], port: number) {
		this.live = hosts.map((host) => host.toLowerCase());
		this.port = port;
	}

	/** The channel's names, or none once revoked. */
	hosts(): readonly string[] {
		return this.live;
	}

	/** The channel's names on its port (`brokerDomains`), or none once revoked. */
	listeners(): string[] {
		return brokerDomains(this.live, this.port);
	}

	revoke(): void {
		this.live = [];
	}
}

/**
 * The request decider: the broker channel's live listeners (its names on its port, `brokerDomains`) pass over https
 * whatever the method, since the channel checks its token and its brokers judge their own requests. An IP literal is
 * refused first, whatever its port or the listeners, since srt's allow list carries the channel's loopback address
 * (`startDomains`) for its resolved-address check only. Any other name under `ikeda.internal` (a channel name on
 * another port, over plain http, or after the channel was revoked) is refused too. Everything else is `fetchOnly`.
 */
export function decideRequest(method: string, url: string, brokerListeners: readonly string[]): RequestDecision {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return { action: "deny", reason: "ikeda refused a request with an unparseable URL" };
	}
	const host = parsed.host.toLowerCase();
	const name = canonicalHost(parsed.hostname);
	if (name === undefined || name.length === 0)
		return { action: "deny", reason: "ikeda refused a request without a host name" };
	if (isIP(name) !== 0)
		return { action: "deny", reason: `ikeda refused ${host}: IP addresses are not reachable from the sandbox` };
	if (parsed.protocol === "https:" && brokerListeners.some((listener) => listener.toLowerCase() === host))
		return { action: "allow" };
	if (isReservedName(name))
		return { action: "deny", reason: `ikeda refused ${host}: it is not a live broker listener` };
	return fetchOnly(method, url);
}

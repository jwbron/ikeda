// The network policy every broker dial passes on the host (docs/plan.md P6, design "Credentials and brokers"): the git
// broker's upstream requests and the GitHub REST facts client both go through `dialPinned`, so neither reaches a host
// the policy refuses.
//
// A host is refused when `deniedDomains` names it. Otherwise it is resolved here, within `DNS_TIMEOUT_MS` and the
// caller's signal, every address is checked (`UpstreamNetwork.deniedAddress`, `isDeniedAddress` in production, and
// `deniedDomains`' IP entries), and the connection is pinned to the checked addresses, so a second resolution cannot
// send it elsewhere. A redirect is never followed.
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { pipeline, Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { canonicalHost, matchesDeniedAddress, matchesDeniedDomain } from "../net/host.ts";

/** How long resolving an upstream's host name may take. */
export const DNS_TIMEOUT_MS = 10_000;

/** The network policy every broker dial passes (`vetUpstream`). */
export interface UpstreamNetwork {
	/** The policy's `network.deniedDomains`. */
	deniedDomains: () => readonly string[];
	/** Every address a host name resolves to on the host. */
	lookup: (host: string) => Promise<readonly string[]>;
	/**
	 * Why an address an upstream resolves to is refused, or undefined. In production `isDeniedAddress` with this host's
	 * own addresses. Tests allow their loopback fixture servers here, and nowhere else.
	 */
	deniedAddress: (ip: string) => string | undefined;
}

/** A refusal of a dial in ikeda's own words. `detail` goes to the audit log only. */
export class UpstreamRefusal extends Error {
	readonly detail: string | undefined;
	constructor(message: string, detail?: string) {
		super(message);
		this.detail = detail;
	}
}

/**
 * `network.lookup(host)`, ended by `signal` (rejecting with its reason) and by `timeoutMs` (rejecting with an
 * `UpstreamRefusal`), so a stalled resolution holds nothing past either.
 */
function lookupWithin(
	network: UpstreamNetwork,
	host: string,
	signal: AbortSignal | undefined,
	timeoutMs: number,
): Promise<readonly string[]> {
	if (signal?.aborted) return Promise.reject(signal.reason);
	return new Promise((resolve, reject) => {
		let done = false;
		const finish = (settle: () => void) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			settle();
		};
		const onAbort = () => finish(() => reject(signal?.reason));
		const timer = setTimeout(
			() => finish(() => reject(new UpstreamRefusal(`${host} did not resolve within ${timeoutMs} ms`))),
			timeoutMs,
		);
		signal?.addEventListener("abort", onAbort, { once: true });
		network.lookup(host).then(
			(addresses) => finish(() => resolve(addresses)),
			() => finish(() => reject(new UpstreamRefusal(`${host} could not be resolved`))),
		);
	});
}

/**
 * The addresses `url` may be dialed at: its host is refused when `deniedDomains` names it, and otherwise resolved here
 * (`lookupWithin`), every address checked. Throws an `UpstreamRefusal` on any refusal, a failed or stalled resolution,
 * or no address, and the signal's reason once it aborts.
 */
export async function vetUpstream(
	url: URL,
	network: UpstreamNetwork,
	signal: AbortSignal | undefined,
	dnsTimeoutMs: number = DNS_TIMEOUT_MS,
): Promise<readonly string[]> {
	const host = canonicalHost(url.hostname);
	if (host === undefined || host.length === 0) throw new UpstreamRefusal("the upstream has no host name");
	const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
	const denied = network.deniedDomains();
	if (matchesDeniedDomain(host, port, denied)) throw new UpstreamRefusal(`the policy denies ${host}`);
	const addresses = isIP(host) !== 0 ? [host] : await lookupWithin(network, host, signal, dnsTimeoutMs);
	if (addresses.length === 0) throw new UpstreamRefusal(`${host} resolves to no address`);
	for (const address of addresses) {
		const why = network.deniedAddress(address);
		if (why !== undefined) throw new UpstreamRefusal(`${host} resolves to a refused address`, why);
		if (matchesDeniedAddress(address, port, denied)) throw new UpstreamRefusal(`the policy denies ${host}`);
	}
	return addresses;
}

/** A `lookup` that answers only with `addresses`, already checked, so the connection goes nowhere else. */
function pinnedLookup(addresses: readonly string[]): LookupFunction {
	return (_hostname, options, callback) => {
		const family = options.family === 4 || options.family === 6 ? options.family : 0;
		const entries = addresses
			.map((address) => ({ address, family: isIP(address) }))
			.filter((entry) => family === 0 || entry.family === family);
		const first = entries[0];
		if (!first) {
			callback(Object.assign(new Error("no checked address of this family"), { code: "ENOTFOUND" }), "", 0);
			return;
		}
		if (options.all)
			(callback as (error: null, addresses: { address: string; family: number }[]) => void)(null, entries);
		else callback(null, first.address, first.family);
	};
}

/** An upstream request and its answer. */
export interface PinnedExchange {
	request: ReturnType<typeof httpRequest>;
	response: Promise<IncomingMessage>;
}

/** How one pinned request is made. */
export interface PinnedRequestOptions {
	method: string;
	headers: Record<string, string>;
	signal: AbortSignal | undefined;
}

/**
 * One request to `url`, dialed only at `addresses`, which `vetUpstream` checked. Never follows a redirect, and does no
 * lookup of its own. The request is not ended: the caller writes its body and ends it. `response` rejects with an
 * `UpstreamRefusal` when the request fails, and `signal` ends both.
 */
export function requestPinned(url: URL, addresses: readonly string[], options: PinnedRequestOptions): PinnedExchange {
	const make = url.protocol === "https:" ? httpsRequest : httpRequest;
	let resolveResponse: (res: IncomingMessage) => void = () => {};
	let rejectResponse: (error: Error) => void = () => {};
	const response = new Promise<IncomingMessage>((resolve, reject) => {
		resolveResponse = resolve;
		rejectResponse = reject;
	});
	const request = make(
		url,
		{
			method: options.method,
			headers: options.headers,
			agent: false,
			lookup: pinnedLookup(addresses),
			...(options.signal ? { signal: options.signal } : {}),
		},
		resolveResponse,
	);
	request.once("error", () => rejectResponse(new UpstreamRefusal("the upstream request failed")));
	return { request, response };
}

/** `vetUpstream`, then `requestPinned` at the checked addresses. */
export async function dialPinned(
	url: URL,
	network: UpstreamNetwork,
	options: PinnedRequestOptions & { dnsTimeoutMs?: number },
): Promise<PinnedExchange> {
	const addresses = await vetUpstream(url, network, options.signal, options.dnsTimeoutMs);
	return requestPinned(url, addresses, options);
}

/** Statuses whose answer has no body, which `Response` refuses one for. */
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

/**
 * A `fetch` for the GitHub REST facts client (`github-facts.ts`) whose every request goes through `dialPinned`, so it
 * passes the same network policy as the git broker's. It sends no request body and never follows a redirect. It asks
 * for `Accept-Encoding: identity`. An answer gzipped anyway is decoded as a stream, so the reader's byte bound counts
 * decoded bytes, and an answer in any other encoding is refused.
 */
export function pinnedFetch(
	network: UpstreamNetwork,
	dnsTimeoutMs: number = DNS_TIMEOUT_MS,
): (url: string, init: RequestInit) => Promise<Response> {
	return async (url, init) => {
		if (init.body !== undefined && init.body !== null) throw new UpstreamRefusal("the pinned fetch sends no body");
		const headers: Record<string, string> = {};
		new Headers(init.headers).forEach((value, name) => {
			headers[name] = value;
		});
		headers["accept-encoding"] = "identity";
		const { request, response } = await dialPinned(new URL(url), network, {
			method: init.method ?? "GET",
			headers,
			signal: init.signal ?? undefined,
			dnsTimeoutMs,
		});
		request.end();
		const answer = await response;
		const status = answer.statusCode ?? 0;
		if (status < 200 || status > 599) {
			answer.destroy();
			throw new UpstreamRefusal(`the upstream answered with status ${status}`);
		}
		const answerHeaders = new Headers();
		for (const [name, value] of Object.entries(answer.headers)) {
			if (value === undefined) continue;
			for (const one of Array.isArray(value) ? value : [value]) answerHeaders.append(name, one);
		}
		if (NULL_BODY_STATUSES.has(status)) {
			answer.destroy();
			return new Response(null, { status, headers: answerHeaders });
		}
		const encoding = (answerHeaders.get("content-encoding") ?? "").trim().toLowerCase();
		if (encoding === "" || encoding === "identity")
			return new Response(Readable.toWeb(answer) as ReadableStream<Uint8Array>, { status, headers: answerHeaders });
		if (encoding !== "gzip" && encoding !== "x-gzip") {
			answer.destroy();
			throw new UpstreamRefusal("the upstream answered in an unsupported Content-Encoding");
		}
		answerHeaders.delete("content-encoding");
		answerHeaders.delete("content-length");
		const gunzip = createGunzip();
		pipeline(answer, gunzip, () => undefined);
		return new Response(Readable.toWeb(gunzip) as ReadableStream<Uint8Array>, { status, headers: answerHeaders });
	};
}

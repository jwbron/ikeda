// The network plane (docs/plan.md P5 `net/decider.ts`, design "Network"): srt's ask callback (`ask`) and request
// decider (`decide`, srt's `filterRequest`) for the open network.
//
// First contact. The ask callback gets each host no list decided, before srt resolves it. It canonicalizes the host as
// srt will dial it and refuses an invalid name, every IP literal, every `localhost` name (srt's address check skips
// both, G-0.7), every `ikeda.internal` name that is not a live broker listener, and every `deniedDomains` name. A live
// broker listener passes without the judge. Any other host is a first contact, judged once per exact host for the whole
// session tree and recorded in the tree service (`firstContact.<host>`, a long name or one starting with `_` hashed by
// `hostKeyName`, as are the per-host budget keys), so another process, or a later request, never judges it again and
// a denied host is never resolved. An unavailable judge refuses without recording, so the host is judged again once
// the judge is back. Concurrent first contacts with one host share one judge call. P3a serializes foreground commands
// (L-117) and `background.ts` is deferred (L-128), so the active foreground command is the one that opened the
// connection, and the judge is shown it (L-027), as it was when srt called the callback, before anything was awaited.
//
// Requests. A live broker listener over https passes at once, its body unread, so the broker can stream it. Then IP
// literals, `localhost`, other `ikeda.internal` names, denied domains, WebSocket upgrades (an `Upgrade` or any
// `Sec-WebSocket-*` header), and a GET, HEAD, or OPTIONS carrying a body the request does not show
// (`info.unshownBody`) are refused. Every host, a policy registry included, passes its first contact (`ask`) first.
// Only an unauthenticated GET (no `authorization`, `proxy-authorization`, or `cookie` header) can pass unjudged. In a
// subagent (`isChild`) every other method, HEAD included, is an off-machine write the policy's
// `subagents.offMachineWrites: deny` refuses (`floor/repo.ts` `CHILD_OFF_MACHINE_WRITE`) as soon as `decide` reads
// its method: before `decide`'s own first-contact check, its budgets, and the judge, so nothing is judged or charged
// for it. The method comes too late to spare the host its first contact, though. srt's proxy runs its host filter,
// which calls the ask callback (`ask`), before the request decider for every connection: at an HTTPS CONNECT, before
// it resolves the tunnel's target and before TLS termination shows any method, and at a plain-HTTP request too (srt
// 0.0.83 dist/sandbox/http-proxy.js:292 and :600, then `filterRequest` at :707). A first contact is judged before
// the name is resolved (R-3), so a child's first contact with a host is judged and recorded even when the only request
// it then sends is refused here. In the root every other method, HEAD included, is judged on every call as an
// off-machine write, its body read and shown whole: a body over `MAX_JUDGED_BODY_BYTES`, or one whose base64 form is
// over the judge's field limit, is refused, so the judge never allows a body it saw only part of. A GET is judged when it carries credentials, when its URL is over
// `MAX_UNJUDGED_URL_BYTES`, or when its client-chosen bytes (`clientChosenBytes`) would pass the host's allowance or the
// tree's. A policy registry is exempt from the host allowance for a plain GET (at most `REGISTRY_PLAIN_EXTRA_BYTES` of
// query and headers), never from the tree's. The check and the charge of a GET are one atomic step of the tree service
// (`chargeIfWithin`), so two processes, or the proxy and the foreign-tool gate, never both spend the same remaining
// allowance. A judged allow past an allowance raises it by `BUDGET_GRANT_BYTES`. Every allowed request is charged to
// the tree's counters (`state/tree.ts` `budgets.*`), which only grow. A judged request's charges and grants are one
// atomic step as well, made right after the close is checked, so a close cannot land between two of its writes. The judge is shown the headers as the client sent
// them (`info.rawHeaders`), a repeated header once per line.
//
// Effects are injected: the tree service (`TreeStore`, the shape of `state/tree.ts` `TreeClient`), the judge (which
// applies the mode, and never caches a verdict for an off-machine write), the broker channel's live listeners, the
// active foreground command, a check before every allow no judge decides now (`beforeAllow`: a recorded first contact
// and a GET within the budgets, refused when it names a reason, as a child's unreadable mode does), and whether the
// session closed: once it has, every first contact and request is refused,
// checked on entry and again before a verdict is recorded, a charge is made, or an allow is returned, so traffic stops
// at the close and not only once the session's processes are gone. Anything that throws refuses.
import { isIP } from "node:net";
import { CHILD_OFF_MACHINE_WRITE } from "../floor/repo.ts";
import { UNTRUSTED_FIELD_BYTES, utf8Length } from "../judge/prompt.ts";
import type { AskAnswer, RequestDecision } from "../sandbox/network.ts";
import type { BudgetCharge } from "../state/tree.ts";
import { canonicalHost, hostKeyName, isDnsName, isLocalhostName, isReservedName, matchesDeniedDomain } from "./host.ts";

/**
 * The tree service as the network plane uses it: `state/remote-tree.ts` `SharedTree`, the root's own service or, in a
 * child, the root's over the tree socket.
 */
export interface TreeStore {
	get(key: string): Promise<unknown>;
	set(key: string, value: unknown): Promise<void>;
	add(key: string, amount: number): Promise<number>;
	/** Charges every counter together if each stays within its limit, and returns the keys that would not. Atomic. */
	chargeIfWithin(charges: readonly BudgetCharge[]): Promise<string[]>;
}

/** The user policy's `network` block, as far as the plane uses it. */
export interface NetworkPolicy {
	deniedDomains: readonly string[];
	registries: readonly string[];
	budgets: { hostBytes: number; sessionBytes: number };
}

/** What opened the connection: the active foreground command, or a foreign tool (`gate/egress.ts`). */
export interface NetworkOrigin {
	command?: string;
	tool?: string;
}

export type NetworkJudgeRequest =
	| { kind: "firstContact"; host: string; port?: number; origin: NetworkOrigin }
	| {
			kind: "request";
			host: string;
			method: string;
			url: string;
			/** The header lines as the client sent them, a repeated header once per line. */
			headers: [string, string][];
			/** The body, as text, or base64 when it is not UTF-8 (`bodyEncoding`). Absent without a body. */
			body?: string;
			bodyEncoding?: "utf8" | "base64";
			/** Why the request is judged. */
			why: string[];
			/** True for every method but GET: the judge never caches its allow. */
			offMachineWrite: boolean;
			origin: NetworkOrigin;
	  };

/**
 * The judge's answer, as `judge/judge.ts` `JudgeDecision` gives it, or `policy` for a rule that decided without a model
 * call. An `unavailable` deny is not recorded as a first contact, so the host is asked about again.
 */
export interface NetworkVerdict {
	decision: "allow" | "deny";
	reason: string;
	source: "model" | "cache" | "policy" | "unavailable";
}

export type NetworkJudge = (request: NetworkJudgeRequest) => Promise<NetworkVerdict>;

/** The broker channel's live names and listeners (`sandbox/network.ts` `BrokerAccess`). */
export interface BrokerListeners {
	hosts(): readonly string[];
	listeners(): readonly string[];
}

export interface NetworkDeciderDeps {
	policy: NetworkPolicy;
	tree: TreeStore;
	judge: NetworkJudge;
	brokers?: BrokerListeners;
	/** The foreground command running now, which the judge is shown with a first contact. */
	activeCommand?: () => string | undefined;
	/**
	 * Whether the session closed. From then every first contact and request is refused, a seen host and a GET within
	 * the budgets included, and no verdict is recorded, even while the session's processes are still being stopped.
	 */
	closed: () => boolean;
	/**
	 * Asked before an allow no judge decides now: a first contact recorded as allowed, and a GET within the budgets
	 * before it is charged. Returns why nothing may pass, which refuses it, as a child's mode that cannot be read from
	 * the root does (P8). A judged request is asked through the judge instead.
	 */
	beforeAllow?: () => Promise<string | undefined>;
	/**
	 * Whether this pi process is a subagent, whose every request but a GET is refused as an off-machine write
	 * (`subagents.offMachineWrites: deny`).
	 */
	isChild?: boolean;
}

/** What srt's proxy hands `filterRequest` beside the request (srt `RequestInfo`), as far as the plane uses it. */
export interface NetworkRequestInfo {
	/** Set for a GET, HEAD, or OPTIONS that declares a body: true once it is known to carry bytes. */
	unshownBody?: () => Promise<boolean>;
	/** The request-target (path and query) as the client spelled it. */
	requestTarget?: string;
	/** The client's header lines as received: name, value, name, value, and so on. */
	rawHeaders?: string[];
}

/** The parts of a web `Request` the decider reads. */
export interface NetworkRequest {
	method: string;
	url: string;
	headers: Headers;
	body: ReadableStream<Uint8Array> | null;
}

/** A URL longer than this, in UTF-8 bytes, is judged. */
export const MAX_UNJUDGED_URL_BYTES = 2048;
/**
 * The largest request body read to show the judge, the judge's field limit (`judge/prompt.ts`), so the judge sees all
 * of a body it allows. A larger one is refused, and so is one whose base64 form passes the limit.
 */
export const MAX_JUDGED_BODY_BYTES = UNTRUSTED_FIELD_BYTES;
/** What a judged allow past an allowance adds to it. */
export const BUDGET_GRANT_BYTES = 8192;
/** The most query and header bytes a registry GET may carry and stay exempt from the host allowance. */
export const REGISTRY_PLAIN_EXTRA_BYTES = 1024;

/** Headers that carry credentials: a GET with one is judged. */
const CREDENTIAL_HEADERS: ReadonlySet<string> = new Set(["cookie", "authorization", "proxy-authorization"]);

export const firstContactKey = (host: string): string => `firstContact.${hostKeyName(host)}`;
export const hostBytesKey = (host: string): string => `budgets.netHost:${hostKeyName(host)}`;
export const hostGrantKey = (host: string): string => `budgets.netHostGrant:${hostKeyName(host)}`;
export const SESSION_BYTES_KEY = "budgets.netSession";
export const SESSION_GRANT_KEY = "budgets.netSessionGrant";

/** A host's labels beyond its last two, which the client chose: `a.b` of `a.b.example.com`. */
export function subdomainLabels(host: string): string {
	const labels = host.split(".");
	return labels.length > 2 ? labels.slice(0, -2).join(".") : "";
}

export interface ClientChosenParts {
	host: string;
	/** The path and query. */
	target: string;
	headers: Iterable<[string, string]>;
	bodyBytes: number;
}

/**
 * A header's client-chosen bytes: its name and value, `user-agent` and every other header included, except the three
 * whose values cannot carry data: `content-length` with a decimal value, `connection` with only `keep-alive` or
 * `close`, and `host` naming the request's own `host`, whose chosen labels are counted with the host.
 */
function headerBytes(name: string, value: string, host: string): number {
	const lower = name.toLowerCase();
	if (lower === "content-length" && /^\s*\d{1,20}\s*$/.test(value)) return 0;
	if (lower === "connection" && /^\s*(?:keep-alive|close)\s*$/i.test(value)) return 0;
	if (lower === "host" && canonicalHost(value.trim().replace(/:\d+$/, "")) === host) return 0;
	return utf8Length(name) + utf8Length(value);
}

/**
 * The bytes of a request the client chose: the host's labels beyond the registrable part (the last two), the path and
 * query, every header line (`headerBytes`, a repeated header once per line), and the body.
 */
export function clientChosenBytes(parts: ClientChosenParts): number {
	let bytes = utf8Length(subdomainLabels(parts.host)) + utf8Length(parts.target) + parts.bodyBytes;
	for (const [name, value] of parts.headers) bytes += headerBytes(name, value, parts.host);
	return bytes;
}

/** srt's flat `rawHeaders` (name, value, name, value) as pairs. */
function headerPairs(raw: readonly string[]): [string, string][] {
	const pairs: [string, string][] = [];
	for (let index = 0; index + 1 < raw.length; index += 2) pairs.push([raw[index] ?? "", raw[index + 1] ?? ""]);
	return pairs;
}

const carriesCredentials = (headers: Iterable<[string, string]>): boolean => {
	for (const [name] of headers) if (CREDENTIAL_HEADERS.has(name.toLowerCase())) return true;
	return false;
};

/** Why everything is refused once the session closed. */
const SESSION_CLOSED = "the session is closed";

const refuse = (host: string, why: string): { allow: false; reason: string } => ({
	allow: false,
	reason: `ikeda refused ${host}: ${why}`,
});

/** A tree counter's value, which must be a non-negative safe integer. */
async function counter(tree: TreeStore, key: string): Promise<number> {
	const value = await tree.get(key);
	if (value === null || value === undefined) return 0;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
		throw new Error(`the tree counter ${key} is not a count`);
	return value;
}

/** The limit of a charge the judge allowed past its allowance, which only the counter's own bound stops. */
export const UNLIMITED_CHARGE = Number.MAX_SAFE_INTEGER;

/**
 * Commits a judged request's charges and grants in one atomic step of the tree service (`chargeIfWithin`), so a close
 * between two writes cannot leave one committed without the other. Zero amounts are left out. Throws when a counter
 * would pass its bound, which refuses the request.
 */
async function commitJudged(tree: TreeStore, amounts: readonly { key: string; amount: number }[]): Promise<void> {
	const charges = amounts
		.filter(({ amount }) => amount > 0)
		.map(({ key, amount }) => ({ key, amount, limit: UNLIMITED_CHARGE }));
	if (charges.length === 0) return;
	const over = await tree.chargeIfWithin(charges);
	if (over.length > 0) throw new Error(`the tree counters ${over.join(", ")} are full`);
}

/**
 * The body, up to `max` bytes, or undefined when it is longer. The read is cancelled then without waiting: srt hands
 * the decider one branch of a tee, whose cancel settles only once the other branch is cancelled too.
 */
async function readBody(body: ReadableStream<Uint8Array> | null, max: number): Promise<Uint8Array | undefined> {
	if (!body) return new Uint8Array(0);
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > max) {
			void reader.cancel().catch(() => {});
			return undefined;
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}

/** A body as the judge sees it: UTF-8 text, a leading byte order mark kept, or base64 when it is not UTF-8. */
function showBody(bytes: Uint8Array): { body: string; bodyEncoding: "utf8" | "base64" } {
	try {
		return {
			body: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
			bodyEncoding: "utf8",
		};
	} catch {
		return { body: Buffer.from(bytes).toString("base64"), bodyEncoding: "base64" };
	}
}

/** An `Upgrade` header, `upgrade` in `Connection`, or any `Sec-WebSocket-*` header, in either list of headers. */
function isUpgrade(headers: Headers, raw: readonly [string, string][]): boolean {
	for (const [name, value] of [...headers, ...raw]) {
		const lower = name.toLowerCase();
		if (lower === "upgrade" || lower.startsWith("sec-websocket-")) return true;
		if (lower === "connection" && value.split(",").some((token) => token.trim().toLowerCase() === "upgrade"))
			return true;
	}
	return false;
}

export class NetworkDecider {
	private readonly deps: NetworkDeciderDeps;
	/** First contacts being judged now, by host, which concurrent callers join. */
	private readonly pending = new Map<string, Promise<AskAnswer>>();

	constructor(deps: NetworkDeciderDeps) {
		this.deps = deps;
	}

	/**
	 * srt's ask callback for `host` on `port`, and the first-contact check of the foreign-tool gate (`gate/egress.ts`),
	 * which names the tool as `origin`. Never throws: anything that fails refuses.
	 */
	async ask(raw: string, port: number | undefined, origin?: NetworkOrigin): Promise<AskAnswer> {
		if (this.deps.closed()) return refuse(raw, SESSION_CLOSED);
		const answer = await this.askOpen(raw, port, origin ?? this.foreground());
		return answer === true && this.deps.closed() ? refuse(raw, SESSION_CLOSED) : answer;
	}

	/** `ask` while the session is open, with the origin taken when it was called. */
	private async askOpen(raw: string, port: number | undefined, origin: NetworkOrigin): Promise<AskAnswer> {
		const host = canonicalHost(raw);
		if (host === undefined || host.length === 0) return refuse(raw, "not a host name");
		if (isIP(host) !== 0) return refuse(raw, "IP addresses are not reachable from the sandbox");
		if (isLocalhostName(host)) return refuse(raw, "localhost names are not reachable from the sandbox");
		if (isReservedName(host)) {
			const listeners = this.deps.brokers?.listeners() ?? [];
			if (port !== undefined && listeners.some((listener) => listener.toLowerCase() === `${host}:${port}`)) return true;
			return refuse(raw, "it is not a live broker listener");
		}
		if (!isDnsName(host)) return refuse(raw, "not a host name");
		if (matchesDeniedDomain(host, port, this.deps.policy.deniedDomains))
			return refuse(raw, "the policy denies this domain");
		const joined = this.pending.get(host);
		if (joined) return joined;
		const contact = this.firstContact(host, port, origin).finally(() => this.pending.delete(host));
		this.pending.set(host, contact);
		return contact;
	}

	/** srt's `filterRequest`. Never throws: anything that fails denies. */
	async decide(request: NetworkRequest, info?: NetworkRequestInfo): Promise<RequestDecision> {
		if (this.deps.closed()) return { action: "deny", reason: `ikeda refused the request: ${SESSION_CLOSED}` };
		try {
			const decision = await this.decideUnguarded(request, info, this.foreground());
			return decision.action === "allow" && this.deps.closed()
				? { action: "deny", reason: `ikeda refused the request: ${SESSION_CLOSED}` }
				: decision;
		} catch (error) {
			return {
				action: "deny",
				reason: `ikeda refused the request: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}

	private foreground(): NetworkOrigin {
		const command = this.deps.activeCommand?.();
		return command === undefined ? {} : { command };
	}

	/** The judge's verdict, an unavailable deny when it throws. */
	private async judge(request: NetworkJudgeRequest): Promise<NetworkVerdict> {
		try {
			return await this.deps.judge(request);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			return {
				decision: "deny",
				reason: `ikeda refused it: the judge is unavailable (${detail})`,
				source: "unavailable",
			};
		}
	}

	/** The recorded first contact with a vetted canonical `host`, or the judge's, recorded. */
	private async firstContact(host: string, port: number | undefined, origin: NetworkOrigin): Promise<AskAnswer> {
		const key = firstContactKey(host);
		try {
			const recorded = await this.deps.tree.get(key);
			if (recorded === "allowed") {
				const blocked = await this.deps.beforeAllow?.();
				return blocked === undefined ? true : refuse(host, blocked);
			}
			if (recorded === "denied") return refuse(host, "its first contact was denied earlier in this session");
			const verdict = await this.judge({
				kind: "firstContact",
				host,
				...(port === undefined ? {} : { port }),
				origin,
			});
			if (verdict.source === "unavailable") return { allow: false, reason: verdict.reason };
			// A verdict that arrives after the close is not recorded: nothing decides for the closed session any more.
			if (this.deps.closed()) return refuse(host, SESSION_CLOSED);
			const value = verdict.decision === "allow" ? "allowed" : "denied";
			try {
				await this.deps.tree.set(key, value);
			} catch (error) {
				// Another process recorded the host first: its verdict stands.
				const now = await this.deps.tree.get(key);
				if (now === "denied") return refuse(host, "its first contact was denied earlier in this session");
				if (now !== "allowed") throw error;
				return true;
			}
			return value === "allowed" ? true : { allow: false, reason: verdict.reason };
		} catch (error) {
			return refuse(
				host,
				`the first contact could not be checked (${error instanceof Error ? error.message : String(error)})`,
			);
		}
	}

	private async decideUnguarded(
		request: NetworkRequest,
		info: NetworkRequestInfo | undefined,
		origin: NetworkOrigin,
	): Promise<RequestDecision> {
		const deny = (reason: string): RequestDecision => ({ action: "deny", reason });
		let url: URL;
		try {
			url = new URL(request.url);
		} catch {
			return deny("ikeda refused a request with an unparseable URL");
		}
		const host = canonicalHost(url.hostname);
		if (host === undefined || host.length === 0) return deny("ikeda refused a request without a host name");
		const shown = url.host.toLowerCase();
		if (isIP(host) !== 0) return deny(`ikeda refused ${shown}: IP addresses are not reachable from the sandbox`);
		if (isLocalhostName(host))
			return deny(`ikeda refused ${shown}: localhost names are not reachable from the sandbox`);
		const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
		if (isReservedName(host)) {
			const listeners = this.deps.brokers?.listeners() ?? [];
			if (url.protocol === "https:" && listeners.some((listener) => listener.toLowerCase() === `${host}:${port}`))
				return { action: "allow" };
			return deny(`ikeda refused ${shown}: it is not a live broker listener`);
		}
		if (url.protocol !== "https:" && url.protocol !== "http:")
			return deny(`ikeda refused ${shown}: only http and https are reachable`);
		if (!isDnsName(host)) return deny(`ikeda refused ${shown}: not a host name`);
		if (matchesDeniedDomain(host, port, this.deps.policy.deniedDomains))
			return deny(`ikeda refused ${shown}: the policy denies this domain`);
		const raw = info?.rawHeaders === undefined ? undefined : headerPairs(info.rawHeaders);
		if (isUpgrade(request.headers, raw ?? []))
			return deny(`ikeda refused ${shown}: WebSocket and other protocol upgrades are not supported`);
		const method = request.method.toUpperCase();
		if (method !== "GET" && this.deps.isChild === true)
			return deny(`ikeda refused ${method} ${shown}: ${CHILD_OFF_MACHINE_WRITE}`);
		if (info?.unshownBody) {
			let hidden: boolean;
			try {
				hidden = await info.unshownBody();
			} catch {
				hidden = true;
			}
			if (hidden) return deny(`ikeda refused ${method} ${shown}: it carries a body the decider cannot see`);
		}
		const contact = await this.ask(host, port, origin);
		if (contact !== true) return deny(contact.reason);

		const target = info?.requestTarget ?? `${url.pathname}${url.search}`;
		const headers = raw ?? [...request.headers];
		const urlBytes = Math.max(utf8Length(request.url), utf8Length(`${url.origin}${target}`));
		const why: string[] = [];
		if (urlBytes > MAX_UNJUDGED_URL_BYTES) why.push(`its URL is over ${MAX_UNJUDGED_URL_BYTES} bytes`);
		const base = { kind: "request" as const, host, method, url: request.url, headers };

		if (method !== "GET") {
			const body = await readBody(request.body, MAX_JUDGED_BODY_BYTES);
			if (!body) return deny(`ikeda refused ${method} ${shown}: its body is over ${MAX_JUDGED_BODY_BYTES} bytes`);
			const shownBody = body.byteLength > 0 ? showBody(body) : undefined;
			if (shownBody && utf8Length(shownBody.body) > UNTRUSTED_FIELD_BYTES)
				return deny(
					`ikeda refused ${method} ${shown}: its body is not text, and as base64 it is over ${UNTRUSTED_FIELD_BYTES} bytes`,
				);
			const bytes = clientChosenBytes({ host, target, headers, bodyBytes: body.byteLength });
			const verdict = await this.judge({
				...base,
				...shownBody,
				why: [`every ${method} is judged`, ...why],
				offMachineWrite: true,
				origin,
			});
			if (verdict.decision !== "allow") return deny(verdict.reason);
			if (this.deps.closed()) return deny(`ikeda refused ${method} ${shown}: ${SESSION_CLOSED}`);
			await commitJudged(this.deps.tree, [
				{ key: hostBytesKey(host), amount: bytes },
				{ key: SESSION_BYTES_KEY, amount: bytes },
			]);
			return { action: "allow" };
		}

		if (carriesCredentials(headers) || carriesCredentials(request.headers))
			why.push("it carries credentials (an authorization, proxy-authorization, or cookie header)");
		const bytes = clientChosenBytes({ host, target, headers, bodyBytes: 0 });
		const charges = await this.budgetCharges(host, bytes, this.plainRegistryGet(host, url.search, headers));
		if (why.length === 0) {
			// A GET that may pass unjudged, asked before it is charged.
			const blocked = await this.deps.beforeAllow?.();
			if (blocked !== undefined) return deny(`ikeda refused ${method} ${shown}: ${blocked}`);
		}
		if (this.deps.closed()) return deny(`ikeda refused ${method} ${shown}: ${SESSION_CLOSED}`);
		const over = why.length > 0 ? await this.overLimits(charges) : await this.deps.tree.chargeIfWithin(charges);
		if (why.length === 0 && over.length === 0) return { action: "allow" };
		const overHost = over.includes(hostBytesKey(host));
		const overSession = over.includes(SESSION_BYTES_KEY);
		if (overHost) why.push(`it passes ${host}'s budget of client-chosen bytes`);
		if (overSession) why.push("it passes the session's budget of client-chosen bytes");
		const verdict = await this.judge({ ...base, why, offMachineWrite: false, origin });
		if (verdict.decision !== "allow") return deny(verdict.reason);
		if (this.deps.closed()) return deny(`ikeda refused ${method} ${shown}: ${SESSION_CLOSED}`);
		// The request's own bytes and its grants in one atomic step, so no concurrent request spends the grant before the
		// bytes are charged, and a close cannot land between them.
		await commitJudged(this.deps.tree, [
			...charges,
			...(overHost ? [{ key: hostGrantKey(host), amount: BUDGET_GRANT_BYTES }] : []),
			...(overSession ? [{ key: SESSION_GRANT_KEY, amount: BUDGET_GRANT_BYTES }] : []),
		]);
		return { action: "allow" };
	}

	/** A GET a policy registry may serve outside the host allowance: little query and header. */
	private plainRegistryGet(host: string, search: string, headers: readonly [string, string][]): boolean {
		if (!this.deps.policy.registries.some((registry) => canonicalHost(registry) === host)) return false;
		let extra = utf8Length(search);
		for (const [name, value] of headers) extra += headerBytes(name, value, host);
		return extra <= REGISTRY_PLAIN_EXTRA_BYTES;
	}

	/** The GET's charges with their allowances: the host's (unless `exempt`) and the tree's. */
	private async budgetCharges(host: string, bytes: number, exempt: boolean): Promise<BudgetCharge[]> {
		const { tree, policy } = this.deps;
		const charges: BudgetCharge[] = [];
		if (!exempt)
			charges.push({
				key: hostBytesKey(host),
				amount: bytes,
				limit: policy.budgets.hostBytes + (await counter(tree, hostGrantKey(host))),
			});
		charges.push({
			key: SESSION_BYTES_KEY,
			amount: bytes,
			limit: policy.budgets.sessionBytes + (await counter(tree, SESSION_GRANT_KEY)),
		});
		return charges;
	}

	/** The keys of `charges` that would pass their allowance, read without charging, for a GET judged anyway. */
	private async overLimits(charges: readonly BudgetCharge[]): Promise<string[]> {
		const over: string[] = [];
		for (const { key, amount, limit } of charges)
			if ((await counter(this.deps.tree, key)) + amount > limit) over.push(key);
		return over;
	}
}

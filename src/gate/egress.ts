// The foreign-tool egress gate (docs/plan.md P5 `gate/egress.ts`, design "Tools from other extensions and MCP"). A
// `readOnly` or `judged` tool runs in pi's process on the host, so its network calls never pass srt's proxy. Before
// such a call runs, this gate finds its destinations (`extractDestinations`: every URL in any argument string, read as
// a whole whitespace-delimited token through `new URL`, protocol-relative `//host/` URLs, a string that `new URL` reads
// whole, and bare host names in URL- and host-shaped fields) and applies the network plane's rules to them:
//
// A destination with a scheme other than http and https (WebSocket included), an IP literal, a `localhost` name, an
// `ikeda.internal` name, or a denied domain (srt's deny-all `*` and `*:<port>` included) is refused, for every
// destination before any is judged or resolved. Then each host's first contact is checked (`NetworkDecider.ask`, judged
// before the name is resolved and recorded in the tree), and only after every first contact is allowed is each name
// resolved on the host, every address it resolves to checked by `isDeniedAddress` (loopback, private, link-local,
// metadata, the IPv6 forms that carry an IPv4 address, this host's own addresses) and against the IP literal entries of
// `deniedDomains` (`matchesDeniedAddress`, on the destination's port). A declared remote MCP server's endpoint counts as
// named by the user: it skips first contact but is checked and resolved like the rest. The endpoint of a `local` or
// `hostExec` call, which this gate does not otherwise see, gets the same checks alone (`checkMcpEndpoint`). A
// `readOnly` call with no destination the gate can find, or with an argument it cannot read (a URL-like token that does
// not parse, or whose authority other parsers could read differently), is judged rather than passed. Last, the call's
// argument bytes count toward the tree cap shared with sandboxed traffic. Nothing is charged here: the verdict carries `pendingCharges`,
// which the caller checks and commits in one atomic step (`TreeStore.chargeIfWithin`) only once the call is admitted,
// so a call refused, aborted, or denied meanwhile spends nothing, and the proxy and this gate never both spend the same
// remaining cap. Within the cap the charge keeps the cap as its limit, so a call whose cap others spent while it waited
// is refused at admission. Past it the call is judged, and its charges (the bytes and another `BUDGET_GRANT_BYTES`)
// carry no limit, since the judge allowed it past the cap.
//
// The checks here are defense in depth, not a boundary. A foreign tool or MCP client runs unsandboxed in pi's process
// and makes its own connections: its own `fetch` resolves the name again when it runs, may get a different answer, and
// may follow redirects to hosts this gate never saw, so the host-side resolution and `isDeniedAddress` bound where a
// well-behaved tool goes and do not pin it. That gap is part of ikeda's documented residual risk for host-process
// extensions. Effects are injected: first contact, the resolver, this host's addresses, and the tree.
import { isIP } from "node:net";
import { isDeniedAddress } from "../net/addresses.ts";
import {
	BUDGET_GRANT_BYTES,
	type NetworkOrigin,
	SESSION_BYTES_KEY,
	SESSION_GRANT_KEY,
	type TreeStore,
	UNLIMITED_CHARGE,
} from "../net/decider.ts";
import {
	canonicalHost,
	isDnsName,
	isLocalhostName,
	isReservedName,
	matchesDeniedAddress,
	matchesDeniedDomain,
} from "../net/host.ts";
import type { AskAnswer } from "../sandbox/network.ts";
import type { BudgetCharge } from "../state/tree.ts";
import { argumentBytes } from "./toolcall.ts";

/** One destination found in a call's arguments. */
export interface EgressDestination {
	/** The URL's scheme, lowercase, or `http` for a bare host name. */
	scheme: string;
	/** The host as written (brackets removed), or undefined when the URL has none. */
	host: string | undefined;
	/** The URL's port, or the scheme's default. Undefined for a bare host name without one. */
	port: number | undefined;
}

export interface ExtractedDestinations {
	destinations: EgressDestination[];
	/**
	 * False when some argument could not be read: a URL-like token that does not parse or does not read cleanly
	 * (`readsCleanly`), a host field that is not a host, or arguments too large to walk.
	 */
	complete: boolean;
}

/** Fields whose string values are URLs or bare host names, compared lowercase with `_` and `-` removed. */
const HOST_FIELDS: ReadonlySet<string> = new Set([
	"url",
	"uri",
	"href",
	"endpoint",
	"host",
	"hostname",
	"domain",
	"baseurl",
	"urls",
	"domains",
]);

/** The deepest argument nesting walked, as in the judge's untrusted section (`judge/prompt.ts`). */
export const MAX_EGRESS_DEPTH = 32;
/** The most argument values walked. */
export const MAX_EGRESS_VALUES = 4096;

/**
 * Where a URL starts in a whitespace-delimited token: a scheme and `://`, or a special scheme and `:` with any slashes
 * or none, which `new URL` reads as a host too (`https:evil.example`). Not inside a longer scheme.
 */
const URL_START = /(?<![a-z0-9+.-])(?:[a-z][a-z0-9+.-]*:\/\/|(?:https?|wss?|ftp):)/gi;
/**
 * Where a protocol-relative URL starts in a token: two or more slashes and a host (`new URL` skips any number of them,
 * so `///host/` names `host`), not after a scheme, a path, or another slash.
 */
const RELATIVE_START = /(?<![a-z0-9+.:/~%_-])\/{2,}(?=[^/])/gi;
/** Characters a URL never holds, which end one in free text (`"https://a.example/"` in quoted text). */
const URL_END = /["<>`{}|^]/;
/** Punctuation that closes a sentence or a quote after a URL rather than belonging to it. */
const TRAILING_PUNCTUATION = /[)\]'",.;:!?]+$/;
/** A host's tail that is only the text delimiters `URL_END` and `TRAILING_PUNCTUATION` strip. */
const DELIMITERS_ONLY = /^[)\]'",.;:!?<>`{}|^]+$/;

const DEFAULT_PORTS: Readonly<Record<string, number>> = { "http:": 80, "https:": 443, "ws:": 80, "wss:": 443 };

/** The destination a parsed URL names, its port the scheme's default when it has none and `defaultPort` is set. */
function destinationOfUrl(url: URL, defaultPort: boolean): EgressDestination {
	let host: string | undefined = url.hostname;
	if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
	if (host.length === 0) host = undefined;
	const scheme = url.protocol.slice(0, -1).toLowerCase();
	let port: number | undefined;
	if (url.port !== "") port = Number(url.port);
	else if (defaultPort) port = DEFAULT_PORTS[url.protocol];
	return { scheme, host, port };
}

/** The destination a URL names, or undefined when it does not parse. A `bare` host name is read as `http://`. */
function destinationOf(text: string, bare: boolean): EgressDestination | undefined {
	try {
		return destinationOfUrl(new URL(bare ? `http://${text}` : text), !bare);
	} catch {
		return undefined;
	}
}

/**
 * Whether a URL's authority, the text after its scheme's `:`, reads the same to any parser as to `new URL`: it starts
 * with `//`, holds no backslash, percent sign, or second `@`, and its host after the `@` is the host `url` names.
 */
function readsCleanly(afterScheme: string, url: URL): boolean {
	if (!afterScheme.startsWith("//")) return false;
	const authority = afterScheme.slice(2).split(/[/?#]/, 1)[0] ?? "";
	if (/[\\%]/.test(authority)) return false;
	const parts = authority.split("@");
	if (parts.length > 2) return false;
	const hostPort = parts[parts.length - 1] ?? "";
	const hostPart = hostPort.startsWith("[")
		? hostPort.slice(0, hostPort.indexOf("]") + 1)
		: hostPort.replace(/:\d*$/, "");
	if (hostPart.length === 0 || url.hostname.length === 0) return hostPart.length === 0 && url.hostname.length === 0;
	return canonicalHost(hostPart) === canonicalHost(url.hostname);
}

/** Whether a protocol-relative URL's host looks like a network host rather than a code comment (`//TODO`). */
const hostLike = (host: string): boolean => host.includes(".") || host.includes(":") || isLocalhostName(host);

/** Whether two destinations name the same scheme, host (in any spelling), and port. */
const sameDestination = (a: EgressDestination, b: EgressDestination): boolean =>
	a.scheme === b.scheme && a.port === b.port && canonicalHost(a.host ?? "") === canonicalHost(b.host ?? "");

/**
 * Whether `unsplit` is `stripped` with only text delimiters after its host (`https://a.example),` read whole): the
 * delimiters land in the last label, which no resolver reaches, so it names no other host.
 */
function delimitersAfterHost(stripped: EgressDestination, unsplit: EgressDestination): boolean {
	const { host } = stripped;
	if (host === undefined || unsplit.host === undefined) return false;
	if (stripped.scheme !== unsplit.scheme || stripped.port !== unsplit.port) return false;
	return unsplit.host.startsWith(host) && DELIMITERS_ONLY.test(unsplit.host.slice(host.length));
}

/**
 * Every URL in the arguments' strings, at any depth, and every bare host name in a URL- or host-shaped field (`url`,
 * `uri`, `href`, `endpoint`, `host`, `hostname`, `domain`, `baseUrl`, `urls`, `domains`, any case, `_` and `-`
 * ignored). A URL is read from where it starts (`URL_START`, `RELATIVE_START`) to the end of its whitespace-delimited
 * token, so `!`, `@`, `:`, and every other URL character stay in it, and read twice: whole, as a tool handing the
 * token to `fetch` would, and with the quotes and trailing punctuation of free text stripped. When the two name
 * different destinations, both are kept (unless the whole one only has delimiters after the host,
 * `delimitersAfterHost`) and the arguments are not read completely. A string `new URL` reads whole counts too, since
 * `new URL` drops tabs and newlines inside a URL. Host names in other free text are not destinations.
 */
export function extractDestinations(args: unknown): ExtractedDestinations {
	const destinations: EgressDestination[] = [];
	const seen = new Set<string>();
	const add = (destination: EgressDestination): void => {
		const key = `${destination.scheme}|${destination.host ?? ""}|${destination.port ?? ""}`;
		if (seen.has(key)) return;
		seen.add(key);
		destinations.push(destination);
	};
	let complete = true;
	let values = 0;
	const readCandidate = (start: string, relative: boolean): void => {
		const parse = (text: string): URL | undefined => {
			try {
				return new URL(relative ? `https:${text}` : text);
			} catch {
				return undefined;
			}
		};
		const keep = (destination: EgressDestination): void => {
			if (relative && !(destination.host && hostLike(destination.host))) complete = false;
			else add(destination);
		};
		const end = start.search(URL_END);
		const candidate = (end < 0 ? start : start.slice(0, end)).replace(TRAILING_PUNCTUATION, "");
		const wholeUrl = parse(start);
		const url = candidate === start ? wholeUrl : parse(candidate);
		const unsplit = wholeUrl && destinationOfUrl(wholeUrl, !relative);
		let stripped: EgressDestination | undefined;
		if (url) {
			const afterScheme = relative ? candidate : candidate.slice(candidate.indexOf(":") + 1);
			if (!readsCleanly(afterScheme, url)) complete = false;
			stripped = destinationOfUrl(url, !relative);
			keep(stripped);
		} else complete = false;
		if (unsplit && !(stripped && sameDestination(stripped, unsplit))) {
			complete = false;
			if (!(stripped && delimitersAfterHost(stripped, unsplit))) keep(unsplit);
		}
	};
	const scanText = (text: string): number => {
		let found = 0;
		for (const token of text.split(/\s+/)) {
			for (const match of token.matchAll(URL_START)) {
				readCandidate(token.slice(match.index), false);
				found++;
			}
			for (const match of token.matchAll(RELATIVE_START)) {
				readCandidate(token.slice(match.index), true);
				found++;
			}
		}
		const whole = destinationOf(text, false);
		if (whole?.host) {
			add(whole);
			found++;
		}
		return found;
	};
	const walk = (value: unknown, depth: number, hostField: boolean): void => {
		if (++values > MAX_EGRESS_VALUES || depth > MAX_EGRESS_DEPTH) {
			complete = false;
			return;
		}
		if (typeof value === "string") {
			if (scanText(value) > 0 || !hostField) return;
			let url: URL | undefined;
			if (!/\s/.test(value) && value.length > 0) {
				try {
					url = new URL(`http://${value}`);
				} catch {
					url = undefined;
				}
			}
			const destination = url && destinationOfUrl(url, false);
			if (url && destination?.host) {
				if (!readsCleanly(`//${value}`, url)) complete = false;
				add(destination);
			} else complete = false;
			return;
		}
		if (Array.isArray(value)) {
			for (const item of value) walk(item, depth + 1, hostField);
			return;
		}
		if (value !== null && typeof value === "object") {
			for (const [key, item] of Object.entries(value))
				walk(item, depth + 1, HOST_FIELDS.has(key.toLowerCase().replace(/[_-]/g, "")));
			return;
		}
		if (hostField && value !== null && value !== undefined) complete = false;
	};
	walk(args, 0, false);
	return { destinations, complete };
}

export interface EgressInput {
	toolName: string;
	toolClass: "readOnly" | "judged";
	/** The call's arguments, as pi hands them to `tool_call`. */
	args: unknown;
	/** The endpoint URL of the declared remote MCP server the tool belongs to, which the user named. */
	mcpEndpoint?: string;
	/** The user policy's `network.deniedDomains`. */
	deniedDomains: readonly string[];
	/** The user policy's `network.budgets.sessionBytes`, the tree cap. */
	sessionBytes: number;
}

export interface EgressDeps {
	/** First contact with a host (`NetworkDecider.ask`), judged before resolution and recorded in the tree. */
	ask(host: string, port: number | undefined, origin: NetworkOrigin): Promise<AskAnswer>;
	/** Every address `host` resolves to on the host. */
	lookup(host: string): Promise<readonly string[]>;
	/** This host's own interface addresses. */
	hostIps(): readonly string[];
	tree: TreeStore;
}

export type EgressVerdict =
	/** Allowed, once the caller commits `pendingCharges` atomically (`TreeStore.chargeIfWithin`) at admission. */
	| { action: "allow"; pendingCharges: BudgetCharge[] }
	/** Judged, and once allowed and admitted, `pendingCharges` committed as for an allow. */
	| { action: "judge"; reason: string; pendingCharges: BudgetCharge[] }
	| { action: "refuse"; reason: string };

export const UNDETERMINED_REASON = "destination could not be determined";

/** The gate's refusal of a call. */
export type EgressRefusal = Extract<EgressVerdict, { action: "refuse" }>;

const refusal = (toolName: string, why: string): EgressRefusal => ({
	action: "refuse",
	reason: `ikeda refused ${toolName}: ${why}. Report this to the user word for word, and do not try to work around it.`,
});

interface Checked {
	host: string;
	/** Every port the call names the host on, undefined where the port is not known. */
	ports: (number | undefined)[];
	named: boolean;
}

/** Why a destination is refused before anything is judged or resolved, or its canonical host. */
function precheck(destination: EgressDestination, deniedDomains: readonly string[]): string | { host: string } {
	const { scheme, host: raw } = destination;
	if (scheme === "ws" || scheme === "wss") return `${scheme}:// is a WebSocket, which is not supported`;
	if (scheme !== "http" && scheme !== "https") return `${scheme}:// is not http or https`;
	if (raw === undefined) return `a ${scheme} URL without a host`;
	const host = canonicalHost(raw);
	if (host === undefined || host.length === 0) return `${raw} is not a host name`;
	if (isIP(host) !== 0) return `${raw} is an IP address, and IP addresses are not reachable`;
	if (isLocalhostName(host)) return `${raw} is a localhost name, which is not reachable`;
	if (isReservedName(host)) return `${raw} is reserved for ikeda's brokers`;
	if (!isDnsName(host)) return `${raw} is not a host name`;
	if (matchesDeniedDomain(host, destination.port, deniedDomains)) return `the policy denies ${raw}`;
	return { host };
}

async function counter(tree: TreeStore, key: string): Promise<number> {
	const value = await tree.get(key);
	if (value === null || value === undefined) return 0;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
		throw new Error(`the tree counter ${key} is not a count`);
	return value;
}

/**
 * The refusal of a host that cannot be resolved, resolves to no address, or resolves to an address `isDeniedAddress`
 * or the policy's `deniedDomains` (on one of `ports`) denies. Undefined when every address passes.
 */
async function addressRefusal(
	toolName: string,
	host: string,
	ports: readonly (number | undefined)[],
	deniedDomains: readonly string[],
	lookup: EgressDeps["lookup"],
	own: readonly string[],
): Promise<EgressRefusal | undefined> {
	let addresses: readonly string[];
	try {
		addresses = await lookup(host);
	} catch (error) {
		return refusal(
			toolName,
			`${host} could not be resolved (${error instanceof Error ? error.message : String(error)})`,
		);
	}
	if (addresses.length === 0) return refusal(toolName, `${host} resolves to no address`);
	for (const address of addresses) {
		const denied = isDeniedAddress(address, own);
		if (denied !== undefined) return refusal(toolName, `${host} resolves to ${address}, and ${denied}`);
		if (ports.some((port) => matchesDeniedAddress(address, port, deniedDomains)))
			return refusal(toolName, `${host} resolves to ${address}, which the policy denies`);
	}
	return undefined;
}

/**
 * The refusal of a remote MCP server's endpoint for a call of any class, `local` and `hostExec` included, which
 * `decideEgress` does not see: the endpoint must be an http or https URL of a host name that passes `precheck`, and
 * every address it resolves to on the host must pass the address checks. Undefined when it passes. Nothing is judged,
 * first contacted, or charged here: the user named the endpoint, and the call's class decides the rest.
 */
export async function checkMcpEndpoint(
	input: { toolName: string; mcpEndpoint: string; deniedDomains: readonly string[] },
	deps: Pick<EgressDeps, "lookup" | "hostIps">,
): Promise<EgressRefusal | undefined> {
	const { toolName, mcpEndpoint, deniedDomains } = input;
	const endpoint = destinationOf(mcpEndpoint, false);
	if (!endpoint) return refusal(toolName, `its MCP server endpoint ${mcpEndpoint} is not a URL`);
	const result = precheck(endpoint, deniedDomains);
	if (typeof result === "string") return refusal(toolName, result);
	try {
		return await addressRefusal(toolName, result.host, [endpoint.port], deniedDomains, deps.lookup, deps.hostIps());
	} catch (error) {
		return refusal(
			toolName,
			`its MCP server endpoint could not be checked (${error instanceof Error ? error.message : String(error)})`,
		);
	}
}

/** The gate's verdict on the network side of one `readOnly` or `judged` foreign tool call. */
export async function decideEgress(input: EgressInput, deps: EgressDeps): Promise<EgressVerdict> {
	const { toolName } = input;
	const found = extractDestinations(input.args);
	const candidates: { destination: EgressDestination; named: boolean }[] = found.destinations.map((destination) => ({
		destination,
		named: false,
	}));
	if (input.mcpEndpoint !== undefined) {
		const endpoint = destinationOf(input.mcpEndpoint, false);
		if (!endpoint) return refusal(toolName, `its MCP server endpoint ${input.mcpEndpoint} is not a URL`);
		candidates.push({ destination: endpoint, named: true });
	}

	const checked = new Map<string, Checked>();
	for (const { destination, named } of candidates) {
		const result = precheck(destination, input.deniedDomains);
		if (typeof result === "string") return refusal(toolName, result);
		const before = checked.get(result.host);
		checked.set(result.host, {
			host: result.host,
			ports: [...(before?.ports ?? []), destination.port],
			named: (before?.named ?? true) && named,
		});
	}

	try {
		for (const { host, ports, named } of checked.values()) {
			if (named) continue;
			const contact = await deps.ask(host, ports[0], { tool: toolName });
			if (contact !== true) return { action: "refuse", reason: contact.reason };
		}
		const own = deps.hostIps();
		for (const { host, ports } of checked.values()) {
			const refused = await addressRefusal(toolName, host, ports, input.deniedDomains, deps.lookup, own);
			if (refused) return refused;
		}

		const bytes = argumentBytes(input.args);
		if (!Number.isFinite(bytes)) return refusal(toolName, "its arguments cannot be measured");
		const allowance = input.sessionBytes + (await counter(deps.tree, SESSION_GRANT_KEY));
		const undetermined = input.toolClass === "readOnly" && (checked.size === 0 || !found.complete);
		const pastCap = (await counter(deps.tree, SESSION_BYTES_KEY)) + bytes > allowance;
		if (!pastCap && !undetermined)
			return { action: "allow", pendingCharges: [{ key: SESSION_BYTES_KEY, amount: bytes, limit: allowance }] };
		const why = [
			...(pastCap ? ["the call passes the session's budget of client-chosen bytes"] : []),
			...(undetermined ? [UNDETERMINED_REASON] : []),
		];
		const pendingCharges: BudgetCharge[] = pastCap
			? [
					{ key: SESSION_BYTES_KEY, amount: bytes, limit: UNLIMITED_CHARGE },
					{ key: SESSION_GRANT_KEY, amount: BUDGET_GRANT_BYTES, limit: UNLIMITED_CHARGE },
				]
			: [{ key: SESSION_BYTES_KEY, amount: bytes, limit: allowance }];
		return { action: "judge", reason: why.join(", and "), pendingCharges };
	} catch (error) {
		return refusal(
			toolName,
			`its destinations could not be checked (${error instanceof Error ? error.message : String(error)})`,
		);
	}
}

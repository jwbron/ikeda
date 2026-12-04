// The git broker (docs/plan.md P6 `brokers/git.ts`, design "Credentials and brokers", ledger L-131): git's smart-HTTP
// protocol on the broker channel's `git` name, so the sandbox's git reaches `https://git.ikeda.internal:<port>/<host>/
// <owner>/<repo>.git` (its `url.<base>.insteadOf` entries, `sandbox/bash.ts` `gitBrokerConfig`) with this process's
// capability token and no credential. The channel checked the name and the token before a request gets here.
//
// Only a configured upstream host is served. Its credential (the GitHub token, for `github.com` alone) goes only into
// ikeda's own outbound request, never back to the sandbox: the sandbox's `Authorization`, `Proxy-Authorization`,
// `Cookie`, and `Host` are dropped with every other header outside a short allowlist, and a redirect is never followed.
// Host git never holds it either: the mirror's fetches reach the upstream through a loopback relay in this process
// (`withMirrorRelay`), live only for one push's check, which adds the credential to its own outbound request.
//
// Every upstream dial passes the network policy first (`upstream.ts` `vetUpstream`, which the REST facts client passes
// too): the host is refused when `deniedDomains` names it, and otherwise is resolved here within `DNS_TIMEOUT_MS` and
// the request's end, every address checked (`isDeniedAddress` in production, and `deniedDomains`' IP entries), and the
// connection pinned to the checked addresses. Every request is admitted only while fewer than
// `MAX_CONCURRENT_REQUESTS` run (`MAX_CONCURRENT_PUSHES` for pushes), its body is held only within one aggregate byte
// bound across all requests (each chunk as it arrives, and a joined copy before it is allocated), and it ends at a hard
// deadline or as soon as its client goes, which stops the DNS lookup, the facts request, host git, the dialogs, the
// judge, and the upstream request alike. An upstream answer the broker does not pass on is destroyed, not drained. An
// error shown to the sandbox is ikeda's own words (`GitBrokerRefusal`), never host git's standard error or an
// upstream's error body, which go to the audit log alone.
//
// Reads (`info/refs`, `git-upload-pack`): an upload-pack request body is read whole within `MAX_UPLOAD_REQUEST_BYTES`
// and must be upload-pack negotiation (`pktline.ts` `checkUploadPackRequest`), and the read's client-chosen bytes are
// charged to the session tree's `budgets.netSession` before any byte goes upstream. The repository's visibility is read
// from the service API, and a read of anything but a public repository is recorded in the session tree
// (`floor/visibility.ts` `markReadVisibility`) before any upstream byte is released. A failure to record refuses the
// read.
//
// An upstream whose credential is configured but not resolved yet (`GitUpstream.resolve`) holds every request until it
// is, and refuses every request when it could not be: a configured credential that fails never falls back to an
// anonymous upstream.
//
// Writes (`git-receive-pack`): the command list and the pack are read whole, within `maxPushBytes`. In a subagent
// every push is refused there, before any check or upstream call, since the policy's `subagents.offMachineWrites` is
// `deny` (`floor/repo.ts` `CHILD_OFF_MACHINE_WRITE`). An atomic push is refused: ikeda cannot promise the upstream
// applies the regenerated push atomically. A push waits until the session
// tree's launch visibility is recorded (`launchVisibilitySeeded`), and is refused when it could not be. Then the
// repository's default branch, visibility, and branches are read from the API, the host-side mirror is refreshed, and
// the pack is indexed and analyzed there (`scan/git-broker-worker.ts`), all under the repository's mirror lock, which
// every ikeda process shares. A non-fast-forward update of a branch the session tree created counts as continuing it
// only when the upstream tip is the last tip ikeda's own push left there (`state/branches.ts` `lastTip`). The
// repository floor (`floor/repo.ts`) refuses what it refuses, a CI configuration change goes to the human in the root
// (trigger `ci-change`), a public target after a private read goes to the human (trigger `private-to-public`), and then
// the judge decides, as an off-machine write whose allow is never cached, with the changed paths and the visibility
// facts. The upstream's addresses are resolved and checked for the push before the last checks, so no lookup follows
// them: the default branch and visibility are read again, and the push is refused when either changed meanwhile, and
// so is a push to a public or unknown target when the session tree read private data while it was checked. Only then
// is the push sent upstream: ikeda's own command list and the pack regenerated from the approved reachable graph, never
// the client's raw pack bytes. The upstream's report-status is parsed and written back in ikeda's own encoding and
// words: each ref's `ok` or `ng` is kept, but an upstream's `unpack` error and `ng` reasons go to the audit log alone,
// and the sandbox sees `UPSTREAM_REJECTED_PACK` and `UPSTREAM_REFUSED_REF`. Every branch update the upstream confirmed
// is recorded in `<state>/branches.json` with
// its new tip, a creation as a branch of the session tree's and an update only when the branch already is one. Every
// refusal is an `ng` report-status line in an HTTP 200 answer, so `git push` reports it per ref and exits nonzero.
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import type { Json } from "../audit/log.ts";
import { CHILD_OFF_MACHINE_WRITE, checkGitPushFloor, isCiPath } from "../floor/repo.ts";
import {
	checkVisibilityWrite,
	markReadVisibility,
	type Visibility,
	type VisibilityFacts,
} from "../floor/visibility.ts";
import { clientChosenBytes, SESSION_BYTES_KEY, SESSION_GRANT_KEY, type TreeStore } from "../net/decider.ts";
import { canonicalHost, matchesDeniedDomain } from "../net/host.ts";
import type { GitBrokerWorker, MirrorTarget, PushAnalysis, PushCommand } from "../scan/git-broker-worker.ts";
import { agentBranchTips, type BranchesFs, branchName, recordBranch, recordBranchTip } from "../state/branches.ts";
import type { GithubFacts } from "./github-facts.ts";
import {
	acceptedRefs,
	checkUploadPackRequest,
	encodeReportStatus,
	parseReceivePackPrelude,
	parseReportStatus,
	pktLine,
	type RefStatus,
	type ReportStatus,
} from "./pktline.ts";
import {
	DNS_TIMEOUT_MS,
	type PinnedExchange,
	requestPinned,
	type UpstreamNetwork,
	UpstreamRefusal,
	vetUpstream,
} from "./upstream.ts";

/** The most bytes of a push (command list and pack) the broker reads, by default. */
export const DEFAULT_MAX_PUSH_BYTES = 256 * 1024 * 1024;
/** The most bytes of an upload-pack request (the client's wants and haves) read, decoded or not. */
export const MAX_UPLOAD_REQUEST_BYTES = 1024 * 1024;
/** The most bytes of the upstream's answer to a push read. */
export const MAX_PUSH_RESULT_BYTES = 1024 * 1024;
/** The most bytes of one request host git sends through the mirror relay (its wants and haves). */
export const MAX_RELAY_REQUEST_BYTES = 64 * 1024 * 1024;
/** The most broker requests that run at once. */
export const MAX_CONCURRENT_REQUESTS = 32;
/** The most pushes that run at once. */
export const MAX_CONCURRENT_PUSHES = 4;
/**
 * The most request body bytes held at once across every request, by default: one push of the largest size while its
 * chunks are joined into one copy.
 */
export const DEFAULT_MAX_BUFFERED_BYTES = 2 * DEFAULT_MAX_PUSH_BYTES;
/** How long one broker request may run, end to end, by default. */
export const REQUEST_DEADLINE_MS = 120_000;
/** What the sandbox is shown for an upstream's `unpack` error, whose own text goes to the audit log alone. */
export const UPSTREAM_REJECTED_PACK = "upstream rejected the pack";
/** What the sandbox is shown for an upstream's `ng` on a ref, whose own reason goes to the audit log alone. */
export const UPSTREAM_REFUSED_REF = "upstream refused the ref update";

export type GitService = "info/refs" | "git-upload-pack" | "git-receive-pack";

export interface GitBrokerPath {
	host: string;
	owner: string;
	repo: string;
	service: GitService;
	/** For `info/refs`: the service whose refs are advertised. */
	advertised?: "git-upload-pack" | "git-receive-pack" | undefined;
}

const HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/;
const NAME = /^[A-Za-z0-9_.-]{1,100}$/;

/**
 * The repository and service of a broker request path, `/<host>/<owner>/<repo>[.git]/<service>`, or the reason it is
 * refused. No percent-encoding, no `.` or `..` name, and for `info/refs` exactly one `service` query naming a smart
 * service (the dumb protocol is refused).
 */
export function parseGitBrokerPath(url: string): GitBrokerPath | string {
	const query = url.indexOf("?");
	const pathname = query < 0 ? url : url.slice(0, query);
	const search = query < 0 ? "" : url.slice(query + 1);
	const match = /^\/([^/]+)\/([^/]+)\/([^/]+)\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(pathname);
	if (!match) return "not a git smart-HTTP path";
	const [, host = "", owner = "", rawRepo = ""] = match;
	const service = match[4] as GitService;
	const repo = rawRepo.endsWith(".git") ? rawRepo.slice(0, -4) : rawRepo;
	if (!HOST.test(host)) return "not a valid host name";
	for (const name of [owner, repo])
		if (!NAME.test(name) || name === "." || name === "..") return "not a valid owner or repository name";
	if (service !== "info/refs") return search === "" ? { host, owner, repo, service } : "unexpected query";
	if (search === "service=git-upload-pack" || search === "service=git-receive-pack")
		return { host, owner, repo, service, advertised: search.slice("service=".length) as GitBrokerPath["advertised"] };
	return "the dumb HTTP protocol is not served, only smart HTTP";
}

/** An upstream host the broker serves. */
export interface GitUpstream {
	/** Where its repositories are, `https://github.com` in production. A repository is `<baseUrl>/<owner>/<repo>.git`. */
	baseUrl: string;
	/** The Authorization header value ikeda adds to its own git requests to this host, or undefined for none. */
	authorization?: string | undefined;
	/** The token the facts client sends, or undefined. */
	apiToken?: string | undefined;
	/** The service API, or undefined when the host has none (a push is then refused: the floor's facts are unknown). */
	facts?: GithubFacts | undefined;
	/**
	 * The upstream's credential when it is resolved after the session started (the GitHub credential): every request to
	 * this host waits for it, and its `authorization` and `apiToken` replace the ones above. A rejection refuses the
	 * request, with ikeda's own words when it is a `GitBrokerRefusal`.
	 */
	resolve?: ((signal: AbortSignal) => Promise<Pick<GitUpstream, "authorization" | "apiToken">>) | undefined;
}

/** What the human and the judge are shown about one push. */
export interface GitPushSummary {
	/** `<host>/<owner>/<repo>`. */
	repository: string;
	refs: PushCommand[];
	changedPaths: string[];
	/** The CI configuration paths among them, for the `ci-change` dialog. */
	ciPaths: string[];
	targetVisibility: Visibility;
}

export type GitDialogTrigger = "ci-change" | "private-to-public";

/** The human and the judge, from the pi wiring (`src/pi/extension.ts`). `signal` ends the request's wait. */
export interface GitPushReview {
	/** Asks the human in the root. Resolves false without a UI, on a timeout, on abort, and on any failure. */
	confirm(trigger: GitDialogTrigger, push: GitPushSummary, signal?: AbortSignal): Promise<boolean>;
	/** The judge, for an off-machine write: never cached. Resolves a deny on abort and on any failure. */
	judge(
		push: GitPushSummary,
		facts: VisibilityFacts,
		signal?: AbortSignal,
	): Promise<{ allowed: boolean; reason: string }>;
}

/** The session tree's private-data flag. */
export interface GitBrokerTree {
	set(key: "privateData", value: true): void | Promise<void>;
	/** Whether the session tree has read private data. */
	privateData(): boolean | Promise<boolean>;
}

/** The session tree's budget a read is charged to: `budgets.netSession`, within the policy's `sessionBytes`. */
export interface GitReadBudget {
	tree: Pick<TreeStore, "get" | "chargeIfWithin">;
	/** The policy's `network.budgets.sessionBytes`. */
	sessionBytes: () => number;
}

/** The broker's bounds. Each defaults to its constant, and tests set them lower. */
export interface GitBrokerLimits {
	/** `MAX_CONCURRENT_REQUESTS`. */
	requests: number;
	/** `MAX_CONCURRENT_PUSHES`. */
	pushes: number;
	/** `DEFAULT_MAX_BUFFERED_BYTES`. */
	bufferedBytes: number;
	/** `REQUEST_DEADLINE_MS`. */
	deadlineMs: number;
	/** `upstream.ts` `DNS_TIMEOUT_MS`. */
	dnsTimeoutMs: number;
}

/**
 * A refusal or failure whose message is ikeda's own words, safe to show the sandbox. `detail` (host git's standard
 * error, an upstream's message) goes to the audit log only.
 */
export class GitBrokerRefusal extends Error {
	readonly detail: string | undefined;
	constructor(message: string, detail?: string) {
		super(message);
		this.detail = detail;
	}
}

export interface GitBrokerDeps {
	/** The served hosts, keyed by host name as the sandbox writes it (`github.com`). */
	upstreams: ReadonlyMap<string, GitUpstream>;
	worker: GitBrokerWorker;
	tree: GitBrokerTree;
	network: UpstreamNetwork;
	readBudget: GitReadBudget;
	review: GitPushReview;
	stateDir: string;
	sessionId: string;
	branchesFs: BranchesFs;
	/** Whether this pi process is a subagent: every push it makes is refused (`subagents.offMachineWrites`). */
	isChild: boolean;
	/** The policy's `ci.paths`. */
	extraCiPaths: () => readonly string[];
	audit: (kind: string, data: Record<string, Json>) => void;
	now: () => number;
	maxPushBytes?: number;
	limits?: Partial<GitBrokerLimits>;
	/**
	 * Resolves once the session tree's launch visibility is recorded (`floor/visibility.ts` `seedLaunchVisibility`), and
	 * rejects when it could not be. Every push waits for it before its checks. Undefined: it already is.
	 */
	launchVisibilitySeeded?: (signal: AbortSignal) => Promise<void>;
}

/** A refused request's connection is closed after the answer, so no unread body is waited for. */
const TEXT = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", connection: "close" };

function refuse(res: ServerResponse, status: number, message: string): void {
	if (res.headersSent || res.destroyed) {
		res.destroy();
		return;
	}
	res.writeHead(status, TEXT);
	res.end(`ikeda git broker: ${message}\n`);
}

/** One request's hold on the aggregate byte bound across every request. */
export interface ByteHold {
	/** Holds `bytes` more, and returns whether the bound admits them. Nothing is held when it does not. */
	reserve(bytes: number): boolean;
	/** Gives back `bytes` this request held. */
	release(bytes: number): void;
}

const busy = (): GitBrokerRefusal =>
	new GitBrokerRefusal("the broker holds as many request bytes as it may, try again later");

/**
 * Bytes collected chunk by chunk within `max`, each chunk held against the aggregate bound as it arrives. `join` holds
 * the joined copy before it allocates it, then drops the chunks and gives their hold back, so the bytes alive never
 * pass what is held. A lone chunk is returned as it is, with no copy.
 */
class ChunkCollector {
	private readonly chunks: Buffer[] = [];
	private total = 0;
	private readonly max: number;
	private readonly hold: ByteHold;
	private readonly tooLarge: string;
	constructor(max: number, hold: ByteHold, tooLarge: string) {
		this.max = max;
		this.hold = hold;
		this.tooLarge = tooLarge;
	}

	/** Adds a chunk. Throws a `GitBrokerRefusal` past `max` or when the bound does not admit it. */
	add(chunk: Buffer): void {
		if (this.total + chunk.length > this.max) throw new GitBrokerRefusal(this.tooLarge);
		if (!this.hold.reserve(chunk.length)) throw busy();
		this.chunks.push(chunk);
		this.total += chunk.length;
	}

	/** Drops every chunk collected. Their hold stays until the request ends. */
	drop(): void {
		this.chunks.length = 0;
	}

	join(): Buffer {
		const [only] = this.chunks;
		if (this.chunks.length <= 1) {
			this.chunks.length = 0;
			return only ?? Buffer.alloc(0);
		}
		if (!this.hold.reserve(this.total)) throw busy();
		const joined = Buffer.concat(this.chunks, this.total);
		this.chunks.length = 0;
		this.hold.release(this.total);
		return joined;
	}
}

/**
 * Reads a request body, refusing more than `max` bytes and any bytes `hold` does not admit (the aggregate bound), and
 * stopping at `signal`. With a Content-Length and no Transfer-Encoding, the whole length is held at once and the body
 * copied into one buffer of that size as it arrives. Otherwise each chunk is held as it arrives, and the joined copy
 * before it is allocated (`ChunkCollector`). A refused body is left unread: the answer closes the connection. Every
 * listener it adds is removed once it settles, and it keeps no reference to the body it returns.
 */
export function readBody(req: IncomingMessage, max: number, hold: ByteHold, signal: AbortSignal): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const tooLarge = `the request is larger than ${max} bytes`;
		const declared = req.headers["content-length"];
		const length =
			req.headers["transfer-encoding"] === undefined && typeof declared === "string" && /^[0-9]{1,15}$/.test(declared)
				? Number(declared)
				: undefined;
		let whole: { buffer: Buffer; filled: number } | undefined;
		const collector = new ChunkCollector(max, hold, tooLarge);
		const detach = () => {
			req.removeListener("data", onData);
			req.removeListener("end", onEnd);
			req.removeListener("error", onError);
			signal.removeEventListener("abort", onAbort);
		};
		const stop = (error: Error) => {
			detach();
			req.pause();
			collector.drop();
			whole = undefined;
			reject(error);
		};
		const onError = () => stop(new GitBrokerRefusal("the request body could not be read"));
		const onAbort = () => stop(new GitBrokerRefusal("the request ended before its body was read"));
		const onData = (chunk: Buffer) => {
			if (whole) {
				if (whole.filled + chunk.length > whole.buffer.length) return stop(new GitBrokerRefusal(tooLarge));
				chunk.copy(whole.buffer, whole.filled);
				whole.filled += chunk.length;
				return;
			}
			try {
				collector.add(chunk);
			} catch (error) {
				stop(error instanceof Error ? error : busy());
			}
		};
		const onEnd = () => {
			if (whole) {
				if (whole.filled !== whole.buffer.length)
					return stop(new GitBrokerRefusal("the request body is shorter than its Content-Length"));
				const { buffer } = whole;
				whole = undefined;
				detach();
				return resolve(buffer);
			}
			try {
				const joined = collector.join();
				detach();
				resolve(joined);
			} catch (error) {
				stop(error instanceof Error ? error : busy());
			}
		};
		if (signal.aborted) return onAbort();
		if (length !== undefined) {
			if (length > max) return stop(new GitBrokerRefusal(tooLarge));
			if (!hold.reserve(length)) return stop(busy());
			whole = { buffer: Buffer.allocUnsafe(length), filled: 0 };
		}
		signal.addEventListener("abort", onAbort, { once: true });
		req.on("data", onData);
		req.once("end", onEnd);
		req.once("error", onError);
	});
}

/**
 * A request body decoded from its Content-Encoding, gzip or none, within `max` bytes. gzip is decoded as a stream,
 * each decoded chunk held against `hold` as it comes out (`ChunkCollector`), so a small body that expands is refused
 * before its expansion is held anywhere. Throws a `GitBrokerRefusal` on any other encoding, past `max`, past the
 * bound, on a corrupt body, and at `signal`.
 */
export async function decodeBody(
	body: Buffer,
	encoding: string | undefined,
	max: number,
	hold: ByteHold,
	signal?: AbortSignal,
): Promise<Buffer> {
	const name = (encoding ?? "").trim().toLowerCase();
	if (name === "" || name === "identity") return body;
	if (name !== "gzip" && name !== "x-gzip")
		throw new GitBrokerRefusal("unsupported Content-Encoding: only gzip and identity are accepted");
	const collector = new ChunkCollector(max, hold, `the request body decodes to more than ${max} bytes`);
	const gunzip = createGunzip();
	await new Promise<void>((resolve, reject) => {
		const stop = (error: Error) => {
			signal?.removeEventListener("abort", onAbort);
			gunzip.removeAllListeners("data");
			gunzip.destroy();
			collector.drop();
			reject(error);
		};
		const onAbort = () => stop(new GitBrokerRefusal("the request ended before its body was decoded"));
		if (signal?.aborted) return onAbort();
		signal?.addEventListener("abort", onAbort, { once: true });
		gunzip.on("data", (chunk: Buffer) => {
			try {
				collector.add(chunk);
			} catch (error) {
				stop(error instanceof Error ? error : busy());
			}
		});
		gunzip.once("end", () => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		});
		gunzip.once("error", () => stop(new GitBrokerRefusal("the request body is not valid gzip")));
		gunzip.end(body);
	});
	return collector.join();
}

/** A User-Agent the upstream sees: the client's when it is git's, else ikeda's. */
const userAgent = (value: string | undefined): string =>
	value !== undefined && /^git\/[\x21-\x7e]{1,100}$/.test(value) ? value : "git/ikeda-broker";

/**
 * The client's headers ikeda passes upstream: an allowlist, with no credential, no body framing, and no encoding,
 * since a body goes upstream as ikeda read and decoded it.
 */
function clientHeaders(req: IncomingMessage): Record<string, string> {
	const headers: Record<string, string> = { "user-agent": userAgent(req.headers["user-agent"]) };
	for (const name of ["accept", "content-type", "git-protocol", "accept-encoding"]) {
		const value = req.headers[name];
		if (typeof value === "string" && /^[\x20-\x7e]{0,512}$/.test(value)) headers[name] = value;
	}
	return headers;
}

/** The response headers passed back to the sandbox. */
const RESPONSE_HEADERS = ["content-type", "cache-control", "expires", "pragma", "content-encoding"];

/** A stream that fails once more than `max` bytes passed. */
function bounded(max: number): Transform {
	let total = 0;
	return new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			total += chunk.length;
			if (total > max) callback(new Error(`the request is larger than ${max} bytes`));
			else callback(null, chunk);
		},
	});
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The command list ikeda sends upstream: the approved commands, with only the capabilities ikeda handles. */
export function outboundPrelude(commands: readonly PushCommand[]): Buffer {
	const sha256 = commands.some((command) => command.newOid.length === 64);
	const capabilities = ["report-status", "side-band-64k", ...(sha256 ? ["object-format=sha256"] : []), "agent=ikeda"];
	const lines = commands.map((command, index) =>
		pktLine(
			Buffer.from(
				`${command.oldOid} ${command.newOid} ${command.ref}${index === 0 ? `\0${capabilities.join(" ")}` : ""}\n`,
			),
		),
	);
	return Buffer.concat([...lines, Buffer.from("0000")]);
}

export class GitBroker {
	private readonly deps: GitBrokerDeps;
	private readonly limits: GitBrokerLimits;
	/** One push or mirror refresh at a time per repository. */
	private readonly locks = new Map<string, Promise<void>>();
	/** The requests running now, and the pushes among them. */
	private active = 0;
	private pushes = 0;
	/** The request body bytes held now, across every request. */
	private buffered = 0;

	constructor(deps: GitBrokerDeps) {
		this.deps = deps;
		this.limits = {
			requests: deps.limits?.requests ?? MAX_CONCURRENT_REQUESTS,
			pushes: deps.limits?.pushes ?? MAX_CONCURRENT_PUSHES,
			bufferedBytes: deps.limits?.bufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES,
			deadlineMs: deps.limits?.deadlineMs ?? REQUEST_DEADLINE_MS,
			dnsTimeoutMs: deps.limits?.dnsTimeoutMs ?? DNS_TIMEOUT_MS,
		};
	}

	/** The channel handler (`BrokerChannel` `handlers.git`). */
	readonly handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const parsed = parseGitBrokerPath(req.url ?? "/");
		if (typeof parsed === "string") {
			refuse(res, 404, parsed);
			return;
		}
		const upstream = this.deps.upstreams.get(parsed.host);
		if (!upstream) {
			refuse(res, 404, `${parsed.host} is not a git host this session brokers`);
			return;
		}
		const method = req.method ?? "GET";
		const expected = parsed.service === "info/refs" ? "GET" : "POST";
		if (method !== expected) {
			refuse(res, 405, `${parsed.service} takes ${expected}`);
			return;
		}
		// Admission comes before any byte of the body is read.
		const push = parsed.service === "git-receive-pack";
		if (this.active >= this.limits.requests || (push && this.pushes >= this.limits.pushes)) {
			this.deps.audit("git_broker_busy", { repository: label(parsed), service: parsed.service });
			refuse(res, 503, "the broker is serving as many requests as it may, try again later");
			return;
		}
		this.active++;
		if (push) this.pushes++;
		const held = { bytes: 0 };
		const controller = new AbortController();
		const deadline = setTimeout(
			() => controller.abort(new GitBrokerRefusal(`the request did not finish within ${this.limits.deadlineMs} ms`)),
			this.limits.deadlineMs,
		);
		// The client going away ends the request at once: its DNS lookups, its facts request, host git, the dialogs, the
		// judge, and the upstream request all stop.
		const onClose = () => {
			if (!res.writableFinished) controller.abort(new GitBrokerRefusal("the client went away"));
		};
		res.once("close", onClose);
		req.once("aborted", onClose);
		const hold: ByteHold = {
			reserve: (bytes) => {
				if (this.buffered + bytes > this.limits.bufferedBytes) return false;
				this.buffered += bytes;
				held.bytes += bytes;
				return true;
			},
			release: (bytes) => {
				const released = Math.min(bytes, held.bytes);
				this.buffered -= released;
				held.bytes -= released;
			},
		};
		try {
			let resolved = upstream;
			if (upstream.resolve) {
				try {
					resolved = { ...upstream, ...(await upstream.resolve(controller.signal)) };
				} catch (error) {
					const reason = shownMessage(error, `the credential for ${parsed.host} could not be resolved`);
					this.deps.audit("git_broker_refused", { repository: label(parsed), reason });
					refuse(res, 503, reason);
					return;
				}
			}
			const network = await this.vetRequest(parsed, resolved, controller.signal);
			if (network) {
				this.deps.audit("git_broker_refused", { repository: label(parsed), reason: network.reason });
				refuse(res, network.status, network.reason);
				return;
			}
			const request: BrokerRequest = {
				req,
				res,
				path: parsed,
				upstream: resolved,
				signal: controller.signal,
				hold,
			};
			if (push) await this.receivePack(request);
			else await this.read(request);
		} finally {
			clearTimeout(deadline);
			res.removeListener("close", onClose);
			req.removeListener("aborted", onClose);
			this.buffered -= held.bytes;
			this.active--;
			if (push) this.pushes--;
		}
	};

	private repoUrl(path: GitBrokerPath, upstream: GitUpstream): URL {
		return new URL(`${upstream.baseUrl.replace(/\/+$/, "")}/${path.owner}/${path.repo}.git`);
	}

	/**
	 * The network policy's refusal of a request, or undefined: the host the sandbox named and the upstream's host
	 * against `deniedDomains`, and the upstream's addresses (`vetUpstream`).
	 */
	private async vetRequest(
		path: GitBrokerPath,
		upstream: GitUpstream,
		signal: AbortSignal,
	): Promise<{ status: number; reason: string } | undefined> {
		const named = namedHost(path);
		if (named.host === undefined || matchesDeniedDomain(named.host, named.port, this.deps.network.deniedDomains()))
			return { status: 403, reason: `the policy denies ${path.host}` };
		try {
			await this.vetUpstream(this.repoUrl(path, upstream), signal);
		} catch (error) {
			return { status: 403, reason: shownMessage(error, "ikeda could not check the upstream's address") };
		}
		return undefined;
	}

	/**
	 * The addresses an upstream URL may be dialed at (`upstream.ts` `vetUpstream`), within the request's end and the DNS
	 * timeout. Throws a `GitBrokerRefusal` on any refusal, and the signal's reason once it aborts.
	 */
	private async vetUpstream(url: URL, signal: AbortSignal): Promise<readonly string[]> {
		try {
			return await vetUpstream(url, this.deps.network, signal, this.limits.dnsTimeoutMs);
		} catch (error) {
			if (error instanceof UpstreamRefusal) throw new GitBrokerRefusal(error.message, error.detail);
			throw error;
		}
	}

	/**
	 * One request to the upstream, dialed at its checked addresses only: `addresses` when the caller checked them
	 * already, else checked here. Never follows a redirect.
	 */
	private async dial(
		url: URL,
		method: string,
		headers: Record<string, string>,
		signal: AbortSignal,
		addresses?: readonly string[],
	): Promise<PinnedExchange> {
		const checked = addresses ?? (await this.vetUpstream(url, signal));
		const { request, response } = requestPinned(url, checked, { method, headers, signal });
		return {
			request,
			response: response.catch((error: unknown) => {
				throw error instanceof UpstreamRefusal ? new GitBrokerRefusal(error.message, error.detail) : error;
			}),
		};
	}

	/** The repository's visibility from the API, or `unknown` when it cannot be read. */
	private async visibility(path: GitBrokerPath, upstream: GitUpstream, signal: AbortSignal): Promise<Visibility> {
		if (!upstream.facts) return "unknown";
		try {
			return (await upstream.facts.fetchRepo(path.owner, path.repo, upstream.apiToken, signal)).visibility;
		} catch (error) {
			this.deps.audit("git_broker_facts_failed", { repository: label(path), error: errorText(error) });
			return "unknown";
		}
	}

	/**
	 * Charges a read's client-chosen bytes to the session tree's `budgets.netSession`, within the policy's
	 * `sessionBytes` and the grants the judge gave. Returns whether it was charged.
	 */
	private async chargeRead(bytes: number): Promise<boolean> {
		const { tree, sessionBytes } = this.deps.readBudget;
		const grant = await tree.get(SESSION_GRANT_KEY);
		const granted = typeof grant === "number" && Number.isSafeInteger(grant) && grant > 0 ? grant : 0;
		const over = await tree.chargeIfWithin([
			{ key: SESSION_BYTES_KEY, amount: bytes, limit: sessionBytes() + granted },
		]);
		return over.length === 0;
	}

	/**
	 * `info/refs` and `git-upload-pack`: an upload-pack body read and checked, the read's client-chosen bytes charged,
	 * the read recorded as one of the repository's visibility, then the answer streamed.
	 */
	private async read({ req, res, path, upstream, signal, hold }: BrokerRequest): Promise<void> {
		const refused = (status: number, reason: string) => {
			this.deps.audit("git_broker_refused", { repository: label(path), reason });
			refuse(res, status, reason);
		};
		let body: Buffer | undefined;
		if (path.service === "git-upload-pack") {
			try {
				const raw = await readBody(req, MAX_UPLOAD_REQUEST_BYTES, hold, signal);
				body = await decodeBody(raw, req.headers["content-encoding"], MAX_UPLOAD_REQUEST_BYTES, hold, signal);
				checkUploadPackRequest(body);
			} catch (error) {
				refused(400, shownMessage(error, "the request is not an upload-pack request ikeda forwards"));
				return;
			}
		}
		const base = this.repoUrl(path, upstream);
		const url = new URL(
			path.service === "info/refs"
				? `${base.pathname}/info/refs?service=${path.advertised}`
				: `${base.pathname}/${path.service}`,
			base,
		);
		const headers = clientHeaders(req);
		const bytes = clientChosenBytes({
			host: namedHost(path).host ?? path.host,
			target: `${url.pathname}${url.search}`,
			headers: Object.entries(headers),
			bodyBytes: body?.length ?? 0,
		});
		let charged: boolean;
		try {
			charged = await this.chargeRead(bytes);
		} catch {
			refused(503, "the session tree did not record the read's bytes, so it was refused");
			return;
		}
		if (!charged) {
			refused(429, "the read passes the session's budget of client-chosen bytes");
			return;
		}
		const visibility = await this.visibility(path, upstream, signal);
		try {
			await markReadVisibility(this.deps.tree, visibility);
		} catch {
			refused(503, "the session tree did not record a private read, so it was refused");
			return;
		}
		this.deps.audit("git_read", {
			repository: label(path),
			service: path.advertised ?? path.service,
			visibility,
			chargedBytes: bytes,
		});
		if (body !== undefined) headers["content-length"] = String(body.length);
		if (upstream.authorization !== undefined) headers.authorization = upstream.authorization;
		let answer: IncomingMessage;
		try {
			const { request, response } = await this.dial(url, req.method ?? "GET", headers, signal);
			request.end(body);
			answer = await response;
		} catch (error) {
			refuse(res, 502, shownMessage(error, "the upstream request failed"));
			return;
		}
		const status = answer.statusCode ?? 502;
		if (status !== 200) {
			answer.destroy();
			refuse(res, upstreamStatus(status), `the upstream answered HTTP ${status}`);
			return;
		}
		const answerHeaders: Record<string, string> = {};
		for (const name of RESPONSE_HEADERS) {
			const value = answer.headers[name];
			if (typeof value === "string") answerHeaders[name] = value;
		}
		res.writeHead(200, answerHeaders);
		await pipeline(answer, res).catch(() => res.destroy());
	}

	/** Runs `work` holding the repository's lock. The wait for it ends at `signal`. */
	private async locked<T>(key: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
		const before = this.locks.get(key) ?? Promise.resolve();
		let release = () => {};
		const mine = new Promise<void>((resolve) => {
			release = resolve;
		});
		const chained = before.then(() => mine);
		this.locks.set(key, chained);
		try {
			await untilAborted(before, signal);
			return await work();
		} finally {
			release();
			if (this.locks.get(key) === chained) this.locks.delete(key);
		}
	}

	/**
	 * Runs `work` with a loopback relay for the mirror's fetches from the upstream, and closes it after. Host git gets
	 * only the relay's URL, `http://127.0.0.1:<port>/<capability>/<repo>.git`, with no credential: the relay adds the
	 * upstream's `Authorization` to its own outbound request alone. It serves only the repository's `info/refs` for
	 * upload-pack and its `git-upload-pack`, under a random capability path, dialed like every upstream request.
	 */
	private async withMirrorRelay<T>(
		path: GitBrokerPath,
		upstream: GitUpstream,
		signal: AbortSignal,
		work: (fetchUrl: string) => Promise<T>,
	): Promise<T> {
		const prefix = `/${randomBytes(16).toString("hex")}/${path.repo}.git/`;
		const base = this.repoUrl(path, upstream);
		const server = createServer((req, res) => {
			this.relay(req, res, prefix, base, upstream, signal).catch(() => res.destroy());
		});
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => resolve());
		});
		try {
			const { port } = server.address() as AddressInfo;
			return await work(`http://127.0.0.1:${port}${prefix.slice(0, -1)}`);
		} finally {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	}

	/** One request of host git through the mirror relay. */
	private async relay(
		req: IncomingMessage,
		res: ServerResponse,
		prefix: string,
		base: URL,
		upstream: GitUpstream,
		signal: AbortSignal,
	): Promise<void> {
		const method = req.method ?? "GET";
		let target: string;
		if (method === "GET" && req.url === `${prefix}info/refs?service=git-upload-pack`)
			target = `${base.pathname}/info/refs?service=git-upload-pack`;
		else if (method === "POST" && req.url === `${prefix}git-upload-pack`) target = `${base.pathname}/git-upload-pack`;
		else {
			refuse(res, 404, "not a path of this mirror relay");
			return;
		}
		const headers = clientHeaders(req);
		const encoding = req.headers["content-encoding"];
		if (typeof encoding === "string" && /^[\x20-\x7e]{1,64}$/.test(encoding)) headers["content-encoding"] = encoding;
		const length = req.headers["content-length"];
		if (typeof length === "string" && /^[0-9]{1,12}$/.test(length)) headers["content-length"] = length;
		if (upstream.authorization !== undefined) headers.authorization = upstream.authorization;
		let answer: IncomingMessage;
		try {
			const { request, response } = await this.dial(new URL(target, base), method, headers, signal);
			if (method === "POST") pipeline(req, bounded(MAX_RELAY_REQUEST_BYTES), request).catch(() => request.destroy());
			else {
				req.resume();
				request.end();
			}
			answer = await response;
		} catch {
			refuse(res, 502, "the upstream request failed");
			return;
		}
		const status = answer.statusCode ?? 502;
		if (status !== 200) {
			answer.destroy();
			refuse(res, 502, `the upstream answered HTTP ${status}`);
			return;
		}
		const answerHeaders: Record<string, string> = {};
		for (const name of RESPONSE_HEADERS) {
			const value = answer.headers[name];
			if (typeof value === "string") answerHeaders[name] = value;
		}
		res.writeHead(200, answerHeaders);
		await pipeline(answer, res).catch(() => res.destroy());
	}

	private async receivePack({ req, res, path, upstream, signal, hold }: BrokerRequest): Promise<void> {
		const max = this.deps.maxPushBytes ?? DEFAULT_MAX_PUSH_BYTES;
		let body: Buffer;
		try {
			const raw = await readBody(req, max, hold, signal);
			body = await decodeBody(raw, req.headers["content-encoding"], max, hold, signal);
		} catch (error) {
			refuse(res, 413, shownMessage(error, "the push could not be read"));
			return;
		}
		// git probes a large push with a lone flush-pkt before sending it, and reads only the status.
		if (body.length === 4 && body.toString("latin1") === "0000") {
			res.writeHead(200, { "content-type": "application/x-git-receive-pack-result", "cache-control": "no-cache" });
			res.end();
			return;
		}
		const answer = (report: Buffer) => {
			if (res.destroyed) return;
			res.writeHead(200, { "content-type": "application/x-git-receive-pack-result", "cache-control": "no-cache" });
			res.end(report);
		};
		let prelude: ReturnType<typeof parseReceivePackPrelude>;
		try {
			prelude = parseReceivePackPrelude(body);
		} catch (error) {
			this.deps.audit("git_push_refused", { repository: label(path), reason: errorText(error) });
			answer(
				encodeReportStatus({ unpack: `ikeda refused the push: ${errorText(error)}`, refs: [], sideBand64k: false }),
			);
			return;
		}
		const sideBand64k = prelude.capabilities.includes("side-band-64k");
		const commands: PushCommand[] = prelude.commands.map((command) => ({ ...command }));
		const refuseAll = (reason: string, perRef: ReadonlyMap<string, string> = new Map(), detail?: string) => {
			this.deps.audit("git_push_refused", {
				repository: label(path),
				refs: commands.map((command) => command.ref),
				reason,
				...(perRef.size > 0 ? { refused: [...perRef].map(([ref, why]) => `${ref}: ${why}`) } : {}),
				...(detail === undefined ? {} : { detail }),
			});
			answer(
				encodeReportStatus({
					unpack: "ok",
					refs: commands.map((command) => ({ ref: command.ref, ok: false, reason: perRef.get(command.ref) ?? reason })),
					sideBand64k,
				}),
			);
		};
		// A subagent's push is an off-machine write, which `subagents.offMachineWrites: deny` refuses whatever it holds.
		if (this.deps.isChild) {
			refuseAll(`this push is refused: ${CHILD_OFF_MACHINE_WRITE}`);
			return;
		}
		// ikeda's own command list never asks for an atomic push, so one the client asked for is refused, not dropped.
		if (prelude.capabilities.includes("atomic")) {
			refuseAll(
				"an atomic push (git push --atomic) is refused: ikeda cannot promise the upstream applies it atomically",
			);
			return;
		}
		try {
			const result = await this.checkAndSend(path, upstream, commands, body.subarray(prelude.packOffset), signal);
			if ("refused" in result) {
				refuseAll(result.refused, result.perRef);
				return;
			}
			answer(encodeReportStatus({ unpack: result.unpack, refs: result.statuses, sideBand64k }));
		} catch (error) {
			const stopped = signal.aborted ? signal.reason : error;
			refuseAll(
				`ikeda could not check the push: ${shownMessage(stopped, "the check failed")}`,
				new Map(),
				detailOf(error),
			);
		}
	}

	/** The checks of one push, then the push upstream. Returns a refusal, or the upstream's report. */
	private async checkAndSend(
		path: GitBrokerPath,
		upstream: GitUpstream,
		commands: PushCommand[],
		pack: Buffer,
		signal: AbortSignal,
	): Promise<{ refused: string; perRef?: Map<string, string> } | { unpack: string; statuses: RefStatus[] }> {
		const { deps } = this;
		const repository = label(path);
		if (!upstream.facts)
			return { refused: `ikeda has no service API for ${path.host}, so the repository floor's facts are unknown` };
		if (deps.launchVisibilitySeeded)
			await deps.launchVisibilitySeeded(signal).catch((error: unknown) => {
				if (signal.aborted) throw signal.reason;
				throw new GitBrokerRefusal(
					"the session tree's launch visibility is not recorded, so no push is sent",
					errorText(error),
				);
			});
		const { facts: api } = upstream;
		const facts = await api.fetchRepoFacts(path.owner, path.repo, upstream.apiToken, signal).catch((error: unknown) => {
			throw new GitBrokerRefusal("the service API's facts about the repository could not be read", errorText(error));
		});
		const started = deps.now();
		// The in-process lock and the mirror lock both use the repository's lower-case key, so two spellings of one
		// repository never use its mirror at once.
		const analysis: PushAnalysis = await this.locked(repository.toLowerCase(), signal, () =>
			deps.worker.withMirrorLock(path, signal, () =>
				this.withMirrorRelay(path, upstream, signal, async (fetchUrl) => {
					const target: MirrorTarget = { host: path.host, owner: path.owner, repo: path.repo, remoteUrl: fetchUrl };
					const tips = await deps.worker.syncMirror(target, signal);
					return deps.worker.analyzeAndRepackPush({
						target,
						pack,
						commands,
						upstreamTips: tips,
						defaultBranch: facts.defaultBranch,
						signal,
					});
				}),
			),
		);
		deps.audit("git_push_analyzed", {
			repository,
			refs: commands.map((command) => command.ref),
			commits: analysis.commits,
			changedPaths: analysis.changedPaths.length,
			indexMs: analysis.indexMs,
			basesFetched: analysis.basesFetched,
			totalMs: deps.now() - started,
			outboundPackBytes: analysis.pack.length,
		});
		if (analysis.refRefusals.length > 0)
			return {
				refused: "the push was refused as a whole",
				perRef: new Map(analysis.refRefusals.map((refusal) => [refusal.ref, refusal.reason])),
			};

		const sandboxUrl = `https://${path.host}/${path.owner}/${path.repo}`;
		let ownedTips = new Map<string, string | undefined>();
		try {
			ownedTips = agentBranchTips(deps.branchesFs, deps.stateDir, sandboxUrl);
		} catch (error) {
			// An unreadable record makes the floor stricter: no branch counts as the session tree's.
			deps.audit("git_branches_unreadable", { error: errorText(error) });
		}
		const ownedBranches = [...ownedTips.keys()];
		// A rewind of an owned branch continues it only when the upstream tip the analysis verified is the one ikeda's
		// own last push left there, so nobody else's commits are replaced.
		const refUpdates = analysis.refUpdates.map((update) => {
			if (update.isFastForward !== false || !update.ref.startsWith("refs/heads/")) return update;
			const lastTip = ownedTips.get(update.ref.slice("refs/heads/".length));
			return { ...update, continuityVerified: lastTip !== undefined && lastTip === update.oldOid };
		});
		const floor = checkGitPushFloor({
			refUpdates,
			changedPaths: analysis.changedPaths,
			defaultBranch: facts.defaultBranch,
			ownedBranches,
			isChild: deps.isChild,
			extraCiPaths: deps.extraCiPaths(),
		});
		if (floor.action === "deny")
			return {
				refused: floor.refusals.length > 0 ? "the push was refused as a whole" : floor.reason,
				perRef: new Map(floor.refusals.map((refusal) => [refusal.ref, refusal.reason])),
			};
		const summary: GitPushSummary = {
			repository,
			refs: commands,
			changedPaths: analysis.changedPaths,
			ciPaths: analysis.changedPaths.filter((changed) => isCiPath(changed, deps.extraCiPaths())),
			targetVisibility: facts.visibility,
		};
		if (floor.action === "ci-dialog" && !(await deps.review.confirm("ci-change", summary, signal)))
			return { refused: "the human did not allow this CI configuration change" };

		const visibility = checkVisibilityWrite({
			treeReadPrivate: await deps.tree.privateData(),
			targetVisibility: facts.visibility,
			isChild: deps.isChild,
		});
		if (visibility.action === "deny") return { refused: visibility.reason };
		if (visibility.action === "human-confirm" && !(await deps.review.confirm("private-to-public", summary, signal)))
			return { refused: "the human did not allow a push to a public repository after a private read" };

		const verdict = await deps.review.judge(summary, visibility.facts, signal);
		if (!verdict.allowed) return { refused: verdict.reason };
		// A request that ended while it was judged sends nothing.
		if (signal.aborted) throw signal.reason;

		// The push's destination is resolved and checked now, so no lookup comes between the last checks below and the
		// push.
		const receivePackUrl = this.receivePackUrl(this.repoUrl(path, upstream));
		const addresses = await this.vetUpstream(receivePackUrl, signal);
		if (signal.aborted) throw signal.reason;

		// The floor and the visibility rule held for the facts read before the dialogs and the judge, which can take
		// minutes, so the facts they rest on are read again just before the push is sent.
		const current = await api.fetchRepo(path.owner, path.repo, upstream.apiToken, signal).catch((error: unknown) => {
			throw new GitBrokerRefusal(
				"the service API's facts about the repository could not be read again before the push was sent",
				errorText(error),
			);
		});
		if (current.defaultBranch !== facts.defaultBranch || current.visibility !== facts.visibility) {
			deps.audit("git_push_facts_changed", {
				repository,
				defaultBranch: [facts.defaultBranch, current.defaultBranch],
				visibility: [facts.visibility, current.visibility],
			});
			return {
				refused: "the repository's default branch or visibility changed while the push was checked, so it was not sent",
			};
		}
		// The judge and any dialog saw whether the session tree had read private data. A private read during the
		// review, for a target that may be public, is one they never saw.
		const readPrivateNow = await deps.tree.privateData();
		const now = checkVisibilityWrite({
			treeReadPrivate: readPrivateNow,
			targetVisibility: facts.visibility,
			isChild: deps.isChild,
		});
		if (visibility.action === "judge" && now.action !== "judge") {
			deps.audit("git_push_private_read_during_review", { repository, targetVisibility: facts.visibility });
			return {
				refused:
					"the session tree read private data while the push to a repository that may be public was checked, so it was not sent",
			};
		}
		if (signal.aborted) throw signal.reason;

		const report = await this.sendUpstream(receivePackUrl, addresses, upstream, commands, analysis.pack, signal);
		// Each ref's outcome is the upstream's, in ikeda's own words: the upstream's own text goes to the audit log alone.
		const statuses: RefStatus[] = commands.map((command) => {
			const status = report.refs.get(command.ref);
			if (status?.ok) return { ref: command.ref, ok: true };
			return {
				ref: command.ref,
				ok: false,
				reason: status === undefined ? "the upstream did not report this ref" : UPSTREAM_REFUSED_REF,
			};
		});
		const accepted = new Set(acceptedRefs(report));
		for (const command of commands) {
			if (!accepted.has(command.ref) || !command.ref.startsWith("refs/heads/") || /^0+$/.test(command.newOid)) continue;
			try {
				// A creation makes the branch the session tree's, and an update of an owned branch moves its last tip.
				if (/^0+$/.test(command.oldOid))
					recordBranch(deps.branchesFs, deps.stateDir, {
						repo: sandboxUrl,
						branch: command.ref,
						session: deps.sessionId,
						now: new Date(deps.now()),
						tip: command.newOid,
					});
				else if (ownedTips.has(branchName(command.ref)))
					recordBranchTip(deps.branchesFs, deps.stateDir, {
						repo: sandboxUrl,
						branch: command.ref,
						tip: command.newOid,
					});
			} catch (error) {
				deps.audit("git_branch_not_recorded", { repository, ref: command.ref, error: errorText(error) });
			}
		}
		deps.audit("git_push", {
			repository,
			unpack: report.unpack,
			accepted: [...accepted],
			refused: statuses.flatMap((status) => (status.ok ? [] : [status.ref])),
			upstreamReasons: [...report.refs].flatMap(([ref, status]) =>
				status.ok ? [] : [`${ref}: ${status.reason ?? "refused"}`],
			),
		});
		return { unpack: report.unpack === "ok" ? "ok" : UPSTREAM_REJECTED_PACK, statuses };
	}

	/** The upstream's `git-receive-pack` URL of a repository. */
	private receivePackUrl(repoUrl: URL): URL {
		return new URL(`${repoUrl.pathname}/git-receive-pack`, repoUrl);
	}

	/**
	 * Sends ikeda's command list and the regenerated pack to `url` at `addresses`, which were checked before the last
	 * checks, and parses its report-status.
	 */
	private async sendUpstream(
		url: URL,
		addresses: readonly string[],
		upstream: GitUpstream,
		commands: PushCommand[],
		pack: Buffer,
		signal: AbortSignal,
	): Promise<ReportStatus> {
		const body = Buffer.concat([outboundPrelude(commands), pack]);
		const headers: Record<string, string> = {
			"content-type": "application/x-git-receive-pack-request",
			accept: "application/x-git-receive-pack-result",
			"user-agent": "git/ikeda-broker",
			"content-length": String(body.length),
		};
		if (upstream.authorization !== undefined) headers.authorization = upstream.authorization;
		const { request, response } = await this.dial(url, "POST", headers, signal, addresses);
		request.end(body);
		const answer = await response;
		const status = answer.statusCode ?? 502;
		if (status !== 200) {
			answer.destroy();
			throw new GitBrokerRefusal(`the upstream answered the push with HTTP ${status}`);
		}
		const chunks: Buffer[] = [];
		let total = 0;
		try {
			for await (const chunk of answer as AsyncIterable<Buffer>) {
				total += chunk.length;
				if (total > MAX_PUSH_RESULT_BYTES) {
					answer.destroy();
					throw new GitBrokerRefusal("the upstream's answer to the push is too large");
				}
				chunks.push(chunk);
			}
		} catch (error) {
			if (error instanceof GitBrokerRefusal) throw error;
			throw new GitBrokerRefusal("the upstream's answer to the push could not be read");
		}
		try {
			return parseReportStatus(Buffer.concat(chunks), true);
		} catch (error) {
			throw new GitBrokerRefusal("the upstream's report-status could not be read", errorText(error));
		}
	}
}

/** One admitted broker request: its parts, its end, and its hold on the aggregate byte bound. */
interface BrokerRequest {
	req: IncomingMessage;
	res: ServerResponse;
	path: GitBrokerPath;
	upstream: GitUpstream;
	signal: AbortSignal;
	hold: ByteHold;
}

/** `promise`, or a rejection with the signal's reason once it aborts. */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/** The host the sandbox named in its path, canonical, and its port, 443 when it names none. */
function namedHost(path: Pick<GitBrokerPath, "host">): { host: string | undefined; port: number } {
	const port = /:(\d{1,5})$/.exec(path.host);
	return {
		host: canonicalHost(port ? path.host.slice(0, port.index) : path.host),
		port: port?.[1] === undefined ? 443 : Number(port[1]),
	};
}

/** An error's message when it is ikeda's own words (`GitBrokerRefusal`), else `fallback`. */
const shownMessage = (error: unknown, fallback: string): string =>
	error instanceof GitBrokerRefusal ? error.message : fallback;

/** What an error adds for the audit log alone: a refusal's `detail`, or another error's message. */
const detailOf = (error: unknown): string | undefined =>
	error instanceof GitBrokerRefusal ? error.detail : errorText(error);

/** `<host>/<owner>/<repo>`. */
const label = (path: Pick<GitBrokerPath, "host" | "owner" | "repo">): string =>
	`${path.host}/${path.owner}/${path.repo}`;

/** The status the sandbox sees for an upstream's non-200: never a redirect, and never an authentication challenge. */
function upstreamStatus(status: number): number {
	if (status >= 300 && status < 400) return 502;
	if (status === 401 || status === 407) return 403;
	if (status === 404 || status === 403) return status;
	return 502;
}

/** The base64 credential of GitHub's git Basic authentication with a token, which the audit log drops too. */
export const githubBasicCredential = (token: string): string =>
	Buffer.from(`x-access-token:${token}`).toString("base64");

/** The `Authorization` value ikeda sends to GitHub's git endpoints with a token. */
export const githubGitAuthorization = (token: string): string => `Basic ${githubBasicCredential(token)}`;

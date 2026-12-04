// modeled on the previous setup's gh broker, its limits only (ledger L-098): it ran a host gh, and this never does
// The gh broker (docs/plan.md P7a `brokers/gh.ts`, design "Credentials and brokers", ledger L-132, L-133): the sandbox's
// `gh` shim posts its raw argv to `https://gh.ikeda.internal:<port>/gh` on the broker channel, which checked the name
// and the capability token first. The broker parses the argv itself (`gh-parse.ts` `parseGhArgv`), trusting nothing
// the shim parsed, and makes the one GitHub REST request it maps to on the host, never starting a host `gh`. The
// request's `repo` is the sandbox's own choice, like a push URL: every write targets it, and the floor, the
// visibility rule, and the judge (which sees `targetRepo`) decide about it.
//
// Every REST request is dialed through `upstream.ts` (`vetUpstream`, `requestPinned`): `deniedDomains`, the host's
// addresses checked and pinned, no redirect followed, `Accept-Encoding: identity` with a gzip answer decoded as a
// bounded stream (never decoded for a HEAD request, a bodyless 204, or a status not 2xx). The credential goes only
// into that outbound request's `Authorization`, and is struck from every answer body and every logged error. An
// upstream's non-2xx body is never passed on: the sandbox sees the status in ikeda's own words, and an answer's media type is one
// of the broker's own (`GhMediaType`), never the upstream's `Content-Type` header. A configured credential that failed
// to resolve refuses every request with 503, never falling back to anonymous. Requests in flight are capped at
// `MAX_CONCURRENT_GH_REQUESTS`, and each holds its place and its `GH_REQUEST_DEADLINE_MS` deadline until its answer is
// written out or its client goes: a client still reading at the deadline is cut off, and so is one not taking the 504
// written at the deadline within `GH_REFUSAL_CUTOFF_MS`. Every session tree call is ended by the deadline too, each
// upstream request at `GH_UPSTREAM_TIMEOUT_MS`, an upstream answer past `MAX_GH_RESPONSE_BYTES` is refused, and so is
// a whole answer to the shim past `MAX_OUTPUT_BYTES`, and a refusal's reason past it is not shown.
//
// Reads (`pr list`, `pr view`, `pr diff`, `issue view`, and `gh api` GET or HEAD of `repos/<owner>/<repo>[/...]`) pass
// the floor (`floor/repo.ts` `checkGithubApiFloor`), charge their request target's bytes to the tree's
// `budgets.ghRead` within `GH_READ_BUDGET_BYTES` in one atomic step, and read the repository's visibility. A read of a
// public repository asks for its data without the credential, so a repository made private since then answers 404
// rather than data the tree was not marked for. Any other read is recorded in the tree (`floor/visibility.ts`
// `markReadVisibility`) before any of its data is asked for, with the credential.
//
// Writes (`pr create`, `pr comment`, `issue comment`) from a subagent are refused with 403 as soon as they are parsed,
// since the policy's `subagents.offMachineWrites` is `deny` (`floor/repo.ts` `CHILD_OFF_MACHINE_WRITE`). Any other
// write waits for the tree's launch visibility, read the repository's
// facts (`github-facts.ts`), for `pr create` require `--head` to be a branch already pushed to the same repository, and
// for `pr comment` require the number to name a pull request, not an issue. Then the floor, the visibility rule (a
// public target after a private read goes to the human in the root, trigger `private-to-public`, and is refused in a
// child), and the judge, as an off-machine write whose allow is never cached. Right before the write is sent, its
// addresses are checked, the pushed head is looked up again, and the repository's default branch and visibility are
// read again last, right before the tree's private-data flag and the judge's allow (`GhWriteVerdict` `isFresh`). The
// write is refused when the default branch, the visibility, or the pushed head changed, when the tree read private
// data while a write to a target that may be public was checked, or when the allow went stale (a mode change or the
// session's close).
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream";
import { fileURLToPath } from "node:url";
import { createGunzip } from "node:zlib";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { Json } from "../audit/log.ts";
import { CHILD_OFF_MACHINE_WRITE, checkGithubApiFloor } from "../floor/repo.ts";
import { checkVisibilityWrite, markReadVisibility, type Visibility } from "../floor/visibility.ts";
import type { TreeStore } from "../net/decider.ts";
import {
	DIFF_ACCEPT,
	type GhOperation,
	GhParseError,
	type GhRepo,
	type GhWriteBody,
	MAX_ARGS,
	parseGhArgv,
} from "./gh-parse.ts";
import { type ByteHold, readBody } from "./git.ts";
import { GITHUB_API_BASE, type GithubFacts, type RepoFacts } from "./github-facts.ts";
import { DNS_TIMEOUT_MS, requestPinned, type UpstreamNetwork, UpstreamRefusal, vetUpstream } from "./upstream.ts";

/** The tree counter of the gh broker's read bytes. */
export const GH_READ_BUDGET_KEY = "budgets.ghRead";
/** The bytes of request targets the gh broker reads within, per session tree. */
export const GH_READ_BUDGET_BYTES = 1_048_576;
/** The most bytes of one request to the broker (its JSON argv). */
export const MAX_GH_REQUEST_BYTES = 256 * 1024;
/** The most bytes of one upstream answer read and passed on. */
export const MAX_GH_RESPONSE_BYTES = 1024 * 1024;
/** The most bytes of the whole JSON answer to the shim: every answer body, the comments' included, and the framing. */
export const MAX_OUTPUT_BYTES = 1024 * 1024;
/** The most gh broker requests that run at once. */
export const MAX_CONCURRENT_GH_REQUESTS = 32;
/** How long one gh broker request may run, end to end. */
export const GH_REQUEST_DEADLINE_MS = 120_000;
/** How long a 504 written after the deadline may take to be written out before its client is cut off. */
export const GH_REFUSAL_CUTOFF_MS = 2000;
/** How long one upstream REST request may run. */
export const GH_UPSTREAM_TIMEOUT_MS = 45_000;
/** What an answer body holds in place of the credential. */
export const REDACTED = "[redacted]";

/** The broker's one route. */
export const GH_ROUTE = "/gh";

/**
 * The directory of the sandbox's `gh` shim (`shim/gh`), first on every bash command's PATH. Write-denied in every
 * profile and with no human lane (`DenyContext.ghShimPaths`), also when the ikeda checkout itself is the project.
 */
export const GH_SHIM_DIR = fileURLToPath(new URL("./shim/", import.meta.url));

/**
 * Everything the shim runs: its directory, and every module it imports (`git/config-allow.ts`, which imports nothing).
 * Write-denied in every profile and with no human lane (`DenyContext.ghShimPaths`, `LaneInput.ghShimPaths`), so no
 * sandboxed process can change the code the shim runs when the ikeda checkout itself is the project.
 */
export const GH_SHIM_PATHS: readonly string[] = [
	GH_SHIM_DIR,
	fileURLToPath(new URL("../git/config-allow.ts", import.meta.url)),
];

/** What the shim posts: its raw argv, and the repository its checkout names, which the sandbox chose. */
export const GhBrokerRequestSchema = Type.Object(
	{
		argv: Type.Array(Type.String({ maxLength: MAX_GH_REQUEST_BYTES }), { maxItems: MAX_ARGS }),
		repo: Type.Optional(
			Type.Object(
				{ owner: Type.String({ maxLength: 100 }), repo: Type.String({ maxLength: 100 }) },
				{ additionalProperties: false },
			),
		),
	},
	{ additionalProperties: false },
);

/** The media types the broker names for an answer, whatever the upstream's `Content-Type` said. */
export type GhMediaType = "application/json" | typeof DIFF_ACCEPT | "text/plain" | "application/octet-stream";

/** One upstream answer as the sandbox gets it. */
export interface GhAnswer {
	status: number;
	/** The broker's own media type for the body (`answerMediaType`), or empty when the status is not 2xx. */
	contentType: GhMediaType | "";
	/** The answer body with the credential struck, or empty when the status is not 2xx. */
	body: string;
	/** For a status that is not 2xx: what happened, in ikeda's own words. */
	error?: string;
}

/** The broker's answer to the shim: the operation's answer, and its comments' for `--comments`. */
export interface GhBrokerAnswer extends GhAnswer {
	comments?: GhAnswer;
}

/** One write as the human and the judge see it. Everything in it came from the sandbox, so all of it is untrusted. */
export interface GhJudgedWrite {
	op: GhOperation["op"];
	/** `owner/repo`. */
	targetRepo: string;
	method: "POST";
	path: string;
	body: GhWriteBody;
	targetVisibility: Visibility;
	treeReadPrivate: boolean;
	/** A write off this machine: its allow is never cached. */
	offMachineWrite: true;
}

/**
 * The judge's verdict on one write. An allow's `isFresh` is undefined while the allow still holds, and otherwise why it
 * no longer does (the mode changed since it was decided, or the session closed): the broker asks it right before the
 * write is sent.
 */
export type GhWriteVerdict =
	| { allowed: true; reason: string; isFresh: () => string | undefined }
	| { allowed: false; reason: string };

/** The human and the judge, from the pi wiring. `signal` ends the request's wait. */
export interface GhWriteReview {
	/** Asks the human in the root. Resolves false without a UI, on a timeout, on abort, and on any failure. */
	confirm(trigger: "private-to-public", write: GhJudgedWrite, signal?: AbortSignal): Promise<boolean>;
	/** The judge, for an off-machine write. Resolves a deny on abort and on any failure. */
	judge(write: GhJudgedWrite, signal?: AbortSignal): Promise<GhWriteVerdict>;
}

/** The session tree: its private-data flag and the read budget's counter. */
export interface GhBrokerTree extends Pick<TreeStore, "chargeIfWithin"> {
	set(key: "privateData", value: true): void | Promise<void>;
	privateData(): boolean | Promise<boolean>;
}

/** The broker's bounds. Each defaults to its constant, and tests set them lower. */
export interface GhBrokerLimits {
	/** `MAX_CONCURRENT_GH_REQUESTS`. */
	requests: number;
	/** `GH_REQUEST_DEADLINE_MS`. */
	deadlineMs: number;
	/** `GH_UPSTREAM_TIMEOUT_MS`. */
	upstreamTimeoutMs: number;
	/** `MAX_GH_RESPONSE_BYTES`. */
	responseBytes: number;
	/** `upstream.ts` `DNS_TIMEOUT_MS`. */
	dnsTimeoutMs: number;
}

export interface GhBrokerDeps {
	/** The REST base. `GITHUB_API_BASE` in production, a mock server's in tests. */
	apiBase?: string;
	network: UpstreamNetwork;
	facts: GithubFacts;
	/**
	 * The GitHub credential, once resolved: undefined when none is configured, and a rejection when the configured one
	 * could not be resolved, which refuses every request (ikeda's own words when it is a `GhBrokerRefusal`).
	 */
	credential: (signal: AbortSignal) => Promise<string | undefined>;
	tree: GhBrokerTree;
	review: GhWriteReview;
	/** Whether this pi process is a subagent: every write it makes is refused (`subagents.offMachineWrites`). */
	isChild: boolean;
	/** The policy's `ci.paths`. */
	extraCiPaths: () => readonly string[];
	/** Never given the credential. */
	audit: (kind: string, data: Record<string, Json>) => void;
	/**
	 * Resolves once the tree's launch visibility is recorded, and rejects when it could not be. Every write waits for
	 * it. Undefined: it already is.
	 */
	launchVisibilitySeeded?: (signal: AbortSignal) => Promise<void>;
	limits?: Partial<GhBrokerLimits>;
}

/** A refusal or failure whose message is ikeda's own words, safe to show the sandbox. */
export class GhBrokerRefusal extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

/** A refusal to the shim, within `MAX_OUTPUT_BYTES`: a reason past it, as a judge's may be, is not shown. */
function refuse(res: ServerResponse, status: number, message: string): void {
	if (res.headersSent || res.destroyed) {
		res.destroy();
		return;
	}
	let text = JSON.stringify({ error: `ikeda gh broker: ${message}` });
	if (Buffer.byteLength(text) > MAX_OUTPUT_BYTES)
		text = JSON.stringify({
			error: `ikeda gh broker: the request was refused, and its reason would be more than ${MAX_OUTPUT_BYTES} bytes`,
		});
	res.writeHead(status, { ...JSON_HEADERS, connection: "close" });
	res.end(text);
}

/** The body held whole is at most `MAX_GH_REQUEST_BYTES`, and requests at most `requests`, so no aggregate bound. */
const UNBOUNDED_HOLD: ByteHold = { reserve: () => true, release: () => {} };

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** `text` with every occurrence of `secret` struck. */
export function redact(text: string, secret: string | undefined): string {
	return secret === undefined || secret === "" ? text : text.split(secret).join(REDACTED);
}

/** The most characters of a dependency's error, or of a refusal's reason, kept for the audit log. */
export const MAX_DETAIL_CHARS = 500;

/**
 * A dependency's error, or a refusal's reason (a judge's included), as audit detail: the credential struck, control
 * characters replaced, and cut short.
 */
export function errorDetail(error: unknown, secret: string | undefined): string {
	return redact(errorText(error), secret)
		.replace(/\p{Cc}/gu, " ")
		.slice(0, MAX_DETAIL_CHARS);
}

/** The broker's own media type for an upstream `Content-Type`, which is never passed on itself. */
export function answerMediaType(contentType: unknown): GhMediaType {
	if (typeof contentType !== "string") return "application/octet-stream";
	const type = (contentType.split(";")[0] ?? "").trim().toLowerCase();
	if (type === "application/json" || /^application\/[a-z0-9.-]+\+json$/.test(type)) return "application/json";
	if (type === DIFF_ACCEPT || type === "application/vnd.github.diff") return DIFF_ACCEPT;
	if (type === "text/plain") return "text/plain";
	return "application/octet-stream";
}

/**
 * `call`'s result, or a rejection with `signal`'s reason as soon as it aborts, so a stalled session tree call ends at
 * the request's deadline or when its client goes.
 */
async function untilAborted<T>(call: () => T | Promise<T>, signal: AbortSignal): Promise<T> {
	signal.throwIfAborted();
	let onAbort = () => {};
	const aborted = new Promise<never>((_resolve, reject) => {
		onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
	});
	try {
		return await Promise.race([Promise.resolve().then(call), aborted]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

const label = (repo: GhRepo): string => `${repo.owner}/${repo.repo}`;

/** A request target: its path and query. */
const target = (path: string, query: string): string => (query === "" ? path : `${path}?${query}`);

/**
 * An answer body within `max` bytes, decoded when it is gzip. Throws a `GhBrokerRefusal` past `max`. A bodyless answer
 * (to a HEAD request, or a 204) is empty, and its `Content-Encoding` is not decoded.
 */
async function readAnswer(answer: IncomingMessage, max: number, bodyless: boolean): Promise<Buffer> {
	if (bodyless) {
		answer.resume();
		return Buffer.alloc(0);
	}
	const encoding = String(answer.headers["content-encoding"] ?? "")
		.trim()
		.toLowerCase();
	let source: NodeJS.ReadableStream & AsyncIterable<Buffer> = answer;
	if (encoding === "gzip" || encoding === "x-gzip") {
		const gunzip = createGunzip();
		pipeline(answer, gunzip, () => undefined);
		source = gunzip;
	} else if (encoding !== "" && encoding !== "identity") {
		answer.destroy();
		throw new GhBrokerRefusal(502, "the GitHub API answered in an unsupported Content-Encoding");
	}
	const chunks: Buffer[] = [];
	let total = 0;
	try {
		for await (const chunk of source) {
			total += chunk.length;
			if (total > max) throw new GhBrokerRefusal(502, `the GitHub API answered with more than ${max} bytes`);
			chunks.push(chunk);
		}
	} catch (error) {
		answer.destroy();
		if (error instanceof GhBrokerRefusal) throw error;
		throw new GhBrokerRefusal(502, "the GitHub API's answer could not be read");
	}
	return Buffer.concat(chunks);
}

/** One REST request the broker makes. */
interface UpstreamRequest {
	method: "GET" | "HEAD" | "POST";
	path: string;
	query: string;
	accept?: string | undefined;
	body?: Buffer;
}

export class GhBroker {
	private readonly deps: GhBrokerDeps;
	private readonly limits: GhBrokerLimits;
	private readonly apiBase: string;
	/** The requests holding a place now, from admission until their answer is written out or their client goes. */
	private active = 0;

	constructor(deps: GhBrokerDeps) {
		this.deps = deps;
		this.apiBase = (deps.apiBase ?? GITHUB_API_BASE).replace(/\/+$/, "");
		this.limits = {
			requests: deps.limits?.requests ?? MAX_CONCURRENT_GH_REQUESTS,
			deadlineMs: deps.limits?.deadlineMs ?? GH_REQUEST_DEADLINE_MS,
			upstreamTimeoutMs: deps.limits?.upstreamTimeoutMs ?? GH_UPSTREAM_TIMEOUT_MS,
			responseBytes: deps.limits?.responseBytes ?? MAX_GH_RESPONSE_BYTES,
			dnsTimeoutMs: deps.limits?.dnsTimeoutMs ?? DNS_TIMEOUT_MS,
		};
	}

	/** The channel handler (`BrokerChannel` `handlers.gh`). */
	readonly handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const path = (req.url ?? "/").split("?")[0];
		if (path !== GH_ROUTE) {
			refuse(res, 404, "not found");
			return;
		}
		if (req.method !== "POST") {
			refuse(res, 405, `${GH_ROUTE} takes POST`);
			return;
		}
		// Admission comes before any byte of the body is read.
		if (this.active >= this.limits.requests) {
			this.deps.audit("gh_broker_busy", {});
			refuse(res, 503, "the broker is serving as many requests as it may, try again later");
			return;
		}
		this.active++;
		const controller = new AbortController();
		/** Set once the answer is being written: from then on the deadline cuts the client off. */
		let responding = false;
		let deadlinePassed = false;
		/** Armed when the deadline passed before the answer was written: it cuts off a 504 that is not written out. */
		let cutoff: NodeJS.Timeout | undefined;
		const deadline = setTimeout(() => {
			deadlinePassed = true;
			controller.abort(new GhBrokerRefusal(504, `the request did not finish within ${this.limits.deadlineMs} ms`));
			if (responding) res.destroy();
		}, this.limits.deadlineMs);
		const onClose = () => {
			if (!res.writableFinished) controller.abort(new GhBrokerRefusal(499, "the client went away"));
		};
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			clearTimeout(deadline);
			clearTimeout(cutoff);
			res.removeListener("close", onClose);
			req.removeListener("aborted", onClose);
			res.removeListener("finish", release);
			res.removeListener("close", release);
			this.active--;
		};
		res.once("close", onClose);
		req.once("aborted", onClose);
		let operation: GhOperation | undefined;
		let token: string | undefined;
		try {
			operation = await this.operation(req, controller.signal);
			// A subagent's write is an off-machine write, which `subagents.offMachineWrites: deny` refuses before anything
			// else, the credential included.
			if (operation.kind !== "read" && this.deps.isChild)
				throw new GhBrokerRefusal(403, `gh ${operation.op} is refused: ${CHILD_OFF_MACHINE_WRITE}`);
			token = await this.deps.credential(controller.signal).catch((error: unknown) => {
				if (controller.signal.aborted) throw controller.signal.reason;
				throw new GhBrokerRefusal(
					503,
					error instanceof GhBrokerRefusal
						? error.message
						: "the GitHub credential could not be resolved, so every gh request is refused",
				);
			});
			const answer =
				operation.kind === "read"
					? await this.read(operation, token, controller.signal)
					: await this.write(operation, token, controller.signal);
			const text = JSON.stringify(answer);
			if (Buffer.byteLength(text) > MAX_OUTPUT_BYTES)
				throw new GhBrokerRefusal(502, `the answer would be more than ${MAX_OUTPUT_BYTES} bytes`);
			if (controller.signal.aborted) throw controller.signal.reason;
			if (res.destroyed) return;
			responding = true;
			res.writeHead(200, JSON_HEADERS);
			res.end(text);
		} catch (error) {
			const stopped = controller.signal.aborted ? controller.signal.reason : error;
			const refusal =
				stopped instanceof GhBrokerRefusal ? stopped : new GhBrokerRefusal(500, "the request failed in the broker");
			const reason = redact(refusal.message, token);
			this.deps.audit("gh_refused", {
				status: refusal.status,
				reason: errorDetail(reason, token),
				...(operation ? { op: operation.op, repository: label(operation.targetRepo), path: operation.path } : {}),
				...(stopped instanceof GhBrokerRefusal ? {} : { detail: errorDetail(stopped, token) }),
			});
			responding = true;
			refuse(res, refusal.status, reason);
		} finally {
			// The place and the deadline are held until the answer is written out or the client goes.
			responding = true;
			if (res.writableFinished || res.destroyed) release();
			else {
				res.once("finish", release);
				res.once("close", release);
				if (deadlinePassed)
					cutoff = setTimeout(() => res.destroy(), Math.min(GH_REFUSAL_CUTOFF_MS, this.limits.deadlineMs));
			}
		}
	};

	/** The request's body read within `MAX_GH_REQUEST_BYTES`, checked, and its argv parsed here. */
	private async operation(req: IncomingMessage, signal: AbortSignal): Promise<GhOperation> {
		let raw: Buffer;
		try {
			raw = await readBody(req, MAX_GH_REQUEST_BYTES, UNBOUNDED_HOLD, signal);
		} catch (error) {
			if (signal.aborted) throw signal.reason;
			throw new GhBrokerRefusal(413, errorText(error));
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw.toString("utf8"));
		} catch {
			throw new GhBrokerRefusal(400, "the request is not JSON");
		}
		if (!Value.Check(GhBrokerRequestSchema, parsed))
			throw new GhBrokerRefusal(400, "the request is not { argv: string[], repo?: { owner, repo } }");
		try {
			return parseGhArgv(parsed.argv, parsed.repo);
		} catch (error) {
			if (error instanceof GhParseError) throw new GhBrokerRefusal(400, error.message);
			throw error;
		}
	}

	/** The addresses the REST base may be dialed at, checked now. */
	private async vet(url: URL, signal: AbortSignal): Promise<readonly string[]> {
		try {
			return await vetUpstream(url, this.deps.network, signal, this.limits.dnsTimeoutMs);
		} catch (error) {
			if (signal.aborted) throw signal.reason;
			throw new GhBrokerRefusal(403, error instanceof UpstreamRefusal ? error.message : "the upstream was refused");
		}
	}

	private url(path: string, query: string): URL {
		return new URL(`${this.apiBase}${target(path, query)}`);
	}

	/**
	 * One REST request, dialed at `options.addresses` when the caller checked them already, else checked here. The
	 * credential goes into its `Authorization` alone, never for an `anonymous` request, and is struck from the answer.
	 */
	private async upstream(
		request: UpstreamRequest,
		token: string | undefined,
		signal: AbortSignal,
		options: { anonymous?: boolean; addresses?: readonly string[] } = {},
	): Promise<GhAnswer> {
		const url = this.url(request.path, request.query);
		const checked = options.addresses ?? (await this.vet(url, signal));
		const headers: Record<string, string> = {
			accept: request.accept ?? "application/vnd.github+json",
			"x-github-api-version": "2022-11-28",
			"user-agent": "ikeda-gh-broker",
			"accept-encoding": "identity",
		};
		if (request.body !== undefined) {
			headers["content-type"] = "application/json; charset=utf-8";
			headers["content-length"] = String(request.body.length);
		}
		if (token !== undefined && options.anonymous !== true) headers.authorization = `Bearer ${token}`;
		const upstreamSignal = AbortSignal.any([signal, AbortSignal.timeout(this.limits.upstreamTimeoutMs)]);
		let answer: IncomingMessage;
		try {
			const exchange = requestPinned(url, checked, { method: request.method, headers, signal: upstreamSignal });
			exchange.request.end(request.body);
			answer = await exchange.response;
		} catch {
			if (signal.aborted) throw signal.reason;
			throw new GhBrokerRefusal(502, "the GitHub API request failed");
		}
		const status = answer.statusCode ?? 502;
		if (status < 200 || status > 299) {
			answer.destroy();
			return { status, contentType: "", body: "", error: `the GitHub API answered HTTP ${status}` };
		}
		const bodyless = request.method === "HEAD" || status === 204;
		let body: Buffer;
		try {
			body = await readAnswer(answer, this.limits.responseBytes, bodyless);
		} catch (error) {
			if (signal.aborted) throw signal.reason;
			throw error;
		}
		return {
			status,
			contentType: answerMediaType(answer.headers["content-type"]),
			body: redact(body.toString("utf8"), token),
		};
	}

	/** The repository's visibility from the API, or `unknown` when it cannot be read. */
	private async visibility(repo: GhRepo, token: string | undefined, signal: AbortSignal): Promise<Visibility> {
		try {
			return (await this.deps.facts.fetchRepo(repo.owner, repo.repo, token, signal)).visibility;
		} catch (error) {
			if (signal.aborted) throw signal.reason;
			this.deps.audit("gh_facts_failed", { repository: label(repo), error: errorDetail(error, token) });
			return "unknown";
		}
	}

	private async read(operation: GhOperation, token: string | undefined, signal: AbortSignal): Promise<GhBrokerAnswer> {
		const { deps } = this;
		const floor = checkGithubApiFloor({
			method: operation.method,
			path: operation.path,
			body: undefined,
			defaultBranch: undefined,
			isChild: deps.isChild,
			extraCiPaths: deps.extraCiPaths(),
		});
		if (floor.action === "deny") throw new GhBrokerRefusal(403, floor.reason);
		const targets = [operation, ...(operation.comments ? [operation.comments] : [])];
		const bytes = targets.reduce((sum, one) => sum + Buffer.byteLength(target(one.path, one.query)), 0);
		let over: string[];
		try {
			over = await untilAborted(
				() => deps.tree.chargeIfWithin([{ key: GH_READ_BUDGET_KEY, amount: bytes, limit: GH_READ_BUDGET_BYTES }]),
				signal,
			);
		} catch {
			if (signal.aborted) throw signal.reason;
			throw new GhBrokerRefusal(503, "the session tree did not record the read's bytes, so it was refused");
		}
		if (over.length > 0) throw new GhBrokerRefusal(429, "the read passes the session's gh read budget");
		const visibility = await this.visibility(operation.targetRepo, token, signal);
		// A public repository's data is asked for without the credential: made private since, it answers 404.
		const anonymous = visibility === "public";
		if (!anonymous) {
			try {
				await untilAborted(() => markReadVisibility(deps.tree, visibility), signal);
			} catch {
				if (signal.aborted) throw signal.reason;
				throw new GhBrokerRefusal(503, "the session tree did not record a private read, so it was refused");
			}
		}
		const request = {
			method: operation.method,
			path: operation.path,
			query: operation.query,
			accept: operation.accept,
		};
		const answer: GhBrokerAnswer = await this.upstream(request, token, signal, { anonymous });
		if (operation.comments && answer.status >= 200 && answer.status <= 299)
			answer.comments = await this.upstream({ method: "GET", ...operation.comments }, token, signal, { anonymous });
		deps.audit("gh_read", {
			op: operation.op,
			repository: label(operation.targetRepo),
			method: operation.method,
			path: target(operation.path, operation.query),
			visibility,
			anonymous,
			status: answer.status,
			chargedBytes: bytes,
		});
		return answer;
	}

	/** One read of a write's facts, refused with 503 when it fails. */
	private async writeFact<T>(
		operation: GhOperation,
		token: string | undefined,
		signal: AbortSignal,
		again: boolean,
		fetch: () => Promise<T>,
	): Promise<T> {
		try {
			return await fetch();
		} catch (error) {
			if (signal.aborted) throw signal.reason;
			this.deps.audit("gh_facts_failed", {
				repository: label(operation.targetRepo),
				error: errorDetail(error, token),
			});
			throw new GhBrokerRefusal(
				503,
				`the service API's facts about the repository could not be read${again ? " again before the write was sent" : ""}`,
			);
		}
	}

	/** The facts a write rests on: the repository's, with its branches for `pr create`. */
	private writeFacts(
		operation: GhOperation,
		token: string | undefined,
		signal: AbortSignal,
	): Promise<Omit<RepoFacts, "branches"> & { branches?: Map<string, string> }> {
		const { owner, repo } = operation.targetRepo;
		return this.writeFact(operation, token, signal, false, () =>
			operation.op === "pr create"
				? this.deps.facts.fetchRepoFacts(owner, repo, token, signal)
				: this.deps.facts.fetchRepo(owner, repo, token, signal),
		);
	}

	/** For `pr comment`: refused unless its number names a pull request, not an issue. */
	private async requirePullRequest(operation: GhOperation, token: string | undefined, signal: AbortSignal) {
		const pull = /^(\/repos\/[^/]+\/[^/]+)\/issues\/([0-9]+)\/comments$/.exec(operation.path);
		if (!pull) throw new GhBrokerRefusal(400, "gh pr comment names no pull request");
		const path = `${pull[1]}/pulls/${pull[2]}`;
		const answer = await this.upstream({ method: "GET", path, query: "" }, token, signal);
		if (answer.status !== 200)
			throw new GhBrokerRefusal(
				404,
				`#${pull[2]} is not a pull request in ${label(operation.targetRepo)} (HTTP ${answer.status}), so gh pr comment is refused`,
			);
	}

	private async write(operation: GhOperation, token: string | undefined, signal: AbortSignal): Promise<GhAnswer> {
		const { deps } = this;
		const repository = label(operation.targetRepo);
		const { owner, repo } = operation.targetRepo;
		if (deps.launchVisibilitySeeded)
			await deps.launchVisibilitySeeded(signal).catch((error: unknown) => {
				if (signal.aborted) throw signal.reason;
				deps.audit("gh_launch_visibility_unknown", { error: errorDetail(error, token) });
				throw new GhBrokerRefusal(503, "the session tree's launch visibility is not recorded, so no write is sent");
			});
		const facts = await this.writeFacts(operation, token, signal);
		const body: Record<string, string | boolean> = { ...operation.body };
		if (operation.op === "pr create") {
			const head = String(body.head);
			if (!facts.branches?.has(head))
				throw new GhBrokerRefusal(
					403,
					`the head ${head} is not a branch pushed to ${repository}, so the pull request is refused`,
				);
			body.base ??= facts.defaultBranch;
		}
		if (operation.op === "pr comment") await this.requirePullRequest(operation, token, signal);
		const floor = checkGithubApiFloor({
			method: operation.method,
			path: operation.path,
			body,
			defaultBranch: facts.defaultBranch,
			isChild: deps.isChild,
			extraCiPaths: deps.extraCiPaths(),
		});
		if (floor.action === "deny") throw new GhBrokerRefusal(403, floor.reason);
		if (floor.action !== "judge") throw new GhBrokerRefusal(403, "the gh broker sends no CI configuration change");
		const treeReadPrivate = await this.treeReadPrivate(signal);
		const visibility = checkVisibilityWrite({
			treeReadPrivate,
			targetVisibility: facts.visibility,
			isChild: deps.isChild,
		});
		const judged: GhJudgedWrite = {
			op: operation.op,
			targetRepo: repository,
			method: "POST",
			path: operation.path,
			body,
			targetVisibility: facts.visibility,
			treeReadPrivate,
			offMachineWrite: true,
		};
		if (visibility.action === "deny") throw new GhBrokerRefusal(403, visibility.reason);
		if (visibility.action === "human-confirm" && !(await deps.review.confirm("private-to-public", judged, signal)))
			throw new GhBrokerRefusal(403, "the human did not allow a write to a public repository after a private read");
		const verdict = await deps.review.judge(judged, signal);
		if (!verdict.allowed) throw new GhBrokerRefusal(403, verdict.reason);
		if (signal.aborted) throw signal.reason;

		// The destination is checked now, so no lookup comes between the last checks below and the write. The pushed head
		// is looked up first, and the repository's default branch and visibility last, right before the tree's flag.
		const addresses = await this.vet(this.url(operation.path, operation.query), signal);
		const headGone =
			operation.op === "pr create" &&
			!(
				await this.writeFact(operation, token, signal, true, () => deps.facts.fetchBranches(owner, repo, token, signal))
			).has(String(body.head));
		const current = await this.writeFact(operation, token, signal, true, () =>
			deps.facts.fetchRepo(owner, repo, token, signal),
		);
		if (current.defaultBranch !== facts.defaultBranch || current.visibility !== facts.visibility || headGone) {
			deps.audit("gh_write_facts_changed", {
				repository,
				defaultBranch: [facts.defaultBranch, current.defaultBranch],
				visibility: [facts.visibility, current.visibility],
				headGone,
			});
			throw new GhBrokerRefusal(
				409,
				"the repository's default branch, visibility, or pushed head changed while the write was checked, so it was not sent",
			);
		}
		const now = checkVisibilityWrite({
			treeReadPrivate: await this.treeReadPrivate(signal),
			targetVisibility: facts.visibility,
			isChild: deps.isChild,
		});
		if (visibility.action === "judge" && now.action !== "judge") {
			deps.audit("gh_write_private_read_during_review", { repository, targetVisibility: facts.visibility });
			throw new GhBrokerRefusal(
				409,
				"the session tree read private data while the write to a repository that may be public was checked, so it was not sent",
			);
		}
		// The judge's allow is asked again last, so a mode change or the session's close during the lookups above sends
		// nothing.
		const stale = verdict.isFresh();
		if (stale !== undefined) {
			deps.audit("gh_write_stale", { repository });
			throw new GhBrokerRefusal(403, stale);
		}
		if (signal.aborted) throw signal.reason;
		const answer = await this.upstream(
			{ method: "POST", path: operation.path, query: operation.query, body: Buffer.from(JSON.stringify(body)) },
			token,
			signal,
			{ addresses },
		);
		deps.audit("gh_write", {
			op: operation.op,
			repository,
			path: operation.path,
			targetVisibility: facts.visibility,
			treeReadPrivate,
			status: answer.status,
		});
		return answer;
	}

	/** The tree's private-data flag, refused with 503 when the tree does not answer. */
	private async treeReadPrivate(signal: AbortSignal): Promise<boolean> {
		try {
			return await untilAborted(() => this.deps.tree.privateData(), signal);
		} catch {
			if (signal.aborted) throw signal.reason;
			throw new GhBrokerRefusal(
				503,
				"the session tree did not answer whether it read private data, so no write is sent",
			);
		}
	}
}

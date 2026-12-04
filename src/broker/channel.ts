// The broker channel (docs/plan.md P2c `broker/channel.ts`, design "Credentials and brokers", G-0.7): one TLS listener
// on host loopback that every broker of this pi process will serve from, reached from the sandbox by reserved hostname
// (`<name>.ikeda.internal`, the port in the URL) through srt's proxy. srt maps those names to the listener through its
// `network.resolve` seam (`sandbox/network.ts`), and verifies the listener's certificate with pi's process trust, which
// ikeda extends with its per-install CA (`ca.ts`, `trust.ts`).
//
// Every request must carry this process's capability token (`Authorization: Bearer <token>`), which ikeda puts in the
// bash sandbox's environment as IKEDA_BROKER_TOKEN. Any other token, or none, is refused with 403 before routing. A
// name that is not one of the channel's is refused with 421. The channel answers for `channel`, `git`, and `gh`
// (P5), and serves `GET /health` on each. A broker mounts on its name with a handler (`ChannelDeps.handlers`, the git
// broker in P6), which gets every other request to that name only once the name and the token passed, and owns the
// request's body from there.
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { makeLeaf, type Pem, RESERVED_DOMAIN } from "./x509.ts";

/** A broker's request handler. It reads the request body itself, and answers. */
export type BrokerHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;

/** The names the channel answers for: its own, and the git (P6) and gh (P7a) brokers'. */
export const CHANNEL_NAMES = ["channel", "git", "gh"] as const;
/** Leaf certificates last this long, cut to the CA's end. Minted per channel start, key in memory only. */
export const LEAF_DAYS = 30;

export const brokerHost = (name: string): string => `${name}.${RESERVED_DOMAIN}`;

/** The bearer token of a request, or undefined. */
export function bearerToken(authorization: string | undefined): string | undefined {
	const match = /^Bearer ([A-Za-z0-9._~+/=-]+)$/.exec(authorization?.trim() ?? "");
	return match?.[1];
}

/** Constant-time comparison of a presented token with the expected one. */
export function sameToken(presented: string | undefined, expected: string): boolean {
	if (presented === undefined) return false;
	const a = Buffer.from(presented);
	const b = Buffer.from(expected);
	return a.length === b.length && timingSafeEqual(a, b);
}

/** The host name of a Host header, lower case, without its port. */
export function hostOf(header: string | undefined): string | undefined {
	if (!header) return undefined;
	try {
		return new URL(`https://${header}/`).hostname.toLowerCase();
	} catch {
		return undefined;
	}
}

export interface ChannelRefusal {
	host: string | null;
	path: string;
	method: string;
	reason: "wrong token" | "unknown name" | "not found";
}

export interface ChannelDeps {
	ca: Pem & { notAfter: Date };
	now: () => number;
	/** Names under `ikeda.internal`. Default `CHANNEL_NAMES`. */
	names?: readonly string[];
	/** Called for every refused request, for the audit log. Never given the presented token. */
	onRefused?: (refusal: ChannelRefusal) => void;
	/**
	 * Brokers by channel name (`git`): each gets the requests to its name other than `/health`, only after the name and
	 * the token were checked.
	 */
	handlers?: Readonly<Record<string, BrokerHandler>>;
}

export interface Routed {
	status: number;
	body: string;
	reason?: ChannelRefusal["reason"];
}

/** How the channel answers one request. Pure. */
export function route(
	request: { method: string; path: string; host: string | undefined; authorization: string | undefined },
	expected: { token: string; hosts: ReadonlySet<string> },
): Routed {
	if (request.host === undefined || !expected.hosts.has(request.host))
		return { status: 421, body: "ikeda broker: unknown broker name\n", reason: "unknown name" };
	if (!sameToken(bearerToken(request.authorization), expected.token))
		return {
			status: 403,
			body: "ikeda broker: refused, the request does not carry this session's broker token\n",
			reason: "wrong token",
		};
	const path = request.path.split("?")[0];
	if (path === "/health" && (request.method === "GET" || request.method === "HEAD"))
		return { status: 200, body: "ok\n" };
	return { status: 404, body: "ikeda broker: not found\n", reason: "not found" };
}

export class BrokerChannel {
	/** This process's capability. Never logged. */
	readonly token = randomBytes(32).toString("hex");
	readonly names: readonly string[];
	private readonly deps: ChannelDeps;
	private server: Server | undefined;
	private listeningPort: number | undefined;
	/** Every TCP connection, those still in their TLS handshake included, which `closeAllConnections` misses. */
	private readonly sockets = new Set<Socket>();
	/** The close while it runs, which every caller joins. */
	private closing: Promise<void> | undefined;

	constructor(deps: ChannelDeps) {
		this.deps = deps;
		this.names = deps.names ?? CHANNEL_NAMES;
	}

	/** The full host names the channel answers for. */
	hosts(): string[] {
		return this.names.map(brokerHost);
	}

	get port(): number {
		if (this.listeningPort === undefined) throw new Error("the broker channel is not listening");
		return this.listeningPort;
	}

	/** The URL the sandbox uses for a name. */
	url(name: string = this.names[0] ?? "channel"): string {
		return `https://${brokerHost(name)}:${this.port}`;
	}

	/** Listens on an ephemeral loopback port with a fresh leaf for `*.ikeda.internal`. */
	async start(): Promise<void> {
		if (this.server) return;
		const leaf = makeLeaf(this.deps.ca, [`*.${RESERVED_DOMAIN}`], {
			now: new Date(this.deps.now()),
			days: LEAF_DAYS,
			caNotAfter: this.deps.ca.notAfter,
		});
		const hosts = new Set(this.hosts());
		const server = createServer({ cert: leaf.certPem, key: leaf.keyPem, minVersion: "TLSv1.2" }, (req, res) =>
			this.answer(req, res, hosts),
		);
		server.on("tlsClientError", () => undefined);
		server.on("connection", (socket: Socket) => {
			this.sockets.add(socket);
			socket.once("close", () => this.sockets.delete(socket));
		});
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => {
				server.off("error", reject);
				resolve();
			});
		});
		this.server = server;
		this.listeningPort = (server.address() as AddressInfo).port;
	}

	/** The handler mounted on a full host name, if any. */
	private handlerFor(host: string | undefined): BrokerHandler | undefined {
		const suffix = `.${RESERVED_DOMAIN}`;
		if (host === undefined || !host.endsWith(suffix)) return undefined;
		const name = host.slice(0, -suffix.length);
		const handlers = this.deps.handlers;
		return handlers && Object.hasOwn(handlers, name) && this.names.includes(name) ? handlers[name] : undefined;
	}

	private answer(req: IncomingMessage, res: ServerResponse, hosts: ReadonlySet<string>): void {
		const method = req.method ?? "GET";
		const path = req.url ?? "/";
		const host = hostOf(req.headers.host);
		const routed = route(
			{ method, path, host, authorization: req.headers.authorization },
			{ token: this.token, hosts },
		);
		// Only a request whose name and token passed reaches a broker. `/health` stays the channel's own.
		const handler = routed.reason === "not found" ? this.handlerFor(host) : undefined;
		if (handler) {
			this.dispatch(handler, req, res);
			return;
		}
		if (routed.reason) {
			try {
				this.deps.onRefused?.({ host: host ?? null, path: path.split("?")[0] ?? "/", method, reason: routed.reason });
			} catch {
				// The audit is best effort. The refusal stands.
			}
		}
		// The body is not read in P2c. Drain it so the connection can be reused.
		req.resume();
		res.writeHead(routed.status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
		res.end(method === "HEAD" ? undefined : routed.body);
	}

	/** Hands a request to a broker, which owns its body. A broker that throws gets a 500, or a dropped connection. */
	private dispatch(handler: BrokerHandler, req: IncomingMessage, res: ServerResponse): void {
		const failed = () => {
			if (!res.headersSent) {
				res.writeHead(500, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
				res.end("ikeda broker: internal error\n");
			} else res.destroy();
		};
		try {
			Promise.resolve(handler(req, res)).catch(failed);
		} catch {
			failed();
		}
	}

	/** Stops listening and drops every connection. Callers that overlap join one close. */
	close(): Promise<void> {
		if (this.closing) return this.closing;
		const server = this.server;
		if (!server) return Promise.resolve();
		const closed = new Promise<void>((resolve) => server.close(() => resolve()));
		server.closeAllConnections();
		for (const socket of this.sockets) socket.destroy();
		this.closing = closed.then(() => {
			this.server = undefined;
			this.closing = undefined;
		});
		return this.closing;
	}
}

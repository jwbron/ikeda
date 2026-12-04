// The MCP server endpoints the foreign-tool egress gate (`gate/egress.ts`) checks a remote server's call against, read
// from the user's own pi MCP config (`<agentDir>/mcp.json`, `{ "mcpServers": { "<name>": { "url": ... } } }`) and
// never from a project's MCP config, which the project's author wrote. pi checks every entry before it loads it (pi
// 1.8.0 `core/mcp-servers.js` `validateMcpServerConfig`, `extensions/mcp/config.js` `loadMcpConfig`), and ikeda applies
// the same checks (`entryProblem`): an entry pi refuses, or one it loads disabled, has no endpoint ikeda trusts. pi
// connects an entry with a `url` key over HTTP to that URL as written, and runs any other entry with a `command` over
// stdio (pi 1.8.0 `extensions/mcp/runtime.js`). pi reads its MCP config once, at each session start, and a trusted
// project's `.pi/mcp.json` replaces or overrides a global server of the same name (`loadMcpConfig`), so ikeda takes its
// snapshot at session start too (`mcpEndpointsSnapshot`), and marks every server a project MCP config names
// (`PROJECT_MCP_CONFIGS`) as `overriddenByProject`, whether the user's config names it or not: the endpoint pi
// connects to is then not established by the user. A server the snapshot does not name, names with an entry ikeda
// cannot trust, or marks as overridden by the project, has no endpoint ikeda can establish, and the caller refuses its
// calls.

/** The project MCP configs, relative to a project directory, whose server names ikeda refuses. */
export const PROJECT_MCP_CONFIGS: readonly string[] = [".pi/mcp.json", ".mcp.json"];

/** A server of the user's pi MCP config as the egress gate reads it. */
export type McpServerEndpoint =
	/** Connected over HTTP to `url`. */
	| { kind: "remote"; url: string }
	/** Run over stdio, with no endpoint of its own. */
	| { kind: "stdio" }
	/** An entry pi refuses or loads disabled, or whose `url` is not a string. */
	| { kind: "invalid"; reason: string }
	/** Named by a project MCP config (`config`), so pi may connect to an endpoint the user did not name. */
	| { kind: "overriddenByProject"; config: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isStringRecord = (value: unknown): boolean =>
	isRecord(value) && Object.values(value).every((entry) => typeof entry === "string");

// modeled on pi 1.8.0 `core/mcp-servers.js` `validateMcpServerConfig` over pi-mcp 1.8.0 `config.js`
// `validateMcpServerConfig`, the checks pi applies to every `mcpServers` entry before it loads it.
const SERVER_NAME = /^[A-Za-z0-9_-]+$/;
const STATELESS_PROTOCOL_VERSION = "2026-07-28";
const MCP_EXPOSURES: readonly unknown[] = ["codemode", "deferred", "direct", "hidden"];
const EXPOSURE_ALIASES: Readonly<Record<string, string>> = { "codemode-deferred": "codemode" };
const LOOPBACK_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];

const resolveExposure = (value: unknown): unknown =>
	typeof value === "string" ? (EXPOSURE_ALIASES[value] ?? value) : value;

const isLoopbackRedirectUri = (value: string): boolean => {
	if (!URL.canParse(value)) return false;
	const url = new URL(value);
	return url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname) && url.search === "" && url.hash === "";
};

function oauthProblem(oauth: unknown): string | undefined {
	if (oauth === undefined) return undefined;
	if (!isRecord(oauth)) return "oauth must be an object";
	const { clientId, clientSecret, callbackPort: port, callbackUrl, scope, clientName, clientRegistration } = oauth;
	if (clientId !== undefined && typeof clientId !== "string") return "oauth.clientId must be a string";
	if (clientSecret !== undefined && typeof clientSecret !== "string") return "oauth.clientSecret must be a string";
	if (port !== undefined && (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535))
		return "oauth.callbackPort must be a port number";
	if (callbackUrl !== undefined) {
		if (typeof callbackUrl !== "string" || !isLoopbackRedirectUri(callbackUrl))
			return "oauth.callbackUrl must be an http URI on localhost, 127.0.0.1, or [::1] without query or fragment";
		const urlPort = new URL(callbackUrl).port;
		if (urlPort && port !== undefined && Number(urlPort) !== port)
			return "oauth.callbackUrl and oauth.callbackPort name different ports";
	}
	if (scope !== undefined && typeof scope !== "string") return "oauth.scope must be a string";
	if (clientName !== undefined && (typeof clientName !== "string" || !clientName.trim()))
		return "oauth.clientName must be a non-empty string";
	if (clientRegistration !== undefined && clientRegistration !== "auto" && clientRegistration !== "dcr") {
		if (clientRegistration !== "cimd") return 'oauth.clientRegistration must be "auto", "dcr", or "cimd"';
		if (clientId !== undefined || clientName !== undefined)
			return 'oauth.clientRegistration "cimd" cannot be combined with oauth.clientId or oauth.clientName';
		if (typeof callbackUrl === "string") {
			const url = new URL(callbackUrl);
			if (url.hostname === "[::1]" || url.pathname !== "/callback")
				return 'oauth.clientRegistration "cimd" requires oauth.callbackUrl on localhost or 127.0.0.1 with path /callback';
		}
	}
	const metadataUrl = oauth.authServerMetadataUrl;
	if (metadataUrl !== undefined) {
		const url = typeof metadataUrl === "string" && URL.canParse(metadataUrl) ? new URL(metadataUrl) : undefined;
		if (!url || !(url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname))))
			return "oauth.authServerMetadataUrl must be an https URL, or http on localhost, 127.0.0.1, or [::1]";
	}
	return undefined;
}

function exposureProblem(entry: Record<string, unknown>): string | undefined {
	const exposures = MCP_EXPOSURES.map((value) => `"${String(value)}"`).join(", ");
	const { exposure, toolExposure } = entry;
	if (exposure !== undefined && !MCP_EXPOSURES.includes(resolveExposure(exposure)))
		return `exposure must be one of ${exposures}`;
	if (toolExposure === undefined) return undefined;
	if (!isRecord(toolExposure)) return "toolExposure must map tool names to exposures";
	for (const [tool, value] of Object.entries(toolExposure))
		if (!MCP_EXPOSURES.includes(resolveExposure(value))) return `toolExposure "${tool}" must be one of ${exposures}`;
	return undefined;
}

function authProblem(auth: unknown, url: string): string | undefined {
	if (auth === undefined) return undefined;
	if (!isRecord(auth) || typeof auth.provider !== "string" || !auth.provider)
		return "auth.provider must be a provider name";
	const parsed = new URL(url);
	if (parsed.protocol !== "https:" && !LOOPBACK_HOSTS.includes(parsed.hostname))
		return "auth requires an https URL, or http on localhost, 127.0.0.1, or [::1]";
	return undefined;
}

/** Why pi refuses to load the `mcpServers` entry `name`, or undefined when pi loads it. */
function entryProblem(name: string, entry: unknown): string | undefined {
	if (!SERVER_NAME.test(name)) return 'its name is not letters, digits, "_" and "-"';
	if (!isRecord(entry)) return "its entry is not an object";
	const { enabled, protocol, description, timeout, type, url, command } = entry;
	if (enabled !== undefined && typeof enabled !== "boolean") return "enabled must be a boolean";
	if (protocol !== undefined && protocol !== "auto" && protocol !== STATELESS_PROTOCOL_VERSION)
		return `protocol must be "auto" or "${STATELESS_PROTOCOL_VERSION}"`;
	if (description !== undefined && typeof description !== "string") return "description must be a string";
	if (timeout !== undefined && (typeof timeout !== "number" || !(timeout > 0)))
		return "timeout must be a positive number of seconds";
	if (type === "sse") return "legacy SSE transport is not supported";
	if (typeof url === "string" && (type === undefined || type === "http" || type === "streamable-http")) {
		if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) return "url must be an http or https URL";
		if (entry.headers !== undefined && !isStringRecord(entry.headers)) return "headers must map names to strings";
		return oauthProblem(entry.oauth) ?? exposureProblem(entry) ?? authProblem(entry.auth, url);
	}
	if (typeof command === "string" && (type === undefined || type === "stdio")) {
		const { args, env, cwd } = entry;
		if (args !== undefined && !(Array.isArray(args) && args.every((arg) => typeof arg === "string")))
			return "args must be an array of strings";
		if (env !== undefined && !isStringRecord(env)) return "env must map names to strings";
		if (cwd !== undefined && typeof cwd !== "string") return "cwd must be a string";
		return exposureProblem(entry);
	}
	return 'it needs either "command" (stdio) or "url" (streamable HTTP)';
}

/** The namespace pi gives a server's tools, shared by names that differ only in `-` and `_`. */
const namespaceOf = (name: string): string => `mcp__${name.replace(/-/g, "_")}`;

/**
 * One `mcpServers` entry pi loads (`entryProblem` found nothing), read as pi's runtime picks its transport: HTTP when
 * the entry has a `url` key at all, else stdio. A disabled entry is invalid, as pi connects it only once the human
 * enables it, after the snapshot was taken.
 */
function endpointOf(entry: Record<string, unknown>): McpServerEndpoint {
	if (entry.enabled === false) return { kind: "invalid", reason: "it is disabled" };
	if (!Object.hasOwn(entry, "url")) return { kind: "stdio" };
	const { url } = entry;
	return typeof url === "string" ? { kind: "remote", url } : { kind: "invalid", reason: "its url is not a string" };
}

/**
 * The servers of the user's pi MCP config text, by name. No text (no file) names none. Throws when the text is not a
 * JSON object with an `mcpServers` object, as pi then loads none of its servers either.
 */
export function parseMcpEndpoints(text: string | undefined): Map<string, McpServerEndpoint> {
	const endpoints = new Map<string, McpServerEndpoint>();
	if (text === undefined) return endpoints;
	const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
	if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers)))
		throw new Error('expected an object with an "mcpServers" object');
	// pi loads the entries in order, and refuses one whose namespace a server it already loaded has.
	const loaded = new Map<string, string>();
	for (const [name, entry] of Object.entries(isRecord(parsed.mcpServers) ? parsed.mcpServers : {})) {
		const problem = entryProblem(name, entry);
		if (problem !== undefined || !isRecord(entry)) {
			endpoints.set(name, { kind: "invalid", reason: `pi refuses its entry: ${problem ?? "it is not an object"}` });
			continue;
		}
		const clash = loaded.get(namespaceOf(name));
		if (clash !== undefined && clash !== name) {
			endpoints.set(name, { kind: "invalid", reason: `pi refuses its entry: it conflicts with "${clash}"` });
			continue;
		}
		loaded.set(namespaceOf(name), name);
		endpoints.set(name, endpointOf(entry));
	}
	return endpoints;
}

/** A project MCP config as read: its path, and its text, undefined when there is no file. */
export interface ProjectMcpConfig {
	path: string;
	text: string | undefined;
}

/**
 * The servers ikeda checks MCP calls against for one session: those of the user's pi MCP config text, with every
 * server any project MCP config names marked `overriddenByProject`. Throws, naming the file, when a config is not a
 * JSON object with an `mcpServers` object, as the servers it names cannot be known.
 */
export function mcpEndpointsSnapshot(
	userConfig: string | undefined,
	projectConfigs: readonly ProjectMcpConfig[],
): Map<string, McpServerEndpoint> {
	const endpoints = parseMcpEndpoints(userConfig);
	for (const { path, text } of projectConfigs) {
		let names: Iterable<string>;
		try {
			names = parseMcpEndpoints(text).keys();
		} catch (error) {
			throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
		}
		for (const name of names)
			if (endpoints.get(name)?.kind !== "overriddenByProject")
				endpoints.set(name, { kind: "overriddenByProject", config: path });
	}
	return endpoints;
}

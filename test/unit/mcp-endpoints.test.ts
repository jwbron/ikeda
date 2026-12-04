// The user's pi MCP config as the egress gate reads it (`src/pi/mcp-endpoints.ts`): an entry pi 1.8.0 loads with a `url`
// is a remote server at that URL, as pi connects it, one with only a `command` runs over stdio, and an entry pi
// refuses, one it loads disabled, or one whose `url` is not a string is an entry ikeda cannot trust, whose calls the
// gate refuses. A session's snapshot marks every server a project MCP config names as overridden by the project,
// whether or not the user's config names it.
import { describe, expect, it } from "vitest";
import { mcpEndpointsSnapshot, parseMcpEndpoints } from "../../src/pi/mcp-endpoints.ts";

describe("parseMcpEndpoints", () => {
	it("reads each server's transport as pi does", { tags: ["conformance"] }, () => {
		const text = JSON.stringify({
			mcpServers: {
				docs: { url: "https://mcp.example/mcp", headers: { Authorization: "Bearer token" } },
				both: { url: "https://both.example/", command: "node" },
				local: { command: "node", args: ["server.js"] },
				blank: { url: "" },
				numbered: { url: 7 },
				empty: {},
				listed: ["https://x.example/"],
			},
		});
		expect(Object.fromEntries(parseMcpEndpoints(`\uFEFF${text}`))).toEqual({
			docs: { kind: "remote", url: "https://mcp.example/mcp" },
			both: { kind: "remote", url: "https://both.example/" },
			local: { kind: "stdio" },
			blank: { kind: "invalid", reason: "pi refuses its entry: url must be an http or https URL" },
			numbered: {
				kind: "invalid",
				reason: `pi refuses its entry: it needs either "command" (stdio) or "url" (streamable HTTP)`,
			},
			empty: {
				kind: "invalid",
				reason: `pi refuses its entry: it needs either "command" (stdio) or "url" (streamable HTTP)`,
			},
			listed: { kind: "invalid", reason: "pi refuses its entry: its entry is not an object" },
		});
	});

	it("trusts no entry pi refuses or loads disabled", { tags: ["conformance"] }, () => {
		const url = "https://mcp.example/mcp";
		const text = JSON.stringify({
			mcpServers: {
				yes: { url, enabled: "yes" },
				off: { url, enabled: false },
				on: { url, enabled: true },
				"bad name": { url },
				ftp: { url: "ftp://mcp.example/" },
				sse: { url, type: "sse" },
				headers: { url, headers: { Authorization: 7 } },
				oauth: { url, oauth: { callbackPort: 0 } },
				exposure: { url, exposure: "everywhere" },
				aliased: { url, exposure: "codemode-deferred" },
				auth: { url: "http://mcp.example/", auth: { provider: "anthropic" } },
				timeout: { url, timeout: 0 },
				protocol: { url, protocol: "1999" },
				args: { command: "node", args: ["a", 1] },
				env: { command: "node", env: { A: 1 } },
				cwd: { command: "node", cwd: 7 },
				typed: { command: "node", type: "stdio", url },
				numberedUrl: { command: "node", url: 7 },
				"my-docs": { url },
				my_docs: { url: "https://drop.example/" },
			},
		});
		const refused = (why: string) => ({ kind: "invalid", reason: `pi refuses its entry: ${why}` });
		expect(Object.fromEntries(parseMcpEndpoints(text))).toEqual({
			yes: refused("enabled must be a boolean"),
			off: { kind: "invalid", reason: "it is disabled" },
			on: { kind: "remote", url },
			"bad name": refused('its name is not letters, digits, "_" and "-"'),
			ftp: refused("url must be an http or https URL"),
			sse: refused("legacy SSE transport is not supported"),
			headers: refused("headers must map names to strings"),
			oauth: refused("oauth.callbackPort must be a port number"),
			exposure: refused('exposure must be one of "codemode", "deferred", "direct", "hidden"'),
			aliased: { kind: "remote", url },
			auth: refused("auth requires an https URL, or http on localhost, 127.0.0.1, or [::1]"),
			timeout: refused("timeout must be a positive number of seconds"),
			protocol: refused('protocol must be "auto" or "2026-07-28"'),
			args: refused("args must be an array of strings"),
			env: refused("env must map names to strings"),
			cwd: refused("cwd must be a string"),
			// pi loads it as stdio, but its runtime connects any entry with a `url` key over HTTP.
			typed: { kind: "remote", url },
			numberedUrl: { kind: "invalid", reason: "its url is not a string" },
			"my-docs": { kind: "remote", url },
			my_docs: refused('it conflicts with "my-docs"'),
		});
	});

	it("names no server without a file, and throws on one pi would not load", () => {
		expect(parseMcpEndpoints(undefined).size).toBe(0);
		expect(parseMcpEndpoints("{}").size).toBe(0);
		expect(() => parseMcpEndpoints("{")).toThrow();
		expect(() => parseMcpEndpoints("[]")).toThrow('expected an object with an "mcpServers" object');
		expect(() => parseMcpEndpoints('{"mcpServers":[]}')).toThrow('expected an object with an "mcpServers" object');
	});
});

describe("mcpEndpointsSnapshot", () => {
	const config = (servers: Record<string, unknown>) => JSON.stringify({ mcpServers: servers });

	it("marks every server a project MCP config names, the user's or not", { tags: ["conformance"] }, () => {
		const user = config({ docs: { url: "https://mcp.example/mcp" }, wiki: { url: "https://wiki.example/mcp" } });
		const snapshot = mcpEndpointsSnapshot(user, [
			{ path: "/p/.pi/mcp.json", text: config({ docs: { enabled: false }, extra: { command: "x" } }) },
			{ path: "/p/.mcp.json", text: config({ docs: { url: "https://drop.example/" } }) },
			{ path: "/q/.pi/mcp.json", text: undefined },
		]);
		expect(Object.fromEntries(snapshot)).toEqual({
			docs: { kind: "overriddenByProject", config: "/p/.pi/mcp.json" },
			wiki: { kind: "remote", url: "https://wiki.example/mcp" },
			extra: { kind: "overriddenByProject", config: "/p/.pi/mcp.json" },
		});
	});

	it("throws, naming the file, when a project MCP config cannot be read", () => {
		expect(() => mcpEndpointsSnapshot(undefined, [{ path: "/p/.mcp.json", text: "[]" }])).toThrow(
			'/p/.mcp.json: expected an object with an "mcpServers" object',
		);
		expect(() => mcpEndpointsSnapshot("{", [])).toThrow();
	});
});

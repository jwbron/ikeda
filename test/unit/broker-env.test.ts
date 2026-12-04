// The broker variables in the sandbox environment (docs/plan.md P2c, P7a): ikeda sets this process's broker token and
// URL, and the gh broker's URL, for bash commands, puts the gh shim first on PATH, never passes a host value of any
// broker name, and never passes a host tree token.
import { describe, expect, it } from "vitest";
import { sandboxPaths } from "../../src/paths/lists.ts";
import { allowedNames, BROKER_ENV_NAMES, sandboxEnv } from "../../src/sandbox/bash.ts";

const conformance = { tags: ["conformance"] };
const paths = sandboxPaths("/home/u", "s");
const host = {
	PATH: "/usr/bin",
	IKEDA_BROKER_TOKEN: "host-token",
	IKEDA_BROKER_URL: "https://host.example",
	IKEDA_GH_BROKER_URL: "https://gh.host.example/gh",
	IKEDA_TREE_TOKEN: "host-tree-token",
	IKEDA_TREE_SOCKET: "/state/tree/x.sock",
};

describe("broker variables", () => {
	it("carry this process's token and URL when given", conformance, () => {
		const env = sandboxEnv(host, {
			envAllow: [],
			paths,
			marker: "m",
			broker: { token: "session-token", url: "https://channel.ikeda.internal:4443" },
		});
		expect(env.IKEDA_BROKER_TOKEN).toBe("session-token");
		expect(env.IKEDA_BROKER_URL).toBe("https://channel.ikeda.internal:4443");
	});

	it("never come from the host, even when the policy lists them", conformance, () => {
		const env = sandboxEnv(host, { envAllow: [...BROKER_ENV_NAMES, "IKEDA_TREE_SOCKET"], paths, marker: "m" });
		expect(env.IKEDA_BROKER_TOKEN).toBeUndefined();
		expect(env.IKEDA_BROKER_URL).toBeUndefined();
		expect(env.IKEDA_GH_BROKER_URL).toBeUndefined();
	});

	it("carry the gh broker's URL only when the gh broker serves the session", conformance, () => {
		const broker = { token: "t", url: "https://channel.ikeda.internal:4443" };
		const served = sandboxEnv(host, {
			envAllow: [],
			paths,
			marker: "m",
			broker: { ...broker, gh: { url: "https://gh.ikeda.internal:4443/gh" } },
		});
		expect(served.IKEDA_GH_BROKER_URL).toBe("https://gh.ikeda.internal:4443/gh");
		expect(served.IKEDA_BROKER_TOKEN).toBe("t");
		const unserved = sandboxEnv(host, { envAllow: [], paths, marker: "m", broker });
		expect(unserved.IKEDA_GH_BROKER_URL).toBeUndefined();
	});

	it("put the gh shim first on PATH when given, and leave PATH as the host's otherwise", conformance, () => {
		const shim = "/opt/ikeda/src/broker/shim";
		expect(sandboxEnv(host, { envAllow: [], paths, marker: "m", ghShimDir: shim }).PATH).toBe(`${shim}:/usr/bin`);
		expect(sandboxEnv({}, { envAllow: [], paths, marker: "m", ghShimDir: shim }).PATH).toBe(shim);
		expect(sandboxEnv(host, { envAllow: [], paths, marker: "m" }).PATH).toBe("/usr/bin");
	});

	it("never include a tree token, whatever the policy says", conformance, () => {
		const env = sandboxEnv(host, {
			envAllow: ["IKEDA_TREE_TOKEN"],
			paths,
			marker: "m",
			broker: { token: "t", url: "u" },
		});
		expect(env.IKEDA_TREE_TOKEN).toBeUndefined();
		expect(Object.values(env)).not.toContain("host-tree-token");
	});

	it("are on the canary's allowlist by exact name", () => {
		const allowed = allowedNames([], []);
		for (const name of BROKER_ENV_NAMES) expect(allowed(name)).toBe(true);
		expect(allowed("IKEDA_TREE_TOKEN")).toBe(false);
	});
});

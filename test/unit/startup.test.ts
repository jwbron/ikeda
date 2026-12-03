import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { pinnedPiPath, piTmpRoot, stateDir } from "../../src/paths/state.ts";
import { environmentProblems, isSecretName, isSecretVariable } from "../../src/startup/env.ts";
import { NONCE_NAME, type ReadyFs, takeNonce, writeReady } from "../../src/startup/ready.ts";
import { BROKER_OWNED_NAMES, IKEDA_RESERVED_NAMES, namesToStrip } from "../../src/startup/secret-names.ts";
import { pinnedPiVersion, versionProblem } from "../../src/startup/version.ts";
import { repoRoot } from "./cli.ts";

describe("version", () => {
	it("reads the pi pin", () => {
		expect(pinnedPiVersion('{ "@earendil-works/pi-coding-agent": "1.7.0" }')).toBe("1.7.0");
		expect(() => pinnedPiVersion("{}")).toThrow(/no @earendil-works/);
	});

	it("names a version that differs from the pin", () => {
		expect(versionProblem("1.7.0", "1.7.0")).toBeUndefined();
		expect(versionProblem("1.8.0", "1.7.0")).toBe("pi 1.8.0 is not the pinned 1.7.0");
	});
});

describe("environment", () => {
	it.each([
		"GITHUB_TOKEN",
		"OPENAI_API_KEY",
		"OPENAI_APIKEY",
		"X_SECRET",
		"DB_PASSWORD",
		"PGPASSWORD",
		"LDAP_PASSWD",
		"MYSQL_PWD",
		"GITLAB_PAT",
		"DATABASE_URL",
		"MY_CREDENTIALS_FILE",
		"NPM_AUTH_TOKEN",
		"SSH_AUTH_SOCK",
		"github_token",
	])("treats %s as a secret name", (name) => expect(isSecretName(name)).toBe(true));

	it.each(["PATH", "PWD", "OLDPWD", "HOME", "KEYBOARD", "PATCH_LEVEL", "SITE_URL"])(
		"does not treat %s as a secret name",
		(name) => expect(isSecretName(name)).toBe(false),
	);

	it("treats a *_URL holding user:password@ as a secret, and a plain URL as not", () => {
		expect(isSecretVariable("REDIS_URL", "redis://app:hunter2@cache:6379")).toBe(true);
		expect(isSecretVariable("SITE_URL", "https://example.com/a@b")).toBe(false);
	});

	it("reports secret variables outside piEnv and every proxy variable", () => {
		const env = { PATH: "/bin", OPENROUTER_API_KEY: "k", GITHUB_TOKEN: "t", https_proxy: "http://p" };
		expect(environmentProblems(env, ["OPENROUTER_API_KEY"])).toEqual([
			"GITHUB_TOKEN is a secret variable outside piEnv",
			"https_proxy is set",
		]);
	});

	it("never keeps a broker-owned name, even when piEnv lists it", () => {
		expect(namesToStrip({ GH_TOKEN: "t", OPENROUTER_API_KEY: "k" }, ["GH_TOKEN", "OPENROUTER_API_KEY"])).toEqual([
			"GH_TOKEN",
		]);
		for (const name of BROKER_OWNED_NAMES) expect(namesToStrip({ [name]: "t" }, [name])).toEqual([name]);
	});

	it.each(["IKEDA_TREE_TOKEN", "IKEDA_BROKER_TOKEN"])(
		"always strips %s and closes on it, even when piEnv lists it",
		{ tags: ["conformance"] },
		(name) => {
			expect(IKEDA_RESERVED_NAMES).toContain(name);
			const env = { PATH: "/bin", [name]: "host-token" };
			expect(namesToStrip(env, [name])).toEqual([name]);
			expect(namesToStrip({ [name]: "" }, [])).toEqual([name]);
			expect(environmentProblems(env, [name])).toEqual([
				`${name} is reserved for ikeda and may not be in pi's environment`,
			]);
		},
	);

	it("the launcher takes its list from the same module as the startup check", () => {
		const launcher = readFileSync(join(repoRoot, "launcher/ikeda-pi.sh"), "utf8");
		const stripEnv = readFileSync(join(repoRoot, "launcher/strip-env.ts"), "utf8");
		expect(stripEnv).toContain('from "../src/startup/secret-names.ts"');
		expect(launcher).toContain("strip-env.ts");
		expect(launcher).not.toMatch(/\*_TOKEN|TOKEN\*/);
	});
});

describe("ready file", () => {
	it("takes the nonce out of the environment", () => {
		const env: Record<string, string | undefined> = { [NONCE_NAME]: "abc", PATH: "/bin" };
		expect(takeNonce(env)).toBe("abc");
		expect(NONCE_NAME in env).toBe(false);
		expect(takeNonce(env)).toBeUndefined();
	});

	it("writes the nonce through a temporary name, private to the user", () => {
		const calls: string[] = [];
		const fs: ReadyFs = {
			mkdir: (path, mode) => calls.push(`mkdir ${path} ${mode.toString(8)}`),
			writeFile: (path, data, mode) => calls.push(`write ${path} ${data} ${mode.toString(8)}`),
			rename: (from, to) => calls.push(`rename ${from} ${to}`),
		};
		expect(writeReady(fs, "/s", 42, "n")).toBe("/s/ready/42");
		expect(calls).toEqual(["mkdir /s/ready 700", "write /s/ready/42.tmp n 600", "rename /s/ready/42.tmp /s/ready/42"]);
	});
});

describe("state paths", () => {
	it("puts the state directory where the plan says, per platform", () => {
		expect(stateDir("/home/u", "linux")).toBe("/home/u/.local/state/ikeda");
		expect(stateDir("/Users/u", "darwin")).toBe("/Users/u/Library/Application Support/ikeda");
		expect(pinnedPiPath("/s", "1.7.0")).toBe("/s/pi/1.7.0/bin/pi");
	});

	it("puts the launcher's temp root in a short per-user directory that does not depend on HOME", () => {
		expect(piTmpRoot("linux", 1000)).toBe("/var/tmp/ikeda-1000");
		expect(piTmpRoot("darwin", 501)).toBe("/private/var/tmp/ikeda-501");
	});
});

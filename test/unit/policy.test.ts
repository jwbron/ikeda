import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseJsonc } from "../../src/policy/jsonc.ts";
import {
	credentialFileDenies,
	findProjectRoot,
	loadPolicy,
	PolicyError,
	parseCredentials,
	parseProjectPolicy,
	parseUserPolicy,
} from "../../src/policy/load.ts";
import { DEFAULT_REGISTRIES } from "../../src/policy/schema.ts";
import { fixture } from "./cli.ts";

const text = (name: string) => readFileSync(fixture(`policy/${name}`), "utf8");
const problems = (fn: () => unknown): string[] => {
	try {
		fn();
	} catch (error) {
		if (error instanceof PolicyError) return error.problems;
		throw error;
	}
	throw new Error("expected a PolicyError");
};

describe("jsonc", () => {
	it("drops comments and trailing commas but keeps them inside strings", () => {
		expect(parseJsonc('{ // c\n "a": "x // y /* z */", /* b */ "b": [1, 2,], }')).toEqual({
			a: "x // y /* z */",
			b: [1, 2],
		});
	});
	it("rejects a duplicate key, at any depth", () => {
		expect(() => parseJsonc('{ "a": 1, "a": 2 }')).toThrow(/duplicate key "a"/);
		expect(() => parseJsonc('{ "o": { "b": 1, /* x */ "b": 2 } }')).toThrow(/duplicate key "b"/);
		expect(parseJsonc('{ "a": { "a": 1 }, "b": [{ "a": 1 }, { "a": 2 }] }')).toBeTruthy();
	});

	it("keeps escaped quotes inside strings", () => {
		expect(parseJsonc('{ "a": "q\\"//,}" }')).toEqual({ a: 'q"//,}' });
	});
});

describe("user policy", () => {
	it("accepts the example with every v0 field", () => {
		const policy = parseUserPolicy(text("user.jsonc"), "user.jsonc");
		expect(policy.mode).toBe("strict");
		expect(policy.tools).toMatchObject({ "mcp:linear": "judged", readOnlyBytes: 32768 });
		expect(policy.judge.escalateAfter.consecutive).toBe(2);
	});

	it("fills every default into an empty file", () => {
		const policy = parseUserPolicy("{}", "p");
		expect(policy).toEqual({
			mode: "auto",
			workspaces: [],
			allowWrite: [],
			denyWrite: [],
			denyRead: [],
			appDataAllow: [],
			envAllow: [],
			piEnv: [],
			network: {
				deniedDomains: [],
				registries: DEFAULT_REGISTRIES,
				gitHosts: [],
				budgets: { hostBytes: 8192, sessionBytes: 1048576 },
			},
			tools: { readOnlyBytes: 65536 },
			subagents: { offMachineWrites: "deny", maxDepth: 2, maxConcurrent: 4 },
			judge: { timeoutMs: 15000, escalateAfter: { consecutive: 3, session: 20, degradedMinutes: 5 }, policy: {} },
			ci: { paths: [] },
		});
	});

	it("rejects an unknown key", () => {
		expect(problems(() => parseUserPolicy(text("user-unknown-key.jsonc"), "p")).join()).toMatch(/additional/);
	});

	it("rejects a file that does not parse", () => {
		expect(problems(() => parseUserPolicy(text("user-malformed.jsonc"), "p")).join()).toMatch(/does not parse/);
	});

	it("rejects an unknown tool class", () => {
		expect(() => parseUserPolicy('{ "tools": { "x": "trusted" } }', "p")).toThrow(PolicyError);
	});

	it("rejects subagent off-machine writes other than deny", () => {
		expect(() => parseUserPolicy('{ "subagents": { "offMachineWrites": "allow" } }', "p")).toThrow(PolicyError);
	});
});

describe("credentials", () => {
	it("accepts the example and defaults private to true", () => {
		const credentials = parseCredentials(text("credentials.jsonc"), "c");
		expect(credentials.apis.map((api) => api.private)).toEqual([true, false]);
	});

	it("rejects an environment source", () => {
		expect(problems(() => parseCredentials(text("credentials-env.jsonc"), "c")).join()).toMatch(/environment source/);
	});

	it("rejects a relative file source", () => {
		expect(() => parseCredentials(text("credentials-relative.jsonc"), "c")).toThrow(PolicyError);
	});

	it("adds every file source to the read list and the no-lane write list", () => {
		const denies = credentialFileDenies(parseCredentials(text("credentials.jsonc"), "c"));
		const files = ["/home/user/.secrets/linear", "/home/user/.secrets/status"];
		expect(denies).toEqual({ read: files, noLaneWrite: files });
	});
});

describe("project policy", () => {
	it("accepts the example", () => {
		expect(parseProjectPolicy(text("project.jsonc"), "p").allowWrite.remove).toEqual(["/home/user/scratch"]);
	});

	it.each([
		["project-network.jsonc", /network is not allowed/],
		["project-judge.jsonc", /judge is not allowed/],
		["project-allow-write.jsonc", /allowWrite/],
	])("rejects %s, which widens or carries judge text", (name, pattern) => {
		expect(problems(() => parseProjectPolicy(text(name), "p")).join()).toMatch(pattern);
	});

	it("only narrows the user policy", () => {
		const files: Record<string, string> = {
			"/h/.config/ikeda/policy.jsonc": text("user.jsonc"),
			"/home/user/src/app/.ikeda/policy.jsonc": text("project.jsonc"),
		};
		const root = "/home/user/src/app";
		const exists = (path: string) => path in files || path === `${root}/.git`;
		const { effective, user } = loadPolicy((path) => files[path], exists, "/h", root);
		expect(effective.allowWrite).toEqual([]);
		expect(effective.denyRead).toEqual([...user.denyRead, "/home/user/src/app/secrets"]);
		expect(effective.denyWrite).toContain("/home/user/src/app/generated");
		// CI paths stay repository-relative, as the repository floor compares them with a push's changed paths.
		expect(effective.ci.paths).toEqual([".buildkite", ".circleci"]);
		expect(effective.network).toEqual(user.network);
	});

	it("takes the defaults when no file exists", () => {
		expect(
			loadPolicy(
				() => undefined,
				() => false,
				"/h",
				"/p",
			).effective.mode,
		).toBe("auto");
	});
});

describe("project root", () => {
	const tree = (paths: string[]) => (path: string) => paths.includes(path);

	it("is the git root above the launch directory", () => {
		expect(findProjectRoot("/r/a/b", "/h", [], tree(["/r/.git"]))).toBe("/r");
	});

	it("is the workspace containing the launch directory when there is no git root", () => {
		expect(findProjectRoot("/h/src/x", "/h", ["~/src"], tree([]))).toBe("/h/src");
	});

	it("is the nearer of the git root and the workspace", () => {
		expect(findProjectRoot("/h/src/app/lib", "/h", ["~/src"], tree(["/h/src/app/.git"]))).toBe("/h/src/app");
		expect(findProjectRoot("/h/src/app/lib", "/h", ["~/src/app/lib"], tree(["/h/.git"]))).toBe("/h/src/app/lib");
	});

	it("matches a workspace written with a trailing slash and loads its project policy", () => {
		const files: Record<string, string> = { "/h/work/.ikeda/policy.jsonc": '{ "denyRead": ["secrets"] }' };
		const policy = loadPolicy(
			(p) => (p === "/h/.config/ikeda/policy.jsonc" ? '{ "workspaces": ["~/work/"] }' : files[p]),
			tree(Object.keys(files)),
			"/h",
			"/h/work/sub",
		);
		expect(policy.projectRoot).toBe("/h/work");
		expect(policy.paths.project).toBe("/h/work/.ikeda/policy.jsonc");
		expect(policy.effective.denyRead).toContain("/h/work/secrets");
	});

	it("is the launch directory when there is neither", () => {
		expect(findProjectRoot("/x/y", "/h", [], tree([]))).toBe("/x/y");
	});

	it("loads the project policy from the root, not the launch directory", () => {
		const files: Record<string, string> = { "/r/.ikeda/policy.jsonc": '{ "denyRead": ["secrets"] }' };
		const policy = loadPolicy((p) => files[p], tree(["/r/.git", ...Object.keys(files)]), "/h", "/r/a/b");
		expect(policy.projectRoot).toBe("/r");
		expect(policy.effective.denyRead).toEqual(["/r/secrets"]);
	});

	it("closes when a project policy between the launch directory and the root is not loaded", () => {
		const exists = tree(["/r/.git", "/r/a/.ikeda/policy.jsonc"]);
		expect(problems(() => loadPolicy(() => undefined, exists, "/h", "/r/a/b")).join()).toMatch(
			/\/r\/a\/\.ikeda\/policy\.jsonc is not loaded, because the project root is \/r/,
		);
	});
});

describe("piEnv and brokers", () => {
	it.each(["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"])(
		"rejects %s in piEnv, since a broker owns it",
		(name) => {
			const files: Record<string, string> = { "/h/.config/ikeda/policy.jsonc": `{ "piEnv": ["${name}"] }` };
			expect(
				problems(() =>
					loadPolicy(
						(p) => files[p],
						() => false,
						"/h",
						"/p",
					),
				).join(),
			).toContain(`piEnv may not keep ${name}`);
		},
	);

	it.each(["IKEDA_TREE_TOKEN", "IKEDA_BROKER_TOKEN"])("rejects %s in piEnv, since ikeda reserves it", (name) => {
		const files: Record<string, string> = { "/h/.config/ikeda/policy.jsonc": `{ "piEnv": ["${name}"] }` };
		expect(
			problems(() =>
				loadPolicy(
					(p) => files[p],
					() => false,
					"/h",
					"/p",
				),
			).join(),
		).toContain(`piEnv may not keep ${name}, which ikeda reserves`);
	});
});

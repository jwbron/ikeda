import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { STATUS_KEY } from "../../src/pi/extension.ts";
import { type Harness, type HarnessOptions, startHarness, toolResults } from "./harness.ts";

let harness: Harness | undefined;
afterEach(async () => {
	await harness?.dispose();
	harness = undefined;
});

const start = async (options: HarnessOptions) => {
	harness = await startHarness(options);
	return harness;
};

/** A model turn that calls bash once to create `marker`, then stops. */
const bashThenDone = (marker: string) => [
	fauxAssistantMessage([fauxToolCall("bash", { command: `touch ${marker}` }, { id: "call-1" })], {
		stopReason: "toolUse",
	}),
	fauxAssistantMessage(fauxText("done")),
];

const footerOf = (h: Harness) => h.ui.statuses.get(STATUS_KEY);

describe("startup in P1", () => {
	it("closes with the footer `closed: sandbox not built` when every other check passes", async () => {
		const h = await start({});
		expect(h.runtime.state()).toEqual({ status: "closed", reason: "sandbox not built" });
		expect(footerOf(h)).toBe("closed: sandbox not built");
	});

	it("blocks every tool call while closed", async () => {
		const marker = join(process.env.TMPDIR ?? "/tmp", `ikeda-marker-${process.pid}-${Date.now()}`);
		const h = await start({ responses: bashThenDone(marker) });
		await h.session.prompt("run it");
		const [result] = toolResults(h.session);
		expect(result?.isError).toBe(true);
		expect(result?.text).toContain("session is closed: sandbox not built");
		expect(existsSync(marker)).toBe(false);
	});

	it("closes on a malformed policy and blocks a tool call", async () => {
		const marker = join(process.env.TMPDIR ?? "/tmp", `ikeda-marker-policy-${process.pid}-${Date.now()}`);
		const h = await start({
			homeFiles: { ".config/ikeda/policy.jsonc": '{ "mode": "auto", ' },
			responses: bashThenDone(marker),
		});
		expect(footerOf(h)).toMatch(/^closed: policy: .*policy\.jsonc: does not parse/);
		await h.session.prompt("run it");
		const [result] = toolResults(h.session);
		expect(result?.isError).toBe(true);
		expect(result?.text).toContain("closed: policy:");
		expect(existsSync(marker)).toBe(false);
	});

	it("closes on a project policy that tries to widen", async () => {
		const h = await start({ projectFiles: { ".ikeda/policy.jsonc": '{ "network": { "gitHosts": ["x.example"] } }' } });
		expect(footerOf(h)).toMatch(/network is not allowed in a project policy/);
	});

	it("closes on a dangling symlink in place of the policy file", async () => {
		const h = await start({ homeLinks: { ".config/ikeda/policy.jsonc": "/nonexistent/ikeda-policy.jsonc" } });
		expect(footerOf(h)).toMatch(/^closed: policy: .*policy\.jsonc is a symlink to a missing file/);
	});

	it("reads the project policy from the git root when launched in a subdirectory", async () => {
		const h = await start({
			projectFiles: { ".ikeda/policy.jsonc": '{ "denyRead": ["secrets"] }', "src/lib/x.ts": "" },
			launchDir: "src/lib",
		});
		expect(footerOf(h)).toBe("closed: sandbox not built");
		expect(h.runtime.deps.cwd.endsWith("src/lib")).toBe(true);
		await h.session.prompt("/ikeda policy");
		expect(h.ui.notices[0]).toMatch(/project\/secrets/);
	});

	it("closes when a project policy below the git root would not be loaded", async () => {
		const h = await start({
			projectFiles: { "src/.ikeda/policy.jsonc": '{ "denyRead": ["x"] }' },
			launchDir: "src/lib",
		});
		expect(footerOf(h)).toMatch(/src\/\.ikeda\/policy\.jsonc is not loaded, because the project root is/);
	});

	it("closes on a secret-pattern variable outside piEnv", async () => {
		const h = await start({ env: { PATH: "/bin", GITHUB_TOKEN: "ghp_x" } });
		expect(footerOf(h)).toBe("closed: environment: GITHUB_TOKEN is a secret variable outside piEnv");
	});

	it("closes on IKEDA_TREE_TOKEN in pi's environment, even when piEnv lists it", async () => {
		const h = await start({
			env: { PATH: "/bin", IKEDA_TREE_TOKEN: "host-tree-token" },
			homeFiles: { ".config/ikeda/policy.jsonc": '{ "piEnv": ["IKEDA_TREE_TOKEN"] }' },
		});
		expect(h.runtime.state().status).toBe("closed");
		const { reasons } = await h.runtime.ready;
		expect(reasons).toContain("environment: IKEDA_TREE_TOKEN is reserved for ikeda and may not be in pi's environment");
	});

	it("keeps a secret-pattern variable named in piEnv", async () => {
		const h = await start({
			env: { PATH: "/bin", OPENROUTER_API_KEY: "k" },
			homeFiles: { ".config/ikeda/policy.jsonc": '{ "piEnv": ["OPENROUTER_API_KEY"] }' },
		});
		expect(footerOf(h)).toBe("closed: sandbox not built");
	});

	it("closes on a pi version different from the pin", async () => {
		const h = await start({ piVersion: "0.0.1" });
		expect(footerOf(h)).toMatch(/^closed: pi 0\.0\.1 is not the pinned /);
	});
});

describe("user ! commands", () => {
	it("are refused while closed instead of running on the host", async () => {
		const marker = join(process.env.TMPDIR ?? "/tmp", `ikeda-marker-bang-${process.pid}-${Date.now()}`);
		const h = await start({});
		const answer = await h.session.extensionRunner.emitUserBash({
			type: "user_bash",
			command: `touch ${marker}`,
			excludeFromContext: false,
			cwd: h.cwd,
		});
		expect(answer?.result?.exitCode).toBe(126);
		expect(answer?.result?.output).toContain("session is closed: sandbox not built");
		expect(existsSync(marker)).toBe(false);
	});
});

describe("launcher handshake", () => {
	it("writes the nonce to the ready file and deletes it from the environment", async () => {
		const env: Record<string, string | undefined> = { PATH: "/bin", IKEDA_LAUNCH_NONCE: "feedface" };
		const h = await start({ env });
		expect("IKEDA_LAUNCH_NONCE" in env).toBe(false);
		expect(readFileSync(join(h.stateDir, "ready", String(process.pid)), "utf8")).toBe("feedface");
	});

	it("writes no ready file without a nonce", async () => {
		const h = await start({});
		expect(existsSync(join(h.stateDir, "ready", String(process.pid)))).toBe(false);
	});
});

describe("/ikeda", () => {
	it("doctor reports the state, the versions, and the alias line", async () => {
		const h = await start({});
		await h.session.prompt("/ikeda doctor");
		const [report] = h.ui.notices;
		expect(report).toContain("session: closed: sandbox not built");
		expect(report).toMatch(/alias line: alias pi='.*launcher\/ikeda-pi\.sh'/);
	});

	it("doctor says configured apis[] brokers are deferred to after v0 and their file sources stay denied", async () => {
		const credentials = {
			apis: [
				{
					name: "linear",
					base: "https://api.linear.app",
					header: "Authorization",
					format: "{token}",
					source: { file: "/h/.secrets/linear" },
				},
			],
		};
		const h = await start({ homeFiles: { ".config/ikeda/credentials.jsonc": JSON.stringify(credentials) } });
		await h.session.prompt("/ikeda doctor");
		const [report] = h.ui.notices;
		expect(report).toContain("api brokers: 1 configured in credentials.jsonc (linear), none served");
		expect(report).toContain("deferred to after v0");
	});

	it("mode shows and changes the mode, and the change is audited", async () => {
		const h = await start({ homeFiles: { ".config/ikeda/policy.jsonc": '{ "mode": "strict" }' } });
		await h.session.prompt("/ikeda mode");
		await h.session.prompt("/ikeda mode sandbox-only");
		await h.session.prompt("/ikeda mode off");
		expect(h.ui.notices).toEqual([
			"mode: strict",
			"mode: sandbox-only",
			"unknown mode off, expected one of auto, strict, sandbox-only",
		]);
		const log = readFileSync(join(h.stateDir, "audit/audit.jsonl"), "utf8");
		expect(log).toContain('"kind":"mode","from":"strict","to":"sandbox-only"');
	});

	it("log shows the audit log, including the startup entry", async () => {
		const h = await start({});
		await h.session.prompt("/ikeda log");
		expect(h.ui.notices[0]).toContain('"kind":"startup","status":"closed"');
	});

	it("policy shows the effective policy, and restore says there is no quarantine without a sandbox", async () => {
		const h = await start({});
		await h.session.prompt("/ikeda policy");
		await h.session.prompt("/ikeda restore");
		expect(h.ui.notices[0]).toContain('"mode": "auto"');
		expect(h.ui.notices[1]).toMatch(/no sandbox, so nothing was quarantined/);
	});
});

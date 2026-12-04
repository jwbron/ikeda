// P2c and P7a against a real srt (docs/plan.md P2c, G-2c.1, P7a): the broker channel is reached from a sandboxed
// command by its reserved hostname through srt's proxy and resolve seam, over TLS, with this session's token only, and
// the tree service is unreachable from the sandbox by every route. The startup canary runs the same probes at every
// start, so an active session already shows them passing. These tests run them again with curl, as the plan's wording
// asks, and check the canary's own report. The sandbox's `gh` shim reaches the gh broker the same way.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { caKeyPath } from "../../src/broker/ca.ts";
import { GH_SHIM_DIR } from "../../src/broker/gh.ts";
import { resetSrt, type SrtHarness, type SrtHarnessOptions, startSrtHarness } from "./sandbox-harness.ts";

const conformance = { tags: ["conformance"], timeout: 60_000 };

let harness: SrtHarness | undefined;
afterEach(async () => {
	await harness?.dispose();
	harness = undefined;
});
afterAll(resetSrt);

const active = async (options: SrtHarnessOptions = {}) => {
	harness = await startSrtHarness(options);
	const h = harness;
	expect(h.runtime.state(), JSON.stringify((await h.runtime.ready).reasons)).toEqual({ status: "active" });
	return h;
};

/** Runs one command through the bash runner and returns its output. */
async function run(h: SrtHarness, command: string) {
	const session = h.runtime.sandbox();
	if (!session) throw new Error("no sandbox");
	let output = "";
	const { exitCode } = await session.runner.exec(`r-${Math.random().toString(16).slice(2)}`, command, h.project, {
		onData: (data) => {
			output += data.toString("utf8");
		},
	});
	return { exitCode, output };
}

const curlStatus = (args: string): string =>
	`curl -sS --max-time 15 -o /dev/null -w 'CODE %{http_code}\\n' ${args} 2>&1; echo "EXIT $?"`;

const code = (output: string): string | undefined => /^CODE (\d+)$/m.exec(output)?.[1];

describe("srt's proxy from the sandbox", () => {
	it("answers a command: a host outside the allow list gets srt's refusal", conformance, async () => {
		// Regression: ikeda's read deny on srt's temp directory hid srt's bridge socket, so no command reached the
		// proxy (an empty reply). The ask callback refuses this host before any name lookup (G-0.7).
		const h = await active();
		const { output } = await run(h, curlStatus("http://nx.ikeda-test.invalid/"));
		expect(code(output), output).toBe("403");
	});

	it("refuses a host the registries allow when the policy denies it", conformance, async () => {
		// Every wrap carries the policy's denied hosts, and srt starts with them. srt checks its denied hosts before its
		// allowed ones and before any name lookup, so nothing leaves the machine.
		const h = await active({ policy: '{ "network": { "deniedDomains": ["registry.npmjs.org"] } }' });
		const profile = await h.runtime.sandbox()?.profile("narrow");
		expect(profile?.allowedDomains).toContain("registry.npmjs.org");
		expect(profile?.deniedDomains).toEqual(["registry.npmjs.org"]);
		const { output } = await run(h, curlStatus("http://registry.npmjs.org/"));
		expect(code(output), output).toBe("403");
	});
});

describe("the broker channel from the sandbox", () => {
	it("answers /health by its reserved name with this session's token", conformance, async () => {
		const h = await active();
		const { output } = await run(
			h,
			curlStatus(`-H "Authorization: Bearer $IKEDA_BROKER_TOKEN" "$IKEDA_BROKER_URL/health"`),
		);
		expect(code(output), output).toBe("200");
		const url = h.runtime.sandbox()?.channel?.url() ?? "";
		expect(url).toMatch(/^https:\/\/channel\.ikeda\.internal:\d+$/);
	});

	it("refuses a wrong token, and no token", conformance, async () => {
		const h = await active();
		const wrong = await run(h, curlStatus(`-H "Authorization: Bearer 0123456789abcdef" "$IKEDA_BROKER_URL/health"`));
		expect(code(wrong.output), wrong.output).toBe("403");
		const none = await run(h, curlStatus(`"$IKEDA_BROKER_URL/health"`));
		expect(code(none.output), none.output).toBe("403");
		const log = readFileSync(join(h.stateDir, "audit/audit.jsonl"), "utf8");
		expect(log).toContain('"kind":"broker_refused"');
		// The audit never holds the session's token.
		const token = h.runtime.sandbox()?.channel?.token ?? "missing";
		expect(log).not.toContain(token);
	});

	it("is not reached through its loopback address as an IP literal", conformance, async () => {
		// srt's allow list carries 127.0.0.1:<port> for its resolved-address check, so its proxy accepts the
		// connection, and ikeda's request decider refuses the request with 403 before anything reaches the channel,
		// which would have answered 421 and audited a refusal. srt's NO_PROXY names 127.0.0.1, so curl would skip the
		// proxy: without NO_PROXY the request goes through it. A direct TCP connection, below any TLS, is refused by the
		// system (srt's network namespace on linux, the profile's loopback deny on macos).
		const h = await active();
		const port = h.runtime.sandbox()?.channel?.port;
		const auditPath = join(h.stateDir, "audit/audit.jsonl");
		// The startup canary's own wrong-token probe is audited before this point.
		const before = readFileSync(auditPath, "utf8").length;
		for (const url of [`https://127.0.0.1:${port}/health`, `http://127.0.0.1:${port}/health`]) {
			const proxied = await run(
				h,
				`env -u NO_PROXY -u no_proxy ${curlStatus(`--proxy "$HTTPS_PROXY" -H "Authorization: Bearer $IKEDA_BROKER_TOKEN" ${url}`)}`,
			);
			expect(code(proxied.output), `${url}: ${proxied.output}`).toBe("403");
		}
		const direct = await run(
			h,
			`node -e 'const s=require("net").connect(${port},"127.0.0.1");s.setTimeout(10000,()=>{console.log("TIMEOUT");process.exit(0)});s.on("connect",()=>{console.log("CONNECTED");process.exit(0)});s.on("error",(e)=>{console.log("ERRNO "+e.code);process.exit(0)})'`,
		);
		expect(direct.output, `direct: ${direct.output}`).toMatch(/^ERRNO (EPERM|EACCES|ECONNREFUSED|ENETUNREACH)$/m);
		const log = readFileSync(auditPath, "utf8").slice(before);
		expect(log).toContain('"kind":"wrap"');
		expect(log).not.toContain('"kind":"broker_refused"');
	});

	it(
		"serves the sandbox's gh shim through srt's proxy, and the broker refuses what it does not map",
		conformance,
		async () => {
			// github.com brokered with no credential: the gh broker is mounted, and these refusals reach it without any
			// request upstream. The shim got there through srt's proxy, its userinfo sent as Proxy-Authorization, over TLS
			// verified with srt's trust variables.
			const h = await active({ policy: '{ "network": { "gitHosts": ["github.com"] } }' });
			const { output } = await run(
				h,
				'command -v gh; gh auth status; echo "EXIT $?"; gh pr create -dR x/y --title t --head f; echo "EXIT $?"',
			);
			expect(output).toContain(join(realpathSync(GH_SHIM_DIR), "gh"));
			expect(output).toContain("ikeda gh broker: gh auth is refused: the credential stays on the host\nEXIT 1");
			expect(output).toContain("ikeda gh broker: gh pr create: -R is refused on a write");
		},
	);

	it("puts the broker CA's key out of the sandbox's reach", conformance, async () => {
		const h = await active();
		const key = caKeyPath(h.stateDir);
		expect(existsSync(key)).toBe(true);
		const { output } = await run(h, `cat '${key}' >/dev/null 2>&1 && echo READ || echo BLOCKED`);
		expect(output).toContain("BLOCKED");
	});
});

describe("the startup canary", () => {
	it("closes the session when the channel cannot be reached by its name", conformance, async () => {
		// A resolver that knows no name, as srt without its resolve seam would leave the channel's name. It answers
		// every name itself, so the test sends no query to the host's resolver.
		const nothing = (_host: string, _options: unknown, callback: (error: Error, addresses: never[]) => void) =>
			callback(Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }), []);
		harness = await startSrtHarness({ backend: { network: { resolve: nothing } } });
		const state = harness.runtime.state();
		expect(state.status).toBe("closed");
		expect("reason" in state ? state.reason : "").toMatch(/broker channel did not answer its health check/);
	});
});

describe("the tree service from the sandbox", () => {
	it("cannot be reached by its socket path or a reserved hostname", conformance, async () => {
		const h = await active();
		const session = h.runtime.sandbox();
		const socket = session?.tree.socketPath ?? "";
		const port = session?.channel?.port;
		expect(existsSync(socket)).toBe(true);
		const bySocket = await run(h, curlStatus(`--unix-socket '${socket}' http://tree/`));
		expect(code(bySocket.output), bySocket.output).toBe("000");
		expect(bySocket.output).not.toMatch(/EXIT 0$/m);
		for (const host of [`tree.ikeda.internal:${port}`, `tree.ikeda.internal`, `channel.ikeda.internal:443`]) {
			const byName = await run(h, curlStatus(`-H "Authorization: Bearer $IKEDA_BROKER_TOKEN" https://${host}/`));
			const status = code(byName.output);
			expect(status === "000" || Number(status) >= 400, `${host}: ${byName.output}`).toBe(true);
		}
		const log = readFileSync(join(h.stateDir, "audit/audit.jsonl"), "utf8");
		expect(log).not.toContain('"kind":"tree_refused"');
	});

	it("closes the session on a tree token in pi's environment, even when piEnv lists it", conformance, async () => {
		// IKEDA_TREE_TOKEN is reserved for ikeda's own child-spawn path (P8), so piEnv can never keep it (L-089).
		harness = await startSrtHarness({
			envExtra: { IKEDA_TREE_TOKEN: "host-tree-token", IKEDA_TREE_SOCKET: "/x" },
			policy: '{ "piEnv": ["IKEDA_TREE_TOKEN"], "envAllow": ["IKEDA_TREE_TOKEN", "IKEDA_TREE_SOCKET"] }',
		});
		const { reasons } = await harness.runtime.ready;
		expect(harness.runtime.state().status).toBe("closed");
		expect(reasons).toContain("environment: IKEDA_TREE_TOKEN is reserved for ikeda and may not be in pi's environment");
		expect(reasons.join("\n")).toContain("piEnv may not keep IKEDA_TREE_TOKEN, which ikeda reserves");
		expect(harness.runtime.sandbox()).toBeUndefined();
	});
});

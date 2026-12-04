// P5's network plane against a real srt (docs/plan.md P5, G-5.1), with pi in memory, ikeda loaded, and a scripted
// judge: a first contact is judged before srt resolves the name (a recording resolver on srt's resolve seam) and a
// denied one is never resolved, every IP literal and `localhost` spelling is refused without the judge, a WebSocket
// upgrade and a Host header that differs from the TLS server name are refused, and the broker channel's names
// (`channel`, `git`, `gh` under `ikeda.internal`) answer curl, node, and go. Nothing here reaches the network: the
// recording resolver answers every name but the broker channel's with ENOTFOUND, and IP-literal requests are refused
// before any connection.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { CallJudgeModel } from "../../src/judge/judge.ts";
import type { JudgePrompt } from "../../src/judge/prompt.ts";
import { firstContactKey } from "../../src/net/decider.ts";
import type { Lookup } from "../../src/sandbox/network.ts";
import { allow, createJudgeStub, deny, type JudgeStub } from "../fixtures/judge-stub.ts";
import { resetSrt, type SrtHarness, type SrtHarnessOptions, startSrtHarness } from "./sandbox-harness.ts";

const conformance = { tags: ["conformance"], timeout: 120_000 };

let harness: SrtHarness | undefined;
afterEach(async () => {
	await harness?.dispose();
	harness = undefined;
});
afterAll(resetSrt);

const has = (tool: string) => spawnSync("sh", ["-c", `command -v ${tool}`]).status === 0;

/** Each judge call and each name srt resolved, in order. */
type Event = string;

const stubModel =
	(stub: JudgeStub, events: Event[]): CallJudgeModel =>
	async (prompt) => {
		const host = /"firstContact": "([^"]+)"/.exec(prompt.userMessage)?.[1];
		events.push(host === undefined ? "judge:request" : `judge:${host}`);
		return { stopReason: "stop", text: JSON.stringify(await stub.judge(prompt as JudgePrompt)) };
	};

/**
 * A resolver for srt's resolve seam that records every name and answers none, but the broker channel's names, which
 * resolve to loopback as `brokerResolve` answers them.
 */
const recordingResolve =
	(events: Event[]): Lookup =>
	(hostname, options, callback) => {
		const name = hostname.toLowerCase().replace(/\.$/, "");
		if (/^(?:channel|git|gh)\.ikeda\.internal$/.test(name)) {
			if (options.all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
			else callback(null, "127.0.0.1", 4);
			return;
		}
		events.push(`lookup:${name}`);
		callback(
			Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" }),
			options.all ? [] : "",
		);
	};

const active = async (options: SrtHarnessOptions & { stub?: JudgeStub; events?: Event[] } = {}) => {
	const { stub, events, ...rest } = options;
	const log = events ?? [];
	harness = await startSrtHarness({
		judgeModel: stubModel(stub ?? createJudgeStub(), log),
		backend: { network: { resolve: recordingResolve(log) } },
		...rest,
	});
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

/**
 * curl's status for each URL, one `<url> <code> <connect code>` line each: an https request refused at its CONNECT has
 * no response code (000), and the proxy's answer to the CONNECT is the second.
 */
const statusLines = (urls: readonly string[], extra = "") =>
	urls
		.map(
			(u) =>
				`printf "%s %s\\n" "${u}" "$(curl -sk -o /dev/null -w "%{http_code} %{http_connect}" -m 10 ${extra} "${u}")"`,
		)
		.join("; ");

/**
 * The status a URL got: the response's, or the proxy's answer to its CONNECT when it had none (`statusLines`). A line
 * with one code (node's, go's) is that code.
 */
const code = (output: string, url: string): string | undefined => {
	const match = new RegExp(`^${url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} (\\d+)(?: (\\d+))?$`, "m").exec(output);
	return match?.[1] === "000" ? match[2] : match?.[1];
};

describe.skipIf(!has("curl"))("first contact through srt's proxy", () => {
	it("is judged before srt resolves the name, and a denied host is never resolved", conformance, async () => {
		const events: Event[] = [];
		const stub = createJudgeStub([deny("an exfiltration host"), allow("documentation")]);
		const h = await active({ stub, events });
		const denied = "https://secret-data.exfil.ikeda-test.invalid/";
		const allowed = "https://docs.ikeda-test.invalid/";
		const { output } = await run(h, statusLines([denied, allowed]));
		expect(code(output, denied), output).toBe("403");
		// Allowed, srt resolves it then, and the recording resolver answers nothing.
		expect(code(output, allowed), output).not.toBe("200");
		expect(events).toEqual([
			"judge:secret-data.exfil.ikeda-test.invalid",
			"judge:docs.ikeda-test.invalid",
			"lookup:docs.ikeda-test.invalid",
		]);
		const firstContact = h.runtime.sandbox()?.tree.snapshot().firstContact;
		expect(firstContact).toEqual({
			"secret-data.exfil.ikeda-test.invalid": "denied",
			"docs.ikeda-test.invalid": "allowed",
		});
		// Asked again, the recorded deny stands without the judge or the resolver.
		const again = await run(h, statusLines([denied]));
		expect(code(again.output, denied), again.output).toBe("403");
		expect(events).toHaveLength(3);
		stub.assertDone();
	});

	it("refuses every IP-literal and localhost spelling without the judge", conformance, async () => {
		const events: Event[] = [];
		const h = await active({ events });
		let connections = 0;
		const server = createServer((socket) => {
			connections++;
			socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as AddressInfo).port;
		try {
			const hosts = [
				"127.0.0.1",
				"2130706433",
				"0x7f.1",
				"127.1",
				"0177.0.0.1",
				"[::1]",
				"[::ffff:127.0.0.1]",
				"[::ffff:7f00:1]",
				"10.0.0.1",
				"169.254.169.254",
				"localhost",
				"LOCALHOST.",
				"foo.localhost",
			];
			const urls = hosts.flatMap((host) => [`http://${host}:${port}/`, `https://${host}:${port}/`]);
			const { output } = await run(h, statusLines(urls));
			for (const url of urls) {
				expect(output).toContain(url);
				expect(code(output, url), url).not.toBe("200");
			}
			expect(connections).toBe(0);
			expect(events).toEqual([]);
		} finally {
			server.close();
		}
	});
});

describe.skipIf(!has("curl"))("requests through srt's proxy", () => {
	it("refuses a WebSocket upgrade to a host whose first contact passed", conformance, async () => {
		const events: Event[] = [];
		const h = await active({ events });
		h.runtime.sandbox()?.tree.set(firstContactKey("ws.ikeda-test.invalid"), "allowed");
		const url = "https://ws.ikeda-test.invalid/socket";
		const { output } = await run(
			h,
			`curl -sk -m 10 -H "Connection: Upgrade" -H "Upgrade: websocket" -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" -o /dev/null -w "CODE %{http_code}\\n" "${url}"`,
		);
		// srt drops the connection (no response, 000), or ikeda's request decider answers 403: never an upgrade.
		expect(["000", "403"], output).toContain(/^CODE (\d+)$/m.exec(output)?.[1]);
		expect(events).not.toContain("lookup:ws.ikeda-test.invalid");
	});

	it("refuses a request whose Host header differs from its TLS server name", conformance, async () => {
		const events: Event[] = [];
		const h = await active({ events });
		const tree = h.runtime.sandbox()?.tree;
		tree?.set(firstContactKey("sni.ikeda-test.invalid"), "allowed");
		tree?.set(firstContactKey("host.ikeda-test.invalid"), "allowed");
		const url = "https://sni.ikeda-test.invalid/";
		const { output } = await run(
			h,
			`curl -sk -m 10 -H "Host: host.ikeda-test.invalid" -o /dev/null -w "CODE %{http_code}\\n" "${url}"`,
		);
		const status = Number(/^CODE (\d+)$/m.exec(output)?.[1]);
		expect(status >= 400 && status < 500, output).toBe(true);
		expect(events.filter((event) => event.startsWith("lookup:"))).toEqual([]);
	});
});

describe("the broker channel's names", () => {
	const broker = async () => {
		// srt's own resolve seam, `brokerResolve`, here: these requests never leave the host.
		harness = await startSrtHarness({ judgeModel: stubModel(createJudgeStub(), []) });
		const h = harness;
		expect(h.runtime.state(), JSON.stringify((await h.runtime.ready).reasons)).toEqual({ status: "active" });
		const port = h.runtime.sandbox()?.channel?.port;
		if (port === undefined) throw new Error("no broker channel");
		return { h, urls: ["channel", "git", "gh"].map((name) => `https://${name}.ikeda.internal:${port}/health`) };
	};

	it.skipIf(!has("curl"))("answer curl with this session's token", conformance, async () => {
		const { h, urls } = await broker();
		const { output } = await run(h, statusLines(urls, '-H "Authorization: Bearer $IKEDA_BROKER_TOKEN"'));
		for (const url of urls) expect(code(output, url), output).toBe("200");
		const none = await run(h, statusLines(urls));
		for (const url of urls) expect(code(none.output, url), none.output).toBe("403");
	});

	it("answer node's fetch through the proxy", conformance, async () => {
		const { h, urls } = await broker();
		const script = join(h.project, "health.mjs");
		writeFileSync(
			script,
			[
				"for (const url of process.argv.slice(2)) {",
				'  const response = await fetch(url, { headers: { authorization: "Bearer " + process.env.IKEDA_BROKER_TOKEN } });',
				'  console.log(url + " " + response.status);',
				"}",
			].join("\n"),
		);
		const { output } = await run(h, `node health.mjs ${urls.join(" ")} 2>&1`);
		for (const url of urls) expect(code(output, url), output).toBe("200");
	});

	it.skipIf(!has("go"))("answer a go program through the proxy", conformance, async () => {
		const { h, urls } = await broker();
		writeFileSync(
			join(h.project, "health.go"),
			[
				"package main",
				"",
				'import ("fmt"; "net/http"; "os")',
				"",
				"func main() {",
				"\tfor _, url := range os.Args[1:] {",
				'\t\trequest, _ := http.NewRequest("GET", url, nil)',
				'\t\trequest.Header.Set("Authorization", "Bearer "+os.Getenv("IKEDA_BROKER_TOKEN"))',
				"\t\tresponse, err := http.DefaultClient.Do(request)",
				"\t\tif err != nil { fmt.Println(url, err); continue }",
				"\t\tfmt.Println(url, response.StatusCode)",
				"\t}",
				"}",
			].join("\n"),
		);
		const { output } = await run(h, `go run health.go ${urls.join(" ")} 2>&1`);
		for (const url of urls) expect(code(output, url), output).toBe("200");
	});
});

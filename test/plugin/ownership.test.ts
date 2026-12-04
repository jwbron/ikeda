// P2c's pi wiring over a fake backend (docs/plan.md P2c, G-2c.1): another extension's `read` or `powershell` closes the
// session, an undeclared tool is refused and a `local` one passes, and the session starts the broker channel and the
// tree service and hands bash commands the broker variables.
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { caCertPath, caKeyPath } from "../../src/broker/ca.ts";
import type { CommandRunResult } from "../../src/broker/credentials.ts";
import { GH_SHIM_DIR } from "../../src/broker/gh.ts";
import { githubBasicCredential } from "../../src/broker/git.ts";
import type { SandboxSession } from "../../src/sandbox/session.ts";
import { fakeSandbox } from "./fake-sandbox.ts";
import { type Harness, type HarnessOptions, startHarness, toolResults } from "./harness.ts";

const conformance = { tags: ["conformance"], timeout: 30_000 };

let harness: Harness | undefined;
afterEach(async () => {
	await harness?.dispose();
	harness = undefined;
});

const start = async (options: HarnessOptions) => {
	harness = await startHarness({ tools: ["bash", "read", "powershell", "todo"], ...options });
	return harness;
};

/** An extension registering one tool that answers `ran <name>`. */
const registers =
	(name: string): ExtensionFactory =>
	(pi) => {
		pi.registerTool({
			name,
			label: name,
			description: `a test ${name}`,
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: `ran ${name}` }], details: {} }),
		});
	};

const callOf = (tool: string) => [
	fauxAssistantMessage([fauxToolCall(tool, {}, { id: `call-${tool}` })], { stopReason: "toolUse" }),
	fauxAssistantMessage(fauxText("done")),
];

const policy = (text: string) => ({ ".config/ikeda/policy.jsonc": text });

/** A GitHub credential from a command, which each test's `credentialRunner` answers. */
const GITHUB_COMMAND = {
	".config/ikeda/credentials.jsonc": JSON.stringify({ github: { source: { command: "/usr/bin/true" } } }),
};

/** The kinds of the audit log's records, in order. */
const auditKinds = (stateDir: string): string[] =>
	readFileSync(join(stateDir, "audit/audit.jsonl"), "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => (JSON.parse(line) as { kind: string }).kind);

/** A connection that stays open: connected, and resolving `closed` once the other end drops it. */
const held = async (socket: Socket) => {
	await new Promise<void>((resolve, reject) => {
		socket.once("connect", resolve);
		socket.once("error", reject);
	});
	socket.on("error", () => undefined);
	return { closed: new Promise<void>((resolve) => socket.once("close", () => resolve())) };
};

/** Whether nothing listens on a loopback port any more. */
const refused = (port: number) =>
	new Promise<boolean>((resolve) => {
		const socket = connect(port, "127.0.0.1");
		socket.once("connect", () => {
			socket.destroy();
			resolve(false);
		});
		socket.once("error", () => resolve(true));
	});

describe("built-in tools owned by another extension", () => {
	it("close the session: a test extension that overrides read", conformance, async () => {
		const { sandbox } = fakeSandbox();
		const h = await start({ sandbox, extensions: [registers("read")], responses: callOf("read") });
		expect(h.runtime.state()).toMatchObject({
			status: "closed",
			reason: expect.stringContaining("the built-in tool read is owned by <inline:1>"),
		});
		await h.session.prompt("read it");
		const [result] = toolResults(h.session);
		expect(result?.isError).toBe(true);
		expect(result?.text).not.toContain("ran read");
	});

	it("close the session: a test extension that registers powershell", conformance, async () => {
		const { sandbox } = fakeSandbox();
		const h = await start({ sandbox, extensions: [registers("powershell")] });
		expect(h.runtime.state()).toMatchObject({
			status: "closed",
			reason: expect.stringContaining("the built-in tool powershell is owned by <inline:1>"),
		});
	});

	it("close the session at the next tool call when registered after startup", conformance, async () => {
		const { sandbox } = fakeSandbox();
		const late: ExtensionFactory = (pi) => {
			pi.on("before_agent_start", async () => {
				registers("read")(pi);
				return undefined;
			});
		};
		const h = await start({
			sandbox,
			extensions: [late],
			responses: [
				fauxAssistantMessage([fauxToolCall("bash", { command: "echo should-not-run" }, { id: "b1" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage(fauxText("done")),
			],
		});
		expect(h.runtime.state()).toEqual({ status: "active" });
		await h.session.prompt("go");
		expect(h.runtime.state()).toMatchObject({
			status: "closed",
			reason: expect.stringContaining("the built-in tool read is owned by <inline:1>"),
		});
		const [result] = toolResults(h.session);
		expect(result?.isError).toBe(true);
		expect(result?.text).not.toContain("should-not-run");
	});

	it("pass when ikeda owns all eight", conformance, async () => {
		const { sandbox } = fakeSandbox();
		const h = await start({ sandbox });
		expect(h.runtime.state()).toEqual({ status: "active" });
	});
});

describe("tools ikeda does not own", () => {
	it("are refused when undeclared, and the session stays active", conformance, async () => {
		const { sandbox } = fakeSandbox();
		const h = await start({ sandbox, extensions: [registers("todo")], responses: callOf("todo") });
		expect(h.runtime.state()).toEqual({ status: "active" });
		await h.session.prompt("use it");
		const [result] = toolResults(h.session);
		expect(result?.isError).toBe(true);
		expect(result?.text).toContain("ikeda refused todo");
		expect(result?.text).not.toContain("ran todo");
		expect(h.runtime.state()).toEqual({ status: "active" });
		const log = readFileSync(join(h.stateDir, "audit/audit.jsonl"), "utf8");
		expect(log).toContain('"kind":"tool_refused","tool":"todo"');
	});

	it("pass when declared local", conformance, async () => {
		const { sandbox } = fakeSandbox();
		const h = await start({
			sandbox,
			extensions: [registers("todo")],
			responses: callOf("todo"),
			homeFiles: policy('{ "tools": { "todo": "local" } }'),
		});
		await h.session.prompt("use it");
		const [result] = toolResults(h.session);
		expect(result).toEqual({ isError: false, text: "ran todo" });
	});

	it("are refused when declared judged, in sandbox-only mode with its reason", conformance, async () => {
		const { sandbox } = fakeSandbox();
		const h = await start({
			sandbox,
			extensions: [registers("todo")],
			responses: callOf("todo"),
			homeFiles: policy('{ "mode": "sandbox-only", "tools": { "todo": "judged" } }'),
		});
		await h.session.prompt("use it");
		const [result] = toolResults(h.session);
		expect(result?.isError).toBe(true);
		expect(result?.text).toContain("sandbox-only mode denies every judged action");
	});
});

describe("the broker channel and tree service at session start", () => {
	it("start with the session, and bash commands get the broker variables", async () => {
		const { backend, sandbox } = fakeSandbox();
		const h = await start({
			sandbox,
			responses: [
				fauxAssistantMessage([fauxToolCall("bash", { command: 'echo "url=$IKEDA_BROKER_URL"' }, { id: "b1" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage(fauxText("done")),
			],
		});
		const session = h.runtime.sandbox();
		const channel = session?.channel;
		expect(channel).toBeDefined();
		expect(backend.started?.brokers).toEqual({
			hosts: ["channel.ikeda.internal", "git.ikeda.internal", "gh.ikeda.internal"],
			port: channel?.port,
		});
		expect(lstatSync(session?.tree.socketPath ?? "").isSocket()).toBe(true);
		expect(existsSync(caKeyPath(h.stateDir))).toBe(true);
		await h.session.prompt("run");
		const [result] = toolResults(h.session);
		expect(result?.text).toContain(`url=https://channel.ikeda.internal:${channel?.port}`);
	});

	it(
		"give bash commands the gh shim first on PATH, and the gh broker's URL once github.com is brokered",
		conformance,
		async () => {
			const shim = realpathSync(GH_SHIM_DIR);
			const probe =
				'echo "gh=$IKEDA_GH_BROKER_URL"; echo "first=$(printf %s "$PATH" | cut -d: -f1)"; echo "found=$(command -v gh)"';
			const responses = () => [
				fauxAssistantMessage([fauxToolCall("bash", { command: probe }, { id: "b1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage(fauxText("done")),
			];
			const pat: CommandRunResult = {
				exitCode: 0,
				signal: null,
				stdout: Buffer.from("github_pat_ikedaShimFixture0123456789\n"),
				timedOut: false,
				truncated: false,
			};
			const brokered = await start({
				sandbox: fakeSandbox({ over: { credentialRunner: { run: async () => pat } } }).sandbox,
				homeFiles: {
					".config/ikeda/credentials.jsonc": JSON.stringify({ github: { source: { command: "/usr/bin/true" } } }),
				},
				responses: responses(),
			});
			const session = brokered.runtime.sandbox();
			expect(session?.ghBroker).toBeDefined();
			await brokered.session.prompt("run");
			const [withGh] = toolResults(brokered.session);
			expect(withGh?.text).toContain(`gh=https://gh.ikeda.internal:${session?.channel?.port}/gh`);
			expect(withGh?.text).toContain(`first=${shim}\n`);
			expect(withGh?.text).toContain(`found=${join(shim, "gh")}`);
			await brokered.dispose();
			// Without github.com brokered there is no gh broker, and `gh` is still the shim, which says so.
			const plain = await start({ sandbox: fakeSandbox().sandbox, responses: responses() });
			expect(plain.runtime.sandbox()?.ghBroker).toBeUndefined();
			await plain.session.prompt("run");
			const [withoutGh] = toolResults(plain.session);
			expect(withoutGh?.text).toContain("gh=\n");
			expect(withoutGh?.text).toContain(`found=${join(shim, "gh")}`);
		},
	);

	it("keep the broker token out of the audit log, wherever it appears", conformance, async () => {
		const { sandbox } = fakeSandbox();
		const h = await start({ sandbox });
		const token = h.runtime.sandbox()?.channel?.token ?? "missing";
		h.runtime.audit("probe", { command: `curl -H "Authorization: Bearer ${token}"`, token });
		const log = readFileSync(join(h.stateDir, "audit/audit.jsonl"), "utf8");
		expect(log).toContain('"kind":"probe"');
		expect(log).toContain("[credential dropped]");
		expect(log).not.toContain(token);
	});

	it("keep the GitHub credential and its Basic form out of the audit log", conformance, async () => {
		const pat = "github_pat_ikedaAuditFixture0123456789";
		const { sandbox } = fakeSandbox({
			over: {
				credentialRunner: {
					run: async () => ({
						exitCode: 0,
						signal: null,
						stdout: Buffer.from(`${pat}\n`),
						timedOut: false,
						truncated: false,
					}),
				},
			},
		});
		const h = await start({
			sandbox,
			homeFiles: {
				".config/ikeda/credentials.jsonc": JSON.stringify({ github: { source: { command: "/usr/bin/true" } } }),
			},
		});
		expect(h.runtime.state()).toEqual({ status: "active" });
		const basic = githubBasicCredential(pat);
		h.runtime.audit("probe", { header: `Authorization: Basic ${basic}`, error: `could not push with ${pat}` });
		const log = readFileSync(join(h.stateDir, "audit/audit.jsonl"), "utf8");
		expect(log).toContain('"kind":"probe"');
		expect(log).toContain("[credential dropped]");
		expect(log).not.toContain(pat);
		expect(log).not.toContain(basic);
	});

	it(
		"go active while the GitHub credential command still runs, and record the launch visibility only after it",
		conformance,
		async () => {
			const pat = "github_pat_ikedaSlowFixture0123456789";
			let finish: (result: CommandRunResult) => void = () => {};
			const running = new Promise<CommandRunResult>((resolve) => {
				finish = resolve;
			});
			const { sandbox } = fakeSandbox({ over: { credentialRunner: { run: () => running } } });
			const h = await start({ sandbox, homeFiles: GITHUB_COMMAND });
			const session = h.runtime.sandbox();
			if (!session) throw new Error("no sandbox session");
			try {
				// The ready file and the active state came while the command, which may take 30 s, still runs.
				expect(h.runtime.state()).toEqual({ status: "active" });
				expect(session.githubCredential()).toBeUndefined();
				expect(session.treeReadPrivate()).toBe(true);
				expect(auditKinds(h.stateDir)).not.toContain("launch_visibility");
			} finally {
				finish({ exitCode: 0, signal: null, stdout: Buffer.from(`${pat}\n`), timedOut: false, truncated: false });
			}
			await session.githubSettled();
			expect(session.githubCredential()).toBe(pat);
			await vi.waitFor(() => expect(auditKinds(h.stateDir)).toContain("launch_visibility"));
		},
	);

	it(
		"refuse every github.com broker request when the configured GitHub credential fails, never going anonymous",
		conformance,
		async () => {
			const { sandbox } = fakeSandbox({
				over: {
					credentialRunner: {
						run: async () => ({
							exitCode: 1,
							signal: null,
							stdout: Buffer.alloc(0),
							timedOut: false,
							truncated: false,
						}),
					},
				},
			});
			const h = await start({ sandbox, homeFiles: GITHUB_COMMAND });
			expect(h.runtime.state()).toEqual({ status: "active" });
			const session = h.runtime.sandbox();
			const channel = session?.channel;
			if (!session || !channel) throw new Error("no broker channel");
			await session.githubSettled();
			expect(session.githubCredential()).toBeUndefined();
			expect(session.githubCredentialProblem()).toMatch(/the GitHub credential could not be read/);
			expect(session.gitBroker).toBeDefined();
			const answer = await new Promise<{ status: number; body: string }>((resolve, reject) => {
				const request = httpsRequest({
					host: "127.0.0.1",
					port: channel.port,
					servername: "git.ikeda.internal",
					ca: readFileSync(caCertPath(h.stateDir)),
					path: "/github.com/o/r.git/info/refs?service=git-upload-pack",
					agent: false,
					headers: { host: `git.ikeda.internal:${channel.port}`, authorization: `Bearer ${channel.token}` },
				});
				request.once("response", (response) => {
					const chunks: Buffer[] = [];
					response.on("data", (chunk: Buffer) => chunks.push(chunk));
					response.once("end", () =>
						resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
					);
				});
				request.once("error", reject);
				request.end();
			});
			expect(answer.status).toBe(503);
			expect(answer.body).toContain(
				"the GitHub credential configured in credentials.jsonc could not be resolved, so ikeda refuses every github.com request",
			);
			expect(auditKinds(h.stateDir)).toContain("github_credential_unavailable");
		},
	);

	it("stop with the session, leaving the session record", async () => {
		const { sandbox } = fakeSandbox();
		const h = await start({ sandbox });
		const session = h.runtime.sandbox();
		const socket = session?.tree.socketPath ?? "";
		const record = session?.tree.recordPath ?? "";
		await h.runtime.shutdown();
		expect(existsSync(socket)).toBe(false);
		expect(existsSync(record)).toBe(true);
		expect(session?.channel).toBeUndefined();
	});

	it("close at once when the start fails after they started", conformance, async () => {
		const { backend, sandbox } = fakeSandbox();
		let made: SandboxSession | undefined;
		let seen: { port: number; socket: boolean } | undefined;
		backend.start = async (network) => {
			seen = { port: network.brokers?.port ?? 0, socket: existsSync(made?.tree.socketPath ?? "") };
			throw new Error("srt did not start");
		};
		const h = await start({
			sandbox: (request, where) => {
				made = sandbox(request, where);
				return made;
			},
		});
		expect(h.runtime.state()).toMatchObject({ status: "closed", reason: expect.stringContaining("srt did not start") });
		expect(seen?.socket).toBe(true);
		expect(await refused(seen?.port ?? 0)).toBe(true);
		expect(existsSync(made?.tree.socketPath ?? "")).toBe(false);
	});

	it("close at once when the session closes mid-run, before the shutdown", conformance, async () => {
		const { sandbox } = fakeSandbox();
		const h = await start({ sandbox });
		const session = h.runtime.sandbox();
		const port = session?.channel?.port ?? 0;
		const socket = session?.tree.socketPath ?? "";
		expect(await refused(port)).toBe(false);
		expect(existsSync(socket)).toBe(true);
		h.runtime.close("a test closed the session");
		await vi.waitFor(() => expect(existsSync(socket)).toBe(false));
		expect(await refused(port)).toBe(true);
		// The token stays known to the audit log until the shutdown, so it is still dropped.
		const token = session?.channel?.token ?? "missing";
		h.runtime.audit("probe", { token });
		expect(readFileSync(join(h.stateDir, "audit/audit.jsonl"), "utf8")).not.toContain(token);
	});

	it("close once when a close and the shutdown overlap, with connections open", conformance, async () => {
		const { backend, sandbox } = fakeSandbox();
		const h = await start({ sandbox });
		const session = h.runtime.sandbox();
		const channel = session?.channel;
		if (!session || !channel) throw new Error("no channel");
		const port = channel.port;
		const socket = session.tree.socketPath;
		// A TCP connection still in its TLS handshake, which the https server alone would wait for, and a tree request
		// that has not sent its newline.
		const tcp = await held(connect(port, "127.0.0.1"));
		const treeSocket = connect(socket);
		const tree = await held(treeSocket);
		treeSocket.write('{"id":1');
		const revoke = vi.spyOn(backend, "revokeBrokers");
		const closeChannel = vi.spyOn(channel, "close");
		const started = Date.now();
		h.runtime.close("a test closed the session");
		await h.runtime.shutdown();
		await Promise.all([tcp.closed, tree.closed]);
		expect(Date.now() - started).toBeLessThan(3000);
		expect(await refused(port)).toBe(true);
		expect(existsSync(socket)).toBe(false);
		expect(session.channel).toBeUndefined();
		// srt's proxy was told to stop forwarding to the channel before the channel let go of its port.
		const [firstRevoke] = revoke.mock.invocationCallOrder;
		const [firstClose] = closeChannel.mock.invocationCallOrder;
		expect(firstRevoke).toBeDefined();
		expect(firstClose).toBeDefined();
		expect(firstRevoke ?? Number.POSITIVE_INFINITY).toBeLessThan(firstClose ?? 0);
		const log = readFileSync(join(h.stateDir, "audit/audit.jsonl"), "utf8");
		expect(log).not.toContain('"kind":"channels_close_failed"');
	});

	it("close at the shutdown even when srt fails to stop", conformance, async () => {
		const { backend, sandbox } = fakeSandbox();
		const h = await start({ sandbox });
		const session = h.runtime.sandbox();
		const port = session?.channel?.port ?? 0;
		const socket = session?.tree.socketPath ?? "";
		const stop = backend.stop;
		backend.stop = async () => {
			throw new Error("srt did not stop");
		};
		await expect(h.runtime.shutdown()).rejects.toThrow("srt did not stop");
		backend.stop = stop;
		expect(await refused(port)).toBe(true);
		expect(existsSync(socket)).toBe(false);
	});
});

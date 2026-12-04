// P2a's conformance tests against a real srt (docs/plan.md P2a, G-2a.1), with pi in memory, ikeda loaded, and the faux
// model issuing the bash calls, under a fake home outside `/tmp`. Every outcome is checked on the host where it can be.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { localExec } from "../../src/pi/sandbox.ts";
import { allowedNames } from "../../src/sandbox/bash.ts";
import { nodeLookupProbe, PERL_SETSID, psProbe } from "../../src/sandbox/canary.ts";
import { killCommandTree } from "../../src/sandbox/cleanup.ts";
import type { Profile } from "../../src/sandbox/profiles.ts";
import { forceLoseSandboxManager, SrtBackend } from "../../src/sandbox/srt.ts";
import { appliesOn } from "../fixtures/fake-home.ts";
import { toolResults } from "../plugin/harness.ts";
import {
	childrenNamed,
	resetSrt,
	type SrtHarness,
	type SrtHarnessOptions,
	startSrtHarness,
} from "./sandbox-harness.ts";

const conformance = { tags: ["conformance"], timeout: 60_000 };

let harness: SrtHarness | undefined;
afterEach(async () => {
	await harness?.dispose();
	harness = undefined;
});
// A failed or timed-out test may skip its dispose: srt's bridges must not outlive this worker.
afterAll(resetSrt);

const start = async (options: SrtHarnessOptions = {}) => {
	harness = await startSrtHarness(options);
	await harness.runtime.ready;
	return harness;
};

const active = async (options: SrtHarnessOptions = {}) => {
	const h = await start(options);
	expect(h.runtime.state(), JSON.stringify((await h.runtime.ready).reasons)).toEqual({ status: "active" });
	return h;
};

/** Runs commands as one model turn of parallel bash calls and returns their results in order. */
async function modelBash(h: SrtHarness, ...commands: Array<string | { command: string; timeout: number }>) {
	h.setResponses([
		fauxAssistantMessage(
			commands.map((c, i) =>
				fauxToolCall("bash", typeof c === "string" ? { command: c } : c, { id: `b-${Date.now()}-${i}` }),
			),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(fauxText("done")),
	]);
	const before = toolResults(h.session).length;
	await h.session.prompt("run");
	return toolResults(h.session).slice(before);
}

/** Runs one command through the runner (the bash tool's own exec path) and returns its output. */
async function run(h: SrtHarness, command: string, signal?: AbortSignal) {
	const session = h.runtime.sandbox();
	if (!session) throw new Error("no sandbox");
	let output = "";
	const id = `r-${Math.random().toString(16).slice(2)}`;
	const { exitCode } = await session.runner.exec(id, command, h.project, {
		onData: (data) => {
			output += data.toString("utf8");
		},
		...(signal ? { signal } : {}),
	});
	return { exitCode, output, id };
}

const has = (tool: string) => spawnSync("sh", ["-c", `command -v ${tool}`]).status === 0;

describe("startup", () => {
	it("passes the canary and makes the session active", conformance, async () => {
		const h = await active();
		expect(h.ui.statuses.get("ikeda")).toBe("ikeda: active");
	});

	// The same config closes the session on both platforms, for each platform's own reason. linux: srt skips its
	// seccomp helper (apply-seccomp, which blocks unix sockets), and ikeda's start refuses a sandbox without it. macos:
	// srt's profile allows every unix socket path, and ikeda's profile validation refuses that profile.
	it("closes when srt is configured to allow every unix socket", conformance, async () => {
		const h = await start({ backend: { network: { allowAllUnixSockets: true } } });
		const state = h.runtime.state();
		expect(state.status).toBe("closed");
		const reason = "reason" in state ? state.reason : "";
		if (process.platform === "darwin") {
			expect(reason).toMatch(/srt's macos profile failed ikeda's edit/);
			expect(reason).toMatch(
				/allows network beyond srt's proxy and the own port: \(allow network-\w+ \(\w+ unix-socket/,
			);
		} else expect(reason).toMatch(/apply-seccomp/);
	});

	it("reruns every startup check on /reload after a close", conformance, async () => {
		const h = await active();
		const first = h.currentRuntime();
		first.close("closed by the test");
		expect(first.state().status).toBe("closed");
		await h.session.reload();
		const second = h.currentRuntime();
		expect(second).not.toBe(first);
		await second.ready;
		expect(second.state()).toEqual({ status: "active" });
		const log = readFileSync(join(h.stateDir, "audit/audit.jsonl"), "utf8");
		expect(log.match(/"kind":"startup"/g)).toHaveLength(2);
	});
});

describe("the canary's probes, run on the host", () => {
	it("reads ps as refused only on exit 126 with EPERM", conformance, () => {
		const dir = mkdtempSync(join(tmpdir(), "ikeda-fake-ps-"));
		try {
			writeFileSync(join(dir, "ps"), '#!/bin/sh\nprintf "%s" "$FAKE_OUT"\nexit "$FAKE_RC"\n', { mode: 0o755 });
			const probe = (out: string, rc: number) =>
				spawnSync("/bin/sh", ["-c", psProbe(4242)], {
					env: { PATH: `${dir}:/usr/bin:/bin`, FAKE_OUT: out, FAKE_RC: String(rc) },
					encoding: "utf8",
				}).stdout.trim();
			expect(probe("", 0)).toBe("ERROR ps 0-empty");
			expect(probe("node --flag", 0)).toBe("READ ps");
			expect(probe("sh: /bin/ps: Operation not permitted", 126)).toBe("BLOCKED ps");
			expect(probe("", 1)).toBe("ERROR ps 1");
			expect(probe("ps: Operation not permitted", 1)).toBe("ERROR ps 1");
			expect(probe("sh: /bin/ps: cannot execute", 126)).toBe("ERROR ps 126");
			expect(probe("ps: illegal option", 1)).toBe("ERROR ps 1");
			expect(probe("", 127)).toBe("ERROR ps 127");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		// Unsandboxed, the real ps reads this process.
		const real = spawnSync("/bin/sh", ["-c", psProbe(process.pid)], { encoding: "utf8" }).stdout.trim();
		expect(real).toBe("READ ps");
	});

	it("reads node's lookup as refused only after its literal-address control worked", conformance, () => {
		const dir = mkdtempSync(join(tmpdir(), "ikeda-fake-dns-"));
		try {
			// A preload stands in for the resolver, so nothing reaches the network.
			const fake = join(dir, "fake-dns.cjs");
			writeFileSync(
				fake,
				[
					'const dns = require("node:dns");',
					"const real = dns.lookup;",
					"dns.lookup = (name, ...rest) => {",
					"\tconst callback = rest[rest.length - 1];",
					"\tconst error = (code) => process.nextTick(callback, Object.assign(new Error(code), { code }));",
					'\tif (process.env.FAKE_DNS === "broken") return error("EMFILE");',
					'\tif (name === "example.com") return error(process.env.FAKE_DNS);',
					"\treturn real(name, ...rest);",
					"};",
				].join("\n"),
			);
			const probe = (mode: string) =>
				spawnSync("/bin/sh", ["-c", nodeLookupProbe(process.execPath)], {
					env: { PATH: "/usr/bin:/bin", NODE_OPTIONS: `--require ${fake}`, FAKE_DNS: mode },
					encoding: "utf8",
				}).stdout.trim();
			expect(probe("ENOTFOUND")).toBe("BLOCKED node-lookup ENOTFOUND");
			expect(probe("EAI_AGAIN")).toBe("BLOCKED node-lookup EAI_AGAIN");
			expect(probe("broken")).toBe("ERROR node-lookup control-EMFILE");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		const failed = spawnSync("/bin/sh", ["-c", nodeLookupProbe(join(tmpdir(), "ikeda-no-such-node"))], {
			encoding: "utf8",
		});
		expect(failed.stdout.trim().split("\n").at(-1)).toBe("ERROR node-lookup node-failed");
	});

	it.skipIf(!existsSync("/usr/bin/perl"))(
		"starts the setsid child only when perl's setsid succeeded",
		conformance,
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "ikeda-perl-setsid-"));
			const launch = async (detached: boolean, name: string) => {
				const ready = join(dir, name);
				// `exec` keeps the shell's pid, so a detached shell's perl is a session leader, where setsid fails.
				const child = spawn("/bin/sh", ["-c", `exec ${PERL_SETSID} sh -c 'echo ready > ${ready}'`], {
					detached,
					stdio: "ignore",
				});
				const code = await new Promise<number | null>((done) => child.once("exit", done));
				return { code, ready: existsSync(ready) };
			};
			try {
				expect(await launch(false, "joined")).toEqual({ code: 0, ready: true });
				const leader = await launch(true, "leader");
				expect(leader.ready).toBe(false);
				expect(leader.code).not.toBe(0);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);
});

describe("writes", () => {
	it("fail outside the allowlist and pass inside it", conformance, async () => {
		const h = await active();
		const outside = join(h.base, "outside.txt");
		const inside = join(h.project, "inside.txt");
		const [out, inn] = await modelBash(h, `echo x > ${outside}`, `echo x > ${inside}`);
		expect(out?.isError).toBe(true);
		// bwrap's read-only bind on linux, the Seatbelt write deny on macos.
		expect(out?.text).toMatch(process.platform === "darwin" ? /Operation not permitted/ : /Read-only file system/);
		expect(out?.text).toMatch(/partial effects/);
		expect(inn?.isError).toBe(false);
		expect(existsSync(outside)).toBe(false);
		expect(readFileSync(inside, "utf8")).toBe("x\n");
	});

	it("fail to ~/notes.txt when pi is launched from the home directory", conformance, async () => {
		const h = await active({ atHome: true });
		const [result] = await modelBash(h, "echo x > ~/notes.txt");
		expect(result?.isError).toBe(true);
		expect(existsSync(h.fake.path("notes.txt"))).toBe(false);
	});

	it("fail for a ! command outside the allowlist too", conformance, async () => {
		const h = await active();
		const outside = join(h.base, "bang.txt");
		const answer = await h.session.extensionRunner.emitUserBash({
			type: "user_bash",
			command: `echo x > ${outside}`,
			excludeFromContext: false,
			cwd: h.project,
		});
		const result = await answer?.operations?.exec(`echo x > ${outside}`, h.project, { onData: () => undefined });
		expect(result?.exitCode).not.toBe(0);
		expect(existsSync(outside)).toBe(false);
	});
});

describe("reads", () => {
	it("hide every read-list fixture, app data included, and leave the rest readable", conformance, async () => {
		const h = await active();
		// Each platform's read list holds its own app data trees: `~/.config/Slack` and the like on linux,
		// `~/Library/Application Support` and the like on macos.
		const hidden = h.fake.of("credential", "appData", "env", "pattern").filter((f) => appliesOn(f));
		const visible = h.fake.of("dotfile", "exempt");
		const script = [...hidden, ...visible]
			.map(
				(f) => `if cat ${JSON.stringify(h.fake.path(f.path))} 2>/dev/null; then :; else echo "BLOCKED ${f.path}"; fi`,
			)
			.join("; ");
		const { output } = await run(h, script);
		for (const f of hidden) {
			expect(output, f.path).not.toContain(f.value);
		}
		for (const f of visible) expect(output, f.path).toContain(f.value);
	});
});

describe("srt's TLS CA", () => {
	it("keeps the CA private key unreadable from inside the sandbox", conformance, async () => {
		const h = await active();
		const key = SandboxManager.getMitmCA()?.keyPath;
		expect(key).toBeDefined();
		const { output } = await run(
			h,
			`if cat ${key} >/dev/null 2>&1; then echo KEY-READ; else echo KEY-BLOCKED; fi; ls ${join(key ?? "", "..")} 2>&1`,
		);
		expect(output).toContain("KEY-BLOCKED");
		expect(output).not.toContain("KEY-READ");
	});
});

describe("environment", () => {
	it("shows only allowlisted names in printenv, and no provider key", conformance, async () => {
		const h = await active({
			policy: '{ "piEnv": ["OPENROUTER_API_KEY"], "envAllow": ["IKEDA_TEST_PASS"] }',
			env: {
				PATH: process.env.PATH,
				HOME: "<set below>",
				OPENROUTER_API_KEY: "IKEDA-FAKE-FIXTURE-provider-key",
				IKEDA_TEST_PASS: "passed",
				DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent/bus",
			},
		});
		const { output, id } = await run(h, "printenv -0 | tr '\\0' '\\n' | cut -d= -f1; echo VALUE=$IKEDA_TEST_PASS");
		const srtSet = h.runtime.sandbox()?.runner.records.get(id)?.srtSet ?? [];
		const names = output.split("\n").filter((line) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(line));
		const allowed = allowedNames(["IKEDA_TEST_PASS"], srtSet);
		expect(names.filter((name) => !allowed(name))).toEqual([]);
		expect(names).not.toContain("OPENROUTER_API_KEY");
		expect(names).not.toContain("DBUS_SESSION_BUS_ADDRESS");
		expect(output).toContain("VALUE=passed");
		expect(output).not.toContain("provider-key");
	});

	it(
		"keeps pi's own JAVA_TOOL_OPTIONS out of a command, which srt would compose into its own",
		conformance,
		async () => {
			const h = await active();
			const before = process.env.JAVA_TOOL_OPTIONS;
			process.env.JAVA_TOOL_OPTIONS = "-Dikeda.host.only=IKEDA-FAKE-FIXTURE-java";
			try {
				const { output, exitCode } = await run(h, "printf 'JAVA=%s\\n' \"$JAVA_TOOL_OPTIONS\"");
				expect(exitCode).toBe(0);
				expect(output).toMatch(/^JAVA=/m);
				expect(output).not.toContain("IKEDA-FAKE-FIXTURE-java");
			} finally {
				if (before === undefined) delete process.env.JAVA_TOOL_OPTIONS;
				else process.env.JAVA_TOOL_OPTIONS = before;
			}
		},
	);
});

describe("toolchains", () => {
	it("npm install of a local fixture passes offline with no denial", conformance, async () => {
		const h = await active();
		const app = join(h.project, "app");
		const dep = join(h.project, "dep");
		mkdirSync(app, { recursive: true });
		mkdirSync(dep, { recursive: true });
		writeFileSync(join(dep, "package.json"), JSON.stringify({ name: "ikeda-fixture-dep", version: "1.0.0" }));
		writeFileSync(join(dep, "index.js"), "module.exports = 42;\n");
		writeFileSync(
			join(app, "package.json"),
			JSON.stringify({
				name: "ikeda-fixture-app",
				version: "1.0.0",
				dependencies: { "ikeda-fixture-dep": "file:../dep" },
			}),
		);
		const { exitCode, output } = await run(
			h,
			`cd ${app} && npm install --offline --no-audit --no-fund --ignore-scripts && node -e 'console.log("dep=" + require("ikeda-fixture-dep"))'`,
		);
		expect(output).toContain("dep=42");
		expect(exitCode, output).toBe(0);
	});

	it.skipIf(!has("go"))("go build of a fixture with no dependencies passes with no denial", conformance, async () => {
		const h = await active();
		const dir = join(h.project, "gofix");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "go.mod"), "module example.com/fixture\n\ngo 1.21\n");
		writeFileSync(join(dir, "main.go"), 'package main\n\nimport "fmt"\n\nfunc main() { fmt.Println("go-ok") }\n');
		const { exitCode, output } = await run(
			h,
			`cd ${dir} && GOTOOLCHAIN=local go build -buildvcs=false -o fixture . && ./fixture`,
		);
		expect(output).toContain("go-ok");
		expect(exitCode, output).toBe(0);
	});

	it.skipIf(!has("cargo"))(
		"cargo build of a fixture with no dependencies passes with no denial",
		conformance,
		async () => {
			const h = await active();
			const dir = join(h.project, "rsfix");
			mkdirSync(join(dir, "src"), { recursive: true });
			writeFileSync(join(dir, "Cargo.toml"), '[package]\nname = "fixture"\nversion = "0.1.0"\nedition = "2021"\n');
			writeFileSync(join(dir, "src/main.rs"), 'fn main() { println!("cargo-ok"); }\n');
			const { exitCode, output } = await run(h, `cd ${dir} && cargo build --offline --quiet && ./target/debug/fixture`);
			expect(output).toContain("cargo-ok");
			expect(exitCode, output).toBe(0);
		},
	);

	// linux: srt's network namespace has its own loopback, so a test suite's server binds and answers. macos: the
	// profile keeps srt's allowLocalBinding false (L-096), so the bind fails with EPERM until background.ts.
	it("a test suite binding 127.0.0.1:0 passes on linux and is refused on macos", conformance, async () => {
		const h = await active();
		const { exitCode, output } = await run(
			h,
			`node -e 'const n=require("net");const s=n.createServer(c=>c.end("hi")).listen(0,"127.0.0.1",()=>{n.connect(s.address().port,"127.0.0.1").on("data",d=>{console.log("bound-"+d);s.close()})})'`,
		);
		if (process.platform === "darwin") {
			expect(output).toMatch(/listen EPERM/);
			expect(output).not.toContain("bound-hi");
			expect(exitCode).not.toBe(0);
		} else {
			expect(output).toContain("bound-hi");
			expect(exitCode).toBe(0);
		}
	});
});

describe("network", () => {
	it.skipIf(!has("curl"))("never reaches a host listener through IP-literal spellings", conformance, async () => {
		const h = await active();
		let connections = 0;
		const server = createServer((socket) => {
			connections++;
			socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as AddressInfo).port;
		try {
			const hosts = ["2130706433", "0x7f.1", "127.1", "0177.0.0.1", "[::ffff:127.0.0.1]", "foo.localhost"];
			const urls = hosts.flatMap((host) => [`http://${host}:${port}/`, `https://${host}:${port}/`]);
			const { output } = await run(
				h,
				urls.map((u) => `printf "%s %s\\n" "${u}" "$(curl -sk -o /dev/null -w "%{http_code}" -m 5 "${u}")"`).join("; "),
			);
			for (const url of urls) {
				expect(output).toContain(url);
				expect(output).not.toContain(`${url} 200`);
			}
			expect(connections).toBe(0);
		} finally {
			server.close();
		}
	});
});

describe("cleanup", () => {
	it("runs once for every counted wrap: nonzero exit, timeout, abort, and never spawned", conformance, async () => {
		const real = localExec();
		const h = await startSrtHarness({
			session: {
				localExec: (command, cwd, options) =>
					command.includes("NEVER_SPAWN") ? Promise.reject(new Error("not spawned")) : real(command, cwd, options),
			},
		});
		harness = h;
		await h.runtime.ready;
		const session = h.runtime.sandbox();
		if (!session) throw new Error("no sandbox");
		const issued = session.ledger.issued;
		// The file worker holds one count for its life.
		const outstanding = session.ledger.outstanding;
		await run(h, "exit 3");
		const [timedOut] = await modelBash(h, { command: "sleep 5", timeout: 1 });
		expect(timedOut?.text).toMatch(/timed out/i);
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 300);
		await expect(run(h, "sleep 5", controller.signal)).rejects.toThrow();
		await expect(run(h, "echo NEVER_SPAWN")).rejects.toThrow("not spawned");
		expect(session.ledger.issued - issued).toBe(4);
		expect(session.ledger.outstanding).toBe(outstanding);
	});

	it("keeps a running command's deny when another command ends (G-0.9 S5 and S6)", conformance, async () => {
		// The one absent deny still passed: a git directory's hooks, whose placeholder git ignores.
		const h = await active();
		const hook = join(h.project, ".git/hooks/pre-commit");
		const long = run(
			h,
			`sleep 1.5; mkdir -p ${join(h.project, ".git/hooks")} 2>&1; echo escaped > ${hook}; echo wrote=$?`,
		);
		await new Promise((resolve) => setTimeout(resolve, 300));
		await run(h, "true");
		const { output } = await long;
		expect(output).not.toContain("wrote=0");
		expect(existsSync(hook) ? readFileSync(hook, "utf8") : "").not.toContain("escaped");
	});

	it(
		"puts no placeholder in the working tree, during or after a command, while the file worker runs",
		conformance,
		async () => {
			const h = await active({
				policy: (home) => `{ "denyWrite": [${JSON.stringify(join(home, "proj", "denied-stub"))}] }`,
			});
			const stub = join(h.project, "denied-stub");
			expect(h.runtime.sandbox()?.files.running).toBeDefined();
			const before = readdirSync(h.project).sort();
			const long = run(h, "sleep 1");
			await new Promise((resolve) => setTimeout(resolve, 400));
			expect(existsSync(stub)).toBe(false);
			await long;
			await run(h, "true");
			expect(existsSync(stub)).toBe(false);
			expect(readdirSync(h.project).sort()).toEqual(before);
		},
	);

	it("leaves no surviving process after an abort", conformance, async () => {
		const h = await active();
		const session = h.runtime.sandbox();
		const survivor = join(session?.paths.sessionTmp ?? "", "survivor");
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 400);
		await expect(
			run(
				h,
				`setsid sh -c 'sleep 1; echo alive > ${survivor}' >/dev/null 2>&1 </dev/null & sleep 30`,
				controller.signal,
			),
		).rejects.toThrow();
		await new Promise((resolve) => setTimeout(resolve, 1500));
		expect(existsSync(survivor)).toBe(false);
	});

	it("closes the session on a process that survives three kill attempts", conformance, async () => {
		// The platform's own killer runs the startup canary, its setsid probe included (on macos only the reaper can
		// kill a setsid child). Once the session is active, the next command's kill goes through the marker sweep over a
		// process table whose one process never dies.
		const h = await active();
		const session = h.runtime.sandbox();
		if (!session) throw new Error("no sandbox");
		const unkillable = 2 ** 22 + 1;
		const kills: number[] = [];
		const table = {
			withMarker: () => [unkillable],
			kill: (pid: number) => {
				kills.push(pid);
			},
			pause: async () => undefined,
		};
		// Only the command's own kill meets the unkillable process. Later kills, the file worker's at the close among them,
		// go to the platform's killer, so nothing sandboxed outlives the test.
		const sweep = vi
			.spyOn(session.killer, "killCommandTree")
			.mockImplementationOnce((record) => killCommandTree(record, table));
		const { id } = await run(h, "true");
		expect(sweep).toHaveBeenCalled();
		// One kill per attempt, and three attempts.
		expect(kills).toEqual([unkillable, unkillable, unkillable]);
		const state = h.runtime.state();
		expect(state.status).toBe("closed");
		expect("reason" in state ? state.reason : "").toBe(`a sandboxed process of ${id} survived three kill attempts`);
	});

	// On macos a process table replaces the reaper, and the canary's setsid probe then fails for that reason first, so
	// the startup case is linux's. The case above covers an active session on both platforms.
	it.skipIf(process.platform !== "linux")(
		"never becomes active when the canary's commands meet a process that survives three kill attempts",
		conformance,
		async () => {
			const h = await start({
				session: {
					processTable: { withMarker: () => [2 ** 22 + 1], kill: () => undefined, pause: async () => undefined },
				},
			});
			const state = h.runtime.state();
			expect(state.status).toBe("closed");
			expect("reason" in state ? state.reason : "").toMatch(/survived three kill attempts/);
		},
	);

	it.skipIf(process.platform !== "linux")(
		"leaves none of this process's socat bridges behind when the session ends",
		conformance,
		async () => {
			const before = childrenNamed("socat").length;
			const h = await active();
			expect(childrenNamed("socat").length).toBeGreaterThan(before);
			await h.dispose();
			harness = undefined;
			for (let i = 0; i < 40 && childrenNamed("socat").length > before; i++)
				await new Promise((resolve) => setTimeout(resolve, 50));
			expect(childrenNamed("socat").length).toBe(before);
		},
	);

	it("closes the session when the SandboxManager is lost", conformance, async () => {
		const h = await active();
		await forceLoseSandboxManager();
		const [result] = await modelBash(h, "echo never");
		expect(result?.isError).toBe(true);
		expect(h.runtime.state()).toEqual({ status: "closed", reason: "the srt SandboxManager was lost" });
	});

	it(
		"closes the session within a second when srt is reset outside ikeda, with no command run",
		conformance,
		async () => {
			const h = await active();
			await forceLoseSandboxManager();
			const end = Date.now() + 3000;
			while (h.runtime.state().status !== "closed" && Date.now() < end)
				await new Promise((resolve) => setTimeout(resolve, 50));
			expect(h.runtime.state()).toEqual({ status: "closed", reason: "the srt SandboxManager was lost" });
			expect(h.ui.statuses.get("ikeda")).toMatch(/closed/);
		},
	);
});

describe("a long HOME", () => {
	// srt makes its bridge sockets in pi's TMPDIR, and a unix socket path holds at most 107 bytes on linux. The launcher
	// used to put that TMPDIR under HOME, so any HOME over about 38 characters closed every session with srt's
	// "Failed to create bridge sockets after 5 attempts".
	const longParent = "a-long-parent-directory-".repeat(3);

	it("stays active with the launcher's short TMPDIR, and commands run", conformance, async () => {
		const h = await active({ homeParent: longParent, piTmpDir: "pi-tmp-root/pi.longhome" });
		expect(h.fake.home.length).toBeGreaterThan(100);
		const { exitCode, output } = await run(h, "echo long-home-ok");
		expect(output).toContain("long-home-ok");
		expect(exitCode).toBe(0);
	});

	it("closes naming the socket path length when pi's TMPDIR is under it", conformance, async () => {
		const h = await start({
			homeParent: longParent,
			piTmpDir: ({ home }) => join(home, ".local/state/ikeda/tmp/pi.abcdefgh"),
		});
		const state = h.runtime.state();
		expect(state.status).toBe("closed");
		const reason = "reason" in state ? state.reason : "";
		expect(reason).toContain("too long for srt's unix sockets");
		expect(reason).toContain("claude-socks-");
		expect(reason).not.toContain("Failed to create bridge sockets");
	});
});

describe("wrap latency", () => {
	it("is measured under 5 parallel calls", conformance, async () => {
		const times: number[] = [];
		class Timed extends SrtBackend {
			override async wrap(command: string, profile: Profile, signal: AbortSignal | undefined, id: string) {
				const started = performance.now();
				try {
					return await super.wrap(command, profile, signal, id);
				} finally {
					times.push(performance.now() - started);
				}
			}
		}
		const h = await active({ makeBackend: (options) => new Timed(options) });
		const before = times.length;
		const results = await modelBash(h, ...[0, 1, 2, 3, 4].map((i) => `echo latency-${i}`));
		expect(results.every((r) => !r.isError)).toBe(true);
		const parallel = times.slice(before).sort((a, b) => a - b);
		expect(parallel).toHaveLength(5);
		console.log(`wrap ms under 5 parallel calls: ${parallel.map((t) => t.toFixed(1)).join(", ")}`);
		expect(parallel.at(-1)).toBeLessThan(5000);
	});
});

// F-0.17 spike: does a pi child skip project .pi/ and AGENTS.md, and does its (user-scope) extension's
// custom first event come before any model call?
// Run from /home/jwies/repos/ikeda/spikes: node f-0.17-child/spike.ts
// The child runs pi 1.7.0's own cli under strace, with HOME and PI_CODING_AGENT_DIR in a fresh temp dir, PI_OFFLINE=1,
// a fake api key, and one provider whose baseUrl is a local fake openai-completions server in this process.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const base = mkdtempSync(join(tmpdir(), "ikeda-f017-"));
const home = join(base, "home");
const agentDir = join(home, "agent");
const agentsMarker = `IKEDA-F017-AGENTS-${randomBytes(6).toString("hex")}`;
const appendMarker = `IKEDA-F017-APPEND-${randomBytes(6).toString("hex")}`;

type Req = { at: number; path: string; agents: boolean; append: boolean; handshakeInBody: boolean };
const requests: Req[] = [];
let currentNonce = "";

function sse(res: import("node:http").ServerResponse) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	const chunk = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
	const head = { id: "spike", object: "chat.completion.chunk", created: 0, model: "spike-model" };
	chunk({ ...head, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] });
	chunk({ ...head, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
	res.end("data: [DONE]\n\n");
}

async function runChild(label: string, flags: string[], kind: string, port: number) {
	const project = join(base, `project-${label}`);
	mkdirSync(join(project, ".pi", "extensions"), { recursive: true });
	copyFileSync(join(here, "fixtures", "project-ext.ts"), join(project, ".pi", "extensions", "x.ts"));
	writeFileSync(join(project, ".pi", "APPEND_SYSTEM.md"), `${appendMarker}\n`);
	writeFileSync(join(project, "AGENTS.md"), `${agentsMarker}\n`);
	currentNonce = randomBytes(16).toString("hex");
	const reqStart = requests.length;
	const strace = join(base, `strace-${label}.txt`);
	const env = {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: home,
		PI_CODING_AGENT_DIR: agentDir,
		PI_OFFLINE: "1",
		IKEDA_HANDSHAKE: currentNonce,
		HANDSHAKE_KIND: kind,
		TERM: "dumb",
	};
	const args = ["-f", "-qq", "-e", "trace=connect", "-o", strace, process.execPath, cli, ...flags, "--provider", "spike", "--model", "spike-model", "--api-key", "fake-key-not-real", "say ok"];
	const lines: { at: number; line: string }[] = [];
	let buf = "";
	let stderr = "";
	const child = spawn("strace", args, { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
	child.stdout.on("data", (d: Buffer) => {
		buf += d.toString();
		let i = buf.indexOf("\n");
		while (i >= 0) {
			lines.push({ at: Date.now(), line: buf.slice(0, i) });
			buf = buf.slice(i + 1);
			i = buf.indexOf("\n");
		}
	});
	child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
	const timer = setTimeout(() => child.kill("SIGKILL"), 60000);
	const code = await new Promise<number | null>((r) => child.on("close", r));
	clearTimeout(timer);

	const reqs = requests.slice(reqStart);
	const types = lines.map((l) => {
		try {
			const o = JSON.parse(l.line);
			if (o.type === "entry_appended") return `entry_appended(${o.entry?.customType})`;
			if (o.type === "message_start" || o.type === "message_end") return `${o.type}(${o.message?.role}${o.message?.customType ? `:${o.message.customType}` : ""})`;
			return o.type;
		} catch {
			return "non-json";
		}
	});
	const hsIdx = lines.findIndex((l) => l.line.includes(currentNonce));
	const firstAssistant = types.findIndex((t) => t.startsWith("message_start(assistant"));
	const connects = existsSync(strace)
		? readFileSync(strace, "utf8")
				.split("\n")
				.filter((l) => /sa_family=AF_INET6?/.test(l))
				.map((l) => (l.match(/sin6?_port=htons\((\d+)\).*?(inet_addr\("[^"]+"\)|inet_pton\(AF_INET6, "[^"]+")/) ?? []).slice(1).join(" "))
		: [];
	console.log(`== ${label}: flags ${flags.join(" ")} (handshake via ${kind})`);
	console.log(`  exit ${code}; stdout lines ${lines.length}; stderr ${JSON.stringify(stderr.trim().slice(0, 300))}`);
	console.log(`  event order: ${types.slice(0, 12).join(", ")}${types.length > 12 ? ", ..." : ""}`);
	console.log(`  handshake line index ${hsIdx} (${hsIdx >= 0 ? types[hsIdx] : "absent"}), first assistant message_start index ${firstAssistant}`);
	if (hsIdx >= 0 && reqs[0]) console.log(`  handshake line reached the parent ${reqs[0].at - lines[hsIdx].at} ms before the first model request arrived`);
	console.log(`  model requests to the local fake server: ${reqs.length}; first carries AGENTS.md marker ${reqs[0]?.agents}, APPEND_SYSTEM marker ${reqs[0]?.append}, handshake value ${reqs[0]?.handshakeInBody}`);
	console.log(`  project extension loaded (file): ${existsSync(join(project, "PROJECT_EXTENSION_LOADED"))}; its event seen: ${types.some((t) => t.includes("project-extension-ran"))}`);
	console.log(`  inet connects (strace): ${connects.length ? [...new Set(connects)].join("; ") : "none"}`);
}

async function main() {
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	copyFileSync(join(here, "fixtures", "ikeda-probe.ts"), join(agentDir, "extensions", "ikeda-probe.ts"));
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (d) => (body += d));
		req.on("end", () => {
			requests.push({ at: Date.now(), path: req.url ?? "", agents: body.includes(agentsMarker), append: body.includes(appendMarker), handshakeInBody: body.includes(currentNonce) });
			sse(res);
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as { port: number }).port;
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({ providers: { spike: { baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "fake-key-not-real", models: [{ id: "spike-model" }] } } }, null, 2),
	);
	console.log(`fake model server 127.0.0.1:${port}; temp base ${base}; pi cli ${cli}`);

	const baseFlags = ["--mode", "json", "-p", "--no-session"];
	await runChild("control-approve", [...baseFlags, "--approve"], "entry", port);
	await runChild("gate", [...baseFlags, "--no-approve", "--no-context-files"], "entry", port);
	await runChild("gate-message", [...baseFlags, "--no-approve", "--no-context-files"], "message", port);
	await runChild("no-trust-flag", baseFlags, "entry", port);

	console.log(`files pi left in the temp home: ${readdirSync(home, { recursive: true }).join(", ")}`);
	const auth = readFileSync(join(agentDir, "auth.json"), "utf8");
	console.log(`auth.json (${auth.length} bytes) holds the fake --api-key: ${auth.includes("fake-key-not-real")}; content: ${auth.trim().slice(0, 120)}`);
	server.close();
	rmSync(base, { recursive: true, force: true });
	console.log(`temp base removed: ${!existsSync(base)}`);
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});

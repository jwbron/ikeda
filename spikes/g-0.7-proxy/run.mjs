// G-0.7 linux half: srt 0.0.83 proxy behavior, observed through SandboxManager.
// Run with ./run.sh (it sets NODE_EXTRA_CA_CERTS for the local TLS upstream).
// Writes .work/results.json and .work/events.json, and prints a summary per test.
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { performance } from "node:perf_hooks";
import { randomBytes } from "node:crypto";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const WORK = path.join(HERE, ".work");
const CLIENTS = path.join(HERE, "clients");
const SRT = path.resolve(HERE, "../node_modules/@anthropic-ai/sandbox-runtime/dist");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- event log on one clock -------------------------------------------------
const T0 = performance.now();
let seq = 0;
const events = [];
function rec(kind, data = {}) {
	const e = { seq: ++seq, t: Number((performance.now() - T0).toFixed(1)), kind, ...data };
	events.push(e);
	return e;
}

// ---- recording resolver: wraps node:dns before srt is imported ---------------
const hostIPv4 = Object.values(os.networkInterfaces())
	.flat()
	.find((a) => a && a.family === "IPv4" && !a.internal)?.address;
const MAP = {
	"git.ikeda.internal": ["127.0.0.1"],
	"upstream.g07.test": ["127.0.0.1"],
	"lo.g07.test": ["127.0.0.1"],
	"meta.g07.test": ["169.254.169.254"],
	"self.g07.test": [hostIPv4],
	"ten.g07.test": ["10.255.255.1"],
	"one72.g07.test": ["172.31.255.1"],
	"one92.g07.test": ["192.168.255.1"],
	"cgnat.g07.test": ["100.127.255.1"],
	"ula.g07.test": ["fc00::1"],
};
const realLookup = dns.lookup;
dns.lookup = function recordingLookup(hostname, options, cb) {
	if (typeof options === "function") {
		cb = options;
		options = {};
	} else if (typeof options === "number") options = { family: options };
	options ??= {};
	rec("dns.lookup", { hostname, mapped: Boolean(MAP[hostname]) });
	const m = MAP[hostname];
	if (m) {
		const addrs = m.map((a) => ({ address: a, family: a.includes(":") ? 6 : 4 }));
		process.nextTick(() => (options.all ? cb(null, addrs) : cb(null, addrs[0].address, addrs[0].family)));
		return {};
	}
	return realLookup.call(dns, hostname, options, cb);
};
const realPLookup = dns.promises.lookup;
dns.promises.lookup = async (hostname, options) => {
	rec("dns.promises.lookup", { hostname });
	return realPLookup.call(dns.promises, hostname, options);
};
for (const fn of ["resolve", "resolve4", "resolve6", "resolveAny"]) {
	const real = dns[fn];
	dns[fn] = (hostname, ...rest) => {
		rec(`dns.${fn}`, { hostname });
		return real.call(dns, hostname, ...rest);
	};
}
syncBuiltinESMExports();

const { SandboxManager, getDefaultWritePaths } = await import(`${SRT}/index.js`);
const { createResolvedAddressGuard } = await import(`${SRT}/sandbox/resolved-address-guard.js`);

// ---- local listeners ---------------------------------------------------------
function listen(server, port, host) {
	return new Promise((res) => server.listen(port, host, () => res(server.address().port)));
}
function recordingHandler(name) {
	return (req, res) => {
		const start = rec(`${name}-req`, { method: req.method, url: req.url, host: req.headers.host });
		let bytes = 0;
		req.on("data", (c) => {
			if (bytes === 0) rec(`${name}-body-first`, { bytes: c.length, reqSeq: start.seq });
			bytes += c.length;
		});
		req.on("end", () => {
			rec(`${name}-body-end`, { bytes, reqSeq: start.seq });
			res.writeHead(200, { "content-type": "text/plain" });
			res.end(`${name} ok method=${req.method} url=${req.url} body=${bytes}\n`);
		});
	};
}
function track(server, name) {
	server.on("connection", (s) => rec(`${name}-tcp-conn`, { remote: `${s.remoteAddress}:${s.remotePort}` }));
	return server;
}
const brokerHttp = track(http.createServer(recordingHandler("broker")), "broker");
const P1 = await listen(brokerHttp, 0, "127.0.0.1");
const upstreamTls = track(
	https.createServer(
		{ key: fs.readFileSync(path.join(WORK, "leaf.key")), cert: fs.readFileSync(path.join(WORK, "leaf.pem")) },
		recordingHandler("upstream"),
	),
	"upstream",
);
const P2 = await listen(upstreamTls, 0, "127.0.0.1");
const other = track(http.createServer(recordingHandler("other")), "other");
const P3 = await listen(other, 0, "127.0.0.1");
const self = track(http.createServer(recordingHandler("self")), "self");
const P4 = await listen(self, 0, hostIPv4);
const other2 = track(http.createServer(recordingHandler("other2")), "other2");
const P6 = await listen(other2, 0, "127.0.0.2");
// parent proxy: records what it is sent, answers itself, never forwards
const parent = http.createServer((req, res) => {
	rec("parent-req", { method: req.method, url: req.url });
	res.writeHead(200, { "content-type": "text/plain" });
	res.end(`parent proxy saw ${req.method} ${req.url}\n`);
});
parent.on("connect", (req, sock) => {
	rec("parent-connect", { url: req.url });
	sock.end("HTTP/1.1 502 Bad Gateway\r\nX-G07: parent-saw-connect\r\n\r\n");
});
const P5 = await listen(parent, 0, "127.0.0.1");
const brokerSock = path.join(WORK, "broker.sock");
fs.rmSync(brokerSock, { force: true });
const brokerUnix = http.createServer(recordingHandler("unixbroker"));
await new Promise((r) => brokerUnix.listen(brokerSock, r));

// ---- srt hooks ---------------------------------------------------------------
async function ask({ host, port }) {
	rec("ask", { host, port });
	if (host.includes("deny-me")) {
		await sleep(300);
		rec("ask-verdict", { host, verdict: "deny" });
		return { allow: false, reason: "g07 ask deny" };
	}
	rec("ask-verdict", { host, verdict: "allow" });
	return true;
}
async function filterRequest(request, info) {
	const raw = info?.rawHeaders ?? [];
	const names = raw.filter((_, i) => i % 2 === 0);
	const ua = raw[raw.findIndex((v, i) => i % 2 === 0 && v.toLowerCase() === "user-agent") + 1];
	rec("decide-start", {
		method: request.method,
		url: request.url,
		sni: info?.sni,
		scheme: info?.scheme,
		target: info?.target,
		requestTarget: info?.requestTarget,
		headerNames: names,
		userAgent: ua,
		hasBody: request.body !== null,
	});
	let bodyBytes = 0;
	let bodyHead = "";
	if (request.body) {
		const buf = Buffer.from(await request.arrayBuffer());
		bodyBytes = buf.length;
		bodyHead = buf.subarray(0, 40).toString("latin1");
	}
	rec("decide-body", { url: request.url, bodyBytes, bodyHead });
	const u = new URL(request.url);
	const hold = Number(u.searchParams.get("hold") ?? (request.method === "GET" || request.method === "HEAD" ? 0 : 1500));
	await sleep(hold);
	const deny = u.pathname.includes("deny");
	rec("decide-verdict", { url: request.url, verdict: deny ? "deny" : "allow" });
	return deny ? { action: "deny", reason: "g07 decider deny" } : { action: "allow" };
}

function baseConfig(extra = {}) {
	return {
		network: {
			allowedDomains: [`127.0.0.1:${P1}`, `127.0.0.1:${P2}`],
			deniedDomains: [],
			tlsTerminate: {},
			filterRequest,
			...extra,
		},
		filesystem: {
			denyRead: ["~/.ssh", "~/.config/gh", "~/.gnupg", "~/.netrc", "~/.git-credentials", "~/.aws"],
			allowWrite: [WORK],
			denyWrite: [],
		},
	};
}

// ---- running sandboxed commands ----------------------------------------------
const results = [];
function sh(cmd, timeoutMs) {
	return new Promise((resolve) => {
		const child = spawn(cmd, { shell: true, cwd: HERE });
		let out = "";
		child.stdout.on("data", (d) => (out += d));
		child.stderr.on("data", (d) => (out += d));
		const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
		child.on("exit", (code, sig) => {
			clearTimeout(timer);
			resolve({ code: code ?? sig, out });
		});
	});
}
const redact = (s) => s.replace(/(:\/\/[^:@/\s]+:)[^@\s]+@/g, "$1<token>@");
let current = "";
async function sb(label, cmd, opts = {}) {
	current = label;
	const start = rec("test-start", { label });
	let wrapped = await SandboxManager.wrapWithSandbox(cmd, undefined, opts.customConfig);
	if (opts.transform) wrapped = opts.transform(wrapped);
	const { code, out } = await sh(wrapped, opts.timeoutMs ?? 45000);
	const end = rec("test-end", { label, code });
	const ev = events.filter((e) => e.seq > start.seq && e.seq < end.seq);
	const r = { label, cmd: redact(cmd), code, out: redact(out.trim()).slice(-1500), events: ev };
	results.push(r);
	const kinds = ev.map((e) => `${e.seq}:${e.kind}${e.hostname || e.host ? `(${e.hostname ?? e.host})` : ""}`).join(" ");
	console.log(`\n### ${label}\n$ ${r.cmd}\n${r.out.slice(-600)}\nexit=${code}\nevents: ${kinds}`);
	return r;
}

const curlW = `-w '\\nstatus=%{http_code} xpe=%header{x-proxy-error} t=%{time_total}\\n'`;
const curl = (args) => `curl -sS --max-time 20 ${curlW} ${args} 2>&1 | tail -c 400`;
const curlQ = (args) => `curl -sS --max-time 20 -o /dev/null ${curlW} ${args} 2>&1 | tail -c 400`;
const node = (m, u, n = "") => `NODE_USE_ENV_PROXY=1 node ${CLIENTS}/node_req.mjs ${m} '${u}' ${n}`;
const py = (lib, m, u, n = "") => `python3 ${CLIENTS}/py_req.py ${lib} ${m} '${u}' ${n}`;
const gitEnv = "export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0;";
const noNoProxy = "env -u NO_PROXY -u no_proxy";
const rnd = randomBytes(5).toString("hex");

// ---- offline guard check (no packets) ----------------------------------------
const PRIVATE = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "fc00::/7"];
const guardCases = [
	["lo.g07.test", "127.0.0.1"],
	["lo.g07.test", "127.0.0.2"],
	["meta.g07.test", "169.254.169.254"],
	["self.g07.test", hostIPv4],
	["ten.g07.test", "10.255.255.1"],
	["one72.g07.test", "172.31.255.1"],
	["one92.g07.test", "192.168.255.1"],
	["cgnat.g07.test", "100.127.255.1"],
	["ula.g07.test", "fc00::1"],
	["127.0.0.1", "127.0.0.1"],
	["169.254.169.254", "169.254.169.254"],
	[hostIPv4, hostIPv4],
	["10.1.2.3", "10.1.2.3"],
];
const g0 = createResolvedAddressGuard({});
const g1 = createResolvedAddressGuard({ deniedResolvedAddresses: PRIVATE });
const guard = guardCases.map(([h, a]) => ({ host: h, address: a, defaultPermits: g0.permits(h, a, 80), withPrivatePermits: g1.permits(h, a, 80) }));
console.log("guard (permits = would be dialed):");
console.table(guard);

// ---- run 1: base config ------------------------------------------------------
await SandboxManager.initialize(baseConfig(), ask);
console.log("proxy port", SandboxManager.getProxyPort?.(), "listeners", { P1, P2, P3, P4, P5, P6, hostIPv4 });
console.log("getDefaultWritePaths()", getDefaultWritePaths());

await sb("env: proxy and trust variables", `env | grep -iE '^(https?_proxy|all_proxy|no_proxy|grpc_proxy|tmpdir|ssl_cert_file|node_extra_ca_certs|requests_ca_bundle|git_ssl_cainfo|curl_ca_bundle|git_config_parameters|sandbox_runtime|node_use_env_proxy)=' | sort`);
await sb("tmp: TMPDIR and /tmp/claude", `echo TMPDIR=$TMPDIR; ls -ld /tmp/claude; touch /tmp/claude/g07-probe-${rnd} && echo wrote /tmp/claude/g07-probe-${rnd}; touch /tmp/g07-probe-${rnd} 2>&1 || true; rm -f /tmp/claude/g07-probe-${rnd}`);
process.env.CLAUDE_CODE_TMPDIR = path.join(WORK, "sessiontmp");
fs.mkdirSync(process.env.CLAUDE_CODE_TMPDIR, { recursive: true });
await sb("tmp: with CLAUDE_CODE_TMPDIR set on the host", `echo TMPDIR=$TMPDIR; touch /tmp/claude/g07-probe-${rnd} && echo still wrote /tmp/claude; rm -f /tmp/claude/g07-probe-${rnd}`);
delete process.env.CLAUDE_CODE_TMPDIR;
// /tmp/claude is absent on this host; create it (0700, ours) only for these probes, then remove it.
const madeTmpClaude = !fs.existsSync("/tmp/claude");
if (madeTmpClaude) fs.mkdirSync("/tmp/claude", { mode: 0o700 });
await sb("tmp: /tmp/claude present on the host", `echo TMPDIR=$TMPDIR; touch /tmp/claude/g07-probe-${rnd} && echo wrote /tmp/claude/g07-probe-${rnd}; rm -f /tmp/claude/g07-probe-${rnd}`);
await sb("tmp: /tmp/claude with denyWrite", `touch /tmp/claude/g07-probe-${rnd} && echo wrote /tmp/claude/g07-probe-${rnd}; rm -f /tmp/claude/g07-probe-${rnd}`, {
	customConfig: { filesystem: { denyRead: [], allowWrite: [WORK], denyWrite: ["/tmp/claude"] } },
});
if (madeTmpClaude) fs.rmSync("/tmp/claude", { recursive: true, force: true });
await sb("dns inside the sandbox", `getent hosts example.com; echo getent_rc=$?; python3 -c "import socket;print(socket.getaddrinfo('example.com',443))" 2>&1 | tail -1`);
await sb("unix socket from the sandbox", `curl -sS --max-time 5 --unix-socket ${brokerSock} http://x/health; echo curl_rc=$?; python3 -c "import socket;s=socket.socket(socket.AF_UNIX);s.connect('${brokerSock}');print('connected')" 2>&1 | tail -1`);

// first contact and resolution order
await sb("first contact: example.com (allowed)", curlQ("https://example.com/"));
await sb("first contact: nonexistent host, ask allows", curl(`https://nx-${rnd}.example.com/`));
await sb("first contact: nonexistent host, ask denies", curl(`https://nx-deny-me-${rnd}.example.com/`));
await sb("first contact: plain http, ask denies", curl(`http://deny-me-${rnd}.example.com/`));

// clients against public hosts
await sb("curl GET registry.npmjs.org", curlQ("https://registry.npmjs.org/left-pad"));
await sb("curl GET github.com", curlQ("https://github.com/"));
await sb("node fetch without NODE_USE_ENV_PROXY", `node ${CLIENTS}/node_req.mjs GET https://registry.npmjs.org/left-pad`);
await sb("node fetch GET registry.npmjs.org", node("GET", "https://registry.npmjs.org/left-pad"));
await sb("python urllib GET example.com", py("urllib", "GET", "https://example.com/"));
await sb("python requests GET github.com", py("requests", "GET", "https://github.com/"));
await sb("git ls-remote github.com", `${gitEnv} git ls-remote https://github.com/octocat/Hello-World 2>&1 | tail -3`);

// body visibility and hold, local TLS upstream (terminated)
const up = `https://upstream.g07.test:${P2}`;
await sb("curl POST 64 KiB, held 1500 ms", curl(`-X POST --data-binary @${WORK}/body64k '${up}/post?hold=1500'`));
await sb("curl POST 3 MiB, held 3000 ms", curl(`-X POST --data-binary @${WORK}/body3m '${up}/post?hold=3000'`), { timeoutMs: 60000 });
await sb("curl POST denied by decider", curl(`-X POST --data-binary @${WORK}/body64k '${up}/deny'`));
await sb("node fetch POST 64 KiB", node("POST", `${up}/post?hold=1500`, 65536));
await sb("python requests POST 64 KiB", py("requests", "POST", `${up}/post?hold=1500`, 65536));
await sb("python urllib POST 64 KiB", py("urllib", "POST", `${up}/post?hold=1500`, 65536));
await sb("curl PUT chunked 64 KiB", curl(`-X PUT -H 'Transfer-Encoding: chunked' --data-binary @${WORK}/body64k '${up}/put?hold=1500'`));

// reserved hostname
await sb("reserved: curl http (plain, mapped)", curl(`-X POST --data-binary @${WORK}/body64k 'http://git.ikeda.internal:${P1}/health'`));
await sb("reserved: curl https (terminated, mapped)", curl(`'https://git.ikeda.internal:${P2}/health'`));
await sb("reserved: node fetch http", node("GET", `http://git.ikeda.internal:${P1}/health`));
await sb("reserved: node fetch https", node("GET", `https://git.ikeda.internal:${P2}/health`));
await sb("reserved: python requests https", py("requests", "GET", `https://git.ikeda.internal:${P2}/health`));
await sb("reserved: python urllib http", py("urllib", "GET", `http://git.ikeda.internal:${P1}/health`));
await sb("reserved: git ls-remote https", `${gitEnv} git ls-remote https://git.ikeda.internal:${P2}/repo 2>&1 | tail -3`);
await sb("reserved: unmapped name", curl(`'http://nomap.ikeda.internal:${P1}/health'`));

// resolved-address check
await sb("addr: localtest.me (public DNS to loopback)", curl("https://localtest.me/"));
await sb("addr: name mapped to 127.0.0.1, port not allow-listed", curl(`http://lo.g07.test:${P3}/`));
await sb("addr: name mapped to 169.254.169.254", curl("http://meta.g07.test/"));
await sb("addr: name mapped to this host's address", curl(`http://self.g07.test:${P4}/`));
await sb("addr: IP literal 127.0.0.1 forced through proxy", `${noNoProxy} ${curl(`http://127.0.0.1:${P3}/`)}`);
await sb("addr: IP literal host address forced through proxy", `${noNoProxy} ${curl(`http://${hostIPv4}:${P4}/`)}`);
await sb("addr: decimal IP literal forced through proxy", `${noNoProxy} ${curl(`http://2130706433:${P3}/`)}`);
await sb("addr: python urllib decimal literal over CONNECT (allow-listed port)", `${noNoProxy} ${py("urllib", "GET", `https://2130706433:${P2}/`)}`);
await sb("addr: python urllib decimal literal over CONNECT (other port)", `${noNoProxy} ${py("urllib", "GET", `https://2130706433:${P3}/`)}`);
await sb("addr: python urllib hex literal plain http", `${noNoProxy} ${py("urllib", "GET", `http://0x7f.1:${P3}/`)}`);
await sb("addr: 127.0.0.2 (not in NO_PROXY)", curl(`http://127.0.0.2:${P6}/`));

// NO_PROXY bypass
await sb("no_proxy: 127.0.0.1 bypasses proxy", curl(`http://127.0.0.1:${P3}/`));
await sb("no_proxy: 10.255.255.1 bypasses proxy", curl("--max-time 3 http://10.255.255.1/"));
await sb("no_proxy: localhost name bypasses proxy", curl(`http://localhost:${P3}/`));
await sb("no_proxy: node fetch to 127.0.0.1", node("GET", `http://127.0.0.1:${P3}/`));

// unix-socket bridge by editing srt's generated command (not an API)
const RELAY_PORT = 7777;
const relayLine = `{ socat TCP4-LISTEN:${RELAY_PORT},fork,reuseaddr UNIX-CONNECT:${brokerSock}; } >/dev/null 2>&1 &`;
fs.writeFileSync(path.join(WORK, "wrapped-sample.txt"), redact(await SandboxManager.wrapWithSandbox("echo sample")));
await sb(
	"bridge: extra socat relay inserted into srt's inner script",
	`sleep 0.3; curl -sS --max-time 5 --noproxy '*' http://127.0.0.1:${RELAY_PORT}/health; echo rc=$?`,
	{
		transform: (w) => {
			const marker = "_srt_http=$!";
			const i = w.indexOf(marker);
			if (i < 0) throw new Error("marker not found");
			return `${w.slice(0, i + marker.length)}\n${relayLine}${w.slice(i + marker.length)}`;
		},
	},
);
await SandboxManager.reset();

// ---- run 2: deniedResolvedAddresses ------------------------------------------
await SandboxManager.initialize(baseConfig({ deniedResolvedAddresses: PRIVATE }), ask);
for (const n of ["ten", "one72", "one92", "cgnat", "ula"]) {
	await sb(`private: ${n}.g07.test with deniedResolvedAddresses`, curl(`--max-time 8 http://${n}.g07.test/`));
}
await sb("private: example.com still works", curlQ("https://example.com/"));
await SandboxManager.reset();

// ---- run 3: parentProxy ------------------------------------------------------
await SandboxManager.initialize(baseConfig({ parentProxy: { http: `http://127.0.0.1:${P5}` } }), ask);
await sb("parent: plain http reserved name", curl("http://nomap.ikeda.internal/health"));
await sb("parent: plain http public name", curl("http://example.com/"));
await sb("parent: https reserved name (terminated)", curl("https://nomap.ikeda.internal/health"));
await sb("parent: https public name (terminated)", curlQ("https://example.com/"));
await SandboxManager.reset();

fs.writeFileSync(path.join(WORK, "results.json"), JSON.stringify({ guard, results }, null, 2));
fs.writeFileSync(path.join(WORK, "events.json"), JSON.stringify(events, null, 2));
for (const s of [brokerHttp, upstreamTls, other, self, other2, parent, brokerUnix]) s.close();
console.log("\ndone");
process.exit(0);

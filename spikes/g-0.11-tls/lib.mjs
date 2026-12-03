// Shared by G-0.11 and G-0.12: the stand-in sandbox root, the P2a environment, and one srt session
// (srt 0.0.83 SandboxManager, TLS termination on, an ask callback and a request decider that allow
// only the public registries and github.com).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const HERE = path.dirname(new URL(import.meta.url).pathname);
export const SRT = path.resolve(HERE, "../node_modules/@anthropic-ai/sandbox-runtime/dist");

// Hosts the decider allows. Everything else is denied at the ask callback and recorded.
export const ALLOW_HOSTS = new Set([
	"registry.npmjs.org",
	"pypi.org",
	"files.pythonhosted.org",
	"github.com",
	"codeload.github.com",
]);

// The P2a layout under a stand-in for ~/.ikeda-sandbox.
export function makeLayout(work) {
	const root = path.join(work, "ikeda-sandbox");
	const sessionTmp = path.join(root, "sessions", "s1", "tmp");
	const userCache = path.join(root, "toolchains");
	const userState = path.join(root, "state");
	const conf = path.join(work, "conf");
	for (const d of [sessionTmp, userCache, userState, conf]) fs.mkdirSync(d, { recursive: true });
	fs.chmodSync(sessionTmp, 0o700);
	const npmrc = path.join(conf, "npmrc");
	const pipConf = path.join(conf, "pip.conf");
	fs.writeFileSync(npmrc, "");
	fs.writeFileSync(pipConf, "");
	return { root, sessionTmp, userCache, userState, conf, npmrc, pipConf };
}

// Exactly the P2a "Environment" list, plus the extras this spike needs, named separately so the
// evidence can say which are which.
export function p2aEnv(L, { home = os.homedir() } = {}) {
	const host = process.env;
	const env = {
		PATH: host.PATH,
		HOME: home,
		USER: host.USER,
		LANG: host.LANG ?? "C.UTF-8",
		TERM: host.TERM ?? "dumb",
		SHELL: host.SHELL ?? "/bin/sh",
		TZ: host.TZ ?? "UTC",
		EDITOR: "true",
		PAGER: "cat",
		TMPDIR: L.sessionTmp,
		TMP: L.sessionTmp,
		TEMP: L.sessionTmp,
		XDG_STATE_HOME: L.userState,
		XDG_CACHE_HOME: path.join(L.userCache, "xdg"),
		npm_config_cache: path.join(L.userCache, "npm"),
		PNPM_STORE_DIR: path.join(L.userCache, "pnpm-store"),
		YARN_CACHE_FOLDER: path.join(L.userCache, "yarn"),
		GOMODCACHE: path.join(L.userCache, "go-mod"),
		GOCACHE: path.join(L.userCache, "go-build"),
		CARGO_HOME: path.join(L.userCache, "cargo"),
		PIP_CACHE_DIR: path.join(L.userCache, "pip"),
		UV_CACHE_DIR: path.join(L.userCache, "uv"),
		GRADLE_USER_HOME: path.join(L.userCache, "gradle"),
		MAVEN_OPTS: `-Dmaven.repo.local=${path.join(L.userCache, "m2")}`,
	};
	for (const [k, v] of Object.entries(host)) if (k.startsWith("LC_")) env[k] = v;
	const extras = {
		// keep the human's npm, pip, and git configuration out of every run
		npm_config_userconfig: L.npmrc,
		PIP_CONFIG_FILE: L.pipConf,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
		// G-0.7: node's fetch ignores the proxy without it
		NODE_USE_ENV_PROXY: "1",
	};
	return { env: { ...env, ...extras }, extras: Object.keys(extras) };
}

export const DENY_READ = [
	"~/.ssh",
	"~/.gnupg",
	"~/.aws",
	"~/.config/gh",
	"~/.netrc",
	"~/.git-credentials",
	"~/.npmrc",
	"~/.yarnrc",
	"~/.pypirc",
	"~/.config/pip",
	"~/.pip",
	"~/.cargo/credentials",
	"~/.cargo/credentials.toml",
	"~/.docker/config.json",
];

export async function startSrt(L, writable) {
	// srt reads CLAUDE_CODE_TMPDIR from its own process environment at wrap time (F-0.1, G-0.7)
	process.env.CLAUDE_CODE_TMPDIR = L.sessionTmp;
	// srt adopts HTTP(S)_PROXY from its own environment as a parent proxy (G-0.7, unverified there)
	for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"]) delete process.env[k];
	const { SandboxManager } = await import(`${SRT}/index.js`);
	const log = { asks: [], decided: [], denied: [] };
	async function ask({ host, port }) {
		const allow = ALLOW_HOSTS.has(host);
		log.asks.push({ host, port, allow });
		if (!allow) log.denied.push(`${host}:${port}`);
		return allow ? true : { allow: false, reason: "not a registry or github.com" };
	}
	async function filterRequest(request, info) {
		const u = new URL(request.url);
		const allow = ALLOW_HOSTS.has(u.hostname);
		log.decided.push({ method: request.method, url: `${u.origin}${u.pathname}`, sni: info?.sni, allow });
		return allow ? { action: "allow" } : { action: "deny", reason: "not a registry or github.com" };
	}
	await SandboxManager.initialize(
		{
			network: { allowedDomains: [], deniedDomains: [], tlsTerminate: {}, filterRequest },
			filesystem: { denyRead: DENY_READ, allowWrite: writable, denyWrite: [] },
		},
		ask,
	);
	return {
		SandboxManager,
		log,
		reset() {
			log.asks.length = 0;
			log.decided.length = 0;
			log.denied.length = 0;
		},
	};
}

export function sh(argv0, args, { env, cwd, timeoutMs = 180000 }) {
	return new Promise((resolve) => {
		// stdin "ignore", as pi's bash tool does: with a socket on stdin (node's "pipe"), Fedora's bash
		// takes itself for an rshd child and sources ~/.bashrc, which adds host variables.
		const child = spawn(argv0, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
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

export const redact = (s) =>
	s
		.replace(/(:\/\/[^:@/\s]+:)[^@\s]+@/g, "$1<token>@")
		.replace(/(PROXY_PASSWORD=)\S+/g, "$1<token>")
		.replace(/(proxyauth=[^:\s]+:)[0-9a-f]+/g, "$1<token>");

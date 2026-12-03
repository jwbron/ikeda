// G-0.11: TLS clients through srt 0.0.83's proxy with TLS termination on (linux).
// Every client runs inside one srt session with the P2a environment, once per variant:
//   srt            srt's variables as srt sets them (plus the extras in lib.mjs)
//   none           every srt trust variable unset (the client must fail, or it bypassed termination)
//   only:<VAR>     every trust variable unset except <VAR>, set to srt's trust bundle
//   proxy-upper    only HTTP_PROXY and HTTPS_PROXY left (lower case, ALL_PROXY, GRPC_PROXY unset)
//   proxy-lower    only http_proxy and https_proxy left
//   no-env-proxy   NODE_USE_ENV_PROXY unset (node clients only)
// A run passes when the client exits 0 and the request decider saw at least one terminated request.
// Writes .work/results.json and prints one line per run.
import fs from "node:fs";
import path from "node:path";
import { ALLOW_HOSTS, SRT, makeLayout, p2aEnv, redact, sh, startSrt } from "./lib.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const WORK = path.join(HERE, ".work");
fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(WORK, { recursive: true });
const L = makeLayout(WORK);
const { env, extras } = p2aEnv(L);
const C = path.join(HERE, "clients");
const VENV = path.join(L.sessionTmp, "pyvenv");
const { CA_TRUST_VARS } = await import(`${SRT}/sandbox/sandbox-utils.js`);
const only = process.argv.slice(2);

const clients = {
	curl: `curl -fsS --max-time 30 -o /dev/null -w 'status %{http_code}\\n' https://registry.npmjs.org/left-pad`,
	"git ls-remote": `git ls-remote https://github.com/octocat/Hello-World HEAD`,
	"git clone": `d=$(mktemp -d) && git clone -q --depth 1 https://github.com/octocat/Hello-World "$d/r" && git -C "$d/r" log --oneline -1`,
	"node fetch": `node ${C}/fetch.mjs https://registry.npmjs.org/left-pad`,
	"node https.get": `node ${C}/https.mjs https://registry.npmjs.org/left-pad`,
	// npm and pnpm get a fresh cache per run: npm otherwise answers from a stale cache with exit 0 when
	// TLS fails, and pnpm 12 has no --prefer-online. pnpm 12 reads pnpm_config_store_dir, not PNPM_STORE_DIR,
	// and puts its store-operation locks in XDG_RUNTIME_DIR, else /tmp (read-only in the sandbox), see G-0.12.
	"npm view": `export npm_config_cache=$(mktemp -d) && npm view left-pad@1.3.0 version --no-update-notifier`,
	"pnpm install": `d=$(mktemp -d) && export pnpm_config_store_dir="$d/store" XDG_CACHE_HOME="$d/cache" XDG_RUNTIME_DIR="$d/run" && mkdir -m 700 "$d/run" "$d/p" && cd "$d/p" && printf '{"name":"t","version":"1.0.0","dependencies":{"left-pad":"1.3.0"}}' > package.json && pnpm install --ignore-scripts && ls node_modules`,
	"python urllib": `python3 ${C}/py.py urllib https://pypi.org/simple/six/`,
	"python urllib + certifi": `python3 ${C}/py.py certifi https://pypi.org/simple/six/`,
	"python requests": `python3 ${C}/py.py requests https://pypi.org/simple/six/`,
	// a venv holding requests and certifi from PyPI (installed once, below), so certifi is the real package
	"venv python requests (PyPI certifi)": `${VENV}/bin/python ${C}/py.py requests https://pypi.org/simple/six/`,
	"venv python urllib + PyPI certifi": `${VENV}/bin/python ${C}/py.py certifi https://pypi.org/simple/six/`,
	"pip download": `d=$(mktemp -d) && pip download --no-deps --no-cache-dir --disable-pip-version-check -d "$d" six==1.17.0 && ls "$d"`,
	"uv pip install --target": `d=$(mktemp -d) && uv pip install --no-cache --no-deps --python python3 --target "$d" six==1.17.0 && ls "$d"`,
};
const nodeClients = new Set(["node fetch", "node https.get", "npm view", "pnpm install"]);

const T = CA_TRUST_VARS.join(" ");
const variants = {
	srt: "",
	none: `unset ${T};`,
	...Object.fromEntries(CA_TRUST_VARS.map((v) => [`only:${v}`, `__B="$SSL_CERT_FILE"; unset ${T}; export ${v}="$__B";`])),
	"proxy-upper": "unset http_proxy https_proxy ALL_PROXY all_proxy GRPC_PROXY grpc_proxy;",
	"proxy-lower": "unset HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy GRPC_PROXY grpc_proxy;",
	"no-env-proxy": "unset NODE_USE_ENV_PROXY;",
};

const writable = [WORK];
const srt = await startSrt(L, writable);
const versions = {};
for (const [k, cmd] of Object.entries({
	curl: "curl --version | head -1",
	git: "git --version",
	node: "node --version",
	npm: "npm --version",
	pnpm: "pnpm --version",
	python3: "python3 --version",
	certifi: "python3 -c 'import certifi;print(certifi.__version__, certifi.where())'",
	requests: "python3 -c 'import requests;print(requests.__version__)'",
	pip: "pip --version",
	uv: "uv --version",
	cargo: "command -v cargo || echo 'not installed'",
	go: "command -v go || echo 'not installed'",
})) {
	versions[k] = (await sh("/bin/sh", ["-c", cmd], { env, cwd: WORK })).out.trim();
}
console.log("versions", versions);

async function inSandbox(cmd) {
	srt.reset();
	const wrapped = await srt.SandboxManager.wrapWithSandbox(cmd);
	const t0 = Date.now();
	const r = await sh("/bin/bash", ["-c", wrapped], { env, cwd: WORK });
	srt.SandboxManager.cleanupAfterCommand?.();
	return {
		...r,
		ms: Date.now() - t0,
		decided: srt.log.decided.slice(),
		denied: srt.log.denied.slice(),
	};
}

// The environment the sandboxed command sees (names, and values for the non-secret ones).
const probe = await inSandbox(
	`env | sort | sed -E 's/(PROXY=http:\\/\\/)[^@]*@/\\1<userinfo>@/I'; echo ---; ls -l "$(dirname "$SSL_CERT_FILE")"; grep -c 'BEGIN CERT' "$SSL_CERT_FILE"; echo ---; for f in /tmp/srt-ca-*/ca.key; do head -c 27 "$f" >/dev/null 2>&1 && echo "readable: $f" || echo "not readable: $f"; done`,
);
fs.writeFileSync(path.join(WORK, "sandbox-env.txt"), redact(probe.out));
console.log("sandbox env and trust bundle:\n" + redact(probe.out));

const venv = await inSandbox(
	`python3 -m venv ${VENV} && ${VENV}/bin/pip install -q --disable-pip-version-check requests certifi && ${VENV}/bin/python -c 'import certifi,requests;print("venv certifi", certifi.__version__, certifi.where(), "requests", requests.__version__)'`,
);
console.log(`venv setup exit=${venv.code}: ${redact(venv.out.trim()).split("\n").slice(-2).join(" | ")}`);
versions.venv = redact(venv.out.trim()).split("\n").slice(-1)[0];

const results = [];
for (const [client, cmd] of Object.entries(clients)) {
	if (only.length && !only.includes(client)) continue;
	for (const [variant, prefix] of Object.entries(variants)) {
		if (variant === "no-env-proxy" && !nodeClients.has(client)) continue;
		const r = await inSandbox(`${prefix} ${cmd}`);
		const terminated = r.decided.filter((d) => d.allow).length;
		const pass = r.code === 0 && terminated > 0;
		const hosts = [...new Set(r.decided.map((d) => new URL(d.url).hostname))];
		const row = {
			client,
			variant,
			pass,
			code: r.code,
			ms: r.ms,
			terminated,
			hosts,
			denied: r.denied,
			tail: redact(r.out.trim()).split("\n").slice(-4).join(" | ").slice(-400),
		};
		results.push(row);
		console.log(
			`${pass ? "PASS" : "FAIL"} ${client} [${variant}] exit=${r.code} ${r.ms}ms decided=${terminated} hosts=${hosts.join(",")}${r.denied.length ? ` denied=${r.denied.join(",")}` : ""}${pass ? "" : `\n    ${row.tail}`}`,
		);
	}
}
fs.writeFileSync(path.join(WORK, "results.json"), JSON.stringify({ versions, extras, allow: [...ALLOW_HOSTS], results }, null, 2));
await srt.SandboxManager.reset();
process.exit(0);

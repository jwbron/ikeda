// G-0.12 linux: cache and state redirection. Each fixture command runs under
// `strace -f -y -e trace=%file,...` twice, each time with fresh caches and a fresh fixture copy:
//   baseline  on the host, no srt, HOME set to an empty fake home (so a stray home write lands there
//             and is seen, instead of touching the human's home)
//   srt       inside srt 0.0.83 (lib.mjs session: TLS termination, registries and github.com only),
//             real HOME, writable roots = the fixture, sessionTmp, userCache, userState (and the
//             trace directory, which strace writes outside the traced process)
// Both use the P2a environment from ../g-0.11-tls/lib.mjs. Every write or create outside
// { fixture, sessionTmp, userCache, userState, /dev, /proc } is listed.
// Usage: node run.mjs [baseline|srt ...] [npm|pnpm|pip|uv ...]
import fs from "node:fs";
import path from "node:path";
import { makeLayout, p2aEnv, redact, sh, startSrt } from "../g-0.11-tls/lib.mjs";
import { classify, parseTrace } from "./analyze.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const WORK = path.join(HERE, ".work");
const argv = process.argv.slice(2);
const MODES = ["baseline", "srt", "srt-extra"];
const modes = argv.filter((a) => MODES.includes(a));
const picks = argv.filter((a) => !MODES.includes(a));
// srt-extra: srt plus the variables this gate proposes adding to P2a (see docs/evidence/G-0.12.md)
const proposed = (L) => ({
	pnpm_config_store_dir: path.join(L.userCache, "pnpm-store"),
	XDG_RUNTIME_DIR: path.join(L.userState, "runtime"),
});
// pnpm 12 creates its store-operation lock directory here when XDG_RUNTIME_DIR is unset. The baseline
// run creates it on the host, so it is removed after each mode if this script created it.
const PNPM_LOCKS = `/tmp/pnpm-store-operation-locks-${process.getuid()}`;
const locksExisted = fs.existsSync(PNPM_LOCKS);

const fixtures = {
	npm: {
		files: {
			"package.json": JSON.stringify(
				{ name: "g012-npm", version: "1.0.0", private: true, dependencies: { "left-pad": "1.3.0", "is-number": "7.0.0" } },
				null,
				2,
			),
		},
		cmd: "npm install",
	},
	pnpm: {
		files: {
			"package.json": JSON.stringify(
				{ name: "g012-pnpm", version: "1.0.0", private: true, dependencies: { "left-pad": "1.3.0", "is-number": "7.0.0" } },
				null,
				2,
			),
		},
		cmd: "pnpm install",
	},
	pip: {
		files: { "requirements.txt": "six==1.17.0\n" },
		cmd: "python3 -m venv .venv && .venv/bin/pip install -r requirements.txt",
	},
	uv: {
		files: {
			"pyproject.toml":
				'[project]\nname = "g012-uv"\nversion = "0.1.0"\nrequires-python = ">=3.9"\ndependencies = ["six==1.17.0"]\n',
		},
		cmd: "uv sync",
	},
};
const STRACE = ["strace", "-f", "-y", "-qq", "-e", "trace=%file,chdir,fchdir,clone,clone3,fork,vfork"];
const q = (s) => `'${s.replaceAll("'", `'"'"'`)}'`;

// Print at most 16 lines: entries are grouped by the longest path prefix that keeps the group count at 16 or less.
function collapse(entries) {
	if (entries.length <= 16) return entries.map((w) => `${w.path}  [${w.calls}] ${w.result} x${w.n}`);
	for (let depth = 40; depth >= 2; depth--) {
		const g = new Map();
		for (const w of entries) {
			const parts = w.path.split("/");
			const key = parts.length > depth ? `${parts.slice(0, depth).join("/")}/** ${w.result}` : `${w.path} ${w.result}`;
			const e = g.get(key) ?? { n: 0, paths: 0, calls: new Set() };
			e.n += w.n;
			e.paths++;
			for (const sc of w.calls.split(",")) e.calls.add(sc);
			g.set(key, e);
		}
		if (g.size > 16) continue;
		return [...g].map(([k, e]) => `${k}  [${[...e.calls].join(",")}] ${e.paths} paths, ${e.n} calls`);
	}
	return [];
}

const summary = [];
for (const mode of modes.length ? modes : MODES) {
	const MW = path.join(WORK, mode);
	fs.rmSync(MW, { recursive: true, force: true });
	fs.mkdirSync(MW, { recursive: true });
	const L = makeLayout(MW);
	const fakeHome = path.join(MW, "home");
	fs.mkdirSync(fakeHome);
	const traces = path.join(MW, "traces");
	fs.mkdirSync(traces);
	const fixDirs = {};
	for (const [name, f] of Object.entries(fixtures)) {
		const d = path.join(MW, "fixtures", name);
		fs.mkdirSync(d, { recursive: true });
		for (const [fn, body] of Object.entries(f.files)) fs.writeFileSync(path.join(d, fn), body);
		await sh("git", ["init", "-q", d], { env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
		fixDirs[name] = d;
	}
	const { env } = p2aEnv(L, mode === "baseline" ? { home: fakeHome } : {});
	if (mode === "srt-extra") {
		Object.assign(env, proposed(L));
		fs.mkdirSync(env.XDG_RUNTIME_DIR, { mode: 0o700 });
	}
	let srt = null;
	if (mode !== "baseline") srt = await startSrt(L, [...Object.values(fixDirs), L.sessionTmp, L.userCache, L.userState, traces]);
	for (const [name, f] of Object.entries(fixtures)) {
		if (picks.length && !picks.includes(name)) continue;
		const cwd = fixDirs[name];
		const traceFile = path.join(traces, `${name}.strace`);
		const t0 = Date.now();
		let r;
		if (mode === "baseline") {
			r = await sh(STRACE[0], [...STRACE.slice(1), "-o", traceFile, "/bin/sh", "-c", f.cmd], { env, cwd, timeoutMs: 600000 });
		} else {
			srt.reset();
			const inner = `${STRACE.join(" ")} -o ${q(traceFile)} /bin/sh -c ${q(f.cmd)}`;
			const wrapped = await srt.SandboxManager.wrapWithSandbox(inner);
			r = await sh("/bin/bash", ["-c", wrapped], { env, cwd, timeoutMs: 600000 });
			srt.SandboxManager.cleanupAfterCommand?.();
		}
		const ms = Date.now() - t0;
		const writes = parseTrace(fs.readFileSync(traceFile, "utf8"), cwd);
		const roots = [cwd, L.sessionTmp, L.userCache, L.userState, "/dev", "/proc"];
		const c = classify(writes, roots);
		const top = (dir) =>
			fs.existsSync(dir)
				? fs
						.readdirSync(dir)
						.sort()
						.join(" ")
				: "(absent)";
		const row = {
			mode,
			fixture: name,
			cmd: f.cmd,
			code: r.code,
			ms,
			writesTotal: c.total,
			outsideOk: c.outsideOk,
			outsideFailed: c.outsideFailed,
			userCache: top(L.userCache),
			userState: top(L.userState),
			sessionTmp: top(L.sessionTmp),
			fakeHome: mode === "baseline" ? top(fakeHome) : undefined,
			denied: srt ? srt.log.denied.slice() : undefined,
			hosts: srt ? [...new Set(srt.log.decided.map((d) => new URL(d.url).hostname))] : undefined,
			tail: redact(r.out.trim()).split("\n").slice(-6).join(" | ").slice(-600),
		};
		summary.push(row);
		console.log(`\n### ${mode} ${name}: \`${f.cmd}\` exit=${r.code} ${ms}ms writes=${c.total}`);
		console.log(`output tail: ${row.tail}`);
		console.log(`userCache: ${row.userCache}\nuserState: ${row.userState}\nsessionTmp: ${row.sessionTmp}`);
		if (row.fakeHome !== undefined) console.log(`fake home: ${row.fakeHome}`);
		if (row.hosts) console.log(`decided hosts: ${row.hosts.join(",")} denied: ${row.denied.join(",") || "none"}`);
		console.log(`outside the set, succeeded: ${c.outsideOk.length ? "" : "none"}`);
		for (const line of collapse(c.outsideOk)) console.log(`  ${line}`);
		console.log(`outside the set, failed: ${c.outsideFailed.length ? "" : "none"}`);
		for (const line of collapse(c.outsideFailed)) console.log(`  ${line}`);
	}
	if (srt) await srt.SandboxManager.reset();
	if (!locksExisted && fs.existsSync(PNPM_LOCKS)) {
		console.log(`\n(removing ${PNPM_LOCKS}, created by this run)`);
		fs.rmSync(PNPM_LOCKS, { recursive: true, force: true });
	}
}
fs.writeFileSync(path.join(WORK, `summary-${modes.join("-") || "all"}.json`), JSON.stringify(summary, null, 2));
process.exit(0);

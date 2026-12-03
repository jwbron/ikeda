// G-0.13 spike, linux half: read patterns over the real home, the wrap-time
// asymmetry, absent-path write-deny stubs, and the index fallback.
// Prints counts only for matches in the real home. Paths are printed only for
// fixtures this script creates. Never opens a matched file.
import { spawnSync, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";

const HOME = os.homedir();
const N = Number(process.env.WRAPS ?? 30);
const INDEX_RUNS = Number(process.env.INDEX_RUNS ?? 10);
const EXEMPT_WRAPS = Number(process.env.EXEMPT_WRAPS ?? 5);

export const DENY_PATTERNS = [
	"~/**/.env",
	"~/**/.env.local",
	"~/**/.env.*.local",
	"~/**/*.p12",
	"~/**/*.pfx",
	"~/**/id_rsa*",
	"~/**/id_ed25519*",
	"~/**/*.tfstate",
	"~/**/*.tfstate.backup",
	"~/**/service-account*.json",
];
// Only id_rsa* and id_ed25519* can match an exempt name, so the exemption is
// expressed as six narrow allowRead globs (a broad ~/**/*.example would
// re-expose files inside denied directories such as ~/.ssh).
export const EXEMPT_ALLOW = ["id_rsa", "id_ed25519"].flatMap((b) =>
	["example", "sample", "template"].map((s) => `~/**/${b}*.${s}`),
);

const stats = (xs) => {
	const s = [...xs].sort((a, b) => a - b);
	const q = (p) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
	return { n: s.length, p50: q(0.5).toFixed(1), p95: q(0.95).toFixed(1), max: s[s.length - 1].toFixed(1) };
};

// The index fallback: one walk of home, no symlinks followed, nothing pruned.
const EXEMPT = /\.(example|sample|template)$/;
export function matches(name) {
	if (EXEMPT.test(name)) return false;
	return (
		name === ".env" ||
		name === ".env.local" ||
		(name.startsWith(".env.") && name.endsWith(".local") && name.length > 11) ||
		name.endsWith(".p12") ||
		name.endsWith(".pfx") ||
		name.startsWith("id_rsa") ||
		name.startsWith("id_ed25519") ||
		name.endsWith(".tfstate") ||
		name.endsWith(".tfstate.backup") ||
		(name.startsWith("service-account") && name.endsWith(".json"))
	);
}
export function buildIndex(root) {
	const found = [];
	let entries = 0;
	let unreadable = 0;
	const stack = [root];
	while (stack.length) {
		const dir = stack.pop();
		let list;
		try {
			list = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			unreadable++;
			continue;
		}
		for (const d of list) {
			entries++;
			const p = `${dir}/${d.name}`;
			if (matches(d.name)) found.push(p);
			if (d.isDirectory()) stack.push(p);
		}
	}
	return { found, entries, unreadable };
}

function sh(cmd) {
	const r = spawnSync("bash", ["-c", cmd], { encoding: "utf8" });
	return { code: r.status, out: (r.stdout + r.stderr).trim() };
}

async function timeWraps(label, filesystem, n = N) {
	await SandboxManager.reset();
	await SandboxManager.initialize({ network: { allowedDomains: [], deniedDomains: [] }, filesystem });
	const t = [];
	for (let i = 0; i < n; i++) {
		const a = performance.now();
		await SandboxManager.wrapWithSandbox("true");
		t.push(performance.now() - a);
		SandboxManager.cleanupAfterCommand();
	}
	const s = stats(t);
	console.log(`wrap ${label}: n=${s.n} p50=${s.p50} ms p95=${s.p95} ms max=${s.max} ms`);
	return s;
}

const work = fs.mkdtempSync(path.join(HOME, "ikeda-g013-"));
const repo = path.join(work, "repo");
fs.mkdirSync(repo);
execFileSync("git", ["init", "-q", repo]);
process.chdir(repo); // srt anchors its mandatory-deny rg scan at process.cwd()
const present = path.join(work, "present");
const late = path.join(work, "late");
fs.mkdirSync(present);
fs.mkdirSync(late);
fs.writeFileSync(path.join(present, ".env"), "FIXTURE_PRESENT=1\n");
fs.writeFileSync(path.join(present, "id_rsa.example"), "FIXTURE_EXEMPT=1\n");
console.log(`host: ${os.release()} node ${process.version} home entries via fixture dir ${work}`);

const results = {};
try {
	// Timing, 30 wraps each.
	results.baseline = await timeWraps("baseline (no denyRead)", { denyRead: [], allowWrite: [repo], denyWrite: [] });
	results.patterns = await timeWraps("10 deny patterns", { denyRead: DENY_PATTERNS, allowWrite: [repo], denyWrite: [] });
	results.patternsExempt = await timeWraps("10 deny patterns + 6 exempt allowRead globs", {
		denyRead: DENY_PATTERNS,
		allowRead: EXEMPT_ALLOW,
		allowWrite: [repo],
		denyWrite: [],
	}, EXEMPT_WRAPS);

	// Index fallback: build cost, then the wrap with concrete paths.
	const it = [];
	let idx;
	for (let i = 0; i < INDEX_RUNS; i++) {
		const a = performance.now();
		idx = buildIndex(HOME);
		it.push(performance.now() - a);
	}
	const is = stats(it);
	console.log(
		`index build: n=${is.n} p50=${is.p50} ms p95=${is.p95} ms max=${is.max} ms, entries=${idx.entries}, unreadable dirs=${idx.unreadable}, matches=${idx.found.length} (paths not printed)`,
	);
	results.index = { ...is, entries: idx.entries, matches: idx.found.length };
	results.concrete = await timeWraps(`${idx.found.length} concrete paths from the index`, {
		denyRead: idx.found,
		allowWrite: [repo],
		denyWrite: [],
	});

	// Asymmetry: a .env present at wrap time versus one created after the wrap.
	await SandboxManager.reset();
	await SandboxManager.initialize({
		network: { allowedDomains: [], deniedDomains: [] },
		filesystem: { denyRead: DENY_PATTERNS, allowRead: EXEMPT_ALLOW, allowWrite: [repo], denyWrite: [] },
	});
	const cmd = [
		`cat ${present}/.env && echo PRESENT_READABLE || echo PRESENT_DENIED`,
		`cat ${present}/id_rsa.example && echo EXEMPT_READABLE || echo EXEMPT_DENIED`,
		`cat ${late}/.env && echo LATE_READABLE || echo LATE_DENIED`,
		`echo FIXTURE_INSIDE=1 > ${repo}/.env; cat ${repo}/.env && echo INSIDE_CREATED_READABLE || echo INSIDE_CREATED_DENIED`,
	].join("; ");
	const wrapped = await SandboxManager.wrapWithSandbox(cmd);
	fs.writeFileSync(path.join(late, ".env"), "FIXTURE_LATE=1\n"); // after the wrap, before the command
	const r = sh(wrapped);
	SandboxManager.cleanupAfterCommand();
	console.log(`asymmetry run (exit ${r.code}):\n${r.out.replace(/^/gm, "  ")}`);
	results.asymmetry = r.out;

	// Absent-path write deny at a repository root, and srt's stub.
	await SandboxManager.reset();
	await SandboxManager.initialize({
		network: { allowedDomains: [], deniedDomains: [] },
		filesystem: { denyRead: [], allowWrite: [repo], denyWrite: [path.join(repo, ".envrc"), path.join(repo, ".pi")] },
	});
	const stubTargets = [".envrc", ".pi"].map((n) => path.join(repo, n));
	const before = stubTargets.map((p) => fs.existsSync(p));
	const w2 = await SandboxManager.wrapWithSandbox(
		`echo x > ${repo}/.envrc && echo ENVRC_WRITTEN || echo ENVRC_DENIED; mkdir -p ${repo}/.pi/extensions && echo PI_CREATED || echo PI_DENIED; echo ok > ${repo}/other && echo OTHER_WRITTEN`,
	);
	const afterWrap = stubTargets.map((p) => fs.existsSync(p));
	const r2 = sh(w2);
	const duringHost = stubTargets.map((p) => {
		try {
			const s = fs.lstatSync(p);
			return s.isDirectory() ? "dir" : `file size ${s.size}`;
		} catch {
			return "absent";
		}
	});
	SandboxManager.cleanupAfterCommand();
	const afterCleanup = stubTargets.map((p) => fs.existsSync(p));
	console.log(`stub run (exit ${r2.code}):\n${r2.out.replace(/^/gm, "  ")}`);
	console.log(`  host before wrap: ${JSON.stringify(before)}  after wrap: ${JSON.stringify(afterWrap)}`);
	console.log(`  host after command, before cleanupAfterCommand: ${JSON.stringify(duringHost)}`);
	console.log(`  host after cleanupAfterCommand: ${JSON.stringify(afterCleanup)} (exists?) for ${stubTargets.join(", ")}`);
	console.log(`  git status --porcelain after cleanup: ${JSON.stringify(sh(`git -C ${repo} status --porcelain`).out)}`);
	results.stub = { before, afterWrap, duringHost, afterCleanup, out: r2.out };
} finally {
	await SandboxManager.reset();
	fs.rmSync(work, { recursive: true, force: true });
	fs.writeFileSync(
		new URL("./.work-results.json", import.meta.url),
		`${JSON.stringify(results, null, 2)}\n`,
	);
}

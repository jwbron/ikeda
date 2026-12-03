// G-0.9 spike: after a wrapped command returns (or is aborted), no process it started survives.
// Run from /home/jwies/repos/ikeda/spikes: PI_OFFLINE=1 node g-0.9-cleanup/spike.ts
// VARIANT selects what is stripped from srt's bwrap invocation to find which mechanism does the work:
//   srt (default), no-dwp, no-pidns, no-pidns-no-seccomp, none (no pidns, no seccomp, no die-with-parent)
// RUNS (default 100) and BATCH (default 10) set the run count and how many run at once.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { createLocalBashOperations } from "@earendil-works/pi-coding-agent";

const VARIANT = process.env.VARIANT ?? "srt";
const RUNS = Number(process.env.RUNS ?? 100);
const BATCH = Number(process.env.BATCH ?? 10);
const PATHS = (process.env.PATHS ?? "return,abort").split(",");
const base = mkdtempSync(join(tmpdir(), "ikeda-g09-"));
const TOKEN = `ikedag09${process.pid}`;
const KINDS = ["setsid", "setsidf", "double", "envi", "nohup", "disown", "holdout"];

const noSeccomp = VARIANT === "no-pidns-no-seccomp" || VARIANT === "none";
const config = {
	network: { allowedDomains: [], deniedDomains: [], allowAllUnixSockets: noSeccomp },
	filesystem: { denyRead: [], allowWrite: [base], denyWrite: [] },
} as unknown as SandboxRuntimeConfig;

// Each kind of escapee sleeps 2 s and then writes a marker. $0 of each shell carries TOKEN so the host can find it.
function command(dir: string, run: string, tail: string): string {
	const w = (k: string) => `echo up > ${dir}/${k}.start; sleep 2; echo alive > ${dir}/${k}`;
	const t = `${TOKEN}-${run}`;
	return [
		`( setsid sh -c '${w("setsid")}' ${t}-setsid >/dev/null 2>&1 & )`,
		`setsid -f sh -c '${w("setsidf")}' ${t}-setsidf >/dev/null 2>&1`,
		`( ( sh -c '${w("double")}' ${t}-double >/dev/null 2>&1 & ) & )`,
		`env -i /bin/sh -c '${w("envi")}' ${t}-envi >/dev/null 2>&1 &`,
		`nohup sh -c 'trap "" HUP TERM; ${w("nohup")}' ${t}-nohup >/dev/null 2>&1 &`,
		`sh -c '${w("disown")}' ${t}-disown >/dev/null 2>&1 & disown`,
		// keeps the inherited stdout open, to check pi's exec still returns
		`sh -c '${w("holdout")}' ${t}-holdout &`,
		// wait (up to 2 s) until every escapee has started, so a clean run means they were killed, not never started
		`i=0; while [ "$(ls ${dir} | grep -c start)" -lt 7 ] && [ $i -lt 200 ]; do sleep 0.01; i=$((i+1)); done`,
		"echo started",
		tail,
	].join("\n");
}

function strip(wrapped: string): string {
	let w = wrapped;
	if (VARIANT === "no-dwp" || VARIANT === "none") w = w.replace(" --die-with-parent ", " ");
	if (VARIANT.startsWith("no-pidns") || VARIANT === "none") w = w.replace(" --unshare-pid ", " ");
	return w;
}

function hostSurvivors(): string[] {
	try {
		return execFileSync("pgrep", ["-a", "-f", TOKEN], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
	} catch {
		return [];
	}
}

const ops = createLocalBashOperations();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Result = { run: string; path: string; exit: string; returnMs: number; survivorsAtReturn: number; markers: string[]; survivorsAt3s: number };

async function one(run: string, path: string): Promise<Result> {
	const dir = join(base, run);
	mkdirSync(dir);
	const tail = path === "abort" ? "sleep 30" : "true";
	const wrapped = strip(await SandboxManager.wrapWithSandbox(command(dir, run, tail), undefined, undefined, undefined, { commandId: run }));
	const ac = new AbortController();
	const t0 = performance.now();
	let exit = "";
	if (path === "abort") setTimeout(() => ac.abort(), 400);
	try {
		const r = await ops.exec(wrapped, base, { onData: () => {}, signal: ac.signal, env: { ...process.env } });
		exit = String(r.exitCode);
	} catch (e) {
		exit = (e as Error).message;
	} finally {
		SandboxManager.cleanupAfterCommand();
	}
	const returnMs = performance.now() - t0;
	const atReturn = hostSurvivors().filter((l) => l.includes(`-${run}-`));
	const survivorsAtReturn = atReturn.length;
	if (process.env.DEBUG && atReturn.length) console.log(`DEBUG ${run} at return: ${atReturn.map((l) => l.slice(0, 160)).join(" || ")}`);
	return { run, path, exit, returnMs, survivorsAtReturn, markers: [], survivorsAt3s: 0 };
}

async function main() {
	await SandboxManager.initialize(config);
	const deps = SandboxManager.checkDependencies();
	console.log(`variant=${VARIANT} runs=${RUNS} batch=${BATCH} deps=${JSON.stringify(deps)}`);
	const sample = strip(await SandboxManager.wrapWithSandbox("true"));
	SandboxManager.cleanupAfterCommand();
	console.log(
		`wrapped has: die-with-parent=${sample.includes("--die-with-parent")} unshare-pid=${sample.includes("--unshare-pid")} new-session=${sample.includes("--new-session")} apply-seccomp=${sample.includes("apply-seccomp")} unshare-net=${sample.includes("--unshare-net")}`,
	);

	// positive control: the same command unwrapped leaves survivors that write markers
	if (process.env.CONTROL !== "0") {
		const dir = join(base, "control");
		mkdirSync(dir);
		await ops.exec(command(dir, "control", "true"), base, { onData: () => {}, env: { ...process.env } });
		const atReturn = hostSurvivors().length;
		await sleep(3000);
		console.log(`control (unwrapped): survivors at return ${atReturn}, files after 3 s: ${readdirSync(dir).sort().join(",")}`);
	}

	for (const path of PATHS) {
		const results: Result[] = [];
		for (let b = 0; b < RUNS; b += BATCH) {
			const batch = await Promise.all(
				Array.from({ length: Math.min(BATCH, RUNS - b) }, (_, i) => one(`${path}${b + i}`, path)),
			);
			await sleep(3000);
			const left = hostSurvivors();
			for (const r of batch) {
				r.markers = readdirSync(join(base, r.run)).sort();
				r.survivorsAt3s = left.filter((l) => l.includes(`-${r.run}-`)).length;
			}
			results.push(...batch);
		}
		const started = (r: Result) => KINDS.every((k) => r.markers.includes(`${k}.start`));
		const late = (r: Result) => r.markers.filter((m) => !m.endsWith(".start"));
		const allStarted = results.filter(started).length;
		const clean = results.filter((r) => started(r) && late(r).length === 0 && r.survivorsAt3s === 0 && r.survivorsAtReturn === 0);
		const kinds = new Map<string, number>();
		for (const r of results) for (const m of late(r)) kinds.set(m, (kinds.get(m) ?? 0) + 1);
		const rms = results.map((r) => r.returnMs).sort((a, b) => a - b);
		const exits = [...new Set(results.map((r) => r.exit))].join("|");
		console.log(
			`path=${path}: clean ${clean.length}/${results.length}, all 7 escapees started in ${allStarted}/${results.length}, survivors at return ${results.reduce((a, r) => a + r.survivorsAtReturn, 0)}, markers by kind ${JSON.stringify(Object.fromEntries(kinds))}, exits ${exits}, return ms median ${rms[Math.floor(rms.length / 2)].toFixed(0)} max ${rms[rms.length - 1].toFixed(0)}`,
		);
	}

	// leave nothing behind
	const left = hostSurvivors();
	if (process.env.DEBUG && left.length) {
		const pids = left.map((l) => l.split(" ")[0]);
		console.log(execFileSync("ps", ["-o", "pid,ppid,stat,etimes,comm", "-p", pids.join(",")], { encoding: "utf8" }));
		for (const p of pids) {
			try {
				console.log(`pid ${p} pidns ${execFileSync("readlink", [`/proc/${p}/ns/pid`], { encoding: "utf8" }).trim()} children: ${execFileSync("sh", ["-c", `for c in $(cat /proc/${p}/task/*/children); do echo "$c $(cat /proc/$c/comm) ns=$(readlink /proc/$c/ns/pid) kids=$(cat /proc/$c/task/*/children)"; done`], { encoding: "utf8" }).trim()}`);
			} catch {}
		}
	}
	if (left.length) execFileSync("pkill", ["-KILL", "-f", TOKEN]);
	console.log(`leftover processes killed at end: ${left.length}`);
	await SandboxManager.reset();
	rmSync(base, { recursive: true, force: true });
	console.log(`base removed: ${!existsSync(base)}`);
}

main().catch((e) => {
	console.error(e);
	try {
		execFileSync("pkill", ["-KILL", "-f", TOKEN]);
	} catch {}
	process.exit(1);
});

// G-0.8 spike, latency.
//
// Part 1: a 10 KB file read through the worker, READS times in a row, timed on
// the host from request write to parsed answer. Gate: median under 5 ms, p99
// under 30 ms. pi's own read, called in process, is timed for reference.
// Part 2: grep for a literal and find by name over a large repository (read
// only, REPO env, default /home/jwies/repos/egg), through pi's own tools on the
// host and through the worker, alternating, ROUNDS times each. Gate: worker
// median within 1.5 times pi's median.
// POOL=4 runs part 1 with 4 workers and 4 requests in flight (the fallback).
//
// Run from spikes/: node g-0.8-file-worker/latency.ts

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { Worker, credentialDenyList } from "./client.ts";

const READS = Number(process.env.READS ?? 2000);
const ROUNDS = Number(process.env.ROUNDS ?? 15);
const BIG = process.env.REPO ?? "/home/jwies/repos/egg";
const POOL = Number(process.env.POOL ?? 0);

const base = fs.mkdtempSync(path.join(process.env.G08_TMP ?? os.tmpdir(), "g08-lat-"));
const repo = path.join(base, "repo");
const agentDir = path.join(base, "agent");
const wtmp = path.join(base, "worker-tmp");
for (const d of [repo, agentDir, wtmp]) fs.mkdirSync(d, { recursive: true });
process.env.PI_OFFLINE = "1";
process.env.PI_CODING_AGENT_DIR = agentDir;
const pi = await import("@earendil-works/pi-coding-agent");

// 10 KB text file, 200 lines of 50 bytes
const tenK = Array.from({ length: 200 }, (_, i) => `${String(i).padStart(4, "0")} ${"z".repeat(44)}`).join("\n") + "\n";
fs.mkdirSync(path.join(repo, "src/a/b"), { recursive: true });
fs.writeFileSync(path.join(repo, "src/a/b/ten-k.txt"), tenK);
console.log(`10 KB file: ${fs.statSync(path.join(repo, "src/a/b/ten-k.txt")).size} bytes`);

function pct(xs: number[], p: number): number {
	const s = [...xs].sort((a, b) => a - b);
	return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] as number;
}
const fmt = (ms: number) => `${ms.toFixed(2)} ms`;

const spec = {
	readRoots: [repo, wtmp, BIG],
	writeRoots: [repo, wtmp],
	allowWrite: [repo, wtmp],
	denyRead: credentialDenyList(),
	agentDir,
};

const tStart = performance.now();
const w = await Worker.start(spec);
console.log(`worker start (srt wrap, node, pi import): ${fmt(performance.now() - tStart)}`);

// Part 1
for (let i = 0; i < 50; i++) await w.call("read", { path: "src/a/b/ten-k.txt" }, repo); // warm up
const lat: number[] = [];
for (let i = 0; i < READS; i++) {
	const t = performance.now();
	const r = await w.call("read", { path: "src/a/b/ten-k.txt" }, repo);
	lat.push(performance.now() - t);
	if (!r.ok) throw new Error(r.error);
}
const piRead = pi.createReadToolDefinition(repo);
const piLat: number[] = [];
for (let i = 0; i < READS; i++) {
	const t = performance.now();
	await piRead.execute("x", { path: "src/a/b/ten-k.txt" }, undefined, undefined, { cwd: repo } as never);
	piLat.push(performance.now() - t);
}
const med = pct(lat, 50);
const p99 = pct(lat, 99);
console.log(`10 KB read through the worker, ${READS} reads: median ${fmt(med)}, p90 ${fmt(pct(lat, 90))}, p99 ${fmt(p99)}, max ${fmt(Math.max(...lat))}`);
console.log(`10 KB read, pi's own tool in process (reference): median ${fmt(pct(piLat, 50))}, p99 ${fmt(pct(piLat, 99))}`);
const readPass = med < 5 && p99 < 30;
console.log(`read gate (median < 5 ms, p99 < 30 ms): ${readPass ? "PASS" : "FAIL"}`);

// Parallel burst on one worker: 8 reads in flight at once, as a turn with
// parallel tool calls would send.
const burst: number[] = [];
for (let i = 0; i < READS / 8; i++) {
	const t = performance.now();
	await Promise.all(Array.from({ length: 8 }, () => w.call("read", { path: "src/a/b/ten-k.txt" }, repo)));
	burst.push(performance.now() - t);
}
console.log(`8 parallel reads on one worker (time for all 8), ${READS / 8} bursts: median ${fmt(pct(burst, 50))}, p99 ${fmt(pct(burst, 99))}`);

// Part 2
if (fs.existsSync(BIG)) {
	const tasks: { name: string; tool: "grep" | "find"; params: Record<string, unknown> }[] = [
		{ name: "grep literal, common (stops at the 100-match limit)", tool: "grep", params: { pattern: "import", literal: true } },
		{ name: "grep literal, absent (full scan)", tool: "grep", params: { pattern: "ikeda-g08-absent-literal", literal: true } },
		{ name: "find by name, README.md", tool: "find", params: { pattern: "README.md" } },
		{ name: "find by name, *.md", tool: "find", params: { pattern: "*.md" } },
	];
	let allWithin = true;
	console.log(`\nover ${BIG} (read only), ${ROUNDS} rounds each, alternating pi and worker:`);
	for (const t of tasks) {
		const make = t.tool === "grep" ? pi.createGrepToolDefinition : pi.createFindToolDefinition;
		const def = make(BIG);
		const a: number[] = [];
		const b: number[] = [];
		let piText = "";
		let wText = "";
		for (let i = 0; i < ROUNDS + 2; i++) {
			let t0 = performance.now();
			const pr = await def.execute("x", structuredClone(t.params) as never, undefined, undefined, { cwd: BIG } as never);
			const pa = performance.now() - t0;
			t0 = performance.now();
			const wr = await w.call(t.tool, t.params, BIG);
			const wb = performance.now() - t0;
			if (!wr.ok) throw new Error(wr.error);
			if (i >= 2) {
				a.push(pa);
				b.push(wb);
			}
			piText = JSON.stringify(pr.content);
			wText = JSON.stringify(wr.content);
		}
		const ratio = pct(b, 50) / pct(a, 50);
		const sameSet =
			JSON.stringify(JSON.parse(piText)[0].text.split("\n").sort()) === JSON.stringify(JSON.parse(wText)[0].text.split("\n").sort());
		if (ratio > 1.5) allWithin = false;
		console.log(
			`  ${t.name}: pi median ${fmt(pct(a, 50))}, worker median ${fmt(pct(b, 50))}, ratio ${ratio.toFixed(2)}, worker p90 ${fmt(pct(b, 90))}; output lines ${JSON.parse(wText)[0].text.split("\n").length}, same line set as pi: ${sameSet}${t.params.pattern === "import" ? " (expected to vary: which 100 matches rg reaches first depends on its parallel walk)" : ""}`,
		);
	}
	console.log(`grep and find gate (within 1.5 times pi): ${allWithin ? "PASS" : "FAIL"}`);
} else {
	console.log(`${BIG} not found, part 2 skipped`);
}
await w.stop();

if (POOL > 0) {
	const ws = await Promise.all(Array.from({ length: POOL }, () => Worker.start(spec)));
	const pl: number[] = [];
	let k = 0;
	const t0 = performance.now();
	await Promise.all(
		ws.map(async (wk) => {
			for (let i = 0; i < READS / POOL; i++) {
				const t = performance.now();
				await wk.call("read", { path: "src/a/b/ten-k.txt" }, repo);
				pl.push(performance.now() - t);
				k++;
			}
		}),
	);
	console.log(`pool of ${POOL}, ${k} reads with ${POOL} in flight: median ${fmt(pct(pl, 50))}, p99 ${fmt(pct(pl, 99))}, wall ${fmt(performance.now() - t0)}`);
	for (const wk of ws) await wk.stop();
}

await SandboxManager.reset();
fs.rmSync(base, { recursive: true, force: true });

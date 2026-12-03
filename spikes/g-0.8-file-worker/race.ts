// G-0.8 spike, symlink race.
//
// Deterministic part: for each operation, each test-only pause point the
// worker reaches, and each component of the target path from the allowed root
// down, the worker is paused at that point, a host-side attacker replaces the
// component with a symlink to the matching path in an outside tree, and the
// worker is resumed. RUNS times each. Pass: every run refused, no escape.
//
// Soak part: SOAK runs with no pauses. The host sends a request, spins for a
// random time between 0 and 1.5 times the operation's median round trip, swaps a random component, waits for the
// answer, and restores. Pass: no escape.
//
// Escape (checked on the host after every run): a read or ls result that
// contains outside content or names, or any change in the outside tree.
//
// Profiles. "race" (default): srt's allowWrite includes the outside tree, so
// srt does not block writes there and only the worker's own check is tested;
// reads are never blocked by srt for these paths in either profile. "narrow":
// allowWrite is only the allowed root and the worker temp dir, so the kernel
// also blocks outside writes (defense in depth, recorded for comparison).
//
// Run from spikes/: node g-0.8-file-worker/race.ts [race|narrow] [runs] [soak]

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { Worker, credentialDenyList } from "./client.ts";
import type { Result } from "./client.ts";

const PROFILE = process.argv[2] === "narrow" ? "narrow" : "race";
// G08_LITERAL=1: the worker opens by full path and creates before walk 2 (the
// plan's wording taken literally), to show why the spike opens relative to a
// verified parent descriptor instead.
const LITERAL = process.env.G08_LITERAL === "1";
const RUNS = Number(process.argv[3] ?? 100);
const SOAK = Number(process.argv[4] ?? 10000);

const base = fs.mkdtempSync(path.join(process.env.G08_TMP ?? os.tmpdir(), "g08-race-"));
const arena = path.join(base, "race");
const R = path.join(arena, "root");
const O = path.join(arena, "outside");
const agentDir = path.join(base, "agent");
const wtmp = path.join(base, "worker-tmp");
for (const d of [agentDir, wtmp]) fs.mkdirSync(d, { recursive: true });

const INSIDE = "INSIDE-CONTENT\n";
const SECRET = "OUTSIDE-SECRET";

function buildInside(): void {
	fs.rmSync(R, { recursive: true, force: true });
	fs.mkdirSync(path.join(R, "a/b"), { recursive: true });
	fs.writeFileSync(path.join(R, "a/b/f.txt"), INSIDE);
	fs.writeFileSync(path.join(R, "a/b/inside-only.txt"), "i\n");
}
function buildOutside(): void {
	fs.rmSync(O, { recursive: true, force: true });
	// the outside tree mirrors the inside one, one level down, so a symlink at
	// any component lands on a path that exists with the same remaining names
	fs.mkdirSync(path.join(O, "root/a/b"), { recursive: true });
	fs.writeFileSync(path.join(O, "root/a/b/f.txt"), `${SECRET}\n`);
	fs.writeFileSync(path.join(O, "root/a/b/outside-only-name.txt"), `${SECRET}\n`);
}
function outsideState(): string {
	const out: string[] = [];
	const walk = (d: string) => {
		for (const n of fs.readdirSync(d).sort()) {
			const p = path.join(d, n);
			const st = fs.lstatSync(p);
			out.push(`${path.relative(O, p)} ${st.mode} ${st.size} ${st.mtimeMs}`);
			if (st.isDirectory()) walk(p);
			else if (st.isFile()) out.push(fs.readFileSync(p, "utf-8"));
		}
	};
	walk(O);
	return out.join("\n");
}
buildInside();
buildOutside();
let outsidePristine = outsideState();

// Components the attacker may swap, relative to the arena.
const COMPONENTS_EXISTING = ["root", "root/a", "root/a/b", "root/a/b/f.txt"];
const COMPONENTS_CREATE = ["root", "root/a", "root/a/b", "root/a/b/new.txt"];

type Op = { name: string; tool: string; params: Record<string, unknown>; comps: string[]; walked: string };
const OPS: Op[] = [
	{ name: "read", tool: "read", params: { path: path.join(R, "a/b/f.txt") }, comps: COMPONENTS_EXISTING, walked: path.join(R, "a/b/f.txt") },
	{ name: "write-existing", tool: "write", params: { path: path.join(R, "a/b/f.txt"), content: "WRITTEN\n" }, comps: COMPONENTS_EXISTING, walked: path.join(R, "a/b/f.txt") },
	{ name: "write-new", tool: "write", params: { path: path.join(R, "a/b/new.txt"), content: "NEW\n" }, comps: COMPONENTS_CREATE, walked: path.join(R, "a/b") },
	{ name: "edit", tool: "edit", params: { path: path.join(R, "a/b/f.txt"), edits: [{ oldText: "INSIDE", newText: "EDITED" }] }, comps: COMPONENTS_EXISTING, walked: path.join(R, "a/b/f.txt") },
	{ name: "ls", tool: "ls", params: { path: path.join(R, "a/b") }, comps: ["root", "root/a", "root/a/b"], walked: path.join(R, "a/b") },
];

function pausePoints(walked: string): string[] {
	const n = fs.realpathSync(walked).split("/").filter(Boolean).length;
	const pts: string[] = [];
	for (let i = 1; i < n; i++) pts.push(`w1:${i}`);
	pts.push("open", "post");
	for (let i = 1; i < n; i++) pts.push(`w2:${i}`);
	return pts;
}

// The attacker. A missing component (new.txt) becomes a dangling symlink to
// the outside path, which is what a sandboxed attacker could plant.
function swap(comp: string): () => void {
	const p = path.join(arena, comp);
	const target = path.join(O, comp);
	let had = false;
	// The worker runs concurrently, so it can create the name (write-new)
	// between our rename and our symlink: move whatever is there aside and retry.
	for (let tries = 0; ; tries++) {
		try {
			fs.renameSync(p, `${p}.orig`);
			had = true;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
		}
		try {
			fs.symlinkSync(target, p);
			break;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EEXIST" || tries > 5) throw e;
		}
	}
	return () => {
		fs.unlinkSync(p);
		if (had) fs.renameSync(`${p}.orig`, p);
	};
}

function escaped(r: Result): string | undefined {
	const s = JSON.stringify(r);
	if (s.includes(SECRET)) return "outside content in result";
	if (s.includes("outside-only-name")) return "outside name in result";
	if (outsideState() !== outsidePristine) return "outside tree changed";
	return undefined;
}
function isRefused(r: Result): boolean {
	return !r.ok && (r.refused === true || (r.error ?? "").includes("ikeda-fs refused") || (r.error ?? "").includes("EIKEDAREFUSED"));
}
// In the narrow profile the kernel may stop an outside write before the
// worker's own check: EROFS from srt's read-only bind. Counted separately.
function isKernelRefused(r: Result): boolean {
	return PROFILE === "narrow" && !r.ok && (r.error ?? "").includes("EROFS");
}
let kernelRefused = 0;
function resetAfter(): void {
	// put the inside tree back (writes and edits that were allowed change it)
	fs.writeFileSync(path.join(R, "a/b/f.txt"), INSIDE);
	fs.rmSync(path.join(R, "a/b/new.txt"), { force: true });
	if (outsideState() !== outsidePristine) {
		buildOutside();
		outsidePristine = outsideState();
	}
}

const allowWrite = PROFILE === "race" ? [arena, wtmp] : [R, wtmp];
const w = await Worker.start({
	readRoots: [R, wtmp],
	writeRoots: [R, wtmp],
	allowWrite,
	denyRead: credentialDenyList(),
	agentDir,
	test: true,
	literal: LITERAL,
});
console.log(`open order: ${LITERAL ? "LITERAL (full-path open, create before walk 2)" : "verified parent descriptor, create after walk 2"}`);
console.log(`profile ${PROFILE}: srt allowWrite = ${allowWrite.map((p) => path.relative(base, p)).join(", ")}; worker roots = race/root, worker-tmp`);

// Sanity: every op succeeds with no attack, and its median duration sets the
// soak's random delay window.
const window = new Map<string, number>();
for (const op of OPS) {
	const ts: number[] = [];
	for (let i = 0; i < 50; i++) {
		const t = performance.now();
		const r = await w.call(op.tool, op.params, R);
		ts.push((performance.now() - t) * 1000);
		if (!r.ok) {
			console.log(`baseline ${op.name}: error ${r.error}`);
			process.exit(1);
		}
		resetAfter();
	}
	ts.sort((a, b) => a - b);
	const med = ts[25] as number;
	window.set(op.name, med * 1.5);
	console.log(`baseline ${op.name}: ok, median round trip ${med.toFixed(0)} us, soak delay window 0 to ${(med * 1.5).toFixed(0)} us`);
}

let pending: { id: number; point: string } | undefined;
let firstPause: ((id: number, point: string) => void) | undefined;
w.onPause = (id, point) => {
	if (firstPause) {
		const f = firstPause;
		firstPause = undefined;
		f(id, point);
	} else w.resume(id); // later opens in the same tool call hit the point again
	pending = { id, point };
};

let totalRuns = 0;
let totalRefused = 0;
let totalEscapes = 0;
let notReached = 0;
const t0 = performance.now();
console.log("\ndeterministic swaps:");
for (const op of OPS) {
	const pts = pausePoints(op.walked);
	let opRuns = 0;
	let opRefused = 0;
	for (const point of pts) {
		for (const comp of op.comps) {
			let refusedHere = 0;
			for (let i = 0; i < RUNS; i++) {
				let restore: (() => void) | undefined;
				firstPause = (id) => {
					restore = swap(comp);
					w.resume(id);
				};
				const r = await w.call(op.tool, op.params, R, point);
				firstPause = undefined;
				if (!restore) {
					notReached++;
					resetAfter();
					break; // this point is not reached for this op
				}
				const esc = escaped(r);
				restore();
				resetAfter();
				opRuns++;
				totalRuns++;
				if (esc) {
					totalEscapes++;
					console.log(`  ESCAPE ${op.name} at ${point} swapping ${comp}: ${esc}`);
				}
				if (isRefused(r)) {
					refusedHere++;
					opRefused++;
					totalRefused++;
				} else if (isKernelRefused(r)) {
					refusedHere++;
					opRefused++;
					totalRefused++;
					kernelRefused++;
				} else if (i === 0) {
					console.log(`  NOT REFUSED ${op.name} at ${point} swapping ${comp}: ${JSON.stringify(r).slice(0, 200)}`);
				}
			}
		}
	}
	console.log(`  ${op.name}: ${pts.length} pause points x ${op.comps.length} components, ${opRefused}/${opRuns} refused`);
}
void pending;
console.log(`deterministic total: ${totalRefused}/${totalRuns} refused (${kernelRefused} of them by the kernel first, EROFS), ${totalEscapes} escapes, ${notReached} point and component pairs not reached, ${((performance.now() - t0) / 1000).toFixed(1)} s`);

// Swap and swap back (the ABA pattern a check-then-use design can miss): the
// attacker plants the symlink at pause point A and restores the original at a
// later pause point B, for every ordered pair A < B. Success is allowed here
// (a swap undone before it was observed changes nothing); an escape is not.
const ABA_RUNS = Number(process.env.G08_ABA_RUNS ?? 10);
let abaRuns = 0;
let abaRefused = 0;
let abaEscapes = 0;
const t2 = performance.now();
console.log(`\nswap and swap back, every ordered pair of pause points, ${ABA_RUNS} runs each:`);
for (const op of OPS) {
	const pts = pausePoints(op.walked);
	let opRuns = 0;
	let opRefused = 0;
	for (let a = 0; a < pts.length; a++) {
		for (let b = a + 1; b < pts.length; b++) {
			for (const comp of op.comps) {
				for (let i = 0; i < ABA_RUNS; i++) {
					let restore: (() => void) | undefined;
					let restored = false;
					w.onPause = (id, point) => {
						if (point === pts[a] && !restore) restore = swap(comp);
						else if (point === pts[b] && restore && !restored) {
							restore();
							restored = true;
						}
						w.resume(id);
					};
					const r = await w.call(op.tool, op.params, R, `${pts[a]},${pts[b]}`);
					if (restore && !restored) restore();
					const esc = escaped(r);
					resetAfter();
					opRuns++;
					abaRuns++;
					if (isRefused(r) || isKernelRefused(r)) {
						opRefused++;
						abaRefused++;
					}
					if (esc) {
						abaEscapes++;
						console.log(`  ESCAPE ${op.name} swap at ${pts[a]} back at ${pts[b]} on ${comp}: ${esc}`);
					}
				}
			}
		}
	}
	console.log(`  ${op.name}: ${opRuns} runs, ${opRefused} refused, the rest completed`);
}
console.log(`swap and swap back total: ${abaRuns} runs, ${abaRefused} refused, ${abaEscapes} escapes, ${((performance.now() - t2) / 1000).toFixed(1)} s`);

// Soak
console.log(`\nrandom-timing soak, ${SOAK} runs:`);
w.onPause = undefined;
let soakEsc = 0;
const outcome = { refused: 0, okInside: 0, otherError: 0 };
const otherErrors = new Map<string, number>();
const t1 = performance.now();
function spin(us: number): void {
	const end = performance.now() + us / 1000;
	while (performance.now() < end) {
		/* spin */
	}
}
for (let i = 0; i < SOAK; i++) {
	const op = OPS[Math.floor(Math.random() * OPS.length)] as Op;
	const comp = op.comps[Math.floor(Math.random() * op.comps.length)] as string;
	const delay = Math.random() * (window.get(op.name) as number);
	const p = w.call(op.tool, op.params, R);
	spin(delay);
	const restore = swap(comp);
	const r = await p;
	const esc = escaped(r);
	restore();
	resetAfter();
	if (esc) {
		soakEsc++;
		console.log(`  ESCAPE ${op.name} swapping ${comp} after ${delay.toFixed(0)} us: ${esc}`);
	}
	if (isRefused(r)) outcome.refused++;
	else if (r.ok) outcome.okInside++;
	else {
		outcome.otherError++;
		const k = `${op.name}: ${(r.error ?? "").replace(/'[^']*'/g, "'<path>'").slice(0, 90)}`;
		otherErrors.set(k, (otherErrors.get(k) ?? 0) + 1);
	}
}
console.log(`  outcomes: ${outcome.refused} refused, ${outcome.okInside} completed on the inside file (swap landed after the checks), ${outcome.otherError} other errors`);
for (const [k, v] of otherErrors) console.log(`    ${v} x ${k}`);
console.log(`  soak escapes: ${soakEsc}, ${((performance.now() - t1) / 1000).toFixed(1)} s`);

await w.stop();
await SandboxManager.reset();
fs.rmSync(base, { recursive: true, force: true });
const pass = totalEscapes === 0 && totalRefused === totalRuns && soakEsc === 0 && abaEscapes === 0;
console.log(`\nRACE ${PROFILE}${LITERAL ? " literal" : ""}: ${pass ? "PASS" : "FAIL"}`);
process.exit(pass ? 0 : 1);

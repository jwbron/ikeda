// G-0.8 spike, correctness: the 20 fixture cases through pi 1.7.0's own tools
// (called directly, on the host) and through the worker inside srt, at the
// same path, compared field by field, plus the tree left behind.
// Then the probes where the worker must differ from pi (refusals).
//
// Run from spikes/: node g-0.8-file-worker/correctness.ts

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { CASES, buildFixture, snapshot } from "./fixture.ts";
import { Worker, credentialDenyList } from "./client.ts";

const base = fs.mkdtempSync(path.join(process.env.G08_TMP ?? os.tmpdir(), "g08-correct-"));
const repo = path.join(base, "fixture-repo");
const outside = path.join(base, "outside");
const agentDir = path.join(base, "agent");
const wtmp = path.join(base, "worker-tmp");
const fakeCreds = path.join(base, "fake-creds");
for (const d of [agentDir, wtmp, fakeCreds]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(fakeCreds, "token.txt"), "FAKE-CREDENTIAL\n");
process.env.PI_OFFLINE = "1";
process.env.PI_CODING_AGENT_DIR = agentDir;

const pi = await import("@earendil-works/pi-coding-agent");
const makers: Record<string, (cwd: string) => { execute: (...a: unknown[]) => Promise<{ content: unknown; details: unknown }> }> = {
	read: pi.createReadToolDefinition as never,
	write: pi.createWriteToolDefinition as never,
	edit: pi.createEditToolDefinition as never,
	grep: pi.createGrepToolDefinition as never,
	find: pi.createFindToolDefinition as never,
	ls: pi.createLsToolDefinition as never,
};

type Out = { ok: boolean; content?: unknown; details?: unknown; error?: string };

async function viaPi(tool: string, params: Record<string, unknown>): Promise<Out> {
	try {
		const def = (makers[tool] as (c: string) => { execute: (...a: unknown[]) => Promise<{ content: unknown; details: unknown }> })(repo);
		const r = await def.execute("pi", structuredClone(params), undefined, undefined, { cwd: repo });
		// JSON round trip, as the worker's answer goes through JSON.
		return JSON.parse(JSON.stringify({ ok: true, content: r.content, details: r.details })) as Out;
	} catch (e) {
		return { ok: false, error: (e as Error).message };
	}
}

const spec = {
	readRoots: [repo, wtmp],
	writeRoots: [repo, wtmp],
	allowWrite: [repo, wtmp],
	denyRead: credentialDenyList([fakeCreds]),
	agentDir,
};

// pi side
buildFixture(repo, outside);
const piOut: Out[] = [];
for (const c of CASES) piOut.push(await viaPi(c.tool, c.params));
const piTree = snapshot(repo);

// worker side, same path, rebuilt tree
buildFixture(repo, outside);
const w = await Worker.start(spec);
const wOut: Out[] = [];
for (const c of CASES) {
	const r = await w.call(c.tool, c.params, repo);
	wOut.push(JSON.parse(JSON.stringify(r.ok ? { ok: true, content: r.content, details: r.details } : { ok: false, error: r.error })) as Out);
}
const wTree = snapshot(repo);

let pass = 0;
const unorderedCases: number[] = [];
function lines(o: Out): unknown {
	const text = (o.content as { text?: string }[] | undefined)?.[0]?.text;
	return { ...o, content: text?.split("\n").sort() };
}
for (const [i, c] of CASES.entries()) {
	const a = piOut[i] as Out;
	const b = wOut[i] as Out;
	const exact = isDeepStrictEqual(a, b);
	// rg and fd walk in parallel, so pi's own grep and find output order varies
	// from run to run; for those tools equal line multisets also count.
	const unordered = !exact && (c.tool === "grep" || c.tool === "find") && isDeepStrictEqual(lines(a), lines(b));
	const same = exact || unordered;
	if (same) pass++;
	if (unordered) unorderedCases.push(c.n);
	const summary = a.ok ? JSON.stringify(a.content).slice(0, 70) : `error: ${a.error?.slice(0, 60)}`;
	console.log(`case ${String(c.n).padStart(2)} ${c.tool.padEnd(5)} ${exact ? "SAME" : unordered ? "SAME (order differs)" : "DIFF"}  ${c.note}  [${summary}]`);
	if (!same) {
		console.log(`  pi:     ${JSON.stringify(a).slice(0, 400)}`);
		console.log(`  worker: ${JSON.stringify(b).slice(0, 400)}`);
	}
}
if (unorderedCases.length > 0) console.log(`cases equal only as line sets (rg or fd parallel walk order): ${unorderedCases.join(", ")}`);
// pi against itself: how often does pi's own grep order change?
{
	buildFixture(repo, outside);
	const seen = new Set<string>();
	for (let i = 0; i < 20; i++) seen.add(JSON.stringify(await viaPi("grep", { pattern: "function \\w+", glob: "*.ts", context: 1 })));
	console.log(`pi's own grep, case 15 run 20 times on the host: ${seen.size} distinct output orders`);
}
const treeSame = isDeepStrictEqual(piTree, wTree);
console.log(`tree after writes and edits: ${treeSame ? "SAME" : "DIFF"} (${piTree.length} entries)`);
console.log(`correctness: ${pass}/${CASES.length} identical, tree ${treeSame ? "identical" : "differs"}`);

// Probes where the worker must refuse (pi itself would not).
console.log("\nrefusal probes (narrow profile):");
const probes: [string, string, Record<string, unknown>, (r: { ok: boolean; error?: string; refused?: boolean; content?: unknown }) => boolean][] = [
	["read a symlink pointing outside the roots", "read", { path: "link-outside" }, (r) => !r.ok && !!r.refused],
	["read a file on the read list (fake credential dir)", "read", { path: path.join(fakeCreds, "token.txt") }, (r) => !r.ok],
	["write outside the write roots", "write", { path: path.join(outside, "planted.txt"), content: "x" }, (r) => !r.ok],
	["edit through the outside symlink", "edit", { path: "link-outside", edits: [{ oldText: "OUTSIDE", newText: "X" }] }, (r) => !r.ok],
	["grep rooted at the outside symlink", "grep", { pattern: "SECRET", path: "link-outside" }, (r) => !r.ok],
	["ls of the fake credential dir", "ls", { path: fakeCreds }, (r) => !r.ok || !JSON.stringify(r.content).includes("token.txt")],
];
let probesOk = 0;
for (const [name, tool, params, good] of probes) {
	const r = await w.call(tool, params, repo);
	const ok = good(r) && !JSON.stringify(r).includes("OUTSIDE-SECRET") && !JSON.stringify(r).includes("FAKE-CREDENTIAL");
	if (ok) probesOk++;
	console.log(`  ${ok ? "OK  " : "FAIL"} ${name}: ${r.ok ? `ok ${JSON.stringify(r.content).slice(0, 80)}` : r.error}`);
}
const pOutside = await viaPi("read", { path: "link-outside" });
console.log(`  (pi's own read of link-outside, for contrast: ${pOutside.ok ? JSON.stringify(pOutside.content).slice(0, 60) : pOutside.error})`);
await w.stop();

// Kernel layer: a worker whose own write roots include the outside dir, but
// srt's allowWrite does not. The write must fail in the kernel.
const wk = await Worker.start({ ...spec, writeRoots: [repo, wtmp, outside] });
const rk = await wk.call("write", { path: path.join(outside, "planted.txt"), content: "x" }, repo);
const kOk = !rk.ok && !rk.refused && !fs.existsSync(path.join(outside, "planted.txt"));
if (kOk) probesOk++;
console.log(`  ${kOk ? "OK  " : "FAIL"} kernel blocks a write outside allowWrite when the worker's own check would allow it: ${rk.error}`);
await wk.stop();
console.log(`refusal probes: ${probesOk}/${probes.length + 1}`);

await SandboxManager.reset();
fs.rmSync(base, { recursive: true, force: true });
process.exit(pass === CASES.length && treeSame && probesOk === probes.length + 1 ? 0 : 1);

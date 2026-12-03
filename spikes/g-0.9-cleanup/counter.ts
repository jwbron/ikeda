// G-0.9 follow-up to G-0.6: srt's process-wide cleanup counter (activeSandboxCount) and its absent-path stubs.
// Run from /home/jwies/repos/ikeda/spikes: PI_OFFLINE=1 node g-0.9-cleanup/counter.ts
// The stub is the empty file bwrap creates on the host for a denyWrite path that is absent at wrap time.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { createLocalBashOperations } from "@earendil-works/pi-coding-agent";

const base = mkdtempSync(join(tmpdir(), "ikeda-g09c-"));
const work = join(base, "work");
mkdirSync(work);
const stub = join(work, "absent-stub");
const config = {
	network: { allowedDomains: [], deniedDomains: [] },
	filesystem: { denyRead: [], allowWrite: [work], denyWrite: [stub] },
} as unknown as SandboxRuntimeConfig;
const ops = createLocalBashOperations();
const wrap = (cmd: string, signal?: AbortSignal) => SandboxManager.wrapWithSandbox(cmd, undefined, undefined, signal);
const run = (wrapped: string, signal?: AbortSignal) =>
	ops.exec(wrapped, work, { onData: () => {}, signal, env: { ...process.env } }).catch((e: Error) => ({ exitCode: e.message }));
const stubState = () => (existsSync(stub) ? `present(size=${statSync(stub).size})` : "absent");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (s: string) => console.log(s);

async function main() {
	await SandboxManager.initialize(config);
	log(`stub path ${stub}`);

	log("S1 normal: wrap, run, cleanup");
	await run(await wrap("true"));
	log(`  after run, before cleanup: stub ${stubState()}`);
	SandboxManager.cleanupAfterCommand();
	log(`  after cleanup: stub ${stubState()}`);

	log("S2 abandoned wrap: wrap B never run and never cleaned, then wrap C, run, cleanup");
	await wrap("true"); // B, as if aborted between wrap and spawn
	await run(await wrap("true")); // C
	SandboxManager.cleanupAfterCommand();
	log(`  after C's cleanup: stub ${stubState()} (count still held by B)`);
	await run(await wrap("true")); // D
	SandboxManager.cleanupAfterCommand();
	log(`  after a later normal command D: stub ${stubState()}`);
	SandboxManager.cleanupAfterCommand(); // B's missing decrement, given late
	log(`  after one extra cleanupAfterCommand for B: stub ${stubState()}`);

	log("S3 wrap with an already-aborted signal");
	const ac = new AbortController();
	ac.abort();
	try {
		await wrap("true", ac.signal);
		log("  wrap returned (no throw)");
	} catch (e) {
		log(`  wrap threw: ${(e as Error).message.slice(0, 80)}`);
	}
	await run(await wrap("true"));
	SandboxManager.cleanupAfterCommand();
	log(`  after next normal command: stub ${stubState()}`);

	log("S4 abort mid-run through pi's exec (signal aborted at 300 ms), cleanup in finally");
	const ac4 = new AbortController();
	setTimeout(() => ac4.abort(), 300);
	const r4 = await run(await wrap("sleep 10"), ac4.signal);
	SandboxManager.cleanupAfterCommand();
	log(`  exec result ${JSON.stringify(r4)}, stub ${stubState()}`);

	log("S5 a long command F runs while a short command G wraps, runs, and cleans up");
	const fOut = join(work, "f-result");
	const fCmd = `sleep 1.5; if echo x > ${stub} 2>/dev/null; then echo WROTE > ${fOut}; else echo DENIED > ${fOut}; fi; sleep 0.5`;
	const fDone = run(await wrap(fCmd));
	await sleep(300);
	await run(await wrap("true"));
	SandboxManager.cleanupAfterCommand();
	log(`  after G's cleanup, F still running: stub ${stubState()}`);
	await fDone;
	SandboxManager.cleanupAfterCommand();
	log(`  F's write to the denied path: ${readFileSync(fOut, "utf8").trim()}, after F's cleanup: stub ${stubState()}`);
	rmSync(fOut);

	log("S6 as S5, but G's cleanup is called twice (an unconditional extra cleanup)");
	const f6 = run(await wrap(fCmd));
	await sleep(300);
	await run(await wrap("true"));
	SandboxManager.cleanupAfterCommand();
	SandboxManager.cleanupAfterCommand();
	log(`  after G's two cleanups, F still running: stub ${stubState()}`);
	await f6;
	SandboxManager.cleanupAfterCommand();
	log(`  F's write to the denied path: ${readFileSync(fOut, "utf8").trim()}, host stub content: ${existsSync(stub) ? JSON.stringify(readFileSync(stub, "utf8")) : "absent"}`);

	await SandboxManager.reset();
	rmSync(base, { recursive: true, force: true });
	log(`base removed: ${!existsSync(base)}`);
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});

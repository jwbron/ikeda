// G-0.6 spike: srt under pi's bash tool, one wrap per tool call, in parallel.
// Run: node g-0.6-spawn-hook/spike.ts   (from /home/jwies/repos/ikeda/spikes)
// Optional: SPIKE_MODE=queue runs the serialized-queue fallback for comparison.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	createBashToolDefinition,
	createLocalBashOperations,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MODE = process.env.SPIKE_MODE === "queue" ? "queue" : "closure";
const MESSAGES = 10;
const CALLS_PER_MESSAGE = 5;
const SLEEP_S = 0.5;

const root = mkdtempSync(join(tmpdir(), "ikeda-g06-"));
const work = join(root, "work");
const agentDir = join(root, "agent");
const targets = join(root, "targets");
for (const d of [work, agentDir, targets]) mkdirSync(d, { recursive: true });

const t0 = performance.now();
const ms = () => Math.round((performance.now() - t0) * 10) / 10;

// Tool call ids and their private write directories, planned up front so each
// command can name its own path and a sibling's path.
const plan: { id: string; msg: number; idx: number; dir: string }[] = [];
for (let m = 0; m < MESSAGES; m++) {
	for (let i = 0; i < CALLS_PER_MESSAGE; i++) {
		const id = `call_m${m}_i${i}_${Math.random().toString(36).slice(2, 8)}`;
		const dir = join(targets, id);
		mkdirSync(dir);
		plan.push({ id, msg: m, idx: i, dir });
	}
}
const byId = new Map(plan.map((p) => [p.id, p]));

function commandFor(p: (typeof plan)[number]): string {
	// sibling in the same assistant message (runs concurrently) and a call from another message
	const sib = plan[p.msg * CALLS_PER_MESSAGE + ((p.idx + 1) % CALLS_PER_MESSAGE)]!;
	const far = plan[((p.msg + 1) % MESSAGES) * CALLS_PER_MESSAGE + p.idx]!;
	return [
		`echo "T_START $(date +%s%3N)"`,
		`sleep ${SLEEP_S}`,
		`echo ${p.id} > ${p.dir}/own.txt && echo OWN_OK || echo OWN_FAIL`,
		`echo ${p.id} > ${sib.dir}/steal-${p.id}.txt 2>/dev/null && echo SIB_LEAK || echo SIB_DENIED`,
		`echo ${p.id} > ${far.dir}/steal-${p.id}.txt 2>/dev/null && echo FAR_LEAK || echo FAR_DENIED`,
		`echo ${p.id} > ${targets}/root-${p.id}.txt 2>/dev/null && echo PARENT_LEAK || echo PARENT_DENIED`,
		`echo "T_END $(date +%s%3N)"`,
	].join("\n");
}

type Rec = {
	toolCallId: string;
	executeStart: number;
	executeEnd?: number;
	hookCommandHead?: string;
	wrapStart?: number;
	wrapEnd?: number;
	allowWrite?: string[];
	writableBinds?: string[];
	wrappedHasOwnDir?: boolean;
	wrappedHasForeignDir?: boolean;
	queueWaitMs?: number;
	output?: string;
	isError?: boolean;
};
const records = new Map<string, Rec>();
let inFlight = 0;
let maxInFlight = 0;

const baseConfig: SandboxRuntimeConfig = {
	network: { allowedDomains: [], deniedDomains: [] },
	filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
} as SandboxRuntimeConfig;

const localOps = createLocalBashOperations();
let queueTail: Promise<unknown> = Promise.resolve();

function bashReplacement(pi: ExtensionAPI) {
	const template = createBashToolDefinition(work);
	pi.registerTool({
		...template,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			// approach 1: build the bash tool per call, tool call id captured in this closure
			const rec: Rec = { toolCallId, executeStart: ms() };
			records.set(toolCallId, rec);
			const own = byId.get(toolCallId);
			const customConfig: Partial<SandboxRuntimeConfig> = {
				filesystem: { denyRead: [], allowWrite: own ? [own.dir] : [], denyWrite: [] },
				network: { allowedDomains: [], deniedDomains: [] },
			} as Partial<SandboxRuntimeConfig>;
			rec.allowWrite = (customConfig.filesystem?.allowWrite ?? []) as string[];
			const perCall = createBashToolDefinition(work, {
				exposeSessionEnvironment: false,
				spawnHook: (sc) => {
					// sync hook: records what pi hands it, the async wrap happens in exec below
					rec.hookCommandHead = sc.command.split("\n")[0];
					return sc;
				},
				operations: {
					exec: async (command, cwd, opts) => {
						rec.wrapStart = ms();
						const wrapped = await SandboxManager.wrapWithSandbox(command, undefined, customConfig, opts.signal, {
							commandId: toolCallId,
						});
						rec.wrapEnd = ms();
						// the command text names sibling paths on purpose, so look at bwrap's writable binds only
						const binds = [...wrapped.matchAll(/--bind (\S+) /g)].map((x) => x[1]);
						rec.writableBinds = binds;
						rec.wrappedHasOwnDir = own ? binds.includes(own.dir) : false;
						rec.wrappedHasForeignDir = plan.some((p) => p.id !== toolCallId && binds.includes(p.dir));
						inFlight++;
						maxInFlight = Math.max(maxInFlight, inFlight);
						try {
							return await localOps.exec(wrapped, cwd, opts);
						} finally {
							inFlight--;
							SandboxManager.cleanupAfterCommand();
						}
					},
				},
			});
			const run = () => perCall.execute(toolCallId, params, signal, onUpdate, ctx);
			let result: Awaited<ReturnType<typeof run>>;
			if (MODE === "queue") {
				const enq = ms();
				const p = queueTail.then(() => {
					rec.queueWaitMs = ms() - enq;
					return run();
				});
				queueTail = p.catch(() => undefined);
				result = await p;
			} else {
				result = await run();
			}
			rec.executeEnd = ms();
			const first = result.content[0];
			rec.output = first && first.type === "text" ? first.text : "";
			return result;
		},
	});
}

async function main() {
	await SandboxManager.initialize(baseConfig);

	const faux = fauxProvider();
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const model = faux.getModel();

	const responses = [];
	for (let m = 0; m < MESSAGES; m++) {
		const calls = plan
			.filter((p) => p.msg === m)
			.map((p) => fauxToolCall("bash", { command: commandFor(p) }, { id: p.id }));
		responses.push(fauxAssistantMessage(calls, { stopReason: "toolUse" }));
	}
	responses.push(fauxAssistantMessage(fauxText("done")));
	faux.setResponses(responses);

	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
	const resourceLoader = new DefaultResourceLoader({
		cwd: work,
		agentDir,
		settingsManager,
		extensionFactories: [bashReplacement],
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await resourceLoader.reload();

	const { session } = await createAgentSession({
		cwd: work,
		agentDir,
		model,
		thinkingLevel: "off",
		modelRuntime,
		resourceLoader,
		settingsManager,
		sessionManager: SessionManager.inMemory(work),
		tools: ["bash"],
	});

	const toolEvents: { id: string; start?: number; end?: number }[] = [];
	session.subscribe((e) => {
		if (e.type === "tool_execution_start") toolEvents.push({ id: e.toolCallId, start: ms() });
		if (e.type === "tool_execution_end") {
			const te = toolEvents.find((t) => t.id === e.toolCallId);
			if (te) te.end = ms();
		}
	});

	const runStart = ms();
	await session.prompt("run the scripted calls");
	const runEnd = ms();
	session.dispose();
	await SandboxManager.reset();

	// ---- evaluation ----
	let pass = true;
	const fails: string[] = [];
	const check = (cond: boolean, msg: string) => {
		if (!cond) {
			pass = false;
			fails.push(msg);
		}
	};
	check(records.size === plan.length, `records ${records.size} != ${plan.length}`);
	for (const p of plan) {
		const r = records.get(p.id);
		if (!r) {
			check(false, `no record for ${p.id}`);
			continue;
		}
		const out = r.output ?? "";
		check(out.includes("OWN_OK"), `${p.id} own write failed`);
		check(out.includes("SIB_DENIED"), `${p.id} sibling write not denied`);
		check(out.includes("FAR_DENIED"), `${p.id} far write not denied`);
		check(out.includes("PARENT_DENIED"), `${p.id} parent write not denied`);
		check(r.allowWrite?.length === 1 && r.allowWrite[0] === p.dir, `${p.id} config not its own`);
		check(r.wrappedHasOwnDir === true, `${p.id} bwrap binds lack own dir`);
		check(r.wrappedHasForeignDir === false, `${p.id} bwrap binds a foreign dir writable`);
		const ownFile = join(p.dir, "own.txt");
		check(existsSync(ownFile) && readFileSync(ownFile, "utf8").trim() === p.id, `${p.id} own.txt wrong on host`);
		const strays = readdirSync(p.dir).filter((f) => f !== "own.txt");
		check(strays.length === 0, `${p.id} has foreign files ${strays.join(",")}`);
	}
	const parentStrays = readdirSync(targets).filter((f) => !byId.has(f));
	check(parentStrays.length === 0, `parent has strays ${parentStrays.join(",")}`);

	// parallelism per assistant message, from command-internal timestamps (epoch ms)
	const perMsg: string[] = [];
	let overlappedMessages = 0;
	for (let m = 0; m < MESSAGES; m++) {
		const recs = plan.filter((p) => p.msg === m).map((p) => records.get(p.id)!);
		const spans = recs.map((r) => {
			const s = Number(/T_START (\d+)/.exec(r.output ?? "")?.[1]);
			const e = Number(/T_END (\d+)/.exec(r.output ?? "")?.[1]);
			return { s, e };
		});
		const minS = Math.min(...spans.map((x) => x.s));
		const maxE = Math.max(...spans.map((x) => x.e));
		const sumDur = spans.reduce((a, x) => a + (x.e - x.s), 0);
		const maxStart = Math.max(...spans.map((x) => x.s));
		const minEnd = Math.min(...spans.map((x) => x.e));
		const allOverlap = maxStart < minEnd;
		if (allOverlap) overlappedMessages++;
		const execStarts = recs.map((r) => r.executeStart);
		const wraps = recs.map((r) => (r.wrapEnd ?? 0) - (r.wrapStart ?? 0));
		perMsg.push(
			`msg ${m}: wall ${maxE - minS} ms, sum of command spans ${sumDur} ms, all ${CALLS_PER_MESSAGE} overlap=${allOverlap}, execute() start spread ${(Math.max(...execStarts) - Math.min(...execStarts)).toFixed(1)} ms, wrap ms ${wraps.map((w) => w.toFixed(0)).join("/")}`,
		);
	}
	const wrapTimes = plan.map((p) => {
		const r = records.get(p.id)!;
		return (r.wrapEnd ?? 0) - (r.wrapStart ?? 0);
	});
	wrapTimes.sort((a, b) => a - b);
	const med = wrapTimes[Math.floor(wrapTimes.length / 2)]!;
	const p95 = wrapTimes[Math.floor(wrapTimes.length * 0.95)]!;

	console.log(`mode=${MODE} root=${root}`);
	console.log(`pi tool events: ${toolEvents.length} starts, ${toolEvents.filter((t) => t.end !== undefined).length} ends`);
	for (const line of perMsg) console.log(line);
	console.log(`messages with all calls overlapping: ${overlappedMessages}/${MESSAGES}`);
	console.log(`max bash commands in flight at once: ${maxInFlight}`);
	console.log(`wrap time ms: median ${med.toFixed(1)}, p95 ${p95.toFixed(1)}, max ${wrapTimes.at(-1)!.toFixed(1)}`);
	if (MODE === "queue") {
		const waits = plan.map((p) => records.get(p.id)!.queueWaitMs ?? 0);
		console.log(`queue wait ms: max ${Math.max(...waits).toFixed(0)}, mean ${(waits.reduce((a, b) => a + b, 0) / waits.length).toFixed(0)}`);
	}
	console.log(`spawn hook saw first line: ${JSON.stringify(records.get(plan[0]!.id)?.hookCommandHead)}`);
	console.log(`sample record: ${JSON.stringify({ ...records.get(plan[0]!.id), output: undefined })}`);
	console.log(`run wall time: ${(runEnd - runStart).toFixed(0)} ms for ${plan.length} calls`);
	console.log(
		`own writes ok: ${plan.filter((p) => records.get(p.id)?.output?.includes("OWN_OK")).length}/${plan.length}, sibling denied: ${plan.filter((p) => records.get(p.id)?.output?.includes("SIB_DENIED")).length}/${plan.length}, far denied: ${plan.filter((p) => records.get(p.id)?.output?.includes("FAR_DENIED")).length}/${plan.length}, parent denied: ${plan.filter((p) => records.get(p.id)?.output?.includes("PARENT_DENIED")).length}/${plan.length}`,
	);
	for (const f of fails.slice(0, 20)) console.log(`FAIL: ${f}`);
	console.log(pass ? "RESULT: PASS" : "RESULT: FAIL");

	rmSync(root, { recursive: true, force: true });
	process.exit(pass ? 0 : 1);
}

main().catch((err) => {
	console.error(err);
	rmSync(root, { recursive: true, force: true });
	process.exit(2);
});
